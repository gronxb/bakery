import { execFile, execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  CandidateInvalidError,
  MergeConflictError,
  hasNonDefectBlockDiagnostic,
  normalizeComparablePath,
  normalizeFailureLocationFile,
  slotLabel,
  type Batch,
  type BisectReproHint,
  type Candidate,
  type Receipt,
  type candidates,
} from './candidates.ts'
export { normalizeFailureLocationFile } from './candidates.ts'
import { pathMatches, type Claim } from './queue.ts'
import { fleetRoleSchema, repoPolicyFields, resolveGates } from './repoPolicy.ts'
import { slotHost } from './telemetry.ts'

const execFileAsync = promisify(execFile)

function listTmpPacks(packDir: string): string[] {
  try {
    return readdirSync(packDir).filter((name) => /^tmp_(?:pack|idx)_/.test(name))
  } catch {
    return []
  }
}

// Strictly age-based cleanup (mtime age >= timeout + 15s) so concurrent git fetches across
// separate OS processes (bakery-host and bakery-integrate) can never unlink each other's live tmp_pack.
function pruneTmpPacks(packDir: string, minAgeMs: number, nowMs = Date.now()): string[] {
  const removed: string[] = []
  for (const name of listTmpPacks(packDir)) {
    const file = join(packDir, name)
    try {
      const info = lstatSync(file)
      if (!info.isFile() || info.isSymbolicLink()) continue
      if (nowMs - info.mtimeMs < minAgeMs) continue
      unlinkSync(file)
      removed.push(name)
    } catch {
      // Best-effort cleanup; ignore ENOENT or concurrent unlink.
    }
  }
  return removed
}

export type GitStage =
  | 'ls_remote'
  | 'fetch_candidate'
  | 'fetch_target'
  | 'inspect_commit'
  | 'push_stage'
  | 'push_advance'
  | 'writer_lock'

export class GitTransientError extends Error {
  readonly stage: GitStage
  readonly code: 'git_timeout' | 'git_network' | 'writer_lock_busy'
  readonly retryableSameRequest: boolean
  readonly retryAfterSec: number
  constructor(options: {
    stage: GitStage
    code: 'git_timeout' | 'git_network' | 'writer_lock_busy'
    retryableSameRequest: boolean
    retryAfterSec?: number
    message: string
  }) {
    super(options.message)
    this.name = 'GitTransientError'
    this.stage = options.stage
    this.code = options.code
    this.retryableSameRequest = options.retryableSameRequest
    this.retryAfterSec = options.retryAfterSec ?? 5
  }
}

const transientGitNetRe =
  /could not resolve host|connection reset|connection refused|couldn't connect to server|failed to connect|recv failure|empty reply from server|operation timed out|timed out|early eof|rpc failed|remote end hung up unexpectedly|http\/2 stream|ssl_connect|gnutls_handshake|the requested url returned error:\s*50[234]/i

export function classifyGitError(stage: GitStage, error: unknown, retryableSameRequest: boolean): Error {
  if (error instanceof GitTransientError) return error
  const err = error as { code?: unknown; killed?: unknown; signal?: unknown; stderr?: unknown; message?: unknown }
  const isTimeout = err?.code === 'ETIMEDOUT' || (err?.killed === true && err?.signal === 'SIGTERM')
  if (isTimeout) {
    return new GitTransientError({
      stage,
      code: 'git_timeout',
      retryableSameRequest,
      retryAfterSec: 5,
      message: retryableSameRequest
        ? `Coordinator git timed out during ${stage} before recording any change. Safe to retry the exact same request.`
        : `Coordinator git timed out during ${stage}. Reconcile before retrying.`,
    })
  }
  const diag = [typeof err?.stderr === 'string' ? err.stderr : '', typeof err?.message === 'string' ? err.message : ''].join('\n')
  if (transientGitNetRe.test(diag)) {
    return new GitTransientError({
      stage,
      code: 'git_network',
      retryableSameRequest,
      retryAfterSec: 5,
      message: retryableSameRequest
        ? `Coordinator git network error during ${stage} before recording any change. Safe to retry the exact same request.`
        : `Coordinator git network error during ${stage}. Reconcile before retrying.`,
    })
  }
  return error instanceof Error ? error : Error(String(error))
}

const sha = z.string().regex(/^[a-f0-9]{40}$/)
export const fleetRole = fleetRoleSchema
export type FleetRole = z.infer<typeof fleetRole>

const config = z.object({
  repo: z.string(),
  directory: z.string(),
  remote: z.string(),
  target: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/),
  maxBatchSize: z.number().int().min(1).max(8).optional(),
  pipelineDepth: z.number().int().min(1).max(12).optional(),
  maxPendingCandidates: z.number().int().min(1).max(64).optional(),
  maxConcurrentMainRuns: z.number().int().min(1).max(20).optional(),
  continuousLanding: z.boolean().optional(),
  autoReapExpiredChecks: z.boolean().optional(),
  maxAutoRework: z.number().int().min(0).max(3).optional(),
  ...repoPolicyFields,
  devices: z.record(z.string(), z.string().min(1)).optional(),
  tokens: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  workers: z.record(z.string(), z.array(fleetRole).min(1)).optional(),
})
export type FleetConfig = z.infer<typeof config>

export function fleetConfig(repo: string): FleetConfig {
  const path = process.env.BAKERY_FLEET_FILE
  if (!path) throw Error('Configure a dedicated fleet coordinator first.')
  const value = config.parse(JSON.parse(readFileSync(path, 'utf8')))
  const normalized = repo.toLowerCase()
  const allowedRemotes = [
    'git@github.com:' + value.repo + '.git',
    'https://github.com/' + value.repo + '.git',
  ]
  if (
    value.repo.toLowerCase() !== normalized ||
    !isAbsolute(value.directory) ||
    !(isAbsolute(value.remote) || allowedRemotes.includes(value.remote))
  )
    throw Error('Fleet repository mismatch.')
  return value
}

export function isCoreScope(
  paths: readonly string[],
  devices: readonly string[],
  corePaths: readonly string[] = [],
) {
  if (devices.length > 0) return true
  return paths.some((p) =>
    corePaths.some((cp) => p === cp || p.startsWith(cp + '/') || cp.startsWith(p + '/')),
  )
}

function pathsOverlap(a: readonly string[], b: readonly string[]) {
  return a.some((left) =>
    b.some((right) => left === right || left.startsWith(right + '/') || right.startsWith(left + '/')),
  )
}

function preservesVerifiers(
  currentAuthors: ReadonlySet<string>,
  nextAuthor: string,
  activeSlots?: readonly { slot: string; roles: readonly FleetRole[] }[],
  requiredGates: readonly string[] = resolveGates(),
) {
  if (!activeSlots?.length || currentAuthors.has(nextAuthor)) return true
  const nextAuthors = new Set([...currentAuthors, nextAuthor])
  for (const gate of requiredGates) {
    const hadVerifier = activeSlots.some((s) => s.roles.includes(gate) && !currentAuthors.has(slotLabel(s.slot)))
    if (!hadVerifier) continue
    const stillHasVerifier = activeSlots.some((s) => s.roles.includes(gate) && !nextAuthors.has(slotLabel(s.slot)))
    if (!stillHasVerifier) return false
  }
  return true
}

