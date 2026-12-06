/**
 * DSH 适配层：blacksailflow 运行时对 DSH 内部 seam 的唯一访问点。
 *
 * 为什么要这一层：事件名、服务名、systemPrompt section 契约都是 DSH 内部实现，
 * 上游一改名插件就断。这里集中做三件事：
 *   1. 能力探测（probeCapabilities）——事件/服务存在性 + DSH 版本，落 capability.json；
 *   2. 带降级的注册（onEvent / getService / registerSection）——不可用返回 false/undefined 并记 errors，不抛；
 *   3. 错误可见（recordError）——所有缺失/失败进 errors 并即时落盘，不再 catch 后静默。
 *
 * 实测事实（本机 DSH 0.2.2-rc.5，app.asar 解包源码）：
 *   - Cordis 4.1.0 的 inject 只有两种形态：数组、name→intercept config 映射
 *     （@deepseek-ai/cordis/src/registry.ts:71-86 resolve()；fiber.ts:242-249）。
 *     没有 {required, optional} 标记；inject 里的每个名字都是硬依赖，缺失时插件
 *     fiber 停在 PENDING、apply 不执行（fiber.ts:617-628 _refresh）。所以「哪些服务
 *     可以缺」只能在 apply 里探测，不能靠 inject 声明。
 *   - ctx.on 返回 disposer（可调用函数；cordis/src/events.ts:294-307），ctx.effect
 *     返回 disposer 并在插件卸载时自动清理（fiber.ts:421-424）。
 *   - systemPrompt.section 返回「the exact Cordis effect disposer」，同一 scope 内
 *     重名抛错，scoped section 覆盖 global 同名（dsh-system-prompt/src/index.ts:478-494）。
 *   - DSH 没有运行时事件名数组：事件清单只以 TypeScript `interface Events` 的声明合并
 *     存在于 @deepseek-ai/dsh-agent/src/runtime-types.ts:291/310/351/418、
 *     @deepseek-ai/dsh-tools/src/events.ts:18、@deepseek-ai/dsh-session/src/index.ts:79。
 *     因此事件存在性只能用「在 ctx 上注册是否成功」作为 probe（probe: 'registration'）：
 *     注册成功不等于宿主会发出该事件，apply 期无法证明。
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DSH_HOME, HOOK_STATE_DIR } from './paths.mjs'

/** 依赖清单（design-07 §2.2）：事件 6 项、服务 8 项、注入 seam 2 项。 */
export const DEPENDENCY_EVENTS = [
  'agent/pre-step',
  'session/event',
  'agent/created',
  'agent/turn-stopping',
  'agent/status',
  'tools/pre-execute',
]
export const DEPENDENCY_SERVICES = [
  'tools',
  'goals',
  'systemPrompt',
  'subagents',
  'agents',
  'agentTeams',
  'sessionTitle',
  'skills',
]
export const DEPENDENCY_SEAMS = ['systemPrompt.section', 'ctx.tools.register']

const CAPABILITY_PATH = join(HOOK_STATE_DIR, 'capability.json')
/** section 注册探针：与 roles.mjs 原 recordSections 同路径同格式。 */
const SYSTEM_SECTIONS_PATH = join(HOOK_STATE_DIR, 'system-sections.jsonl')

const PROBE_NOTE =
  '事件存在性 = 在 ctx 上注册是否成功（probe=registration）。DSH 运行时没有导出事件名清单，' +
  '事件名只以 TypeScript interface Events 声明存在；注册成功不等于宿主会发出该事件，apply 期无法证明。'

/** 内存快照：probe 填充，recordError 追加 errors 并即时落盘。 */
const snapshot = {
  at: null,
  source: 'ctx-registration',
  note: PROBE_NOTE,
  dsh: { version: 'unknown', source: 'unknown' },
  events: {},
  services: {},
  sections: { registered: 0, failed: 0 },
  inject: { required: [], missing: [] },
  dependencies: {
    events: [...DEPENDENCY_EVENTS],
    services: [...DEPENDENCY_SERVICES],
    seams: [...DEPENDENCY_SEAMS],
  },
  errors: [],
}

/** errors 去重：同一 (kind, name, message) 只记一条，防刷屏。 */
const seenErrors = new Set()
/** 服务缺失只记一次：getService 每回合都可能被调用。 */
const missingServices = new Set()
/** 每个 scope 的 section disposer：key → (name → dispose)。 */
const sectionDisposers = new Map()

const textOf = (error) => String(error?.message ?? error ?? 'unknown error')

