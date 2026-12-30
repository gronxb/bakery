import { ticket, search, overlay, mergePatch, changedSince, affectedParents, parentCounts } from './issues.ts'
import { LAST_VIEW_KEY, normalizeLastView } from './lastView.ts'
import { forViewer } from '../markdown.ts'

export async function installedRepos(get) {
  const names = new Set()
  for (let page = 1; ; page++) {
    const { installations } = await get('user/installations?per_page=100&page=' + page)
    for (const installation of installations) {
      if (installation.suspended_at) continue
      for (let next = 1; ; next++) {
        const { repositories } = await get(
          'user/installations/' + installation.id + '/repositories?per_page=100&page=' + next,
        )
        for (const r of repositories) if (r.has_issues) names.add(r.full_name)
        if (repositories.length < 100) break
      }
    }
    if (installations.length < 100) break
  }
  return [...names].sort()
}

export function row(i) {
  return ticket(graphRow(i))
}
function graphRow(i) {
  const repo = i.repository_url.split('/repos/')[1]
  return {
    ...i,
    url: i.html_url,
    repository: { nameWithOwner: repo },
    updatedAt: i.updated_at,
    stateReason: i.state_reason,
    labels: { nodes: i.labels },
    assignees: { nodes: i.assignees },
    state: i.state.toUpperCase(),
    parent: i.parent_issue_url
      ? {
          number: Number(i.parent_issue_url.split('/').pop()),
          url: i.parent_issue_url.replace('api.github.com/repos/', 'github.com/'),
          repository: { nameWithOwner: i.parent_issue_url.split('/repos/')[1].split('/issues/')[0] },
        }
      : null,
    subIssues: { totalCount: i.sub_issues_summary?.total || 0 },
  }
}
export async function pull(repo, number, get, signedIn, since?:string) {
  if (!number) {
    const rows = []
    if (signedIn) {
      for (let page = 1; ; page++) {
        const entries = await get(
          'repos/' + repo + '/issues?state=all&sort=created&direction=asc&per_page=100&page=' + page + (since ? '&since=' + encodeURIComponent(since) : ''),
        )
        rows.push(...entries.filter((i) => !i.pull_request).map(row))
        if (entries.length < 100) break
      }
      return rows
    }
    return (await publicIssues(repo, get)).map(ticket)
  }
  const path = 'repos/' + repo + '/issues/' + number
  const i = await get(path)
  const item = row(i)
  const [children, comments] = await Promise.all([
    item.children ? get(path + '/sub_issues?per_page=100') : [],
    i.comments ? get(path + '/comments?per_page=100&page=' + Math.ceil(i.comments / 100)) : [],
  ])
  return {
    ...item,
    body: i.body || '',
    items: children.map(row),
    comments: comments.slice(-5).map((c) => ({ body: c.body, url: c.html_url })),
  }
}

export async function readMobile(storage, account, get, path, body = undefined) {
  const [action, params = ''] = path.split('?')
  const args = Object.fromEntries(
    params.split('&').map((p) => {
      const [k, v] = p.split('=')
      return [k, decodeURIComponent(v || '')]
    }),
  )
  const prefix = account ? 'github:' + account + ':' : ''
  const db = {
    read: (key) => storage.read(prefix + key),
    write: (key, value) => storage.write(prefix + key, value),
  }
  if (action === 'last-view') {
    if (body) {
      const view = normalizeLastView(body, false)
      if (!view) throw Error('Invalid view.')
      await db.write(LAST_VIEW_KEY, JSON.stringify(view))
      return { view }
    }
    try {
      const saved = await db.read(LAST_VIEW_KEY)
      return { view: saved ? normalizeLastView(JSON.parse(saved), false) : null, initial: '' }
    } catch {
      return { view: null, initial: '' }
    }
  }
  if (action === 'repos' && account) {
    if (args.mode === 'cache') return JSON.parse((await db.read('repositories')) || 'null')
    const result = { data: await installedRepos(get), synced: Date.now() }
    await db.write('repositories', JSON.stringify(result))
    return result
  }
  if (action === 'repos') return { data: JSON.parse((await db.read('recent')) || '[]'), synced: Date.now() }
  const repo = (body?.repo || args.repo).toLowerCase()
  if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw Error('Enter owner/repo')
  const key = repo + '#' + (body?.number || args.number || 'list')
  const pendingKey = repo + '#pending'
  const pending = async () => JSON.parse((await db.read(pendingKey)) || '{}')
  if (body) {
    const edits = await pending()
    const prior = edits[body.number]
    const { data } = JSON.parse(await db.read(key))
    if ((prior?.version ?? data.revision) !== body.version) throw Error('Conflict. Reopen this issue.')
    if (action === 'discard') delete edits[body.number]
    else {
      if (prior && prior.base !== data.revision) throw Error('Conflict. Review the GitHub changes.')
      const patch = mergePatch(data, prior, body.patch)
      if (Object.keys(patch).length)
        edits[body.number] = {
          base: data.revision,
          version: String(Date.now()),
          patch: JSON.stringify(patch),
        }
      else delete edits[body.number]
    }
    await db.write(pendingKey, JSON.stringify(edits))
    return forViewer({ data: overlay(data, edits[body.number]) })
  }
  let snapshot
  if (args.mode === 'cache') {
    const text = await db.read(key)
    if (!text) return null
    snapshot = JSON.parse(text)
  } else {
    const started = Date.now()
    const previous = account && !args.number ? JSON.parse(await db.read(key) || 'null') : null
    const since = changedSince(previous, started)
    const changes = await pull(repo, args.number, get, !!account, since)
    if (since && Array.isArray(changes)) {
      const rows = new Map<number, ReturnType<typeof row>>(previous.data.map(i=>[i.number,i]))
      const parents = []
      for (const number of affectedParents(previous.data, changes)) {
        parents.push(row(await get('repos/' + repo + '/issues/' + number)))
      }
      for (const parent of parentCounts(previous.data,parents)) rows.set(parent.number,parent)
      for (const row of changes) rows.set(row.number,row)
      snapshot = { data: [...rows.values()].sort((a,b)=>a.number-b.number), synced: started, full: previous.full }
    } else snapshot = { data: changes, synced: started, full: started }
    const current = JSON.parse(await db.read(key) || 'null')
    if (current && current.synced > started) snapshot = current
    else await db.write(key, JSON.stringify(snapshot))
    if (!account) {
      const recent = JSON.parse((await db.read('recent')) || '[]')
      await db.write('recent', JSON.stringify([repo, ...recent.filter((r) => r !== repo)]))
    }
  }
  const edits = await pending()
  const view = (i) => (i.repo.toLowerCase() === repo ? overlay(i, edits[i.number]) : i)
  if (action === 'search') return { ...snapshot, data: search(snapshot.data.map(view), args.query, args.group, args.tree === '1') }
  snapshot.data = view(snapshot.data)
  snapshot.data.items = snapshot.data.items.map(view)
  return forViewer(snapshot)
}

export async function publicIssues(repo, get) {
  const rows = []
  for (let page = 1; page <= 10; page++) {
    const result = await get('search/issues?q=repo:' + repo + '+is:issue&per_page=100&page=' + page)
    if (result.total_count > 1000) throw Error('Sign in to sync more than 1,000 issues.')
    if (result.incomplete_results) throw Error('Incomplete GitHub search')
    rows.push(...result.items.map(graphRow))
    if (rows.length >= result.total_count) break
  }
  return rows
}
