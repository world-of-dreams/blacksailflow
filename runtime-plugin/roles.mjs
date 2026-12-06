/**
 * 角色钩子层（方案 B）：在插件内按 agent 角色分设行为。
 *
 * 角色判定（已实测，2026-11-05）：
 *   ctx.agentTeams.tryMembership(agent) → role 'lead' | 'teammate'
 *   ctx.agents.roots() → 根 agent（独立会话 / Team Lead）
 *   其余 → 子代理（hand）
 *   实测记录：lead→captain、teammate→mate、subagent→hand，全部可区分。
 *
 * 能力（已实测）：
 *   agent.inject(普通对象) 可用；agent.steer(普通对象) 可用；
 *   消息形状 { role:'user', content:[{type:'text',text}], source }。
 *
 * 身份与档位走系统提示 section：全局 bsf:resident-rules，
 * 每 agent bsf:mode（未定档 = hooks/untiered-guide.md；定档 = 档正文 + 随档技能路由）。
 * 本文件只负责"注册 section / 按档位检查 / 按角色拦截"。
 * 所有 DSH seam（ctx.on / ctx.get / systemPrompt.section）走 dsh-adapter.mjs。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { getService, onEvent, recordError, registerSection, removeSection } from './dsh-adapter.mjs'
import { BOARD_PATH, HOOK_DIR, HOOK_STATE_DIR, REPO_DIR, ROLE_PROBE_PATH } from './paths.mjs'

/** 常驻规则唯一来源：与 runtime-plugin/hooks/task-discipline-hook.mjs 同一文件同一路径。 */
const RESIDENT_FILE = `${HOOK_DIR}/resident-rules.md`

/** 三档工作方式：档位决定 bsf:mode 的正文与技能路由；未定档只给引导、无身份段。 */
const WORK_MODE_FILE = {
  'single-task': `${HOOK_DIR}/mode-single-task.md`,
  'single-group': `${HOOK_DIR}/mode-single-group.md`,
  'cross-group': `${HOOK_DIR}/captain-charter.md`,
}
export const WORK_MODES = ['single-task', 'single-group', 'cross-group']
/** 档位对应的技能路由角色：单任务 hand、单群 mate、跨群 captain。 */
const MODE_ROLE = { 'single-task': 'hand', 'single-group': 'mate', 'cross-group': 'captain' }
/** 未定档引导：只给规模判断与定档入口，不含身份段。 */
const GUIDE_FILE = `${HOOK_DIR}/untiered-guide.md`
/** 没显式 set 时的默认档位；只用于回合自检，不参与 agent/created 注入。 */
const DEFAULT_WORK_MODE = { captain: 'cross-group', mate: 'single-group', hand: 'single-task' }
/** 显式 set 的档位按会话存（进程内有效，重启后回到未定档）。 */
const workModeBySession = new Map()

/** 按角色隐藏的技能：只用于目录文本裁剪；工具级不拒载，仍可从目录外加载。 */
const HIDDEN_SKILLS = {
  captain: ['bsf-manifest', 'bsf-chore', 'bsf-scout'],
  mate: ['bsf-chart', 'bsf-commission'],
  hand: ['bsf-chart', 'bsf-commission', 'bsf-manifest', 'bsf-chore', 'bsf-logbook', 'bsf-parrot'],
}

/** 技能目录行：`- \`name\`: description`。 */
const SKILL_CATALOG_LINE = /^- `([a-z0-9]+(?:-[a-z0-9]+)*)`:/i

/**
 * 目录消息按角色裁行。只改文本，保留 source.entries 原样：
 * dsh-tool-skill 用 source.entries 算 digest，改它会每步重新发布目录。
 */
function stripHiddenCatalogLines(message, hidden) {
  const content = Array.isArray(message?.content) ? message.content : []
  let changed = false
  const nextContent = content.map((block) => {
    if (block?.type !== 'text' || typeof block.text !== 'string') return block
    const lines = block.text.split('\n')
    const kept = lines.filter((line) => {
      const match = SKILL_CATALOG_LINE.exec(line)
      return !(match && hidden.includes(match[1]))
    })
    if (kept.length === lines.length) return block
    changed = true
    return { ...block, text: kept.join('\n') }
  })
  return changed ? { ...message, content: nextContent } : undefined
}

/** 按角色过滤一个 step 的入站消息：只裁目录行；/技能名 正文注入不再丢弃（工具级不拒载）。 */
function filterSkillMessages(messages, hidden) {
  if (hidden.length === 0) return undefined
  let changed = false
  const next = []
  for (const message of messages) {
    const source = message?.source
    if (source?.kind === 'skill-catalog') {
      const stripped = stripHiddenCatalogLines(message, hidden)
      if (stripped !== undefined) {
        changed = true
        next.push(stripped)
        continue
      }
    }
    next.push(message)
  }
  return changed ? next : undefined
}

const FILTER_PROVIDER = 'blacksailflow-role-filter'

/**
 * hand 直写拦截（2026-11-05 扩到全部写路径）
 * 覆盖面：文件写工具（write/edit 及同类）、命令工具（pwsh/bash 等，命令串里出现任务表路径即拦）、
 *        其余任何工具（参数序列化后命中任务表路径即拦）。bf_* 是唯一放行通道。
 * 已知不覆盖：把路径拆成多段字符串拼接后再写（命令串里不出现完整 blacksailflow/manifest.json）。
 */
const BOARD_MARK = 'blacksailflow/manifest.json'
const GUARD_READ_TOOLS = new Set(['read', 'grep', 'glob', 'read_image'])
const GUARD_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'multi_edit', 'create_file', 'replace_in_file'])
const GUARD_SHELL_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell', 'exec', 'cmd', 'run_command', 'terminal'])
const normaliseText = (value) => String(value ?? '').toLowerCase().replace(/\\/g, '/')
const mentionsBoard = (value) => normaliseText(value).includes(BOARD_MARK)
const boardWriteTarget = (name, args) => {
  if (GUARD_READ_TOOLS.has(name)) return false
  if (GUARD_WRITE_TOOLS.has(name))
    return ['file_path', 'path', 'target', 'filePath'].some((key) => mentionsBoard(args?.[key]))
  if (GUARD_SHELL_TOOLS.has(name))
    return ['command', 'script', 'cmd', 'input'].some((key) => mentionsBoard(args?.[key]))
  return mentionsBoard(JSON.stringify(args ?? {}))
}

/**
 * hand 的 bf_* 权限面：只能追加 evidence、改任务 status；acceptance / deps / owner 与归档归 mate。
 * 拦在工具入口，防 hand 通过 bf_manifest_update 改别人任务的验收口径。
 */
