import type { Ticket } from './src/issues.ts'
import type { Scope } from './src/workflow.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

const progressStepIdRe = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i
const progressSecretPrefixRe = /^(?:gh[pousr]_|github_pat_|sk-|akia[0-9a-z]{4,}|asia[0-9a-z]{4,}|xox[baprs]-|eyj[a-z0-9_-]{10,})/i
const progressStepIdSchema = z
  .string()
  .regex(progressStepIdRe)
  .refine((v) => !progressSecretPrefixRe.test(v), 'Step identifier must not resemble a credential or token.')

// Strictly sanitized aggregate progress metadata reported on renew / candidate_renew heartbeats.
// Disallows whitespace, paths, CLI flags, raw logs, argv, URLs, and credentials by schema.
export const progressReportSchema = z
  .strictObject({
    step: progressStepIdSchema,
    lastCompletedStep: progressStepIdSchema.optional(),
    completedSteps: z.number().int().min(0).max(1_000_000).optional(),
    totalSteps: z.number().int().min(1).max(1_000_000).optional(),
    stepElapsedMs: z.number().int().min(0).max(86_400_000).optional(),
    activeChildren: z.number().int().min(0).max(1024).optional(),
  })
  .refine(
    (v) => v.totalSteps === undefined || v.completedSteps === undefined || v.completedSteps <= v.totalSteps,
    'completedSteps must not exceed totalSteps.',
  )

export type ProgressInput = z.infer<typeof progressReportSchema>

export type LeaseProgress = {
  heartbeatAt: number
  progressAt?: number
  step?: string
  stepStartedAt?: number
  lastCompletedStep?: string
  completedSteps?: number
  totalSteps?: number
  stepElapsedMs?: number
  activeChildren?: number
}

export type LeaseLiveness = 'active_progress' | 'heartbeat_alive' | 'awaiting_heartbeat' | 'expired'

export const LEASE_HEARTBEAT_FRESH_MS = 5 * 60_000

export function mergeLeaseProgress(
  prev: LeaseProgress | undefined,
  input: ProgressInput | undefined,
  now = Date.now(),
): LeaseProgress {
  if (!input) {
    if (!prev) return { heartbeatAt: now }
    // Heartbeat-only renew refreshes heartbeatAt and preserves durable step context,
    // while dropping volatile instantaneous readings so stale counts are never shown as live.
    const { activeChildren: _ac, stepElapsedMs: _se, ...durable } = prev
    return {
      ...durable,
      heartbeatAt: now,
    }
  }
  const parsed = progressReportSchema.parse(input)
  const stepChanged = parsed.step !== prev?.step
  const stepStartedAt = stepChanged ? now : (prev?.stepStartedAt ?? now)
  const lastCompletedStep = parsed.lastCompletedStep ?? prev?.lastCompletedStep
  const advanced =
    !prev ||
    prev.progressAt === undefined ||
    stepChanged ||
    (parsed.lastCompletedStep !== undefined && parsed.lastCompletedStep !== prev.lastCompletedStep) ||
    (parsed.completedSteps !== undefined && parsed.completedSteps !== prev.completedSteps)
  const progressAt = advanced ? now : prev.progressAt
  return {
    heartbeatAt: now,
    progressAt,
    step: parsed.step,
    stepStartedAt,
    ...(lastCompletedStep ? { lastCompletedStep } : {}),
    ...(parsed.completedSteps !== undefined ? { completedSteps: parsed.completedSteps } : {}),
    ...(parsed.totalSteps !== undefined ? { totalSteps: parsed.totalSteps } : {}),
    ...(parsed.stepElapsedMs !== undefined ? { stepElapsedMs: parsed.stepElapsedMs } : {}),
    ...(parsed.activeChildren !== undefined ? { activeChildren: parsed.activeChildren } : {}),
  }
}

