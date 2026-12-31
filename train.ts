import type { PullSummary } from './delivery.ts'
import { deviceCode, isExcludedPull, isSafePolicyRegex, type DeviceRule, type RepoPolicy } from './repoPolicy.ts'

export type AuthoritySource = 'github_label' | 'bakery_independent_review'
export type TrainApprovalMode = 'github_labels' | 'independent_subagent'

export type Approval = {
  number: number
  head: string
  base?: string
  target?: string
  at: number
  actor: string
  actorHost?: string
  actorDevice?: string
  authorized: boolean
  action: 'approve' | 'withdraw'
  source?: AuthoritySource
}

export type RepairAudit = {
  number: number
  head: string
  base?: string
  target?: string
  at: number
  actor: string
  actorHost?: string
  actorDevice?: string
  authorized: boolean
  action: 'designate' | 'withdraw'
  source?: AuthoritySource
}

function actorStem(actor: string): string {
  return actor.trim().toLowerCase().split('@', 1)[0]
}

function actorHostFromStem(actor: string): string {
  const stem = actorStem(actor)
  return stem.replace(/[-_]\d+$/, '') || stem
}

export function sameDualControlHostOrDevice(
  a: { actor: string; actorHost?: string; actorDevice?: string },
  b: { actor: string; actorHost?: string; actorDevice?: string },
): boolean {
  if (actorStem(a.actor) === actorStem(b.actor)) return true
  const hostA = (a.actorHost ?? actorHostFromStem(a.actor)).trim().toLowerCase()
  const hostB = (b.actorHost ?? actorHostFromStem(b.actor)).trim().toLowerCase()
  if (hostA && hostB && hostA === hostB) return true
  const devA = a.actorDevice?.trim().toLowerCase()
  const devB = b.actorDevice?.trim().toLowerCase()
  if (devA && devB && devA === devB) return true
  return false
}

// Only a trusted event reader may supply decisions. The MCP preview accepts
// numbers for a hypothetical run, never approval events or caller identities.
export function approval(p: PullSummary, events: Approval[]) {
  const history = events.filter(e => e.number === p.number).sort((a,b) => b.at - a.at)
  const last = history[0]
  const isBakery = last?.source === 'bakery_independent_review'
  if (!last || last.action !== 'approve' || !Number.isSafeInteger(last.at) || last.at <= 0 ||
    last.at === history[1]?.at || !last.actor || !p.author || !last.authorized ||
    last.actor.toLowerCase() === p.author.toLowerCase() ||
    actorStem(last.actor) === p.author.trim().toLowerCase() ||
    last.head !== p.head ||
    (last.base && last.base !== p.base) ||
    (last.target && last.target !== p.target) ||
    (!isBakery && !p.labels.includes('queue: approved'))) return null
  return last
}

// Trusted verification that an independent authorized auditor applied `queue: repair` on the exact PR head
// (or recorded a verified Bakery independent repair audit when the repository opted into independent_subagent mode).
export function repairAudit(p: PullSummary, events: RepairAudit[]) {
  const history = events.filter((e) => e.number === p.number).sort((a, b) => b.at - a.at)
  const last = history[0]
  const isBakery = last?.source === 'bakery_independent_review'
  if (
    !last ||
    last.action !== 'designate' ||
    !Number.isSafeInteger(last.at) ||
    last.at <= 0 ||
    last.at === history[1]?.at ||
    !last.actor ||
    !p.author ||
    !last.authorized ||
    last.actor.toLowerCase() === p.author.toLowerCase() ||
    actorStem(last.actor) === p.author.trim().toLowerCase() ||
    last.head !== p.head ||
    (last.base && last.base !== p.base) ||
    (last.target && last.target !== p.target) ||
    (!isBakery && !p.labels.includes('queue: repair'))
  )
    return null
  return last
}

type TimelineItem = {
  event?: string
  created_at?: string
  actor?: { login?: string } | null
  label?: { name?: string } | null
  sha?: string
  commit_id?: string | null
  after_commit?: { sha?: string } | null
}

const authorizedPermissions = new Set(['admin', 'maintain', 'write'])

export type TrainAuthorityResult = {
  approvals: Approval[]
  repairAudits: RepairAudit[]
  unverifiableActors: string[]
  truncatedPulls: number[]
}