export function landingGit(
  { directory, remote, target }: FleetConfig,
  extraEnv: Record<string, string> = {},
  options?: { timeoutMs?: number },
) {
  const timeout = options?.timeoutMs ?? 45000
  const env = { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: '0' }
  const gitWithTimeout = (timeoutMs: number, ...args: string[]) =>
    execFileSync('git', ['--no-replace-objects', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
      cwd: directory,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: Math.min(timeout, timeoutMs),
      env,
    }).trimEnd()
  const git = (...args: string[]) => gitWithTimeout(timeout, ...args)

  const gitAsync = async (stage: GitStage, retryableSameRequest: boolean, ...args: string[]) => {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['--no-replace-objects', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args],
        {
          cwd: directory,
          encoding: 'utf8',
          timeout,
          env,
          maxBuffer: 16 * 1024 * 1024,
        },
      )
      return stdout.trimEnd()
    } catch (error) {
      throw classifyGitError(stage, error, retryableSameRequest)
    }
  }

  if (git('rev-parse', '--is-bare-repository') !== 'true') throw Error('Use a dedicated bare repository.')
  const ref = 'refs/heads/' + target
  const cacheRef = 'refs/bakery/cache/' + target
  git('check-ref-format', ref)
  git('check-ref-format', cacheRef)
  const packDir = join(directory, 'objects', 'pack')
  const orphanAgeMs = timeout + 15_000
  const cleanupStaleTmpPacks = (minAgeMs = orphanAgeMs, nowMs = Date.now()) =>
    pruneTmpPacks(packDir, minAgeMs, nowMs)

  // Local-only negotiation anchor ref (`refs/bakery/cache/<target>`) so git fetch advertises
  // `have <tip>` and transfers tiny delta packs instead of re-downloading full history.
  // Never touches `refs/heads/<target>` or remote refs.
  function anchorTip(commit: string) {
    const targetSha = sha.parse(commit)
    if (git('cat-file', '-t', targetSha) !== 'commit') throw Error('Expected a commit.')
    try {
      git('update-ref', cacheRef, targetSha)
    } catch {
      // Best-effort local negotiation anchor; never abort an integrate cycle on ref-lock contention.
    }
  }

  async function anchorTipIfNewerAsync(commit: string) {
    const targetSha = sha.parse(commit)
    let current = '0'.repeat(40)
    try {
      const existing = await gitAsync('inspect_commit', true, 'rev-parse', '--verify', '-q', cacheRef)
      if (sha.safeParse(existing).success) current = existing
    } catch {
      // Cache ref does not exist yet.
    }
    if (current === targetSha) return
    if (current !== '0'.repeat(40) && !(await hasAncestorAsync(current, targetSha))) return
    try {
      // Atomic compare-and-swap update; benign CAS races with another updater are safely ignored.
      await gitAsync('inspect_commit', true, 'update-ref', cacheRef, targetSha, current)
    } catch {
      // Best-effort local negotiation anchor.
    }
  }

  const tip = () => {
    try {
      return sha.parse(git('ls-remote', '--exit-code', remote, ref).split('\t')[0])
    } catch (error) {
      throw classifyGitError('ls_remote', error, true)
    }
  }

  const tipAsync = async () =>
    sha.parse((await gitAsync('ls_remote', true, 'ls-remote', '--exit-code', remote, ref)).split('\t')[0])

  function fetchCommit(head: string, stage: 'fetch_candidate' | 'fetch_target' = 'fetch_target') {
    sha.parse(head)
    try {
      git('fetch', '--no-tags', '--no-write-fetch-head', remote, head)
    } catch (error) {
      pruneTmpPacks(packDir, orphanAgeMs)
      throw classifyGitError(stage, error, true)
    }
    if (git('cat-file', '-t', head) !== 'commit') throw Error('Expected a commit.')
  }

  async function ensureLocalCommitAsync(
    commit: string,
    stage: 'fetch_candidate' | 'fetch_target' = 'fetch_target',
  ) {
    const targetSha = sha.parse(commit)
    try {
      if ((await gitAsync('inspect_commit', true, 'cat-file', '-t', targetSha)) === 'commit') return
    } catch {
      // Missing locally; fetch immutable commit object without holding any SQLite write lock.
    }
    try {
      await gitAsync(stage, true, 'fetch', '--no-tags', '--no-write-fetch-head', remote, targetSha)
    } catch (error) {
      pruneTmpPacks(packDir, orphanAgeMs)
      throw error
    }
    if ((await gitAsync('inspect_commit', true, 'cat-file', '-t', targetSha)) !== 'commit')
      throw Error('Expected a commit.')
  }

  function hasAncestor(ancestor: string, commit: string) {
    sha.parse(ancestor)
    sha.parse(commit)
    if (ancestor === commit) return true
    try {
      git('merge-base', '--is-ancestor', ancestor, commit)
      return true
    } catch {
      return false
    }
  }

  async function hasAncestorAsync(ancestor: string, commit: string) {
    sha.parse(ancestor)
    sha.parse(commit)
    if (ancestor === commit) return true
    try {
      await gitAsync('inspect_commit', true, 'merge-base', '--is-ancestor', ancestor, commit)
      return true
    } catch (error) {
      if (error instanceof GitTransientError) throw error
      return false
    }
  }

  function isAncestor(base: string, commit: string) {
    if (!hasAncestor(base, commit))
      throw Error('Base is not on the target branch. Rebuild on the current tip.')
  }

  async function isAncestorAsync(base: string, commit: string) {
    if (!(await hasAncestorAsync(base, commit)))
      throw Error('Base is not on the target branch. Rebuild on the current tip.')
  }

  function paths(base: string, head: string, claim: Claim) {
    const files = git('diff', '--no-renames', '--name-only', '-z', base, head, '--').split('\0').filter(Boolean)
    if (!files.length || files.some((file) => !claim.scope.paths.some((p) => file === p || file.startsWith(p + '/'))))
      throw new MergeConflictError('Empty or out-of-scope candidate.')
  }

  function inspect(source: string, claim: Claim, base: string) {
    ensureLocalCommit(source, 'fetch_candidate')
    const parents = git('show', '-s', '--format=%P', source)
    if (parents !== sha.parse(base)) throw Error('Submit one linear commit on the declared base.')
    paths(base, source, claim)
  }

  async function inspectAsync(source: string, claim: Claim, base: string) {
    await ensureLocalCommitAsync(source, 'fetch_candidate')
    const parents = await gitAsync('inspect_commit', true, 'show', '-s', '--format=%P', source)
    if (parents !== sha.parse(base)) throw Error('Submit one linear commit on the declared base.')
    const out = await gitAsync('inspect_commit', true, 'diff', '--no-renames', '--name-only', '-z', base, source, '--')
    const files = out.split('\0').filter(Boolean)
    if (!files.length || files.some((file) => !claim.scope.paths.some((p) => file === p || file.startsWith(p + '/'))))
      throw new MergeConflictError('Empty or out-of-scope candidate.')
    return files
  }

  function ensureLocalCommit(commit: string, stage: 'fetch_candidate' | 'fetch_target' = 'fetch_target') {
    const targetSha = sha.parse(commit)
    try {
      if (git('cat-file', '-t', targetSha) === 'commit') return
    } catch {
      // Missing locally; fetch from remote (network/auth errors propagate as plain/GitTransientError, never MergeConflictError).
    }
    fetchCommit(targetSha, stage)
  }

  function stack(c: Candidate, parent: string) {
    const source = sha.parse(c.source)
    ensureLocalCommit(source, 'fetch_candidate')
    const original = sha.parse(git('show', '-s', '--format=%P', source))
    if (original === parent) return source
    if (!hasAncestor(original, sha.parse(parent)))
      throw new MergeConflictError('Candidate base is not an ancestor of target.')
    let tree: string
    try {
      tree = sha.parse(git('merge-tree', '--write-tree', '--no-messages', parent, source).split('\n')[0])
    } catch {
      throw new MergeConflictError('merge_conflict')
    }
    paths(parent, tree, c.claim)
    const originalMsg = git('show', '-s', '--format=%B', source)
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .trim()
    const issueRefRe = new RegExp(`#${c.claim.number}(?:\\b|$)`)
    const message = originalMsg
      ? issueRefRe.test(originalMsg)
        ? originalMsg
        : `${originalMsg}\n\nRefs: #${c.claim.number}`
      : `chore: apply #${c.claim.number}`
    return sha.parse(git('commit-tree', tree, '-p', parent, '-m', message))
  }

  function stage(head: string) {
    try {
      git('push', remote, sha.parse(head) + ':refs/heads/bakery/check/' + head)
    } catch (error) {
      throw classifyGitError('push_stage', error, false)
    }
  }

  function prune(head: string): boolean {
    try {
      gitWithTimeout(10_000, 'push', remote, ':refs/heads/bakery/check/' + sha.parse(head))
      return true
    } catch {
      // Best-effort cleanup of stale verification refs.
      return false
    }
  }

  function listCheckRefs(): string[] {
    const out = gitWithTimeout(10_000, 'ls-remote', '--heads', remote, 'refs/heads/bakery/check/*')
    if (!out) return []
    const heads: string[] = []
    for (const line of out.split(/\r?\n/)) {
      const m = /^([a-f0-9]{40})\trefs\/heads\/bakery\/check\/([a-f0-9]{40})$/.exec(line.trim())
      if (m && m[1] === m[2]) heads.push(m[2])
    }
    return [...new Set(heads)]
  }

  function advance(parent: string, head: string, expectedCommits = 1) {
    sha.parse(parent)
    sha.parse(head)
    isAncestor(parent, head)
    if (git('rev-list', '--merges', '--count', parent + '..' + head) !== '0')
      throw Error('Only a linear commit sequence can land.')
    if (git('rev-list', '--count', parent + '..' + head) !== String(expectedCommits))
      throw Error('Unexpected commit count in candidate batch.')
    try {
      git('push', '--force-with-lease=' + ref + ':' + parent, remote, head + ':' + ref)
    } catch (error) {
      throw classifyGitError('push_advance', error, false)
    }
  }

  const safeBranchName = (branch: string) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,127}$/.test(branch) || branch.includes('..') || branch.endsWith('/'))
      throw Error('Invalid train branch name.')
    return branch
  }

  function assembleTrain(baseSha: string, riders: readonly { number: number; head: string }[], trainId: number) {
    sha.parse(baseSha)
    if (!riders.length) throw Error('Train requires at least one rider.')
    ensureLocalCommit(baseSha, 'fetch_target')
    let cur = baseSha
    for (const rider of riders) {
      sha.parse(rider.head)
      ensureLocalCommit(rider.head, 'fetch_candidate')
      let tree: string
      try {
        tree = sha.parse(git('merge-tree', '--write-tree', cur, rider.head).split('\n')[0].trim())
      } catch {
        throw new MergeConflictError(`Merge conflict assembling PR #${rider.number} onto train #${trainId}.`)
      }
      cur = sha.parse(
        git(
          'commit-tree',
          tree,
          '-p',
          cur,
          '-p',
          rider.head,
          '-m',
          `chore(train): merge #${rider.number} into train ${trainId} (${rider.head.slice(0, 7)})`,
        ),
      )
    }
    return cur
  }

  function verifyMergeTreeMatches(liveTip: string, trainHead: string): boolean {
    sha.parse(liveTip)
    sha.parse(trainHead)
    try {
      ensureLocalCommit(liveTip, 'fetch_target')
      ensureLocalCommit(trainHead, 'fetch_candidate')
      const mergedTree = sha.parse(git('merge-tree', '--write-tree', liveTip, trainHead).split('\n')[0].trim())
      const expectedTree = sha.parse(git('rev-parse', `${trainHead}^{tree}`).trim())
      return mergedTree === expectedTree
    } catch {
      return false
    }
  }

  // When stacking a speculative train on top of a squash-promoted upstream train whose head does not
  // descend from `liveTip`, create a single tree-preserving commit anchored on `liveTip` (after proving
  // exact-tree equivalence via `verifyMergeTreeMatches`) so riders branched off `liveTip` merge cleanly
  // against `merge-base = liveTip` without silently dropping reverts or file deletions.
  function anchorSpeculativeBase(liveTip: string, parentHead: string): string {
    const tipSha = sha.parse(liveTip)
    const headSha = sha.parse(parentHead)
    ensureLocalCommit(tipSha, 'fetch_target')
    ensureLocalCommit(headSha, 'fetch_candidate')
    if (hasAncestor(tipSha, headSha)) return headSha
    if (!verifyMergeTreeMatches(tipSha, headSha)) {
      throw new MergeConflictError('speculative_base_tree_mismatch')
    }
    const tree = sha.parse(git('rev-parse', `${headSha}^{tree}`).trim())
    return sha.parse(
      git(
        'commit-tree',
        tree,
        '-p',
        tipSha,
        '-m',
        `chore(train): anchor speculative base ${headSha.slice(0, 7)} onto ${tipSha.slice(0, 7)}`,
      ),
    )
  }

  function listBranchNumbers(branchPrefix: string): number[] {
    const cleanPrefix = branchPrefix.trim()
    if (!/^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,63}\/$/.test(cleanPrefix) || cleanPrefix.includes('..'))
      throw Error('Invalid train branch prefix.')
    const fullPrefix = 'refs/heads/' + cleanPrefix
    let out = ''
    try {
      out = gitWithTimeout(10000, 'ls-remote', '--heads', remote, fullPrefix + '*')
    } catch (error) {
      throw classifyGitError('ls_remote', error, true)
    }
    if (!out) return []
    const nums: number[] = []
    for (const line of out.split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 2) continue
      const refName = parts[1]
      if (!refName.startsWith(fullPrefix)) continue
      const suffix = refName.slice(fullPrefix.length)
      if (/^[1-9][0-9]*$/.test(suffix)) {
        const n = Number(suffix)
        if (Number.isSafeInteger(n)) nums.push(n)
      }
    }
    return nums.sort((a, b) => a - b)
  }

  function pushNewBranch(branch: string, head: string) {
    const cleanBranch = safeBranchName(branch)
    sha.parse(head)
    const targetRef = 'refs/heads/' + cleanBranch
    try {
      git('push', '--force-with-lease=' + targetRef + ':', remote, head + ':' + targetRef)
    } catch (error) {
      throw classifyGitError('push_stage', error, false)
    }
  }

  function deleteRemoteBranch(branch: string, expectedHead: string): boolean {
    const cleanBranch = safeBranchName(branch)
    sha.parse(expectedHead)
    const targetRef = 'refs/heads/' + cleanBranch
    try {
      gitWithTimeout(10000, 'push', '--force-with-lease=' + targetRef + ':' + expectedHead, remote, ':' + targetRef)
      return true
    } catch {
      return false
    }
  }

  async function exclusive<T>(run: () => Promise<T>) {
    const lock = new DatabaseSync(join(directory, 'bakery-writer.sqlite'))
    try {
      lock.exec('PRAGMA busy_timeout=15000')
      try {
        lock.exec('BEGIN EXCLUSIVE')
      } catch (error) {
        if (error instanceof Error && /database is locked/i.test(error.message)) {
          throw new GitTransientError({
            stage: 'writer_lock',
            code: 'writer_lock_busy',
            retryableSameRequest: true,
            retryAfterSec: 3,
            message: 'Coordinator writer lock is temporarily busy. Safe to retry shortly.',
          })
        }
        throw error
      }
      return await run()
    } finally {
      lock.close()
    }
  }

  return {
    tip,
    tipAsync,
    anchorTip,
    anchorTipIfNewerAsync,
    cleanupStaleTmpPacks,
    fetchCommit,
    ensureLocalCommit,
    ensureLocalCommitAsync,
    hasAncestor,
    isAncestor,
    isAncestorAsync,
    inspect,
    inspectAsync,
    stack,
    stage,
    prune,
    listCheckRefs,
    listBranchNumbers,
    advance,
    assembleTrain,
    verifyMergeTreeMatches,
    anchorSpeculativeBase,
    pushNewBranch,
    deleteRemoteBranch,
    exclusive,
  }
}

