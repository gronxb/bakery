import { execFile } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { PullSummary } from './delivery.ts'
import type { TrainPullWriter } from './installation.ts'
import { isExcludedPull, isSafePolicyRegex, type RepoPolicy } from './repoPolicy.ts'
import { recordObservedAuthorityEvents, recordWakeEvent } from './telemetry.ts'
import {
  approval,
  planTrains,
  readTrainAuthority,
  repairAudit,
  sameDualControlHostOrDevice,
  type AuthoritySource,
  type TrainAuthorityResult,
} from './train.ts'

const execFileAsync = promisify(execFile)

export type LocalGhRunner = (
  args: readonly string[],
  input?: string,
) => Promise<{ stdout: string; stderr: string }>

const defaultGhRunner: LocalGhRunner = async (args, input) => {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'gh',
      [...args],
      { encoding: 'utf8', timeout: 25_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }))
        else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
    if (input !== undefined && child.stdin) {
      child.stdin.end(input)
    }
  })
}

export type LocalGhWriterReport = {
  verified: boolean
  repo: string
  login?: string
  expectedAccount?: string
  accountMatches: boolean
  hasPushPermission: boolean
  allowedMergeMethods: ('merge' | 'squash' | 'rebase')[]
  capabilities: { trainExecution: boolean }
  missingPermissions: string[]
  error?: string
}

const repoSlugStrictRe = /^[a-z0-9][a-z0-9._-]*\/(?![.]{1,2}$)[a-z0-9._-]+$/i

// Strictly read-only inspection of the coordinator's existing local authenticated `gh` account.
// Never switches accounts, never reads/exposes tokens, and fails closed on missing permissions or account mismatch.
export async function inspectLocalGhTrainWriter(
  repository: string,
  options?: { expectedAccount?: string; runGh?: LocalGhRunner },
): Promise<LocalGhWriterReport> {
  const repo = repository.trim().toLowerCase()
  const expectedAccount = options?.expectedAccount?.trim() || undefined
  if (!repoSlugStrictRe.test(repo) || repo.includes('..')) {
    return {
      verified: false,
      repo,
      ...(expectedAccount ? { expectedAccount } : {}),
      accountMatches: false,
      hasPushPermission: false,
      allowedMergeMethods: [],
      capabilities: { trainExecution: false },
      missingPermissions: ['invalid_repository_slug'],
      error: 'invalid_repository_slug',
    }
  }
  const runGh = options?.runGh ?? defaultGhRunner
  try {
    const [userRes, repoRes] = await Promise.all([
      runGh(['api', 'user']),
      runGh(['api', `repos/${repo}`]),
    ])
    const userData = JSON.parse(userRes.stdout) as { login?: unknown }
    const repoData = JSON.parse(repoRes.stdout) as {
      full_name?: unknown
      permissions?: { push?: unknown; maintain?: unknown; admin?: unknown }
      allow_merge_commit?: unknown
      allow_squash_merge?: unknown
      allow_rebase_merge?: unknown
    }
    const login = typeof userData.login === 'string' && userData.login.trim() ? userData.login.trim() : undefined
    if (!login) {
      return {
        verified: false,
        repo,
        ...(expectedAccount ? { expectedAccount } : {}),
        accountMatches: false,
        hasPushPermission: false,
        allowedMergeMethods: [],
        capabilities: { trainExecution: false },
        missingPermissions: ['local_gh_unauthenticated'],
        error: 'local_gh_unauthenticated',
      }
    }
    const fullName = typeof repoData.full_name === 'string' ? repoData.full_name.trim().toLowerCase() : ''
    if (fullName && fullName !== repo) {
      return {
        verified: false,
        repo,
        login,
        ...(expectedAccount ? { expectedAccount } : {}),
        accountMatches: false,
        hasPushPermission: false,
        allowedMergeMethods: [],
        capabilities: { trainExecution: false },
        missingPermissions: ['local_gh_repo_mismatch'],
        error: 'local_gh_repo_mismatch',
      }
    }
    const accountMatches = !expectedAccount || login.toLowerCase() === expectedAccount.toLowerCase()
    const perms = repoData.permissions ?? {}
    const hasPushPermission = Boolean(perms.push === true || perms.maintain === true || perms.admin === true)
    const allowedMergeMethods: ('merge' | 'squash' | 'rebase')[] = []
    if (repoData.allow_merge_commit === true) allowedMergeMethods.push('merge')
    if (repoData.allow_squash_merge === true) allowedMergeMethods.push('squash')
    if (repoData.allow_rebase_merge === true) allowedMergeMethods.push('rebase')
    const missingPermissions: string[] = []
    if (!accountMatches) missingPermissions.push('local_gh_account_mismatch')
    if (!hasPushPermission) missingPermissions.push('repo_push_and_pr_write_required')
    const trainExecution = accountMatches && hasPushPermission
    return {
      verified: true,
      repo,
      login,
      ...(expectedAccount ? { expectedAccount } : {}),
      accountMatches,
      hasPushPermission,
      allowedMergeMethods,
      capabilities: { trainExecution },
      missingPermissions,
    }
  } catch {
    return {
      verified: false,
      repo,
      ...(expectedAccount ? { expectedAccount } : {}),
      accountMatches: false,
      hasPushPermission: false,
      allowedMergeMethods: [],
      capabilities: { trainExecution: false },
      missingPermissions: ['local_gh_unavailable_or_unauthenticated'],
      error: 'local_gh_unavailable_or_unauthenticated',
    }
  }
}

