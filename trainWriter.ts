import { execFile } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { PullSummary } from './delivery.ts'
import type { TrainPullWriter } from './installation.ts'
import type { PredecessorShaFailure } from './landing.ts'
import { isExcludedPull, isSafePolicyRegex, type RepoPolicy } from './repoPolicy.ts'
import { isDisjointLandedTrainChain } from './pullAuthority.ts'
import { recordEvent, recordHold, recordObservedAuthorityEvents, recordWakeEvent } from './telemetry.ts'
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
  title?: string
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

const CONVENTIONAL_SUBJECT_RE =
  /^(?:feat|fix|chore|docs|refactor|test|perf|build|ci|style|revert)(?:\([a-z0-9._/@-]+\))?!?: \S/

// Generate a Conventional Commits compliant, human-readable PR title for official train PRs.
// Single-rider trains preserve the rider's readable title (ensuring strict lowercase Conventional Commits prefix);
// multi-rider trains use `chore(train): land ...` / `fix(train): repair ...`.
export function formatOfficialTrainTitle(
  trainNumber: number,
  targetBranch: string,
  riders: readonly { number: number; title?: string }[],
  isRepair: boolean,
): string {
  if (riders.length === 1 && typeof riders[0].title === 'string') {
    const clean = riders[0].title
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)
      .trim()
    if (clean) {
      const hasIssueRef = new RegExp(`#${riders[0].number}(?:\\b|$)`).test(clean)
      const withRef = hasIssueRef ? clean : `${clean} (#${riders[0].number})`
      if (CONVENTIONAL_SUBJECT_RE.test(clean)) {
        return `${withRef} [train ${trainNumber}]`
      }
      return `${isRepair ? 'fix(train)' : 'chore(train)'}: ${withRef} [train ${trainNumber}]`
    }
  }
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
  parentTrainId?: number
  parentHead?: string
  speculative?: boolean
  failedWhileFrontHead?: string
  transientRiderWaitSince?: number
  transientRiderWaitReason?: string
  transientRiderWaitBaseSha?: string
  touchedFiles?: string[]
  bisectGroupId?: number
  bisectedInto?: number[]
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

