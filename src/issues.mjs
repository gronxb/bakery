export function ticket(i) {
  const labels = i.labels.nodes.map((l) => l.name)
  const tags = labels.map((s) =>
    s
      .toLowerCase()
      .replace(/^status\s*:\s*/, '')
      .replace(/[-_]/g, ' '),
  )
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
    group,
    labels,
    priority: priorities.join(' / ') || null,
    owners: i.assignees.nodes.map((a) => a.login),
    parent: i.parent,
    children: i.subIssues.totalCount,
  }
}

export function search(rows, query = '', group) {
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
