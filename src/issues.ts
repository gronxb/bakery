import { workflow, scope } from './workflow.ts'
export interface GitIssue {
  number: number
  title: string
  url: string
  state: string
  updatedAt?: string
  body?: string
  repository: { nameWithOwner: string }
  labels: { nodes: { name: string }[] }
  assignees: { nodes: { login: string }[] }
  parent?: { url: string; number?: number; repository?: { nameWithOwner: string } }
  subIssues: { totalCount: number }
}
export type Ticket = ReturnType<typeof ticket> & {sync?: string; version?: string}
export function ticket(i: GitIssue) {
  const labels = i.labels.nodes.map((l) => l.name)
  const tags = labels.map((s) =>
    s
      .toLowerCase()
      .replace(/^status\s*:\s*/, '')
      .replace(/[-_]/g, ' '),
  )
  const assignments = labels.map(l=>l.toLowerCase()).filter(l=>l.startsWith('bakery:assign:'))
  const state = assignments.length > 1 ? 'conflict' : workflow(labels)
  if (state === 'running') tags.push('in progress')
  if (state === 'ready') tags.push('todo')
  if (['blocked', 'conflict'].includes(state)) tags.push('blocked')
  if (['review', 'train', 'verify', 'verified'].includes(state)) tags.push('review')
  const stage =
    i.state === 'CLOSED'
      ? 'Done'
      : (['Blocked', 'Review', 'In Progress', 'Todo'].find((s) => tags.includes(s.toLowerCase())) ??
        'Backlog')
  const group = stage === 'Done' ? 'Closed' : ['Todo', 'Backlog'].includes(stage) ? 'Open' : 'Active'
  const priorities = labels.filter((s) => /^(priority[: -]+)?p[0-4]$/i.test(s))
  return {
    repo: i.repository.nameWithOwner,
    number: i.number,
    url: i.url,
    title: i.title,
    revision: i.updatedAt,
    stage,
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

export function search(rows: Ticket[], query = '', group?: string) {
  const term = query.trim().toLowerCase()
  return rows.filter(
    (r) =>
      (!group || group === r.group) &&
      (term
        ? ['#' + r.number, r.title, r.stage, ...r.owners, ...r.labels].join(' ').toLowerCase().includes(term)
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
  if (!snapshot?.full || now < snapshot.full || now - snapshot.full >= 6 * 3600000) return
  const latest = snapshot.data.reduce((max, row) => Math.max(max, Date.parse(row.revision)), 0)
  if (latest > 0) return new Date(latest - 1000).toISOString()
}
