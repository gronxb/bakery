import { CandidateInvalidError, type candidates as createCandidates } from './candidates.ts'
import type { fleetSlots as createFleetSlots } from './fleet.ts'
import { advance, boundRead, completeDelivery } from './lifecycle.ts'
import { verificationSlices } from './triage.ts'
import { capacityFull, team, type Member } from './team.ts'
import { issueTrack } from './triage.ts'
import { bakeNative } from './bakeNative.ts'
import { planTrains } from './train.ts'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { moveStage, type StageIO } from './stage.ts'
import { auth, api, createLabel, patchStatus, removeStage } from './auth.ts'
import { repository, publicGet } from './github.ts'
import type { Ticket } from './src/issues.ts'
import { overlayFromLiveState, type LiveIssueOverlay } from './src/issues.ts'
import { row } from './src/mobileData.ts'
import { inspections, type Inspection } from './inspection.ts'
import { frame } from './swarm.ts'
import { runtimeStatus, type RuntimeInfo } from './runtime.ts'
import { WORKER_FEATURES } from './worker.ts'
import { database } from './engine.ts'
import { dataDir } from './paths.ts'
import { plan, reservations, pullLinks, validClaim, matchesTask, type Claim } from './queue.ts'
import {
  branchTip,
  checks,
  mainChecks,
  mainPushQueue,
  overview,
  gate,
  openPulls,
  type MainPushQueueStatus,
} from './delivery.ts'
import { coordinatorLabel, configuredFor } from './setup.ts'
import { ensureLabels, designated } from './labels.ts'

export function liveIssueOverlay(
  repository: string,
  now = Date.now(),
  dbPath = join(dataDir, 'coordination.sqlite'),
): LiveIssueOverlay {
  if (!existsSync(dbPath)) return {}
  const repo = repository.toLowerCase()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=5000')
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name),
    )
    const activeReservations = tables.has('reservations')
      ? (
          db.prepare('SELECT payload FROM reservations WHERE repo=? AND released=0').all(repo) as { payload: string }[]
        ).map((r) => JSON.parse(String(r.payload)))
      : []
    const allBatches = tables.has('candidate_batches')
      ? (
          db.prepare('SELECT payload FROM candidate_batches WHERE repo=? ORDER BY rowid').all(repo) as {
            payload: string
          }[]
        ).map((r) => JSON.parse(String(r.payload)))
      : []
    const checksList = tables.has('candidate_checks')
      ? (
          db.prepare('SELECT payload FROM candidate_checks WHERE repo=? ORDER BY rowid').all(repo) as {
            payload: string
          }[]
        ).map((r) => JSON.parse(String(r.payload)))
      : []
    const activeBatches = allBatches
      .filter((b) => b.state === 'checking' || b.state === 'publishing')
      .map((b) => ({
        ...b,
        checks: checksList.filter((c) => c.id === b.id && c.head === b.head && c.outcome !== 'released'),
      }))
    const activeCandidates = tables.has('candidates')
      ? (
          db.prepare('SELECT payload FROM candidates WHERE repo=? ORDER BY rowid').all(repo) as { payload: string }[]
        )
          .map((r) => JSON.parse(String(r.payload)))
          .filter((c) => c.state !== 'withdrawn' && Number.isInteger(c.claim?.number))
          .map((c) => ({ number: c.claim.number as number, state: c.state as string, batchId: c.batchId as string | undefined }))
      : []
    const landedIssues = tables.has('landings')
      ? new Set(
          (db.prepare('SELECT issue FROM landings WHERE repo=?').all(repo) as { issue: number }[]).map((r) =>
            Number(r.issue),
          ),
        )
      : new Set<number>()
    const openReports = tables.has('reports')
      ? (
          db.prepare('SELECT payload FROM reports WHERE repo=? ORDER BY rowid').all(repo) as { payload: string }[]
        )
          .map((r) => JSON.parse(String(r.payload)))
          .filter((r) => Number.isInteger(r.issue) && !landedIssues.has(r.issue))
          .map((r) => ({ issue: r.issue as number, number: r.number as number }))
      : []
    return overlayFromLiveState(
      {
        reservations: activeReservations,
        direct: { batches: activeBatches, candidates: activeCandidates },
        team: { work: openReports },
      },
      now,
    )
  } catch {
    return {}
  } finally {
    db.close()
  }
}

export const previewLimit = 16

export function isRepairLabels(labels: readonly string[]): boolean {
  return labels.some((l) => /^(?:bakery:repair|queue:\s*repair)$/i.test(l.trim()))
}

type Args = {
  repo: string
  issueDigest?: string
  revalidate?: boolean
  repair?: boolean
  repairOnly?: boolean
  gates?: ('review' | 'linux' | 'macos' | 'windows')[]
  waitSeconds?: number
  signal?: AbortSignal
  wakeFile?: string
  hours?: number
  landed?: string
  candidate?: string
  count?: number
  role?: Member['role']
  capabilities?: string[]
  verdict?: 'pass' | 'blocked' | 'released'
  kind?: 'issue' | 'check'
  cursor?: number
  seconds?: number
  previousHead?: string
  main?: string
  pull?: number
  ifApproved?: readonly number[]
  account?: string
  mode?: 'cache' | 'live'
  capability?: string
  number?: number
  maxActive?: number | null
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
function coordinator(repo: string, account: string) {
  if (!configuredFor(repo, account)) return null
  if (!db) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    db = new DatabaseSync(join(dataDir, 'coordination.sqlite'))
    db.exec('PRAGMA busy_timeout=5000')
  }
  return reservations(db, repo)
}

export async function liveIssues(root: string, get: (path: string) => Promise<any>, held: number[] = []) {
  const rows: Ticket[] = []
  for (let page = 1; ; page++) {
    const batch = await get(root + '/issues?state=open&sort=created&direction=asc&per_page=100&page=' + page)
    for (const item of batch) if (!item.pull_request) rows.push(row(item))
    if (batch.length < 100) break
  }
  const missing = new Set([...held, ...rows.flatMap((r) => r.scope?.dependsOn ?? [])])
  for (const item of rows) missing.delete(item.number)
  if (missing.size > 100) throw Error('Too many unresolved dependencies. Split the queue.')
  const missingList = [...missing]
  for (let i = 0; i < missingList.length; i += 8) {
    const fetched = await Promise.all(missingList.slice(i, i + 8).map((n) => get(root + '/issues/' + n)))
    for (const issue of fetched) if (!issue.pull_request) rows.push(row(issue))
  }
  return rows
}

export async function confirmEmpty(query: ReturnType<typeof repository>, sha: string) {
  const result = await query(`issues(states:OPEN,first:1){totalCount}
    pullRequests(states:OPEN,first:1){totalCount} defaultBranchRef{target{oid}}`)
  if (
    result.issues?.totalCount !== 0 ||
    result.pullRequests?.totalCount !== 0 ||
    result.defaultBranchRef?.target?.oid !== sha
  )
    throw Error('Repository changed. Refresh before declaring completion.')
}

export function implementationStep(readOnly: boolean) {
  return readOnly
    ? { next: 'reserved', canStart: false, instruction: 'Hold for an authorized start or release after confirming stop.' }
    : { next: 'implement' }
}