export type PredecessorShaFailure = {
  sha: string
  state: 'failed' | 'cancelled'
  failingChecks: string[]
  suspectIssues: number[]
  affectedDescendants: string[]
  detectedAt: number
}

export type IntegrateOptions = {
  targetChecks?: (tip: string) => Promise<{ sha: string; state: string }>
  predecessorFailureCheck?: (tip: string) => Promise<PredecessorShaFailure | null>
  pendingAdvanceCheck?: (tip: string, opts?: { repair?: boolean }) => Promise<{
    safeToAdvance: boolean
    reason?: string
    workflow?: string
    queuedRunId?: number | null
    queuedHead?: string | null
    runningRunId?: number | null
    runningHead?: string | null
  }>
  activeTrainHold?: () => { reason: string } | null
  isOfficialTrainTip?: (tip: string) => boolean
  maxBatchSize?: number
  pipelineDepth?: number
  continuousLanding?: boolean
  autoReapExpiredChecks?: boolean
  maxAutoRework?: number
  repairMode?: 'pull_request' | 'direct'
  observeTip?: boolean
  activeSlots?: readonly { slot: string; roles: readonly FleetRole[] }[]
}

// Only a coordinator process can call this. A lost push response leaves a durable intent.
export type CheckRefDiagnosis = {
  active: string[]
  retainedForActiveChecks: string[]
  prunableOrphans: string[]
  unknownRefs: string[]
}

