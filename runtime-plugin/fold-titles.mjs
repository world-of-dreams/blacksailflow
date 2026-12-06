/**
 * Fold-title pass: when a hand (non-Team subagent) goes idle, rewrite its session title
 * to the last assistant text, so the parent's subagent tree row reads "task · result".
 * DSH seam（agent/status、subagents/agentTeams/sessionTitle 服务）走 dsh-adapter.mjs。
 */
import { getService, onEvent, recordError } from './dsh-adapter.mjs'

const FOLD_MAX_CHARS = 100

/** Last assistant text of a session, whitespace-collapsed and capped; '' when there is none. */
const summaryOf = (agent) => {
  const events = agent?.session?.snapshotEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const content = event?.data?.message?.content
    if (!Array.isArray(content)) return ''
    const text = content
      .filter((block) => block?.type === 'text')
      .map((block) => block.text ?? '')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) return ''
    return text.length > FOLD_MAX_CHARS ? `${text.slice(0, FOLD_MAX_CHARS)}…` : text
  }
  return ''
}

export function installFoldTitles(ctx, config = {}) {
  const handled = new Set()
  onEvent(ctx, 'agent/status', ({ agent, status }) => {
    try {
      if (status !== 'idle') return
      if (agent?.session?.header?.origin !== 'subagent') return
      if (!agent.session.header.parentSession) return
      // DSH 0.2.x: every subagent is a descendant of the root Session, so the
      // old Team membership check no longer distinguishes members. Keep the
      // original intent: fold only hands (spawned by a mate), never the direct
      // children of the root (mates) and never the root itself.
      const subagents = getService(ctx, 'subagents')
      if (subagents && typeof subagents.rootOf === 'function') {
        const root = subagents.rootOf(agent)
        if (!root || root.id === agent.id) return
        const name = subagents.namesOf?.(agent)?.self ?? ''
        const directChild = name !== '' && !name.includes('/') && !name.startsWith('session-')
        if (directChild) return
      } else if (getService(ctx, 'agentTeams')?.tryMembership?.(agent) !== undefined) {
        return
      }
      const title = getService(ctx, 'sessionTitle')
      if (!title?.rename) return
      const key = agent.id
      if (handled.has(key)) return
      const summary = summaryOf(agent)
      if (!summary) return
      handled.add(key)
      try {
        title.rename(agent.session, summary)
      } catch (error) {
        recordError('fold-titles', 'rename', error?.message ?? error)
      }
    } catch (error) {
      recordError('fold-titles', 'agent/status', error?.message ?? error)
    }
  })
}