export async function coordinate(action: string, args: Args, slot?: string): Promise<unknown> {
  const repo = args.repo.toLowerCase()
  repository(repo)
  const statusInfo = await auth('status', repo)
  const { id, readOnly } = statusInfo
  const directLanding = Boolean(statusInfo.directLanding)
  const directAction = ['candidate_submit', 'integrate'].includes(action)
  if (readOnly && (args.apply || ['start', 'submit', 'verify_main'].includes(action) || (directAction && !directLanding)))
    throw Error('Read-only installation. Use reservations and planning only.')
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
    if (args.ifApproved?.some((n) => !pulls.some((p) => p.number === n))) throw Error('Refresh open PRs.')
    return planTrains(pulls, { branch, sha: main.sha, state: main.state }, [], args.ifApproved)
  }
  if (action === 'gate') return gate(get, repo, args.number, id ? repository(repo, id) : undefined)
  const configured = coordinator(repo, id)
  if (action === 'wait') {
    if (!configured) throw Error('Connect to the designated coordinator.')
    return team(db, repo).wait(args.cursor, args.seconds ?? 20)
  }
  if (action === 'metrics') {
    if (!configured) throw Error('Connect to the designated coordinator.')
    const { summarizeTelemetry } = await import('./telemetry.ts')
    return {
      ...summarizeTelemetry(db, repo, { sinceHours: args.hours ?? 24, limit: args.limit ?? 20 }),
      runtime: runtimeStatus(),
    }
  }
  if (action === 'reconcile_request') {
    if (!configured) throw Error('Connect to the designated coordinator.')
    const actor = slot ?? process.env.BAKERY_AGENT
    if (!actor) throw Error('Worker slot required.')
    const { candidates } = await import('./candidates.ts')
    return candidates(db, repo).inspectRequest(actor, args.requestId)
  }
  let local: ReturnType<typeof coordinator> = null
  async function readDirectSnapshot(liveMain?: { sha: string; branch: string }) {
    const { candidates } = await import('./candidates.ts')
    const { fleetSlots } = await import('./fleet.ts')
    let config
    if (process.env.BAKERY_FLEET_FILE) {
      try {
        const { fleetConfig } = await import('./landing.ts')
        config = fleetConfig(repo)
      } catch {
        // Never block opening or viewing a repository because of an unrelated fleet file.
      }
    }
    const queue = candidates(db, repo)
    const slots = fleetSlots(db, repo)
      .list(config)
      .map(({ device, ...visible }) => visible)
    const activeCaps = slots.filter((s) => !s.revoked).map((s) => s.roles)
    let pushQueue: MainPushQueueStatus | undefined
    if (liveMain && repo === bakeNative && liveMain.branch === 'main') {
      const recentLanded = queue
        .batches()
        .filter((b) => b.state === 'landed')
        .sort((a, b) => (b.landedAt ?? 0) - (a.landedAt ?? 0))
        .slice(0, 10)
        .map((b) => ({ head: b.head, issues: b.issues }))
      try {
        pushQueue = await mainPushQueue(get, root, liveMain.sha, repo, liveMain.branch, recentLanded, {
          maxConcurrentMainRuns: config?.maxConcurrentMainRuns,
        })
      } catch {
        pushQueue = {
          safeToAdvance: false,
          reason: 'target_ci_concurrency_unknown',
          workflows: [],
          cancelledMainRuns: [],
        }
      }
    }
    return {
      ...queue.status(),
      metrics: queue.metrics(activeCaps),
      slots,
      ...(config?.continuousLanding ? { continuousLanding: true } : {}),
      ...(pushQueue ? { pushQueue } : {}),
    } as DirectSnapshot
  }
  async function readIssues() {
    const held = (local ?? configured)?.list().filter((c) => c.candidate).map((c) => c.number) ?? []
    const rows = await liveIssues(root, get, held)
    if (local && held.length) local.reconcileClosed(rows)
    return rows
  }
  // Fast read-only preview from SQLite + live local coordination.sqlite (never authorizes writes or claims).
  if (action === 'next' && args.mode === 'cache') {
    const store = database(id)
    const key = repo + '/coordination'
    const cache = store.cached(key)
    if (!cache?.data?.delivery || !Array.isArray(cache.data.rows)) return null
    const useLocal = Boolean(configured && cache.data.designated !== false)
    const direct = useLocal ? await readDirectSnapshot() : null
    const enrolledDefault = direct ? direct.slots.filter((s) => !s.revoked).length : 0
    const board = dashboard(
      repo,
      useLocal ? 'local-coordinator-only' : 'recommendation-only',
      cache.data.delivery,
      cache.data.rows,
      useLocal ? configured.list() : [],
      args.limit ?? (enrolledDefault > 8 ? Math.min(32, enrolledDefault) : 8),
      useLocal ? inspections(db, repo).list() : [],
      useLocal ? team(db, repo).summary(cache.data.delivery.pulls) : null,
      cache.data.approvals,
      direct,
    )
    return { ...board, synced: Number(cache.synced), cached: true as const }
  }
  // Never select work from a local draft or a stale search result.
  async function loadBoard(maxActive?: number | null): Promise<Dashboard> {
    const store = database(id)
    const key = repo + '/coordination'
    const started = Date.now()
    let snapshot: { rows: Ticket[]; delivery: Awaited<ReturnType<typeof overview>> }
    try {
      const held = configured?.list().filter((c) => c.candidate).map((c) => c.number) ?? []
      const [isDesignated, rows, delivery] = await Promise.all([
        configured ? designated(repo, get, coordinatorLabel()) : Promise.resolve(false),
        liveIssues(root, get, held),
        overview(get, repo, id ? repository(repo, id) : undefined),
      ])
      local = configured && isDesignated ? configured : null
      if (local && held.length) local.reconcileClosed(rows)
      if (
        local &&
        !rows.length &&
        !delivery.pulls.length &&
        !delivery.truncated &&
        delivery.main.state === 'passed'
      ) {
        if (!(await designated(repo, get, coordinatorLabel()))) throw Error('Refresh the coordinator.')
        await confirmEmpty(repository(repo, id), delivery.main.sha)
      }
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
        runtime: runtimeStatus(),
        ready: [],
        held: rows.filter((r) => r.group !== 'Closed').map((r) => ({ ...r, reason: 'refresh_required' })),
        pulls: [],
        reservations: [],
      }
    }
    if ((await auth('status')).id !== id) throw Error('Account changed')
    if (local && !snapshot.delivery.truncated && maxActive !== undefined)
      team(db, repo).setCapacity(maxActive)
    const direct = local
      ? await readDirectSnapshot({ sha: snapshot.delivery.main.sha, branch: snapshot.delivery.branch })
      : null
    const previous = store.cached(key)?.data.approvals
    const enrolledDefault = direct ? direct.slots.filter((s) => !s.revoked).length : 0
    const board = dashboard(
      repo,
      local ? 'local-coordinator-only' : 'recommendation-only',
      snapshot.delivery,
      snapshot.rows,
      local?.list() ?? [],
      action === 'take'
        ? snapshot.rows.length
        : (args.limit ?? (enrolledDefault > 8 ? Math.min(32, enrolledDefault) : 8)),
      local ? inspections(db, repo).list() : [],
      local ? team(db, repo).summary(snapshot.delivery.pulls) : null,
      previous,
      direct,
    )
    store.remember(key, board.synced, { ...snapshot, approvals: board.approvals, designated: Boolean(local) })
    return board
  }
  if (action === 'next' || action === 'swarm') {
    const board = await loadBoard()
    const enrolledDefault =
      board.stale === false && board.direct ? board.direct.slots.filter((s) => !s.revoked).length : 0
    const frameLimit = args.limit ?? (enrolledDefault > 6 ? Math.min(32, enrolledDefault) : 6)
    return action === 'next' ? board : frame(board, frameLimit, readOnly)
  }
  const stopping = action === 'candidate_recover' || (action === 'candidate_report' && args.verdict === 'released') || action === 'recover' || (action === 'report_check' && args.verdict === 'released')
  const releasingPull = action === 'finish_pull' && args.outcome === 'released'
  local =
    configured &&
    (stopping || action === 'release' || releasingPull || (await designated(repo, get, coordinatorLabel())))
      ? configured
      : null
  if (!local) throw Error('Use the designated BAKERY_COORDINATOR for this repository.')
  if (action === 'verify_direct') {
    if (repo !== bakeNative || !id || readOnly || slot || process.env.BAKERY_AGENT)
      throw Error('Use the signed-in BakeNative coordinator.')
    const { candidates } = await import('./candidates.ts')
    const { verifyDirect } = await import('./direct.ts')
    return verifyDirect(candidates(db, repo), { number: args.number!, landed: args.landed!, head: args.head! }, {
      get,
      guard: async () => {
        if ((await auth('status', repo)).id !== id || !(await designated(repo, get, coordinatorLabel())))
          throw Error('Coordinator changed.')
      },
      add: (path, name) => createLabel(id, path, { labels: [name] }),
      remove: (path, name) => removeStage(id, path, name),
    })
  }
  if (action === 'integrate' || action === 'work' || action.startsWith('candidate_')) {
    const { candidates, takeCandidate, takeWork } = await import('./candidates.ts')
    const { fleetConfig, isCoreScope, landingGit, integrate } = await import('./landing.ts')
    const { fleetSlots } = await import('./fleet.ts')
    const config = fleetConfig(repo)
    const queue = candidates(db, repo)
    const slotsStore = fleetSlots(db, repo)
    if (action === 'candidate_status') {
      const activeCaps = slotsStore
        .list(config)
        .filter((s) => !s.revoked)
        .map((s) => s.roles)
      return {
        ...queue.status(),
        metrics: queue.metrics(activeCaps),
        telemetry: queue.telemetry({ sinceHours: 24, limit: 0 }),
        runtime: runtimeStatus(),
      }
    }
    if (action === 'integrate') {
      if (process.env.BAKERY_WRITER_REPO?.toLowerCase() !== repo) throw Error('Dedicated writer required.')
      let extraEnv: Record<string, string> = {}
      if (
        directLanding &&
        process.env.BAKERY_INSTALLATION_FILE &&
        config.remote === 'https://github.com/' + config.repo + '.git'
      ) {
        const { installationWriterGitEnv } = await import('./installation.ts')
        extraEnv = await installationWriterGitEnv(process.env.BAKERY_INSTALLATION_FILE, repo)
      }
      const activeSlots = slotsStore
        .list(config)
        .filter((s) => !s.revoked)
        .map((s) => ({ slot: s.slot, roles: s.roles }))
      return integrate(
        queue,
        landingGit(config, extraEnv),
        async (c) => {
          await coordinate('validate_candidate', {
            repo,
            account: id,
            number: c.claim.number,
            revision: c.claim.revision,
            candidate: c.head,
          })
        },
        {
          maxBatchSize: config.maxBatchSize,
          pipelineDepth: config.pipelineDepth,
          continuousLanding: config.continuousLanding,
          autoReapExpiredChecks: config.autoReapExpiredChecks,
          maxAutoRework: config.maxAutoRework,
          activeSlots,
          targetChecks: repo === bakeNative && config.target === 'main'
            ? (tip) => mainChecks(get, root, tip, repo, config.target)
            : undefined,
          pendingAdvanceCheck:
            repo === bakeNative && config.target === 'main'
              ? async (tip) => {
                  try {
                    return await mainPushQueue(get, root, tip, repo, config.target, [], {
                      maxConcurrentMainRuns: config.maxConcurrentMainRuns,
                    })
                  } catch {
                    return { safeToAdvance: false, reason: 'target_ci_concurrency_unknown' }
                  }
                }
              : undefined,
        },
      )
    }
    const agent = slot ?? process.env.BAKERY_FLEET_SLOT
    const resolved = agent ? slotsStore.resolve(agent, config) : null
    if (!agent || (!slot && process.env.BAKERY_AGENT !== agent) || resolved?.status !== 'active')
      throw Error('Use an operator-pinned worker connection.')
    const allowed = resolved.roles
    const effectiveGates = args.gates?.length
      ? allowed.filter((r) => r !== 'build' && args.gates!.includes(r as 'review' | 'linux' | 'macos' | 'windows'))
      : allowed
    // Guard legacy workers lacking the `gates` filter (for NEW claims only; idempotent active retries stay intact):
    // if a multi-gate legacy slot has a sole OS gate (e.g. windows + review), restrict new claims to that OS gate
    // instead of misassigning review; if it has multiple OS gates, allow only unambiguous sole matching gates.
    const legacyNoGatesFilter = Boolean(
      slot &&
        resolved.lastSeenAt != null &&
        !resolved.workerFeatures?.includes('gates') &&
        !args.gates?.length,
    )
    const legacyOsGates = allowed.filter((g) => g !== 'build' && g !== 'review')
    const legacyGateFilter = legacyNoGatesFilter
      ? legacyOsGates.length === 1
        ? (_b: unknown, gate: string) => gate === legacyOsGates[0]
        : legacyOsGates.length > 1
          ? (_b: unknown, gate: string, unclaimed: readonly string[]) => {
              const matching = unclaimed.filter((u) => allowed.includes(u as 'review' | 'linux' | 'macos' | 'windows'))
              return matching.length === 1 && matching[0] === gate
            }
          : undefined
      : undefined
    const mainBatchFilter = async () => {
      if (repo !== bakeNative || config.target !== 'main') return undefined
      if (!queue.batches().some((b) => b.state === 'checking' && !b.blockReason)) return undefined
      const tip = await branchTip(get, root, config.target)
      const tipChecks = await mainChecks(get, root, tip, repo, config.target)
      if (tipChecks.sha !== tip || tipChecks.state === 'unknown') {
        return () => false
      }
      if (tipChecks.state === 'failed' || tipChecks.state === 'cancelled') {
        return (b: { repair?: boolean; repairBase?: string; parent: string }) =>
          Boolean(b.repair && b.repairBase === tip && b.parent === tip)
      }
      if (tipChecks.state === 'pending') {
        const ownPendingTip =
          Boolean(config.continuousLanding) &&
          queue.batches().some((b) => b.state === 'landed' && b.head === tip)
        return (b: { repair?: boolean }, unclaimed: readonly string[]) =>
          !b.repair && (ownPendingTip || unclaimed.length > 1)
      }
      if (tipChecks.state !== 'passed') {
        return () => false
      }
      // passed: allow normal batches, hold obsolete repairs until integrate retires them.
      return (b: { repair?: boolean }) => !b.repair
    }
    const runWithWait = async (step: () => Promise<unknown>) => {
      const waitSec = typeof args.waitSeconds === 'number' && args.waitSeconds > 0 ? Math.min(args.waitSeconds, 25) : 0
      const { readWakeToken, waitForWake } = await import('./telemetry.ts')
      let tokenBefore = waitSec ? readWakeToken(args.wakeFile) : ''
      let res = await step()
      if (!waitSec || !res || typeof res !== 'object' || (res as { next?: unknown }).next !== 'wait') return res
      const started = Date.now()
      const deadline = started + waitSec * 1000
      while (!args.signal?.aborted) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const woken = await waitForWake(remaining, args.signal, args.wakeFile, tokenBefore)
        if (!woken || args.signal?.aborted) break
        tokenBefore = readWakeToken(args.wakeFile)
        res = await step()
        if (!res || typeof res !== 'object' || (res as { next?: unknown }).next !== 'wait') return res
      }
      return { ...(res as Record<string, unknown>), waitedMs: Math.max(0, Date.now() - started) }
    }
    if (action === 'work') {
      const maxPending =
        config.maxPendingCandidates ?? (config.pipelineDepth ?? 3) * (config.maxBatchSize ?? 3) * 2
      const members = team(db, repo)
      return runWithWait(async () => {
        const batchFilter = await mainBatchFilter()
        return takeWork({
          queue,
          agent,
          requestId: args.requestId,
          allowed,
          maxPending,
          hasActiveReservation: () => Boolean(local.request(agent, args.requestId)),
          registerRole: (role) => {
            members.register({ agent, role, capabilities: allowed })
          },
          takeBuild: () => coordinate('take_build', { repo, account: id, requestId: args.requestId }, agent),
          takeRepair: () =>
            coordinate('take_build', { repo, account: id, requestId: args.requestId, repairOnly: true }, agent),
          batchFilter,
          gateFilter: legacyGateFilter,
          requestedGates: args.gates,
        })
      })
    }
    if (action === 'candidate_take') {
      return runWithWait(async () => {
        const batchFilter = await mainBatchFilter()
        return takeCandidate(queue, agent, args.requestId, effectiveGates, batchFilter, legacyGateFilter)
      })
    }
    if (!args.stopped) throw Error('Confirm the worker stopped.')
    if (action === 'candidate_acceptance') {
      if (!slot || repo !== bakeNative || config.target !== 'main') throw Error('Use an authenticated BakeNative verifier.')
      const { acceptDirect } = await import('./direct.ts')
      return acceptDirect(queue, {
        number: args.number!, head: args.head!, landed: args.landed!, count: args.count!, evidence: args.evidence!,
        issueDigest: args.issueDigest!, revalidate: args.revalidate,
      }, slot, get)
    }
    if (action === 'candidate_recover') return queue.recover(agent, args.requestId)
    if (action === 'candidate_report')
      return queue.report(agent, args.fence, args.head, args.verdict, args.count, args.evidence)
    if (action === 'candidate_withdraw') {
      queue.withdraw(args.candidate, agent)
      return { withdrawn: true }
    }
    if (action !== 'candidate_submit' || !allowed.includes('build')) throw Error('Builder required.')
    const prior = queue.list().find((c) => c.claim.fence === args.fence && c.claim.owner === agent)
    if (prior) {
      if (prior.source !== args.head || prior.claim.number !== args.number) throw Error('Submission changed.')
      return { id: prior.id, state: prior.state }
    }
    const claim = (await coordinate('validate_start', { ...args, account: id })) as Claim
    if (claim.owner !== agent || claim.started || claim.starting) throw Error('Use your direct build reservation.')
    let readerEnv: Record<string, string> = {}
    if (
      directLanding &&
      process.env.BAKERY_INSTALLATION_FILE &&
      config.remote === 'https://github.com/' + config.repo + '.git'
    ) {
      const { installationReaderGitEnv } = await import('./installation.ts')
      readerEnv = await installationReaderGitEnv(process.env.BAKERY_INSTALLATION_FILE, repo)
    }
    const git = landingGit(config, readerEnv)
    let tip = ''
    await git.exclusive(async () => {
      git.inspect(args.head, claim, args.base)
      tip = git.tip()
      git.fetchCommit(tip)
      git.isAncestor(args.base, tip)
    })
    const liveIssue = row(await get(root + '/issues/' + args.number))
    const repairLabel = isRepairLabels(liveIssue.labels)
    if (args.repair && !repairLabel)
      throw Error('Repair submissions require a queue: repair or bakery:repair issue.')
    let repair = false
    let repairBase: string | undefined
    if (args.repair || repairLabel) {
      const tipChecks = await mainChecks(get, root, tip, repo, config.target)
      if (tipChecks.sha === tip && (tipChecks.state === 'failed' || tipChecks.state === 'cancelled')) {
        if (args.base !== tip) throw Error('Repair candidate must be based on the failing main SHA.')
        repair = true
        repairBase = tip
      } else if (args.repair) {
        throw Error('Main CI is not failing; submit without repair mode.')
      }
    }
    const core = repair || isCoreScope(claim.scope.paths, claim.scope.devices, config.corePaths)
    return {
      id: queue.submit(claim, args.head, args.base, { core, repair, repairBase }),
      state: 'queued',
      core,
      ...(repair ? { repair: true, repairBase } : {}),
    }
  }
  if (
    [
      'orchestrate',
      'accept',
      'recover',
      'refresh_handoff',
      'register',
      'team',
      'take',
      'take_build',
      'start',
      'submit',
      'report_check',
      'verify_main',
    ].includes(action)
  ) {
    const members = team(db, repo)
    const agent = slot ?? process.env.BAKERY_AGENT
    if (action === 'team') {
      const cursor = members.cursor()
      const board = await loadBoard()
      if (board.stale === true || board.truncated || !board.team)
        throw Error('Refresh the designated coordinator.')
      return {
        ...board.team,
        cursor,
        approvals: board.approvals,
        progress: board.progress,
        next: board.next,
        reservations: board.reservations,
        main: board.main,
        work: board.team.work.map((w) => ({
          ...w,
          gate: board.pulls.find((p) => p.number === w.number)?.nextAction,
        })),
      }
    }
    if (!agent || !id) throw Error('Use bakery agent NAME and sign in on the coordinator.')
    if (action === 'register')
      return members.register({ agent, role: args.role, capabilities: args.capabilities })
    const worker = members.member(agent)
    if (action === 'recover' && args.stopped) return members.recover(agent, args.requestId, args.kind)
    const owned = () =>
      local
        .list()
        .find(
          (c) =>
            c.owner === agent && c.number === args.number && c.fence === args.fence && c.expires > Date.now(),
        )
    const io: StageIO = {
      get,
      guard: async () => {
        if (repo !== bakeNative || !(await designated(repo, get, coordinatorLabel())) || !owned())
          throw Error('Worker changed.')
      },
      add: (path, name) => createLabel(id, path, { labels: [name] }),
      remove: (path, name) => removeStage(id, path, name),
    }
    const patch = async (path, status) => {
      if (repo !== bakeNative || !(await designated(repo, get, coordinatorLabel())) || !owned())
        throw Error('Worker changed.')
      return patchStatus(id, path, status)
    }
    if (action === 'start') {
      let claim = owned()
      if (!claim || worker.role !== 'implement') throw Error('Active worker reservation required.')
      const validate = () =>
        coordinate('validate_start', {
          repo,
          account: id,
          number: claim.number,
          revision: claim.revision,
          fence: claim.fence,
        })
      if (!claim.starting) await validate()
      if (repo !== bakeNative || claim.started) return claim
      if (!claim.starting) claim = local.started(claim)
      await advance(claim, 'In progress', get, patch)
      const updated = await moveStage(claim.number, 'ready', 'running', io, claim)
      claim = local.started(claim, updated.updated_at)
      await validate()
      return claim
    }
    if (action === 'verify_main') {
      if (repo !== bakeNative || worker.role !== 'verify')
        throw Error('Independent BakeNative verifier required.')
      const { number: issue, pull: number, head, base, main, revision } = args
      const query = repository(repo, id)
      const refs =
        await query(`issue(number:${issue}){closedByPullRequestsReferences(first:2,includeClosedPrs:true){
        totalCount nodes{number headRefOid repository{nameWithOwner}}}}
        pullRequest(number:${number}){headRefOid files(first:100){nodes{path} pageInfo{hasNextPage}}}`)
      const linked = refs.issue?.closedByPullRequestsReferences
      const pr = refs.pullRequest
      if (
        linked?.totalCount !== 1 ||
        linked.nodes[0]?.number !== number ||
        linked.nodes[0].headRefOid !== head ||
        linked.nodes[0].repository.nameWithOwner !== repo ||
        pr?.headRefOid !== head ||
        pr.files.pageInfo.hasNextPage ||
        !members.verified(
          agent,
          issue,
          number,
          head,
          base,
          verificationSlices(pr.files.nodes.map((f) => f.path)),
        )
      )
        throw Error('Check all closing links and independent verification results.')
      const guard = async () => {
        if (
          !(await designated(repo, get, coordinatorLabel())) ||
          (await get(root + '/branches/main')).commit.sha !== main
        )
          throw Error('Coordinator or main changed.')
      }
      const read = boundRead(get, members.task(issue))
      await completeDelivery({ issue, number, head, base, main, revision }, read, async (path, value) => {
        await guard()
        return patchStatus(id, path, value)
      })
      const updated = await moveStage(issue, 'review', 'verified', { ...io, guard, get: read })
      members.completed(issue, number, head, main)
      return {
        issue,
        number,
        main,
        head,
        state: updated.state,
        reason: updated.state_reason,
        workflow: 'verified',
        next: updated.state === 'closed' ? 'refresh_dependents' : 'await_issue_closure',
      }
    }
    if (action === 'report_check' && args.verdict === 'released')
      return members.finish(agent, args.fence, 'released', args.evidence)
    if (action === 'orchestrate') {
      if (worker.role !== 'verify' || !worker.capabilities.includes('main'))
        throw Error('Register an independent lead with main verification capability.')
      let cursor = members.cursor()
      let board = await loadBoard(args.maxActive)
      if (board.stale === true || board.truncated || !board.team) throw Error('Refresh the live coordinator.')
      const deliveries: { issue: number; result?: unknown; blocked?: string }[] = []
      if (repo === bakeNative && board.main.state === 'passed' && board.team.awaitingMain.length) {
        const main = board.main.sha
        const base = (await get(root + '/commits/' + main)).parents[0]?.sha
        for (const landing of board.team.awaitingMain) {
          if (landing.agent === agent) {
            deliveries.push({ issue: landing.issue, blocked: 'Independent verifier required.' })
            continue
          }
          try {
            const issue = await get(root + '/issues/' + landing.issue)
            const result = await coordinate('verify_main', {
              repo,
              account: id,
              number: landing.issue,
              pull: landing.number,
              head: landing.head,
              base,
              main,
              revision: issue.updated_at,
            })
            deliveries.push({ issue: landing.issue, result })
          } catch (error) {
            deliveries.push({ issue: landing.issue, blocked: error.message })
          }
        }
        cursor = members.cursor()
        board = await loadBoard()
        if (board.stale === true || board.truncated || !board.team)
          throw Error('Refresh after reconciliation.')
      }
      const enrolledDefault = board.direct ? board.direct.slots.filter((s) => !s.revoked).length : 0
      const frameLimit = args.limit ?? (enrolledDefault > 6 ? Math.min(32, enrolledDefault) : 6)
      return {
        ...frame(board, frameLimit, readOnly),
        cursor,
        deliveries,
        maxActive: board.team.maxActive,
        workers: board.team.roster,
        mergeWriter: 'external',
      }
    }
    if (action === 'accept') {
      if (readOnly && worker.role === 'implement')
        throw Error('Read-only installation. Use bakery_take to reserve without starting.')
      const existing = local.request(agent, args.requestId)
      const job = existing
        ? { next: 'implement', claim: existing }
        : ((await coordinate('take', { repo, account: id, requestId: args.requestId })) as {
            next: string
            claim?: import('./queue.ts').Claim
          })
      // A second connection can finish the same reservation while take is reading GitHub.
      const reserved = job.next === 'wait' && worker.role === 'implement'
        ? local.request(agent, args.requestId)
        : job.claim
      if (!reserved) return job
      const claim = (await coordinate('start', {
        repo,
        account: id,
        number: reserved.number,
        fence: reserved.fence,
      })) as Claim
      const branch = (await get(root)).default_branch
      const base = (await get(root + '/branches/' + encodeURIComponent(branch))).commit.sha
      if (!(await designated(repo, get, coordinatorLabel()))) throw Error('Coordinator changed before execution.')
      const issue = row(await get(root + '/issues/' + reserved.number))
      if (
        issue.repo.toLowerCase() !== repo ||
        !matchesTask(issue, claim) ||
        issue.revision !== claim.revision ||
        issue.group === 'Closed' ||
        issue.stage === 'Blocked' ||
        issue.workflow !== (repo === bakeNative ? 'running' : 'ready') ||
        !local.list().some((c) => c.owner === agent && c.fence === claim.fence && c.expires > Date.now())
      )
        throw Error('Assignment changed before execution.')
      return { next: 'implement', issue, claim, branch, base }
    }
    if ((action === 'take' && worker.role === 'implement') || action === 'take_build') {
      const board = await loadBoard()
      if (board.stale === true || board.truncated || !board.team) throw Error('Refresh before taking work.')
      const current = local.list().find((r) => r.owner === agent)
      const mainBroken = board.main.state === 'failed' || board.main.state === 'cancelled'
      if (!current && board.main.state === 'action_required') {
        return {
          next: 'wait',
          reason:
            'Main CI workflow requires maintainer approval (action_required) on ' +
            board.main.sha.slice(0, 7) +
            '.',
        }
      }
      if (!current && args.repairOnly && !mainBroken) {
        return { next: 'wait', reason: 'Merge queue saturated.' }
      }
      if (!current && mainBroken) {
        const { candidates: createQueue } = await import('./candidates.ts')
        if (createQueue(db, repo).hasActiveRepair(board.main.sha)) {
          return {
            next: 'wait',
            reason: 'Repair candidate already active for failing main ' + board.main.sha.slice(0, 7) + '.',
          }
        }
      }
      const eligibleReady = mainBroken
        ? [...board.ready, ...board.held.filter((h) => h.reason === 'capacity')]
        : board.ready
      const candidates = current
        ? board.held.filter((r) => r.number === current.number)
        : eligibleReady.filter(
            (r) =>
              (!mainBroken || isRepairLabels(r.labels)) &&
              (!r.assign || worker.capabilities.includes(r.assign)) &&
              r.scope.devices.every((d) => worker.capabilities.includes(d)),
          )
      if (!current && mainBroken && !candidates.length) {
        return {
          next: 'wait',
          reason:
            'Main CI is ' +
            board.main.state +
            ' on ' +
            board.main.sha.slice(0, 7) +
            '. Open a scoped bakery:repair issue before claiming normal work.',
        }
      }
      for (const issue of candidates) {
        if (!current && local.list().some((c) => c.number === issue.number)) continue
        try {
          const claim = await coordinate('claim', {
            repo,
            account: id,
            number: issue.number,
            revision: issue.revision,
            scope: issue.scope,
            owner: agent,
            requestId: args.requestId,
          })
          const rework =
            action === 'take_build'
              ? (await import('./candidates.ts')).candidates(db, repo).reworkInfo(issue.number)
              : null
          return {
            ...implementationStep(readOnly && !directLanding),
            repo,
            issue,
            claim,
            base: board.main.sha,
            ...(rework ? { rework } : {}),
          }
        } catch (error) {
          if (error.message === capacityFull) return { next: 'wait', reason: capacityFull }
          if (current || !local.list().some((c) => c.number === issue.number && c.owner !== agent))
            throw error
        }
      }
      return { next: 'wait', reason: 'No independent issue matches this worker.' }
    }
    const snapshot = await overview(get, repo, repository(repo, id))
    if (
      snapshot.truncated ||
      (await auth('status')).id !== id ||
      !(await designated(repo, get, coordinatorLabel()))
    )
      throw Error('Refresh the coordinator and PR evidence.')
    if (action === 'take') {
      try {
        const check = members.take(agent, args.requestId, snapshot.pulls)
        return check ? { next: 'verify', readOnly: true, check } : { next: 'wait' }
      } catch (error) {
        if (error.message === capacityFull) return { next: 'wait', reason: capacityFull }
        throw error
      }
    }
    if (!args.stopped) throw Error('Confirm the worker stopped.')
    const pull = snapshot.pulls.find((p) => p.number === (args.pull ?? args.number))
    if (!pull) throw Error('Refresh the linked PR.')
    if (action === 'report_check') return members.finish(agent, args.fence, args.verdict, args.evidence, pull)
    if (pull.head !== args.head || pull.base !== args.base)
      throw Error('PR changed. Refresh before handing off.')
    if (action === 'refresh_handoff')
      return members.refresh(agent, args.number, args.previousHead, pull, args.evidence)
    const claim = owned()
    if (claim && repo === bakeNative) {
      if (!claim.started || !pull.issues.includes(args.number))
        throw Error('Start work and link the PR before handoff.')
      await advance(claim, 'In review', get, patch)
      await moveStage(claim.number, 'running', 'review', io, claim)
    }
    return members.submit(agent, args.number, args.fence, pull, args.evidence)
  }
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
    const targetTip = await branchTip(get, root, pr.base.ref)
    const prAfter = await get(root + '/pulls/' + number)
    if (
      prAfter.state !== 'open' ||
      prAfter.head.sha !== pr.head.sha ||
      prAfter.base.ref !== pr.base.ref ||
      (await auth('status')).id !== id
    )
      throw Error('PR or account changed. Reconcile before continuing.')
    const live = { number, head: pr.head.sha, base: targetTip, target: pr.base.ref }
    if (action === 'claim_pull') return ledger.claim({ number, head, base, owner, requestId }, live)
    return ledger.finish({ number, fence, stopped: true, outcome, evidence }, live)
  }
  if (slot && ['release','renew'].includes(action) &&
      !local.list().some(c => c.owner === slot && c.fence === args.fence && c.number === args.number))
    throw Error('Slot does not own this reservation.')
  if (action === 'release') {
    if (!args.stopped) throw Error('Confirm the worker has stopped.')
    return local.finish(args.number, args.fence, true)
  }
  const rows = await readIssues()
  const claims = local.list()
  const authority = 'local-coordinator-only'
  const path = root + '/issues/' + args.number
  const [issue, timeline, blockers] = await Promise.all([
    get(path),
    get(path + '/timeline?per_page=100'),
    get(path + '/dependencies/blocked_by?per_page=100'),
  ])
  const live = row(issue)
  const continuing =
    (action === 'renew' || action === 'validate_start') &&
    claims.some((c) => c.started && c.fence === args.fence && c.number === args.number)
  const index = rows.findIndex((r) => r.number === args.number)
  if (blockers.length >= 100) throw Error('Incomplete blocker list. Reconcile on GitHub.')
  if (
    index < 0 ||
    issue.pull_request ||
    live.repo.toLowerCase() !== repo ||
    live.revision !== args.revision ||
    (continuing ? live.stage !== 'In Progress' : live.group !== 'Open' || live.stage !== 'Todo') ||
    live.workflow !== (continuing && repo === bakeNative ? 'running' : 'ready') ||
    live.children ||
    live.owners.length ||
    !live.scope ||
    blockers.some((b) => b.state !== 'closed')
  ) {
    const msg = 'Issue or dependencies changed. Reconcile on GitHub.'
    throw action === 'validate_candidate' ? new CandidateInvalidError(msg) : Error(msg)
  }
  if (timeline.length >= 100) throw Error('Incomplete issue history. Reconcile on GitHub.')
  if (timeline.some((event) => event.source?.issue?.pull_request && event.source.issue.state !== 'closed')) {
    const msg = 'Review linked pull requests before claiming.'
    throw action === 'validate_candidate' ? new CandidateInvalidError(msg) : Error(msg)
  }
  if (!id) throw Error('Sign in to verify pull request links before claiming.')
  const pulls = await openPulls(get, repo, repository(repo, id))
  if (pulls.truncated) throw Error('Incomplete PR links. Reconcile before claiming.')
  rows[index] = live
  const linked = pullLinks(pulls.rows, rows)
  if ((await auth('status')).id !== id) throw Error('Account changed')
  if (!(await designated(repo, get, coordinatorLabel()))) throw Error('Coordinator changed')
  if (action === 'validate_candidate') {
    const current = local.list()
    const claim = current.find(c => c.number === args.number && c.candidate === args.candidate)
    if (!claim || !validClaim(rows, claim, current.filter(c => c !== claim), linked))
      throw new CandidateInvalidError('Candidate scope or issue changed. Reconcile before landing.')
    return claim
  }
  if (action === 'validate_start') {
    const current = local.list()
    const claim = current.find((c) => c.number === args.number && c.fence === args.fence)
    if (!claim || claim.expires <= Date.now() || !validClaim(rows, claim, current, linked))
      throw Error('Reservation changed before start.')
    return claim
  }
  if (action === 'renew') {
    const own = claims.find((c) => c.number === args.number && c.fence === args.fence)
    if (!own || own.revision !== args.revision)
      throw Error('Reservation conflicted. Stop work and reconcile.')
    return local.finish(args.number, args.fence, false, rows, linked)
  }
  if (action !== 'claim') throw Error('Unknown operation')
  return {
    authority,
    ...(readOnly && !directLanding ? implementationStep(true) : {}),
    ...local.claim(rows, args.number, args.owner, args.requestId, args.revision, args.scope, linked),
  }
}