// Opt-in single-repository official train PR writer using the coordinator's existing local authenticated `gh` account.
// Never switches accounts implicitly, never handles raw tokens, never pushes directly to default branch,
// and strictly pins exact head SHA + configured merge method through GitHub rulesets.
export function localGhTrainWriter(
  repository: string,
  options?: { expectedAccount?: string; runGh?: LocalGhRunner },
): TrainPullWriter {
  const repo = repository.trim().toLowerCase()
  if (!repoSlugStrictRe.test(repo) || repo.includes('..')) throw Error('Invalid repository slug for local_gh train writer.')
  const expectedAccount = options?.expectedAccount?.trim() || undefined
  const runGh = options?.runGh ?? defaultGhRunner

  async function assertAccountAndPerms() {
    const check = await inspectLocalGhTrainWriter(repo, { expectedAccount, runGh })
    if (!check.verified) throw Error('Local gh train writer is unavailable or unauthenticated; refusing implicit account switch.')
    if (!check.accountMatches)
      throw Error(
        `Local gh authenticated account (${check.login ?? 'unknown'}) does not match pinned trainWriterAccount (${expectedAccount}); refusing implicit account switch.`,
      )
    if (!check.hasPushPermission)
      throw Error(`Local gh account (${check.login ?? 'unknown'}) lacks repository push/PR write permission on ${repo}.`)
    return check
  }

  async function mutate(method: 'POST' | 'PATCH' | 'PUT', relPath: string, body: Record<string, unknown>) {
    if (!/^\/pulls(?:\/[1-9][0-9]*(?:\/merge)?)?$/.test(relPath))
      throw Error('Disallowed train writer API path.')
    await assertAccountAndPerms()
    const { stdout } = await runGh(
      ['api', `repos/${repo}${relPath}`, '--method', method, '--input', '-'],
      JSON.stringify(body),
    )
    return JSON.parse(stdout || '{}') as Record<string, unknown>
  }

  return {
    async gitEnv() {
      await assertAccountAndPerms()
      if (options?.runGh) return {}
      // Bind git HTTPS credentials strictly to the coordinator host's existing `gh auth git-credential` helper
      // without ever reading, exporting, or sharing raw tokens.
      return {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
        GIT_CONFIG_VALUE_0: '',
        GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
        GIT_CONFIG_VALUE_1: '!gh auth git-credential',
      }
    },
    async createPull({ title, body, head, base }) {
      const data = await mutate('POST', '/pulls', { title, body, head, base, draft: false })
      const number = Number(data.number)
      if (!Number.isSafeInteger(number) || number <= 0)
        throw Error('GitHub did not return a valid train PR number.')
      return { number, html_url: String(data.html_url ?? '') }
    },
    async closePull(number) {
      if (!Number.isSafeInteger(number) || number <= 0) throw Error('Invalid pull request number.')
      await mutate('PATCH', '/pulls/' + number, { state: 'closed' })
    },
    async mergePull(number, sha, mergeMethod, commitTitle) {
      if (!Number.isSafeInteger(number) || number <= 0) throw Error('Invalid pull request number.')
      if (!/^[0-9a-f]{40}$/i.test(sha)) throw Error('Invalid train head SHA.')
      const payload: Record<string, unknown> = { sha, merge_method: mergeMethod }
      if (mergeMethod === 'squash' && commitTitle?.trim()) payload.commit_title = commitTitle.trim()
      const data = await mutate('PUT', '/pulls/' + number + '/merge', payload)
      return { merged: Boolean(data.merged), sha: String(data.sha ?? '') }
    },
  }
}

export type TrainRunState = 'staged' | 'checking' | 'landed' | 'failed' | 'aborted'

export type TrainRiderRecord = {
  number: number
  head: string
  base: string
  target: string
  author: string
  approvalActor: string
  approvalAt: number
  approvalSource?: AuthoritySource
  repairAuditor?: string
  repairAuditSource?: AuthoritySource
}

export type LandedTrainRider = {
  number: number
  head: string
  base: string
  target: string
  trainId: number
  trainNumber: number
  trainBranch: string
  trainPullNumber: number | null
  mergeSha: string
  mergeMethod: 'merge' | 'squash' | 'rebase'
  landedAt: number
}

export const TRAIN_TITLE_FORMAT_VERSION = 2

// Matches legacy pre-v2 Bakery train PR titles (`train(<N>): ...`) that failed Conventional Commits checks.
export const LEGACY_NON_CONVENTIONAL_TRAIN_TITLE_RE = /^train\(\d+\):/

// Repo-agnostic matcher for PR title / commit-metadata formatting checks only (never code/test/product CI checks).
const WRITER_METADATA_CHECK_RE =
  /^(?:conventional(?:\s+commits?)?|pr[-_\s]?title|pull[-_\s]?request[-_\s]?title|semantic[-_\s]?pull[-_\s]?request|semantic[-_\s]?pr|commitlint|title[-_\s]?check)$/i

export function isWriterMetadataCheckName(name: string): boolean {
  return WRITER_METADATA_CHECK_RE.test(name.trim())
}

// Generate a Conventional Commits compliant PR title for official train PRs.
// Normal trains use `chore(train): ...`; failing-main repairs use `fix(train): ...`.
export function formatOfficialTrainTitle(
  trainNumber: number,
  targetBranch: string,
  riders: readonly { number: number }[],
  isRepair: boolean,
): string {
  const riderList = riders.map((r) => `#${r.number}`).join(', ')
  return isRepair
    ? `fix(train): repair ${targetBranch} via ${riderList} [train ${trainNumber}]`
    : `chore(train): land ${riderList} [train ${trainNumber}]`
}

