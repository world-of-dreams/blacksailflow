/**
 * system-prompt/assemble 实测探针（任务 t-mxbmajz0-rr）。
 *
 * 为什么要有它：system/message 记录只能证明「注册过」，不能证明「每次请求都带」。
 * DSH 在每次组装提示词时发 waterfall 事件 system-prompt/assemble（实测源码：
 * @deepseek-ai/dsh-system-prompt/src/index.ts:31，@mode waterfall；
 * 调用点 src/index.ts:684-687），这里只旁听、不改装配结果：
 *   - 必须 await next()，拿到的是最终 assembly；
 *   - 不改 assembly / result 的任何字段，原样 return result；
 *   - 追加一行 JSONL 到 <DSH_HOME>/blacksailflow/prompt-assemble.jsonl（可用 config.path 覆盖）。
 *
 * 实测契约（同源码）：
 *   - assembly.sections 每项是 AssembledSection { name, text, interpolate? }（src/index.ts:93-100），
 *     没有 order 字段；order 只存在于注册前的 PromptSection（src/index.ts:60）。
 *   - context.scope 是 ScopeKey = object（@deepseek-ai/dsh-scope/src/index.ts:15），
 *     实际由 dsh-agent 传入 agent 对象（dsh-agent/src/dispatch.ts:174-176）。
 *   因此真实记录里 sections[].order 为 undefined，JSON 序列化会省略；字段名仍按约定保留。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { onEvent, recordError } from './dsh-adapter.mjs'
import { HOOK_STATE_DIR } from './paths.mjs'

const DEFAULT_PATH = join(HOOK_STATE_DIR, 'prompt-assemble.jsonl')

/**
 * 记录一次最终装配：追加一行 JSONL 并返回记录对象。
 * 只读 finalAssembly；写盘失败向上抛，由 installPromptProbe 的 handler 记 recordError。
 */
export function recordAssembly(finalAssembly, context, options = {}) {
  const path = options.path ?? DEFAULT_PATH
  const sections = finalAssembly.sections.map((section) => ({
    name: section.name,
    order: section.order,
    len: String(section.text ?? '').length,
  }))
  const record = {
    at: new Date().toISOString(),
    scope: String(context?.scope ?? 'global'),
    sections,
    totalLen: sections.reduce((sum, section) => sum + section.len, 0),
    hasResidentRules: sections.some((section) => section.name === 'bsf:resident-rules'),
    hasOrders: sections.some((section) => section.name === 'bsf:orders'),
  }
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

/**
 * 注册 system-prompt/assemble 旁听器。
 * 事件不可注册时 onEvent 已 recordError 并返回 false，这里不抛。
 * 记录失败不得影响装配：catch 后 recordError，仍然原样 return next() 的结果。
 */
export function installPromptProbe(ctx, config = {}) {
  const path = config.path ?? DEFAULT_PATH
  return onEvent(ctx, 'system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    try {
      recordAssembly(result ?? assembly, context, { path })
    } catch (error) {
      recordError('prompt-assemble', path, error)
    }
    return result
  })
}
