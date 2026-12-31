import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { PullSummary } from './delivery.ts'
import type { RepoPolicy, TrustedAutomatedPullRule } from './repoPolicy.ts'
import { consumerVerificationIdRe, isExcludedPull, isSafePolicyRegex } from './repoPolicy.ts'
import { recordObservedAuthorityEvents, slotHost } from './telemetry.ts'
import { missingRequiredTestCitations, requiredConsumersFor } from './triage.ts'
import type { Approval, RepairAudit, TrainAuthorityResult } from './train.ts'
import { readTrainAuthority } from './train.ts'

export type PullVerdictKind = 'approve' | 'repair_audit'
export type PullVerdictDecision = 'pass' | 'reject'

export type AutomatedPullGraphQlQuery = (fields: string, cursor?: string) => Promise<any>

export type AutomatedPullProvenance = {
  repo: string
  number: number
  head: string
  base: string
  target: string
  source: string
  ruleName: string
  workflowPath: string
  workflowRunId: number
  actorLogin: string
  pushSource: 'repo_activity' | 'timeline_force_push'
  activityType: 'force_push' | 'branch_creation' | 'push'
  pushedAt: string
  commitCount: number
}

export type AutomatedPullProvenanceResult = {
  matchedRule: string | null
  verified: AutomatedPullProvenance | null
  reason?: string
}

function normalizeBotLogin(raw?: string | null): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().toLowerCase().replace(/\[bot\]$/, '')
}

function normalizeWorkflowPath(raw?: string | null): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^\.\//, '')
}

const sha40Re = /^[a-f0-9]{40}$/i
const controlCharRe = /[\x00-\x1f\x7f]/
const unsafePathPrefixRe = /^(?:\/|~\/|[a-zA-Z]:[\\/])/
const safeRelFileRe = /^[a-z0-9._@+ -]+(?:\/[a-z0-9._@+ -]+)*$/i
const barePassRe =
  /^(?:\s*(?:pass|passed|lgtm|ok|okay|approved|approve|good|fine|ship\s*it|looks\s+good(?:\s+to\s+me)?|\+1|yes|verified|audit\s+pass|review\s+pass)\s*)+$/i

const safeRelativeFileSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(
    (v) =>
      !controlCharRe.test(v) &&
      !unsafePathPrefixRe.test(v) &&
      !v.includes('\\') &&
      !v.includes('..') &&
      !v.includes('//') &&
      !v.endsWith('/') &&
      safeRelFileRe.test(v),
    'verifiedFiles entries must be safe repository-relative file paths.',
  )

const safeCheckObservedSchema = z
  .string()
  .trim()
  .min(2)
  .max(160)
  .refine(
    (v) => !controlCharRe.test(v) && !barePassRe.test(v.replace(/[^\p{L}\p{N}+\s]/gu, ' ').trim()),
    'checksObserved entries must name concrete checks, tests, or CI jobs (not bare "pass").',
  )

export function isSubstantiveVerdictSummary(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length < 24 || controlCharRe.test(trimmed)) return false
  const stripped = trimmed.replace(/[^\p{L}\p{N}+\s]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!stripped || barePassRe.test(stripped)) return false
  const distinctWords = new Set(
    stripped
      .toLowerCase()
      .split(' ')
      .filter((w) => w.length >= 2),
  )
  return distinctWords.size >= 4
}

export const pullVerdictInputSchema = z.strictObject({
  requestId: z.string().uuid(),
  number: z.number().int().positive(),
  kind: z.enum(['approve', 'repair_audit']),
  verdict: z.enum(['pass', 'reject']),
  head: z.string().regex(sha40Re),
  base: z.string().regex(sha40Re),
  target: z.string().trim().min(1).max(128),
  summary: z
    .string()
    .trim()
    .min(24)
    .max(2000)
    .refine(
      isSubstantiveVerdictSummary,
      'Verdict summary must describe concrete technical review or audit evidence (>= 24 chars, >= 4 distinct words; bare PASS/LGTM text is rejected).',
    ),
  verifiedFiles: z.array(safeRelativeFileSchema).min(1).max(64),
  checksObserved: z.array(safeCheckObservedSchema).min(1).max(32),
  verifiedConsumers: z.array(z.string().trim().regex(consumerVerificationIdRe)).max(32).optional(),
  failingSha: z.string().regex(sha40Re).optional(),
  rootCauseVerified: z.boolean().optional(),
  scopeBounded: z.boolean().optional(),
  fullCiVerified: z.boolean().optional(),
  stopped: z.literal(true),
})

export type PullVerdictInput = z.infer<typeof pullVerdictInputSchema>

export type StoredPullVerdict = {
  id: number
  repo: string
  number: number
  kind: PullVerdictKind
  requestId: string
  slot: string
  slotStem: string
  slotHost: string
  slotDevice?: string
  head: string
  base: string
  target: string
  verdict: PullVerdictDecision
  recordedAt: number
  summary: string
  verifiedFiles: string[]
  checksObserved: string[]
  verifiedConsumers?: string[]
  failingSha?: string
  rootCauseVerified?: boolean
  scopeBounded?: boolean
  fullCiVerified?: boolean
  provenanceSource?: 'worker' | 'automated_workflow'
  automatedRule?: string
  automatedWorkflowRunId?: number
}

export type EnrolledSlotDescriptor = {
  slot: string
  roles: readonly string[]
  device?: string
  revoked: boolean
}

export function verdictSlotStem(slotOrId: string): string {
  return slotOrId.trim().toLowerCase().split('@', 1)[0]
}

export function verdictSlotHost(slotOrId: string): string {
  return slotHost(slotOrId).toLowerCase()
}

function matchesAllowlist(slot: string, allowlist: readonly string[]): boolean {
  const fullLc = slot.trim().toLowerCase()
  const stemLc = verdictSlotStem(slot)
  return allowlist.some((entry) => {
    const clean = entry.trim().toLowerCase()
    if (!clean) return false
    // Exact UUID pin when '@' is specified; stem match only when operator configured a stem without UUID.
    return clean.includes('@') ? clean === fullLc : clean === stemLc
  })
}

export function isSlotEligibleReviewer(
  slot: EnrolledSlotDescriptor,
  policy: Pick<RepoPolicy, 'trainReviewerSlots'>,
): boolean {
  if (slot.revoked) return false
  if (!slot.roles.includes('review')) return false
  if (policy.trainReviewerSlots?.length) {
    return matchesAllowlist(slot.slot, policy.trainReviewerSlots)
  }
  return true
}

// Repair audit requires an explicitly designated auditor role (`audit`) OR explicit listing in
// `policy.repairAuditorSlots` (ordinary `review` alone never grants repair audit authority).
export function isSlotDesignatedRepairAuditor(
  slot: EnrolledSlotDescriptor,
  policy: Pick<RepoPolicy, 'repairAuditorSlots'>,
): boolean {
  if (slot.revoked) return false
  if (slot.roles.includes('audit')) return true
  if (policy.repairAuditorSlots?.length) {
    return matchesAllowlist(slot.slot, policy.repairAuditorSlots)
  }
  return false
}

export function isRepairPrLabels(labels: readonly string[]): boolean {
  return labels.some((l) => {
    const norm = l.trim().toLowerCase()
    return norm === 'queue: repair' || norm === 'bakery:repair'
  })
}