// Read trusted GitHub issue timeline events + actor authorization for PRs carrying `queue: approved` or `queue: repair`.
// Fails closed on timeline truncation, post-label commits/force-pushes, self-approval/self-audit, or unverifiable permissions.
export async function readTrainAuthority(
  get: (path: string) => Promise<any>,
  root: string,
  pulls: readonly PullSummary[],
  policy: Pick<RepoPolicy, 'trainAuthorizedActors' | 'repairAuditors'>,
): Promise<TrainAuthorityResult> {
  const approvals: Approval[] = []
  const repairAudits: RepairAudit[] = []
  const unverifiableActors = new Set<string>()
  const truncatedPulls: number[] = []
  const relevant = pulls.filter(
    (p) => p.head && (p.labels.includes('queue: approved') || p.labels.includes('queue: repair')),
  )
  if (!relevant.length) return { approvals, repairAudits, unverifiableActors: [], truncatedPulls: [] }

  const explicitApprovers = policy.trainAuthorizedActors?.length
    ? new Set(policy.trainAuthorizedActors.map((a) => a.trim().toLowerCase()).filter(Boolean))
    : null
  const explicitAuditors = policy.repairAuditors?.length
    ? new Set(policy.repairAuditors.map((a) => a.trim().toLowerCase()).filter(Boolean))
    : explicitApprovers

  const permissionCache = new Map<string, boolean>()
  async function checkCollaboratorPermission(actor: string): Promise<boolean> {
    const key = actor.toLowerCase()
    if (permissionCache.has(key)) return permissionCache.get(key)!
    try {
      const res = await get(root + '/collaborators/' + encodeURIComponent(actor) + '/permission')
      const perm = String(res?.permission ?? '').toLowerCase()
      const ok = authorizedPermissions.has(perm)
      permissionCache.set(key, ok)
      return ok
    } catch {
      permissionCache.set(key, false)
      unverifiableActors.add(actor)
      return false
    }
  }

  async function isAuthorized(actor: string, kind: 'approve' | 'repair'): Promise<boolean> {
    const allow = kind === 'repair' ? explicitAuditors : explicitApprovers
    if (allow) return allow.has(actor.toLowerCase())
    return checkCollaboratorPermission(actor)
  }

  for (const p of relevant) {
    const timeline: TimelineItem[] = []
    let truncated = false
    for (let page = 1; page <= 5; page++) {
      const batch = await get(`${root}/issues/${p.number}/timeline?per_page=100&page=${page}`)
      if (!Array.isArray(batch)) {
        truncated = true
        break
      }
      timeline.push(...batch)
      if (batch.length < 100) break
      if (page === 5) truncated = true
    }
    if (truncated) {
      truncatedPulls.push(p.number)
      continue
    }

    type RawLabelEvent = {
      kind: 'approve' | 'repair'
      action: 'add' | 'remove'
      actor: string
      at: number
      index: number
    }
    const rawEvents: RawLabelEvent[] = []
    let lastMutationIndex = -1
    let lastCommittedSha: string | null = null
    let invalidEventTimestamp = false

    for (let i = 0; i < timeline.length; i++) {
      const item = timeline[i]
      if (!item?.event) continue
      if (item.event === 'committed') {
        lastMutationIndex = i
        if (typeof item.sha === 'string' && item.sha) lastCommittedSha = item.sha
        continue
      }
      if (item.event === 'head_ref_force_pushed') {
        lastMutationIndex = i
        const afterSha = item.after_commit?.sha ?? item.commit_id
        if (typeof afterSha === 'string' && afterSha) lastCommittedSha = afterSha
        else lastCommittedSha = null
        continue
      }
      if (item.event === 'base_ref_changed' || item.event === 'head_ref_restored') {
        lastMutationIndex = i
        continue
      }
      if (item.event !== 'labeled' && item.event !== 'unlabeled') continue
      const labelName = String(item.label?.name ?? '').trim()
      const kind =
        labelName === 'queue: approved' ? 'approve' : labelName === 'queue: repair' ? 'repair' : null
      if (!kind) continue
      const actor = String(item.actor?.login ?? '').trim()
      const at = Date.parse(String(item.created_at ?? ''))
      if (!Number.isSafeInteger(at) || at <= 0) {
        invalidEventTimestamp = true
        break
      }
      rawEvents.push({
        kind,
        action: item.event === 'labeled' ? 'add' : 'remove',
        actor,
        at,
        index: i,
      })
    }

    if (invalidEventTimestamp) {
      truncatedPulls.push(p.number)
      continue
    }

    // Bind exact head fail-closed:
    // 1. Timeline MUST prove the exact current p.head via `committed`/`head_ref_force_pushed` (never fail open on null).
    // 2. Any label applied BEFORE the latest commit/force-push/retarget/restore mutation is invalidated.
    // 3. If GraphQL provided server-side `headPushedAt` (or `headAt`), label MUST occur strictly after `headPushedAt`
    //    (closing the delayed-push / client-backdated `committer.date` race).
    const headMatchesTimeline = Boolean(lastCommittedSha) && lastCommittedSha!.toLowerCase() === p.head.toLowerCase()
    const headPushedMs = p.headPushedAt ? Date.parse(p.headPushedAt) : NaN
    const headCommittedMs = p.headAt ? Date.parse(p.headAt) : NaN
    for (const ev of rawEvents) {
      const afterPushedAt = !Number.isSafeInteger(headPushedMs) || ev.at > headPushedMs
      const afterCommittedAt = !Number.isSafeInteger(headCommittedMs) || ev.at > headCommittedMs
      const afterLatestPush = ev.index > lastMutationIndex && headMatchesTimeline && afterPushedAt && afterCommittedAt
      const head = afterLatestPush ? p.head : 'superseded_by_push'
      if (ev.kind === 'approve') {
        const authorized =
          ev.action === 'add' && ev.actor ? await isAuthorized(ev.actor, 'approve') : false
        approvals.push({
          number: p.number,
          head,
          at: ev.at,
          actor: ev.actor,
          authorized,
          action: ev.action === 'add' ? 'approve' : 'withdraw',
        })
      } else {
        const authorized =
          ev.action === 'add' && ev.actor ? await isAuthorized(ev.actor, 'repair') : false
        repairAudits.push({
          number: p.number,
          head,
          at: ev.at,
          actor: ev.actor,
          authorized,
          action: ev.action === 'add' ? 'designate' : 'withdraw',
        })
      }
    }
  }

  return {
    approvals,
    repairAudits,
    unverifiableActors: [...unverifiableActors].sort(),
    truncatedPulls,
  }
}