export type CheckRefCleanupSummary = CheckRefDiagnosis & {
  pruned: string[]
  failed: string[]
}

// Classify remote refs/heads/bakery/check/<sha> refs fail-closed:
// - active: checking or publishing batches (NEVER prune)
// - retainedForActiveChecks: terminal batches still referenced by an active verification receipt (NEVER prune until stop confirmed)
// - prunableOrphans: terminal (superseded/landed/bisected) batches with zero active receipts (safe for single integrate writer to prune)
// - unknownRefs: remote check refs not matching any local batch (retained fail-closed for operator audit)
export function diagnoseCheckRefs(
  remoteCheckHeads: readonly string[],
  batches: readonly Pick<Batch, 'head' | 'state'>[],
  receipts: readonly { head: string; outcome: string }[],
): CheckRefDiagnosis {
  const activeHeads = new Set(
    batches.filter((b) => b.state === 'checking' || b.state === 'publishing').map((b) => b.head),
  )
  const terminalHeads = new Set(
    batches
      .filter((b) => b.state === 'superseded' || b.state === 'landed' || b.state === 'bisected')
      .map((b) => b.head),
  )
  const activeReceiptHeads = new Set(receipts.filter((r) => r.outcome === 'active').map((r) => r.head))
  const active: string[] = []
  const retainedForActiveChecks: string[] = []
  const prunableOrphans: string[] = []
  const unknownRefs: string[] = []
  for (const head of [...new Set(remoteCheckHeads)]) {
    if (!/^[a-f0-9]{40}$/.test(head)) continue
    if (activeHeads.has(head)) active.push(head)
    else if (activeReceiptHeads.has(head)) retainedForActiveChecks.push(head)
    else if (terminalHeads.has(head)) prunableOrphans.push(head)
    else unknownRefs.push(head)
  }
  return { active, retainedForActiveChecks, prunableOrphans, unknownRefs }
}

export function reapOrphanCheckRefs(
  queue: Pick<ReturnType<typeof candidates>, 'batches' | 'receipts'>,
  git: { listCheckRefs?: () => string[]; prune: (head: string) => boolean | void },
  maxPrune = 5,
): CheckRefCleanupSummary | null {
  if (!git.listCheckRefs) return null
  let remoteHeads: string[]
  try {
    remoteHeads = git.listCheckRefs()
  } catch {
    return null
  }
  const diagnosis = diagnoseCheckRefs(remoteHeads, queue.batches(), queue.receipts())
  const pruned: string[] = []
  const failed: string[] = []
  for (const head of diagnosis.prunableOrphans.slice(0, Math.max(0, maxPrune))) {
    const ok = git.prune(head)
    if (ok === false) {
      failed.push(head)
      // Stop on the first transient remote failure instead of stacking sequential timeouts inside BEGIN EXCLUSIVE.
      break
    }
    pruned.push(head)
  }
  if (
    !diagnosis.prunableOrphans.length &&
    !diagnosis.retainedForActiveChecks.length &&
    !diagnosis.unknownRefs.length
  ) {
    return null
  }
  return { ...diagnosis, pruned, failed }
}