const HAND_BLOCKED_UPDATE_FIELDS = ['acceptance', 'deps', 'owner']
const handToolDenial = (name, args) => {
  if (name === 'bf_manifest_archive') return 'hand 不能归档/删除任务；归档由 mate 用 bf_manifest_archive。'
  if (name === 'bf_manifest_update') {
    const blocked = HAND_BLOCKED_UPDATE_FIELDS.filter((field) => args?.[field] !== undefined)
    if (blocked.length > 0)
      return `hand 不能改 ${blocked.join(' / ')}；acceptance / deps / owner 归 mate，hand 只追加 evidence、改任务 status。`
  }
  return undefined
}

/**
 * 在 agent 自己的 scope 里注册一个影子 provider：同名条目以 modelInvocable=false 覆盖全局层，
 * 于是只有该 agent 看不到这些技能（skills 服务分层合并，最近层同名条目胜出）。
 */
function installSkillFilter(ctx, agent, role) {
  const hidden = HIDDEN_SKILLS[role] ?? []
  if (hidden.length === 0) return
  try {
    const scopedCtx = agent?.ctx && typeof agent.ctx.get === 'function' ? agent.ctx : ctx
    const scopedSkills = getService(scopedCtx, 'skills')
    if (!scopedSkills?.registerProvider) return
    const candidates = hidden.map((name) => ({
      name,
      description: '',
      source: 'runtime',
      provider: FILTER_PROVIDER,
      rank: 0,
      invocation: { modelInvocable: false, userInvocable: false },
    }))
    scopedSkills.registerProvider(() => ({
      name: FILTER_PROVIDER,
      async list() {
        return { candidates, complete: true }
      },
      async get() {
        return undefined
      },
    }))
  } catch (error) {
    recordError('skill-filter', role, error?.message ?? error)
  }
}
const SKILL_ROUTE = {
  captain: '【可用技能】bsf-chart 切群、bsf-commission 派 mate、bsf-parrot 问需求、bsf-logbook 记录。不加载 mate/hand 的执行类技能。任务匹配技能时先调 skill 加载正文再动手。',
  mate: '【可用技能】bsf-manifest 拆任务、bsf-chore 派 hand、bsf-livefire 交付前验证、bsf-scout 定位、bsf-parrot 问需求、bsf-logbook 记录。任务匹配技能时先调 skill 加载正文再动手。派 hand 用 subagent；captain 派 mate 用 bf_dispatch_goal。任务的 owner 写 hand:<会话 id 前 8 位>。',
  hand: '【可用技能】bsf-livefire 交付前验证（入口×输入×环境走用户路线）、bsf-scout 定位；其余按 mate 给的任务文字直接做，不加载管理与规划类技能。任务匹配技能时先调 skill 加载正文再动手。',
}

/**
 * 压缩重锚正文：本会话已加载的技能名 + 重加载口径。
 * 空集合返回空串（没有已加载技能就不挂 bsf:skill-anchor 段）。
 */
export function skillAnchorText(names) {
  const list = [...(names ?? [])]
  if (list.length === 0) return ''
  return `【已加载技能】${list.join('、')}。这些技能的正文你读过，压缩后仍按它们正文的规则执行，不凭记忆改口径；任务再匹配到技能时，先调 skill 重新加载正文再动手。`
}

const hookTextCache = new Map()

/** 读 hook 文件正文：去掉 '# ' 标题行后 trim；文件缺失记 errors 并返回空串。 */
function hookText(file) {
  if (hookTextCache.has(file)) return hookTextCache.get(file)
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !line.startsWith('# '))
      .join('\n')
      .trim()
  } catch (error) {
    recordError('hook-text', file, error?.message ?? error)
    text = ''
  }
  hookTextCache.set(file, text)
  return text
}

/** 某档正文：single-task→09、single-group→10、cross-group→02。 */
export function workModeText(mode) {
  const file = WORK_MODE_FILE[mode]
  return file ? hookText(file) : ''
}

/** 未定档引导正文（hooks/untiered-guide.md）。 */
export function guideText() {
  return hookText(GUIDE_FILE)
}

/**
 * 档位组合文本（身份段 + 正文 + 随档技能路由）：bf_work_mode set 与已定档 agent/created 恢复共用；身份段按结构角色取。
 * captain 的 cross-group 正文就是 captain-charter.md，同一文件只拼一次（去重见文件尾 identityText）。
 */
export function modeInjectionText(mode, role) {
  const body = workModeText(mode)
  return [identityText(role, mode), body, SKILL_ROUTE[role] ?? ''].filter(Boolean).join('\n\n')
}

/**
 * 初始注入文本：已显式定档 → 当前档位组合文本（身份段 + '\n\n' + 正文 + '\n\n' + 随档技能路由）。
 * 未显式定档时按角色分叉：hand / mate 注入角色默认档位，同样带身份段与随档路由（子代理不会自己
 * bf_work_mode set，不注入就永远没有身份段与路由）。
 * captain（root）仍走未定档引导，定档由用户拍板，保持 design-04 的开局语义。
 */
export function initialInjectionText(ctx, agent) {
  const stored = agent?.id ? workModeBySession.get(agent.id) : undefined
  const role = classify(ctx, agent)
  if (stored) return modeInjectionText(stored.mode, role)
  if (role === 'hand' || role === 'mate') {
    const text = modeInjectionText(DEFAULT_WORK_MODE[role], role)
    if (text) return text
  }
  return guideText()
}

let residentCache

/** hooks/resident-rules.md 正文（去掉标题行）；全局 section bsf:resident-rules 读同一文件。 */
export function residentRulesText() {
  if (residentCache !== undefined) return residentCache
  try {
    residentCache = readFileSync(RESIDENT_FILE, 'utf8')
      .split('\n')
      .filter((line) => !line.startsWith('# '))
      .join('\n')
      .trim()
  } catch (error) {
    recordError('hook-text', RESIDENT_FILE, error?.message ?? error)
    residentCache = ''
  }
  return residentCache
}

/**
 * section 注册失败的降级路径：每用户回合用 agent/pre-step 往本步消息追加同一文本。
 * 只在该事件可注册时生效（onEvent 返回 true）；事件也不可用时记 errors。
 */
const preStepFallbacks = new Map()
let preStepFallbackRegistered = false
let preStepFallbackTried = false

