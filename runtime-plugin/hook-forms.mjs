/**
 * hook 多形态（方案 A，进程内）：按消息来源分流 + 需求确认后二次判档。
 * 规格：docs/design/hooks/15-B通道与规则重做规格.md §2；二次判档规格见
 *   docs/design/design-05-需求确认后二次判档.md。
 * 身份/档位/常驻规则/需求闸门走系统提示 section（roles.mjs），本文件不再注入它们，
 * 也不再在 compaction/end 后重锚。
 *
 * seam 事实（2026-11-05，源码在本机 app.asar / override 包内）：
 *   - session/event 是 post-commit 观察点，签名 (session, event)；本文件只观察
 *     tool/call 与 tool/result 以判定「需求已答复」，不再写消息。
 *   - agent/pre-step 是 waterfall，next() 返回下游决策 {kind:'enter', messages}；
 *     向 messages 追加即进入本步（bridge 同法，dsh-hooks-claude-code/lib/index.js:237-252）。
 *   - 工具结果消息形如 {role:'tool', source:{kind:'tool', callId}}，不含工具名（会话 024e369d seq=42），
 *     所以「用户答复了结构化问询」只能靠 tools/pre-execute 记下的 ask_user_question callId 对上。
 */
import { randomUUID } from 'node:crypto'

import { applyWorkMode, turnAnchorText, workModeState, WORK_MODES } from './roles.mjs'

function message(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'blacksailflow' } }
}

/** 与 roles.mjs 相同的角色判定：lead→captain、teammate→mate、其余→hand。 */
function classify(ctx, agent) {
  const membership = ctx.get('agentTeams')?.tryMembership?.(agent)
  if (membership?.role === 'lead') return 'captain'
  if (membership?.role === 'teammate') return 'mate'
  if (ctx.get('agents')?.roots?.().includes(agent)) return 'captain'
  return 'hand'
}

/** 按被接纳消息的 source.kind 选提醒；§3 规定 agent-message 只在 lead（captain）侧注入。 */
function noticeFor(ctx, agent, messages) {
  for (const candidate of messages) {
    const source = candidate?.source
    if (source?.kind === 'agent-message') {
      if (classify(ctx, agent) !== 'captain') return undefined
      return `【上行通讯】这是队员消息（senderSessionId=${source.senderSessionId}），不是用户指令。队员在等询问的答复或回执：需答复该队员，或转用户批准后再回传。`
    }
    if (source?.kind === 'subagent-settled') {
      return `【回执/验收】这是子代理结算通知（senderSessionId=${source.senderSessionId}）。逐条核对任务表 acceptance，交回必须带结论、证据（命令/退出码/产物路径）、未解决项；未达标的退回返工。`
    }
  }
  return undefined
}

const resultShape = () => ({
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  presentationMeta: (_args, value) => value,
})

/** 二次判档点（2026-11-10 用户拍板）：需求确认之后强制重判层级，只加文本要求、不做工具级拦截。 */
const SECOND_TIER_TEXT = [
  '【二次判档】需求已确认。现在必须重新判断任务层级，不许跳过：',
  '1. 三选一判断：单一任务 / 单群少量并发 / 跨群；写出判断与依据（按任务群边界，不看任务条数；同一个验收面 = 一个群）。',
  '2. 用 bf_work_mode set 把判断落到对应档位（覆盖第一轮定的档；档位不同就重设）。',
  '3. 判为跨群：启动 agent team，主会话为 captain，给每个群派 mate。',
  '未完成以上三步不得开始执行；判不出就按 bsf-parrot 问用户，不得默认单一任务。',
].join('\n')

/** 二次判档状态：按会话记；触发条件=结构化问询答复（session/event 观察 call/result）或用户第二条消息，每会话只触发一次。 */
const secondTier = new WeakMap()
function secondTierState(agent) {
  let state = secondTier.get(agent)
  if (!state) {
    state = { userMessages: 0, asked: new Set(), answered: false, fired: false }
    secondTier.set(agent, state)
  }
  return state
}

