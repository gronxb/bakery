import { auth } from './auth.ts'
import { mkdirSync } from 'node:fs'
import { dataDir } from './paths.ts'
import { join } from 'node:path'
import { Store, issueKey } from './sync.ts'
import { read, search, checkRevision } from './domain.ts'
import { parentCounts, affectedParents, changedSince, ticket } from './src/issues.ts'
import { repository, issueNumber, issues, parentSummaries } from './github.ts'

process.umask(0o077)
const stores = new Map()
export function database(account: string): Store {
  if (!stores.has(account)) {
    const dir = join(dataDir, account ? 'github-' + account : 'public')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    stores.set(account, new Store(join(dir, 'issues.sqlite')))
  }
  return stores.get(account)
}
const loading = new Map()
export type RequestArgs = {
  repo?: string
  account?: string
  number?: number
  revision?: string
  tree?: string
  query?: string
  group?: string
  version?: string
  patch?: { title?: string; priority?: string | null }
}
export async function execute(action: string, args: RequestArgs = {}, mode = 'auto') {
  const { id: account } = await auth('status', args.repo)
  if (args.account !== undefined && args.account !== (account || 'public'))
    throw Error('Account changed. Reopen Bakery.')
  const store = database(account)
  const { number, query, group, revision, version, patch } = args
  const repo = args.repo?.toLowerCase()
  if (action !== 'repos') repository(repo)
  const list = action === 'search'
  const detail = !list && action !== 'repos'
  if (detail) issueNumber(number)
  const key = detail ? issueKey({repo, number}) : list ? repo.toLowerCase() + '/issues' : 'repos'
  if (['update', 'set_priority', 'discard'].includes(action)) {
    const data = action === 'discard' ? store.discard(key, version) : store.edit(key, version, patch)
    return { data, local: true }
  }
  async function pull() {
    const start = Date.now()
    if (list && account) {
      const previous = store.cached(key)
      const since = changedSince(previous, start)
      const rows = (await issues(repo, account, since)).map(ticket)
      if (since) {
        const parents = affectedParents(previous.data,rows)
        if (parents.length) rows.push(...parentCounts(previous.data,(await parentSummaries(repo,account,parents)).map(ticket)))
      }
      if ((await auth('status')).id !== account) throw Error('Account changed. Reopen Bakery.')
      store.applyIssues(key, start, rows, since ? previous.full : undefined)
      return
    }
    const data = await read(detail ? 'get' : action, { repo, number, account })
    if ((await auth('status')).id !== account) throw Error('Account changed. Reopen Bakery.')
    store.remember(key, start, data)
  }
  const job = (account || 'public') + ':' + key
  function refresh() {
    if (!loading.has(job))
      loading.set(
        job,
        pull().finally(() => loading.delete(job)),
      )
    return loading.get(job)
  }
  let hit = store.cached(key)
  if (mode === 'cache' && !hit) return null
  if (mode === 'refresh' || !hit) {
    await refresh()
    hit = store.cached(key)
  } else if (mode === 'auto') refresh().catch(() => {})
  let data = hit.data
  if (list) {
    const edits = new Map(
      store.db
        .prepare('SELECT * FROM outbox')
        .all()
        .map((e) => [e.key, e]),
    )
    const rows = data.map((i) => store.overlay(i, edits.get(issueKey(i)) ?? null))
    data = search(rows, query, group, args.tree === '1')
  } else if (detail) {
    checkRevision(data, revision)
    data = store.overlay(data)
    data.items = data.items.map((i) => store.overlay(i))
    if (action === 'get_priority')
      data = { priority: data.priority, revision: data.revision, version: data.version, sync: data.sync }
  }
  return { data, synced: hit.synced }
}