/** 读 JSON；失败记 errors 并返回 undefined（探测链的降级值）。 */
function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    recordError('dsh-version', file, `cannot read json: ${textOf(error)}`)
    return undefined
  }
}

/**
 * 落盘能力快照：<DSH_HOME>/blacksailflow/capability.json。
 * errors 字段始终存在；失败只 console.error，不抛（探测类写入失败不能拖垮插件）。
 */
export function writeCapabilitySnapshot(value) {
  const data = value ?? snapshot
  if (!Array.isArray(data.errors)) data.errors = []
  try {
    mkdirSync(HOOK_STATE_DIR, { recursive: true })
    writeFileSync(CAPABILITY_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  } catch (error) {
    console.error('[blacksailflow] capability snapshot write failed:', textOf(error))
  }
  return data
}

/** 追加一条错误到内存快照并即时落盘；返回是否真的记录（去重后可能为 false）。 */
export function recordError(kind, name, message) {
  const entry = { at: new Date().toISOString(), kind: String(kind), name: String(name), message: textOf(message) }
  const key = `${entry.kind}|${entry.name}|${entry.message}`
  if (seenErrors.has(key)) return false
  seenErrors.add(key)
  snapshot.errors.push(entry)
  writeCapabilitySnapshot(snapshot)
  return true
}

/**
 * DSH 版本探测，优先级（逐级记 source）：
 *   1. 环境变量 DSH_VERSION / DSH_DESKTOP_VERSION
 *   2. process.resourcesPath/runtime/primary-runtime/runtime.json 的 desktopVersion
 *   3. <DSH_HOME>/dsh-runtimes/dsh-primary-runtime/runtime.json 的 desktopVersion
 *   4. <DSH_HOME>/profiles/<name>/package.json 里 @deepseek-ai/dsh-hook-protocol 的版本
 * 全部取不到写 unknown 并记 errors。
 */
export function resolveDshVersion() {
  for (const name of ['DSH_VERSION', 'DSH_DESKTOP_VERSION']) {
    const value = process.env[name]
    if (typeof value === 'string' && value.trim() !== '') return { version: value.trim(), source: `env:${name}` }
  }
  const attempts = ['env:DSH_VERSION|DSH_DESKTOP_VERSION']
  const resources = process.resourcesPath
  if (typeof resources === 'string' && resources !== '') {
    const file = join(resources, 'runtime', 'primary-runtime', 'runtime.json')
    const version = readJsonFile(file)?.desktopVersion
    if (version) return { version: String(version), source: file }
    attempts.push(file)
  }
  const runtimeFile = join(DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'runtime.json')
  const runtimeVersion = readJsonFile(runtimeFile)?.desktopVersion
  if (runtimeVersion) return { version: String(runtimeVersion), source: runtimeFile }
  attempts.push(runtimeFile)
  try {
    const profiles = readdirSync(join(DSH_HOME, 'profiles'), { withFileTypes: true }).filter((entry) => entry.isDirectory())
    for (const entry of profiles) {
      const file = join(DSH_HOME, 'profiles', entry.name, 'package.json')
      const pkg = readJsonFile(file)
      const version = pkg?.dependencies?.['@deepseek-ai/dsh-hook-protocol'] ?? pkg?.devDependencies?.['@deepseek-ai/dsh-hook-protocol']
      if (version) return { version: String(version).replace(/^[~^]/, ''), source: file }
    }
    attempts.push(join(DSH_HOME, 'profiles', '*', 'package.json'))
  } catch (error) {
    recordError('dsh-version', 'profiles', `cannot list profiles: ${textOf(error)}`)
  }
  recordError('dsh-version', 'probe', `version unknown; tried: ${attempts.join(' | ')}`)
  return { version: 'unknown', source: 'unknown' }
}

/** 事件探针：在 ctx 上注册一次再立即 dispose；成功只证明「可注册」，不证明宿主会发出。 */
function probeEvent(ctx, name) {
  if (typeof ctx?.on !== 'function') return { exists: false, probe: 'registration', error: 'ctx.on is unavailable' }
  try {
    const dispose = ctx.on(name, () => {})
    if (typeof dispose === 'function') {
      try {
        dispose()
      } catch (error) {
        return { exists: false, probe: 'registration', error: `dispose failed: ${textOf(error)}` }
      }
    }
    return { exists: true, probe: 'registration' }
  } catch (error) {
    return { exists: false, probe: 'registration', error: textOf(error) }
  }
}

/**
 * 能力快照：填充模块级 snapshot 并返回同一对象（后续 recordError 继续追加到同一 errors 数组）。
 * 探测失败的事件/服务逐条记 errors。
 */
export function probeCapabilities(ctx) {
  snapshot.at = new Date().toISOString()
  snapshot.source = 'ctx-registration'
  snapshot.note = PROBE_NOTE
  snapshot.dsh = resolveDshVersion()
  snapshot.events = {}
  snapshot.services = {}
  for (const name of DEPENDENCY_EVENTS) {
    const result = probeEvent(ctx, name)
    snapshot.events[name] = result
    if (!result.exists) recordError('event', name, result.error ?? 'registration failed')
  }
  for (const name of DEPENDENCY_SERVICES) {
    let exists = false
    try {
      exists = typeof ctx?.get === 'function' && ctx.get(name) !== undefined
    } catch (error) {
      recordError('service', name, textOf(error))
    }
    snapshot.services[name] = { exists }
  }
  writeCapabilitySnapshot(snapshot)
  return snapshot
}

/**
 * 注册事件监听；保持 ctx.effect(() => ctx.on(...)) 的 dispose 语义（插件卸载时自动清理）。
 * 事件不可注册时记 errors 并返回 false（不抛），调用方据此走降级路径。
 */
export function onEvent(ctx, name, handler, options) {
  if (typeof ctx?.on !== 'function' || typeof ctx?.effect !== 'function') {
    recordError('event', name, 'ctx.on or ctx.effect is unavailable')
    return false
  }
  try {
    ctx.effect(() => ctx.on(name, handler, options))
    return true
  } catch (error) {
    recordError('event', name, `registration failed: ${textOf(error)}`)
    return false
  }
}

/** 取服务：缺失返回 undefined 并记 errors（同名只记一次）。 */
export function getService(ctx, name) {
  let value
  try {
    value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch (error) {
    recordError('service', name, textOf(error))
    return undefined
  }
  if (value === undefined && !missingServices.has(name)) {
    missingServices.add(name)
    recordError('service', name, `service "${name}" is not available`)
  }
  return value
}

/** 探针：追加一行 section 注册记录（与 roles.mjs 原 recordSections 同格式）。 */
function recordSectionProbe(agentId, sections) {
  const names = sections.map((section) => ({
    name: section.name,
    order: section.order,
    bytes: Buffer.byteLength(String(section.text ?? ''), 'utf8'),
  }))
  try {
    mkdirSync(HOOK_STATE_DIR, { recursive: true })
    appendFileSync(SYSTEM_SECTIONS_PATH, `${JSON.stringify({ at: new Date().toISOString(), agentId, names })}\n`, 'utf8')
  } catch (error) {
    recordError('section-probe', String(agentId), textOf(error))
  }
}

/**
 * 注册 section：先 dispose 同一 scope 内的同名旧 section，再注册。
 * agent 为 null/undefined 时注册到全局 scope（disposer 键 '(global)'）。
 * 失败记 errors 返回 false；成功返回 true 并写 system-sections.jsonl 探针。
 */
export function registerSection(ctx, agent, section) {
  const target = agent?.ctx ?? ctx
  const key = agent?.id ?? '(global)'
  const name = section?.name ?? 'unknown'
  if (typeof target?.systemPrompt?.section !== 'function') {
    recordError('section', name, `systemPrompt.section is unavailable in scope ${key}`)
    snapshot.sections.failed += 1
    return false
  }
  const byName = sectionDisposers.get(key) ?? new Map()
  const previous = byName.get(name)
  if (typeof previous === 'function') {
    try {
      previous()
    } catch (error) {
      recordError('section', name, `dispose of previous section failed: ${textOf(error)}`)
    }
    byName.delete(name)
  }
  try {
    byName.set(name, target.systemPrompt.section(section))
    sectionDisposers.set(key, byName)
    snapshot.sections.registered += 1
    recordSectionProbe(key, [section])
    return true
  } catch (error) {
    snapshot.sections.failed += 1
    recordError('section', name, textOf(error))
    return false
  }
}

/** 摘掉同一 scope 内的同名 section（技能重锚文本为空时用）；不存在返回 false。 */
export function removeSection(ctx, agent, name) {
  const key = agent?.id ?? '(global)'
  const byName = sectionDisposers.get(key)
  const dispose = byName?.get(name)
  if (typeof dispose !== 'function') return false
  try {
    dispose()
  } catch (error) {
    recordError('section', name, `dispose failed: ${textOf(error)}`)
  }
  byName.delete(name)
  return true
}

/** 当前内存快照（测试与 apply 末尾落盘用）。 */
export function currentCapability() {
  return snapshot
}