// Generate the squash commit subject ending with `(#<trainPullNumber>)` so downstream squash-PR ancestry
// checks resolve the exact train PR number while preserving Conventional Commits formatting.
export function formatOfficialTrainSquashTitle(trainTitle: string, trainPullNumber: number): string {
  const clean = trainTitle.trim().replace(/\s*\(#\d+\)\s*$/, '')
  return `${clean} (#${trainPullNumber})`
}

export type TrainRun = {
  id: number
  trainNumber?: number
  repo: string
  baseSha: string
  targetBranch: string
  trainBranch: string
  trainHead: string
  trainPullNumber: number | null
  trainPullUrl: string
  trainTitle?: string
  titleFormatVersion?: number
  recoveredFromWriterMetadataFailureOf?: number
  failingChecks?: string[]
  pushedByUs?: boolean
  repair: boolean
  riders: TrainRiderRecord[]
  landedRiders?: LandedTrainRider[]
  state: TrainRunState
  reason?: string
  mergeSha?: string
  mergeMethod?: 'merge' | 'squash' | 'rebase'
  createdAt: number
  updatedAt: number
}

function ensureTrainTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS train_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    state TEXT NOT NULL,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_train_runs_repo_state ON train_runs(repo, state, id);`)
}

export function activeTrainRun(db: DatabaseSync, repository: string): TrainRun | null {
  ensureTrainTable(db)
  const row = db
    .prepare(
      "SELECT id, payload FROM train_runs WHERE repo=? AND state IN ('staged','checking') ORDER BY id DESC LIMIT 1",
    )
    .get(repository.toLowerCase()) as { id: number; payload: string } | undefined
  if (!row) return null
  return { ...(JSON.parse(row.payload) as TrainRun), id: Number(row.id) }
}

// Durable exact-head landing proof for riders landed via official trains (especially squash merges,
// where GitHub may leave the original PR open at the same head SHA). Never matches a rider whose
// PR has advanced to a newer head SHA.
export function listLandedTrainRiders(db: DatabaseSync, repository: string): LandedTrainRider[] {
  ensureTrainTable(db)
  const rows = db
    .prepare("SELECT id, payload FROM train_runs WHERE repo=? AND state='landed' ORDER BY id DESC")
    .all(repository.toLowerCase()) as { id: number; payload: string }[]
  const result: LandedTrainRider[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const run = { ...(JSON.parse(row.payload) as TrainRun), id: Number(row.id) }
    const entries: LandedTrainRider[] =
      run.landedRiders && run.landedRiders.length
        ? run.landedRiders
        : run.riders.map((r) => ({
            number: r.number,
            head: r.head,
            base: r.base,
            target: r.target ?? run.targetBranch,
            trainId: run.id,
            trainNumber: run.trainNumber ?? run.id,
            trainBranch: run.trainBranch,
            trainPullNumber: run.trainPullNumber,
            mergeSha: run.mergeSha ?? '',
            mergeMethod: run.mergeMethod ?? 'merge',
            landedAt: run.updatedAt,
          }))
    for (const entry of entries) {
      const key = `${entry.number}:${entry.head.toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push(entry)
    }
  }
  return result
}

export function landedRiderHeadSet(db: DatabaseSync, repository: string): Set<string> {
  return new Set(listLandedTrainRiders(db, repository).map((r) => `${r.number}:${r.head.toLowerCase()}`))
}

export type TrainGit = {
  exclusive: <T>(run: () => Promise<T>) => Promise<T>
  tip: () => string
  listBranchNumbers?: (branchPrefix: string) => number[]
  assembleTrain: (baseSha: string, riders: readonly { number: number; head: string }[], trainId: number) => string
  pushNewBranch: (branch: string, head: string) => void
  deleteRemoteBranch: (branch: string, expectedHead: string) => boolean
}

export type TrainChecksResult = {
  sha: string
  state: string
  count: number
  incomplete?: boolean
  passed?: string[]
  problems: { kind: string; name: string; result: string; url: string; id: number }[]
}

export type StepTrainDeps = {
  get: (path: string) => Promise<any>
  root: string
  policy: RepoPolicy
  git: TrainGit
  writer: TrainPullWriter
  readOverview: () => Promise<{
    branch: string
    main: { sha: string; state: string; problems: { name: string; result: string }[] }
    truncated: boolean
    pulls: PullSummary[]
  }>
  readHeadChecks: (headSha: string) => Promise<TrainChecksResult>
  readAuthority?: (pulls: readonly PullSummary[]) => Promise<TrainAuthorityResult>
  pendingAdvanceCheck?: (tip: string, opts?: { repair?: boolean }) => Promise<{ safeToAdvance: boolean; reason?: string }>
}

export type StepTrainResult =
  | { action: 'disabled'; reason: string }
  | { action: 'idle'; reason: string }
  | { action: 'staged_train'; run: TrainRun }
  | { action: 'waiting_train_ci'; run: TrainRun; pendingChecks: string[]; missingRequiredChecks: string[] }
  | { action: 'held_train_concurrency'; run: TrainRun; reason: string }
  | { action: 'landed_train'; run: TrainRun; mergeSha: string }
  | { action: 'failed_train'; run: TrainRun; failingChecks: string[] }
  | { action: 'aborted_train'; run: TrainRun; reason: string }