export type DirectSnapshot = ReturnType<ReturnType<typeof createCandidates>['status']> & {
  metrics: ReturnType<ReturnType<typeof createCandidates>['metrics']>
  slots: Omit<ReturnType<ReturnType<typeof createFleetSlots>['list']>[number], 'device'>[]
  continuousLanding?: boolean
  pushQueue?: MainPushQueueStatus
}

export function isDirectFleet(direct?: DirectSnapshot | null) {
  return Boolean(
    direct &&
      (direct.continuousLanding ||
        direct.slots.length ||
        direct.batches.length ||
        direct.candidates.length ||
        direct.staleChecks.length),
  )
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
      runtime?: RuntimeInfo
      ready: never[]
      held: (Ticket & { reason: string })[]
      pulls: never[]
      reservations: never[]
      direct?: DirectSnapshot | null
    }
type ApprovalWait = { number: number; head: string; base: string; since: number }
export function dashboard(
  repo: string,
  authority: string,
  delivery: Awaited<ReturnType<typeof overview>>,
  rows: Ticket[],
  claims: ReturnType<ReturnType<typeof reservations>['list']>,
  limit: number,
  records: Inspection[] = [],
  roster: ReturnType<ReturnType<typeof team>['summary']> | null = null,
  previous: ApprovalWait[] = [],
  direct: DirectSnapshot | null = null,
) {
  const pulls = delivery.pulls.map(({ files, ...p }) => {
    const inspection = records.find(
      (r) =>
        r.number === p.number &&
        (r.outcome === 'active' ||
          (r.head === p.head &&
            r.base === p.base &&
            (!r.target || r.target === p.target) &&
            r.expires > Date.now())),
    )
    const handoff = roster?.work.find((w) => w.number === p.number)
    if (handoff) {
      const pending = handoff.next !== 'Check independent approval'
      const approval = [
        'Request independent queue approval',
        'Verify approval on head',
        'Verify impact before approval',
        'Review changes',
        'Verify integration',
      ].includes(p.nextAction)
      return {
        ...p,
        inspection: inspection ?? null,
        handoff,
        nextAction: pending && approval ? handoff.next : p.nextAction,
      }
    }
    if (!inspection) return { ...p, inspection: null }
    const nextAction =
      inspection.outcome === 'active'
        ? inspection.expires <= Date.now() ||
          p.head !== inspection.head ||
          p.base !== inspection.base ||
          (Boolean(inspection.target) && p.target !== inspection.target)
          ? 'Reconcile owner'
          : 'In review'
        : inspection.outcome === 'blocked'
          ? 'Resolve blocker'
          : 'Check evidence'
    return { ...p, inspection, nextAction }
  })
  const now = Date.now()
  const pending = pulls.filter(
    (p) =>
      !delivery.truncated &&
      (delivery.main.state === 'passed' || delivery.main.state === 'pending') &&
      p.nextAction === 'Request independent queue approval' &&
      p.head &&
      p.base === delivery.main.sha &&
      p.target === delivery.branch &&
      !p.inspection,
  )
  const waitingForReview = pending
    .map((p) => {
      const { number, head, base } = p
      const since =
        previous.find((r) => r.number === number && r.head === head && r.base === base)?.since ?? now
      return { pull: p, number, head, base, since }
    })
    .sort((a, b) => Number(b.pull.blocker) - Number(a.pull.blocker) || a.since - b.since)
  const approvals = waitingForReview.map(({ pull, ...item }) => ({
    ...item,
    minutes: Math.max(0, Math.floor((now - item.since) / 60000)),
  }))
  // Preserve stack and integration priorities. Only reorder the independent approval slots.
  let i = 0
  pulls.forEach((p, index) => {
    if (pending.includes(p)) pulls[index] = waitingForReview[i++].pull
  })
  const linked = pullLinks(delivery.pulls, rows)
  const { ready: candidates, held: waiting } = plan(rows, claims, delivery.truncated ? 0 : limit, linked)
  if (delivery.truncated)
    for (const item of waiting) if (item.reason === 'capacity') item.reason = 'verify_pr_links'
  const byNumber = new Map(rows.map((r) => [r.number, r]))
  const ready = candidates.map((i) => ({ ...i, track: issueTrack(i) }))
  const held = waiting.map((wait) => {
    const issue = byNumber.get(wait.number)
    return { ...issue, ...wait, track: issueTrack(issue, wait.reason) }
  })

  const main = delivery.main.state
  const progress = {
    issues: ready.length + held.length,
    pulls: pulls.length,
    awaitingMain: roster?.awaitingMain.length ?? 0,
    active:
      claims.filter(c => !c.candidate).length +
      (roster?.activeCandidateChecks ?? 0) +
      records.filter((r) => r.outcome === 'active').length +
      (roster?.checks.filter((c) => c.outcome === 'active').length ?? 0),
    ready: ready.length + held.filter((h) => h.reason === 'capacity').length,
  }
  const directPending =
    (direct?.batches.length ?? 0) +
    (direct?.candidates.filter((c) => c.state === 'queued' || c.state === 'batched').length ?? 0)
  const directReadyToLand = Boolean(
    direct?.batches.some(
      (b) => b.state === 'checking' && !b.blockReason && b.parent === delivery.main.sha && !b.missing.length,
    ),
  )
  const directFleet = isDirectFleet(direct)
  const clear = !progress.issues && !progress.pulls && !progress.awaitingMain && !progress.active && !directPending
  const next = delivery.truncated
    ? 'refresh_required'
    : main === 'failed' || main === 'cancelled'
      ? 'restore_main_ci'
      : main === 'pending' && directFleet
        ? ready.length
          ? 'claim_scoped_work'
          : progress.active || directPending
            ? 'monitor_workers'
            : 'inspect_main_ci'
        : main !== 'passed'
          ? 'inspect_main_ci'
          : progress.awaitingMain || directReadyToLand
            ? 'verify_landing'
            : clear
              ? roster
                ? 'complete'
                : 'confirm_with_coordinator'
              : roster?.work.length
                ? 'follow_handoff'
                : pulls.some(
                      (p) =>
                        !('handoff' in p && p.handoff) &&
                        !p.inspection &&
                        p.nextAction !== 'Parked' &&
                        (!p.draft ||
                          p.blocker ||
                          ['FAILURE', 'ERROR'].includes(p.ci) ||
                          p.review === 'CHANGES_REQUESTED'),
                    )
                  ? 'inspect_pull_gates'
                  : ready.length
                    ? 'claim_scoped_work'
                    : progress.active || directPending
                      ? 'monitor_workers'
                      : pulls.length
                        ? 'reconcile_pulls'
                        : 'triage'
  const full = roster?.maxActive != null && progress.active >= roster.maxActive
  const reservationChecks = claims.map((claim) => {
    const { fence, ...visible } = claim
    const rawConflicted = !claim.candidate && !validClaim(rows, claim, claims, linked)
    return {
      visible: {
        ...visible,
        conflicted: delivery.truncated || rawConflicted,
      },
      rawConflicted,
    }
  })
  const visibleReservations = reservationChecks.map((entry) => entry.visible)
  const resolvedNext =
    full && (next === 'claim_scoped_work' || next === 'inspect_pull_gates') ? 'monitor_workers' : next

  // Structured session-recovery snapshot so restarted sessions resume safely without duplicate claims
  // or forced reclamation, distinguishing explicit stop confirmation from external approval waits.
  const activeReservations: {
    number: number
    owner: string
    revision: string
    started: boolean
    expires: number
  }[] = []
  const activeVerifications: {
    kind: 'candidate_check' | 'pull_inspection' | 'team_check'
    ref: string
    gate: string
    head: string
    base: string
    owner: string
    expires: number
  }[] = []
  const expiredOrStopRequired: {
    kind: 'reservation' | 'candidate_check' | 'stale_candidate_check' | 'pull_inspection' | 'team_check'
    ref: string
    owner: string
    reason: 'confirm_stop' | 'reconcile_changed_target'
  }[] = []

  for (const { visible: r, rawConflicted } of reservationChecks) {
    if (r.candidate || r.owner.startsWith('candidate/')) continue
    if (r.expires <= now || (!delivery.truncated && rawConflicted)) {
      expiredOrStopRequired.push({
        kind: 'reservation',
        ref: '#' + r.number,
        owner: r.owner,
        reason: rawConflicted && r.expires > now ? 'reconcile_changed_target' : 'confirm_stop',
      })
    } else {
      activeReservations.push({
        number: r.number,
        owner: r.owner,
        revision: r.revision,
        started: Boolean(r.started),
        expires: r.expires,
      })
    }
  }
  for (const rec of records) {
    if (rec.outcome !== 'active') continue
    const livePull = pulls.find((p) => p.number === rec.number)
    const changed =
      !delivery.truncated &&
      (!livePull ||
        livePull.head !== rec.head ||
        livePull.base !== rec.base ||
        (Boolean(rec.target) && livePull.target !== rec.target))
    if (rec.expires <= now || changed) {
      expiredOrStopRequired.push({
        kind: 'pull_inspection',
        ref: 'PR #' + rec.number,
        owner: rec.owner,
        reason: changed && rec.expires > now ? 'reconcile_changed_target' : 'confirm_stop',
      })
    } else {
      activeVerifications.push({
        kind: 'pull_inspection',
        ref: 'PR #' + rec.number,
        gate: 'inspect',
        head: rec.head,
        base: rec.base,
        owner: rec.owner,
        expires: rec.expires,
      })
    }
  }
  for (const chk of roster?.checks ?? []) {
    if (chk.outcome !== 'active') continue
    const livePull = pulls.find((p) => p.number === chk.number)
    const changed =
      !delivery.truncated && (!livePull || livePull.head !== chk.head || livePull.base !== chk.base)
    if (chk.expires <= now || changed) {
      expiredOrStopRequired.push({
        kind: 'team_check',
        ref: 'PR #' + chk.number,
        owner: chk.agent,
        reason: changed && chk.expires > now ? 'reconcile_changed_target' : 'confirm_stop',
      })
    } else {
      activeVerifications.push({
        kind: 'team_check',
        ref: 'PR #' + chk.number,
        gate: chk.check,
        head: chk.head,
        base: chk.base,
        owner: chk.agent,
        expires: chk.expires,
      })
    }
  }
  if (direct) {
    for (const batch of direct.batches) {
      const ref = batch.issues.map((n) => '#' + n).join(', ')
      for (const chk of batch.checks) {
        if (chk.outcome !== 'active') continue
        if (chk.reconcile || chk.expires <= now) {
          expiredOrStopRequired.push({
            kind: 'candidate_check',
            ref,
            owner: chk.agent,
            reason: 'confirm_stop',
          })
        } else {
          activeVerifications.push({
            kind: 'candidate_check',
            ref,
            gate: chk.gate,
            head: batch.head,
            base: batch.parent,
            owner: chk.agent,
            expires: chk.expires,
          })
        }
      }
    }
    for (const staleChk of direct.staleChecks) {
      expiredOrStopRequired.push({
        kind: 'stale_candidate_check',
        ref: staleChk.issues.map((n) => '#' + n).join(', '),
        owner: staleChk.agent,
        reason: 'confirm_stop',
      })
    }
  }

  // Speculative and parallel-bisect batches chained from current main tip are NOT stale to main.
  const chainedBatches = new Set<string>()
  if (direct) {
    const tips = new Set([delivery.main.sha])
    let progressed = true
    while (progressed) {
      progressed = false
      for (const b of direct.batches) {
        if (chainedBatches.has(b.id) || b.blockReason || !tips.has(b.parent)) continue
        chainedBatches.add(b.id)
        tips.add(b.head)
        progressed = true
      }
    }
  }

  const repairPulls = pulls
    .filter((p) => p.labels.includes('queue: repair'))
    .map((p) => ({
      number: p.number,
      head: p.head,
      base: p.base,
      nextAction: p.nextAction,
      url: p.url,
    }))
  const primaryBlocker =
    main !== 'passed' && main !== 'pending'
      ? {
          kind: 'main_ci' as const,
          sha: delivery.main.sha,
          state: main,
          failingChecks: delivery.main.problems.map(({ name, result, url }) => ({ name, result, url })),
          repairPulls,
        }
      : null

  const externalApprovalCount = pulls.filter(
    (p) =>
      !p.inspection &&
      ['Request independent queue approval', 'Verify approval on head', 'Verify impact before approval'].includes(
        p.nextAction,
      ),
  ).length
  const uncertain = Boolean(delivery.truncated || main === 'unknown')

  const batchHoldReason = (
    b: NonNullable<DirectSnapshot>['batches'][number],
    unclaimed: string[],
  ): 'main_ci_failed' | 'main_ci_action_required' | 'final_gate_awaits_main_ci' | 'repair_not_needed' | null => {
    if (b.state !== 'checking' || b.blockReason || !chainedBatches.has(b.id) || !unclaimed.length) return null
    if (b.repair) {
      if (main === 'passed') return 'repair_not_needed'
      if (
        b.repairBase === delivery.main.sha &&
        b.parent === delivery.main.sha &&
        (main === 'failed' || main === 'cancelled')
      )
        return null
      return 'final_gate_awaits_main_ci'
    }
    if (main === 'failed' || main === 'cancelled') return 'main_ci_failed'
    if (main === 'action_required') return 'main_ci_action_required'
    const ownPendingLanding =
      Boolean(direct?.continuousLanding) &&
      Boolean(direct?.lastLandedHead) &&
      direct?.lastLandedHead === delivery.main.sha
    if (main === 'pending' && !ownPendingLanding && unclaimed.length === 1) return 'final_gate_awaits_main_ci'
    return null
  }

  const candidatesToCheck =
    !uncertain && authority === 'local-coordinator-only' && direct
      ? direct.batches
          .filter((b) => b.state === 'checking' && !b.blockReason && chainedBatches.has(b.id))
          .map((b) => {
            const unclaimed = b.missing.filter((g) => !b.checks.some((c) => c.gate === g && c.outcome === 'active'))
            return { batch: b, unclaimed, hold: batchHoldReason(b, unclaimed) }
          })
          .filter((entry) => entry.unclaimed.length > 0)
      : []
  const heldNormalGates = new Set(
    candidatesToCheck.filter((entry) => entry.hold !== null && !entry.batch.repair).flatMap((entry) => entry.unclaimed),
  )
  const heldRepairGates = new Set(
    candidatesToCheck.filter((entry) => entry.hold !== null && entry.batch.repair).flatMap((entry) => entry.unclaimed),
  )
  const actionableCandidates = candidatesToCheck
    .filter((entry) => entry.hold === null)
    .sort((a, b) => Number(Boolean(b.batch.repair)) - Number(Boolean(a.batch.repair)))
    .map((entry) => ({
      ...entry,
      unclaimed: entry.unclaimed.filter((g) =>
        entry.batch.repair ? !heldRepairGates.has(g) : !heldNormalGates.has(g) && !heldRepairGates.has(g),
      ),
    }))
    .filter((entry) => entry.unclaimed.length > 0)
  const actionableVerify = actionableCandidates[0]
  const heldVerify = candidatesToCheck.find((entry) => entry.hold !== null)

  const hasActiveRepairCandidate = Boolean(
    direct?.candidates.some(
      (c) => c.repair && c.repairBase === delivery.main.sha && (c.state === 'queued' || c.state === 'batched'),
    ),
  )
  const readyRepair =
    main === 'failed' || main === 'cancelled'
      ? [...ready, ...held.filter((h) => h.reason === 'capacity')].find((r) => isRepairLabels(r.labels))
      : undefined
  const runnableVerifications = actionableCandidates.reduce((sum, entry) => sum + entry.unclaimed.length, 0)
  const runnableBuilds =
    !uncertain && authority === 'local-coordinator-only'
      ? main === 'passed' || main === 'pending'
        ? ready.length
        : readyRepair && !hasActiveRepairCandidate
          ? 1
          : 0
      : 0
  const hasRunnableWork = runnableVerifications > 0 || runnableBuilds > 0
  const activeEnrolled = direct ? direct.slots.filter((s) => !s.revoked) : []
  const enrolledSlots = activeEnrolled.length
  const allSlotsRevoked = Boolean(direct && direct.slots.length > 0 && enrolledSlots === 0)
  const sameOwner = (a: string, b: string) => a === b || a.split('@', 1)[0] === b.split('@', 1)[0]
  const hostBySlot = (() => {
    const bases = activeEnrolled.map((s) => s.slot.split('@', 1)[0])
    const stemCounts = new Map<string, number>()
    for (const base of bases) {
      const stem = base.replace(/[-_]\d+$/, '')
      if (stem && stem !== base) stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1)
    }
    const map = new Map<string, string>()
    for (const s of activeEnrolled) {
      const base = s.slot.split('@', 1)[0]
      const stem = base.replace(/[-_]\d+$/, '')
      map.set(s.slot, stem && stem !== base && (stemCounts.get(stem) ?? 0) >= 2 ? stem : base)
    }
    return map
  })()

  // Per-slot fault isolation: one stale slot never freezes healthy sibling slots across the fleet.
  const isStaleSlot = (slotId: string) => expiredOrStopRequired.some((e) => sameOwner(e.owner, slotId))
  const isActiveSlot = (slotId: string) =>
    !isStaleSlot(slotId) &&
    (activeReservations.some((r) => sameOwner(r.owner, slotId)) ||
      activeVerifications.some((v) => sameOwner(v.owner, slotId)))

  const staleSlots = activeEnrolled.filter((s) => isStaleSlot(s.slot)).length
  const activeSlotsCount = activeReservations.length + activeVerifications.length
  const healthyIdleList = activeEnrolled.filter((s) => !isStaleSlot(s.slot) && !isActiveSlot(s.slot))
  const idleSlots = enrolledSlots
    ? Math.min(healthyIdleList.length, Math.max(0, enrolledSlots - activeSlotsCount))
    : 0
  const slotsExhausted = enrolledSlots > 0 && idleSlots === 0

  const byHostMap = new Map<
    string,
    { host: string; enrolled: number; active: number; stale: number; idle: number }
  >()
  for (const s of activeEnrolled) {
    const host = hostBySlot.get(s.slot) ?? s.slot.split('@', 1)[0]
    const entry = byHostMap.get(host) ?? { host, enrolled: 0, active: 0, stale: 0, idle: 0 }
    entry.enrolled++
    if (isStaleSlot(s.slot)) entry.stale++
    else if (isActiveSlot(s.slot)) entry.active++
    else entry.idle++
    byHostMap.set(host, entry)
  }
  const byHost = [...byHostMap.values()]

  // Read-only non-binding parallel fan-out preview across ALL healthy idle slots on ALL hosts.
  // Never confers ownership; workers still claim atomically via bakery_work / bakery_candidate_take.
  const dispatchPlan: { slot: string; host: string; action: 'verify' | 'build'; ref: string; gate?: string }[] = []
  if (!uncertain && !full && authority === 'local-coordinator-only' && idleSlots > 0) {
    const maxBudget =
      roster?.maxActive != null ? Math.min(idleSlots, Math.max(0, roster.maxActive - progress.active)) : idleSlots
    const usedSlots = new Set<string>()
    const hostLoad = new Map<string, number>()
    for (const h of byHost) hostLoad.set(h.host, h.active)
    const pickIdleSlot = (predicate: (s: (typeof activeEnrolled)[number]) => boolean) => {
      if (dispatchPlan.length >= maxBudget) return null
      const candidatesForSlot = healthyIdleList
        .map((s, idx) => ({ s, idx, host: hostBySlot.get(s.slot) ?? s.slot.split('@', 1)[0] }))
        .filter(({ s }) => !usedSlots.has(s.slot) && predicate(s))
        .sort((a, b) => (hostLoad.get(a.host) ?? 0) - (hostLoad.get(b.host) ?? 0) || a.idx - b.idx)
      const chosen = candidatesForSlot[0]
      if (!chosen) return null
      usedSlots.add(chosen.s.slot)
      hostLoad.set(chosen.host, (hostLoad.get(chosen.host) ?? 0) + 1)
      return chosen
    }
    const planBatches = actionableCandidates.map((entry) => ({
      batch: entry.batch,
      unclaimed: [...entry.unclaimed],
    }))
    // Pass 1a: Scarce OS gates first across every eligible batch.
    for (const item of planBatches) {
      const ref = item.batch.issues.map((n) => '#' + n).join(', ')
      for (const gate of [...item.unclaimed]) {
        if (gate === 'review') continue
        const chosen = pickIdleSlot(
          (s) =>
            s.roles.includes(gate as 'linux' | 'macos' | 'windows') &&
            !item.batch.authors.includes(s.slot.split('@', 1)[0]),
        )
        if (!chosen) continue
        item.unclaimed = item.unclaimed.filter((g) => g !== gate)
        dispatchPlan.push({
          slot: chosen.s.slot.split('@', 1)[0],
          host: chosen.host,
          action: 'verify',
          ref,
          gate,
        })
      }
    }
    // Pass 1b: Review gates across remaining idle slots (balanced across hosts).
    for (const item of planBatches) {
      if (!item.unclaimed.includes('review')) continue
      const ref = item.batch.issues.map((n) => '#' + n).join(', ')
      const chosen = pickIdleSlot(
        (s) => s.roles.includes('review') && !item.batch.authors.includes(s.slot.split('@', 1)[0]),
      )
      if (!chosen) continue
      item.unclaimed = item.unclaimed.filter((g) => g !== 'review')
      dispatchPlan.push({
        slot: chosen.s.slot.split('@', 1)[0],
        host: chosen.host,
        action: 'verify',
        ref,
        gate: 'review',
      })
    }
    // Pass 2: Ready builds spread across ALL hosts with healthy idle build slots.
    const buildCandidates =
      main === 'passed' || main === 'pending'
        ? ready
        : (main === 'failed' || main === 'cancelled') && readyRepair && !hasActiveRepairCandidate
          ? [readyRepair]
          : []
    for (const issue of buildCandidates) {
      const chosen = pickIdleSlot(
        (s) =>
          s.roles.includes('build') &&
          (!issue.assign || s.roles.includes(issue.assign as 'build' | 'review' | 'linux' | 'macos' | 'windows')) &&
          issue.scope.devices.every((d) =>
            s.roles.includes(d as 'build' | 'review' | 'linux' | 'macos' | 'windows'),
          ),
      )
      if (!chosen) continue
      dispatchPlan.push({
        slot: chosen.s.slot.split('@', 1)[0],
        host: chosen.host,
        action: 'build',
        ref: '#' + issue.number,
      })
    }
  }

  const fleetHasDispatchableWork = enrolledSlots > 0 ? dispatchPlan.length > 0 : hasRunnableWork
  const blockedByGlobalStop = enrolledSlots === 0 && expiredOrStopRequired.length > 0
  const allRemainingSlotsStale = enrolledSlots > 0 && idleSlots === 0 && staleSlots > 0
  const saturation = {
    enrolledSlots,
    activeSlots: activeSlotsCount,
    staleSlots,
    idleSlots,
    runnableBuilds,
    runnableVerifications,
    shouldDispatch:
      !uncertain &&
      !blockedByGlobalStop &&
      !full &&
      !allSlotsRevoked &&
      !slotsExhausted &&
      fleetHasDispatchableWork,
    reason: uncertain
      ? 'refresh_required'
      : blockedByGlobalStop || allRemainingSlotsStale
        ? 'confirm_stop_before_dispatch'
        : full
          ? 'capacity_full'
          : allSlotsRevoked
            ? 'no_enrolled_slots'
            : slotsExhausted
              ? 'all_slots_busy'
              : fleetHasDispatchableWork
                ? main === 'pending'
                  ? 'main_ci_pending_keep_builders_and_verifiers_saturated'
                  : main === 'failed' || main === 'cancelled'
                    ? 'repair_lane_runnable'
                    : 'runnable_work_available'
                : hasRunnableWork && enrolledSlots > 0
                  ? 'no_matching_idle_slot'
                  : expiredOrStopRequired.length
                    ? 'confirm_stop_before_dispatch'
                    : main === 'pending'
                      ? 'waiting_on_main_ci'
                      : main === 'failed' || main === 'cancelled' || main === 'action_required'
                        ? 'main_ci_blocked'
                        : 'queue_clear',
    ...(byHost.length ? { byHost } : {}),
    ...(dispatchPlan.length ? { dispatchPlan } : {}),
  }

  const waitingStatus = uncertain
    ? ('refresh_required' as const)
    : expiredOrStopRequired.length
      ? ('explicit_stop_required' as const)
      : main === 'failed' || main === 'cancelled' || main === 'action_required'
        ? ('main_ci_blocked' as const)
        : activeReservations.length || activeVerifications.length
          ? ('active_work' as const)
          : hasRunnableWork
            ? ('ready' as const)
            : main === 'pending'
              ? ('main_ci_pending' as const)
              : externalApprovalCount && !ready.length && !directPending
                ? ('awaiting_external_approval' as const)
                : clear
                  ? roster
                    ? ('complete' as const)
                    : ('confirm_with_coordinator' as const)
                  : ('ready' as const)

  const nextPermittedActions: { action: string; reason: string; readOnly: boolean; ref?: string }[] = []
  if (uncertain) {
    nextPermittedActions.push({
      action: 'refresh',
      reason: 'Incomplete PR or main CI evidence; re-read live state before acting.',
      readOnly: true,
    })
  }
  if (expiredOrStopRequired.length) {
    nextPermittedActions.push({
      action: 'confirm_stop',
      reason:
        'Confirm expired or superseded workers have stopped before releasing; never force-reclaim live work.',
      readOnly: false,
      ref: expiredOrStopRequired[0].ref,
    })
  }
  // Put runnable verification, repair, and build actions FIRST so a pending main CI run
  // never causes orchestrators to pause idle builders or verifiers.
  if (actionableVerify) {
    nextPermittedActions.push({
      action: 'verify_candidate',
      reason:
        (actionableVerify.batch.repair ? 'Priority repair batch: claim ' : 'Claim ') +
        'an unclaimed independent gate (' +
        actionableVerify.unclaimed.join(', ') +
        ') via bakery_candidate_take; do not duplicate active work.',
      readOnly: false,
      ref: actionableVerify.batch.issues.map((n) => '#' + n).join(', '),
    })
  }
  if (!uncertain && readyRepair && !hasActiveRepairCandidate && authority === 'local-coordinator-only') {
    nextPermittedActions.push({
      action: 'claim_repair_work',
      reason:
        'Claim scoped repair issue #' +
        readyRepair.number +
        ' on failing ' +
        delivery.branch +
        ' ' +
        delivery.main.sha.slice(0, 7) +
        ' via bakery_work; normal work stays held.',
      readOnly: false,
      ref: '#' + readyRepair.number,
    })
  }
  if (!uncertain && (main === 'passed' || main === 'pending') && ready.length && authority === 'local-coordinator-only') {
    nextPermittedActions.push({
      action: 'claim_scoped_work',
      reason:
        main === 'pending'
          ? 'Main CI is pending; keep all idle builders saturated via bakery_work({ waitSeconds: 25 }) (only final main push waits for concurrency slot).'
          : 'Reserve one independent ready issue via bakery_work/bakery_take with a stable requestId.',
      readOnly: false,
      ref: '#' + ready[0].number,
    })
  }
  if (primaryBlocker && (main === 'failed' || main === 'cancelled')) {
    nextPermittedActions.push({
      action: 'restore_main_ci',
      reason: repairPulls.length
        ? 'Main CI failed on ' +
          delivery.main.sha.slice(0, 7) +
          '; audit/verify repair PR #' +
          repairPulls[0].number +
          ' (approval and integration remain separate authorities).'
        : 'Main CI failed on ' + delivery.main.sha.slice(0, 7) + '; inspect failing checks before landings.',
      readOnly: true,
      ref: repairPulls[0] ? 'PR #' + repairPulls[0].number : delivery.main.sha.slice(0, 7),
    })
  } else if (primaryBlocker && main === 'action_required') {
    nextPermittedActions.push({
      action: 'await_main_workflow_approval',
      reason:
        'Main CI workflow requires maintainer approval (action_required) on ' +
        delivery.main.sha.slice(0, 7) +
        '; hold merges and final gates until approved and green.',
      readOnly: true,
      ref: delivery.main.sha.slice(0, 7),
    })
  } else if (main === 'pending') {
    nextPermittedActions.push({
      action: 'wait_main_ci',
      reason:
        direct?.pushQueue && !direct.pushQueue.safeToAdvance
          ? (direct.pushQueue.reason === 'target_ci_inflight_cap'
              ? 'Main CI in-flight cap reached on '
              : 'Main CI concurrency slot busy on ') +
            delivery.main.sha.slice(0, 7) +
            '; only final main push waits while builders, staging, and 4-gate verification continue.'
          : 'Main CI is running on ' +
            delivery.main.sha.slice(0, 7) +
            '; keep builders and verifiers running while landings follow CI policy.',
      readOnly: true,
      ref: delivery.main.sha.slice(0, 7),
    })
  }
  if (heldVerify) {
    const ref = heldVerify.batch.issues.map((n) => '#' + n).join(', ')
    nextPermittedActions.push({
      action: 'wait_main_ci_before_final_gate',
      reason:
        heldVerify.unclaimed.length === 1
          ? 'Final unclaimed gate (' +
            heldVerify.unclaimed[0] +
            ') held until ' +
            delivery.branch +
            ' CI passes (current state: ' +
            main +
            ').'
          : 'Remaining gates (' +
            heldVerify.unclaimed.join(', ') +
            ') held while ' +
            delivery.branch +
            ' CI is ' +
            main +
            '.',
      readOnly: true,
      ref,
    })
  }
  const outdatedEntries = (direct?.slots ?? []).filter((s) => !s.revoked && s.outdatedWorker)
  if (outdatedEntries.length) {
    const names = [...new Set(outdatedEntries.map((s) => s.slot.split('@', 1)[0]))]
    const missingSet = new Set<string>()
    for (const entry of outdatedEntries) {
      for (const f of WORKER_FEATURES) {
        if (!entry.workerFeatures?.includes(f)) missingSet.add(f)
      }
    }
    const missingList = [...missingSet]
    nextPermittedActions.push({
      action: 'upgrade_outdated_workers',
      reason:
        'Outdated worker protocol observed on ' +
        names.join(', ') +
        (missingList.length ? ' (missing ' + missingList.join(', ') + ')' : '') +
        '. Upgrade those worker checkouts so all hosts stay current.',
      readOnly: true,
      ref: names.join(', '),
    })
  }
  const cancelledMainRuns = direct?.pushQueue?.cancelledMainRuns ?? []
  for (const run of cancelledMainRuns) {
    nextPermittedActions.push({
      action: 'recover_cancelled_main_ci',
      reason:
        `Main push CI run ${run.runId} (${run.workflow}) for ${run.head.slice(0, 7)} (` +
        `${run.issues.map((n) => '#' + n).join(', ')}) was cancelled` +
        `${run.jobsCount === 0 ? ' with 0 jobs (concurrency eviction)' : ''}; ` +
        'do not mark verified. Explicit maintainer approval required before rerun.',
      readOnly: true,
      ref: `run:${run.runId} ${run.head.slice(0, 7)}`,
    })
  }
  if (!uncertain && externalApprovalCount) {
    nextPermittedActions.push({
      action: 'await_external_approval',
      reason:
        externalApprovalCount +
        ' PR(s) passed checks and wait on external independent approval (never auto-approve).',
      readOnly: true,
    })
  }

  const runtime = runtimeStatus()
  const recovery = {
    main: {
      branch: delivery.branch,
      sha: delivery.main.sha,
      state: main,
      primaryBlocker,
      ...(direct?.pushQueue
        ? {
            concurrencyQueue: {
              safeToAdvance: direct.pushQueue.safeToAdvance,
              ...(direct.pushQueue.reason ? { reason: direct.pushQueue.reason } : {}),
              ...(direct.pushQueue.workflow ? { workflow: direct.pushQueue.workflow } : {}),
              ...(direct.pushQueue.queuedRunId != null ? { queuedRunId: direct.pushQueue.queuedRunId } : {}),
              ...(direct.pushQueue.queuedHead ? { queuedHead: direct.pushQueue.queuedHead } : {}),
              workflows: direct.pushQueue.workflows,
            },
          }
        : {}),
      ...(cancelledMainRuns.length ? { cancelledMainRuns } : {}),
    },
    candidates: {
      queued: direct?.metrics.queuedCandidates ?? 0,
      batched: direct?.candidates.filter((c) => c.state === 'batched').length ?? 0,
      blocked: direct?.metrics.blockedCandidates ?? 0,
      batches: (direct?.batches ?? []).map((b) => {
        const unclaimed = b.missing.filter((g) => !b.checks.some((c) => c.gate === g && c.outcome === 'active'))
        const holdReason = batchHoldReason(b, unclaimed)
        return {
          id: b.id,
          head: b.head,
          parent: b.parent,
          state: b.state,
          issues: b.issues,
          missing: b.missing,
          ...(b.repair ? { repair: true as const, repairBase: b.repairBase } : {}),
          ...(b.blockReason ? { blockReason: b.blockReason } : {}),
          staleToMain: !chainedBatches.has(b.id),
          heldForMainCi: holdReason !== null,
          ...(holdReason ? { holdReason } : {}),
        }
      }),
    },
    work: {
      activeReservations,
      activeVerifications,
      expiredOrStopRequired,
    },
    waiting: {
      status: waitingStatus,
      uncertain,
      explicitStopCount: expiredOrStopRequired.length,
      externalApprovalCount,
    },
    saturation,
    nextPermittedActions,
  }

  return {
    progress,
    approvals,
    repo,
    authority,
    next: resolvedNext,
    stale: false as const,
    synced: Date.now(),
    canApprove: false,
    canMerge: false,
    runtime,
    ...delivery,
    team: roster,
    direct,
    recovery,
    pulls,
    ready,
    held,
    reservations: visibleReservations,
  }
}