export function ensurePullVerdictsTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS pull_verdicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    kind TEXT NOT NULL,
    request_id TEXT NOT NULL,
    slot TEXT NOT NULL,
    head TEXT NOT NULL,
    base TEXT NOT NULL,
    target TEXT NOT NULL,
    verdict TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    UNIQUE(repo, request_id)
  );
  CREATE INDEX IF NOT EXISTS idx_pull_verdicts_repo_pr ON pull_verdicts(repo, number, kind, id);`)
}

export type PullImplementerProvenance = {
  identities: string[]
  stems: Set<string>
  hosts: Set<string>
  devices: Set<string>
  hasWorkerRecord: boolean
  provenanceVerified: boolean
  provenanceSource?: 'worker' | 'automated_workflow'
  automatedProvenance?: AutomatedPullProvenance
}

// Verify unforgeable GitHub platform provenance for an opted-in automated workflow-generated PR
// (such as a release/versioning PR). Never trusts unsigned git commit authors or PR author login alone:
// requires (1) explicit per-repo opt-in rule matching target/headRef/actor and EVERY non-truncated changed file,
// (2) server-authenticated Bot push/force-push event for exact `pr.head` on `refs/heads/{pr.source}`,
// (3) completed successful push workflow run on exact `pr.base` with `jobs > 0` bracketing the push timestamp,
// and (4) linear PR commits starting directly from `pr.base` with zero foreign GitHub actors and commit timestamps
// inside the verified workflow run window. Automated rules never apply to repair or draft PRs.
export async function verifyAutomatedPullProvenance(
  get: (path: string) => Promise<any>,
  root: string,
  repository: string,
  pr: Pick<
    PullSummary,
    'number' | 'head' | 'base' | 'target' | 'source' | 'author' | 'draft' | 'labels' | 'files' | 'changedFiles'
  >,
  policy: Pick<RepoPolicy, 'branch' | 'excludePullLabels' | 'trustedAutomatedPullRules'>,
  options?: { query?: AutomatedPullGraphQlQuery },
): Promise<AutomatedPullProvenanceResult> {
  const rules = policy.trustedAutomatedPullRules ?? []
  if (!rules.length) {
    return { matchedRule: null, verified: null, reason: 'no_trusted_automated_pull_rules' }
  }
  const repo = repository.toLowerCase()
  const headLc = (pr.head ?? '').trim().toLowerCase()
  const baseLc = (pr.base ?? '').trim().toLowerCase()
  if (pr.draft) return { matchedRule: null, verified: null, reason: 'automated_pull_draft' }
  if (isExcludedPull(pr.labels, policy)) return { matchedRule: null, verified: null, reason: 'automated_pull_excluded' }
  if (isRepairPrLabels(pr.labels)) {
    return { matchedRule: null, verified: null, reason: 'automated_pull_repair_not_allowed' }
  }
  if (!pr.source) return { matchedRule: null, verified: null, reason: 'automated_pull_cross_repository' }
  if (!sha40Re.test(headLc) || !sha40Re.test(baseLc) || !pr.target) {
    return { matchedRule: null, verified: null, reason: 'automated_pull_missing_revision' }
  }

  const authorNorm = normalizeBotLogin(pr.author)
  const staticCandidates: TrustedAutomatedPullRule[] = []
  for (const rule of rules) {
    const expectedTarget = rule.targetBranch ?? policy.branch ?? 'main'
    if (pr.target !== expectedTarget) continue
    if (!authorNorm || normalizeBotLogin(rule.actorLogin) !== authorNorm) continue
    try {
      if (!isSafePolicyRegex(rule.headRefPattern) || !new RegExp(rule.headRefPattern).test(pr.source)) continue
    } catch {
      continue
    }
    staticCandidates.push(rule)
  }
  if (!staticCandidates.length) {
    return { matchedRule: null, verified: null, reason: 'no_matching_rule' }
  }

  if (!Array.isArray(pr.files) || pr.files.length === 0) {
    return { matchedRule: staticCandidates[0].name, verified: null, reason: 'automated_pull_files_unavailable' }
  }
  if (
    typeof pr.changedFiles !== 'number' ||
    !Number.isSafeInteger(pr.changedFiles) ||
    pr.files.length !== pr.changedFiles ||
    new Set(pr.files).size !== pr.files.length
  ) {
    return { matchedRule: staticCandidates[0].name, verified: null, reason: 'automated_pull_files_truncated' }
  }

  const scopedRules = staticCandidates.filter((rule) => {
    try {
      if (!rule.allowedPathPatterns.every((p) => isSafePolicyRegex(p))) return false
      const patterns = rule.allowedPathPatterns.map((p) => new RegExp(p))
      return pr.files.every((file) => patterns.some((re) => re.test(file)))
    } catch {
      return false
    }
  })
  if (!scopedRules.length) {
    return { matchedRule: staticCandidates[0].name, verified: null, reason: 'automated_pull_files_out_of_scope' }
  }

  const fullRef = 'refs/heads/' + pr.source
  let activityEntries: any[] | null = null
  try {
    const res = await get(
      `${root}/activity?ref=${encodeURIComponent(fullRef)}&direction=desc&per_page=30`,
    )
    if (Array.isArray(res)) {
      activityEntries = res.filter(
        (entry) =>
          entry &&
          entry.ref === fullRef &&
          typeof entry.after === 'string' &&
          sha40Re.test(entry.after),
      )
    }
  } catch {
    activityEntries = null
  }

  let timelineForcePush: { createdAt: string; actorType: string; actorLogin: string; afterOid: string } | null = null
  let timelineFetched = false
  const readTimelineForcePush = async () => {
    if (timelineFetched) return timelineForcePush
    timelineFetched = true
    if (!options?.query) return null
    try {
      const data = await options.query(
        `pullRequest(number:${pr.number}){timelineItems(last:10,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){nodes{... on HeadRefForcePushedEvent{createdAt actor{__typename login} afterCommit{oid}}}}}`,
      )
      const nodes = data?.pullRequest?.timelineItems?.nodes
      if (!Array.isArray(nodes) || !nodes.length) return null
      const last = nodes[nodes.length - 1]
      if (
        last &&
        typeof last.createdAt === 'string' &&
        typeof last.actor?.__typename === 'string' &&
        typeof last.actor?.login === 'string' &&
        typeof last.afterCommit?.oid === 'string'
      ) {
        timelineForcePush = {
          createdAt: last.createdAt,
          actorType: last.actor.__typename,
          actorLogin: last.actor.login,
          afterOid: last.afterCommit.oid,
        }
      }
    } catch {
      timelineForcePush = null
    }
    return timelineForcePush
  }

  let pushWorkflowRuns: any[] | null = null
  let runsFetched = false
  const readPushWorkflowRuns = async () => {
    if (runsFetched) return pushWorkflowRuns
    runsFetched = true
    try {
      const res = await get(
        `${root}/actions/runs?event=push&branch=${encodeURIComponent(pr.target)}&head_sha=${encodeURIComponent(pr.base)}&per_page=30`,
      )
      pushWorkflowRuns = Array.isArray(res?.workflow_runs) ? res.workflow_runs : []
    } catch {
      pushWorkflowRuns = null
    }
    return pushWorkflowRuns
  }

  let prCommits: any[] | null = null
  let commitsFetched = false
  const readPrCommits = async () => {
    if (commitsFetched) return prCommits
    commitsFetched = true
    try {
      const res = await get(`${root}/pulls/${pr.number}/commits?per_page=30`)
      prCommits = Array.isArray(res) ? res : null
    } catch {
      prCommits = null
    }
    return prCommits
  }

  let lastFailureReason = 'automated_pull_pusher_not_verified'
  for (const rule of scopedRules) {
    const expectedActor = normalizeBotLogin(rule.actorLogin)
    let pushProof: {
      pushSource: 'repo_activity' | 'timeline_force_push'
      activityType: 'force_push' | 'branch_creation' | 'push'
      actorLogin: string
      pushedAt: string
      pushedAtMs: number
    } | null = null

    if (activityEntries && activityEntries.length > 0) {
      const sorted = [...activityEntries].sort((a, b) => {
        const ta = Date.parse(String(a?.timestamp ?? ''))
        const tb = Date.parse(String(b?.timestamp ?? ''))
        if (Number.isSafeInteger(ta) && Number.isSafeInteger(tb) && ta !== tb) return tb - ta
        return 0
      })
      const latest = sorted[0]
      if (String(latest.after).toLowerCase() !== headLc) {
        // GitHub /activity can briefly lag behind a force-push; accept GraphQL HeadRefForcePushedEvent
        // ONLY when it matches exact `pr.head`, is a verified Bot matching `expectedActor`, and is strictly
        // at or after the latest observed /activity timestamp (never overriding a newer human activity).
        const fp = await readTimelineForcePush()
        const latestActMs = Date.parse(String(latest.timestamp ?? ''))
        const fpMs = fp ? Date.parse(fp.createdAt) : NaN
        if (
          fp &&
          fp.afterOid.toLowerCase() === headLc &&
          fp.actorType === 'Bot' &&
          normalizeBotLogin(fp.actorLogin) === expectedActor &&
          Number.isSafeInteger(fpMs) &&
          Number.isSafeInteger(latestActMs) &&
          fpMs >= latestActMs
        ) {
          pushProof = {
            pushSource: 'timeline_force_push',
            activityType: 'force_push',
            actorLogin: fp.actorLogin,
            pushedAt: fp.createdAt,
            pushedAtMs: fpMs,
          }
        } else {
          lastFailureReason = 'automated_pull_activity_head_mismatch'
          continue
        }
      } else {
        const actorType = String(latest.actor?.type ?? '')
        const actorLogin = String(latest.actor?.login ?? '')
        if (actorType !== 'Bot' || normalizeBotLogin(actorLogin) !== expectedActor) {
          lastFailureReason = 'automated_pull_pusher_not_trusted_bot'
          continue
        }
        const actType = String(latest.activity_type ?? '')
        if (actType !== 'force_push' && actType !== 'branch_creation' && actType !== 'push') {
          lastFailureReason = 'automated_pull_activity_type_unsupported'
          continue
        }
        if (actType === 'push') {
          // Incremental push must trace cleanly back to exact `pr.base` via authenticated Bot hops only.
          let cursor = headLc
          let reachedBase = false
          const visited = new Set<string>()
          for (let hop = 0; hop < sorted.length && !visited.has(cursor); hop++) {
            visited.add(cursor)
            const match = sorted.find((e) => String(e.after ?? '').toLowerCase() === cursor)
            if (!match) break
            if (
              String(match.actor?.type ?? '') !== 'Bot' ||
              normalizeBotLogin(String(match.actor?.login ?? '')) !== expectedActor
            ) {
              break
            }
            const beforeSha = String(match.before ?? '').toLowerCase()
            if (beforeSha === baseLc) {
              reachedBase = true
              break
            }
            if (!sha40Re.test(beforeSha)) break
            cursor = beforeSha
          }
          if (!reachedBase) {
            lastFailureReason = 'automated_pull_unverified_incremental_push'
            continue
          }
        }
        const pushedAt = String(latest.timestamp ?? '')
        const pushedAtMs = Date.parse(pushedAt)
        if (!Number.isSafeInteger(pushedAtMs)) {
          lastFailureReason = 'automated_pull_push_timestamp_missing'
          continue
        }
        pushProof = {
          pushSource: 'repo_activity',
          activityType: actType,
          actorLogin,
          pushedAt,
          pushedAtMs,
        }
      }
    } else {
      const fp = await readTimelineForcePush()
      if (!fp) {
        lastFailureReason = 'automated_pull_pusher_not_verified'
        continue
      }
      if (fp.afterOid.toLowerCase() !== headLc) {
        lastFailureReason = 'automated_pull_timeline_head_mismatch'
        continue
      }
      if (fp.actorType !== 'Bot' || normalizeBotLogin(fp.actorLogin) !== expectedActor) {
        lastFailureReason = 'automated_pull_pusher_not_trusted_bot'
        continue
      }
      const pushedAtMs = Date.parse(fp.createdAt)
      if (!Number.isSafeInteger(pushedAtMs)) {
        lastFailureReason = 'automated_pull_push_timestamp_missing'
        continue
      }
      pushProof = {
        pushSource: 'timeline_force_push',
        activityType: 'force_push',
        actorLogin: fp.actorLogin,
        pushedAt: fp.createdAt,
        pushedAtMs,
      }
    }

    const runs = await readPushWorkflowRuns()
    if (!runs) {
      lastFailureReason = 'automated_pull_workflow_runs_unavailable'
      continue
    }
    const expectedWfPath = normalizeWorkflowPath(rule.workflowPath)
    const matchingRuns = runs
      .filter(
        (run) =>
          run &&
          normalizeWorkflowPath(run.path) === expectedWfPath &&
          run.event === 'push' &&
          run.head_branch === pr.target &&
          typeof run.head_sha === 'string' &&
          run.head_sha.toLowerCase() === baseLc &&
          run.status === 'completed' &&
          run.conclusion === 'success' &&
          typeof run.id === 'number' &&
          Number.isSafeInteger(run.id) &&
          run.id > 0,
      )
      .sort((a, b) => {
        const ta = Date.parse(String(a.updated_at ?? a.created_at ?? ''))
        const tb = Date.parse(String(b.updated_at ?? b.created_at ?? ''))
        if (Number.isSafeInteger(ta) && Number.isSafeInteger(tb) && ta !== tb) return tb - ta
        return Number(b.id) - Number(a.id)
      })

    let verifiedRun: { id: number; runStartMs: number; runEndMs: number } | null = null
    for (const run of matchingRuns) {
      const runStartMs = Date.parse(String(run.run_started_at ?? run.created_at ?? ''))
      const runEndMs = Date.parse(String(run.updated_at ?? ''))
      if (!Number.isSafeInteger(runStartMs) || !Number.isSafeInteger(runEndMs)) continue
      if (pushProof.pushedAtMs < runStartMs - 60_000 || pushProof.pushedAtMs > runEndMs + 120_000) continue
      let jobsRes: any
      try {
        jobsRes = await get(`${root}/actions/runs/${run.id}/jobs?per_page=100`)
      } catch {
        continue
      }
      const jobs = Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : []
      if (!jobs.length) continue
      if (typeof jobsRes?.total_count === 'number' && jobsRes.total_count > jobs.length) continue
      const badJob = jobs.some((j: any) =>
        ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'].includes(
          String(j?.conclusion ?? '').toLowerCase(),
        ),
      )
      if (badJob) continue
      const successJobs = jobs.filter(
        (j: any) => String(j?.status ?? '') === 'completed' && String(j?.conclusion ?? '') === 'success',
      )
      if (!successJobs.length) continue
      const datedSuccessJobs = successJobs.filter(
        (j: any) =>
          Number.isSafeInteger(Date.parse(String(j?.started_at ?? ''))) &&
          Number.isSafeInteger(Date.parse(String(j?.completed_at ?? ''))),
      )
      if (
        datedSuccessJobs.length > 0 &&
        !datedSuccessJobs.some((j: any) => {
          const js = Date.parse(String(j.started_at))
          const je = Date.parse(String(j.completed_at))
          return pushProof!.pushedAtMs >= js - 60_000 && pushProof!.pushedAtMs <= je + 120_000
        })
      ) {
        continue
      }
      verifiedRun = { id: Number(run.id), runStartMs, runEndMs }
      break
    }

    if (!verifiedRun) {
      lastFailureReason = 'automated_pull_workflow_run_not_verified'
      continue
    }

    const commits = await readPrCommits()
    if (!commits || commits.length === 0 || commits.length >= 30) {
      lastFailureReason = 'automated_pull_commits_unavailable'
      continue
    }
    if (String(commits[commits.length - 1]?.sha ?? '').toLowerCase() !== headLc) {
      lastFailureReason = 'automated_pull_commit_head_mismatch'
      continue
    }
    let commitsOk = true
    for (let i = 0; i < commits.length; i++) {
      const c = commits[i]
      const parents: { sha?: string }[] = Array.isArray(c?.parents) ? c.parents : []
      if (parents.length !== 1) {
        lastFailureReason = 'automated_pull_non_linear_commit'
        commitsOk = false
        break
      }
      const expectedParent = i === 0 ? baseLc : String(commits[i - 1]?.sha ?? '').toLowerCase()
      if (String(parents[0]?.sha ?? '').toLowerCase() !== expectedParent) {
        lastFailureReason = 'automated_pull_commit_parent_mismatch'
        commitsOk = false
        break
      }
      const ghAuthorLogin = typeof c?.author?.login === 'string' ? c.author.login : null
      if (ghAuthorLogin && normalizeBotLogin(ghAuthorLogin) !== expectedActor) {
        lastFailureReason = 'automated_pull_commit_actor_mismatch'
        commitsOk = false
        break
      }
      const ghCommitterLogin = typeof c?.committer?.login === 'string' ? c.committer.login : null
      if (
        ghCommitterLogin &&
        normalizeBotLogin(ghCommitterLogin) !== expectedActor &&
        ghCommitterLogin.toLowerCase() !== 'web-flow'
      ) {
        lastFailureReason = 'automated_pull_commit_actor_mismatch'
        commitsOk = false
        break
      }
      const committerDate = String(c?.commit?.committer?.date ?? '')
      const committerMs = Date.parse(committerDate)
      if (!Number.isSafeInteger(committerMs)) {
        lastFailureReason = 'automated_pull_commit_timestamp_missing'
        commitsOk = false
        break
      }
      if (committerMs < verifiedRun.runStartMs - 120_000 || committerMs > verifiedRun.runEndMs + 120_000) {
        lastFailureReason = 'automated_pull_commit_outside_workflow_window'
        commitsOk = false
        break
      }
    }
    if (!commitsOk) continue

    return {
      matchedRule: rule.name,
      verified: {
        repo,
        number: pr.number,
        head: headLc,
        base: baseLc,
        target: pr.target,
        source: pr.source,
        ruleName: rule.name,
        workflowPath: rule.workflowPath,
        workflowRunId: verifiedRun.id,
        actorLogin: pushProof.actorLogin,
        pushSource: pushProof.pushSource,
        activityType: pushProof.activityType,
        pushedAt: pushProof.pushedAt,
        commitCount: commits.length,
      },
    }
  }

  return {
    matchedRule: scopedRules[0].name,
    verified: null,
    reason: lastFailureReason,
  }
}

export async function resolveAutomatedPullProvenanceMap(
  db: DatabaseSync | null,
  get: (path: string) => Promise<any>,
  root: string,
  repository: string,
  pulls: readonly PullSummary[],
  policy: Pick<RepoPolicy, 'branch' | 'excludePullLabels' | 'trustedAutomatedPullRules'>,
  slots: readonly EnrolledSlotDescriptor[],
  query?: AutomatedPullGraphQlQuery,
): Promise<Map<number, AutomatedPullProvenance>> {
  const out = new Map<number, AutomatedPullProvenance>()
  if (!policy.trustedAutomatedPullRules?.length || !pulls.length) return out
  for (const pr of pulls) {
    // Never let an automated workflow rule mask local worker/slot contamination.
    const localProv = collectPullImplementerProvenance(db, repository, pr, slots)
    if (localProv.hasWorkerRecord) continue
    const res = await verifyAutomatedPullProvenance(get, root, repository, pr, policy, { query })
    if (res.verified) out.set(pr.number, res.verified)
  }
  return out
}

// Gather ALL implementer/editor identities for a PR & its linked issues from SQLite
// (including RELEASED historical reservations, submitted PR reports, PR edit inspections, and candidates)
// so releasing a build claim before review can never enable self-approval or same-host rubber-stamping.
export function collectPullImplementerProvenance(
  db: DatabaseSync | null,
  repository: string,
  pr: Pick<PullSummary, 'number' | 'head' | 'author' | 'issues'> &
    Partial<Pick<PullSummary, 'base' | 'target'>>,
  slots: readonly EnrolledSlotDescriptor[],
  automatedProvenance?: AutomatedPullProvenance | null,
): PullImplementerProvenance {
  const repo = repository.toLowerCase()
  const identities = new Set<string>()
  const stems = new Set<string>()
  const hosts = new Set<string>()
  const devices = new Set<string>()
  let hasWorkerRecord = false

  const addIdentity = (raw: string | undefined | null, fromWorkerRecord = true) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (!trimmed) return
    identities.add(trimmed.toLowerCase())
    const stem = verdictSlotStem(trimmed)
    if (stem) stems.add(stem)
    if (!fromWorkerRecord) return
    hasWorkerRecord = true
    const host = verdictSlotHost(trimmed)
    if (host && host !== 'unknown') hosts.add(host)
    for (const s of slots) {
      if (s.slot.toLowerCase() === trimmed.toLowerCase() || verdictSlotStem(s.slot) === stem) {
        if (s.device) devices.add(s.device.toLowerCase())
      }
    }
  }

  // PR author login blocks any slot sharing that exact login/stem without fabricating worker provenance.
  if (pr.author) addIdentity(pr.author, false)

  if (db) {
    const issueSet = new Set(pr.issues ?? [])
    const hasTable = (name: string) =>
      Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))

    if (issueSet.size && hasTable('reservations')) {
      const rows = db
        .prepare('SELECT number, payload FROM reservations WHERE repo=?')
        .all(repo) as { number: number; payload: string }[]
      for (const row of rows) {
        if (!issueSet.has(Number(row.number))) continue
        try {
          const parsed = JSON.parse(String(row.payload)) as { owner?: string }
          if (parsed.owner) addIdentity(parsed.owner, true)
        } catch {
          // Ignore malformed legacy row.
        }
      }
    }

    if (hasTable('reports')) {
      const rows = db
        .prepare('SELECT payload FROM reports WHERE repo=?')
        .all(repo) as { payload: string }[]
      for (const row of rows) {
        try {
          const parsed = JSON.parse(String(row.payload)) as {
            number?: number
            issue?: number
            agent?: string
          }
          if (parsed.number === pr.number || (parsed.issue != null && issueSet.has(parsed.issue))) {
            if (parsed.agent) addIdentity(parsed.agent, true)
          }
        } catch {
          // Ignore malformed row.
        }
      }
    }

    if (hasTable('inspections')) {
      const rows = db
        .prepare('SELECT payload FROM inspections WHERE repo=? AND number=?')
        .all(repo, pr.number) as { payload: string }[]
      for (const row of rows) {
        try {
          const parsed = JSON.parse(String(row.payload)) as {
            mode?: string
            outcome?: string
            owner?: string
            newHead?: string
          }
          if (
            parsed.owner &&
            (parsed.mode === 'edit' ||
              parsed.mode === 'replace_from_main' ||
              (parsed.outcome === 'updated' &&
                (!parsed.newHead || parsed.newHead.toLowerCase() === pr.head.toLowerCase())))
          ) {
            addIdentity(parsed.owner, true)
          }
        } catch {
          // Ignore malformed row.
        }
      }
    }

    if (issueSet.size && hasTable('candidates')) {
      const rows = db
        .prepare('SELECT payload FROM candidates WHERE repo=?')
        .all(repo) as { payload: string }[]
      for (const row of rows) {
        try {
          const parsed = JSON.parse(String(row.payload)) as {
            claim?: { number?: number; owner?: string }
          }
          if (parsed.claim?.number != null && issueSet.has(parsed.claim.number) && parsed.claim.owner) {
            addIdentity(parsed.claim.owner, true)
          }
        } catch {
          // Ignore malformed row.
        }
      }
    }
  }

  // Transitive host <-> device closure across enrolled slots so a token-only implementer slot on a host
  // also excludes any different-stem slot sharing a physical device with a sibling slot on that host.
  if (hasWorkerRecord && (hosts.size > 0 || devices.size > 0)) {
    let changed = true
    while (changed) {
      changed = false
      for (const s of slots) {
        const sHost = verdictSlotHost(s.slot)
        const sDev = s.device?.trim().toLowerCase()
        const hostHit = Boolean(sHost && sHost !== 'unknown' && hosts.has(sHost))
        const devHit = Boolean(sDev && devices.has(sDev))
        if (hostHit && sDev && !devices.has(sDev)) {
          devices.add(sDev)
          changed = true
        }
        if (devHit && sHost && sHost !== 'unknown' && !hosts.has(sHost)) {
          hosts.add(sHost)
          changed = true
        }
      }
    }
  }

  const workerVerified = hasWorkerRecord && (hosts.size > 0 || devices.size > 0)
  // Local worker records ALWAYS take precedence; an opted-in automated workflow provenance can only
  // verify PRs with zero local worker/slot contamination and exact repo/number/head/base/target match.
  const automatedMatches = Boolean(
    !hasWorkerRecord &&
      automatedProvenance &&
      automatedProvenance.repo.toLowerCase() === repo &&
      automatedProvenance.number === pr.number &&
      automatedProvenance.head.toLowerCase() === pr.head.toLowerCase() &&
      (!pr.base || automatedProvenance.base.toLowerCase() === pr.base.toLowerCase()) &&
      (!pr.target || automatedProvenance.target === pr.target),
  )
  if (automatedMatches && automatedProvenance) {
    addIdentity(automatedProvenance.actorLogin, false)
    const normActor = normalizeBotLogin(automatedProvenance.actorLogin)
    if (normActor) addIdentity(normActor, false)
  }

  return {
    identities: [...identities].sort(),
    stems,
    hosts,
    devices,
    hasWorkerRecord,
    provenanceVerified: workerVerified || automatedMatches,
    ...(workerVerified
      ? { provenanceSource: 'worker' as const }
      : automatedMatches && automatedProvenance
        ? { provenanceSource: 'automated_workflow' as const, automatedProvenance }
        : {}),
  }
}

export function areDistinctHostsAndDevices(
  a: { slot: string; device?: string; host?: string },
  b: { slot: string; device?: string; host?: string },
): boolean {
  if (verdictSlotStem(a.slot) === verdictSlotStem(b.slot)) return false
  const hostA = (a.host ?? verdictSlotHost(a.slot)).trim().toLowerCase()
  const hostB = (b.host ?? verdictSlotHost(b.slot)).trim().toLowerCase()
  if (hostA && hostB && hostA === hostB) return false
  const devA = a.device?.trim().toLowerCase()
  const devB = b.device?.trim().toLowerCase()
  if (devA && devB && devA === devB) return false
  return true
}

export function isSlotIndependentOfPull(
  slot: EnrolledSlotDescriptor,
  provenance: PullImplementerProvenance,
): { independent: boolean; reason?: string } {
  // Fail closed when Bakery cannot trace which worker/host implemented or edited this PR:
  // never allow automatic independent_subagent approval on unknown-origin PRs.
  if (!provenance.provenanceVerified) {
    return { independent: false, reason: 'pull_implementer_provenance_unknown' }
  }
  const fullLc = slot.slot.trim().toLowerCase()
  const stemLc = verdictSlotStem(slot.slot)
  const hostLc = verdictSlotHost(slot.slot)
  const devLc = slot.device?.trim().toLowerCase()
  if (provenance.identities.includes(fullLc) || provenance.stems.has(stemLc)) {
    return { independent: false, reason: 'reviewer_matches_author_or_implementer_slot' }
  }
  if (devLc && provenance.devices.has(devLc)) {
    return { independent: false, reason: 'reviewer_shares_implementer_device' }
  }
  if (hostLc && hostLc !== 'unknown' && provenance.hosts.has(hostLc)) {
    return { independent: false, reason: 'reviewer_shares_implementer_host' }
  }
  return { independent: true }
}

export function listPullVerdicts(
  db: DatabaseSync,
  repository: string,
  options?: { number?: number; kind?: PullVerdictKind },
): StoredPullVerdict[] {
  const repo = repository.toLowerCase()
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pull_verdicts'").get(),
  )
  if (!hasTable) return []
  let rows: { id: number; payload: string }[]
  if (options?.number !== undefined && options?.kind !== undefined) {
    rows = db
      .prepare('SELECT id, payload FROM pull_verdicts WHERE repo=? AND number=? AND kind=? ORDER BY id ASC')
      .all(repo, options.number, options.kind) as { id: number; payload: string }[]
  } else if (options?.number !== undefined) {
    rows = db
      .prepare('SELECT id, payload FROM pull_verdicts WHERE repo=? AND number=? ORDER BY id ASC')
      .all(repo, options.number) as { id: number; payload: string }[]
  } else {
    rows = db
      .prepare('SELECT id, payload FROM pull_verdicts WHERE repo=? ORDER BY id ASC')
      .all(repo) as { id: number; payload: string }[]
  }
  const out: StoredPullVerdict[] = []
  for (const row of rows) {
    try {
      const parsed = JSON.parse(String(row.payload)) as StoredPullVerdict
      if (parsed && parsed.repo === repo && typeof parsed.slot === 'string') {
        out.push({ ...parsed, id: Number(row.id) })
      }
    } catch {
      // Ignore corrupted row fail-closed.
    }
  }
  return out
}

export type RecordPullVerdictResult = {
  recorded: true
  idempotent: boolean
  id: number
  repo: string
  number: number
  kind: PullVerdictKind
  verdict: PullVerdictDecision
  slot: string
  slotStem: string
  head: string
  base: string
  target: string
  recordedAt: number
  source: 'bakery_independent_review'
  githubLabelsModified: false
  verifiedFilesCount: number
  checksObservedCount: number
  provenanceSource?: 'worker' | 'automated_workflow'
  automatedRule?: string
  automatedWorkflowRunId?: number
}

// Validate and durably record an independent reviewer or designated repair-auditor verdict
// from an authenticated enrolled worker slot. Never applies or spoofs GitHub labels.
export function recordPullVerdict(input: {
  db: DatabaseSync
  repo: string
  authenticatedSlot: EnrolledSlotDescriptor
  allSlots: readonly EnrolledSlotDescriptor[]
  policy: Pick<
    RepoPolicy,
    | 'trainPolicy'
    | 'trainApprovalMode'
    | 'trainReviewerSlots'
    | 'repairAuditorSlots'
    | 'excludePullLabels'
    | 'consumerVerificationRules'
  >
  main: { branch: string; sha: string; state: string }
  pr: PullSummary
  args: PullVerdictInput
  automatedProvenance?: AutomatedPullProvenance | null
  automatedProvenanceReason?: string
  now?: number
  wakeFile?: string
}): RecordPullVerdictResult {
  const { db, authenticatedSlot, allSlots, policy, main, pr } = input
  const repo = input.repo.toLowerCase()
  const parsed = pullVerdictInputSchema.parse(input.args)
  const now = input.now ?? Date.now()
  const headLc = parsed.head.toLowerCase()
  const baseLc = parsed.base.toLowerCase()

  if (!policy.trainPolicy || policy.trainApprovalMode !== 'independent_subagent') {
    throw Error(
      'Repository has not opted into trainApprovalMode="independent_subagent" with trainPolicy=true. Configure per-repo policy first.',
    )
  }

  ensurePullVerdictsTable(db)

  // Check requestId replay/reuse strictly before any other state mutation.
  const existingRow = db
    .prepare('SELECT id, payload FROM pull_verdicts WHERE repo=? AND request_id=?')
    .get(repo, parsed.requestId) as { id: number; payload: string } | undefined
  if (existingRow) {
    const prior = JSON.parse(String(existingRow.payload)) as StoredPullVerdict
    const exactMatch =
      prior.slot.toLowerCase() === authenticatedSlot.slot.toLowerCase() &&
      prior.number === parsed.number &&
      prior.kind === parsed.kind &&
      prior.verdict === parsed.verdict &&
      prior.head.toLowerCase() === headLc &&
      prior.base.toLowerCase() === baseLc &&
      prior.target === parsed.target
    if (!exactMatch) {
      throw Error(
        'Spent pull_verdict requestId cannot be reused for a different slot, PR, revision, kind, or verdict.',
      )
    }
    return {
      recorded: true,
      idempotent: true,
      id: Number(existingRow.id),
      repo,
      number: prior.number,
      kind: prior.kind,
      verdict: prior.verdict,
      slot: prior.slot,
      slotStem: prior.slotStem,
      head: prior.head,
      base: prior.base,
      target: prior.target,
      recordedAt: prior.recordedAt,
      source: 'bakery_independent_review',
      githubLabelsModified: false,
      verifiedFilesCount: prior.verifiedFiles.length,
      checksObservedCount: prior.checksObserved.length,
      ...(prior.provenanceSource ? { provenanceSource: prior.provenanceSource } : {}),
      ...(prior.automatedRule ? { automatedRule: prior.automatedRule } : {}),
      ...(prior.automatedWorkflowRunId !== undefined
        ? { automatedWorkflowRunId: prior.automatedWorkflowRunId }
        : {}),
    }
  }

  // Enforce enrolled, non-revoked slot + exact role separation.
  if (authenticatedSlot.revoked) {
    throw Error('Revoked worker slot cannot record pull verdicts.')
  }
  if (parsed.kind === 'repair_audit') {
    if (!isSlotDesignatedRepairAuditor(authenticatedSlot, policy)) {
      throw Error(
        'Slot is not a designated independent repair auditor. Configure repairAuditorSlots or enroll an audit role; ordinary review slots cannot bypass repair audit.',
      )
    }
  } else {
    if (!isSlotEligibleReviewer(authenticatedSlot, policy)) {
      throw Error('Slot is not an eligible independent reviewer for this repository.')
    }
  }

  // Enforce live PR identity, exact head/base/target, and non-excluded/non-draft state.
  if (pr.number !== parsed.number) throw Error('Pull request number mismatch.')
  if (pr.head.toLowerCase() !== headLc)
    throw Error('PR head SHA changed. Re-verify on the current head before recording verdict.')
  if (pr.base.toLowerCase() !== baseLc)
    throw Error('PR base SHA changed. Re-verify on the current base before recording verdict.')
  if (pr.target !== parsed.target)
    throw Error('PR target branch changed. Re-verify on the current target before recording verdict.')
  if (isExcludedPull(pr.labels, policy)) {
    throw Error('Excluded pull request cannot receive a Bakery approval or repair audit verdict.')
  }

  // Enforce author / implementer / editor / host / device independence.
  const provenance = collectPullImplementerProvenance(db, repo, pr, allSlots, input.automatedProvenance)
  const ind = isSlotIndependentOfPull(authenticatedSlot, provenance)
  if (!ind.independent) {
    const detail =
      ind.reason === 'pull_implementer_provenance_unknown' && input.automatedProvenanceReason
        ? `${ind.reason}: ${input.automatedProvenanceReason}`
        : ind.reason
    throw Error(`Independent review/audit violated (${detail}); self-approval and same-host/device approval are blocked.`)
  }

  // Verify every listed file actually belongs to this live PR's diff (blocks fabricated/reused evidence).
  const liveFileSet = new Set((pr.files ?? []).map((f) => f.trim()))
  if (!liveFileSet.size) {
    throw Error('Live PR file list is empty or unavailable; refresh PR evidence before recording verdict.')
  }
  const missingFiles = parsed.verifiedFiles.filter((f) => !liveFileSet.has(f))
  if (missingFiles.length) {
    throw Error(
      `verifiedFiles contains paths not changed in PR #${pr.number} (${missingFiles.slice(0, 5).join(', ')}); cannot reuse or fabricate file evidence.`,
    )
  }

  const isRepairPr = isRepairPrLabels(pr.labels)
  const mainFailing = main.state === 'failed' || main.state === 'cancelled'
  const fastPassed = pr.train?.fast === 'passed' && !pr.train.previousFailure
  const fullCiPassed = fastPassed && pr.train?.scope === 'full'

  if (parsed.verdict === 'pass') {
    if (pr.draft) throw Error('Draft PR cannot receive a passing Bakery verdict.')
    if (pr.mergeable !== 'MERGEABLE')
      throw Error('PR must be MERGEABLE before recording a passing Bakery verdict.')
    if (pr.review?.toUpperCase() === 'CHANGES_REQUESTED')
      throw Error('PR has CHANGES_REQUESTED; cannot record a passing Bakery verdict.')

    if (parsed.kind === 'repair_audit') {
      if (!isRepairPr) throw Error('repair_audit applies only to pull requests carrying a repair label.')
      if (!mainFailing) throw Error('repair_audit applies only while the default branch CI is failing.')
      if (pr.target !== main.branch) throw Error(`Repair PR must target default branch ${main.branch}.`)
      if (pr.base.toLowerCase() !== main.sha.toLowerCase())
        throw Error('Repair PR base must match the current failing default branch SHA.')
      if (!parsed.failingSha || parsed.failingSha.toLowerCase() !== main.sha.toLowerCase())
        throw Error('repair_audit pass must explicitly attest failingSha matching the current failing default branch SHA.')
      if (parsed.rootCauseVerified !== true || parsed.scopeBounded !== true || parsed.fullCiVerified !== true) {
        throw Error('repair_audit pass requires rootCauseVerified=true, scopeBounded=true, and fullCiVerified=true.')
      }
      if (!fullCiPassed) {
        throw Error(
          `Repair PR #${pr.number} requires verified full CI on exact head ${pr.head.slice(0, 7)} before repair_audit pass.`,
        )
      }
    } else if (mainFailing && isRepairPr) {
      if (pr.target !== main.branch) throw Error(`Repair PR must target default branch ${main.branch}.`)
      if (pr.base.toLowerCase() !== main.sha.toLowerCase())
        throw Error('Repair PR base must match the current failing default branch SHA.')
      if (!fullCiPassed) {
        throw Error(
          `Repair PR #${pr.number} requires verified full CI on exact head ${pr.head.slice(0, 7)} before independent approval pass.`,
        )
      }
    } else if (!fastPassed) {
      throw Error(`PR #${pr.number} checks have not passed on exact head ${pr.head.slice(0, 7)}.`)
    }

    if (parsed.kind === 'approve' && policy.consumerVerificationRules?.length) {
      const consumerReq = requiredConsumersFor(pr.files, policy.consumerVerificationRules, 'review')
      if (consumerReq.consumers.length) {
        const attested = new Set((parsed.verifiedConsumers ?? []).map((c) => c.toLowerCase()))
        const missing = consumerReq.consumers.filter((c) => !attested.has(c.toLowerCase()))
        if (missing.length) {
          throw Error(
            `Missing required consumer verification(s) for PR #${pr.number} review approval: ${missing.join(', ')}. Attest verifiedConsumers after confirming required downstream consumer checks.`,
          )
        }
      }
      if (consumerReq.requiredTests.length) {
        const missingTests = missingRequiredTestCitations(
          [parsed.summary, ...parsed.checksObserved],
          consumerReq.requiredTests,
        )
        if (missingTests.length) {
          throw Error(
            `Missing required consumer test evidence for PR #${pr.number} review approval: ${missingTests.join(', ')}. Cite each required consumer test path in summary or checksObserved.`,
          )
        }
      }
    }
  } else if (parsed.kind === 'repair_audit' && !isRepairPr) {
    throw Error('repair_audit applies only to pull requests carrying a repair label.')
  }

  // Enforce dual-control separation and atomic requestId idempotency inside BEGIN IMMEDIATE so concurrent
  // identical retries return idempotently and concurrent same-host approve + repair_audit serialize cleanly.
  const callerStem = verdictSlotStem(authenticatedSlot.slot)
  const headPushedMs = pr.headPushedAt ? Date.parse(pr.headPushedAt) : NaN
  const headCommittedMs = pr.headAt ? Date.parse(pr.headAt) : NaN
  if (Number.isSafeInteger(headPushedMs) && headPushedMs - now > 60_000) {
    throw Error('PR head push timestamp is ahead of coordinator clock; synchronize clocks before recording verdict.')
  }
  if (Number.isSafeInteger(headCommittedMs) && headCommittedMs - now > 60_000) {
    throw Error('PR head commit timestamp is ahead of coordinator clock; synchronize clocks before recording verdict.')
  }
  let record: StoredPullVerdict | null = null
  let idempotentPrior: StoredPullVerdict | null = null
  db.exec('BEGIN IMMEDIATE')
  try {
    const insideExisting = db
      .prepare('SELECT id, payload FROM pull_verdicts WHERE repo=? AND request_id=?')
      .get(repo, parsed.requestId) as { id: number; payload: string } | undefined
    if (insideExisting) {
      const prior = JSON.parse(String(insideExisting.payload)) as StoredPullVerdict
      const exactMatch =
        prior.slot.toLowerCase() === authenticatedSlot.slot.toLowerCase() &&
        prior.number === parsed.number &&
        prior.kind === parsed.kind &&
        prior.verdict === parsed.verdict &&
        prior.head.toLowerCase() === headLc &&
        prior.base.toLowerCase() === baseLc &&
        prior.target === parsed.target
      if (!exactMatch) {
        throw Error(
          'Spent pull_verdict requestId cannot be reused for a different slot, PR, revision, kind, or verdict.',
        )
      }
      idempotentPrior = { ...prior, id: Number(insideExisting.id) }
      db.exec('COMMIT')
    } else {
      if (parsed.verdict === 'pass' && isRepairPr) {
        const otherKind: PullVerdictKind = parsed.kind === 'approve' ? 'repair_audit' : 'approve'
        const otherRows = listPullVerdicts(db, repo, { number: parsed.number, kind: otherKind }).filter(
          (r) =>
            r.head.toLowerCase() === headLc &&
            r.base.toLowerCase() === baseLc &&
            r.target === parsed.target,
        )
        const latestOther = otherRows[otherRows.length - 1]
        if (
          latestOther &&
          latestOther.verdict === 'pass' &&
          !areDistinctHostsAndDevices(
            { slot: authenticatedSlot.slot, device: authenticatedSlot.device },
            { slot: latestOther.slot, device: latestOther.slotDevice, host: latestOther.slotHost },
          )
        ) {
          throw Error(
            `Dual-control violation: ${otherKind} pass on PR #${parsed.number} (${headLc.slice(0, 7)}) was recorded by ${latestOther.slotStem} on host ${latestOther.slotHost}. Use a distinct host and device for ${parsed.kind} (same-host slot rotation is blocked).`,
          )
        }
      }
      // Guarantee strictly monotonic recordedAt per (repo, number, kind) and strictly after same-second GitHub timestamps.
      const latestSame = db
        .prepare('SELECT MAX(recorded_at) AS maxAt FROM pull_verdicts WHERE repo=? AND number=? AND kind=?')
        .get(repo, parsed.number, parsed.kind) as { maxAt: number | null } | undefined
      const minAfterHead = Math.max(
        Number.isSafeInteger(headPushedMs) ? headPushedMs + 1 : 0,
        Number.isSafeInteger(headCommittedMs) ? headCommittedMs + 1 : 0,
      )
      const monotonicAt = Math.max(now, Number(latestSame?.maxAt ?? 0) + 1, minAfterHead)
      record = {
        id: 0,
        repo,
        number: parsed.number,
        kind: parsed.kind,
        requestId: parsed.requestId,
        slot: authenticatedSlot.slot,
        slotStem: callerStem,
        slotHost: verdictSlotHost(authenticatedSlot.slot),
        ...(authenticatedSlot.device ? { slotDevice: authenticatedSlot.device } : {}),
        head: headLc,
        base: baseLc,
        target: parsed.target,
        verdict: parsed.verdict,
        recordedAt: monotonicAt,
        summary: parsed.summary.trim(),
        verifiedFiles: [...new Set(parsed.verifiedFiles)],
        checksObserved: [...new Set(parsed.checksObserved)],
        ...(parsed.verifiedConsumers?.length
          ? { verifiedConsumers: [...new Set(parsed.verifiedConsumers.map((c) => c.trim()).filter(Boolean))] }
          : {}),
        ...(parsed.failingSha ? { failingSha: parsed.failingSha.toLowerCase() } : {}),
        ...(parsed.rootCauseVerified !== undefined ? { rootCauseVerified: parsed.rootCauseVerified } : {}),
        ...(parsed.scopeBounded !== undefined ? { scopeBounded: parsed.scopeBounded } : {}),
        ...(parsed.fullCiVerified !== undefined ? { fullCiVerified: parsed.fullCiVerified } : {}),
        ...(provenance.provenanceSource ? { provenanceSource: provenance.provenanceSource } : {}),
        ...(provenance.automatedProvenance
          ? {
              automatedRule: provenance.automatedProvenance.ruleName,
              automatedWorkflowRunId: provenance.automatedProvenance.workflowRunId,
            }
          : {}),
      }
      const inserted = db
        .prepare(
          `INSERT INTO pull_verdicts(repo, number, kind, request_id, slot, head, base, target, verdict, recorded_at, payload)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          repo,
          record.number,
          record.kind,
          record.requestId,
          record.slot,
          record.head,
          record.base,
          record.target,
          record.verdict,
          record.recordedAt,
          JSON.stringify(record),
        )
      record.id = Number(inserted.lastInsertRowid)
      db.prepare('UPDATE pull_verdicts SET payload=? WHERE id=?').run(JSON.stringify(record), record.id)
      db.exec('COMMIT')
    }
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback error.
    }
    throw error
  }

  if (idempotentPrior) {
    return {
      recorded: true,
      idempotent: true,
      id: idempotentPrior.id,
      repo,
      number: idempotentPrior.number,
      kind: idempotentPrior.kind,
      verdict: idempotentPrior.verdict,
      slot: idempotentPrior.slot,
      slotStem: idempotentPrior.slotStem,
      head: idempotentPrior.head,
      base: idempotentPrior.base,
      target: idempotentPrior.target,
      recordedAt: idempotentPrior.recordedAt,
      source: 'bakery_independent_review',
      githubLabelsModified: false,
      verifiedFilesCount: idempotentPrior.verifiedFiles.length,
      checksObservedCount: idempotentPrior.checksObserved.length,
      ...(idempotentPrior.provenanceSource ? { provenanceSource: idempotentPrior.provenanceSource } : {}),
      ...(idempotentPrior.automatedRule ? { automatedRule: idempotentPrior.automatedRule } : {}),
      ...(idempotentPrior.automatedWorkflowRunId !== undefined
        ? { automatedWorkflowRunId: idempotentPrior.automatedWorkflowRunId }
        : {}),
    }
  }
  const saved = record!

  if (saved.verdict === 'pass') {
    try {
      recordObservedAuthorityEvents(
        db,
        repo,
        {
          approvals:
            saved.kind === 'approve'
              ? [{ number: saved.number, head: saved.head, actor: saved.slotStem }]
              : [],
          repairAudits:
            saved.kind === 'repair_audit'
              ? [{ number: saved.number, head: saved.head, actor: saved.slotStem }]
              : [],
        },
        { now: saved.recordedAt, wakeFile: input.wakeFile },
      )
    } catch {
      // Best-effort authority wake event.
    }
  }

  return {
    recorded: true,
    idempotent: false,
    id: saved.id,
    repo,
    number: saved.number,
    kind: saved.kind,
    verdict: saved.verdict,
    slot: saved.slot,
    slotStem: saved.slotStem,
    head: saved.head,
    base: saved.base,
    target: saved.target,
    recordedAt: saved.recordedAt,
    source: 'bakery_independent_review',
    githubLabelsModified: false,
    verifiedFilesCount: saved.verifiedFiles.length,
    checksObservedCount: saved.checksObserved.length,
    ...(saved.provenanceSource ? { provenanceSource: saved.provenanceSource } : {}),
    ...(saved.automatedRule ? { automatedRule: saved.automatedRule } : {}),
    ...(saved.automatedWorkflowRunId !== undefined
      ? { automatedWorkflowRunId: saved.automatedWorkflowRunId }
      : {}),
  }
}

// Re-verify stored Bakery independent reviewer & repair-auditor verdicts against LIVE GitHub PR state,
// active non-revoked slot registry, current policy allowlists, and full implementer provenance.
// Any PR head/base/target change, slot revocation, policy change, or later push automatically invalidates old verdicts.
// Verify whether `toBase` was reached strictly from `fromBase` through an unbroken chain of
// Bakery-landed official trains whose recorded touchedFiles are completely disjoint from `prFiles`.
// Strictly fail-closed: any external commit, missing file list, or overlapping file returns false.
export function isDisjointLandedTrainChain(
  db: DatabaseSync,
  repo: string,
  fromBase: string,
  toBase: string,
  prFiles: readonly string[] | undefined,
): boolean {
  const start = fromBase.trim().toLowerCase()
  const target = toBase.trim().toLowerCase()
  if (!start || !target || start === target) return false
  if (!prFiles?.length) return false
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='train_runs'").get(),
  )
  if (!hasTable) return false
  const rows = db
    .prepare("SELECT payload FROM train_runs WHERE repo=? AND state='landed' ORDER BY id DESC LIMIT 64")
    .all(repo.toLowerCase()) as { payload: string }[]
  const byMergeSha = new Map<string, { baseSha: string; touchedFiles: string[] }>()
  for (const row of rows) {
    try {
      const run = JSON.parse(String(row.payload)) as {
        baseSha?: string
        mergeSha?: string
        touchedFiles?: string[]
        repair?: boolean
      }
      if (run.repair) continue
      if (!run.baseSha || !run.mergeSha || !Array.isArray(run.touchedFiles) || !run.touchedFiles.length) continue
      byMergeSha.set(run.mergeSha.toLowerCase(), {
        baseSha: run.baseSha.toLowerCase(),
        touchedFiles: run.touchedFiles.map((f) => f.trim().toLowerCase()).filter(Boolean),
      })
    } catch {
      // Ignore malformed row.
    }
  }
  const prFileSet = new Set(prFiles.map((f) => f.trim().toLowerCase()).filter(Boolean))
  if (!prFileSet.size) return false
  let cur = target
  const visited = new Set<string>()
  for (let depth = 0; depth < 32; depth++) {
    if (cur === start) return true
    if (visited.has(cur)) return false
    visited.add(cur)
    const link = byMergeSha.get(cur)
    if (!link) return false
    for (const f of link.touchedFiles) {
      if (prFileSet.has(f)) return false
    }
    cur = link.baseSha
  }
  return false
}

export function evaluateBakeryPullAuthority(
  db: DatabaseSync | null,
  repository: string,
  pulls: readonly PullSummary[],
  policy: Pick<
    RepoPolicy,
    | 'trainApprovalMode'
    | 'trainReviewerSlots'
    | 'repairAuditorSlots'
    | 'excludePullLabels'
    | 'consumerVerificationRules'
  >,
  slots: readonly EnrolledSlotDescriptor[],
  automatedProvenanceByPr?: ReadonlyMap<number, AutomatedPullProvenance>,
): { approvals: Approval[]; repairAudits: RepairAudit[] } {
  if (!db || policy.trainApprovalMode !== 'independent_subagent') {
    return { approvals: [], repairAudits: [] }
  }
  const repo = repository.toLowerCase()
  const slotByFull = new Map(slots.map((s) => [s.slot.toLowerCase(), s]))
  const approvals: Approval[] = []
  const repairAudits: RepairAudit[] = []

  for (const pr of pulls) {
    if (!pr.head || !pr.base || !pr.target || pr.draft || isExcludedPull(pr.labels, policy)) continue
    const rows = listPullVerdicts(db, repo, { number: pr.number })
    if (!rows.length) continue
    const provenance = collectPullImplementerProvenance(
      db,
      repo,
      pr,
      slots,
      automatedProvenanceByPr?.get(pr.number),
    )
    const headPushedMs = pr.headPushedAt ? Date.parse(pr.headPushedAt) : NaN
    const headCommittedMs = pr.headAt ? Date.parse(pr.headAt) : NaN
    const isRepairPr = isRepairPrLabels(pr.labels)

    for (const row of rows) {
      // Exact head + target binding (any change invalidates immediately).
      // Base requires exact match for repair_audit and automated workflow PRs; ordinary worker-implemented
      // `approve` (and matching `reject`) may carry across an unbroken chain of Bakery-landed disjoint
      // official trains with zero file overlap.
      if (row.head.toLowerCase() !== pr.head.toLowerCase() || row.target !== pr.target) {
        continue
      }
      const exactBase = row.base.toLowerCase() === pr.base.toLowerCase()
      const carriedAcrossDisjointTrain =
        !exactBase &&
        row.kind === 'approve' &&
        !isRepairPr &&
        provenance.provenanceSource !== 'automated_workflow' &&
        isDisjointLandedTrainChain(db, repo, row.base, pr.base, pr.files)
      // Always preserve authentic `reject` (`withdraw`) events on the exact (head, target) even after base moves.
      if (!exactBase && !carriedAcrossDisjointTrain && row.verdict !== 'reject') {
        continue
      }
      // Reject any verdict recorded at or before the current head commit/push timestamp.
      if (Number.isSafeInteger(headPushedMs) && row.recordedAt <= headPushedMs) continue
      if (Number.isSafeInteger(headCommittedMs) && row.recordedAt <= headCommittedMs) continue

      const liveSlot = slotByFull.get(row.slot.toLowerCase())
      // Always preserve authentic `reject` (`withdraw`) events even if the rejecting slot is later
      // revoked/decommissioned, so slot rotation can NEVER silently resurrect an earlier revoked `pass`!
      if (row.verdict === 'reject') {
        if (row.kind === 'approve') {
          approvals.push({
            number: pr.number,
            head: pr.head,
            base: pr.base,
            target: pr.target,
            at: row.recordedAt,
            actor: liveSlot?.slot ?? row.slot,
            actorHost: liveSlot ? verdictSlotHost(liveSlot.slot) : row.slotHost,
            ...((liveSlot?.device ?? row.slotDevice) ? { actorDevice: liveSlot?.device ?? row.slotDevice } : {}),
            authorized: false,
            action: 'withdraw',
            source: 'bakery_independent_review',
          })
        } else if (row.kind === 'repair_audit' && isRepairPr) {
          repairAudits.push({
            number: pr.number,
            head: pr.head,
            base: pr.base,
            target: pr.target,
            at: row.recordedAt,
            actor: liveSlot?.slot ?? row.slot,
            actorHost: liveSlot ? verdictSlotHost(liveSlot.slot) : row.slotHost,
            ...((liveSlot?.device ?? row.slotDevice) ? { actorDevice: liveSlot?.device ?? row.slotDevice } : {}),
            authorized: false,
            action: 'withdraw',
            source: 'bakery_independent_review',
          })
        }
        continue
      }

      if (!liveSlot || liveSlot.revoked) continue

      const ind = isSlotIndependentOfPull(liveSlot, provenance)
      if (!ind.independent) continue

      // Re-verify files still intersect live PR files when live PR files are present.
      if (pr.files?.length) {
        const liveFiles = new Set(pr.files)
        if (!row.verifiedFiles.length || !row.verifiedFiles.every((f) => liveFiles.has(f))) continue
      }
      if (!isSubstantiveVerdictSummary(row.summary) || !row.checksObserved.length) continue

      if (row.kind === 'approve') {
        let consumerOk = true
        if (policy.consumerVerificationRules?.length) {
          const consumerReq = requiredConsumersFor(pr.files, policy.consumerVerificationRules, 'review')
          if (consumerReq.consumers.length) {
            const attested = new Set((row.verifiedConsumers ?? []).map((c) => c.toLowerCase()))
            if (!consumerReq.consumers.every((c) => attested.has(c.toLowerCase()))) consumerOk = false
          }
          if (
            consumerOk &&
            consumerReq.requiredTests.length &&
            missingRequiredTestCitations([row.summary, ...row.checksObserved], consumerReq.requiredTests).length
          ) {
            consumerOk = false
          }
        }
        if (!consumerOk) continue
        const eligible = isSlotEligibleReviewer(liveSlot, policy)
        approvals.push({
          number: pr.number,
          head: pr.head,
          base: pr.base,
          target: pr.target,
          at: row.recordedAt,
          actor: liveSlot.slot,
          actorHost: verdictSlotHost(liveSlot.slot),
          ...(liveSlot.device ? { actorDevice: liveSlot.device } : {}),
          authorized: eligible,
          action: 'approve',
          source: 'bakery_independent_review',
        })
      } else if (row.kind === 'repair_audit') {
        if (!isRepairPr) continue
        const eligible =
          isSlotDesignatedRepairAuditor(liveSlot, policy) &&
          row.rootCauseVerified === true &&
          row.scopeBounded === true &&
          row.fullCiVerified === true &&
          row.failingSha?.toLowerCase() === pr.base.toLowerCase()
        repairAudits.push({
          number: pr.number,
          head: pr.head,
          base: pr.base,
          target: pr.target,
          at: row.recordedAt,
          actor: liveSlot.slot,
          actorHost: verdictSlotHost(liveSlot.slot),
          ...(liveSlot.device ? { actorDevice: liveSlot.device } : {}),
          authorized: eligible,
          action: 'designate',
          source: 'bakery_independent_review',
        })
      }
    }
  }

  return { approvals, repairAudits }
}

// Unified train authority reader used identically across preflight, train preview, next/board, and final stepTrain writer.
export async function readEffectiveTrainAuthority(
  db: DatabaseSync | null,
  get: (path: string) => Promise<any>,
  root: string,
  repository: string,
  pulls: readonly PullSummary[],
  policy: Pick<
    RepoPolicy,
    | 'branch'
    | 'trainApprovalMode'
    | 'trainAuthorizedActors'
    | 'repairAuditors'
    | 'trainReviewerSlots'
    | 'repairAuditorSlots'
    | 'excludePullLabels'
    | 'consumerVerificationRules'
    | 'trustedAutomatedPullRules'
  >,
  slots: readonly EnrolledSlotDescriptor[],
  options?: { query?: AutomatedPullGraphQlQuery },
): Promise<TrainAuthorityResult> {
  const githubAuth = await readTrainAuthority(get, root, pulls, policy)
  if (policy.trainApprovalMode !== 'independent_subagent' || !db) {
    return githubAuth
  }
  // Only verify automated workflow provenance for PRs that actually have recorded Bakery verdicts
  // and match an opted-in per-repo rule without local worker contamination.
  const pullsWithVerdicts = policy.trustedAutomatedPullRules?.length
    ? pulls.filter((pr) => listPullVerdicts(db, repository.toLowerCase(), { number: pr.number }).length > 0)
    : []
  const automatedProvenanceByPr = pullsWithVerdicts.length
    ? await resolveAutomatedPullProvenanceMap(
        db,
        get,
        root,
        repository,
        pullsWithVerdicts,
        policy,
        slots,
        options?.query,
      )
    : undefined
  const bakeryAuth = evaluateBakeryPullAuthority(
    db,
    repository,
    pulls,
    policy,
    slots,
    automatedProvenanceByPr,
  )
  return {
    approvals: [...githubAuth.approvals, ...bakeryAuth.approvals],
    repairAudits: [...githubAuth.repairAudits, ...bakeryAuth.repairAudits],
    unverifiableActors: githubAuth.unverifiableActors,
    truncatedPulls: githubAuth.truncatedPulls,
  }
}

export type IndependentSlotAuthoritySummary = {
  reviewerSlots: string[]
  repairAuditorSlots: string[]
  designatedRepairAuditorsConfigured: boolean
  hasEligibleReviewerSlot: boolean
  hasEligibleRepairAuditorSlot: boolean
  hasDistinctReviewerAndAuditorPair: boolean
  blockedImplementerHosts: string[]
  unknownProvenanceRepairPulls: number[]
}

// Strictly read-only query over fleet_slots (plus optional config workers) without creating tables or mutating SQLite.
export function readEnrolledSlotsReadOnly(
  db: DatabaseSync | null,
  repository: string,
  config?: { workers?: Record<string, readonly string[]>; devices?: Record<string, string> },
): EnrolledSlotDescriptor[] {
  const repo = repository.toLowerCase()
  const out: EnrolledSlotDescriptor[] = []
  const seen = new Set<string>()
  if (db) {
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fleet_slots'").get(),
    )
    if (hasTable) {
      const rows = db
        .prepare('SELECT slot, payload, revoked FROM fleet_slots WHERE repo=? ORDER BY rowid')
        .all(repo) as { slot: string; payload: string; revoked: number }[]
      for (const row of rows) {
        try {
          const parsed = JSON.parse(String(row.payload)) as { roles?: unknown; device?: unknown }
          const roles = Array.isArray(parsed.roles)
            ? parsed.roles.filter((r): r is string => typeof r === 'string')
            : []
          const slot = String(row.slot)
          seen.add(slot.toLowerCase())
          out.push({
            slot,
            roles,
            ...(typeof parsed.device === 'string' && parsed.device.trim() ? { device: parsed.device.trim() } : {}),
            revoked: Boolean(row.revoked),
          })
        } catch {
          // Ignore malformed row fail-closed.
        }
      }
    }
  }
  for (const [slot, roles] of Object.entries(config?.workers ?? {})) {
    if (seen.has(slot.toLowerCase())) continue
    const device = config?.devices?.[slot]
    out.push({
      slot,
      roles: [...roles],
      ...(device ? { device } : {}),
      revoked: false,
    })
  }
  return out
}

// Compute read-only slot eligibility for `trainApprovalMode: "independent_subagent"` across preflight, next, and train.
export function summarizeIndependentSlotAuthority(
  db: DatabaseSync | null,
  repository: string,
  policy: Pick<RepoPolicy, 'trainReviewerSlots' | 'repairAuditorSlots'>,
  slots: readonly EnrolledSlotDescriptor[],
  openRepairPulls: readonly Pick<PullSummary, 'number' | 'head' | 'author' | 'issues'>[] = [],
): IndependentSlotAuthoritySummary {
  const activeSlots = slots.filter((s) => !s.revoked)
  const designatedRepairAuditorsConfigured = Boolean(
    (policy.repairAuditorSlots?.length ?? 0) > 0 || activeSlots.some((s) => s.roles.includes('audit')),
  )
  const provenances = openRepairPulls.map((pr) => ({
    number: pr.number,
    prov: collectPullImplementerProvenance(db, repository, pr, slots),
  }))
  const blockedHosts = new Set<string>()
  const unknownProvenanceRepairPulls: number[] = []
  for (const { number, prov } of provenances) {
    if (!prov.provenanceVerified) unknownProvenanceRepairPulls.push(number)
    for (const h of prov.hosts) blockedHosts.add(h)
  }
  const independentOfAllOpenRepairs = (slot: EnrolledSlotDescriptor) =>
    provenances.every(({ prov }) => isSlotIndependentOfPull(slot, prov).independent)

  const eligibleReviewers = activeSlots.filter(
    (s) => isSlotEligibleReviewer(s, policy) && independentOfAllOpenRepairs(s),
  )
  const eligibleAuditors = activeSlots.filter(
    (s) => isSlotDesignatedRepairAuditor(s, policy) && independentOfAllOpenRepairs(s),
  )

  const hasDistinctReviewerAndAuditorPair = eligibleReviewers.some((rev) =>
    eligibleAuditors.some((aud) => areDistinctHostsAndDevices(rev, aud)),
  )

  return {
    reviewerSlots: eligibleReviewers.map((s) => verdictSlotStem(s.slot)),
    repairAuditorSlots: eligibleAuditors.map((s) => verdictSlotStem(s.slot)),
    designatedRepairAuditorsConfigured,
    hasEligibleReviewerSlot: eligibleReviewers.length > 0 && unknownProvenanceRepairPulls.length === 0,
    hasEligibleRepairAuditorSlot: eligibleAuditors.length > 0 && unknownProvenanceRepairPulls.length === 0,
    hasDistinctReviewerAndAuditorPair:
      hasDistinctReviewerAndAuditorPair && unknownProvenanceRepairPulls.length === 0,
    blockedImplementerHosts: [...blockedHosts].sort(),
    unknownProvenanceRepairPulls,
  }
}