export function classifyLeaseLiveness(
  lease: { expires: number; progress?: LeaseProgress },
  now = Date.now(),
): LeaseLiveness {
  if (lease.expires <= now) return 'expired'
  const progress = lease.progress
  if (!progress || now - progress.heartbeatAt > LEASE_HEARTBEAT_FRESH_MS) return 'awaiting_heartbeat'
  const hasFreshStepProgress =
    progress.progressAt !== undefined &&
    now - progress.progressAt <= LEASE_HEARTBEAT_FRESH_MS &&
    Boolean(progress.step || progress.lastCompletedStep || progress.completedSteps !== undefined)
  if (hasFreshStepProgress || (progress.activeChildren ?? 0) > 0) {
    return 'active_progress'
  }
  return 'heartbeat_alive'
}

export type TaskIdentity = {
  number: number
  scope: Scope
  parentUrl: string | null
  assignment: string | null
}
export function matchesTask(ticket: Ticket, expected: TaskIdentity) {
  return (
    !!expected &&
    ticket.number === expected.number &&
    !ticket.children &&
    !ticket.owners.length &&
    (ticket.parent?.url ?? null) === expected.parentUrl &&
    ticket.assign === expected.assignment &&
    ticket.labels.filter((l) => l.toLowerCase().startsWith('bakery:assign:')).length <= 1 &&
    isDeepStrictEqual(ticket.scope, expected.scope)
  )
}
export type Claim = TaskIdentity & {
  candidate?: string
  candidateState?: 'queued' | 'batched' | 'blocked' | 'landed'
  landedSha?: string
  writeLockReleased?: boolean
  starting?: boolean
  started?: boolean
  repairBase?: string
  delivery?: 'pull_request' | 'direct'
  generation: number
  owner: string
  fence: string
  expires: number
  revision: string
  progress?: LeaseProgress
}

export type LandedWriteLockContext = {
  liveMainTip: string
  verifiedGreenMainSha?: string
  activeBatchCandidateIds?: ReadonlySet<string>
  gitHasAncestor: (ancestor: string, descendant: string) => boolean
  indeterminate?: boolean
}

const sha40QueueRe = /^[a-f0-9]{40}$/i

// Separate post-land write-path locks from verification, dependency blocking, and same-issue deduplication.
// Strictly fail-closed: only releases the overlapping path/device write lock of a `landed` candidate when
// real git ancestry proves `landedSha` is already incorporated into a verified green `main` commit AND that
// green commit is still an ancestor of the live remote `main` tip (zero active build/batch/PR/rollback).
// Same-issue dedupe (`claim.candidate`), `dependsOn` blocking, and unverified/post-merge audit state stay intact.
export function applyLandedWriteLockSeparation(
  claims: readonly Claim[],
  context?: LandedWriteLockContext | null,
): Claim[] {
  if (!context) return [...claims]
  const liveTip = context.liveMainTip?.trim().toLowerCase() ?? ''
  const greenSha = context.verifiedGreenMainSha?.trim().toLowerCase() ?? ''
  if (!sha40QueueRe.test(liveTip) || !sha40QueueRe.test(greenSha)) return [...claims]
  let greenOnLiveTip = false
  try {
    greenOnLiveTip = Boolean(context.gitHasAncestor(greenSha, liveTip))
  } catch {
    return [...claims]
  }
  if (!greenOnLiveTip) return [...claims]

  const activeNonCandidateNumbers = new Set(claims.filter((c) => !c.candidate).map((c) => c.number))
  return claims.map((claim) => {
    if (!claim.candidate || claim.candidateState !== 'landed') return claim
    const landedSha = claim.landedSha?.trim().toLowerCase() ?? ''
    if (!sha40QueueRe.test(landedSha)) return claim
    if (activeNonCandidateNumbers.has(claim.number)) return claim
    const candidateId = claim.fence.startsWith('candidate/') ? claim.fence.slice('candidate/'.length) : ''
    if (candidateId && context.activeBatchCandidateIds?.has(candidateId)) return claim
    let landedOnGreen = false
    try {
      landedOnGreen = Boolean(context.gitHasAncestor(landedSha, greenSha))
    } catch {
      landedOnGreen = false
    }
    return landedOnGreen ? { ...claim, writeLockReleased: true } : claim
  })
}
const normalize = (s: string) => s.normalize().toLowerCase()
export function pathMatches(a: string, b: string) {
  const x = normalize(a).replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '')
  const y = normalize(b).replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '')
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/')
}
export function normalizeEditPaths(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw) || !raw.length) throw Error('PR edit reservation requires non-empty allowed paths.')
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string') throw Error('Invalid path in PR edit reservation.')
    const clean = entry.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
    const segments = clean.split('/')
    if (
      !clean ||
      clean.startsWith('/') ||
      segments.some((seg) => seg === '' || seg === '.' || seg === '..') ||
      clean.includes('\0') ||
      clean.includes('*') ||
      clean.includes('?')
    )
      throw Error('Invalid or unsafe path in PR edit reservation: ' + entry)
    const key = normalize(clean)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(clean)
    }
  }
  return out.sort()
}
export function pathWithinScope(filePath: string, allowedPaths: readonly string[]): boolean {
  const f = normalize(filePath).replaceAll('\\', '/').replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '')
  const segs = f.split('/')
  if (!f || segs.some((seg) => seg === '' || seg === '.' || seg === '..')) return false
  return allowedPaths.some((p) => {
    const s = normalize(p).replaceAll('\\', '/').replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '')
    return Boolean(s) && (f === s || f.startsWith(s + '/'))
  })
}
export type PullEditLock = { number: number; paths: string[] }
function overlaps(a: Scope, b: Scope) {
  if (!a || !b) return true
  const devices = b.devices.map(normalize)
  return (
    a.devices.some((d) => devices.includes(normalize(d))) ||
    a.paths.some((x) => b.paths.some((y) => pathMatches(x, y)))
  )
}