// Fail-closed heuristic guard for early singleton rework separation behind an unverified predecessor.
// Only returns true when all blocked receipts corroborate an exact self-owned file, the entire
// singleton footprint is strictly disjoint from every unverified predecessor's files/scopes (failing
// closed on root/glob/missing footprints), across >= 2 distinct gates and >= 2 distinct physical hosts
// (case-insensitive, non-author, non-unknown), with zero active receipts, zero non-defect/upstream
// diagnostics, no prior solo-pass, and at least one corroborated gate already green (and honoring
// consumer rules when missingFor is supplied) on every unverified predecessor in the chain.
// Cross-file semantic coupling cannot be mathematically ruled out without verifying predecessors,
// so callers MUST gate this to recoverable auto-rework attempts (never terminal quarantine).
export function isCorroboratedSelfFileSingletonDefect(input: {
  batch: Batch
  verifiedHeads: ReadonlySet<string>
  allBatches: readonly Batch[]
  allCandidates: readonly Candidate[]
  allReceipts: readonly Receipt[]
  missingFor?: (batch: Batch) => readonly string[]
}): boolean {
  const { batch, verifiedHeads, allBatches, allCandidates, allReceipts, missingFor } = input
  if (
    batch.state !== 'checking' ||
    !batch.blockReason ||
    batch.repair ||
    batch.candidateIds.length !== 1 ||
    verifiedHeads.has(batch.parent)
  ) {
    return false
  }
  const cand = allCandidates.find((c) => c.id === batch.candidateIds[0])
  if (!cand || cand.repair || cand.passedAloneOn || cand.state !== 'batched' || cand.batchId !== batch.id) {
    return false
  }
  if (allReceipts.some((r) => r.id === batch.id && r.head === batch.head && r.outcome === 'active')) return false

  const unverifiedPredecessors: Batch[] = []
  const seenHeads = new Set<string>([batch.head])
  let curHead = batch.parent
  while (!verifiedHeads.has(curHead)) {
    if (seenHeads.has(curHead)) return false
    seenHeads.add(curHead)
    const pred = allBatches.find(
      (b) => b.id !== batch.id && b.head === curHead && (b.state === 'checking' || b.state === 'publishing'),
    )
    if (!pred || pred.repair || pred.blockReason) return false
    if (allReceipts.some((r) => r.id === pred.id && r.head === pred.head && r.outcome === 'blocked')) return false
    unverifiedPredecessors.push(pred)
    curHead = pred.parent
  }
  if (!unverifiedPredecessors.length) return false

  if (hasNonDefectBlockDiagnostic(batch)) return false
  const diagList = batch.blockDiagnostics?.length
    ? batch.blockDiagnostics
    : batch.blockDiagnostic
      ? [batch.blockDiagnostic]
      : []
  if (diagList.some((d) => Boolean(d.failure.predecessorSha))) return false

  const normSlot = (agent: string) => slotLabel(agent).trim().toLowerCase()
  const authorSlots = new Set(
    [...batch.authors, cand.claim.owner].map(normSlot).filter(Boolean),
  )
  if (!authorSlots.size) return false

  const blockedReceipts = allReceipts.filter(
    (r) => r.id === batch.id && r.head === batch.head && r.outcome === 'blocked',
  )
  if (blockedReceipts.length < 2) return false
  for (const r of blockedReceipts) {
    const slot = normSlot(r.agent)
    if (!slot || authorSlots.has(slot)) return false
    if (r.failure?.class !== 'defect') return false
    if (r.failure.predecessorSha) return false
  }

  const rawSelfFiles = batch.files?.length ? batch.files : (cand.files ?? [])
  if (!rawSelfFiles.length) return false
  const selfFiles = new Set<string>()
  for (const f of rawSelfFiles) {
    const norm = normalizeFailureLocationFile(f)
    if (!norm) return false
    selfFiles.add(norm)
  }

  const rawSelfFootprint = [...rawSelfFiles, ...(batch.paths ?? []), ...(cand.claim.scope?.paths ?? [])]
  const selfFootprint: string[] = []
  for (const p of rawSelfFootprint) {
    const norm = normalizeComparablePath(p)
    if (!norm) return false
    selfFootprint.push(norm)
  }

  const candById = new Map(allCandidates.map((c) => [c.id, c]))
  const predecessorFootprint: string[] = []
  for (const pred of unverifiedPredecessors) {
    const rawPredPaths: string[] = [...(pred.files ?? []), ...(pred.paths ?? [])]
    for (const cid of pred.candidateIds) {
      const pc = candById.get(cid)
      if (!pc) return false
      if (pc.files?.length) rawPredPaths.push(...pc.files)
      if (pc.claim.scope?.paths?.length) rawPredPaths.push(...pc.claim.scope.paths)
    }
    if (!rawPredPaths.length) return false
    for (const p of rawPredPaths) {
      const norm = normalizeComparablePath(p)
      if (!norm) return false
      predecessorFootprint.push(norm)
    }
  }

  // Whole-batch footprint must be strictly disjoint from every unverified predecessor.
  if (selfFootprint.some((sf) => predecessorFootprint.some((pf) => pathMatches(sf, pf)))) return false

  const byFile = new Map<string, { gates: Set<string>; hosts: Set<string> }>()
  for (const r of blockedReceipts) {
    const file = normalizeFailureLocationFile(r.failure?.location)
    if (!file) return false
    if (predecessorFootprint.some((p) => pathMatches(file, p))) return false
    if (!selfFiles.has(file)) return false
    const host = slotHost(r.agent).trim().toLowerCase()
    if (!host || host === 'unknown') return false
    let entry = byFile.get(file)
    if (!entry) {
      entry = { gates: new Set(), hosts: new Set() }
      byFile.set(file, entry)
    }
    entry.gates.add(r.gate)
    entry.hosts.add(host)
  }

  const predecessorPassedGate = (pred: Batch, gate: string) => {
    if (missingFor && missingFor(pred).includes(gate)) return false
    const predAuthorList = [...pred.authors]
    for (const cid of pred.candidateIds) {
      const pc = candById.get(cid)
      if (pc?.claim.owner) predAuthorList.push(pc.claim.owner)
    }
    const predAuthors = new Set(predAuthorList.map(normSlot).filter(Boolean))
    return allReceipts.some(
      (r) =>
        r.id === pred.id &&
        r.head === pred.head &&
        r.gate === gate &&
        r.outcome === 'pass' &&
        (r.count ?? 0) > 0 &&
        !predAuthors.has(normSlot(r.agent)),
    )
  }

  for (const { gates: corroboratedGates, hosts } of byFile.values()) {
    if (corroboratedGates.size < 2 || hosts.size < 2) continue
    for (const gate of corroboratedGates) {
      if (unverifiedPredecessors.every((pred) => predecessorPassedGate(pred, gate))) {
        return true
      }
    }
  }
  return false
}

export async function integrate(
  queue: ReturnType<typeof candidates>,
  git: ReturnType<typeof landingGit>,
  validate: (c: Candidate) => Promise<void>,
  options?: IntegrateOptions,
) {
  return git.exclusive(() => cycle(queue, git, validate, options))
}