export const WRITER_HEARTBEAT_STALE_MS = 120_000

export type TrainWriterAuthMode = 'installation' | 'local_gh'

export type WriterHeartbeat = {
  repo: string
  state: 'running' | 'stopped'
  lastSeenAt: number
  buildId: string
  version: string
  protocolVersion: number
  watch: boolean
  directLanding: boolean
  trainPolicy: boolean
  trainExecution: boolean
  trainWriterAuth?: TrainWriterAuthMode
  trainWriterVerified?: boolean
  installationTrainEnabled: boolean
  trainCapable: boolean
  appPermissionsVerified?: boolean
  missingAppPermissions?: string[]
  lastOutcome?: string
}

export type WriterLiveness = 'live' | 'stale' | 'stopped' | 'unknown'

export type ObservedWriterHeartbeat = {
  observable: boolean
  liveness: WriterLiveness
  ageMs?: number
  staleAfterMs: number
  heartbeat?: WriterHeartbeat
}

export type TrainExecutorDiagnosis = {
  configured: boolean
  active: boolean
  mode: 'single_writer_enabled' | 'single_writer_disabled' | 'external_unconfigured'
  branchPrefix: string
  trainApprovalMode: TrainApprovalMode
  trainWriterAuth: TrainWriterAuthMode
  writerConfiguredHere: boolean
  writerLiveness: WriterLiveness
  writerConnected: boolean | 'unknown'
  writerHeartbeat?: WriterHeartbeat & { ageMs: number; staleAfterMs: number }
  configuredMergeMethod: 'merge' | 'squash' | 'rebase'
  allowedMergeMethods?: ('merge' | 'squash' | 'rebase')[]
  configuredAuthorizedActorsCount: number
  configuredRepairAuditorsCount: number
  hasEligibleNonAuthorApprover?: boolean
  hasEligibleNonAuthorRepairAuditor?: boolean
  canExecuteNow: boolean
  missingPrerequisites: string[]
  reason: string
  nextStep: string
}

export type IndependentSlotAuthorityInput = {
  reviewerSlots: readonly string[]
  repairAuditorSlots: readonly string[]
  designatedRepairAuditorsConfigured: boolean
  hasEligibleReviewerSlot: boolean
  hasEligibleRepairAuditorSlot: boolean
  hasDistinctReviewerAndAuditorPair: boolean
  unknownProvenanceRepairPulls?: readonly number[]
}