export function overlappingPaths(scope: Scope | null | undefined, files: readonly string[] | undefined): string[] {
  if (!scope?.paths?.length || !files?.length) return []
  const matched: string[] = []
  const seen = new Set<string>()
  for (const file of files) {
    if (scope.paths.some((p) => pathMatches(p, file))) {
      const key = normalize(file)
      if (!seen.has(key)) {
        seen.add(key)
        matched.push(file)
      }
    }
  }
  return matched
}

export type PullOverlapDetail = {
  pull: number
  kind: 'direct' | 'overlap'
  files: string[]
  registryFiles: string[]
  centralRegistryOnly: boolean
  conflicting: boolean
  mergeable: string
  draft: boolean
  owner: string | null
  nextAction: string
  resolutionOrder: number
  integrationMode: 'serial_registry' | 'resolve_conflict_first' | 'standard_overlap'
}

export function describePullOverlaps(
  issue: Ticket | undefined,
  link: { direct: number[]; possible: number[] } | undefined,
  pulls: readonly {
    number: number
    files?: string[]
    mergeable?: string
    draft?: boolean
    author?: string
    nextAction?: string
    inspection?: { outcome?: string; owner?: string } | null
  }[],
  serialRegistryPaths: readonly string[] = [],
): PullOverlapDetail[] {
  if (!issue || !link) return []
  const byNumber = new Map(pulls.map((p) => [p.number, p]))
  const entries: { pull: number; kind: 'direct' | 'overlap' }[] = [
    ...link.direct.map((pull) => ({ pull, kind: 'direct' as const })),
    ...link.possible
      .filter((pull) => !link.direct.includes(pull))
      .map((pull) => ({ pull, kind: 'overlap' as const })),
  ]
  const details = entries.map(({ pull, kind }) => {
    const pr = byNumber.get(pull)
    const files = overlappingPaths(issue.scope, pr?.files)
    const registryFiles = serialRegistryPaths.length
      ? files.filter((f) => serialRegistryPaths.some((reg) => pathMatches(f, reg)))
      : []
    const centralRegistryOnly = files.length > 0 && registryFiles.length === files.length
    const mergeable = pr?.mergeable ?? 'UNKNOWN'
    const conflicting = mergeable === 'CONFLICTING'
    const draft = Boolean(pr?.draft)
    const owner = pr?.inspection?.outcome === 'active' && pr.inspection.owner ? pr.inspection.owner : pr?.author || null
    const integrationMode: PullOverlapDetail['integrationMode'] = conflicting
      ? 'resolve_conflict_first'
      : centralRegistryOnly
        ? 'serial_registry'
        : 'standard_overlap'
    return {
      pull,
      kind,
      files,
      registryFiles,
      centralRegistryOnly,
      conflicting,
      mergeable,
      draft,
      owner,
      nextAction: pr?.nextAction ?? 'Review changes',
      resolutionOrder: 0,
      integrationMode,
    }
  })
  details.sort(
    (a, b) =>
      Number(a.kind !== 'direct') - Number(b.kind !== 'direct') ||
      Number(a.draft) - Number(b.draft) ||
      Number(a.conflicting) - Number(b.conflicting) ||
      a.pull - b.pull,
  )
  return details.map((d, idx) => ({ ...d, resolutionOrder: idx + 1 }))
}

