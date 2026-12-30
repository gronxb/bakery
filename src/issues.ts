import { workflow, scope } from './workflow.ts'
export interface GitIssue {
  number: number
  title: string
  url: string
  state: string
  status?: { name: string }
  stateReason?: string
  updatedAt?: string
  body?: string
  repository: { nameWithOwner: string }
  labels: { nodes: { name: string }[] }
  assignees: { nodes: { login: string }[] }
  parent?: { url: string; number?: number; repository?: { nameWithOwner: string } }
  subIssues: { totalCount: number }
}
export type Ticket = ReturnType<typeof ticket> & { sync?: string; version?: string }
export function ticket(i: GitIssue) {
  const labels = i.labels.nodes.map((l) => l.name)
  const tags = labels.map((s) =>
    s
      .toLowerCase()
      .replace(/^status\s*:\s*/, '')
      .replace(/[-_]/g, ' '),
  )
  const assignments = labels.map((l) => l.toLowerCase()).filter((l) => l.startsWith('bakery:assign:'))
  const state = assignments.length > 1 ? 'conflict' : workflow(labels)
  if (state === 'running') tags.push('in progress')
  if (state === 'ready') tags.push('todo')
  if (['blocked', 'conflict'].includes(state)) tags.push('blocked')
  if (['review', 'train', 'verify', 'verified'].includes(state)) tags.push('review')
  const githubStatus = i.status?.name ?? null
  const reason = i.stateReason?.toUpperCase()
  const closed =
    reason === 'NOT_PLANNED'
      ? 'Not planned'
      : reason === 'DUPLICATE'
        ? 'Duplicate'
        : githubStatus === 'Not planned' || githubStatus === 'Duplicate'
          ? githubStatus
          : 'Done'
  const native =
    githubStatus === 'In progress'
      ? 'In Progress'
      : githubStatus === 'In review'
        ? 'Review'
        : ['Draft', 'Backlog', 'Todo'].includes(githubStatus)
          ? githubStatus
          : null
  const stage =
    i.state === 'CLOSED'
      ? closed
      : tags.includes('blocked')
        ? 'Blocked'
        : !i.parent && state==='running' ? 'In Progress'
        : !i.parent && state==='review' ? 'Review'
        : (native ??
          ['Review', 'In Progress', 'Todo'].find((s) => tags.includes(s.toLowerCase())) ??
          'Backlog')
  const group =
    i.state === 'CLOSED' ? 'Closed' : ['Todo', 'Backlog', 'Draft'].includes(stage) ? 'Open' : 'Active'
  const priorities = labels.filter((s) => /^(priority[: -]+)?p[0-4]$/i.test(s))
  return {
    repo: i.repository.nameWithOwner,
    number: i.number,
    url: i.url,
    title: i.title,
    revision: i.updatedAt,
    stage,
    githubStatus,
    stateReason: reason ?? null,
    workflow: state,
    assign: assignments.length === 1 ? assignments[0].slice('bakery:assign:'.length) : null,
    scope: scope(i.body),
    group,
    labels,
    priority: priorities.join(' / ') || null,
    owners: i.assignees.nodes.map((a) => a.login),
    parent: i.parent,
    children: i.subIssues.totalCount,
  }
}

export function search(rows: Ticket[], query = '', group?: string, tree = false) {
  const term = query.trim().toLowerCase()
  if (tree && !term && !group) return rows
  return rows.filter(
    (r) =>
      (!group || group === r.group) &&
      (term
        ? ['#' + r.number, r.title, r.stage, r.githubStatus, ...r.owners, ...r.labels]
            .join(' ')
            .toLowerCase()
            .includes(term)
        : !r.parent),
  )
}

