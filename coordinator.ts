import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { auth, api, createLabel } from './auth.ts'
import { repository, publicGet } from './github.ts'
import type { Ticket } from './src/issues.ts'
import { row } from './src/mobileData.ts'
import { frame } from './swarm.ts'
import { database } from './engine.ts'
import { dataDir } from './paths.ts'
import { plan, reservations } from './queue.ts'
import { overview, gate } from './delivery.ts'
import { coordinatorLabel } from './setup.ts'
import { ensureLabels, designated } from './labels.ts'

type Args = {
  repo: string
  account?: string
  capability?: string
  number?: number
  limit?: number
  owner?: string
  scope?: Ticket['scope']
  requestId?: string
  revision?: string
  fence?: string
  apply?: boolean
  stopped?: boolean
}
let db: DatabaseSync
function coordinator(repo: string) {
  if (process.env.BAKERY_COORDINATOR?.toLowerCase() !== repo) return null
  if (!db) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    db = new DatabaseSync(join(dataDir, 'coordination.sqlite'))
    db.exec('PRAGMA busy_timeout=5000')
  }
  return reservations(db, repo)
}

export async function liveIssues(root: string, get: (path: string) => Promise<any>) {
  const rows: Ticket[] = []
  for (let page = 1; ; page++) {
    const batch = await get(root + '/issues?state=open&sort=created&direction=asc&per_page=100&page=' + page)
    for (const item of batch) if (!item.pull_request) rows.push(row(item))
    if (batch.length < 100) break
  }
  const missing = new Set(rows.flatMap((r) => r.scope?.dependsOn ?? []))
  for (const item of rows) missing.delete(item.number)
  if (missing.size > 100) throw Error('Too many unresolved dependencies. Split the queue.')
  for (const n of missing) {
    const issue = await get(root + '/issues/' + n)
    if (!issue.pull_request) rows.push(row(issue))
  }
  return rows
}