export type Links = Map<number, { direct: number[]; possible: number[] }>

export type DirectRepairIdlePullOverlapBypass = {
  issue: number
  failingSha: string
  idleOverlapPulls: number[]
  reverifyPullsAfterLanding: true
}

// Fail-closed unique direct-repair deadlock breaker:
// When main is definitively failed/cancelled, effectiveRepairMode is 'direct', zero open repair PRs exist,
// and there is strictly ONE eligible repair issue matching the exact failing SHA with zero active writes/edits/
// reservations/slices/trains/direct PR links, allow that sole repair issue to bypass `possible` file overlaps
// from idle ordinary (non-repair) open PRs so main can heal. Every precondition is re-checked atomically at
// claim, start, renew, and pre-land validation, and landing advances main (invalidating prior PR inspections/approvals).
export function effectiveLinksForUniqueDirectRepair(input: {
  rows: readonly Ticket[]
  linked: Links
  pullsByNumber: ReadonlyMap<number, { labels: readonly string[]; labelsVerified: boolean }>
  mainFailed: boolean
  failingSha: string | null | undefined
  repairMode: 'direct' | 'pull_request'
  openRepairPullsCount: number
  activeTrain: boolean
  claims: readonly Claim[]
  activePullEditLocks: readonly PullEditLock[]
  activePullInspectionNumbers: ReadonlySet<number>
  activeSlicePullNumbers: ReadonlySet<number>
  activeCandidateChecksOnOtherBatches: boolean
  isRepairEligible: (row: Ticket, failingSha: string) => boolean
  isRepairPullLabels: (labels: readonly string[]) => boolean
  self?: { number: number; fence?: string; candidateId?: string }
}): { linked: Links; bypassed: DirectRepairIdlePullOverlapBypass | null } {
  const { linked } = input
  const sha = input.failingSha?.trim() ?? ''
  if (
    !input.mainFailed ||
    !sha40QueueRe.test(sha) ||
    input.repairMode !== 'direct' ||
    input.openRepairPullsCount > 0 ||
    input.activeTrain ||
    input.activeCandidateChecksOnOtherBatches
  ) {
    return { linked, bypassed: null }
  }
  const hasOtherActiveReservation = input.claims.some(
    (c) =>
      !c.candidate &&
      !(input.self && c.number === input.self.number && (!input.self.fence || c.fence === input.self.fence)),
  )
  if (hasOtherActiveReservation) return { linked, bypassed: null }
  const hasOtherActiveCandidate = input.claims.some(
    (c) =>
      Boolean(c.candidate) &&
      (c.candidateState === 'queued' || c.candidateState === 'batched') &&
      !(
        input.self &&
        ((input.self.fence && c.fence === input.self.fence) ||
          (input.self.candidateId &&
            (c.fence === 'candidate/' + input.self.candidateId || c.candidate === input.self.candidateId)))
      ),
  )
  if (hasOtherActiveCandidate) return { linked, bypassed: null }

  // Zero active PR edit/replace leases anywhere in the repository while red-main bypass runs.
  if (input.activePullEditLocks.length > 0) return { linked, bypassed: null }

  const matchingRepairs = input.rows.filter(
    (r) => r.group !== 'Closed' && input.isRepairEligible(r, sha),
  )
  if (matchingRepairs.length !== 1) return { linked, bypassed: null }
  const repair = matchingRepairs[0]
  if (input.self && repair.number !== input.self.number) return { linked, bypassed: null }
  if (
    !repair.scope?.paths.length ||
    repair.children ||
    repair.owners.length ||
    repair.priority?.includes(' / ')
  ) {
    return { linked, bypassed: null }
  }
  const stageOk = input.self
    ? (repair.group === 'Open' && repair.stage === 'Todo' && repair.workflow === 'ready') ||
      (repair.stage === 'In Progress' && (repair.workflow === 'ready' || repair.workflow === 'running'))
    : repair.group === 'Open' && repair.stage === 'Todo' && repair.workflow === 'ready'
  if (!stageOk) return { linked, bypassed: null }

  const issuesByNumber = new Map(input.rows.map((r) => [r.number, r]))
  const unmetDep = repair.scope.dependsOn.some((depNum) => {
    const dep = issuesByNumber.get(depNum)
    return (
      dep?.workflow !== 'verified' ||
      dep?.group !== 'Closed' ||
      ['Not planned', 'Duplicate'].includes(dep?.stage ?? '')
    )
  })
  if (unmetDep) return { linked, bypassed: null }

  const entry = linked.get(repair.number)
  if (!entry || entry.direct.length > 0 || entry.possible.length === 0) {
    return { linked, bypassed: null }
  }

  // Every PR in `possible` must be a verified-label, idle, ordinary (non-repair) PR with zero active edit/inspect/slice.
  for (const prNum of entry.possible) {
    const prInfo = input.pullsByNumber.get(prNum)
    if (!prInfo || !prInfo.labelsVerified) return { linked, bypassed: null }
    if (input.isRepairPullLabels(prInfo.labels)) return { linked, bypassed: null }
    if (input.activePullEditLocks.some((e) => e.number === prNum)) return { linked, bypassed: null }
    if (input.activePullInspectionNumbers.has(prNum)) return { linked, bypassed: null }
    if (input.activeSlicePullNumbers.has(prNum)) return { linked, bypassed: null }
  }

  const adjusted: Links = new Map(linked)
  adjusted.delete(repair.number)
  return {
    linked: adjusted,
    bypassed: {
      issue: repair.number,
      failingSha: sha,
      idleOverlapPulls: [...new Set(entry.possible)].sort((a, b) => a - b),
      reverifyPullsAfterLanding: true,
    },
  }
}