type TrainBisectRow = {
  id: number
  repo: string
  baseSha: string
  sourceTrainId: number
  riders: { number: number; head: string }[]
  state: 'pending' | 'staged' | 'obsolete'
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
  CREATE INDEX IF NOT EXISTS idx_train_runs_repo_state ON train_runs(repo, state, id);
  CREATE TABLE IF NOT EXISTS train_bisects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    source_train_id INTEGER NOT NULL,
    riders_json TEXT NOT NULL,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_train_bisects_repo_state ON train_bisects(repo, state, id);`)
}

export function activeTrainRuns(db: DatabaseSync, repository: string): TrainRun[] {
  ensureTrainTable(db)
  const rows = db
    .prepare(
      "SELECT id, payload FROM train_runs WHERE repo=? AND state IN ('staged','checking') ORDER BY id ASC",
    )
    .all(repository.toLowerCase()) as { id: number; payload: string }[]
  return rows.map((row) => ({ ...(JSON.parse(row.payload) as TrainRun), id: Number(row.id) }))
}

export function activeTrainRun(db: DatabaseSync, repository: string): TrainRun | null {
  return activeTrainRuns(db, repository)[0] ?? null
}

function getTrainRunById(db: DatabaseSync, id: number): TrainRun | null {
  ensureTrainTable(db)
  const row = db.prepare('SELECT id, payload FROM train_runs WHERE id=?').get(id) as
    | { id: number; payload: string }
    | undefined
  if (!row) return null
  return { ...(JSON.parse(row.payload) as TrainRun), id: Number(row.id) }
}

// Verify whether `tipSha` is the exact merge commit landed by one of Bakery's own recent normal (non-repair)
// official trains. Strictly returns false for external commits and for repair trains (whose main CI must turn green).
export function isOwnLandedTrainTip(db: DatabaseSync, repository: string, tipSha: string): boolean {
  const target = tipSha.trim().toLowerCase()
  if (!/^[a-f0-9]{40}$/.test(target)) return false
  ensureTrainTable(db)
  const rows = db
    .prepare("SELECT payload FROM train_runs WHERE repo=? AND state='landed' ORDER BY id DESC LIMIT 16")
    .all(repository.toLowerCase()) as { payload: string }[]
  for (const row of rows) {
    try {
      const run = JSON.parse(row.payload) as Partial<TrainRun>
      if (run.repair) continue
      if (run.mergeSha?.trim().toLowerCase() === target) return true
    } catch {
      // Ignore malformed row.
    }
  }
  return false
}

// Verify whether `tipSha` matches the exact recorded merge commit SHA of ANY official landed train
// (normal or repair) in SQLite. Strictly returns false for genuinely external pushes/merges.
export function isOfficialTrainMergedSha(db: DatabaseSync, repository: string, tipSha: string): boolean {
  const target = tipSha.trim().toLowerCase()
  if (!/^[a-f0-9]{40}$/.test(target)) return false
  ensureTrainTable(db)
  const rows = db
    .prepare("SELECT payload FROM train_runs WHERE repo=? AND state='landed' ORDER BY id DESC LIMIT 64")
    .all(repository.toLowerCase()) as { payload: string }[]
  for (const row of rows) {
    try {
      const run = JSON.parse(row.payload) as Partial<TrainRun>
      if (run.mergeSha?.trim().toLowerCase() === target) return true
    } catch {
      // Ignore malformed row.
    }
  }
  return false
}

export const DEFAULT_MAX_CONSECUTIVE_TRAINS_BEFORE_DIRECT = 3
export const DIRECT_TURN_YIELD_MAX_MS = 30 * 60 * 1000

export type TrainDirectTurnState = {
  activeTrainsCount: number
  waitingDirectCount: number
  checkingDirectCount: number
  consecutiveTrainsSinceDirect: number
  maxConsecutiveTrains: number
  yieldBudgetExhausted: boolean
  checkingDirectActiveWithinCap: boolean
  suppressNewNormalTrainStaging: boolean
  remainingTrainBurstBudget?: number
  runTrainBeforeDirect: boolean
}

// Restart-safe fair turn-taking state between official PR trains and queued/checking direct candidates.
// Uses only durable SQLite state (train_runs, candidates, batches) so neither lane starves across bursts,
// failures, aborts, or process restarts while avoiding doomed direct restacks mid-train-burst.
export function evaluateTrainDirectTurn(
  db: DatabaseSync,
  repository: string,
  queueState: {
    candidates: readonly { state: string; repair?: boolean; submittedAt?: number; createdAt?: number }[]
    batches: readonly {
      state: string
      repair?: boolean
      blockReason?: string
      createdAt?: number
      landedAt?: number
    }[]
  },
  policy: Pick<RepoPolicy, 'trainPolicy' | 'trainExecution' | 'trainMaxConsecutiveBeforeDirect'>,
  nowMs = Date.now(),
): TrainDirectTurnState {
  const repo = repository.toLowerCase()
  const maxConsecutiveTrains = Math.max(
    1,
    Math.min(20, policy.trainMaxConsecutiveBeforeDirect ?? DEFAULT_MAX_CONSECUTIVE_TRAINS_BEFORE_DIRECT),
  )
  const trainActiveMode = Boolean(policy.trainPolicy && policy.trainExecution === true)
  const activeTrains = trainActiveMode ? activeTrainRuns(db, repo) : []
  const queuedDirect = queueState.candidates.filter((c) => c.state === 'queued' && !c.repair)
  const checkingDirect = queueState.batches.filter(
    (b) => b.state === 'checking' && !b.repair && !b.blockReason,
  )
  const hasDirectRepair =
    queueState.candidates.some((c) => (c.state === 'queued' || c.state === 'batched') && Boolean(c.repair)) ||
    queueState.batches.some((b) => (b.state === 'checking' || b.state === 'publishing') && Boolean(b.repair))
  const hasDirectPublishing = queueState.batches.some((b) => b.state === 'publishing')
  const waitingDirectCount = queuedDirect.length + checkingDirect.length

  const directTimestamps = [
    ...queuedDirect
      .map((c) => c.submittedAt ?? c.createdAt)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v)),
    ...checkingDirect.map((b) => b.createdAt).filter((v): v is number => typeof v === 'number' && Number.isFinite(v)),
  ]
  const oldestDirectWaitAt = directTimestamps.length ? Math.min(...directTimestamps) : null
  const lastDirectLandedAt = queueState.batches
    .filter((b) => b.state === 'landed' && !b.repair)
    .reduce((max, b) => Math.max(max, typeof b.landedAt === 'number' ? b.landedAt : 0), 0)

  let consecutiveTrainsSinceDirect = 0
  if (trainActiveMode && waitingDirectCount > 0) {
    ensureTrainTable(db)
    const useInclusiveWaitFloor = oldestDirectWaitAt != null && oldestDirectWaitAt > lastDirectLandedAt
    const row = db
      .prepare(
        useInclusiveWaitFloor
          ? "SELECT COUNT(*) as n FROM train_runs WHERE repo=? AND state='landed' AND updated_at >= ?"
          : "SELECT COUNT(*) as n FROM train_runs WHERE repo=? AND state='landed' AND updated_at > ?",
      )
      .get(repo, useInclusiveWaitFloor ? oldestDirectWaitAt : lastDirectLandedAt) as { n?: number } | undefined
    consecutiveTrainsSinceDirect = Number(row?.n ?? 0)
  }

  const oldestCheckingAt = checkingDirect
    .map((b) => b.createdAt)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .reduce((min, v) => Math.min(min, v), nowMs)
  const checkingDirectAgeMs = checkingDirect.length > 0 ? Math.max(0, nowMs - oldestCheckingAt) : 0
  const checkingDirectActiveWithinCap =
    checkingDirect.length > 0 && checkingDirectAgeMs < DIRECT_TURN_YIELD_MAX_MS
  const checkingDirectTimedOut = checkingDirect.length > 0 && !checkingDirectActiveWithinCap
  const directQueueBlocked =
    checkingDirect.length === 0 &&
    queueState.batches.some(
      (b) => (b.state === 'checking' || b.state === 'publishing') && !b.repair && Boolean(b.blockReason),
    )
  const directCanAdvance = waitingDirectCount > 0 && !checkingDirectTimedOut && !directQueueBlocked
  const yieldBudgetExhausted = directCanAdvance && consecutiveTrainsSinceDirect >= maxConsecutiveTrains
  const suppressNewNormalTrainStaging =
    (activeTrains.length === 0 && checkingDirectActiveWithinCap) || yieldBudgetExhausted
  const remainingTrainBurstBudget = directCanAdvance
    ? Math.max(0, maxConsecutiveTrains - consecutiveTrainsSinceDirect - activeTrains.length)
    : undefined
  const runTrainBeforeDirect =
    trainActiveMode &&
    !hasDirectPublishing &&
    !hasDirectRepair &&
    (activeTrains.length > 0 || (!checkingDirectActiveWithinCap && !yieldBudgetExhausted))

  return {
    activeTrainsCount: activeTrains.length,
    waitingDirectCount,
    checkingDirectCount: checkingDirect.length,
    consecutiveTrainsSinceDirect,
    maxConsecutiveTrains,
    yieldBudgetExhausted,
    checkingDirectActiveWithinCap,
    suppressNewNormalTrainStaging,
    ...(remainingTrainBurstBudget !== undefined ? { remainingTrainBurstBudget } : {}),
    runTrainBeforeDirect,
  }
}

function enqueueBisectSplit(
  db: DatabaseSync,
  repo: string,
  baseSha: string,
  sourceTrainId: number,
  riders: readonly TrainRiderRecord[],
): number[] {
  ensureTrainTable(db)
  const mid = Math.ceil(riders.length / 2)
  const halves = [riders.slice(0, mid), riders.slice(mid)].filter((h) => h.length > 0)
  const now = Date.now()
  const ids: number[] = []
  for (const half of halves) {
    const slim = half.map((r) => ({ number: r.number, head: r.head }))
    const res = db
      .prepare(
        "INSERT INTO train_bisects (repo, base_sha, source_train_id, riders_json, state, updated_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      )
      .run(repo, baseSha, sourceTrainId, JSON.stringify(slim), now)
    ids.push(Number(res.lastInsertRowid))
  }
  return ids
}

function listPendingBisects(db: DatabaseSync, repo: string): TrainBisectRow[] {
  ensureTrainTable(db)
  const rows = db
    .prepare("SELECT id, repo, base_sha, source_train_id, riders_json, state, updated_at FROM train_bisects WHERE repo=? AND state='pending' ORDER BY id ASC")
    .all(repo) as {
    id: number
    repo: string
    base_sha: string
    source_train_id: number
    riders_json: string
    state: 'pending' | 'staged' | 'obsolete'
    updated_at: number
  }[]
  return rows.map((r) => ({
    id: Number(r.id),
    repo: r.repo,
    baseSha: r.base_sha,
    sourceTrainId: Number(r.source_train_id),
    riders: JSON.parse(r.riders_json) as { number: number; head: string }[],
    state: r.state,
    updatedAt: Number(r.updated_at),
  }))
}

function markBisectState(db: DatabaseSync, id: number, state: 'staged' | 'obsolete') {
  db.prepare('UPDATE train_bisects SET state=?, updated_at=? WHERE id=?').run(state, Date.now(), id)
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
  hasAncestor?: (ancestor: string, descendant: string) => boolean
  assembleTrain: (baseSha: string, riders: readonly { number: number; head: string }[], trainId: number) => string
  verifyMergeTreeMatches?: (liveTip: string, trainHead: string) => boolean
  anchorSpeculativeBase?: (liveTip: string, parentHead: string) => string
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

// Bounded grace window for verifiable transient GitHub propagation delays right after a train merge
// (e.g. PR `mergeable: "UNKNOWN"` async recomputation or GraphQL base/main read-replica lag).
// Never relaxes merge guards: confirmed conflicts/head/draft/approval/CI failures abort immediately,
// mergePull never executes while waiting, and exceeding the window aborts fail-closed across restarts.
export const RIDER_TRANSIENT_PROPAGATION_GRACE_MS = 90_000

type RiderStatusCheck =
  | { status: 'ok' }
  | { status: 'definitive'; reason: string }
  | { status: 'transient'; subreason: 'mergeable_unknown' | 'base_propagation_lag'; riderNumber: number }

function classifyTrainRiderStatus(input: {
  rider: TrainRiderRecord
  livePr: PullSummary | undefined
  expectedBase: string
  checkBase: boolean
  allowedLagBases?: readonly string[]
  isRepair: boolean
  policy: RepoPolicy
  authority: TrainAuthorityResult
}): RiderStatusCheck {
  const { rider, livePr, expectedBase, checkBase, allowedLagBases, isRepair, policy, authority } = input
  if (!livePr) return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:pr_missing_or_closed` }
  if (livePr.head !== rider.head)
    return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:head_changed` }
  if (rider.target && livePr.target !== rider.target)
    return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:target_changed` }
  if (livePr.draft) return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:draft` }
  if (isExcludedPull(livePr.labels, policy))
    return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:excluded_label` }
  if (livePr.review === 'CHANGES_REQUESTED')
    return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:changes_requested` }
  if (authority.truncatedPulls.includes(rider.number))
    return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:authority_truncated` }
  if (livePr.mergeable === 'CONFLICTING')
    return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:mergeable_conflicting` }
  if (livePr.mergeable && livePr.mergeable !== 'MERGEABLE' && livePr.mergeable !== 'UNKNOWN')
    return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:mergeable_invalid` }
  const liveBaseLower = livePr.base.toLowerCase()
  const baseMatchesExpected = liveBaseLower === expectedBase.toLowerCase()
  const baseLag =
    checkBase &&
    !baseMatchesExpected &&
    Boolean(allowedLagBases?.some((b) => b.toLowerCase() === liveBaseLower))
  if (checkBase && !baseMatchesExpected && !baseLag)
    return { status: 'definitive', reason: `rider_invalidated:#${rider.number}:base_mismatch` }

  const approved = approval(livePr, authority.approvals)
  if (!approved) return { status: 'definitive', reason: `approval_withdrawn_or_stale:#${rider.number}` }
  if (isRepair) {
    const audited = repairAudit(livePr, authority.repairAudits)
    if (!audited) return { status: 'definitive', reason: `repair_audit_invalidated:#${rider.number}` }
    if (
      (approved.source === 'bakery_independent_review' || audited.source === 'bakery_independent_review') &&
      sameDualControlHostOrDevice(approved, audited)
    ) {
      return { status: 'definitive', reason: `repair_dual_control_invalidated:#${rider.number}` }
    }
    if (livePr.train?.fast !== 'passed' || livePr.train?.scope !== 'full') {
      return { status: 'definitive', reason: `repair_full_ci_invalidated:#${rider.number}` }
    }
  }

  if (baseLag) return { status: 'transient', subreason: 'base_propagation_lag', riderNumber: rider.number }
  if (!livePr.mergeable || livePr.mergeable === 'UNKNOWN')
    return { status: 'transient', subreason: 'mergeable_unknown', riderNumber: rider.number }
  return { status: 'ok' }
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
  predecessorFailureCheck?: (tip: string) => Promise<PredecessorShaFailure | null>
  suppressNewNormalTrainStaging?: boolean
  maxNewNormalTrains?: number
  riderPropagationGraceMs?: number
  now?: () => number
}