export async function coordinate(action: string, args: Args): Promise<unknown> {
  const repo = args.repo.toLowerCase()
  repository(repo)
  const { id } = await auth('status')
  if (args.account && args.account !== (id || 'public')) throw Error('Account changed. Reopen Bakery.')
  const get = (path: string) => (id ? api(id, path) : publicGet(path))
  const root = 'repos/' + repo
  if (action === 'labels') {
    if (args.apply && (!id || process.env.BAKERY_LABEL_REPO?.toLowerCase() !== repo))
      throw Error('Label provisioning requires sign-in and explicit BAKERY_LABEL_REPO.')
    return ensureLabels(repo, get, args.apply ? (path, label) => createLabel(id, path, label) : undefined)
  }
  if (action === 'assign') {
    const path = root + '/issues/' + args.number
    const issue = await get(path)
    if (issue.pull_request || issue.state !== 'open' || issue.updated_at !== args.revision)
      throw Error('Refresh the open issue before assigning.')
    const name = 'bakery:assign:' + args.capability
    const assigned = issue.labels.filter((l) => l.name.toLowerCase().startsWith('bakery:assign:'))
    if (assigned.length === 1 && assigned[0].name.toLowerCase() === name)
      return { intent: args.capability, existing: true, dispatched: false }
    if (assigned.length) throw Error('Resolve the existing assignment on GitHub.')
    if (!args.apply) return { dryRun: true, label: name, number: args.number, dispatched: false }
    if (!id || process.env.BAKERY_ASSIGN_REPO?.toLowerCase() !== repo)
      throw Error('Assignment requires sign-in and BAKERY_ASSIGN_REPO.')
    const label = await get(root + '/labels/' + encodeURIComponent(name))
    if (label.name.toLowerCase() !== name) throw Error('Create the capability label first.')
    const result = await createLabel(id, path + '/labels', { labels: [label.name] })
    if (!result.some((l) => l.name === label.name))
      throw Error('Assignment not confirmed. Refresh the issue.')
    return { intent: args.capability, number: args.number, dispatched: false }
  }
  if (action === 'gate') return gate(get, repo, args.number)
  const configured = coordinator(repo)
  let local: ReturnType<typeof coordinator> = null
  // Never select work from a local draft or a stale search result.
  async function loadBoard(): Promise<Dashboard> {
    const store = database(id)
    const key = repo + '/coordination'
    const started = Date.now()
    let snapshot: { rows: Ticket[]; delivery: Awaited<ReturnType<typeof overview>> }
    try {
      if (configured && (await designated(repo, get, coordinatorLabel()))) local = configured
      const rows = await liveIssues(root, get)
      const delivery = await overview(get, repo)
      snapshot = { rows, delivery }
    } catch (error) {
      if ((await auth('status')).id !== id) throw Error('Account changed')
      const cache = store.cached(key)
      const prior = cache ?? store.cached(repo + '/issues')
      const rows: Ticket[] = cache?.data.rows ?? prior?.data ?? []
      return {
        repo,
        stale: true as const,
        truncated: false,
        synced: prior ? Number(prior.synced) : null,
        authority: 'offline',
        next: 'refresh_required',
        error: error.message,
        canMerge: false,
        canApprove: false,
        ready: [],
        held: rows.filter((r) => r.group !== 'Closed').map((r) => ({ ...r, reason: 'refresh_required' })),
        pulls: [],
        reservations: [],
      }
    }
    if ((await auth('status')).id !== id) throw Error('Account changed')
    store.remember(key, started, snapshot)
    return dashboard(
      repo,
      local ? 'local-coordinator-only' : 'recommendation-only',
      snapshot.delivery,
      snapshot.rows,
      local?.list() ?? [],
      args.limit ?? 8,
    )
  }
  if (action === 'next' || action === 'swarm') {
    const board = await loadBoard()
    return action === 'next' ? board : frame(board, args.limit ?? 6)
  }
  local =
    configured && (action === 'release' || (await designated(repo, get, coordinatorLabel())))
      ? configured
      : null
  if (!local) throw Error('Use the designated BAKERY_COORDINATOR for this repository.')
  if (action === 'release') {
    if (!args.stopped) throw Error('Confirm the worker has stopped.')
    return local.finish(args.number, args.fence, true)
  }
  const rows = await liveIssues(root, get)
  const claims = local.list()
  const authority = 'local-coordinator-only'
  const path = root + '/issues/' + args.number
  const [issue, timeline, blockers] = await Promise.all([
    get(path),
    get(path + '/timeline?per_page=100'),
    get(path + '/dependencies/blocked_by?per_page=100'),
  ])
  const live = row(issue)
  const index = rows.findIndex((r) => r.number === args.number)
  if (
    index < 0 ||
    issue.pull_request ||
    live.repo.toLowerCase() !== repo ||
    live.revision !== args.revision ||
    live.group !== 'Open' ||
    live.stage !== 'Todo' ||
    live.workflow !== 'ready' ||
    live.children ||
    live.owners.length ||
    !live.scope ||
    blockers.length >= 100 ||
    blockers.some((b) => b.state !== 'closed')
  )
    throw Error('Issue or dependencies changed. Reconcile on GitHub.')
  if (
    timeline.length >= 100 ||
    timeline.some((event) => event.source?.issue?.pull_request && event.source.issue.state !== 'closed')
  )
    throw Error('Review linked pull requests or incomplete history before claiming.')
  rows[index] = live
  if ((await auth('status')).id !== id) throw Error('Account changed')
  if (!(await designated(repo, get, coordinatorLabel()))) throw Error('Coordinator changed')
  if (action === 'renew') {
    const own = claims.find((c) => c.number === args.number && c.fence === args.fence)
    if (!own || own.revision !== args.revision)
      throw Error('Reservation conflicted. Stop work and reconcile.')
    return local.finish(args.number, args.fence, false, rows)
  }
  if (action !== 'claim') throw Error('Unknown operation')
  return {
    authority,
    ...local.claim(rows, args.number, args.owner, args.requestId, args.revision, args.scope),
  }
}

export type Dashboard =
  | ReturnType<typeof dashboard>
  | {
      repo: string
      stale: true
      truncated: false
      synced: number | null
      authority: string
      next: string
      error: string
      canMerge: boolean
      canApprove: boolean
      ready: never[]
      held: (Ticket & { reason: string })[]
      pulls: never[]
      reservations: never[]
    }
export function dashboard(
  repo: string,
  authority: string,
  delivery: Awaited<ReturnType<typeof overview>>,
  rows: Ticket[],
  claims: ReturnType<ReturnType<typeof reservations>['list']>,
  limit: number,
) {
  const { ready, held: waiting } = plan(rows, claims, limit)
  const byNumber = new Map(rows.map((r) => [r.number, r]))
  const held = waiting.map((wait) => ({ ...byNumber.get(wait.number), ...wait }))

  const main = delivery.main.state
  const next =
    main === 'failed' || main === 'cancelled'
      ? 'restore_main_ci'
      : main !== 'passed'
        ? 'inspect_main_ci'
        : delivery.pulls.some((p) => !p.draft)
          ? 'inspect_pull_gates'
          : ready.length
            ? 'claim_scoped_work'
            : 'triage'
  return {
    repo,
    authority,
    next,
    stale: false as const,
    synced: Date.now(),
    canApprove: false,
    canMerge: false,
    ...delivery,
    ready,
    held,
    reservations: claims.map(({ fence, ...c }) => ({
      ...c,
      conflicted: !rows.some(
        (r) =>
          r.number === c.number &&
          r.revision === c.revision &&
          r.workflow === 'ready' &&
          r.group === 'Open' &&
          !r.owners.length,
      ),
    })),
  }
}