export function pullLinks(pulls: { number: number; issues: number[]; files?: string[] }[], rows: Ticket[]) {
  const linked: Links = new Map()
  for (const pull of pulls) {
    const touched = new Set(pull.issues)
    const files = pull.files?.length ? { paths: pull.files, devices: [], dependsOn: [] } : null
    const unknown = !files && rows.some((r) => !r.scope && touched.has(r.number))
    for (const row of rows) {
      if (row.scope && (unknown || (files && overlaps(row.scope, files)))) touched.add(row.number)
    }
    for (const n of touched) {
      const refs = linked.get(n) ?? { direct: [], possible: [] }
      const group = pull.issues.includes(n) ? refs.direct : refs.possible
      group.push(pull.number)
      linked.set(n, refs)
    }
  }
  return linked
}

export function plan(
  rows: Ticket[],
  claims: Claim[],
  limit: number,
  linked: Links = new Map(),
  pullEdits: readonly PullEditLock[] = [],
) {
  const issues = new Map(rows.map((row) => [row.number, row]))
  if (issues.size !== rows.length) throw Error('Duplicate issues. Refresh the snapshot.')
  const busy = rows.filter(
    (r) =>
      r.group !== 'Closed' &&
      ((linked.get(r.number)?.direct.length && !!r.scope) ||
        (r.group === 'Active' && r.stage !== 'Blocked' && (r.scope || r.workflow !== 'unplanned')) ||
        ['running', 'review', 'train', 'verify', 'conflict'].includes(r.workflow) ||
        r.owners.length > 0),
  )
  const locks = [...busy, ...claims.filter((c) => !c.writeLockReleased)]
  const ready: Ticket[] = []
  const held: { number: number; reason: string; owner?: string }[] = []
  const open = rows.filter((r) => r.group !== 'Closed')
  const rank = (row: Ticket) => row.priority?.slice(-2).toUpperCase() || 'Z'
  open.sort((a, b) => rank(a).localeCompare(rank(b)) || a.number - b.number)
  for (const row of open) {
    const { number, scope, workflow } = row
    const claim = claims.find((c) => c.number === number)
    const wait = (reason: string) =>
      held.push({ number, reason, owner: claim?.owner || row.owners.join(',') || undefined })
    if (claim?.candidate) wait('candidate ' + claim.candidate)
    else if (claim) wait(claim.expires <= Date.now() ? 'confirm_worker_stopped' : 'claimed')
    else if (linked.has(number)) {
      const { direct, possible } = linked.get(number)
      wait([
        direct.length && 'PR #' + direct.join(', #'),
        possible.length && 'Check overlap with PR #' + possible.join(', #'),
      ].filter(Boolean).join(' · '))
    } else if (row.priority?.includes(' / ')) wait('conflicting_priorities')
    else if (row.children) wait('split_into_children')
    else if (workflow === 'unplanned' && row.group === 'Active') wait('check_status_or_owner')
    else if (workflow !== 'ready') wait(workflow === 'unplanned' ? 'triage' : workflow)
    else if (row.stage !== 'Todo' || row.owners.length) wait('check_status_or_owner')
    else if (!scope) wait('declare_scope')
    else {
      const dep = scope.dependsOn.find(
        (n) =>
          issues.get(n)?.workflow !== 'verified' ||
          issues.get(n)?.group !== 'Closed' ||
          ['Not planned', 'Duplicate'].includes(issues.get(n)?.stage),
      )
      const conflict = locks.find((lock) => overlaps(scope, lock.scope))
      const editConflict = pullEdits.find((pe) =>
        overlaps(scope, { paths: pe.paths, devices: [], dependsOn: [] }),
      )
      if (dep) wait('dependency #' + dep)
      else if (conflict) wait('scope #' + conflict.number)
      else if (editConflict) wait('pr_edit #' + editConflict.number)
      else if (ready.length >= limit) wait('capacity')
      else {
        ready.push(row)
        locks.push(row)
      }
    }
  }
  return { ready, held }
}