async function cycle(
  queue: ReturnType<typeof candidates>,
  git: ReturnType<typeof landingGit>,
  validate: (c: Candidate) => Promise<void>,
  options?: IntegrateOptions,
) {
  const maxBatchSize = options?.maxBatchSize ?? 3
  const pipelineDepth = options?.pipelineDepth ?? 3
  const activeSlots = options?.activeSlots
  git.cleanupStaleTmpPacks()
  const tip = git.tip()
  git.ensureLocalCommit(tip, 'fetch_target')
  git.anchorTip(tip)

  // Memoize targetChecks(tip) and predecessorFailureCheck(tip) once per cycle so integrate --watch
  // observes red/recovered transitions and broken-ancestor propagation promptly without redundant API calls.
  let cachedTipCheck: Promise<{ sha: string; state: string }> | undefined
  let lastTipCheck: { sha: string; state: string } | undefined
  const checkTipOnce = () => {
    if (!options?.targetChecks) return undefined
    if (!cachedTipCheck) {
      cachedTipCheck = options.targetChecks(tip).then((res) => {
        lastTipCheck = res
        return res
      })
    }
    return cachedTipCheck
  }
  let cachedPredecessorCheck: Promise<PredecessorShaFailure | null> | undefined
  let lastPredecessorFailure: PredecessorShaFailure | null | undefined
  const checkPredecessorOnce = () => {
    if (!options?.predecessorFailureCheck) return Promise.resolve(null)
    if (!cachedPredecessorCheck) {
      cachedPredecessorCheck = options.predecessorFailureCheck(tip).then((res) => {
        lastPredecessorFailure = res
        return res
      })
    }
    return cachedPredecessorCheck
  }
  if (options?.observeTip && options?.targetChecks) {
    const observed = await checkTipOnce()
    if (observed && observed.sha === tip && observed.state === 'pending' && options?.predecessorFailureCheck) {
      await checkPredecessorOnce()
    }
  }

  async function publicationHold(batch: Batch) {
    const trainHold = options?.activeTrainHold?.()
    if (trainHold) {
      return {
        next: 'wait' as const,
        head: batch.head,
        tip,
        reason: trainHold.reason as `active_train_in_flight:${string}`,
        state: 'pending' as const,
      }
    }
    if (batch.repair && options?.repairMode === 'pull_request') {
      return {
        next: 'wait' as const,
        head: batch.head,
        tip,
        reason: 'repair_pr_required' as const,
        state: 'blocked' as const,
      }
    }
    const checkPendingAdvance = async () => {
      if (!options?.pendingAdvanceCheck) return
      const guard = await options.pendingAdvanceCheck(tip, { repair: Boolean(batch.repair) })
      if (!guard.safeToAdvance) {
        return {
          next: 'wait' as const,
          head: batch.head,
          tip,
          reason: (guard.reason ?? 'target_ci_concurrency_queue') as
            | 'target_ci_concurrency_queue'
            | 'target_ci_inflight_cap'
            | 'workflow_run_not_spawned'
            | 'target_ci_concurrency_unknown'
            | 'target_ci',
          state: 'pending' as const,
          ...(guard.workflow ? { workflow: guard.workflow } : {}),
          ...(guard.queuedRunId != null ? { queuedRunId: guard.queuedRunId } : {}),
          ...(guard.queuedHead ? { queuedHead: guard.queuedHead } : {}),
          ...(guard.runningRunId != null ? { runningRunId: guard.runningRunId } : {}),
          ...(guard.runningHead ? { runningHead: guard.runningHead } : {}),
        }
      }
    }
    if (!options?.targetChecks) {
      return checkPendingAdvance()
    }
    const result = await checkTipOnce()!
    if (result.sha === tip && result.state === 'passed') {
      if (batch.repair) {
        return {
          next: 'wait' as const,
          head: batch.head,
          tip,
          reason: 'repair_not_needed' as const,
          state: result.state,
        }
      }
      return checkPendingAdvance()
    }
    if (result.sha === tip && result.state === 'pending') {
      const predFailure = await checkPredecessorOnce()
      if (predFailure) {
        if (!batch.repair) {
          return {
            next: 'wait' as const,
            head: batch.head,
            tip,
            reason: 'predecessor_sha_failed' as const,
            state: 'failed' as const,
            failingPredecessorSha: predFailure.sha,
            failingChecks: predFailure.failingChecks,
            suspectIssues: predFailure.suspectIssues,
            affectedDescendants: predFailure.affectedDescendants,
          }
        }
        if (
          options?.repairMode !== 'pull_request' &&
          batch.parent === tip &&
          batch.candidateIds.length === 1 &&
          batch.repairBase === tip
        ) {
          return checkPendingAdvance()
        }
      }
    }
    if (
      options?.continuousLanding &&
      !batch.repair &&
      batch.parent === tip &&
      result.sha === tip &&
      result.state === 'pending' &&
      queue.batches().some((b) => b.state === 'landed' && !b.repair && b.head === tip)
    ) {
      return checkPendingAdvance()
    }
    if (
      batch.repair &&
      options?.repairMode !== 'pull_request' &&
      batch.repairBase === tip &&
      batch.parent === tip &&
      batch.candidateIds.length === 1 &&
      result.sha === tip &&
      (result.state === 'failed' || result.state === 'cancelled')
    ) {
      return checkPendingAdvance()
    }
    return {
      next: 'wait' as const,
      head: batch.head,
      tip,
      reason: 'target_ci' as const,
      state: result.sha === tip ? result.state : 'stale',
    }
  }

  const tipAdvanceReason = options?.isOfficialTrainTip?.(tip)
    ? 'official_train_landed'
    : 'external_main_advance'

  // 1. Recover any interrupted publication first (including external or official train fast-forward advances on main).
  let retry: Batch | undefined
  const pending = queue.batches().find((b) => b.state === 'publishing')
  if (pending) {
    if (pending.head === tip || git.hasAncestor(pending.head, tip)) {
      queue.landBatch(pending.id, pending.head)
      git.prune(pending.head)
      for (const h of queue.supersedeStale(tip, pending.repair ? 'repair_landed' : 'batch_landed')) git.prune(h)
      return { next: 'recovered' as const, head: pending.head, batchId: pending.id, landed: pending.issues }
    }
    if (pending.parent === tip) {
      if (queue.missingFor(pending).length) {
        for (const h of queue.abortPublishing(pending.id)) git.prune(h)
      } else {
        retry = pending
      }
    } else if (git.hasAncestor(pending.parent, tip)) {
      // Main fast-forwarded before our push; --force-with-lease kept pending off main.
      // Return pending's candidates to queued and continue cleanly on the new tip.
      for (const h of queue.abortPublishing(pending.id, tipAdvanceReason)) git.prune(h)
    } else {
      throw Error('Unexpected remote change during publication.')
    }
  }

  // 2. Bisect front batches (b.parent === tip) AND speculative batches whose entire predecessor chain
  // from tip to b.parent is already 100% gate-verified (e.g., front passed all gates and is only held
  // on main CI concurrency). This prevents a failed speculative batch from head-of-line stalling
  // independent queued candidates behind a healthy verified parent, while NEVER prematurely isolating
  // a speculative batch whose predecessor is still unverified (missingFor(pred).length > 0).
  // Never auto-bisect / auto-retry a multi-candidate batch blocked by a non-defect diagnostic
  // (environment/upstream/undetermined): supersede downstream speculative batches to avoid wasted
  // runs, and leave it paused with its diagnostic preserved for operator diagnosis.
  const verifiedChainHeads = () => {
    const heads = new Set<string>([tip])
    const healthy = queue
      .batches()
      .filter(
        (b) =>
          (b.state === 'checking' || b.state === 'publishing') &&
          !b.blockReason &&
          !queue.missingFor(b).length,
      )
    let grew = true
    while (grew) {
      grew = false
      for (const b of healthy) {
        if (!heads.has(b.head) && heads.has(b.parent)) {
          heads.add(b.head)
          grew = true
        }
      }
    }
    return heads
  }

  let bisected: ReturnType<typeof queue.bisect> | undefined
  const pausedNonDefectIds = new Set<string>()
  while (true) {
    const verifiedHeads = verifiedChainHeads()
    const allBatches = queue.batches()
    let earlySelfDefect = false
    let failedReady = allBatches.find(
      (b) =>
        b.state === 'checking' &&
        b.blockReason &&
        verifiedHeads.has(b.parent) &&
        !pausedNonDefectIds.has(b.id),
    )
    if (!failedReady && options?.maxAutoRework && options.maxAutoRework > 0) {
      const allCandidates = queue.list()
      const allReceipts = queue.receipts()
      const maxAutoRework = options.maxAutoRework
      failedReady = allBatches.find(
        (b) =>
          !pausedNonDefectIds.has(b.id) &&
          b.candidateIds.length === 1 &&
          queue.canAutoReworkCandidate(b.candidateIds[0], maxAutoRework) &&
          isCorroboratedSelfFileSingletonDefect({
            batch: b,
            verifiedHeads,
            allBatches,
            allCandidates,
            allReceipts,
            missingFor: queue.missingFor,
          }),
      )
      if (failedReady) earlySelfDefect = true
    }
    if (!failedReady) break
    if (failedReady.candidateIds.length > 1 && hasNonDefectBlockDiagnostic(failedReady)) {
      pausedNonDefectIds.add(failedReady.id)
      for (const h of queue.supersedeDownstream(failedReady.head, 'upstream_blocked_non_defect')) git.prune(h)
      continue
    }
    const res = queue.bisect(failedReady.id, earlySelfDefect ? { earlySpeculativeSelfDefect: true } : undefined)
    for (const h of res.pruned) git.prune(h)
    bisected ??= res
  }
  const verifiedHeadsAfterStep2 = verifiedChainHeads()
  for (const failedSpec of queue
    .batches()
    .filter((b) => b.state === 'checking' && b.blockReason && !verifiedHeadsAfterStep2.has(b.parent))) {
    for (const h of queue.supersedeDownstream(failedSpec.head)) git.prune(h)
  }

  // 2b. Optional autonomous self-healing (opt-in via FleetConfig):
  // Reap expired read-only verification leases (never writable build reservations), then
  // requeue blocked non-repair candidates up to maxAutoRework bounded attempts.
  const repairReworkTip =
    options?.repairMode === 'pull_request' || (lastTipCheck?.sha === tip && lastTipCheck.state === 'passed')
      ? undefined
      : tip
  const autoReaped = options?.autoReapExpiredChecks ? queue.reapStaleChecks() : []
  const autoRequeued =
    options?.maxAutoRework && options.maxAutoRework > 0
      ? queue.requeueBlocked(options.maxAutoRework, Date.now(), repairReworkTip)
      : []
  const healingMeta = {
    ...(autoReaped.length ? { autoReaped } : {}),
    ...(autoRequeued.length ? { autoRequeued } : {}),
  }

  // 3. Land the front batch immediately if all gates passed on the current target tip.
  // Prioritize a 4-gate-verified repair batch so a held normal batch on red main cannot head-of-line block self-healing.
  let deferredHold: Awaited<ReturnType<typeof publicationHold>> | undefined
  const ready =
    retry ??
    queue
      .batches()
      .filter((b) => b.state === 'checking' && !b.blockReason && b.parent === tip && !queue.missingFor(b).length)
      .sort((a, b) => Number(Boolean(b.repair)) - Number(Boolean(a.repair)))[0]
  if (ready) {
    const allById = new Map(queue.list().map((c) => [c.id, c]))
    let invalid = false
    for (const cid of ready.candidateIds) {
      const c = allById.get(cid)
      if (!c) throw Error('Missing publication candidate. Reconcile before retrying.')
      try {
        await validate(c)
      } catch (error) {
        if (!(error instanceof CandidateInvalidError)) throw error
        if (retry) {
          for (const h of queue.abortPublishing(ready.id)) git.prune(h)
        }
        for (const h of queue.blockCandidate(c.id, error.message)) git.prune(h)
        invalid = true
        break
      }
    }
    if (!invalid) {
      const hold = await publicationHold(ready)
      if (hold) {
        queue.recordHold({ batchId: ready.id, head: ready.head, reason: hold.reason, state: hold.state })
        if ((hold.reason === 'repair_not_needed' || hold.reason === 'repair_pr_required') && ready.repair) {
          if (retry) {
            for (const h of queue.abortPublishing(ready.id, hold.reason)) git.prune(h)
          }
          for (const h of queue.blockCandidate(
            ready.candidateIds[0],
            hold.reason === 'repair_pr_required' ? 'repair_pr_required' : 'main_already_passed',
          ))
            git.prune(h)
          return hold
        }
        // Never let a held (or interrupted publishing) normal batch on red/predecessor-failed main block staging/landing a repair on tip.
        const repairForTip =
          (hold.reason === 'target_ci' || hold.reason === 'predecessor_sha_failed') &&
          !ready.repair &&
          (hold.state === 'failed' || hold.state === 'cancelled') &&
          (queue.list().some((c) => (c.state === 'queued' || c.state === 'batched') && c.repair && c.repairBase === tip) ||
            queue.batches().some((b) => b.state === 'checking' && b.repair && b.repairBase === tip))
        if (repairForTip && retry) {
          for (const h of queue.abortPublishing(ready.id, 'repair_preempted')) git.prune(h)
          // Retry cycle immediately so a 4-gate-passed repair batch on tip can land or a queued repair can stage.
          return cycle(queue, git, validate, options)
        }
        const pendingRepairOnTip =
          (hold.reason === 'target_ci' || hold.reason === 'predecessor_sha_failed') &&
          !ready.repair &&
          queue.list().some((c) => c.state === 'queued' && c.repair && c.repairBase === tip)
        // When a checking front batch is only waiting on pending main CI / concurrency queue,
        // hold ONLY landing and keep staging + 4-gate verification running behind it.
        // Do NOT keep staging behind an active official train that will advance main and invalidate old-base batches.
        const keepStagingBehindHold =
          !retry &&
          !ready.repair &&
          (hold.reason === 'target_ci_concurrency_queue' ||
            hold.reason === 'target_ci_inflight_cap' ||
            hold.reason === 'workflow_run_not_spawned' ||
            hold.reason === 'target_ci_concurrency_unknown' ||
            (hold.reason === 'target_ci' && hold.state === 'pending'))
        if (keepStagingBehindHold) {
          deferredHold = hold
        } else if (!pendingRepairOnTip) {
          return hold
        }
      } else {
        if (!retry) queue.beginBatch(ready.id, tip)
        git.advance(tip, ready.head, ready.candidateIds.length)
        queue.landBatch(ready.id, ready.head)
        git.anchorTip(ready.head)
        git.prune(ready.head)
        for (const h of queue.supersedeStale(git.tip(), ready.repair ? 'repair_landed' : 'batch_landed')) git.prune(h)
        return {
          next: 'landed' as const,
          head: ready.head,
          batchId: ready.id,
          landed: ready.issues,
          ...(ready.repair ? { repair: true as const } : {}),
        }
      }
    }
  }

  // 4. Prune any checking batches whose parent is no longer reachable from live tip.
  for (const h of queue.supersedeStale(tip, tipAdvanceReason)) git.prune(h)

  // 5. Stage pending parallel bisect groups on live tip, then fill speculative pipeline up to pipelineDepth.
  const staged: Batch[] = []

  const tryStageGroup = async (
    groupIds: string[],
    parent: string,
    opts: {
      core?: boolean
      repair?: boolean
      repairBase?: string
      bisectOf?: string
      bisectGroupId?: string
      reproHint?: BisectReproHint
    },
  ) => {
    const allById = new Map(queue.list().map((c) => [c.id, c]))
    const chosen: Candidate[] = []
    const commits: Record<string, string> = {}
    let head = parent
    let deferredConflict = false
    for (const cid of groupIds) {
      const c = allById.get(cid)
      if (!c || c.state !== 'queued') continue
      try {
        await validate(c)
      } catch (error) {
        if (!(error instanceof CandidateInvalidError)) throw error
        queue.blockCandidate(c.id, error.message)
        continue
      }
      try {
        head = git.stack(c, head)
        chosen.push(c)
        commits[c.id] = head
      } catch (error) {
        if (!(error instanceof MergeConflictError)) throw error
        if (parent === tip && !chosen.length) {
          queue.blockCandidate(c.id, error.message || 'merge_conflict')
        } else if (parent !== tip) {
          deferredConflict = true
        }
      }
    }
    if (!chosen.length) {
      if (opts.bisectGroupId) {
        if (parent !== tip && deferredConflict) return null
        if (parent === tip) {
          for (const cid of groupIds) {
            const c = allById.get(cid)
            if (c && c.state === 'queued') queue.blockCandidate(c.id, 'merge_conflict')
          }
        }
        queue.clearBisect(opts.bisectGroupId)
      }
      return null
    }
    git.stage(head)
    const batch = queue.stageBatch({
      candidateIds: chosen.map((c) => c.id),
      parent,
      head,
      commits,
      core: Boolean(opts.core || opts.repair || chosen.some((c) => c.core)),
      ...(opts.repair ? { repair: true, repairBase: opts.repairBase } : {}),
      bisectOf: opts.bisectOf,
      bisectGroupId: opts.bisectGroupId,
      ...(opts.reproHint ? { reproHint: opts.reproHint } : {}),
    })
    staged.push(batch)
    return batch
  }

  // 5-pre. Retire obsolete/stale repairs (moved base, repairMode="pull_request", or main already green) and stage an active repair alone at tip.
  for (const staleRepair of queue.list().filter((c) => c.state === 'queued' && c.repair && (c.repairBase !== tip || options?.repairMode === 'pull_request'))) {
    queue.blockCandidate(staleRepair.id, options?.repairMode === 'pull_request' ? 'repair_pr_required' : 'repair_base_moved')
  }
  const activeCheckingRepair = queue.batches().find((b) => b.state === 'checking' && b.repair && b.parent === tip)
  if (activeCheckingRepair && (options?.repairMode === 'pull_request' || options?.targetChecks)) {
    if (options?.repairMode === 'pull_request') {
      for (const h of queue.blockCandidate(activeCheckingRepair.candidateIds[0], 'repair_pr_required')) git.prune(h)
    } else if (options?.targetChecks) {
      const tipResult = await checkTipOnce()!
      if (tipResult.sha === tip && tipResult.state === 'passed') {
        for (const h of queue.blockCandidate(activeCheckingRepair.candidateIds[0], 'main_already_passed')) git.prune(h)
      }
    }
  }
  const queuedRepair =
    options?.repairMode === 'pull_request'
      ? undefined
      : queue.list().find((c) => c.state === 'queued' && c.repair && c.repairBase === tip)
  if (queuedRepair && !queue.batches().some((b) => (b.state === 'checking' || b.state === 'publishing') && b.repair)) {
    let stageRepair = true
    if (options?.targetChecks) {
      const tipResult = await checkTipOnce()!
      if (tipResult.sha === tip && tipResult.state === 'passed') {
        queue.blockCandidate(queuedRepair.id, 'main_already_passed')
        stageRepair = false
      } else if (tipResult.sha === tip && tipResult.state === 'pending') {
        const predFailure = await checkPredecessorOnce()
        if (!predFailure) {
          stageRepair = false
        }
      } else if (tipResult.sha !== tip || (tipResult.state !== 'failed' && tipResult.state !== 'cancelled')) {
        stageRepair = false
      }
    }
    if (stageRepair) {
      await tryStageGroup([queuedRepair.id], tip, {
        core: true,
        repair: true,
        repairBase: tip,
      })
    }
  }

  // 5a. Stage parallel bisect groups first (both halves directly on tip for 1-wave isolation),
  //     unless an active official train is about to advance main and invalidate old-base staging.
  const activeTrainBlocksNormalStaging = Boolean(options?.activeTrainHold?.())
  const verifiedHeadsForStage = verifiedChainHeads()
  if (!activeTrainBlocksNormalStaging) {
    for (const group of queue.bisects()) {
      const activeCount = queue.batches().filter((b) => b.state === 'checking').length
      if (activeCount >= pipelineDepth) break
      const bisectParent = group.parent && verifiedHeadsForStage.has(group.parent) ? group.parent : tip
      await tryStageGroup(group.candidateIds, bisectParent, {
        bisectOf: group.parentBatchId,
        bisectGroupId: group.id,
        ...(group.reproHint ? { reproHint: group.reproHint } : {}),
      })
    }
  }

  // 5b. Before staging new normal speculative batches, ensure we have checked tip + predecessor failure
  // when targetChecks + predecessorFailureCheck are configured (so broken chains never accumulate normal batches).
  if (
    options?.targetChecks &&
    options?.predecessorFailureCheck &&
    !lastTipCheck &&
    queue.list().some((c) => c.state === 'queued' && !c.repair)
  ) {
    const probeTip = await checkTipOnce()
    if (probeTip && probeTip.sha === tip && probeTip.state === 'pending') {
      await checkPredecessorOnce()
    }
  }
  // If no parallel bisect, active repair, red tip, failed predecessor chain, or failed speculative tail is active,
  // fill speculative linear chain up to pipelineDepth. Never kills already-running independent review checks!
  const tipBlocksNormalStaging = Boolean(
    lastPredecessorFailure ||
      (lastTipCheck &&
        lastTipCheck.sha === tip &&
        ['failed', 'cancelled', 'action_required'].includes(lastTipCheck.state)),
  )
  const hasBranchingOrUnconfirmedBisect = () => {
    const active = queue.batches().filter((b) => b.state === 'checking' || b.state === 'publishing')
    if (!active.length) return false
    const children = new Map<string, Batch[]>()
    for (const b of active) {
      const list = children.get(b.parent) ?? []
      list.push(b)
      children.set(b.parent, list)
    }
    // Walk strictly linear chain from tip: block staging whenever any fork (>1 active child),
    // cycle, orphan branch, publishing batch, or unconfirmed suspect bisect (pending reproHint gate) exists.
    // A single healthy non-branching surviving bisect batch (e.g. #1684 3/4 pass after #1686 isolated)
    // forms a unique linear chain from tip, so queued candidates (#1685) stage behind it immediately.
    let cur = tip
    let visited = 0
    const seen = new Set<string>([tip])
    while (true) {
      const next = children.get(cur)
      if (!next || !next.length) break
      if (next.length > 1) return true
      const b = next[0]
      if (seen.has(b.head) || b.state === 'publishing') return true
      if (b.bisectOf && b.reproHint && queue.missingFor(b).includes(b.reproHint.gate)) return true
      seen.add(b.head)
      visited++
      cur = b.head
    }
    return visited !== active.length
  }
  const hasBlockingChainState = () =>
    activeTrainBlocksNormalStaging ||
    tipBlocksNormalStaging ||
    queue.bisects().length > 0 ||
    queue.batches().some(
      (b) => (b.state === 'checking' || b.state === 'publishing') && (b.blockReason || b.repair),
    ) ||
    hasBranchingOrUnconfirmedBisect()

  while (!hasBlockingChainState()) {
    const checking = queue.batches().filter((b) => b.state === 'checking' && !b.repair)
    if (checking.length >= pipelineDepth) break
    const queued = queue.list().filter((c) => c.state === 'queued' && !c.repair)
    if (!queued.length) break

    let parent = tip
    const byParent = new Map(checking.map((b) => [b.parent, b]))
    while (byParent.has(parent)) parent = byParent.get(parent)!.head

    let first: Candidate | null = null
    let firstHead = parent
    let deferredConflict = false
    for (const candidate of queued) {
      try {
        await validate(candidate)
      } catch (error) {
        if (!(error instanceof CandidateInvalidError)) throw error
        queue.blockCandidate(candidate.id, error.message)
        continue
      }
      try {
        firstHead = git.stack(candidate, parent)
        first = candidate
        break
      } catch (error) {
        if (!(error instanceof MergeConflictError)) throw error
        if (parent === tip) {
          queue.blockCandidate(candidate.id, error.message || 'merge_conflict')
          continue
        }
        deferredConflict = true
        break
      }
    }
    if (!first) {
      if (deferredConflict) break
      continue
    }

    const chosen: Candidate[] = [first]
    const authors = new Set<string>([slotLabel(first.claim.owner)])
    const commits: Record<string, string> = { [first.id]: firstHead }
    const usedPaths = [...first.claim.scope.paths]
    let batchHead = firstHead

    // Pack up to maxBatchSize normal candidates with disjoint paths while preserving >=1 independent verifier per gate.
    if (!first.core && maxBatchSize > 1) {
      for (const candidate of queued) {
        if (chosen.length >= maxBatchSize) break
        if (candidate.id === first.id || candidate.core) continue
        if (pathsOverlap(usedPaths, candidate.claim.scope.paths)) continue
        if (!preservesVerifiers(authors, slotLabel(candidate.claim.owner), activeSlots, queue.gates)) continue
        try {
          await validate(candidate)
        } catch (error) {
          if (!(error instanceof CandidateInvalidError)) throw error
          queue.blockCandidate(candidate.id, error.message)
          continue
        }
        try {
          batchHead = git.stack(candidate, batchHead)
          chosen.push(candidate)
          authors.add(slotLabel(candidate.claim.owner))
          commits[candidate.id] = batchHead
          usedPaths.push(...candidate.claim.scope.paths)
        } catch (error) {
          if (!(error instanceof MergeConflictError)) throw error
          // Leave queued to try in a later batch if it conflicts with a sibling in this batch.
        }
      }
    }

    git.stage(batchHead)
    const batch = queue.stageBatch({
      candidateIds: chosen.map((c) => c.id),
      parent,
      head: batchHead,
      commits,
      core: first.core,
    })
    staged.push(batch)
  }

  if (staged.length) {
    return {
      next: 'verify' as const,
      head: staged[0].head,
      batches: staged.map((b) => ({
        id: b.id,
        head: b.head,
        parent: b.parent,
        issues: b.issues,
        core: b.core,
      })),
      ...(deferredHold ? { landingHold: deferredHold } : {}),
      ...(bisected ? { bisected } : {}),
      ...healingMeta,
    }
  }
  const checkRefCleanup = reapOrphanCheckRefs(queue, git)
  const cleanupMeta = checkRefCleanup ? { checkRefCleanup } : {}
  if (deferredHold) return { ...deferredHold, ...(bisected ? { bisected } : {}), ...healingMeta, ...cleanupMeta }
  const active = queue.batches().filter((b) => b.state === 'checking')
  if (active.length)
    return { next: 'wait' as const, head: active[0].head, batches: active.length, ...healingMeta, ...cleanupMeta }
  if (autoReaped.length || autoRequeued.length) {
    return { next: 'recovered_queue' as const, ...healingMeta, ...(bisected ? { bisected } : {}), ...cleanupMeta }
  }
  return { next: 'idle' as const, ...(bisected ? { bisected } : {}), ...cleanupMeta }
}