export type StepTrainResult =
  | { action: 'disabled'; reason: string }
  | { action: 'idle'; reason: string }
  | { action: 'yielded_to_direct_queue'; reason: string }
  | { action: 'staged_train'; run: TrainRun; pipelineActive?: number }
  | { action: 'waiting_train_ci'; run: TrainRun; pendingChecks: string[]; missingRequiredChecks: string[]; pipelineActive?: number }
  | {
      action: 'waiting_rider_propagation'
      run: TrainRun
      reason: string
      riders: number[]
      waitedMs: number
      graceMs: number
      pipelineActive?: number
    }
  | { action: 'held_train_concurrency'; run: TrainRun; reason: string; pipelineActive?: number }
  | { action: 'landed_train'; run: TrainRun; mergeSha: string }
  | { action: 'failed_train'; run: TrainRun; failingChecks: string[]; bisected?: boolean }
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

function deferredSpeculativeRiderNumbers(
  db: DatabaseSync,
  repo: string,
  frontHead: string,
): Set<number> {
  const deferred = new Set<number>()
  const target = frontHead.trim().toLowerCase()
  if (!target) return deferred
  const rows = db
    .prepare("SELECT payload FROM train_runs WHERE repo=? AND state='aborted' ORDER BY id DESC LIMIT 64")
    .all(repo) as { payload: string }[]
  for (const row of rows) {
    try {
      const run = JSON.parse(row.payload) as Partial<TrainRun>
      if (run.failedWhileFrontHead?.trim().toLowerCase() === target && Array.isArray(run.riders)) {
        for (const r of run.riders) {
          if (typeof r.number === 'number') deferred.add(r.number)
        }
      }
    } catch {
      // Ignore malformed row.
    }
  }
  return deferred
}

