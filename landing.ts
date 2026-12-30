import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import {
  CandidateInvalidError,
  MergeConflictError,
  gates,
  slotLabel,
  type Batch,
  type Candidate,
  type candidates,
} from './candidates.ts'
import type { Claim } from './queue.ts'

const sha = z.string().regex(/^[a-f0-9]{40}$/)
export const fleetRole = z.enum(['build', ...gates])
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
  corePaths: z.array(z.string().min(1)).optional(),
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
) {
  if (!activeSlots?.length || currentAuthors.has(nextAuthor)) return true
  const nextAuthors = new Set([...currentAuthors, nextAuthor])
  for (const gate of gates) {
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
) {
  const git = (...args: string[]) =>
    execFileSync('git', ['--no-replace-objects', ...args], {
      cwd: directory,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 45000,
      env: { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: '0' },
    }).trimEnd()

  if (git('rev-parse', '--is-bare-repository') !== 'true') throw Error('Use a dedicated bare repository.')
  const ref = 'refs/heads/' + target
  git('check-ref-format', ref)

  const tip = () => sha.parse(git('ls-remote', '--exit-code', remote, ref).split('\t')[0])

  function fetchCommit(head: string) {
    sha.parse(head)
    git('fetch', '--no-tags', '--no-write-fetch-head', remote, head)
    if (git('cat-file', '-t', head) !== 'commit') throw Error('Expected a commit.')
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

  function isAncestor(base: string, commit: string) {
    if (!hasAncestor(base, commit))
      throw Error('Base is not on the target branch. Rebuild on the current tip.')
  }

  function paths(base: string, head: string, claim: Claim) {
    const files = git('diff', '--no-renames', '--name-only', '-z', base, head, '--').split('\0').filter(Boolean)
    if (!files.length || files.some((file) => !claim.scope.paths.some((p) => file === p || file.startsWith(p + '/'))))
      throw new MergeConflictError('Empty or out-of-scope candidate.')
  }

  function inspect(source: string, claim: Claim, base: string) {
    fetchCommit(source)
    const parents = git('show', '-s', '--format=%P', source)
    if (parents !== sha.parse(base)) throw Error('Submit one linear commit on the declared base.')
    paths(base, source, claim)
  }

  function ensureLocalCommit(commit: string) {
    const targetSha = sha.parse(commit)
    try {
      if (git('cat-file', '-t', targetSha) === 'commit') return
    } catch {
      // Missing locally; fetch from remote (network/auth errors propagate as plain Error, never MergeConflictError).
    }
    fetchCommit(targetSha)
  }

  function stack(c: Candidate, parent: string) {
    const source = sha.parse(c.source)
    ensureLocalCommit(source)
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
    return sha.parse(git('commit-tree', tree, '-p', parent, '-m', 'Issue #' + c.claim.number + ' from ' + source))
  }

  function stage(head: string) {
    git('push', remote, sha.parse(head) + ':refs/heads/bakery/check/' + head)
  }

  function prune(head: string) {
    try {
      git('push', remote, ':refs/heads/bakery/check/' + sha.parse(head))
    } catch {
      // Best-effort cleanup of stale verification refs.
    }
  }

  function advance(parent: string, head: string, expectedCommits = 1) {
    sha.parse(parent)
    sha.parse(head)
    isAncestor(parent, head)
    if (git('rev-list', '--merges', '--count', parent + '..' + head) !== '0')
      throw Error('Only a linear commit sequence can land.')
    if (git('rev-list', '--count', parent + '..' + head) !== String(expectedCommits))
      throw Error('Unexpected commit count in candidate batch.')
    git('push', '--force-with-lease=' + ref + ':' + parent, remote, head + ':' + ref)
  }

  async function exclusive<T>(run: () => Promise<T>) {
    const lock = new DatabaseSync(join(directory, 'bakery-writer.sqlite'))
    try {
      lock.exec('PRAGMA busy_timeout=5000')
      lock.exec('BEGIN EXCLUSIVE')
      return await run()
    } finally {
      lock.close()
    }
  }

  return { tip, fetchCommit, hasAncestor, isAncestor, inspect, stack, stage, prune, advance, exclusive }
}

export type IntegrateOptions = {
  targetChecks?: (tip: string) => Promise<{ sha: string; state: string }>
  pendingAdvanceCheck?: (tip: string) => Promise<{
    safeToAdvance: boolean
    reason?: string
    workflow?: string
    queuedRunId?: number | null
    queuedHead?: string | null
    runningRunId?: number | null
    runningHead?: string | null
  }>
  maxBatchSize?: number
  pipelineDepth?: number
  continuousLanding?: boolean
  autoReapExpiredChecks?: boolean
  maxAutoRework?: number
  activeSlots?: readonly { slot: string; roles: readonly FleetRole[] }[]
}

// Only a coordinator process can call this. A lost push response leaves a durable intent.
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
  const tip = git.tip()
  git.fetchCommit(tip)

  async function publicationHold(batch: Batch) {
    if (!options?.targetChecks) return
    const result = await options.targetChecks(tip)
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
      return
    }
    if (
      options?.continuousLanding &&
      !batch.repair &&
      batch.parent === tip &&
      result.sha === tip &&
      result.state === 'pending' &&
      queue.batches().some((b) => b.state === 'landed' && b.head === tip)
    ) {
      if (options.pendingAdvanceCheck) {
        const guard = await options.pendingAdvanceCheck(tip)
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
            state: 'pending',
            ...(guard.workflow ? { workflow: guard.workflow } : {}),
            ...(guard.queuedRunId != null ? { queuedRunId: guard.queuedRunId } : {}),
            ...(guard.queuedHead ? { queuedHead: guard.queuedHead } : {}),
            ...(guard.runningRunId != null ? { runningRunId: guard.runningRunId } : {}),
            ...(guard.runningHead ? { runningHead: guard.runningHead } : {}),
          }
        }
      }
      return
    }
    if (
      batch.repair &&
      batch.repairBase === tip &&
      batch.parent === tip &&
      batch.candidateIds.length === 1 &&
      result.sha === tip &&
      (result.state === 'failed' || result.state === 'cancelled')
    ) {
      return
    }
    return {
      next: 'wait' as const,
      head: batch.head,
      tip,
      reason: 'target_ci' as const,
      state: result.sha === tip ? result.state : 'stale',
    }
  }

  // 1. Recover any interrupted publication first (including external fast-forward advances on main).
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
      // External fast-forward landed before our push; --force-with-lease kept pending off main.
      // Return pending's candidates to queued and continue cleanly on the new tip.
      for (const h of queue.abortPublishing(pending.id, 'external_main_advance')) git.prune(h)
    } else {
      throw Error('Unexpected remote change during publication.')
    }
  }

  // 2. Bisect ONLY front batches (b.parent === tip) that received a blocked verdict.
  // A speculative downstream batch (b.parent !== tip) may have inherited an upstream failure;
  // supersede anything behind it to avoid wasted work, and wait for its predecessor to resolve.
  let bisected: ReturnType<typeof queue.bisect> | undefined
  while (true) {
    const failedFront = queue.batches().find((b) => b.state === 'checking' && b.blockReason && b.parent === tip)
    if (!failedFront) break
    const res = queue.bisect(failedFront.id)
    for (const h of res.pruned) git.prune(h)
    bisected ??= res
  }
  for (const failedSpec of queue.batches().filter((b) => b.state === 'checking' && b.blockReason && b.parent !== tip)) {
    for (const h of queue.supersedeDownstream(failedSpec.head)) git.prune(h)
  }

  // 2b. Optional autonomous self-healing (opt-in via FleetConfig):
  // Reap expired read-only verification leases (never writable build reservations), then
  // requeue blocked non-repair candidates up to maxAutoRework bounded attempts.
  const autoReaped = options?.autoReapExpiredChecks ? queue.reapStaleChecks() : []
  const autoRequeued =
    options?.maxAutoRework && options.maxAutoRework > 0 ? queue.requeueBlocked(options.maxAutoRework) : []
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
        if (hold.reason === 'repair_not_needed' && ready.repair) {
          if (retry) {
            for (const h of queue.abortPublishing(ready.id, 'repair_not_needed')) git.prune(h)
          }
          for (const h of queue.blockCandidate(ready.candidateIds[0], 'main_already_passed')) git.prune(h)
          return hold
        }
        // Never let a held (or interrupted publishing) normal batch on red main block staging/landing a repair on tip.
        const repairForTip =
          hold.reason === 'target_ci' &&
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
          hold.reason === 'target_ci' &&
          !ready.repair &&
          queue.list().some((c) => c.state === 'queued' && c.repair && c.repairBase === tip)
        // When a checking front batch is only waiting on pending main CI / concurrency queue,
        // hold ONLY landing and keep staging + 4-gate verification running behind it.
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
  for (const h of queue.supersedeStale(tip, 'external_main_advance')) git.prune(h)

  // 5. Stage pending parallel bisect groups on live tip, then fill speculative pipeline up to pipelineDepth.
  const staged: Batch[] = []

  const tryStageGroup = async (
    groupIds: string[],
    parent: string,
    opts: { core?: boolean; repair?: boolean; repairBase?: string; bisectOf?: string; bisectGroupId?: string },
  ) => {
    const allById = new Map(queue.list().map((c) => [c.id, c]))
    const chosen: Candidate[] = []
    const commits: Record<string, string> = {}
    let head = parent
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
        }
      }
    }
    if (!chosen.length) {
      if (opts.bisectGroupId) {
        for (const cid of groupIds) {
          const c = allById.get(cid)
          if (c && c.state === 'queued') queue.blockCandidate(c.id, 'merge_conflict')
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
    })
    staged.push(batch)
    return batch
  }

  // 5-pre. Retire obsolete/stale repairs (moved base or main already green) and stage an active repair alone at tip.
  for (const staleRepair of queue.list().filter((c) => c.state === 'queued' && c.repair && c.repairBase !== tip)) {
    queue.blockCandidate(staleRepair.id, 'repair_base_moved')
  }
  const activeCheckingRepair = queue.batches().find((b) => b.state === 'checking' && b.repair && b.parent === tip)
  if (activeCheckingRepair && options?.targetChecks) {
    const tipResult = await options.targetChecks(tip)
    if (tipResult.sha === tip && tipResult.state === 'passed') {
      for (const h of queue.blockCandidate(activeCheckingRepair.candidateIds[0], 'main_already_passed')) git.prune(h)
    }
  }
  const queuedRepair = queue.list().find((c) => c.state === 'queued' && c.repair && c.repairBase === tip)
  if (queuedRepair && !queue.batches().some((b) => (b.state === 'checking' || b.state === 'publishing') && b.repair)) {
    let stageRepair = true
    if (options?.targetChecks) {
      const tipResult = await options.targetChecks(tip)
      if (tipResult.sha === tip && tipResult.state === 'passed') {
        queue.blockCandidate(queuedRepair.id, 'main_already_passed')
        stageRepair = false
      } else if (tipResult.sha !== tip || (tipResult.state !== 'failed' && tipResult.state !== 'cancelled')) {
        stageRepair = false
      }
    }
    if (stageRepair) {
      await tryStageGroup([queuedRepair.id], tip, { core: true, repair: true, repairBase: tip })
    }
  }

  // 5a. Stage parallel bisect groups first (both halves directly on tip for 1-wave isolation).
  for (const group of queue.bisects()) {
    const activeCount = queue.batches().filter((b) => b.state === 'checking').length
    if (activeCount >= pipelineDepth) break
    await tryStageGroup(group.candidateIds, tip, {
      bisectOf: group.parentBatchId,
      bisectGroupId: group.id,
    })
  }

  // 5b. If no parallel bisect, active repair, or failed speculative tail is active, fill speculative linear chain up to pipelineDepth.
  const hasBlockingChainState = () =>
    queue.bisects().length > 0 ||
    queue.batches().some(
      (b) => (b.state === 'checking' || b.state === 'publishing') && (b.bisectOf || b.blockReason || b.repair),
    )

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
        if (!preservesVerifiers(authors, slotLabel(candidate.claim.owner), activeSlots)) continue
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
  if (deferredHold) return { ...deferredHold, ...healingMeta }
  const active = queue.batches().filter((b) => b.state === 'checking')
  if (active.length) return { next: 'wait' as const, head: active[0].head, batches: active.length, ...healingMeta }
  if (autoReaped.length || autoRequeued.length) {
    return { next: 'recovered_queue' as const, ...healingMeta, ...(bisected ? { bisected } : {}) }
  }
  return { next: 'idle' as const, ...(bisected ? { bisected } : {}) }
}