export type ReservationConflictReason = 'actual_conflict' | 'board_truncated' | 'stale_mcp_session'

export function diagnoseInvalidClaim(
  rows: Ticket[],
  own: Claim,
  claims: Claim[],
  linked: Links,
  pullEdits: readonly PullEditLock[] = [],
): string | null {
  const other = claims.filter((c) => c.fence !== own.fence)
  const candidates = own.started
    ? rows.map((r) =>
        r.number === own.number && r.stage === 'In Progress' && ['ready', 'running'].includes(r.workflow)
          ? { ...r, stage: 'Todo', group: 'Open', workflow: 'ready' as const }
          : r,
      )
    : rows
  const planned = plan(candidates, other, rows.length, linked, pullEdits)
  const row = planned.ready.find((r) => r.number === own.number)
  if (!row) {
    const held = planned.held.find((h) => h.number === own.number)
    if (held) return held.reason
    const raw = rows.find((r) => r.number === own.number)
    if (!raw) return 'issue_missing'
    if (raw.group === 'Closed') return 'issue_closed'
    return 'not_ready'
  }
  if (row.revision !== own.revision) return 'revision_changed'
  if (!matchesTask(row, own)) return 'task_identity_changed'
  return null
}

export function validClaim(
  rows: Ticket[],
  own: Claim,
  claims: Claim[],
  linked: Links,
  pullEdits: readonly PullEditLock[] = [],
) {
  return diagnoseInvalidClaim(rows, own, claims, linked, pullEdits) === null
}