export function diagnoseTrainExecutor(options: {
  policy: Pick<
    RepoPolicy,
    | 'trainPolicy'
    | 'trainExecution'
    | 'trainApprovalMode'
    | 'trainReviewerSlots'
    | 'repairAuditorSlots'
    | 'trainWriterAuth'
    | 'trainWriterAccount'
    | 'trainBranchPattern'
    | 'deferredCheckPolicy'
    | 'trainAuthorizedActors'
    | 'repairAuditors'
    | 'trainMergeMethod'
  >
  writerConfiguredHere?: boolean
  writerHeartbeat?: ObservedWriterHeartbeat
  installationTrainEnabled?: boolean
  localGhTrainVerified?: boolean
  allowedMergeMethods?: readonly ('merge' | 'squash' | 'rebase')[]
  unverifiableActors?: readonly string[]
  repairPullAuthors?: readonly { number: number; author?: string }[]
  independentSlotAuthority?: IndependentSlotAuthorityInput
}): TrainExecutorDiagnosis {
  const { policy } = options
  const branchPrefix = policy.deferredCheckPolicy?.trainBranchPrefix ?? 'train/'
  const configuredMergeMethod = policy.trainMergeMethod ?? 'merge'
  const trainApprovalMode: TrainApprovalMode = policy.trainApprovalMode ?? 'github_labels'
  const trainWriterAuth: TrainWriterAuthMode = policy.trainWriterAuth ?? 'installation'
  const authorizedActors = [
    ...new Set((policy.trainAuthorizedActors ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean)),
  ]
  const repairAuditors = [
    ...new Set((policy.repairAuditors ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean)),
  ]
  const effectiveRepairAuditors = repairAuditors.length ? repairAuditors : authorizedActors
  const indAuth = options.independentSlotAuthority
  const configuredAuthorizedActorsCount =
    trainApprovalMode === 'independent_subagent'
      ? (indAuth?.reviewerSlots.length ?? (policy.trainReviewerSlots?.length ?? 0))
      : authorizedActors.length
  const configuredRepairAuditorsCount =
    trainApprovalMode === 'independent_subagent'
      ? (indAuth?.repairAuditorSlots.length ?? (policy.repairAuditorSlots?.length ?? 0))
      : repairAuditors.length
  const repairWithAuthors = (options.repairPullAuthors ?? []).filter((p) => Boolean(p.author?.trim()))
  const hasEligibleNonAuthorApprover =
    trainApprovalMode === 'independent_subagent'
      ? Boolean(indAuth?.hasEligibleReviewerSlot)
      : configuredAuthorizedActorsCount === 0
        ? false
        : repairWithAuthors.length
          ? repairWithAuthors.every((p) => authorizedActors.some((a) => a !== p.author!.trim().toLowerCase()))
          : true
  const hasEligibleNonAuthorRepairAuditor =
    trainApprovalMode === 'independent_subagent'
      ? Boolean(indAuth?.hasEligibleRepairAuditorSlot && indAuth?.hasDistinctReviewerAndAuditorPair)
      : effectiveRepairAuditors.length === 0
        ? false
        : repairWithAuthors.length
          ? repairWithAuthors.every((p) =>
              effectiveRepairAuditors.some((a) => a !== p.author!.trim().toLowerCase()),
            )
          : true
  const writerConfiguredHere = Boolean(options.writerConfiguredHere)
  const observed = options.writerHeartbeat
  const writerLiveness: WriterLiveness = observed ? observed.liveness : 'unknown'
  const writerConnected: boolean | 'unknown' =
    writerLiveness === 'live' ? true : writerLiveness === 'unknown' ? 'unknown' : false
  const liveHeartbeat = writerLiveness === 'live' ? observed?.heartbeat : undefined
  const writerHeartbeat = observed?.heartbeat
    ? {
        ...observed.heartbeat,
        ageMs: observed.ageMs ?? 0,
        staleAfterMs: observed.staleAfterMs,
      }
    : undefined

  const missingPrerequisites: string[] = []
  if (!policy.trainPolicy) missingPrerequisites.push('trainPolicy_not_enabled')
  if (!policy.trainExecution) missingPrerequisites.push('trainExecution_not_opted_in')
  if (policy.trainBranchPattern) {
    if (!isSafePolicyRegex(policy.trainBranchPattern)) {
      missingPrerequisites.push('invalid_trainBranchPattern')
    } else if (!new RegExp(policy.trainBranchPattern).test(branchPrefix + '1')) {
      missingPrerequisites.push('branchPrefix_does_not_match_trainBranchPattern')
    }
  }
  if (
    options.allowedMergeMethods?.length &&
    !options.allowedMergeMethods.includes(configuredMergeMethod)
  ) {
    missingPrerequisites.push(
      `configured_merge_method_not_allowed_by_repo:${configuredMergeMethod}(allowed:${options.allowedMergeMethods.join(',')})`,
    )
  }
  // Never infer a live writer from local config alone (`writerConfiguredHere`); require an observed live heartbeat.
  if (writerLiveness === 'unknown') {
    missingPrerequisites.push('single_writer_liveness_unknown')
  } else if (writerLiveness === 'stale') {
    missingPrerequisites.push('single_writer_heartbeat_stale')
  } else if (writerLiveness === 'stopped') {
    missingPrerequisites.push('single_writer_stopped')
  }
  if (liveHeartbeat && policy.trainExecution && !liveHeartbeat.trainExecution) {
    missingPrerequisites.push('live_writer_trainExecution_not_enabled')
  }
  if (trainWriterAuth === 'local_gh') {
    const effectiveLocalGhVerified = liveHeartbeat
      ? liveHeartbeat.trainWriterAuth === 'local_gh' && Boolean(liveHeartbeat.trainWriterVerified)
      : Boolean(options.localGhTrainVerified)
    if (!effectiveLocalGhVerified) {
      missingPrerequisites.push('local_gh_train_writer_unverified_requires_authenticated_push_account')
    }
  } else {
    const effectiveInstallationTrainEnabled = liveHeartbeat
      ? liveHeartbeat.installationTrainEnabled
      : Boolean(options.installationTrainEnabled)
    if (!effectiveInstallationTrainEnabled) {
      missingPrerequisites.push('installation_trainExecution_not_opted_in_requires_contents_and_pull_requests_write')
    }
    if (liveHeartbeat?.missingAppPermissions?.length) {
      for (const perm of liveHeartbeat.missingAppPermissions) {
        missingPrerequisites.push(`app_installation_missing_permission:${perm}`)
      }
    }
  }
  if (trainApprovalMode === 'independent_subagent') {
    if (!indAuth) {
      missingPrerequisites.push('independent_reviewer_slots_unverifiable')
    } else {
      if (indAuth.unknownProvenanceRepairPulls?.length) {
        missingPrerequisites.push('repair_pr_implementer_provenance_unknown')
      }
      if (!indAuth.hasEligibleReviewerSlot) {
        missingPrerequisites.push('no_eligible_independent_reviewer_slot')
      }
      if (!indAuth.designatedRepairAuditorsConfigured) {
        missingPrerequisites.push('repairAuditorSlots_not_configured')
      } else if (!indAuth.hasEligibleRepairAuditorSlot) {
        missingPrerequisites.push('no_eligible_independent_repair_auditor_slot')
      } else if (!indAuth.hasDistinctReviewerAndAuditorPair) {
        missingPrerequisites.push('no_distinct_reviewer_and_repair_auditor_slot_pair')
      }
    }
  } else {
    if (!configuredAuthorizedActorsCount) {
      missingPrerequisites.push('trainAuthorizedActors_not_configured')
    } else if (!hasEligibleNonAuthorApprover) {
      missingPrerequisites.push('no_eligible_non_author_approver_for_repair_pr')
    }
    if (!configuredRepairAuditorsCount && !configuredAuthorizedActorsCount) {
      missingPrerequisites.push('repairAuditors_not_configured')
    } else if (!hasEligibleNonAuthorRepairAuditor) {
      missingPrerequisites.push('no_eligible_non_author_repair_auditor_for_repair_pr')
    }
  }
  if (options.unverifiableActors?.length) {
    missingPrerequisites.push(
      'actor_authorization_unverifiable_configure_trainAuthorizedActors_and_repairAuditors',
    )
  }

  const configured = Boolean(policy.trainPolicy && policy.trainExecution)
  const approvalOnlyPrereqs = new Set([
    'trainAuthorizedActors_not_configured',
    'repairAuditors_not_configured',
    'no_eligible_non_author_approver_for_repair_pr',
    'no_eligible_non_author_repair_auditor_for_repair_pr',
    'independent_reviewer_slots_unverifiable',
    'repair_pr_implementer_provenance_unknown',
    'no_eligible_independent_reviewer_slot',
    'repairAuditorSlots_not_configured',
    'no_eligible_independent_repair_auditor_slot',
    'no_distinct_reviewer_and_repair_auditor_slot_pair',
  ])
  const hardBlockers = missingPrerequisites.filter((m) => !approvalOnlyPrereqs.has(m))
  const active = configured && hardBlockers.length === 0
  const mode: TrainExecutorDiagnosis['mode'] = active
    ? 'single_writer_enabled'
    : policy.trainPolicy
      ? 'single_writer_disabled'
      : 'external_unconfigured'

  const reason = active
    ? `Bakery single-writer train execution is enabled for official ${branchPrefix}<N> branches via the live designated integrate writer (build ${liveHeartbeat?.buildId ?? 'unknown'}) using merge method "${configuredMergeMethod}" (preview commands remain read-only).`
    : configured
      ? `trainExecution is opted in, but prerequisites are missing (${missingPrerequisites.join(', ')}); approved PRs cannot assemble or land official ${branchPrefix}<N> trains yet.`
      : `No active train executor is enabled for this repository (trainExecution is off by default; writerLiveness=${writerLiveness}; missing: ${missingPrerequisites.join(', ')}). Even with independent approval and queue: repair, approved PRs will not be assembled into ${branchPrefix}<N> or landed until a single train writer is explicitly activated.`

  const nextStep = active
    ? `Allow the single designated \`bakery integrate --watch\` writer (auth=${trainWriterAuth}) to assemble, verify full CI on, and merge approved trains through GitHub rulesets (never start a second merge writer).`
    : trainWriterAuth === 'local_gh'
      ? 'Keep PR write authority separate from independent non-author approval. For local_gh train execution on the single `bakery integrate --watch` writer, verify authenticated `gh` repo push/PR permissions (`trainWriterAccount` optional pin, no App permission expansion needed), configure `trainAuthorizedActors` + `repairAuditors` with an identity distinct from PR authors, and opt in via per-repo policy (`trainExecution: true`, `trainWriterAuth: "local_gh"`).'
      : 'Keep PR write authority separate from independent non-author approval. When ready to activate without modifying GitHub rulesets, verify allowed repository merge method (`trainMergeMethod`), configure `trainAuthorizedActors` + `repairAuditors` with an identity distinct from PR authors, and opt in via per-repo policy (`trainExecution: true`) using either `trainWriterAuth: "local_gh"` (existing authenticated `gh` account on the single writer, no GitHub App required) or `trainWriterAuth: "installation"` (owner-only installation config with contents:write + pull_requests:write).'

  return {
    configured,
    active,
    mode,
    branchPrefix,
    trainApprovalMode,
    trainWriterAuth,
    writerConfiguredHere,
    writerLiveness,
    writerConnected,
    ...(writerHeartbeat ? { writerHeartbeat } : {}),
    configuredMergeMethod,
    ...(options.allowedMergeMethods ? { allowedMergeMethods: [...options.allowedMergeMethods] } : {}),
    configuredAuthorizedActorsCount,
    configuredRepairAuditorsCount,
    ...(policy.trainPolicy
      ? { hasEligibleNonAuthorApprover, hasEligibleNonAuthorRepairAuditor }
      : {}),
    canExecuteNow: false,
    missingPrerequisites,
    reason,
    nextStep,
  }
}