export function overlay(row, edit) {
  if (!edit) return row
  const patch = JSON.parse(edit.patch)
  const labels =
    'priority' in patch ? row.labels.filter((l) => !/^(priority[: -]+)?p[0-4]$/i.test(l)) : row.labels
  if (patch.priority) labels.push(patch.priority)
  return {
    ...row,
    ...patch,
    labels,
    version: edit.version,
    sync: edit.base === row.revision ? 'pending' : 'conflict',
    remoteTitle: row.title,
    remotePriority: row.priority,
  }
}
export function mergePatch(row, prior, input) {
  const patch = { ...JSON.parse(prior?.patch ?? '{}'), ...input }
  for (const field of Object.keys(patch)) if (patch[field] === row[field]) delete patch[field]
  return patch
}

// Re-read the boundary second. GitHub can update several issues at the same timestamp.
export function changedSince(snapshot: { data: Ticket[]; full?: number }, now: number) {
  if (
    !snapshot?.full ||
    snapshot.data[0]?.githubStatus === undefined ||
    now < snapshot.full ||
    now - snapshot.full >= 6 * 3600000
  )
    return
  const latest = snapshot.data.reduce((max, row) => Math.max(max, Date.parse(row.revision)), 0)
  if (latest > 0) return new Date(latest - 1000).toISOString()
}

// Linking a child does not necessarily update its parent's updatedAt.
export function affectedParents(before: Ticket[], changes: Ticket[]) {
  const previous = new Map(before.map((row) => [row.number, row]))
  const touched = new Set(changes.map((row) => row.number))
  const parents = new Set<number>()
  for (const row of changes) {
    const old = previous.get(row.number)
    if (old?.parent?.url === row.parent?.url && old?.group === row.group && old?.revision === row.revision)
      continue
    for (const parent of [old?.parent, row.parent]) {
      if (
        parent?.repository?.nameWithOwner.toLowerCase() === row.repo.toLowerCase() &&
        parent.number &&
        !touched.has(parent.number)
      )
        parents.add(parent.number)
    }
  }
  return [...parents]
}

// A follow-up read can be newer than the delta. Only merge counts into the prior revision.
export function parentCounts(before: Ticket[], updates: Ticket[]) {
  const current = new Map(before.map((item) => [item.number, item]))
  return updates.flatMap((item) => {
    const prior = current.get(item.number)
    return prior && prior.children !== item.children ? [{ ...prior, children: item.children }] : []
  })
}

export function issueTree(rows: Ticket[]) {
  const children = new Map<string, Ticket[]>()
  const roots: Ticket[] = []
  for (const row of rows) {
    if (!row.parent) roots.push(row)
    else {
      const key = row.parent.url
      if (!children.has(key)) children.set(key, [])
      children.get(key).push(row)
    }
  }
  return { roots, children }
}

export type LiveIssueEntry = {
  stage: 'In Progress' | 'Review' | 'Blocked'
  sync: string
}

export type LiveIssueOverlay = Record<number, LiveIssueEntry>

const ACTIVE_STAGE_RANK: Record<string, number> = {
  'In Progress': 3,
  Review: 2,
  Blocked: 1,
}

