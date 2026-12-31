import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import {
  mergeLeaseProgress,
  pathMatches,
  reservations,
  type Claim,
  type LeaseProgress,
  type ProgressInput,
} from './queue.ts'
import {
  DEFAULT_GATES,
  consumerVerificationIdRe,
  repoPolicy,
  resolveGates,
  type ConsumerVerificationRule,
} from './repoPolicy.ts'
import { missingRequiredTestCitations, requiredConsumersFor } from './triage.ts'
import { capacityFull, team } from './team.ts'
import {
  clampDispatchWaitMs,
  ensureTelemetryTable,
  ensureWakeEventsTable,
  recordEvent,
  recordHold as recordTelemetryHold,
  recordWakeEvent,
  summarizeTelemetry,
  wakeCoordinator,
} from './telemetry.ts'

export class CandidateInvalidError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CandidateInvalidError'
  }
}

export class MergeConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MergeConflictError'
  }
}

// Slot enrollment rotates the UUID. Auth and receipt ownership still require the full ID.
export function slotLabel(agent: string) {
  return agent.split('@', 1)[0]
}

function authoredBy(batch: Batch, agent: string) {
  return batch.authors.some((author) => slotLabel(author) === slotLabel(agent))
}

export const gates = DEFAULT_GATES
export type Gate = string

export type FailureClass = 'defect' | 'environment' | 'upstream' | 'undetermined'

export type FailureDiagnostic = {
  class: FailureClass
  test?: string
  location?: string
  predecessorSha?: string
  elapsedMs?: number
  timeoutMs?: number
  cpuCount?: number
  loadAvg?: [number, number, number]
}

export type BlockDiagnostic = {
  gate: Gate
  slot: string
  batchHead: string
  parentSha: string
  failure: FailureDiagnostic
}

export type DescendantConsumerVerification = {
  gate: Gate
  head: string
  landed: string
  agent: string
  count: number
  evidence: string
  verifiedConsumers: string[]
  recordedAt: number
}

export type MissingConsumerRequirement = {
  gate: Gate
  missingConsumers: string[]
  missingRequiredTests: string[]
}

export type PostMergeReverification = {
  head: string
  agent: string
  count: number
  evidence: string
  issue: string
  verifiedAt: number
  mainAtVerify: string
  consumerVerifications?: DescendantConsumerVerification[]
}

export type PostMergeAudit = {
  originalLandedSha: string
  originalState: 'failed' | 'cancelled'
  recordedAt: number
  failingChecks?: string[]
  descendantAcceptance?: {
    agent: string
    count: number
    evidence: string
    issue: string
    head: string
    landed: string
  }
  descendantConsumerVerifications?: DescendantConsumerVerification[]
  reverification?: PostMergeReverification
}

export type Candidate = {
  id: string
  requestId?: string
  claim: Claim
  source: string
  base: string
  head: string
  files?: string[]
  core: boolean
  repair?: boolean
  repairBase?: string
  state: 'queued' | 'batched' | 'blocked' | 'landed' | 'withdrawn' | 'complete'
  blockReason?: string
  blockDiagnostic?: BlockDiagnostic
  blockDiagnostics?: BlockDiagnostic[]
  batchId?: string
  passedAloneOn?: string
  acceptance?: { agent: string; count: number; evidence: string; issue: string; head: string; landed: string }
  postMergeAudit?: PostMergeAudit
  landedSha?: string
  submittedAt: number
  landedAt?: number
}

export type BisectReproHint = {
  gate: Gate
  failedBatchId: string
  failedBatchHead: string
  test?: string
  location?: string
  matchedFiles: string[]
  matchedIssues: number[]
}

export type Batch = {
  id: string
  candidateIds: string[]
  authors: string[]
  issues: number[]
  paths: string[]
  files?: string[]
  core: boolean
  repair?: boolean
  repairBase?: string
  parent: string
  head: string
  commits: Record<string, string>
  bisectOf?: string
  reproHint?: BisectReproHint
  state: 'checking' | 'publishing' | 'landed' | 'bisected' | 'superseded'
  blockReason?: string
  blockDiagnostic?: BlockDiagnostic
  blockDiagnostics?: BlockDiagnostic[]
  createdAt: number
  landedAt?: number
}

export type BisectGroup = {
  id: string
  parentBatchId: string
  parent?: string
  candidateIds: string[]
  reproHint?: BisectReproHint
}

export type Receipt = {
  id: string
  head: string
  gate: Gate
  agent: string
  request: string
  fence: string
  claimedAt?: number
  expires: number
  outcome: 'active' | 'pass' | 'blocked' | 'released'
  count?: number
  evidence?: string
  verifiedConsumers?: string[]
  failure?: FailureDiagnostic
  progress?: LeaseProgress
}

export type ReworkRecord = {
  number: number
  attempts: number
  lastHead: string
  lastCategory: string
  updatedAt: number
}

const failureClassSet = new Set<FailureClass>(['defect', 'environment', 'upstream', 'undetermined'])
const sha40Re = /^[a-f0-9]{40}$/
const controlCharRe = /[\x00-\x1f\x7f]/

export function normalizeComparablePath(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null
  const clean = trimmed
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+$/, '')
  if (!clean || clean === '.' || clean.includes('*') || clean.includes('?')) return null
  const segments = clean.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return null
  return clean.normalize().toLowerCase()
}

export function normalizeFailureLocationFile(location: string | undefined): string | null {
  if (typeof location !== 'string') return null
  const trimmed = location.trim()
  if (!trimmed || /\s/.test(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) return null
  const stripped = trimmed
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/(?::\d+(?:[:,-]\d+)*|#L\d+(?:-L\d+)?)$/i, '')
    .replace(/\/+$/, '')
  if (!stripped || stripped.startsWith('/')) return null
  return normalizeComparablePath(stripped)
}

export function hasNonDefectBlockDiagnostic(item: {
  blockDiagnostic?: BlockDiagnostic
  blockDiagnostics?: readonly BlockDiagnostic[]
}): boolean {
  if (item.blockDiagnostic && item.blockDiagnostic.failure.class !== 'defect') return true
  return Boolean(item.blockDiagnostics?.some((d) => d.failure.class !== 'defect'))
}

function sanitizeFailureDiagnostic(raw: unknown): FailureDiagnostic | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid failure diagnostic.')
  const obj = raw as Record<string, unknown>
  if (typeof obj.class !== 'string' || !failureClassSet.has(obj.class as FailureClass))
    throw Error('Invalid failure class.')
  const clean: FailureDiagnostic = { class: obj.class as FailureClass }
  if (obj.test !== undefined) {
    if (typeof obj.test !== 'string') throw Error('Invalid failure test.')
    const test = obj.test.trim()
    if (!test || test.length > 200 || controlCharRe.test(test)) throw Error('Invalid failure test.')
    clean.test = test
  }
  if (obj.location !== undefined) {
    if (typeof obj.location !== 'string') throw Error('Invalid failure location.')
    const loc = obj.location.trim()
    if (
      !loc ||
      loc.length > 240 ||
      loc.includes('://') ||
      controlCharRe.test(loc) ||
      /(^|\s)([/~\\]|[a-zA-Z]:)/.test(loc) ||
      loc.includes('\\') ||
      /(^|\/)\.\.($|\/|:)/.test(loc)
    )
      throw Error('Failure location must be a repository-relative path.')
    clean.location = loc
  }
  if (obj.predecessorSha !== undefined) {
    if (typeof obj.predecessorSha !== 'string' || !sha40Re.test(obj.predecessorSha))
      throw Error('Failure predecessorSha must be a 40-character lowercase SHA.')
    clean.predecessorSha = obj.predecessorSha
  }
  if (obj.elapsedMs !== undefined) {
    if (typeof obj.elapsedMs !== 'number' || !Number.isFinite(obj.elapsedMs) || obj.elapsedMs < 0 || obj.elapsedMs > 86_400_000)
      throw Error('Invalid failure elapsedMs.')
    clean.elapsedMs = Math.round(obj.elapsedMs)
  }
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== 'number' || !Number.isFinite(obj.timeoutMs) || obj.timeoutMs <= 0 || obj.timeoutMs > 86_400_000)
      throw Error('Invalid failure timeoutMs.')
    clean.timeoutMs = Math.round(obj.timeoutMs)
  }
  if (obj.cpuCount !== undefined) {
    if (typeof obj.cpuCount !== 'number' || !Number.isInteger(obj.cpuCount) || obj.cpuCount < 1 || obj.cpuCount > 1024)
      throw Error('Invalid failure cpuCount.')
    clean.cpuCount = obj.cpuCount
  }
  if (obj.loadAvg !== undefined) {
    if (
      !Array.isArray(obj.loadAvg) ||
      obj.loadAvg.length !== 3 ||
      obj.loadAvg.some((n) => typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 10_000)
    )
      throw Error('Invalid failure loadAvg.')
    clean.loadAvg = [
      Math.round(obj.loadAvg[0] * 100) / 100,
      Math.round(obj.loadAvg[1] * 100) / 100,
      Math.round(obj.loadAvg[2] * 100) / 100,
    ]
  }
  return clean
}

// Strict enum categorization so raw worker evidence (which could include local paths or logs)
// is never echoed into rework state, telemetry, or builder hints.
export function categorizeBlockReason(
  reason?: string,
  knownGates: readonly string[] = gates,
  failureClass?: FailureClass,
): string {
  const raw = (reason ?? '').trim()
  const unwrapped = raw.startsWith('interaction_conflict:')
    ? raw.slice('interaction_conflict:'.length).trim()
    : raw
  if (failureClass && failureClass !== 'defect') {
    const prefix = unwrapped.split(':', 1)[0].trim()
    return knownGates.includes(prefix) ? `${failureClass}_blocked:${prefix}` : `${failureClass}_blocked`
  }
  if (!raw) return 'blocked'
  if (raw.startsWith('interaction_conflict:')) {
    const gate = unwrapped.split(':', 1)[0].trim()
    return knownGates.includes(gate) ? `interaction_conflict:${gate}` : 'interaction_conflict'
  }
  const prefix = raw.split(':', 1)[0].trim()
  if (knownGates.includes(prefix)) return `gate_blocked:${prefix}`
  const lower = raw.toLowerCase()
  if (
    lower.includes('merge_conflict') ||
    lower.includes('out-of-scope') ||
    lower.includes('not an ancestor')
  )
    return 'merge_conflict'
  if (lower.includes('changed') || lower.includes('invalid') || lower.includes('revision') || lower.includes('scope'))
    return 'candidate_invalid'
  return 'blocked'
}

export type QueueBlockerCode =
  | 'main_ci_blocked'
  | 'missing_independent_approver_or_auditor'
  | 'train_execution_disabled'
  | 'single_writer_unavailable'
  | 'main_ci_concurrency_queue'
  | 'runnable_verification'
  | 'integration_staging'
  | 'held_verification'

export type QueueBlocker = {
  code: QueueBlockerCode
  priority: number
  summary: string
  held?: boolean
}

export type QueueMetricsContext = {
  mainState?: string
  mainSha?: string
  branch?: string
  repairMode?: 'direct' | 'pull_request'
  heldBatchIds?: ReadonlySet<string>
  batchHoldReasons?: ReadonlyMap<string, string>
  missingIndependentApprovers?: boolean
  missingRepairAuditors?: boolean
  noEligibleNonAuthorApprover?: boolean
  noEligibleNonAuthorRepairAuditor?: boolean
  trainPolicyEnabled?: boolean
  trainExecutionEnabled?: boolean
  trainExecutorActive?: boolean
  writerLiveness?: 'live' | 'stale' | 'stopped' | 'unknown'
  pushQueueBlocked?: boolean
  pushQueueReason?: string
  contextSource?: 'live' | 'cached_board' | 'local_queue_only'
  contextStale?: boolean
  contextSyncedAt?: number
}

export function missingBatchConsumerRequirements(
  batch: Pick<Batch, 'id' | 'head' | 'paths' | 'files'>,
  receipts: readonly Receipt[],
  configuredGates: readonly Gate[],
  consumerRules: readonly ConsumerVerificationRule[],
  authors: ReadonlySet<string>,
  descendant?: {
    landed: string
    head: string
    verifications?: readonly DescendantConsumerVerification[]
  },
): MissingConsumerRequirement[] {
  if (!consumerRules.length) return []
  const batchPaths = batch.files?.length ? batch.files : batch.paths
  const validHistorical = receipts.filter(
    (r) =>
      r.id === batch.id &&
      r.head === batch.head &&
      r.outcome === 'pass' &&
      (r.count ?? 0) > 0 &&
      Boolean(r.evidence?.trim()) &&
      !authors.has(slotLabel(r.agent)),
  )
  const validDescendant = descendant
    ? (descendant.verifications ?? []).filter(
        (v) =>
          v.head === descendant.head &&
          v.landed === descendant.landed &&
          (v.count ?? 0) > 0 &&
          Boolean(v.evidence?.trim()) &&
          !authors.has(slotLabel(v.agent)),
      )
    : []
  const missing: MissingConsumerRequirement[] = []
  for (const gate of configuredGates) {
    const req = requiredConsumersFor(batchPaths, consumerRules, gate)
    if (!req.consumers.length && !req.requiredTests.length) continue
    const histOk = validHistorical.some((r) => {
      if (r.gate !== gate) return false
      if (req.consumers.length) {
        const attested = new Set((r.verifiedConsumers ?? []).map((c) => c.toLowerCase()))
        if (!req.consumers.every((c) => attested.has(c.toLowerCase()))) return false
      }
      if (req.requiredTests.length && missingRequiredTestCitations([r.evidence ?? ''], req.requiredTests).length) {
        return false
      }
      return true
    })
    if (histOk) continue
    const descForGate = validDescendant.filter((v) => v.gate === gate)
    const attestedSet = new Set(descForGate.flatMap((v) => v.verifiedConsumers.map((c) => c.toLowerCase())))
    const missingConsumers = req.consumers.filter((c) => !attestedSet.has(c.toLowerCase()))
    const missingRequiredTests = req.requiredTests.length
      ? missingRequiredTestCitations(
          descForGate.map((v) => v.evidence),
          req.requiredTests,
        )
      : []
    if (missingConsumers.length || missingRequiredTests.length) {
      missing.push({ gate, missingConsumers, missingRequiredTests })
    }
  }
  return missing
}