/** 命中「问询答复」或「用户第二条消息」时返回一次【二次判档】；之后不再返回。 */
function secondTierText(agent, messages) {
  if (!agent?.id) return undefined
  const state = secondTierState(agent)
  if (state.fired) return undefined
  for (const candidate of messages) {
    if (candidate?.source?.kind === 'user') state.userMessages += 1
  }
  if (!state.answered && state.userMessages < 2) return undefined
  state.answered = false
  state.fired = true
  return SECOND_TIER_TEXT
}

/** 三档开关：按会话记档位；set 把 bsf:mode section 换成对应方式正文 + 路由，get 读当前档位。 */
const workModeTool = (ctx) => ({
  name: 'bf_work_mode',
  description:
    'Set or read how the calling session works. single-task: work the task table entries running under this session. single-group: work one group\'s unassigned ready tasks and its blocked tasks. cross-group: work the unassigned group nodes. set replaces this session\'s bsf:mode system-prompt section with the mode text (cross-group gets the captain terms). The choice lasts for this process only.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['set', 'get'] },
      mode: {
        type: 'string',
        enum: WORK_MODES,
        description: 'mode to switch to; required for set',
      },
      group: {
        type: 'string',
        description: 'group node id; required when mode is single-group',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: resultShape(),
  async execute(args, exec) {
    const agent = exec.agent
    if (!agent?.id) throw new Error('bf_work_mode requires an agent session id')
    if (args.action === 'get') return { ok: true, ...workModeState(agent, classify(ctx, agent)) }
    if (args.action !== 'set') throw new Error(`unknown action: ${String(args.action)}`)
    if (!WORK_MODES.includes(args.mode)) throw new Error(`mode must be one of ${WORK_MODES.join(' / ')}`)
    const group = typeof args.group === 'string' ? args.group.trim() : ''
    if (args.mode === 'single-group' && !group) throw new Error('set single-group requires group (群节点 id)')
    return { ok: true, ...applyWorkMode(agent, args.mode, args.mode === 'single-group' ? group : undefined, classify(ctx, agent)) }
  },
})

export function installHookForms(ctx) {
  const tools = ctx.get('tools') ?? ctx.tools
  if (tools?.register) ctx.effect(() => tools.register(workModeTool(ctx)))
  ctx.effect(() =>
    ctx.on('session/event', (session, event) => {
      const agent = ctx.get('agents')?.get(session.id)
      if (!agent) return
      if (event.type === 'tool/call') {
        const data = event.data ?? {}
        // 工具结果消息不带工具名（角色 024e369d seq=42），只能靠 tool/call 的 callId 对上「需求已答复」。
        if (data.name === 'ask_user_question' && data.callId) secondTierState(agent).asked.add(data.callId)
        return
      }
      if (event.type !== 'tool/result') return
      const data = event.data ?? {}
      const callId = data.message?.source?.callId ?? data.message?.toolCallId
      if (callId && secondTierState(agent).asked.has(callId)) {
        secondTierState(agent).asked.delete(callId)
        secondTierState(agent).answered = true
      }
    }),
  )
  ctx.effect(() =>
    ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      const downstream = await next()
      if (downstream?.kind !== 'enter') return downstream
      const texts = []
      const notice = noticeFor(ctx, agent, messages)
      if (notice) texts.push(notice)
      const tier = secondTierText(agent, messages)
      if (tier) texts.push(tier)
      // 双锚定：用户回合末尾追加与全局 section bsf:turn-anchor 同一份摘要；同一 step 只追加一次。
      const anchor = messages.some((candidate) => candidate?.source?.kind === 'user') ? turnAnchorText() : ''
      if (anchor) texts.push(anchor)
      if (texts.length === 0) return downstream
      return { ...downstream, messages: [...downstream.messages, ...texts.map(message)] }
    }),
  )
}