function installPreStepFallback(ctx, id, text) {
  if (!text) return false
  const texts = preStepFallbacks.get(id) ?? []
  if (!texts.includes(text)) texts.push(text)
  preStepFallbacks.set(id, texts)
  if (preStepFallbackRegistered) return true
  if (preStepFallbackTried) return false
  preStepFallbackTried = true
  preStepFallbackRegistered = onEvent(ctx, 'agent/pre-step', async ({ agent, messages }, next) => {
    const downstream = await next()
    if (downstream?.kind !== 'enter') return downstream
    // 每回合一次：tool continuation 的批次没有 user 来源消息，不重复追加。
    if (!Array.isArray(messages) || !messages.some((candidate) => candidate?.source?.kind === 'user')) return downstream
    const own = preStepFallbacks.get(agent?.id ?? 'unknown') ?? []
    const global = preStepFallbacks.get('(global)') ?? []
    const injected = [...new Set([...global, ...own])]
    if (injected.length === 0) return downstream
    return { ...downstream, messages: [...(downstream.messages ?? []), ...injected.map(message)] }
  })
  if (!preStepFallbackRegistered) {
    recordError('section-fallback', 'agent/pre-step', 'agent/pre-step is unavailable; section text has no injection path')
  }
  return preStepFallbackRegistered
}

/**
 * 全局 section：常驻规则 650、用户现行指令台账 655；只在插件 apply 期注册一次。
 * apply 期 systemPrompt 服务可能尚未就绪（LA-020：实测 bsf:orders 注册数为 0），
 * 因此 orders 不再按服务存在性跳过：先尝试注册 section，失败走每回合 pre-step 注入。
 */
export function installSystemSections(ctx) {
  const sections = [
    { name: 'bsf:resident-rules', order: 650, text: residentRulesText() },
    { name: 'bsf:orders', order: 655, text: ordersText() },
  ]
  for (const section of sections) {
    if (!registerSection(ctx, null, section)) installPreStepFallback(ctx, '(global)', section.text)
  }
}

/** 每 agent 的 bsf:mode section：同一 agent 重复注册先 dispose 旧的（由 adapter 按 agent.id 记 disposer）。 */
// 以 agent.id 为键而不是对象：agent/created 的 agent、工具调用里的 exec.agent、
// 以及 bf_work_mode 传进来的对象可能不是同一个引用，WeakMap 会让旧 disposer 丢掉，
// 触发宿主 "prompt section bsf:mode is already registered in this scope"。
/** 最近一次 install 用的 ctx：applyWorkMode 是公开函数（工具与 evidence 脚本调用），签名里没有 ctx。 */
let pluginCtx

function registerModeSection(agent, text) {
  const section = { name: 'bsf:mode', order: 670, text }
  if (pluginCtx && registerSection(pluginCtx, agent, section)) return
  // section 注册失败：回退为每回合 agent/pre-step 注入同一文本（事件不可用则记 errors）。
  installPreStepFallback(pluginCtx, agent?.id ?? 'unknown', text)
}

/** 当前会话档位：显式 set 优先，没有就按角色默认（默认档位只用于回合自检）。 */
export function workModeState(agent, role) {
  const stored = agent?.id ? workModeBySession.get(agent.id) : undefined
  if (stored) return { mode: stored.mode, group: stored.group, source: 'explicit' }
  return { mode: DEFAULT_WORK_MODE[role] ?? 'single-task', group: null, source: 'default' }
}

/** set：记下本会话档位，并把 bsf:mode section 换成该档组合文本（身份段 + 正文 + 随档路由）。 */
export function applyWorkMode(agent, mode, group, role, ctx = pluginCtx) {
  const text = modeInjectionText(mode, role)
  if (!text) throw new Error(`work mode text is missing for ${mode}`)
  pluginCtx = ctx ?? pluginCtx
  registerModeSection(agent, text)
  workModeBySession.set(agent.id, { mode, group: group ?? null })
  return { mode, group: group ?? null, source: 'explicit' }
}

function readBoard() {
  try {
    return JSON.parse(readFileSync(BOARD_PATH, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    recordError('board-read', BOARD_PATH, error?.message ?? error)
    return undefined
  }
}

function message(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'blacksailflow' } }
}

export function classify(ctx, agent) {
  if (!agent) return 'hand'
  // DSH 0.2.x: the root Session leads its descendant tree. `subagents.rootOf()`
  // is not usable inside agent/created (no active runtime owner yet), so the
  // stable signal is the Session header: the root's own id is a captain, a child
  // whose parent IS the root is a mate, and anything below that is a hand.
  try {
    const roots = getService(ctx, 'agents')?.roots?.() ?? []
    const rootIds = new Set(roots.map((root) => root.id))
    if (rootIds.has(agent.id)) return 'captain'
    const parentId = agent.session?.header?.parentSession
    if (parentId && rootIds.has(parentId)) return 'mate'
    // parent 不是 root 时不急着判 hand：Session id 可能带/不带前缀，交给
    // 下面的 rootOf/namesOf 复判，避免把 mate 误判成 hand。
  } catch (error) {
    recordError('classify', 'agents.roots', error?.message ?? error)
  }
  try {
    const subagents = getService(ctx, 'subagents')
    if (subagents && typeof subagents.rootOf === 'function') {
      const root = subagents.rootOf(agent)
      if (!root || root.id === agent.id) return 'captain'
      const name = subagents.namesOf?.(agent)?.self
      if (typeof name === 'string' && name !== '') {
        if (name.includes('/')) return 'hand'
        return name.startsWith('session-') ? 'hand' : 'mate'
      }
      return 'mate'
    }
  } catch (error) {
    recordError('classify', 'subagents', error?.message ?? error)
  }
  try {
    const membership = getService(ctx, 'agentTeams')?.tryMembership?.(agent)
    if (membership?.role === 'lead') return 'captain'
    if (membership?.role === 'teammate') return 'mate'
  } catch (error) {
    recordError('classify', 'agentTeams', error?.message ?? error)
  }
  try {
    const roots = getService(ctx, 'agents')?.roots?.() ?? []
    if (roots.includes(agent)) return 'captain'
  } catch (error) {
    recordError('classify', 'agents.roots.identity', error?.message ?? error)
  }
  return 'hand'
}

/** 本会话成员名（mate/hand 的名字路径；captain 返回 undefined）。 */
function teammateName(ctx, agent) {
  try {
    const role = classify(ctx, agent)
    if (role === 'captain') return undefined
    const subagents = getService(ctx, 'subagents')
    if (subagents && typeof subagents.namesOf === 'function') {
      const name = subagents.namesOf(agent)?.self
      if (typeof name === 'string' && name !== '') return name
    }
    const membership = getService(ctx, 'agentTeams')?.tryMembership?.(agent)
    return membership?.role === 'teammate' ? membership.name : undefined
  } catch (error) {
    recordError('classify', 'teammate-name', error?.message ?? error)
    return undefined
  }
}