export function buildQueueMetricsContext(input: {
  batches: readonly Batch[]
  records: readonly Receipt[]
  gates: readonly string[]
  consumerRules?: readonly ConsumerVerificationRule[]
  policy: {
    branch?: string
    trainPolicy?: boolean
    trainExecution?: boolean
    trainApprovalMode?: 'github_labels' | 'independent_subagent'
    trainReviewerSlots?: readonly string[]
    repairAuditorSlots?: readonly string[]
    trainAuthorizedActors?: readonly string[]
    repairAuditors?: readonly string[]
    consumerVerificationRules?: readonly ConsumerVerificationRule[]
  }
  repairMode: 'direct' | 'pull_request'
  main?: { branch?: string; sha?: string; state?: string }
  repairPulls?: readonly { number: number; author?: string }[]
  writer?: {
    liveness: 'live' | 'stale' | 'stopped' | 'unknown'
    heartbeat?: { trainExecution: boolean; trainCapable: boolean }
  }
  trainExecutor?: {
    active: boolean
    configured: boolean
    hasEligibleNonAuthorApprover?: boolean
    hasEligibleNonAuthorRepairAuditor?: boolean
  }
  pushQueue?: { safeToAdvance: boolean; reason?: string }
  lastLandedHead?: string
  lastLandedRepairHead?: string
  officialTrainTip?: boolean
  predecessorFailureActive?: boolean
  activeTrainInFlight?: boolean
  continuousLanding?: boolean
  contextSource: 'live' | 'cached_board' | 'local_queue_only'
  contextStale?: boolean
  contextSyncedAt?: number
}): QueueMetricsContext {
  const { batches, records, gates, policy, repairMode, main, repairPulls, writer, trainExecutor, pushQueue } = input
  const mainFresh = Boolean(main?.state && !input.contextStale)
  const mainState = mainFresh ? main!.state : undefined
  const mainSha = mainFresh ? main?.sha : undefined
  const branch = main?.branch ?? policy.branch ?? 'main'
  const checking = batches.filter((b) => b.state === 'checking' && !b.blockReason)

  const chained = new Set<string>()
  if (mainSha) {
    const tips = new Set([mainSha])
    let progressed = true
    while (progressed) {
      progressed = false
      for (const b of checking) {
        if (chained.has(b.id) || !tips.has(b.parent)) continue
        chained.add(b.id)
        tips.add(b.head)
        progressed = true
      }
    }
  }

  const heldBatchIds = new Set<string>()
  const batchHoldReasons = new Map<string, string>()
  const ownPendingLanding = Boolean(
    input.continuousLanding && input.lastLandedHead && mainSha && input.lastLandedHead === mainSha,
  )
  const ownPendingRepairPreverify = Boolean(
    !input.predecessorFailureActive &&
      input.lastLandedRepairHead &&
      mainSha &&
      input.lastLandedRepairHead === mainSha,
  )
  const ownPendingTrainPreverify = Boolean(
    !input.predecessorFailureActive && input.officialTrainTip && mainSha,
  )
  const consumerRules = input.consumerRules ?? policy.consumerVerificationRules ?? []
  const receiptPassesConsumers = (
    b: Batch,
    gate: string,
    verifiedConsumers?: readonly string[],
    evidence?: string,
  ) => {
    if (!consumerRules.length) return true
    const paths = b.files?.length ? b.files : b.paths
    const req = requiredConsumersFor(paths, consumerRules, gate)
    if (req.consumers.length) {
      const attested = new Set((verifiedConsumers ?? []).map((c) => c.toLowerCase()))
      if (!req.consumers.every((c) => attested.has(c.toLowerCase()))) return false
    }
    if (req.requiredTests.length && missingRequiredTestCitations([evidence ?? ''], req.requiredTests).length) {
      return false
    }
    return true
  }
  for (const b of checking) {
    const missing = gates.filter(
      (g) =>
        !records.some(
          (r) =>
            r.id === b.id &&
            r.head === b.head &&
            r.gate === g &&
            r.outcome === 'pass' &&
            !authoredBy(b, r.agent) &&
            (r.count ?? 0) > 0 &&
            receiptPassesConsumers(b, g, r.verifiedConsumers, r.evidence),
        ),
    )
    const unclaimed = missing.filter(
      (g) => !records.some((r) => r.id === b.id && r.head === b.head && r.gate === g && r.outcome === 'active'),
    )
    if (!unclaimed.length) continue
    let reason: string | null = null
    if (mainSha && !chained.has(b.id)) {
      reason = 'stale_to_main'
    } else if (mainState === 'failed' || mainState === 'cancelled') {
      if (b.repair) {
        if (repairMode === 'pull_request') reason = 'main_ci_failed'
        else if (mainSha && (b.repairBase !== mainSha || b.parent !== mainSha)) reason = 'final_gate_awaits_main_ci'
      } else {
        reason = 'main_ci_failed'
      }
    } else if (mainState === 'action_required') {
      if (!b.repair) reason = 'main_ci_action_required'
    } else if (mainState === 'pending') {
      if (b.repair) reason = 'final_gate_awaits_main_ci'
      else if (input.predecessorFailureActive) reason = 'predecessor_sha_failed'
      else if (input.activeTrainInFlight) reason = 'active_train_in_flight'
      else if (!ownPendingLanding && !ownPendingRepairPreverify && !ownPendingTrainPreverify && unclaimed.length === 1)
        reason = 'final_gate_awaits_main_ci'
    } else if (mainState === 'passed' && b.repair) {
      reason = 'repair_not_needed'
    }
    if (!reason && !b.repair && input.activeTrainInFlight) {
      reason = 'active_train_in_flight'
    }
    if (reason) {
      heldBatchIds.add(b.id)
      batchHoldReasons.set(b.id, reason)
    }
  }

  const authorizedActors = [
    ...new Set((policy.trainAuthorizedActors ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean)),
  ]
  const repairAuditors = [
    ...new Set((policy.repairAuditors ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean)),
  ]
  const effectiveRepairAuditors = repairAuditors.length ? repairAuditors : authorizedActors
  const repairWithAuthors = (!input.contextStale ? (repairPulls ?? []) : []).filter((p) =>
    Boolean(p.author?.trim()),
  )
  const trainPolicyEnabled = Boolean(policy.trainPolicy)
  const independentSubagentApproval = policy.trainApprovalMode === 'independent_subagent'
  const missingIndependentApprovers = independentSubagentApproval
    ? trainPolicyEnabled && trainExecutor?.hasEligibleNonAuthorApprover === false
    : trainPolicyEnabled && authorizedActors.length === 0
  const missingRepairAuditors = independentSubagentApproval
    ? trainPolicyEnabled &&
      (trainExecutor
        ? trainExecutor.hasEligibleNonAuthorRepairAuditor === false
        : (policy.repairAuditorSlots?.length ?? 0) === 0)
    : trainPolicyEnabled && effectiveRepairAuditors.length === 0
  const noEligibleNonAuthorApprover =
    trainExecutor?.hasEligibleNonAuthorApprover !== undefined
      ? trainPolicyEnabled && !trainExecutor.hasEligibleNonAuthorApprover
      : !independentSubagentApproval &&
        trainPolicyEnabled &&
        authorizedActors.length > 0 &&
        repairWithAuthors.some((p) => !authorizedActors.some((a) => a !== p.author!.trim().toLowerCase()))
  const noEligibleNonAuthorRepairAuditor =
    trainExecutor?.hasEligibleNonAuthorRepairAuditor !== undefined
      ? trainPolicyEnabled && !trainExecutor.hasEligibleNonAuthorRepairAuditor
      : !independentSubagentApproval &&
        trainPolicyEnabled &&
        effectiveRepairAuditors.length > 0 &&
        repairWithAuthors.some((p) => !effectiveRepairAuditors.some((a) => a !== p.author!.trim().toLowerCase()))

  const trainExecutionEnabled = trainPolicyEnabled
    ? Boolean(policy.trainExecution && (writer?.liveness === 'live' ? writer.heartbeat?.trainExecution : true))
    : undefined
  const trainExecutorActive = trainPolicyEnabled
    ? trainExecutor
      ? trainExecutor.active
      : Boolean(policy.trainExecution && writer?.liveness === 'live' && writer.heartbeat?.trainCapable)
    : undefined

  return {
    ...(mainState ? { mainState } : {}),
    ...(mainSha ? { mainSha } : {}),
    branch,
    repairMode,
    heldBatchIds,
    batchHoldReasons,
    missingIndependentApprovers,
    missingRepairAuditors,
    noEligibleNonAuthorApprover,
    noEligibleNonAuthorRepairAuditor,
    trainPolicyEnabled,
    ...(trainExecutionEnabled !== undefined ? { trainExecutionEnabled } : {}),
    ...(trainExecutorActive !== undefined ? { trainExecutorActive } : {}),
    ...(writer ? { writerLiveness: writer.liveness } : {}),
    ...(pushQueue ? { pushQueueBlocked: !pushQueue.safeToAdvance, pushQueueReason: pushQueue.reason } : {}),
    contextSource: input.contextSource,
    ...(input.contextStale ? { contextStale: true } : {}),
    ...(input.contextSyncedAt !== undefined ? { contextSyncedAt: input.contextSyncedAt } : {}),
  }
}