export function overlayFromLiveState(
  input: {
    reservations?: readonly { number: number; owner: string; expires: number; candidate?: string }[]
    direct?: {
      batches?: readonly {
        id: string
        issues: readonly number[]
        state: string
        blockReason?: string
        checks?: readonly { outcome: string }[]
      }[]
      candidates?: readonly { number: number; state: string; batchId?: string }[]
    } | null
    team?: { work?: readonly { issue?: number; number?: number }[] } | null
  } | null | undefined,
  now = Date.now(),
): LiveIssueOverlay {
  if (!input) return {}
  const map: LiveIssueOverlay = {}
  const setEntry = (num: number | undefined, entry: LiveIssueEntry) => {
    if (!Number.isInteger(num) || (num as number) <= 0) return
    const key = num as number
    const prev = map[key]
    if (!prev || (ACTIVE_STAGE_RANK[entry.stage] ?? 0) >= (ACTIVE_STAGE_RANK[prev.stage] ?? 0)) {
      map[key] = entry
    }
  }

  for (const w of input.team?.work ?? []) {
    if (typeof w.issue === 'number') setEntry(w.issue, { stage: 'Review', sync: 'in review' })
  }

  const batchById = new Map((input.direct?.batches ?? []).map((b) => [b.id, b]))
  for (const c of input.direct?.candidates ?? []) {
    if (c.state === 'blocked') {
      setEntry(c.number, { stage: 'Blocked', sync: 'queue blocked' })
    } else if (c.state === 'batched') {
      const b = c.batchId ? batchById.get(c.batchId) : undefined
      if (b?.blockReason) {
        setEntry(c.number, { stage: 'Blocked', sync: 'queue blocked' })
      } else if (b?.state === 'publishing') {
        setEntry(c.number, { stage: 'Review', sync: 'landing' })
      } else if (b?.checks?.some((ch) => ch.outcome === 'active')) {
        setEntry(c.number, { stage: 'Review', sync: 'verifying' })
      } else {
        setEntry(c.number, { stage: 'Review', sync: 'in queue' })
      }
    } else if (c.state === 'queued') {
      setEntry(c.number, { stage: 'Review', sync: 'queued' })
    } else if (c.state === 'landed' || c.state === 'complete') {
      setEntry(c.number, { stage: 'Review', sync: 'landed' })
    }
  }

  for (const r of input.reservations ?? []) {
    if (r.candidate) continue
    const label = r.owner.split('@')[0]
    if (r.expires <= now) {
      setEntry(r.number, { stage: 'Blocked', sync: 'expired · ' + label })
    } else {
      setEntry(r.number, { stage: 'In Progress', sync: 'building · ' + label })
    }
  }

  return map
}

// Project live local coordinator state onto GitHub issue rows for display without mutating GitHub SSoT
// or clobbering Closed issues / local draft badges. Open parents roll up active sub-issues cleanly
// so Open / Active / Closed counts reflect actual live work with zero double counting.
export function applyLiveIssueState(rows: Ticket[], overlayState: LiveIssueOverlay): Ticket[] {
  if (!rows.length) return rows
  const hasOverlay = Object.keys(overlayState).length > 0
  const updated = rows.map((row) => {
    if (row.group === 'Closed') return row
    const live = hasOverlay ? overlayState[row.number] : undefined
    if (!live) return row
    const keepDraftSync = row.sync === 'pending' || row.sync === 'conflict'
    return {
      ...row,
      stage: live.stage,
      group: 'Active',
      sync: keepDraftSync ? row.sync : live.sync,
    }
  })

  // Roll up active open children to their open ancestor(s) without changing Closed issues.
  const activeChildrenByParent = new Map<string, { count: number; topStage: string }>()
  for (const row of updated) {
    if (row.group !== 'Active' || !row.parent?.url) continue
    const prev = activeChildrenByParent.get(row.parent.url)
    const rank = ACTIVE_STAGE_RANK[row.stage] ?? 0
    if (!prev) {
      activeChildrenByParent.set(row.parent.url, { count: 1, topStage: row.stage })
    } else {
      const topStage = rank > (ACTIVE_STAGE_RANK[prev.topStage] ?? 0) ? row.stage : prev.topStage
      activeChildrenByParent.set(row.parent.url, { count: prev.count + 1, topStage })
    }
  }
  if (!activeChildrenByParent.size) return updated

  return updated.map((row) => {
    if (row.group === 'Closed') return row
    const childInfo = activeChildrenByParent.get(row.url)
    if (!childInfo) return row
    const keepDraftSync = row.sync === 'pending' || row.sync === 'conflict'
    const nextStage = row.group === 'Active' ? row.stage : childInfo.topStage
    const nextSync = keepDraftSync || row.sync ? row.sync : childInfo.count + ' active'
    return {
      ...row,
      stage: nextStage,
      group: 'Active',
      sync: nextSync,
    }
  })
}