/** 该 send_message 调用是否发往 lead（实机三种形态：{target:'lead'}、子代理通道 {agent_id:<lead 会话 id>}、按名字 {agent:'<mate 名>'}）。 */
function sendMessageToLead(exec) {
  return sendMessageIsUplink(exec)
}

/** 任务是否归本会话：owner 等于会话 id、本会话 membership 名，或 hand:<会话 id 前 8 位>。 */
function ownsBySession(task, sessionId, name) {
  const owner = String(task?.owner ?? '').trim()
  if (!owner || !sessionId) return false
  if (owner === sessionId) return true
  if (name && owner === name) return true
  if (!owner.startsWith('hand:')) return false
  const prefix = owner.slice('hand:'.length)
  return prefix.length > 0 && sessionId.startsWith(prefix)
}

/** cross-group：现行 captain 口径，未派群（非 done、无 owner 的群节点）。 */
function captainScopeText(tasks) {
  const unassigned = tasks.filter((task) => task.kind === 'group' && !task.owner && task.status !== 'done')
  if (unassigned.length === 0) return ''
  return `回合结束前：任务表还有 ${unassigned.length} 个群没有交给 mate（${unassigned
    .slice(0, 5)
    .map((task) => task.id)
    .join('、')}）。先派出去，或明确写清为什么还没派。`
}

/** single-group：指定群内未派 ready + 该群 blocked（blocked 且本回合没发 lead 时提醒上行询问）。 */
function groupScopeText(ctx, agent, tasks, group, sentToLead) {
  let groupIds
  if (group) {
    groupIds = new Set([group])
  } else {
    const name = teammateName(ctx, agent)
    if (!name) return ''
    groupIds = new Set(tasks.filter((task) => task.kind === 'group' && task.owner === name).map((task) => task.id))
  }
  const inOwnGroup = (task) => task.group !== null && groupIds.has(task.group)
  const texts = []
  const blocked = tasks.filter((task) => inOwnGroup(task) && task.status === 'blocked')
  if (blocked.length > 0 && !sentToLead) {
    texts.push(
      `回合结束前：本群有 ${blocked.length} 条 blocked 任务（${blocked
        .slice(0, 5)
        .map((task) => task.id)
        .join('、')}），本回合没有把阻塞发给 lead。先用 send_message 向 lead 发一条结构化询问再结束：背景（卡在哪一步、谁在等）、已确认（有命令/退出码/产物支撑的事实）、待定（要 lead 拍板的点）、选项（每个做法的代价、能否反悔、你的建议）、影响（不决定会卡住哪些任务）。等 lead 答复后再继续。`,
    )
  }
  const unassigned = tasks.filter(
    (task) => task.kind !== 'group' && !task.owner && task.status === 'ready' && inOwnGroup(task),
  )
  if (unassigned.length > 0) {
    texts.push(
      `回合结束前：本群还有 ${unassigned.length} 条 ready 任务没有派给 hand（${unassigned
        .slice(0, 5)
        .map((task) => task.id)
        .join('、')}）。派下去，或写清在等什么。`,
    )
  }
  return texts.join('\n\n')
}

/** single-task 回合结束的固定要求：hand 交接行。 */
const HAND_HANDOVER = '交回时必须带结论、证据（命令/退出码/产物）、未解决项；没达标就继续修，或写清卡在哪、等谁。'

/** single-task：本会话名下 running 任务。 */
function taskScopeText(ctx, agent, tasks) {
  const sessionId = typeof agent?.id === 'string' ? agent.id : ''
  if (!sessionId) return ''
  const name = teammateName(ctx, agent)
  const running = tasks.filter((task) => task.status === 'running' && ownsBySession(task, sessionId, name))
  if (running.length === 0) return ''
  return `回合结束前：任务表还有 ${running.length} 个进行中的任务（${running
    .slice(0, 5)
    .map((task) => task.id)
    .join('、')}）。`
}

/** mate 回合结束的固定要求：无未派、无 blocked 时也要带上，合并进同一条 steer。 */
const MATE_EVIDENCE = '交回前必须给真实测试证据：命令 + 退出码 + 产物路径；自述不算达标。'

/** captain 回合结束的固定要求：拍板与驳回要留档，无未派群时也要带上。 */
const CAPTAIN_LOGBOOK = '回合结束前：用 bsf-logbook 记录本轮决策与边界（拍板 / 驳回 / 跨群契约变化）。'
/** mate 回合结束的固定要求：与证据行合并成同一条 steer。 */
const MATE_LOGBOOK = '回合结束前：用 bsf-logbook 记录本群进度与结论（做了什么 / 证据 / 剩下什么）。'

/** 回合结束时的检查文案；后缀按档位选，未定档只查本会话 running、不注入 logbook 行。 */
function turnCheckText(ctx, role, agent, sentToLead) {
  const board = readBoard()
  const tasks = Array.isArray(board?.tasks) ? board.tasks : []
  const { mode, group, source } = workModeState(agent, role)
  let base = ''
  if (source === 'explicit' && mode === 'cross-group') base = captainScopeText(tasks)
  else if (source === 'explicit' && mode === 'single-group') base = groupScopeText(ctx, agent, tasks, group, sentToLead)
  else base = taskScopeText(ctx, agent, tasks)
  if (source !== 'explicit') return base ? [base, HAND_HANDOVER].join('\n\n') : ''
  if (mode === 'cross-group') return [base, CAPTAIN_LOGBOOK].filter(Boolean).join('\n\n')
  if (mode === 'single-group') return [base, MATE_EVIDENCE, MATE_LOGBOOK].filter(Boolean).join('\n\n')
  return [base, HAND_HANDOVER].filter(Boolean).join('\n\n')
}