function updateTrainRun(db: DatabaseSync, run: TrainRun) {
  run.updatedAt = Date.now()
  db.prepare('UPDATE train_runs SET state=?, payload=?, updated_at=? WHERE id=?').run(
    run.state,
    JSON.stringify(run),
    run.updatedAt,
    run.id,
  )
}

function validateOfficialBranch(branch: string, policy: Pick<RepoPolicy, 'trainBranchPattern'>) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,127}$/.test(branch) || branch.includes('..') || branch.endsWith('/'))
    throw Error('Invalid official train branch name: ' + branch)
  if (policy.trainBranchPattern) {
    if (!isSafePolicyRegex(policy.trainBranchPattern) || !new RegExp(policy.trainBranchPattern).test(branch))
      throw Error('Official train branch "' + branch + '" does not match repository trainBranchPattern.')
  }
}

function riderSignature(riders: readonly { number: number; head: string }[]): string {
  return [...riders]
    .sort((a, b) => a.number - b.number)
    .map((r) => `${r.number}:${r.head.toLowerCase()}`)
    .join(',')
}

function extractFailedCheckNames(run: TrainRun): string[] {
  if (Array.isArray(run.failingChecks) && run.failingChecks.length) {
    return run.failingChecks.map((s) => String(s).trim()).filter(Boolean)
  }
  const reason = typeof run.reason === 'string' ? run.reason.trim() : ''
  if (!reason.startsWith('train_checks_failed:')) return []
  return reason
    .slice('train_checks_failed:'.length)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function findPriorFailedTrains(
  db: DatabaseSync,
  repo: string,
  baseSha: string,
  riders: readonly { number: number; head: string }[],
): { exact: TrainRun[]; subset: TrainRun[] } {
  const sig = riderSignature(riders)
  const riderKeys = new Set(riders.map((r) => `${r.number}:${r.head.toLowerCase()}`))
  const rows = db
    .prepare("SELECT id, payload FROM train_runs WHERE repo=? AND state='failed' ORDER BY id DESC LIMIT 100")
    .all(repo) as { id: number; payload: string }[]
  const exact: TrainRun[] = []
  const subset: TrainRun[] = []
  for (const row of rows) {
    const run = { ...(JSON.parse(row.payload) as TrainRun), id: Number(row.id) }
    if (run.baseSha.toLowerCase() !== baseSha.toLowerCase()) continue
    if (riderSignature(run.riders) === sig) exact.push(run)
    else if (
      run.riders.length === 1 &&
      riderKeys.has(`${run.riders[0].number}:${run.riders[0].head.toLowerCase()}`)
    ) {
      subset.push(run)
    }
  }
  return { exact, subset }
}

function hasAnyRecoveryAttemptFor(db: DatabaseSync, repo: string, priorFailedId: number): boolean {
  const rows = db
    .prepare('SELECT id, payload FROM train_runs WHERE repo=? AND id > ? ORDER BY id DESC')
    .all(repo, priorFailedId) as { id: number; payload: string }[]
  for (const row of rows) {
    try {
      const run = JSON.parse(row.payload) as Partial<TrainRun>
      if (run.recoveredFromWriterMetadataFailureOf === priorFailedId) return true
    } catch {
      // Ignore malformed legacy row.
    }
  }
  return false
}

// Re-verify live on GitHub that a prior failed train failed SOLELY due to Bakery's legacy non-conventional
// PR title metadata (`train(<N>): ...`) with ZERO non-metadata check failures on that head.
// Strictly fail-closed: any product/code failure, open/mismatched PR, incomplete snapshot, or second retry blocks.
async function verifyLegacyWriterMetadataRecovery(
  db: DatabaseSync,
  repo: string,
  prior: TrainRun,
  deps: Pick<StepTrainDeps, 'get' | 'root' | 'readHeadChecks'>,
): Promise<boolean> {
  if ((prior.titleFormatVersion ?? 1) >= TRAIN_TITLE_FORMAT_VERSION) return false
  if (prior.recoveredFromWriterMetadataFailureOf != null) return false
  if (!prior.trainPullNumber || !prior.trainHead) return false
  const recordedFailed = extractFailedCheckNames(prior)
  if (!recordedFailed.length || !recordedFailed.every(isWriterMetadataCheckName)) return false
  if (hasAnyRecoveryAttemptFor(db, repo, prior.id)) return false

  try {
    const [liveFailedPr, liveFailedChecks] = await Promise.all([
      deps.get(deps.root + '/pulls/' + prior.trainPullNumber),
      deps.readHeadChecks(prior.trainHead),
    ])
    if (!liveFailedPr || liveFailedPr.state !== 'closed' || liveFailedPr.merged) return false
    if (String(liveFailedPr.head?.sha ?? '').toLowerCase() !== prior.trainHead.toLowerCase()) return false
    const liveTitle = typeof liveFailedPr.title === 'string' ? liveFailedPr.title.trim() : ''
    if (!LEGACY_NON_CONVENTIONAL_TRAIN_TITLE_RE.test(liveTitle)) return false
    if (liveFailedChecks.incomplete) return false
    const liveFailures = liveFailedChecks.problems.filter(
      (p) => !['pending', 'success', 'neutral', 'skipped', 'cancelled'].includes(p.result.toLowerCase()),
    )
    if (!liveFailures.length) return false
    if (!liveFailures.every((p) => isWriterMetadataCheckName(p.name))) return false
    return true
  } catch {
    return false
  }
}

function isOfficialTrainPull(
  source: string | null | undefined,
  branchPrefix: string,
  policy: Pick<RepoPolicy, 'trainBranchPattern'>,
): boolean {
  if (!source) return false
  if (source.startsWith(branchPrefix)) return true
  if (policy.trainBranchPattern && isSafePolicyRegex(policy.trainBranchPattern)) {
    return new RegExp(policy.trainBranchPattern).test(source)
  }
  return false
}

function maxLocalTrainNumber(db: DatabaseSync, repo: string): number {
  const rows = db.prepare('SELECT id, payload FROM train_runs WHERE repo=? ORDER BY id DESC LIMIT 50').all(repo) as {
    id: number
    payload: string
  }[]
  let maxNum = 0
  for (const row of rows) {
    const run = JSON.parse(row.payload) as Partial<TrainRun>
    const n = typeof run.trainNumber === 'number' && Number.isSafeInteger(run.trainNumber) ? run.trainNumber : Number(row.id)
    if (n > maxNum) maxNum = n
  }
  return maxNum
}

function parseBranchNumber(source: string | null | undefined, branchPrefix: string): number {
  if (!source || !source.startsWith(branchPrefix)) return 0
  const suffix = source.slice(branchPrefix.length)
  if (!/^[1-9][0-9]*$/.test(suffix)) return 0
  const n = Number(suffix)
  return Number.isSafeInteger(n) ? n : 0
}

function recordLandedRiders(
  run: TrainRun,
  mergeSha: string,
  mergeMethod: 'merge' | 'squash' | 'rebase',
  landedAt: number,
): LandedTrainRider[] {
  return run.riders.map((r) => ({
    number: r.number,
    head: r.head,
    base: r.base,
    target: r.target ?? run.targetBranch,
    trainId: run.id,
    trainNumber: run.trainNumber ?? run.id,
    trainBranch: run.trainBranch,
    trainPullNumber: run.trainPullNumber,
    mergeSha,
    mergeMethod,
    landedAt,
  }))
}

// Execute one fail-closed single-writer official train cycle inside the existing `bakery integrate` writer mutex.
// Strictly opt-in (`policy.trainExecution === true`): never bypasses GitHub rulesets, approvals, or repair audits.
export async function stepTrain(
  db: DatabaseSync,
  repository: string,
  deps: StepTrainDeps,
): Promise<StepTrainResult> {
  const repo = repository.toLowerCase()
  const { get, root, policy, git, writer, readOverview, readHeadChecks, pendingAdvanceCheck } = deps
  if (!policy.trainPolicy || !policy.trainExecution) {
    return { action: 'disabled', reason: 'trainExecution is not opted in for this repository.' }
  }
  ensureTrainTable(db)

  return git.exclusive(async () => {
    const overview = await readOverview()
    if (overview.truncated) {
      return { action: 'idle', reason: 'Truncated overview snapshot; deferring train step fail-closed.' }
    }
    const authority = deps.readAuthority
      ? await deps.readAuthority(overview.pulls)
      : await readTrainAuthority(get, root, overview.pulls, policy)
    const active = activeTrainRun(db, repo)

    async function abortAndCleanup(run: TrainRun, reason: string): Promise<StepTrainResult> {
      if (run.trainPullNumber) {
        try {
          await writer.closePull(run.trainPullNumber)
        } catch {
          // Best-effort PR closure on abort; branch deletion still attempted.
        }
      }
      if (run.pushedByUs && run.trainHead) git.deleteRemoteBranch(run.trainBranch, run.trainHead)
      run.state = 'aborted'
      run.reason = reason
      updateTrainRun(db, run)
      return { action: 'aborted_train', run, reason }
    }

    if (active) {
      if (!active.trainPullNumber) {
        return abortAndCleanup(active, 'missing_train_pull')
      }
      // Fetch live train PR BEFORE checking liveTip !== baseSha so a lost mergePull acknowledgement
      // (where GitHub merged the train PR and advanced main before SQLite updated) recovers cleanly as `landed`.
      const liveTrainPr = await get(root + '/pulls/' + active.trainPullNumber)
      if (!liveTrainPr || liveTrainPr.state !== 'open') {
        if (liveTrainPr?.merged && String(liveTrainPr.head?.sha ?? '') === active.trainHead) {
          const mergeSha = String(liveTrainPr.merge_commit_sha ?? '')
          const mergeMethod = active.mergeMethod ?? policy.trainMergeMethod ?? 'merge'
          const now = Date.now()
          active.state = 'landed'
          active.mergeSha = mergeSha
          active.mergeMethod = mergeMethod
          active.landedRiders = recordLandedRiders(active, mergeSha, mergeMethod, now)
          active.reason = 'recovered_merged_train'
          updateTrainRun(db, active)
          try {
            recordWakeEvent(db, repo, 'batch_landed', {
              head: mergeSha.slice(0, 12),
              size: active.riders.length,
              repair: Boolean(active.repair),
              train: active.trainNumber ?? active.id,
              recovered: true,
            })
          } catch {
            // Best-effort wake event recording.
          }
          if (active.pushedByUs && active.trainHead) git.deleteRemoteBranch(active.trainBranch, active.trainHead)
          return { action: 'landed_train', run: active, mergeSha }
        }
        return abortAndCleanup(active, 'train_pull_closed_externally')
      }
      const liveTip = git.tip()
      if (liveTip !== active.baseSha || overview.main.sha !== active.baseSha) {
        return abortAndCleanup(active, 'base_moved')
      }
      if (active.repair && overview.main.state !== 'failed' && overview.main.state !== 'cancelled') {
        return abortAndCleanup(active, 'main_no_longer_failing')
      }
      if (!active.repair && overview.main.state !== 'passed') {
        return abortAndCleanup(active, 'main_not_green')
      }
      // Verify every rider still exists, is unchanged, non-draft, non-excluded, untargeted/unmoved, mergeable,
      // holds fresh independent authority, and (for repair trains) proves full CI on exact head.
      for (const rider of active.riders) {
        const livePr = overview.pulls.find((p) => p.number === rider.number)
        if (
          !livePr ||
          livePr.head !== rider.head ||
          livePr.base !== rider.base ||
          (rider.target && livePr.target !== rider.target) ||
          livePr.draft ||
          isExcludedPull(livePr.labels, policy) ||
          livePr.mergeable !== 'MERGEABLE' ||
          livePr.review === 'CHANGES_REQUESTED' ||
          authority.truncatedPulls.includes(rider.number)
        ) {
          return abortAndCleanup(active, `rider_invalidated:#${rider.number}`)
        }
        const approved = approval(livePr, authority.approvals)
        if (!approved) {
          return abortAndCleanup(active, `approval_withdrawn_or_stale:#${rider.number}`)
        }
        if (active.repair) {
          const audited = repairAudit(livePr, authority.repairAudits)
          if (!audited) {
            return abortAndCleanup(active, `repair_audit_invalidated:#${rider.number}`)
          }
          if (
            (approved.source === 'bakery_independent_review' || audited.source === 'bakery_independent_review') &&
            sameDualControlHostOrDevice(approved, audited)
          ) {
            return abortAndCleanup(active, `repair_dual_control_invalidated:#${rider.number}`)
          }
          if (livePr.train?.fast !== 'passed' || livePr.train?.scope !== 'full') {
            return abortAndCleanup(active, `repair_full_ci_invalidated:#${rider.number}`)
          }
        }
      }
      if (
        String(liveTrainPr.head?.sha ?? '') !== active.trainHead ||
        String(liveTrainPr.head?.ref ?? '') !== active.trainBranch ||
        String(liveTrainPr.base?.ref ?? '') !== active.targetBranch
      ) {
        return abortAndCleanup(active, 'train_ref_moved_externally')
      }

      const headChecks = await readHeadChecks(active.trainHead)
      const requiredChecks = new Set<string>(policy.requiredPrChecks ?? [])
      if (policy.deferredCheckPolicy?.checkName) requiredChecks.add(policy.deferredCheckPolicy.checkName)

      const failingProblems = headChecks.problems.filter(
        (p) => !['pending', 'success', 'neutral', 'skipped'].includes(p.result.toLowerCase()),
      )
      if (failingProblems.length) {
        const failingChecks = [...new Set(failingProblems.map((p) => p.name))]
        if (active.trainPullNumber) {
          try {
            await writer.closePull(active.trainPullNumber)
          } catch {
            // Best-effort cleanup.
          }
        }
        if (active.pushedByUs && active.trainHead) git.deleteRemoteBranch(active.trainBranch, active.trainHead)
        active.state = 'failed'
        active.failingChecks = failingChecks
        active.reason = 'train_checks_failed:' + failingChecks.join(',')
        updateTrainRun(db, active)
        return { action: 'failed_train', run: active, failingChecks }
      }

      const passedNames = new Set((headChecks.passed ?? []).map((n) => n.toLowerCase()))
      const pendingProblems = headChecks.problems.filter((p) => p.result.toLowerCase() === 'pending')
      const missingRequiredChecks = [...requiredChecks].filter((req) => !passedNames.has(req.toLowerCase()))
      if (
        headChecks.incomplete ||
        headChecks.state !== 'passed' ||
        pendingProblems.length > 0 ||
        missingRequiredChecks.length > 0 ||
        liveTrainPr.mergeable === null
      ) {
        return {
          action: 'waiting_train_ci',
          run: active,
          pendingChecks: [...new Set(pendingProblems.map((p) => p.name))],
          missingRequiredChecks,
        }
      }
      if (liveTrainPr.mergeable === false) {
        return abortAndCleanup(active, 'train_pull_conflicting')
      }

      if (pendingAdvanceCheck) {
        const queueCheck = await pendingAdvanceCheck(active.baseSha, { repair: active.repair })
        if (!queueCheck.safeToAdvance) {
          return {
            action: 'held_train_concurrency',
            run: active,
            reason: queueCheck.reason ?? 'target_ci_concurrency_queue',
          }
        }
      }

      // Final pre-land guard: re-verify live remote tip before invoking GitHub's ruleset-enforced PR merge API.
      if (git.tip() !== active.baseSha) {
        return abortAndCleanup(active, 'base_moved_before_merge')
      }
      const mergeMethod = policy.trainMergeMethod ?? 'merge'
      active.mergeMethod = mergeMethod
      updateTrainRun(db, active)
      const rawTitle =
        active.trainTitle?.trim() ||
        (typeof liveTrainPr.title === 'string' && liveTrainPr.title.trim()) ||
        ''
      const effectiveTitle =
        rawTitle && !LEGACY_NON_CONVENTIONAL_TRAIN_TITLE_RE.test(rawTitle)
          ? rawTitle
          : formatOfficialTrainTitle(active.trainNumber ?? active.id, active.targetBranch, active.riders, active.repair)
      const squashCommitTitle =
        mergeMethod === 'squash'
          ? formatOfficialTrainSquashTitle(effectiveTitle, active.trainPullNumber)
          : undefined
      const merged = await writer.mergePull(
        active.trainPullNumber,
        active.trainHead,
        mergeMethod,
        squashCommitTitle,
      )
      if (!merged.merged) {
        return abortAndCleanup(active, 'github_merge_refused')
      }
      const now = Date.now()
      active.state = 'landed'
      active.mergeSha = merged.sha
      active.mergeMethod = mergeMethod
      active.landedRiders = recordLandedRiders(active, merged.sha, mergeMethod, now)
      active.reason = 'landed_via_official_train'
      updateTrainRun(db, active)
      try {
        recordWakeEvent(db, repo, 'batch_landed', {
          head: merged.sha.slice(0, 12),
          size: active.riders.length,
          repair: Boolean(active.repair),
          train: active.trainNumber ?? active.id,
        })
      } catch {
        // Best-effort wake event recording.
      }
      if (active.pushedByUs && active.trainHead) git.deleteRemoteBranch(active.trainBranch, active.trainHead)
      return { action: 'landed_train', run: active, mergeSha: merged.sha }
    }

    // Stage a new official train ONLY when no active local train AND no open official train PR exist on GitHub.
    const branchPrefix = policy.deferredCheckPolicy?.trainBranchPrefix ?? 'train/'
    const openTrainPr = overview.pulls.find((p) => isOfficialTrainPull(p.source, branchPrefix, policy))
    if (openTrainPr) {
      return {
        action: 'idle',
        reason: `existing_official_train_pull_open:#${openTrainPr.number}`,
      }
    }
    const alreadyLandedHeads = landedRiderHeadSet(db, repo)
    const planned = planTrains(
      overview.pulls,
      { branch: overview.branch, sha: overview.main.sha, state: overview.main.state },
      authority.approvals,
      [],
      {
        deviceRules: policy.deviceRules,
        excludePullLabels: policy.excludePullLabels,
        repairAudits: authority.repairAudits,
        landedRiderHeads: alreadyLandedHeads,
        trainApprovalMode: policy.trainApprovalMode,
      },
    )
    try {
      recordObservedAuthorityEvents(db, repo, {
        approvals: planned.verifiedApprovals,
        repairAudits: planned.verifiedRepairAudits,
      })
    } catch {
      // Best-effort approval/repair-audit wake event recording.
    }
    if (!planned.trains.length) {
      const landedNote = planned.out.find((o) => o.reason === 'already_landed_via_train')
      return {
        action: 'idle',
        reason: landedNote
          ? `rider_head_already_landed_via_train:#${landedNote.number}`
          : authority.unverifiableActors.length
            ? 'No eligible train; unverifiable actor authorization on ' + authority.unverifiableActors.join(', ')
            : 'No independently approved train ready.',
      }
    }
    const firstTrain = planned.trains[0]
    const isRepair = overview.main.state === 'failed' || overview.main.state === 'cancelled'
    const riders: TrainRiderRecord[] = []
    for (const entry of firstTrain) {
      const pr = overview.pulls.find((p) => p.number === entry.number)
      if (!pr || !pr.author || pr.draft)
        throw Error('Missing or draft rider PR #' + entry.number + ' during train staging.')
      if (alreadyLandedHeads.has(`${pr.number}:${pr.head.toLowerCase()}`))
        throw Error('Rider PR #' + entry.number + ' exact head already landed via prior train.')
      const approved = approval(pr, authority.approvals)
      if (!approved) throw Error('Missing verified independent approval for PR #' + entry.number + '.')
      const audited = isRepair ? repairAudit(pr, authority.repairAudits) : null
      if (isRepair && !audited)
        throw Error('Missing verified independent repair audit for PR #' + entry.number + '.')
      if (
        isRepair &&
        audited &&
        (approved.source === 'bakery_independent_review' || audited.source === 'bakery_independent_review') &&
        sameDualControlHostOrDevice(approved, audited)
      ) {
        throw Error('Repair auditor and independent approver must be on distinct hosts/devices for PR #' + entry.number + '.')
      }
      if (isRepair && (pr.train?.fast !== 'passed' || pr.train?.scope !== 'full'))
        throw Error('Repair PR #' + entry.number + ' requires verified full CI on exact head.')
      riders.push({
        number: pr.number,
        head: pr.head,
        base: pr.base,
        target: pr.target,
        author: pr.author,
        approvalActor: approved.actor,
        approvalAt: approved.at,
        approvalSource: approved.source ?? 'github_label',
        ...(audited ? { repairAuditor: audited.actor, repairAuditSource: audited.source ?? 'github_label' } : {}),
      })
    }

    const liveTip = git.tip()
    if (liveTip !== overview.main.sha) {
      return { action: 'idle', reason: 'Target branch tip moved during train staging; will retry on next tick.' }
    }

    // Prevent infinite CI-burn / PR-spam retry loops: refuse to re-stage an identical failed (baseSha, riders)
    // combination until either a rider pushes a new head or baseSha advances — EXCEPT a strictly bounded
    // 1-time recovery when live GitHub evidence proves the sole prior failure was Bakery's own legacy
    // non-conventional PR title (`train(<N>): ...`) with zero product/test check failures.
    const priorFailedMatches = findPriorFailedTrains(db, repo, liveTip, riders)
    let recoveredFromWriterMetadataFailureOf: number | undefined
    if (priorFailedMatches.subset.length > 0) {
      const blocking = priorFailedMatches.subset[0]
      return {
        action: 'idle',
        reason: `train_combination_already_failed:train#${blocking.trainNumber ?? blocking.id}:${riderSignature(riders)}`,
      }
    }
    if (priorFailedMatches.exact.length > 0) {
      const blockingRun =
        priorFailedMatches.exact.length > 1
          ? priorFailedMatches.exact[0]
          : priorFailedMatches.exact.find(
              (run) =>
                (run.titleFormatVersion ?? 1) >= TRAIN_TITLE_FORMAT_VERSION ||
                run.recoveredFromWriterMetadataFailureOf != null ||
                !extractFailedCheckNames(run).length ||
                !extractFailedCheckNames(run).every(isWriterMetadataCheckName),
            )
      if (blockingRun) {
        return {
          action: 'idle',
          reason: `train_combination_already_failed:train#${blockingRun.trainNumber ?? blockingRun.id}:${riderSignature(riders)}`,
        }
      }
      const candidatePrior = priorFailedMatches.exact[0]
      const eligible = await verifyLegacyWriterMetadataRecovery(db, repo, candidatePrior, {
        get,
        root,
        readHeadChecks,
      })
      if (!eligible) {
        return {
          action: 'idle',
          reason: `train_combination_already_failed:train#${candidatePrior.trainNumber ?? candidatePrior.id}:${riderSignature(riders)}`,
        }
      }
      recoveredFromWriterMetadataFailureOf = candidatePrior.id
    }

    // Skip all remotely occupied official train numbers (e.g. historical train branches on a fresh local DB).
    const remoteNums = git.listBranchNumbers ? git.listBranchNumbers(branchPrefix) : []
    const openPrMax = overview.pulls.reduce(
      (max, p) => Math.max(max, parseBranchNumber(p.source, branchPrefix)),
      0,
    )
    const remoteMax = remoteNums.length ? remoteNums[remoteNums.length - 1] : 0
    const localMax = maxLocalTrainNumber(db, repo)
    const nextTrainNumber = Math.max(localMax, remoteMax, openPrMax) + 1
    const trainBranch = branchPrefix + nextTrainNumber
    const title = formatOfficialTrainTitle(nextTrainNumber, overview.branch, riders, isRepair)

    const now = Date.now()
    const placeholder: TrainRun = {
      id: 0,
      trainNumber: nextTrainNumber,
      repo,
      baseSha: liveTip,
      targetBranch: overview.branch,
      trainBranch,
      trainHead: '',
      trainPullNumber: null,
      trainPullUrl: '',
      trainTitle: title,
      titleFormatVersion: TRAIN_TITLE_FORMAT_VERSION,
      ...(recoveredFromWriterMetadataFailureOf != null ? { recoveredFromWriterMetadataFailureOf } : {}),
      pushedByUs: false,
      repair: isRepair,
      riders,
      mergeMethod: policy.trainMergeMethod ?? 'merge',
      state: 'staged',
      createdAt: now,
      updatedAt: now,
    }
    const inserted = db
      .prepare('INSERT INTO train_runs (repo, state, payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(repo, 'staged', JSON.stringify(placeholder), now)
    placeholder.id = Number(inserted.lastInsertRowid)
    updateTrainRun(db, placeholder)

    try {
      validateOfficialBranch(trainBranch, policy)
      const trainHead = git.assembleTrain(liveTip, riders, nextTrainNumber)
      placeholder.trainHead = trainHead
      updateTrainRun(db, placeholder)
      git.pushNewBranch(trainBranch, trainHead)
      placeholder.pushedByUs = true
      updateTrainRun(db, placeholder)

      const bodyLines = [
        `Automated official Bakery single-writer train #${nextTrainNumber} targeting \`${overview.branch}\` (\`${liveTip.slice(0, 7)}\`).`,
        '',
        '### Verified Riders',
        ...riders.map((r) => {
          const apprLabel =
            r.approvalSource === 'bakery_independent_review'
              ? `approved via Bakery independent review (\`${r.approvalActor.split('@', 1)[0]}\`)`
              : `approved by \`@${r.approvalActor}\``
          const auditLabel = r.repairAuditor
            ? r.repairAuditSource === 'bakery_independent_review'
              ? `, repair audited via Bakery independent audit (\`${r.repairAuditor.split('@', 1)[0]}\`)`
              : `, repair audited by \`@${r.repairAuditor}\``
            : ''
          return `- PR #${r.number} (\`${r.head.slice(0, 7)}\`) — ${apprLabel}${auditLabel}`
        }),
      ]
      const opened = await writer.createPull({
        title,
        body: bodyLines.join('\n'),
        head: trainBranch,
        base: overview.branch,
      })
      placeholder.trainPullNumber = opened.number
      placeholder.trainPullUrl = opened.html_url
      placeholder.state = 'checking'
      updateTrainRun(db, placeholder)
      return { action: 'staged_train', run: placeholder }
    } catch (error) {
      // Only CAS-delete remote refs that WE created (`pushedByUs === true`), never pre-existing refs!
      if (placeholder.pushedByUs && placeholder.trainHead)
        git.deleteRemoteBranch(trainBranch, placeholder.trainHead)
      placeholder.state = 'aborted'
      placeholder.reason = error instanceof Error ? error.message : String(error)
      updateTrainRun(db, placeholder)
      return { action: 'aborted_train', run: placeholder, reason: placeholder.reason }
    }
  })
}