export function candidates(
  db: DatabaseSync,
  repository: string,
  options?: { gates?: readonly string[]; consumerRules?: readonly ConsumerVerificationRule[] },
) {
  const repo = repository.toLowerCase()
  const configuredGates = resolveGates(options?.gates)
  const consumerRules: readonly ConsumerVerificationRule[] =
    options?.consumerRules ?? repoPolicy(repo).consumerVerificationRules ?? []
  const jobs = reservations(db, repo)
  team(db, repo)
  db.exec(`CREATE TABLE IF NOT EXISTS candidate_batches(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id));
    CREATE TABLE IF NOT EXISTS candidate_bisects(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id));
    CREATE TABLE IF NOT EXISTS candidate_rework(repo TEXT NOT NULL, number INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(repo,number));`)
  ensureTelemetryTable(db)
  ensureWakeEventsTable(db)

  let pendingWake = false
  function atomic<T>(run: () => T) {
    pendingWake = false
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      db.exec('COMMIT')
      if (pendingWake) {
        pendingWake = false
        wakeCoordinator()
      }
      return result
    } catch (error) {
      pendingWake = false
      db.exec('ROLLBACK')
      throw error
    }
  }

  const list = (): Candidate[] =>
    db
      .prepare('SELECT payload FROM candidates WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const batches = (): Batch[] =>
    db
      .prepare('SELECT payload FROM candidate_batches WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const bisects = (): BisectGroup[] =>
    db
      .prepare('SELECT payload FROM candidate_bisects WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const receipts = (): Receipt[] =>
    db
      .prepare('SELECT payload FROM candidate_checks WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const reworkList = (): ReworkRecord[] =>
    db
      .prepare('SELECT payload FROM candidate_rework WHERE repo=? ORDER BY number ASC')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const reworkInfo = (number: number): ReworkRecord | null => {
    const row = db
      .prepare('SELECT payload FROM candidate_rework WHERE repo=? AND number=?')
      .get(repo, number) as { payload: string } | undefined
    return row ? (JSON.parse(String(row.payload)) as ReworkRecord) : null
  }

  function saveRework(record: ReworkRecord) {
    db.prepare(
      'INSERT INTO candidate_rework(repo,number,payload) VALUES(?,?,?) ON CONFLICT(repo,number) DO UPDATE SET payload=excluded.payload',
    ).run(repo, record.number, JSON.stringify(record))
  }

  function clearRework(numbers: readonly number[]) {
    for (const number of numbers) {
      db.prepare('DELETE FROM candidate_rework WHERE repo=? AND number=?').run(repo, number)
    }
  }

  function saveCandidate(c: Candidate) {
    db.prepare('UPDATE candidates SET payload=? WHERE repo=? AND id=?').run(JSON.stringify(c), repo, c.id)
  }

  function recordAcceptance(id: string, proof: NonNullable<Candidate['acceptance']>, revalidate = false) {
    return atomic(() => {
      const current = list().find((c) => c.id === id)
      if (!current || current.state !== 'complete' || current.landedSha !== proof.landed)
        throw Error('Direct landing changed.')
      if (current.acceptance && (!revalidate || current.acceptance.issue === proof.issue)) {
        if (JSON.stringify(current.acceptance) !== JSON.stringify(proof)) throw Error('Acceptance changed.')
        return
      }
      saveCandidate({ ...current, acceptance: proof })
    })
  }

  // Append-only recording of a failed/cancelled default-branch CI result on the original landed SHA.
  // Never overwrites an already-recorded original failure state.
  function recordOriginalShaFailure(
    id: string,
    landedSha: string,
    originalState: 'failed' | 'cancelled',
    failingChecks?: readonly string[],
  ) {
    if (!sha40Re.test(landedSha)) throw Error('Invalid landed SHA.')
    const cleanChecks = failingChecks
      ?.map((c) => c.trim())
      .filter((c) => c.length > 0 && c.length <= 160 && !controlCharRe.test(c))
      .slice(0, 16)
    return atomic(() => {
      const current = list().find((c) => c.id === id)
      if (!current || !['landed', 'complete'].includes(current.state) || current.landedSha !== landedSha)
        throw Error('Direct landing changed.')
      const existing = current.postMergeAudit
      if (existing && existing.originalLandedSha === landedSha) {
        if (!existing.failingChecks?.length && cleanChecks?.length) {
          saveCandidate({
            ...current,
            postMergeAudit: { ...existing, failingChecks: cleanChecks },
          })
        }
        return existing
      }
      const nextAudit: PostMergeAudit = {
        originalLandedSha: landedSha,
        originalState,
        recordedAt: Date.now(),
        ...(cleanChecks?.length ? { failingChecks: cleanChecks } : {}),
      }
      saveCandidate({ ...current, postMergeAudit: nextAudit })
      return nextAudit
    })
  }

  function normalizeConsumerVerification(
    proof: Omit<DescendantConsumerVerification, 'recordedAt'> & { recordedAt?: number },
  ): DescendantConsumerVerification {
    if (!sha40Re.test(proof.landed) || !sha40Re.test(proof.head) || proof.head === proof.landed)
      throw Error('Descendant consumer verification requires a distinct 40-hex descendant head SHA.')
    if (!configuredGates.includes(proof.gate))
      throw Error(`Unknown verification gate "${proof.gate}" for descendant consumer verification.`)
    if (!Number.isSafeInteger(proof.count) || proof.count < 1 || !proof.evidence.trim())
      throw Error('Empty descendant consumer verification.')
    const cleanConsumers = [
      ...new Set(proof.verifiedConsumers.map((c) => c.trim()).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b))
    if (
      !cleanConsumers.length ||
      cleanConsumers.length > 32 ||
      cleanConsumers.some((c) => !consumerVerificationIdRe.test(c))
    )
      throw Error('Invalid verifiedConsumers identifier.')
    return {
      gate: proof.gate,
      head: proof.head,
      landed: proof.landed,
      agent: proof.agent,
      count: proof.count,
      evidence: proof.evidence,
      verifiedConsumers: cleanConsumers,
      recordedAt: proof.recordedAt ?? Date.now(),
    }
  }

  function mergeConsumerVerification(
    existingList: readonly DescendantConsumerVerification[] | undefined,
    entry: DescendantConsumerVerification,
    revalidate: boolean,
  ): DescendantConsumerVerification[] {
    const listNow = [...(existingList ?? [])]
    const idx = listNow.findIndex(
      (x) => x.gate === entry.gate && x.head === entry.head && x.agent === entry.agent,
    )
    if (idx >= 0) {
      const prev = listNow[idx]
      const same =
        prev.landed === entry.landed &&
        prev.count === entry.count &&
        prev.evidence === entry.evidence &&
        isDeepStrictEqual(prev.verifiedConsumers, entry.verifiedConsumers)
      if (same) return listNow
      if (!revalidate) throw Error('Descendant consumer verification changed.')
      listNow[idx] = entry
      return listNow
    }
    listNow.push(entry)
    return listNow
  }

  // Record separate independent verifier acceptance on a green descendant SHA after the original
  // landed SHA failed/cancelled main CI, preserving the original failed SHA record verbatim.
  function recordDescendantAcceptance(
    id: string,
    proof: NonNullable<PostMergeAudit['descendantAcceptance']>,
    revalidate = false,
    consumerVerification?: Omit<DescendantConsumerVerification, 'recordedAt'> & { recordedAt?: number },
  ) {
    if (!sha40Re.test(proof.landed) || !sha40Re.test(proof.head) || proof.head === proof.landed)
      throw Error('Descendant re-verification requires a distinct 40-hex descendant head SHA.')
    const normalizedConsumer = consumerVerification ? normalizeConsumerVerification(consumerVerification) : null
    if (
      normalizedConsumer &&
      (normalizedConsumer.head !== proof.head ||
        normalizedConsumer.landed !== proof.landed ||
        normalizedConsumer.agent !== proof.agent)
    )
      throw Error('Descendant consumer verification must match acceptance head, landed SHA, and verifier.')
    return atomic(() => {
      const current = list().find((c) => c.id === id)
      if (!current || current.state !== 'complete' || current.landedSha !== proof.landed)
        throw Error('Direct landing changed.')
      const existing = current.postMergeAudit
      if (!existing || existing.originalLandedSha !== proof.landed)
        throw Error('Original landed SHA failure must be recorded before descendant re-verification.')
      if (existing.reverification)
        throw Error('Descendant re-verification is already recorded for this landing.')
      let acceptanceUnchanged = false
      if (
        existing.descendantAcceptance &&
        (!revalidate ||
          (existing.descendantAcceptance.issue === proof.issue && existing.descendantAcceptance.head === proof.head))
      ) {
        if (JSON.stringify(existing.descendantAcceptance) !== JSON.stringify(proof))
          throw Error('Descendant acceptance changed.')
        acceptanceUnchanged = true
      }
      const nextConsumers = normalizedConsumer
        ? mergeConsumerVerification(existing.descendantConsumerVerifications, normalizedConsumer, revalidate)
        : existing.descendantConsumerVerifications
      if (acceptanceUnchanged && isDeepStrictEqual(nextConsumers, existing.descendantConsumerVerifications)) {
        return existing
      }
      const nextAudit: PostMergeAudit = {
        ...existing,
        descendantAcceptance: proof,
        ...(nextConsumers?.length ? { descendantConsumerVerifications: nextConsumers } : {}),
      }
      saveCandidate({ ...current, postMergeAudit: nextAudit })
      return nextAudit
    })
  }

  // Record a gate-scoped independent consumer verification on an exact green descendant SHA
  // without mutating historical pre-landing receipts or clobbering descendantAcceptance from another slot.
  function recordDescendantConsumerVerification(
    id: string,
    proof: Omit<DescendantConsumerVerification, 'recordedAt'> & { recordedAt?: number },
    revalidate = false,
  ) {
    const entry = normalizeConsumerVerification(proof)
    return atomic(() => {
      const current = list().find((c) => c.id === id)
      if (!current || current.state !== 'complete' || current.landedSha !== entry.landed)
        throw Error('Direct landing changed.')
      const existing = current.postMergeAudit
      if (!existing || existing.originalLandedSha !== entry.landed)
        throw Error('Original landed SHA failure must be recorded before descendant re-verification.')
      if (existing.reverification)
        throw Error('Descendant re-verification is already recorded for this landing.')
      const nextConsumers = mergeConsumerVerification(existing.descendantConsumerVerifications, entry, revalidate)
      if (isDeepStrictEqual(nextConsumers, existing.descendantConsumerVerifications)) {
        return existing
      }
      const nextAudit: PostMergeAudit = {
        ...existing,
        descendantConsumerVerifications: nextConsumers,
      }
      saveCandidate({ ...current, postMergeAudit: nextAudit })
      return nextAudit
    })
  }

  function recordDescendantReverification(id: string, proof: PostMergeReverification) {
    if (!sha40Re.test(proof.head) || !sha40Re.test(proof.mainAtVerify))
      throw Error('Invalid descendant re-verification SHA.')
    return atomic(() => {
      const current = list().find((c) => c.id === id)
      if (!current || current.state !== 'complete' || !current.landedSha)
        throw Error('Direct landing changed.')
      const existing = current.postMergeAudit
      if (
        !existing ||
        existing.originalLandedSha !== current.landedSha ||
        !existing.descendantAcceptance ||
        existing.descendantAcceptance.head !== proof.head ||
        existing.descendantAcceptance.agent !== proof.agent
      )
        throw Error('Matching descendant acceptance required before recording re-verification.')
      if (existing.reverification) {
        if (
          existing.reverification.head === proof.head &&
          existing.reverification.agent === proof.agent &&
          existing.reverification.issue === proof.issue
        )
          return existing
        throw Error('Descendant re-verification already recorded for a different proof.')
      }
      const nextAudit: PostMergeAudit = {
        ...existing,
        reverification: proof,
      }
      saveCandidate({ ...current, postMergeAudit: nextAudit })
      return nextAudit
    })
  }

  function saveBatch(b: Batch) {
    db.prepare('UPDATE candidate_batches SET payload=? WHERE repo=? AND id=?').run(JSON.stringify(b), repo, b.id)
  }

  function effectiveBatchPaths(b: Batch) {
    return b.files?.length ? b.files : b.paths
  }

  function receiptSatisfiesConsumers(
    b: Batch,
    gate: string,
    verifiedConsumers?: readonly string[],
    evidence?: string,
  ) {
    if (!consumerRules.length) return true
    const req = requiredConsumersFor(effectiveBatchPaths(b), consumerRules, gate)
    if (req.consumers.length) {
      const attested = new Set((verifiedConsumers ?? []).map((c) => c.toLowerCase()))
      if (!req.consumers.every((c) => attested.has(c.toLowerCase()))) return false
    }
    if (req.requiredTests.length && missingRequiredTestCitations([evidence ?? ''], req.requiredTests).length) {
      return false
    }
    return true
  }

  function missingFor(b: Batch, records: Receipt[]) {
    return configuredGates.filter(
      (gate) =>
        !records.some(
          (r) =>
            r.id === b.id &&
            r.head === b.head &&
            r.gate === gate &&
            r.outcome === 'pass' &&
            !authoredBy(b, r.agent) &&
            (r.count ?? 0) > 0 &&
            receiptSatisfiesConsumers(b, gate, r.verifiedConsumers, r.evidence),
        ),
    )
  }

  function downstreamIds(rootHead: string, allBatches: Batch[]) {
    const affected = new Set<string>()
    const frontier = [rootHead]
    while (frontier.length) {
      const parent = frontier.shift()!
      for (const b of allBatches) {
        if (b.state !== 'checking' || affected.has(b.id) || b.parent !== parent) continue
        affected.add(b.id)
        frontier.push(b.head)
      }
    }
    return affected
  }

  function supersedeLocked(batchIds: Set<string>, excludeCandidate?: string, reason = 'superseded') {
    if (!batchIds.size) return [] as string[]
    const allCandidates = new Map(list().map((c) => [c.id, c]))
    const allReceipts = receipts()
    const pruned: string[] = []
    for (const b of batches()) {
      if (!batchIds.has(b.id) || b.state !== 'checking') continue
      const wastedChecks = allReceipts.filter(
        (r) => r.id === b.id && r.head === b.head && (r.outcome === 'pass' || r.outcome === 'active'),
      ).length
      saveBatch({ ...b, state: 'superseded' })
      recordEvent(db, repo, 'batch_superseded', {
        batchId: b.id,
        issues: b.issues,
        head: b.head,
        reason,
        wastedChecks,
      })
      pendingWake = true
      pruned.push(b.head)
      for (const cid of b.candidateIds) {
        if (cid === excludeCandidate) continue
        const c = allCandidates.get(cid)
        if (c && c.state === 'batched') saveCandidate({ ...c, state: 'queued', batchId: undefined })
      }
    }
    return pruned
  }

  function status() {
    const records = receipts()
    const allBatches = batches()
    const batchById = new Map(allBatches.map((b) => [b.id, b]))
    const activeBatches = allBatches.filter((b) => b.state === 'checking' || b.state === 'publishing')
    const landedBatches = allBatches
      .filter((b) => b.state === 'landed')
      .sort((a, b) => (a.landedAt ?? 0) - (b.landedAt ?? 0))
    const latestLanded = landedBatches.length ? landedBatches[landedBatches.length - 1] : undefined
    // Never treat a landed repair batch as eligible for normal continuous landing until its own main CI passes.
    const lastLandedHead = latestLanded && !latestLanded.repair ? latestLanded.head : undefined
    // Track exact latest landed repair head separately so pending repair CI can allow 4/4 pre-verification ONLY (never landing).
    const lastLandedRepairHead = latestLanded && Boolean(latestLanded.repair) ? latestLanded.head : undefined
    const activeCandidates = list().filter((c) => c.state !== 'withdrawn' && c.state !== 'complete')
    const staleChecks = records
      .filter((r) => {
        if (r.outcome !== 'active') return false
        const b = batchById.get(r.id)
        return !b || (b.state !== 'checking' && b.state !== 'publishing') || b.head !== r.head
      })
      .map(({ fence, request, ...r }) => ({
        ...r,
        issues: batchById.get(r.id)?.issues ?? [],
        reconcile: true as const,
      }))
    return {
      gates: configuredGates,
      batches: activeBatches.map((b) => {
        const consumerReq = requiredConsumersFor(effectiveBatchPaths(b), consumerRules)
        const missing = missingFor(b, records)
        const reproGatePending = Boolean(
          b.reproHint &&
            configuredGates.includes(b.reproHint.gate) &&
            missing.includes(b.reproHint.gate),
        )
        const heldGatesForRepro = reproGatePending
          ? missing.filter((g) => g !== b.reproHint!.gate)
          : []
        return {
          id: b.id,
          candidateIds: b.candidateIds,
          authors: [...new Set(b.authors.map((a) => a.split('@')[0]))],
          issues: b.issues,
          core: b.core,
          ...(b.repair ? { repair: true as const, repairBase: b.repairBase } : {}),
          parent: b.parent,
          head: b.head,
          ref: 'refs/heads/bakery/check/' + b.head,
          state: b.state,
          ...(b.blockReason ? { blockReason: b.blockReason } : {}),
          ...(b.blockDiagnostic ? { blockDiagnostic: b.blockDiagnostic } : {}),
          ...(b.blockDiagnostics?.length ? { blockDiagnostics: b.blockDiagnostics } : {}),
          ...(b.bisectOf ? { bisectOf: b.bisectOf } : {}),
          ...(b.reproHint ? { reproHint: b.reproHint } : {}),
          ...(heldGatesForRepro.length ? { heldGatesForRepro } : {}),
          ...(consumerReq.consumers.length ? { requiredConsumers: consumerReq.consumers } : {}),
          missing,
          checks: records
            .filter((r) => r.id === b.id && r.head === b.head && r.outcome !== 'released')
            .map(({ fence, request, ...r }) => ({ ...r, reconcile: r.outcome === 'active' && r.expires <= Date.now() })),
        }
      }),
      staleChecks,
      ...(lastLandedHead ? { lastLandedHead } : {}),
      ...(lastLandedRepairHead ? { lastLandedRepairHead } : {}),
      ...(reworkList().length ? { rework: reworkList() } : {}),
      ...(() => {
        const postMergeAudits = list()
          .filter((c) => Boolean(c.postMergeAudit) && Boolean(c.landedSha))
          .sort((a, b) => (b.landedAt ?? 0) - (a.landedAt ?? 0))
          .slice(0, 32)
          .map((c) => {
            const landedBatch = allBatches.find(
              (b) => b.state === 'landed' && b.candidateIds.includes(c.id) && b.commits[c.id] === c.landedSha,
            )
            const authors = landedBatch ? new Set([...landedBatch.authors, c.claim.owner].map(slotLabel)) : null
            const latestConsumerHead = [...(c.postMergeAudit!.descendantConsumerVerifications ?? [])]
              .filter((v) => v.landed === c.landedSha)
              .sort((a, b) => b.recordedAt - a.recordedAt)[0]?.head
            const descendantHead = c.postMergeAudit!.descendantAcceptance?.head ?? latestConsumerHead
            const missingConsumerVerifications =
              !c.postMergeAudit!.reverification && landedBatch && authors && consumerRules.length
                ? missingBatchConsumerRequirements(
                    landedBatch,
                    records,
                    configuredGates,
                    consumerRules,
                    authors,
                    descendantHead
                      ? {
                          landed: c.landedSha!,
                          head: descendantHead,
                          verifications: c.postMergeAudit!.descendantConsumerVerifications,
                        }
                      : undefined,
                  )
                : []
            return {
              candidateId: c.id,
              number: c.claim.number,
              landedSha: c.landedSha!,
              state: c.state,
              audit: c.postMergeAudit!,
              ...(missingConsumerVerifications.length ? { missingConsumerVerifications } : {}),
            }
          })
        return postMergeAudits.length ? { postMergeAudits } : {}
      })(),
      candidates: activeCandidates.map((c) => ({
        id: c.id,
        number: c.claim.number,
        revision: c.claim.revision,
        source: c.source,
        base: c.base,
        core: c.core,
        ...(c.repair ? { repair: true as const, repairBase: c.repairBase } : {}),
        state: c.state,
        ...(c.batchId ? { batchId: c.batchId } : {}),
        ...(c.blockReason ? { blockReason: c.blockReason } : {}),
        ...(c.blockDiagnostic ? { blockDiagnostic: c.blockDiagnostic } : {}),
        ...(c.blockDiagnostics?.length ? { blockDiagnostics: c.blockDiagnostics } : {}),
        ...(c.landedSha ? { landedSha: c.landedSha } : {}),
      })),
      pendingBisects: bisects().length,
    }
  }

  function metrics(slotCaps?: readonly (readonly string[])[], context?: QueueMetricsContext) {
    const allCandidates = list()
    const allBatches = batches()
    const records = receipts()
    const landedBatches = allBatches.filter((b) => b.state === 'landed')
    const activeBatches = allBatches.filter((b) => b.state === 'checking' && !b.blockReason)
    const landedCandidates = allCandidates.filter((c) => c.state === 'landed' || c.state === 'complete')
    const avgBatchSize = landedBatches.length
      ? Number((landedBatches.reduce((sum, b) => sum + b.candidateIds.length, 0) / landedBatches.length).toFixed(2))
      : 0
    const heldBatchIds = context?.heldBatchIds
    const heldReasonsSet = new Set<string>()
    let heldBatchesCount = 0
    const isReproHeldGate = (b: Batch, g: Gate, bMissing: readonly Gate[]) =>
      Boolean(
        b.reproHint &&
          configuredGates.includes(b.reproHint.gate) &&
          bMissing.includes(b.reproHint.gate) &&
          g !== b.reproHint.gate,
      )
    const missingByBatchId = new Map<string, Gate[]>()
    for (const b of activeBatches) {
      const bMissing = missingFor(b, records)
      missingByBatchId.set(b.id, bMissing)
      const mainHeld = Boolean(heldBatchIds?.has(b.id))
      const reproHeldWaiting =
        Boolean(
          b.reproHint &&
            configuredGates.includes(b.reproHint.gate) &&
            bMissing.includes(b.reproHint.gate),
        ) &&
        bMissing.some(
          (g) =>
            g !== b.reproHint!.gate &&
            !records.some((r) => r.id === b.id && r.head === b.head && r.gate === g && r.outcome === 'active'),
        )
      if (mainHeld || reproHeldWaiting) {
        heldBatchesCount++
        if (mainHeld) {
          const reason = context?.batchHoldReasons?.get(b.id)
          if (reason) heldReasonsSet.add(reason)
        }
        if (reproHeldWaiting) heldReasonsSet.add('bisect_repro_pending')
      }
    }

    const heldByGate: Record<string, number> = {}
    let totalHeldChecks = 0
    const gateStats = Object.fromEntries(
      configuredGates.map((g) => {
        const waitingBatches = activeBatches.filter(
          (b) =>
            (missingByBatchId.get(b.id) ?? missingFor(b, records)).includes(g) &&
            !records.some((r) => r.id === b.id && r.head === b.head && r.gate === g && r.outcome === 'active'),
        )
        const heldWaiting = waitingBatches.filter(
          (b) =>
            Boolean(heldBatchIds?.has(b.id)) ||
            isReproHeldGate(b, g, missingByBatchId.get(b.id) ?? missingFor(b, records)),
        ).length
        const runnableWaiting = waitingBatches.length - heldWaiting
        if (heldWaiting > 0) {
          heldByGate[g] = heldWaiting
          totalHeldChecks += heldWaiting
        }
        const active = activeBatches.filter((b) =>
          records.some((r) => r.id === b.id && r.head === b.head && r.gate === g && r.outcome === 'active'),
        ).length
        const slots = slotCaps ? slotCaps.filter((caps) => caps.includes(g)).length : undefined
        return [
          g,
          {
            waiting: runnableWaiting,
            runnableWaiting,
            heldWaiting,
            active,
            ...(slots !== undefined ? { slots } : {}),
          },
        ]
      }),
    ) as Record<
      string,
      { waiting: number; runnableWaiting: number; heldWaiting: number; active: number; slots?: number }
    >

    const sortedRunnableGates = [...configuredGates].sort(
      (a, b) => gateStats[b].runnableWaiting - gateStats[a].runnableWaiting,
    )
    const topRunnableGate = sortedRunnableGates[0]
    const sortedHeldGates = [...configuredGates].sort((a, b) => gateStats[b].heldWaiting - gateStats[a].heldWaiting)
    const topHeldGate = sortedHeldGates[0]
    const queuedCount = allCandidates.filter((c) => c.state === 'queued').length
    const blockedCount = allCandidates.filter((c) => c.state === 'blocked').length

    const blockers: QueueBlocker[] = []
    const mainBlocked =
      !context?.contextStale &&
      (context?.mainState === 'failed' ||
        context?.mainState === 'cancelled' ||
        context?.mainState === 'action_required')
    if (mainBlocked) {
      const branchLabel = context?.branch ?? 'main'
      const shaLabel = context?.mainSha ? ' ' + context.mainSha.slice(0, 7) : ''
      blockers.push({
        code: 'main_ci_blocked',
        priority: 1,
        summary: `main_ci_blocked (${branchLabel}${shaLabel} ${context!.mainState})`,
      })
    }
    const approverMissing = Boolean(
      context?.trainPolicyEnabled &&
        (context.missingIndependentApprovers ||
          context.missingRepairAuditors ||
          context.noEligibleNonAuthorApprover ||
          context.noEligibleNonAuthorRepairAuditor),
    )
    if (approverMissing) {
      const detail =
        context?.missingIndependentApprovers || context?.missingRepairAuditors
          ? 'no configured independent non-author approver/auditor'
          : 'no eligible non-author approver/auditor for open repair PR'
      blockers.push({
        code: 'missing_independent_approver_or_auditor',
        priority: 2,
        summary: `missing_independent_approver_or_auditor (${detail}; approval policy intact)`,
      })
    }
    const trainExecutionOff = Boolean(
      context?.trainPolicyEnabled && context.trainExecutionEnabled === false,
    )
    const writerUnavailable = context?.writerLiveness === 'stale' || context?.writerLiveness === 'stopped'
    const trainExecutorInactive = Boolean(
      context?.trainPolicyEnabled && !trainExecutionOff && context.trainExecutorActive === false && !writerUnavailable,
    )
    if (trainExecutionOff) {
      const writerNote = context?.writerLiveness ? `writer ${context.writerLiveness}` : 'writer unknown'
      blockers.push({
        code: 'train_execution_disabled',
        priority: 3,
        summary: `train_execution_disabled (${writerNote}, trainExecution off)`,
      })
    } else if (trainExecutorInactive) {
      const writerNote = context?.writerLiveness ? `writer ${context.writerLiveness}` : 'writer unknown'
      blockers.push({
        code: 'train_execution_disabled',
        priority: 3,
        summary: `train_executor_inactive (${writerNote}, train prerequisites unmet)`,
      })
    }
    if (writerUnavailable) {
      blockers.push({
        code: 'single_writer_unavailable',
        priority: 4,
        summary: `single_writer_unavailable (writer ${context!.writerLiveness})`,
      })
    }
    if (context?.pushQueueBlocked && gateStats[topRunnableGate].runnableWaiting === 0) {
      blockers.push({
        code: 'main_ci_concurrency_queue',
        priority: 5,
        summary: `main_ci_concurrency_queue (${context.pushQueueReason ?? 'held'})`,
      })
    }
    if (gateStats[topRunnableGate].runnableWaiting > 0) {
      blockers.push({
        code: 'runnable_verification',
        priority: 6,
        summary: `${topRunnableGate} verification (${gateStats[topRunnableGate].runnableWaiting} runnable batch(es) waiting)`,
      })
    }
    if (queuedCount > 0 && !mainBlocked) {
      blockers.push({
        code: 'integration_staging',
        priority: 7,
        summary: `integration staging (${queuedCount} candidate(s) queued)`,
      })
    }
    if (totalHeldChecks > 0) {
      const heldReasonList = [...heldReasonsSet]
      blockers.push({
        code: 'held_verification',
        priority: 8,
        held: true,
        summary: `held/non-runnable verification: ${topHeldGate} (${gateStats[topHeldGate].heldWaiting} batch(es)${heldReasonList.length ? ' held by ' + heldReasonList.join(', ') : ''})`,
      })
    }

    const primaryRootBlockers = blockers.filter((b) => !b.held && b.priority <= 4)
    const bottleneck = primaryRootBlockers.length
      ? primaryRootBlockers.map((b) => b.summary).join('; ')
      : blockers.length
        ? blockers[0].summary
        : 'builders (merge queue has spare capacity)'

    return {
      landedCandidates: landedCandidates.length,
      landedBatches: landedBatches.length,
      avgBatchSize,
      bisectedBatches: allBatches.filter((b) => b.state === 'bisected').length,
      supersededBatches: allBatches.filter((b) => b.state === 'superseded').length,
      activeBatches: activeBatches.length,
      queuedCandidates: queuedCount,
      blockedCandidates: blockedCount,
      pendingBisects: bisects().length,
      gates: gateStats,
      heldVerifications: {
        batches: heldBatchesCount,
        totalChecks: totalHeldChecks,
        byGate: heldByGate,
        reasons: [...heldReasonsSet],
      },
      blockers,
      ...(context?.contextSource ? { contextSource: context.contextSource } : {}),
      ...(context?.contextStale ? { contextStale: true } : {}),
      ...(context?.contextSyncedAt !== undefined ? { contextSyncedAt: context.contextSyncedAt } : {}),
      bottleneck,
    }
  }

  function hasActiveRepair(repairBase?: string) {
    return list().some(
      (c) =>
        Boolean(c.repair) &&
        (c.state === 'queued' || c.state === 'batched') &&
        (!repairBase || c.repairBase === repairBase),
    )
  }

  function submit(
    claim: Claim,
    source: string,
    base: string,
    options?: { core?: boolean; repair?: boolean; repairBase?: string; files?: readonly string[] },
  ) {
    return atomic(() => {
      const prior = list().find((c) => c.claim.fence === claim.fence)
      if (prior) {
        if (prior.source !== source || prior.claim.owner !== claim.owner) throw Error('Submission changed.')
        return prior.id
      }
      const current = jobs.list().find((j) => j.fence === claim.fence)
      if (!current || current.expires <= Date.now() || JSON.stringify(current) !== JSON.stringify(claim))
        throw Error('Reservation changed.')
      const repair = Boolean(options?.repair)
      const repairBase = repair ? options?.repairBase : undefined
      if (repair) {
        if (!repairBase || repairBase !== base)
          throw Error('Repair candidate must be based on the exact failing target SHA.')
        if (
          list().some(
            (c) =>
              Boolean(c.repair) &&
              c.repairBase === repairBase &&
              (c.state === 'queued' || c.state === 'batched'),
          )
        )
          throw Error('A repair candidate is already active for this main SHA.')
      }
      const resRow = db
        .prepare("SELECT request FROM reservations WHERE repo=? AND number=? AND released=0 AND json_extract(payload,'$.fence')=?")
        .get(repo, claim.number, claim.fence) as { request?: string } | undefined
      const requestId = typeof resRow?.request === 'string' ? resRow.request : undefined
      const c: Candidate = {
        id: randomUUID(),
        ...(requestId ? { requestId } : {}),
        claim,
        source,
        base,
        head: source,
        ...(options?.files?.length ? { files: [...new Set(options.files)] } : {}),
        core: Boolean(repair || options?.core || claim.scope.devices.length > 0),
        ...(repair ? { repair: true, repairBase } : {}),
        state: 'queued',
        submittedAt: Date.now(),
      }
      jobs.finish(claim.number, claim.fence, true)
      db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(repo, c.id, JSON.stringify(c))
      recordEvent(
        db,
        repo,
        'candidate_submitted',
        { candidateId: c.id, issue: claim.number, base, head: source, core: c.core, repair },
        c.submittedAt,
      )
      recordWakeEvent(
        db,
        repo,
        'slot_released',
        { slot: slotLabel(claim.owner), number: claim.number, reason: 'candidate_submit' },
        { now: c.submittedAt, emitWake: false },
      )
      pendingWake = true
      return c.id
    })
  }

  function stageBatch(input: {
    candidateIds: string[]
    parent: string
    head: string
    commits: Record<string, string>
    core: boolean
    repair?: boolean
    repairBase?: string
    bisectOf?: string
    bisectGroupId?: string
    reproHint?: BisectReproHint
  }) {
    return atomic(() => {
      if (!input.candidateIds.length) throw Error('Empty batch.')
      if (input.repair && input.candidateIds.length !== 1)
        throw Error('Repair batches must contain exactly one candidate.')
      const all = new Map(list().map((c) => [c.id, c]))
      const items = input.candidateIds.map((id) => {
        const c = all.get(id)
        if (!c || c.state !== 'queued') throw Error('Candidate changed before staging.')
        return c
      })
      const validReproHint =
        input.reproHint &&
        configuredGates.includes(input.reproHint.gate) &&
        items.some((c) => input.reproHint!.matchedIssues.includes(c.claim.number))
          ? input.reproHint
          : undefined
      const batch: Batch = {
        id: randomUUID(),
        candidateIds: [...input.candidateIds],
        authors: [...new Set(items.map((c) => c.claim.owner))],
        issues: items.map((c) => c.claim.number),
        paths: [...new Set(items.flatMap((c) => c.claim.scope.paths))],
        ...(() => {
          const allFiles = [...new Set(items.flatMap((c) => c.files ?? []))]
          return allFiles.length ? { files: allFiles } : {}
        })(),
        core: Boolean(input.core || input.repair),
        ...(input.repair ? { repair: true, repairBase: input.repairBase } : {}),
        parent: input.parent,
        head: input.head,
        commits: { ...input.commits },
        ...(input.bisectOf ? { bisectOf: input.bisectOf } : {}),
        ...(validReproHint ? { reproHint: validReproHint } : {}),
        state: 'checking',
        createdAt: Date.now(),
      }
      db.prepare('INSERT INTO candidate_batches VALUES(?,?,?)').run(repo, batch.id, JSON.stringify(batch))
      for (const c of items) saveCandidate({ ...c, state: 'batched', batchId: batch.id })
      if (input.bisectGroupId)
        db.prepare('DELETE FROM candidate_bisects WHERE repo=? AND id=?').run(repo, input.bisectGroupId)
      const earliestSubmit = items.reduce((min, c) => Math.min(min, c.submittedAt), batch.createdAt)
      recordEvent(
        db,
        repo,
        'batch_staged',
        {
          batchId: batch.id,
          candidateIds: batch.candidateIds,
          issues: batch.issues,
          parent: batch.parent,
          head: batch.head,
          size: batch.candidateIds.length,
          core: batch.core,
          repair: Boolean(batch.repair),
          queueWaitMs: Math.max(0, batch.createdAt - earliestSubmit),
        },
        batch.createdAt,
      )
      pendingWake = true
      return batch
    })
  }

  function take(
    agent: string,
    request: string,
    allowed: readonly Gate[],
    batchFilter?: (b: Batch, unclaimed: Gate[]) => boolean,
    gateFilter?: (b: Batch, gate: Gate, unclaimed: Gate[]) => boolean,
    options?: { targetHead?: string; dispatchedAt?: number },
  ) {
    return atomic(() => {
      const records = receipts()
      const activeBatches = batches().filter((b) => b.state === 'checking' && !b.blockReason)
      const old = records.find((r) => r.request === request)
      if (old) {
        if (
          old.agent !== agent ||
          old.outcome !== 'active' ||
          old.expires <= Date.now() ||
          !allowed.includes(old.gate) ||
          (options?.targetHead && old.head !== options.targetHead) ||
          !activeBatches.some((b) => b.id === old.id && b.head === old.head && !authoredBy(b, agent))
        )
          throw Error('Reconcile the prior assignment.')
        return old
      }
      if (
        records.some((r) => r.agent === agent && r.outcome === 'active') ||
        jobs.list().some((j) => j.owner === agent)
      )
        throw Error('Finish active work first.')

      // Repair batches jump ahead of normal work so failing main heals immediately;
      // otherwise use finish-first ordering (fewest missing gates, then front of chain).
      // For a bisected suspect batch carrying a fail-fast reproHint, hold expensive sibling gates
      // until the failing reproHint.gate runs on the new SHA (clean siblings run all gates in parallel,
      // and passing reproHint.gate immediately unlocks all remaining gates with zero SHA pass reuse).
      const ranked = activeBatches
        .map((b, index) => {
          const missing = missingFor(b, records)
          const unclaimedAll = missing.filter(
            (g) => !records.some((r) => r.id === b.id && r.head === b.head && r.gate === g && r.outcome === 'active'),
          )
          const reproGatePending = Boolean(
            b.reproHint &&
              configuredGates.includes(b.reproHint.gate) &&
              missing.includes(b.reproHint.gate),
          )
          const unclaimed = reproGatePending
            ? unclaimedAll.filter((g) => g === b.reproHint!.gate)
            : unclaimedAll
          return { b, index, missing, unclaimedAll, unclaimed }
        })
        .filter(
          (x) =>
            !authoredBy(x.b, agent) &&
            x.unclaimed.length > 0 &&
            (!options?.targetHead || x.b.head === options.targetHead) &&
            (!batchFilter || batchFilter(x.b, x.unclaimedAll)),
        )
        .sort(
          (a, b) =>
            Number(Boolean(b.b.repair)) - Number(Boolean(a.b.repair)) ||
            a.missing.length - b.missing.length ||
            a.index - b.index,
        )

      // Two-pass gate selection across all ranked batches:
      // Pass 1 prefers scarce OS-specific gates (linux/macos/windows) across every eligible batch
      // before Pass 2 ever falls back to review (preventing OS slots from burning on review when
      // a speculative batch still needs their OS gate).
      const pick = (preferOsOnly: boolean) => {
        for (const { b, unclaimedAll, unclaimed } of ranked) {
          const gate = unclaimed.find(
            (g) =>
              allowed.includes(g) &&
              (preferOsOnly ? g !== 'review' : true) &&
              (!gateFilter || gateFilter(b, g, unclaimedAll)),
          )
          if (gate) return { b, gate }
        }
        return null
      }
      const selected = pick(true) ?? pick(false)
      if (selected) {
        const { b, gate } = selected
        const claimedAt = Date.now()
        const dispatchWaitMs = clampDispatchWaitMs(claimedAt, options?.dispatchedAt)
        const item: Receipt = {
          id: b.id,
          head: b.head,
          agent,
          request,
          gate,
          fence: randomUUID(),
          claimedAt,
          expires: claimedAt + 900000,
          outcome: 'active',
        }
        db.prepare('INSERT INTO candidate_checks VALUES(?,?,?)').run(repo, request, JSON.stringify(item))
        recordEvent(
          db,
          repo,
          'gate_claimed',
          {
            batchId: b.id,
            head: b.head,
            gate,
            slotLabel: slotLabel(agent),
            waitMs: Math.max(0, claimedAt - b.createdAt),
            ...(dispatchWaitMs !== undefined ? { dispatchWaitMs } : {}),
          },
          claimedAt,
        )
        return item
      }
      return null
    })
  }

  function report(
    agent: string,
    fence: string,
    head: string,
    outcome: 'pass' | 'blocked' | 'released',
    count: number,
    evidence: string,
    meta?: {
      timings?: Record<string, number>
      permitWaitMs?: number
      cache?: { status: 'hit' | 'miss' | 'partial' | 'unknown'; isolatedOutput?: boolean }
      failure?: FailureDiagnostic
      verifiedConsumers?: readonly string[]
    },
  ) {
    const cleanFailure = sanitizeFailureDiagnostic(meta?.failure)
    if (cleanFailure && outcome !== 'blocked')
      throw Error('Failure diagnostic is only allowed when verdict is blocked.')
    let cleanPermitWaitMs: number | undefined
    if (meta?.permitWaitMs !== undefined) {
      if (
        typeof meta.permitWaitMs !== 'number' ||
        !Number.isFinite(meta.permitWaitMs) ||
        meta.permitWaitMs < 0 ||
        meta.permitWaitMs > 86_400_000
      ) {
        throw Error('Invalid permitWaitMs.')
      }
      cleanPermitWaitMs = Math.round(meta.permitWaitMs)
    }
    const cleanConsumers = meta?.verifiedConsumers?.length
      ? [...new Set(meta.verifiedConsumers.map((c) => c.trim()).filter(Boolean))].sort((a, b) =>
          a.toLowerCase().localeCompare(b.toLowerCase()),
        )
      : undefined
    if (cleanConsumers) {
      if (cleanConsumers.length > 32 || cleanConsumers.some((c) => !consumerVerificationIdRe.test(c)))
        throw Error('Invalid verifiedConsumers identifier.')
    }
    return atomic(() => {
      const records = receipts()
      const r = records.find((x) => x.fence === fence && x.agent === agent && x.head === head)
      if (!r) throw Error('Wrong worker or candidate.')
      if (r.outcome !== 'active') {
        if (r.outcome === 'released' && outcome === 'released') return 'released'
        if (
          r.outcome === outcome &&
          r.count === count &&
          r.evidence === evidence &&
          isDeepStrictEqual(r.failure, cleanFailure) &&
          isDeepStrictEqual(r.verifiedConsumers, cleanConsumers)
        )
          return outcome
        throw Error('Report changed.')
      }
      const b = batches().find((x) => x.id === r.id)
      if (
        outcome !== 'released' &&
        (!b ||
          b.state !== 'checking' ||
          b.head !== head ||
          r.expires <= Date.now() ||
          !evidence.trim() ||
          !Number.isSafeInteger(count) ||
          count < 0 ||
          (outcome === 'pass' && !count))
      )
        throw Error('Stale or empty result. Stop and release.')
      if (outcome === 'pass' && b && consumerRules.length) {
        const consumerReq = requiredConsumersFor(effectiveBatchPaths(b), consumerRules, r.gate)
        if (consumerReq.consumers.length) {
          const attested = new Set((cleanConsumers ?? []).map((c) => c.toLowerCase()))
          const missing = consumerReq.consumers.filter((c) => !attested.has(c.toLowerCase()))
          if (missing.length) {
            throw Error(
              `Missing required consumer verification(s) for ${r.gate} gate: ${missing.join(', ')}. Run and attest all required downstream consumer checks in verifiedConsumers before reporting pass.`,
            )
          }
        }
        if (consumerReq.requiredTests.length) {
          const missingTests = missingRequiredTestCitations([evidence], consumerReq.requiredTests)
          if (missingTests.length) {
            throw Error(
              `Missing required consumer test evidence for ${r.gate} gate: ${missingTests.join(', ')}. Run and cite each required consumer test path in evidence before reporting pass.`,
            )
          }
        }
      }
      const reportedAt = Date.now()
      const updated: Receipt = {
        ...r,
        outcome,
        count,
        evidence,
        ...(cleanConsumers ? { verifiedConsumers: cleanConsumers } : {}),
        ...(cleanFailure ? { failure: cleanFailure } : {}),
      }
      db.prepare('UPDATE candidate_checks SET payload=? WHERE repo=? AND request=?').run(
        JSON.stringify(updated),
        repo,
        r.request,
      )
      const claimedAt = r.claimedAt ?? r.expires - 900000
      const cleanTimings =
        meta?.timings && typeof meta.timings === 'object' && !Array.isArray(meta.timings)
          ? Object.fromEntries(
              Object.entries(meta.timings)
                .filter(
                  ([k, v]) =>
                    /^[a-z0-9][a-z0-9_.:-]{0,47}$/i.test(k) &&
                    typeof v === 'number' &&
                    Number.isFinite(v) &&
                    v >= 0 &&
                    v <= 86_400_000,
                )
                .slice(0, 16)
                .map(([k, v]) => [k, Math.round(v)]),
            )
          : undefined
      const hasTimings = Boolean(cleanTimings && Object.keys(cleanTimings).length)
      const rawCache =
        meta?.cache && typeof meta.cache === 'object' && !Array.isArray(meta.cache)
          ? (meta.cache as Record<string, unknown>)
          : undefined
      const cacheStatus =
        rawCache?.status === 'hit' ||
        rawCache?.status === 'miss' ||
        rawCache?.status === 'partial' ||
        rawCache?.status === 'unknown'
          ? rawCache.status
          : undefined
      const cleanCache = cacheStatus
        ? {
            status: cacheStatus,
            ...(typeof rawCache?.isolatedOutput === 'boolean'
              ? { isolatedOutput: rawCache.isolatedOutput }
              : {}),
          }
        : undefined
      recordEvent(
        db,
        repo,
        'gate_reported',
        {
          batchId: r.id,
          head: r.head,
          gate: r.gate,
          slotLabel: slotLabel(agent),
          verdict: outcome,
          count,
          durationMs: Math.max(0, reportedAt - claimedAt),
          ...(hasTimings ? { timings: cleanTimings } : {}),
          ...(cleanPermitWaitMs !== undefined ? { permitWaitMs: cleanPermitWaitMs } : {}),
          ...(cleanCache ? { cache: cleanCache } : {}),
          ...(cleanFailure ? { failureClass: cleanFailure.class } : {}),
        },
        reportedAt,
      )
      recordWakeEvent(
        db,
        repo,
        'slot_released',
        { slot: slotLabel(agent), gate: r.gate, verdict: outcome, reason: 'candidate_report' },
        { now: reportedAt, emitWake: false },
      )
      pendingWake = true
      if (b && outcome === 'blocked') {
        const nextReason = b.blockReason ?? `${r.gate}: ${evidence}`
        const nextDiag: BlockDiagnostic | undefined = cleanFailure
          ? {
              gate: r.gate,
              slot: slotLabel(agent),
              batchHead: b.head,
              parentSha: b.parent,
              failure: cleanFailure,
            }
          : undefined
        const existingDiags = b.blockDiagnostics ?? (b.blockDiagnostic ? [b.blockDiagnostic] : [])
        const mergedDiags = nextDiag
          ? [
              ...existingDiags.filter((d) => !(d.gate === nextDiag.gate && d.slot === nextDiag.slot)),
              nextDiag,
            ]
          : existingDiags
        // Fail closed toward pausing auto-rework: upgrade primary blockDiagnostic when a non-defect
        // diagnostic arrives on a batch that previously had no diagnostic or only a 'defect' diagnostic.
        const primaryDiag =
          nextDiag && (!b.blockDiagnostic || (nextDiag.failure.class !== 'defect' && b.blockDiagnostic.failure.class === 'defect'))
            ? nextDiag
            : b.blockDiagnostic
        if (!b.blockReason || nextDiag) {
          saveBatch({
            ...b,
            blockReason: nextReason,
            ...(primaryDiag ? { blockDiagnostic: primaryDiag } : {}),
            ...(mergedDiags.length ? { blockDiagnostics: mergedDiags } : {}),
          })
        }
      } else if (b && outcome === 'pass' && b.candidateIds.length === 1) {
        const nextRecords = records.map((x) => (x.request === r.request ? updated : x))
        if (!missingFor(b, nextRecords).length) {
          const c = list().find((x) => x.id === b.candidateIds[0])
          if (c) saveCandidate({ ...c, passedAloneOn: b.parent })
        }
      }
      return outcome
    })
  }

  function renew(agent: string, fence: string, head: string, progress?: ProgressInput) {
    return atomic(() => {
      const records = receipts()
      const r = records.find((x) => x.fence === fence && x.agent === agent && x.head === head)
      if (!r) throw Error('Wrong worker or candidate.')
      const now = Date.now()
      if (r.outcome !== 'active' || r.expires <= now)
        throw Error('Stale or expired candidate check. Stop and release.')
      const b = batches().find((x) => x.id === r.id)
      if (!b || b.state !== 'checking' || b.head !== head || Boolean(b.blockReason))
        throw Error('Batch changed or blocked. Stop and release.')
      const nextProgress = mergeLeaseProgress(r.progress, progress, now)
      const updated: Receipt = {
        ...r,
        claimedAt: r.claimedAt ?? r.expires - 900000,
        fence: randomUUID(),
        expires: now + 900000,
        progress: nextProgress,
      }
      db.prepare('UPDATE candidate_checks SET payload=? WHERE repo=? AND request=?').run(
        JSON.stringify(updated),
        repo,
        r.request,
      )
      return {
        renewed: true as const,
        batchId: updated.id,
        head: updated.head,
        gate: updated.gate,
        fence: updated.fence,
        expires: updated.expires,
        progress: updated.progress,
      }
    })
  }

  function recover(agent: string, request: string) {
    const prior = receipts().find((r) => r.agent === agent && r.request === request)
    if (!prior || !['released', 'active'].includes(prior.outcome)) throw Error('Unknown or completed assignment.')
    if (prior.outcome === 'active') report(agent, prior.fence, prior.head, 'released', 0, 'Confirmed stopped')
    return { released: true }
  }

  function bisect(batchId: string, options?: { earlySpeculativeSelfDefect?: boolean }) {
    return atomic(() => {
      const allBatches = batches()
      const b = allBatches.find((x) => x.id === batchId)
      if (!b || b.state !== 'checking' || !b.blockReason) throw Error('Batch is not awaiting bisection.')
      const downstream = downstreamIds(b.head, allBatches)
      const pruned = [b.head, ...supersedeLocked(downstream, undefined, 'upstream_failed')]
      saveBatch({ ...b, state: 'bisected' })

      const failedGate = b.blockReason.split(':', 1)[0].trim()
      const sanitizedGate = configuredGates.includes(failedGate) ? failedGate : 'unknown'
      const allCandidates = new Map(list().map((c) => [c.id, c]))
      if (b.candidateIds.length === 1) {
        const c = allCandidates.get(b.candidateIds[0])!
        const nonDefectEnv =
          b.blockDiagnostic?.failure.class === 'environment' ||
          Boolean(b.blockDiagnostics?.some((d) => d.failure.class === 'environment'))
        const interaction = Boolean(!nonDefectEnv && c.passedAloneOn && c.passedAloneOn !== b.parent)
        const reason = interaction ? `interaction_conflict: ${b.blockReason}` : b.blockReason
        saveCandidate({
          ...c,
          state: 'blocked',
          blockReason: reason,
          ...(b.blockDiagnostic ? { blockDiagnostic: b.blockDiagnostic } : {}),
          ...(b.blockDiagnostics?.length ? { blockDiagnostics: b.blockDiagnostics } : {}),
          batchId: undefined,
        })
        recordEvent(db, repo, 'batch_bisected', {
          batchId: b.id,
          issues: b.issues,
          head: b.head,
          action: 'isolated',
          gate: sanitizedGate,
          interaction,
          ...(options?.earlySpeculativeSelfDefect ? { earlySpeculativeSelfDefect: true } : {}),
          ...(b.blockDiagnostic ? { failureClass: b.blockDiagnostic.failure.class } : {}),
        })
        pendingWake = true
        return {
          action: 'isolated' as const,
          candidateId: c.id,
          issue: c.claim.number,
          reason,
          ...(options?.earlySpeculativeSelfDefect ? { earlySpeculativeSelfDefect: true as const } : {}),
          ...(b.blockDiagnostic ? { blockDiagnostic: b.blockDiagnostic } : {}),
          ...(b.blockDiagnostics?.length ? { blockDiagnostics: b.blockDiagnostics } : {}),
          pruned,
        }
      }

      const mid = Math.floor(b.candidateIds.length / 2)
      const left = b.candidateIds.slice(0, mid)
      const right = b.candidateIds.slice(mid)
      const deriveHalfReproHint = (targetIds: readonly string[], otherIds: readonly string[]): BisectReproHint | undefined => {
        if (hasNonDefectBlockDiagnostic(b)) return undefined
        const diags = b.blockDiagnostics?.length
          ? b.blockDiagnostics
          : b.blockDiagnostic
            ? [b.blockDiagnostic]
            : []
        if (diags.some((d) => Boolean(d.failure.predecessorSha))) return undefined
        const defectDiags = diags.filter(
          (d) =>
            d.failure.class === 'defect' &&
            configuredGates.includes(d.gate) &&
            normalizeFailureLocationFile(d.failure.location) !== null,
        )
        if (!defectDiags.length) return undefined
        const targetCands = targetIds.map((id) => allCandidates.get(id)).filter((c): c is Candidate => Boolean(c))
        const otherCands = otherIds.map((id) => allCandidates.get(id)).filter((c): c is Candidate => Boolean(c))
        if (targetCands.length !== targetIds.length || otherCands.length !== otherIds.length) return undefined
        if (!targetCands.length || !otherCands.length) return undefined

        // Fail closed if any candidate in the sibling half lacks a clean, comparable footprint.
        const otherFootprint: string[] = []
        for (const oc of otherCands) {
          const raw = [...(oc.files ?? []), ...(oc.claim.scope?.paths ?? [])]
          if (!raw.length) return undefined
          for (const p of raw) {
            const norm = normalizeComparablePath(p)
            if (!norm) return undefined
            otherFootprint.push(norm)
          }
        }

        const targetFileMap = new Map<string, Set<number>>()
        for (const tc of targetCands) {
          for (const f of tc.files ?? []) {
            const norm = normalizeFailureLocationFile(f)
            if (!norm) continue
            let issuesSet = targetFileMap.get(norm)
            if (!issuesSet) {
              issuesSet = new Set()
              targetFileMap.set(norm, issuesSet)
            }
            issuesSet.add(tc.claim.number)
          }
        }
        if (!targetFileMap.size) return undefined

        const matched: { diag: BlockDiagnostic; file: string; issues: number[] }[] = []
        for (const d of defectDiags) {
          const file = normalizeFailureLocationFile(d.failure.location)
          if (!file || !targetFileMap.has(file)) continue
          if (otherFootprint.some((op) => pathMatches(file, op))) continue
          matched.push({ diag: d, file, issues: [...targetFileMap.get(file)!].sort((a, x) => a - x) })
        }
        if (!matched.length) return undefined

        // Prefer the fastest verification gate ('review') when multiple gates observed a defect in this half,
        // otherwise use deterministic configured-gate order.
        matched.sort(
          (a, x) =>
            Number(x.diag.gate === 'review') - Number(a.diag.gate === 'review') ||
            configuredGates.indexOf(a.diag.gate) - configuredGates.indexOf(x.diag.gate),
        )
        const chosen = matched[0]
        const sameGateMatches = matched.filter((m) => m.diag.gate === chosen.diag.gate)
        const matchedFiles = [...new Set(sameGateMatches.map((m) => m.file))].sort()
        const matchedIssues = [...new Set(sameGateMatches.flatMap((m) => m.issues))].sort((a, x) => a - x)
        return {
          gate: chosen.diag.gate,
          failedBatchId: b.id,
          failedBatchHead: b.head,
          ...(chosen.diag.failure.test ? { test: chosen.diag.failure.test } : {}),
          ...(chosen.diag.failure.location ? { location: chosen.diag.failure.location } : {}),
          matchedFiles,
          matchedIssues,
        }
      }
      const leftHint = deriveHalfReproHint(left, right)
      const rightHint = deriveHalfReproHint(right, left)
      for (const cid of b.candidateIds) {
        const c = allCandidates.get(cid)
        if (c && c.state === 'batched') saveCandidate({ ...c, state: 'queued', batchId: undefined })
      }
      const groups: { candidateIds: string[]; reproHint?: BisectReproHint }[] = [
        { candidateIds: left, ...(leftHint ? { reproHint: leftHint } : {}) },
        { candidateIds: right, ...(rightHint ? { reproHint: rightHint } : {}) },
      ]
      // Stage innocent (non-suspect) bisect half first when pipeline capacity is tight.
      groups.sort((a, x) => Number(Boolean(a.reproHint)) - Number(Boolean(x.reproHint)))
      for (const entry of groups) {
        const group: BisectGroup = {
          id: randomUUID(),
          parentBatchId: b.id,
          parent: b.parent,
          candidateIds: entry.candidateIds,
          ...(entry.reproHint ? { reproHint: entry.reproHint } : {}),
        }
        db.prepare('INSERT INTO candidate_bisects VALUES(?,?,?)').run(repo, group.id, JSON.stringify(group))
      }
      recordEvent(db, repo, 'batch_bisected', {
        batchId: b.id,
        issues: b.issues,
        head: b.head,
        action: 'bisected',
        gate: sanitizedGate,
      })
      pendingWake = true
      return { action: 'bisected' as const, left, right, parentBatchId: b.id, pruned }
    })
  }

  function supersedeStale(tip: string, reason = 'external_main_advance') {
    return atomic(() => {
      const allBatches = batches()
      const checking = allBatches.filter((b) => b.state === 'checking')
      const valid = new Set<string>()
      const validHeads = new Set<string>([tip])
      let grew = true
      while (grew) {
        grew = false
        for (const b of checking) {
          if (valid.has(b.id) || !validHeads.has(b.parent)) continue
          valid.add(b.id)
          validHeads.add(b.head)
          grew = true
        }
      }
      const stale = new Set(checking.filter((b) => !valid.has(b.id)).map((b) => b.id))
      return supersedeLocked(stale, undefined, reason)
    })
  }

  function blockCandidate(id: string, reason: string) {
    return atomic(() => {
      const c = list().find((x) => x.id === id)
      if (!c || !['queued', 'batched'].includes(c.state)) return [] as string[]
      let pruned: string[] = []
      if (c.state === 'batched' && c.batchId) {
        const allBatches = batches()
        const b = allBatches.find((x) => x.id === c.batchId)
        if (b && b.state === 'checking') {
          const affected = new Set<string>([b.id, ...downstreamIds(b.head, allBatches)])
          pruned = supersedeLocked(affected, id, 'candidate_blocked')
        }
      }
      saveCandidate({ ...c, state: 'blocked', blockReason: reason, batchId: undefined })
      return pruned
    })
  }

  function withdrawLocked(id: string, owner?: string) {
    const c = list().find((x) => x.id === id && (owner === undefined || x.claim.owner === owner))
    if (!c || !['queued', 'batched', 'blocked', 'withdrawn'].includes(c.state))
      throw Error('Stop active checks and reconcile publication first.')
    if (c.state === 'withdrawn') return { id: c.id, number: c.claim.number, state: 'withdrawn' as const }
    if (c.state === 'batched' && c.batchId) {
      const allBatches = batches()
      const b = allBatches.find((x) => x.id === c.batchId)
      if (!b || b.state === 'publishing' || b.state === 'landed')
        throw Error('Stop active checks and reconcile publication first.')
      const affected = new Set<string>([b.id, ...downstreamIds(b.head, allBatches)])
      if (receipts().some((r) => affected.has(r.id) && r.outcome === 'active'))
        throw Error('Stop active checks and reconcile publication first.')
      supersedeLocked(affected, id)
    }
    // Remove candidate from any pending bisect groups so it isn't re-staged.
    for (const g of bisects()) {
      if (!g.candidateIds.includes(id)) continue
      const remaining = g.candidateIds.filter((cid) => cid !== id)
      if (remaining.length)
        db.prepare('UPDATE candidate_bisects SET payload=? WHERE repo=? AND id=?').run(
          JSON.stringify({ ...g, candidateIds: remaining }),
          repo,
          g.id,
        )
      else db.prepare('DELETE FROM candidate_bisects WHERE repo=? AND id=?').run(repo, g.id)
    }
    saveCandidate({ ...c, state: 'withdrawn', batchId: undefined })
    return { id: c.id, number: c.claim.number, state: 'withdrawn' as const }
  }

  function withdraw(id: string, owner: string) {
    return atomic(() => withdrawLocked(id, owner))
  }

  function operatorWithdraw(id: string) {
    return atomic(() => {
      const prior = list().find((c) => c.id === id)
      const res = withdrawLocked(id)
      // Explicit operator withdrawal of a blocked candidate resets auto-rework attempts for a fresh retry.
      if (prior && prior.state === 'blocked') clearRework([prior.claim.number])
      return res
    })
  }

  // Strictly read-only self-healing: auto-reap expired verification receipts in candidate_checks
  // (immediately after expiry on inactive/blocked/superseded batches, or after graceMs on checking batches).
  // NEVER touches writable build reservations.
  function reapStaleChecks(now = Date.now(), graceMs = 120_000) {
    return atomic(() => {
      const batchById = new Map(batches().map((b) => [b.id, b]))
      const reaped: {
        batchId: string
        head: string
        gate: Gate
        agent: string
        reason: 'inactive_batch_expired' | 'grace_elapsed'
      }[] = []
      for (const r of receipts()) {
        if (r.outcome !== 'active' || r.expires > now) continue
        const b = batchById.get(r.id)
        const inactiveBatch = !b || b.state !== 'checking' || b.head !== r.head || Boolean(b.blockReason)
        const graceElapsed = r.expires + graceMs <= now
        if (!inactiveBatch && !graceElapsed) continue
        const updated: Receipt = {
          ...r,
          outcome: 'released',
          count: 0,
          evidence: 'Auto-reaped expired read-only verification lease',
        }
        db.prepare('UPDATE candidate_checks SET payload=? WHERE repo=? AND request=?').run(
          JSON.stringify(updated),
          repo,
          r.request,
        )
        const reason = inactiveBatch ? 'inactive_batch_expired' : 'grace_elapsed'
        recordEvent(
          db,
          repo,
          'check_auto_reaped',
          { batchId: r.id, head: r.head, gate: r.gate, slotLabel: slotLabel(r.agent), reason },
          now,
        )
        recordWakeEvent(
          db,
          repo,
          'slot_released',
          { slot: slotLabel(r.agent), gate: r.gate, reason: 'check_auto_reaped' },
          { now, emitWake: false },
        )
        pendingWake = true
        reaped.push({ batchId: r.id, head: r.head, gate: r.gate, agent: slotLabel(r.agent), reason })
      }
      return reaped
    })
  }

  function canAutoReworkCandidate(candidateId: string, maxAttempts: number): boolean {
    if (maxAttempts <= 0) return false
    const allCandidates = list()
    const c = allCandidates.find((x) => x.id === candidateId)
    if (!c || c.repair || (c.state !== 'batched' && c.state !== 'blocked')) return false
    const allBatches = batches()
    const allReceipts = receipts()
    const candidateBatchIds = new Set(
      allBatches.filter((b) => b.candidateIds.includes(c.id)).map((b) => b.id),
    )
    if (hasNonDefectBlockDiagnostic(c)) return false
    if (
      allReceipts.some(
        (r) =>
          r.outcome === 'blocked' &&
          candidateBatchIds.has(r.id) &&
          r.failure &&
          r.failure.class !== 'defect',
      )
    ) {
      return false
    }
    if (allReceipts.some((r) => r.outcome === 'active' && candidateBatchIds.has(r.id))) return false
    if (jobs.list().some((j) => !j.candidate && j.number === c.claim.number)) return false
    if (
      allCandidates.some(
        (other) =>
          other.id !== c.id &&
          other.claim.number === c.claim.number &&
          (other.state === 'queued' || other.state === 'batched' || other.state === 'landed'),
      )
    ) {
      return false
    }
    return (reworkInfo(c.claim.number)?.attempts ?? 0) < maxAttempts
  }

  // Bounded autonomous rework: withdraw blocked non-repair candidates up to maxAttempts once zero
  // active checks remain on their batches, so the issue immediately re-enters ready for a builder to fix.
  // Once attempts >= maxAttempts, leave blocked in Needs you for human attention (no infinite rework loop).
  function requeueBlocked(maxAttempts = 2, now = Date.now(), currentTip?: string) {
    if (maxAttempts <= 0) return [] as {
      candidateId: string
      number: number
      attempt: number
      maxAttempts: number
      category: string
    }[]
    return atomic(() => {
      const allCandidates = list()
      const allBatches = batches()
      const allReceipts = receipts()
      const activeReservations = jobs.list().filter((j) => !j.candidate)
      const activeIssues = new Set<number>([
        ...activeReservations.map((j) => j.number),
        ...allCandidates
          .filter((c) => c.state === 'queued' || c.state === 'batched' || c.state === 'landed')
          .map((c) => c.claim.number),
      ])
      const requeued: {
        candidateId: string
        number: number
        attempt: number
        maxAttempts: number
        category: string
      }[] = []
      for (const c of allCandidates) {
        if (c.state !== 'blocked') continue
        // Direct repairs only auto-rework when repairing the live failing tip (never an old SHA or PR-mode repair).
        if (c.repair && (!currentTip || c.repairBase !== currentTip)) continue
        if (
          c.blockReason === 'main_already_passed' ||
          c.blockReason === 'repair_base_moved' ||
          c.blockReason === 'repair_pr_required'
        )
          continue
        // Never auto-rework environmental, upstream/pre-existing, or undetermined blocks:
        // preserve diagnostics for diagnosis instead of mutating unrelated candidate files.
        const candidateBatchIds = new Set(
          allBatches.filter((b) => b.candidateIds.includes(c.id)).map((b) => b.id),
        )
        const hasNonDefectReceipt = allReceipts.some(
          (r) =>
            r.outcome === 'blocked' &&
            candidateBatchIds.has(r.id) &&
            r.failure &&
            r.failure.class !== 'defect',
        )
        if (hasNonDefectBlockDiagnostic(c) || hasNonDefectReceipt) continue
        if (activeIssues.has(c.claim.number)) continue
        if (allReceipts.some((r) => r.outcome === 'active' && candidateBatchIds.has(r.id))) continue
        const prior = reworkInfo(c.claim.number)
        const priorAttempts = prior?.attempts ?? 0
        if (priorAttempts >= maxAttempts) continue
        const attempt = priorAttempts + 1
        const category = categorizeBlockReason(c.blockReason, configuredGates, c.blockDiagnostic?.failure.class)
        for (const g of bisects()) {
          if (!g.candidateIds.includes(c.id)) continue
          const remaining = g.candidateIds.filter((cid) => cid !== c.id)
          if (remaining.length)
            db.prepare('UPDATE candidate_bisects SET payload=? WHERE repo=? AND id=?').run(
              JSON.stringify({ ...g, candidateIds: remaining }),
              repo,
              g.id,
            )
          else db.prepare('DELETE FROM candidate_bisects WHERE repo=? AND id=?').run(repo, g.id)
        }
        saveCandidate({ ...c, state: 'withdrawn', batchId: undefined })
        saveRework({
          number: c.claim.number,
          attempts: attempt,
          lastHead: c.source,
          lastCategory: category,
          updatedAt: now,
        })
        activeIssues.add(c.claim.number)
        recordEvent(
          db,
          repo,
          'candidate_auto_requeued',
          { candidateId: c.id, issue: c.claim.number, attempt, maxAttempts, category },
          now,
        )
        pendingWake = true
        requeued.push({ candidateId: c.id, number: c.claim.number, attempt, maxAttempts, category })
      }
      return requeued
    })
  }

  function beginBatch(id: string, tip: string) {
    return atomic(() => {
      const all = batches()
      const b = all.find((x) => x.id === id)
      if (
        !b ||
        b.state !== 'checking' ||
        b.blockReason ||
        b.parent !== tip ||
        missingFor(b, receipts()).length ||
        all.some((other) => other.state === 'publishing')
      )
        throw Error('Not ready to publish.')
      saveBatch({ ...b, state: 'publishing' })
    })
  }

  function landBatch(id: string, tip: string) {
    return atomic(() => {
      const b = batches().find((x) => x.id === id)
      if (!b || b.head !== tip || !['publishing', 'landed'].includes(b.state))
        throw Error('Reconcile the remote tip.')
      const wasLanded = b.state === 'landed'
      const landedAt = b.landedAt ?? Date.now()
      saveBatch({ ...b, state: 'landed', landedAt })
      const allCandidates = new Map(list().map((c) => [c.id, c]))
      let earliestSubmit = b.createdAt
      for (const cid of b.candidateIds) {
        const c = allCandidates.get(cid)
        if (!c) continue
        earliestSubmit = Math.min(earliestSubmit, c.submittedAt)
        saveCandidate({
          ...c,
          state: 'landed',
          batchId: undefined,
          landedSha: b.commits[cid] ?? tip,
          landedAt,
        })
      }
      if (!wasLanded) {
        clearRework(b.issues)
        recordEvent(
          db,
          repo,
          'batch_landed',
          {
            batchId: b.id,
            issues: b.issues,
            head: b.head,
            size: b.candidateIds.length,
            repair: Boolean(b.repair),
            stageToLandMs: Math.max(0, landedAt - b.createdAt),
            totalMs: Math.max(0, landedAt - earliestSubmit),
          },
          landedAt,
        )
        recordWakeEvent(
          db,
          repo,
          'batch_landed',
          { head: b.head.slice(0, 12), size: b.candidateIds.length, repair: Boolean(b.repair) },
          { now: landedAt, emitWake: false },
        )
        pendingWake = true
      }
      return b
    })
  }

  function pendingCount() {
    return list().filter((c) => c.state === 'queued' || c.state === 'batched').length
  }

  function supersedeDownstream(rootHead: string, reason = 'upstream_failed') {
    return atomic(() => supersedeLocked(downstreamIds(rootHead, batches()), undefined, reason))
  }

  function abortPublishing(id: string, reason = 'publishing_aborted') {
    return atomic(() => {
      const allBatches = batches()
      const b = allBatches.find((x) => x.id === id)
      if (!b || b.state !== 'publishing') throw Error('Batch is not publishing.')
      const downstream = downstreamIds(b.head, allBatches)
      const pruned = [b.head, ...supersedeLocked(downstream, undefined, reason)]
      const wastedChecks = receipts().filter(
        (r) => r.id === b.id && r.head === b.head && (r.outcome === 'pass' || r.outcome === 'active'),
      ).length
      saveBatch({ ...b, state: 'superseded' })
      recordEvent(db, repo, 'batch_superseded', {
        batchId: b.id,
        issues: b.issues,
        head: b.head,
        reason,
        wastedChecks,
      })
      pendingWake = true
      const allCandidates = new Map(list().map((c) => [c.id, c]))
      for (const cid of b.candidateIds) {
        const c = allCandidates.get(cid)
        if (c && c.state === 'batched') saveCandidate({ ...c, state: 'queued', batchId: undefined })
      }
      return pruned
    })
  }

  function recordHold(payload: { batchId?: string; head?: string; reason: string; state?: string }) {
    recordTelemetryHold(db, repo, payload)
  }

  function telemetry(options?: { sinceHours?: number; limit?: number; now?: number }) {
    return summarizeTelemetry(db, repo, { ...options, gates: configuredGates })
  }

  function inspectRequest(agent: string, request: string) {
    const records = receipts()
    const hasOtherActive =
      records.some((r) => r.agent === agent && r.outcome === 'active' && r.request !== request) ||
      jobs.list().some((j) => j.owner === agent && !j.candidate)
    const check = records.find((r) => r.request === request)
    if (check) {
      if (check.agent !== agent) {
        return {
          status: 'slot_mismatch' as const,
          repo,
          requestId: request,
          hasOtherActive,
          ownerTerminal: check.outcome !== 'active',
        }
      }
      const b = batches().find((x) => x.id === check.id)
      if (check.outcome !== 'active') {
        return {
          status: 'completed' as const,
          kind: 'verify' as const,
          repo,
          requestId: request,
          gate: check.gate,
          head: check.head,
          parent: b?.parent ?? null,
          issues: b?.issues ?? [],
          outcome: check.outcome,
          count: check.count ?? 0,
          batchState: b?.state ?? 'unknown',
          hasOtherActive,
        }
      }
      if (!b || b.state !== 'checking' || b.head !== check.head || Boolean(b.blockReason)) {
        return {
          status: 'superseded' as const,
          kind: 'verify' as const,
          repo,
          requestId: request,
          gate: check.gate,
          head: check.head,
          currentHead: b?.head ?? null,
          batchState: b?.state ?? 'missing',
          expires: check.expires,
          hasOtherActive,
        }
      }
      if (check.expires <= Date.now()) {
        return {
          status: 'expired' as const,
          kind: 'verify' as const,
          repo,
          requestId: request,
          gate: check.gate,
          head: check.head,
          batchState: b.state,
          expires: check.expires,
          hasOtherActive,
        }
      }
      return {
        status: 'active' as const,
        kind: 'verify' as const,
        repo,
        requestId: request,
        gate: check.gate,
        head: check.head,
        parent: b.parent,
        issues: b.issues,
        batchState: b.state,
        expires: check.expires,
        hasOtherActive,
      }
    }
    const resRow = db
      .prepare('SELECT payload, released FROM reservations WHERE repo=? AND request=?')
      .get(repo, request)
    if (resRow) {
      const claim = JSON.parse(String(resRow.payload)) as Claim
      if (claim.owner !== agent) {
        return {
          status: 'slot_mismatch' as const,
          repo,
          requestId: request,
          hasOtherActive,
          ownerTerminal: Boolean(Number(resRow.released)),
        }
      }
      const hasOther =
        records.some((r) => r.agent === agent && r.outcome === 'active') ||
        jobs.list().some((j) => j.owner === agent && !j.candidate && j.fence !== claim.fence)
      const submitted = list().find(
        (c) => c.claim.owner === agent && (c.requestId === request || c.claim.fence === claim.fence),
      )
      if (Number(resRow.released)) {
        let prReport: { number?: number; head?: string; base?: string } | null = null
        try {
          const row = db
            .prepare(
              "SELECT payload FROM reports WHERE repo=? AND json_extract(payload,'$.requestId')=? AND json_extract(payload,'$.agent')=? ORDER BY rowid DESC LIMIT 1",
            )
            .get(repo, request, agent)
          if (row?.payload) prReport = JSON.parse(String(row.payload))
        } catch {
          // reports table may not exist in candidate-only test databases.
        }
        return {
          status: 'completed' as const,
          kind: 'issue' as const,
          repo,
          requestId: request,
          number: claim.number,
          revision: claim.revision,
          outcome: submitted ? ('submitted' as const) : prReport ? ('submitted_pr' as const) : ('released' as const),
          ...(submitted ? { candidateId: submitted.id, candidateState: submitted.state, head: submitted.source } : {}),
          ...(prReport && typeof prReport.number === 'number'
            ? {
                pull: prReport.number,
                ...(typeof prReport.head === 'string' ? { head: prReport.head } : {}),
                ...(typeof prReport.base === 'string' ? { base: prReport.base } : {}),
              }
            : {}),
          hasOtherActive: hasOther,
        }
      }
      if (claim.expires <= Date.now()) {
        return {
          status: 'expired' as const,
          kind: 'issue' as const,
          repo,
          requestId: request,
          number: claim.number,
          revision: claim.revision,
          expires: claim.expires,
          hasOtherActive: hasOther,
        }
      }
      return {
        status: 'active' as const,
        kind: 'issue' as const,
        repo,
        requestId: request,
        number: claim.number,
        revision: claim.revision,
        expires: claim.expires,
        hasOtherActive: hasOther,
      }
    }
    return { status: 'not_found' as const, repo, requestId: request, hasOtherActive }
  }

  function clearBisect(id: string) {
    atomic(() => {
      db.prepare('DELETE FROM candidate_bisects WHERE repo=? AND id=?').run(repo, id)
    })
  }

  return {
    repo,
    gates: configuredGates,
    consumerRules,
    list,
    receipts,
    recordAcceptance,
    recordOriginalShaFailure,
    recordDescendantAcceptance,
    recordDescendantConsumerVerification,
    recordDescendantReverification,
    batches,
    bisects,
    missingFor: (b: Batch) => missingFor(b, receipts()),
    status,
    metrics,
    telemetry,
    recordHold,
    hasActiveRepair,
    inspectRequest,
    submit,
    stageBatch,
    take,
    renew,
    report,
    recover,
    bisect,
    clearBisect,
    supersedeStale,
    supersedeDownstream,
    abortPublishing,
    blockCandidate,
    withdraw,
    operatorWithdraw,
    reapStaleChecks,
    canAutoReworkCandidate,
    requeueBlocked,
    reworkInfo,
    beginBatch,
    landBatch,
    pendingCount,
  }
}

export async function takeWork(options: {
  queue: ReturnType<typeof candidates>
  agent: string
  requestId: string
  allowed: readonly ('build' | Gate)[]
  maxPending: number
  hasActiveReservation: () => boolean
  registerRole: (role: 'implement' | 'verify') => Promise<void> | void
  takeBuild: () => Promise<unknown>
  takeRepair?: () => Promise<unknown>
  batchFilter?: (b: Batch, unclaimed: Gate[]) => boolean
  gateFilter?: (b: Batch, gate: Gate, unclaimed: Gate[]) => boolean
  requestedGates?: readonly Gate[]
  mode?: 'auto' | 'build_only'
  targetHead?: string
  dispatchedAt?: number
}) {
  const {
    queue,
    agent,
    requestId,
    allowed,
    maxPending,
    hasActiveReservation,
    registerRole,
    takeBuild,
    takeRepair,
    batchFilter,
    gateFilter,
    requestedGates,
    mode = 'auto',
    targetHead,
    dispatchedAt,
  } = options
  if (mode === 'build_only' && (requestedGates?.length || targetHead))
    throw Error('mode="build_only" cannot be combined with gates or head verification filters.')
  const gatesAllowed = allowed.filter(
    (g): g is Gate => g !== 'build' && (!requestedGates?.length || requestedGates.includes(g)),
  )

  const checkBuildConflicts = () => {
    const existingReceipts = queue.receipts()
    if (existingReceipts.some((r) => r.request === requestId)) throw Error('Reconcile the prior assignment.')
    if (existingReceipts.some((r) => r.agent === agent && r.outcome === 'active'))
      throw Error('Finish active work first.')
  }

  // If this requestId already reserved an issue, resume that build path directly (unless caller pinned a verification head).
  if (allowed.includes('build') && hasActiveReservation() && !targetHead) {
    checkBuildConflicts()
    await registerRole('implement')
    return takeBuild()
  }

  // Priority 1: Finish-first verification (repair batches first, then batches closest to landing).
  // Skipped only when the orchestrator explicitly requests mode="build_only".
  if (mode !== 'build_only') {
    if (gatesAllowed.length) {
      await registerRole('verify')
      const check = takeCandidate(queue, agent, requestId, gatesAllowed, batchFilter, gateFilter, {
        targetHead,
        dispatchedAt,
      })
      if (check.next === 'verify') return check
      if ('reason' in check && check.reason === capacityFull) return check
      // When a specific batch head SHA was requested for verification, never silently fall through to a build.
      if (targetHead) return check
    } else if (targetHead) {
      return {
        next: 'wait' as const,
        reason: `No matching verification capability for ${targetHead.slice(0, 7)}.`,
      }
    }
  }

  // Priority 2: Build an independent ready issue unless merge queue WIP backpressure is reached.
  // Even when saturated, allow claiming a scoped repair issue if main is failing so self-healing never deadlocks.
  if (allowed.includes('build')) {
    // Enforce single-active-work-per-slot and requestId uniqueness across candidate_checks before mutating role or claiming.
    checkBuildConflicts()
    const pending = queue.pendingCount()
    if (pending >= maxPending) {
      const saturatedReason = `Merge queue saturated (${pending}/${maxPending} pending). Add verification compute or wait for landings.`
      if (takeRepair) {
        await registerRole('implement')
        const repair = (await takeRepair()) as { next?: string } | null | undefined
        if (repair && repair.next && repair.next !== 'wait') return repair
      }
      return {
        next: 'wait' as const,
        reason: saturatedReason,
      }
    }
    await registerRole('implement')
    return takeBuild()
  }

  return {
    next: 'wait' as const,
    reason:
      mode === 'build_only'
        ? 'Slot does not have build capability.'
        : 'No verification check matches this worker.',
  }
}

export function takeCandidate(
  queue: ReturnType<typeof candidates>,
  agent: string,
  requestId: string,
  allowed: readonly ('build' | Gate)[],
  batchFilter?: (b: Batch, unclaimed: Gate[]) => boolean,
  gateFilter?: (b: Batch, gate: Gate, unclaimed: Gate[]) => boolean,
  options?: { targetHead?: string; dispatchedAt?: number },
) {
  try {
    const check = queue.take(
      agent,
      requestId,
      allowed.filter((g): g is Gate => g !== 'build'),
      batchFilter,
      gateFilter,
      options,
    )
    if (!check) {
      let reason: string | undefined
      if (options?.targetHead) {
        const targetBatch = queue
          .status()
          .batches.find((b) => b.state === 'checking' && !b.blockReason && b.head === options.targetHead)
        const targetHint = targetBatch?.reproHint
        const allowedGates = allowed.filter((g): g is Gate => g !== 'build')
        const blockedByRepro = Boolean(
          targetHint &&
            targetBatch?.heldGatesForRepro?.length &&
            allowedGates.some((g) => targetBatch.heldGatesForRepro!.includes(g)) &&
            (!allowedGates.includes(targetHint.gate) ||
              targetBatch.checks.some((c) => c.gate === targetHint.gate && c.outcome === 'active')),
        )
        reason =
          blockedByRepro && targetHint
            ? `Held for fail-fast bisect repro on gate "${targetHint.gate}" for ${options.targetHead.slice(0, 7)}.`
            : `No unclaimed verification gate for ${options.targetHead.slice(0, 7)}.`
      }
      return {
        next: 'wait' as const,
        ...(reason ? { reason } : {}),
      }
    }
    const batch = queue.batches().find((b) => b.id === check.id)
    const consumerReq = batch
      ? requiredConsumersFor(batch.files?.length ? batch.files : batch.paths, queue.consumerRules, check.gate)
      : null
    return {
      next: 'verify' as const,
      repo: queue.repo,
      check,
      ...(batch
        ? {
            candidate: {
              id: batch.id,
              batchId: batch.id,
              number: batch.issues[0],
              issues: batch.issues,
              candidateIds: batch.candidateIds,
              core: batch.core,
              ...(batch.repair ? { repair: true, repairBase: batch.repairBase } : {}),
              parent: batch.parent,
              head: batch.head,
              ref: 'refs/heads/bakery/check/' + batch.head,
              scope: { paths: batch.paths, devices: [] as string[], dependsOn: [] as number[] },
              commits: batch.commits,
              ...(batch.reproHint && check.gate === batch.reproHint.gate
                ? { bisectReproHint: batch.reproHint }
                : {}),
              ...(consumerReq?.consumers.length
                ? {
                    requiredConsumers: consumerReq.consumers,
                    consumerVerificationRules: consumerReq.requirements,
                  }
                : {}),
            },
          }
        : {}),
    }
  } catch (error) {
    if (error instanceof Error && error.message === capacityFull)
      return { next: 'wait' as const, reason: capacityFull }
    throw error
  }
}