export type RepairAuditHandoff = {
  number: number
  head: string
  base: string
  checksPassed: boolean
  fullCiPassed: boolean
  scope: 'fast' | 'full' | 'unknown'
  hasAuditRepairLabel: boolean
  hasVerifiedRepairAudit: boolean
  hasIndependentApproval: boolean
  nextStep: string
}

type Base = { branch: string; sha: string; state: string }
export function planTrains(
  pulls: PullSummary[],
  base: Base,
  events: Approval[],
  hypothetical: readonly number[] = [],
  options?: {
    deviceRules?: readonly DeviceRule[]
    excludePullLabels?: readonly string[]
    repairAudits?: RepairAudit[]
    landedRiderHeads?: ReadonlySet<string>
    quarantinedRiderHeads?: ReadonlySet<string>
    excludeNumbers?: ReadonlySet<number>
    excludeFiles?: ReadonlySet<string>
    excludeAlone?: boolean
    maxTrainSize?: number
    allowOwnPendingTip?: boolean
    trainApprovalMode?: TrainApprovalMode
  },
) {
  const out: {number: number; reason: string}[] = []
  const repairAuditHandoffs: RepairAuditHandoff[] = []
  const verifiedApprovals: { number: number; head: string; actor: string; at: number; source: AuthoritySource }[] = []
  const verifiedRepairAudits: { number: number; head: string; actor: string; at: number; source: AuthoritySource }[] = []
  const mainFailing = base.state === 'failed' || base.state === 'cancelled'
  const baseGreenForNormal =
    base.state === 'passed' || (base.state === 'pending' && options?.allowOwnPendingTip === true)
  const maxTrainSize =
    typeof options?.maxTrainSize === 'number' && Number.isSafeInteger(options.maxTrainSize)
      ? Math.max(1, Math.min(16, options.maxTrainSize))
      : 8
  const independentSubagentMode = options?.trainApprovalMode === 'independent_subagent'
  const pending = pulls.map(p => {
    const parents = p.target === base.branch ? [] : pulls.filter(q => q.source === p.target)
    const decision = approval(p, events)
    if (decision) {
      verifiedApprovals.push({
        number: p.number,
        head: decision.head,
        actor: decision.actor,
        at: decision.at,
        source: decision.source ?? 'github_label',
      })
    }
    const time = decision?.at ?? (hypothetical.includes(p.number) ? Number.MAX_SAFE_INTEGER : 0)
    const hasAuditRepairLabel = p.labels.includes('queue: repair')
    const repairDecision =
      options?.repairAudits !== undefined ? repairAudit(p, options.repairAudits) : null
    if (repairDecision) {
      verifiedRepairAudits.push({
        number: p.number,
        head: repairDecision.head,
        actor: repairDecision.actor,
        at: repairDecision.at,
        source: repairDecision.source ?? 'github_label',
      })
    }
    const auditedRepair =
      options?.repairAudits !== undefined
        ? Boolean(
            repairDecision &&
              (repairDecision.source === 'bakery_independent_review' || hasAuditRepairLabel),
          )
        : hasAuditRepairLabel
    const candidateRepair =
      !auditedRepair &&
      (hasAuditRepairLabel || p.labels.some((l) => l.trim().toLowerCase() === 'bakery:repair'))
    const isRepair = auditedRepair || candidateRepair
    const dualControlConflict = Boolean(
      isRepair &&
        decision &&
        repairDecision &&
        (decision.source === 'bakery_independent_review' ||
          repairDecision.source === 'bakery_independent_review') &&
        sameDualControlHostOrDevice(decision, repairDecision),
    )
    const excluded = isExcludedPull(p.labels, {
      excludePullLabels: options?.excludePullLabels ? [...options.excludePullLabels] : undefined,
    })
    const alreadyLanded = Boolean(
      p.head && options?.landedRiderHeads?.has(`${p.number}:${p.head.toLowerCase()}`),
    )
    const quarantinedSingleton = Boolean(
      p.head && options?.quarantinedRiderHeads?.has(`${p.number}:${p.head.toLowerCase()}`),
    )
    const inActiveTrain = Boolean(options?.excludeNumbers?.has(p.number))
    const overlapsUpstreamTrain = Boolean(
      options?.excludeFiles?.size &&
        p.files?.some((f) => options.excludeFiles!.has(f.trim().toLowerCase())),
    )
    const aloneExcludedForSpeculative = Boolean(
      options?.excludeAlone && (isRepair || p.labels.includes('queue: alone')),
    )
    const checksPassed = p.train?.fast === 'passed' && !p.train.previousFailure
    const fullCiPassed = checksPassed && p.train?.scope === 'full'
    if (mainFailing && isRepair && !excluded && !alreadyLanded) {
      const shortHead = p.head ? p.head.slice(0, 7) : 'unknown'
      const nextStep =
        !p.head || !p.base || !p.files?.length
          ? `Refresh repair PR #${p.number} evidence (missing head, base, or files) before auditor handoff.`
          : p.draft
            ? `Mark repair PR #${p.number} (head ${shortHead}) ready for review (draft PRs are excluded from trains).`
            : p.target !== base.branch
              ? `Retarget repair PR #${p.number} to ${base.branch} before designated-auditor handoff.`
              : p.base !== base.sha
                ? `Refresh repair PR #${p.number} onto current failing ${base.branch} SHA ${base.sha.slice(0, 7)} before auditor handoff.`
                : p.review === 'CHANGES_REQUESTED'
                  ? `Address requested review changes on repair PR #${p.number} (head ${shortHead}) before auditor handoff.`
                  : p.mergeable !== 'MERGEABLE'
                    ? `Resolve merge conflicts on repair PR #${p.number} (head ${shortHead}) before auditor handoff.`
                    : !checksPassed
                      ? `Inspect repair PR #${p.number} checks on head ${shortHead} before designated-auditor handoff.`
                      : !fullCiPassed
                        ? `Verify full CI on exact repair PR #${p.number} head ${shortHead} (current scope: ${p.train?.scope ?? 'unknown'}) before entering the failing-main repair train.`
                        : dualControlConflict
                          ? `PR #${p.number} (head ${shortHead}) requires distinct independent worker slots for bakery_pull_verdict(kind="repair_audit") and bakery_pull_verdict(kind="approve").`
                          : !auditedRepair && !decision
                            ? independentSubagentMode
                              ? `Record two distinct verified independent verdicts on exact repair PR #${p.number} head ${shortHead}: (1) bakery_pull_verdict(kind="repair_audit") from a designated independent repair auditor slot (repairAuditorSlots / audit role), and (2) bakery_pull_verdict(kind="approve") from a distinct independent reviewer slot (review role). Never bypass CI or apply audit-only GitHub labels.`
                              : hasAuditRepairLabel
                                ? `PR #${p.number} (head ${shortHead}) carries queue: repair, but independent authorized auditor designation on exact head ${shortHead} and independent queue: approved are both required before entering the failing-main repair train.`
                                : `Hand off repair PR #${p.number} (head ${shortHead}) to the designated independent auditor: confirm exact head + full CI, then apply queue: repair and independent queue: approved to authorize the single-PR failing-main repair train (no auto-approval or CI bypass).`
                            : !auditedRepair
                              ? independentSubagentMode
                                ? `Designated independent repair auditor slot (repairAuditorSlots / audit role, distinct from implementer and approver) must record bakery_pull_verdict(kind="repair_audit") on exact PR #${p.number} head ${shortHead}; ordinary review alone never skips repair audit.`
                                : hasAuditRepairLabel
                                  ? `PR #${p.number} (head ${shortHead}) carries queue: repair, but an independent authorized auditor must re-verify and designate exact head ${shortHead} (self-audit, unauthorized actor, or post-label commits are rejected).`
                                  : `Designated independent auditor must apply queue: repair to PR #${p.number} (head ${shortHead}) before entering the failing-main repair train.`
                              : !decision
                                ? independentSubagentMode
                                  ? `PR #${p.number} (head ${shortHead}) has a verified independent repair audit; a distinct independent reviewer slot must record bakery_pull_verdict(kind="approve") on exact head ${shortHead} to enter the failing-main repair train.`
                                  : `PR #${p.number} (head ${shortHead}) has verified independent queue: repair; independent non-author queue: approved is still required to enter the failing-main repair train.`
                                : `PR #${p.number} (head ${shortHead}) is independently audited and approved with full CI for the single-PR failing-main repair train.`
      repairAuditHandoffs.push({
        number: p.number,
        head: p.head,
        base: p.base,
        checksPassed,
        fullCiPassed,
        scope: p.train?.scope ?? 'unknown',
        hasAuditRepairLabel,
        hasVerifiedRepairAudit: auditedRepair,
        hasIndependentApproval: Boolean(decision),
        nextStep,
      })
    }
    const reason = excluded ? 'parked'
      : inActiveTrain ? 'in_active_train'
      : alreadyLanded ? 'already_landed_via_train'
      : quarantinedSingleton ? 'prior_singleton_train_failure'
      : overlapsUpstreamTrain ? 'overlaps_upstream_train'
      : aloneExcludedForSpeculative ? 'alone_waits_for_front'
      : p.draft ? 'draft'
      : p.train?.previousFailure ? 'verify_full_ci_after_train_failure'
      : dualControlConflict ? 'repair_auditor_must_be_distinct_from_approver'
      : !time ? 'independent_approval_required'
      : p.review === 'CHANGES_REQUESTED' ? 'changes_requested'
      : p.mergeable !== 'MERGEABLE' ? 'check_conflicts'
      : p.train?.fast !== 'passed' ? 'checks_' + (p.train?.fast ?? 'unknown')
      : !p.files?.length || !p.head || !p.base ? 'missing_evidence'
      : p.target === base.branch ? (p.base !== base.sha ? 'base_changed' : '')
      : parents.length !== 1 || parents[0].head !== p.base ? 'verify_parent' : ''
    const blocked = reason || (baseGreenForNormal
      ? (isRepair ? 'reconcile_repair' : '')
      : mainFailing && auditedRepair
        ? (fullCiPassed ? '' : 'repair_full_ci_required')
        : mainFailing && candidateRepair
          ? 'repair_audit_required'
          : 'main_not_green')
    if (blocked) out.push({ number: p.number, reason: blocked })
    return { p, time, parent: parents[0]?.number, blocked, device: deviceCode(p.files ?? [], options?.deviceRules),
      alone: isRepair || p.labels.includes('queue: alone') }
  }).filter(x => !x.blocked)
  const parents = new Set(pending.map(x => x.parent))
  pending.sort((a,b) => Number(parents.has(b.p.number)) - Number(parents.has(a.p.number)) ||
    a.time - b.time || a.p.number - b.p.number)
  const trains: {number: number; head: string; device: string}[][] = []
  const selected = new Set<number>()
  const deferred: {number: number; train: number; reason: string}[] = []
  while (pending.length) {
    const riders: typeof pending = []
    const files = new Set<string>()
    for (const item of pending) {
      const {p, parent, device, alone} = item
      const reason = parent && !selected.has(parent) ? 'parent_first'
        : riders.length >= maxTrainSize ? 'capacity'
        : riders.length && (alone || riders[0].alone) ? 'alone'
        : p.files.some(f => files.has(f)) ? 'same_file'
        : device !== 'none' && riders.some(r => r.device !== 'none' &&
          (r.device === 'shared' || device === 'shared')) ? 'shared_device'
        : device !== 'none' && riders.filter(r => r.device === device).length >= 3 ? 'device_capacity' : ''
      if (reason) {
        deferred.push({number:p.number, train:trains.length + 1, reason})
        continue
      }
      riders.push(item)
      selected.add(p.number)
      for (const file of p.files) files.add(file)
    }
    if (!riders.length) {
      for (const {p} of pending) out.push({number:p.number, reason:'parent_not_scheduled'})
      break
    }
    trains.push(riders.map(({p,device}) => ({number:p.number, head:p.head, device})))
    for (const rider of riders) pending.splice(pending.indexOf(rider), 1)
  }
  return {
    base,
    trains,
    out,
    deferred,
    verifiedApprovals,
    verifiedRepairAudits,
    ...(repairAuditHandoffs.length ? { repairAuditHandoffs } : {}),
    hypothetical,
    canMerge: false,
    canApprove: false,
  }
}