// One coordinator database. Expiration requires reconciliation, never silent reassignment.
export function reservations(db: DatabaseSync, repository: string) {
  const repo = repository.toLowerCase()
  db.exec(`CREATE TABLE IF NOT EXISTS reservations (
    repo TEXT, request TEXT, number INTEGER, payload TEXT, released INTEGER DEFAULT 0,
    PRIMARY KEY(repo,request))`)
  db.exec('CREATE TABLE IF NOT EXISTS candidates(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id))')
  const list = (): Claim[] => [
    ...db
      .prepare('SELECT payload FROM reservations WHERE repo=? AND released=0')
      .all(repo)
      .map((r) => JSON.parse(String(r.payload))),
    ...db.prepare("SELECT payload FROM candidates WHERE repo=? AND json_extract(payload,'$.state') NOT IN ('withdrawn','complete')")
      .all(repo).map(row => {
        const { id, claim, head, state, landedSha } = JSON.parse(String(row.payload))
        return {
          ...claim,
          fence: 'candidate/' + id,
          owner: 'candidate/' + id,
          candidate: head,
          ...(typeof state === 'string' ? { candidateState: state } : {}),
          ...(typeof landedSha === 'string' ? { landedSha } : {}),
          expires: Number.MAX_SAFE_INTEGER,
        }
      }),
  ]
  function reconcileClosed(rows: Ticket[]) {
    const release = db.prepare(`UPDATE candidates SET payload=json_set(payload,'$.state','complete')
      WHERE repo=? AND json_extract(payload,'$.state')='landed' AND json_extract(payload,'$.claim.number')=?`)
    for (const row of rows) if (row.group === 'Closed') release.run(repo, row.number)
  }
  const activePullEdits = (): PullEditLock[] => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inspections'").get()) return []
    return db
      .prepare(
        'SELECT payload FROM inspections WHERE id IN (SELECT max(id) FROM inspections WHERE repo=? GROUP BY number)',
      )
      .all(repo)
      .map((r) => JSON.parse(String(r.payload)) as { number?: number; mode?: string; outcome?: string; paths?: string[] })
      .filter(
        (item) =>
          item.outcome === 'active' &&
          (item.mode === 'edit' || item.mode === 'replace_from_main') &&
          typeof item.number === 'number' &&
          Array.isArray(item.paths) &&
          item.paths.length > 0,
      )
      .map((item) => ({ number: item.number!, paths: item.paths! }))
  }
  function validate(
    rows: Ticket[],
    own: Claim,
    linked: Links,
    landedWriteLockContext?: LandedWriteLockContext | null,
  ) {
    if (!validClaim(rows, own, applyLandedWriteLockSeparation(list(), landedWriteLockContext), linked, activePullEdits()))
      throw Error('Reservation conflicted. Stop the worker and reconcile.')
  }
  function claim(
    rows: Ticket[],
    number: number,
    owner: string,
    request: string,
    revision: string,
    scope: Scope,
    linked: Links = new Map(),
    options?: {
      onCreated?: (claim: Claim) => void
      assertAtomicPreconditions?: (existing?: Claim) => void
      allowRenewed?: boolean
      repairBase?: string
      delivery?: 'pull_request' | 'direct'
      landedWriteLockContext?: LandedWriteLockContext | null
    },
  ) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const old = db.prepare('SELECT * FROM reservations WHERE repo=? AND request=?').get(repo, request)
      let value: Claim
      if (old) {
        value = JSON.parse(String(old.payload))
        if (
          old.released ||
          value.candidate ||
          (!options?.allowRenewed && value.generation !== 1) ||
          value.owner !== owner ||
          value.number !== number ||
          value.revision !== revision ||
          !isDeepStrictEqual(value.scope, scope) ||
          (value.repairBase ?? undefined) !== (options?.repairBase ?? undefined) ||
          (value.delivery ?? undefined) !== (options?.delivery ?? undefined) ||
          value.expires <= Date.now()
        )
          throw Error('Spent or mismatched request. Reconcile the previous worker.')
        options?.assertAtomicPreconditions?.(value)
        validate(rows, value, linked, options?.landedWriteLockContext)
      } else {
        options?.assertAtomicPreconditions?.(undefined)
        const active = applyLandedWriteLockSeparation(list(), options?.landedWriteLockContext)
        if (owner.includes('@') && active.some((c) => c.owner === owner))
          throw Error('Finish the current assignment first.')
        // Atomic single-repair guarantee: at most one active failing-SHA repair reservation OR
        // queued/batched repair candidate per failing SHA (never blocked by historical blocked/landed rows
        // or stale dead reservations from an older failing SHA).
        if (options?.repairBase) {
          const hasActiveRepairRes = active.some((c) => !c.candidate && c.repairBase === options.repairBase)
          const hasCandidatesTable = Boolean(
            db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidates'").get(),
          )
          const hasActiveRepairCand =
            hasCandidatesTable &&
            Boolean(
              db
                .prepare(
                  "SELECT 1 FROM candidates WHERE repo=? AND json_extract(payload,'$.repair')=1 AND json_extract(payload,'$.repairBase')=? AND json_extract(payload,'$.state') IN ('queued','batched') LIMIT 1",
                )
                .get(repo, options.repairBase),
            )
          if (hasActiveRepairRes || hasActiveRepairCand)
            throw Error('Repair reservation already active for this repository.')
        }
        const row = plan(rows, active, rows.length, linked, activePullEdits()).ready.find((r) => r.number === number)
        if (!row || row.revision !== revision || !isDeepStrictEqual(row.scope, scope))
          throw Error('Work is stale or unavailable. Run bakery_next again.')
        value = {
          generation: 1,
          number,
          owner,
          revision,
          scope: row.scope,
          parentUrl: row.parent?.url ?? null,
          assignment: row.assign,
          fence: randomUUID(),
          expires: Date.now() + 900000,
          ...(options?.repairBase ? { repairBase: options.repairBase } : {}),
          ...(options?.delivery ? { delivery: options.delivery } : {}),
        }
        db.prepare('INSERT INTO reservations(repo,request,number,payload) VALUES(?,?,?,?)').run(
          repo,
          request,
          number,
          JSON.stringify(value),
        )
        options?.onCreated?.(value)
      }
      db.exec('COMMIT')
      return value
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function finish(
    number: number,
    fence: string,
    stopped: boolean,
    rows?: Ticket[],
    linked: Links = new Map(),
    progress?: ProgressInput,
    landedWriteLockContext?: LandedWriteLockContext | null,
    assertAtomicPreconditions?: () => void,
  ) {
    // Only open a SQLite transaction on live renew (`!stopped`); `stopped === true` is invoked from
    // inside outer `atomic(...)` transactions (candidates.submit, team.submit, team.recover) and uses
    // a single CAS UPDATE statement.
    const ownTx = !stopped
    if (ownTx) db.exec('BEGIN IMMEDIATE')
    try {
      if (!stopped) assertAtomicPreconditions?.()
      const current = list().find((c) => c.number === number && c.fence === fence)
      const now = Date.now()
      if (!current || current.candidate || (!stopped && current.expires <= now)) throw Error('Stale reservation')
      if (!stopped) {
        if (!rows) throw Error('Refresh required')
        validate(rows, current, linked, landedWriteLockContext)
      }
      const nextProgress = !stopped ? mergeLeaseProgress(current.progress, progress, now) : current.progress
      const next: Claim = {
        ...current,
        generation: current.generation + 1,
        expires: now + 900000,
        fence: randomUUID(),
        ...(nextProgress ? { progress: nextProgress } : {}),
      }
      const changed = db
        .prepare(
          'UPDATE reservations SET released=?,payload=? WHERE repo=? AND number=? AND payload=? AND released=0',
        )
        .run(Number(stopped), JSON.stringify(next), repo, number, JSON.stringify(current))
      if (!changed.changes) throw Error('Reservation changed')
      if (ownTx) db.exec('COMMIT')
      return stopped ? { released: true } : next
    } catch (error) {
      if (ownTx) db.exec('ROLLBACK')
      throw error
    }
  }
  function request(owner: string, requestId: string, options?: { allowRenewed?: boolean }): Claim | undefined {
    const item = db
      .prepare('SELECT payload FROM reservations WHERE repo=? AND request=? AND released=0')
      .get(repo, requestId)
    const claim = item && (JSON.parse(String(item.payload)) as Claim)
    if (
      claim &&
      !claim.candidate &&
      claim.owner === owner &&
      (options?.allowRenewed || claim.generation === 1) &&
      claim.expires > Date.now()
    )
      return claim
  }
  function started(own: Claim, revision?: string) {
    if (own.expires <= Date.now()) throw Error('Worker expired.')
    const next = { ...own, starting: !revision, started: !!revision, revision: revision ?? own.revision }
    const result = db
      .prepare('UPDATE reservations SET payload=? WHERE repo=? AND number=? AND payload=? AND released=0')
      .run(JSON.stringify(next), repo, own.number, JSON.stringify(own))
    if (!result.changes || own.expires <= Date.now())
      throw Error('Worker changed. Reconcile before starting.')
    return next
  }
  return { list, claim, finish, started, request, reconcileClosed }
}