function findPriorFailedTrains(
  db: DatabaseSync,
  repo: string,
  baseSha: string,
  riders: readonly { number: number; head: string }[],
  pulls?: readonly PullSummary[],
): { exact: TrainRun[]; subset: TrainRun[] } {
  const sig = riderSignature(riders)
  const riderKeys = new Set(riders.map((r) => `${r.number}:${r.head.toLowerCase()}`))
  const pullByNum = new Map((pulls ?? []).map((p) => [p.number, p]))
  const rows = db
    .prepare("SELECT id, payload FROM train_runs WHERE repo=? AND state='failed' ORDER BY id DESC LIMIT 100")
    .all(repo) as { id: number; payload: string }[]
  const exact: TrainRun[] = []
  const subset: TrainRun[] = []
  for (const row of rows) {
    const run = { ...(JSON.parse(row.payload) as TrainRun), id: Number(row.id) }
    const sameBase = run.baseSha.toLowerCase() === baseSha.toLowerCase()
    if (sameBase && riderSignature(run.riders) === sig) {
      exact.push(run)
      continue
    }
    if (run.riders.length === 1) {
      const only = run.riders[0]
      const key = `${only.number}:${only.head.toLowerCase()}`
      if (!riderKeys.has(key)) continue
      if (sameBase) {
        subset.push(run)
      } else {
        const pr = pullByNum.get(only.number)
        if (pr?.files?.length && isDisjointLandedTrainChain(db, repo, run.baseSha, baseSha, pr.files)) {
          subset.push(run)
        }
      }
    }
  }
  return { exact, subset }
}

