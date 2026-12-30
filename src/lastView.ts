export type LastViewGroup = 'Open' | 'Active' | 'Closed' | 'Queue'
export type LastViewQueueTab = 'Next' | 'Fleet' | 'Pull requests' | 'Issues' | 'Plan'

export type LastView = {
  repo: string
  group: LastViewGroup
  queueTab: LastViewQueueTab
}

export const LAST_VIEW_KEY = 'ui/last-view'

const GROUPS = new Set<LastViewGroup>(['Open', 'Active', 'Closed', 'Queue'])
const QUEUE_TABS = new Set<LastViewQueueTab>(['Next', 'Fleet', 'Pull requests', 'Issues', 'Plan'])
const REPO = /^[\w-]+\/[\w.-]+$/

export function normalizeLastView(value: unknown, allowQueue = true): LastView | null {
  if (!value || typeof value !== 'object') return null
  const input = value as Record<string, unknown>
  const repo = typeof input.repo === 'string' ? input.repo.trim() : ''
  if (!repo || !REPO.test(repo) || /\/\.{1,2}$/.test(repo)) return null
  const rawGroup = typeof input.group === 'string' ? input.group : 'Open'
  const parsedGroup: LastViewGroup = GROUPS.has(rawGroup as LastViewGroup)
    ? (rawGroup as LastViewGroup)
    : 'Open'
  const group: LastViewGroup = !allowQueue && parsedGroup === 'Queue' ? 'Open' : parsedGroup
  const rawTab = typeof input.queueTab === 'string' ? input.queueTab : 'Next'
  const queueTab: LastViewQueueTab = QUEUE_TABS.has(rawTab as LastViewQueueTab)
    ? (rawTab as LastViewQueueTab)
    : 'Next'
  return { repo, group, queueTab }
}

export function sameLastView(a: LastView | null, b: LastView | null): boolean {
  if (!a || !b) return a === b
  return a.repo === b.repo && a.group === b.group && a.queueTab === b.queueTab
}