export function installRoleHooks(ctx, config = {}) {
  pluginCtx = ctx
  const identityEnabled = config.identity !== false
  const turnCheckEnabled = config.turnCheck !== false
  const guardEnabled = config.guard !== false
  const skillLayersEnabled = config.skillLayers !== false
  const steered = new Map()
  /** 本会话已通过 skill 工具加载过的技能名（agent.id → Set）；压缩重锚与回合提示读它。 */
  const loadedSkills = new Map()
  /** 本回合内已向 lead 发过 send_message 的 agent；每次 turn-stopping 消费并清空。 */
  const uplinkSent = new Set()
  /** C2 交回格式提醒计数（agent.id → 次数），同一 hand 最多拦 2 次。 */
  const handReminders = new Map()

  /** 把已加载技能写进每步重发的 bsf:skill-anchor 系统段；空则摘掉该段。 */
  function refreshSkillAnchor(agent) {
    if (!agent?.ctx) return
    const text = skillAnchorText(loadedSkills.get(agent?.id) ?? new Set())
    if (!text) {
      removeSection(ctx, agent, 'bsf:skill-anchor')
      return
    }
    const section = { name: 'bsf:skill-anchor', order: 675, text }
    if (!registerSection(ctx, agent, section)) installPreStepFallback(ctx, agent?.id ?? 'unknown', text)
  }

  // 技能目录按层裁剪：dsh-tool-skill 在每个 step 的 agent/pre-step 里现算目录消息；
  // prepend 让我们位于其外层，await next() 后改最终消息。只改文本、不动 source.entries。
  onEvent(
    ctx,
    'agent/pre-step',
    async ({ agent, messages }, next) => {
      const decision = await next()
      if (!skillLayersEnabled || decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      if (!agent) return decision
      const role = classify(ctx, agent)
      // LA-017：默认档也按角色裁技能目录；原来只在 explicit 时裁，hand 默认档仍看到 6 个管理技能。
      const { mode, source } = workModeState(agent, role)
      const filterRole = source === 'explicit' ? (MODE_ROLE[mode] ?? role) : role
      const filtered = filterSkillMessages(decision.messages, HIDDEN_SKILLS[filterRole] ?? [])
      return filtered === undefined ? decision : { ...decision, messages: filtered }
    },
    { prepend: true },
  )

  onEvent(ctx, 'agent/created', ({ agent }) => {
    // agent/created 时 subagent runtime owner 尚未就绪，classify 只能退回 hand；
    // 延迟到 runtime 就绪后再判档与注入，否则 mate 会拿到 hand 档与 hand 权限面
    // （test-mate-72e 实测：探针判 mate、权限层判 hand 的根因）。
    setTimeout(() => {
      const role = classify(ctx, agent)
      // 真隐藏需要 provider 在插件 apply 期注册进目标 scope；agent/created 时动态注册会破坏该 agent，
      // 故默认关闭，只保留按角色路由指引。开启仅用于实验：config.skillFilter = true。
      if (config.skillFilter === true) installSkillFilter(ctx, agent, role)
      if (!identityEnabled) return
      const text = initialInjectionText(ctx, agent)
      if (!text) return
      registerModeSection(agent, text)
    }, 800)
  })

  onEvent(ctx, 'agent/turn-stopping', ({ agent, turn }) => {
    if (!turnCheckEnabled) return
    const role = classify(ctx, agent)
    const sentToLead = uplinkSent.has(agent) // 本回合是否发过 send_message（hand 交回提醒也读它，消费前读）
    uplinkSent.delete(agent)
    // hand 结束回合没给父 send_message 时，插件代它投递回执（结构保证，不靠模型自觉）；
    // 与下面的 steer 文案相互独立，不进频控。turn 取自事件负载，用于无任务 hand 的回合去重。
    if (role === 'hand') handAutoReturn(ctx, agent, sentToLead, turn)
    // 回避提醒按「本回合自己动手次数」判断，必须在 turnCheckWithMateDispatch 清零 self 前读。
    const selfThisTurn = turnCounts.get(agent?.id ?? 'unknown')?.self ?? 0
    const baseText = turnCheckWithMateDispatch(() => turnCheckText(ctx, role, agent, sentToLead), role, agent)
    const evade = evadeReminder(agent, selfThisTurn)
    const key = agent?.id ?? 'unknown'
    const now = Date.now()
    const previous = steered.get(key) ?? { count: 0, at: 0 }
    const throttled = previous.count >= 3 || now - previous.at < 600000
    // 原有文案仍走 3 次/10 分钟频控；回避提醒与 hand 交回提醒每会话 1 次、不被该频控吞掉，三者合并成一条 steer。
    const text = [throttled ? '' : baseText, evade, handReturnReminder(role, agent, sentToLead)].filter(Boolean).join('\n\n')
    if (!text) return
    if (!throttled && baseText) steered.set(key, { count: previous.count + 1, at: now })
    try {
      agent.steer(message(text))
    } catch (error) {
      recordError('steer', key, error?.message ?? error)
    }
  })

  onEvent(ctx, 'tools/pre-execute', async (exec, next) => {
    if (exec.agent) countToolCall(exec)
    const role = exec.agent ? classify(ctx, exec.agent) : undefined
    // 上行标记：hand 认「父 mate」全部形态（{target:'lead'|'<mate 名>'}、{agent_id/target_id}、
    // {agent:'<mate 名>'} 剔除自己）；mate 只认发往 lead（{target:'<别的队员>'} 不算上报）。
    const marked =
      Boolean(exec.agent) &&
      String(exec.name ?? '') === 'send_message' &&
      (sendMessageToLead(exec) || (role === 'hand' && sendMessageToParent(exec)))
    if (marked) uplinkSent.add(exec.agent)
    // 上两行：本回合工具计数（subagent/subagent_fork 记派 hand，write/edit/pwsh 等记自己动手）+ 上行标记。
    // 记录本会话加载过的技能：正文是一次性消息，压缩后会丢，靠 bsf:skill-anchor 每步重发名字与口径。
    if (exec.agent && String(exec.name ?? '') === 'skill') {
      const skillName = String((exec.arguments ?? exec.args)?.name ?? '').trim()
      if (skillName) {
        const loaded = loadedSkills.get(exec.agent.id) ?? new Set()
        loaded.add(skillName)
        loadedSkills.set(exec.agent.id, loaded)
        refreshSkillAnchor(exec.agent)
        // 探针：确认 skill 分支真的在实机跑到，以及 agent.ctx 是否可注册 section。
        try {
          mkdirSync(HOOK_STATE_DIR, { recursive: true })
          appendFileSync(
            join(HOOK_STATE_DIR, 'skill-anchor-probe.jsonl'),
            `${JSON.stringify({
              at: new Date().toISOString(),
              sessionId: exec.agent?.id ?? null,
              skill: skillName,
              hasCtx: Boolean(exec.agent?.ctx?.systemPrompt?.section),
            })}\n`,
            'utf8',
          )
        } catch (error) {
          recordError('skill-anchor-probe', exec.agent?.id ?? 'unknown', error?.message ?? error)
        }
      }
    }
    if (!guardEnabled) return next()
    const name = String(exec.name ?? '')
    const args = exec.arguments ?? exec.args
    if (role !== 'hand') return role === 'mate' ? matePreExecute(name, args, next) : next()
    // C2（2026-11-19）：交回结构校验。hand 给 lead 的消息缺「结论/证据/未解决项」时先拒，
    // 最多提醒 2 次后放行，避免 model 反复重发把回合卡死。
    // 实机参数有两种形态：`{target:'lead'}`（agent-team 工具）与 `{agent_id:'<lead 会话 id>'}`（子代理通道），都要认。
    const target = String(args?.target ?? '')
    const reachedLead = target === 'lead' || target === '主代理' || (target === '' && Boolean(args?.agent_id || args?.target_id))
    if (name === 'send_message' && reachedLead) {
      const handedBack = String(args?.message ?? '')
      const complete =
        handedBack.includes('结论') &&
        handedBack.includes('未解决项') &&
        (/exit|退出码|exitCode/i.test(handedBack) || /node\s|pwsh|PowerShell/i.test(handedBack))
      if (!complete) {
        const key = exec.agent?.id ?? 'unknown'
        const reminded = handReminders.get(key) ?? 0
        if (reminded < 2) {
          handReminders.set(key, reminded + 1)
          return {
            kind: 'deny',
            reason: '交回格式不全：必须带「结论」「证据（命令 + 退出码 + 产物路径）」「未解决项」三样再发；缺哪样补哪样。',
          }
        }
      }
    }
    const denial = name.startsWith('bf_') ? handToolDenial(name, args) : undefined
    if (denial) return { kind: 'deny', reason: denial }
    if (name.startsWith('bf_')) return next()
    if (!boardWriteTarget(name, args)) return next()
    return {
      kind: 'deny',
      reason:
        '任务表读写都走 bf_*（列 bf_manifest_list；改 bf_manifest_update 的 status/evidence；归档与 acceptance 归 mate）。',
    }
  })
}

/** 探针：把分类事实写入 role-probe.jsonl，用于复核角色判定。 */
export function installRoleProbe(ctx) {
  onEvent(ctx, 'agent/created', ({ agent, source }) => {
    // agent/created fires before the subagent runtime owner exists, so
    // classify() there has no root and always fell back to hand. Re-run once
    // the runtime has settled; only the probe is delayed, not role decisions.
    setTimeout(() => {
      const facts = { at: new Date().toISOString(), source, sessionId: agent?.id ?? null }
      try {
        const role = classify(ctx, agent)
        const subagents = getService(ctx, 'subagents')
        const name = subagents?.namesOf?.(agent)?.self
        facts.team = role === 'captain' ? null : { role, name: name ?? null }
      } catch (error) {
        facts.teamError = String(error?.message ?? error)
        recordError('role-probe', 'team', error?.message ?? error)
      }
      try {
        const roots = getService(ctx, 'agents')?.roots?.() ?? []
        facts.isRoot = roots.includes(agent)
      } catch (error) {
        recordError('role-probe', 'is-root', error?.message ?? error)
      }
      facts.role = classify(ctx, agent)
      try {
        appendFileSync(
          ROLE_PROBE_PATH,
          JSON.stringify(facts) + '\n',
          'utf8',
        )
      } catch (error) {
        recordError('role-probe', ROLE_PROBE_PATH, error?.message ?? error)
      }
      }, 800)
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 身份段 / mate 认领拦截 / 回合派 hand 计数（2026-12-01 新增）
// 这些函数固定追加在文件尾：docs/design/hooks/HOOKS.md 用 file:line 引用本文件，
// 上面的行号必须保持不动，所以新代码不插进正文区（函数声明在本模块内可从任意位置调用）。
// ─────────────────────────────────────────────────────────────────────────────

/** 结构角色 → 身份段文件；captain 的身份段与 cross-group 档正文是同一个文件，拼接时只留一份。 */
const IDENTITY_FILE = {
  captain: `${HOOK_DIR}/captain-charter.md`,
  mate: `${HOOK_DIR}/mate-duties.md`,
  hand: `${HOOK_DIR}/hand-duties.md`,
}

/** 身份段正文：role 无对应文件、或与档正文是同一文件（captain + cross-group）时返回空串。 */
function identityText(role, mode) {
  const file = IDENTITY_FILE[role]
  if (!file || file === WORK_MODE_FILE[mode]) return ''
  return hookText(file)
}

/** mate 认领/写 owner 的统一拒绝理由（用户 2026-12-01 拍板：只拦认领这一刀，不拦命令与写文件）。 */
const MATE_CLAIM_DENY = 'mate 不认领任务：派活用 subagent，任务 owner 写 hand:<hand 会话 id 前 8 位>；认领归 hand。'

/**
 * mate 的 tools/pre-execute 分支：bf_manifest_claim 一律拒绝；
 * bf_manifest_add / bf_manifest_update 带 owner 且不以 hand: 开头时拒绝（owner 只能 hand:<前缀> 或留空）。
 */
function matePreExecute(name, args, next) {
  const owner = args?.owner === undefined || args?.owner === null ? '' : String(args.owner).trim()
  if (name === 'bf_manifest_claim') return { kind: 'deny', reason: MATE_CLAIM_DENY }
  if ((name === 'bf_manifest_add' || name === 'bf_manifest_update') && owner && !owner.startsWith('hand:'))
    return { kind: 'deny', reason: MATE_CLAIM_DENY }
  return next()
}

/** 每 agent 本回合的工具调用计数：hand = 派 hand 次数，self = 自己动手次数；turn-stopping 读后清零。 */
const turnCounts = new Map()
const TURN_HAND_TOOLS = new Set(['subagent', 'subagent_fork'])
const TURN_SELF_TOOLS = new Set(['write', 'edit', 'pwsh', 'bash', 'terminal', 'multi_edit', 'apply_patch'])

function countToolCall(exec) {
  const id = exec?.agent?.id
  const name = String(exec?.name ?? '')
  const bucket = TURN_HAND_TOOLS.has(name) ? 'hand' : TURN_SELF_TOOLS.has(name) ? 'self' : ''
  if (!id || !bucket) return
  const counts = turnCounts.get(id) ?? { hand: 0, self: 0 }
  counts[bucket] += 1
  turnCounts.set(id, counts)
}

/** mate 没派 hand、自己动手时的回合提醒；times = 本回合自己动手次数。 */
function mateHandReminder(times) {
  return `本回合你自己动手 ${times} 次，没有派过 hand。超过 30 秒的活一律派 hand：subagent + owner=hand:<前 8 位>；bf_manifest_claim 不给你用。`
}

/**
 * 回合自检包装：先取原有文案（turnCheckText），再按本回合计数给 mate 追加派 hand 提醒；
 * 两个计数在这里无条件清零（提醒发出、没有提醒、被 3 次/10 分钟频控吞掉，都算本回合结束），下回合重算。
 */
function turnCheckWithMateDispatch(baseText, role, agent) {
  const id = agent?.id ?? 'unknown'
  const counts = turnCounts.get(id) ?? { hand: 0, self: 0 }
  // 只清「自己动手」计数；派 hand 计数保留到本任务结束。等待子代理时 DSH 也会
  // 触发 turn-stopping，原实现无条件清零会把已派记录抹掉、收尾回合误报
  // （test-mate-72c 实测），这里改为任务级累计。
  const selfThisTurn = counts.self
  counts.self = 0
  turnCounts.set(id, counts)
  const text = baseText()
  const reminder = role === 'mate' && counts.hand === 0 && selfThisTurn > 0 ? mateHandReminder(selfThisTurn) : ''
  return [text, reminder].filter(Boolean).join('\n\n')
}

// ─────────────────────────────────────────────────────────────────────────────
// 回避防线（任务 t-mxao5zwo-en）：回避词 + 本回合尝试不足 → 回合结束追加一条提醒。
// 只 steer 不拦截；每会话 1 次；提示文本与 index.js blocked 校验、resident-rules 同一口径。
// 新代码固定追加在文件尾，上面的行号必须保持不动。
// ─────────────────────────────────────────────────────────────────────────────

/** 回避词：命中即视为「遇到问题先声明做不了」。 */
const EVADE_WORDS = ['没有现成工具', '无法完成', '归上游', '不是本项目可改', '做不了', '建议你自己']

/** 回避提醒正文：与 bf_manifest_update 的 blocked 校验同一组四条路径。 */
const EVADE_REMINDER =
  '先去试四条路径（本地源码补丁 / 插件绕行 / 协议兼容 / 替代实现）再决定是否记阻塞；每试一条给命令与退出码'

/** 每会话只提醒 1 次（agent.id → 已提醒标记）。 */
const evadeReminded = new Set()

/** 本回合最后一条 assistant 文本（与 fold-titles.mjs 同法：从后往前找 assistant/message，拼 text 块）。 */
function lastAssistantText(agent) {
  const events = agent?.session?.snapshotEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const content = event?.data?.message?.content
    if (!Array.isArray(content)) return ''
    return content
      .filter((block) => block?.type === 'text')
      .map((block) => block?.text ?? '')
      .join('\n')
      .trim()
  }
  return ''
}

/**
 * 回避提醒判断：最后一条 assistant 文本命中回避词、本回合自己动手 <3 次、本会话未提醒过 → 提醒文本；
 * 否则返回 ''。每会话 1 次，命中即记标记（同一 agent 第二次 turn-stopping 不再追加）。
 */
function evadeReminder(agent, selfThisTurn) {
  const key = agent?.id ?? 'unknown'
  if (evadeReminded.has(key)) return ''
  if (selfThisTurn >= 3) return ''
  const text = lastAssistantText(agent)
  if (!text || !EVADE_WORDS.some((word) => text.includes(word))) return ''
  evadeReminded.add(key)
  return EVADE_REMINDER
}

// ─────────────────────────────────────────────────────────────────────────────
// hand 交回提醒（任务 t-mxasnogz-f6）：本回合名下有 running 任务却没发 send_message
// → 回合结束追加一条提醒。只提醒不拦截；每会话 1 次；与既有提醒合并成同一条 steer。
// 结算通知在父已释放时会被静默丢弃（dsh-subagent/lib/index.js:2182-2196），send_message 才能唤醒 mate。
// 新代码固定追加在文件尾，上面的行号必须保持不动。
// ─────────────────────────────────────────────────────────────────────────────

/** hand 交回提醒正文。 */
const HAND_RETURN_REMINDER =
  '交回必须 send_message 给派你的 mate；只结束回合等于让 mate 收不到（结算通知在父已释放时会被丢弃）'

/** 每会话只提醒 1 次（agent.id → 已提醒标记）。 */
const handReturnReminded = new Set()

/** 只认 owner 严格等于 hand:<本会话 id 前 8 位>；owner===会话 id 是另一种写法，不归本提醒管。 */
function ownsAsHandPrefix(task, sessionId) {
  const owner = String(task?.owner ?? '').trim()
  if (!owner || !sessionId) return false
  const prefix = sessionId.slice(0, 8)
  return prefix.length > 0 && owner === `hand:${prefix}`
}

/**
 * hand 交回提醒判断：role 是 hand、本回合没发过 send_message、名下（owner=hand:<前 8 位>）
 * 存在 running 任务、本会话未提醒过 → 提醒文本；否则返回 ''。命中即记标记。
 */
function handReturnReminder(role, agent, sentThisTurn) {
  if (role !== 'hand') return ''
  if (sentThisTurn) return ''
  const sessionId = typeof agent?.id === 'string' ? agent.id : ''
  if (!sessionId) return ''
  if (handReturnReminded.has(sessionId)) return ''
  const board = readBoard()
  const tasks = Array.isArray(board?.tasks) ? board.tasks : []
  if (!tasks.some((task) => task?.status === 'running' && ownsAsHandPrefix(task, sessionId))) return ''
  handReturnReminded.add(sessionId)
  return HAND_RETURN_REMINDER
}

// ─────────────────────────────────────────────────────────────────────────────
// sendMessageToLead 的实现（任务 t-mxatihwl-fb：补第三种实机形态 {agent:'<mate 名>'}）。
// 按文件尾约定追加，上方行号保持不动（HOOKS.md 引用 roles.mjs:407 / :848）。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * send_message 是否发往 lead。实机三种形态：
 * 1. {target:'lead'}；
 * 2. {target 为空, agent_id:<lead 会话 id>} 或 {target 为空, target_id:...}；
 * 3. {agent:'<mate 名>'}：agent 为非空字符串（trim 后），且不等于自己
 *    （不是 exec.agent.id，也不是 exec.agent.session.header.name）。
 */
function sendMessageIsUplink(exec) {
  const args = exec?.arguments ?? {}
  const target = String(args.target ?? '')
  if (target === 'lead') return true
  if (target === '' && Boolean(args.agent_id || args.target_id)) return true
  const agent = typeof args.agent === 'string' ? args.agent.trim() : ''
  if (!agent) return false
  const self = exec?.agent
  if (agent === String(self?.id ?? '')) return false
  const ownName = self?.session?.header?.name
  if (typeof ownName === 'string' && ownName !== '' && agent === ownName.trim()) return false
  return true
}

// ─────────────────────────────────────────────────────────────────────────────
// handAutoReturn（任务 t-mxatnyqj-fc / t-mxav1hwk-fn）：hand 结束回合并未 send_message 给父时，
// 插件代它向父 mate followup 一条回执（起新回合唤醒 mate）。结构保证，不靠模型自觉；
// 每 hand 每任务 / 每回合只代发一次。新代码固定追加在文件尾，上面的行号必须保持不动。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 已代发记录：
 *   - 本 hand 名下有 running 任务 → `${hand 会话 id}|${任务 id}`（同一任务只代发一次）；
 *   - 没有任务 → `${hand 会话 id}|${回合 key}`（同一回合只代发一次）。
 * 无任务分支是 t-mxav1hwk-fn 的 live 缺陷修复：探针 hand（以及实机临时 hand）不建任务表任务，
 * 旧实现先按 running 任务过滤、running.length===0 直接 return，整条代发被跳过。
 */
const autoReturnSent = new Set()

/**
 * 本回合的回合 key，取「最后 turn 号」，按可靠性顺序试：
 *   1. turn-stopping 事件负载里的 turn：dsh-agent/src/runtime-types.ts:419 声明
 *      payload { agent, turn, signal }，dsh-agent-loop/src/agent.ts:403 在 turn/start（:343）
 *      之后、turn/end（:429）之前派发，所以它就是当前回合号；
 *   2. 会话对象上的 turn 字段（header.turn / session.turn / session.currentTurn）：
 *      实机 Session 没有这些 getter（dsh-session/src/types.ts:97-138 的 SessionHeader 无 turn），
 *      留着兼容旧版本与其他调用方；
 *   3. snapshotEvents() 里最后一个带数字 turn 的事件：turn/start、turn/end、
 *      assistant/message 的 data.turn（dsh-session/src/types.ts:296/305/352）；
 *   4. 退到 turn/start / turn/end 的 seq；
 *   5. 全取不到才用 Date.now()。fallback 条件：会话对象上没有 turn 字段，且事件里既没有
 *      数字 turn 也没有 turn/start、turn/end（异常/早期失败回合）。此时无法区分两个回合：
 *      同一毫秒内两次 turn-stopping 视为同回合（只代发一次），跨毫秒会各发一次。
 */
function lastTurnKey(agent, turn) {
  if (typeof turn === 'number' && Number.isFinite(turn)) return `turn:${turn}`
  for (const value of [agent?.session?.header?.turn, agent?.session?.turn, agent?.session?.currentTurn]) {
    if (typeof value === 'number' && Number.isFinite(value)) return `turn:${value}`
  }
  const events = agent?.session?.snapshotEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const value = events[index]?.data?.turn ?? events[index]?.turn
    if (typeof value === 'number' && Number.isFinite(value)) return `turn:${value}`
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'turn/start' && event?.type !== 'turn/end') continue
    if (typeof event?.seq === 'number' && Number.isFinite(event.seq)) return `seq:${event.seq}`
  }
  return `at:${Date.now()}`
}

/**
 * send_message 是否发给父 mate（hand 只有一个上级）。认这些形态：
 * target 非空（'lead' 或 mate 名）、agent_id / target_id 非空、agent 非空且非自己。
 */
function sendMessageToParent(exec) {
  const args = exec?.arguments ?? exec?.args ?? {}
  if (String(args?.target ?? '').trim() !== '') return true
  return sendMessageIsUplink(exec)
}

/**
 * hand 回合结束的代发回执：本回合没发过给父的 send_message、能取到最后一条 assistant 文本、
 * 父会话存在且 followup 可用 → 父 followup 一条回执。不要求本 hand 名下有 running 任务：
 * 探针 hand 与实机临时 hand 都不建任务，旧前置会把整条代发跳过。
 * 取不到文本 / 父不存在都记 errors（不静默）；同一 hand 同一任务 / 同一回合只发一次。
 */
function handAutoReturn(ctx, agent, sentToParent, turn) {
  if (sentToParent) return
  const sessionId = typeof agent?.id === 'string' ? agent.id : ''
  if (!sessionId) return
  const board = readBoard()
  const tasks = Array.isArray(board?.tasks) ? board.tasks : []
  const running = tasks.filter((task) => task?.status === 'running' && ownsAsHandPrefix(task, sessionId))
  const key = running.length > 0 ? `${sessionId}|${running[0].id}` : `${sessionId}|${lastTurnKey(agent, turn)}`
  if (autoReturnSent.has(key)) return
  const parentId = agent?.session?.header?.parentSession?.id ?? agent?.session?.header?.parentSession
  const summary = lastAssistantText(agent)
  if (!summary) {
    recordError('hand-auto-return', String(parentId ?? sessionId), '最后一条 assistant 文本为空，无内容可回执')
    return
  }
  const parent = getService(ctx, 'agents')?.get?.(parentId)
  if (!parent || typeof parent.followup !== 'function') {
    recordError('hand-auto-return', String(parentId), '父会话不存在或 followup 不可用')
    return
  }
  autoReturnSent.add(key)
  const receipt = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: `【自动回执·hand 未 send_message 给父】${summary}` }],
    source: { kind: 'blacksailflow' },
  }
  try {
    parent.followup(receipt)
  } catch (error) {
    recordError('hand-auto-return', String(parentId), `followup 调用失败：${error?.message ?? error}`)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ORDERS 注入（任务 t-mxatnyqj-fc，bsf:orders@655）：用户现行指令每轮可见。
// 唯一来源 <REPO_DIR>/docs/ORDERS.md 的「## 现行清单」表格；captain 维护正文。
// 进程内缓存一次：文件变化需重启宿主才生效（section 只在 apply 期注册一次）。
// ─────────────────────────────────────────────────────────────────────────────

/** 指令台账路径：仓库 docs/ORDERS.md（REPO_DIR 来自 paths.mjs）。 */
const ORDERS_FILE = `${REPO_DIR}/docs/ORDERS.md`
/** 缺失/空时的降级文本：让「没有台账」本身每轮可见，不静默。 */
const ORDERS_FALLBACK = '无现行指令台账'
let ordersCache

/**
 * ORDERS.md「## 现行清单」到下一个 `## ` 标题之间的表格行（保留表头与 O-N 行，去首尾空行）。
 * 文件不存在或抽取为空 → recordError('orders', 路径, 'ORDERS.md 缺失或空') 并返回降级文本。
 */
export function ordersText() {
  if (ordersCache !== undefined) return ordersCache
  try {
    const lines = readFileSync(ORDERS_FILE, 'utf8').split(/\r?\n/)
    const start = lines.findIndex((line) => line.startsWith('## 现行清单'))
    if (start < 0) throw new Error('缺「## 现行清单」标题')
    const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
    const table = lines
      .slice(start + 1, end < 0 ? lines.length : end)
      .filter((line) => line.trim().startsWith('|'))
      .join('\n')
      .trim()
    if (!table) throw new Error('现行清单表格为空')
    ordersCache = table
  } catch (error) {
    recordError('orders', ORDERS_FILE, 'ORDERS.md 缺失或空')
    ordersCache = ORDERS_FALLBACK
  }
  return ordersCache
}
