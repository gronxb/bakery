import { CandidateInvalidError, type candidates as createCandidates } from './candidates.ts'
import type { PredecessorShaFailure } from './landing.ts'
import type { fleetSlots as createFleetSlots } from './fleet.ts'
import { advance, boundRead, completeDelivery } from './lifecycle.ts'
import {
  buildPullToolPreflight,
  checkScopeCompanions,
  isDirectFleet,
  issueTrack,
  requiredConsumersFor,
  verificationSlices,
} from './triage.ts'
import { capacityFull, team, type Member } from './team.ts'
import {
  classifyCompareLineage,
  diagnosePolicySourceDrift,
  effectiveRepairMode,
  isExcludedPull,
  isProtectedPullBranch,
  repoPolicy,
  type RepairAfterShaLineage,
  type RepairMode,
  type RepoPolicy,
} from './repoPolicy.ts'
import {
  approval,
  diagnoseTrainExecutor,
  planTrains,
  readTrainAuthority,
  repairAudit,
  sameDualControlHostOrDevice,
  WRITER_HEARTBEAT_STALE_MS,
  type ObservedWriterHeartbeat,
  type TrainExecutorDiagnosis,
  type WriterLiveness,
} from './train.ts'
import {
  activeTrainRun,
  activeTrainRuns,
  evaluateTrainDirectTurn,
  inspectLocalGhTrainWriter,
  isOfficialTrainMergedSha,
  isOwnLandedTrainTip,
  landedRiderHeadSet,
  listLandedTrainRiders,
  localGhTrainWriter,
  stepTrain,
  type LandedTrainRider,
  type LocalGhWriterReport,
  type StepTrainResult,
  type TrainDirectTurnState,
  type TrainRun,
} from './trainWriter.ts'
import {
  collectPullImplementerProvenance,
  evaluateBakeryPullAuthority,
  listPullVerdicts,
  readEffectiveTrainAuthority,
  readEnrolledSlotsReadOnly,
  recordPullVerdict,
  resolveAutomatedPullProvenanceMap,
  summarizeIndependentSlotAuthority,
  verifyAutomatedPullProvenance,
  type PullVerdictInput,
} from './pullAuthority.ts'
import {
  inspectInstallationPermissions,
  installationReviewerAttestor,
  installationSupportsTrainExecution,
  installationTrainWriter,
  type InstallationPermissionsReport,
  type ReviewerAttestationLabel,
} from './installation.ts'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { moveStage, type StageIO } from './stage.ts'
import { auth, api, createLabel, patchStatus, removeStage } from './auth.ts'
import { GitHubRateLimitError, GitHubTransientError, repository, publicGet } from './github.ts'
import type { Ticket } from './src/issues.ts'
import { overlayFromLiveState, type LiveIssueOverlay } from './src/issues.ts'
import { row } from './src/mobileData.ts'
import {
  inheritedFailureSchema,
  inspections,
  isWriteInspectionMode,
  MAX_PULL_RENEWALS,
  pullEvidenceMatches,
  pullEvidenceSnapshot,
  type InheritedFailureAttestation,
  type Inspection,
  type InspectionMode,
  type PullEvidenceSnapshot,
} from './inspection.ts'
import {
  readLocalOrchestratorConsumerHeartbeat,
  recordObservedAuthorityEvents,
  recordWakeEvent,
  WAKE_CONSUMER_STALE_MS,
  WAKE_EVENT_KINDS,
  type ExternalOrchestratorState,
  type ObservedOrchestratorConsumer,
} from './telemetry.ts'
import { frame } from './swarm.ts'
import { runtimeStatus, type RuntimeInfo } from './runtime.ts'
import { WORKER_FEATURES } from './worker.ts'
import { database } from './engine.ts'
import { dataDir } from './paths.ts'
import {
  applyLandedWriteLockSeparation,
  classifyLeaseLiveness,
  diagnoseInvalidClaim,
  effectiveLinksForUniqueDirectRepair,
  plan,
  reservations,
  pullLinks,
  describePullOverlaps,
  validClaim,
  matchesTask,
  normalizeEditPaths,
  pathMatches,
  pathWithinScope,
  progressReportSchema,
  type Claim,
  type DirectRepairIdlePullOverlapBypass,
  type LandedWriteLockContext,
  type LeaseLiveness,
  type LeaseProgress,
  type Links,
  type ProgressInput,
  type PullOverlapDetail,
  type ReservationConflictReason,
} from './queue.ts'
import {
  PR_EDIT_MAX_COMPARE_FILES,
  assessPullEditPath,
  branchTip,
  checks,
  mainChecks,
  mainPushQueue,
  overview,
  gate,
  openPullLinks,
  resolveStaleBaseCompare,
  verifyDirectRepairAfterShaLineage,
  type MainPushQueueStatus,
  type PullEditPath,
  type StaleBaseCompareResolution,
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

function hasLocalDirectFleet(db: DatabaseSync, repo: string, directLanding: boolean): boolean {
  if (directLanding) return true
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name),
  )
  if (
    tables.has('fleet_slots') &&
    Boolean(db.prepare('SELECT 1 FROM fleet_slots WHERE repo=? AND revoked=0 LIMIT 1').get(repo))
  )
    return true
  if (
    tables.has('candidate_batches') &&
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM candidate_batches WHERE repo=? AND json_extract(payload,'$.state') IN ('checking','publishing') LIMIT 1",
        )
        .get(repo),
    )
  )
    return true
  if (
    tables.has('candidates') &&
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM candidates WHERE repo=? AND json_extract(payload,'$.state') NOT IN ('withdrawn','complete') LIMIT 1",
        )
        .get(repo),
    )
  )
    return true
  return false
}

async function findOpenRepairPull(
  get: (path: string) => Promise<any>,
  root: string,
  excludeNumber?: number,
): Promise<{ number: number } | undefined> {
  for (let page = 1; page <= 5; page++) {
    const batch = (await get(root + '/pulls?state=open&per_page=100&page=' + page)) as {
      number: number
      labels?: { name: string }[]
    }[]
    if (!Array.isArray(batch)) throw Error('Malformed open pull requests response.')
    const match = batch.find(
      (p) => p.number !== excludeNumber && isRepairLabels((p.labels ?? []).map((l) => l.name)),
    )
    if (match) return { number: match.number }
    if (batch.length < 100) return undefined
  }
  throw Error('Incomplete open pull request list while verifying repair exclusivity.')
}

export function extractClosingIssueNumbers(body: string | null | undefined, repo: string): number[] {
  if (!body) return []
  const targetRepo = repo.toLowerCase()
  const out = new Set<number>()
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:([a-z0-9_.-]+\/[a-z0-9_.-]+))?#([1-9][0-9]*)\b/gi
  for (const m of body.matchAll(re)) {
    const refRepo = m[1]?.toLowerCase()
    if (refRepo && refRepo !== targetRepo) continue
    out.add(Number(m[2]))
  }
  return [...out]
}

export function isEligibleRepairIssue(
  issue: Pick<Ticket, 'labels' | 'scope'>,
  failingSha: string,
  _mode: RepairMode,
): boolean {
  if (!isRepairLabels(issue.labels) || !issue.scope?.paths.length) return false
  const contract = issue.scope.repair
  // Both isolated PR repair and direct repair require an explicit repair contract pinned to the exact failing SHA.
  return Boolean(
    contract &&
      contract.failingSha.toLowerCase() === failingSha.toLowerCase() &&
      contract.repro?.trim() &&
      contract.verify?.trim(),
  )
}

export type AttestPullKind = 'approve' | 'repair_audit' | 'repair_audit_and_approve'

export type PullAttestationEvaluation = {
  eligible: boolean
  labelsToApply: ReviewerAttestationLabel[]
  blockingReasons: string[]
  checksVerified: boolean
  independenceVerified: boolean
  reviewerSlot: string
  botLogin?: string
}

const slotStem = (id: string) => id.trim().toLowerCase().split('@', 1)[0]

// Pure, fail-closed evaluation connecting an independent subagent's completed review/audit evidence
// to a separate authorized GitHub App/bot identity without self-approval, same-device review, or forgery.
export function evaluatePullAttestation(input: {
  kind: AttestPullKind
  pr: {
    number: number
    state?: string
    draft: boolean
    head: string
    base: string
    target: string
    author?: string
    labels: readonly string[]
    mergeable?: string
    review?: string
    train?: { fast: string; scope: string; previousFailure: unknown }
  }
  expected: { head: string; base: string; target: string }
  main: { branch: string; sha: string; state: string }
  policy: Partial<Pick<RepoPolicy, 'excludePullLabels' | 'trainAuthorizedActors' | 'repairAuditors'>>
  reviewerSlot: string
  reviewerEnrolledOrRegistered?: boolean
  reviewerDevice?: string
  hasRecordedEvidence: boolean
  authorIdentities: readonly string[]
  authorDevices: readonly string[]
  reviewerApp: InstallationPermissionsReport
  writerBotLogin?: string
}): PullAttestationEvaluation {
  const blockingReasons: string[] = []
  const labelsToApply: ReviewerAttestationLabel[] = []
  if (input.kind === 'repair_audit' || input.kind === 'repair_audit_and_approve') {
    labelsToApply.push('queue: repair')
  }
  if (input.kind === 'approve' || input.kind === 'repair_audit_and_approve') {
    labelsToApply.push('queue: approved')
  }

  const { pr, expected, main, policy, reviewerApp } = input
  if (pr.state && pr.state !== 'open') blockingReasons.push('pr_not_open')
  if (pr.draft) blockingReasons.push('pr_is_draft')
  if (isExcludedPull(pr.labels, policy)) blockingReasons.push('pr_excluded_by_label')
  if (pr.mergeable !== 'MERGEABLE') {
    blockingReasons.push(pr.mergeable === 'CONFLICTING' ? 'pr_has_merge_conflicts' : 'pr_mergeability_unverified')
  }
  if (pr.review?.toUpperCase() === 'CHANGES_REQUESTED') {
    blockingReasons.push('pr_has_changes_requested')
  }
  if (pr.head.toLowerCase() !== expected.head.toLowerCase()) blockingReasons.push('pr_head_mismatch')
  if (pr.base.toLowerCase() !== expected.base.toLowerCase()) blockingReasons.push('pr_base_mismatch')
  if (pr.target !== expected.target) blockingReasons.push('pr_target_mismatch')

  const mainFailing = main.state === 'failed' || main.state === 'cancelled'
  const isRepairPr = isRepairLabels(pr.labels)
  const needsRepairAudit = labelsToApply.includes('queue: repair')
  const fastPassed = pr.train?.fast === 'passed' && !pr.train.previousFailure
  const fullCiPassed = fastPassed && pr.train?.scope === 'full'
  let checksVerified = fastPassed
  if (needsRepairAudit || (mainFailing && isRepairPr)) {
    if (!isRepairPr) blockingReasons.push('pr_missing_repair_label')
    if (pr.target !== main.branch) blockingReasons.push('repair_pr_wrong_target_branch')
    if (pr.base.toLowerCase() !== main.sha.toLowerCase()) blockingReasons.push('repair_pr_stale_base')
    checksVerified = fullCiPassed
    if (!fullCiPassed) blockingReasons.push('repair_full_ci_required')
  } else if (!fastPassed) {
    blockingReasons.push('pr_checks_not_passed')
  }

  if (!input.hasRecordedEvidence) blockingReasons.push('missing_recorded_independent_verification_evidence')
  if (input.reviewerEnrolledOrRegistered === false) {
    blockingReasons.push('reviewer_slot_not_enrolled_or_registered')
  }

  const reviewerNorm = input.reviewerSlot.trim().toLowerCase()
  const reviewerStem = slotStem(input.reviewerSlot)
  const authorSet = new Set(input.authorIdentities.map((a) => a.trim().toLowerCase()).filter(Boolean))
  const authorStems = new Set(input.authorIdentities.map((a) => slotStem(a)).filter(Boolean))
  const authorDeviceSet = new Set(input.authorDevices.map((d) => d.trim().toLowerCase()).filter(Boolean))
  const reviewerDeviceNorm = input.reviewerDevice?.trim().toLowerCase()
  if (authorDeviceSet.size > 0 && !reviewerDeviceNorm) {
    blockingReasons.push('reviewer_device_unverifiable_for_independence')
  }
  const sameAuthorOrSlot =
    !reviewerNorm ||
    authorSet.has(reviewerNorm) ||
    (Boolean(reviewerStem) && authorStems.has(reviewerStem)) ||
    (Boolean(reviewerDeviceNorm) && authorDeviceSet.has(reviewerDeviceNorm))
  if (sameAuthorOrSlot) blockingReasons.push('reviewer_matches_author_slot_or_device')

  if (!reviewerApp.configured) {
    blockingReasons.push('reviewer_app_not_configured')
  } else if (!reviewerApp.verified || !reviewerApp.repoMatch) {
    blockingReasons.push(reviewerApp.error ?? 'reviewer_app_unverified')
  } else if (reviewerApp.suspended) {
    blockingReasons.push('reviewer_app_suspended')
  } else {
    if (!reviewerApp.botLogin) blockingReasons.push('reviewer_app_bot_login_unknown')
    if (reviewerApp.missingForReviewerAttestation.length) {
      for (const perm of reviewerApp.missingForReviewerAttestation) {
        blockingReasons.push('reviewer_app_missing_permission:' + perm)
      }
    }
    if (labelsToApply.includes('queue: approved') && !reviewerApp.capabilities.independentReview) {
      blockingReasons.push('reviewer_app_not_opted_in_for_independentReview')
    }
    if (labelsToApply.includes('queue: repair') && !reviewerApp.capabilities.repairAudit) {
      blockingReasons.push('reviewer_app_not_opted_in_for_repairAudit')
    }
    const botLc = reviewerApp.botLogin?.toLowerCase()
    const prAuthorLc = pr.author?.trim().toLowerCase()
    if (botLc && prAuthorLc && botLc === prAuthorLc) {
      blockingReasons.push('reviewer_app_matches_pr_author')
    }
    const writerBotLc = input.writerBotLogin?.trim().toLowerCase()
    if (botLc && writerBotLc && botLc === writerBotLc) {
      blockingReasons.push('reviewer_app_same_as_writer_app')
    }
    const authorizedActors = new Set(
      (policy.trainAuthorizedActors ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean),
    )
    const repairAuditors = new Set(
      (policy.repairAuditors ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean),
    )
    const effectiveAuditors = repairAuditors.size ? repairAuditors : authorizedActors
    if (labelsToApply.includes('queue: approved') && (!botLc || !authorizedActors.has(botLc))) {
      blockingReasons.push('reviewer_app_not_in_trainAuthorizedActors')
    }
    if (labelsToApply.includes('queue: repair') && (!botLc || !effectiveAuditors.has(botLc))) {
      blockingReasons.push('reviewer_app_not_in_repairAuditors')
    }
  }

  const independenceVerified =
    !sameAuthorOrSlot &&
    input.reviewerEnrolledOrRegistered !== false &&
    !(authorDeviceSet.size > 0 && !reviewerDeviceNorm) &&
    !blockingReasons.includes('reviewer_app_matches_pr_author') &&
    !blockingReasons.includes('reviewer_app_same_as_writer_app') &&
    input.hasRecordedEvidence
  return {
    eligible: blockingReasons.length === 0,
    labelsToApply,
    blockingReasons,
    checksVerified,
    independenceVerified,
    reviewerSlot: input.reviewerSlot,
    ...(reviewerApp.botLogin ? { botLogin: reviewerApp.botLogin } : {}),
  }
}

type Args = {
  repo: string
  issueDigest?: string
  revalidate?: boolean
  repair?: boolean
  repairOnly?: boolean
  repairBase?: string
  delivery?: RepairMode
  gate?: string
  gates?: string[]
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
  mode?: 'cache' | 'live' | 'auto' | 'build_only' | 'inspect' | 'edit' | 'replace_from_main'
  dispatchedAt?: number
  capability?: string
  number?: number
  maxActive?: number | null
  limit?: number
  owner?: string
  author?: string
  paths?: string[]
  newHead?: string
  scope?: Ticket['scope']
  requestId?: string
  revision?: string
  fence?: string
  apply?: boolean
  stopped?: boolean
  head?: string
  base?: string
  outcome?: 'inspected' | 'updated' | 'blocked' | 'released'
  evidence?: string
  timings?: Record<string, number>
  permitWaitMs?: number
  cache?: { status: 'hit' | 'miss' | 'partial' | 'unknown'; isolatedOutput?: boolean }
  failure?: import('./candidates.ts').FailureDiagnostic
  verifiedConsumers?: string[]
  reverifyOnDescendant?: boolean
  progress?: ProgressInput
  inheritedFailure?: InheritedFailureAttestation
  watch?: boolean
  writerInstanceId?: string
  pauseObserved?: boolean
  callCancelled?: boolean
  orchestratorState?: ExternalOrchestratorState
  afterEventId?: number
  consumerId?: string
  attestKind?: AttestPullKind
  target?: string
  reviewerSlot?: string
  summary?: string
  verifiedFiles?: string[]
  checksObserved?: string[]
  failingSha?: string
  rootCauseVerified?: boolean
  scopeBounded?: boolean
  fullCiVerified?: boolean
}
let db: DatabaseSync
// Strictly in-flight coalescing (deleted immediately on settle, never cached) to avoid parallel
// worker/dashboard calls firing duplicate GraphQL queries and tripping GitHub secondary rate limits.
const inFlightOverviews = new Map<string, Promise<Awaited<ReturnType<typeof overview>>>>()
const writerProbeCache = new Map<
  string,
  {
    at: number
    appReport?: InstallationPermissionsReport
    localGhReport?: LocalGhWriterReport
  }
>()
const WRITER_PROBE_CACHE_MS = 5 * 60_000
function coordinator(repo: string, account: string) {
  if (!configuredFor(repo, account)) return null
  if (!db) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    db = new DatabaseSync(join(dataDir, 'coordination.sqlite'))
    db.exec('PRAGMA busy_timeout=15000')
    db.exec('PRAGMA journal_mode=WAL')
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

type InheritedFailureProjection = InheritedFailureAttestation & {
  advisoryOnly: true
  status: 'waiting_for_main_recovery' | 'ready_to_reverify_after_main_recovery'
  additionalNonInheritedFailures: string[]
  doNotDuplicateFixOnPull: boolean
  nextAdvisory: string
}

const isHardCheckFailureResult = (result: string) =>
  !['pending', 'cancelled', 'success', 'neutral', 'skipped'].includes(result.toLowerCase())

function projectInheritedFailure(input: {
  attestation: InheritedFailureAttestation | undefined
  stale: boolean
  targetBranch: string
  defaultBranch: string
  mainSha: string
  mainState: string
  mainProblems: readonly { name: string; result: string }[]
  prFailedChecks: readonly string[]
  deferredPolicyCheckName?: string
  deferred?: boolean
  conflicting?: boolean
  review?: string
}): InheritedFailureProjection | undefined {
  const { attestation: inf, stale, targetBranch, defaultBranch, mainSha, mainState, mainProblems, prFailedChecks } = input
  if (!inf || stale || !targetBranch || !defaultBranch || targetBranch !== defaultBranch) return undefined
  const checkFailingOnPr = prFailedChecks.some((c) => c.toLowerCase() === inf.checkName.toLowerCase())
  if (!checkFailingOnPr) return undefined
  const mainFailing = mainState === 'failed' || mainState === 'cancelled'
  const mainMatchesFailing = mainSha.toLowerCase() === inf.failingMainSha.toLowerCase() && mainFailing
  const checkFailingOnMain = mainProblems.some(
    (prob) => prob.name.toLowerCase() === inf.checkName.toLowerCase() && isHardCheckFailureResult(prob.result),
  )
  const mainRecovered = mainSha.toLowerCase() !== inf.failingMainSha.toLowerCase() && mainState === 'passed'
  if (!(mainMatchesFailing && checkFailingOnMain) && !mainRecovered) return undefined
  const status = mainMatchesFailing
    ? ('waiting_for_main_recovery' as const)
    : ('ready_to_reverify_after_main_recovery' as const)
  const policyCheckLc = input.deferredPolicyCheckName?.toLowerCase()
  const additionalNonInheritedFailures = prFailedChecks.filter((c) => {
    const lc = c.toLowerCase()
    if (lc === inf.checkName.toLowerCase()) return false
    if (input.deferred && policyCheckLc && lc === policyCheckLc) return false
    return true
  })
  const reviewBlocked = input.review?.toUpperCase() === 'CHANGES_REQUESTED'
  const doNotDuplicateFixOnPull =
    status === 'waiting_for_main_recovery' &&
    additionalNonInheritedFailures.length === 0 &&
    !input.conflicting &&
    !reviewBlocked
  const nextAdvisory =
    status === 'waiting_for_main_recovery'
      ? doNotDuplicateFixOnPull
        ? 'Advisory only (does not relax checks or approval): verified inherited failure from failing ' +
          defaultBranch +
          ' ' +
          inf.failingMainSha.slice(0, 7) +
          '; wait for main recovery and re-verify on the updated target branch instead of duplicating the repair on this PR.'
        : 'Advisory only (does not relax checks or approval): ' +
          inf.checkName +
          ' is inherited from failing ' +
          defaultBranch +
          ' ' +
          inf.failingMainSha.slice(0, 7) +
          (additionalNonInheritedFailures.length
            ? ', but this PR also has non-inherited failure(s): ' + additionalNonInheritedFailures.join(', ') + '.'
            : ', but this PR still has its own merge conflict or requested review changes to address.')
      : 'Advisory only (does not relax checks or approval): ' +
        defaultBranch +
        ' recovered at ' +
        mainSha.slice(0, 7) +
        '; re-verify this PR against the recovered target branch.'
  return {
    ...inf,
    advisoryOnly: true,
    status,
    additionalNonInheritedFailures,
    doNotDuplicateFixOnPull,
    nextAdvisory,
  }
}

export async function coordinate(action: string, args: Args, slot?: string): Promise<unknown> {
  const repo = args.repo.toLowerCase()
  repository(repo)
  const statusInfo = await auth('status', repo)
  const { id, readOnly } = statusInfo
  const directLanding = Boolean(statusInfo.directLanding)
  const trainExecutionAuth = Boolean(statusInfo.trainExecution)
  const canEditPull = !readOnly || directLanding
  const directAction =
    ['candidate_submit', 'submit'].includes(action) ||
    (action === 'claim_pull' && isWriteInspectionMode(args.mode)) ||
    (action === 'finish_pull' && args.outcome === 'updated')
  const policy = repoPolicy(repo)
  const localGhTrainAuthorized =
    policy.trainExecution === true &&
    policy.trainWriterAuth === 'local_gh' &&
    process.env.BAKERY_WRITER_REPO?.toLowerCase() === repo
  const integrateAuthorized = !readOnly || directLanding || trainExecutionAuth || localGhTrainAuthorized
  if (
    readOnly &&
    ((args.apply && action !== 'attest_pull') ||
      ['start', 'verify_main'].includes(action) ||
      (action === 'integrate' && !integrateAuthorized) ||
      (directAction && !directLanding))
  )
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
  if (action === 'preflight') {
    let fleetCfg
    if (process.env.BAKERY_FLEET_FILE) {
      try {
        const { fleetConfig } = await import('./landing.ts')
        fleetCfg = fleetConfig(repo)
      } catch {
        // Ignore unrelated fleet file.
      }
    }
    const effectivePolicy = repoPolicy(repo, fleetCfg)
    const policySourceDrift = diagnosePolicySourceDrift(repo, {
      ...(fleetCfg ? { fleetOverride: fleetCfg } : {}),
    })
    const localConf = coordinator(repo, id)
    const { readLocalWriterHeartbeat } = await import('./fleet.ts')
    const writerHeartbeat = readLocalWriterHeartbeat(repo, { db: localConf ? db : null })
    const writerConfiguredHere =
      Boolean(fleetCfg) || process.env.BAKERY_WRITER_REPO?.toLowerCase() === repo
    const trainWriterAuth = effectivePolicy.trainWriterAuth ?? 'installation'
    const expectedGhAccount =
      effectivePolicy.trainWriterAccount ?? process.env.BAKERY_TRAIN_WRITER_ACCOUNT?.trim() ?? undefined
    const [repoMeta, snapshot, writerApp, reviewerApp, localGhWriter] = await Promise.all([
      get(root).catch(() => null),
      id ? overview(get, repo, repository(repo, id), { policy: effectivePolicy }).catch(() => null) : Promise.resolve(null),
      inspectInstallationPermissions(process.env.BAKERY_INSTALLATION_FILE, repo),
      inspectInstallationPermissions(process.env.BAKERY_REVIEWER_INSTALLATION_FILE, repo),
      trainWriterAuth === 'local_gh' || writerConfiguredHere
        ? inspectLocalGhTrainWriter(repo, { expectedAccount: expectedGhAccount })
        : Promise.resolve(null),
    ])
    const allowedMergeMethods: ('merge' | 'squash' | 'rebase')[] = []
    if (repoMeta) {
      if (repoMeta.allow_merge_commit === true) allowedMergeMethods.push('merge')
      if (repoMeta.allow_squash_merge === true) allowedMergeMethods.push('squash')
      if (repoMeta.allow_rebase_merge === true) allowedMergeMethods.push('rebase')
    } else if (localGhWriter?.verified && localGhWriter.allowedMergeMethods.length) {
      allowedMergeMethods.push(...localGhWriter.allowedMergeMethods)
    }
    const repoMetaVerified = Boolean(repoMeta) || Boolean(localGhWriter?.verified && allowedMergeMethods.length > 0)
    const snapshotVerified = Boolean(snapshot && !snapshot.truncated)
    const openRepairRawPulls = (snapshot?.pulls ?? []).filter((p) => isRepairLabels(p.labels))
    const enrolledSlots = readEnrolledSlotsReadOnly(localConf ? db : null, repo, fleetCfg)
    const trainApprovalMode = effectivePolicy.trainApprovalMode ?? 'github_labels'
    const independentReviewAuthority =
      trainApprovalMode === 'independent_subagent'
        ? summarizeIndependentSlotAuthority(
            localConf ? db : null,
            repo,
            effectivePolicy,
            enrolledSlots,
            openRepairRawPulls,
          )
        : undefined
    const bakeryAuthForPreflight =
      trainApprovalMode === 'independent_subagent' && localConf && snapshotVerified
        ? evaluateBakeryPullAuthority(db, repo, openRepairRawPulls, effectivePolicy, enrolledSlots)
        : { approvals: [], repairAudits: [] }
    const openRepairPulls = openRepairRawPulls.map((p) => {
      const verifiedAppr = approval(p, bakeryAuthForPreflight.approvals)
      const verifiedAudit = repairAudit(p, bakeryAuthForPreflight.repairAudits)
      const dualConflict = Boolean(
        verifiedAppr && verifiedAudit && sameDualControlHostOrDevice(verifiedAppr, verifiedAudit),
      )
      const hasBakeryApproval = Boolean(verifiedAppr && !dualConflict)
      const hasBakeryRepairAudit = Boolean(verifiedAudit && !dualConflict)
      return {
        number: p.number,
        head: p.head,
        base: p.base,
        ...(p.author ? { author: p.author } : {}),
        fullCiPassed: Boolean(p.train?.fast === 'passed' && !p.train.previousFailure && p.train.scope === 'full'),
        hasAuditRepairLabel: p.labels.includes('queue: repair'),
        ...(trainApprovalMode === 'independent_subagent'
          ? {
              hasBakeryApproval,
              hasBakeryRepairAudit,
              ...(dualConflict ? { dualControlConflict: true } : {}),
            }
          : {}),
      }
    })
    const trainExecutor = diagnoseTrainExecutor({
      policy: effectivePolicy,
      writerConfiguredHere,
      writerHeartbeat,
      installationTrainEnabled: writerApp.capabilities.trainExecution,
      localGhTrainVerified: localGhWriter?.capabilities.trainExecution ?? false,
      ...(allowedMergeMethods.length ? { allowedMergeMethods } : {}),
      repairPullAuthors: openRepairPulls,
      ...(independentReviewAuthority ? { independentSlotAuthority: independentReviewAuthority } : {}),
    })
    const configuredMergeMethod = effectivePolicy.trainMergeMethod ?? 'merge'
    const mergeMethodAllowed =
      repoMetaVerified && allowedMergeMethods.includes(configuredMergeMethod)
    const directRepairAfterShaLineage = snapshotVerified
      ? await verifyDirectRepairAfterShaLineage(get, root, effectivePolicy, snapshot?.main.sha)
      : effectivePolicy.repairMode !== 'pull_request' && effectivePolicy.directRepairAfterSha
        ? ('unknown' as const)
        : undefined
    const effectiveRepairForCurrentMain = effectiveRepairMode(effectivePolicy, directLanding, {
      failingSha: snapshotVerified ? snapshot?.main.sha : undefined,
      hasOpenRepairPull: openRepairPulls.length > 0,
      directRepairAfterShaLineage,
    })
    const blockingGaps: string[] = [...trainExecutor.missingPrerequisites]
    if (policySourceDrift.hasDrift) {
      for (const key of policySourceDrift.driftedKeys) {
        const code = `policy_source_drift:${key}`
        if (!blockingGaps.includes(code)) blockingGaps.push(code)
      }
    }
    if (policySourceDrift.fleetParseError) {
      blockingGaps.push('fleet_policy_file_unreadable')
    }
    if (!repoMetaVerified) blockingGaps.push('github_repo_metadata_unverifiable')
    if (!snapshotVerified) blockingGaps.push('github_board_snapshot_unverifiable')
    if (
      writerApp.botLogin &&
      reviewerApp.botLogin &&
      writerApp.botLogin.toLowerCase() === reviewerApp.botLogin.toLowerCase()
    ) {
      blockingGaps.push('reviewer_app_same_as_writer_app')
    }
    if (trainWriterAuth === 'installation' && writerApp.verified && writerApp.missingForTrainExecution.length) {
      for (const p of writerApp.missingForTrainExecution) {
        const code = `writer_app_missing_permission:${p}`
        if (!blockingGaps.includes(code)) blockingGaps.push(code)
      }
    }
    if (trainWriterAuth === 'local_gh' && localGhWriter && !localGhWriter.capabilities.trainExecution) {
      for (const p of localGhWriter.missingPermissions) {
        const code = `local_gh_writer:${p}`
        if (!blockingGaps.includes(code)) blockingGaps.push(code)
      }
    }
    const reviewerDistinctFromWriterApp =
      !writerApp.botLogin ||
      !reviewerApp.botLogin ||
      writerApp.botLogin.toLowerCase() !== reviewerApp.botLogin.toLowerCase()
    const reviewerBotAuthorized = Boolean(
      snapshotVerified &&
        reviewerDistinctFromWriterApp &&
        reviewerApp.capabilities.independentReview &&
        reviewerApp.botLogin &&
        (effectivePolicy.trainAuthorizedActors ?? []).some(
          (a) => a.trim().toLowerCase() === reviewerApp.botLogin!.toLowerCase(),
        ) &&
        openRepairPulls.every(
          (p) => !p.author || p.author.trim().toLowerCase() !== reviewerApp.botLogin!.toLowerCase(),
        ),
    )
    const policySourcesAligned = !policySourceDrift.hasDrift && !policySourceDrift.fleetParseError
    const readyForAutoTrain = Boolean(
      policySourcesAligned &&
        repoMetaVerified &&
        snapshotVerified &&
        trainExecutor.active &&
        mergeMethodAllowed &&
        trainExecutor.hasEligibleNonAuthorApprover !== false &&
        trainExecutor.hasEligibleNonAuthorRepairAuditor !== false,
    )
    const readyForIndependentSubagentAttestation =
      policySourcesAligned &&
      (trainApprovalMode === 'independent_subagent'
        ? Boolean(
            snapshotVerified &&
              independentReviewAuthority?.hasEligibleReviewerSlot &&
              independentReviewAuthority?.hasEligibleRepairAuditorSlot &&
              independentReviewAuthority?.hasDistinctReviewerAndAuditorPair,
          )
        : reviewerBotAuthorized)
    const directRepairLineageValidForFuture =
      !effectivePolicy.directRepairAfterSha ||
      (snapshotVerified &&
        (directRepairAfterShaLineage === 'same' || directRepairAfterShaLineage === 'descendant'))
    if (
      effectivePolicy.repairMode !== 'pull_request' &&
      effectivePolicy.directRepairAfterSha &&
      snapshotVerified &&
      !directRepairLineageValidForFuture &&
      directRepairAfterShaLineage
    ) {
      blockingGaps.push(`direct_repair_after_sha_lineage:${directRepairAfterShaLineage}`)
    }
    const readyForFutureDirectRepair = Boolean(
      policySourcesAligned &&
        (directLanding ||
          writerApp.capabilities.directLanding ||
          (writerHeartbeat.liveness === 'live' && writerHeartbeat.heartbeat?.directLanding)) &&
        effectivePolicy.repairMode === 'direct' &&
        directRepairLineageValidForFuture,
    )
    const nextSteps: string[] = []
    if (policySourceDrift.fleetParseError) {
      nextSteps.push(
        'Fleet policy file for this repository failed JSON or schema validation; fix the fleet configuration before enabling automated coordination.',
      )
    }
    if (policySourceDrift.hasDrift) {
      nextSteps.push(
        `Policy source drift detected between per-repo policy file and fleet config on key(s): ${policySourceDrift.driftedKeys.join(', ')}. Fleet config overrides per-repo policy in host/worker/integrate paths while standalone stdio readers without BAKERY_FLEET_FILE see per-repo policy. Align both files or remove duplicated policy keys from fleet config so per-repo policy is the single source of truth.`,
      )
    }
    if (!effectivePolicy.trainExecution) {
      nextSteps.push('Keep PR write authority separate from independent non-author approval; opt in with trainExecution: true only after verifying prerequisites.')
    }
    if (trainWriterAuth === 'installation' && writerApp.missingForTrainExecution.length) {
      nextSteps.push(
        `Writer GitHub App lacks ${writerApp.missingForTrainExecution.join(', ')}. Either update App permissions & accept on installation, OR set trainWriterAuth: "local_gh" in per-repo policy to use the single coordinator host's authenticated gh account without expanding App permissions.`,
      )
    }
    if (trainWriterAuth === 'local_gh' && localGhWriter && !localGhWriter.capabilities.trainExecution) {
      nextSteps.push(
        `Verify local gh authentication and repository push/PR write access on the single integrate writer (${localGhWriter.missingPermissions.join(', ')}). Never switch accounts implicitly.`,
      )
    }
    if (
      trainExecutor.hasEligibleNonAuthorApprover === false ||
      trainExecutor.hasEligibleNonAuthorRepairAuditor === false
    ) {
      nextSteps.push(
        trainApprovalMode === 'independent_subagent'
          ? 'Configure designated independent repair auditor slot(s) via repairAuditorSlots (or enroll an audit role) and ensure at least two distinct active enrolled non-implementer slots exist for bakery_pull_verdict(kind="repair_audit") and bakery_pull_verdict(kind="approve"). Never self-approve or spoof GitHub labels.'
          : 'Configure an authorized GitHub identity distinct from PR authors in trainAuthorizedActors / repairAuditors (either a separate human/service account or an optional separate Reviewer GitHub App via BAKERY_REVIEWER_INSTALLATION_FILE + bakery_attest_pull), OR opt into trainApprovalMode: "independent_subagent" with repairAuditorSlots for Bakery-verified independent subagent verdicts. Never self-approve.',
      )
    }
    if (openRepairPulls.length && effectivePolicy.repairMode === 'direct') {
      nextSteps.push(
        `Open repair PR(s) (${openRepairPulls.map((p) => '#' + p.number).join(', ')}) are preserved under PR audit/approval; direct repair applies only to future strict-descendant failing SHAs (set directRepairAfterSha to pin the transition explicitly).`,
      )
    }
    if (
      effectivePolicy.repairMode !== 'pull_request' &&
      effectivePolicy.directRepairAfterSha &&
      (directRepairAfterShaLineage === 'ancestor' ||
        directRepairAfterShaLineage === 'diverged' ||
        directRepairAfterShaLineage === 'unknown')
    ) {
      nextSteps.push(
        `directRepairAfterSha (${effectivePolicy.directRepairAfterSha.slice(0, 7)}) lineage is "${directRepairAfterShaLineage}" relative to current ${effectivePolicy.branch ?? snapshot?.branch ?? 'main'}${snapshot?.main.sha ? ' ' + snapshot.main.sha.slice(0, 7) : ''}; failing-main repairs stay fail-closed on isolated PR mode until the target branch advances to a verified strict descendant.`,
      )
    }
    return {
      repo,
      policy: {
        branch: effectivePolicy.branch ?? snapshot?.branch ?? 'main',
        trainPolicy: Boolean(effectivePolicy.trainPolicy),
        trainExecution: Boolean(effectivePolicy.trainExecution),
        trainApprovalMode,
        ...(effectivePolicy.trainReviewerSlots?.length ? { trainReviewerSlots: effectivePolicy.trainReviewerSlots } : {}),
        ...(effectivePolicy.repairAuditorSlots?.length ? { repairAuditorSlots: effectivePolicy.repairAuditorSlots } : {}),
        trainWriterAuth,
        ...(effectivePolicy.trainWriterAccount ? { trainWriterAccount: effectivePolicy.trainWriterAccount } : {}),
        trainMergeMethod: configuredMergeMethod,
        allowedMergeMethods,
        mergeMethodAllowed,
        repairMode: effectivePolicy.repairMode ?? null,
        ...(effectivePolicy.directRepairAfterSha ? { directRepairAfterSha: effectivePolicy.directRepairAfterSha } : {}),
        ...(directRepairAfterShaLineage ? { directRepairAfterShaLineage } : {}),
        effectiveRepairModeForCurrentMain: effectiveRepairForCurrentMain,
      },
      writerApp,
      ...(localGhWriter ? { localGhWriter } : {}),
      reviewerApp,
      writer: writerHeartbeat,
      authority: {
        trainApprovalMode,
        configuredAuthorizedActorsCount: trainExecutor.configuredAuthorizedActorsCount,
        configuredRepairAuditorsCount: trainExecutor.configuredRepairAuditorsCount,
        hasEligibleNonAuthorApprover: trainExecutor.hasEligibleNonAuthorApprover,
        hasEligibleNonAuthorRepairAuditor: trainExecutor.hasEligibleNonAuthorRepairAuditor,
        ...(independentReviewAuthority ? { independentReviewAuthority } : {}),
        openRepairPulls,
      },
      trainExecutor,
      policySourceDrift,
      readyForAutoTrain,
      readyForIndependentSubagentAttestation,
      readyForFutureDirectRepair,
      blockingGaps,
      nextSteps,
      runtime: runtimeStatus(),
    }
  }
  if (action === 'attest_pull') {
    const localConf = coordinator(repo, id)
    if (!localConf || !id || !(await designated(repo, get, coordinatorLabel())))
      throw Error('Use the designated BAKERY_COORDINATOR and sign in to attest a pull request.')
    const number = args.number
    const head = args.head?.trim()
    const base = args.base?.trim()
    const target = args.target?.trim()
    const reviewerSlot = (args.reviewerSlot ?? slot ?? process.env.BAKERY_AGENT)?.trim()
    const attestKind: AttestPullKind = args.attestKind ?? 'approve'
    if (!number || !head || !base || !target || !reviewerSlot || !args.evidence?.trim()) {
      throw Error('attest_pull requires number, head, base, target, reviewerSlot, and evidence.')
    }
    let fleetCfg
    if (process.env.BAKERY_FLEET_FILE) {
      try {
        const { fleetConfig } = await import('./landing.ts')
        fleetCfg = fleetConfig(repo)
      } catch {
        // Ignore unrelated fleet file.
      }
    }
    const effectivePolicy = repoPolicy(repo, fleetCfg)
    const [snapshot, reviewerApp, writerApp] = await Promise.all([
      overview(get, repo, repository(repo, id), { policy: effectivePolicy }),
      inspectInstallationPermissions(process.env.BAKERY_REVIEWER_INSTALLATION_FILE, repo),
      inspectInstallationPermissions(process.env.BAKERY_INSTALLATION_FILE, repo),
    ])
    if (snapshot.truncated || (await auth('status')).id !== id)
      throw Error('Refresh the live PR snapshot before attesting.')
    const livePr = snapshot.pulls.find((p) => p.number === number)
    if (!livePr) throw Error(`Open PR #${number} not found in live snapshot.`)
    const inspLedger = inspections(db, repo)
    const inspRecord = inspLedger.peek(number)
    const hasInspectedRecord = Boolean(
      inspRecord &&
        inspRecord.outcome === 'inspected' &&
        !inspRecord.inheritedFailure &&
        inspRecord.owner.trim().toLowerCase() === reviewerSlot.toLowerCase() &&
        inspRecord.head.toLowerCase() === head.toLowerCase() &&
        inspRecord.base.toLowerCase() === base.toLowerCase() &&
        (!inspRecord.target || inspRecord.target === target),
    )
    const teamSummary = team(db, repo).summary(snapshot.pulls)
    const matchingTeamChecks = teamSummary.checks.filter(
      (c) =>
        c.number === number &&
        c.head.toLowerCase() === head.toLowerCase() &&
        c.base.toLowerCase() === base.toLowerCase(),
    )
    const requiredSlices = livePr.profile?.slices?.length ? livePr.profile.slices : ['inspect']
    const hasTeamPass = Boolean(
      livePr.target === target &&
        !matchingTeamChecks.some((c) => c.outcome === 'blocked') &&
        matchingTeamChecks.some(
          (c) => c.outcome === 'pass' && c.agent.trim().toLowerCase() === reviewerSlot.toLowerCase(),
        ) &&
        requiredSlices.every((slice) =>
          matchingTeamChecks.some((c) => c.outcome === 'pass' && c.check === slice),
        ),
    )
    const authorIdentities: string[] = []
    if (livePr.author) authorIdentities.push(livePr.author)
    for (const ed of inspLedger.updatedEditors()) {
      if (ed.number === number && ed.newHead.toLowerCase() === head.toLowerCase()) {
        authorIdentities.push(ed.owner)
      }
    }
    for (const rep of teamSummary.work) {
      if (rep.number === number || livePr.issues.includes(rep.issue)) {
        authorIdentities.push(rep.agent)
      }
    }
    for (const cl of localConf.list()) {
      if (livePr.issues.includes(cl.number)) authorIdentities.push(cl.owner)
    }
    const { candidates: createQueue } = await import('./candidates.ts')
    for (const cand of createQueue(db, repo, { gates: effectivePolicy.gates }).list()) {
      if (livePr.issues.includes(cand.claim.number)) authorIdentities.push(cand.claim.owner)
    }
    const { fleetSlots } = await import('./fleet.ts')
    const allSlots = fleetSlots(db, repo).list(fleetCfg)
    const enrolledReviewer = allSlots.find(
      (s) =>
        !s.revoked &&
        s.roles.some((r) => r !== 'build') &&
        (s.slot.toLowerCase() === reviewerSlot.toLowerCase() || slotStem(s.slot) === slotStem(reviewerSlot)),
    )
    const registeredTeamVerifier = teamSummary.roster.some(
      (m) => m.role === 'verify' && m.agent.toLowerCase() === reviewerSlot.toLowerCase(),
    )
    const reviewerEnrolledOrRegistered = Boolean(enrolledReviewer || registeredTeamVerifier)
    const deviceFor = (ident: string) =>
      allSlots.find((s) => s.slot.toLowerCase() === ident.toLowerCase() || slotStem(s.slot) === slotStem(ident))
        ?.device
    const reviewerDevice = enrolledReviewer?.device ?? deviceFor(reviewerSlot)
    const authorDevices = authorIdentities
      .map((a) => deviceFor(a))
      .filter((d): d is string => Boolean(d))

    const evalResult = evaluatePullAttestation({
      kind: attestKind,
      pr: {
        number: livePr.number,
        state: 'open',
        draft: livePr.draft,
        head: livePr.head,
        base: livePr.base,
        target: livePr.target,
        author: livePr.author,
        labels: livePr.labels,
        mergeable: livePr.mergeable,
        review: livePr.review,
        train: livePr.train,
      },
      expected: { head, base, target },
      main: { branch: snapshot.branch, sha: snapshot.main.sha, state: snapshot.main.state },
      policy: effectivePolicy,
      reviewerSlot,
      reviewerEnrolledOrRegistered,
      reviewerDevice,
      hasRecordedEvidence: hasInspectedRecord || hasTeamPass,
      authorIdentities,
      authorDevices,
      reviewerApp,
      ...(writerApp.botLogin ? { writerBotLogin: writerApp.botLogin } : {}),
    })
    const evidenceSummary = args.evidence.trim().slice(0, 500)
    if (!args.apply) {
      return {
        dryRun: true as const,
        applied: false as const,
        number,
        head,
        base,
        target,
        kind: attestKind,
        evidenceSummary,
        ...evalResult,
      }
    }
    if (!evalResult.eligible) {
      throw Error('Pull attestation refused: ' + evalResult.blockingReasons.join(', '))
    }
    const prRecheck = await get(root + '/pulls/' + number)
    if (
      prRecheck.state !== 'open' ||
      prRecheck.draft ||
      String(prRecheck.head?.sha ?? '').toLowerCase() !== head.toLowerCase() ||
      String(prRecheck.base?.ref ?? '') !== target ||
      (await auth('status')).id !== id ||
      !(await designated(repo, get, coordinatorLabel()))
    ) {
      throw Error('PR changed before attestation label write. Re-verify on the new head.')
    }
    const attestor = installationReviewerAttestor(process.env.BAKERY_REVIEWER_INSTALLATION_FILE!, repo)
    const applied = await attestor.applyLabels(number, evalResult.labelsToApply)
    const refreshed = await overview(get, repo, repository(repo, id), { policy: effectivePolicy })
    const refreshedPr = refreshed.pulls.find((p) => p.number === number)
    if (!refreshedPr || refreshedPr.head.toLowerCase() !== head.toLowerCase()) {
      throw Error('PR head changed during attestation. Re-verify on GitHub.')
    }
    const verifiedAuth = await readTrainAuthority(get, root, [refreshedPr], effectivePolicy)
    const botLc = evalResult.botLogin!.toLowerCase()
    const approvedVerified =
      !applied.labels.includes('queue: approved') ||
      verifiedAuth.approvals.some(
        (e) =>
          e.number === number &&
          e.action === 'approve' &&
          e.authorized &&
          e.head.toLowerCase() === head.toLowerCase() &&
          e.actor.toLowerCase() === botLc,
      )
    const repairAuditVerified =
      !applied.labels.includes('queue: repair') ||
      verifiedAuth.repairAudits.some(
        (e) =>
          e.number === number &&
          e.action === 'designate' &&
          e.authorized &&
          e.head.toLowerCase() === head.toLowerCase() &&
          e.actor.toLowerCase() === botLc,
      )
    if (!approvedVerified || !repairAuditVerified) {
      throw Error(
        `Attestation label write could not be verified on live GitHub PR #${number} timeline for ${evalResult.botLogin} on head ${head.slice(0, 7)} (pre-existing label by another actor, unauthorized actor, or truncated timeline).`,
      )
    }
    try {
      recordObservedAuthorityEvents(db, repo, {
        approvals: applied.labels.includes('queue: approved')
          ? [{ number, head, actor: evalResult.botLogin! }]
          : [],
        repairAudits: applied.labels.includes('queue: repair')
          ? [{ number, head, actor: evalResult.botLogin! }]
          : [],
      })
    } catch {
      // Best-effort authority wake event recording.
    }
    return {
      applied: true as const,
      verifiedOnGitHubTimeline: true as const,
      number,
      head,
      base,
      target,
      kind: attestKind,
      botLogin: evalResult.botLogin,
      labelsApplied: applied.labels,
      reviewerSlot,
      evidenceSummary,
    }
  }
  if (action === 'train') {
    let fleetCfg
    if (process.env.BAKERY_FLEET_FILE) {
      try {
        const { fleetConfig } = await import('./landing.ts')
        fleetCfg = fleetConfig(repo)
      } catch {
        // Ignore unrelated fleet file when previewing another repository.
      }
    }
    const effectivePolicy = repoPolicy(repo, fleetCfg)
    if (!effectivePolicy.trainPolicy || !id)
      throw Error('Sign in and select a repository with a train policy.')
    const [snapshot, repoMeta] = await Promise.all([
      overview(get, repo, repository(repo, id), { policy: effectivePolicy }),
      get(root).catch(() => null),
    ])
    if (snapshot.truncated || (await auth('status')).id !== id) throw Error('Refresh the train snapshot.')
    const { branch, main, pulls } = snapshot
    if (args.ifApproved?.some((n) => !pulls.some((p) => p.number === n))) throw Error('Refresh open PRs.')
    const allowedMergeMethods: ('merge' | 'squash' | 'rebase')[] = []
    if (repoMeta) {
      if (repoMeta.allow_merge_commit === true) allowedMergeMethods.push('merge')
      if (repoMeta.allow_squash_merge === true) allowedMergeMethods.push('squash')
      if (repoMeta.allow_rebase_merge === true) allowedMergeMethods.push('rebase')
    }
    const localConf = coordinator(repo, id)
    const landedRiders = localConf ? listLandedTrainRiders(db, repo) : []
    const landedHeads = localConf ? landedRiderHeadSet(db, repo) : undefined
    const trainSlots = readEnrolledSlotsReadOnly(localConf ? db : null, repo, fleetCfg)
    const authority = await readEffectiveTrainAuthority(
      localConf ? db : null,
      get,
      root,
      repo,
      pulls,
      effectivePolicy,
      trainSlots,
      { query: repository(repo, id) },
    )
    const activeTrains = localConf ? activeTrainRuns(db, repo) : []
    const activeTrain = activeTrains[0] ?? null
    const allowOwnPendingTip = Boolean(
      localConf &&
        effectivePolicy.trainContinuousLanding === true &&
        main.state === 'pending' &&
        isOwnLandedTrainTip(db, repo, main.sha),
    )
    const planned = planTrains(
      pulls,
      { branch, sha: main.sha, state: main.state },
      authority.approvals,
      args.ifApproved,
      {
        deviceRules: effectivePolicy.deviceRules,
        excludePullLabels: effectivePolicy.excludePullLabels,
        repairAudits: authority.repairAudits,
        landedRiderHeads: landedHeads,
        maxTrainSize: effectivePolicy.trainMaxSize,
        allowOwnPendingTip,
        trainApprovalMode: effectivePolicy.trainApprovalMode,
      },
    )
    if (localConf && !args.ifApproved?.length) {
      try {
        recordObservedAuthorityEvents(db, repo, {
          approvals: planned.verifiedApprovals,
          repairAudits: planned.verifiedRepairAudits,
        })
      } catch {
        // Best-effort authority wake event recording.
      }
    }
    const writerConfiguredHere =
      Boolean(fleetCfg) || process.env.BAKERY_WRITER_REPO?.toLowerCase() === repo
    const { readLocalWriterHeartbeat } = await import('./fleet.ts')
    const writerHeartbeat = readLocalWriterHeartbeat(repo, { db: localConf ? db : null })
    const installationTrainEnabled = installationSupportsTrainExecution(
      process.env.BAKERY_INSTALLATION_FILE,
      repo,
    )
    const openRepairRawForTrain = pulls.filter((p) => isRepairLabels(p.labels))
    const repairPullAuthors = openRepairRawForTrain.map((p) => ({
      number: p.number,
      ...(p.author ? { author: p.author } : {}),
    }))
    const trainIndSlotAuth =
      effectivePolicy.trainApprovalMode === 'independent_subagent'
        ? summarizeIndependentSlotAuthority(
            localConf ? db : null,
            repo,
            effectivePolicy,
            trainSlots,
            openRepairRawForTrain,
          )
        : undefined
    const executor = diagnoseTrainExecutor({
      policy: effectivePolicy,
      writerConfiguredHere,
      writerHeartbeat,
      installationTrainEnabled,
      ...(allowedMergeMethods.length ? { allowedMergeMethods } : {}),
      unverifiableActors: authority.unverifiableActors,
      repairPullAuthors,
      ...(trainIndSlotAuth ? { independentSlotAuthority: trainIndSlotAuth } : {}),
    })
    const openLandedProofs = landedRiders.filter((lr) =>
      pulls.some((p) => p.number === lr.number && p.head.toLowerCase() === lr.head.toLowerCase()),
    )
    return {
      ...planned,
      executor,
      ...(activeTrain ? { activeTrain } : {}),
      ...(activeTrains.length > 1 ? { activeTrains } : {}),
      ...(openLandedProofs.length ? { landedTrainRiders: openLandedProofs } : {}),
      ...(authority.unverifiableActors.length ? { unverifiableActors: authority.unverifiableActors } : {}),
      ...(authority.truncatedPulls.length ? { truncatedAuthorityPulls: authority.truncatedPulls } : {}),
    }
  }
  if (action === 'gate') {
    const result = await gate(get, repo, args.number, id ? repository(repo, id) : undefined, {
      policy,
      canEditPull,
    })
    const localConf = coordinator(repo, id)
    let inheritedFailure: InheritedFailureProjection | undefined
    if (localConf && result.head?.sha) {
      const rec = inspections(db, repo).peek(args.number)
      if (
        rec?.inheritedFailure &&
        (rec.outcome === 'blocked' || rec.outcome === 'inspected') &&
        rec.head === result.head.sha &&
        (!rec.target || rec.target === result.target.branch)
      ) {
        const prFailedChecks = result.head.problems
          .filter((c) => isHardCheckFailureResult(c.result))
          .map((c) => c.name)
        inheritedFailure = projectInheritedFailure({
          attestation: rec.inheritedFailure,
          stale: result.stale,
          targetBranch: result.target.branch,
          defaultBranch: result.defaultBranch,
          mainSha: result.main.sha,
          mainState: result.main.state,
          mainProblems: result.main.problems,
          prFailedChecks,
          deferredPolicyCheckName: policy.deferredCheckPolicy?.checkName,
          deferred: Boolean(result.train?.deferred),
          conflicting: result.next === 'resolve_conflicts',
          review: result.review,
        })
      }
    }
    return { ...result, ...(inheritedFailure ? { inheritedFailure } : {}), runtime: runtimeStatus() }
  }
  const configured = coordinator(repo, id)
  if (action === 'wait') {
    if (!configured) throw Error('Connect to the designated coordinator.')
    return team(db, repo).wait(args.cursor, args.seconds ?? 20, args.signal, {
      afterEventId: args.afterEventId,
      consumerId: args.consumerId,
      wakeFile: args.wakeFile,
    })
  }
  if (action === 'metrics') {
    if (!configured) throw Error('Connect to the designated coordinator.')
    const {
      collectGithubPushCiTelemetry,
      diagnoseThroughputBottleneck,
      summarizeTelemetry,
      unavailableGithubPushCi,
    } = await import('./telemetry.ts')
    const { readObservedBoardContext } = await import('./fleet.ts')
    const sinceHours = args.hours ?? 24
    const now = Date.now()
    const observedBoard = readObservedBoardContext(db, repo, { now })
    const localSummary = summarizeTelemetry(db, repo, {
      sinceHours,
      limit: args.limit ?? 20,
      gates: policy.gates,
      now,
    })
    const githubPushCi =
      process.env.BAKERY_OFFLINE === '1'
        ? unavailableGithubPushCi(sinceHours, 'offline', policy.branch)
        : id
          ? await collectGithubPushCiTelemetry({
              get,
              root,
              repo,
              branch: policy.branch,
              mainSha: observedBoard.stale ? undefined : observedBoard.context?.mainSha,
              mainShaObservedAt: observedBoard.stale ? undefined : observedBoard.context?.observedAt,
              windowHours: sinceHours,
              now,
              db,
              requiredWorkflows: policy.requiredMainWorkflows,
            })
          : unavailableGithubPushCi(sinceHours, 'unauthenticated', policy.branch)
    const throughputDiagnosis = diagnoseThroughputBottleneck({
      rolling60m: localSummary.rolling60m,
      githubPushCi,
      observedBoard,
      now,
    })
    return {
      ...localSummary,
      githubPushCi,
      throughputDiagnosis,
      runtime: runtimeStatus(),
    }
  }
  if (action === 'reconcile_request') {
    if (!configured) throw Error('Connect to the designated coordinator.')
    const actor = slot ?? process.env.BAKERY_AGENT
    if (!actor) throw Error('Worker slot required.')
    const { candidates } = await import('./candidates.ts')
    return candidates(db, repo, { gates: policy.gates }).inspectRequest(actor, args.requestId)
  }
  let local: ReturnType<typeof coordinator> = null
  async function readDirectSnapshot(
    liveMain?: {
      sha: string
      branch: string
      state?: string
      failingChecks?: string[]
    },
    extra?: {
      repairPulls?: readonly { number: number; author?: string }[]
      trainExecutor?: TrainExecutorDiagnosis
      writerHeartbeat?: ObservedWriterHeartbeat
      contextSource?: 'live' | 'cached_board' | 'local_queue_only'
      contextStale?: boolean
      contextSyncedAt?: number
      directRepairAfterShaLineage?: RepairAfterShaLineage
    },
  ) {
    const { buildQueueMetricsContext, candidates } = await import('./candidates.ts')
    const { fleetSlots, readObservedBoardContext } = await import('./fleet.ts')
    const { resolveGates } = await import('./repoPolicy.ts')
    let config
    if (process.env.BAKERY_FLEET_FILE) {
      try {
        const { fleetConfig } = await import('./landing.ts')
        config = fleetConfig(repo)
      } catch {
        // Never block opening or viewing a repository because of an unrelated fleet file.
      }
    }
    const effectivePolicy = repoPolicy(repo, config)
    const queue = candidates(db, repo, {
      gates: effectivePolicy.gates,
      consumerRules: effectivePolicy.consumerVerificationRules,
    })
    const isLiveMain = Boolean(liveMain && (extra?.contextSource ?? 'live') === 'live')
    if (isLiveMain && liveMain && (liveMain.state === 'failed' || liveMain.state === 'cancelled')) {
      const landedBatches = queue.batches().filter((b) => b.state === 'landed')
      for (const c of queue.list()) {
        if ((c.state !== 'landed' && c.state !== 'complete') || !c.landedSha) continue
        const matchesBatchTip = landedBatches.some(
          (b) => b.head === liveMain.sha && b.candidateIds.includes(c.id),
        )
        if (c.landedSha === liveMain.sha || matchesBatchTip) {
          queue.recordOriginalShaFailure(c.id, c.landedSha, liveMain.state, liveMain.failingChecks)
        }
      }
    }
    const slots = fleetSlots(db, repo)
      .list(config)
      .map(({ device, ...visible }) => visible)
    const activeCaps = slots.filter((s) => !s.revoked).map((s) => s.roles)
    let pushQueue: MainPushQueueStatus | undefined
    const targetBranch = config?.target ?? effectivePolicy.branch ?? liveMain?.branch
    const watchMainPushQueue = Boolean(
      (effectivePolicy.requiredMainWorkflows?.length ?? 0) > 0 ||
        (effectivePolicy.requiredMainChecks?.length ?? 0) > 0 ||
        (effectivePolicy.serialMainWorkflows?.length ?? 0) > 0 ||
        effectivePolicy.requireMainChecks ||
        effectivePolicy.directVerify ||
        effectivePolicy.workflowLifecycle ||
        config?.continuousLanding,
    )
    if (isLiveMain && liveMain && watchMainPushQueue && liveMain.branch === targetBranch) {
      const recentLanded = queue
        .batches()
        .filter((b) => b.state === 'landed')
        .sort((a, b) => (b.landedAt ?? 0) - (a.landedAt ?? 0))
        .slice(0, 10)
        .map((b) => ({ head: b.head, issues: b.issues }))
      try {
        pushQueue = await mainPushQueue(get, root, liveMain.sha, repo, liveMain.branch, recentLanded, {
          maxConcurrentMainRuns: config?.maxConcurrentMainRuns,
          requiredMainWorkflows: effectivePolicy.requiredMainWorkflows,
          requiredMainChecks: effectivePolicy.requiredMainChecks,
          serialMainWorkflows: effectivePolicy.serialMainWorkflows,
          discoverProtection: true,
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
    const { listHostPermits } = await import('./hostSemaphore.ts')
    let liveHostPermits: ReturnType<typeof listHostPermits> = []
    try {
      liveHostPermits = listHostPermits()
    } catch {
      // Best-effort read-only local permit inspection.
    }
    const { summarizeHostContention } = await import('./telemetry.ts')
    const hostContention = summarizeHostContention(
      slots,
      (local ?? configured)?.list() ?? [],
      queue.receipts(),
      queue.batches(),
      queue.list(),
      effectivePolicy.deviceRules,
      liveHostPermits,
    )
    const status = queue.status()
    const obsForDirect = readObservedBoardContext(db, repo)
    const predecessorFailureActive = Boolean(
      liveMain?.sha &&
        obsForDirect.context &&
        !obsForDirect.stale &&
        obsForDirect.context.predecessorFailure?.affectedDescendants?.some(
          (s) => s.toLowerCase() === liveMain.sha.toLowerCase(),
        ),
    )
    const officialTrainTip = Boolean(liveMain?.sha && isOfficialTrainMergedSha(db, repo, liveMain.sha))
    const metricsCtx = buildQueueMetricsContext({
      batches: queue.batches(),
      records: queue.receipts(),
      gates: resolveGates(effectivePolicy.gates),
      policy: effectivePolicy,
      repairMode: effectiveRepairMode(effectivePolicy, true, {
        failingSha: liveMain?.sha,
        hasOpenRepairPull: Boolean(extra?.repairPulls?.length),
        directRepairAfterShaLineage: extra?.directRepairAfterShaLineage,
      }),
      main: liveMain,
      repairPulls: extra?.repairPulls,
      writer: extra?.writerHeartbeat,
      trainExecutor: extra?.trainExecutor,
      pushQueue,
      lastLandedHead: status.lastLandedHead,
      lastLandedRepairHead: status.lastLandedRepairHead,
      officialTrainTip,
      predecessorFailureActive,
      activeTrainInFlight: Boolean(
        effectivePolicy.trainPolicy &&
          effectivePolicy.trainExecution === true &&
          activeTrainRun(db, repo),
      ),
      continuousLanding: config?.continuousLanding,
      contextSource: extra?.contextSource ?? (liveMain ? 'live' : 'local_queue_only'),
      contextStale: extra?.contextStale,
      contextSyncedAt: extra?.contextSyncedAt,
    })
    return {
      ...status,
      metrics: queue.metrics(activeCaps, metricsCtx),
      slots,
      hostContention,
      ...(config?.continuousLanding ? { continuousLanding: true } : {}),
      ...(officialTrainTip && liveMain?.sha ? { officialTrainTipSha: liveMain.sha } : {}),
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
    let fleetCfgForCache
    if (process.env.BAKERY_FLEET_FILE) {
      try {
        const { fleetConfig } = await import('./landing.ts')
        fleetCfgForCache = fleetConfig(repo)
      } catch {
        // Ignore unrelated fleet file.
      }
    }
    const writerConfiguredHere =
      Boolean(fleetCfgForCache) || process.env.BAKERY_WRITER_REPO?.toLowerCase() === repo
    const {
      isObservedTimestampStale,
      OBSERVED_BOARD_STALE_MS,
      observedRepairAfterShaLineage,
      readLocalWriterHeartbeat,
      readObservedBoardContext,
    } = await import('./fleet.ts')
    const writerHeartbeat = readLocalWriterHeartbeat(repo, { db: useLocal ? db : null })
    const orchestratorConsumer = readLocalOrchestratorConsumerHeartbeat(repo, { db: useLocal ? db : null })
    const cachedSyncedAt = Number(cache.synced)
    const cacheStale = isObservedTimestampStale(cachedSyncedAt, Date.now(), OBSERVED_BOARD_STALE_MS)
    const cachedRepairPulls = Array.isArray(cache.data.delivery.pulls)
      ? cache.data.delivery.pulls
          .filter((p: { labels?: string[] }) => Array.isArray(p.labels) && isRepairLabels(p.labels))
          .map((p: { number: number; author?: string }) => ({
            number: p.number,
            ...(p.author ? { author: p.author } : {}),
          }))
      : []
    const cacheEffectivePolicy = repoPolicy(repo, fleetCfgForCache)
    const obsForCache = useLocal ? readObservedBoardContext(db, repo) : { stale: true as const }
    const cacheRepairLineage = observedRepairAfterShaLineage(
      obsForCache,
      cacheEffectivePolicy,
      cache.data.delivery.main?.sha,
    )
    const cachePredecessorFailure =
      !obsForCache.stale && cache.data.delivery.main?.state === 'pending'
        ? (obsForCache.context?.predecessorFailure ?? null)
        : null
    const cacheIndSlotAuth =
      !cacheStale &&
      cacheEffectivePolicy.trainPolicy &&
      cacheEffectivePolicy.trainApprovalMode === 'independent_subagent'
        ? summarizeIndependentSlotAuthority(
            useLocal ? db : null,
            repo,
            cacheEffectivePolicy,
            readEnrolledSlotsReadOnly(useLocal ? db : null, repo, fleetCfgForCache),
            Array.isArray(cache.data.delivery.pulls)
              ? cache.data.delivery.pulls.filter(
                  (p: { labels?: string[] }) => Array.isArray(p.labels) && isRepairLabels(p.labels),
                )
              : [],
          )
        : undefined
    const cacheTrainExecutor = cacheEffectivePolicy.trainPolicy
      ? diagnoseTrainExecutor({
          policy: cacheEffectivePolicy,
          writerConfiguredHere,
          writerHeartbeat,
          installationTrainEnabled: installationSupportsTrainExecution(
            process.env.BAKERY_INSTALLATION_FILE,
            repo,
          ),
          repairPullAuthors: cacheStale ? [] : cachedRepairPulls,
          ...(cacheIndSlotAuth ? { independentSlotAuthority: cacheIndSlotAuth } : {}),
        })
      : undefined
    const direct = useLocal
      ? await readDirectSnapshot(
          cache.data.delivery.main?.sha
            ? {
                sha: cache.data.delivery.main.sha,
                branch: cache.data.delivery.branch,
                state: cache.data.delivery.main.state,
              }
            : undefined,
          {
            repairPulls: cachedRepairPulls,
            trainExecutor: cacheTrainExecutor,
            writerHeartbeat,
            contextSource: 'cached_board',
            contextStale: cacheStale,
            contextSyncedAt: cachedSyncedAt,
            directRepairAfterShaLineage: cacheRepairLineage,
          },
        )
      : null
    const enrolledDefault = direct ? direct.slots.filter((s) => !s.revoked).length : 0
    const inspLedger = useLocal ? inspections(db, repo) : null
    const rawCacheClaims = useLocal ? configured.list() : []
    const cacheLandedLockCtx =
      useLocal && !cacheStale && !cache.data.delivery.truncated && cache.data.delivery.main?.sha
        ? await buildLandedWriteLockContext({
            db,
            repo,
            branch: cache.data.delivery.branch,
            liveMainTip: cache.data.delivery.main.sha,
            liveMainState: cache.data.delivery.main.state,
            liveMainIncomplete: cache.data.delivery.main.incomplete,
            claims: rawCacheClaims,
          })
        : null
    const cacheBoardClaims = applyLandedWriteLockSeparation(rawCacheClaims, cacheLandedLockCtx)
    const board = dashboard(
      repo,
      useLocal ? 'local-coordinator-only' : 'recommendation-only',
      cache.data.delivery,
      cache.data.rows,
      cacheBoardClaims,
      args.limit ?? (enrolledDefault > 8 ? Math.min(32, enrolledDefault) : 8),
      inspLedger ? inspLedger.list() : [],
      useLocal ? team(db, repo).summary(cache.data.delivery.pulls) : null,
      cache.data.approvals,
      direct,
      {
        canEditPull,
        updatedEditors: inspLedger ? inspLedger.updatedEditors() : [],
        trainExecutor: cacheTrainExecutor,
        activeTrain:
          useLocal && cacheEffectivePolicy.trainPolicy ? activeTrainRun(db, repo) : null,
        writerConfiguredHere,
        writerHeartbeat,
        orchestratorConsumer,
        orchestratorState: args.orchestratorState,
        directRepairAfterShaLineage: cacheRepairLineage,
        predecessorFailure: cachePredecessorFailure,
        pauseObserved: args.pauseObserved,
        callCancelled: args.callCancelled,
      },
    )
    return { ...board, synced: Number(cache.synced), cached: true as const }
  }
  // Never select work from a local draft or a stale search result.
  async function loadBoard(maxActive?: number | null, options?: { linksOnly?: boolean }): Promise<Dashboard> {
    const store = database(id)
    const key = repo + '/coordination'
    const started = Date.now()
    const linksOnly = Boolean(options?.linksOnly)
    let snapshot: { rows: Ticket[]; delivery: Awaited<ReturnType<typeof overview>> }
    try {
      const heldSet = new Set(configured?.list().filter((c) => c.candidate).map((c) => c.number) ?? [])
      if (configured) {
        const { candidates } = await import('./candidates.ts')
        for (const c of candidates(db, repo, { gates: policy.gates }).list()) {
          if (c.postMergeAudit && !c.postMergeAudit.reverification) heldSet.add(c.claim.number)
        }
      }
      const held = [...heldSet]
      const overviewKey = `${id || 'public'}:${repo}:${linksOnly ? 'links' : 'full'}`
      let overviewPromise = inFlightOverviews.get(overviewKey)
      if (!overviewPromise) {
        overviewPromise = overview(get, repo, id ? repository(repo, id) : undefined, {
          policy,
          linksOnly,
        }).finally(() => {
          if (inFlightOverviews.get(overviewKey) === overviewPromise) inFlightOverviews.delete(overviewKey)
        })
        inFlightOverviews.set(overviewKey, overviewPromise)
      }
      const [isDesignated, rows, delivery] = await Promise.all([
        configured ? designated(repo, get, coordinatorLabel()) : Promise.resolve(false),
        liveIssues(root, get, held),
        overviewPromise,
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
      const rateLimited = error instanceof GitHubRateLimitError
      const transient = error instanceof GitHubTransientError
      return {
        repo,
        stale: true as const,
        ...(rateLimited ? { rateLimited: true as const, retryAfterSec: error.retryAfterSec } : {}),
        ...(transient ? { transient: true as const, retryAfterSec: error.retryAfterSec } : {}),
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
    let fleetCfgForBoard
    if (process.env.BAKERY_FLEET_FILE) {
      try {
        const { fleetConfig } = await import('./landing.ts')
        fleetCfgForBoard = fleetConfig(repo)
      } catch {
        // Ignore unrelated fleet file.
      }
    }
    const boardEffectivePolicy = repoPolicy(repo, fleetCfgForBoard)
    const writerConfiguredHere =
      Boolean(fleetCfgForBoard) || process.env.BAKERY_WRITER_REPO?.toLowerCase() === repo
    const { readLocalWriterHeartbeat, recordObservedBoardContext } = await import('./fleet.ts')
    const writerHeartbeat = readLocalWriterHeartbeat(repo, { db: local ? db : null })
    const orchestratorConsumer = readLocalOrchestratorConsumerHeartbeat(repo, { db: local ? db : null })
    const liveRepairRawPulls = snapshot.delivery.pulls.filter((p) => isRepairLabels(p.labels))
    const liveRepairPulls = liveRepairRawPulls.map((p) => ({
      number: p.number,
      ...(p.author ? { author: p.author } : {}),
      fullCiPassed: Boolean(p.train?.fast === 'passed' && !p.train.previousFailure && p.train.scope === 'full'),
      hasAuditRepairLabel: p.labels.includes('queue: repair'),
    }))
    const boardIndSlotAuth =
      boardEffectivePolicy.trainPolicy && boardEffectivePolicy.trainApprovalMode === 'independent_subagent'
        ? summarizeIndependentSlotAuthority(
            local ? db : null,
            repo,
            boardEffectivePolicy,
            readEnrolledSlotsReadOnly(local ? db : null, repo, fleetCfgForBoard),
            liveRepairRawPulls,
          )
        : undefined
    const trainExecutor = boardEffectivePolicy.trainPolicy
      ? diagnoseTrainExecutor({
          policy: boardEffectivePolicy,
          writerConfiguredHere,
          writerHeartbeat,
          installationTrainEnabled: installationSupportsTrainExecution(
            process.env.BAKERY_INSTALLATION_FILE,
            repo,
          ),
          repairPullAuthors: liveRepairPulls,
          ...(boardIndSlotAuth ? { independentSlotAuthority: boardIndSlotAuth } : {}),
        })
      : undefined
    const boardRepairLineage =
      !snapshot.delivery.truncated &&
      snapshot.delivery.main.sha &&
      (snapshot.delivery.main.state === 'failed' || snapshot.delivery.main.state === 'cancelled')
        ? await verifyDirectRepairAfterShaLineage(get, root, boardEffectivePolicy, snapshot.delivery.main.sha)
        : boardEffectivePolicy.repairMode !== 'pull_request' && boardEffectivePolicy.directRepairAfterSha
          ? snapshot.delivery.main.sha?.toLowerCase() === boardEffectivePolicy.directRepairAfterSha.toLowerCase()
            ? ('same' as const)
            : ('unknown' as const)
          : undefined
    if (local && !snapshot.delivery.truncated && snapshot.delivery.main.sha) {
      try {
        const mainStateValue = snapshot.delivery.main.incomplete ? 'unknown' : snapshot.delivery.main.state
        if (linksOnly) {
          recordObservedBoardContext(db, repo, {
            branch: snapshot.delivery.branch,
            mainSha: snapshot.delivery.main.sha,
            mainState: mainStateValue,
            preserveRepairPullsOnSameSha: true,
            ...(boardEffectivePolicy.directRepairAfterSha && boardRepairLineage
              ? {
                  directRepairAfterSha: boardEffectivePolicy.directRepairAfterSha,
                  directRepairAfterShaLineage: boardRepairLineage,
                }
              : {}),
          })
        } else {
          const { classifyObservedPullSupply } = await import('./train.ts')
          const defaultBranchPulls = snapshot.delivery.pulls.filter((p) => p.target === snapshot.delivery.branch)
          const boardSlots =
            boardEffectivePolicy.trainPolicy && boardEffectivePolicy.trainApprovalMode === 'independent_subagent'
              ? readEnrolledSlotsReadOnly(db, repo, fleetCfgForBoard)
              : []
          const boardPullsWithVerdicts =
            boardEffectivePolicy.trainPolicy &&
            boardEffectivePolicy.trainApprovalMode === 'independent_subagent' &&
            boardEffectivePolicy.trustedAutomatedPullRules?.length
              ? defaultBranchPulls.filter(
                  (p) => listPullVerdicts(db, repo.toLowerCase(), { number: p.number }).length > 0,
                )
              : []
          const boardAutoProv = boardPullsWithVerdicts.length
            ? await resolveAutomatedPullProvenanceMap(
                db,
                get,
                'repos/' + repo,
                repo,
                boardPullsWithVerdicts,
                boardEffectivePolicy,
                boardSlots,
                repository(repo, id),
              )
            : undefined
          const subagentAuth =
            boardEffectivePolicy.trainPolicy && boardEffectivePolicy.trainApprovalMode === 'independent_subagent'
              ? evaluateBakeryPullAuthority(
                  db,
                  repo,
                  defaultBranchPulls,
                  boardEffectivePolicy,
                  boardSlots,
                  boardAutoProv,
                )
              : undefined
          const supplyCounts = classifyObservedPullSupply(snapshot.delivery.pulls, {
            branch: snapshot.delivery.branch,
            mainSha: snapshot.delivery.main.sha,
            mainState: mainStateValue,
            policy: boardEffectivePolicy,
            approvals: subagentAuth?.approvals,
            repairAudits: subagentAuth?.repairAudits,
            now: Date.now(),
          })
          recordObservedBoardContext(db, repo, {
            branch: snapshot.delivery.branch,
            mainSha: snapshot.delivery.main.sha,
            mainState: mainStateValue,
            repairPulls: liveRepairPulls,
            pullSupply: supplyCounts,
            ...(boardEffectivePolicy.directRepairAfterSha && boardRepairLineage
              ? {
                  directRepairAfterSha: boardEffectivePolicy.directRepairAfterSha,
                  directRepairAfterShaLineage: boardRepairLineage,
                }
              : {}),
          })
        }
      } catch {
        // Best-effort advisory context persistence.
      }
    }
    const direct = local
      ? await readDirectSnapshot(
          {
            sha: snapshot.delivery.main.sha,
            branch: snapshot.delivery.branch,
            state: snapshot.delivery.main.state,
            failingChecks: snapshot.delivery.main.problems
              .filter((p) => p.result !== 'pending')
              .map((p) => p.name),
          },
          {
            repairPulls: liveRepairPulls,
            trainExecutor,
            writerHeartbeat,
            contextSource: 'live',
            contextSyncedAt: Date.now(),
            directRepairAfterShaLineage: boardRepairLineage,
          },
        )
      : null
    const previous = store.cached(key)?.data.approvals
    const enrolledDefault = direct ? direct.slots.filter((s) => !s.revoked).length : 0
    const inspLedger = local ? inspections(db, repo) : null
    const activeTrain = local && boardEffectivePolicy.trainPolicy ? activeTrainRun(db, repo) : null
    const { inspectLocalPoolLocksReadOnly, readObservedBoardContext: readObsForBoard } = await import('./fleet.ts')
    const localPoolLocks = local ? inspectLocalPoolLocksReadOnly() : undefined
    const observedForBoard = local ? readObsForBoard(db, repo) : { stale: true }
    const observedPredFailure =
      !observedForBoard.stale && snapshot.delivery.main.state === 'pending'
        ? observedForBoard.context?.predecessorFailure ?? null
        : null
    const rawBoardClaims = local?.list() ?? []
    const boardLandedLockCtx =
      local && !snapshot.delivery.truncated && snapshot.delivery.main.sha
        ? await buildLandedWriteLockContext({
            db,
            repo,
            branch: snapshot.delivery.branch,
            liveMainTip: snapshot.delivery.main.sha,
            liveMainState: snapshot.delivery.main.state,
            liveMainIncomplete: snapshot.delivery.main.incomplete,
            claims: rawBoardClaims,
            githubCompare: { get, root },
          })
        : null
    const boardClaims = applyLandedWriteLockSeparation(rawBoardClaims, boardLandedLockCtx)
    const board = dashboard(
      repo,
      local ? 'local-coordinator-only' : 'recommendation-only',
      snapshot.delivery,
      snapshot.rows,
      boardClaims,
      action === 'take'
        ? snapshot.rows.length
        : (args.limit ?? (enrolledDefault > 8 ? Math.min(32, enrolledDefault) : 8)),
      inspLedger ? inspLedger.list() : [],
      local ? team(db, repo).summary(snapshot.delivery.pulls) : null,
      previous,
      direct,
      {
        canEditPull,
        updatedEditors: inspLedger ? inspLedger.updatedEditors() : [],
        trainExecutor,
        activeTrain,
        writerConfiguredHere,
        writerHeartbeat,
        orchestratorConsumer,
        orchestratorState: args.orchestratorState,
        directRepairAfterShaLineage: boardRepairLineage,
        predecessorFailure: observedPredFailure,
        pauseObserved: args.pauseObserved,
        callCancelled: args.callCancelled,
        ...(localPoolLocks ? { localPoolLocks } : {}),
      },
    )
    if (!linksOnly) {
      store.remember(key, board.synced, { ...snapshot, approvals: board.approvals, designated: Boolean(local) })
    }
    return board
  }
  if (action === 'next' || action === 'swarm') {
    const board = await loadBoard()
    const enrolledDefault =
      board.stale === false && board.direct ? board.direct.slots.filter((s) => !s.revoked).length : 0
    const frameLimit = args.limit ?? (enrolledDefault > 6 ? Math.min(32, enrolledDefault) : 6)
    return action === 'next' ? board : frame(board, frameLimit, readOnly, { canEditPull })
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
    let verifyFleetCfg
    if (process.env.BAKERY_FLEET_FILE) {
      try {
        const { fleetConfig } = await import('./landing.ts')
        verifyFleetCfg = fleetConfig(repo)
      } catch {
        // Ignore unrelated fleet file.
      }
    }
    const verifyPolicy = repoPolicy(repo, verifyFleetCfg)
    if ((!verifyPolicy.directVerify && !verifyPolicy.workflowLifecycle) || !id || readOnly || slot || process.env.BAKERY_AGENT)
      throw Error('Use the signed-in coordinator on a direct-verification repository.')
    const { candidates } = await import('./candidates.ts')
    const { verifyDirect } = await import('./direct.ts')
    return verifyDirect(
      candidates(db, repo, {
        gates: verifyFleetCfg?.gates ?? verifyPolicy.gates,
        consumerRules: verifyPolicy.consumerVerificationRules,
      }),
      {
        number: args.number!,
        landed: args.landed!,
        head: args.head!,
        reverifyOnDescendant: args.reverifyOnDescendant,
      },
      {
        get,
        guard: async () => {
          if ((await auth('status', repo)).id !== id || !(await designated(repo, get, coordinatorLabel())))
            throw Error('Coordinator changed.')
        },
        add: (path, name) => createLabel(id, path, { labels: [name] }),
        remove: (path, name) => removeStage(id, path, name),
      },
      {
        repo,
        branch: verifyPolicy.branch,
        requiredMainWorkflows: verifyPolicy.requiredMainWorkflows,
        requiredMainChecks: verifyPolicy.requiredMainChecks,
      },
    )
  }
  if (action === 'integrate' || action === 'work' || action === 'pull_verdict' || action.startsWith('candidate_')) {
    const { candidates, takeCandidate, takeWork } = await import('./candidates.ts')
    const { fleetConfig, isCoreScope, landingGit, integrate } = await import('./landing.ts')
    const { fleetSlots } = await import('./fleet.ts')
    const config = fleetConfig(repo)
    const fleetPolicy = repoPolicy(repo, config)
    const queue = candidates(db, repo, {
      gates: fleetPolicy.gates,
      consumerRules: fleetPolicy.consumerVerificationRules,
    })
    const slotsStore = fleetSlots(db, repo)
    if (action === 'candidate_status') {
      const { buildQueueMetricsContext } = await import('./candidates.ts')
      const { observedRepairAfterShaLineage, readObservedBoardContext, readWriterHeartbeat } = await import('./fleet.ts')
      const { resolveGates } = await import('./repoPolicy.ts')
      const activeCaps = slotsStore
        .list(config)
        .filter((s) => !s.revoked)
        .map((s) => s.roles)
      const status = queue.status()
      const writer = readWriterHeartbeat(db, repo)
      const observedBoard = readObservedBoardContext(db, repo)
      const repairModeForStatus = effectiveRepairMode(fleetPolicy, true, {
        failingSha: observedBoard.context?.mainSha,
        hasOpenRepairPull: Boolean(observedBoard.context?.repairPulls?.length),
        directRepairAfterShaLineage: observedRepairAfterShaLineage(
          observedBoard,
          fleetPolicy,
          observedBoard.context?.mainSha,
        ),
      })
      const metricsCtx = buildQueueMetricsContext({
        batches: queue.batches(),
        records: queue.receipts(),
        gates: resolveGates(fleetPolicy.gates),
        policy: fleetPolicy,
        repairMode: repairModeForStatus,
        main: observedBoard.context
          ? {
              branch: observedBoard.context.branch,
              sha: observedBoard.context.mainSha,
              state: observedBoard.context.mainState,
            }
          : undefined,
        repairPulls: observedBoard.context?.repairPulls,
        writer,
        lastLandedHead: status.lastLandedHead,
        lastLandedRepairHead: status.lastLandedRepairHead,
        officialTrainTip: Boolean(
          observedBoard.context?.mainSha && isOfficialTrainMergedSha(db, repo, observedBoard.context.mainSha),
        ),
        predecessorFailureActive: Boolean(
          observedBoard.context &&
            !observedBoard.stale &&
            observedBoard.context.predecessorFailure?.affectedDescendants?.includes(
              observedBoard.context.mainSha.toLowerCase(),
            ),
        ),
        activeTrainInFlight: Boolean(
          fleetPolicy.trainPolicy &&
            fleetPolicy.trainExecution === true &&
            activeTrainRun(db, repo),
        ),
        continuousLanding: config.continuousLanding,
        contextSource: observedBoard.context ? 'cached_board' : 'local_queue_only',
        contextStale: observedBoard.context ? observedBoard.stale : undefined,
        contextSyncedAt: observedBoard.context?.observedAt,
      })
      return {
        ...status,
        metrics: queue.metrics(activeCaps, metricsCtx),
        telemetry: queue.telemetry({ sinceHours: 24, limit: 0 }),
        writer,
        runtime: runtimeStatus(),
      }
    }
    if (action === 'integrate') {
      if (process.env.BAKERY_WRITER_REPO?.toLowerCase() !== repo) throw Error('Dedicated writer required.')
      const { markWriterStopped, recordWriterHeartbeat } = await import('./fleet.ts')
      const writerInstanceId = args.writerInstanceId || randomUUID()
      const watchMode = Boolean(args.watch)
      const trainWriterAuth = fleetPolicy.trainWriterAuth ?? 'installation'
      const expectedGhAccount =
        fleetPolicy.trainWriterAccount ?? process.env.BAKERY_TRAIN_WRITER_ACCOUNT?.trim() ?? undefined
      const probeKey = `${repo}:${trainWriterAuth}:${process.env.BAKERY_INSTALLATION_FILE ?? ''}:${expectedGhAccount ?? ''}`
      let cachedProbe = writerProbeCache.get(probeKey)
      if (!cachedProbe || Date.now() - cachedProbe.at > WRITER_PROBE_CACHE_MS) {
        const appReport = process.env.BAKERY_INSTALLATION_FILE
          ? await inspectInstallationPermissions(process.env.BAKERY_INSTALLATION_FILE, repo)
          : undefined
        const localGhReport =
          trainWriterAuth === 'local_gh'
            ? await inspectLocalGhTrainWriter(repo, { expectedAccount: expectedGhAccount })
            : undefined
        cachedProbe = { at: Date.now(), appReport, localGhReport }
        const probeVerified =
          trainWriterAuth === 'local_gh'
            ? Boolean(localGhReport?.verified)
            : !appReport || appReport.verified
        if (probeVerified) writerProbeCache.set(probeKey, cachedProbe)
        else writerProbeCache.delete(probeKey)
      }
      const writerInstallationOptedIn = installationSupportsTrainExecution(
        process.env.BAKERY_INSTALLATION_FILE,
        repo,
      )
      const appPermissionsVerified = cachedProbe.appReport?.verified
      const missingAppPermissions =
        trainWriterAuth === 'installation' && cachedProbe.appReport?.verified
          ? cachedProbe.appReport.missingForTrainExecution
          : undefined
      const writerInstallationTrainEnabled =
        trainWriterAuth === 'installation'
          ? Boolean(
              writerInstallationOptedIn &&
                (cachedProbe.appReport
                  ? cachedProbe.appReport.capabilities.trainExecution
                  : true),
            )
          : false
      const localGhTrainVerified =
        trainWriterAuth === 'local_gh'
          ? Boolean(cachedProbe.localGhReport?.capabilities.trainExecution)
          : undefined
      const resolveTrainWriter = async () => {
        if (trainWriterAuth === 'local_gh') {
          if (expectedGhAccount && !config.remote.startsWith('https://github.com/')) {
            return {
              ok: false as const,
              reason:
                'Pinned trainWriterAccount with trainWriterAuth="local_gh" requires an HTTPS GitHub remote so git push cannot silently use a different SSH key.',
            }
          }
          if (!localGhTrainVerified) {
            return {
              ok: false as const,
              reason:
                'Local gh train writer is not verified (' +
                (cachedProbe?.localGhReport?.missingPermissions.join(', ') || 'unauthenticated') +
                ').',
            }
          }
          const writer = localGhTrainWriter(repo, { expectedAccount: expectedGhAccount })
          const gitEnv = await writer.gitEnv()
          return { ok: true as const, writer, gitEnv }
        }
        if (!writerInstallationTrainEnabled) {
          return {
            ok: false as const,
            reason: missingAppPermissions?.length
              ? `Installation GitHub App lacks required train permissions (${missingAppPermissions.join(', ')}).`
              : 'Installation config is not opted into trainExecution for this repository.',
          }
        }
        const writer = installationTrainWriter(process.env.BAKERY_INSTALLATION_FILE!, repo)
        const gitEnv =
          config.remote === 'https://github.com/' + config.repo + '.git' ? await writer.gitEnv() : {}
        return { ok: true as const, writer, gitEnv }
      }
      const beatWriter = (outcome: string) => {
        try {
          if (watchMode) {
            recordWriterHeartbeat(db, repo, {
              instanceId: writerInstanceId,
              state: 'running',
              watch: true,
              directLanding,
              trainPolicy: Boolean(fleetPolicy.trainPolicy),
              trainExecution: fleetPolicy.trainExecution === true,
              trainWriterAuth,
              ...(localGhTrainVerified !== undefined ? { trainWriterVerified: localGhTrainVerified } : {}),
              installationTrainEnabled: writerInstallationTrainEnabled,
              ...(appPermissionsVerified !== undefined ? { appPermissionsVerified } : {}),
              ...(missingAppPermissions?.length ? { missingAppPermissions } : {}),
              lastOutcome: outcome,
            })
          } else {
            markWriterStopped(db, repo, writerInstanceId, outcome)
          }
        } catch {
          // Never allow heartbeat telemetry writes to mask integration outcomes.
        }
      }
      try {
        recordWriterHeartbeat(db, repo, {
          instanceId: writerInstanceId,
          state: 'running',
          watch: watchMode,
          directLanding,
          trainPolicy: Boolean(fleetPolicy.trainPolicy),
          trainExecution: fleetPolicy.trainExecution === true,
          trainWriterAuth,
          ...(localGhTrainVerified !== undefined ? { trainWriterVerified: localGhTrainVerified } : {}),
          installationTrainEnabled: writerInstallationTrainEnabled,
          ...(appPermissionsVerified !== undefined ? { appPermissionsVerified } : {}),
          ...(missingAppPermissions?.length ? { missingAppPermissions } : {}),
          lastOutcome: 'running',
        })
      } catch {
        // Best-effort heartbeat start marker.
      }
      try {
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
        const requireTargetChecks = Boolean(
          (fleetPolicy.requiredMainWorkflows?.length ?? 0) > 0 ||
            (fleetPolicy.requiredMainChecks?.length ?? 0) > 0 ||
            (fleetPolicy.serialMainWorkflows?.length ?? 0) > 0 ||
            fleetPolicy.requireMainChecks ||
            fleetPolicy.directVerify ||
            fleetPolicy.workflowLifecycle,
        )
        const pendingAdvanceCheck =
          requireTargetChecks || config.continuousLanding
            ? async (tip: string, opts?: { repair?: boolean }) => {
                try {
                  return await mainPushQueue(get, root, tip, repo, config.target, [], {
                    maxConcurrentMainRuns: config.maxConcurrentMainRuns,
                    requiredMainWorkflows: fleetPolicy.requiredMainWorkflows,
                    requiredMainChecks: fleetPolicy.requiredMainChecks,
                    serialMainWorkflows: fleetPolicy.serialMainWorkflows,
                    discoverProtection: true,
                    allowFailedTip: Boolean(opts?.repair),
                  })
                } catch {
                  return { safeToAdvance: false, reason: 'target_ci_concurrency_unknown' }
                }
              }
            : undefined
        if (readOnly && !directLanding) {
          if (!fleetPolicy.trainPolicy || fleetPolicy.trainExecution !== true) {
            beatWriter('disabled')
            return {
              next: 'idle' as const,
              train: {
                action: 'disabled' as const,
                reason: 'trainExecution is not opted in for this repository.',
              },
            }
          }
          const resolvedTrain = await resolveTrainWriter()
          if (!resolvedTrain.ok) {
            beatWriter('disabled')
            return {
              next: 'idle' as const,
              train: {
                action: 'disabled' as const,
                reason: resolvedTrain.reason,
              },
            }
          }
          const trainGitForOnly = landingGit(config, resolvedTrain.gitEnv)
          const trainPredecessorFailureCheck = requireTargetChecks
            ? async (tipSha: string) => {
                const { readObservedBoardContext, recordObservedBoardContext } = await import('./fleet.ts')
                let found: PredecessorShaFailure | null
                try {
                  found = await detectFailedPredecessorLanding({
                    db,
                    repo,
                    tipSha,
                    candidatesList: queue.list(),
                    gitHasAncestor: (anc, desc) => trainGitForOnly.hasAncestor(anc, desc),
                    checkSha: (s) =>
                      mainChecks(get, root, s, repo, config.target, {
                        requiredMainWorkflows: fleetPolicy.requiredMainWorkflows,
                        requiredMainChecks: fleetPolicy.requiredMainChecks,
                        serialMainWorkflows: fleetPolicy.serialMainWorkflows,
                        inspectPushRuns: true,
                      }),
                    recordOriginalShaFailure: (cid, landedSha, state, failing) =>
                      queue.recordOriginalShaFailure(cid, landedSha, state, failing),
                  })
                } catch (err) {
                  // Fail closed: never wipe prior persisted predecessorFailure on transient check error.
                  const prior = readObservedBoardContext(db, repo)
                  if (
                    !prior.stale &&
                    prior.context?.predecessorFailure &&
                    prior.context.predecessorFailure.affectedDescendants.includes(tipSha.toLowerCase())
                  ) {
                    return prior.context.predecessorFailure
                  }
                  throw err
                }
                try {
                  recordObservedBoardContext(db, repo, {
                    branch: config.target,
                    mainSha: tipSha,
                    mainState: 'pending',
                    preserveRepairPullsOnSameSha: true,
                    predecessorFailure: found ?? null,
                  })
                } catch {
                  // Best-effort observed predecessor failure recording.
                }
                return found
              }
            : undefined
          const trainResult = await stepTrain(db, repo, {
            get,
            root,
            policy: fleetPolicy,
            git: trainGitForOnly,
            writer: resolvedTrain.writer,
            readOverview: async () => {
              const ov = await overview(get, repo, repository(repo, id), { policy: fleetPolicy })
              if (!ov.truncated && ov.main.sha && ov.main.state && ov.main.state !== 'unknown') {
                try {
                  const { recordObservedBoardContext } = await import('./fleet.ts')
                  recordObservedBoardContext(db, repo, {
                    branch: ov.branch,
                    mainSha: ov.main.sha,
                    mainState: ov.main.incomplete ? 'unknown' : ov.main.state,
                    preserveRepairPullsOnSameSha: true,
                  })
                } catch {
                  // Best-effort observed main context recording.
                }
              }
              return ov
            },
            readHeadChecks: (headSha) => checks(get, root, headSha),
            readAuthority: (pulls) =>
              readEffectiveTrainAuthority(db, get, root, repo, pulls, fleetPolicy, slotsStore.list(config), {
                query: repository(repo, id),
              }),
            pendingAdvanceCheck,
            predecessorFailureCheck: trainPredecessorFailureCheck,
          })
          const trainPipelineDepth = Math.max(1, Math.min(12, fleetPolicy.trainPipelineDepth ?? 1))
          const trainWantsContinue =
            trainResult.action === 'landed_train' ||
            (trainResult.action === 'failed_train' && trainResult.bisected === true) ||
            (trainResult.action === 'staged_train' &&
              (trainResult.pipelineActive ?? 1) < trainPipelineDepth)
          const next = trainWantsContinue
            ? ('continue' as const)
            : trainResult.action === 'staged_train' ||
                trainResult.action === 'waiting_train_ci' ||
                trainResult.action === 'waiting_rider_propagation' ||
                trainResult.action === 'held_train_concurrency'
              ? ('wait' as const)
              : ('idle' as const)
          beatWriter(trainResult.action)
          return { next, train: trainResult }
        }
        // Dynamically check activeTrainRun inside git.exclusive() before any direct advance (including direct repair)
        // so direct landings never advance main out from under an in-flight official train, and direct staging
        // pauses cleanly while an official train will advance main first.
        const activeTrainHold =
          fleetPolicy.trainPolicy && fleetPolicy.trainExecution === true
            ? () => {
                const active = activeTrainRun(db, repo)
                return active ? { reason: 'active_train_in_flight:' + active.trainBranch } : null
              }
            : undefined
        const isOfficialTrainTip = fleetPolicy.trainPolicy
          ? (tipSha: string) => isOfficialTrainMergedSha(db, repo, tipSha)
          : undefined
        const hasRepairInQueue =
          queue.list().some((c) => c.repair && (c.state === 'queued' || c.state === 'batched')) ||
          queue.batches().some((b) => b.repair && (b.state === 'checking' || b.state === 'publishing'))
        let openRepairPrForIntegrate: { number: number } | null | undefined = undefined
        if (hasRepairInQueue) {
          try {
            openRepairPrForIntegrate = await findOpenRepairPull(get, root)
          } catch {
            // Transient GitHub error while checking open repair PRs: hold fail-closed without destructively pruning in-flight repairs.
            beatWriter('wait')
            return { next: 'wait' as const, reason: 'open_repair_pr_check_unavailable' }
          }
        }
        const currentTipForMode =
          fleetPolicy.directRepairAfterSha && fleetPolicy.repairMode !== 'pull_request'
            ? await branchTip(get, root, config.target).catch(() => undefined)
            : undefined
        const integrateLineage = await verifyDirectRepairAfterShaLineage(
          get,
          root,
          fleetPolicy,
          currentTipForMode,
        )
        if (hasRepairInQueue && fleetPolicy.directRepairAfterSha && integrateLineage === 'unknown') {
          // Transient compare/tip outage must hold fail-closed WITHOUT destructively blocking/pruning valid in-flight direct repairs.
          beatWriter('wait')
          return { next: 'wait' as const, reason: 'direct_repair_lineage_unknown' }
        }
        const integrateRepairMode = effectiveRepairMode(fleetPolicy, true, {
          failingSha: currentTipForMode,
          hasOpenRepairPull: Boolean(openRepairPrForIntegrate),
          directRepairAfterShaLineage: integrateLineage,
        })
        const { readObservedBoardContext: readObsBeforeIntegrate } = await import('./fleet.ts')
        const priorObs = readObsBeforeIntegrate(db, repo)
        const shouldObserveTip = Boolean(
          requireTargetChecks &&
            (priorObs.stale ||
              !priorObs.context ||
              (currentTipForMode && priorObs.context.mainSha !== currentTipForMode) ||
              priorObs.context.mainState !== 'passed' ||
              (priorObs.ageMs ?? 0) >= 60_000),
        )
        const directGit = landingGit(config, extraEnv)
        const sharedPredecessorFailureCheck = requireTargetChecks
          ? async (tipSha: string) => {
              const { readObservedBoardContext, recordObservedBoardContext } = await import('./fleet.ts')
              let found: PredecessorShaFailure | null
              try {
                found = await detectFailedPredecessorLanding({
                  db,
                  repo,
                  tipSha,
                  candidatesList: queue.list(),
                  gitHasAncestor: (anc, desc) => directGit.hasAncestor(anc, desc),
                  checkSha: (s) =>
                    mainChecks(get, root, s, repo, config.target, {
                      requiredMainWorkflows: fleetPolicy.requiredMainWorkflows,
                      requiredMainChecks: fleetPolicy.requiredMainChecks,
                      serialMainWorkflows: fleetPolicy.serialMainWorkflows,
                      inspectPushRuns: true,
                    }),
                  recordOriginalShaFailure: (cid, landedSha, state, failing) =>
                    queue.recordOriginalShaFailure(cid, landedSha, state, failing),
                })
              } catch (err) {
                // Fail closed: never wipe prior persisted predecessorFailure on transient check error.
                const prior = readObservedBoardContext(db, repo)
                if (
                  !prior.stale &&
                  prior.context?.predecessorFailure &&
                  prior.context.predecessorFailure.affectedDescendants.includes(tipSha.toLowerCase())
                ) {
                  return prior.context.predecessorFailure
                }
                throw err
              }
              try {
                recordObservedBoardContext(db, repo, {
                  branch: config.target,
                  mainSha: tipSha,
                  mainState: 'pending',
                  preserveRepairPullsOnSameSha: true,
                  predecessorFailure: found ?? null,
                })
              } catch {
                // Best-effort observed predecessor failure recording.
              }
              return found
            }
          : undefined
        const runDirectIntegrate = () =>
          integrate(
            queue,
            directGit,
            async (c) => {
              await coordinate('validate_candidate', {
                repo,
                account: id,
                number: c.claim.number,
                revision: c.claim.revision,
                candidate: c.head,
                ...(c.repairBase ? { repairBase: c.repairBase } : {}),
              })
            },
            {
              maxBatchSize: config.maxBatchSize,
              pipelineDepth: config.pipelineDepth,
              continuousLanding: config.continuousLanding,
              autoReapExpiredChecks: config.autoReapExpiredChecks,
              maxAutoRework: config.maxAutoRework,
              repairMode: integrateRepairMode,
              observeTip: shouldObserveTip,
              activeSlots,
              targetChecks: requireTargetChecks
                ? async (tip) => {
                    const checked = await mainChecks(get, root, tip, repo, config.target, {
                      requiredMainWorkflows: fleetPolicy.requiredMainWorkflows,
                      requiredMainChecks: fleetPolicy.requiredMainChecks,
                      serialMainWorkflows: fleetPolicy.serialMainWorkflows,
                      inspectPushRuns: true,
                    })
                    if (checked.sha && (checked.state === 'failed' || checked.state === 'cancelled')) {
                      try {
                        const failingCheckNames = checked.problems
                          .filter((p) => !['pending', 'success', 'neutral', 'skipped'].includes(p.result.toLowerCase()))
                          .map((p) => p.name)
                        for (const landedCand of queue.list()) {
                          if (
                            (landedCand.state === 'landed' || landedCand.state === 'complete') &&
                            landedCand.landedSha === checked.sha
                          ) {
                            queue.recordOriginalShaFailure(
                              landedCand.id,
                              checked.sha,
                              checked.state === 'cancelled' ? 'cancelled' : 'failed',
                              failingCheckNames,
                            )
                          }
                        }
                      } catch {
                        // Best-effort post-merge failure audit recording.
                      }
                    }
                    if (checked.sha && checked.state && checked.state !== 'unknown') {
                      try {
                        const { recordObservedBoardContext } = await import('./fleet.ts')
                        const checkedLineage =
                          checked.state === 'failed' || checked.state === 'cancelled'
                            ? await verifyDirectRepairAfterShaLineage(get, root, fleetPolicy, checked.sha)
                            : undefined
                        recordObservedBoardContext(db, repo, {
                          branch: config.target,
                          mainSha: checked.sha,
                          mainState: checked.incomplete ? 'unknown' : checked.state,
                          preserveRepairPullsOnSameSha: true,
                          ...(fleetPolicy.directRepairAfterSha && checkedLineage
                            ? {
                                directRepairAfterSha: fleetPolicy.directRepairAfterSha,
                                directRepairAfterShaLineage: checkedLineage,
                              }
                            : {}),
                        })
                      } catch {
                        // Best-effort advisory main-status observation.
                      }
                    }
                    return checked
                  }
                : undefined,
              predecessorFailureCheck: sharedPredecessorFailureCheck,
              pendingAdvanceCheck,
              activeTrainHold,
              isOfficialTrainTip,
            },
          )

        const runOfficialTrainStep = async (turnInfo: TrainDirectTurnState): Promise<StepTrainResult> => {
          const resolvedTrain = await resolveTrainWriter()
          if (!resolvedTrain.ok) {
            return {
              action: 'disabled' as const,
              reason: resolvedTrain.reason,
            }
          }
          const trainGitEnv =
            trainWriterAuth === 'local_gh'
              ? resolvedTrain.gitEnv
              : config.remote === 'https://github.com/' + config.repo + '.git'
                ? resolvedTrain.gitEnv
                : extraEnv
          return stepTrain(db, repo, {
            get,
            root,
            policy: fleetPolicy,
            git: landingGit(config, trainGitEnv),
            writer: resolvedTrain.writer,
            readOverview: async () => {
              const ov = await overview(get, repo, repository(repo, id), { policy: fleetPolicy })
              if (!ov.truncated && ov.main.sha && ov.main.state && ov.main.state !== 'unknown') {
                try {
                  const { recordObservedBoardContext } = await import('./fleet.ts')
                  recordObservedBoardContext(db, repo, {
                    branch: ov.branch,
                    mainSha: ov.main.sha,
                    mainState: ov.main.incomplete ? 'unknown' : ov.main.state,
                    preserveRepairPullsOnSameSha: true,
                  })
                } catch {
                  // Best-effort observed main context recording.
                }
              }
              return ov
            },
            readHeadChecks: (headSha) => checks(get, root, headSha),
            readAuthority: (pulls) =>
              readEffectiveTrainAuthority(db, get, root, repo, pulls, fleetPolicy, slotsStore.list(config), {
                query: repository(repo, id),
              }),
            pendingAdvanceCheck,
            predecessorFailureCheck: sharedPredecessorFailureCheck,
            suppressNewNormalTrainStaging: turnInfo.suppressNewNormalTrainStaging,
            maxNewNormalTrains: turnInfo.remainingTrainBurstBudget,
          })
        }

        const initialTurn = evaluateTrainDirectTurn(
          db,
          repo,
          { candidates: queue.list(), batches: queue.batches() },
          fleetPolicy,
        )
        let directResult: Awaited<ReturnType<typeof integrate>>
        let trainResult: StepTrainResult | undefined
        if (initialTurn.runTrainBeforeDirect) {
          trainResult = await runOfficialTrainStep(initialTurn)
          // If a train just landed and burst budget still permits staging the next approved train,
          // stage it BEFORE direct integrate runs so direct candidates never restack on an intermediate tip.
          if (trainResult.action === 'landed_train') {
            const turnAfterLand = evaluateTrainDirectTurn(
              db,
              repo,
              { candidates: queue.list(), batches: queue.batches() },
              fleetPolicy,
            )
            if (
              !turnAfterLand.suppressNewNormalTrainStaging &&
              (turnAfterLand.remainingTrainBurstBudget === undefined || turnAfterLand.remainingTrainBurstBudget > 0)
            ) {
              const followUp = await runOfficialTrainStep(turnAfterLand)
              if (followUp.action !== 'idle' && followUp.action !== 'yielded_to_direct_queue') {
                trainResult = followUp
              }
            }
          }
          directResult = await runDirectIntegrate()
        } else {
          directResult = await runDirectIntegrate()
          const directJustMovedMain =
            directResult.next === 'landed' || directResult.next === 'recovered'
          if (
            fleetPolicy.trainPolicy &&
            fleetPolicy.trainExecution === true &&
            !directJustMovedMain &&
            !queue.batches().some((b) => b.state === 'publishing')
          ) {
            const postDirectTurn = evaluateTrainDirectTurn(
              db,
              repo,
              { candidates: queue.list(), batches: queue.batches() },
              fleetPolicy,
            )
            trainResult = await runOfficialTrainStep(postDirectTurn)
          }
        }
        if (trainResult) {
          const trainPipelineDepth = Math.max(1, Math.min(12, fleetPolicy.trainPipelineDepth ?? 1))
          const trainWantsContinue =
            trainResult.action === 'landed_train' ||
            (trainResult.action === 'failed_train' && trainResult.bisected === true) ||
            (trainResult.action === 'staged_train' &&
              (trainResult.pipelineActive ?? 1) < trainPipelineDepth)
          const elevatedNext =
            directResult.next === 'idle'
              ? trainWantsContinue
                ? ('continue' as const)
                : trainResult.action === 'staged_train' ||
                    trainResult.action === 'waiting_train_ci' ||
                    trainResult.action === 'waiting_rider_propagation' ||
                    trainResult.action === 'held_train_concurrency'
                  ? ('wait' as const)
                  : directResult.next
              : directResult.next
          beatWriter(
            trainResult.action === 'idle' || trainResult.action === 'yielded_to_direct_queue'
              ? directResult.next
              : trainResult.action,
          )
          return { ...directResult, next: elevatedNext, train: trainResult }
        }
        beatWriter(directResult.next)
        return directResult
      } catch (error) {
        writerProbeCache.delete(probeKey)
        beatWriter('error')
        throw error
      }
    }
    const agent = slot ?? process.env.BAKERY_FLEET_SLOT
    const resolved = agent ? slotsStore.resolve(agent, config) : null
    if (!agent || (!slot && process.env.BAKERY_AGENT !== agent) || resolved?.status !== 'active')
      throw Error('Use an operator-pinned worker connection.')
    if (action === 'pull_verdict') {
      if (!slot) {
        throw Error(
          'pull_verdict requires an authenticated enrolled worker slot connection; caller-supplied reviewer identities are rejected.',
        )
      }
      if (!id) throw Error('Sign in on the designated coordinator to record pull verdicts.')
      const allSlots = slotsStore.list(config)
      const authSlot = allSlots.find((s) => s.slot.toLowerCase() === slot.toLowerCase())
      if (!authSlot || authSlot.revoked) {
        throw Error('Authenticated worker slot is not active in the coordinator registry.')
      }
      const snapshot = await overview(get, repo, repository(repo, id), { policy: fleetPolicy })
      if (
        snapshot.truncated ||
        (await auth('status')).id !== id ||
        !(await designated(repo, get, coordinatorLabel()))
      ) {
        throw Error('Refresh the live PR snapshot before recording a pull verdict.')
      }
      const livePr = snapshot.pulls.find((p) => p.number === args.number)
      if (!livePr) throw Error(`Open PR #${args.number} not found in live snapshot.`)
      let autoProvRes: Awaited<ReturnType<typeof verifyAutomatedPullProvenance>> | null = null
      if (fleetPolicy.trustedAutomatedPullRules?.length) {
        const localProv = collectPullImplementerProvenance(db, repo, livePr, allSlots)
        if (!localProv.hasWorkerRecord) {
          autoProvRes = await verifyAutomatedPullProvenance(
            get,
            'repos/' + repo,
            repo,
            livePr,
            fleetPolicy,
            { query: repository(repo, id) },
          )
        }
      }
      return recordPullVerdict({
        db,
        repo,
        authenticatedSlot: authSlot,
        allSlots,
        policy: fleetPolicy,
        main: { branch: snapshot.branch, sha: snapshot.main.sha, state: snapshot.main.state },
        pr: livePr,
        automatedProvenance: autoProvRes?.verified ?? null,
        ...(autoProvRes?.matchedRule && autoProvRes.reason
          ? { automatedProvenanceReason: autoProvRes.reason }
          : {}),
        args: {
          requestId: args.requestId!,
          number: args.number!,
          kind: args.kind as PullVerdictInput['kind'],
          verdict: args.verdict as PullVerdictInput['verdict'],
          head: args.head!,
          base: args.base!,
          target: args.target!,
          summary: args.summary!,
          verifiedFiles: args.verifiedFiles!,
          checksObserved: args.checksObserved!,
          ...(args.verifiedConsumers ? { verifiedConsumers: args.verifiedConsumers } : {}),
          ...(args.failingSha ? { failingSha: args.failingSha } : {}),
          ...(args.rootCauseVerified !== undefined ? { rootCauseVerified: args.rootCauseVerified } : {}),
          ...(args.scopeBounded !== undefined ? { scopeBounded: args.scopeBounded } : {}),
          ...(args.fullCiVerified !== undefined ? { fullCiVerified: args.fullCiVerified } : {}),
          stopped: args.stopped as true,
        },
        wakeFile: args.wakeFile,
      })
    }
    const allowed = resolved.roles
    const effectiveGates = args.gates?.length
      ? allowed.filter((r) => r !== 'build' && args.gates!.includes(r))
      : allowed
    // Guard legacy workers lacking the `gates` filter (for NEW claims only; idempotent active retries stay intact):
    // if a multi-gate legacy slot has a sole specialized gate (e.g. windows + review), restrict new claims to that gate
    // instead of misassigning review; if it has multiple specialized gates, allow only unambiguous sole matching gates.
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
              const matching = unclaimed.filter((u) => allowed.includes(u))
              return matching.length === 1 && matching[0] === gate
            }
          : undefined
      : undefined
    const mainBatchFilter = async () => {
      const activeTrainBlocksNormal = Boolean(
        fleetPolicy.trainPolicy &&
          fleetPolicy.trainExecution === true &&
          activeTrainRun(db, repo),
      )
      const checkMain = Boolean(
        (fleetPolicy.requiredMainWorkflows?.length ?? 0) > 0 ||
          (fleetPolicy.requiredMainChecks?.length ?? 0) > 0 ||
          (fleetPolicy.serialMainWorkflows?.length ?? 0) > 0 ||
          fleetPolicy.requireMainChecks ||
          fleetPolicy.directVerify ||
          fleetPolicy.workflowLifecycle,
      )
      if (!checkMain) {
        return {
          batchFilter: activeTrainBlocksNormal ? (b: { repair?: boolean }) => Boolean(b.repair) : undefined,
          gateFilter: legacyGateFilter,
        }
      }
      if (!queue.batches().some((b) => b.state === 'checking' && !b.blockReason))
        return { batchFilter: undefined, gateFilter: legacyGateFilter }
      const tip = await branchTip(get, root, config.target)
      const tipChecks = await mainChecks(get, root, tip, repo, config.target, {
        requiredMainWorkflows: fleetPolicy.requiredMainWorkflows,
        requiredMainChecks: fleetPolicy.requiredMainChecks,
        serialMainWorkflows: fleetPolicy.serialMainWorkflows,
        inspectPushRuns: true,
      })
      if (tipChecks.sha !== tip || tipChecks.state === 'unknown') {
        return { batchFilter: () => false, gateFilter: legacyGateFilter }
      }
      if (tipChecks.state === 'failed' || tipChecks.state === 'cancelled') {
        const hasOpenRepairPr = Boolean(await findOpenRepairPull(get, root).catch(() => ({ number: -1 })))
        const filterLineage = await verifyDirectRepairAfterShaLineage(get, root, fleetPolicy, tip)
        if (
          effectiveRepairMode(fleetPolicy, true, {
            failingSha: tip,
            hasOpenRepairPull: hasOpenRepairPr,
            directRepairAfterShaLineage: filterLineage,
          }) === 'pull_request'
        )
          return { batchFilter: () => false, gateFilter: legacyGateFilter }
        return {
          batchFilter: (b: { repair?: boolean; repairBase?: string; parent: string }) =>
            Boolean(b.repair && b.repairBase === tip && b.parent === tip),
          gateFilter: legacyGateFilter,
        }
      }
      if (tipChecks.state === 'pending') {
        const { readObservedBoardContext: readObsForTake } = await import('./fleet.ts')
        const obsTake = readObsForTake(db, repo)
        const activePredFail =
          !obsTake.stale &&
          obsTake.context?.predecessorFailure &&
          obsTake.context.predecessorFailure.affectedDescendants.includes(tip.toLowerCase())
            ? obsTake.context.predecessorFailure
            : null
        if (activePredFail) {
          const repairAllowed =
            effectiveRepairMode(fleetPolicy, true, {
              failingSha: tip,
              hasOpenRepairPull: Boolean(await findOpenRepairPull(get, root).catch(() => ({ number: -1 }))),
              directRepairAfterShaLineage: await verifyDirectRepairAfterShaLineage(get, root, fleetPolicy, tip),
            }) !== 'pull_request'
          return {
            batchFilter: (b: { repair?: boolean; repairBase?: string; parent: string }, unclaimed: readonly string[]) => {
              if (b.repair) {
                return repairAllowed && b.parent === tip && b.repairBase === tip
              }
              return unclaimed.includes('review')
            },
            gateFilter: (b: { repair?: boolean }, gate: string, unclaimed: readonly string[]) => {
              if (legacyGateFilter && !legacyGateFilter(b, gate, unclaimed)) return false
              return Boolean(b.repair) || gate === 'review'
            },
          }
        }
        if (activeTrainBlocksNormal) {
          // Official train is about to advance main; hold new normal direct gate claims on the old base.
          return { batchFilter: () => false, gateFilter: legacyGateFilter }
        }
        const allBatches = queue.batches()
        const landedBatches = allBatches
          .filter((b) => b.state === 'landed')
          .sort((a, b) => (a.landedAt ?? 0) - (b.landedAt ?? 0))
        const latestLanded = landedBatches.length ? landedBatches[landedBatches.length - 1] : undefined
        const ownPendingTip =
          Boolean(config.continuousLanding) &&
          Boolean(latestLanded && !latestLanded.repair && latestLanded.head === tip)
        // Own landed direct repair OR official landed train pending tip (with zero active predecessor failure
        // and no active train in flight) allows 4/4 pre-verification ONLY on valid chained normal batches;
        // landing itself remains strictly held in landing.ts:publicationHold() until main push CI passes.
        const ownPendingRepairPreverify = Boolean(
          latestLanded && latestLanded.repair && latestLanded.head === tip,
        )
        const ownPendingTrainPreverify = isOfficialTrainMergedSha(db, repo, tip)
        const chainedToTip = new Set<string>()
        if (ownPendingRepairPreverify || ownPendingTrainPreverify) {
          const tipParents = new Set<string>([tip])
          let progressed = true
          while (progressed) {
            progressed = false
            for (const b of allBatches) {
              if (b.state !== 'checking' || b.blockReason || chainedToTip.has(b.id) || !tipParents.has(b.parent))
                continue
              chainedToTip.add(b.id)
              tipParents.add(b.head)
              progressed = true
            }
          }
        }
        return {
          batchFilter: (b: { id?: string; repair?: boolean }, unclaimed: readonly string[]) =>
            !b.repair &&
            (ownPendingTip ||
              ((ownPendingRepairPreverify || ownPendingTrainPreverify) && Boolean(b.id && chainedToTip.has(b.id))) ||
              unclaimed.length > 1),
          gateFilter: legacyGateFilter,
        }
      }
      if (tipChecks.state !== 'passed') {
        return { batchFilter: () => false, gateFilter: legacyGateFilter }
      }
      // passed: allow normal batches (unless an active official train will advance main first), hold obsolete repairs until integrate retires them.
      return {
        batchFilter: (b: { repair?: boolean }) => !b.repair && !activeTrainBlocksNormal,
        gateFilter: legacyGateFilter,
      }
    }
    const cancelledWait = () => ({
      next: 'wait' as const,
      aborted: true as const,
      callCancelled: true as const,
      workersAffected: false as const,
      autoResume: false as const,
    })
    const runWithWait = async (step: () => Promise<unknown>) => {
      if (args.signal?.aborted) return cancelledWait()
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
      return {
        ...(res as Record<string, unknown>),
        waitedMs: Math.max(0, Date.now() - started),
        ...(args.signal?.aborted
          ? { aborted: true as const, callCancelled: true as const, workersAffected: false as const, autoResume: false as const }
          : {}),
      }
    }
    if (action === 'work') {
      const workMode = args.mode === 'build_only' ? 'build_only' : 'auto'
      const maxPending =
        config.maxPendingCandidates ?? (config.pipelineDepth ?? 3) * (config.maxBatchSize ?? 3) * 2
      const members = team(db, repo)
      return runWithWait(async () => {
        const filters = workMode === 'build_only' ? undefined : await mainBatchFilter()
        if (args.signal?.aborted) return cancelledWait()
        return takeWork({
          queue,
          agent,
          requestId: args.requestId,
          allowed,
          maxPending,
          hasActiveReservation: () =>
            Boolean(local.request(agent, args.requestId, { allowRenewed: Boolean(slot && agent === slot) })),
          registerRole: (role) => {
            members.register({ agent, role, capabilities: allowed })
          },
          takeBuild: () =>
            coordinate(
              'take_build',
              { repo, account: id, requestId: args.requestId, dispatchedAt: args.dispatchedAt, signal: args.signal },
              agent,
            ),
          takeRepair: () =>
            coordinate(
              'take_build',
              {
                repo,
                account: id,
                requestId: args.requestId,
                repairOnly: true,
                dispatchedAt: args.dispatchedAt,
                signal: args.signal,
              },
              agent,
            ),
          batchFilter: filters?.batchFilter,
          gateFilter: filters?.gateFilter ?? legacyGateFilter,
          requestedGates: args.gates,
          mode: workMode,
          targetHead: args.head,
          dispatchedAt: args.dispatchedAt,
        })
      })
    }
    if (action === 'candidate_take') {
      return runWithWait(async () => {
        const filters = await mainBatchFilter()
        if (args.signal?.aborted) return cancelledWait()
        return takeCandidate(queue, agent, args.requestId, effectiveGates, filters.batchFilter, filters.gateFilter, {
          targetHead: args.head,
          dispatchedAt: args.dispatchedAt,
        })
      })
    }
    if (action === 'candidate_renew') return queue.renew(agent, args.fence, args.head, args.progress)
    if (!args.stopped) throw Error('Confirm the worker stopped.')
    if (action === 'candidate_acceptance') {
      if (!slot || (!fleetPolicy.directVerify && !fleetPolicy.workflowLifecycle))
        throw Error('Use an authenticated verifier on a direct-verification repository.')
      const { acceptDirect } = await import('./direct.ts')
      return acceptDirect(
        queue,
        {
          number: args.number!,
          head: args.head!,
          landed: args.landed!,
          count: args.count!,
          evidence: args.evidence!,
          issueDigest: args.issueDigest!,
          revalidate: args.revalidate,
          reverifyOnDescendant: args.reverifyOnDescendant,
          gate: args.gate,
          verifiedConsumers: args.verifiedConsumers,
        },
        slot,
        get,
        {
          repo,
          branch: fleetPolicy.branch,
          requiredMainWorkflows: fleetPolicy.requiredMainWorkflows,
          requiredMainChecks: fleetPolicy.requiredMainChecks,
          allowedGates: allowed.filter((r) => r !== 'build'),
        },
      )
    }
    if (action === 'candidate_recover') return queue.recover(agent, args.requestId)
    if (action === 'candidate_report')
      return queue.report(agent, args.fence, args.head, args.verdict, args.count, args.evidence, {
        timings: args.timings,
        permitWaitMs: args.permitWaitMs,
        cache: args.cache,
        failure: args.failure,
        verifiedConsumers: args.verifiedConsumers,
      })
    if (action === 'candidate_withdraw') {
      queue.withdraw(args.candidate, agent)
      recordWakeEvent(db, repo, 'slot_released', { slot: agent, reason: 'candidate_withdraw' }, { wakeFile: args.wakeFile })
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
    if (claim.delivery === 'pull_request') {
      throw Error(
        'This repair reservation is restricted to an isolated PR (repairMode="pull_request"). Open a PR for independent review, CI, and approval instead of calling candidate_submit.',
      )
    }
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
    // Read-only candidate object fetch and inspection run asynchronously outside the single-writer
    // SQLite lock so slow remote fetches never block bakery-host HTTP requests or trigger
    // `database is locked` in bakery integrate. Anchor local negotiation ref to live tip BEFORE
    // fetching the candidate commit so git advertises `have <tip>` and fetches only a small delta pack.
    const tip = await git.tipAsync()
    await git.ensureLocalCommitAsync(tip, 'fetch_target')
    await git.anchorTipIfNewerAsync(tip)
    const inspectedFiles = await git.inspectAsync(args.head, claim, args.base)
    await git.isAncestorAsync(args.base, tip)
    await verifySubmittedBaseAfterLandedOverlaps({
      landedCandidates: queue.list(),
      claimNumber: claim.number,
      claimPaths: claim.scope.paths,
      claimDevices: claim.scope.devices,
      inspectedFiles,
      baseSha: args.base,
      tipSha: tip,
      targetBranch: config.target,
      hasAncestorAsync: async (a, d) => {
        try {
          await git.isAncestorAsync(a, d)
          return true
        } catch (err) {
          if (err && typeof err === 'object' && (err as { name?: string }).name === 'GitTransientError') {
            throw err
          }
          return false
        }
      },
    })
    const liveIssue = row(await get(root + '/issues/' + args.number))
    const repairLabel = isRepairLabels(liveIssue.labels)
    if (args.repair && !repairLabel)
      throw Error('Repair submissions require a bakery:repair issue (never apply audit-only labels like queue: repair).')
    const submitLineage =
      args.repair || repairLabel
        ? await verifyDirectRepairAfterShaLineage(get, root, fleetPolicy, tip)
        : undefined
    const submitRepairMode = effectiveRepairMode(fleetPolicy, true, {
      failingSha: tip,
      hasOpenRepairPull: Boolean(args.repair || repairLabel ? await findOpenRepairPull(get, root) : false),
      directRepairAfterShaLineage: submitLineage,
    })
    if (submitRepairMode === 'pull_request' && (args.repair || repairLabel)) {
      throw Error(
        'Repository policy requires failing-main repairs to land via an isolated PR (repairMode="pull_request", directRepairAfterSha' +
          (submitLineage ? ` lineage=${submitLineage}` : '') +
          ', or open repair PR). Direct candidate_submit is blocked.',
      )
    }
    let repair = false
    let repairBase: string | undefined
    if (args.repair || repairLabel) {
      const tipChecks = await mainChecks(get, root, tip, repo, config.target, {
        requiredMainWorkflows: fleetPolicy.requiredMainWorkflows,
        requiredMainChecks: fleetPolicy.requiredMainChecks,
      })
      const { readObservedBoardContext: readObsForSubmit } = await import('./fleet.ts')
      const obsSubmit = readObsForSubmit(db, repo)
      const activePredFailSubmit =
        tipChecks.sha === tip &&
        (tipChecks.state === 'pending' || tipChecks.state === 'failed' || tipChecks.state === 'cancelled') &&
        !obsSubmit.stale &&
        obsSubmit.context?.predecessorFailure &&
        obsSubmit.context.predecessorFailure.affectedDescendants.includes(tip.toLowerCase())
          ? obsSubmit.context.predecessorFailure
          : null
      if (
        (tipChecks.sha === tip && (tipChecks.state === 'failed' || tipChecks.state === 'cancelled')) ||
        (tipChecks.sha === tip && tipChecks.state === 'pending' && activePredFailSubmit)
      ) {
        if (args.base !== tip) throw Error('Repair candidate must be based on the current main SHA.')
        const matchesTip = isEligibleRepairIssue(liveIssue, tip, 'direct')
        const matchesPred = activePredFailSubmit
          ? isEligibleRepairIssue(liveIssue, activePredFailSubmit.sha, 'direct')
          : false
        if (!matchesTip && !matchesPred)
          throw Error(
            'Direct repair candidate requires a bakery:repair issue declaring repair { failingSha, repro, verify } matching failing ' +
              config.target +
              ' ' +
              (activePredFailSubmit?.sha ?? tip).slice(0, 7) +
              '.',
          )
        repair = true
        // Always pin repairBase to `tip` (exact branch base) so queue/candidates/landing share one atomic key.
        repairBase = tip
      } else if (args.repair) {
        throw Error('Main CI is not failing; submit without repair mode.')
      }
    }
    const core = repair || isCoreScope(claim.scope.paths, claim.scope.devices, fleetPolicy.corePaths)
    return {
      id: queue.submit(claim, args.head, args.base, { core, repair, repairBase, files: inspectedFiles }),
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
      if (board.stale === true && board.rateLimited)
        throw new GitHubRateLimitError(board.error, board.retryAfterSec)
      if (board.stale === true && board.transient)
        throw new GitHubTransientError(board.error, board.retryAfterSec)
      return buildTeamView(board, cursor)
    }
    if (!agent || !id) throw Error('Use bakery agent NAME and sign in on the coordinator.')
    if (action === 'register')
      return members.register({ agent, role: args.role, capabilities: args.capabilities })
    if (action === 'recover' && args.stopped) {
      const recovered = members.recover(agent, args.requestId, args.kind)
      recordWakeEvent(db, repo, 'slot_released', { slot: agent, reason: 'recover' }, { wakeFile: args.wakeFile })
      return recovered
    }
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
        if (!policy.workflowLifecycle || !(await designated(repo, get, coordinatorLabel())) || !owned())
          throw Error('Worker changed.')
      },
      add: (path, name) => createLabel(id, path, { labels: [name] }),
      remove: (path, name) => removeStage(id, path, name),
    }
    const patch = async (path, status) => {
      if (!policy.workflowLifecycle || !(await designated(repo, get, coordinatorLabel())) || !owned())
        throw Error('Worker changed.')
      return patchStatus(id, path, status)
    }
    if (action === 'submit') {
      if (!args.stopped) throw Error('Confirm the worker stopped.')
      if (!args.evidence?.trim()) throw Error('Evidence is required before handing off.')
      const pullNumber = args.pull ?? args.number
      if (
        !Number.isSafeInteger(pullNumber) ||
        pullNumber < 1 ||
        !Number.isSafeInteger(args.number) ||
        args.number < 1 ||
        !args.fence ||
        !args.head ||
        !args.base
      )
        throw Error('Submit requires number, pull, head, base, fence, evidence, and stopped: true.')
      const replayed = members.replaySubmit(
        agent,
        args.number,
        args.fence,
        pullNumber,
        args.head,
        args.base,
        args.evidence,
        args.author,
      )
      if (replayed) {
        return {
          ...replayed,
          released: true as const,
          idempotent: true as const,
          ...(replayed.repair || replayed.delivery === 'pull_request' || Boolean(slot)
            ? {
                next: 'await_pr_review_and_ci' as const,
                requiresIndependentReview: true as const,
                requiresFreshCi: true as const,
                requiresApproval: true as const,
              }
            : {}),
        }
      }
      if (!slot) members.member(agent)
      const claim = owned()
      if (!claim || claim.expires <= Date.now())
        throw Error('An active reservation and an explicitly linked PR are required.')
      const isVerifiedPrHandoff = Boolean(claim.repairBase || claim.delivery === 'pull_request' || slot)
      if (isVerifiedPrHandoff) {
        if (
          (await auth('status')).id !== id ||
          !(await designated(repo, get, coordinatorLabel()))
        )
          throw Error('Refresh the coordinator and PR evidence.')
        const [pr, repoMeta] = await Promise.all([
          get(root + '/pulls/' + pullNumber),
          claim.repairBase && !policy.branch ? get(root) : Promise.resolve(null),
        ])
        if (!pr || pr.state !== 'open' || pr.number !== pullNumber)
          throw Error('PR #' + pullNumber + ' is not open. Refresh before handing off.')
        const headRepo = String(pr.head?.repo?.full_name ?? '').toLowerCase()
        if (headRepo !== repo)
          throw Error('PR handoff requires a same-repository branch.')
        const prAuthor = String(pr.user?.login ?? '').trim()
        if (!prAuthor) throw Error('PR author could not be verified.')
        if (args.author?.trim() && prAuthor.toLowerCase() !== args.author.trim().toLowerCase())
          throw Error('PR author mismatch. Verify PR ownership before handing off.')
        const configuredAuthors = (policy.allowedPullEditAuthors ?? [])
          .map((a) => a.trim().toLowerCase())
          .filter(Boolean)
        const allowedAuthors =
          !readOnly && statusInfo.login
            ? new Set([String(statusInfo.login).toLowerCase(), ...configuredAuthors])
            : new Set(configuredAuthors.length ? configuredAuthors : [repo.split('/')[0].toLowerCase()])
        if (!allowedAuthors.has(prAuthor.toLowerCase()))
          throw Error(
            'PR author (' +
              prAuthor +
              ') is not authorized for this worker handoff. Configure allowedPullEditAuthors if a distinct bot/login opens PRs.',
          )
        const assignees: { login?: string }[] = Array.isArray(pr.assignees) ? pr.assignees : []
        const foreignAssignee = assignees.find(
          (a) => a?.login && String(a.login).toLowerCase() !== prAuthor.toLowerCase(),
        )
        if (foreignAssignee)
          throw Error('PR is assigned to another owner (' + foreignAssignee.login + '). Reconcile before handing off.')
        if (pr.head?.sha !== args.head)
          throw Error('PR head changed. Refresh before handing off.')
        const targetBranch = String(pr.base?.ref ?? '')
        const expectedBranch = policy.branch ?? String(repoMeta?.default_branch ?? 'main')
        const targetTip = await branchTip(get, root, targetBranch)
        if (claim.repairBase) {
          if (targetBranch !== expectedBranch)
            throw Error('Repair PR must target default branch ' + expectedBranch + '.')
          if (args.base !== claim.repairBase || targetTip !== claim.repairBase)
            throw Error('Failing main SHA changed before PR handoff. Reconcile before submitting.')
          if (args.head === args.base)
            throw Error('Repair PR must contain at least one commit ahead of ' + args.base.slice(0, 7) + '.')
          const cmp = await get(
            root + '/compare/' + encodeURIComponent(args.base) + '...' + encodeURIComponent(args.head) + '?per_page=1',
          )
          if (cmp?.status !== 'ahead' || cmp?.merge_base_commit?.sha !== args.base)
            throw Error('Repair PR head must be strictly based on failing main ' + args.base.slice(0, 7) + '.')
        } else if (args.base !== targetTip && args.base !== pr.base?.sha) {
          throw Error('PR base changed. Refresh before handing off.')
        }
        // Issue link proof: match explicit closing keyword in PR body first, falling back to GraphQL closingIssuesReferences.
        let linkedIssues = extractClosingIssueNumbers(pr.body, repo)
        if (!linkedIssues.includes(args.number)) {
          try {
            const linkedGql = await repository(repo, id)(
              'pullRequest(number:' +
                pullNumber +
                '){closingIssuesReferences(first:50){nodes{number repository{nameWithOwner}}}}',
            )
            const nodes: { number: number; repository?: { nameWithOwner?: string } }[] =
              linkedGql?.pullRequest?.closingIssuesReferences?.nodes ?? []
            linkedIssues = [
              ...new Set([
                ...linkedIssues,
                ...nodes
                  .filter((n) => !n.repository?.nameWithOwner || n.repository.nameWithOwner.toLowerCase() === repo)
                  .map((n) => n.number),
              ]),
            ]
          } catch {
            // Stay fail-closed when GraphQL fallback is unavailable and PR body lacks closing keyword.
          }
        }
        if (!linkedIssues.includes(args.number))
          throw Error(
            'PR #' +
              pullNumber +
              ' must explicitly link issue #' +
              args.number +
              ' (for example "Fixes #' +
              args.number +
              '") before handoff.',
          )
        // Label proof (repair PRs must carry bakery:repair, never audit-only queue: repair, and never excluded labels).
        const prLabels: string[] = Array.isArray(pr.labels)
          ? pr.labels.map((l: { name?: unknown }) => String(l?.name ?? '').trim()).filter(Boolean)
          : []
        if (isExcludedPull(prLabels, policy))
          throw Error('PR #' + pullNumber + ' carries an excluded label and cannot be handed off.')
        if (claim.repairBase || claim.delivery === 'pull_request') {
          if (prLabels.some((l) => /^queue:\s*repair$/i.test(l)))
            throw Error('Remove audit-only label "queue: repair" from PR #' + pullNumber + '; use "bakery:repair" only.')
          if (!prLabels.some((l) => l.toLowerCase() === 'bakery:repair'))
            throw Error('Repair PR #' + pullNumber + ' must carry the "bakery:repair" label before handoff.')
          const duplicateRepair = await findOpenRepairPull(get, root, pullNumber)
          if (duplicateRepair)
            throw Error('Duplicate repair PR #' + duplicateRepair.number + ' is already open.')
        }
        // Scope proof: every changed file (including renames) must lie inside declared claim.scope.paths.
        const expectedFileCount = Number(pr.changed_files ?? 0)
        if (!Number.isFinite(expectedFileCount) || expectedFileCount <= 0 || expectedFileCount > 300)
          throw Error('Unable to verify PR changed files within declared scope (changed_files=' + expectedFileCount + ').')
        const prFiles: { filename?: unknown; previous_filename?: unknown }[] = []
        for (let page = 1; page <= 3; page++) {
          const pageFiles = await get(root + '/pulls/' + pullNumber + '/files?per_page=100&page=' + page)
          if (!Array.isArray(pageFiles)) throw Error('Malformed PR files response.')
          prFiles.push(...pageFiles)
          if (pageFiles.length < 100) break
        }
        if (prFiles.length !== expectedFileCount)
          throw Error('Incomplete PR file list while verifying declared scope.')
        const changedFiles: string[] = []
        const outOfScope: string[] = []
        for (const f of prFiles) {
          if (typeof f?.filename !== 'string' || !f.filename.trim())
            throw Error('Unable to verify PR changed files within declared scope.')
          for (const name of [f.filename, f.previous_filename]) {
            if (name == null) continue
            if (typeof name !== 'string' || !name.trim())
              throw Error('Unable to verify PR changed files within declared scope.')
            changedFiles.push(name)
            if (!pathWithinScope(name, claim.scope.paths)) outOfScope.push(name)
          }
        }
        if (outOfScope.length)
          throw Error(
            'PR #' +
              pullNumber +
              ' modifies files outside declared scope: ' +
              [...new Set(outOfScope)].slice(0, 8).join(', '),
          )
        // TOCTOU recheck immediately before recording handoff & releasing reservation.
        const [prAfter, tipAfter] = await Promise.all([
          get(root + '/pulls/' + pullNumber),
          claim.repairBase ? branchTip(get, root, targetBranch) : Promise.resolve(targetTip),
        ])
        const prAfterLabels: string[] = Array.isArray(prAfter?.labels)
          ? prAfter.labels.map((l: { name?: unknown }) => String(l?.name ?? '').trim()).filter(Boolean)
          : []
        const prAfterAssignees: { login?: string }[] = Array.isArray(prAfter?.assignees) ? prAfter.assignees : []
        const prAfterForeignAssignee = prAfterAssignees.some(
          (a) => a?.login && String(a.login).toLowerCase() !== prAuthor.toLowerCase(),
        )
        if (
          !prAfter ||
          prAfter.state !== 'open' ||
          prAfter.head?.sha !== args.head ||
          prAfter.base?.ref !== targetBranch ||
          String(prAfter.head?.repo?.full_name ?? '').toLowerCase() !== repo ||
          Number(prAfter.changed_files ?? 0) !== expectedFileCount ||
          prAfterForeignAssignee ||
          (claim.repairBase && tipAfter !== claim.repairBase) ||
          String(prAfter.user?.login ?? '').trim().toLowerCase() !== prAuthor.toLowerCase() ||
          String(prAfter.body ?? '') !== String(pr.body ?? '') ||
          JSON.stringify([...prAfterLabels].sort()) !== JSON.stringify([...prLabels].sort()) ||
          (await auth('status')).id !== id ||
          !(await designated(repo, get, coordinatorLabel()))
        )
          throw Error('PR changed during handoff verification. Refresh and retry.')
        if (!readOnly && policy.workflowLifecycle && claim.started) {
          await advance(repo, claim, 'In review', get, patch)
          await moveStage(repo, claim.number, 'running', 'review', io, claim)
        }
        const saved = members.submit(
          agent,
          args.number,
          args.fence,
          { number: pullNumber, head: args.head, base: args.base, issues: linkedIssues, labels: prLabels },
          args.evidence,
          {
            author: prAuthor,
            repair: Boolean(claim.repairBase),
            repairBase: claim.repairBase,
            delivery: claim.delivery,
            files: [...new Set(changedFiles)],
            labels: prLabels,
          },
        )
        recordWakeEvent(db, repo, 'slot_released', { slot: agent, number: args.number, reason: 'submit' }, { wakeFile: args.wakeFile })
        return {
          ...saved,
          released: true as const,
          next: 'await_pr_review_and_ci' as const,
          requiresIndependentReview: true as const,
          requiresFreshCi: true as const,
          requiresApproval: true as const,
        }
      }
      // Legacy non-fleet, non-repair local MCP submit path.
      const snapshot = await overview(get, repo, repository(repo, id))
      if (
        snapshot.truncated ||
        (await auth('status')).id !== id ||
        !(await designated(repo, get, coordinatorLabel()))
      )
        throw Error('Refresh the coordinator and PR evidence.')
      const pull = snapshot.pulls.find((p) => p.number === pullNumber)
      if (!pull) throw Error('Refresh the linked PR.')
      if (pull.head !== args.head || pull.base !== args.base)
        throw Error('PR changed. Refresh before handing off.')
      if (claim && policy.workflowLifecycle) {
        if (!claim.started || !pull.issues.includes(args.number))
          throw Error('Start work and link the PR before handoff.')
        await advance(repo, claim, 'In review', get, patch)
        await moveStage(repo, claim.number, 'running', 'review', io, claim)
      }
      const legacySaved = members.submit(agent, args.number, args.fence, pull, args.evidence)
      recordWakeEvent(db, repo, 'slot_released', { slot: agent, number: args.number, reason: 'submit' }, { wakeFile: args.wakeFile })
      return legacySaved
    }
    const worker = members.member(agent)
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
      if (!policy.workflowLifecycle || claim.started) return claim
      if (!claim.starting) claim = local.started(claim)
      await advance(repo, claim, 'In progress', get, patch)
      const updated = await moveStage(repo, claim.number, 'ready', 'running', io, claim)
      claim = local.started(claim, updated.updated_at)
      await validate()
      return claim
    }
    if (action === 'verify_main') {
      if (!policy.workflowLifecycle || worker.role !== 'verify')
        throw Error('Independent verifier on a workflow-lifecycle repository required.')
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
      const defaultBranch = policy.branch ?? (await get(root)).default_branch ?? 'main'
      const guard = async () => {
        if (
          !(await designated(repo, get, coordinatorLabel())) ||
          (await get(root + '/branches/' + encodeURIComponent(defaultBranch))).commit.sha !== main
        )
          throw Error('Coordinator or default branch changed.')
      }
      const read = boundRead(repo, get, members.task(issue))
      await completeDelivery(
        { repo, issue, number, head, base, main, revision },
        read,
        async (path, value) => {
          await guard()
          return patchStatus(id, path, value)
        },
        {
          repo,
          branch: defaultBranch,
          requiredMainChecks: policy.requiredMainChecks,
          trainBranchPattern: policy.trainBranchPattern,
        },
      )
      const updated = await moveStage(repo, issue, 'review', 'verified', { ...io, guard, get: read })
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
      if (board.stale === true && board.rateLimited)
        throw new GitHubRateLimitError(board.error, board.retryAfterSec)
      if (board.stale === true && board.transient)
        throw new GitHubTransientError(board.error, board.retryAfterSec)
      if (board.stale === true || board.truncated || !board.team) throw Error('Refresh the live coordinator.')
      const deliveries: { issue: number; result?: unknown; blocked?: string }[] = []
      if (!board.runtime.staleSession && policy.workflowLifecycle && board.main.state === 'passed' && board.team.awaitingMain.length) {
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
        if (board.stale === true && board.rateLimited)
          throw new GitHubRateLimitError(board.error, board.retryAfterSec)
        if (board.stale === true && board.transient)
          throw new GitHubTransientError(board.error, board.retryAfterSec)
        if (board.stale === true || board.truncated || !board.team)
          throw Error('Refresh after reconciliation.')
      }
      const enrolledDefault = board.direct ? board.direct.slots.filter((s) => !s.revoked).length : 0
      const frameLimit = args.limit ?? (enrolledDefault > 6 ? Math.min(32, enrolledDefault) : 6)
      return {
        ...frame(board, frameLimit, readOnly, { canEditPull }),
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
      if (claim.repairBase && base !== claim.repairBase)
        throw Error('Failing main SHA changed before execution. Stop repair worker and reconcile.')
      const issue = row(await get(root + '/issues/' + reserved.number))
      if (
        issue.repo.toLowerCase() !== repo ||
        !matchesTask(issue, claim) ||
        issue.revision !== claim.revision ||
        issue.group === 'Closed' ||
        issue.stage === 'Blocked' ||
        issue.workflow !== (policy.workflowLifecycle ? 'running' : 'ready') ||
        !local.list().some((c) => c.owner === agent && c.fence === claim.fence && c.expires > Date.now())
      )
        throw Error('Assignment changed before execution.')
      if (claim.delivery === 'pull_request' && claim.repairBase) {
        return {
          next: 'implement_repair_pr' as const,
          delivery: 'pull_request' as const,
          repair: true as const,
          repairBase: claim.repairBase,
          directLandingBlocked: true as const,
          repo,
          issue,
          claim,
          branch,
          base,
          ...(issue.scope?.repair ? { repro: issue.scope.repair.repro, verify: issue.scope.repair.verify } : {}),
          instructions:
            'Isolated repair PR only: branch from ' +
            branch +
            ' ' +
            claim.repairBase.slice(0, 7) +
            ', keep edits strictly inside declared scope paths, open a PR labeled bakery:repair referencing Fixes #' +
            issue.number +
            ' (never apply audit-only labels such as queue: repair) targeting ' +
            branch +
            ', stop work, and call bakery_submit({ number, pull, head, base, fence, evidence, stopped: true }) to idempotently hand off the PR and release your claim. Do NOT call bakery_candidate_submit or push directly to ' +
            branch +
            '. Existing independent PR review, CI, and approval remain required.',
        }
      }
      return { next: 'implement', issue, claim, branch, base }
    }
    if ((action === 'take' && worker.role === 'implement') || action === 'take_build') {
      const { candidates: createQueue } = await import('./candidates.ts')
      const checkReceipts = createQueue(db, repo).receipts()
      if (checkReceipts.some((r) => r.request === args.requestId))
        throw Error('Reconcile the prior assignment.')
      if (checkReceipts.some((r) => r.agent === agent && r.outcome === 'active'))
        throw Error('Finish active work first.')
      let board = await loadBoard(undefined, { linksOnly: true })
      if (args.signal?.aborted) {
        return {
          next: 'wait' as const,
          aborted: true as const,
          callCancelled: true as const,
          workersAffected: false as const,
          autoResume: false as const,
        }
      }
      if (board.stale === true) {
        if (board.rateLimited) throw new GitHubRateLimitError(board.error, board.retryAfterSec)
        if (board.transient) throw new GitHubTransientError(board.error, board.retryAfterSec)
        throw Error('Refresh before taking work.')
      }
      if (board.truncated || !board.team) throw Error('Refresh before taking work.')
      const current = local.list().find((r) => r.owner === agent)
      const primaryBlockerOnBoard = board.recovery?.main?.primaryBlocker
      const predecessorBrokenOnBoard =
        primaryBlockerOnBoard?.kind === 'predecessor_main_ci' ? primaryBlockerOnBoard : null
      const mainBroken =
        board.main.state === 'failed' ||
        board.main.state === 'cancelled' ||
        Boolean(predecessorBrokenOnBoard)
      const hasOpenRepairPrOnBoard = board.pulls.some((p) => isRepairLabels(p.labels))
      const takeBuildLineage = mainBroken
        ? await verifyDirectRepairAfterShaLineage(get, root, policy, board.main.sha)
        : undefined
      const repairMode = effectiveRepairMode(policy, isDirectFleet(board.direct) || directLanding, {
        failingSha: board.main.sha,
        hasOpenRepairPull: hasOpenRepairPrOnBoard,
        directRepairAfterShaLineage: takeBuildLineage,
      })
      if (!current && (board.main.state === 'failed' || board.main.state === 'cancelled') && repairMode === 'direct') {
        const failedMainSha = board.main.sha
        const heldOnlyByPrOverlap =
          !board.ready.some((r) => isEligibleRepairIssue(r, failedMainSha, 'direct')) &&
          board.held.some(
            (h) =>
              typeof h.reason === 'string' &&
              h.reason.startsWith('Check overlap with PR ') &&
              isEligibleRepairIssue(h as unknown as Ticket, failedMainSha, 'direct'),
          )
        if (heldOnlyByPrOverlap) {
          // Reload full board with verified PR labels so direct-repair idle-PR overlap bypass never runs on linksOnly.
          const fullBoard = await loadBoard()
          if (fullBoard.stale === true) {
            if (fullBoard.rateLimited) throw new GitHubRateLimitError(fullBoard.error, fullBoard.retryAfterSec)
            if (fullBoard.transient) throw new GitHubTransientError(fullBoard.error, fullBoard.retryAfterSec)
            throw Error('Refresh before taking work.')
          }
          if (fullBoard.truncated || !fullBoard.team) throw Error('Refresh before taking work.')
          board = fullBoard
        }
      }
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
        const activeRepairRes = local
          .list()
          .find((c) => !c.candidate && c.repairBase === board.main.sha)
        if (activeRepairRes) {
          return {
            next: 'wait',
            reason:
              'Repair reservation already active on #' +
              activeRepairRes.number +
              ' for failing ' +
              board.branch +
              ' ' +
              board.main.sha.slice(0, 7) +
              '.',
          }
        }
        const activeRepairPr = await findOpenRepairPull(get, root)
        if (activeRepairPr) {
          return {
            next: 'wait',
            reason:
              'Repair PR #' +
              activeRepairPr.number +
              ' is already open for failing ' +
              board.branch +
              ' ' +
              board.main.sha.slice(0, 7) +
              '; preserve independent review, CI, and approval without duplicating.',
          }
        }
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
              (!mainBroken ||
                isEligibleRepairIssue(r, board.main.sha, repairMode) ||
                (predecessorBrokenOnBoard
                  ? isEligibleRepairIssue(r, predecessorBrokenOnBoard.sha, repairMode)
                  : false)) &&
              (!r.assign || worker.capabilities.includes(r.assign)) &&
              r.scope.devices.every((d) => worker.capabilities.includes(d)),
          )
      if (!current && mainBroken && !candidates.length) {
        return {
          next: 'wait',
          reason:
            repairMode === 'pull_request'
              ? 'Main CI is ' +
                board.main.state +
                ' on ' +
                board.main.sha.slice(0, 7) +
                '. Open a single scoped bakery:repair issue declaring repair { failingSha, repro, verify } for ' +
                board.main.sha.slice(0, 7) +
                ' to reserve an isolated repair PR (normal work and direct integration remain blocked).'
              : 'Main CI is ' +
                board.main.state +
                ' on ' +
                board.main.sha.slice(0, 7) +
                '. Open a scoped bakery:repair issue before claiming normal work.',
        }
      }
      for (const issue of candidates) {
        if (!current && local.list().some((c) => c.number === issue.number)) continue
        const claimAsRepair = Boolean(current?.repairBase || mainBroken)
        const claimRepairBase = current?.repairBase ?? (mainBroken ? board.main.sha : undefined)
        const claimDelivery: RepairMode | undefined =
          current?.delivery ?? (claimAsRepair ? repairMode : undefined)
        try {
          const claim = await coordinate(
            'claim',
            {
              repo,
              account: id,
              number: issue.number,
              revision: issue.revision,
              scope: issue.scope,
              owner: agent,
              requestId: args.requestId,
              dispatchedAt: args.dispatchedAt,
              ...(claimRepairBase ? { repairBase: claimRepairBase } : {}),
              ...(claimDelivery ? { delivery: claimDelivery } : {}),
            },
            slot,
          )
          const resolvedDelivery = (claim as Claim).delivery ?? claimDelivery
          const resolvedRepairBase = (claim as Claim).repairBase ?? claimRepairBase
          if (resolvedDelivery === 'pull_request' && resolvedRepairBase) {
            return {
              next: 'implement_repair_pr' as const,
              delivery: 'pull_request' as const,
              repair: true as const,
              repairBase: resolvedRepairBase,
              directLandingBlocked: true as const,
              repo,
              issue,
              claim,
              base: resolvedRepairBase,
              branch: board.branch,
              ...(issue.scope?.repair ? { repro: issue.scope.repair.repro, verify: issue.scope.repair.verify } : {}),
              instructions:
                'Isolated repair PR only: branch from ' +
                board.branch +
                ' ' +
                resolvedRepairBase.slice(0, 7) +
                ', keep edits strictly inside declared scope paths, open a PR labeled bakery:repair referencing Fixes #' +
                issue.number +
                ' (never apply audit-only labels such as queue: repair) targeting ' +
                board.branch +
                ', stop work, and call bakery_submit({ number, pull, head, base, fence, evidence, stopped: true }) to idempotently hand off the PR and release your claim. Do NOT call bakery_candidate_submit or push directly to ' +
                board.branch +
                '. Existing independent PR review, CI, and approval remain required.',
            }
          }
          const rework =
            action === 'take_build'
              ? createQueue(db, repo).reworkInfo(issue.number)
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
          if (
            !current &&
            typeof error?.message === 'string' &&
            (error.message.startsWith('Repair reservation already active') ||
              error.message.startsWith('Repair PR #') ||
              error.message.startsWith('Repair candidate already active'))
          )
            return { next: 'wait', reason: error.message }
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
        if (!check) return { next: 'wait' }
        const pull = snapshot.pulls.find((p) => p.number === check.number)
        return {
          next: 'verify',
          readOnly: true,
          check,
          toolPreflight: buildPullToolPreflight(check.head, policy.toolCacheRules, {
            prBaseSha: pull?.prBaseSha,
            targetSha: pull?.base ?? check.base,
          }),
        }
      } catch (error) {
        if (error.message === capacityFull) return { next: 'wait', reason: capacityFull }
        throw error
      }
    }
    if (!args.stopped) throw Error('Confirm the worker stopped.')
    const pull = snapshot.pulls.find((p) => p.number === (args.pull ?? args.number))
    if (!pull) throw Error('Refresh the linked PR.')
    if (action === 'report_check') {
      const reported = members.finish(agent, args.fence, args.verdict, args.evidence, pull)
      recordWakeEvent(db, repo, 'slot_released', { slot: agent, number: pull.number, reason: 'report_check' }, { wakeFile: args.wakeFile })
      return reported
    }
    if (pull.head !== args.head || pull.base !== args.base)
      throw Error('PR changed. Refresh before handing off.')
    if (action === 'refresh_handoff')
      return members.refresh(agent, args.number, args.previousHead, pull, args.evidence)
    throw Error('Unknown team action.')
  }
  if (action === 'claim_pull' || action === 'renew_pull' || action === 'finish_pull') {
    const ledger = inspections(db, repo)
    const { number, fence, outcome, evidence, owner, requestId, head, base, author, paths, newHead } = args
    const pullMode: InspectionMode =
      args.mode === 'edit' || args.mode === 'replace_from_main' ? args.mode : 'inspect'
    const isWritePullMode = isWriteInspectionMode(pullMode)
    if (action === 'finish_pull' && !args.stopped) throw Error('Confirm the worker has stopped.')
    if (releasingPull) {
      if (args.inheritedFailure !== undefined)
        throw Error('inheritedFailure attestation is only valid for blocked or inspected PR outcomes.')
      const finished = ledger.finish({ number, fence, owner, requestId, stopped: true, outcome, evidence })
      recordWakeEvent(db, repo, 'slot_released', { number, reason: 'finish_pull_released' }, { wakeFile: args.wakeFile })
      return finished
    }
    if (!id) throw Error('Sign in to verify the pull request.')
    if (action === 'renew_pull') {
      const prior = ledger.peek(number)
      if (!prior || prior.outcome !== 'active' || prior.expires <= Date.now())
        throw Error('Stale PR reservation. Reconcile before renewing.')
      const priorWrite = isWriteInspectionMode(prior.mode)
      if (priorWrite && readOnly && !directLanding)
        throw Error('Read-only installation. Use reservations and planning only.')
      if (!fence || prior.fence !== fence)
        throw Error('Stale PR reservation fence. Reconcile before renewing.')
      if (!owner || prior.owner !== owner)
        throw Error('Owner does not hold this PR reservation.')
      if (!args.progress)
        throw Error('Sanitized progress evidence is required to renew a PR reservation.')
      const cleanProgress = progressReportSchema.parse(args.progress)
      if ((prior.renewals ?? 0) >= MAX_PULL_RENEWALS)
        throw Error('PR reservation renewal limit reached. Finish or release and reconcile.')
      if (prior.head !== head || prior.base !== base)
        throw Error('PR changed. Refresh before renewing.')
      if (!priorWrite && paths?.length)
        throw Error('Read-only PR inspection renewal does not accept edit paths.')
      const normalizedPaths = priorWrite ? normalizeEditPaths(paths) : undefined
      if (
        priorWrite &&
        (!Array.isArray(prior.paths) ||
          prior.paths.length !== normalizedPaths!.length ||
          prior.paths.some((p, idx) => p !== normalizedPaths![idx]))
      )
        throw Error('PR edit paths mismatch. Refresh before renewing.')
      const pr = await get(root + '/pulls/' + number)
      if (pr.state !== 'open' || pr.number !== number || (await auth('status')).id !== id)
        throw Error('PR or account changed. Reconcile before continuing.')
      const [targetTip, repoInfo] = await Promise.all([
        branchTip(get, root, pr.base.ref),
        priorWrite ? get(root) : Promise.resolve(null),
      ])
      const prAfter = await get(root + '/pulls/' + number)
      if (
        prAfter.state !== 'open' ||
        prAfter.head.sha !== pr.head.sha ||
        prAfter.base.ref !== pr.base.ref ||
        prAfter.head.ref !== pr.head.ref ||
        (await auth('status')).id !== id ||
        !(await designated(repo, get, coordinatorLabel()))
      )
        throw Error('PR or account changed. Reconcile before continuing.')
      const liveLabels = (prAfter.labels ?? pr.labels ?? []).map((l: { name?: string }) => String(l?.name ?? ''))
      if (isExcludedPull(liveLabels, policy))
        throw Error('Pull request is excluded from agent assignment by label.')
      if (priorWrite) {
        const headRepo = String(pr.head?.repo?.full_name ?? '').toLowerCase()
        const headRef = String(pr.head?.ref ?? '')
        const defaultBranch = String(repoInfo?.default_branch ?? policy.branch ?? 'main')
        if (headRepo !== repo)
          throw Error('PR edit reservations only support same-repository branches.')
        if (isProtectedPullBranch(headRef, defaultBranch, policy))
          throw Error('Cannot reserve edits against the default branch or a train branch.')
        const prAuthor = String(prAfter.user?.login ?? pr.user?.login ?? '').trim()
        if (!prAuthor || !prior.author || prAuthor.toLowerCase() !== prior.author.toLowerCase())
          throw Error('PR author mismatch. Refresh and verify PR ownership before renewing.')
        const configuredAuthors = (policy.allowedPullEditAuthors ?? [])
          .map((a) => a.trim().toLowerCase())
          .filter(Boolean)
        const allowedAuthors =
          !readOnly && statusInfo.login
            ? new Set([String(statusInfo.login).toLowerCase(), ...configuredAuthors])
            : new Set(configuredAuthors.length ? configuredAuthors : [repo.split('/')[0].toLowerCase()])
        if (!allowedAuthors.has(prAuthor.toLowerCase()))
          throw Error(
            'Cross-owner PR edit refused. Only the authorized PR author or configured allowedPullEditAuthors may be edited.',
          )
        const assignees: { login?: string }[] = Array.isArray(prAfter.assignees ?? pr.assignees)
          ? (prAfter.assignees ?? pr.assignees)
          : []
        const foreignAssignee = assignees.find(
          (a) => a?.login && String(a.login).toLowerCase() !== prAuthor.toLowerCase(),
        )
        if (foreignAssignee)
          throw Error('PR is assigned to another owner (' + foreignAssignee.login + '). Reconcile before renewing.')
      }
      const live = {
        number,
        head: pr.head.sha,
        base: targetTip,
        target: pr.base.ref,
        headRef: pr.head.ref,
        author: pr.user?.login,
      }
      const renewed = ledger.renew(
        {
          number,
          fence,
          owner,
          head,
          base,
          ...(normalizedPaths ? { paths: normalizedPaths } : {}),
          progress: cleanProgress,
        },
        live,
      )
      return {
        ...renewed,
        readOnly: !isWriteInspectionMode(renewed.mode),
        toolPreflight: buildPullToolPreflight(live.head, policy.toolCacheRules, {
          prBaseSha: pr.base.sha,
          targetSha: live.base,
        }),
      }
    }
    if (action === 'finish_pull' && outcome === 'updated') {
      if (args.inheritedFailure !== undefined)
        throw Error('inheritedFailure attestation is only valid for blocked or inspected PR outcomes.')
      const prior = ledger.peek(number)
      if (!prior || !isWriteInspectionMode(prior.mode))
        throw Error('PR edit reservation required before recording an update.')
      const isReplaceFromMain = prior.mode === 'replace_from_main'
      if (
        fence &&
        prior.fence === fence &&
        prior.outcome === 'updated' &&
        prior.newHead === newHead?.trim() &&
        prior.evidence === evidence?.trim()
      ) {
        const { fence: _fence, request: _request, ...saved } = prior
        return {
          ...saved,
          ...(isReplaceFromMain ? { rebasedFromBase: saved.base } : {}),
          baseMoved: Boolean(saved.updatedBase && saved.updatedBase !== saved.base),
          currentBase: saved.updatedBase ?? saved.base,
          next: 'reverify_updated_pull' as const,
          requiresFreshCi: true as const,
          requiresIndependentReview: true as const,
          selfReviewBlockedFor: saved.owner,
        }
      }
      if (!fence || prior.fence !== fence) throw Error('Confirm worker stop and current reservation.')
      if (prior.outcome !== 'active' || prior.expires <= Date.now())
        throw Error('Stale PR edit reservation. Reconcile before retrying.')
      const nextSha = newHead?.trim()
      if (!nextSha || !/^[0-9a-f]{40}$/i.test(nextSha) || nextSha === prior.head)
        throw Error(
          isReplaceFromMain
            ? 'Fresh rebased 40-character newHead SHA differing from reserved head is required.'
            : 'Fresh fast-forward 40-character newHead SHA differing from reserved head is required.',
        )
      if (!evidence?.trim()) throw Error('Evidence is required when recording a PR update.')
      const pr = await get(root + '/pulls/' + number)
      if (pr.state !== 'open' || pr.number !== number || (await auth('status')).id !== id)
        throw Error('PR or account changed. Reconcile before continuing.')
      const compareBaseSha = isReplaceFromMain ? prior.base : prior.head
      const [targetTip, cmp] = await Promise.all([
        branchTip(get, root, pr.base.ref),
        get(root + '/compare/' + encodeURIComponent(compareBaseSha) + '...' + encodeURIComponent(nextSha)),
      ])
      const baseOnTarget =
        isReplaceFromMain && targetTip !== prior.base
          ? await get(root + '/compare/' + encodeURIComponent(prior.base) + '...' + encodeURIComponent(targetTip))
          : null
      const prAfter = await get(root + '/pulls/' + number)
      if (
        prAfter.state !== 'open' ||
        prAfter.head.sha !== nextSha ||
        pr.head.sha !== nextSha ||
        prAfter.base.ref !== pr.base.ref ||
        prAfter.head.ref !== pr.head.ref ||
        (prior.target && pr.base.ref !== prior.target) ||
        (prior.headRef && pr.head.ref !== prior.headRef) ||
        (await auth('status')).id !== id ||
        !(await designated(repo, get, coordinatorLabel()))
      )
        throw Error('PR changed externally or retargeted. Stop and release.')
      if (isReplaceFromMain) {
        if (targetTip !== prior.base && baseOnTarget?.status !== 'ahead')
          throw Error('Reserved target base is no longer an ancestor of ' + pr.base.ref + '. Stop and reconcile.')
        if (cmp?.status !== 'ahead')
          throw Error(
            'PR replace_from_main update must be strictly based on reserved target base ' +
              prior.base.slice(0, 7) +
              ' (status=' +
              String(cmp?.status ?? 'unknown') +
              ').',
          )
        // Enforce strictly linear single-parent commit history descending directly from prior.base (no merge commits).
        const cmpCommits: { sha?: unknown; parents?: { sha?: unknown }[] }[] | null = Array.isArray(cmp?.commits)
          ? cmp.commits
          : null
        const expectedCommits = typeof cmp?.ahead_by === 'number' ? cmp.ahead_by : -1
        if (
          !cmpCommits ||
          !cmpCommits.length ||
          expectedCommits <= 0 ||
          cmpCommits.length !== expectedCommits
        ) {
          throw Error(
            'Unable to verify complete linear commit history for replace_from_main update (' +
              (cmpCommits?.length ?? 0) +
              '/' +
              expectedCommits +
              '). Rebase linearly onto ' +
              prior.base.slice(0, 7) +
              ' without merge commits.',
          )
        }
        for (let i = 0; i < cmpCommits.length; i++) {
          const c = cmpCommits[i]
          const sha = typeof c?.sha === 'string' ? c.sha.toLowerCase() : ''
          const parents = Array.isArray(c?.parents) ? c.parents : null
          if (!sha || !parents || parents.length !== 1 || typeof parents[0]?.sha !== 'string') {
            throw Error(
              'PR replace_from_main requires strictly linear single-parent commits (no merge commits); commit ' +
                (sha ? sha.slice(0, 7) : '#' + (i + 1)) +
                ' has ' +
                (parents?.length ?? 0) +
                ' parent(s).',
            )
          }
          const expectedParent = i === 0 ? prior.base.toLowerCase() : String(cmpCommits[i - 1].sha).toLowerCase()
          if (parents[0].sha.toLowerCase() !== expectedParent) {
            throw Error(
              'PR replace_from_main commit chain must descend linearly from reserved target base ' +
                prior.base.slice(0, 7) +
                ' (preserving all new ' +
                pr.base.ref +
                ' changes).',
            )
          }
        }
        if (String(cmpCommits[cmpCommits.length - 1].sha).toLowerCase() !== nextSha.toLowerCase()) {
          throw Error('PR replace_from_main linear commit chain does not terminate at newHead ' + nextSha.slice(0, 7) + '.')
        }
        const prChangedFilesAfter = Number(prAfter.changed_files ?? pr.changed_files ?? 0)
        if (!Number.isFinite(prChangedFilesAfter) || prChangedFilesAfter <= 0 || prChangedFilesAfter >= PR_EDIT_MAX_COMPARE_FILES) {
          const staleBaseShaAfter = typeof prAfter.base?.sha === 'string' ? prAfter.base.sha : ''
          if (
            prChangedFilesAfter >= PR_EDIT_MAX_COMPARE_FILES &&
            staleBaseShaAfter &&
            staleBaseShaAfter.toLowerCase() !== prior.base.toLowerCase() &&
            staleBaseShaAfter.toLowerCase() !== targetTip.toLowerCase()
          ) {
            throw Error(
              'GitHub PR #' +
                number +
                ' still reports stale base.sha (' +
                staleBaseShaAfter.slice(0, 7) +
                ') with ' +
                prChangedFilesAfter +
                ' changed files (>= ' +
                PR_EDIT_MAX_COMPARE_FILES +
                ' limit). Wait for GitHub PR diff refresh before finish_pull.',
            )
          }
          throw Error('Rebased PR exceeds the ' + PR_EDIT_MAX_COMPARE_FILES + '-file verification limit or has no diff. Stop and reconcile.')
        }
        if (prAfter.mergeable == null || prAfter.mergeable_state === 'unknown')
          throw Error('Rebased PR mergeability is still computing on GitHub (unknown). Wait and retry finish_pull.')
        if (prAfter.mergeable !== true || prAfter.mergeable_state === 'dirty')
          throw Error('Rebased PR still has merge conflicts against ' + pr.base.ref + '. Resolve conflicts within reserved scope or release.')
      } else if (cmp?.status !== 'ahead') {
        throw Error('PR update must be a strict fast-forward on the existing branch (status=' + String(cmp?.status ?? 'unknown') + ').')
      }
      const cmpFiles: { filename?: unknown; previous_filename?: unknown }[] = Array.isArray(cmp?.files)
        ? cmp.files
        : []
      if (!cmpFiles.length || cmpFiles.length >= PR_EDIT_MAX_COMPARE_FILES)
        throw Error('Unable to verify edited files within reserved scope. Stop and reconcile.')
      const editedFiles: string[] = []
      const outOfScope: string[] = []
      for (const f of cmpFiles) {
        if (typeof f?.filename !== 'string' || !f.filename.trim())
          throw Error('Unable to verify edited files within reserved scope. Stop and reconcile.')
        for (const name of [f.filename, f.previous_filename]) {
          if (name == null) continue
          if (typeof name !== 'string' || !name.trim())
            throw Error('Unable to verify edited files within reserved scope. Stop and reconcile.')
          editedFiles.push(name)
          if (!pathWithinScope(name, prior.paths ?? [])) outOfScope.push(name)
        }
      }
      if (outOfScope.length)
        throw Error('PR edit modified files outside reserved paths: ' + [...new Set(outOfScope)].slice(0, 8).join(', '))
      const finished = ledger.finish(
        { number, fence, stopped: true, outcome: 'updated', newHead: nextSha, evidence },
        { number, head: nextSha, base: targetTip, target: pr.base.ref, headRef: pr.head.ref },
      )
      recordWakeEvent(
        db,
        repo,
        'slot_released',
        { number, outcome: 'updated', reason: 'finish_pull' },
        { wakeFile: args.wakeFile },
      )
      return {
        ...finished,
        ...(isReplaceFromMain ? { rebasedFromBase: prior.base } : {}),
        baseMoved: targetTip !== prior.base,
        currentBase: targetTip,
        editedFiles: [...new Set(editedFiles)],
        next: 'reverify_updated_pull' as const,
        requiresFreshCi: true as const,
        requiresIndependentReview: true as const,
        selfReviewBlockedFor: finished.owner,
      }
    }
    const cleanInherited =
      action === 'finish_pull' && args.inheritedFailure !== undefined
        ? inheritedFailureSchema.parse(args.inheritedFailure)
        : undefined
    if (cleanInherited) {
      const prior = ledger.peek(number)
      if (
        prior &&
        fence &&
        prior.fence === fence &&
        prior.outcome === outcome &&
        prior.evidence === evidence?.trim() &&
        isDeepStrictEqual(prior.inheritedFailure, cleanInherited)
      ) {
        const { fence: _fence, request: _request, ...saved } = prior
        return saved
      }
    }
    const pr = await get(root + '/pulls/' + number)
    if (pr.state !== 'open' || pr.number !== number || (await auth('status')).id !== id)
      throw Error('PR or account changed. Reconcile before continuing.')
    const [targetTip, repoInfo] = await Promise.all([
      branchTip(get, root, pr.base.ref),
      (action === 'claim_pull' && isWritePullMode) || cleanInherited ? get(root) : Promise.resolve(null),
    ])
    const prAfter = await get(root + '/pulls/' + number)
    if (
      prAfter.state !== 'open' ||
      prAfter.head.sha !== pr.head.sha ||
      prAfter.base.ref !== pr.base.ref ||
      prAfter.head.ref !== pr.head.ref ||
      (isWritePullMode && (prAfter.base?.sha ?? '') !== (pr.base?.sha ?? '')) ||
      (await auth('status')).id !== id ||
      !(await designated(repo, get, coordinatorLabel()))
    )
      throw Error('PR or account changed. Reconcile before continuing.')
    const live = {
      number,
      head: pr.head.sha,
      base: targetTip,
      target: pr.base.ref,
      headRef: pr.head.ref,
      author: pr.user?.login,
    }
    if (cleanInherited) {
      const defaultBranch = String(repoInfo?.default_branch ?? policy.branch ?? 'main')
      if (pr.base.ref !== defaultBranch)
        throw Error('inheritedFailure attestation only applies to PRs targeting the default branch.')
      if (cleanInherited.failingMainSha.toLowerCase() !== targetTip.toLowerCase())
        throw Error('inheritedFailure.failingMainSha must match the live target branch SHA.')
      const [liveMain, livePrChecks] = await Promise.all([
        mainChecks(get, root, targetTip, repo, pr.base.ref, {
          requiredMainWorkflows: policy.requiredMainWorkflows,
          requiredMainChecks: policy.requiredMainChecks,
          serialMainWorkflows: policy.serialMainWorkflows,
          inspectPushRuns: true,
        }),
        checks(get, root, pr.head.sha),
      ])
      const mainFailing = liveMain.state === 'failed' || liveMain.state === 'cancelled'
      const checkFailingOnMain = liveMain.problems.some(
        (p) => p.name.toLowerCase() === cleanInherited.checkName.toLowerCase() && isHardCheckFailureResult(p.result),
      )
      if (!mainFailing || !checkFailingOnMain)
        throw Error('inheritedFailure.checkName is not failing on the live default branch SHA.')
      const checkFailingOnPr = livePrChecks.problems.some(
        (p) => p.name.toLowerCase() === cleanInherited.checkName.toLowerCase() && isHardCheckFailureResult(p.result),
      )
      if (!checkFailingOnPr)
        throw Error('inheritedFailure.checkName is not failing on the live PR head SHA.')
    }
    if (action === 'claim_pull') {
      const liveLabels = (prAfter.labels ?? pr.labels ?? []).map((l: { name?: string }) => String(l?.name ?? ''))
      if (isExcludedPull(liveLabels, policy))
        throw Error('Pull request is excluded from agent assignment by label.')
      if (isWritePullMode) {
        const normalizedPaths = normalizeEditPaths(paths)
        const headRepo = String(pr.head?.repo?.full_name ?? '').toLowerCase()
        const headRef = String(pr.head?.ref ?? '')
        const defaultBranch = String(repoInfo?.default_branch ?? policy.branch ?? 'main')
        if (headRepo !== repo)
          throw Error('PR edit reservations only support same-repository branches.')
        if (isProtectedPullBranch(headRef, defaultBranch, policy))
          throw Error('Cannot reserve edits against the default branch or a train branch.')
        const prAuthor = String(prAfter.user?.login ?? pr.user?.login ?? '').trim()
        if (!prAuthor) throw Error('PR author could not be verified.')
        if (!author?.trim() || prAuthor.toLowerCase() !== author.trim().toLowerCase())
          throw Error('PR author mismatch. Refresh and verify PR ownership before editing.')
        const configuredAuthors = (policy.allowedPullEditAuthors ?? [])
          .map((a) => a.trim().toLowerCase())
          .filter(Boolean)
        const allowedAuthors =
          !readOnly && statusInfo.login
            ? new Set([String(statusInfo.login).toLowerCase(), ...configuredAuthors])
            : new Set(configuredAuthors.length ? configuredAuthors : [repo.split('/')[0].toLowerCase()])
        if (!allowedAuthors.has(prAuthor.toLowerCase()))
          throw Error(
            'Cross-owner PR edit refused. Only the authorized PR author or configured allowedPullEditAuthors may be edited.',
          )
        const assignees: { login?: string }[] = Array.isArray(prAfter.assignees ?? pr.assignees)
          ? (prAfter.assignees ?? pr.assignees)
          : []
        const foreignAssignee = assignees.find(
          (a) => a?.login && String(a.login).toLowerCase() !== prAuthor.toLowerCase(),
        )
        if (foreignAssignee)
          throw Error('PR is assigned to another owner (' + foreignAssignee.login + '). Reconcile before editing.')
        const prMergeableUnknown =
          prAfter.mergeable == null ||
          pr.mergeable == null ||
          prAfter.mergeable_state === 'unknown' ||
          pr.mergeable_state === 'unknown'
        if (prMergeableUnknown) {
          throw Error(
            'PR #' +
              number +
              ' mergeability is still computing on GitHub (unknown). Refresh via bakery_gate before reserving mode="' +
              pullMode +
              '".',
          )
        }
        const prChangedFiles = Number(prAfter.changed_files ?? pr.changed_files ?? 0)
        if (!Number.isFinite(prChangedFiles) || (pullMode === 'replace_from_main' && prChangedFiles <= 0)) {
          throw Error(
            'PR #' +
              number +
              ' has no verifiable changed files (' +
              prChangedFiles +
              '). Refresh before reserving mode="replace_from_main".',
          )
        }
        const verifiedPrBaseSha = typeof prAfter.base?.sha === 'string' ? prAfter.base.sha : ''
        let staleBaseResolved: Extract<StaleBaseCompareResolution, { applied: true }> | null = null
        if (prChangedFiles >= PR_EDIT_MAX_COMPARE_FILES) {
          if (
            pullMode === 'replace_from_main' &&
            prAfter.base.ref === defaultBranch &&
            verifiedPrBaseSha &&
            verifiedPrBaseSha.toLowerCase() !== targetTip.toLowerCase()
          ) {
            const candidate = await resolveStaleBaseCompare(get, root, {
              prNumber: number,
              headSha: prAfter.head.sha,
              prBaseSha: verifiedPrBaseSha,
              targetSha: targetTip,
              targetRef: prAfter.base.ref,
              defaultBranch,
              reportedChangedFiles: prChangedFiles,
              requireDivergedMainCheck: true,
            })
            if (candidate.applied) {
              staleBaseResolved = candidate
            } else {
              throw Error(
                'PR #' +
                  number +
                  ' touches ' +
                  prChangedFiles +
                  ' files (>= ' +
                  PR_EDIT_MAX_COMPARE_FILES +
                  ' finish_pull compare limit); stale-base replace_from_main refused (' +
                  ('reason' in candidate ? candidate.reason : 'unverifiable') +
                  '). Keep the limit intact and split into <' +
                  PR_EDIT_MAX_COMPARE_FILES +
                  '-file scoped PRs.',
              )
            }
          } else {
            throw Error(
              'PR #' +
                number +
                ' touches ' +
                prChangedFiles +
                ' files (>= ' +
                PR_EDIT_MAX_COMPARE_FILES +
                ' finish_pull compare limit). Keep the limit intact and use a scoped replacement handoff (split into <' +
                PR_EDIT_MAX_COMPARE_FILES +
                '-file scoped PRs) instead of ' +
                (pullMode === 'replace_from_main' ? 'replace_from_main.' : 'edit_pull.'),
            )
          }
        }
        const prConflicting =
          prAfter.mergeable === false ||
          pr.mergeable === false ||
          prAfter.mergeable_state === 'dirty' ||
          pr.mergeable_state === 'dirty'
        if (pullMode === 'replace_from_main') {
          if (pr.base.ref !== defaultBranch)
            throw Error('PR replace_from_main only supports PRs targeting the default branch (' + defaultBranch + ').')
          const livePrFiles: string[] = []
          if (staleBaseResolved) {
            livePrFiles.push(...staleBaseResolved.files)
            const [prFinal, targetTipFinal] = await Promise.all([
              get(root + '/pulls/' + number),
              branchTip(get, root, pr.base.ref),
            ])
            if (
              prFinal.state !== 'open' ||
              prFinal.head.sha !== prAfter.head.sha ||
              prFinal.head.ref !== prAfter.head.ref ||
              prFinal.base.ref !== prAfter.base.ref ||
              prFinal.base.sha !== verifiedPrBaseSha ||
              Number(prFinal.changed_files ?? 0) !== prChangedFiles ||
              prFinal.mergeable == null ||
              prFinal.mergeable_state === 'unknown' ||
              prFinal.mergeable !== prAfter.mergeable ||
              (prAfter.mergeable_state && prFinal.mergeable_state !== prAfter.mergeable_state) ||
              targetTipFinal !== targetTip ||
              (await auth('status')).id !== id ||
              !(await designated(repo, get, coordinatorLabel()))
            ) {
              throw Error('PR or target branch changed during stale-base replace_from_main verification. Refresh and retry.')
            }
          } else {
            const behindCmp = await get(
              root +
                '/compare/' +
                encodeURIComponent(pr.head.sha) +
                '...' +
                encodeURIComponent(targetTip) +
                '?per_page=1',
            )
            const aheadBy = typeof behindCmp?.ahead_by === 'number' ? behindCmp.ahead_by : 0
            const behindFiles: { filename?: unknown; previous_filename?: unknown }[] | null = Array.isArray(
              behindCmp?.files,
            )
              ? behindCmp.files
              : null
            if (aheadBy <= 0) {
              throw Error(
                'PR #' +
                  number +
                  ' is already up to date with ' +
                  pr.base.ref +
                  '; use fast-forward mode="edit" instead of mode="replace_from_main".',
              )
            }
            const hasOutsideBehindFile =
              !behindFiles ||
              behindFiles.length >= PR_EDIT_MAX_COMPARE_FILES ||
              behindFiles.some((f) => {
                if (typeof f?.filename !== 'string' || !f.filename.trim()) return true
                if (!pathWithinScope(f.filename, normalizedPaths)) return true
                if (f.previous_filename != null) {
                  if (typeof f.previous_filename !== 'string' || !f.previous_filename.trim()) return true
                  if (!pathWithinScope(f.previous_filename, normalizedPaths)) return true
                }
                return false
              })
            if (!prConflicting && !hasOutsideBehindFile) {
              throw Error(
                'PR #' +
                  number +
                  ' can be updated cleanly via fast-forward mode="edit"; reserve mode="edit" instead of mode="replace_from_main".',
              )
            }
            // Verify all live PR files fit under PR_EDIT_MAX_COMPARE_FILES and are covered by reserved paths
            // so mutual-exclusion locks cover the entire PR footprint before the worker begins rebasing.
            let livePrFileEntries = 0
            for (let page = 1; page <= 3; page++) {
              const pageBatch = await get(root + '/pulls/' + number + '/files?per_page=100&page=' + page)
              if (!Array.isArray(pageBatch))
                throw Error('Unable to verify live PR file list for replace_from_main. Refresh and retry.')
              livePrFileEntries += pageBatch.length
              if (livePrFileEntries >= PR_EDIT_MAX_COMPARE_FILES)
                throw Error('PR #' + number + ' file list reached or exceeded the ' + PR_EDIT_MAX_COMPARE_FILES + '-file limit.')
              for (const f of pageBatch as { filename?: unknown; previous_filename?: unknown }[]) {
                if (typeof f?.filename !== 'string' || !f.filename.trim())
                  throw Error('Unable to verify live PR file list for replace_from_main. Refresh and retry.')
                livePrFiles.push(f.filename)
                if (f.previous_filename != null) {
                  if (typeof f.previous_filename !== 'string' || !f.previous_filename.trim())
                    throw Error('Unable to verify live PR file list for replace_from_main. Refresh and retry.')
                  livePrFiles.push(f.previous_filename)
                }
              }
              if (pageBatch.length < 100) break
            }
            if (livePrFileEntries <= 0 || livePrFileEntries !== prChangedFiles)
              throw Error('Incomplete live PR file list for replace_from_main (' + livePrFileEntries + '/' + prChangedFiles + '). Refresh and retry.')
            const prFinal = await get(root + '/pulls/' + number)
            if (
              prFinal.state !== 'open' ||
              prFinal.head.sha !== pr.head.sha ||
              prFinal.base.ref !== pr.base.ref ||
              prFinal.head.ref !== pr.head.ref ||
              Number(prFinal.changed_files ?? 0) !== prChangedFiles ||
              (await auth('status')).id !== id ||
              !(await designated(repo, get, coordinatorLabel()))
            )
              throw Error('PR changed during replace_from_main verification. Refresh and retry.')
          }
          const uncoveredPrFiles = [...new Set(livePrFiles.filter((f) => !pathWithinScope(f, normalizedPaths)))]
          if (uncoveredPrFiles.length) {
            throw Error(
              'PR replace_from_main paths must cover all existing PR #' +
                number +
                ' files so write locks and base-to-newHead verification remain complete. Missing: ' +
                uncoveredPrFiles.slice(0, 8).join(', '),
            )
          }
          const claimed = ledger.claim(
            {
              number,
              head,
              base,
              owner,
              requestId,
              mode: 'replace_from_main',
              headRef,
              author: prAuthor,
              paths: normalizedPaths,
            },
            live,
          )
          return {
            ...claimed,
            readOnly: false as const,
            constraints: {
              existingBranchOnly: headRef,
              rebaseOntoBase: base,
              forceWithLeaseExpectedHead: head,
              fastForwardOnly: false as const,
              linearHistoryOnly: true as const,
              noMergeCommits: true as const,
              noNewPullRequest: true as const,
              allowedPaths: claimed.paths,
              requiresReverificationOnNewHead: true as const,
              ...(staleBaseResolved ? { staleBaseRecovery: staleBaseResolved.diff } : {}),
            },
            toolPreflight: buildPullToolPreflight(head, policy.toolCacheRules, {
              prBaseSha: pr.base.sha,
              targetSha: base,
            }),
          }
        }
        if (prConflicting) {
          const behindCmp = await get(
            root +
              '/compare/' +
              encodeURIComponent(pr.head.sha) +
              '...' +
              encodeURIComponent(targetTip) +
              '?per_page=1',
          )
          const behindFiles: { filename?: unknown; previous_filename?: unknown }[] | null = Array.isArray(
            behindCmp?.files,
          )
            ? behindCmp.files
            : null
          const aheadBy = typeof behindCmp?.ahead_by === 'number' ? behindCmp.ahead_by : undefined
          if (!behindFiles || behindFiles.length >= PR_EDIT_MAX_COMPARE_FILES) {
            throw Error(
              'Conflicting PR #' +
                number +
                ' is ' +
                (aheadBy ?? 'many') +
                ' commits behind ' +
                pr.base.ref +
                ' (>= ' +
                (behindFiles?.length ?? PR_EDIT_MAX_COMPARE_FILES) +
                ' target-branch files changed, >= ' +
                PR_EDIT_MAX_COMPARE_FILES +
                ' finish_pull compare limit). Merging ' +
                pr.base.ref +
                ' into this branch cannot complete scoped verification; use a current-' +
                pr.base.ref +
                ' replacement handoff via mode="replace_from_main" instead of edit_pull.',
            )
          }
          const outsideTargetFiles: string[] = []
          for (const f of behindFiles) {
            if (typeof f?.filename !== 'string' || !f.filename.trim()) {
              throw Error(
                'Unable to verify target-branch divergence files for conflicting PR #' +
                  number +
                  '. Refresh or reserve mode="replace_from_main".',
              )
            }
            for (const name of [f.filename, f.previous_filename]) {
              if (name == null) continue
              if (typeof name !== 'string' || !name.trim()) {
                throw Error(
                  'Unable to verify target-branch divergence files for conflicting PR #' +
                    number +
                    '. Refresh or reserve mode="replace_from_main".',
                )
              }
              if (!pathWithinScope(name, normalizedPaths)) {
                outsideTargetFiles.push(name)
              }
            }
          }
          if (outsideTargetFiles.length) {
            const uniqueOutside = [...new Set(outsideTargetFiles)]
            throw Error(
              'Merging ' +
                pr.base.ref +
                ' into conflicting PR #' +
                number +
                ' would pull ' +
                uniqueOutside.length +
                ' target-branch file(s) outside reserved edit paths (' +
                uniqueOutside.slice(0, 6).join(', ') +
                '), which finish_pull(outcome="updated") will reject. Use a current-' +
                pr.base.ref +
                ' replacement handoff via mode="replace_from_main" instead of edit_pull.',
            )
          }
        }
        const claimed = ledger.claim(
          {
            number,
            head,
            base,
            owner,
            requestId,
            mode: 'edit',
            headRef,
            author: prAuthor,
            paths: normalizedPaths,
          },
          live,
        )
        return {
          ...claimed,
          readOnly: false as const,
          constraints: {
            existingBranchOnly: headRef,
            fastForwardOnly: true as const,
            noNewPullRequest: true as const,
            allowedPaths: claimed.paths,
            requiresReverificationOnNewHead: true as const,
          },
          toolPreflight: buildPullToolPreflight(head, policy.toolCacheRules, {
            prBaseSha: pr.base.sha,
            targetSha: base,
          }),
        }
      }
      let claimLiveEvidence: PullEvidenceSnapshot | undefined
      let claimReverifyAfterMainRecovery = false
      try {
        const livePrChecks = await checks(get, root, pr.head.sha, {
          policyCheckName: policy.deferredCheckPolicy?.checkName,
        })
        const hardFailed = livePrChecks.problems
          .filter((p) => isHardCheckFailureResult(p.result))
          .map((p) => p.name)
        claimLiveEvidence = pullEvidenceSnapshot({
          draft: Boolean(prAfter.draft ?? pr.draft),
          mergeable: prAfter.mergeable ?? pr.mergeable,
          ci: livePrChecks.state,
          failedChecks: hardFailed,
        })
        const priorPeek = ledger.peek(number)
        if (priorPeek?.inheritedFailure && priorPeek.inheritedFailure.failingMainSha.toLowerCase() !== targetTip.toLowerCase()) {
          claimReverifyAfterMainRecovery = true
        }
      } catch {
        // Best-effort live evidence capture; fallback uses lease window.
      }
      const inspectClaimed = ledger.claim(
        { number, head, base, owner, requestId },
        live,
        {
          ...(claimLiveEvidence ? { liveEvidence: claimLiveEvidence } : {}),
          ...(claimReverifyAfterMainRecovery ? { reverifyAfterMainRecovery: true } : {}),
        },
      )
      return {
        ...inspectClaimed,
        toolPreflight: buildPullToolPreflight(head, policy.toolCacheRules, {
          prBaseSha: pr.base.sha,
          targetSha: base,
        }),
      }
    }
    let capturedEvidenceSnapshot: PullEvidenceSnapshot | undefined
    if (outcome === 'blocked' || outcome === 'inspected') {
      try {
        const livePrChecks = await checks(get, root, pr.head.sha, {
          policyCheckName: policy.deferredCheckPolicy?.checkName,
        })
        const hardFailed = livePrChecks.problems
          .filter((p) => isHardCheckFailureResult(p.result))
          .map((p) => p.name)
        capturedEvidenceSnapshot = pullEvidenceSnapshot({
          draft: Boolean(prAfter.draft ?? pr.draft),
          mergeable: prAfter.mergeable ?? pr.mergeable,
          ci: livePrChecks.state,
          failedChecks: hardFailed,
        })
      } catch {
        // Best-effort snapshot capture; fall back to exact (head, base, target) matching.
      }
    }
    const finished = ledger.finish(
      {
        number,
        fence,
        stopped: true,
        outcome,
        evidence,
        inheritedFailure: args.inheritedFailure,
        ...(capturedEvidenceSnapshot ? { evidenceSnapshot: capturedEvidenceSnapshot } : {}),
      },
      live,
    )
    recordWakeEvent(db, repo, 'slot_released', { number, outcome, reason: 'finish_pull' }, { wakeFile: args.wakeFile })
    return finished
  }
  if (slot && ['release','renew'].includes(action) &&
      !local.list().some(c => c.owner === slot && c.fence === args.fence && c.number === args.number))
    throw Error('Slot does not own this reservation.')
  if (action === 'release') {
    if (!args.stopped) throw Error('Confirm the worker has stopped.')
    const released = local.finish(args.number, args.fence, true)
    recordWakeEvent(db, repo, 'slot_released', { number: args.number, ...(slot ? { slot } : {}), reason: 'release' }, { wakeFile: args.wakeFile })
    return released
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
    live.workflow !== (continuing && policy.workflowLifecycle ? 'running' : 'ready') ||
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
  const pulls = await openPullLinks(get, repo, repository(repo, id), {
    ...(policy.branch ? { defaultBranch: policy.branch } : {}),
  })
  if (pulls.truncated) throw Error('Incomplete PR links. Reconcile before claiming.')
  rows[index] = live
  const linked = pullLinks(pulls.rows, rows)
  if ((await auth('status')).id !== id) throw Error('Account changed')
  if (!(await designated(repo, get, coordinatorLabel()))) throw Error('Coordinator changed')
  const resolveLandedLockCtx = async (
    rawClaims: readonly Claim[],
    known?: { branch?: string; tip?: string; state?: string; incomplete?: boolean },
  ): Promise<LandedWriteLockContext | null> => {
    if (!rawClaims.some((c) => c.candidate && c.candidateState === 'landed' && c.landedSha)) return null
    const branch = known?.branch ?? policy.branch ?? (await get(root)).default_branch
    const tip = known?.tip ?? (await branchTip(get, root, branch))
    return buildLandedWriteLockContext({
      db,
      repo,
      branch,
      liveMainTip: tip,
      liveMainState: known?.state,
      liveMainIncomplete: known?.incomplete,
      claims: rawClaims,
      githubCompare: { get, root },
    })
  }
  const shouldInspectPushRuns = () =>
    Boolean(
      policy.requiredMainWorkflows?.length ||
        policy.serialMainWorkflows?.length ||
        policy.directVerify ||
        policy.requireMainChecks ||
        policy.workflowLifecycle ||
        hasLocalDirectFleet(db, repo, directLanding),
    )
  const resolveLiveDirectRepairLinks = async (opts: {
    issue: Ticket
    allClaims: readonly Claim[]
    knownTip?: string
    expectedRepairBase?: string
    knownTipChecks?: Awaited<ReturnType<typeof mainChecks>>
    self?: { number: number; fence?: string; candidateId?: string; batchId?: string }
  }): Promise<{
    linked: Links
    bypassed: DirectRepairIdlePullOverlapBypass | null
    indeterminate?: string
    assertAtomicPreconditions?: (existing?: Claim) => void
  }> => {
    const entry = linked.get(opts.issue.number)
    if (!entry || entry.direct.length > 0 || entry.possible.length === 0 || !isRepairLabels(opts.issue.labels)) {
      return { linked, bypassed: null }
    }
    const targetBranch = policy.branch ?? (await get(root)).default_branch
    const tip = opts.knownTip ?? (await branchTip(get, root, targetBranch))
    if (opts.expectedRepairBase && tip.toLowerCase() !== opts.expectedRepairBase.toLowerCase()) {
      return { linked, bypassed: null }
    }
    const tipChecks =
      opts.knownTipChecks ??
      (await mainChecks(get, root, tip, repo, targetBranch, {
        requiredMainWorkflows: policy.requiredMainWorkflows,
        requiredMainChecks: policy.requiredMainChecks,
        serialMainWorkflows: policy.serialMainWorkflows,
        ...(shouldInspectPushRuns() ? { inspectPushRuns: true } : {}),
      }))
    const mainDefinitivelyFailed =
      tipChecks.sha === tip &&
      !tipChecks.incomplete &&
      (tipChecks.state === 'failed' || tipChecks.state === 'cancelled')
    if (!mainDefinitivelyFailed) return { linked, bypassed: null }

    const openRepairPr = await findOpenRepairPull(get, root)
    if (openRepairPr) return { linked, bypassed: null }

    const lineage = await verifyDirectRepairAfterShaLineage(get, root, policy, tip)
    if (policy.directRepairAfterSha && lineage === 'unknown') {
      return {
        linked,
        bypassed: null,
        indeterminate:
          'Unable to verify directRepairAfterSha lineage for ' + tip.slice(0, 7) + '; retry before continuing.',
      }
    }
    const repairModeNow = effectiveRepairMode(policy, hasLocalDirectFleet(db, repo, directLanding), {
      failingSha: tip,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: lineage,
    })
    if (repairModeNow !== 'direct') return { linked, bypassed: null }

    // Live REST check of every overlapping PR in `possible` to verify labels & open state fail-closed.
    const pullsByNumber = new Map<number, { labels: readonly string[]; labelsVerified: boolean }>()
    for (const prNum of entry.possible) {
      let prObj: any
      try {
        prObj = await get(root + '/pulls/' + prNum)
      } catch (error) {
        return {
          linked,
          bypassed: null,
          indeterminate:
            'Unable to verify overlapping PR #' +
            prNum +
            ' state/labels (' +
            (error instanceof Error ? error.message : 'network error') +
            '); retry before continuing.',
        }
      }
      if (!prObj || prObj.number !== prNum || prObj.state !== 'open' || !Array.isArray(prObj.labels)) {
        return { linked, bypassed: null }
      }
      const labels = prObj.labels.map((l: { name?: unknown }) => String(l?.name ?? ''))
      pullsByNumber.set(prNum, { labels, labelsVerified: true })
    }

    const readLiveSqliteConflicts = () => {
      const hasTable = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
      const pullEditLocks = inspections(db, repo).activeEdits()
      const activePullInspectionNumbers = new Set(
        inspections(db, repo)
          .list()
          .filter((r) => r.outcome === 'active')
          .map((r) => r.number),
      )
      const activeSlicePullNumbers = new Set<number>()
      if (hasTable('slices')) {
        const sliceRows = db
          .prepare(
            "SELECT DISTINCT CAST(json_extract(payload,'$.number') AS INTEGER) AS num FROM slices WHERE repo=? AND json_extract(payload,'$.outcome')='active'",
          )
          .all(repo) as { num: number }[]
        for (const r of sliceRows) if (Number.isInteger(r.num) && r.num > 0) activeSlicePullNumbers.add(r.num)
      }
      const activeTrain = Boolean(activeTrainRun(db, repo))
      let activeCandidateChecksOnOtherBatches = false
      if (hasTable('candidate_checks')) {
        const checkRows = db
          .prepare(
            "SELECT json_extract(payload,'$.id') AS bid FROM candidate_checks WHERE repo=? AND json_extract(payload,'$.outcome')='active'",
          )
          .all(repo) as { bid: string }[]
        activeCandidateChecksOnOtherBatches = checkRows.some(
          (r) => !(opts.self?.batchId && r.bid === opts.self.batchId),
        )
      }
      return {
        pullEditLocks,
        activePullInspectionNumbers,
        activeSlicePullNumbers,
        activeTrain,
        activeCandidateChecksOnOtherBatches,
      }
    }

    const snap = readLiveSqliteConflicts()
    const resolved = effectiveLinksForUniqueDirectRepair({
      rows,
      linked,
      pullsByNumber,
      mainFailed: mainDefinitivelyFailed,
      failingSha: tip,
      repairMode: repairModeNow,
      openRepairPullsCount: 0,
      activeTrain: snap.activeTrain,
      claims: opts.allClaims,
      activePullEditLocks: snap.pullEditLocks,
      activePullInspectionNumbers: snap.activePullInspectionNumbers,
      activeSlicePullNumbers: snap.activeSlicePullNumbers,
      activeCandidateChecksOnOtherBatches: snap.activeCandidateChecksOnOtherBatches,
      isRepairEligible: (r, sha) => isEligibleRepairIssue(r, sha, 'direct'),
      isRepairPullLabels: isRepairLabels,
      ...(opts.self ? { self: { number: opts.self.number, fence: opts.self.fence, candidateId: opts.self.candidateId } } : {}),
    })
    if (!resolved.bypassed) return resolved

    const assertAtomicPreconditions = (existing?: Claim) => {
      const liveNow = readLiveSqliteConflicts()
      const liveClaims = local.list()
      const atomicSelf = existing
        ? { number: existing.number, fence: existing.fence }
        : opts.self
          ? { number: opts.self.number, fence: opts.self.fence, candidateId: opts.self.candidateId }
          : undefined
      const recheck = effectiveLinksForUniqueDirectRepair({
        rows,
        linked,
        pullsByNumber,
        mainFailed: mainDefinitivelyFailed,
        failingSha: tip,
        repairMode: repairModeNow,
        openRepairPullsCount: 0,
        activeTrain: liveNow.activeTrain,
        claims: liveClaims,
        activePullEditLocks: liveNow.pullEditLocks,
        activePullInspectionNumbers: liveNow.activePullInspectionNumbers,
        activeSlicePullNumbers: liveNow.activeSlicePullNumbers,
        activeCandidateChecksOnOtherBatches: liveNow.activeCandidateChecksOnOtherBatches,
        isRepairEligible: (r, sha) => isEligibleRepairIssue(r, sha, 'direct'),
        isRepairPullLabels: isRepairLabels,
        ...(atomicSelf ? { self: atomicSelf } : {}),
      })
      if (!recheck.bypassed) {
        throw Error('Concurrent work or PR activity invalidated direct-repair idle-PR overlap bypass. Reconcile before retrying.')
      }
    }
    return { ...resolved, assertAtomicPreconditions }
  }
  if (action === 'validate_candidate') {
    const current = local.list()
    const claim = current.find(c => c.number === args.number && c.candidate === args.candidate)
    const pullEditLocks = inspections(db, repo).activeEdits()
    const landedLockCtx = await resolveLandedLockCtx(current)
    const effectiveCurrent = applyLandedWriteLockSeparation(current, landedLockCtx)
    const repairBase = args.repairBase ?? claim?.repairBase
    let validateLinked = linked
    if (claim && repairBase) {
      const selfCandidateId = claim.fence.startsWith('candidate/')
        ? claim.fence.slice('candidate/'.length)
        : undefined
      let selfBatchId: string | undefined
      if (selfCandidateId) {
        try {
          const candRow = db
            .prepare('SELECT payload FROM candidates WHERE repo=? AND id=?')
            .get(repo, selfCandidateId) as { payload?: string } | undefined
          if (candRow?.payload) selfBatchId = JSON.parse(String(candRow.payload)).batchId
        } catch {
          // Ignore malformed legacy row.
        }
      }
      const repairLinkRes = await resolveLiveDirectRepairLinks({
        issue: live,
        allClaims: effectiveCurrent,
        expectedRepairBase: repairBase,
        self: {
          number: claim.number,
          fence: claim.fence,
          ...(selfCandidateId ? { candidateId: selfCandidateId } : {}),
          ...(selfBatchId ? { batchId: selfBatchId } : {}),
        },
      })
      if (repairLinkRes.indeterminate) {
        // Transient outage must abort landing fail-closed without destructively blocking/pruning the verified repair batch.
        throw Error(repairLinkRes.indeterminate)
      }
      validateLinked = repairLinkRes.linked
    }
    if (!claim || !validClaim(rows, claim, effectiveCurrent.filter(c => c.fence !== claim.fence), validateLinked, pullEditLocks)) {
      if (claim && landedLockCtx?.indeterminate) {
        throw Error(
          'Unable to verify landed main ancestry for ' +
            landedLockCtx.liveMainTip.slice(0, 7) +
            '; retry before landing.',
        )
      }
      throw new CandidateInvalidError('Candidate scope or issue changed. Reconcile before landing.')
    }
    if (repairBase) {
      // Re-verify ALL open repair PRs on GitHub + directRepairAfterSha + repair contract right before landing a direct repair.
      const openRepairPr = await findOpenRepairPull(get, root)
      if (openRepairPr) {
        throw new CandidateInvalidError(
          'Open repair PR #' +
            openRepairPr.number +
            ' already exists; preserve PR review/audit/approval instead of duplicating via direct repair.',
        )
      }
      const validateLineage = await verifyDirectRepairAfterShaLineage(get, root, policy, repairBase)
      if (policy.directRepairAfterSha && validateLineage === 'unknown') {
        // Transient compare outage must abort landing fail-closed without destructively blocking/pruning the batch.
        throw Error(
          'Unable to verify directRepairAfterSha lineage for ' +
            repairBase.slice(0, 7) +
            '; retry before landing.',
        )
      }
      const modeNow = effectiveRepairMode(policy, hasLocalDirectFleet(db, repo, directLanding), {
        failingSha: repairBase,
        hasOpenRepairPull: false,
        directRepairAfterShaLineage: validateLineage,
      })
      if (modeNow !== 'direct') {
        throw new CandidateInvalidError(
          'Repository repairMode requires PR repair for failing SHA ' + repairBase.slice(0, 7) + '; direct landing blocked.',
        )
      }
      const { readObservedBoardContext: readObsForValidate } = await import('./fleet.ts')
      const obsValidate = readObsForValidate(db, repo)
      const predForValidate =
        !obsValidate.stale &&
        obsValidate.context?.predecessorFailure &&
        obsValidate.context.predecessorFailure.affectedDescendants.includes(repairBase.toLowerCase())
          ? obsValidate.context.predecessorFailure
          : null
      if (
        !isEligibleRepairIssue(live, repairBase, 'direct') &&
        !(predForValidate && isEligibleRepairIssue(live, predForValidate.sha, 'direct'))
      ) {
        throw new CandidateInvalidError(
          'Direct repair issue must declare repair { failingSha, repro, verify } matching ' +
            (predForValidate?.sha ?? repairBase).slice(0, 7) +
            '.',
        )
      }
    }
    return claim
  }
  if (action === 'validate_start') {
    const current = local.list()
    const claim = current.find((c) => c.number === args.number && c.fence === args.fence)
    const pullEditLocks = inspections(db, repo).activeEdits()
    const landedLockCtx = await resolveLandedLockCtx(current)
    const effectiveCurrent = applyLandedWriteLockSeparation(current, landedLockCtx)
    let startLinked = linked
    if (claim?.repairBase) {
      const targetBranch = policy.branch ?? (await get(root)).default_branch
      const tip = await branchTip(get, root, targetBranch)
      const tipChecks = await mainChecks(get, root, tip, repo, targetBranch, {
        requiredMainWorkflows: policy.requiredMainWorkflows,
        requiredMainChecks: policy.requiredMainChecks,
        serialMainWorkflows: policy.serialMainWorkflows,
        ...(shouldInspectPushRuns() ? { inspectPushRuns: true } : {}),
      })
      const { readObservedBoardContext: readObsForStart } = await import('./fleet.ts')
      const obsStart = readObsForStart(db, repo)
      const activePredStart =
        tipChecks.state === 'pending' &&
        !obsStart.stale &&
        obsStart.context?.predecessorFailure &&
        obsStart.context.predecessorFailure.affectedDescendants.includes(tip.toLowerCase())
      if (
        tip !== claim.repairBase ||
        (tipChecks.state !== 'failed' && tipChecks.state !== 'cancelled' && !activePredStart)
      )
        throw Error('Failing main SHA changed or recovered. Stop repair worker and reconcile.')
      const openRepairPr = await findOpenRepairPull(get, root)
      if (openRepairPr)
        throw Error('Repair PR #' + openRepairPr.number + ' is already open; stop duplicate repair work.')
      const startLineage = await verifyDirectRepairAfterShaLineage(get, root, policy, tip)
      const currentMode = effectiveRepairMode(policy, hasLocalDirectFleet(db, repo, directLanding), {
        failingSha: tip,
        hasOpenRepairPull: false,
        directRepairAfterShaLineage: startLineage,
      })
      if (claim.delivery && claim.delivery !== currentMode)
        throw Error('Repository repairMode changed. Stop repair worker and reconcile.')
      const startLinkRes = await resolveLiveDirectRepairLinks({
        issue: live,
        allClaims: effectiveCurrent,
        knownTip: tip,
        knownTipChecks: tipChecks,
        self: { number: claim.number, fence: claim.fence },
      })
      if (startLinkRes.indeterminate) throw Error(startLinkRes.indeterminate)
      startLinkRes.assertAtomicPreconditions?.()
      startLinked = startLinkRes.linked
    }
    if (!claim || claim.expires <= Date.now() || !validClaim(rows, claim, effectiveCurrent, startLinked, pullEditLocks))
      throw Error('Reservation changed before start.')
    return claim
  }
  if (action === 'renew') {
    const own = claims.find((c) => c.number === args.number && c.fence === args.fence)
    if (!own || own.revision !== args.revision)
      throw Error('Reservation conflicted. Stop work and reconcile.')
    let renewKnown: { branch?: string; tip?: string; state?: string; incomplete?: boolean } | undefined
    let renewTip: string | undefined
    let renewTipChecks: Awaited<ReturnType<typeof mainChecks>> | undefined
    if (own.repairBase) {
      const targetBranch = policy.branch ?? (await get(root)).default_branch
      const tip = await branchTip(get, root, targetBranch)
      const tipChecks = await mainChecks(get, root, tip, repo, targetBranch, {
        requiredMainWorkflows: policy.requiredMainWorkflows,
        requiredMainChecks: policy.requiredMainChecks,
        serialMainWorkflows: policy.serialMainWorkflows,
        ...(shouldInspectPushRuns() ? { inspectPushRuns: true } : {}),
      })
      renewTip = tip
      renewTipChecks = tipChecks
      renewKnown = {
        branch: targetBranch,
        tip,
        state: tipChecks.sha === tip ? tipChecks.state : undefined,
        incomplete: tipChecks.incomplete,
      }
      const { readObservedBoardContext: readObsForRenew } = await import('./fleet.ts')
      const obsRenew = readObsForRenew(db, repo)
      const activePredRenew =
        tipChecks.state === 'pending' &&
        !obsRenew.stale &&
        obsRenew.context?.predecessorFailure &&
        obsRenew.context.predecessorFailure.affectedDescendants.includes(tip.toLowerCase())
      if (
        tip !== own.repairBase ||
        (tipChecks.state !== 'failed' && tipChecks.state !== 'cancelled' && !activePredRenew)
      )
        throw Error('Failing main SHA changed or recovered. Stop repair worker and reconcile.')
      const openRepairPr = await findOpenRepairPull(get, root)
      if (openRepairPr)
        throw Error('Repair PR #' + openRepairPr.number + ' is already open; stop duplicate repair work.')
      const renewLineage = await verifyDirectRepairAfterShaLineage(get, root, policy, tip)
      const currentMode = effectiveRepairMode(policy, hasLocalDirectFleet(db, repo, directLanding), {
        failingSha: tip,
        hasOpenRepairPull: false,
        directRepairAfterShaLineage: renewLineage,
      })
      if (own.delivery && own.delivery !== currentMode)
        throw Error('Repository repairMode changed. Stop repair worker and reconcile.')
    }
    const renewClaims = local.list()
    const landedLockCtx = await resolveLandedLockCtx(renewClaims, renewKnown)
    let renewLinked = linked
    let renewAtomicAssert: (() => void) | undefined
    if (own.repairBase) {
      const effectiveRenewClaims = applyLandedWriteLockSeparation(renewClaims, landedLockCtx)
      const renewLinkRes = await resolveLiveDirectRepairLinks({
        issue: live,
        allClaims: effectiveRenewClaims,
        knownTip: renewTip,
        knownTipChecks: renewTipChecks,
        self: { number: own.number, fence: own.fence },
      })
      if (renewLinkRes.indeterminate) throw Error(renewLinkRes.indeterminate)
      renewLinked = renewLinkRes.linked
      renewAtomicAssert = renewLinkRes.assertAtomicPreconditions
        ? () => renewLinkRes.assertAtomicPreconditions!(own)
        : undefined
    }
    return local.finish(
      args.number,
      args.fence,
      false,
      rows,
      renewLinked,
      args.progress,
      landedLockCtx,
      renewAtomicAssert,
    )
  }
  if (action !== 'claim') throw Error('Unknown operation')
  let verifiedRepairBase: string | undefined
  let verifiedDelivery: RepairMode | undefined
  const targetBranch = policy.branch ?? (await get(root)).default_branch
  const tip = await branchTip(get, root, targetBranch)
  const claimInspectsPushRuns = Boolean(
    policy.requiredMainWorkflows?.length ||
      policy.serialMainWorkflows?.length ||
      policy.directVerify ||
      policy.requireMainChecks ||
      policy.workflowLifecycle ||
      hasLocalDirectFleet(db, repo, directLanding),
  )
  const tipChecks = await mainChecks(get, root, tip, repo, targetBranch, {
    requiredMainWorkflows: policy.requiredMainWorkflows,
    requiredMainChecks: policy.requiredMainChecks,
    serialMainWorkflows: policy.serialMainWorkflows,
    ...(claimInspectsPushRuns ? { inspectPushRuns: true } : {}),
  })
  if (tipChecks.sha === tip && tipChecks.state === 'action_required') {
    throw Error(
      'Main CI workflow requires maintainer approval (action_required) on ' +
        tip.slice(0, 7) +
        '. Hold new work until approved.',
    )
  }
  const { readObservedBoardContext: readObsForClaim } = await import('./fleet.ts')
  const obsClaim = readObsForClaim(db, repo)
  const activePredFailClaim =
    tipChecks.sha === tip &&
    (tipChecks.state === 'pending' || tipChecks.state === 'failed' || tipChecks.state === 'cancelled') &&
    !obsClaim.stale &&
    obsClaim.context?.predecessorFailure &&
    obsClaim.context.predecessorFailure.affectedDescendants.includes(tip.toLowerCase())
      ? obsClaim.context.predecessorFailure
      : null
  const mainFailing =
    (tipChecks.sha === tip && (tipChecks.state === 'failed' || tipChecks.state === 'cancelled')) ||
    (tipChecks.sha === tip && tipChecks.state === 'pending' && Boolean(activePredFailClaim))
  if (mainFailing) {
    const openRepairPr = await findOpenRepairPull(get, root)
    if (openRepairPr) {
      throw Error('Repair PR #' + openRepairPr.number + ' is already open; do not duplicate repair work.')
    }
    const claimLineage = await verifyDirectRepairAfterShaLineage(get, root, policy, tip)
    const claimRepairMode = effectiveRepairMode(policy, hasLocalDirectFleet(db, repo, directLanding), {
      failingSha: tip,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: claimLineage,
    })
    if (!isRepairLabels(live.labels)) {
      throw Error('Main CI is failing; normal work is held. Only a single scoped bakery:repair issue can be reserved.')
    }
    const matchesTip = isEligibleRepairIssue(live, tip, claimRepairMode)
    const matchesPred = activePredFailClaim
      ? isEligibleRepairIssue(live, activePredFailClaim.sha, claimRepairMode)
      : false
    if (!matchesTip && !matchesPred) {
      throw Error(
        (claimRepairMode === 'pull_request'
          ? 'Isolated repair PR reservation requires a bakery:repair issue declaring repair { failingSha, repro, verify } matching failing '
          : 'Direct repair reservation requires a bakery:repair issue declaring repair { failingSha, repro, verify } matching failing ') +
          targetBranch +
          ' ' +
          (activePredFailClaim?.sha ?? tip).slice(0, 7) +
          '.',
      )
    }
    if (args.repairBase && args.repairBase !== tip) {
      throw Error('Declared repairBase does not match current target ' + targetBranch + ' SHA.')
    }
    const { candidates: createQueue } = await import('./candidates.ts')
    if (createQueue(db, repo).hasActiveRepair(tip)) {
      throw Error('Repair candidate already active for failing ' + targetBranch + ' ' + tip.slice(0, 7) + '.')
    }
    // Always pin stored repairBase to `tip` so atomic single-repair exclusion covers competing workers!
    verifiedRepairBase = tip
    verifiedDelivery = claimRepairMode
  } else if (args.repairBase) {
    throw Error('Main CI is not failing; repair reservation rejected.')
  }
  if (claimInspectsPushRuns && tipChecks.sha === tip && tipChecks.state === 'passed' && !tipChecks.incomplete) {
    try {
      const { recordObservedBoardContext } = await import('./fleet.ts')
      recordObservedBoardContext(db, repo, {
        branch: targetBranch,
        mainSha: tip,
        mainState: 'passed',
        preserveRepairPullsOnSameSha: true,
      })
    } catch {
      // Best-effort observed green main watermark recording.
    }
  }
  const preClaimList = local.list()
  const landedLockCtx = await resolveLandedLockCtx(preClaimList, {
    branch: targetBranch,
    tip,
    state: tipChecks.sha === tip ? tipChecks.state : undefined,
    incomplete: tipChecks.incomplete,
  })
  const existingReplay = local.request(args.owner, args.requestId, {
    allowRenewed: Boolean(slot && args.owner === slot),
  })
  const effectivePreClaimList = applyLandedWriteLockSeparation(preClaimList, landedLockCtx)
  const claimLinkRes =
    verifiedDelivery === 'direct' && verifiedRepairBase === tip
      ? await resolveLiveDirectRepairLinks({
          issue: live,
          allClaims: effectivePreClaimList,
          knownTip: tip,
          knownTipChecks: tipChecks,
          ...(existingReplay ? { self: { number: existingReplay.number, fence: existingReplay.fence } } : {}),
        })
      : { linked, bypassed: null, indeterminate: undefined, assertAtomicPreconditions: undefined }
  if (claimLinkRes.indeterminate) throw Error(claimLinkRes.indeterminate)
  const { clampDispatchWaitMs, ensureTelemetryTable, recordEvent } = await import('./telemetry.ts')
  ensureTelemetryTable(db)
  return {
    authority,
    ...(readOnly && !directLanding ? implementationStep(true) : {}),
    ...(claimLinkRes.bypassed ? { repairBypassedIdlePullOverlap: claimLinkRes.bypassed } : {}),
    ...local.claim(rows, args.number, args.owner, args.requestId, args.revision, args.scope, claimLinkRes.linked, {
      allowRenewed: Boolean(slot && args.owner === slot),
      ...(verifiedRepairBase ? { repairBase: verifiedRepairBase } : {}),
      ...(verifiedDelivery ? { delivery: verifiedDelivery } : {}),
      landedWriteLockContext: landedLockCtx,
      ...(claimLinkRes.assertAtomicPreconditions
        ? { assertAtomicPreconditions: claimLinkRes.assertAtomicPreconditions }
        : {}),
      onCreated: (created) => {
        const claimedAt = Date.now()
        const dispatchWaitMs = clampDispatchWaitMs(claimedAt, args.dispatchedAt)
        recordEvent(
          db,
          repo,
          'build_claimed',
          {
            number: created.number,
            slotLabel: created.owner.split('@')[0],
            ...(dispatchWaitMs !== undefined ? { dispatchWaitMs } : {}),
          },
          claimedAt,
        )
      },
    }),
  }
}

export type DirectSnapshot = ReturnType<ReturnType<typeof createCandidates>['status']> & {
  metrics: ReturnType<ReturnType<typeof createCandidates>['metrics']>
  slots: Omit<ReturnType<ReturnType<typeof createFleetSlots>['list']>[number], 'device'>[]
  hostContention?: import('./telemetry.ts').HostContentionSnapshot[]
  continuousLanding?: boolean
  officialTrainTipSha?: string
  pushQueue?: MainPushQueueStatus
}

export { isDirectFleet }

// Build a read-only, fail-closed context for separating landed write-path locks from verification,
// dependency tracking, and same-issue deduplication. Never mutates git or SQLite.
// Uses the local bare git mirror first (zero API calls when objects exist locally); if a commit is
// absent locally (e.g. an external main advance before integrate fetches it) and a live GitHub read
// handle is supplied, falls back to read-only `/compare/{anc}...{desc}?per_page=1` with strict
// `classifyCompareLineage` verification and marks `indeterminate=true` on transient lookup failures.
export async function buildLandedWriteLockContext(input: {
  db: DatabaseSync
  repo: string
  branch: string
  liveMainTip: string
  liveMainState?: string
  liveMainIncomplete?: boolean
  claims: readonly Claim[]
  gitHasAncestor?: (ancestor: string, descendant: string) => boolean
  githubCompare?: { get: (path: string) => Promise<any>; root: string }
}): Promise<LandedWriteLockContext | null> {
  const landedClaims = input.claims.filter((c) => c.candidate && c.candidateState === 'landed' && c.landedSha)
  if (!landedClaims.length) {
    return null
  }
  const liveTip = input.liveMainTip.trim().toLowerCase()
  if (!/^[a-f0-9]{40}$/.test(liveTip)) return null

  let verifiedGreenMainSha: string | undefined
  if (input.liveMainState === 'passed' && !input.liveMainIncomplete) {
    verifiedGreenMainSha = liveTip
  } else {
    const { readObservedBoardContext } = await import('./fleet.ts')
    const obs = readObservedBoardContext(input.db, input.repo)
    if (obs.context?.branch === input.branch && obs.context.lastPassedMainSha) {
      verifiedGreenMainSha = obs.context.lastPassedMainSha
    }
  }
  if (!verifiedGreenMainSha || !/^[a-f0-9]{40}$/.test(verifiedGreenMainSha)) return null

  const activeBatchCandidateIds = new Set<string>()
  const hasBatchesTable = Boolean(
    input.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidate_batches'").get(),
  )
  if (hasBatchesTable) {
    const batchRows = input.db
      .prepare('SELECT payload FROM candidate_batches WHERE lower(repo)=?')
      .all(input.repo.toLowerCase()) as { payload: string }[]
    for (const r of batchRows) {
      try {
        const b = JSON.parse(String(r.payload)) as { state?: string; candidateIds?: string[] }
        if ((b.state === 'checking' || b.state === 'publishing') && Array.isArray(b.candidateIds)) {
          for (const cid of b.candidateIds) activeBatchCandidateIds.add(cid)
        }
      } catch {
        // Ignore malformed legacy row.
      }
    }
  }

  if (input.gitHasAncestor) {
    return {
      liveMainTip: liveTip,
      verifiedGreenMainSha,
      activeBatchCandidateIds,
      gitHasAncestor: input.gitHasAncestor,
    }
  }

  const { fleetConfig } = await import('./landing.ts')
  let gitDir: string | null = null
  try {
    const cfg = fleetConfig(input.repo)
    if (cfg && existsSync(cfg.directory)) gitDir = cfg.directory
  } catch {
    gitDir = null
  }
  if (!gitDir && !input.githubCompare) return null

  const commitExistsLocal = (shaHex: string): boolean => {
    if (!gitDir) return false
    try {
      execFileSync('git', ['--git-dir', gitDir, '--no-replace-objects', 'cat-file', '-e', shaHex + '^{commit}'], {
        stdio: 'ignore',
        timeout: 3000,
      })
      return true
    } catch {
      return false
    }
  }

  const resolvedPairs = new Map<string, boolean>()
  let indeterminate = false
  const verifyPair = async (ancRaw: string, descRaw: string): Promise<boolean> => {
    const a = ancRaw.trim().toLowerCase()
    const d = descRaw.trim().toLowerCase()
    if (!/^[a-f0-9]{40}$/.test(a) || !/^[a-f0-9]{40}$/.test(d)) return false
    const key = `${a}:${d}`
    const hit = resolvedPairs.get(key)
    if (hit !== undefined) return hit
    if (gitDir && commitExistsLocal(a) && commitExistsLocal(d)) {
      let ok = false
      try {
        execFileSync('git', ['--git-dir', gitDir, '--no-replace-objects', 'merge-base', '--is-ancestor', a, d], {
          stdio: 'ignore',
          timeout: 3000,
        })
        ok = true
      } catch {
        ok = false
      }
      resolvedPairs.set(key, ok)
      return ok
    }
    if (!input.githubCompare) {
      indeterminate = true
      resolvedPairs.set(key, false)
      return false
    }
    try {
      const comparison = await input.githubCompare.get(
        `${input.githubCompare.root}/compare/${a}...${d}?per_page=1`,
      )
      if (!comparison || typeof comparison !== 'object' || Array.isArray(comparison)) {
        indeterminate = true
        resolvedPairs.set(key, false)
        return false
      }
      if (a === d) {
        const status = typeof (comparison as { status?: unknown }).status === 'string'
          ? (comparison as { status: string }).status
          : ''
        const ok = status === 'identical'
        if (!ok) indeterminate = true
        resolvedPairs.set(key, ok)
        return ok
      }
      const lineage = classifyCompareLineage(a, d, comparison)
      if (lineage === 'descendant') {
        resolvedPairs.set(key, true)
        return true
      }
      if (lineage === 'ancestor' || lineage === 'diverged') {
        resolvedPairs.set(key, false)
        return false
      }
      indeterminate = true
      resolvedPairs.set(key, false)
      return false
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // Definitive 404/422 means commit/lineage does not exist on remote; network/5xx/rate-limit is indeterminate.
      if (!/\b(?:404|422)\b/.test(msg)) indeterminate = true
      resolvedPairs.set(key, false)
      return false
    }
  }

  const greenOnLive = await verifyPair(verifiedGreenMainSha, liveTip)
  if (greenOnLive) {
    for (const c of landedClaims) {
      if (c.landedSha) await verifyPair(c.landedSha, verifiedGreenMainSha)
    }
  }

  return {
    liveMainTip: liveTip,
    verifiedGreenMainSha,
    activeBatchCandidateIds,
    indeterminate,
    gitHasAncestor: (ancestor: string, descendant: string) =>
      resolvedPairs.get(`${ancestor.trim().toLowerCase()}:${descendant.trim().toLowerCase()}`) === true,
  }
}

// Fail-closed base guard at candidate_submit: if a new candidate touches paths or devices overlapping
// any still-unverified `landed` candidate, require its `base` commit to descend from that landed SHA
// so stale pre-landing checkouts cannot overwrite or omit landed changes.
export async function verifySubmittedBaseAfterLandedOverlaps(input: {
  landedCandidates: readonly {
    state: string
    landedSha?: string
    files?: readonly string[]
    claim: { number: number; scope: { paths: readonly string[]; devices: readonly string[] } }
  }[]
  claimNumber: number
  claimPaths: readonly string[]
  claimDevices: readonly string[]
  inspectedFiles: readonly string[]
  baseSha: string
  tipSha: string
  targetBranch: string
  hasAncestorAsync: (ancestor: string, descendant: string) => Promise<boolean>
}): Promise<void> {
  const claimDevicesLc = new Set(input.claimDevices.map((d) => d.trim().toLowerCase()))
  for (const landedCand of input.landedCandidates) {
    if (
      landedCand.state !== 'landed' ||
      !landedCand.landedSha ||
      !/^[a-f0-9]{40}$/i.test(landedCand.landedSha) ||
      landedCand.claim.number === input.claimNumber
    ) {
      continue
    }
    // Union both declared scope paths and inspected files so scope-directory overlaps (e.g. `tools` vs `tools/gate.ts`)
    // cannot slip past when `landedCand.files` only contains specific touched files.
    const landedPaths = [...landedCand.claim.scope.paths, ...(landedCand.files ?? [])]
    const touchesSamePath = landedPaths.some(
      (p) =>
        input.inspectedFiles.some((f) => pathMatches(p, f)) ||
        input.claimPaths.some((f) => pathMatches(p, f)),
    )
    const touchesSameDevice = landedCand.claim.scope.devices.some((d) =>
      claimDevicesLc.has(d.trim().toLowerCase()),
    )
    if (!touchesSamePath && !touchesSameDevice) continue
    const baseIncludesLanded = Boolean(await input.hasAncestorAsync(landedCand.landedSha, input.baseSha))
    if (!baseIncludesLanded) {
      throw Error(
        `Candidate base ${input.baseSha.slice(0, 7)} predates landed overlapping issue #${landedCand.claim.number} (${landedCand.landedSha.slice(0, 7)}); rebase onto latest ${input.targetBranch} (${input.tipSha.slice(0, 7)}) and re-verify before submitting.`,
      )
    }
  }
}

export type Dashboard =
  | ReturnType<typeof dashboard>
  | {
      repo: string
      stale: true
      rateLimited?: true
      transient?: true
      retryAfterSec?: number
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
export function buildTeamView(board: Dashboard, cursor: number) {
  if (board.stale === false && board.truncated) {
    throw Error(
      'Board snapshot is truncated/incomplete; run a full board sync (bakery_next) to confirm stale=false, truncated=false.',
    )
  }
  if (board.stale === true || !board.team) {
    throw Error('Refresh the designated coordinator.')
  }
  return {
    ...board.team,
    stale: board.stale,
    truncated: board.truncated,
    cursor,
    approvals: board.approvals,
    progress: board.progress,
    next: board.next,
    runtime: board.runtime,
    ...(board.runtime?.staleSession
      ? {
          resyncGuidance:
            'Stale MCP session detected; reconnect the MCP session and run a full board sync (bakery_next) to confirm stale=false, truncated=false.',
        }
      : {}),
    reservations: board.reservations,
    main: board.main,
    work: board.team.work.map((w) => ({
      ...w,
      gate: board.pulls.find((p) => p.number === w.number)?.nextAction,
    })),
  }
}

// Inspect recent landed predecessor SHAs strictly behind a `pending` target-branch tip (up to `maxPredecessors`
// within `windowMs`). Stops walking immediately on the first `'passed'` SHA so recovered histories never
// false-alarm, records append-only original SHA failure audits, and pinpoints the earliest failing predecessor
// SHA plus all affected descendant SHAs up to `tipSha`.
export async function detectFailedPredecessorLanding(input: {
  db: DatabaseSync
  repo: string
  tipSha: string
  candidatesList: readonly {
    id: string
    state: string
    repair?: boolean
    landedSha?: string
    landedAt?: number
    claim: { number: number }
  }[]
  gitHasAncestor?: (ancestor: string, descendant: string) => boolean
  checkSha: (sha: string) => Promise<{
    sha: string
    state: string
    problems: { name: string; result: string }[]
  }>
  recordOriginalShaFailure?: (
    candidateId: string,
    landedSha: string,
    state: 'failed' | 'cancelled',
    failingChecks?: readonly string[],
  ) => void
  maxPredecessors?: number
  windowMs?: number
  now?: number
}): Promise<PredecessorShaFailure | null> {
  const tipLc = input.tipSha.trim().toLowerCase()
  if (!/^[a-f0-9]{40}$/.test(tipLc)) return null
  const now = input.now ?? Date.now()
  const cutoff = now - (input.windowMs ?? 2 * 3_600_000)
  const maxPreds = Math.max(1, Math.min(12, input.maxPredecessors ?? 6))

  type PredEntry = {
    sha: string
    landedAt: number
    repair: boolean
    candidateIds: string[]
    issues: Set<number>
  }
  const bySha = new Map<string, PredEntry>()
  let tipIsLandedRepair = false
  let tipIsOwnNormalLanding = false
  const addEntry = (
    shaRaw: string,
    landedAt: number,
    isRepair: boolean,
    isOwnLanding: boolean,
    candidateId?: string,
    issueNum?: number,
  ) => {
    const shaLc = shaRaw.trim().toLowerCase()
    if (!/^[a-f0-9]{40}$/.test(shaLc)) return
    if (shaLc === tipLc) {
      if (isOwnLanding) {
        if (isRepair) tipIsLandedRepair = true
        else tipIsOwnNormalLanding = true
      }
      return
    }
    if (landedAt < cutoff) return
    let cur = bySha.get(shaLc)
    if (!cur) {
      cur = { sha: shaLc, landedAt, repair: isRepair, candidateIds: [], issues: new Set() }
      bySha.set(shaLc, cur)
    }
    if (isRepair) cur.repair = true
    if (landedAt > cur.landedAt) cur.landedAt = landedAt
    if (candidateId && !cur.candidateIds.includes(candidateId)) cur.candidateIds.push(candidateId)
    if (typeof issueNum === 'number' && issueNum > 0) cur.issues.add(issueNum)
  }

  for (const c of input.candidatesList) {
    if ((c.state === 'landed' || c.state === 'complete') && c.landedSha) {
      addEntry(c.landedSha, c.landedAt ?? now, Boolean(c.repair), true, c.id, c.claim.number)
    }
  }
  const repoLc = input.repo.toLowerCase()
  const hasCandidateBatchesTable = Boolean(
    input.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidate_batches'").get(),
  )
  if (hasCandidateBatchesTable) {
    const batchRows = input.db
      .prepare('SELECT payload FROM candidate_batches WHERE lower(repo)=? ORDER BY rowid DESC LIMIT 32')
      .all(repoLc) as { payload: string }[]
    for (const r of batchRows) {
      try {
        const b = JSON.parse(String(r.payload)) as {
          state?: string
          head?: string
          parent?: string
          repair?: boolean
          landedAt?: number
          issues?: number[]
          candidateIds?: string[]
        }
        if (b.state !== 'landed' || !b.head) continue
        const landedAt = typeof b.landedAt === 'number' && Number.isFinite(b.landedAt) ? b.landedAt : now
        const issues = Array.isArray(b.issues) ? b.issues : []
        const cids = Array.isArray(b.candidateIds) ? b.candidateIds : []
        if (!issues.length && !cids.length) {
          addEntry(b.head, landedAt, Boolean(b.repair), true)
        } else {
          for (const issue of issues) addEntry(b.head, landedAt, Boolean(b.repair), true, undefined, issue)
          for (const cid of cids) addEntry(b.head, landedAt, Boolean(b.repair), true, cid)
        }
        // Record each landed batch's immediate git parent as a predecessor checkpoint so a green external/PR
        // repair sitting between an older failed SHA and a newer normal batch terminates the walk cleanly.
        if (b.parent && (landedAt >= cutoff || b.head.trim().toLowerCase() === tipLc)) {
          addEntry(b.parent, Math.max(cutoff, landedAt - 1), false, false)
        }
      } catch {
        // Ignore malformed legacy row.
      }
    }
  }
  const hasTrainRunsTable = Boolean(
    input.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='train_runs'").get(),
  )
  if (hasTrainRunsTable) {
    const rows = input.db
      .prepare("SELECT payload, updated_at FROM train_runs WHERE lower(repo)=? AND state='landed' ORDER BY updated_at DESC LIMIT 16")
      .all(repoLc) as { payload: string; updated_at: number }[]
    for (const r of rows) {
      try {
        const run = JSON.parse(String(r.payload)) as {
          mergeSha?: string
          baseSha?: string
          repair?: boolean
          riders?: { number: number }[]
        }
        if (run.mergeSha) {
          const landedAt = Number(r.updated_at) || now
          const riders = Array.isArray(run.riders) ? run.riders : []
          if (!riders.length) addEntry(run.mergeSha, landedAt, Boolean(run.repair), true)
          for (const rider of riders) {
            addEntry(run.mergeSha, landedAt, Boolean(run.repair), true, undefined, rider.number)
          }
          if (run.baseSha && (landedAt >= cutoff || run.mergeSha.trim().toLowerCase() === tipLc)) {
            addEntry(run.baseSha, Math.max(cutoff, landedAt - 1), false, false)
          }
        }
      } catch {
        // Ignore malformed legacy row.
      }
    }
  }

  // Only walk predecessor SHAs when `tip` is an own normal landing (never for an already-landed repair SHA
  // or an external/PR-merged commit). External/PR tips and landed repair tips already hold normal continuous
  // landing via `!ownPendingLanding` until `tip`'s own main CI passes or fails directly.
  if (tipIsLandedRepair || !tipIsOwnNormalLanding) return null

  const ordered = [...bySha.values()]
    .filter((entry) => {
      if (!input.gitHasAncestor) return true
      try {
        return input.gitHasAncestor(entry.sha, tipLc)
      } catch {
        return false
      }
    })
    .sort((a, b) => {
      if (input.gitHasAncestor) {
        try {
          const aAfterB = input.gitHasAncestor(b.sha, a.sha)
          const bAfterA = input.gitHasAncestor(a.sha, b.sha)
          if (aAfterB && !bAfterA) return -1
          if (bAfterA && !aAfterB) return 1
        } catch {
          // Fall back to timestamp order.
        }
      }
      return b.landedAt - a.landedAt
    })
    .slice(0, maxPreds)

  if (!ordered.length) return null

  const traversedNewer: string[] = [tipLc]
  let earliestFailed: {
    sha: string
    state: 'failed' | 'cancelled'
    failingChecks: string[]
    suspectIssues: number[]
    affectedDescendants: string[]
  } | null = null

  for (const entry of ordered) {
    let checked: { sha: string; state: string; problems: { name: string; result: string }[] }
    try {
      checked = await input.checkSha(entry.sha)
    } catch (err) {
      if (earliestFailed) break
      throw err instanceof Error ? err : Error('predecessor_check_indeterminate:' + entry.sha.slice(0, 7))
    }
    if (checked.sha.trim().toLowerCase() !== entry.sha || checked.state === 'unknown') {
      if (earliestFailed) break
      throw Error('predecessor_check_indeterminate:' + entry.sha.slice(0, 7))
    }
    if (checked.state === 'passed') {
      // Any failure older than a verified green SHA has already been repaired!
      break
    }
    if (entry.repair && checked.state === 'pending') {
      // An in-flight landed repair SHA between tip and older failures already addresses older failures;
      // if this repair itself fails, it will be caught directly on the next check.
      break
    }
    if (checked.state === 'failed' || checked.state === 'cancelled') {
      const failingChecks = [
        ...new Set(
          checked.problems
            .filter((p) => !['pending', 'success', 'neutral', 'skipped'].includes(p.result.toLowerCase()))
            .map((p) => p.name),
        ),
      ]
      if (input.recordOriginalShaFailure) {
        for (const cid of entry.candidateIds) {
          try {
            input.recordOriginalShaFailure(cid, entry.sha, checked.state, failingChecks)
          } catch {
            // Best-effort append-only original SHA failure audit.
          }
        }
      }
      earliestFailed = {
        sha: entry.sha,
        state: checked.state,
        failingChecks,
        suspectIssues: [...entry.issues].sort((a, b) => a - b),
        affectedDescendants: [...traversedNewer],
      }
    }
    traversedNewer.push(entry.sha)
  }

  if (!earliestFailed) return null
  return {
    ...earliestFailed,
    detectedAt: now,
  }
}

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
  options?: {
    canEditPull?: boolean
    updatedEditors?: readonly { number: number; newHead: string; owner: string }[]
    runtime?: RuntimeInfo
    trainExecutor?: TrainExecutorDiagnosis
    activeTrain?: TrainRun | null
    writerConfiguredHere?: boolean
    writerHeartbeat?: ObservedWriterHeartbeat
    orchestratorConsumer?: ObservedOrchestratorConsumer
    orchestratorState?: ExternalOrchestratorState
    directRepairAfterShaLineage?: RepairAfterShaLineage
    predecessorFailure?: PredecessorShaFailure | null
    pauseObserved?: boolean
    callCancelled?: boolean
    localPoolLocks?: ReadonlyMap<string, { slot: string; pid: number; acquiredAt: number; poolFile: string }>
  },
) {
  const runtime = options?.runtime ?? runtimeStatus()
  const staleSession = Boolean(runtime.staleSession)
  const policyForRepo = repoPolicy(repo)
  const canEditPull = options?.canEditPull ?? true
  const editorByPullHead = new Map<string, string>()
  for (const r of records) {
    if (r.outcome === 'updated' && r.newHead) editorByPullHead.set(`${r.number}:${r.newHead}`, r.owner)
  }
  for (const e of options?.updatedEditors ?? []) {
    editorByPullHead.set(`${e.number}:${e.newHead}`, e.owner)
  }
  const policyCheckNameLc = policyForRepo.deferredCheckPolicy?.checkName
  let suppressedUnchangedPullInspections = 0
  const pulls = delivery.pulls.map(({ files, ...p }) => {
    const liveEvidence = pullEvidenceSnapshot({
      draft: p.draft,
      mergeable: p.mergeable,
      ci: p.ci,
      review: p.review,
      failedChecks: p.failedChecks,
    })
    const latestRecord = records.find(
      (r) =>
        r.number === p.number &&
        r.head === p.head &&
        (!r.target || r.target === p.target) &&
        (r.outcome === 'blocked' || r.outcome === 'inspected') &&
        Boolean(r.inheritedFailure),
    )
    const inheritedFailure = projectInheritedFailure({
      attestation: latestRecord?.inheritedFailure,
      stale: false,
      targetBranch: p.target,
      defaultBranch: delivery.branch,
      mainSha: delivery.main.sha,
      mainState: delivery.main.state,
      mainProblems: delivery.main.problems,
      prFailedChecks: p.failedChecks,
      deferredPolicyCheckName: policyCheckNameLc,
      deferred: Boolean(p.train?.deferred),
      conflicting: p.mergeable === 'CONFLICTING',
      review: p.review,
    })
    const reverifyAfterMainRecovery = inheritedFailure?.status === 'ready_to_reverify_after_main_recovery'
    const inspection = records.find(
      (r) =>
        r.number === p.number &&
        (r.outcome === 'active' ||
          ((r.outcome === 'blocked' || r.outcome === 'inspected') &&
            r.head === p.head &&
            r.base === p.base &&
            (!r.target || r.target === p.target) &&
            !reverifyAfterMainRecovery &&
            pullEvidenceMatches(r.evidenceSnapshot, liveEvidence))),
    )
    if (inspection && (inspection.outcome === 'blocked' || inspection.outcome === 'inspected')) {
      suppressedUnchangedPullInspections++
    }
    const lastEditedBy = editorByPullHead.get(`${p.number}:${p.head}`)
    const editAssessment = assessPullEditPath({ ...p, files }, delivery.branch, policyForRepo, {
      canEditPull,
    })
    const editEligible = editAssessment.editEligible
    const editMeta = {
      editPath: editAssessment.editPath as PullEditPath,
      editEligible,
      ...(editAssessment.replaceFromMainEligible !== undefined
        ? { replaceFromMainEligible: editAssessment.replaceFromMainEligible }
        : {}),
      ...(editAssessment.reason ? { editInfeasibleReason: editAssessment.reason } : {}),
    }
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
        ...editMeta,
        inspection: inspection ?? null,
        handoff,
        nextAction: pending && approval ? handoff.next : p.nextAction,
        ...(lastEditedBy ? { lastEditedBy } : {}),
        ...(inheritedFailure ? { inheritedFailure } : {}),
      }
    }
    if (!inspection)
      return {
        ...p,
        ...editMeta,
        inspection: null,
        ...(lastEditedBy ? { lastEditedBy } : {}),
        ...(inheritedFailure ? { inheritedFailure } : {}),
      }
    const nextAction =
      inspection.outcome === 'active'
        ? inspection.expires <= Date.now() ||
          p.head !== inspection.head ||
          (!isWriteInspectionMode(inspection.mode) && p.base !== inspection.base) ||
          (Boolean(inspection.target) && p.target !== inspection.target)
          ? 'Reconcile owner'
          : inspection.mode === 'replace_from_main'
            ? 'Rebasing PR'
            : inspection.mode === 'edit'
              ? 'Editing PR'
              : 'In review'
        : inspection.outcome === 'blocked'
          ? 'Resolve blocker'
          : 'Check evidence'
    return {
      ...p,
      ...editMeta,
      inspection,
      nextAction,
      ...(lastEditedBy ? { lastEditedBy } : {}),
      ...(inheritedFailure ? { inheritedFailure } : {}),
    }
  })
  const inheritedWaitlistMap = new Map<
    string,
    {
      advisoryOnly: true
      status: 'waiting_for_main_recovery' | 'ready_to_reverify_after_main_recovery'
      failingMainSha: string
      currentMainSha: string
      checkName: string
      location: string
      diagnostic: string
      blobSha: string
      repairIssue?: number
      repairPull?: number
      pulls: number[]
      doNotDuplicateFixOnPulls: number[]
      nextAdvisory: string
    }
  >()
  for (const p of pulls) {
    const inf = 'inheritedFailure' in p ? p.inheritedFailure : undefined
    if (!inf) continue
    const key = [
      inf.status,
      inf.failingMainSha.toLowerCase(),
      inf.checkName.toLowerCase(),
      inf.location.toLowerCase(),
      inf.blobSha.toLowerCase(),
      inf.repairIssue ?? '',
      inf.repairPull ?? '',
    ].join('|')
    const existing = inheritedWaitlistMap.get(key)
    if (existing) {
      if (!existing.pulls.includes(p.number)) existing.pulls.push(p.number)
      if (inf.doNotDuplicateFixOnPull && !existing.doNotDuplicateFixOnPulls.includes(p.number))
        existing.doNotDuplicateFixOnPulls.push(p.number)
    } else {
      inheritedWaitlistMap.set(key, {
        advisoryOnly: true,
        status: inf.status,
        failingMainSha: inf.failingMainSha,
        currentMainSha: delivery.main.sha,
        checkName: inf.checkName,
        location: inf.location,
        diagnostic: inf.diagnostic,
        blobSha: inf.blobSha,
        ...(inf.repairIssue !== undefined ? { repairIssue: inf.repairIssue } : {}),
        ...(inf.repairPull !== undefined ? { repairPull: inf.repairPull } : {}),
        pulls: [p.number],
        doNotDuplicateFixOnPulls: inf.doNotDuplicateFixOnPull ? [p.number] : [],
        nextAdvisory:
          inf.status === 'waiting_for_main_recovery'
            ? 'Advisory only: wait for ' +
              delivery.branch +
              ' recovery before re-verifying grouped PRs; do not duplicate the main repair on individual PRs.'
            : 'Advisory only: ' +
              delivery.branch +
              ' recovered at ' +
              delivery.main.sha.slice(0, 7) +
              '; re-verify grouped PRs on the updated target branch (no check or approval relaxation).',
      })
    }
  }
  const inheritedFailureWaitlist = [...inheritedWaitlistMap.values()].map((entry) => ({
    ...entry,
    pulls: [...entry.pulls].sort((a, b) => a - b),
    doNotDuplicateFixOnPulls: [...entry.doNotDuplicateFixOnPulls].sort((a, b) => a - b),
  }))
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
  const activePullEditLocks = records
    .filter(
      (r) =>
        r.outcome === 'active' &&
        isWriteInspectionMode(r.mode) &&
        Array.isArray(r.paths) &&
        r.paths.length > 0,
    )
    .map((r) => ({ number: r.number, paths: r.paths! }))
  const activePullInspectionNumbers = new Set(records.filter((r) => r.outcome === 'active').map((r) => r.number))
  const activeSlicePullNumbers = new Set(
    (roster?.checks ?? []).filter((c) => c.outcome === 'active').map((c) => c.number),
  )
  const pullsHaveVerifiedLabels = !('linksOnly' in delivery && delivery.linksOnly)
  const pullsByNumberForRepair = new Map(
    delivery.pulls.map((p) => [
      p.number,
      { labels: p.labels ?? [], labelsVerified: pullsHaveVerifiedLabels && Array.isArray(p.labels) },
    ]),
  )
  const openRepairPullCountForPlan = pulls.filter((p) => isRepairLabels(p.labels)).length
  const planRepairMode = effectiveRepairMode(policyForRepo, isDirectFleet(direct), {
    failingSha: delivery.main.sha,
    hasOpenRepairPull: openRepairPullCountForPlan > 0,
    directRepairAfterShaLineage: options?.directRepairAfterShaLineage,
  })
  const boardMainDefinitivelyFailed =
    !staleSession &&
    !delivery.truncated &&
    !delivery.main.incomplete &&
    pullsHaveVerifiedLabels &&
    (delivery.main.state === 'failed' || delivery.main.state === 'cancelled')
  const boardActiveChecks = Boolean(
    direct?.batches.some((b) => b.checks.some((c) => c.outcome === 'active')) ||
      (direct?.staleChecks?.length ?? 0) > 0 ||
      (roster?.activeCandidateChecks ?? 0) > 0,
  )
  const blockedCandidateKeys = new Set<string>()
  const blockedCandidateRevisions = new Map<number, string>()
  for (const cand of direct?.candidates ?? []) {
    if (cand.state === 'blocked' && cand.number != null && cand.revision) {
      blockedCandidateKeys.add(`${cand.number}:${cand.revision}`)
      blockedCandidateRevisions.set(cand.number, cand.revision)
    }
  }
  const claimedNumbers = new Set(claims.map((c) => c.number))
  const blockedSameRevRows = rows.filter(
    (r) =>
      r.group !== 'Closed' &&
      !claimedNumbers.has(r.number) &&
      blockedCandidateKeys.has(`${r.number}:${r.revision}`),
  )
  const blockedSameRevNums = new Set(blockedSameRevRows.map((r) => r.number))
  const planRows = blockedSameRevNums.size ? rows.filter((r) => !blockedSameRevNums.has(r.number)) : rows
  const rawRepairBypassForPlan = effectiveLinksForUniqueDirectRepair({
    rows,
    linked,
    pullsByNumber: pullsByNumberForRepair,
    mainFailed: boardMainDefinitivelyFailed,
    failingSha: delivery.main.sha,
    repairMode: planRepairMode,
    openRepairPullsCount: openRepairPullCountForPlan,
    activeTrain: Boolean(options?.activeTrain),
    claims,
    activePullEditLocks,
    activePullInspectionNumbers,
    activeSlicePullNumbers,
    activeCandidateChecksOnOtherBatches: boardActiveChecks,
    isRepairEligible: (r, sha) => isEligibleRepairIssue(r, sha, 'direct'),
    isRepairPullLabels: isRepairLabels,
  })
  const repairBypassForPlan =
    rawRepairBypassForPlan.bypassed && !blockedSameRevNums.has(rawRepairBypassForPlan.bypassed.issue)
      ? rawRepairBypassForPlan
      : { linked, bypassed: null }
  const { ready: candidates, held: waiting } = plan(
    planRows,
    claims,
    delivery.truncated ? 0 : limit,
    repairBypassForPlan.linked,
    activePullEditLocks,
  )
  const effectiveRepairBypass =
    repairBypassForPlan.bypassed &&
    (candidates.some((c) => c.number === repairBypassForPlan.bypassed!.issue) ||
      waiting.some((w) => w.number === repairBypassForPlan.bypassed!.issue && w.reason === 'capacity'))
      ? repairBypassForPlan.bypassed
      : null
  const suppressedUnchangedBlockedIssues = blockedSameRevRows.length
  for (const r of blockedSameRevRows) {
    waiting.push({ number: r.number, reason: 'candidate_blocked_same_revision', owner: undefined })
  }
  if (delivery.truncated)
    for (const item of waiting) if (item.reason === 'capacity') item.reason = 'verify_pr_links'
  const byNumber = new Map(rows.map((r) => [r.number, r]))
  const pullsWithFiles = delivery.pulls.map((raw) => {
    const decorated = pulls.find((p) => p.number === raw.number)
    return {
      number: raw.number,
      files: raw.files,
      mergeable: raw.mergeable,
      draft: raw.draft,
      author: raw.author,
      nextAction: decorated?.nextAction ?? raw.nextAction,
      inspection: decorated?.inspection ?? null,
    }
  })
  const serialRegistryPaths = policyForRepo.serialRegistryPaths ?? []
  const companionRules = policyForRepo.scopeCompanionRules ?? []
  const consumerRules = policyForRepo.consumerVerificationRules ?? []
  const main = delivery.main.state

  // Post-recovery lineage for direct-landed issues whose original landed SHA failed/cancelled main CI:
  // preserves the original failed SHA record verbatim, keeps dependent issues strictly held in plan(),
  // and distinguishes awaiting_main_recovery vs independent_reverification_required vs reverified_on_descendant.
  const depHoldersByDep = new Map<number, number[]>()
  for (const w of waiting) {
    const depMatch = /^dependency #(\d+)$/.exec(w.reason)
    if (!depMatch) continue
    const depNum = Number(depMatch[1])
    const list = depHoldersByDep.get(depNum) ?? []
    list.push(w.number)
    depHoldersByDep.set(depNum, list)
  }
  const postMergeReverification = (direct?.postMergeAudits ?? []).map((entry) => {
    const issueRow = byNumber.get(entry.number)
    const audit = entry.audit
    const shortOrig = audit.originalLandedSha.slice(0, 7)
    const shortMain = delivery.main.sha.slice(0, 7)
    const dependentIssues = depHoldersByDep.get(entry.number) ?? []
    const status:
      | 'reverified_on_descendant'
      | 'verified_on_github'
      | 'original_sha_passed_on_rerun'
      | 'independent_reverification_required'
      | 'awaiting_main_recovery' = audit.reverification
      ? 'reverified_on_descendant'
      : issueRow?.workflow === 'verified'
        ? 'verified_on_github'
        : main === 'passed' && delivery.main.sha === audit.originalLandedSha
          ? 'original_sha_passed_on_rerun'
          : main === 'passed' && delivery.main.sha !== audit.originalLandedSha
            ? 'independent_reverification_required'
            : 'awaiting_main_recovery'
    const depNote = dependentIssues.length
      ? ` Dependent issue(s) ${dependentIssues.map((n) => '#' + n).join(', ')} remain strictly held until verified.`
      : ''
    const missingConsumerVerifications =
      status === 'reverified_on_descendant' || status === 'verified_on_github'
        ? []
        : (entry.missingConsumerVerifications ?? [])
    const consumerNote = missingConsumerVerifications.length
      ? ` Current consumerVerificationRules also require separate descendant-SHA attestation on the exact green descendant head for ${missingConsumerVerifications
          .map(
            (m) =>
              `${m.gate}(${[
                ...(m.missingConsumers.length ? [`consumers: ${m.missingConsumers.join(', ')}`] : []),
                ...(m.missingRequiredTests.length ? [`requiredTests: ${m.missingRequiredTests.join(', ')}`] : []),
              ].join('; ')})`,
          )
          .join(', ')} via an authorized independent verifier slot calling candidate_acceptance(reverifyOnDescendant=true, gate=..., verifiedConsumers=[...]) without modifying historical receipts.`
      : ''
    const guidance =
      status === 'reverified_on_descendant'
        ? `Original landed SHA ${shortOrig} remains recorded as ${audit.originalState}; separate independent re-verification completed on descendant SHA ${audit.reverification!.head.slice(0, 7)}.`
        : status === 'verified_on_github'
          ? `Original landed SHA ${shortOrig} had recorded ${audit.originalState}, and #${entry.number} is now verified on GitHub.`
          : status === 'original_sha_passed_on_rerun'
            ? `Original landed SHA ${shortOrig} previously ${audit.originalState} but passed on rerun; complete normal exact-SHA verify_direct on ${shortOrig} without reverifyOnDescendant.`
            : status === 'independent_reverification_required'
              ? `Original landed SHA ${shortOrig} ${audit.originalState} main CI (preserved; never overwritten). Main recovered at ${shortMain}; separate independent re-verification on a green descendant SHA (candidate_acceptance + verify_direct with reverifyOnDescendant=true) is required before #${entry.number} can be verified.${consumerNote}${depNote} No auto-unlock or repair-CI substitution.`
              : `Original landed SHA ${shortOrig} ${audit.originalState} main CI (preserved; never overwritten). Wait for main recovery before scheduling separate independent descendant-SHA re-verification for #${entry.number}.${depNote}`
    return {
      number: entry.number,
      workflow: issueRow?.workflow ?? 'unknown',
      originalLandedSha: audit.originalLandedSha,
      originalShaState: audit.originalState,
      ...(audit.failingChecks?.length ? { failingChecks: audit.failingChecks } : {}),
      currentMainSha: delivery.main.sha,
      currentMainState: main,
      status,
      dependentIssues,
      ...(audit.descendantAcceptance && !audit.reverification
        ? {
            pendingDescendantAcceptance: {
              head: audit.descendantAcceptance.head,
              agent: audit.descendantAcceptance.agent.split('@', 1)[0],
              count: audit.descendantAcceptance.count,
            },
          }
        : {}),
      ...(audit.descendantConsumerVerifications?.length
        ? {
            descendantConsumerVerifications: audit.descendantConsumerVerifications.map((v) => ({
              gate: v.gate,
              head: v.head,
              agent: v.agent.split('@', 1)[0],
              count: v.count,
              verifiedConsumers: v.verifiedConsumers,
            })),
          }
        : {}),
      ...(missingConsumerVerifications.length
        ? { missingDescendantConsumerVerifications: missingConsumerVerifications }
        : {}),
      separateDescendantProof: audit.reverification ?? null,
      guidance,
    }
  })
  const postMergeByNumber = new Map(postMergeReverification.map((item) => [item.number, item]))

  const occupiedScopeEntries: { number: number | null; paths: readonly string[] }[] = companionRules.length
    ? [
        ...claims
          .filter((c) => !c.writeLockReleased && c.scope?.paths?.length)
          .map((c) => ({ number: c.number, paths: c.scope.paths })),
        ...activePullEditLocks.map((e) => ({ number: null, paths: e.paths })),
        ...rows
          .filter((r) => r.group !== 'Closed' && r.scope?.paths?.length)
          .map((r) => ({ number: r.number, paths: r.scope!.paths })),
      ]
    : []
  const occupiedPathsExcluding = (issueNumber: number): string[] =>
    occupiedScopeEntries.flatMap((entry) => (entry.number === issueNumber ? [] : entry.paths))

  // Compute companion warnings in deterministic ascending issue-number order across all ready + held
  // issues so sibling issues on the same board never collide on identical `suggestedPath` values
  // (even when `suggestedPathTemplate` omits `{number}` or across different `limit` splits).
  const scopeWarningsByNumber = new Map<number, ReturnType<typeof checkScopeCompanions>>()
  if (companionRules.length) {
    const orderedIssues = [
      ...new Map(
        [
          ...candidates.map((i) => [i.number, i.scope?.paths] as const),
          ...waiting.map((w) => [w.number, byNumber.get(w.number)?.scope?.paths] as const),
        ],
      ).entries(),
    ].sort((a, b) => a[0] - b[0])
    const reservedSuggestedPaths: string[] = []
    for (const [issueNumber, issuePaths] of orderedIssues) {
      const warnings = checkScopeCompanions(issuePaths, companionRules, pullsWithFiles, {
        issueNumber,
        occupiedPaths: [...occupiedPathsExcluding(issueNumber), ...reservedSuggestedPaths],
        truncated: delivery.truncated,
      })
      scopeWarningsByNumber.set(issueNumber, warnings)
      for (const w of warnings) {
        if (w.suggestedPath) reservedSuggestedPaths.push(w.suggestedPath)
      }
    }
  }

  const ready = candidates.map((i) => {
    const scopeWarnings = scopeWarningsByNumber.get(i.number) ?? []
    const consumerReq = consumerRules.length
      ? requiredConsumersFor(i.scope?.paths, consumerRules)
      : { consumers: [], requiredTests: [] }
    return {
      ...i,
      track: issueTrack(i),
      ...(effectiveRepairBypass?.issue === i.number
        ? { repairBypassedIdlePullOverlap: effectiveRepairBypass }
        : {}),
      ...(scopeWarnings.length ? { scopeWarnings } : {}),
      ...(consumerReq.consumers.length ? { requiredConsumers: consumerReq.consumers } : {}),
      ...(consumerReq.requiredTests.length ? { requiredConsumerTests: consumerReq.requiredTests } : {}),
    }
  })
  const held = waiting.map((wait) => {
    const issue = byNumber.get(wait.number)
    const overlaps: PullOverlapDetail[] = linked.has(wait.number)
      ? describePullOverlaps(issue, linked.get(wait.number), pullsWithFiles, serialRegistryPaths)
      : []
    const scopeWarnings = scopeWarningsByNumber.get(wait.number) ?? []
    const requiredConsumers = consumerRules.length
      ? requiredConsumersFor(issue?.scope?.paths, consumerRules).consumers
      : []
    const depMatch = /^dependency #(\d+)$/.exec(wait.reason)
    const depAudit = depMatch ? postMergeByNumber.get(Number(depMatch[1])) : undefined
    const dependencyPostMerge =
      depAudit &&
      depAudit.status !== 'reverified_on_descendant' &&
      depAudit.status !== 'verified_on_github'
        ? {
            dependency: depAudit.number,
            originalLandedSha: depAudit.originalLandedSha,
            originalShaState: depAudit.originalShaState,
            status: depAudit.status,
            guidance: depAudit.guidance,
          }
        : undefined
    return {
      ...issue,
      ...wait,
      track: issueTrack(issue, wait.reason),
      ...(overlaps.length ? { overlaps } : {}),
      ...(scopeWarnings.length ? { scopeWarnings } : {}),
      ...(requiredConsumers.length ? { requiredConsumers } : {}),
      ...(dependencyPostMerge ? { dependencyPostMerge } : {}),
    }
  })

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
                          p.mergeable === 'CONFLICTING' ||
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
    const leaseExpired = claim.expires <= now
    const claimLinked =
      !claim.candidate &&
      claim.repairBase &&
      claim.repairBase.toLowerCase() === delivery.main.sha.toLowerCase() &&
      claim.delivery === 'direct'
        ? effectiveLinksForUniqueDirectRepair({
            rows,
            linked,
            pullsByNumber: pullsByNumberForRepair,
            mainFailed: boardMainDefinitivelyFailed,
            failingSha: delivery.main.sha,
            repairMode: planRepairMode,
            openRepairPullsCount: openRepairPullCountForPlan,
            activeTrain: Boolean(options?.activeTrain),
            claims,
            activePullEditLocks,
            activePullInspectionNumbers,
            activeSlicePullNumbers,
            activeCandidateChecksOnOtherBatches: boardActiveChecks,
            isRepairEligible: (r, sha) => isEligibleRepairIssue(r, sha, 'direct'),
            isRepairPullLabels: isRepairLabels,
            self: { number: claim.number, fence: claim.fence },
          }).linked
        : linked
    const rawConflictDetail = claim.candidate
      ? null
      : diagnoseInvalidClaim(rows, claim, claims, claimLinked, activePullEditLocks)
    const rawConflicted = rawConflictDetail !== null
    const conflicted = delivery.truncated || rawConflicted
    const conflictReason: ReservationConflictReason | undefined = !conflicted
      ? undefined
      : staleSession
        ? 'stale_mcp_session'
        : delivery.truncated
          ? 'board_truncated'
          : 'actual_conflict'
    const conflictDetail = !conflicted
      ? undefined
      : delivery.truncated && !rawConflicted
        ? 'delivery_truncated'
        : (rawConflictDetail ?? 'delivery_truncated')
    const reconcileGuidance = leaseExpired
      ? conflictReason === 'stale_mcp_session'
        ? 'Lease expired; confirm the worker stopped before releasing, then reconnect the stale MCP session and run a full board sync (bakery_next) to confirm stale=false, truncated=false before re-claiming.'
        : conflictReason === 'board_truncated'
          ? 'Lease expired; confirm the worker stopped before releasing, then run a full board sync (bakery_next) to confirm stale=false, truncated=false before re-claiming.'
          : 'Lease expired; confirm the worker stopped and reconcile before re-claiming.'
      : conflictReason === 'stale_mcp_session'
        ? 'Stale MCP session detected; reconnect the MCP session and run a full board sync (bakery_next) to confirm stale=false, truncated=false before stopping or reclaiming.'
        : conflictReason === 'board_truncated'
          ? 'Board snapshot is truncated/incomplete; run a full board sync (bakery_next) to confirm stale=false, truncated=false before treating this reservation as conflicted.'
          : conflictReason === 'actual_conflict'
            ? 'Confirmed conflict on a complete board; confirm the worker stopped and reconcile before re-claiming.'
            : undefined
    return {
      visible: {
        ...visible,
        conflicted,
        ...(conflictReason ? { conflictReason } : {}),
        ...(conflictDetail ? { conflictDetail } : {}),
        ...(reconcileGuidance ? { reconcileGuidance } : {}),
      },
      rawConflicted,
    }
  })
  const reportedOrchestratorState = options?.orchestratorState
  const clearedObserved = reportedOrchestratorState === 'cleared'
  const pauseObserved = Boolean(options?.pauseObserved || reportedOrchestratorState === 'paused')
  const haltedByOrchestrator = pauseObserved || clearedObserved
  const callCancelled = Boolean(options?.callCancelled)
  const visibleReservations = reservationChecks.map((entry) => entry.visible)
  const resolvedNext = staleSession
    ? 'reconnect_stale_mcp_session'
    : clearedObserved && !delivery.truncated
      ? 'respect_cleared_goal'
      : pauseObserved && !delivery.truncated
        ? 'respect_pause'
        : full && (next === 'claim_scoped_work' || next === 'inspect_pull_gates')
          ? 'monitor_workers'
          : next

  // Structured session-recovery snapshot so restarted sessions resume safely without duplicate claims
  // or forced reclamation, distinguishing explicit stop confirmation from external approval waits.
  const activeReservations: {
    number: number
    owner: string
    revision: string
    started: boolean
    expires: number
    expiresInMs: number
    liveness: LeaseLiveness
    heartbeatAt?: number
    heartbeatAgeMs?: number
    progress?: LeaseProgress
    conflicted?: boolean
    conflictReason?: ReservationConflictReason
    conflictDetail?: string
    reconcileGuidance?: string
  }[] = []
  const activeVerifications: {
    kind: 'candidate_check' | 'pull_inspection' | 'team_check'
    ref: string
    gate: string
    head: string
    base: string
    owner: string
    expires: number
    expiresInMs: number
    renewals?: number
    liveness?: LeaseLiveness
    heartbeatAt?: number
    heartbeatAgeMs?: number
    progress?: LeaseProgress
  }[] = []
  const activePullEdits: {
    number: number
    head: string
    base: string
    headRef: string
    author: string
    paths: string[]
    owner: string
    expires: number
    expiresInMs: number
    renewals?: number
    liveness?: LeaseLiveness
    heartbeatAt?: number
    heartbeatAgeMs?: number
    progress?: LeaseProgress
  }[] = []
  const expiredOrStopRequired: {
    kind: 'reservation' | 'candidate_check' | 'stale_candidate_check' | 'pull_inspection' | 'pull_edit' | 'team_check'
    ref: string
    owner: string
    reason: 'confirm_stop' | 'reconcile_changed_target'
    leaseExpired: boolean
    conflictReason?: ReservationConflictReason
    conflictDetail?: string
    reconcileGuidance?: string
    heartbeatAt?: number
    lastStep?: string
    lastCompletedStep?: string
  }[] = []

  for (const { visible: r, rawConflicted } of reservationChecks) {
    if (r.candidate || r.owner.startsWith('candidate/')) continue
    const leaseExpired = r.expires <= now
    const confirmedConflict = !delivery.truncated && !staleSession && rawConflicted
    if (leaseExpired || confirmedConflict) {
      expiredOrStopRequired.push({
        kind: 'reservation',
        ref: '#' + r.number,
        owner: r.owner,
        reason: confirmedConflict && !leaseExpired ? 'reconcile_changed_target' : 'confirm_stop',
        leaseExpired,
        ...(r.conflictReason ? { conflictReason: r.conflictReason } : {}),
        ...(r.conflictDetail ? { conflictDetail: r.conflictDetail } : {}),
        ...(r.reconcileGuidance ? { reconcileGuidance: r.reconcileGuidance } : {}),
        ...(r.progress?.heartbeatAt ? { heartbeatAt: r.progress.heartbeatAt } : {}),
        ...(r.progress?.step ? { lastStep: r.progress.step } : {}),
        ...(r.progress?.lastCompletedStep ? { lastCompletedStep: r.progress.lastCompletedStep } : {}),
      })
    } else {
      const liveness = classifyLeaseLiveness({ expires: r.expires, progress: r.progress }, now)
      activeReservations.push({
        number: r.number,
        owner: r.owner,
        revision: r.revision,
        started: Boolean(r.started),
        expires: r.expires,
        expiresInMs: Math.max(0, r.expires - now),
        liveness,
        ...(r.progress
          ? {
              heartbeatAt: r.progress.heartbeatAt,
              heartbeatAgeMs: Math.max(0, now - r.progress.heartbeatAt),
              progress: r.progress,
            }
          : {}),
        ...(r.conflicted
          ? {
              conflicted: true,
              ...(r.conflictReason ? { conflictReason: r.conflictReason } : {}),
              ...(r.conflictDetail ? { conflictDetail: r.conflictDetail } : {}),
              ...(r.reconcileGuidance ? { reconcileGuidance: r.reconcileGuidance } : {}),
            }
          : {}),
      })
    }
  }
  for (const rec of records) {
    if (rec.outcome !== 'active') continue
    const livePull = pulls.find((p) => p.number === rec.number)
    const isEdit = isWriteInspectionMode(rec.mode)
    const changed =
      !delivery.truncated &&
      (!livePull ||
        livePull.head !== rec.head ||
        (!isEdit && livePull.base !== rec.base) ||
        (Boolean(rec.target) && livePull.target !== rec.target))
    const leaseExpired = rec.expires <= now
    if (leaseExpired || changed) {
      expiredOrStopRequired.push({
        kind: isEdit ? 'pull_edit' : 'pull_inspection',
        ref: 'PR #' + rec.number,
        owner: rec.owner,
        reason: changed && !leaseExpired ? 'reconcile_changed_target' : 'confirm_stop',
        leaseExpired,
        ...(rec.progress?.heartbeatAt ? { heartbeatAt: rec.progress.heartbeatAt } : {}),
        ...(rec.progress?.step ? { lastStep: rec.progress.step } : {}),
        ...(rec.progress?.lastCompletedStep ? { lastCompletedStep: rec.progress.lastCompletedStep } : {}),
      })
    } else if (isEdit) {
      const liveness = classifyLeaseLiveness({ expires: rec.expires, progress: rec.progress }, now)
      activePullEdits.push({
        number: rec.number,
        head: rec.head,
        base: rec.base,
        headRef: rec.headRef ?? '',
        author: rec.author ?? '',
        paths: rec.paths ?? [],
        owner: rec.owner,
        expires: rec.expires,
        expiresInMs: Math.max(0, rec.expires - now),
        ...(rec.renewals ? { renewals: rec.renewals } : {}),
        liveness,
        ...(rec.progress
          ? {
              heartbeatAt: rec.progress.heartbeatAt,
              heartbeatAgeMs: Math.max(0, now - rec.progress.heartbeatAt),
              progress: rec.progress,
            }
          : {}),
      })
    } else {
      const liveness = classifyLeaseLiveness({ expires: rec.expires, progress: rec.progress }, now)
      activeVerifications.push({
        kind: 'pull_inspection',
        ref: 'PR #' + rec.number,
        gate: 'inspect',
        head: rec.head,
        base: rec.base,
        owner: rec.owner,
        expires: rec.expires,
        expiresInMs: Math.max(0, rec.expires - now),
        ...(rec.renewals ? { renewals: rec.renewals } : {}),
        liveness,
        ...(rec.progress
          ? {
              heartbeatAt: rec.progress.heartbeatAt,
              heartbeatAgeMs: Math.max(0, now - rec.progress.heartbeatAt),
              progress: rec.progress,
            }
          : {}),
      })
    }
  }
  for (const chk of roster?.checks ?? []) {
    if (chk.outcome !== 'active') continue
    const livePull = pulls.find((p) => p.number === chk.number)
    const changed =
      !delivery.truncated && (!livePull || livePull.head !== chk.head || livePull.base !== chk.base)
    const leaseExpired = chk.expires <= now
    if (leaseExpired || changed) {
      expiredOrStopRequired.push({
        kind: 'team_check',
        ref: 'PR #' + chk.number,
        owner: chk.agent,
        reason: changed && !leaseExpired ? 'reconcile_changed_target' : 'confirm_stop',
        leaseExpired,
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
        expiresInMs: Math.max(0, chk.expires - now),
      })
    }
  }
  if (direct) {
    for (const batch of direct.batches) {
      const ref = batch.issues.map((n) => '#' + n).join(', ')
      for (const chk of batch.checks) {
        if (chk.outcome !== 'active') continue
        const leaseExpired = chk.expires <= now
        if (chk.reconcile || leaseExpired) {
          expiredOrStopRequired.push({
            kind: 'candidate_check',
            ref,
            owner: chk.agent,
            reason: 'confirm_stop',
            leaseExpired,
            ...(chk.progress?.heartbeatAt ? { heartbeatAt: chk.progress.heartbeatAt } : {}),
            ...(chk.progress?.step ? { lastStep: chk.progress.step } : {}),
            ...(chk.progress?.lastCompletedStep ? { lastCompletedStep: chk.progress.lastCompletedStep } : {}),
          })
        } else {
          const liveness = classifyLeaseLiveness({ expires: chk.expires, progress: chk.progress }, now)
          activeVerifications.push({
            kind: 'candidate_check',
            ref,
            gate: chk.gate,
            head: batch.head,
            base: batch.parent,
            owner: chk.agent,
            expires: chk.expires,
            expiresInMs: Math.max(0, chk.expires - now),
            liveness,
            ...(chk.progress
              ? {
                  heartbeatAt: chk.progress.heartbeatAt,
                  heartbeatAgeMs: Math.max(0, now - chk.progress.heartbeatAt),
                  progress: chk.progress,
                }
              : {}),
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
        leaseExpired: staleChk.expires <= now,
        ...(staleChk.progress?.heartbeatAt ? { heartbeatAt: staleChk.progress.heartbeatAt } : {}),
        ...(staleChk.progress?.step ? { lastStep: staleChk.progress.step } : {}),
        ...(staleChk.progress?.lastCompletedStep ? { lastCompletedStep: staleChk.progress.lastCompletedStep } : {}),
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
    .filter((p) => isRepairLabels(p.labels))
    .map((p) => ({
      number: p.number,
      head: p.head,
      base: p.base,
      nextAction: p.nextAction,
      url: p.url,
      ...('repairFullCi' in p && p.repairFullCi ? { repairFullCi: p.repairFullCi } : {}),
    }))
  const boardPolicy = repoPolicy(repo)
  const boardRepairMode = effectiveRepairMode(boardPolicy, isDirectFleet(direct), {
    failingSha: delivery.main.sha,
    hasOpenRepairPull: repairPulls.length > 0,
    directRepairAfterShaLineage: options?.directRepairAfterShaLineage,
  })
  const effectivePredecessorFailure =
    main === 'pending' &&
    options?.predecessorFailure &&
    options.predecessorFailure.affectedDescendants.some(
      (s) => s.toLowerCase() === delivery.main.sha.toLowerCase(),
    )
      ? options.predecessorFailure
      : null
  const mainEffectivelyFailed =
    main === 'failed' || main === 'cancelled' || Boolean(effectivePredecessorFailure)
  const repairTargetShaSet = new Set([
    delivery.main.sha.toLowerCase(),
    ...(effectivePredecessorFailure ? [effectivePredecessorFailure.sha.toLowerCase()] : []),
  ])
  const suspectLandings = [
    ...(direct?.candidates ?? [])
      .filter((c) => c.landedSha && repairTargetShaSet.has(c.landedSha.toLowerCase()))
      .map((c) => ({ number: c.number, candidateId: c.id, landedSha: c.landedSha! })),
    ...(direct?.postMergeAudits ?? [])
      .filter((a) => repairTargetShaSet.has(a.audit.originalLandedSha.toLowerCase()))
      .map((a) => ({ number: a.number, candidateId: a.candidateId, landedSha: a.audit.originalLandedSha })),
  ].filter((item, idx, arr) => arr.findIndex((x) => x.number === item.number && x.candidateId === item.candidateId) === idx)
  const hasActiveRepairCandidate = Boolean(
    direct?.candidates.some(
      (c) =>
        c.repair &&
        Boolean(c.repairBase && repairTargetShaSet.has(c.repairBase.toLowerCase())) &&
        (c.state === 'queued' || c.state === 'batched'),
    ),
  )
  const hasActiveRepairReservation = claims.some(
    (c) => !c.candidate && Boolean(c.repairBase && repairTargetShaSet.has(c.repairBase.toLowerCase())),
  )
  const hasActiveRepair = hasActiveRepairCandidate || hasActiveRepairReservation || repairPulls.length > 0
  const readyRepair = mainEffectivelyFailed
    ? [...ready, ...held.filter((h) => h.reason === 'capacity')].find(
        (r) =>
          isEligibleRepairIssue(r, delivery.main.sha, boardRepairMode) ||
          (effectivePredecessorFailure
            ? isEligibleRepairIssue(r, effectivePredecessorFailure.sha, boardRepairMode)
            : false),
      )
    : undefined
  const repairContractTemplate =
    mainEffectivelyFailed && !hasActiveRepair && !readyRepair
      ? {
          label: 'bakery:repair' as const,
          failingSha: effectivePredecessorFailure?.sha ?? delivery.main.sha,
          delivery: boardRepairMode,
          requiredFields: ['scope.paths', 'repair.failingSha', 'repair.repro', 'repair.verify'] as const,
        }
      : undefined
  const primaryBlocker =
    main !== 'passed' && main !== 'pending'
      ? {
          kind: 'main_ci' as const,
          sha: delivery.main.sha,
          state: main,
          effectiveRepairMode: boardRepairMode,
          failingChecks: delivery.main.problems.map(({ name, result, url }) => ({ name, result, url })),
          repairPulls,
          ...(suspectLandings.length ? { suspectLandings } : {}),
          ...(repairContractTemplate ? { repairContractTemplate } : {}),
        }
      : effectivePredecessorFailure
        ? {
            kind: 'predecessor_main_ci' as const,
            sha: effectivePredecessorFailure.sha,
            tipSha: delivery.main.sha,
            state: effectivePredecessorFailure.state,
            effectiveRepairMode: boardRepairMode,
            failingChecks: effectivePredecessorFailure.failingChecks.map((name) => ({
              name,
              result: effectivePredecessorFailure.state,
              url: '',
            })),
            affectedDescendants: effectivePredecessorFailure.affectedDescendants,
            repairPulls,
            ...(suspectLandings.length ? { suspectLandings } : {}),
            ...(repairContractTemplate ? { repairContractTemplate } : {}),
          }
        : null

  const externalApprovalCount = pulls.filter(
    (p) =>
      !p.inspection &&
      ['Request independent queue approval', 'Verify approval on head', 'Verify impact before approval'].includes(
        p.nextAction,
      ),
  ).length
  const uncertain = Boolean(staleSession || delivery.truncated || main === 'unknown')

  const ownPendingLanding =
    Boolean(direct?.continuousLanding) &&
    Boolean(direct?.lastLandedHead) &&
    direct?.lastLandedHead === delivery.main.sha
  const ownPendingRepairPreverify =
    !effectivePredecessorFailure &&
    Boolean(direct?.lastLandedRepairHead) &&
    direct?.lastLandedRepairHead === delivery.main.sha
  const ownPendingTrainPreverify =
    !effectivePredecessorFailure &&
    Boolean(direct?.officialTrainTipSha) &&
    direct!.officialTrainTipSha!.toLowerCase() === delivery.main.sha.toLowerCase()
  const activeOfficialTrainHold = Boolean(
    options?.activeTrain &&
      (options.trainExecutor
        ? options.trainExecutor.configured
        : boardPolicy.trainPolicy && boardPolicy.trainExecution === true),
  )

  const batchHoldReason = (
    b: NonNullable<DirectSnapshot>['batches'][number],
    unclaimed: string[],
  ): 'main_ci_failed' | 'predecessor_sha_failed' | 'main_ci_action_required' | 'final_gate_awaits_main_ci' | 'repair_not_needed' | 'active_train_in_flight' | null => {
    if (b.state !== 'checking' || b.blockReason || !chainedBatches.has(b.id) || !unclaimed.length) return null
    if (b.repair) {
      if (main === 'passed') return 'repair_not_needed'
      if (boardRepairMode === 'pull_request') return 'main_ci_failed'
      if (
        Boolean(b.repairBase && repairTargetShaSet.has(b.repairBase.toLowerCase())) &&
        b.parent === delivery.main.sha &&
        mainEffectivelyFailed
      )
        return null
      return 'final_gate_awaits_main_ci'
    }
    if (main === 'failed' || main === 'cancelled') return 'main_ci_failed'
    if (main === 'action_required') return 'main_ci_action_required'
    if (effectivePredecessorFailure) return 'predecessor_sha_failed'
    if (activeOfficialTrainHold) return 'active_train_in_flight'
    if (
      main === 'pending' &&
      !ownPendingLanding &&
      !ownPendingRepairPreverify &&
      !ownPendingTrainPreverify &&
      unclaimed.length === 1
    )
      return 'final_gate_awaits_main_ci'
    return null
  }

  const candidatesToCheck =
    !uncertain && authority === 'local-coordinator-only' && direct
      ? direct.batches
          .filter((b) => b.state === 'checking' && !b.blockReason && chainedBatches.has(b.id))
          .flatMap((b) => {
            const unclaimedAll = b.missing.filter((g) => !b.checks.some((c) => c.gate === g && c.outcome === 'active'))
            if (!unclaimedAll.length) return []
            const hold = batchHoldReason(b, unclaimedAll)
            const reproHeld = new Set(b.heldGatesForRepro ?? [])
            const unclaimed = reproHeld.size ? unclaimedAll.filter((g) => !reproHeld.has(g)) : unclaimedAll
            if (!unclaimed.length) return []
            // When isolating a broken predecessor-SHA descendant chain, keep independent `review` gates
            // running on existing batches while holding non-review platform checks on the broken chain!
            if (hold === 'predecessor_sha_failed' && !b.repair) {
              const reviewOnly = unclaimed.filter((g) => g === 'review')
              const nonReview = unclaimed.filter((g) => g !== 'review')
              return [
                ...(reviewOnly.length
                  ? [{ batch: b, unclaimed: reviewOnly, hold: null, reserveFinalGate: false, maxClaimable: reviewOnly.length }]
                  : []),
                ...(nonReview.length
                  ? [{ batch: b, unclaimed: nonReview, hold, reserveFinalGate: false, maxClaimable: 0 }]
                  : []),
              ]
            }
            const reserveFinalGate =
              hold === null &&
              !b.repair &&
              main === 'pending' &&
              !ownPendingLanding &&
              !ownPendingRepairPreverify &&
              !ownPendingTrainPreverify
            const maxClaimable =
              hold !== null
                ? 0
                : reserveFinalGate
                  ? Math.min(unclaimed.length, Math.max(0, unclaimedAll.length - 1))
                  : unclaimed.length
            return [{ batch: b, unclaimed, hold, reserveFinalGate, maxClaimable }]
          })
      : []
  const heldNormalGates = new Set(
    candidatesToCheck.filter((entry) => entry.hold !== null && !entry.batch.repair).flatMap((entry) => entry.unclaimed),
  )
  const heldRepairGates = new Set(
    candidatesToCheck.filter((entry) => entry.hold !== null && entry.batch.repair).flatMap((entry) => entry.unclaimed),
  )
  const actionableCandidates = candidatesToCheck
    .filter((entry) => entry.hold === null && entry.maxClaimable > 0)
    .sort((a, b) => Number(Boolean(b.batch.repair)) - Number(Boolean(a.batch.repair)))
    .map((entry) => {
      const allowedGates = entry.unclaimed.filter((g) => !heldRepairGates.has(g))
      if (entry.batch.repair) {
        return {
          ...entry,
          unclaimed: allowedGates,
          dispatchGates: allowedGates,
          maxClaimable: Math.min(entry.maxClaimable, allowedGates.length),
        }
      }
      // Prefer non-held gates on downstream normal batches without ever cross-masking a batch below its claimable budget.
      const preferred = allowedGates.filter((g) => !heldNormalGates.has(g))
      const fallback = allowedGates.filter((g) => heldNormalGates.has(g))
      const ordered = [...preferred, ...fallback]
      const cappedMax = Math.min(entry.maxClaimable, ordered.length)
      const visibleGates = preferred.length >= cappedMax ? preferred : ordered
      return {
        ...entry,
        unclaimed: visibleGates,
        dispatchGates: ordered,
        maxClaimable: cappedMax,
      }
    })
    .filter((entry) => entry.maxClaimable > 0 && entry.dispatchGates.length > 0)
  const actionableVerify = actionableCandidates[0]
  const heldVerify = candidatesToCheck.find((entry) => entry.hold !== null)
  const reservedFinalVerify = actionableCandidates.find((entry) => entry.reserveFinalGate)

  const mainBlocksWrites = isDirectFleet(direct)
    ? main !== 'passed' && (main !== 'pending' || Boolean(effectivePredecessorFailure))
    : main !== 'passed'
  const runnableVerifications = actionableCandidates.reduce((sum, entry) => sum + entry.maxClaimable, 0)
  const runnableBuilds =
    !uncertain && authority === 'local-coordinator-only'
      ? !mainBlocksWrites
        ? ready.length
        : mainEffectivelyFailed && readyRepair && !hasActiveRepair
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
      activeVerifications.some((v) => sameOwner(v.owner, slotId)) ||
      activePullEdits.some((e) => sameOwner(e.owner, slotId)))

  const staleSlots = activeEnrolled.filter((s) => isStaleSlot(s.slot)).length
  const activeSlotsCount = activeReservations.length + activeVerifications.length + activePullEdits.length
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
  const dispatchPlan: {
    slot: string
    host: string
    lane: 'verification' | 'implementation'
    action: 'verify' | 'build'
    ref: string
    gate?: string
    reason: string
  }[] = []
  const readOnlyDispatchPlan: {
    slot: string
    host: string
    lane: 'read_only'
    action: 'inspect_main' | 'inspect_pull' | 'triage'
    ref: string
    reason: string
  }[] = []

  const freshInspectPullItems = pulls
    .filter(
      (p) =>
        !('handoff' in p && p.handoff) &&
        !p.inspection &&
        p.nextAction !== 'Parked' &&
        (isRepairLabels(p.labels) ||
          !p.draft ||
          p.blocker ||
          p.mergeable === 'CONFLICTING' ||
          p.review === 'CHANGES_REQUESTED' ||
          ['FAILURE', 'ERROR'].includes(p.ci)),
    )
    .sort((a, b) => Number(isRepairLabels(b.labels)) - Number(isRepairLabels(a.labels)))
  const freshTriageItems = held.filter(
    (h) =>
      (h.reason === 'triage' || h.reason === 'declare_scope') &&
      blockedCandidateRevisions.get(h.number) !== h.revision,
  )
  const readOnlyWorkItems: {
    action: 'inspect_main' | 'inspect_pull' | 'triage'
    ref: string
    reason: string
  }[] = []
  if (mainBlocksWrites && !options?.activeTrain && !repairPulls.length) {
    readOnlyWorkItems.push({
      action: 'inspect_main',
      ref: `${delivery.branch}@${delivery.main.sha.slice(0, 7)}`,
      reason: 'diagnose_failing_main_ci',
    })
  }
  for (const p of freshInspectPullItems) {
    readOnlyWorkItems.push({
      action: 'inspect_pull',
      ref: 'PR #' + p.number,
      reason: isRepairLabels(p.labels)
        ? 'priority_repair_pull_inspection'
        : mainBlocksWrites
          ? 'non_mutating_pull_inspection_during_main_hold'
          : 'fresh_pull_inspection',
    })
  }
  if (authority !== 'local-coordinator-only' || mainBlocksWrites || !ready.length) {
    for (const h of freshTriageItems) {
      readOnlyWorkItems.push({
        action: 'triage',
        ref: '#' + h.number,
        reason: mainBlocksWrites ? 'non_mutating_triage_during_main_hold' : 'fresh_issue_triage',
      })
    }
  }

  if (!haltedByOrchestrator && !uncertain && !full && authority === 'local-coordinator-only' && idleSlots > 0) {
    const maxBudget =
      roster?.maxActive != null ? Math.min(idleSlots, Math.max(0, roster.maxActive - progress.active)) : idleSlots
    const usedSlots = new Set<string>()
    const hostLoad = new Map<string, number>()
    for (const h of byHost) hostLoad.set(h.host, h.active)
    const pickIdleSlot = (predicate: (s: (typeof activeEnrolled)[number]) => boolean) => {
      if (dispatchPlan.length + readOnlyDispatchPlan.length >= maxBudget) return null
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
      unclaimed: [...entry.dispatchGates],
      remainingBudget: entry.maxClaimable,
    }))
    // Pass 1a: Scarce OS gates first across every eligible batch (strictly respecting per-batch pending budget).
    for (const item of planBatches) {
      if (item.remainingBudget <= 0) continue
      const ref = item.batch.issues.map((n) => '#' + n).join(', ')
      const verifyReason = item.batch.repair
        ? 'repair_gate_verification'
        : main === 'pending'
          ? 'speculative_verification_during_main_pending'
          : 'gate_verification'
      for (const gate of [...item.unclaimed]) {
        if (item.remainingBudget <= 0) break
        if (gate === 'review') continue
        const chosen = pickIdleSlot(
          (s) =>
            s.roles.includes(gate) &&
            !item.batch.authors.includes(s.slot.split('@', 1)[0]),
        )
        if (!chosen) continue
        item.unclaimed = item.unclaimed.filter((g) => g !== gate)
        item.remainingBudget -= 1
        dispatchPlan.push({
          slot: chosen.s.slot.split('@', 1)[0],
          host: chosen.host,
          lane: 'verification',
          action: 'verify',
          ref,
          gate,
          reason: verifyReason,
        })
      }
    }
    // Pass 1b: Review gates across remaining idle slots (balanced across hosts, strictly respecting per-batch pending budget).
    for (const item of planBatches) {
      if (item.remainingBudget <= 0) continue
      if (!item.unclaimed.includes('review')) continue
      const ref = item.batch.issues.map((n) => '#' + n).join(', ')
      const verifyReason = item.batch.repair
        ? 'repair_gate_verification'
        : main === 'pending'
          ? 'speculative_verification_during_main_pending'
          : 'gate_verification'
      const chosen = pickIdleSlot(
        (s) => s.roles.includes('review') && !item.batch.authors.includes(s.slot.split('@', 1)[0]),
      )
      if (!chosen) continue
      item.unclaimed = item.unclaimed.filter((g) => g !== 'review')
      item.remainingBudget -= 1
      dispatchPlan.push({
        slot: chosen.s.slot.split('@', 1)[0],
        host: chosen.host,
        lane: 'verification',
        action: 'verify',
        ref,
        gate: 'review',
        reason: verifyReason,
      })
    }
    // Pass 2: Ready builds spread across ALL hosts with healthy idle build slots.
    const buildCandidates = !mainBlocksWrites
      ? ready
      : (main === 'failed' || main === 'cancelled') && readyRepair && !hasActiveRepair
        ? [readyRepair]
        : []
    const buildReason =
      main === 'pending'
        ? 'parallel_build_during_main_pending'
        : main === 'failed' || main === 'cancelled'
          ? 'isolated_repair_build'
          : 'ready_scoped_build'
    for (const issue of buildCandidates) {
      const chosen = pickIdleSlot(
        (s) =>
          s.roles.includes('build') &&
          (!issue.assign || s.roles.includes(issue.assign)) &&
          issue.scope.devices.every((d) => s.roles.includes(d)),
      )
      if (!chosen) continue
      dispatchPlan.push({
        slot: chosen.s.slot.split('@', 1)[0],
        host: chosen.host,
        lane: 'implementation',
        action: 'build',
        ref: '#' + issue.number,
        reason: buildReason,
      })
    }
    // Pass 3: Independent non-mutating read-only work on remaining healthy idle slots (never mutates or lands).
    for (const ro of readOnlyWorkItems) {
      const chosen = pickIdleSlot((s) => s.roles.includes('review') || s.roles.length > 0)
      if (!chosen) break
      readOnlyDispatchPlan.push({
        slot: chosen.s.slot.split('@', 1)[0],
        host: chosen.host,
        lane: 'read_only',
        action: ro.action,
        ref: ro.ref,
        reason: ro.reason,
      })
    }
  }

  const writerConfiguredHere = Boolean(options?.writerConfiguredHere)
  const writerObserved = options?.writerHeartbeat
  const writerLiveness: WriterLiveness = writerObserved ? writerObserved.liveness : 'unknown'
  const writerConnected: boolean | 'unknown' =
    writerLiveness === 'live' ? true : writerLiveness === 'unknown' ? 'unknown' : false
  const writerSummary = {
    configuredHere: writerConfiguredHere,
    liveness: writerLiveness,
    connected: writerConnected,
    staleAfterMs: writerObserved?.staleAfterMs ?? WRITER_HEARTBEAT_STALE_MS,
    ...(writerObserved?.heartbeat
      ? {
          heartbeat: {
            ...writerObserved.heartbeat,
            ageMs: writerObserved.ageMs ?? 0,
          },
        }
      : {}),
  }

  const fleetHasDispatchableWork = enrolledSlots > 0 ? dispatchPlan.length > 0 : hasRunnableWork
  const writeDispatchCount = dispatchPlan.filter((d) => d.action === 'build').length
  const verifyDispatchCount = dispatchPlan.filter((d) => d.action === 'verify').length
  const blockedByGlobalStop = enrolledSlots === 0 && expiredOrStopRequired.length > 0
  const allRemainingSlotsStale = enrolledSlots > 0 && idleSlots === 0 && staleSlots > 0
  const baseCanDispatch =
    !haltedByOrchestrator &&
    !uncertain &&
    !blockedByGlobalStop &&
    !full &&
    !allSlotsRevoked &&
    !slotsExhausted
  const shouldDispatchWrite =
    baseCanDispatch && (enrolledSlots > 0 ? writeDispatchCount > 0 : runnableBuilds > 0)
  const shouldDispatchVerify =
    baseCanDispatch && (enrolledSlots > 0 ? verifyDispatchCount > 0 : runnableVerifications > 0)
  const shouldDispatchReadOnly =
    baseCanDispatch &&
    readOnlyWorkItems.length > 0 &&
    (enrolledSlots > 0 ? readOnlyDispatchPlan.length > 0 : true)

  const globalHoldReason = staleSession
    ? 'reconnect_stale_mcp_session'
    : uncertain
      ? 'refresh_required'
      : clearedObserved
        ? 'orchestrator_goal_cleared'
        : pauseObserved
          ? 'orchestrator_paused'
          : blockedByGlobalStop || allRemainingSlotsStale
            ? 'confirm_stop_before_dispatch'
            : full
              ? 'capacity_full'
              : allSlotsRevoked
                ? 'no_enrolled_slots'
                : slotsExhausted
                  ? 'all_slots_busy'
                  : null

  const mainPushQueueState = direct?.pushQueue
  const writerLane: {
    allowed: boolean
    status: 'allowed' | 'repair_only' | 'active_train' | 'held_concurrency' | 'held_main_pending' | 'blocked_main_ci' | 'paused' | 'disabled'
    reason: string
  } = staleSession || uncertain
    ? { allowed: false, status: 'paused', reason: staleSession ? 'reconnect_stale_mcp_session' : 'refresh_required' }
    : clearedObserved
      ? { allowed: false, status: 'paused', reason: 'orchestrator_goal_cleared' }
      : pauseObserved
        ? { allowed: false, status: 'paused', reason: 'orchestrator_paused' }
        : options?.activeTrain && (!options.trainExecutor || options.trainExecutor.configured)
          ? {
              allowed: false,
              status: 'active_train',
              reason: `active_official_train_${options.activeTrain.state}:${options.activeTrain.trainBranch}`,
            }
          : main === 'failed' || main === 'cancelled' || main === 'action_required' || Boolean(effectivePredecessorFailure)
            ? boardRepairMode === 'direct' &&
              (Boolean(readyRepair) ||
                hasActiveRepairCandidate ||
                Boolean(direct?.batches.some((b) => b.repair && b.state === 'checking')))
              ? {
                  allowed: true,
                  status: 'repair_only',
                  reason: effectivePredecessorFailure
                    ? `predecessor_sha_failed:${effectivePredecessorFailure.sha.slice(0, 7)}:repair_only`
                    : 'direct_repair_landing_allowed_normal_landings_held',
                }
              : {
                  allowed: false,
                  status: 'blocked_main_ci',
                  reason: effectivePredecessorFailure
                    ? `predecessor_sha_failed:${effectivePredecessorFailure.sha.slice(0, 7)}`
                    : 'main_ci_blocked',
                }
            : main === 'pending' && mainPushQueueState && !mainPushQueueState.safeToAdvance
              ? {
                  allowed: false,
                  status: 'held_concurrency',
                  reason: mainPushQueueState.reason ?? 'target_ci_concurrency_queue',
                }
              : main === 'pending' && !ownPendingLanding
                ? {
                    allowed: false,
                    status: 'held_main_pending',
                    reason: ownPendingRepairPreverify
                      ? 'waiting_on_repair_main_ci'
                      : ownPendingTrainPreverify
                        ? 'waiting_on_official_train_main_ci'
                        : direct?.continuousLanding
                          ? 'waiting_on_external_main_ci'
                          : 'waiting_on_main_ci',
                  }
                : isDirectFleet(direct) ||
                    Boolean(options?.writerHeartbeat?.heartbeat?.directLanding) ||
                    Boolean(options?.trainExecutor?.canExecuteNow)
                  ? {
                      allowed: true,
                      status: 'allowed',
                      reason:
                        main === 'pending'
                          ? 'continuous_landing_allowed_on_own_pending_tip'
                          : 'ready_to_land',
                    }
                  : { allowed: false, status: 'disabled', reason: 'landing_writer_not_enabled' }

  const implementationLane: {
    allowed: boolean
    mode: 'normal' | 'repair_only' | 'paused'
    runnableCount: number
    reason: string
  } = {
    allowed: shouldDispatchWrite,
    mode: globalHoldReason
      ? 'paused'
      : !mainBlocksWrites
        ? 'normal'
        : mainEffectivelyFailed && readyRepair && !hasActiveRepair
          ? 'repair_only'
          : 'paused',
    runnableCount: runnableBuilds,
    reason: globalHoldReason
      ? globalHoldReason
      : shouldDispatchWrite
        ? effectivePredecessorFailure
          ? 'predecessor_sha_failed_repair_only_build_runnable'
          : main === 'pending'
            ? 'main_ci_pending_parallel_builds_allowed'
            : main === 'failed' || main === 'cancelled'
              ? 'repair_only_build_runnable_normal_writes_held'
              : 'runnable_builds_available'
        : effectivePredecessorFailure
          ? 'predecessor_sha_failed_normal_writes_held'
          : main === 'pending' && mainBlocksWrites
            ? 'waiting_on_main_ci'
            : main === 'failed' || main === 'cancelled' || main === 'action_required'
              ? 'main_ci_blocked_normal_writes_held'
              : runnableBuilds > 0 && enrolledSlots > 0
                ? 'no_matching_idle_build_slot'
                : 'no_ready_builds',
  }

  const verificationLane: {
    allowed: boolean
    runnableCount: number
    reason: string
  } = {
    allowed: shouldDispatchVerify,
    runnableCount: runnableVerifications,
    reason: globalHoldReason
      ? globalHoldReason
      : shouldDispatchVerify
        ? effectivePredecessorFailure
          ? 'predecessor_sha_failed_independent_review_and_repair_verification_runnable'
          : main === 'pending'
            ? 'main_ci_pending_speculative_verification_allowed'
            : main === 'failed' || main === 'cancelled'
              ? 'repair_verification_runnable'
              : 'runnable_verifications_available'
        : runnableVerifications > 0 && enrolledSlots > 0
          ? 'no_matching_idle_verifier_slot'
          : main === 'failed' || main === 'cancelled' || main === 'action_required' || Boolean(effectivePredecessorFailure)
            ? 'no_runnable_verifications_during_main_hold'
            : 'no_runnable_verifications',
  }

  const readOnlyLane: {
    allowed: boolean
    runnableCount: number
    suppressedUnchangedCount: number
    reason: string
  } = {
    allowed: shouldDispatchReadOnly,
    runnableCount: readOnlyWorkItems.length,
    suppressedUnchangedCount: suppressedUnchangedPullInspections + suppressedUnchangedBlockedIssues,
    reason: globalHoldReason
      ? globalHoldReason
      : shouldDispatchReadOnly
        ? mainBlocksWrites
          ? 'non_mutating_read_only_allowed_during_main_hold'
          : 'read_only_work_available'
        : readOnlyWorkItems.length === 0
          ? suppressedUnchangedPullInspections + suppressedUnchangedBlockedIssues > 0
            ? 'unchanged_completed_or_blocked_items_suppressed'
            : 'no_fresh_read_only_work'
          : 'no_idle_slot_for_read_only',
  }

  const laneScopes = {
    writer: writerLane,
    implementation: implementationLane,
    verification: verificationLane,
    readOnly: readOnlyLane,
    ...(effectivePredecessorFailure
      ? {
          isolatedDescendantChain: {
            failingPredecessorSha: effectivePredecessorFailure.sha,
            affectedDescendants: effectivePredecessorFailure.affectedDescendants,
            suspectIssues: effectivePredecessorFailure.suspectIssues,
            repairPrioritized: true as const,
            independentReviewAllowed: true as const,
          },
        }
      : {}),
  }

  const saturation = {
    enrolledSlots,
    activeSlots: activeSlotsCount,
    staleSlots,
    idleSlots,
    runnableBuilds,
    runnableVerifications,
    runnableReadOnly: readOnlyWorkItems.length,
    suppressedUnchangedPullInspections,
    suppressedUnchangedBlockedIssues,
    shouldDispatch: baseCanDispatch && fleetHasDispatchableWork,
    shouldDispatchWrite,
    shouldDispatchVerify,
    shouldDispatchReadOnly,
    laneScopes,
    reason: staleSession
      ? 'reconnect_stale_mcp_session'
      : uncertain
        ? 'refresh_required'
        : clearedObserved
          ? 'orchestrator_goal_cleared'
          : pauseObserved
            ? 'orchestrator_paused'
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
                  : shouldDispatchReadOnly
                    ? main === 'failed' || main === 'cancelled' || main === 'action_required'
                      ? 'main_ci_blocked_read_only_allowed'
                      : 'read_only_work_available'
                    : expiredOrStopRequired.length
                      ? 'confirm_stop_before_dispatch'
                      : main === 'pending'
                        ? 'waiting_on_main_ci'
                        : main === 'failed' || main === 'cancelled' || main === 'action_required'
                          ? 'main_ci_blocked'
                          : 'queue_clear',
    ...(byHost.length ? { byHost } : {}),
    ...(dispatchPlan.length ? { dispatchPlan } : {}),
    ...(readOnlyDispatchPlan.length ? { readOnlyDispatchPlan } : {}),
  }

  const waitingStatus = staleSession
    ? ('reconnect_stale_mcp_session' as const)
    : uncertain
      ? ('refresh_required' as const)
      : expiredOrStopRequired.length
        ? ('explicit_stop_required' as const)
        : clearedObserved
          ? ('orchestrator_goal_cleared' as const)
          : pauseObserved
            ? ('orchestrator_paused' as const)
            : main === 'failed' || main === 'cancelled' || main === 'action_required'
            ? ('main_ci_blocked' as const)
            : activeReservations.length || activeVerifications.length || activePullEdits.length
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

  const activeLivenessList: LeaseLiveness[] = [
    ...activeReservations.map((r) => r.liveness),
    ...activeVerifications
      .map((v) => ('liveness' in v ? v.liveness : undefined))
      .filter((l): l is LeaseLiveness => Boolean(l)),
    ...activePullEdits.map((e) => e.liveness),
  ]
  const activeWithFreshHeartbeat = activeLivenessList.filter(
    (l) => l === 'active_progress' || l === 'heartbeat_alive',
  ).length
  const activeAwaitingHeartbeat = activeLivenessList.filter((l) => l === 'awaiting_heartbeat').length
  const workerLivenessState:
    | 'alive'
    | 'stop_confirmation_required'
    | 'no_workers_enrolled'
    | 'idle'
    | 'unknown' =
    authority !== 'local-coordinator-only'
      ? 'unknown'
      : expiredOrStopRequired.length > 0
        ? 'stop_confirmation_required'
        : direct != null && enrolledSlots === 0 && activeSlotsCount === 0
          ? 'no_workers_enrolled'
          : activeSlotsCount > 0
            ? 'alive'
            : 'idle'
  const pauseDiagnosticState:
    | 'orchestrator_paused'
    | 'orchestrator_goal_cleared'
    | 'expected_wait'
    | 'blocked_by_policy_or_ci'
    | 'stop_confirmation_required'
    | 'refresh_required'
    | 'not_paused' = clearedObserved
    ? 'orchestrator_goal_cleared'
    : pauseObserved
      ? 'orchestrator_paused'
      : staleSession || uncertain
        ? 'refresh_required'
        : expiredOrStopRequired.length > 0
          ? 'stop_confirmation_required'
          : main === 'failed' || main === 'cancelled' || main === 'action_required'
            ? 'blocked_by_policy_or_ci'
            : !hasRunnableWork && (main === 'pending' || externalApprovalCount > 0 || clear)
              ? 'expected_wait'
              : 'not_paused'
  const pauseDiagnosticReason =
    pauseDiagnosticState === 'orchestrator_paused'
      ? 'External orchestrator or operator pause observed; preserve pause boundary without auto-resume while live workers continue under existing leases.'
      : pauseDiagnosticState === 'orchestrator_goal_cleared'
        ? 'External orchestrator goal was cleared or deleted; do not auto-create a new goal, schedule, or thread while live workers finish under existing leases.'
        : pauseDiagnosticState === 'refresh_required'
          ? staleSession
            ? 'Installed Bakery build differs from this MCP session; reconnect at a safe pause before acting.'
            : 'Incomplete repository or CI snapshot; refresh before acting.'
          : pauseDiagnosticState === 'stop_confirmation_required'
            ? 'One or more expired or superseded worker leases require explicit stop confirmation before release.'
            : pauseDiagnosticState === 'blocked_by_policy_or_ci'
              ? 'Default branch CI is ' + main + '; normal dispatch and landings wait on recovery or maintainer approval.'
              : pauseDiagnosticState === 'expected_wait'
                ? 'Normal wait state (no runnable work or awaiting external approval/CI); no fault detected.'
                : 'Not paused; runnable work or active execution is proceeding normally.'

  const consumerObserved = options?.orchestratorConsumer
  const consumerLiveness = consumerObserved ? consumerObserved.liveness : 'unknown'
  const externalWakeConnected = Boolean(consumerObserved?.connected)
  const orchestratorLinkState:
    | 'active_linked'
    | 'external_orchestrator_disconnected'
    | 'orchestrator_paused'
    | 'orchestrator_goal_cleared'
    | 'no_available_workers'
    | 'stop_confirmation_required'
    | 'unknown' = clearedObserved
    ? 'orchestrator_goal_cleared'
    : pauseObserved
      ? 'orchestrator_paused'
      : authority !== 'local-coordinator-only'
        ? 'unknown'
        : expiredOrStopRequired.length > 0
          ? 'stop_confirmation_required'
          : workerLivenessState === 'no_workers_enrolled'
            ? 'no_available_workers'
            : reportedOrchestratorState === 'disconnected' || !externalWakeConnected
              ? 'external_orchestrator_disconnected'
              : 'active_linked'
  const orchestratorLinkRecoveryAction =
    orchestratorLinkState === 'orchestrator_paused'
      ? 'respect_pause'
      : orchestratorLinkState === 'orchestrator_goal_cleared'
        ? 'wait_for_operator_goal_reapproval'
        : orchestratorLinkState === 'unknown'
          ? 'connect_designated_coordinator'
          : orchestratorLinkState === 'stop_confirmation_required'
            ? 'confirm_stop_before_release'
            : orchestratorLinkState === 'no_available_workers'
              ? 'enroll_or_reconnect_workers'
              : orchestratorLinkState === 'external_orchestrator_disconnected'
                ? 'attach_approved_external_event_consumer'
                : uncertain || staleSession
                  ? 'refresh_before_redispatch'
                  : 'redispatch_on_wake_event'
  const orchestratorLinkReason =
    orchestratorLinkState === 'orchestrator_paused'
      ? 'External orchestrator is paused; do not auto-resume or redispatch even when Bakery internal wake events fire.'
      : orchestratorLinkState === 'orchestrator_goal_cleared'
        ? 'External orchestrator goal was cleared or deleted; never auto-create a new goal, schedule, or thread.'
        : orchestratorLinkState === 'unknown'
          ? 'Connected in read-only or non-coordinator mode; external orchestrator wake bridge state is unobservable here.'
          : orchestratorLinkState === 'stop_confirmation_required'
            ? 'Expired or superseded worker leases require explicit stop confirmation before releasing slots or redispatching.'
            : orchestratorLinkState === 'no_available_workers'
              ? 'No enrolled active worker slots are available; enroll or reconnect healthy workers before dispatching.'
              : orchestratorLinkState === 'external_orchestrator_disconnected'
                ? 'Bakery internal wake events (main_failed, main_recovered, slot_released, approval_arrived, repair_audit_arrived, batch_landed) fire locally, but no active external orchestrator event consumer is attached (liveness=' +
                  consumerLiveness +
                  '). Internal wakes alone cannot wake an idle external orchestrator; subscribe an approved active orchestrator via bakery_wait or `bakery events <repo> --consumer <id> --wait 25`.'
                : 'Approved external orchestrator is active and linked via live event consumer' +
                  (consumerObserved?.consumer?.consumerId ? ' (' + consumerObserved.consumer.consumerId + ')' : '') +
                  '; ready for immediate redispatch on main_failed, main_recovered, slot_released, approval_arrived, repair_audit_arrived, and batch_landed without bypassing pause/clear boundaries.'

  const revokedByStem = new Map<string, number>()
  const activeStems = new Set<string>()
  for (const s of direct?.slots ?? []) {
    const stem = s.slot.split('@', 1)[0]
    if (s.revoked) revokedByStem.set(stem, (revokedByStem.get(stem) ?? 0) + 1)
    else activeStems.add(stem)
  }
  const revokedStandaloneCoexisting = [...activeStems]
    .filter((stem) => (revokedByStem.get(stem) ?? 0) > 0)
    .sort()
    .map((stem) => ({
      slot: stem,
      officialPoolAvailable: true as const,
      revokedDuplicateCount: revokedByStem.get(stem)!,
      guidance:
        'Official pool slot is active and healthy; HTTP 403 on a revoked legacy standalone credential for ' +
        stem +
        ' does not mean the official pool slot is unavailable. Disconnect legacy standalone clients and use the official --slot-pool.',
    }))
  const lockHeldByLiveIdleProcess: {
    slot: string
    pid: number
    poolFile: string
    boardState: 'idle'
    guidance: string
  }[] = []
  const localPoolLocks = options?.localPoolLocks
  if (localPoolLocks) {
    for (const s of healthyIdleList) {
      const lock = localPoolLocks.get(s.slot)
      if (!lock) continue
      const stem = s.slot.split('@', 1)[0]
      lockHeldByLiveIdleProcess.push({
        slot: stem,
        pid: lock.pid,
        poolFile: lock.poolFile,
        boardState: 'idle',
        guidance:
          'A live local worker process (PID ' +
          lock.pid +
          ') holds the local pool lock for ' +
          stem +
          ' while the slot is idle on the board. Reuse that existing session or reconnect it when idle rather than spawning a competing worker process.',
      })
    }
  }
  const remoteSlotsUnobservable = activeEnrolled.filter((s) => !localPoolLocks?.has(s.slot)).length

  const diagnostics = {
    pause: {
      state: pauseDiagnosticState,
      expected:
        pauseDiagnosticState === 'orchestrator_paused' ||
        pauseDiagnosticState === 'orchestrator_goal_cleared' ||
        pauseDiagnosticState === 'expected_wait',
      autoResumeAllowed: false as const,
      reason: pauseDiagnosticReason,
    },
    callCancellation: {
      observed: callCancelled,
      invalidatesActiveWork: false as const,
      requiresReclaim: false as const,
      guidance: callCancelled
        ? 'Cancelled control, read, or wait call does not invalidate active worker leases or writer execution. Re-read live board state without auto-resuming a pause or reclaiming live workers.'
        : 'No control, read, or wait call cancellation reported; if a read or wait call is interrupted later, active worker leases remain intact and must not be reclaimed without explicit stop confirmation.',
    },
    workerLiveness: {
      state: workerLivenessState,
      enrolledWorkers: enrolledSlots,
      idleWorkers: idleSlots,
      activeWorkers: activeSlotsCount,
      activeWithFreshHeartbeat,
      activeAwaitingHeartbeat,
      expiredOrStopRequired: expiredOrStopRequired.length,
      writerLiveness,
      writerConfiguredHere,
      canReclaimWithoutStopConfirmation: false as const,
    },
    connectionAvailability: {
      localLockObservability: localPoolLocks ? ('local_coordinator_host_only' as const) : ('unobserved' as const),
      remoteSlotsLocalLockUnobservable: remoteSlotsUnobservable,
      lockHeldByLiveIdleProcess,
      revokedStandaloneCoexisting,
    },
    orchestratorLink: {
      state: orchestratorLinkState,
      reportedOrchestratorState: reportedOrchestratorState ?? ('unreported' as const),
      internalWakeReady: authority === 'local-coordinator-only',
      internalWakeRestartsExternalOrchestrator: false as const,
      externalWakeConnected,
      externalWakeConsumerLiveness: consumerLiveness,
      externalWakeConsumerStaleAfterMs: consumerObserved?.staleAfterMs ?? WAKE_CONSUMER_STALE_MS,
      ...(consumerObserved?.ageMs !== undefined ? { externalWakeConsumerAgeMs: consumerObserved.ageMs } : {}),
      ...(consumerObserved?.consumer
        ? {
            externalWakeConsumerId: consumerObserved.consumer.consumerId,
            externalWakeLastEventId: consumerObserved.consumer.lastEventId,
          }
        : {}),
      eligibleForImmediateRedispatch: orchestratorLinkState === 'active_linked' && !uncertain && !staleSession,
      autoResumeAllowed: false as const,
      autoRecreateGoalOrThreadAllowed: false as const,
      autoCreateScheduleAllowed: false as const,
      supportedWakeTriggers: [...WAKE_EVENT_KINDS],
      recoveryAction: orchestratorLinkRecoveryAction,
      reason: orchestratorLinkReason,
    },
  }

  const nextPermittedActions: { action: string; reason: string; readOnly: boolean; ref?: string }[] = []
  if (staleSession) {
    nextPermittedActions.push({
      action: 'reconnect_stale_mcp_session',
      reason:
        runtime.reconnectHint ??
        'Installed Bakery build differs from this long-running MCP session. Reconnect at a safe pause before trusting check verdicts.',
      readOnly: true,
    })
  } else if (uncertain) {
    nextPermittedActions.push({
      action: 'refresh',
      reason: 'Incomplete PR or main CI evidence; re-read live state before acting.',
      readOnly: true,
    })
  }
  if (clearedObserved) {
    nextPermittedActions.push({
      action: 'respect_cleared_goal',
      reason:
        'External orchestrator goal was cleared or deleted; do not auto-create a goal, schedule, or thread. Existing active workers remain unaffected under their active leases.',
      readOnly: true,
    })
  } else if (pauseObserved) {
    nextPermittedActions.push({
      action: 'respect_pause',
      reason:
        'External orchestrator or operator pause observed; do not auto-resume or dispatch new work. Existing live workers remain unaffected under their active leases.',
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
  // never causes orchestrators to pause idle builders or verifiers (unless externally paused or cleared).
  if (!haltedByOrchestrator && actionableVerify) {
    nextPermittedActions.push({
      action: 'verify_candidate',
      reason:
        (actionableVerify.batch.repair ? 'Priority repair batch: claim ' : 'Claim ') +
        'an unclaimed independent gate (' +
        actionableVerify.unclaimed.join(', ') +
        ') via bakery_candidate_take' +
        (actionableVerify.reserveFinalGate
          ? ' (up to ' +
            actionableVerify.maxClaimable +
            ' gate(s) claimable now; 1 final gate reserved until ' +
            delivery.branch +
            ' CI passes)'
          : '') +
        '; do not duplicate active work.',
      readOnly: false,
      ref: actionableVerify.batch.issues.map((n) => '#' + n).join(', '),
    })
  }
  if (!haltedByOrchestrator && !uncertain && readyRepair && !hasActiveRepair && authority === 'local-coordinator-only') {
    nextPermittedActions.push({
      action: boardRepairMode === 'pull_request' ? 'claim_repair_pr_work' : 'claim_repair_work',
      reason:
        boardRepairMode === 'pull_request'
          ? 'Reserve single isolated repair PR for issue #' +
            readyRepair.number +
            ' on failing ' +
            delivery.branch +
            ' ' +
            delivery.main.sha.slice(0, 7) +
            ' via bakery_work/bakery_claim; direct integration and normal work stay blocked, and independent PR review/CI/approval remain required.'
          : 'Claim scoped repair issue #' +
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
  const needsPullFix = (p: (typeof pulls)[number]) =>
    !('handoff' in p && p.handoff) &&
    !('inheritedFailure' in p && p.inheritedFailure?.doNotDuplicateFixOnPull) &&
    (!p.inspection || p.inspection.outcome === 'blocked') &&
    (p.inspection?.outcome === 'blocked' ||
      p.mergeable === 'CONFLICTING' ||
      ['FAILURE', 'ERROR'].includes(p.ci) ||
      p.review === 'CHANGES_REQUESTED')
  const editPullCandidates = canEditPull && !mainBlocksWrites
    ? pulls.filter((p) => p.editEligible && p.editPath === 'incremental_edit' && needsPullFix(p))
    : []
  const replacementPullCandidates = pulls.filter(
    (p) => p.editPath === 'replacement_from_main' && needsPullFix(p),
  )
  if (!haltedByOrchestrator && !uncertain && authority === 'local-coordinator-only' && editPullCandidates.length) {
    const targetPr = editPullCandidates[0]
    nextPermittedActions.push({
      action: 'edit_pull',
      reason:
        'Reserve scoped fast-forward edit on existing PR #' +
        targetPr.number +
        ' (' +
        targetPr.source +
        ', author ' +
        targetPr.author +
        ') via bakery_claim_pull(mode="edit", author, paths); never duplicate PRs or bypass approval/train.',
      readOnly: false,
      ref: 'PR #' + targetPr.number,
    })
  }
  if (!uncertain && replacementPullCandidates.length) {
    const stalePr = replacementPullCandidates[0]
    const staleReplaceable = Boolean((stalePr as { replaceFromMainEligible?: boolean }).replaceFromMainEligible)
    nextPermittedActions.push({
      action: 'plan_replacement_from_main',
      reason:
        (stalePr.editInfeasibleReason ??
          'PR #' +
            stalePr.number +
            ' cannot complete fast-forward edit_pull within the 300-file finish_pull verification cap.') +
        (staleReplaceable
          ? ' Plan scoped rebase/replay onto current ' +
            delivery.branch +
            ' preserving PR #' +
            stalePr.number +
            ' via mode="replace_from_main" (do not claim mode="edit").'
          : ' Route valid scoped changes via a fresh current-' +
            delivery.branch +
            ' handoff and supersede PR #' +
            stalePr.number +
            ' after independent review (do not claim mode="edit").'),
      readOnly: true,
      ref: 'PR #' + stalePr.number,
    })
    const executableReplacePr =
      !haltedByOrchestrator && canEditPull && !mainBlocksWrites && authority === 'local-coordinator-only'
        ? replacementPullCandidates.find((p) => Boolean((p as { replaceFromMainEligible?: boolean }).replaceFromMainEligible))
        : undefined
    if (executableReplacePr) {
      nextPermittedActions.push({
        action: 'replace_pull_from_main',
        reason:
          'Reserve scoped rebase/replay onto current ' +
          delivery.branch +
          ' preserving existing PR #' +
          executableReplacePr.number +
          ' (' +
          executableReplacePr.source +
          ', author ' +
          executableReplacePr.author +
          ') via bakery_claim_pull(mode="replace_from_main", author, paths covering all PR files), push with --force-with-lease, then verify via bakery_finish_pull(outcome="updated", newHead).',
        readOnly: false,
        ref: 'PR #' + executableReplacePr.number,
      })
    }
  }
  if (!haltedByOrchestrator && !uncertain && (main === 'passed' || main === 'pending') && ready.length && authority === 'local-coordinator-only') {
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
  for (const pm of postMergeReverification) {
    if (pm.status === 'independent_reverification_required') {
      nextPermittedActions.push({
        action: 'reverify_post_recovery_issue',
        reason: pm.guidance,
        readOnly: true,
        ref: '#' + pm.number,
      })
    }
  }
  if (primaryBlocker && (main === 'failed' || main === 'cancelled')) {
    const repairCi = repairPulls[0] && 'repairFullCi' in repairPulls[0] ? repairPulls[0].repairFullCi : undefined
    const repairCiNote = repairCi ? ' ' + repairCi.guidance : ''
    nextPermittedActions.push({
      action: 'restore_main_ci',
      reason: repairPulls.length
        ? 'Main CI failed on ' +
          delivery.main.sha.slice(0, 7) +
          '; audit/verify repair PR #' +
          repairPulls[0].number +
          ' (approval and integration remain separate authorities).' +
          repairCiNote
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
            '; only final main push waits while builders, staging, and configured gate verification continue.'
          : 'Main CI is running on ' +
            delivery.main.sha.slice(0, 7) +
            '; keep builders and verifiers running while landings follow CI policy.',
      readOnly: true,
      ref: delivery.main.sha.slice(0, 7),
    })
  }
  if (heldVerify) {
    const ref = heldVerify.batch.issues.map((n) => '#' + n).join(', ')
    if (heldVerify.hold === 'active_train_in_flight') {
      nextPermittedActions.push({
        action: 'wait_active_train_before_direct_verify',
        reason:
          'New direct verification gates (' +
          heldVerify.unclaimed.join(', ') +
          ') paused while official train ' +
          (options?.activeTrain?.trainBranch ?? 'in flight') +
          ' advances ' +
          delivery.branch +
          '; existing active work stays intact and direct verification resumes automatically once the train finishes.',
        readOnly: true,
        ref,
      })
    } else {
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
  } else if (reservedFinalVerify) {
    const ref = reservedFinalVerify.batch.issues.map((n) => '#' + n).join(', ')
    nextPermittedActions.push({
      action: 'wait_main_ci_before_final_gate',
      reason:
        '1 final unclaimed gate per normal batch is reserved until ' +
        delivery.branch +
        ' CI passes (current state: ' +
        main +
        '); up to ' +
        reservedFinalVerify.maxClaimable +
        ' preliminary gate(s) remain claimable now.',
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
  const unwatchedRequiredWorkflows = direct?.pushQueue?.workflowCoverage?.unwatchedRequiredWorkflows ?? []
  if (unwatchedRequiredWorkflows.length) {
    nextPermittedActions.push({
      action: 'configure_required_main_workflows',
      reason:
        'Branch protection requires status check(s) produced by unwatched push workflow(s): ' +
        unwatchedRequiredWorkflows
          .map((w) => `${w.workflow} (${w.checks.join(', ')}; ${w.concurrencyMode})`)
          .join('; ') +
        '. pushQueue is guarding them fail-closed; add them to requiredMainWorkflows in per-repo policy (keep deployment/release workflows serial via serialMainWorkflows).',
      readOnly: true,
      ref: unwatchedRequiredWorkflows.map((w) => w.workflow).join(', '),
    })
  }
  const cancelledMainRuns = direct?.pushQueue?.cancelledMainRuns ?? []
  const cancelledMainShas = direct?.pushQueue?.cancelledMainShas ?? []
  for (const run of cancelledMainRuns) {
    nextPermittedActions.push({
      action: 'recover_cancelled_main_ci',
      reason:
        `Main push CI run ${run.runId} (${run.workflow}) for ${run.head.slice(0, 7)}` +
        `${run.issues.length ? ` (${run.issues.map((n) => '#' + n).join(', ')})` : ''} was cancelled` +
        `${run.jobsCount === 0 ? ' with 0 jobs (concurrency eviction)' : ''}` +
        `${run.requiredChecks?.length ? ` leaving required check(s) unverified: ${run.requiredChecks.join(', ')}` : ''}; ` +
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

  const guardReasons: string[] = [
    ...(staleSession
      ? [
          `stale_mcp_session:loaded=${runtime.buildId}:installed=${runtime.installedBuildId ?? 'missing'}`,
        ]
      : []),
    ...(delivery.main.guardReasons ?? []),
    ...(delivery.truncated ? ['truncated_pull_snapshot'] : []),
    ...(direct?.pushQueue && !direct.pushQueue.safeToAdvance && direct.pushQueue.reason
      ? ['push_queue:' + direct.pushQueue.reason]
      : []),
    ...unwatchedRequiredWorkflows.map((w) => 'unwatched_required_workflow:' + w.workflow),
    ...cancelledMainRuns.map((r) => `cancelled_main_run:${r.runId}:${r.workflow}`),
  ]
  const recovery = {
    main: {
      branch: delivery.branch,
      sha: delivery.main.sha,
      state: main,
      primaryBlocker,
      ...(options?.directRepairAfterShaLineage
        ? { directRepairAfterShaLineage: options.directRepairAfterShaLineage }
        : {}),
      ...(delivery.main.requiredWorkflows?.length ? { requiredWorkflows: delivery.main.requiredWorkflows } : {}),
      ...(delivery.main.missingWorkflows?.length ? { missingWorkflows: delivery.main.missingWorkflows } : {}),
      ...(delivery.main.pendingWorkflows?.length ? { pendingWorkflows: delivery.main.pendingWorkflows } : {}),
      ...(delivery.main.missingRequiredChecks?.length
        ? { missingRequiredChecks: delivery.main.missingRequiredChecks }
        : {}),
      ...(delivery.main.legitimatelySkippedRequiredChecks?.length
        ? { legitimatelySkippedRequiredChecks: delivery.main.legitimatelySkippedRequiredChecks }
        : {}),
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
      ...(direct?.pushQueue?.workflowCoverage ? { workflowCoverage: direct.pushQueue.workflowCoverage } : {}),
      ...(cancelledMainRuns.length ? { cancelledMainRuns } : {}),
      ...(cancelledMainShas.length ? { cancelledMainShas } : {}),
    },
    ...(guardReasons.length ? { guardReasons } : {}),
    ...(effectiveRepairBypass ? { repairIdlePullOverlapBypass: effectiveRepairBypass } : {}),
    candidates: {
      queued: direct?.metrics.queuedCandidates ?? 0,
      batched: direct?.candidates.filter((c) => c.state === 'batched').length ?? 0,
      blocked: direct?.metrics.blockedCandidates ?? 0,
      ...((direct?.candidates.filter((c) => c.state === 'blocked').length ?? 0) > 0
        ? {
            blockedItems: direct!.candidates
              .filter((c) => c.state === 'blocked')
              .map((c) => ({
                id: c.id,
                number: c.number,
                source: c.source,
                base: c.base,
                ...(c.blockReason ? { blockReason: c.blockReason } : {}),
                ...(c.blockDiagnostic ? { blockDiagnostic: c.blockDiagnostic } : {}),
                ...(c.blockDiagnostics?.length ? { blockDiagnostics: c.blockDiagnostics } : {}),
              })),
          }
        : {}),
      batches: (direct?.batches ?? []).map((b) => {
        const unclaimedAll = b.missing.filter((g) => !b.checks.some((c) => c.gate === g && c.outcome === 'active'))
        const holdReason = batchHoldReason(b, unclaimedAll)
        const reproHeld = new Set(b.heldGatesForRepro ?? [])
        const unclaimed = reproHeld.size ? unclaimedAll.filter((g) => !reproHeld.has(g)) : unclaimedAll
        const reserveFinalGate =
          b.state === 'checking' &&
          !b.blockReason &&
          chainedBatches.has(b.id) &&
          holdReason === null &&
          !b.repair &&
          main === 'pending' &&
          !ownPendingLanding &&
          !ownPendingRepairPreverify &&
          !ownPendingTrainPreverify &&
          unclaimedAll.length >= 2
        const reservedFinalGateCount =
          holdReason === 'final_gate_awaits_main_ci' ? unclaimedAll.length : reserveFinalGate ? 1 : 0
        const claimableGatesCount =
          b.state === 'checking' && !b.blockReason && chainedBatches.has(b.id)
            ? holdReason === null
              ? reserveFinalGate
                ? Math.min(unclaimed.length, Math.max(0, unclaimedAll.length - 1))
                : unclaimed.length
              : holdReason === 'predecessor_sha_failed' && !b.repair
                ? unclaimed.filter((g) => g === 'review').length
                : 0
            : 0
        return {
          id: b.id,
          head: b.head,
          parent: b.parent,
          state: b.state,
          issues: b.issues,
          missing: b.missing,
          ...(b.repair ? { repair: true as const, repairBase: b.repairBase } : {}),
          ...(b.bisectOf ? { bisectOf: b.bisectOf } : {}),
          ...(b.reproHint ? { reproHint: b.reproHint } : {}),
          ...(b.heldGatesForRepro?.length ? { heldGatesForRepro: b.heldGatesForRepro } : {}),
          ...(b.blockReason ? { blockReason: b.blockReason } : {}),
          ...(b.blockDiagnostic ? { blockDiagnostic: b.blockDiagnostic } : {}),
          ...(b.blockDiagnostics?.length ? { blockDiagnostics: b.blockDiagnostics } : {}),
          staleToMain: !chainedBatches.has(b.id),
          heldForMainCi: holdReason !== null && holdReason !== 'active_train_in_flight',
          ...(holdReason === 'active_train_in_flight' ? { heldForActiveTrain: true as const } : {}),
          ...(holdReason ? { holdReason } : {}),
          ...(b.state === 'checking' ? { claimableGatesCount } : {}),
          ...(reservedFinalGateCount > 0
            ? { reservedFinalGateCount, finalGateHoldReason: 'final_gate_awaits_main_ci' as const }
            : {}),
        }
      }),
    },
    work: {
      activeReservations,
      activeVerifications,
      ...(activePullEdits.length ? { activePullEdits } : {}),
      expiredOrStopRequired,
    },
    waiting: {
      status: waitingStatus,
      uncertain,
      explicitStopCount: expiredOrStopRequired.length,
      externalApprovalCount,
    },
    writer: writerSummary,
    diagnostics,
    saturation,
    ...(postMergeReverification.length ? { postMergeReverification } : {}),
    ...(inheritedFailureWaitlist.length ? { inheritedFailureWaitlist } : {}),
    nextPermittedActions,
  }

  const trainExecutor =
    options?.trainExecutor ??
    (policyForRepo.trainPolicy
      ? diagnoseTrainExecutor({
          policy: policyForRepo,
          writerConfiguredHere,
          writerHeartbeat: writerObserved,
          repairPullAuthors: pulls
            .filter((p) => isRepairLabels(p.labels))
            .map((p) => ({ number: p.number, ...(p.author ? { author: p.author } : {}) })),
        })
      : undefined)
  const activeTrain = options?.activeTrain ?? null

  const swarmPolicy = {
    ...(policyForRepo.branch ? { branch: policyForRepo.branch } : {}),
    ...(policyForRepo.repairMode ? { repairMode: policyForRepo.repairMode } : {}),
    ...(policyForRepo.directRepairAfterSha ? { directRepairAfterSha: policyForRepo.directRepairAfterSha } : {}),
    ...(policyForRepo.trainBranchPattern ? { trainBranchPattern: policyForRepo.trainBranchPattern } : {}),
    ...(policyForRepo.deferredCheckPolicy?.trainBranchPrefix
      ? { deferredCheckPolicy: { trainBranchPrefix: policyForRepo.deferredCheckPolicy.trainBranchPrefix } }
      : {}),
    ...(policyForRepo.toolCacheRules?.length ? { toolCacheRules: policyForRepo.toolCacheRules } : {}),
  }

  return {
    progress,
    approvals,
    ...(inheritedFailureWaitlist.length ? { inheritedFailureWaitlist } : {}),
    ...(trainExecutor ? { trainExecutor } : {}),
    ...(activeTrain ? { activeTrain } : {}),
    swarmPolicy,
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
