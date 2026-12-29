import { issueTrack } from './triage.ts'
import { bakeNative } from './bakeNative.ts'
import { planTrains } from './train.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { auth, api, createLabel } from './auth.ts'
import { repository, publicGet } from './github.ts'
import type { Ticket } from './src/issues.ts'
import { row } from './src/mobileData.ts'
import { inspections, type Inspection } from './inspection.ts'
import { frame } from './swarm.ts'
import { database } from './engine.ts'
import { dataDir } from './paths.ts'
import { plan, reservations, pullLinks, validClaim } from './queue.ts'
import { overview, gate, openPulls } from './delivery.ts'
import { coordinatorLabel } from './setup.ts'
import { ensureLabels, designated } from './labels.ts'

export const previewLimit = 16

type Args = {
  repo: string
  ifApproved?: readonly number[]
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
  head?: string
  base?: string
  outcome?: 'inspected' | 'blocked' | 'released'
  evidence?: string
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
    await createLabel(id, path + '/labels', { labels: [label.name] })
    const current = (await get(path)).labels.filter((l) => l.name.toLowerCase().startsWith('bakery:assign:'))
    if (current.length !== 1 || current[0].name.toLowerCase() !== name)
      throw Error('Assignment not confirmed. Refresh the issue.')
    return { intent: args.capability, number: args.number, dispatched: false }
  }
  if (action === 'train') {
    if (repo !== bakeNative || !id) throw Error('Sign in and select a repository with a train policy.')
    const snapshot = await overview(get, repo, repository(repo, id))
    if (snapshot.truncated || (await auth('status')).id !== id) throw Error('Refresh the train snapshot.')
    const { branch, main, pulls } = snapshot
    if (args.ifApproved?.some(n => !pulls.some(p => p.number === n))) throw Error('Refresh open PRs.')
    return planTrains(pulls, { branch, sha: main.sha, state: main.state }, [], args.ifApproved)
  }
  if (action === 'gate') return gate(get, repo, args.number, id ? repository(repo, id) : undefined)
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
      const delivery = await overview(get, repo, id ? repository(repo, id) : undefined)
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
      local ? inspections(db, repo).list() : [],
    )
  }
  if (action === 'next' || action === 'swarm') {
    const board = await loadBoard()
    return action === 'next' ? board : frame(board, args.limit ?? 6)
  }
  const releasingPull = action === 'finish_pull' && args.outcome === 'released'
  local =
    configured && (action === 'release' || releasingPull || (await designated(repo, get, coordinatorLabel())))
      ? configured
      : null
  if (!local) throw Error('Use the designated BAKERY_COORDINATOR for this repository.')
  if (action === 'claim_pull' || action === 'finish_pull') {
    const ledger = inspections(db, repo)
    const { number, fence, outcome, evidence, owner, requestId, head, base } = args
    if (action === 'finish_pull' && !args.stopped) throw Error('Confirm the worker has stopped.')
    if (releasingPull)
      return ledger.finish({ number, fence, owner, requestId, stopped: true, outcome, evidence })
    if (!id) throw Error('Sign in to verify the pull request.')
    const pr = await get(root + '/pulls/' + number)
    if (pr.state !== 'open' || pr.number !== number || (await auth('status')).id !== id)
      throw Error('PR or account changed. Reconcile before continuing.')
    const live = { number, head: pr.head.sha, base: pr.base.sha }
    if (action === 'claim_pull') return ledger.claim({ number, head, base, owner, requestId }, live)
    return ledger.finish({ number, fence, stopped: true, outcome, evidence }, live)
  }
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
  if (!id) throw Error('Sign in to verify pull request links before claiming.')
  const pulls = await openPulls(get, repo, repository(repo, id))
  if (pulls.truncated) throw Error('Incomplete PR links. Reconcile before claiming.')
  rows[index] = live
  const linked = pullLinks(pulls.rows, rows)
  if ((await auth('status')).id !== id) throw Error('Account changed')
  if (!(await designated(repo, get, coordinatorLabel()))) throw Error('Coordinator changed')
  if (action === 'renew') {
    const own = claims.find((c) => c.number === args.number && c.fence === args.fence)
    if (!own || own.revision !== args.revision)
      throw Error('Reservation conflicted. Stop work and reconcile.')
    return local.finish(args.number, args.fence, false, rows, linked)
  }
  if (action !== 'claim') throw Error('Unknown operation')
  return {
    authority,
    ...local.claim(rows, args.number, args.owner, args.requestId, args.revision, args.scope, linked),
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
  records: Inspection[] = [],
) {
  const pulls = delivery.pulls.map(({ files, ...p }) => {
    const inspection = records.find(
      (r) =>
        r.number === p.number &&
        (r.outcome === 'active' || (r.head === p.head && r.base === p.base && r.expires > Date.now())),
    )
    if (!inspection) return { ...p, inspection: null }
    const nextAction =
      inspection.outcome === 'active'
        ? inspection.expires <= Date.now() || p.head !== inspection.head || p.base !== inspection.base
          ? 'Reconcile owner'
          : 'In review'
        : inspection.outcome === 'blocked'
          ? 'Resolve blocker'
          : 'Check evidence'
    return { ...p, inspection, nextAction }
  })
  const linked = pullLinks(delivery.pulls, rows)
  const { ready: candidates, held: waiting } = plan(rows, claims, delivery.truncated ? 0 : limit, linked)
  if (delivery.truncated)
    for (const item of waiting) if (item.reason === 'capacity') item.reason = 'verify_pr_links'
  const byNumber = new Map(rows.map((r) => [r.number, r]))
  const ready = candidates.map(i => ({ ...i, track: issueTrack(i) }))
  const held = waiting.map(wait => {
    const issue = byNumber.get(wait.number)
    return { ...issue, ...wait, track: issueTrack(issue, wait.reason) }
  })

  const main = delivery.main.state
  const next =
    main === 'failed' || main === 'cancelled'
      ? 'restore_main_ci'
      : main !== 'passed'
        ? 'inspect_main_ci'
        : pulls.some(
              (p) =>
                !p.inspection && p.nextAction !== 'Parked' &&
                (!p.draft ||
                  p.blocker ||
                  ['FAILURE', 'ERROR'].includes(p.ci) ||
                  p.review === 'CHANGES_REQUESTED'),
            )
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
    pulls,
    ready,
    held,
    reservations: claims.map((claim) => {
      const { fence, ...visible } = claim
      return { ...visible, conflicted: delivery.truncated || !validClaim(rows, claim, claims, linked) }
    }),
  }
}