// Compute rider heads that already failed as a singleton official train at `liveTip` (or at an ancestor base
// separated only by disjoint Bakery-landed normal trains), excluding legacy writer-metadata-only failures.
function quarantinedSingletonRiderHeads(
  db: DatabaseSync,
  repo: string,
  liveTip: string,
  pulls: readonly PullSummary[],
): Set<string> {
  const quarantined = new Set<string>()
  const pullByNum = new Map(pulls.map((p) => [p.number, p]))
  const rows = db
    .prepare("SELECT id, payload FROM train_runs WHERE repo=? AND state='failed' ORDER BY id DESC LIMIT 100")
    .all(repo) as { id: number; payload: string }[]
  for (const row of rows) {
    const run = { ...(JSON.parse(row.payload) as TrainRun), id: Number(row.id) }
    if (run.riders.length !== 1) continue
    // Allow legacy non-conventional title recovery to be evaluated by findPriorFailedTrains rather than pre-quarantining.
    const recordedFailed = extractFailedCheckNames(run)
    const potentiallyLegacyMetadataOnly =
      (run.titleFormatVersion ?? 1) < TRAIN_TITLE_FORMAT_VERSION &&
      run.recoveredFromWriterMetadataFailureOf == null &&
      recordedFailed.length > 0 &&
      recordedFailed.every(isWriterMetadataCheckName) &&
      !hasAnyRecoveryAttemptFor(db, repo, run.id)
    if (potentiallyLegacyMetadataOnly) continue
    const only = run.riders[0]
    const pr = pullByNum.get(only.number)
    if (!pr || pr.head.toLowerCase() !== only.head.toLowerCase()) continue
    const sameBase = run.baseSha.toLowerCase() === liveTip.toLowerCase()
    const acrossDisjoint =
      !sameBase &&
      Boolean(pr.files?.length && isDisjointLandedTrainChain(db, repo, run.baseSha, liveTip, pr.files))
    if (sameBase || acrossDisjoint) {
      quarantined.add(`${only.number}:${only.head.toLowerCase()}`)
    }
  }
  return quarantined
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
    const pipelineDepth = Math.max(1, Math.min(12, policy.trainPipelineDepth ?? 1))
    const maxTrainSize = Math.max(1, Math.min(16, policy.trainMaxSize ?? 8))
    const continuousLanding = policy.trainContinuousLanding === true
    const bisectOnFailure = policy.trainBisectOnFailure !== false
    const branchPrefix = policy.deferredCheckPolicy?.trainBranchPrefix ?? 'train/'
    const activeList = activeTrainRuns(db, repo)
    const active = activeList[0] ?? null
    const downstream = activeList.slice(1)
    let cachedPredCheck: Promise<PredecessorShaFailure | null> | undefined
    const checkPredecessorOnce = (tipSha: string) => {
      if (!deps.predecessorFailureCheck) return Promise.resolve(null)
      if (!cachedPredCheck) cachedPredCheck = deps.predecessorFailureCheck(tipSha)
      return cachedPredCheck
    }

    function recordTrainTelemetry(
      kind: 'train_staged' | 'train_landed' | 'train_failed' | 'train_superseded' | 'integration_hold',
      payload: Record<string, unknown>,
    ) {
      try {
        if (kind === 'integration_hold') {
          recordHold(db, repo, {
            batchId: payload.trainId != null ? `train:${payload.trainId}` : undefined,
            head: typeof payload.head === 'string' ? payload.head : undefined,
            reason: typeof payload.reason === 'string' ? payload.reason : 'target_ci_concurrency_queue',
            state: 'train_hold',
          })
        } else {
          recordEvent(db, repo, kind, payload)
        }
      } catch {
        // Best-effort telemetry recording.
      }
    }

    async function abortSingleRun(
      run: TrainRun,
      reason: string,
      opts?: { superseded?: boolean },
    ): Promise<void> {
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
      if (opts?.superseded) {
        recordTrainTelemetry('train_superseded', {
          trainId: run.id,
          trainNumber: run.trainNumber ?? run.id,
          riderCount: run.riders.length,
          reason,
        })
      }
    }

    async function abortDownstreamRuns(runs: readonly TrainRun[], reason: string): Promise<void> {
      for (let i = runs.length - 1; i >= 0; i--) {
        await abortSingleRun(runs[i], reason, { superseded: true })
      }
    }

    async function abortAndCleanup(run: TrainRun, reason: string): Promise<StepTrainResult> {
      await abortDownstreamRuns(downstream, `upstream_train_aborted:${reason}`)
      await abortSingleRun(run, reason)
      return { action: 'aborted_train', run, reason }
    }

    function computeApproveToLandMs(run: TrainRun, landedAt: number): number | undefined {
      const approvalTimes = run.riders
        .map((r) => r.approvalAt)
        .filter((t) => Number.isFinite(t) && t > 0 && t <= landedAt)
      if (!approvalTimes.length) return undefined
      const latestApproval = Math.max(...approvalTimes)
      return Math.max(0, landedAt - latestApproval)
    }

    let newNormalTrainsStagedThisStep = 0
    async function stageOneTrain(
      currentActive: readonly TrainRun[],
    ): Promise<{ staged: StepTrainResult } | { idleReason: string; yieldedToDirect?: boolean }> {
      const trackedPullNumbers = new Set(
        currentActive.map((r) => r.trainPullNumber).filter((n): n is number => typeof n === 'number'),
      )
      const foreignTrainPr = overview.pulls.find(
        (p) => isOfficialTrainPull(p.source, branchPrefix, policy) && !trackedPullNumbers.has(p.number),
      )
      if (foreignTrainPr) {
        return { idleReason: `existing_official_train_pull_open:#${foreignTrainPr.number}` }
      }
      if (currentActive.length >= pipelineDepth) {
        return { idleReason: 'pipeline_depth_full' }
      }
      const isSpeculative = currentActive.length > 0
      const liveTip = git.tip()
      if (liveTip !== overview.main.sha) {
        return { idleReason: 'Target branch tip moved during train staging; will retry on next tick.' }
      }
      const mainFailing = overview.main.state === 'failed' || overview.main.state === 'cancelled'
      const allowOwnPendingTip =
        continuousLanding && overview.main.state === 'pending' && isOwnLandedTrainTip(db, repo, liveTip)
      if (overview.main.state === 'pending' && allowOwnPendingTip) {
        const predFailure = await checkPredecessorOnce(liveTip)
        if (predFailure) {
          return { idleReason: `predecessor_sha_failed:${predFailure.sha.slice(0, 7)}` }
        }
      }
      if (isSpeculative) {
        if (currentActive.some((r) => r.repair || r.bisectGroupId != null)) {
          return { idleReason: 'no_speculative_stacking_behind_repair_or_bisect' }
        }
        if (mainFailing || (overview.main.state !== 'passed' && !allowOwnPendingTip)) {
          return { idleReason: 'main_not_eligible_for_speculative_train' }
        }
      }

      const alreadyLandedHeads = landedRiderHeadSet(db, repo)
      const quarantinedHeads = quarantinedSingletonRiderHeads(db, repo, liveTip, overview.pulls)

      // Check pending binary bisection halves FIRST when running at front on liveTip (never speculative).
      // Preserve pending right halves when liveTip advanced strictly via disjoint Bakery-landed normal trains
      // (e.g. the clean left half landing) so O(log N) fault isolation never drags innocent waiting PRs back in.
      let selectedRiderNumbers: { number: number; head: string }[] | null = null
      let bisectGroupId: number | undefined
      const pendingBisects = listPendingBisects(db, repo)
      if (pendingBisects.length > 0) {
        if (isSpeculative) {
          return { idleReason: 'bisect_pending_wait_for_front' }
        }
        for (const row of pendingBisects) {
          const sameBase = row.baseSha.toLowerCase() === liveTip.toLowerCase()
          if (overview.main.state !== 'passed' && !allowOwnPendingTip) {
            return { idleReason: 'main_not_green' }
          }
          const validHalf: { number: number; head: string }[] = []
          for (const entry of row.riders) {
            const pr = overview.pulls.find((p) => p.number === entry.number)
            if (
              !pr ||
              pr.head.toLowerCase() !== entry.head.toLowerCase() ||
              pr.base.toLowerCase() !== liveTip.toLowerCase() ||
              pr.target !== overview.branch ||
              pr.draft ||
              isExcludedPull(pr.labels, policy) ||
              pr.mergeable !== 'MERGEABLE' ||
              pr.review === 'CHANGES_REQUESTED' ||
              pr.train?.fast !== 'passed' ||
              pr.train?.previousFailure ||
              !pr.files?.length ||
              (!sameBase && !isDisjointLandedTrainChain(db, repo, row.baseSha, liveTip, pr.files)) ||
              alreadyLandedHeads.has(`${pr.number}:${pr.head.toLowerCase()}`) ||
              quarantinedHeads.has(`${pr.number}:${pr.head.toLowerCase()}`) ||
              authority.truncatedPulls.includes(pr.number) ||
              !approval(pr, authority.approvals)
            ) {
              continue
            }
            validHalf.push({ number: pr.number, head: pr.head })
          }
          if (!validHalf.length) {
            markBisectState(db, row.id, 'obsolete')
            continue
          }
          selectedRiderNumbers = validHalf
          bisectGroupId = row.id
          break
        }
      }

      if (!selectedRiderNumbers) {
        const inFlightNumbers = new Set(currentActive.flatMap((r) => r.riders.map((x) => x.number)))
        if (isSpeculative && currentActive[0]?.trainHead) {
          for (const n of deferredSpeculativeRiderNumbers(db, repo, currentActive[0].trainHead)) {
            inFlightNumbers.add(n)
          }
        }
        const upstreamFiles = new Set(
          currentActive.flatMap((r) => (r.touchedFiles ?? []).map((f) => f.trim().toLowerCase())),
        )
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
            quarantinedRiderHeads: quarantinedHeads,
            excludeNumbers: inFlightNumbers,
            ...(isSpeculative ? { excludeFiles: upstreamFiles, excludeAlone: true } : {}),
            maxTrainSize,
            allowOwnPendingTip,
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
          const quarantinedNote = planned.out.find((o) => o.reason === 'prior_singleton_train_failure')
          return {
            idleReason: landedNote
              ? `rider_head_already_landed_via_train:#${landedNote.number}`
              : quarantinedNote
                ? `train_combination_already_failed:singleton:#${quarantinedNote.number}`
                : authority.unverifiableActors.length
                  ? 'No eligible train; unverifiable actor authorization on ' + authority.unverifiableActors.join(', ')
                  : 'No independently approved train ready.',
          }
        }
        selectedRiderNumbers = planned.trains[0].map((e) => ({ number: e.number, head: e.head }))
      }

      const isRepair = !isSpeculative && mainFailing
      if (
        !isRepair &&
        (deps.suppressNewNormalTrainStaging ||
          (deps.maxNewNormalTrains !== undefined && newNormalTrainsStagedThisStep >= deps.maxNewNormalTrains))
      ) {
        return { idleReason: 'direct_queue_turn_yield', yieldedToDirect: true }
      }
      const riders: TrainRiderRecord[] = []
      const touchedFileSet = new Set<string>()
      for (const entry of selectedRiderNumbers) {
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
        for (const f of pr.files ?? []) touchedFileSet.add(f)
        riders.push({
          number: pr.number,
          ...(typeof pr.title === 'string' && pr.title.trim() ? { title: pr.title.trim() } : {}),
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

      // Prevent infinite CI-burn / PR-spam retry loops: refuse to re-stage an identical failed (baseSha, riders)
      // combination until either a rider pushes a new head or baseSha advances — EXCEPT a strictly bounded
      // 1-time recovery when live GitHub evidence proves the sole prior failure was Bakery's own legacy
      // non-conventional PR title (`train(<N>): ...`) with zero product/test check failures.
      const priorFailedMatches = findPriorFailedTrains(db, repo, liveTip, riders, overview.pulls)
      let recoveredFromWriterMetadataFailureOf: number | undefined
      if (priorFailedMatches.subset.length > 0) {
        const blocking = priorFailedMatches.subset[0]
        if (bisectGroupId != null) markBisectState(db, bisectGroupId, 'obsolete')
        return {
          idleReason: `train_combination_already_failed:train#${blocking.trainNumber ?? blocking.id}:${riderSignature(riders)}`,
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
          if (bisectGroupId != null) markBisectState(db, bisectGroupId, 'obsolete')
          return {
            idleReason: `train_combination_already_failed:train#${blockingRun.trainNumber ?? blockingRun.id}:${riderSignature(riders)}`,
          }
        }
        const candidatePrior = priorFailedMatches.exact[0]
        const eligible = await verifyLegacyWriterMetadataRecovery(db, repo, candidatePrior, {
          get,
          root,
          readHeadChecks,
        })
        if (!eligible) {
          if (bisectGroupId != null) markBisectState(db, bisectGroupId, 'obsolete')
          return {
            idleReason: `train_combination_already_failed:train#${candidatePrior.trainNumber ?? candidatePrior.id}:${riderSignature(riders)}`,
          }
        }
        recoveredFromWriterMetadataFailureOf = candidatePrior.id
      }

      if (bisectGroupId != null) markBisectState(db, bisectGroupId, 'staged')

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
      const parentRun = isSpeculative ? currentActive[currentActive.length - 1] : undefined
      const assembleBase = parentRun ? parentRun.trainHead : liveTip
      const touchedFiles = [...touchedFileSet].sort()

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
        ...(parentRun ? { parentTrainId: parentRun.id, parentHead: parentRun.trainHead, speculative: true } : {}),
        ...(touchedFiles.length ? { touchedFiles } : {}),
        ...(bisectGroupId != null ? { bisectGroupId } : {}),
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
        let effectiveAssembleBase = assembleBase
        if (parentRun) {
          if (git.anchorSpeculativeBase) {
            effectiveAssembleBase = git.anchorSpeculativeBase(liveTip, parentRun.trainHead)
          } else if (git.hasAncestor && !git.hasAncestor(liveTip, parentRun.trainHead)) {
            throw Error('speculative_base_anchor_required')
          }
        }
        const trainHead = git.assembleTrain(effectiveAssembleBase, riders, nextTrainNumber)
        placeholder.trainHead = trainHead
        updateTrainRun(db, placeholder)
        git.pushNewBranch(trainBranch, trainHead)
        placeholder.pushedByUs = true
        updateTrainRun(db, placeholder)

        const bodyLines = [
          parentRun
            ? `Automated official Bakery single-writer speculative train #${nextTrainNumber} (stacked on train #${parentRun.trainNumber ?? parentRun.id} \`${parentRun.trainHead.slice(0, 7)}\`) targeting \`${overview.branch}\` (\`${liveTip.slice(0, 7)}\`).`
            : `Automated official Bakery single-writer train #${nextTrainNumber} targeting \`${overview.branch}\` (\`${liveTip.slice(0, 7)}\`).`,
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
        recordTrainTelemetry('train_staged', {
          trainId: placeholder.id,
          trainNumber: nextTrainNumber,
          trainPullNumber: opened.number,
          riderCount: riders.length,
          speculative: isSpeculative,
          repair: isRepair,
          ...(bisectGroupId != null ? { bisectGroupId } : {}),
        })
        if (!isRepair) newNormalTrainsStagedThisStep += 1
        return {
          staged: {
            action: 'staged_train',
            run: placeholder,
            pipelineActive: currentActive.length + 1,
          },
        }
      } catch (error) {
        // Only CAS-delete remote refs that WE created (`pushedByUs === true`), never pre-existing refs!
        if (placeholder.pushedByUs && placeholder.trainHead)
          git.deleteRemoteBranch(trainBranch, placeholder.trainHead)
        placeholder.state = 'aborted'
        placeholder.reason = error instanceof Error ? error.message : String(error)
        updateTrainRun(db, placeholder)
        return {
          staged: { action: 'aborted_train', run: placeholder, reason: placeholder.reason },
        }
      }
    }

    const riderGraceMs = Math.max(
      0,
      Math.min(300_000, deps.riderPropagationGraceMs ?? RIDER_TRANSIENT_PROPAGATION_GRACE_MS),
    )
    const nowFn = deps.now ?? Date.now

    async function pruneUnhealthyDownstream(frontHead: string, currentLiveTip: string): Promise<void> {
      if (!downstream.length) return
      const snapshots = await Promise.all(
        downstream.map(async (d) => {
          if (!d.trainPullNumber) return { pr: null, checks: null, prErr: false, checksErr: false }
          const [prRes, checksRes] = await Promise.all([
            get(root + '/pulls/' + d.trainPullNumber).then(
              (pr) => ({ pr, err: false }),
              () => ({ pr: null, err: true }),
            ),
            readHeadChecks(d.trainHead).then(
              (checks) => ({ checks, err: false }),
              () => ({ checks: null, err: true }),
            ),
          ])
          return { pr: prRes.pr, checks: checksRes.checks, prErr: prRes.err, checksErr: checksRes.err }
        }),
      )
      for (let i = 0; i < downstream.length; i++) {
        const d = downstream[i]
        const snap = snapshots[i]
        if (!d.trainPullNumber) {
          await abortDownstreamRuns(downstream.slice(i), 'downstream_missing_train_pull')
          return
        }
        if (!snap.prErr) {
          const dPr = snap.pr
          if (!dPr || dPr.state !== 'open') {
            await abortDownstreamRuns(downstream.slice(i), 'downstream_train_closed_externally')
            return
          }
          if (
            String(dPr.head?.sha ?? '') !== d.trainHead ||
            String(dPr.head?.ref ?? '') !== d.trainBranch ||
            String(dPr.base?.ref ?? '') !== d.targetBranch
          ) {
            await abortDownstreamRuns(downstream.slice(i), 'downstream_train_ref_moved')
            return
          }
        }
        let dTransient: { subreason: 'mergeable_unknown' | 'base_propagation_lag'; riderNumber: number } | null = null
        for (const rider of d.riders) {
          const livePr = overview.pulls.find((p) => p.number === rider.number)
          const status = classifyTrainRiderStatus({
            rider,
            livePr,
            expectedBase: rider.base,
            checkBase: false,
            allowedLagBases: [],
            isRepair: d.repair,
            policy,
            authority,
          })
          if (status.status === 'definitive') {
            await abortDownstreamRuns(downstream.slice(i), `downstream_${status.reason}`)
            return
          }
          if (status.status === 'transient' && !dTransient) {
            dTransient = { subreason: status.subreason, riderNumber: status.riderNumber }
          }
        }
        if (dTransient) {
          const checkNow = nowFn()
          const sameWaitTip =
            d.transientRiderWaitSince !== undefined &&
            d.transientRiderWaitBaseSha?.toLowerCase() === currentLiveTip.toLowerCase()
          const waitSince = sameWaitTip ? d.transientRiderWaitSince! : checkNow
          const waitedMs = Math.max(0, checkNow - waitSince)
          if (waitedMs >= riderGraceMs) {
            await abortDownstreamRuns(
              downstream.slice(i),
              `downstream_rider_invalidated:#${dTransient.riderNumber}:${dTransient.subreason}_timeout`,
            )
            return
          }
          if (
            d.transientRiderWaitSince !== waitSince ||
            d.transientRiderWaitReason !== dTransient.subreason ||
            d.transientRiderWaitBaseSha !== currentLiveTip
          ) {
            d.transientRiderWaitSince = waitSince
            d.transientRiderWaitReason = dTransient.subreason
            d.transientRiderWaitBaseSha = currentLiveTip
            updateTrainRun(db, d)
          }
        } else if (
          d.transientRiderWaitSince !== undefined ||
          d.transientRiderWaitReason !== undefined ||
          d.transientRiderWaitBaseSha !== undefined
        ) {
          delete d.transientRiderWaitSince
          delete d.transientRiderWaitReason
          delete d.transientRiderWaitBaseSha
          updateTrainRun(db, d)
        }
        if (!snap.checksErr && snap.checks) {
          const dFailing = snap.checks.problems.filter(
            (p) => !['pending', 'success', 'neutral', 'skipped'].includes(p.result.toLowerCase()),
          )
          if (dFailing.length) {
            // Defer ONLY this failing downstream train's riders while `frontHead` remains in flight
            // so clean siblings behind it are never blamed and never cause an infinite PR-spam re-stage loop.
            await abortDownstreamRuns(downstream.slice(i + 1), 'upstream_speculative_train_aborted')
            d.failedWhileFrontHead = frontHead
            await abortSingleRun(d, 'downstream_train_failed_while_upstream_pending', { superseded: true })
            return
          }
        }
      }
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
          recordTrainTelemetry('train_landed', {
            trainId: active.id,
            trainNumber: active.trainNumber ?? active.id,
            trainPullNumber: active.trainPullNumber,
            riderCount: active.riders.length,
            mergeMethod,
            mergeSha,
            stageToLandMs: Math.max(0, now - active.createdAt),
            ...(computeApproveToLandMs(active, now) !== undefined
              ? { approveToLandMs: computeApproveToLandMs(active, now) }
              : {}),
            recovered: true,
          })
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
      if (
        String(liveTrainPr.head?.sha ?? '') !== active.trainHead ||
        String(liveTrainPr.head?.ref ?? '') !== active.trainBranch ||
        String(liveTrainPr.base?.ref ?? '') !== active.targetBranch
      ) {
        return abortAndCleanup(active, 'train_ref_moved_externally')
      }
      const liveTip = git.tip()
      let promotedFromSpeculative = false
      let promotedParentBaseSha: string | undefined
      let overviewMainPropagationLag = false
      if (active.parentTrainId != null) {
        // Speculative front train whose parent should have just landed: prove exact-tree equivalence
        // (`tree(merge(liveTip, active.trainHead)) === tree(active.trainHead)`) before promoting!
        const parent = getTrainRunById(db, active.parentTrainId)
        if (!parent || parent.state !== 'landed' || !parent.mergeSha) {
          return abortAndCleanup(active, 'speculative_parent_not_landed')
        }
        if (liveTip.toLowerCase() !== parent.mergeSha.toLowerCase()) {
          return abortAndCleanup(active, 'base_moved')
        }
        if (overview.main.sha.toLowerCase() !== parent.mergeSha.toLowerCase()) {
          if (overview.main.sha.toLowerCase() === parent.baseSha.toLowerCase()) {
            // Verifiable GraphQL read-replica lag showing exact pre-merge parent.baseSha while git tip is parent.mergeSha.
            overviewMainPropagationLag = true
          } else {
            return abortAndCleanup(active, 'base_moved')
          }
        }
        if (!git.verifyMergeTreeMatches || !git.verifyMergeTreeMatches(liveTip, active.trainHead)) {
          return abortAndCleanup(active, 'speculative_tree_mismatch')
        }
        promotedFromSpeculative = true
        promotedParentBaseSha = parent.baseSha
      } else if (liveTip !== active.baseSha || overview.main.sha !== active.baseSha) {
        return abortAndCleanup(active, 'base_moved')
      }

      const allowOwnPendingTip =
        continuousLanding && overview.main.state === 'pending' && isOwnLandedTrainTip(db, repo, liveTip)
      if (active.repair && overview.main.state !== 'failed' && overview.main.state !== 'cancelled') {
        return abortAndCleanup(active, 'main_no_longer_failing')
      }
      if (
        !active.repair &&
        overview.main.state !== 'passed' &&
        !allowOwnPendingTip &&
        !(overviewMainPropagationLag && overview.main.state !== 'failed' && overview.main.state !== 'cancelled')
      ) {
        return abortAndCleanup(active, 'main_not_green')
      }
      // Verify every rider still exists, is unchanged, non-draft, non-excluded, untargeted/unmoved, mergeable,
      // holds fresh independent authority, and (for repair trains) proves full CI on exact head.
      // Scan ALL riders for definitive hazards BEFORE returning a bounded transient propagation wait.
      const transientRiders: { subreason: 'mergeable_unknown' | 'base_propagation_lag'; riderNumber: number }[] = []
      for (const rider of active.riders) {
        const expectedBase =
          promotedFromSpeculative && (!rider.target || rider.target === overview.branch)
            ? liveTip
            : rider.base
        const livePr = overview.pulls.find((p) => p.number === rider.number)
        const allowedLagBases =
          promotedFromSpeculative && (!rider.target || rider.target === overview.branch)
            ? [rider.base, ...(promotedParentBaseSha ? [promotedParentBaseSha] : [])]
            : []
        const riderStatus = classifyTrainRiderStatus({
          rider,
          livePr,
          expectedBase,
          checkBase: true,
          allowedLagBases,
          isRepair: active.repair,
          policy,
          authority,
        })
        if (riderStatus.status === 'definitive') {
          return abortAndCleanup(active, riderStatus.reason)
        }
        if (riderStatus.status === 'transient') {
          transientRiders.push({ subreason: riderStatus.subreason, riderNumber: riderStatus.riderNumber })
        }
      }
      if (overviewMainPropagationLag || transientRiders.length) {
        const checkNow = nowFn()
        const sameWaitTip =
          active.transientRiderWaitSince !== undefined &&
          active.transientRiderWaitBaseSha?.toLowerCase() === liveTip.toLowerCase()
        const waitSince = sameWaitTip ? active.transientRiderWaitSince! : checkNow
        const waitedMs = Math.max(0, checkNow - waitSince)
        const primaryRider = transientRiders[0]
        const waitReason = primaryRider
          ? `${primaryRider.subreason}:#${primaryRider.riderNumber}`
          : 'main_overview_propagation_lag'
        if (waitedMs >= riderGraceMs) {
          const timeoutReason = primaryRider
            ? `rider_invalidated:#${primaryRider.riderNumber}:${primaryRider.subreason}_timeout`
            : 'main_overview_propagation_timeout'
          return abortAndCleanup(active, timeoutReason)
        }
        if (
          active.transientRiderWaitSince !== waitSince ||
          active.transientRiderWaitReason !== waitReason ||
          active.transientRiderWaitBaseSha !== liveTip
        ) {
          active.transientRiderWaitSince = waitSince
          active.transientRiderWaitReason = waitReason
          active.transientRiderWaitBaseSha = liveTip
          updateTrainRun(db, active)
        }
        await pruneUnhealthyDownstream(active.trainHead, liveTip)
        return {
          action: 'waiting_rider_propagation',
          run: active,
          reason: waitReason,
          riders: transientRiders.map((r) => r.riderNumber),
          waitedMs,
          graceMs: riderGraceMs,
          pipelineActive: activeTrainRuns(db, repo).length,
        }
      }
      if (
        active.transientRiderWaitSince !== undefined ||
        active.transientRiderWaitReason !== undefined ||
        active.transientRiderWaitBaseSha !== undefined
      ) {
        delete active.transientRiderWaitSince
        delete active.transientRiderWaitReason
        delete active.transientRiderWaitBaseSha
        if (!promotedFromSpeculative) updateTrainRun(db, active)
      }
      if (promotedFromSpeculative) {
        active.baseSha = liveTip
        active.speculative = false
        delete active.parentTrainId
        delete active.parentHead
        for (const rider of active.riders) {
          if (!rider.target || rider.target === overview.branch) rider.base = liveTip
        }
        updateTrainRun(db, active)
      }

      const headChecks = await readHeadChecks(active.trainHead)
      const requiredChecks = new Set<string>(policy.requiredPrChecks ?? [])
      if (policy.deferredCheckPolicy?.checkName) requiredChecks.add(policy.deferredCheckPolicy.checkName)

      const failingProblems = headChecks.problems.filter(
        (p) => !['pending', 'success', 'neutral', 'skipped'].includes(p.result.toLowerCase()),
      )
      if (failingProblems.length) {
        const failingChecks = [...new Set(failingProblems.map((p) => p.name))]
        await abortDownstreamRuns(downstream, 'upstream_train_failed')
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
        let bisected = false
        const isMetadataOnly = failingChecks.length > 0 && failingChecks.every(isWriterMetadataCheckName)
        if (active.riders.length > 1 && bisectOnFailure && !isMetadataOnly) {
          active.bisectedInto = enqueueBisectSplit(db, repo, active.baseSha, active.id, active.riders)
          bisected = true
        }
        updateTrainRun(db, active)
        recordTrainTelemetry('train_failed', {
          trainId: active.id,
          trainNumber: active.trainNumber ?? active.id,
          riderCount: active.riders.length,
          bisected,
          failingChecks,
        })
        return { action: 'failed_train', run: active, failingChecks, ...(bisected ? { bisected: true } : {}) }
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
        await pruneUnhealthyDownstream(active.trainHead, liveTip)
        const refreshedActive = activeTrainRuns(db, repo)
        if (refreshedActive.length < pipelineDepth && !active.repair) {
          const nextStage = await stageOneTrain(refreshedActive)
          if ('staged' in nextStage) return nextStage.staged
        }
        return {
          action: 'waiting_train_ci',
          run: active,
          pendingChecks: [...new Set(pendingProblems.map((p) => p.name))],
          missingRequiredChecks,
          pipelineActive: activeTrainRuns(db, repo).length,
        }
      }
      if (liveTrainPr.mergeable === false) {
        return abortAndCleanup(active, 'train_pull_conflicting')
      }

      if (!active.repair && overview.main.state === 'pending' && allowOwnPendingTip) {
        const predFailure = await checkPredecessorOnce(liveTip)
        if (predFailure) {
          const holdReason = `predecessor_sha_failed:${predFailure.sha.slice(0, 7)}`
          recordTrainTelemetry('integration_hold', {
            reason: holdReason,
            trainId: active.id,
            trainNumber: active.trainNumber ?? active.id,
          })
          return {
            action: 'held_train_concurrency',
            run: active,
            reason: holdReason,
            pipelineActive: activeTrainRuns(db, repo).length,
          }
        }
      }
      if (pendingAdvanceCheck) {
        const queueCheck = await pendingAdvanceCheck(active.baseSha, { repair: active.repair })
        if (!queueCheck.safeToAdvance) {
          const holdReason = queueCheck.reason ?? 'target_ci_concurrency_queue'
          recordTrainTelemetry('integration_hold', {
            reason: holdReason,
            trainId: active.id,
            trainNumber: active.trainNumber ?? active.id,
          })
          await pruneUnhealthyDownstream(active.trainHead, liveTip)
          const refreshedActive = activeTrainRuns(db, repo)
          if (refreshedActive.length < pipelineDepth && !active.repair) {
            const nextStage = await stageOneTrain(refreshedActive)
            if ('staged' in nextStage) return nextStage.staged
          }
          return {
            action: 'held_train_concurrency',
            run: active,
            reason: holdReason,
            pipelineActive: activeTrainRuns(db, repo).length,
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
      recordTrainTelemetry('train_landed', {
        trainId: active.id,
        trainNumber: active.trainNumber ?? active.id,
        trainPullNumber: active.trainPullNumber,
        riderCount: active.riders.length,
        mergeMethod,
        mergeSha: merged.sha,
        stageToLandMs: Math.max(0, now - active.createdAt),
        ...(computeApproveToLandMs(active, now) !== undefined
          ? { approveToLandMs: computeApproveToLandMs(active, now) }
          : {}),
      })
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

    // No active trains: stage the first train (bisect half if pending, otherwise planned train).
    const stagedResult = await stageOneTrain([])
    if ('staged' in stagedResult) return stagedResult.staged
    if (stagedResult.yieldedToDirect) {
      return { action: 'yielded_to_direct_queue', reason: stagedResult.idleReason }
    }
    return { action: 'idle', reason: stagedResult.idleReason }
  })
}
