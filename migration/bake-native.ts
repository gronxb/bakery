import type { GitIssue } from '../src/issues.ts'
type Mapping = Record<string, {status: string; parents: number[]; child: number | null; conditions: string[]; matches: number[]}>
export const repo = 'gronxb/bake-native'
const sources = [351, 702, 738, 1158, 1159, 1160, 1161, 1162, 1163, 1164, 1165, 1166, 1167, 1168, 1170]
const links = [
  [460, 1160],
  [532, 1159],
  [970, 1159],
]
const normalize = (s) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

export function plan(rows, issues: GitIssue[], previous: Mapping = {}) {
  const byNumber = new Map(issues.map((i) => [i.number, i]))
  const ids = new Set(rows.map((r) => r.id))
  if (!rows.length || ids.size !== rows.length || !ids.has('F1'))
    throw Error('Invalid ledger or duplicate keys')
  const local = (i) => i?.repository.nameWithOwner === repo
  const used = new Map()
  const mapping: Mapping = {}
  function candidate(key, parents, child, title?: string, conditions = []) {
    const matches = title
      ? issues.filter((i) => normalize(i.title) === normalize(title)).map((i) => i.number)
      : []
    const parent = parents.length === 1 ? byNumber.get(parents[0]) : null
    const item = byNumber.get(child)
    const entry = { parents, child, conditions, matches }
    const old = previous[key]
    if (old && (old.child !== child || String(old.parents) !== String(parents)))
      throw Error('Mapping changed: ' + key)
    let status
    if (!parent) status = 'review-parent'
    else if (!local(parent) || (child && !local(item))) status = 'missing-or-foreign'
    else if (parent.state !== 'OPEN' || (child && item.state !== 'OPEN')) status = 'closed'
    else if (item?.parent) status = item.parent.url === parent.url ? 'already-linked' : 'other-parent'
    else if (parent.parent || parent.number === child) status = 'review-hierarchy'
    else if (matches.length) status = 'possible-duplicate'
    else {
      const count = used.get(parent.number) ?? parent.subIssues.totalCount
      status = count >= 100 ? 'full' : child ? 'review-link' : 'review-new'
      if (count < 100) used.set(parent.number, count + 1)
    }
    mapping[key] = { ...entry, status }
  }
  for (const [child, parent] of links) candidate('issue-' + child, [parent], child)
  for (const r of rows.filter(
    (r) => r.section === 'feed' && r.n === 351 && /^F\d+$/.test(r.id) && !r.checked,
  )) {
    const [header, title] = r.label.slice(2).split('** ')
    if (!title || !header.startsWith(r.id + ' ')) throw Error('Unrecognized feed item')
    const parents = [...header.matchAll(/#(\d+)/g)].map((m) => Number(m[1]))
    if (parents.some((n) => !sources.includes(n) || n === 351)) throw Error('Unexpected area')
    const conditions = rows
      .filter((c) => c.section === 'steps' && c.id.startsWith(r.id + '.'))
      .map((c) => c.id)
      .sort()
    candidate(r.id, parents, null, title, conditions)
  }
  if (Object.keys(previous).some((k) => !mapping[k]))
    throw Error('Previous mapping disappeared. Review manually.')
  const originals = sources.map((n) => byNumber.get(n))
  if (!originals.every(local)) throw Error('Missing source issues')
  return {
    repo,
    open: issues.filter((i) => i.state === 'OPEN').length,
    sources: originals.length,
    openSources: originals.filter((i) => i.state === 'OPEN').length,
    emptySources: originals.filter((i) => !i.subIssues.totalCount).length,
    rows: rows.length,
    conditions: Object.values(mapping).flatMap((m) => m.conditions).length,
    mapping,
  }
}