// Pure, fail-closed PR supply classifier mirroring `planTrains` for default-branch PRs.
// Uses GraphQL PullSummary casing (UPPERCASE `ci`/`review`), deferred-check semantics (`train.fast`/
// `previousFailure`), mergeability, base/file freshness, and repair PR dual-control rules.
export function classifyObservedPullSupply(
  pulls: readonly PullSummary[],
  input: {
    branch: string
    mainSha: string
    mainState: string
    policy: Pick<RepoPolicy, 'trainPolicy' | 'trainApprovalMode' | 'deferredCheckPolicy' | 'excludePullLabels'>
    approvals?: Approval[]
    repairAudits?: RepairAudit[]
    now?: number
  },
) {
  const defaultBranchPulls = pulls.filter((p) => p.target === input.branch)
  const mainFailing =
    input.mainState === 'failed' || input.mainState === 'cancelled' || input.mainState === 'action_required'
  const mainShaLc = input.mainSha.trim().toLowerCase()
  const counts = {
    openTotal: defaultBranchPulls.length,
    excluded: 0,
    draft: 0,
    conflicting: 0,
    checksFailed: 0,
    checksPending: 0,
    actionRequired: 0,
    needsIndependentReviewOrApproval: 0,
    eligibleForTrain: 0,
    observedAt: input.now ?? Date.now(),
  }

  for (const p of defaultBranchPulls) {
    if (isExcludedPull(p.labels, input.policy)) {
      counts.excluded++
      continue
    }
    if (p.draft) {
      counts.draft++
      continue
    }
    if (p.mergeable === 'CONFLICTING') {
      counts.conflicting++
      continue
    }
    if (p.mergeable !== 'MERGEABLE') {
      counts.checksPending++
      continue
    }
    if (p.actionRequired) {
      counts.actionRequired++
      continue
    }

    const ciUpper = (p.ci ?? 'UNKNOWN').toUpperCase()
    if (input.policy.deferredCheckPolicy || p.train) {
      if (p.train?.previousFailure || p.train?.fast === 'failed') {
        counts.checksFailed++
        continue
      }
      if (p.train?.fast !== 'passed') {
        counts.checksPending++
        continue
      }
    } else {
      if (ciUpper === 'FAILURE' || ciUpper === 'ERROR') {
        counts.checksFailed++
        continue
      }
      if (ciUpper !== 'SUCCESS') {
        counts.checksPending++
        continue
      }
    }

    if (!p.files?.length || !p.head || !p.base || (mainShaLc && p.base.toLowerCase() !== mainShaLc)) {
      counts.checksPending++
      continue
    }

    const reviewUpper = (p.review ?? 'UNKNOWN').toUpperCase()
    if (reviewUpper === 'CHANGES_REQUESTED') {
      counts.needsIndependentReviewOrApproval++
      continue
    }

    const isRepair = p.labels.includes('queue: repair') || p.labels.includes('bakery:repair')
    if (isRepair) {
      if (!mainFailing) {
        counts.excluded++
        continue
      }
      const fullCiPassed = p.train
        ? p.train.fast === 'passed' && !p.train.previousFailure && p.train.scope === 'full'
        : ciUpper === 'SUCCESS'
      if (!fullCiPassed) {
        counts.checksPending++
        continue
      }
      if (input.policy.trainPolicy) {
        if (input.policy.trainApprovalMode === 'independent_subagent') {
          const aud = repairAudit(p, input.repairAudits ?? [])
          const dec = approval(p, input.approvals ?? [])
          if (aud && dec && !sameDualControlHostOrDevice(aud, dec)) counts.eligibleForTrain++
          else counts.needsIndependentReviewOrApproval++
        } else if (p.labels.includes('queue: repair') && p.labels.includes('queue: approved')) {
          counts.eligibleForTrain++
        } else {
          counts.needsIndependentReviewOrApproval++
        }
      } else if (reviewUpper === 'APPROVED') {
        counts.eligibleForTrain++
      } else {
        counts.needsIndependentReviewOrApproval++
      }
      continue
    }

    if (input.policy.trainPolicy) {
      if (input.policy.trainApprovalMode === 'independent_subagent') {
        if (approval(p, input.approvals ?? [])) counts.eligibleForTrain++
        else counts.needsIndependentReviewOrApproval++
      } else if (p.labels.includes('queue: approved')) {
        counts.eligibleForTrain++
      } else {
        counts.needsIndependentReviewOrApproval++
      }
    } else if (reviewUpper === 'APPROVED') {
      counts.eligibleForTrain++
    } else {
      counts.needsIndependentReviewOrApproval++
    }
  }
  return counts
}
