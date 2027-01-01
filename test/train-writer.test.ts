import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { PullSummary } from '../delivery.ts'
import { landingGit } from '../landing.ts'
import type { RepoPolicy } from '../repoPolicy.ts'
import { activeTrainRun, listLandedTrainRiders, stepTrain, type TrainChecksResult } from '../trainWriter.ts'

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
}

function makeBareRepos(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bakery-train-writer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remoteDir = join(root, 'remote.git')
  const coordDir = join(root, 'coord.git')
  const run = (cwd: string, args: string[], input?: string) =>
    execFileSync('git', args, { cwd, env: gitEnv, input, encoding: 'utf8', stdio: 'pipe' }).trim()
  run(root, ['init', '--bare', '--initial-branch=main', remoteDir])
  run(root, ['init', '--bare', '--initial-branch=main', coordDir])
  const commit = (files: Record<string, string>, parent?: string) => {
    const entries = Object.entries(files)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, content]) => {
        const blob = run(remoteDir, ['hash-object', '-w', '--stdin'], content)
        return `100644 blob ${blob}\t${name}`
      })
      .join('\n')
    const tree = run(remoteDir, ['mktree'], entries + '\n')
    return run(remoteDir, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'commit'])
  }
  const baseSha = commit({ 'README.md': 'v1\n', 'app.ts': 'export const ok = false\n' })
  run(remoteDir, ['update-ref', 'refs/heads/main', baseSha])
  const repairHead = commit({ 'README.md': 'v1\n', 'app.ts': 'export const ok = true\n' }, baseSha)
  run(remoteDir, ['update-ref', 'refs/heads/fix/repair-1673', repairHead])
  const conflictHead = commit({ 'README.md': 'v1\n', 'app.ts': 'export const ok = "conflict"\n' }, baseSha)
  run(remoteDir, ['update-ref', 'refs/heads/fix/conflict', conflictHead])
  const movedBase = commit({ 'README.md': 'v2\n', 'app.ts': 'export const ok = false\n' }, baseSha)
  return {
    root,
    remoteDir,
    coordDir,
    baseSha,
    repairHead,
    conflictHead,
    movedBase,
    remoteRef: (ref: string) => {
      try {
        return run(remoteDir, ['rev-parse', '--verify', ref])
      } catch {
        return null
      }
    },
    setMain: (sha: string) => run(remoteDir, ['update-ref', 'refs/heads/main', sha]),
  }
}

function makeRepairSummary(number: number, head: string, base: string, labels: string[]): PullSummary {
  return {
    number,
    title: `Repair PR #${number}`,
    url: `https://example.com/pr/${number}`,
    author: 'builder-1',
    draft: false,
    head,
    base,
    target: 'main',
    source: `fix/repair-${number}`,
    labels,
    files: ['app.ts'],
    issues: [1668],
    ci: 'FAILURE',
    failedChecks: ['CI gate'],
    review: 'APPROVED',
    mergeable: 'MERGEABLE',
    train: {
      fast: 'passed',
      deferred: true,
      scope: 'full',
      policyGateCount: 2,
      policyGateRuns: [],
      previousFailure: null,
    },
  }
}

test('single-writer stepTrain stays disabled unless opted in, then stages, verifies full CI, honors concurrency hold, lands via GitHub merge API, and cleans up', async (t) => {
  const { remoteDir, coordDir, baseSha, repairHead, remoteRef } = makeBareRepos(t)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const git = landingGit({
    repo: 'acme/widget',
    directory: coordDir,
    remote: remoteDir,
    target: 'main',
  })

  const basePolicy: RepoPolicy = {
    repo: 'acme/widget',
    branch: 'main',
    trainPolicy: true,
    trainExecution: false,
    trainBranchPattern: '^train/[0-9]+$',
    trainAuthorizedActors: ['maintainer-1'],
    repairAuditors: ['auditor-1'],
    requiredPrChecks: ['Scaffold smoke', 'CI gate'],
    deferredCheckPolicy: {
      checkName: 'CI gate',
      appSlug: 'github-actions',
      fastPattern: '^fast$',
      fullPattern: '^full$',
      trainBranchPrefix: 'train/',
    },
  }

  let openedPulls: { number: number; head: string; base: string; state: string; headSha: string; mergeable: boolean | null }[] = []
  let closedPulls: number[] = []
  let mergedCalls: { number: number; sha: string; mergeMethod: string }[] = []
  let trainHeadChecks: TrainChecksResult = {
    sha: '',
    state: 'pending',
    count: 1,
    passed: ['Scaffold smoke'],
    problems: [{ kind: 'check_run', name: 'CI gate', result: 'pending', url: '', id: 1 }],
  }
  let queueSafe = false

  const writer = {
    gitEnv: async () => ({}),
    createPull: async ({ head, base }: { title: string; body: string; head: string; base: string }) => {
      const headSha = remoteRef('refs/heads/' + head)!
      const num = 200 + openedPulls.length + 1
      openedPulls.push({ number: num, head, base, state: 'open', headSha, mergeable: true })
      return { number: num, html_url: `https://example.com/pr/${num}` }
    },
    closePull: async (number: number) => {
      closedPulls.push(number)
      const p = openedPulls.find((x) => x.number === number)
      if (p) p.state = 'closed'
    },
    mergePull: async (number: number, sha: string, mergeMethod: 'merge' | 'squash' | 'rebase') => {
      mergedCalls.push({ number, sha, mergeMethod })
      const p = openedPulls.find((x) => x.number === number)
      if (p) p.state = 'closed'
      return { merged: true, sha }
    },
  }

  const repairPr = makeRepairSummary(1673, repairHead, baseSha, ['bakery:repair', 'queue: repair', 'queue: approved'])
  const timeline = [
    { event: 'committed', sha: repairHead, created_at: '2026-12-30T10:00:00Z' },
    { event: 'labeled', label: { name: 'queue: repair' }, actor: { login: 'auditor-1' }, created_at: '2026-12-30T10:05:00Z' },
    { event: 'labeled', label: { name: 'queue: approved' }, actor: { login: 'maintainer-1' }, created_at: '2026-12-30T10:06:00Z' },
  ]

  const get = async (path: string) => {
    if (path.includes('/issues/1673/timeline')) return timeline
    const m = path.match(/\/pulls\/(\d+)$/)
    if (m) {
      const found = openedPulls.find((x) => x.number === Number(m[1]))
      if (!found) throw Error('404')
      return {
        number: found.number,
        state: found.state,
        mergeable: found.mergeable,
        head: { ref: found.head, sha: found.headSha },
        base: { ref: found.base },
      }
    }
    throw Error('unexpected ' + path)
  }

  const deps = (policy: RepoPolicy) => ({
    get,
    root: 'repos/acme/widget',
    policy,
    git,
    writer,
    readOverview: async () => ({
      branch: 'main',
      main: { sha: baseSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
      truncated: false,
      pulls: [repairPr],
    }),
    readHeadChecks: async (headSha: string) => ({ ...trainHeadChecks, sha: headSha }),
    pendingAdvanceCheck: async () => ({ safeToAdvance: queueSafe, reason: queueSafe ? undefined : 'target_ci_concurrency_queue' }),
  })

  // 1. Disabled by default (separation of implementation vs operational activation).
  const disabledRes = await stepTrain(db, 'acme/widget', deps(basePolicy))
  assert.equal(disabledRes.action, 'disabled')
  assert.equal(openedPulls.length, 0)
  assert.equal(remoteRef('refs/heads/train/1'), null)

  // 2. Opted-in: Tick 1 stages official `train/1` branch + opens official PR #201.
  const activePolicy: RepoPolicy = { ...basePolicy, trainExecution: true }
  const staged = await stepTrain(db, 'acme/widget', deps(activePolicy))
  assert.equal(staged.action, 'staged_train')
  assert.equal(staged.run.trainBranch, 'train/1')
  assert.equal(staged.run.trainPullNumber, 201)
  assert.equal(staged.run.repair, true)
  assert.equal(remoteRef('refs/heads/train/1'), staged.run.trainHead)
  assert.equal(activeTrainRun(db, 'acme/widget')?.trainBranch, 'train/1')

  // 3. Tick 2: CI gate still pending -> waits without merging.
  const waiting = await stepTrain(db, 'acme/widget', deps(activePolicy))
  assert.equal(waiting.action, 'waiting_train_ci')
  assert.deepEqual(waiting.pendingChecks, ['CI gate'])
  assert.deepEqual(waiting.missingRequiredChecks, ['CI gate'])
  assert.equal(mergedCalls.length, 0)

  // 4. Tick 3: All required checks pass, but main push concurrency queue is busy -> holds without merging.
  trainHeadChecks = {
    sha: staged.run.trainHead,
    state: 'passed',
    count: 2,
    passed: ['Scaffold smoke', 'CI gate'],
    problems: [],
  }
  const held = await stepTrain(db, 'acme/widget', deps(activePolicy))
  assert.equal(held.action, 'held_train_concurrency')
  assert.equal(mergedCalls.length, 0)

  // 5. Tick 4: Concurrency clears -> merges PR #201 with exact trainHead SHA and deletes remote `train/1`.
  queueSafe = true
  const landed = await stepTrain(db, 'acme/widget', deps(activePolicy))
  assert.equal(landed.action, 'landed_train')
  assert.equal(mergedCalls.length, 1)
  assert.deepEqual(mergedCalls[0], { number: 201, sha: staged.run.trainHead, mergeMethod: 'merge' })
  assert.equal(remoteRef('refs/heads/train/1'), null)
  assert.equal(activeTrainRun(db, 'acme/widget'), null)
  assert.equal(closedPulls.length, 0)
})

test('single-writer stepTrain aborts and cleans up on approval withdrawal, base advance, or train CI failure', async (t) => {
  const { remoteDir, coordDir, baseSha, repairHead, movedBase, remoteRef, setMain } = makeBareRepos(t)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const git = landingGit({
    repo: 'acme/widget',
    directory: coordDir,
    remote: remoteDir,
    target: 'main',
  })

  const policy: RepoPolicy = {
    repo: 'acme/widget',
    branch: 'main',
    trainPolicy: true,
    trainExecution: true,
    trainBranchPattern: '^train/[0-9]+$',
    trainAuthorizedActors: ['maintainer-1'],
    repairAuditors: ['auditor-1'],
    requiredPrChecks: ['CI gate'],
    deferredCheckPolicy: {
      checkName: 'CI gate',
      appSlug: 'github-actions',
      fastPattern: '^fast$',
      fullPattern: '^full$',
      trainBranchPrefix: 'train/',
    },
  }

  let openedPulls: { number: number; head: string; base: string; state: string; headSha: string }[] = []
  let closedPulls: number[] = []
  let mergedCount = 0
  let labels = ['bakery:repair', 'queue: repair', 'queue: approved']
  let currentMainSha = baseSha
  let checksState: TrainChecksResult = {
    sha: '',
    state: 'pending',
    count: 1,
    passed: [],
    problems: [{ kind: 'check_run', name: 'CI gate', result: 'pending', url: '', id: 1 }],
  }

  const writer = {
    gitEnv: async () => ({}),
    createPull: async ({ head, base }: { title: string; body: string; head: string; base: string }) => {
      const headSha = remoteRef('refs/heads/' + head)!
      const num = 300 + openedPulls.length + 1
      openedPulls.push({ number: num, head, base, state: 'open', headSha })
      return { number: num, html_url: `https://example.com/pr/${num}` }
    },
    closePull: async (number: number) => {
      closedPulls.push(number)
      const p = openedPulls.find((x) => x.number === number)
      if (p) p.state = 'closed'
    },
    mergePull: async () => {
      mergedCount++
      return { merged: true, sha: 'f'.repeat(40) }
    },
  }

  const deps = () => ({
    get: async (path: string) => {
      if (path.includes('/issues/1673/timeline')) {
        return [
          { event: 'committed', sha: repairHead, created_at: '2026-12-30T10:00:00Z' },
          { event: 'labeled', label: { name: 'queue: repair' }, actor: { login: 'auditor-1' }, created_at: '2026-12-30T10:05:00Z' },
          { event: 'labeled', label: { name: 'queue: approved' }, actor: { login: 'maintainer-1' }, created_at: '2026-12-30T10:06:00Z' },
        ]
      }
      const m = path.match(/\/pulls\/(\d+)$/)
      if (m) {
        const found = openedPulls.find((x) => x.number === Number(m[1]))!
        return {
          number: found.number,
          state: found.state,
          mergeable: true,
          head: { ref: found.head, sha: found.headSha },
          base: { ref: found.base },
        }
      }
      throw Error('unexpected ' + path)
    },
    root: 'repos/acme/widget',
    policy,
    git,
    writer,
    readOverview: async () => ({
      branch: 'main',
      main: { sha: currentMainSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
      truncated: false,
      pulls: [makeRepairSummary(1673, repairHead, currentMainSha, labels)],
    }),
    readHeadChecks: async (headSha: string) => ({ ...checksState, sha: headSha }),
  })

  // Case A: Approval withdrawn while checking -> closes train PR #301 and deletes remote `train/1`.
  const s1 = await stepTrain(db, 'acme/widget', deps())
  assert.equal(s1.action, 'staged_train')
  labels = ['bakery:repair', 'queue: repair']
  const aborted1 = await stepTrain(db, 'acme/widget', deps())
  assert.equal(aborted1.action, 'aborted_train')
  assert.match(aborted1.reason, /approval_withdrawn_or_stale/)
  assert.deepEqual(closedPulls, [301])
  assert.equal(remoteRef('refs/heads/train/1'), null)

  // Case B: Full CI fails on `train/2` -> closes train PR #302, marks failed, deletes remote `train/2`,
  //         AND refuses to re-stage the identical failed (baseSha, riders) combination on the next tick (no infinite loop!).
  labels = ['bakery:repair', 'queue: repair', 'queue: approved']
  const s2 = await stepTrain(db, 'acme/widget', deps())
  assert.equal(s2.action, 'staged_train')
  assert.equal(s2.run.trainBranch, 'train/2')
  checksState = {
    sha: s2.run.trainHead,
    state: 'failed',
    count: 1,
    passed: [],
    problems: [{ kind: 'check_run', name: 'CI gate', result: 'failure', url: '', id: 2 }],
  }
  const failed = await stepTrain(db, 'acme/widget', deps())
  assert.equal(failed.action, 'failed_train')
  assert.deepEqual(failed.failingChecks, ['CI gate'])
  assert.deepEqual(closedPulls, [301, 302])
  assert.equal(remoteRef('refs/heads/train/2'), null)
  const noRetryLoop = await stepTrain(db, 'acme/widget', deps())
  assert.equal(noRetryLoop.action, 'idle')
  assert.match(noRetryLoop.reason, /train_combination_already_failed/)
  assert.equal(openedPulls.length, 2)

  // Case C: After `main` advances to `movedBase`, a fresh train `train/3` can stage; if rider becomes draft or excluded,
  //         active train aborts cleanly and cleans up!
  setMain(movedBase)
  currentMainSha = movedBase
  checksState = { sha: '', state: 'pending', count: 1, passed: [], problems: [{ kind: 'check_run', name: 'CI gate', result: 'pending', url: '', id: 3 }] }
  const s3 = await stepTrain(db, 'acme/widget', deps())
  assert.equal(s3.action, 'staged_train')
  assert.equal(s3.run.trainBranch, 'train/3')
  labels = ['bakery:repair', 'queue: repair', 'queue: approved', 'bakery:manual']
  const abortedParked = await stepTrain(db, 'acme/widget', deps())
  assert.equal(abortedParked.action, 'aborted_train')
  assert.match(abortedParked.reason, /rider_invalidated:#1673/)
  assert.equal(remoteRef('refs/heads/train/3'), null)
  assert.equal(mergedCount, 0)
})

test('single-writer stepTrain recovers lost mergePull acknowledgement as landed and refuses duplicate open official train PRs', async (t) => {
  const { remoteDir, coordDir, baseSha, repairHead, movedBase, remoteRef, setMain } = makeBareRepos(t)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const git = landingGit({
    repo: 'acme/widget',
    directory: coordDir,
    remote: remoteDir,
    target: 'main',
  })

  const policy: RepoPolicy = {
    repo: 'acme/widget',
    branch: 'main',
    trainPolicy: true,
    trainExecution: true,
    trainBranchPattern: '^train/[0-9]+$',
    trainAuthorizedActors: ['maintainer-1'],
    repairAuditors: ['auditor-1'],
    requiredPrChecks: ['CI gate'],
    deferredCheckPolicy: {
      checkName: 'CI gate',
      appSlug: 'github-actions',
      fastPattern: '^fast$',
      fullPattern: '^full$',
      trainBranchPrefix: 'train/',
    },
  }

  let currentMainSha = baseSha
  let extraOpenPulls: PullSummary[] = [
    {
      ...makeRepairSummary(99, repairHead, baseSha, []),
      source: 'train/99',
      train: undefined,
    },
  ]
  const openedPulls: {
    number: number
    head: string
    base: string
    state: string
    merged: boolean
    mergeCommitSha: string
    headSha: string
  }[] = []
  let mergeAttempts = 0

  const writer = {
    gitEnv: async () => ({}),
    createPull: async ({ head, base }: { title: string; body: string; head: string; base: string }) => {
      const headSha = remoteRef('refs/heads/' + head)!
      const num = 400 + openedPulls.length + 1
      openedPulls.push({ number: num, head, base, state: 'open', merged: false, mergeCommitSha: '', headSha })
      return { number: num, html_url: `https://example.com/pr/${num}` }
    },
    closePull: async () => {
      throw Error('should not close a merged train PR')
    },
    mergePull: async (number: number) => {
      mergeAttempts++
      // Simulate GitHub merging the PR and advancing main, THEN HTTP response timing out before SQLite updates!
      const found = openedPulls.find((x) => x.number === number)!
      found.state = 'closed'
      found.merged = true
      found.mergeCommitSha = movedBase
      setMain(movedBase)
      currentMainSha = movedBase
      throw Error('ETIMEDOUT after GitHub merged PR')
    },
  }

  const repairPr = () =>
    makeRepairSummary(1673, repairHead, currentMainSha, ['bakery:repair', 'queue: repair', 'queue: approved'])
  const deps = () => ({
    get: async (path: string) => {
      if (path.includes('/issues/1673/timeline')) {
        return [
          { event: 'committed', sha: repairHead, created_at: '2026-12-30T10:00:00Z' },
          { event: 'labeled', label: { name: 'queue: repair' }, actor: { login: 'auditor-1' }, created_at: '2026-12-30T10:05:00Z' },
          { event: 'labeled', label: { name: 'queue: approved' }, actor: { login: 'maintainer-1' }, created_at: '2026-12-30T10:06:00Z' },
        ]
      }
      const m = path.match(/\/pulls\/(\d+)$/)
      if (m) {
        const found = openedPulls.find((x) => x.number === Number(m[1]))!
        return {
          number: found.number,
          state: found.state,
          merged: found.merged,
          merge_commit_sha: found.mergeCommitSha,
          mergeable: true,
          head: { ref: found.head, sha: found.headSha },
          base: { ref: found.base },
        }
      }
      throw Error('unexpected ' + path)
    },
    root: 'repos/acme/widget',
    policy,
    git,
    writer,
    readOverview: async () => ({
      branch: 'main',
      main: { sha: currentMainSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
      truncated: false,
      pulls: [repairPr(), ...extraOpenPulls],
    }),
    readHeadChecks: async (headSha: string) => ({
      sha: headSha,
      state: 'passed',
      count: 1,
      passed: ['CI gate'],
      problems: [],
    }),
  })

  // 1. Existing open `train/99` PR on GitHub prevents opening a duplicate official train PR.
  const blockedDup = await stepTrain(db, 'acme/widget', deps())
  assert.equal(blockedDup.action, 'idle')
  assert.equal(blockedDup.reason, 'existing_official_train_pull_open:#99')
  assert.equal(openedPulls.length, 0)

  // 2. Once `train/99` is gone, stage `train/1`, hit lost-ack timeout on mergePull, and recover cleanly as `landed_train`!
  extraOpenPulls = []
  const staged = await stepTrain(db, 'acme/widget', deps())
  assert.equal(staged.action, 'staged_train')
  await assert.rejects(() => stepTrain(db, 'acme/widget', deps()), /ETIMEDOUT/)
  assert.equal(mergeAttempts, 1)
  // Next tick MUST check liveTrainPr BEFORE liveTip !== baseSha and recover as `landed_train` (NOT aborted_train: base_moved)!
  const recovered = await stepTrain(db, 'acme/widget', deps())
  assert.equal(recovered.action, 'landed_train')
  assert.equal(recovered.mergeSha, movedBase)
  assert.equal(recovered.run.state, 'landed')
  assert.equal(remoteRef('refs/heads/train/1'), null)
  assert.equal(activeTrainRun(db, 'acme/widget'), null)
})

test('stepTrain skips occupied remote train numbers, only CAS-deletes refs it pushed, records squash landedRiders proof, blocks re-staging exact landed head, and preserves updated PR heads', async (t) => {
  const { remoteDir, coordDir, baseSha, repairHead, movedBase, remoteRef, setMain } = makeBareRepos(t)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  // Populate historical remote refs train/1, train/2, train/258 on remoteDir before local DB has any rows!
  execFileSync('git', ['update-ref', 'refs/heads/train/1', baseSha], { cwd: remoteDir, env: gitEnv })
  execFileSync('git', ['update-ref', 'refs/heads/train/2', baseSha], { cwd: remoteDir, env: gitEnv })
  execFileSync('git', ['update-ref', 'refs/heads/train/258', baseSha], { cwd: remoteDir, env: gitEnv })
  // Create a fresh follow-up commit on PR #1673 (simulating an updated PR head after squash).
  const blobNew = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: remoteDir,
    env: gitEnv,
    input: 'export const ok = "v2"\n',
    encoding: 'utf8',
  }).trim()
  const readmeBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: remoteDir,
    env: gitEnv,
    input: 'v2\n',
    encoding: 'utf8',
  }).trim()
  const treeNew = execFileSync('git', ['mktree'], {
    cwd: remoteDir,
    env: gitEnv,
    input: `100644 blob ${readmeBlob}\tREADME.md\n100644 blob ${blobNew}\tapp.ts\n`,
    encoding: 'utf8',
  }).trim()
  const updatedHead = execFileSync('git', ['commit-tree', treeNew, '-p', movedBase, '-m', 'followup'], {
    cwd: remoteDir,
    env: gitEnv,
    encoding: 'utf8',
  }).trim()

  const git = landingGit({
    repo: 'acme/widget',
    directory: coordDir,
    remote: remoteDir,
    target: 'main',
  })

  const policy: RepoPolicy = {
    repo: 'acme/widget',
    branch: 'main',
    trainPolicy: true,
    trainExecution: true,
    trainBranchPattern: '^train/[0-9]+$',
    trainAuthorizedActors: ['maintainer-1'],
    repairAuditors: ['auditor-1'],
    trainMergeMethod: 'squash',
    requiredPrChecks: ['CI gate'],
    deferredCheckPolicy: {
      checkName: 'CI gate',
      appSlug: 'github-actions',
      fastPattern: '^fast$',
      fullPattern: '^full$',
      trainBranchPrefix: 'train/',
    },
  }

  let currentMainSha = baseSha
  let currentPrHead = repairHead
  const openedPulls: { number: number; head: string; base: string; state: string; headSha: string }[] = []
  const deletedBranches: string[] = []
  const trackedGit = {
    ...git,
    deleteRemoteBranch: (branch: string, expectedHead: string) => {
      deletedBranches.push(branch)
      return git.deleteRemoteBranch(branch, expectedHead)
    },
  }

  const writer = {
    gitEnv: async () => ({}),
    createPull: async ({ head, base }: { title: string; body: string; head: string; base: string }) => {
      const headSha = remoteRef('refs/heads/' + head)!
      const num = 500 + openedPulls.length + 1
      openedPulls.push({ number: num, head, base, state: 'open', headSha })
      return { number: num, html_url: `https://example.com/pr/${num}` }
    },
    closePull: async (number: number) => {
      const p = openedPulls.find((x) => x.number === number)
      if (p) p.state = 'closed'
    },
    mergePull: async (number: number, _sha: string, mergeMethod: 'merge' | 'squash' | 'rebase') => {
      assert.equal(mergeMethod, 'squash')
      const p = openedPulls.find((x) => x.number === number)
      if (p) p.state = 'closed'
      setMain(movedBase)
      currentMainSha = movedBase
      return { merged: true, sha: movedBase }
    },
  }

  const deps = (overrideGit = trackedGit) => ({
    get: async (path: string) => {
      if (path.includes('/issues/1673/timeline')) {
        return [
          { event: 'committed', sha: currentPrHead, created_at: '2026-12-30T10:00:00Z' },
          { event: 'labeled', label: { name: 'queue: repair' }, actor: { login: 'auditor-1' }, created_at: '2026-12-30T10:05:00Z' },
          { event: 'labeled', label: { name: 'queue: approved' }, actor: { login: 'maintainer-1' }, created_at: '2026-12-30T10:06:00Z' },
        ]
      }
      const m = path.match(/\/pulls\/(\d+)$/)
      if (m) {
        const found = openedPulls.find((x) => x.number === Number(m[1]))!
        return {
          number: found.number,
          state: found.state,
          mergeable: true,
          head: { ref: found.head, sha: found.headSha },
          base: { ref: found.base },
        }
      }
      throw Error('unexpected ' + path)
    },
    root: 'repos/acme/widget',
    policy,
    git: overrideGit,
    writer,
    readOverview: async () => ({
      branch: 'main',
      main: { sha: currentMainSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
      truncated: false,
      pulls: [makeRepairSummary(1673, currentPrHead, currentMainSha, ['bakery:repair', 'queue: repair', 'queue: approved'])],
    }),
    readHeadChecks: async (headSha: string) => ({
      sha: headSha,
      state: 'passed',
      count: 1,
      passed: ['CI gate'],
      problems: [],
    }),
  })

  // 1. If pushNewBranch fails before pushedByUs=true (e.g. concurrent external branch creation),
  //    stepTrain MUST NOT call deleteRemoteBranch on a ref it never created!
  const failingPushGit = {
    ...trackedGit,
    pushNewBranch: () => {
      throw Error('remote ref already exists')
    },
  }
  const pushFail = await stepTrain(db, 'acme/widget', deps(failingPushGit))
  assert.equal(pushFail.action, 'aborted_train')
  assert.equal(pushFail.run.trainBranch, 'train/259')
  assert.equal(deletedBranches.length, 0)
  assert.equal(remoteRef('refs/heads/train/258'), baseSha)

  // 2. Normal staging skips occupied remote train/1..258 AND prior local 259 -> allocates train/260!
  const staged = await stepTrain(db, 'acme/widget', deps())
  assert.equal(staged.action, 'staged_train')
  assert.equal(staged.run.trainBranch, 'train/260')
  assert.equal(staged.run.pushedByUs, true)
  assert.equal(remoteRef('refs/heads/train/260'), staged.run.trainHead)

  // 3. Squash merge succeeds -> records durable landedRiders proof and CAS-deletes ONLY train/260 (never train/1..258!).
  const landed = await stepTrain(db, 'acme/widget', deps())
  assert.equal(landed.action, 'landed_train')
  assert.equal(landed.mergeSha, movedBase)
  assert.equal(landed.run.mergeMethod, 'squash')
  assert.equal(landed.run.landedRiders?.length, 1)
  assert.equal(landed.run.landedRiders?.[0].number, 1673)
  assert.equal(landed.run.landedRiders?.[0].head, repairHead)
  assert.equal(landed.run.landedRiders?.[0].mergeSha, movedBase)
  assert.deepEqual(deletedBranches, ['train/260'])
  assert.equal(remoteRef('refs/heads/train/258'), baseSha)
  assert.equal(remoteRef('refs/heads/train/260'), null)
  assert.equal(listLandedTrainRiders(db, 'acme/widget').length, 1)

  // 4. PR #1673 is STILL open on GitHub at the EXACT same `repairHead` after squash -> MUST NOT re-stage!
  const blockedRestage = await stepTrain(db, 'acme/widget', deps())
  assert.equal(blockedRestage.action, 'idle')
  assert.match(blockedRestage.reason, /rider_head_already_landed_via_train:#1673/)

  // 5. PR #1673 receives a NEW commit (`updatedHead`) with fresh independent approval/audit -> preserved and stages `train/261`!
  currentPrHead = updatedHead
  const restagedNewHead = await stepTrain(db, 'acme/widget', deps())
  assert.equal(restagedNewHead.action, 'staged_train')
  assert.equal(restagedNewHead.run.trainBranch, 'train/261')
  assert.equal(restagedNewHead.run.riders[0].head, updatedHead)
})

test('activeTrainHold holds normal landing & doomed old-base direct staging, preserves direct-repair hold, and immediately resumes staging once train finishes', async (t) => {
  const { candidates } = await import('../candidates.ts')
  const { integrate } = await import('../landing.ts')
  const { reservations } = await import('../queue.ts')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const tipSha = 'a'.repeat(40)
  const cand1Head = '1'.repeat(40)
  const cand2Head = '2'.repeat(40)
  const batch1Head = '3'.repeat(40)
  const batch2Head = '4'.repeat(40)
  const repairHead = '5'.repeat(40)
  const repairBatchHead = '6'.repeat(40)

  const makeRow = (number: number, path: string, repairBase?: string) => ({
    repo: 'acme/widget',
    number,
    title: 'Issue #' + number,
    url: 'https://example.com/issues/' + number,
    group: 'Open' as const,
    stage: 'Todo' as const,
    githubStatus: 'Todo',
    stateReason: '',
    workflow: 'ready' as const,
    assign: '',
    priority: null,
    parent: null,
    revision: 'r1',
    children: 0,
    owners: [],
    blockedBy: [],
    labels: repairBase ? ['bakery:ready', 'bakery:repair'] : ['bakery:ready'],
    parentUrl: null,
    assignment: null,
    scope: {
      paths: [path],
      devices: [],
      dependsOn: [],
      ...(repairBase ? { repair: { failingSha: repairBase, repro: 'test', verify: 'test' } } : {}),
    },
  })

  const queue = candidates(db, 'acme/widget', { gates: ['review'] })
  const jobs = reservations(db, 'acme/widget')
  const rows = [makeRow(10, 'src/a.ts'), makeRow(11, 'src/b.ts')]

  // Case 1: Normal front batch is 100% gate-verified, second candidate is queued, and train/260 is active.
  // Direct integrate MUST hold landing (never call advance) AND hold new normal staging on the doomed old base
  // until the active official train clears, then immediately resume staging once activeTrainHold returns null!
  const cl1 = jobs.claim(rows, 10, 'slot-1', '11111111-1111-4111-8111-111111111101', 'r1', rows[0].scope)
  const cl2 = jobs.claim(rows, 11, 'slot-1', '11111111-1111-4111-8111-111111111102', 'r1', rows[1].scope)
  const c1 = queue.submit(cl1, cand1Head, tipSha)
  queue.submit(cl2, cand2Head, tipSha)
  const b1 = queue.stageBatch({
    candidateIds: [c1],
    parent: tipSha,
    head: batch1Head,
    commits: { [c1]: batch1Head },
    core: false,
  })
  const chk1 = queue.take('slot-2', '11111111-1111-4111-8111-111111111111', ['review'])!
  queue.report('slot-2', chk1.fence, b1.head, 'pass', 1, 'ok')

  let advancedCount = 0
  let stagedHeads: string[] = []
  const mockGit = {
    tip: () => tipSha,
    tipAsync: async () => tipSha,
    anchorTip: () => {},
    anchorTipIfNewerAsync: async () => {},
    cleanupStaleTmpPacks: () => [],
    fetchCommit: () => {},
    ensureLocalCommit: () => {},
    ensureLocalCommitAsync: async () => {},
    hasAncestor: (a: string, b: string) => a === b || a === tipSha,
    isAncestor: () => true,
    isAncestorAsync: async () => true,
    inspect: () => ({ base: tipSha, files: ['src/b.ts'] }),
    inspectAsync: async () => ['src/b.ts'],
    stack: (_parent: string, _base: string, head: string) => (head === repairHead ? repairBatchHead : batch2Head),
    stage: (head: string) => {
      stagedHeads.push(head)
    },
    prune: () => true,
    listCheckRefs: () => [],
    listBranchNumbers: () => [],
    advance: () => {
      advancedCount++
    },
    assembleTrain: () => batch2Head,
    pushNewBranch: () => {},
    deleteRemoteBranch: () => true,
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
  }

  const normalHold1 = await integrate(queue, mockGit as never, async () => {}, {
    maxBatchSize: 1,
    pipelineDepth: 2,
    activeTrainHold: () => ({ reason: 'active_train_in_flight:train/260' }),
  })
  // Neither advance nor doomed speculative staging runs while train/260 is in flight!
  assert.equal(normalHold1.next, 'wait')
  assert.equal((normalHold1 as { reason?: string }).reason, 'active_train_in_flight:train/260')
  assert.equal(advancedCount, 0)
  assert.deepEqual(stagedHeads, [], 'c2 MUST stay queued without wasted staging while official train is in flight')
  assert.equal(queue.list().find((c) => c.claim.number === 11)?.state, 'queued')

  // Once train/260 clears (activeTrainHold returns null), normal landing/staging immediately resumes!
  const resumed = await integrate(queue, mockGit as never, async () => {}, {
    maxBatchSize: 1,
    pipelineDepth: 2,
    activeTrainHold: () => null,
  })
  assert.equal(resumed.next, 'landed')
  assert.equal(advancedCount, 1)

  // Case 2: Direct repair batch on failing main MUST ALSO yield to activeTrainHold (never bypasses it!).
  advancedCount = 0
  const db2 = new DatabaseSync(':memory:')
  t.after(() => db2.close())
  const queue2 = candidates(db2, 'acme/widget', { gates: ['review'] })
  const jobs2 = reservations(db2, 'acme/widget')
  const rRows = [makeRow(12, 'src/fix.ts', tipSha)]
  const rcl = jobs2.claim(rRows, 12, 'slot-1', '22222222-2222-4222-8222-222222222201', 'r1', rRows[0].scope, undefined, {
    repairBase: tipSha,
  })
  const rc = queue2.submit(rcl, repairHead, tipSha, { repair: true, repairBase: tipSha })
  const rb = queue2.stageBatch({
    candidateIds: [rc],
    parent: tipSha,
    head: repairBatchHead,
    commits: { [rc]: repairBatchHead },
    core: true,
    repair: true,
    repairBase: tipSha,
  })
  const rchk = queue2.take('slot-2', '22222222-2222-4222-8222-222222222222', ['review'])!
  queue2.report('slot-2', rchk.fence, rb.head, 'pass', 1, 'ok')

  const repairHold = await integrate(queue2, mockGit as never, async () => {}, {
    repairMode: 'direct',
    targetChecks: async () => ({ sha: tipSha, state: 'failed' }),
    activeTrainHold: () => ({ reason: 'active_train_in_flight:train/260' }),
  })
  assert.equal(repairHold.next, 'wait')
  assert.equal((repairHold as { reason?: string }).reason, 'active_train_in_flight:train/260')
  assert.equal(advancedCount, 0)
})

test('writer heartbeat persistence separates live/stale/stopped/unknown, guards shutdown with CAS, and strips sensitive data', async (t) => {
  const {
    markWriterStopped,
    readLocalWriterHeartbeat,
    readWriterHeartbeat,
    recordWriterHeartbeat,
  } = await import('../fleet.ts')
  const dir = mkdtempSync(join(tmpdir(), 'bakery-writer-hb-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'coordination.sqlite')

  // Missing DB -> unobservable -> unknown (never creates file or lies false/true).
  const missingObs = readLocalWriterHeartbeat('acme/widget', { dbPath })
  assert.equal(missingObs.observable, false)
  assert.equal(missingObs.liveness, 'unknown')
  assert.equal(missingObs.heartbeat, undefined)

  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL')
  let dbClosed = false
  t.after(() => {
    if (!dbClosed) db.close()
  })
  // Empty WAL DB without writer_heartbeats table -> unknown.
  assert.equal(readWriterHeartbeat(db, 'acme/widget').liveness, 'unknown')

  const t0 = 1_750_000_000_000
  const saved = recordWriterHeartbeat(db, 'Acme/Widget', {
    instanceId: 'writer-instance-1',
    watch: true,
    directLanding: true,
    trainPolicy: true,
    trainExecution: false,
    installationTrainEnabled: false,
    lastOutcome: 'Wait /path/secret?token=ghp_123',
    buildId: 'a0511e32b037',
    version: '0.1.4',
    protocolVersion: 3,
    now: t0,
  })
  // Sensitive fields never persisted in heartbeat payload (no instanceId, no raw path/token in lastOutcome).
  assert.equal('instanceId' in saved, false)
  assert.equal(saved.repo, 'acme/widget')
  assert.equal(saved.trainCapable, false)
  assert.equal(saved.lastOutcome, undefined)

  recordWriterHeartbeat(db, 'acme/widget', {
    instanceId: 'writer-instance-1',
    watch: true,
    directLanding: true,
    trainPolicy: true,
    trainExecution: false,
    installationTrainEnabled: false,
    lastOutcome: 'idle',
    buildId: 'a0511e32b037',
    version: '0.1.4',
    protocolVersion: 3,
    now: t0,
  })

  // Separate read-only observer (no DB handle passed) reads exact live heartbeat.
  const roLive = readLocalWriterHeartbeat('acme/widget', { dbPath, now: t0 + 15_000 })
  assert.equal(roLive.observable, true)
  assert.equal(roLive.liveness, 'live')
  assert.equal(roLive.ageMs, 15_000)
  assert.equal(roLive.heartbeat?.buildId, 'a0511e32b037')
  assert.equal(roLive.heartbeat?.lastOutcome, 'idle')

  // Unrelated repo in same DB stays unknown (no cross-repo bleed).
  assert.equal(readLocalWriterHeartbeat('other/repo', { dbPath, now: t0 + 15_000 }).liveness, 'unknown')

  // Past staleAfterMs -> stale (dead/hung writer).
  const staleObs = readWriterHeartbeat(db, 'acme/widget', { now: t0 + 125_000 })
  assert.equal(staleObs.liveness, 'stale')
  assert.equal(staleObs.ageMs, 125_000)

  // Future timestamp > 60s skew -> fail-closed unknown.
  const skewedObs = readWriterHeartbeat(db, 'acme/widget', { now: t0 - 90_000 })
  assert.equal(skewedObs.liveness, 'unknown')

  // Restart race CAS: replacement writer-instance-2 takes over; old writer-instance-1 clean exit MUST NOT clobber it.
  recordWriterHeartbeat(db, 'acme/widget', {
    instanceId: 'writer-instance-2',
    watch: true,
    directLanding: true,
    trainPolicy: true,
    trainExecution: false,
    installationTrainEnabled: false,
    lastOutcome: 'idle',
    buildId: 'b1622f43c148',
    version: '0.1.4',
    protocolVersion: 3,
    now: t0 + 20_000,
  })
  assert.equal(markWriterStopped(db, 'acme/widget', 'writer-instance-1', 'stopped', t0 + 21_000), false)
  const stillLive = readWriterHeartbeat(db, 'acme/widget', { now: t0 + 22_000 })
  assert.equal(stillLive.liveness, 'live')
  assert.equal(stillLive.heartbeat?.buildId, 'b1622f43c148')

  // Replacement writer clean exit marks stopped immediately.
  assert.equal(markWriterStopped(db, 'acme/widget', 'writer-instance-2', 'stopped', t0 + 25_000), true)
  const stoppedObs = readWriterHeartbeat(db, 'acme/widget', { now: t0 + 26_000 })
  assert.equal(stoppedObs.liveness, 'stopped')
  assert.equal(stoppedObs.heartbeat?.state, 'stopped')
  // Read-only observer continues to read cleanly after WAL checkpoint/close removes -wal/-shm.
  db.close()
  dbClosed = true
  const roAfterClose = readLocalWriterHeartbeat('acme/widget', { dbPath, now: t0 + 26_000 })
  assert.equal(roAfterClose.observable, true)
  assert.equal(roAfterClose.liveness, 'stopped')
})

test('recovery diagnostics cleanly separate normal pause, call cancellation, and worker/writer liveness without auto-resume bypass', async (t) => {
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { team } = await import('../team.ts')
  const { reservations } = await import('../queue.ts')
  const now = Date.now()
  const tipSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const delivery = {
    branch: 'main',
    truncated: false,
    main: { sha: tipSha, state: 'passed', problems: [] },
    pulls: [],
  } as never
  const makeTicket = (num: number, path: string) => ({
    repo: 'acme/widget',
    number: num,
    title: `Task ${num}`,
    url: `https://example.com/acme/widget/issues/${num}`,
    revision: `rev-${num}`,
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    priority: 'P1' as const,
    labels: ['bakery:ready'],
    owners: [],
    children: 0,
    assign: null,
    parentUrl: null,
    scope: { paths: [path], devices: [], dependsOn: [] },
  })
  const rows = [makeTicket(101, 'src/a.ts'), makeTicket(102, 'src/b.ts')] as never
  const activeClaimBase = {
    number: 101,
    owner: 'slot-1@11111111-1111-4111-8111-111111111111',
    fence: '11111111-1111-4111-8111-111111111111',
    revision: 'rev-101',
    scope: { paths: ['src/a.ts'], devices: [], dependsOn: [] },
    parentUrl: null,
    assignment: null,
    started: false,
    expires: now + 600_000,
    progress: { heartbeatAt: now - 5_000, step: 'tests' },
  }
  const activeClaim = activeClaimBase as never
  const liveWriter = {
    observable: true,
    liveness: 'live' as const,
    ageMs: 3_000,
    staleAfterMs: 120_000,
    heartbeat: {
      repo: 'acme/widget',
      state: 'running' as const,
      lastSeenAt: now - 3_000,
      buildId: 'a0511e32b037',
      version: '0.1.4',
      protocolVersion: 3,
      watch: true,
      directLanding: true,
      trainPolicy: false,
      trainExecution: false,
      installationTrainEnabled: false,
      trainCapable: false,
      lastOutcome: 'idle',
    },
  }
  const freshRuntime = {
    version: '0.1.4',
    protocolVersion: 3,
    buildId: 'a0511e32b037',
    installedBuildId: 'a0511e32b037',
    staleSession: false,
  }

  // Case 1: External pause + cancelled read/wait call while active worker & writer are healthy.
  const pausedBoard = dashboard('acme/widget', 'local-coordinator-only', delivery, rows, [activeClaim], 4, [], null, [], null, {
    runtime: freshRuntime,
    writerConfiguredHere: false,
    writerHeartbeat: liveWriter,
    pauseObserved: true,
    callCancelled: true,
  })
  assert.equal(pausedBoard.recovery.writer.configuredHere, false)
  assert.equal(pausedBoard.recovery.writer.liveness, 'live')
  assert.equal(pausedBoard.recovery.writer.connected, true)
  assert.equal(pausedBoard.recovery.diagnostics.pause.state, 'orchestrator_paused')
  assert.equal(pausedBoard.recovery.diagnostics.pause.expected, true)
  assert.equal(pausedBoard.recovery.diagnostics.pause.autoResumeAllowed, false)
  assert.equal(pausedBoard.recovery.diagnostics.callCancellation.observed, true)
  assert.equal(pausedBoard.recovery.diagnostics.callCancellation.invalidatesActiveWork, false)
  assert.equal(pausedBoard.recovery.diagnostics.callCancellation.requiresReclaim, false)
  assert.equal(pausedBoard.recovery.diagnostics.workerLiveness.state, 'alive')
  assert.equal(pausedBoard.recovery.diagnostics.workerLiveness.activeWorkers, 1)
  assert.equal(pausedBoard.recovery.diagnostics.workerLiveness.activeWithFreshHeartbeat, 1)
  assert.equal(pausedBoard.recovery.diagnostics.workerLiveness.activeAwaitingHeartbeat, 0)
  assert.equal(pausedBoard.recovery.diagnostics.workerLiveness.expiredOrStopRequired, 0)
  assert.equal(pausedBoard.recovery.diagnostics.workerLiveness.writerLiveness, 'live')
  assert.equal(pausedBoard.recovery.diagnostics.workerLiveness.canReclaimWithoutStopConfirmation, false)
  assert.equal(pausedBoard.next, 'respect_pause')
  assert.equal(pausedBoard.recovery.saturation.shouldDispatch, false)
  assert.equal(pausedBoard.recovery.saturation.reason, 'orchestrator_paused')
  assert.equal(pausedBoard.recovery.waiting.status, 'orchestrator_paused')
  assert.ok(pausedBoard.recovery.nextPermittedActions.some((a) => a.action === 'respect_pause'))
  assert.ok(!pausedBoard.recovery.nextPermittedActions.some((a) => a.action === 'claim_scoped_work'))
  // frame() preserves pause boundary (zero auto-resume briefs, matching top-level next) while keeping diagnostics visible.
  const pausedSwarm = frame(pausedBoard, 4)
  assert.equal(pausedSwarm.next, 'respect_pause')
  assert.deepEqual(pausedSwarm.briefs, [])

  // Case 2: External pause MUST NOT hide an actually expired worker lease requiring stop confirmation.
  const expiredClaim = { ...activeClaimBase, expires: now - 10_000 } as never
  const pausedWithExpired = dashboard(
    'acme/widget',
    'local-coordinator-only',
    delivery,
    rows,
    [expiredClaim],
    4,
    [],
    null,
    [],
    null,
    {
      runtime: freshRuntime,
      writerConfiguredHere: false,
      writerHeartbeat: liveWriter,
      pauseObserved: true,
    },
  )
  assert.equal(pausedWithExpired.recovery.diagnostics.pause.state, 'orchestrator_paused')
  assert.equal(pausedWithExpired.recovery.diagnostics.workerLiveness.state, 'stop_confirmation_required')
  assert.equal(pausedWithExpired.recovery.diagnostics.workerLiveness.expiredOrStopRequired, 1)
  assert.equal(pausedWithExpired.recovery.saturation.shouldDispatch, false)
  assert.ok(pausedWithExpired.recovery.nextPermittedActions.some((a) => a.action === 'confirm_stop'))

  // Case 3: Cancelled call WITHOUT pause does not misclassify active workers or block normal dispatch.
  const cancelledOnly = dashboard(
    'acme/widget',
    'local-coordinator-only',
    delivery,
    rows,
    [activeClaim],
    4,
    [],
    null,
    [],
    null,
    {
      runtime: freshRuntime,
      writerConfiguredHere: false,
      writerHeartbeat: liveWriter,
      callCancelled: true,
    },
  )
  assert.equal(cancelledOnly.recovery.diagnostics.pause.state, 'not_paused')
  assert.equal(cancelledOnly.recovery.diagnostics.callCancellation.observed, true)
  assert.equal(cancelledOnly.recovery.diagnostics.callCancellation.invalidatesActiveWork, false)
  assert.equal(cancelledOnly.recovery.diagnostics.workerLiveness.state, 'alive')
  assert.equal(cancelledOnly.recovery.saturation.shouldDispatch, true)

  // Case 4: Non-coordinator (unobservable) viewer reports workerLiveness='unknown' and writer='unknown'.
  const remoteBoard = dashboard('acme/widget', 'recommendation-only', delivery, rows, [], 4, [], null, [], null, {
    runtime: freshRuntime,
  })
  assert.equal(remoteBoard.recovery.diagnostics.workerLiveness.state, 'unknown')
  assert.equal(remoteBoard.recovery.writer.liveness, 'unknown')
  assert.equal(remoteBoard.recovery.writer.connected, 'unknown')

  // Case 5: Aborting team.wait() returns callCancelled=true, workersAffected=false, autoResume=false without releasing active leases.
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/widget'
  const jobs = reservations(db, repo)
  const r = [makeTicket(101, 'src/a.ts')] as never
  jobs.claim(r, 101, 'slot-1', '33333333-3333-4333-8333-333333333301', 'rev-101', {
    paths: ['src/a.ts'],
    devices: [],
    dependsOn: [],
  })
  const members = team(db, repo)
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 25)
  const waitRes = await members.wait(members.cursor(), 10, ac.signal)
  assert.equal(waitRes.callCancelled, true)
  assert.equal(waitRes.workersAffected, false)
  assert.equal(waitRes.autoResume, false)
  assert.equal(jobs.list().length, 1)

  // Case 6: Cancelled fleetRequest('work' / 'candidate_take') short-circuits without allocating a claim or check.
  const { fleetRequest, fleetSlots } = await import('../fleet.ts')
  const enrolled = fleetSlots(db, repo).enroll({
    name: 'worker-1',
    roles: ['build', 'review'],
    withToken: true,
  })
  const aborted = new AbortController()
  aborted.abort()
  let dispatchedCalls = 0
  const abortedWork = (await fleetRequest(
    repo,
    { token: enrolled.token! },
    {
      slot: enrolled.slot,
      action: 'work',
      args: { requestId: '44444444-4444-4444-8444-444444444401', waitSeconds: 5 },
    },
    {
      db,
      config: { repo, directory: '/tmp/unused', remote: 'https://example.invalid/repo.git', target: 'main' },
      signal: aborted.signal,
      run: async () => {
        dispatchedCalls++
        return { next: 'implement' }
      },
    },
  )) as { next: string; aborted?: boolean; callCancelled?: boolean; workersAffected?: boolean; autoResume?: boolean }
  assert.equal(dispatchedCalls, 0)
  assert.equal(abortedWork.next, 'wait')
  assert.equal(abortedWork.aborted, true)
  assert.equal(abortedWork.callCancelled, true)
  assert.equal(abortedWork.workersAffected, false)
  assert.equal(abortedWork.autoResume, false)
  assert.equal(jobs.list().length, 1)
})

test('status metrics prioritize main_ci_blocked, missing non-author approver/auditor, and disabled train execution over held non-runnable review waits; swarm separates boardTruncated vs briefsTruncated', async (t) => {
  const { buildQueueMetricsContext, candidates } = await import('../candidates.ts')
  const { readObservedBoardContext, recordObservedBoardContext } = await import('../fleet.ts')
  const { reservations } = await import('../queue.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { humanBottleneck } = await import('../src/fleetView.ts')

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/widget'
  const mainSha = 'b35829b62991a9ea5b0d9acda9e69b65f6616369'
  const queue = candidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
  const jobs = reservations(db, repo)

  const makeRow = (num: number, path: string) =>
    ({
      repo,
      number: num,
      title: `Task ${num}`,
      url: `https://example.com/${repo}/issues/${num}`,
      revision: `rev-${num}`,
      group: 'Open' as const,
      stage: 'Todo' as const,
      workflow: 'ready' as const,
      priority: 'P1' as const,
      labels: ['bakery:ready'],
      owners: [],
      children: 0,
      assign: null,
      parentUrl: null,
      scope: { paths: [path], devices: [], dependsOn: [] },
    }) as never

  // Stage 3 chained checking batches on failing main that only still need `review` (non-runnable while main is red).
  let parent = mainSha
  for (let i = 1; i <= 3; i++) {
    const head = String(i).repeat(40)
    const row = makeRow(200 + i, `src/f${i}.ts`)
    const claim = jobs.claim([row], 200 + i, `builder-${i}`, `55555555-5555-4555-8555-55555555550${i}`, `rev-${200 + i}`, {
      paths: [`src/f${i}.ts`],
      devices: [],
      dependsOn: [],
    })
    const cid = queue.submit(claim, head, mainSha)
    const batch = queue.stageBatch({
      candidateIds: [cid],
      parent,
      head,
      commits: { [cid]: head },
      core: false,
    })
    for (const [idx, gate] of (['linux', 'macos', 'windows'] as const).entries()) {
      const chk = queue.take(`verifier-${i}-${idx}`, `66666666-6666-4666-8666-666666666${i}0${idx}`, [gate])!
      queue.report(`verifier-${i}-${idx}`, chk.fence, batch.head, 'pass', 1, 'ok')
    }
    parent = head
  }

  const slotCaps = Array.from({ length: 14 }, () => ['build', 'review', 'linux', 'macos', 'windows'])
  const t0 = 1_798_670_000_000
  const savedCtx = recordObservedBoardContext(db, repo, {
    branch: 'main',
    mainSha,
    mainState: 'failed',
    repairPulls: [{ number: 1673, author: 'author-1', fullCiPassed: true, hasAuditRepairLabel: false }],
    now: t0,
  })
  assert.ok(savedCtx)
  const freshObs = readObservedBoardContext(db, repo, { now: t0 + 5_000 })
  assert.equal(freshObs.stale, false)
  assert.equal(freshObs.context?.mainState, 'failed')

  const policy = {
    branch: 'main',
    trainPolicy: true,
    trainExecution: false,
    trainAuthorizedActors: [] as string[],
    repairAuditors: [] as string[],
  }
  const metricsCtx = buildQueueMetricsContext({
    batches: queue.batches(),
    records: queue.receipts(),
    gates: ['review', 'linux', 'macos', 'windows'],
    policy,
    repairMode: 'pull_request',
    main: { branch: freshObs.context!.branch, sha: freshObs.context!.mainSha, state: freshObs.context!.mainState },
    repairPulls: freshObs.context!.repairPulls,
    writer: { liveness: 'live', heartbeat: { trainExecution: false, trainCapable: false } },
    contextSource: 'cached_board',
    contextStale: freshObs.stale,
    contextSyncedAt: freshObs.context!.observedAt,
  })
  const m = queue.metrics(slotCaps, metricsCtx)

  // Real root blockers rank ahead of held review waits; held review waits are separated cleanly.
  assert.deepEqual(
    m.blockers.map((b) => b.code),
    [
      'main_ci_blocked',
      'missing_independent_approver_or_auditor',
      'train_execution_disabled',
      'held_verification',
    ],
  )
  assert.ok(m.bottleneck.startsWith('main_ci_blocked (main b35829b failed)'))
  assert.ok(m.bottleneck.includes('missing_independent_approver_or_auditor'))
  assert.ok(m.bottleneck.includes('train_execution_disabled'))
  assert.equal(m.gates.review.waiting, 0)
  assert.equal(m.gates.review.runnableWaiting, 0)
  assert.equal(m.gates.review.heldWaiting, 3)
  assert.deepEqual(m.heldVerifications, {
    batches: 3,
    totalChecks: 3,
    byGate: { review: 3 },
    reasons: ['main_ci_failed'],
  })

  // Factory UI humanBottleneck agrees with prioritized root blockers (never claims runnable review verification).
  const uiBottleneck = humanBottleneck({
    ...queue.status(),
    metrics: m,
    slots: [],
  } as never)
  assert.ok(uiBottleneck.startsWith('main_ci_blocked'))

  // Stale observed board (>10 min) never asserts stale main_ci_blocked OR stale open-PR approver blockers,
  // while static empty-policy / writer blockers still apply.
  const staleObs = readObservedBoardContext(db, repo, { now: t0 + 15 * 60_000 })
  assert.equal(staleObs.stale, true)
  const staleMetrics = queue.metrics(
    slotCaps,
    buildQueueMetricsContext({
      batches: queue.batches(),
      records: queue.receipts(),
      gates: ['review', 'linux', 'macos', 'windows'],
      policy,
      repairMode: 'pull_request',
      main: { branch: staleObs.context!.branch, sha: staleObs.context!.mainSha, state: staleObs.context!.mainState },
      repairPulls: staleObs.context!.repairPulls,
      writer: { liveness: 'live', heartbeat: { trainExecution: false, trainCapable: false } },
      contextSource: 'cached_board',
      contextStale: staleObs.stale,
      contextSyncedAt: staleObs.context!.observedAt,
    }),
  )
  assert.equal(staleMetrics.contextStale, true)
  assert.ok(!staleMetrics.blockers.some((b) => b.code === 'main_ci_blocked'))
  assert.equal(staleMetrics.blockers[0].code, 'missing_independent_approver_or_auditor')

  // With self-only actor configured, stale cached repairPulls MUST NOT trigger dynamic open-PR approver blocker.
  const staleSelfOnlyMetrics = queue.metrics(
    slotCaps,
    buildQueueMetricsContext({
      batches: queue.batches(),
      records: queue.receipts(),
      gates: ['review', 'linux', 'macos', 'windows'],
      policy: { ...policy, trainAuthorizedActors: ['author-1'], repairAuditors: ['author-1'] },
      repairMode: 'pull_request',
      main: { branch: staleObs.context!.branch, sha: staleObs.context!.mainSha, state: staleObs.context!.mainState },
      repairPulls: staleObs.context!.repairPulls,
      writer: { liveness: 'live', heartbeat: { trainExecution: false, trainCapable: false } },
      contextSource: 'cached_board',
      contextStale: staleObs.stale,
      contextSyncedAt: staleObs.context!.observedAt,
    }),
  )
  assert.ok(!staleSelfOnlyMetrics.blockers.some((b) => b.code === 'missing_independent_approver_or_auditor'))

  // trainExecution: true with stopped writer must emit single_writer_unavailable without falsely printing "trainExecution off".
  const stoppedWriterMetrics = queue.metrics(
    slotCaps,
    buildQueueMetricsContext({
      batches: queue.batches(),
      records: queue.receipts(),
      gates: ['review', 'linux', 'macos', 'windows'],
      policy: {
        branch: 'main',
        trainPolicy: true,
        trainExecution: true,
        trainAuthorizedActors: ['reviewer-2'],
        repairAuditors: ['auditor-2'],
      },
      repairMode: 'pull_request',
      main: { branch: 'main', sha: mainSha, state: 'passed' },
      writer: { liveness: 'stopped', heartbeat: { trainExecution: true, trainCapable: true } },
      contextSource: 'live',
    }),
  )
  assert.ok(stoppedWriterMetrics.blockers.some((b) => b.code === 'single_writer_unavailable'))
  assert.ok(!stoppedWriterMetrics.blockers.some((b) => b.summary.includes('trainExecution off')))
  assert.ok(!stoppedWriterMetrics.bottleneck.includes('trainExecution off'))

  // trainExecution: true with live writer missing installation opt-in reports train_executor_inactive (not "trainExecution off").
  const inactiveTrainMetrics = queue.metrics(
    slotCaps,
    buildQueueMetricsContext({
      batches: queue.batches(),
      records: queue.receipts(),
      gates: ['review', 'linux', 'macos', 'windows'],
      policy: {
        branch: 'main',
        trainPolicy: true,
        trainExecution: true,
        trainAuthorizedActors: ['reviewer-2'],
        repairAuditors: ['auditor-2'],
      },
      repairMode: 'pull_request',
      main: { branch: 'main', sha: mainSha, state: 'passed' },
      writer: { liveness: 'live', heartbeat: { trainExecution: true, trainCapable: false } },
      contextSource: 'live',
    }),
  )
  assert.ok(inactiveTrainMetrics.blockers.some((b) => b.summary.includes('train_executor_inactive')))
  assert.ok(!inactiveTrainMetrics.bottleneck.includes('trainExecution off'))

  // isObservedTimestampStale rejects NaN and future-skewed timestamps; preserveRepairPullsOnSameSha never carries over on passed main or stale records.
  const { isObservedTimestampStale } = await import('../fleet.ts')
  assert.equal(isObservedTimestampStale(Number.NaN, t0), true)
  assert.equal(isObservedTimestampStale(t0 + 120_000, t0), true)
  const passedRefresh = recordObservedBoardContext(db, repo, {
    branch: 'main',
    mainSha,
    mainState: 'passed',
    preserveRepairPullsOnSameSha: true,
    now: t0 + 10_000,
  })
  assert.equal(passedRefresh?.repairPulls, undefined)

  // On green main without train blockers, the 3 review batches become runnable again.
  const greenMetrics = queue.metrics(
    slotCaps,
    buildQueueMetricsContext({
      batches: queue.batches(),
      records: queue.receipts(),
      gates: ['review', 'linux', 'macos', 'windows'],
      policy: { branch: 'main', trainPolicy: false },
      repairMode: 'direct',
      main: { branch: 'main', sha: mainSha, state: 'passed' },
      writer: { liveness: 'live', heartbeat: { trainExecution: false, trainCapable: false } },
      contextSource: 'live',
    }),
  )
  assert.equal(greenMetrics.gates.review.waiting, 3)
  assert.equal(greenMetrics.gates.review.runnableWaiting, 3)
  assert.equal(greenMetrics.gates.review.heldWaiting, 0)
  assert.equal(greenMetrics.heldVerifications.totalChecks, 0)
  assert.equal(greenMetrics.bottleneck, 'review verification (3 runnable batch(es) waiting)')

  // 14-slot swarm on complete board with 19 ready issues: truncated=false, boardTruncated=false, briefsTruncated=true, totalBriefs=19.
  const manyRows = Array.from({ length: 19 }, (_, idx) => makeRow(300 + idx, `src/item-${idx}.ts`))
  const completeBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      truncated: false,
      main: { sha: mainSha, state: 'passed', problems: [] },
      pulls: [],
    } as never,
    manyRows,
    [],
    19,
  )
  assert.equal(completeBoard.truncated, false)
  const framed14 = frame(completeBoard, 14)
  assert.equal(framed14.truncated, false)
  assert.equal(framed14.boardTruncated, false)
  assert.equal(framed14.briefsTruncated, true)
  assert.equal(framed14.totalBriefs, 19)
  assert.equal(framed14.briefs.length, 14)
})

test('local_gh train writer, live App permission inspection, independent subagent attestation, future-only direct repair, and failing-main triage framing', async (t) => {
  const { chmodSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { inspectInstallationPermissions, installationReviewerAttestor } = await import('../installation.ts')
  const { inspectLocalGhTrainWriter, localGhTrainWriter } = await import('../trainWriter.ts')
  const { diagnoseTrainExecutor } = await import('../train.ts')
  const { evaluatePullAttestation, isEligibleRepairIssue, dashboard } = await import('../coordinator.ts')
  const { classifyCompareLineage, effectiveRepairMode } = await import('../repoPolicy.ts')
  const { verifyDirectRepairAfterShaLineage } = await import('../delivery.ts')
  const { observedRepairAfterShaLineage, readObservedBoardContext, recordObservedBoardContext } = await import(
    '../fleet.ts'
  )
  const { candidates } = await import('../candidates.ts')
  const { reservations } = await import('../queue.ts')
  const { integrate } = await import('../landing.ts')
  const { frame } = await import('../swarm.ts')

  // 1. Live GitHub App permission inspection catches missing pull_requests:write even when directLanding/contents:write exist.
  const instDir = mkdtempSync(join(tmpdir(), 'bakery-inst-perm-'))
  t.after(() => rmSync(instDir, { recursive: true, force: true }))
  chmodSync(instDir, 0o700)
  const writerCfg = join(instDir, 'writer.json')
  const pemFile = join(instDir, 'app.pem')
  writeFileSync(pemFile, 'dummy-pem', { mode: 0o600 })
  writeFileSync(
    writerCfg,
    JSON.stringify({
      appId: 123,
      installationId: 456,
      repositoryId: 789,
      repo: 'acme/widget',
      directLanding: true,
      trainExecution: true,
    }),
    { mode: 0o600 },
  )
  const mockAppFetch = async (url: URL | RequestInfo) => {
    const u = String(url)
    if (u.endsWith('/app')) return new Response(JSON.stringify({ slug: 'bakery-writer' }), { status: 200 })
    if (u.endsWith('/app/installations/456')) {
      return new Response(
        JSON.stringify({
          permissions: { contents: 'write', metadata: 'read' },
          repository_selection: 'selected',
          suspended_at: null,
        }),
        { status: 200 },
      )
    }
    return new Response('{}', { status: 404 })
  }
  const writerPerm = await inspectInstallationPermissions(writerCfg, 'acme/widget', mockAppFetch as never, {
    appJwt: async () => 'jwt',
  })
  assert.equal(writerPerm.verified, true)
  assert.equal(writerPerm.botLogin, 'bakery-writer[bot]')
  assert.equal(writerPerm.capabilities.directLanding, true)
  assert.equal(writerPerm.capabilities.trainExecution, false)
  assert.deepEqual(writerPerm.missingForTrainExecution, ['pull_requests:write'])
  assert.deepEqual(writerPerm.missingPermissions, ['pull_requests:write'])

  // 2. Separate Reviewer/Auditor GitHub App with issues:write applies ONLY queue: approved / queue: repair.
  const reviewerDir = mkdtempSync(join(tmpdir(), 'bakery-rev-perm-'))
  t.after(() => rmSync(reviewerDir, { recursive: true, force: true }))
  chmodSync(reviewerDir, 0o700)
  const reviewerCfg = join(reviewerDir, 'reviewer.json')
  writeFileSync(join(reviewerDir, 'app.pem'), 'dummy-pem', { mode: 0o600 })
  writeFileSync(
    reviewerCfg,
    JSON.stringify({
      appId: 321,
      installationId: 654,
      repositoryId: 789,
      repo: 'acme/widget',
      independentReview: true,
      repairAudit: true,
    }),
    { mode: 0o600 },
  )
  const postedLabels: string[][] = []
  const mockRevFetch = async (url: URL | RequestInfo, init?: RequestInit) => {
    const u = String(url)
    if (u.endsWith('/app')) return new Response(JSON.stringify({ slug: 'bakery-auditor' }), { status: 200 })
    if (u.endsWith('/app/installations/654')) {
      return new Response(
        JSON.stringify({
          permissions: { issues: 'write', pull_requests: 'read', metadata: 'read' },
          repository_selection: 'selected',
          suspended_at: null,
        }),
        { status: 200 },
      )
    }
    if (u.endsWith('/repos/acme/widget/issues/1673/labels') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { labels: string[] }
      postedLabels.push(body.labels)
      return new Response(JSON.stringify([]), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }
  const reviewerPerm = await inspectInstallationPermissions(reviewerCfg, 'acme/widget', mockRevFetch as never, {
    appJwt: async () => 'jwt',
  })
  assert.equal(reviewerPerm.verified, true)
  assert.equal(reviewerPerm.botLogin, 'bakery-auditor[bot]')
  assert.equal(reviewerPerm.capabilities.independentReview, true)
  assert.equal(reviewerPerm.capabilities.repairAudit, true)
  const attestor = installationReviewerAttestor(reviewerCfg, 'acme/widget', mockRevFetch as never, {
    appJwt: async () => 'jwt',
    installationToken: async () => 'inst-tok',
  })
  await attestor.applyLabels(1673, ['queue: repair', 'queue: approved'])
  assert.deepEqual(postedLabels, [['queue: repair', 'queue: approved']])
  await assert.rejects(
    attestor.applyLabels(1673, ['bakery:manual' as never]),
    /Disallowed attestation label/,
  )

  // 3. local_gh official train writer verifies account pin + repo push permission, refuses implicit switch, and merges squash through GitHub PR API.
  const ghCalls: { args: readonly string[]; input?: string }[] = []
  const makeGhMock = (login: string, push: boolean) => async (args: readonly string[], input?: string) => {
    ghCalls.push({ args, input })
    if (args[0] === 'api' && args[1] === 'user') return { stdout: JSON.stringify({ login }), stderr: '' }
    if (args[0] === 'api' && args[1] === 'repos/acme/widget') {
      return {
        stdout: JSON.stringify({
          full_name: 'acme/widget',
          permissions: { push, maintain: false, admin: false },
          allow_squash_merge: true,
          allow_merge_commit: false,
          allow_rebase_merge: false,
        }),
        stderr: '',
      }
    }
    if (args[0] === 'api' && args[1] === 'repos/acme/widget/pulls') {
      return { stdout: JSON.stringify({ number: 301, html_url: 'https://example.com/pr/301' }), stderr: '' }
    }
    if (args[0] === 'api' && args[1] === 'repos/acme/widget/pulls/301/merge') {
      return { stdout: JSON.stringify({ merged: true, sha: '9'.repeat(40) }), stderr: '' }
    }
    return { stdout: '{}', stderr: '' }
  }
  const ghOk = await inspectLocalGhTrainWriter('acme/widget', {
    expectedAccount: 'ops-writer',
    runGh: makeGhMock('ops-writer', true),
  })
  assert.equal(ghOk.verified, true)
  assert.equal(ghOk.capabilities.trainExecution, true)
  assert.deepEqual(ghOk.allowedMergeMethods, ['squash'])

  // Account mismatch refuses implicit switch.
  const ghWrongAcct = await inspectLocalGhTrainWriter('acme/widget', {
    expectedAccount: 'ops-writer',
    runGh: makeGhMock('other-user', true),
  })
  assert.equal(ghWrongAcct.capabilities.trainExecution, false)
  assert.ok(ghWrongAcct.missingPermissions.includes('local_gh_account_mismatch'))
  const ghWrongWriter = localGhTrainWriter('acme/widget', {
    expectedAccount: 'ops-writer',
    runGh: makeGhMock('other-user', true),
  })
  await assert.rejects(
    ghWrongWriter.createPull({ title: 't', body: 'b', head: 'train/1', base: 'main' }),
    /refusing implicit account switch/i,
  )

  // Missing push permission refuses write.
  const ghNoPush = await inspectLocalGhTrainWriter('acme/widget', {
    expectedAccount: 'ops-writer',
    runGh: makeGhMock('ops-writer', false),
  })
  assert.equal(ghNoPush.capabilities.trainExecution, false)
  assert.ok(ghNoPush.missingPermissions.includes('repo_push_and_pr_write_required'))

  // Valid local_gh writer creates and squash-merges pinned SHA cleanly (no GitHub App expansion needed).
  const ghWriter = localGhTrainWriter('acme/widget', {
    expectedAccount: 'ops-writer',
    runGh: makeGhMock('ops-writer', true),
  })
  const createdPr = await ghWriter.createPull({ title: 'Train 1', body: 'body', head: 'train/1', base: 'main' })
  assert.equal(createdPr.number, 301)
  const merged = await ghWriter.mergePull(301, '1'.repeat(40), 'squash')
  assert.equal(merged.merged, true)
  const mergeCall = ghCalls.find((c) => c.args[1] === 'repos/acme/widget/pulls/301/merge')
  assert.deepEqual(JSON.parse(mergeCall!.input!), { sha: '1'.repeat(40), merge_method: 'squash' })

  // diagnoseTrainExecutor with trainWriterAuth='local_gh' activates WITHOUT installationTrainEnabled!
  const diagLocalGh = diagnoseTrainExecutor({
    policy: {
      trainPolicy: true,
      trainExecution: true,
      trainWriterAuth: 'local_gh',
      trainBranchPattern: '^train/[0-9]+$',
      trainAuthorizedActors: ['bakery-auditor[bot]'],
      repairAuditors: ['bakery-auditor[bot]'],
      trainMergeMethod: 'squash',
    },
    writerConfiguredHere: false,
    writerHeartbeat: {
      observable: true,
      liveness: 'live',
      ageMs: 2000,
      staleAfterMs: 120_000,
      heartbeat: {
        repo: 'acme/widget',
        state: 'running',
        lastSeenAt: Date.now() - 2000,
        buildId: 'e941e6f4f841',
        version: '0.1.4',
        protocolVersion: 3,
        watch: true,
        directLanding: true,
        trainPolicy: true,
        trainExecution: true,
        trainWriterAuth: 'local_gh',
        trainWriterVerified: true,
        installationTrainEnabled: false,
        trainCapable: true,
        lastOutcome: 'idle',
      },
    },
    installationTrainEnabled: false,
    allowedMergeMethods: ['squash'],
    repairPullAuthors: [{ number: 1673, author: 'builder-1' }],
  })
  assert.equal(diagLocalGh.active, true)
  assert.equal(diagLocalGh.trainWriterAuth, 'local_gh')
  assert.deepEqual(diagLocalGh.missingPrerequisites, [])

  // 4. evaluatePullAttestation enforces non-author, non-slot, non-device, recorded evidence, full CI, and exact head/base.
  const failingSha = 'b35829b62991a9ea5b0d9acda9e69b65f6616369'
  const prHead = 'f2cc82cd898a7817454a4437d89eaa7bc7cbddee'
  const baseEvalInput = {
    kind: 'repair_audit_and_approve' as const,
    pr: {
      number: 1673,
      state: 'open',
      draft: false,
      head: prHead,
      base: failingSha,
      target: 'main',
      author: 'builder-1',
      labels: ['bakery:repair'],
      mergeable: 'MERGEABLE',
      train: { fast: 'passed', scope: 'full', previousFailure: null },
    },
    expected: { head: prHead, base: failingSha, target: 'main' },
    main: { branch: 'main', sha: failingSha, state: 'failed' },
    policy: {
      trainAuthorizedActors: ['bakery-auditor[bot]'],
      repairAuditors: ['bakery-auditor[bot]'],
    },
    reviewerSlot: 'air-macbook-1@11111111-1111-4111-8111-111111111111',
    reviewerDevice: 'device-air',
    hasRecordedEvidence: true,
    authorIdentities: ['builder-1', 'macmini-1@22222222-2222-4222-8222-222222222222'],
    authorDevices: ['device-macmini'],
    reviewerApp: reviewerPerm,
  }
  const okAttest = evaluatePullAttestation(baseEvalInput)
  assert.equal(okAttest.eligible, true)
  assert.deepEqual(okAttest.labelsToApply, ['queue: repair', 'queue: approved'])
  assert.equal(okAttest.botLogin, 'bakery-auditor[bot]')

  // Same device / same slot / missing evidence / fast-only CI / self-authored App / unverified mergeable / CHANGES_REQUESTED / unenrolled slot / same writer App all fail closed!
  assert.ok(
    evaluatePullAttestation({ ...baseEvalInput, reviewerDevice: 'device-macmini' }).blockingReasons.includes(
      'reviewer_matches_author_slot_or_device',
    ),
  )
  assert.ok(
    evaluatePullAttestation({ ...baseEvalInput, reviewerDevice: undefined }).blockingReasons.includes(
      'reviewer_device_unverifiable_for_independence',
    ),
  )
  assert.ok(
    evaluatePullAttestation({ ...baseEvalInput, reviewerEnrolledOrRegistered: false }).blockingReasons.includes(
      'reviewer_slot_not_enrolled_or_registered',
    ),
  )
  assert.ok(
    evaluatePullAttestation({
      ...baseEvalInput,
      pr: { ...baseEvalInput.pr, mergeable: 'UNKNOWN' },
    }).blockingReasons.includes('pr_mergeability_unverified'),
  )
  assert.ok(
    evaluatePullAttestation({
      ...baseEvalInput,
      pr: { ...baseEvalInput.pr, review: 'CHANGES_REQUESTED' },
    }).blockingReasons.includes('pr_has_changes_requested'),
  )
  assert.ok(
    evaluatePullAttestation({
      ...baseEvalInput,
      writerBotLogin: 'bakery-auditor[bot]',
    }).blockingReasons.includes('reviewer_app_same_as_writer_app'),
  )
  assert.ok(
    evaluatePullAttestation({ ...baseEvalInput, hasRecordedEvidence: false }).blockingReasons.includes(
      'missing_recorded_independent_verification_evidence',
    ),
  )
  assert.ok(
    evaluatePullAttestation({
      ...baseEvalInput,
      pr: { ...baseEvalInput.pr, train: { fast: 'passed', scope: 'fast', previousFailure: null } },
    }).blockingReasons.includes('repair_full_ci_required'),
  )
  assert.ok(
    evaluatePullAttestation({
      ...baseEvalInput,
      pr: { ...baseEvalInput.pr, author: 'bakery-auditor[bot]' },
    }).blockingReasons.includes('reviewer_app_matches_pr_author'),
  )

  // 5. Future-only direct repair transition requires verified strict-descendant lineage (fail-closed on same/ancestor/diverged/unknown/omitted) + mandatory {failingSha,repro,verify} + real mainPushQueue repair check.
  const olderSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const nextFailSha = 'cccccccccccccccccccccccccccccccccccccccc'
  const divergedSha = 'dddddddddddddddddddddddddddddddddddddddd'
  assert.equal(
    classifyCompareLineage(failingSha, failingSha, null),
    'same',
  )
  assert.equal(
    classifyCompareLineage(failingSha, nextFailSha, {
      status: 'ahead',
      ahead_by: 3,
      behind_by: 0,
      merge_base_commit: { sha: failingSha },
    }),
    'descendant',
  )
  assert.equal(
    classifyCompareLineage(failingSha, nextFailSha, {
      status: 'ahead',
      ahead_by: 3,
      behind_by: 0,
      merge_base_commit: { sha: olderSha },
    }),
    'unknown',
    'ahead response with mismatched merge_base_commit must fail closed',
  )
  assert.equal(
    classifyCompareLineage(failingSha, nextFailSha, {
      status: 'ahead',
      ahead_by: 3,
      behind_by: 0,
    }),
    'unknown',
    'ahead response missing merge_base_commit must fail closed',
  )
  assert.equal(
    classifyCompareLineage(failingSha, olderSha, {
      status: 'behind',
      ahead_by: 0,
      behind_by: 2,
      merge_base_commit: { sha: olderSha },
    }),
    'ancestor',
    'rollback to older tip must classify as ancestor',
  )
  assert.equal(
    classifyCompareLineage(failingSha, divergedSha, {
      status: 'diverged',
      ahead_by: 2,
      behind_by: 1,
      merge_base_commit: { sha: olderSha },
    }),
    'diverged',
  )

  assert.equal(
    effectiveRepairMode({ repairMode: 'direct', directRepairAfterSha: failingSha }, true, {
      failingSha: undefined,
      hasOpenRepairPull: false,
    }),
    'pull_request',
  )
  assert.equal(
    effectiveRepairMode({ repairMode: 'direct', directRepairAfterSha: failingSha }, true, {
      failingSha,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: 'same',
    }),
    'pull_request',
  )
  assert.equal(
    effectiveRepairMode({ repairMode: 'direct', directRepairAfterSha: failingSha }, true, {
      failingSha: nextFailSha,
      hasOpenRepairPull: false,
    }),
    'pull_request',
    'omitted lineage must fail closed to pull_request even when SHA differs',
  )
  assert.equal(
    effectiveRepairMode({ repairMode: 'direct', directRepairAfterSha: failingSha }, true, {
      failingSha: olderSha,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: 'ancestor',
    }),
    'pull_request',
    'rollback to older ancestor tip must stay on pull_request',
  )
  assert.equal(
    effectiveRepairMode({ repairMode: 'direct', directRepairAfterSha: failingSha }, true, {
      failingSha: divergedSha,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: 'diverged',
    }),
    'pull_request',
    'diverged/force-pushed tip must stay on pull_request',
  )
  assert.equal(
    effectiveRepairMode({ repairMode: 'direct', directRepairAfterSha: failingSha }, true, {
      failingSha: nextFailSha,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: 'unknown',
    }),
    'pull_request',
  )
  assert.equal(
    effectiveRepairMode({ repairMode: 'direct', directRepairAfterSha: failingSha }, true, {
      failingSha: nextFailSha,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: 'descendant',
    }),
    'direct',
  )
  assert.equal(
    effectiveRepairMode({ repairMode: 'direct', directRepairAfterSha: failingSha }, true, {
      failingSha: nextFailSha,
      hasOpenRepairPull: true,
      directRepairAfterShaLineage: 'descendant',
    }),
    'pull_request',
  )
  assert.equal(
    effectiveRepairMode({ directRepairAfterSha: failingSha }, true, {
      failingSha: olderSha,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: 'ancestor',
    }),
    'pull_request',
    'directRepairAfterSha must still fail closed even when repairMode is omitted on a directLanding repo',
  )
  assert.equal(
    effectiveRepairMode({ directRepairAfterSha: failingSha }, true, {
      failingSha: nextFailSha,
      hasOpenRepairPull: false,
      directRepairAfterShaLineage: 'descendant',
    }),
    'direct',
  )

  // verifyDirectRepairAfterShaLineage: 0 API calls when unused or identical, caches immutable definitive outcomes per get,
  // never caches transient errors, and maps explicit "No common ancestor" to diverged.
  let compareCalls = 0
  let failOnce = true
  const lineageGet = async (path: string) => {
    compareCalls++
    if (path.includes(`${failingSha}...${nextFailSha}`)) {
      if (failOnce) {
        failOnce = false
        throw Error('transient 502')
      }
      return {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        merge_base_commit: { sha: failingSha },
      }
    }
    if (path.includes(`${failingSha}...${olderSha}`)) {
      return {
        status: 'behind',
        ahead_by: 0,
        behind_by: 4,
        merge_base_commit: { sha: olderSha },
      }
    }
    if (path.includes(`${failingSha}...${divergedSha}`)) {
      throw Error('No common ancestor between commits')
    }
    throw Error('404 Not Found')
  }
  const directAfterPolicy = { repairMode: 'direct' as const, directRepairAfterSha: failingSha }
  assert.equal(
    await verifyDirectRepairAfterShaLineage(lineageGet, 'repos/acme/widget', { repairMode: 'direct' }, nextFailSha),
    undefined,
  )
  assert.equal(
    await verifyDirectRepairAfterShaLineage(lineageGet, 'repos/acme/widget', directAfterPolicy, failingSha),
    'same',
  )
  assert.equal(compareCalls, 0, 'identical SHA and unset directRepairAfterSha should make zero compare API calls')
  assert.equal(
    await verifyDirectRepairAfterShaLineage(lineageGet, 'repos/acme/widget', directAfterPolicy, nextFailSha),
    'unknown',
    'transient compare failure must fail closed to unknown',
  )
  assert.equal(
    await verifyDirectRepairAfterShaLineage(lineageGet, 'repos/acme/widget', directAfterPolicy, nextFailSha),
    'descendant',
    'unknown must not be cached so subsequent retry verifies descendant',
  )
  const callsAfterDescendant = compareCalls
  assert.equal(
    await verifyDirectRepairAfterShaLineage(lineageGet, 'repos/acme/widget', directAfterPolicy, nextFailSha),
    'descendant',
  )
  assert.equal(compareCalls, callsAfterDescendant, 'immutable descendant lineage should be cached per get instance')
  assert.equal(
    await verifyDirectRepairAfterShaLineage(lineageGet, 'repos/acme/widget', directAfterPolicy, olderSha),
    'ancestor',
  )
  assert.equal(
    await verifyDirectRepairAfterShaLineage(lineageGet, 'repos/acme/widget', directAfterPolicy, divergedSha),
    'diverged',
  )

  // Offline/cache observed board context persists & validates directRepairAfterSha lineage fail-closed.
  const lineageDb = new DatabaseSync(':memory:')
  const tNow = 1_700_000_000_000
  recordObservedBoardContext(lineageDb, 'acme/widget', {
    branch: 'main',
    mainSha: nextFailSha,
    mainState: 'failed',
    directRepairAfterSha: failingSha,
    directRepairAfterShaLineage: 'descendant',
    now: tNow,
  })
  const freshObs = readObservedBoardContext(lineageDb, 'acme/widget', { now: tNow + 1000 })
  assert.equal(observedRepairAfterShaLineage(freshObs, directAfterPolicy, nextFailSha), 'descendant')
  assert.equal(
    observedRepairAfterShaLineage(freshObs, directAfterPolicy, olderSha),
    'unknown',
    'mismatched mainSha must fail closed in offline cache mode',
  )
  assert.equal(
    observedRepairAfterShaLineage(
      freshObs,
      { repairMode: 'direct', directRepairAfterSha: olderSha },
      nextFailSha,
    ),
    'unknown',
    'changed policy directRepairAfterSha must fail closed in offline cache mode',
  )
  const staleObs = readObservedBoardContext(lineageDb, 'acme/widget', { now: tNow + 600_001 })
  assert.equal(
    observedRepairAfterShaLineage(staleObs, directAfterPolicy, nextFailSha),
    'unknown',
    'stale observed board context must fail closed in offline cache mode',
  )
  lineageDb.close()

  // Real mainPushQueue on a failed tipSha: normal advance holds on target_ci, repair advance (allowFailedTip=true)
  // proceeds when no queued run exists (no deadlock!) and STILL holds when concurrency queue is busy!
  const { mainPushQueue } = await import('../delivery.ts')
  const makePushQueueGet = (queuedExtra: boolean) => async (path: string) => {
    if (path.includes('/actions/runs?')) {
      return {
        workflow_runs: [
          {
            id: 9001,
            path: '.github/workflows/ci.yml',
            head_sha: failingSha,
            status: 'completed',
            conclusion: 'failure',
            event: 'push',
            head_branch: 'main',
          },
          ...(queuedExtra
            ? [
                {
                  id: 9002,
                  path: '.github/workflows/ci.yml',
                  head_sha: nextFailSha,
                  status: 'queued',
                  conclusion: null,
                  event: 'push',
                  head_branch: 'main',
                },
              ]
            : []),
        ],
      }
    }
    if (path.includes('/contents/.github/workflows/ci.yml')) {
      return {
        content: Buffer.from('name: CI\nconcurrency:\n  group: ci-main\n  cancel-in-progress: false\n').toString(
          'base64',
        ),
      }
    }
    return {}
  }
  const normalOnFailedTip = await mainPushQueue(
    makePushQueueGet(false),
    'repos/acme/widget',
    failingSha,
    'acme/widget',
    'main',
    [],
    { requiredMainWorkflows: ['.github/workflows/ci.yml'], discoverProtection: false, allowFailedTip: false },
  )
  assert.equal(normalOnFailedTip.safeToAdvance, false)
  assert.equal(normalOnFailedTip.reason, 'target_ci')
  const repairOnFailedTip = await mainPushQueue(
    makePushQueueGet(false),
    'repos/acme/widget',
    failingSha,
    'acme/widget',
    'main',
    [],
    { requiredMainWorkflows: ['.github/workflows/ci.yml'], discoverProtection: false, allowFailedTip: true },
  )
  assert.equal(repairOnFailedTip.safeToAdvance, true)
  const repairOnBusyConcurrency = await mainPushQueue(
    makePushQueueGet(true),
    'repos/acme/widget',
    failingSha,
    'acme/widget',
    'main',
    [],
    { requiredMainWorkflows: ['.github/workflows/ci.yml'], discoverProtection: false, allowFailedTip: true },
  )
  assert.equal(repairOnBusyConcurrency.safeToAdvance, false)
  assert.equal(repairOnBusyConcurrency.reason, 'target_ci_concurrency_queue')

  // Post-recovery wakeup fires on BOTH failed->pending AND pending->passed transitions.
  const { readWakeToken } = await import('../telemetry.ts')
  const wakeDb = new DatabaseSync(':memory:')
  t.after(() => wakeDb.close())
  const tBase = Date.now()
  recordObservedBoardContext(wakeDb, 'acme/widget', {
    branch: 'main',
    mainSha: failingSha,
    mainState: 'failed',
    now: tBase,
  })
  const tokBeforePending = readWakeToken()
  recordObservedBoardContext(wakeDb, 'acme/widget', {
    branch: 'main',
    mainSha: nextFailSha,
    mainState: 'pending',
    now: tBase + 1000,
  })
  const tokAfterPending = readWakeToken()
  assert.notEqual(tokAfterPending, tokBeforePending)
  recordObservedBoardContext(wakeDb, 'acme/widget', {
    branch: 'main',
    mainSha: nextFailSha,
    mainState: 'passed',
    now: tBase + 2000,
  })
  assert.notEqual(readWakeToken(), tokAfterPending)
  // Even in direct mode, missing repair contract is rejected fail-closed.
  assert.equal(
    isEligibleRepairIssue(
      { labels: ['bakery:ready', 'bakery:repair'], scope: { paths: ['src/a.ts'], devices: [], dependsOn: [] } },
      nextFailSha,
      'direct',
    ),
    false,
  )
  assert.equal(
    isEligibleRepairIssue(
      {
        labels: ['bakery:ready', 'bakery:repair'],
        scope: {
          paths: ['src/a.ts'],
          devices: [],
          dependsOn: [],
          repair: { failingSha: nextFailSha, repro: 'pnpm test', verify: 'CI' },
        },
      },
      nextFailSha,
      'direct',
    ),
    true,
  )

  // Direct repair landing in landing.ts honors pendingAdvanceCheck (CI concurrency guard).
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = candidates(db, 'acme/widget', { gates: ['review'] })
  const jobs = reservations(db, 'acme/widget')
  const rRow = {
    repo: 'acme/widget',
    number: 1700,
    title: 'Direct repair',
    url: 'https://example.com/1700',
    revision: 'r1',
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    priority: 'P0' as const,
    labels: ['bakery:ready', 'bakery:repair'],
    owners: [],
    children: 0,
    assign: null,
    parentUrl: null,
    scope: {
      paths: ['src/fix.ts'],
      devices: [],
      dependsOn: [],
      repair: { failingSha: nextFailSha, repro: 'pnpm test', verify: 'CI' },
    },
  } as never
  const rcl = jobs.claim([rRow], 1700, 'slot-1', '77777777-7777-4777-8777-777777777701', 'r1', (rRow as { scope: never }).scope, undefined, {
    repairBase: nextFailSha,
  })
  const repairHead = 'dddddddddddddddddddddddddddddddddddddddd'
  const rc = q.submit(rcl, repairHead, nextFailSha, { repair: true, repairBase: nextFailSha })
  const rb = q.stageBatch({
    candidateIds: [rc],
    parent: nextFailSha,
    head: repairHead,
    commits: { [rc]: repairHead },
    core: true,
    repair: true,
    repairBase: nextFailSha,
  })
  const rchk = q.take('slot-2', '77777777-7777-4777-8777-777777777702', ['review'])!
  q.report('slot-2', rchk.fence, rb.head, 'pass', 1, 'ok')
  let advanced = 0
  const mockGit = {
    tip: () => nextFailSha,
    tipAsync: async () => nextFailSha,
    anchorTip: () => {},
    anchorTipIfNewerAsync: async () => {},
    cleanupStaleTmpPacks: () => [],
    fetchCommit: () => {},
    ensureLocalCommit: () => {},
    ensureLocalCommitAsync: async () => {},
    hasAncestor: (a: string, b: string) => a === b || a === nextFailSha,
    isAncestor: () => true,
    isAncestorAsync: async () => true,
    inspect: () => ({ base: nextFailSha, files: ['src/fix.ts'] }),
    inspectAsync: async () => ['src/fix.ts'],
    stack: () => repairHead,
    stage: () => {},
    prune: () => true,
    listCheckRefs: () => [],
    listBranchNumbers: () => [],
    advance: () => {
      advanced++
    },
    assembleTrain: () => repairHead,
    pushNewBranch: () => {},
    deleteRemoteBranch: () => true,
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
  }
  const heldRepair = await integrate(q, mockGit as never, async () => {}, {
    repairMode: 'direct',
    targetChecks: async () => ({ sha: nextFailSha, state: 'failed' }),
    pendingAdvanceCheck: async () => ({ safeToAdvance: false, reason: 'target_ci_concurrency_queue' }),
  })
  assert.equal(heldRepair.next, 'wait')
  assert.equal((heldRepair as { reason?: string }).reason, 'target_ci_concurrency_queue')
  assert.equal(advanced, 0)

  // 6. Failing-main swarm prioritizes existing repair PR first (no duplicate repair), allows read-only triage, and blocks normal write builds.
  const unscopedIssueBase = {
    repo: 'acme/widget',
    number: 1800,
    title: 'Needs scope',
    url: 'https://example.com/1800',
    revision: 'r1',
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    priority: 'P2' as const,
    labels: ['bakery:ready'],
    owners: [],
    children: 0,
    assign: null,
    parentUrl: null,
    scope: null,
  }
  const unscopedIssue = unscopedIssueBase as never
  const readyIssue = {
    ...unscopedIssueBase,
    number: 1801,
    scope: { paths: ['src/normal.ts'], devices: [], dependsOn: [] },
  } as never
  const redBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      truncated: false,
      main: { sha: failingSha, state: 'failed', problems: [{ name: 'CI', result: 'failure', url: 'https://example.com/ci' }] },
      pulls: [
        {
          number: 1500,
          title: 'Other PR',
          url: 'https://example.com/pr/1500',
          author: 'dev-a',
          draft: false,
          head: '2'.repeat(40),
          base: failingSha,
          target: 'main',
          source: 'feat/other',
          labels: [],
          files: ['src/x.ts'],
          issues: [],
          ci: 'FAILURE',
          failedChecks: ['CI'],
          review: 'REVIEW_REQUIRED',
          mergeable: 'MERGEABLE',
          overlaps: [],
          waitingHours: 1,
          dependsOn: [],
          nextAction: 'Review changes',
        },
        {
          number: 1673,
          title: 'Repair PR',
          url: 'https://example.com/pr/1673',
          author: 'builder-1',
          draft: false,
          head: prHead,
          base: failingSha,
          target: 'main',
          source: 'fix/repair',
          labels: ['bakery:repair'],
          files: ['src/fix.ts'],
          issues: [1668],
          ci: 'FAILURE',
          failedChecks: ['CI gate'],
          review: 'REVIEW_REQUIRED',
          mergeable: 'MERGEABLE',
          overlaps: [],
          waitingHours: 1,
          dependsOn: [],
          nextAction: 'Request independent queue approval',
        },
      ],
    } as never,
    [unscopedIssue, readyIssue],
    [],
    10,
  )
  const redSwarm = frame(redBoard, 10)
  // No write candidate or duplicate repair brief emitted on red main when #1673 is open.
  assert.ok(!redSwarm.briefs.some((b) => b.kind === 'candidate' || b.kind === 'repair' || b.kind === 'repair_pr'))
  // Existing repair PR #1673 comes ahead of other PR #1500 with repairPriority=true.
  const pullBriefs = redSwarm.briefs.filter((b) => b.kind === 'inspect_pull')
  assert.equal(pullBriefs[0].number, 1673)
  assert.equal((pullBriefs[0] as { repairPriority?: boolean }).repairPriority, true)
  // Non-conflicting read-only triage brief IS emitted for unscoped #1800 while main is held.
  const triageBrief = redSwarm.briefs.find((b) => b.kind === 'triage' && b.number === 1800)
  assert.ok(triageBrief)
  assert.equal((triageBrief as { readOnly?: boolean; nonMutatingDuringMainHold?: boolean }).readOnly, true)
  assert.equal((triageBrief as { nonMutatingDuringMainHold?: boolean }).nonMutatingDuringMainHold, true)

  // 7. Swarm/orchestrate honors directRepairAfterShaLineage identically to dashboard/claim/integrate:
  // verified 'descendant' emits kind='repair' delivery='direct'; 'same'|'ancestor'|'diverged'|'unknown'|undefined
  // all fail closed to kind='repair_pr' delivery='pull_request'.
  const prevPolicyEnv = process.env.BAKERY_REPO_POLICY_FILE
  const lineagePolicyFile = join(instDir, 'lineage-policy.json')
  writeFileSync(
    lineagePolicyFile,
    JSON.stringify({
      repo: 'acme/widget',
      repairMode: 'direct',
      directRepairAfterSha: failingSha,
    }),
  )
  process.env.BAKERY_REPO_POLICY_FILE = lineagePolicyFile
  const { clearRepoPolicyCache } = await import('../repoPolicy.ts')
  clearRepoPolicyCache()
  try {
    const repairIssueForSwarm = {
      ...unscopedIssueBase,
      number: 1850,
      labels: ['bakery:ready', 'bakery:repair'],
      scope: {
        paths: ['src/fix.ts'],
        devices: [],
        dependsOn: [],
        repair: { failingSha: nextFailSha, repro: 'pnpm test', verify: 'pnpm test' },
      },
    } as never
    const minimalDirectSnapshot = {
      candidates: [],
      batches: [],
      checks: [],
      staleChecks: [],
      slots: [{ slot: 'mini-1', device: 'macmini', roles: ['build', 'review'], revoked: false }],
      metrics: {
        queuedCandidates: 0,
        blockedCandidates: 0,
        gates: {},
        bottleneck: 'main_ci_blocked',
      },
    } as never
    const makeLineageBoard = (
      lineage: 'descendant' | 'same' | 'ancestor' | 'diverged' | 'unknown' | undefined,
    ) =>
      dashboard(
        'acme/widget',
        'local-coordinator-only',
        {
          branch: 'main',
          truncated: false,
          main: {
            sha: nextFailSha,
            state: 'failed',
            problems: [{ name: 'CI', result: 'failure', url: 'https://example.com/ci' }],
          },
          pulls: [],
        } as never,
        [repairIssueForSwarm],
        [],
        10,
        [],
        null,
        [],
        minimalDirectSnapshot,
        lineage ? { directRepairAfterShaLineage: lineage } : {},
      )
    const descendantSwarm = frame(makeLineageBoard('descendant'), 10)
    const descendantBrief = descendantSwarm.briefs.find((b) => 'number' in b && b.number === 1850) as
      | { kind: string; delivery?: string }
      | undefined
    assert.equal(descendantBrief?.kind, 'repair')
    assert.equal(descendantBrief?.delivery, 'direct')

    for (const nonDescendant of ['same', 'ancestor', 'diverged', 'unknown', undefined] as const) {
      const s = frame(makeLineageBoard(nonDescendant), 10)
      const b = s.briefs.find((br) => 'number' in br && br.number === 1850) as
        | { kind: string; delivery?: string }
        | undefined
      assert.equal(
        b?.kind,
        'repair_pr',
        `swarm must fail closed to repair_pr when lineage=${String(nonDescendant)}`,
      )
      assert.equal(b?.delivery, 'pull_request')
    }
  } finally {
    if (prevPolicyEnv === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevPolicyEnv
    clearRepoPolicyCache()
  }

  // 8. Non-destructive retry safety on transient lineage error vs definitive ancestor retirement in integrate():
  // a transient validate error (non-CandidateInvalidError) aborts landing without blocking/pruning the repair batch,
  // while definitive repairMode='pull_request' (e.g. ancestor/diverged rollback) retires it with repair_pr_required.
  const { candidates: makeCandidates } = await import('../candidates.ts')
  const { integrate: runIntegrate } = await import('../landing.ts')
  const retryDb = new DatabaseSync(':memory:')
  t.after(() => retryDb.close())
  const retryQueue = makeCandidates(retryDb, 'acme/widget', { gates: ['review'] })
  const retryJobs = reservations(retryDb, 'acme/widget')
  const retryRow = {
    repo: 'acme/widget',
    number: 1860,
    title: 'Direct repair retry',
    url: 'https://example.com/1860',
    revision: 'rev-1860',
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    priority: 'P0' as const,
    labels: ['bakery:ready', 'bakery:repair'],
    owners: [],
    parentUrl: null,
    assignment: null,
    scope: {
      paths: ['src/fix.ts'],
      devices: [],
      dependsOn: [],
      repair: { failingSha: nextFailSha, repro: 'pnpm test', verify: 'pnpm test' },
    },
  }
  const repairClaim = retryJobs.claim(
    [retryRow as never],
    1860,
    'mini-1',
    '33333333-3333-4333-8333-333333333301',
    'rev-1860',
    retryRow.scope,
    undefined,
    { repairBase: nextFailSha, delivery: 'direct' },
  )
  const candHead = 'e'.repeat(40)
  const batchHead = 'f'.repeat(40)
  const rcRetry = retryQueue.submit(repairClaim, candHead, nextFailSha, {
    core: true,
    repair: true,
    repairBase: nextFailSha,
  })
  const rbRetry = retryQueue.stageBatch({
    candidateIds: [rcRetry],
    parent: nextFailSha,
    head: batchHead,
    commits: { [rcRetry]: batchHead },
    core: true,
    repair: true,
    repairBase: nextFailSha,
  })
  const taken = retryQueue.take('air-1', '44444444-4444-4444-8444-444444444401', ['review'])
  assert.ok(taken)
  retryQueue.report('air-1', taken.fence, rbRetry.head, 'pass', 1, 'ok')
  const prunedHeads: string[] = []
  const fakeGit = {
    ...mockGit,
    advance: () => {
      throw Error('advance should not run when lineage verification fails transiently')
    },
    prune: (h: string) => {
      prunedHeads.push(h)
      return true
    },
  }
  // Transient validate error (e.g. compare API 502 -> regular Error, NOT CandidateInvalidError) preserves batch/candidate.
  await assert.rejects(
    runIntegrate(
      retryQueue,
      fakeGit as never,
      async () => {
        throw Error('Unable to verify directRepairAfterSha lineage; retry before landing.')
      },
      {
        repairMode: 'direct',
        targetChecks: async () => ({ sha: nextFailSha, state: 'failed', count: 1, problems: [] }),
      },
    ),
    /Unable to verify directRepairAfterSha lineage/,
  )
  assert.equal(prunedHeads.length, 0, 'transient lineage error must NOT prune the repair batch')
  assert.equal(retryQueue.batches()[0].state, 'checking', 'repair batch must stay intact for safe retry')
  assert.equal(retryQueue.list()[0].state, 'batched', 'repair candidate must NOT be blocked on transient error')
  // Definitive non-descendant (e.g. rollback to ancestor -> repairMode='pull_request') retires it cleanly.
  const retired = await runIntegrate(retryQueue, fakeGit as never, async () => {}, {
    repairMode: 'pull_request',
    targetChecks: async () => ({ sha: nextFailSha, state: 'failed', count: 1, problems: [] }),
  })
  assert.notEqual(retired.next, 'landed')
  assert.equal(retryQueue.list()[0].state, 'blocked')
  assert.equal(retryQueue.list()[0].blockReason, 'repair_pr_required')
})

test('event-driven wake bridge emits durable main_recovered, slot_released, and approval/repair-audit events and diagnostics cleanly separate disconnected bridge, cleared goal, pause, worker absence, and active linked states', async (t) => {
  const {
    readLocalOrchestratorConsumerHeartbeat,
    readOrchestratorConsumerHeartbeat,
    readWakeEvents,
    recordObservedAuthorityEvents,
    recordOrchestratorConsumerHeartbeat,
    recordWakeEvent,
    WAKE_CONSUMER_STALE_MS,
  } = await import('../telemetry.ts')
  const { fleetSlots, recordObservedBoardContext } = await import('../fleet.ts')
  const { candidates } = await import('../candidates.ts')
  const { reservations } = await import('../queue.ts')
  const { team } = await import('../team.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/widget'
  const sha1 = '1'.repeat(40)
  const sha2 = '2'.repeat(40)
  const prHead1 = 'a'.repeat(40)
  const prHead2 = 'b'.repeat(40)

  // 1. main_recovered emitted durably on failed -> passed transition.
  const t0 = 1_700_000_000_000
  recordObservedBoardContext(db, repo, { branch: 'main', mainSha: sha1, mainState: 'failed', now: t0 })
  assert.equal(readWakeEvents(db, repo).events.length, 0)
  recordObservedBoardContext(db, repo, { branch: 'main', mainSha: sha2, mainState: 'passed', now: t0 + 1000 })
  const afterRecovery = readWakeEvents(db, repo)
  assert.equal(afterRecovery.events.length, 1)
  assert.equal(afterRecovery.events[0].kind, 'main_recovered')
  assert.equal(afterRecovery.events[0].detail.fromState, 'failed')
  assert.equal(afterRecovery.events[0].detail.toState, 'passed')

  // 2. approval_arrived & repair_audit_arrived emit ONCE per unique verified (number, head),
  // preserve GitHub App `[bot]` logins, and never duplicate on repeat polls.
  const firstAuth = recordObservedAuthorityEvents(db, repo, {
    approvals: [{ number: 42, head: prHead1, actor: 'reviewer-bot[bot]' }],
    repairAudits: [{ number: 42, head: prHead1, actor: 'auditor-bot[bot]' }],
  })
  assert.deepEqual(
    firstAuth.map((e) => e.kind),
    ['approval_arrived', 'repair_audit_arrived'],
  )
  assert.equal(firstAuth[0].detail.actor, 'reviewer-bot[bot]', 'GitHub App [bot] login must be preserved')
  assert.equal(firstAuth[1].detail.actor, 'auditor-bot[bot]', 'GitHub App [bot] login must be preserved')
  const repeatAuth = recordObservedAuthorityEvents(db, repo, {
    approvals: [{ number: 42, head: prHead1, actor: 'reviewer-bot[bot]' }],
    repairAudits: [{ number: 42, head: prHead1, actor: 'auditor-bot[bot]' }],
  })
  assert.equal(repeatAuth.length, 0, 'duplicate poll for identical (number, head) must not re-emit')
  const newHeadAuth = recordObservedAuthorityEvents(db, repo, {
    approvals: [{ number: 42, head: prHead2, actor: 'reviewer-bot[bot]' }],
  })
  assert.deepEqual(
    newHeadAuth.map((e) => e.kind),
    ['approval_arrived'],
  )

  // 3. team.wait() wakes immediately via waitForWake (zero 500ms polling delay) and records non-secret consumer heartbeat.
  const wakeDir = mkdtempSync(join(tmpdir(), 'bakery-wake-bridge-'))
  t.after(() => rmSync(wakeDir, { recursive: true, force: true }))
  const wakeFile = join(wakeDir, 'signal')
  const members = team(db, repo)
  const startCursor = members.cursor()
  const startEventId = readWakeEvents(db, repo).lastEventId
  const startedAt = Date.now()
  setTimeout(() => {
    recordWakeEvent(
      db,
      repo,
      'slot_released',
      {
        slot: 'mini-1',
        reason: 'release',
        unsafe: 'secret=ghp_12345\nnewline',
        macPath: '/Users/alice/secret',
        homePath: '~/private/key',
        winPath: 'C:\\Users\\alice\\key',
        traversal: '../etc/passwd',
      },
      { wakeFile },
    )
  }, 25)
  const waitRes = await members.wait(startCursor, 5, undefined, {
    afterEventId: startEventId,
    consumerId: 'ext-orchestrator-1',
    wakeFile,
  })
  const elapsedMs = Date.now() - startedAt
  assert.equal(waitRes.changed, true)
  assert.ok(elapsedMs < 1500, `expected event-driven wakeup well under 5s timeout, got ${elapsedMs}ms`)
  assert.deepEqual(waitRes.triggers, ['slot_released'])
  assert.equal(waitRes.events.length, 1)
  assert.equal(waitRes.events[0].detail.unsafe, undefined, 'unsafe/secret-like detail values must be stripped')
  assert.equal(waitRes.events[0].detail.macPath, undefined, 'leading-slash private path must be stripped')
  assert.equal(waitRes.events[0].detail.homePath, undefined, 'home-dir private path must be stripped')
  assert.equal(waitRes.events[0].detail.winPath, undefined, 'Windows private path must be stripped')
  assert.equal(waitRes.events[0].detail.traversal, undefined, 'traversal path must be stripped')
  const liveConsumer = readOrchestratorConsumerHeartbeat(db, repo)
  assert.equal(liveConsumer.connected, true)
  assert.equal(liveConsumer.liveness, 'live')
  assert.equal(liveConsumer.consumer?.consumerId, 'ext-orchestrator-1')
  assert.equal(liveConsumer.consumer?.lastEventId, waitRes.lastEventId)

  // Aborted-before-entry wait must NOT overwrite consumer heartbeat.
  const preAborted = new AbortController()
  preAborted.abort()
  const abortedRes = await members.wait(members.cursor(), 5, preAborted.signal, {
    afterEventId: waitRes.lastEventId,
    consumerId: 'should-not-overwrite',
    wakeFile,
  })
  assert.equal(abortedRes.callCancelled, true)
  assert.equal(readOrchestratorConsumerHeartbeat(db, repo).consumer?.consumerId, 'ext-orchestrator-1')

  // Lossless pagination: when more events exist than `limit`, advancing by `lastEventId` never skips events.
  const pageBase = readWakeEvents(db, repo).latestEventId
  const pEv1 = recordWakeEvent(db, repo, 'slot_released', { slot: 'mini-1', reason: 'p1' }, { wakeFile })!
  const pEv2 = recordWakeEvent(db, repo, 'slot_released', { slot: 'mini-2', reason: 'p2' }, { wakeFile })!
  const pEv3 = recordWakeEvent(db, repo, 'slot_released', { slot: 'mini-3', reason: 'p3' }, { wakeFile })!
  const page1 = readWakeEvents(db, repo, { afterId: pageBase, limit: 2 })
  assert.deepEqual(
    page1.events.map((e) => e.id),
    [pEv1.id, pEv2.id],
  )
  assert.equal(page1.lastEventId, pEv2.id, 'page cursor must stop at last returned event ID, not MAX(id)')
  assert.equal(page1.latestEventId, pEv3.id)
  assert.equal(page1.hasMore, true)
  const page2 = readWakeEvents(db, repo, { afterId: page1.lastEventId, limit: 2 })
  assert.deepEqual(
    page2.events.map((e) => e.id),
    [pEv3.id],
  )
  assert.equal(page2.lastEventId, pEv3.id)
  assert.equal(page2.hasMore, false)

  // Happy-path slot_released completeness: candidate_submit emits slot_released, candidate_recover emits ONCE,
  // reapStaleChecks emits slot_released, and releaseStopped on an idle slot emits 0 spurious wakes.
  const flowDb = new DatabaseSync(':memory:')
  t.after(() => flowDb.close())
  const flowQ = candidates(flowDb, repo, { gates: ['review'] })
  const flowJobs = reservations(flowDb, repo)
  const flowRow = {
    repo,
    number: 2100,
    title: 'Flow task',
    url: 'https://example.com/2100',
    revision: 'rev-2100',
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    priority: 'P1' as const,
    labels: ['bakery:ready'],
    owners: [],
    parentUrl: null,
    assignment: null,
    scope: { paths: ['src/flow.ts'], devices: [], dependsOn: [] },
  } as never
  const flowClaim = flowJobs.claim(
    [flowRow],
    2100,
    'mini-1',
    '55555555-5555-4555-8555-555555555501',
    'rev-2100',
    (flowRow as { scope: never }).scope,
  )
  const cid = flowQ.submit(flowClaim, 'c'.repeat(40), sha2)
  const afterSubmitEvents = readWakeEvents(flowDb, repo)
  assert.equal(afterSubmitEvents.events.length, 1)
  assert.equal(afterSubmitEvents.events[0].kind, 'slot_released')
  assert.equal(afterSubmitEvents.events[0].detail.reason, 'candidate_submit')
  const flowBatch = flowQ.stageBatch({
    candidateIds: [cid],
    parent: sha2,
    head: 'd'.repeat(40),
    commits: { [cid]: 'd'.repeat(40) },
    core: false,
  })
  const takenCheck = flowQ.take('air-1', '55555555-5555-4555-8555-555555555502', ['review'])!
  assert.ok(takenCheck)
  const beforeRecoverId = readWakeEvents(flowDb, repo).latestEventId
  flowQ.recover('air-1', '55555555-5555-4555-8555-555555555502')
  const afterRecover = readWakeEvents(flowDb, repo, { afterId: beforeRecoverId })
  assert.equal(afterRecover.events.length, 1, 'recover must emit exactly one slot_released wake event')
  assert.equal(afterRecover.events[0].kind, 'slot_released')
  const takenForReap = flowQ.take('air-2', '55555555-5555-4555-8555-555555555503', ['review'])!
  assert.ok(takenForReap)
  const beforeReapId = readWakeEvents(flowDb, repo).latestEventId
  const reaped = flowQ.reapStaleChecks(Date.now() + 60 * 60_000, 0)
  assert.equal(reaped.length, 1)
  assert.equal(flowBatch.head, 'd'.repeat(40))
  const afterReap = readWakeEvents(flowDb, repo, { afterId: beforeReapId })
  assert.equal(afterReap.events.length, 1)
  assert.equal(afterReap.events[0].detail.reason, 'check_auto_reaped')
  const beforeNoopRelease = readWakeEvents(flowDb, repo).latestEventId
  fleetSlots(flowDb, repo).releaseStopped('idle-slot-9@55555555-5555-4555-8555-555555555509')
  assert.equal(
    readWakeEvents(flowDb, repo, { afterId: beforeNoopRelease }).events.length,
    0,
    'releaseStopped on an idle slot with 0 active items must not emit spurious slot_released',
  )

  // File-backed read-only observer respects busy_timeout=5000 alongside an open WAL writer DB.
  const walFile = join(wakeDir, 'coordination.sqlite')
  const writerDb = new DatabaseSync(walFile)
  t.after(() => writerDb.close())
  writerDb.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
  recordOrchestratorConsumerHeartbeat(writerDb, repo, 'wal-consumer-1', { lastEventId: 7 })
  const roObs = readLocalOrchestratorConsumerHeartbeat(repo, { dbPath: walFile })
  assert.equal(roObs.connected, true)
  assert.equal(roObs.consumer?.consumerId, 'wal-consumer-1')
  assert.equal(roObs.consumer?.lastEventId, 7)

  // Consumer staleness, future skew, and invalid consumerId fail closed.
  assert.throws(() => recordOrchestratorConsumerHeartbeat(db, repo, '../bad/id'))
  const staleConsumer = readOrchestratorConsumerHeartbeat(db, repo, {
    now: liveConsumer.consumer!.lastSeenAt + WAKE_CONSUMER_STALE_MS + 1,
  })
  assert.equal(staleConsumer.connected, false)
  assert.equal(staleConsumer.liveness, 'stale')
  const skewedConsumer = readOrchestratorConsumerHeartbeat(db, repo, {
    now: liveConsumer.consumer!.lastSeenAt - 60_000,
  })
  assert.equal(skewedConsumer.connected, false)
  assert.equal(skewedConsumer.liveness, 'unknown')

  // 4. Diagnostics cleanly distinguish: disconnected wake bridge, cleared goal, paused, worker absence, and active linked.
  const readyIssue = {
    repo,
    number: 2001,
    title: 'Scoped task',
    url: 'https://example.com/2001',
    revision: 'rev-2001',
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    priority: 'P1' as const,
    labels: ['bakery:ready'],
    owners: [],
    parentUrl: null,
    assignment: 'build',
    scope: { paths: ['src/app.ts'], devices: [], dependsOn: [] },
    githubStatus: 'Todo',
    stateReason: '',
    assign: 'build',
    parent: null,
    children: 0,
  } as never
  const makeDirect = (enrolled: number) =>
    ({
      candidates: [],
      batches: [],
      checks: [],
      staleChecks: [],
      slots: Array.from({ length: enrolled }, (_, i) => ({
        slot: `mini-${i + 1}`,
        device: 'macmini',
        roles: ['build', 'review'],
        revoked: false,
      })),
      metrics: {
        queuedCandidates: 0,
        blockedCandidates: 0,
        gates: {},
        bottleneck: 'none',
      },
    }) as never
  const greenDelivery = {
    branch: 'main',
    truncated: false,
    main: { sha: sha2, state: 'passed', problems: [] },
    pulls: [],
  } as never

  // Case A: Disconnected external orchestrator wake bridge (internal wake ready, no external consumer).
  const disconnectedBoard = dashboard(
    repo,
    'local-coordinator-only',
    greenDelivery,
    [readyIssue],
    [],
    8,
    [],
    null,
    [],
    makeDirect(2),
    { orchestratorConsumer: { observable: true, connected: false, liveness: 'none', staleAfterMs: WAKE_CONSUMER_STALE_MS } },
  )
  assert.equal(disconnectedBoard.recovery.diagnostics.orchestratorLink.state, 'external_orchestrator_disconnected')
  assert.equal(disconnectedBoard.recovery.diagnostics.orchestratorLink.internalWakeReady, true)
  assert.equal(disconnectedBoard.recovery.diagnostics.orchestratorLink.internalWakeRestartsExternalOrchestrator, false)
  assert.equal(disconnectedBoard.recovery.diagnostics.orchestratorLink.externalWakeConnected, false)
  assert.equal(disconnectedBoard.recovery.diagnostics.orchestratorLink.eligibleForImmediateRedispatch, false)
  assert.equal(disconnectedBoard.recovery.diagnostics.workerLiveness.state, 'idle')
  assert.equal(disconnectedBoard.recovery.diagnostics.workerLiveness.enrolledWorkers, 2)

  // Case B: Goal cleared / deleted — never bypasses or auto-recreates goal/schedule/thread even if consumer is live.
  const clearedBoard = dashboard(
    repo,
    'local-coordinator-only',
    greenDelivery,
    [readyIssue],
    [],
    8,
    [],
    null,
    [],
    makeDirect(2),
    { orchestratorConsumer: liveConsumer, orchestratorState: 'cleared' },
  )
  assert.equal(clearedBoard.next, 'respect_cleared_goal')
  assert.equal(clearedBoard.recovery.diagnostics.pause.state, 'orchestrator_goal_cleared')
  assert.equal(clearedBoard.recovery.diagnostics.orchestratorLink.state, 'orchestrator_goal_cleared')
  assert.equal(clearedBoard.recovery.diagnostics.orchestratorLink.eligibleForImmediateRedispatch, false)
  assert.equal(clearedBoard.recovery.diagnostics.orchestratorLink.autoRecreateGoalOrThreadAllowed, false)
  assert.equal(clearedBoard.recovery.diagnostics.orchestratorLink.autoCreateScheduleAllowed, false)
  assert.equal(clearedBoard.recovery.saturation.shouldDispatch, false)
  assert.equal(frame(clearedBoard, 8).briefs.length, 0, 'cleared goal must emit zero dispatch briefs')

  // Case C: Paused orchestrator — never auto-resumes even with live consumer.
  const pausedBoard = dashboard(
    repo,
    'local-coordinator-only',
    greenDelivery,
    [readyIssue],
    [],
    8,
    [],
    null,
    [],
    makeDirect(2),
    { orchestratorConsumer: liveConsumer, orchestratorState: 'paused' },
  )
  assert.equal(pausedBoard.next, 'respect_pause')
  assert.equal(pausedBoard.recovery.diagnostics.pause.state, 'orchestrator_paused')
  assert.equal(pausedBoard.recovery.diagnostics.orchestratorLink.state, 'orchestrator_paused')
  assert.equal(pausedBoard.recovery.diagnostics.orchestratorLink.autoResumeAllowed, false)
  assert.equal(pausedBoard.recovery.diagnostics.orchestratorLink.eligibleForImmediateRedispatch, false)
  assert.equal(frame(pausedBoard, 8).briefs.length, 0)

  // Case D: Zero enrolled/available workers — separated cleanly from disconnected bridge and pause.
  const noWorkersBoard = dashboard(
    repo,
    'local-coordinator-only',
    greenDelivery,
    [readyIssue],
    [],
    8,
    [],
    null,
    [],
    makeDirect(0),
    { orchestratorConsumer: liveConsumer, orchestratorState: 'active' },
  )
  assert.equal(noWorkersBoard.recovery.diagnostics.workerLiveness.state, 'no_workers_enrolled')
  assert.equal(noWorkersBoard.recovery.diagnostics.workerLiveness.enrolledWorkers, 0)
  assert.equal(noWorkersBoard.recovery.diagnostics.orchestratorLink.state, 'no_available_workers')
  assert.equal(noWorkersBoard.recovery.diagnostics.orchestratorLink.eligibleForImmediateRedispatch, false)
  assert.equal(noWorkersBoard.recovery.diagnostics.orchestratorLink.recoveryAction, 'enroll_or_reconnect_workers')

  // Case E: Active linked orchestrator with live consumer and enrolled workers -> eligible for immediate redispatch.
  const activeLinkedBoard = dashboard(
    repo,
    'local-coordinator-only',
    greenDelivery,
    [readyIssue],
    [],
    8,
    [],
    null,
    [],
    makeDirect(2),
    { orchestratorConsumer: liveConsumer, orchestratorState: 'active' },
  )
  assert.equal(activeLinkedBoard.recovery.diagnostics.orchestratorLink.state, 'active_linked')
  assert.equal(activeLinkedBoard.recovery.diagnostics.orchestratorLink.externalWakeConnected, true)
  assert.equal(activeLinkedBoard.recovery.diagnostics.orchestratorLink.eligibleForImmediateRedispatch, true)
  assert.equal(activeLinkedBoard.recovery.diagnostics.orchestratorLink.recoveryAction, 'redispatch_on_wake_event')
  assert.equal(activeLinkedBoard.recovery.diagnostics.workerLiveness.state, 'idle')
})

test('opt-in independent_subagent approval & designated repair audit: traces released #1668->#1673 provenance, blocks self/same-host/unknown-origin/bare-text/reuse/rotation, invalidates on PR change, and drives preflight/train/stepTrain without spoofing GitHub labels', async (t) => {
  const {
    collectPullImplementerProvenance,
    evaluateBakeryPullAuthority,
    pullVerdictInputSchema,
    readEffectiveTrainAuthority,
    recordPullVerdict,
    summarizeIndependentSlotAuthority,
  } = await import('../pullAuthority.ts')
  const { diagnoseTrainExecutor, planTrains } = await import('../train.ts')
  const { stepTrain } = await import('../trainWriter.ts')
  const { reservations } = await import('../queue.ts')
  const { fleetRequest, fleetSlots } = await import('../fleet.ts')
  const { readWakeEvents } = await import('../telemetry.ts')

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/widget'
  const failingMainSha = 'b35829b62991a9ea5b0d9acda9e69b65f6616369'
  const repairHead = 'f2cc82cd898a7817454a4437d89eaa7bc7cbddee'
  const newerHead = '9999999999999999999999999999999999999999'

  const slotsStore = fleetSlots(db, repo)
  const slotMini1 = slotsStore.enroll({ name: 'macmini-1', roles: ['build', 'macos', 'review'], withToken: true }).slot
  const slotMini2 = slotsStore.enroll({ name: 'macmini-2', roles: ['build', 'macos', 'review'], withToken: true }).slot
  const slotAir1 = slotsStore.enroll({ name: 'air-macbook-1', roles: ['build', 'macos', 'review'], device: 'dev-air' }).slot
  const slotAir2 = slotsStore.enroll({ name: 'air-macbook-2', roles: ['build', 'macos', 'review'], device: 'dev-air' }).slot
  const slotWin1 = slotsStore.enroll({ name: 'win-sgkang-1', roles: ['build', 'windows', 'review'], device: 'dev-win' }).slot
  const slotWin2 = slotsStore.enroll({ name: 'win-sgkang-2', roles: ['build', 'windows', 'review'], device: 'dev-win' }).slot
  const allSlots = slotsStore.list()

  // Simulate #1668 reserved by macmini-1 and then RELEASED (0 reports, 0 inspections — exact #1668/#1673 scenario).
  const jobs = reservations(db, repo)
  const issue1668Row = {
    repo,
    number: 1668,
    title: 'Fix starter regression',
    url: 'https://example.com/1668',
    revision: 'rev-1668',
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    priority: 'P0' as const,
    labels: ['bakery:ready', 'bakery:repair'],
    owners: [],
    parentUrl: null,
    assignment: null,
    scope: {
      paths: ['starters/react/App.tsx', '.changeset/fix.md'],
      devices: [],
      dependsOn: [],
      repair: { failingSha: failingMainSha, repro: 'pnpm test', verify: 'pnpm test' },
    },
  } as never
  const cl1668 = jobs.claim(
    [issue1668Row],
    1668,
    slotMini1,
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'rev-1668',
    (issue1668Row as { scope: never }).scope,
    undefined,
    { repairBase: failingMainSha, delivery: 'pull_request' },
  )
  jobs.finish(1668, cl1668.fence, true) // released = 1!

  const pr1673Base = {
    number: 1673,
    title: 'fix(starters): remove disallowed SVG transform',
    url: 'https://example.com/pr/1673',
    author: 'owner-login',
    draft: false,
    head: repairHead,
    headAt: '2026-12-30T10:00:00Z',
    headPushedAt: '2026-12-30T10:01:00Z',
    base: failingMainSha,
    target: 'main',
    source: 'fix/1668-svg-starter',
    labels: ['bakery:repair'], // NO queue: approved, NO queue: repair!
    files: ['starters/react/App.tsx', '.changeset/fix.md'],
    issues: [1668],
    ci: 'FAILURE',
    failedChecks: ['CI gate'],
    review: 'REVIEW_REQUIRED',
    mergeable: 'MERGEABLE',
    overlaps: [],
    waitingHours: 1,
    dependsOn: [],
    nextAction: 'Request independent queue approval',
    train: { fast: 'passed' as const, scope: 'full' as const, previousFailure: null },
  }
  const pr1673 = pr1673Base as never

  const policy = {
    trainPolicy: true,
    trainExecution: true,
    trainApprovalMode: 'independent_subagent' as const,
    trainWriterAuth: 'local_gh' as const,
    trainWriterAccount: 'owner-login',
    trainMergeMethod: 'squash' as const,
    repairAuditorSlots: ['air-macbook-1', 'air-macbook-2'],
  }
  const main = { branch: 'main', sha: failingMainSha, state: 'failed' }
  const tReview = Date.parse('2026-12-30T10:10:00Z')

  // 1. Provenance traces released #1668 -> macmini-1 and blocks the ENTIRE macmini host.
  const prov1673 = collectPullImplementerProvenance(db, repo, pr1673, allSlots)
  assert.equal(prov1673.provenanceVerified, true)
  assert.ok(prov1673.hosts.has('macmini'))
  const slotSummary = summarizeIndependentSlotAuthority(db, repo, policy, allSlots, [pr1673])
  assert.deepEqual(slotSummary.blockedImplementerHosts, ['macmini'])
  assert.deepEqual(slotSummary.unknownProvenanceRepairPulls, [])
  assert.ok(!slotSummary.reviewerSlots.some((s) => s.startsWith('macmini')))
  assert.ok(!slotSummary.repairAuditorSlots.some((s) => s.startsWith('macmini')))
  assert.equal(slotSummary.hasEligibleReviewerSlot, true)
  assert.equal(slotSummary.hasEligibleRepairAuditorSlot, true)
  assert.equal(slotSummary.hasDistinctReviewerAndAuditorPair, true)

  // 2. Unknown implementer provenance fails closed (auto-approval held).
  const mysteryPr = { ...pr1673Base, number: 1999, issues: [] } as never
  const mysterySummary = summarizeIndependentSlotAuthority(db, repo, policy, allSlots, [mysteryPr])
  assert.deepEqual(mysterySummary.unknownProvenanceRepairPulls, [1999])
  assert.equal(mysterySummary.hasEligibleReviewerSlot, false)
  assert.equal(mysterySummary.hasEligibleRepairAuditorSlot, false)

  // 3. Opt-in gate: default github_labels mode rejects pull_verdict.
  const validAuditArgs = {
    requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01',
    number: 1673,
    kind: 'repair_audit' as const,
    verdict: 'pass' as const,
    head: repairHead,
    base: failingMainSha,
    target: 'main',
    summary: 'Verified root cause in starter SVG transform and confirmed full CI green on exact head.',
    verifiedFiles: ['starters/react/App.tsx', '.changeset/fix.md'],
    checksObserved: ['CI / js-and-rules', 'Scaffold / react-blank'],
    failingSha: failingMainSha,
    rootCauseVerified: true,
    scopeBounded: true,
    fullCiVerified: true,
    stopped: true as const,
  }
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: allSlots.find((s) => s.slot === slotAir1)!,
        allSlots,
        policy: { ...policy, trainApprovalMode: 'github_labels' },
        main,
        pr: pr1673,
        args: validAuditArgs,
        now: tReview,
      }),
    /has not opted into trainApprovalMode="independent_subagent"/,
  )

  // 4. Bare-text PASS (including multi-phrase), fabricated files, and unauthenticated impersonation are rejected;
  // substantive Korean technical review summaries are accepted.
  assert.throws(() => pullVerdictInputSchema.parse({ ...validAuditArgs, summary: 'PASS' }))
  assert.throws(() => pullVerdictInputSchema.parse({ ...validAuditArgs, summary: 'LGTM looks good to me approved ok' }))
  assert.throws(() => pullVerdictInputSchema.parse({ ...validAuditArgs, checksObserved: ['pass'] }))
  assert.doesNotThrow(() =>
    pullVerdictInputSchema.parse({
      ...validAuditArgs,
      summary: '리액트 스타터 파일에서 허용되지 않는 SVG 속성을 제거하고 전체 CI 통과를 확인했습니다.',
    }),
  )
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: allSlots.find((s) => s.slot === slotAir1)!,
        allSlots,
        policy,
        main,
        pr: pr1673,
        args: { ...validAuditArgs, verifiedFiles: ['unrelated/file.ts'] },
        now: tReview,
      }),
    /not changed in PR #1673/,
  )
  await assert.rejects(
    fleetRequest(
      repo,
      { node: 'wrong-device' },
      { slot: slotAir1, action: 'pull_verdict', args: validAuditArgs },
      { db, config: { repo, target: 'main', remote: 'https://github.com/acme/widget.git' } as never },
    ),
    /Unknown|device|token|authenticate/i,
  )

  // 5. Self-approval (macmini-1), same-host sibling (macmini-2), and unknown-origin PR (#1999) are blocked.
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: allSlots.find((s) => s.slot === slotMini1)!,
        allSlots,
        policy: { ...policy, repairAuditorSlots: ['macmini-1', 'air-macbook-1'] },
        main,
        pr: pr1673,
        args: validAuditArgs,
        now: tReview,
      }),
    /reviewer_matches_author_or_implementer_slot/,
  )
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: allSlots.find((s) => s.slot === slotMini2)!,
        allSlots,
        policy: { ...policy, repairAuditorSlots: ['macmini-2', 'air-macbook-1'] },
        main,
        pr: pr1673,
        args: validAuditArgs,
        now: tReview,
      }),
    /reviewer_shares_implementer_host/,
  )
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: allSlots.find((s) => s.slot === slotAir1)!,
        allSlots,
        policy,
        main,
        pr: mysteryPr,
        args: { ...validAuditArgs, number: 1999 },
        now: tReview,
      }),
    /pull_implementer_provenance_unknown/,
  )

  // 6. Ordinary review slot (win-sgkang-1) CANNOT perform repair_audit; only designated auditor (air-macbook-1) can.
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: allSlots.find((s) => s.slot === slotWin1)!,
        allSlots,
        policy,
        main,
        pr: pr1673,
        args: validAuditArgs,
        now: tReview,
      }),
    /not a designated independent repair auditor/,
  )

  // 7. air-macbook-1 records designated repair_audit PASS (never modifies GitHub labels).
  const auditRec = recordPullVerdict({
    db,
    repo,
    authenticatedSlot: allSlots.find((s) => s.slot === slotAir1)!,
    allSlots,
    policy,
    main,
    pr: pr1673,
    args: validAuditArgs,
    now: tReview,
  })
  assert.equal(auditRec.recorded, true)
  assert.equal(auditRec.idempotent, false)
  assert.equal(auditRec.githubLabelsModified, false)
  assert.equal(auditRec.source, 'bakery_independent_review')

  // Idempotent replay succeeds; reusing requestId for different kind/head/slot throws.
  const auditReplay = recordPullVerdict({
    db,
    repo,
    authenticatedSlot: allSlots.find((s) => s.slot === slotAir1)!,
    allSlots,
    policy,
    main,
    pr: pr1673,
    args: validAuditArgs,
    now: tReview + 100,
  })
  assert.equal(auditReplay.idempotent, true)
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: allSlots.find((s) => s.slot === slotWin1)!,
        allSlots,
        policy,
        main,
        pr: pr1673,
        args: { ...validAuditArgs, kind: 'approve' },
        now: tReview + 200,
      }),
    /Spent pull_verdict requestId cannot be reused/,
  )

  // 8. Same-host slot rotation BLOCKED: air-macbook-2 (same host/device as air-macbook-1) CANNOT approve #1673!
  const approveArgs = {
    requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02',
    number: 1673,
    kind: 'approve' as const,
    verdict: 'pass' as const,
    head: repairHead,
    base: failingMainSha,
    target: 'main',
    summary: 'Independently reviewed starter App.tsx diff and confirmed Windows/full CI checks pass cleanly.',
    verifiedFiles: ['starters/react/App.tsx'],
    checksObserved: ['CI / js-and-rules', 'Scaffold / react-blank'],
    stopped: true as const,
  }
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: allSlots.find((s) => s.slot === slotAir2)!,
        allSlots,
        policy,
        main,
        pr: pr1673,
        args: approveArgs,
        now: tReview + 500,
      }),
    /Dual-control violation.*same-host slot rotation is blocked/,
  )

  // 9. Distinct host/device reviewer (win-sgkang-1) records approve PASS -> emits wake events, unlocks train & stepTrain!
  const approveRec = recordPullVerdict({
    db,
    repo,
    authenticatedSlot: allSlots.find((s) => s.slot === slotWin1)!,
    allSlots,
    policy,
    main,
    pr: pr1673,
    args: approveArgs,
    now: tReview + 1000,
  })
  assert.equal(approveRec.recorded, true)
  assert.equal(approveRec.githubLabelsModified, false)
  const wakeEvs = readWakeEvents(db, repo)
  assert.ok(wakeEvs.events.some((e) => e.kind === 'repair_audit_arrived'))
  assert.ok(wakeEvs.events.some((e) => e.kind === 'approval_arrived'))

  // 10. Parity across diagnoseTrainExecutor, planTrains, AND final stepTrain writer (NO GitHub labels needed!).
  const diag = diagnoseTrainExecutor({
    policy,
    writerConfiguredHere: true,
    writerHeartbeat: {
      observable: true,
      liveness: 'live',
      ageMs: 500,
      staleAfterMs: 120_000,
      heartbeat: {
        repo,
        state: 'running',
        lastSeenAt: Date.now(),
        buildId: 'test-build',
        version: '0.1.4',
        protocolVersion: 3,
        watch: true,
        directLanding: true,
        trainPolicy: true,
        trainExecution: true,
        trainWriterAuth: 'local_gh',
        trainWriterVerified: true,
        installationTrainEnabled: false,
        trainCapable: true,
      },
    },
    allowedMergeMethods: ['squash'],
    independentSlotAuthority: slotSummary,
  })
  assert.equal(diag.active, true)
  assert.equal(diag.hasEligibleNonAuthorApprover, true)
  assert.equal(diag.hasEligibleNonAuthorRepairAuditor, true)
  assert.deepEqual(diag.missingPrerequisites, [])

  const effAuth = await readEffectiveTrainAuthority(
    db,
    async () => [],
    'repos/acme/widget',
    repo,
    [pr1673],
    policy,
    allSlots,
  )
  const planned = planTrains([pr1673], main, effAuth.approvals, [], {
    repairAudits: effAuth.repairAudits,
    trainApprovalMode: 'independent_subagent',
  })
  assert.equal(planned.trains.length, 1)
  assert.equal(planned.trains[0][0].number, 1673)
  assert.equal(planned.verifiedApprovals[0].source, 'bakery_independent_review')
  assert.equal(planned.verifiedRepairAudits[0].source, 'bakery_independent_review')

  // Ordinary approve WITHOUT repair_audit MUST still block on repair_audit_required!
  const approveOnlyPlan = planTrains([pr1673], main, effAuth.approvals, [], {
    repairAudits: [],
    trainApprovalMode: 'independent_subagent',
  })
  assert.equal(approveOnlyPlan.trains.length, 0)
  assert.equal(approveOnlyPlan.out[0].reason, 'repair_audit_required')

  // Final writer stepTrain stages official train/1 with honest Bakery attribution (never spoofs GitHub approval).
  let createdTrainBody = ''
  const trainHeadSha = '7'.repeat(40)
  const stageRes = await stepTrain(db, repo, {
    get: async () => [],
    root: 'repos/acme/widget',
    policy,
    git: {
      exclusive: async (fn) => fn(),
      tip: () => failingMainSha,
      listBranchNumbers: () => [],
      assembleTrain: () => trainHeadSha,
      pushNewBranch: () => {},
      deleteRemoteBranch: () => true,
    },
    writer: {
      gitEnv: async () => ({}),
      createPull: async ({ body }) => {
        createdTrainBody = body
        return { number: 2001, html_url: 'https://example.com/pr/2001' }
      },
      closePull: async () => {},
      mergePull: async () => ({ merged: true, sha: '8'.repeat(40) }),
    },
    readOverview: async () => ({
      branch: 'main',
      main: { sha: failingMainSha, state: 'failed', problems: [{ name: 'CI', result: 'failure' }] },
      truncated: false,
      pulls: [pr1673],
    }),
    readHeadChecks: async () => ({ sha: trainHeadSha, state: 'passed', count: 1, problems: [] }),
    readAuthority: (pulls) =>
      readEffectiveTrainAuthority(db, async () => [], 'repos/acme/widget', repo, pulls, policy, allSlots),
  })
  assert.equal(stageRes.action, 'staged_train')
  assert.match(createdTrainBody, /approved via Bakery independent review/)
  assert.match(createdTrainBody, /repair audited via Bakery independent audit/)

  // 11. Changing PR head, base, or target OR revoking reviewer slot OR recording reject immediately invalidates verdicts!
  const changedHeadAuth = evaluateBakeryPullAuthority(
    db,
    repo,
    [{ ...pr1673Base, head: newerHead } as never],
    policy,
    allSlots,
  )
  assert.equal(changedHeadAuth.approvals.length, 0)
  assert.equal(changedHeadAuth.repairAudits.length, 0)

  const changedBaseAuth = evaluateBakeryPullAuthority(
    db,
    repo,
    [{ ...pr1673Base, base: newerHead } as never],
    policy,
    allSlots,
  )
  assert.equal(changedBaseAuth.approvals.length, 0)
  assert.equal(changedBaseAuth.repairAudits.length, 0)

  // Later reject verdict revokes earlier pass on the exact same head.
  recordPullVerdict({
    db,
    repo,
    authenticatedSlot: allSlots.find((s) => s.slot === slotWin2)!,
    allSlots,
    policy,
    main,
    pr: pr1673,
    args: {
      ...approveArgs,
      requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03',
      verdict: 'reject',
      summary: 'Found edge case in starter template during recheck; revoking prior pass verdict.',
    },
    now: tReview + 2000,
  })
  const afterReject = evaluateBakeryPullAuthority(db, repo, [pr1673], policy, allSlots)
  const afterRejectPlan = planTrains([pr1673], main, afterReject.approvals, [], {
    repairAudits: afterReject.repairAudits,
    trainApprovalMode: 'independent_subagent',
  })
  assert.equal(afterRejectPlan.trains.length, 0)
  assert.equal(afterRejectPlan.out[0].reason, 'independent_approval_required')

  // Slot revocation invalidates its repair_audit verdict immediately.
  slotsStore.revoke(slotAir1)
  const afterRevoke = evaluateBakeryPullAuthority(db, repo, [pr1673], policy, slotsStore.list())
  assert.equal(afterRevoke.repairAudits.length, 0)

  // 12. Revoking the REJECTING slot (win-sgkang-2) MUST NEVER resurrect the earlier revoked pass from win-sgkang-1!
  slotsStore.revoke(slotWin2)
  const afterRevokingRejector = evaluateBakeryPullAuthority(db, repo, [pr1673], policy, slotsStore.list())
  const { approval: checkApproval } = await import('../train.ts')
  assert.equal(
    checkApproval(pr1673, afterRevokingRejector.approvals),
    null,
    'revoking a rejecting slot must NEVER resurrect an earlier superseded pass verdict',
  )
  const planAfterRevokingRejector = planTrains([pr1673], main, afterRevokingRejector.approvals, [], {
    repairAudits: afterRevokingRejector.repairAudits,
    trainApprovalMode: 'independent_subagent',
  })
  assert.equal(planAfterRevokingRejector.trains.length, 0)

  // 13. Exact UUID pin in repairAuditorSlots rejects a re-enrolled slot with same stem & different UUID.
  const reEnrolledAir1 = slotsStore.enroll({
    name: 'air-macbook-1',
    roles: ['build', 'macos', 'review'],
    device: 'dev-air',
  }).slot
  assert.notEqual(reEnrolledAir1, slotAir1)
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: slotsStore.list().find((s) => s.slot === reEnrolledAir1)!,
        allSlots: slotsStore.list(),
        policy: { ...policy, repairAuditorSlots: [slotAir1] }, // pinned to OLD exact UUID!
        main,
        pr: pr1673,
        args: { ...validAuditArgs, requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb09' },
        now: tReview + 3000,
      }),
    /not a designated independent repair auditor/,
  )

  // 14. Transitive host<->device provenance closure: token-only macmini-1 implemented #1668,
  // sibling macmini-3 carries physical device 'dev-macmini', and different-stem 'audit-box-1' shares 'dev-macmini'
  // -> 'audit-box-1' MUST ALSO be excluded! Also author matching a slot stem never fakes worker provenance.
  const slotMini3Dev = slotsStore.enroll({
    name: 'macmini-3',
    roles: ['build', 'review'],
    device: 'dev-macmini',
  }).slot
  const slotAliased = slotsStore.enroll({
    name: 'audit-box-1',
    roles: ['review', 'audit'],
    device: 'dev-macmini',
  }).slot
  assert.ok(slotMini3Dev && slotAliased)
  const transitiveProv = collectPullImplementerProvenance(db, repo, pr1673, slotsStore.list())
  assert.ok(transitiveProv.devices.has('dev-macmini'))
  assert.ok(transitiveProv.hosts.has('audit-box'))
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: slotsStore.list().find((s) => s.slot === slotAliased)!,
        allSlots: slotsStore.list(),
        policy,
        main,
        pr: pr1673,
        args: { ...validAuditArgs, requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb10' },
        now: tReview + 4000,
      }),
    /reviewer_shares_implementer_device|reviewer_shares_implementer_host/,
  )
  const authorMatchesStemPr = { ...pr1673Base, number: 2050, author: 'audit-box-1', issues: [] } as never
  const authorOnlyProv = collectPullImplementerProvenance(db, repo, authorMatchesStemPr, slotsStore.list())
  assert.equal(authorOnlyProv.provenanceVerified, false, 'pr.author matching a slot stem must NOT fake worker provenance')
})

test('official train PR/squash titles follow Conventional Commits and legacy writer-metadata failure recovers at most once after live GitHub verification', async () => {
  const {
    formatOfficialTrainTitle,
    formatOfficialTrainSquashTitle,
    isWriterMetadataCheckName,
    TRAIN_TITLE_FORMAT_VERSION,
  } = await import('../trainWriter.ts')

  const conventionalRe =
    /^(feat|fix|perf|refactor|test|docs|build|ci|chore|revert)(\([a-z0-9._/-]+\))?!?: [^ ].*/

  const repairTitle = formatOfficialTrainTitle(260, 'main', [{ number: 1673 }], true)
  const normalTitle = formatOfficialTrainTitle(261, 'main', [{ number: 1640 }, { number: 1641 }], false)
  assert.match(repairTitle, conventionalRe)
  assert.match(normalTitle, conventionalRe)
  assert.equal(repairTitle, 'fix(train): repair main via #1673 [train 260]')
  assert.equal(normalTitle, 'chore(train): land #1640, #1641 [train 261]')

  const squashSubject = formatOfficialTrainSquashTitle(repairTitle, 1675)
  assert.match(squashSubject, conventionalRe)
  assert.match(squashSubject, /\(#1675\)$/)
  assert.equal(isWriterMetadataCheckName('conventional'), true)
  assert.equal(isWriterMetadataCheckName('PR title'), true)
  assert.equal(isWriterMetadataCheckName('CI gate'), false)
  assert.equal(isWriterMetadataCheckName('Unit Tests (Linux) 4/8'), false)

  const repo = 'acme/widget'
  const baseSha = 'b35829b62991a9ea5b0d9acda9e69b65f6616369'
  const riderHead = 'f2cc82cd898a7817454a4437d89eaa7bc7cbddee'
  const legacyTrainHead = '7d636fa8677b7658bb67fbe4fda248cfadf86280'
  const recoveryTrainHead = '9999999999999999999999999999999999999999'

  const basePolicy: RepoPolicy = {
    branch: 'main',
    trainPolicy: true,
    trainExecution: true,
    trainMergeMethod: 'squash',
    trainApprovalMode: 'independent_subagent',
    repairAuditorSlots: ['air-macbook-1'],
    requiredPrChecks: ['CI gate', 'Scaffold smoke'],
    deferredCheckPolicy: {
      checkName: 'CI gate',
      trainBranchPrefix: 'train/',
      fastPattern: 'fast checks only',
    },
  }

  const riderPr = {
    number: 1673,
    title: 'fix(starters): repair starter logo motion',
    url: 'https://github.com/acme/widget/pull/1673',
    draft: false,
    author: 'dev-a',
    source: 'repair/1668',
    target: 'main',
    head: riderHead,
    headAt: new Date(Date.now() - 60_000).toISOString(),
    headPushedAt: new Date(Date.now() - 55_000).toISOString(),
    base: baseSha,
    mergeable: 'MERGEABLE' as const,
    review: 'REVIEW_REQUIRED' as const,
    labels: ['bakery:repair'],
    issues: [1668],
    files: ['packages/starters/templates/react-blank/src/App.tsx'],
    ci: 'FAILURE',
    failedChecks: ['CI gate'],
    overlaps: [],
    waitingHours: 1,
    dependsOn: [],
    nextAction: 'Request independent queue approval',
    train: { fast: 'passed' as const, scope: 'full' as const, previousFailure: null },
  } as unknown as PullSummary

  const verifiedAuthority = {
    approvals: [
      {
        number: 1673,
        head: riderHead,
        base: baseSha,
        target: 'main',
        actor: 'win-sgkang-1@uuid-win',
        at: Date.now() - 10_000,
        action: 'approve' as const,
        authorized: true,
        source: 'bakery_independent_review' as const,
        actorHost: 'win-sgkang',
        actorDevice: 'dev-win',
      },
    ],
    repairAudits: [
      {
        number: 1673,
        head: riderHead,
        base: baseSha,
        target: 'main',
        actor: 'air-macbook-1@uuid-air',
        at: Date.now() - 9_000,
        action: 'designate' as const,
        authorized: true,
        source: 'bakery_independent_review' as const,
        actorHost: 'air-macbook',
        actorDevice: 'dev-air',
      },
    ],
    truncatedPulls: [] as number[],
    unverifiableActors: [] as string[],
  }

  const seedLegacyFailedRun = (db: DatabaseSync, overrides: Record<string, unknown> = {}) => {
    db.exec(`CREATE TABLE IF NOT EXISTS train_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      state TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`)
    const payload = {
      id: 1,
      trainNumber: 259,
      repo,
      baseSha,
      targetBranch: 'main',
      trainBranch: 'train/259',
      trainHead: legacyTrainHead,
      trainPullNumber: 1674,
      trainPullUrl: 'https://github.com/acme/widget/pull/1674',
      pushedByUs: true,
      repair: true,
      riders: [
        {
          number: 1673,
          head: riderHead,
          base: baseSha,
          target: 'main',
          author: 'dev-a',
          approvalActor: 'win-sgkang-1@uuid-win',
          approvalAt: Date.now() - 20_000,
          approvalSource: 'bakery_independent_review',
          repairAuditor: 'air-macbook-1@uuid-air',
          repairAuditSource: 'bakery_independent_review',
        },
      ],
      mergeMethod: 'squash',
      state: 'failed',
      reason: 'train_checks_failed:conventional',
      createdAt: Date.now() - 30_000,
      updatedAt: Date.now() - 10_000,
      ...overrides,
    }
    db.prepare('INSERT INTO train_runs (repo, state, payload, updated_at) VALUES (?, ?, ?, ?)').run(
      repo,
      'failed',
      JSON.stringify(payload),
      Date.now() - 10_000,
    )
  }

  // Case 1: Legacy train(259) failed solely on `conventional` (verified live on GitHub) -> recovers ONCE,
  // opens Conventional Commits PR title, and squash-merges with Conventional Commits commit_title ending in (#1675).
  {
    const db = new DatabaseSync(':memory:')
    seedLegacyFailedRun(db)
    const openedPulls: { title: string; body: string; head: string; base: string }[] = []
    const mergedCalls: { number: number; sha: string; mergeMethod: string; commitTitle?: string }[] = []
    let newPrOpen = false

    const deps = {
      root: `/repos/${repo}`,
      policy: basePolicy,
      get: async (path: string) => {
        if (path === `/repos/${repo}/pulls/1674`) {
          return {
            number: 1674,
            state: 'closed',
            merged: false,
            title: 'train(259): repair main via #1673',
            head: { sha: legacyTrainHead, ref: 'train/259' },
            base: { ref: 'main' },
          }
        }
        if (path === `/repos/${repo}/pulls/1675`) {
          return {
            number: 1675,
            state: newPrOpen ? 'open' : 'closed',
            merged: false,
            mergeable: true,
            title: openedPulls[0]?.title,
            head: { sha: recoveryTrainHead, ref: 'train/260' },
            base: { ref: 'main' },
          }
        }
        throw Error('unexpected get ' + path)
      },
      git: {
        exclusive: async <T>(fn: () => Promise<T>) => fn(),
        tip: () => baseSha,
        listBranchNumbers: () => [258],
        assembleTrain: () => recoveryTrainHead,
        pushNewBranch: () => {},
        deleteRemoteBranch: () => true,
      },
      writer: {
        gitEnv: async () => ({}),
        createPull: async (input: { title: string; body: string; head: string; base: string }) => {
          openedPulls.push(input)
          newPrOpen = true
          return { number: 1675, html_url: 'https://github.com/acme/widget/pull/1675' }
        },
        closePull: async () => {
          newPrOpen = false
        },
        mergePull: async (number: number, sha: string, mergeMethod: 'merge' | 'squash' | 'rebase', commitTitle?: string) => {
          mergedCalls.push({ number, sha, mergeMethod, commitTitle })
          newPrOpen = false
          return { merged: true, sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
        },
      },
      readOverview: async () => ({
        branch: 'main',
        main: { sha: baseSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
        truncated: false,
        pulls: [riderPr],
      }),
      readAuthority: async () => verifiedAuthority,
      readHeadChecks: async (headSha: string) => {
        if (headSha === legacyTrainHead) {
          return {
            sha: legacyTrainHead,
            state: 'failed',
            count: 6,
            incomplete: false,
            passed: ['Support list is up to date', 'Fail-closed, Conformance Manifest & Oracles'],
            problems: [
              { kind: 'check_run', name: 'conventional', result: 'failure', url: '', id: 1 },
              { kind: 'check_run', name: 'Unit Tests (Linux) 1/8', result: 'pending', url: '', id: 2 },
            ],
          }
        }
        return {
          sha: recoveryTrainHead,
          state: 'passed',
          count: 18,
          incomplete: false,
          passed: ['conventional', 'CI gate', 'Scaffold smoke', 'Support list is up to date'],
          problems: [],
        }
      },
    }

    const staged = await stepTrain(db, repo, deps)
    assert.equal(staged.action, 'staged_train', JSON.stringify(staged))
    if (staged.action !== 'staged_train') throw Error('expected staged_train')
    assert.equal(staged.run.trainNumber, 260)
    assert.equal(staged.run.titleFormatVersion, TRAIN_TITLE_FORMAT_VERSION)
    assert.equal(staged.run.recoveredFromWriterMetadataFailureOf, 1)
    assert.equal(openedPulls[0]?.title, 'fix(starters): repair starter logo motion (#1673) [train 260]')
    assert.match(openedPulls[0]!.title, conventionalRe)

    const landed = await stepTrain(db, repo, deps)
    assert.equal(landed.action, 'landed_train')
    assert.equal(mergedCalls.length, 1)
    assert.equal(mergedCalls[0]?.mergeMethod, 'squash')
    assert.equal(mergedCalls[0]?.commitTitle, 'fix(starters): repair starter logo motion (#1673) [train 260] (#1675)')
    assert.match(mergedCalls[0]!.commitTitle!, conventionalRe)
    assert.match(mergedCalls[0]!.commitTitle!, /\(#1675\)$/)
  }

  // Case 2: If the 1-time recovery train ALSO fails (even on a metadata check), NEVER retry a second time!
  {
    const db = new DatabaseSync(':memory:')
    seedLegacyFailedRun(db)
    let openCount = 0
    const deps = {
      root: `/repos/${repo}`,
      policy: basePolicy,
      get: async (path: string) => {
        if (path === `/repos/${repo}/pulls/1674`) {
          return {
            number: 1674,
            state: 'closed',
            merged: false,
            title: 'train(259): repair main via #1673',
            head: { sha: legacyTrainHead, ref: 'train/259' },
            base: { ref: 'main' },
          }
        }
        return {
          number: 1675,
          state: 'open',
          merged: false,
          mergeable: true,
          title: 'fix(train): repair main via #1673 [train 260]',
          head: { sha: recoveryTrainHead, ref: 'train/260' },
          base: { ref: 'main' },
        }
      },
      git: {
        exclusive: async <T>(fn: () => Promise<T>) => fn(),
        tip: () => baseSha,
        assembleTrain: () => recoveryTrainHead,
        pushNewBranch: () => {},
        deleteRemoteBranch: () => true,
      },
      writer: {
        gitEnv: async () => ({}),
        createPull: async () => {
          openCount++
          return { number: 1675, html_url: 'https://github.com/acme/widget/pull/1675' }
        },
        closePull: async () => {},
        mergePull: async () => ({ merged: false, sha: '' }),
      },
      readOverview: async () => ({
        branch: 'main',
        main: { sha: baseSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
        truncated: false,
        pulls: [riderPr],
      }),
      readAuthority: async () => verifiedAuthority,
      readHeadChecks: async (headSha: string) => ({
        sha: headSha,
        state: 'failed',
        count: 1,
        incomplete: false,
        passed: [],
        problems: [{ kind: 'check_run', name: 'conventional', result: 'failure', url: '', id: 9 }],
      }),
    }

    const r1 = await stepTrain(db, repo, deps)
    assert.equal(r1.action, 'staged_train')
    const r2 = await stepTrain(db, repo, deps)
    assert.equal(r2.action, 'failed_train')
    // Third tick MUST refuse a second recovery (strict 1-time cap).
    const r3 = await stepTrain(db, repo, deps)
    assert.equal(r3.action, 'idle')
    if (r3.action === 'idle') assert.match(r3.reason, /^train_combination_already_failed:/)
    assert.equal(openCount, 1)
  }

  // Case 3: Real product failure (recorded OR newly observed live on #1674 head) MUST block recovery fail-closed.
  for (const variant of ['recorded_product_failure', 'live_mixed_product_failure', 'live_non_legacy_title', 'live_incomplete_checks'] as const) {
    const db = new DatabaseSync(':memory:')
    seedLegacyFailedRun(
      db,
      variant === 'recorded_product_failure' ? { reason: 'train_checks_failed:Scaffold smoke' } : {},
    )
    let opened = false
    const res = await stepTrain(db, repo, {
      root: `/repos/${repo}`,
      policy: basePolicy,
      get: async () => ({
        number: 1674,
        state: 'closed',
        merged: false,
        title:
          variant === 'live_non_legacy_title'
            ? 'fix(train): repair main via #1673 [train 259]'
            : 'train(259): repair main via #1673',
        head: { sha: legacyTrainHead, ref: 'train/259' },
        base: { ref: 'main' },
      }),
      git: {
        exclusive: async <T>(fn: () => Promise<T>) => fn(),
        tip: () => baseSha,
        assembleTrain: () => recoveryTrainHead,
        pushNewBranch: () => {},
        deleteRemoteBranch: () => true,
      },
      writer: {
        gitEnv: async () => ({}),
        createPull: async () => {
          opened = true
          return { number: 1675, html_url: 'https://github.com/acme/widget/pull/1675' }
        },
        closePull: async () => {},
        mergePull: async () => ({ merged: false, sha: '' }),
      },
      readOverview: async () => ({
        branch: 'main',
        main: { sha: baseSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
        truncated: false,
        pulls: [riderPr],
      }),
      readAuthority: async () => verifiedAuthority,
      readHeadChecks: async () => ({
        sha: legacyTrainHead,
        state: 'failed',
        count: 2,
        incomplete: variant === 'live_incomplete_checks',
        passed: [],
        problems:
          variant === 'live_mixed_product_failure'
            ? [
                { kind: 'check_run', name: 'conventional', result: 'failure', url: '', id: 1 },
                { kind: 'check_run', name: 'Unit Tests (Linux) 4/8', result: 'failure', url: '', id: 2 },
              ]
            : [{ kind: 'check_run', name: 'conventional', result: 'failure', url: '', id: 1 }],
      }),
    })
    assert.equal(res.action, 'idle', `variant=${variant} must stay blocked`)
    if (res.action === 'idle') assert.match(res.reason, /^train_combination_already_failed:/)
    assert.equal(opened, false, `variant=${variant} must never open a recovery PR`)
  }

  // Case 4: Aborted recovery + >200 subsequent train_runs MUST NOT evict the 1-time recovery guard.
  {
    const db = new DatabaseSync(':memory:')
    seedLegacyFailedRun(db)
    let openAttempts = 0
    const deps = {
      root: `/repos/${repo}`,
      policy: basePolicy,
      get: async () => ({
        number: 1674,
        state: 'closed',
        merged: false,
        title: 'train(259): repair main via #1673',
        head: { sha: legacyTrainHead, ref: 'train/259' },
        base: { ref: 'main' },
      }),
      git: {
        exclusive: async <T>(fn: () => Promise<T>) => fn(),
        tip: () => baseSha,
        assembleTrain: () => recoveryTrainHead,
        pushNewBranch: () => {},
        deleteRemoteBranch: () => true,
      },
      writer: {
        gitEnv: async () => ({}),
        createPull: async () => {
          openAttempts++
          throw Error('simulated transient createPull abort')
        },
        closePull: async () => {},
        mergePull: async () => ({ merged: false, sha: '' }),
      },
      readOverview: async () => ({
        branch: 'main',
        main: { sha: baseSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
        truncated: false,
        pulls: [riderPr],
      }),
      readAuthority: async () => verifiedAuthority,
      readHeadChecks: async () => ({
        sha: legacyTrainHead,
        state: 'failed',
        count: 1,
        incomplete: false,
        passed: [],
        problems: [{ kind: 'check_run', name: 'conventional', result: 'failure', url: '', id: 1 }],
      }),
    }
    const aborted = await stepTrain(db, repo, deps)
    assert.equal(aborted.action, 'aborted_train')
    assert.equal(openAttempts, 1)
    // Insert 205 unrelated aborted rows so a LIMIT 200 window would have evicted row id=2.
    const ins = db.prepare('INSERT INTO train_runs (repo, state, payload, updated_at) VALUES (?, ?, ?, ?)')
    for (let i = 0; i < 205; i++) {
      ins.run(repo, 'aborted', JSON.stringify({ id: 10 + i, repo, baseSha: '0'.repeat(40), riders: [], state: 'aborted' }), Date.now())
    }
    const secondTry = await stepTrain(db, repo, deps)
    assert.equal(secondTry.action, 'idle')
    if (secondTry.action === 'idle') assert.match(secondTry.reason, /^train_combination_already_failed:/)
    assert.equal(openAttempts, 1)
  }

  // Case 5: Offline/API error during verifyLegacyWriterMetadataRecovery fails closed without burning 1-time budget,
  // then recovers cleanly once online; cancelled sibling checks allow recovery while timed_out blocks fail-closed.
  {
    const db = new DatabaseSync(':memory:')
    seedLegacyFailedRun(db)
    let online = false
    let siblingResult: 'cancelled' | 'timed_out' = 'timed_out'
    let opened = 0
    const deps = {
      root: `/repos/${repo}`,
      policy: basePolicy,
      get: async () => {
        if (!online) throw Error('network offline')
        return {
          number: 1674,
          state: 'closed',
          merged: false,
          title: 'train(259): repair main via #1673',
          head: { sha: legacyTrainHead, ref: 'train/259' },
          base: { ref: 'main' },
        }
      },
      git: {
        exclusive: async <T>(fn: () => Promise<T>) => fn(),
        tip: () => baseSha,
        assembleTrain: () => recoveryTrainHead,
        pushNewBranch: () => {},
        deleteRemoteBranch: () => true,
      },
      writer: {
        gitEnv: async () => ({}),
        createPull: async () => {
          opened++
          return { number: 1675, html_url: 'https://github.com/acme/widget/pull/1675' }
        },
        closePull: async () => {},
        mergePull: async () => ({ merged: false, sha: '' }),
      },
      readOverview: async () => ({
        branch: 'main',
        main: { sha: baseSha, state: 'failed', problems: [{ name: 'Scaffold smoke', result: 'failure' }] },
        truncated: false,
        pulls: [riderPr],
      }),
      readAuthority: async () => verifiedAuthority,
      readHeadChecks: async () => ({
        sha: legacyTrainHead,
        state: 'failed',
        count: 2,
        incomplete: false,
        passed: [],
        problems: [
          { kind: 'check_run', name: 'conventional', result: 'failure', url: '', id: 1 },
          { kind: 'check_run', name: 'Unit Tests (Linux) 4/8', result: siblingResult, url: '', id: 2 },
        ],
      }),
    }
    // Offline -> idle, zero recovery row written
    const offRes = await stepTrain(db, repo, deps)
    assert.equal(offRes.action, 'idle')
    assert.equal(opened, 0)
    // Online but timed_out sibling -> blocked fail-closed
    online = true
    const timedOutRes = await stepTrain(db, repo, deps)
    assert.equal(timedOutRes.action, 'idle')
    assert.equal(opened, 0)
    // Online with cancelled sibling (closed PR) -> recovers cleanly ONCE
    siblingResult = 'cancelled'
    const okRes = await stepTrain(db, repo, deps)
    assert.equal(okRes.action, 'staged_train')
    assert.equal(opened, 1)
  }

  // Case 6: localGhTrainWriter wire payload sends commit_title ONLY on squash merges, never on merge/rebase.
  {
    const { localGhTrainWriter } = await import('../trainWriter.ts')
    const sentPayloads: Record<string, unknown>[] = []
    const ghWriter = localGhTrainWriter(repo, {
      expectedAccount: 'writer-bot',
      runGh: async (args, input) => {
        if (args[1] === 'user') return { stdout: JSON.stringify({ login: 'writer-bot' }), stderr: '' }
        if (args[1] === `repos/${repo}`) {
          return {
            stdout: JSON.stringify({
              full_name: repo,
              permissions: { push: true },
              allow_squash_merge: true,
              allow_merge_commit: true,
              allow_rebase_merge: true,
            }),
            stderr: '',
          }
        }
        sentPayloads.push(JSON.parse(input ?? '{}'))
        return { stdout: JSON.stringify({ merged: true, sha: 'b'.repeat(40) }), stderr: '' }
      },
    })
    await ghWriter.mergePull(1675, recoveryTrainHead, 'squash', 'fix(train): repair main via #1673 [train 260] (#1675)')
    await ghWriter.mergePull(1675, recoveryTrainHead, 'merge', 'fix(train): repair main via #1673 [train 260] (#1675)')
    await ghWriter.mergePull(1675, recoveryTrainHead, 'rebase', 'fix(train): repair main via #1673 [train 260] (#1675)')
    assert.equal(sentPayloads[0]?.commit_title, 'fix(train): repair main via #1673 [train 260] (#1675)')
    assert.equal('commit_title' in (sentPayloads[1] ?? {}), false)
    assert.equal('commit_title' in (sentPayloads[2] ?? {}), false)
  }
})

test('per-lane pause scoping separates writer/implementation/verification/readOnly, suppresses unchanged completed/blocked PRs and issue revisions, isolates stale slots, keeps pending parallel work running, and resumes immediately on recovery', async () => {
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { pullEvidenceSnapshot } = await import('../inspection.ts')

  const repo = 'acme/widget'
  const redSha = 'b35829b62991a9ea5b0d9acda9e69b65f6616369'
  const greenSha = 'c46930c73002b0fb6c1e0bdeb0f70c76a7727470'
  const blockedPrHead = 'bbd452cd41dec1c23d3749bb66cced984f5042f9'
  const freshPrHead = '1111111111111111111111111111111111111111'

  const slots = [
    { slot: 'macmini-1@u1', roles: ['build', 'macos', 'review'], revoked: false },
    { slot: 'macmini-2@u2', roles: ['build', 'macos', 'review'], revoked: false },
    { slot: 'win-sgkang-1@u3', roles: ['build', 'windows', 'review'], revoked: false },
    { slot: 'win-sgkang-2@u4', roles: ['build', 'windows', 'review'], revoked: false },
  ]

  const baseDirectObj = {
    continuousLanding: true,
    lastLandedHead: redSha,
    slots,
    candidates: [
      {
        id: 'cand-blocked-900',
        number: 900,
        revision: 'rev-900-v1',
        source: '0'.repeat(40),
        base: redSha,
        core: false,
        state: 'blocked',
        blockReason: 'defect_blocked:linux',
      },
    ],
    batches: [],
    staleChecks: [],
    metrics: {
      throughput: { submitted: 0, stagedBatches: 0, landedBatches: 0, landedCandidates: 0, landedRepairs: 0, avgBatchSize: 0, bisectedBatches: 0, isolatedCandidates: 0 },
      blockedCandidates: 1,
      bottleneck: null,
    },
  }
  const baseDirect = baseDirectObj as never

  const issues = [
    {
      number: 900,
      title: 'Previously blocked issue unchanged revision',
      url: 'https://github.com/acme/widget/issues/900',
      revision: 'rev-900-v1',
      group: 'Todo',
      workflow: 'ready',
      stage: 'Todo',
      labels: ['bakery:ready'],
      assign: null,
      owners: [],
      children: 0,
      scope: { paths: ['src/blocked.ts'], devices: [], dependsOn: [] },
    },
    {
      number: 901,
      title: 'Ready scoped feature',
      url: 'https://github.com/acme/widget/issues/901',
      revision: 'rev-901-v1',
      group: 'Todo',
      workflow: 'ready',
      stage: 'Todo',
      labels: ['bakery:ready'],
      assign: null,
      owners: [],
      children: 0,
      scope: { paths: ['src/feature.ts'], devices: [], dependsOn: [] },
    },
    {
      number: 902,
      title: 'Unscoped triage issue',
      url: 'https://github.com/acme/widget/issues/902',
      revision: 'rev-902-v1',
      group: 'Todo',
      workflow: 'unplanned',
      stage: 'Todo',
      labels: [],
      assign: null,
      owners: [],
      children: 0,
      scope: null,
    },
  ] as never

  const blockedPr = {
    number: 1578,
    title: 'fix: markdown parser',
    url: 'https://github.com/acme/widget/pull/1578',
    draft: true,
    author: 'dev-a',
    source: 'fix/markdown',
    target: 'main',
    head: blockedPrHead,
    base: redSha,
    mergeable: 'MERGEABLE',
    review: 'REVIEW_REQUIRED',
    labels: [],
    issues: [],
    files: ['src/md.ts'],
    ci: 'FAILURE',
    failedChecks: ['Scaffold smoke'],
    overlaps: [],
    waitingHours: 2,
    dependsOn: [],
    nextAction: 'Fix CI',
  }
  const freshPr = {
    ...blockedPr,
    number: 1649,
    title: 'feat: fresh uninspected PR',
    url: 'https://github.com/acme/widget/pull/1649',
    draft: false,
    source: 'feat/fresh',
    head: freshPrHead,
    files: ['src/fresh.ts'],
    failedChecks: ['CI gate'],
  }

  // Historical blocked inspection whose 15-min lease `expires` is hours in the past (still same head/base/evidence).
  const oldExpiredBlockedInspection = {
    number: 1578,
    head: blockedPrHead,
    base: redSha,
    target: 'main',
    owner: 'macmini-3',
    expires: Date.now() - 3_600_000,
    outcome: 'blocked' as const,
    evidence: 'Already inspected and blocked on same head/base.',
    evidenceSnapshot: pullEvidenceSnapshot({ draft: true, mergeable: 'MERGEABLE', failedChecks: ['Scaffold smoke'] }),
  }

  // Active stale lease on win-sgkang-1 ONLY — must NOT freeze healthy sibling win-sgkang-2 or macmini-1..2!
  const staleSlotReservation = {
    number: 999,
    owner: 'win-sgkang-1@u3',
    revision: 'rev-999',
    fence: 'fence-stale',
    expires: Date.now() - 60_000,
    scope: { paths: ['src/other.ts'], devices: [], dependsOn: [] },
  } as never

  // 1. Failing main + active train/260: writer/implementation/verification held, readOnly independently allowed;
  //    blocked PR #1578 (even after 15-min expires) is NOT re-recommended, and healthy sibling slots stay active.
  const redBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: redSha, state: 'failed', count: 10, problems: [{ kind: 'check_run', name: 'Scaffold smoke', result: 'failure', url: '', id: 1 }] },
      truncated: false,
      pulls: [blockedPr, freshPr] as never,
    },
    issues,
    [staleSlotReservation],
    4,
    [oldExpiredBlockedInspection],
    null,
    [],
    baseDirect,
    {
      activeTrain: {
        id: 2,
        trainNumber: 260,
        repo,
        baseSha: redSha,
        targetBranch: 'main',
        trainBranch: 'train/260',
        trainHead: 'a'.repeat(40),
        trainPullNumber: 1675,
        trainPullUrl: 'https://github.com/acme/widget/pull/1675',
        repair: true,
        riders: [],
        state: 'checking',
        createdAt: Date.now() - 5000,
        updatedAt: Date.now(),
      },
    },
  )
  const satRed = redBoard.recovery.saturation
  assert.equal(satRed.shouldDispatch, false)
  assert.equal(satRed.shouldDispatchWrite, false)
  assert.equal(satRed.shouldDispatchVerify, false)
  assert.equal(satRed.shouldDispatchReadOnly, true)
  assert.equal(satRed.suppressedUnchangedPullInspections, 1)
  assert.equal(satRed.suppressedUnchangedBlockedIssues, 1)
  assert.equal(satRed.laneScopes.writer.allowed, false)
  assert.equal(satRed.laneScopes.writer.status, 'active_train')
  assert.match(satRed.laneScopes.writer.reason, /active_official_train_checking:train\/260/)
  assert.equal(satRed.laneScopes.implementation.allowed, false)
  assert.equal(satRed.laneScopes.implementation.mode, 'paused')
  assert.equal(satRed.laneScopes.implementation.reason, 'main_ci_blocked_normal_writes_held')
  assert.equal(satRed.laneScopes.verification.allowed, false)
  assert.equal(satRed.laneScopes.readOnly.allowed, true)
  assert.equal(satRed.laneScopes.readOnly.reason, 'non_mutating_read_only_allowed_during_main_hold')
  assert.equal(satRed.laneScopes.readOnly.suppressedUnchangedCount, 2)
  // Healthy siblings (macmini-1, macmini-2, win-sgkang-2) remain idle and receive readOnlyDispatchPlan while stale win-sgkang-1 is isolated.
  assert.equal(satRed.staleSlots, 1)
  assert.equal(satRed.idleSlots, 3)
  assert.equal(satRed.reason, 'main_ci_blocked_read_only_allowed', 'one stale slot must NOT mask read-only dispatch reason on healthy siblings')
  assert.equal(redBoard.recovery.nextPermittedActions.some((a) => a.action === 'edit_pull'), false, 'bakery_next must agree with bakery_swarm and suppress mutating edit_pull during failing main')
  assert.ok(satRed.readOnlyDispatchPlan && satRed.readOnlyDispatchPlan.length === 2)
  assert.ok(satRed.readOnlyDispatchPlan.every((d) => d.slot !== 'win-sgkang-1'))
  assert.ok(satRed.readOnlyDispatchPlan.some((d) => d.action === 'inspect_pull' && d.ref === 'PR #1649'))
  assert.ok(satRed.readOnlyDispatchPlan.some((d) => d.action === 'triage' && d.ref === '#902'))
  assert.equal(satRed.readOnlyDispatchPlan.some((d) => d.ref === 'PR #1578'), false, 'unchanged blocked PR #1578 must NOT be re-dispatched')

  const redSwarm = frame(redBoard, 4)
  assert.equal(redSwarm.briefs.some((b) => b.kind === 'inspect_pull' && b.number === 1578), false)
  assert.equal(redSwarm.briefs.some((b) => b.kind === 'edit_pull'), false, 'normal mutating edit_pull must NOT emit during failed main')
  assert.equal(redSwarm.briefs.some((b) => b.kind === 'candidate'), false, 'normal mutating candidate must NOT emit during failed main')
  assert.equal(redSwarm.briefs.some((b) => b.kind === 'inspect_pull' && b.number === 1649), true)
  assert.equal(redSwarm.briefs.some((b) => b.kind === 'triage' && b.number === 902), true)
  assert.ok(redBoard.held.some((h) => h.number === 900 && h.reason === 'candidate_blocked_same_revision'))

  // 1b. Tight capacity (limit=1) with blocked #900 preceding healthy #901 MUST NOT starve #901!
  const tightLimitBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: greenSha, state: 'passed', count: 10, problems: [] }, truncated: false, pulls: [] as never },
    issues,
    [],
    1,
    [],
    null,
    [],
    baseDirect,
  )
  assert.deepEqual(tightLimitBoard.ready.map((r) => r.number), [901], 'blocked #900 must be filtered before plan() so #901 is not starved at limit=1')
  assert.ok(tightLimitBoard.held.some((h) => h.number === 900 && h.reason === 'candidate_blocked_same_revision'))

  // 1c. Evidence snapshot catches CI pass (PENDING->SUCCESS), review change, UNKNOWN->CONFLICTING, and aligns claim_pull write gate!
  {
    const { inspections: createInspections, pullEvidenceMatches } = await import('../inspection.ts')
    const snapPending = pullEvidenceSnapshot({ draft: false, mergeable: 'UNKNOWN', ci: 'PENDING', review: 'REVIEW_REQUIRED', failedChecks: [] })
    const snapPassed = pullEvidenceSnapshot({ draft: false, mergeable: 'MERGEABLE', ci: 'SUCCESS', review: 'REVIEW_REQUIRED', failedChecks: [] })
    const snapConflicting = pullEvidenceSnapshot({ draft: false, mergeable: 'CONFLICTING', ci: 'PENDING', review: 'REVIEW_REQUIRED', failedChecks: [] })
    const snapChangesReq = pullEvidenceSnapshot({ draft: false, mergeable: 'UNKNOWN', ci: 'PENDING', review: 'CHANGES_REQUESTED', failedChecks: [] })
    assert.equal(pullEvidenceMatches(snapPending, snapPassed), false, 'PENDING->SUCCESS must invalidate cached inspection')
    assert.equal(pullEvidenceMatches(snapPending, snapConflicting), false, 'UNKNOWN->CONFLICTING must invalidate cached inspection')
    assert.equal(pullEvidenceMatches(snapPending, snapChangesReq), false, 'REVIEW_REQUIRED->CHANGES_REQUESTED must invalidate cached inspection')

    const inspDb = new DatabaseSync(':memory:')
    const ledger = createInspections(inspDb, repo)
    const rev = { number: 1578, head: blockedPrHead, base: redSha, target: 'main' }
    const firstClaim = ledger.claim({ ...rev, owner: 'reviewer-a', requestId: 'req-e1' }, rev)
    ledger.finish({ number: 1578, fence: firstClaim.fence, stopped: true, outcome: 'inspected', evidence: 'Pending CI check', evidenceSnapshot: snapPending }, rev)
    // Same unchanged evidence rejects duplicate claim immediately (even without waiting for lease expiry)
    assert.throws(
      () => ledger.claim({ ...rev, owner: 'reviewer-b', requestId: 'req-e2' }, rev, { liveEvidence: snapPending }),
      /already inspected/,
    )
    // Changed evidence (CI turned SUCCESS) allows immediate re-claim within the 15-min lease window!
    const freshClaim = ledger.claim({ ...rev, owner: 'reviewer-b', requestId: 'req-e3' }, rev, { liveEvidence: snapPassed })
    assert.ok(freshClaim.fence)
  }

  // 2. Evidence change on PR #1578 (e.g. draft -> ready or failedChecks changed on same SHA) re-opens inspect_pull.
  const changedEvidenceBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: redSha, state: 'failed', count: 10, problems: [{ kind: 'check_run', name: 'Scaffold smoke', result: 'failure', url: '', id: 1 }] },
      truncated: false,
      pulls: [{ ...blockedPr, draft: false }] as never,
    },
    issues,
    [],
    4,
    [oldExpiredBlockedInspection],
    null,
    [],
    baseDirect,
  )
  assert.equal(changedEvidenceBoard.recovery.saturation.suppressedUnchangedPullInspections, 0)
  assert.ok(
    changedEvidenceBoard.recovery.saturation.readOnlyDispatchPlan?.some(
      (d) => d.action === 'inspect_pull' && d.ref === 'PR #1578',
    ),
  )

  // 3. Main pending with concurrency hold on writer: writer held (`held_concurrency`), implementation + verification STAY ALLOWED in parallel!
  const pendingDirect = {
    ...baseDirectObj,
    pushQueue: { safeToAdvance: false, reason: 'target_ci_concurrency_queue', workflows: [] },
    batches: [
      {
        id: 'batch-spec-1',
        head: 'd'.repeat(40),
        parent: redSha,
        state: 'checking',
        issues: [905],
        authors: ['macmini-1'],
        missing: ['windows'],
        checks: [],
      },
    ],
  } as never
  const pendingBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: {
        sha: redSha,
        state: 'pending',
        count: 5,
        problems: [],
      },
      truncated: false,
      pulls: [] as never,
    },
    issues,
    [staleSlotReservation],
    4,
    [],
    null,
    [],
    pendingDirect,
  )
  const satPending = pendingBoard.recovery.saturation
  assert.equal(satPending.shouldDispatch, true)
  assert.equal(satPending.shouldDispatchWrite, true)
  assert.equal(satPending.shouldDispatchVerify, true)
  assert.equal(satPending.laneScopes.writer.allowed, false)
  assert.equal(satPending.laneScopes.writer.status, 'held_concurrency')
  assert.equal(satPending.laneScopes.writer.reason, 'target_ci_concurrency_queue')
  assert.equal(satPending.laneScopes.implementation.allowed, true)
  assert.equal(satPending.laneScopes.implementation.mode, 'normal')
  assert.equal(satPending.laneScopes.implementation.reason, 'main_ci_pending_parallel_builds_allowed')
  assert.equal(satPending.laneScopes.verification.allowed, true)
  assert.equal(satPending.laneScopes.verification.reason, 'main_ci_pending_speculative_verification_allowed')
  assert.ok(satPending.dispatchPlan?.some((d) => d.lane === 'verification' && d.slot === 'win-sgkang-2' && d.gate === 'windows'))
  assert.ok(satPending.dispatchPlan?.some((d) => d.lane === 'implementation' && d.ref === '#901'))
  assert.equal(satPending.dispatchPlan?.some((d) => d.ref === '#900'), false, 'blocked issue #900 unchanged revision stays suppressed')

  // 4. Main recovers to passed on new SHA greenSha + issue #900 revision bumped -> writer, implementation, and updated #900 immediately resume!
  const recoveredIssues = (issues as { number: number; revision: string }[]).map((it) =>
    it.number === 900 ? { ...it, revision: 'rev-900-v2' } : it,
  ) as never
  const greenBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: greenSha, state: 'passed', count: 10, problems: [] },
      truncated: false,
      pulls: [] as never,
    },
    recoveredIssues,
    [],
    4,
    [],
    null,
    [],
    baseDirect,
  )
  const satGreen = greenBoard.recovery.saturation
  assert.equal(satGreen.shouldDispatch, true)
  assert.equal(satGreen.shouldDispatchWrite, true)
  assert.equal(satGreen.laneScopes.writer.allowed, true)
  assert.equal(satGreen.laneScopes.writer.status, 'allowed')
  assert.equal(satGreen.laneScopes.writer.reason, 'ready_to_land')
  assert.equal(satGreen.laneScopes.implementation.allowed, true)
  assert.equal(satGreen.laneScopes.implementation.mode, 'normal')
  assert.equal(satGreen.suppressedUnchangedBlockedIssues, 0)
  assert.ok(satGreen.dispatchPlan?.some((d) => d.ref === '#900'), 'issue #900 resumes once revision changes')
  assert.ok(satGreen.dispatchPlan?.some((d) => d.ref === '#901'))
})

test('conditional skipped required main checks pass ONLY when parent push workflow succeeded, connectionAvailability separates live-idle pool locks & revoked standalone 403s, and self-healing continuity covers main_failed wakes, bounded repair rework, stale old-SHA repair isolation, and unspawned-workflow repair landing', async () => {
  const { mainChecks, mainPushQueue } = await import('../delivery.ts')
  const { recordObservedBoardContext } = await import('../fleet.ts')
  const { readWakeEvents } = await import('../telemetry.ts')
  const { candidates: createCandidates } = await import('../candidates.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')

  const repo = 'acme/widget'
  const sha = '49158325d4e8b857ff339891cb3f7008ed1f35a1'
  const oldSha = 'b35829b62991a9ea5b0d9acda9e69b65f6616369'

  // 1. Legitimate planner-skipped required check inside a SUCCEEDED push workflow passes (not missing!),
  //    while a skipped check in a FAILED/CANCELLED workflow or an absent check run FAILS CLOSED.
  const makeCheckApi = (opts: {
    macosWorkflowConclusion: 'success' | 'failure' | 'cancelled'
    includeSkippedRuns: boolean
  }) => {
    return async (path: string) => {
      if (path.includes('/check-runs')) {
        const check_runs: Record<string, unknown>[] = [
          { id: 1, name: 'CI gate', status: 'completed', conclusion: 'success', html_url: '', check_suite: { id: 1001 }, app: { slug: 'github-actions' } },
          { id: 2, name: 'Plan Platform (Linux)', status: 'completed', conclusion: 'success', html_url: '', check_suite: { id: 1002 }, app: { slug: 'github-actions' } },
        ]
        if (opts.includeSkippedRuns) {
          check_runs.push(
            { id: 3, name: 'Platform Host Suite', status: 'completed', conclusion: 'skipped', html_url: '', details_url: 'https://github.com/acme/widget/actions/runs/5002/job/3', check_suite: { id: 1002 }, app: { slug: 'github-actions' } },
            { id: 4, name: 'Engine Conformance Suite', status: 'completed', conclusion: 'skipped', html_url: '', details_url: 'https://github.com/acme/widget/actions/runs/5002/job/4', check_suite: { id: 1002 }, app: { slug: 'github-actions' } },
          )
        }
        return { total_count: check_runs.length, check_runs }
      }
      if (path.includes('/status')) return { total_count: 0, statuses: [] }
      if (path.includes('/actions/runs')) {
        return {
          total_count: 2,
          workflow_runs: [
            { id: 5001, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'success', check_suite_id: 1001, html_url: '' },
            { id: 5002, path: '.github/workflows/platform.yml', event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: opts.macosWorkflowConclusion, check_suite_id: 1002, html_url: '' },
          ],
        }
      }
      throw Error('unexpected api ' + path)
    }
  }

  const legitSkipped = await mainChecks(makeCheckApi({ macosWorkflowConclusion: 'success', includeSkippedRuns: true }), `/repos/${repo}`, sha, repo, 'main', {
    requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/platform.yml'],
    requiredMainChecks: ['CI gate', 'Platform Host Suite', 'Engine Conformance Suite'],
  })
  assert.equal(legitSkipped.state, 'passed', 'legitimately planner-skipped checks inside a succeeded push workflow must pass')
  assert.equal(legitSkipped.missingRequiredChecks, undefined)
  assert.deepEqual(legitSkipped.legitimatelySkippedRequiredChecks, ['Platform Host Suite', 'Engine Conformance Suite'])

  const absentRuns = await mainChecks(makeCheckApi({ macosWorkflowConclusion: 'success', includeSkippedRuns: false }), `/repos/${repo}`, sha, repo, 'main', {
    requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/platform.yml'],
    requiredMainChecks: ['CI gate', 'Platform Host Suite', 'Engine Conformance Suite'],
  })
  assert.equal(absentRuns.state, 'unknown', 'absent required check runs must still fail closed as unknown')
  assert.deepEqual(absentRuns.missingRequiredChecks, ['Platform Host Suite', 'Engine Conformance Suite'])

  const cancelledWorkflow = await mainChecks(makeCheckApi({ macosWorkflowConclusion: 'cancelled', includeSkippedRuns: true }), `/repos/${repo}`, sha, repo, 'main', {
    requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/platform.yml'],
    requiredMainChecks: ['CI gate', 'Platform Host Suite', 'Engine Conformance Suite'],
  })
  assert.equal(cancelledWorkflow.state, 'cancelled', 'skipped checks inside a cancelled workflow must NEVER pass')
  assert.deepEqual(cancelledWorkflow.missingRequiredChecks, ['Platform Host Suite', 'Engine Conformance Suite'])

  // 2. main_failed wake event emitted when main transitions to failed or new failing SHA.
  const db = new DatabaseSync(':memory:')
  recordObservedBoardContext(db, repo, { branch: 'main', mainSha: oldSha, mainState: 'passed', now: 1000 })
  recordObservedBoardContext(db, repo, { branch: 'main', mainSha: sha, mainState: 'failed', now: 2000 })
  const { events } = readWakeEvents(db, repo)
  assert.ok(events.some((e) => e.kind === 'main_failed' && e.detail.sha === sha.slice(0, 12)))

  // 3. Direct repair candidate blocked on a defect auto-reworks on live failing tip (bounded), never on old tip or non-defect.
  const { reservations: createReservations } = await import('../queue.ts')
  const jobs = createReservations(db, repo)
  const repairIssueRows = [
    {
      number: 700,
      title: 'Repair main',
      url: 'https://github.com/acme/widget/issues/700',
      revision: 'rev-700',
      group: 'Todo',
      workflow: 'ready',
      stage: 'Todo',
      labels: ['bakery:ready', 'bakery:repair'],
      assign: null,
      owners: [],
      children: 0,
      scope: { paths: ['src/a.ts'], devices: [], dependsOn: [] },
    },
  ] as never
  const repairClaim = jobs.claim(repairIssueRows, 700, 'macmini-1@u1', 'req-rep-700', 'rev-700', {
    paths: ['src/a.ts'],
    devices: [],
    dependsOn: [],
  })
  const queue = createCandidates(db, repo, { gates: ['review'] })
  const repairHead = '9'.repeat(40)
  const candId = queue.submit(repairClaim, repairHead, sha, { repair: true, repairBase: sha })
  queue.blockCandidate(candId, 'defect_blocked:review')
  assert.equal(queue.requeueBlocked(2, Date.now(), oldSha).length, 0, 'repair for different tip must NOT auto-rework')
  const reworked = queue.requeueBlocked(2, Date.now(), sha)
  assert.equal(reworked.length, 1, 'live-tip defect-blocked direct repair must auto-rework once')
  assert.equal(reworked[0]?.number, 700)

  // 4. Connection availability separates live-idle local pool locks and revoked standalone 403s from healthy official pool slots,
  //    AND stale repair reservation on oldSha does NOT block fresh repair framing on new failing sha, AND primaryBlocker carries repairContractTemplate.
  const localLocks = new Map([
    ['macmini-3@u3', { slot: 'macmini-3@u3', pid: 4242, acquiredAt: Date.now() - 10_000, poolFile: 'macmini-pool.json' }],
  ])
  const staleOldRepairReservation = {
    number: 600,
    owner: 'macmini-2@u2',
    revision: 'rev-600',
    fence: 'f-old',
    expires: Date.now() - 60_000,
    repairBase: oldSha,
    scope: { paths: ['src/old.ts'], devices: [], dependsOn: [] },
  } as never
  const connBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: {
        sha,
        state: 'failed',
        count: 4,
        problems: [{ kind: 'check_run', name: 'CI gate', result: 'failure', url: 'https://example.com/1', id: 1 }],
        legitimatelySkippedRequiredChecks: ['Platform Host Suite'],
      },
      truncated: false,
      pulls: [] as never,
    },
    [],
    [staleOldRepairReservation],
    4,
    [],
    null,
    [],
    {
      continuousLanding: true,
      slots: [
        { slot: 'macmini-1@old-revoked', roles: ['build', 'review'], revoked: true },
        { slot: 'macmini-1@u1', roles: ['build', 'review'], revoked: false },
        { slot: 'macmini-3@u3', roles: ['build', 'review'], revoked: false },
        { slot: 'win-sgkang-4@u4', roles: ['build', 'windows'], revoked: false },
      ],
      candidates: [],
      batches: [],
      staleChecks: [],
      metrics: {
        throughput: { submitted: 0, stagedBatches: 0, landedBatches: 0, landedCandidates: 0, landedRepairs: 0, avgBatchSize: 0, bisectedBatches: 0, isolatedCandidates: 0 },
        blockedCandidates: 0,
        bottleneck: null,
      },
    } as never,
    { localPoolLocks: localLocks },
  )
  assert.deepEqual(connBoard.recovery.main.legitimatelySkippedRequiredChecks, ['Platform Host Suite'])
  assert.equal(connBoard.recovery.main.primaryBlocker?.effectiveRepairMode, 'direct')
  assert.equal(connBoard.recovery.main.primaryBlocker?.repairContractTemplate?.failingSha, sha)
  assert.equal(connBoard.recovery.diagnostics.connectionAvailability.revokedStandaloneCoexisting.length, 1)
  assert.equal(connBoard.recovery.diagnostics.connectionAvailability.revokedStandaloneCoexisting[0]?.slot, 'macmini-1')
  assert.equal(connBoard.recovery.diagnostics.connectionAvailability.lockHeldByLiveIdleProcess.length, 1)
  assert.equal(connBoard.recovery.diagnostics.connectionAvailability.lockHeldByLiveIdleProcess[0]?.slot, 'macmini-3')
  assert.equal(connBoard.recovery.diagnostics.connectionAvailability.remoteSlotsLocalLockUnobservable, 2)
  const inspectMainBrief = frame(connBoard, 4).briefs.find((b) => b.kind === 'inspect_main')
  assert.ok(inspectMainBrief && inspectMainBrief.kind === 'inspect_main')
  assert.equal(inspectMainBrief.repairContractTemplate?.failingSha, sha)

  // 5. mainPushQueue allows direct repair (allowFailedTip=true) past unspawned workflow once another workflow on tipSha completed failing.
  const repairQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) return []
      if (path.includes('/contents/.github/workflows/')) {
        return { content: Buffer.from('name: CI\nconcurrency:\n  group: ci-${{ github.sha }}\n').toString('base64') }
      }
      if (path.includes('/actions/runs')) {
        return {
          total_count: 1,
          workflow_runs: [
            { id: 7001, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'failure', html_url: '' },
          ],
        }
      }
      throw Error('unexpected ' + path)
    },
    `/repos/${repo}`,
    sha,
    repo,
    'main',
    [],
    {
      requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/broken-trigger.yml'],
      allowFailedTip: true,
    },
  )
  assert.equal(repairQueue.safeToAdvance, true, 'direct repair must not permanently deadlock on workflow_run_not_spawned when broken tip already failed')

  // 6. Atomic queue.claim() scopes repair exclusion strictly to repairBase:
  //    a dead repair reservation for oldSha MUST NOT block claiming repair for newSha,
  //    while a second competing worker claiming for the same newSha IS atomically rejected!
  {
    const claimDb = new DatabaseSync(':memory:')
    const claimJobs = createReservations(claimDb, repo)
    const rowsOldNew = [
      {
        number: 801,
        title: 'Old repair',
        url: 'https://github.com/acme/widget/issues/801',
        revision: 'rev-801',
        group: 'Todo',
        workflow: 'ready',
        stage: 'Todo',
        labels: ['bakery:ready', 'bakery:repair'],
        assign: null,
        owners: [],
        children: 0,
        scope: { paths: ['src/old.ts'], devices: [], dependsOn: [] },
      },
      {
        number: 802,
        title: 'New repair',
        url: 'https://github.com/acme/widget/issues/802',
        revision: 'rev-802',
        group: 'Todo',
        workflow: 'ready',
        stage: 'Todo',
        labels: ['bakery:ready', 'bakery:repair'],
        assign: null,
        owners: [],
        children: 0,
        scope: { paths: ['src/new.ts'], devices: [], dependsOn: [] },
      },
      {
        number: 803,
        title: 'Competing repair on newSha',
        url: 'https://github.com/acme/widget/issues/803',
        revision: 'rev-803',
        group: 'Todo',
        workflow: 'ready',
        stage: 'Todo',
        labels: ['bakery:ready', 'bakery:repair'],
        assign: null,
        owners: [],
        children: 0,
        scope: { paths: ['src/other.ts'], devices: [], dependsOn: [] },
      },
    ] as never
    claimJobs.claim(rowsOldNew, 801, 'macmini-1@u1', 'req-801', 'rev-801', { paths: ['src/old.ts'], devices: [], dependsOn: [] }, undefined, { repairBase: oldSha })
    // New repair on newSha MUST succeed atomically despite active/dead reservation on oldSha.
    const c802 = claimJobs.claim(rowsOldNew, 802, 'macmini-2@u2', 'req-802', 'rev-802', { paths: ['src/new.ts'], devices: [], dependsOn: [] }, undefined, { repairBase: sha })
    assert.equal(c802.number, 802)
    // Competing worker trying to claim a second repair on the SAME newSha MUST be atomically rejected.
    assert.throws(
      () =>
        claimJobs.claim(rowsOldNew, 803, 'macmini-3@u3', 'req-803', 'rev-803', { paths: ['src/other.ts'], devices: [], dependsOn: [] }, undefined, { repairBase: sha }),
      /Repair reservation already active/,
    )
  }

  // 7. partitionRequiredMainChecks rejects third-party apps, cross-suite spoofs, pathless runs, and superseded older success runs.
  {
    const { partitionRequiredMainChecks } = await import('../delivery.ts')
    const baseWf = [
      // Latest run for platform.yml FAILED (id=6002), older run SUCCEEDED (id=6001) -> older run MUST NOT satisfy skipped!
      { id: 6001, check_suite_id: 2001, path: '.github/workflows/platform.yml', event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'success' },
      { id: 6002, check_suite_id: 2002, path: '.github/workflows/platform.yml', event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'failure' },
      // Pathless run MUST NOT satisfy skipped.
      { id: 6003, check_suite_id: 2003, path: '', event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'success' },
      // Genuine succeeded push workflow run (id=6004, suite=2004).
      { id: 6004, check_suite_id: 2004, path: '.github/workflows/ok.yml', event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'success' },
    ]
    const out = partitionRequiredMainChecks({
      repo,
      branch: 'main',
      sha,
      requiredChecks: ['CheckSuperseded', 'CheckPathless', 'CheckThirdParty', 'CheckCrossSuiteSpoof', 'CheckValidSkip'],
      passed: [],
      problems: [],
      skippedChecks: [
        { name: 'CheckSuperseded', app: 'github-actions', checkSuiteId: 2001, url: `https://github.com/${repo}/actions/runs/6001/job/1` },
        { name: 'CheckPathless', app: 'github-actions', checkSuiteId: 2003, url: `https://github.com/${repo}/actions/runs/6003/job/2` },
        { name: 'CheckThirdParty', app: 'third-party-app', checkSuiteId: 2004, detailsUrl: `https://github.com/${repo}/actions/runs/6004/job/3` },
        { name: 'CheckCrossSuiteSpoof', app: 'github-actions', checkSuiteId: 9999, detailsUrl: `https://github.com/${repo}/actions/runs/6004/job/4` },
        { name: 'CheckValidSkip', app: 'github-actions', checkSuiteId: 2004, url: `https://github.com/${repo}/actions/runs/6004/job/5` },
      ],
      workflowRuns: baseWf,
    })
    assert.deepEqual(out.legitimatelySkippedRequiredChecks, ['CheckValidSkip'])
    assert.deepEqual(out.missingRequiredChecks, [
      'CheckSuperseded',
      'CheckPathless',
      'CheckThirdParty',
      'CheckCrossSuiteSpoof',
    ])
  }
})

test('50 PR/h official train pipelining: real git exact-tree promotion, disjoint approval carry-over, O(log N) bisect isolation, separated rolling60m telemetry, and deterministic load proof', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { landingGit } = await import('../landing.ts')
  const { reservations } = await import('../queue.ts')
  const { activeTrainRuns, listLandedTrainRiders, stepTrain } = await import('../trainWriter.ts')
  const { isDisjointLandedTrainChain, recordPullVerdict, readEffectiveTrainAuthority } = await import(
    '../pullAuthority.ts'
  )
  const { recordEvent, summarizeTelemetry } = await import('../telemetry.ts')
  const { evaluate50PrsPerHourEnvelope, simulateOfficialTrainThroughput } = await import('../trainSim.ts')

  const repo = 'acme/widget'
  const root = `/repos/${repo}`
  const tmp = mkdtempSync(join(tmpdir(), 'bakery-train-50ph-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const bare = join(tmp, 'remote.git')
  const work = join(tmp, 'work')
  const mirror = join(tmp, 'mirror.git')
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  const runGit = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()

  runGit(tmp, ['init', '--bare', '--initial-branch=main', bare])
  runGit(tmp, ['init', '--bare', mirror])
  runGit(tmp, ['clone', bare, work])
  writeFileSync(join(work, 'README.md'), 'init\n')
  runGit(work, ['add', 'README.md'])
  runGit(work, ['commit', '-m', 'chore: init'])
  runGit(work, ['push', '-u', 'origin', 'main'])
  const m0 = runGit(work, ['rev-parse', 'HEAD'])

  function makePrCommit(branch: string, file: string, content: string, baseRef = 'main'): string {
    runGit(work, ['checkout', '-B', branch, baseRef])
    writeFileSync(join(work, file), content)
    runGit(work, ['add', file])
    runGit(work, ['commit', '-m', `feat: ${branch}`])
    const sha = runGit(work, ['rev-parse', 'HEAD'])
    runGit(work, ['push', 'origin', `${sha}:refs/heads/${branch}`])
    return sha
  }

  const h101 = makePrCommit('pr-101', 'a.ts', 'export const a = 1\n')
  const h102 = makePrCommit('pr-102', 'b.ts', 'export const b = 2\n')
  const h103 = makePrCommit('pr-103', 'c.ts', 'export const c = 3\n')
  const h104 = makePrCommit('pr-104', 'd.ts', 'export const d = 4\n')
  const h105Overlap = makePrCommit('pr-105', 'a.ts', 'export const a = 105\n')

  const fleetConfig = {
    repo,
    remote: bare,
    target: 'main',
    directory: mirror,
    gates: ['review'],
    workers: {
      'air-macbook-1': ['review'],
      'win-sgkang-1': ['review'],
    },
  } as never
  const realGit = landingGit(fleetConfig)

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = [
    { slot: 'macmini-1@u0', device: 'macmini', roles: ['build'], revoked: false },
    { slot: 'air-macbook-1@u1', device: 'air-macbook', roles: ['review'], revoked: false },
    { slot: 'win-sgkang-1@u2', device: 'win-sgkang', roles: ['review'], revoked: false },
  ]
  const testJobs = reservations(db, repo)
  const recordImplementerProvenance = (issueNum: number, file: string) => {
    const row = {
      number: issueNum,
      title: `feat: issue ${issueNum}`,
      url: `https://github.com/${repo}/issues/${issueNum}`,
      revision: `rev-${issueNum}`,
      group: 'Todo',
      workflow: 'ready',
      stage: 'Todo',
      labels: ['bakery:ready'],
      assign: null,
      owners: [],
      children: 0,
      scope: { paths: [file], devices: [], dependsOn: [] },
    }
    const c = testJobs.claim(
      [row as never],
      issueNum,
      'macmini-1@u0',
      `77777777-7777-4777-8777-777777770${issueNum}`,
      `rev-${issueNum}`,
      row.scope,
    )
    testJobs.finish(issueNum, c.fence, true)
  }
  const policy = {
    repo,
    trainPolicy: true,
    trainExecution: true,
    trainApprovalMode: 'independent_subagent' as const,
    trainReviewerSlots: ['air-macbook-1', 'win-sgkang-1'],
    trainMergeMethod: 'squash' as const,
    trainMaxSize: 2,
    trainPipelineDepth: 2,
    trainContinuousLanding: true,
    trainBisectOnFailure: true,
    requiredPrChecks: ['CI gate'],
  }

  let currentMainSha = m0
  let currentMainState: 'passed' | 'pending' | 'failed' = 'passed'
  const committedAt = new Date(Date.now() - 120_000).toISOString()
  const makePull = (num: number, head: string, file: string, baseSha: string) => ({
    number: num,
    title: `feat: pr ${num}`,
    url: `https://github.com/${repo}/pull/${num}`,
    author: 'alice',
    draft: false,
    head,
    headAt: committedAt,
    headPushedAt: committedAt,
    base: baseSha,
    target: 'main',
    source: `pr-${num}`,
    labels: [] as string[],
    files: [file],
    issues: [num],
    review: 'REVIEW_REQUIRED',
    mergeable: 'MERGEABLE',
    train: { fast: 'passed', scope: 'fast', previousFailure: false },
  })

  const livePullsMap = new Map<number, ReturnType<typeof makePull>>([
    [101, makePull(101, h101, 'a.ts', m0)],
    [102, makePull(102, h102, 'b.ts', m0)],
    [103, makePull(103, h103, 'c.ts', m0)],
    [104, makePull(104, h104, 'd.ts', m0)],
    [105, makePull(105, h105Overlap, 'a.ts', m0)],
  ])

  for (const pr of livePullsMap.values()) {
    recordImplementerProvenance(pr.number, pr.files[0])
    recordPullVerdict({
      db,
      repo,
      authenticatedSlot: slots[1],
      allSlots: slots,
      policy,
      main: { branch: 'main', sha: m0, state: 'passed' },
      pr: pr as never,
      args: {
        requestId: `55555555-5555-4555-8555-555555550${pr.number}`,
        number: pr.number,
        kind: 'approve',
        verdict: 'pass',
        head: pr.head,
        base: m0,
        target: 'main',
        summary: `Verified exact PR #${pr.number} diff and unit tests cleanly with zero regressions.`,
        verifiedFiles: pr.files,
        checksObserved: ['CI gate'],
        stopped: true,
      },
    })
  }

  let nextPrNum = 500
  const openTrainPrs = new Map<
    number,
    {
      number: number
      title: string
      head: string
      branch: string
      base: string
      state: 'open' | 'closed'
      merged: boolean
      merge_commit_sha?: string
      mergeable: boolean
    }
  >()
  const headCheckState = new Map<string, 'pending' | 'passed' | 'failed'>()

  const fakeGet = async (path: string) => {
    const mPr = path.match(/\/pulls\/(\d+)$/)
    if (mPr) {
      const n = Number(mPr[1])
      const tp = openTrainPrs.get(n)
      if (!tp) return null
      return {
        number: tp.number,
        title: tp.title,
        state: tp.state,
        merged: tp.merged,
        merge_commit_sha: tp.merge_commit_sha ?? '',
        mergeable: tp.mergeable,
        head: { sha: tp.head, ref: tp.branch },
        base: { ref: tp.base },
      }
    }
    if (path.includes('/timeline')) return []
    return {}
  }

  const fakeWriter = {
    async gitEnv() {
      return {}
    },
    async createPull({ title, head, base }: { title: string; body: string; head: string; base: string }) {
      const number = ++nextPrNum
      const headSha = runGit(bare, ['rev-parse', `refs/heads/${head}`])
      openTrainPrs.set(number, {
        number,
        title,
        head: headSha,
        branch: head,
        base,
        state: 'open',
        merged: false,
        mergeable: true,
      })
      headCheckState.set(headSha, 'pending')
      return { number, html_url: `https://github.com/${repo}/pull/${number}` }
    },
    async closePull(number: number) {
      const tp = openTrainPrs.get(number)
      if (tp) tp.state = 'closed'
    },
    async mergePull(number: number, sha: string, mergeMethod: 'merge' | 'squash' | 'rebase', commitTitle?: string) {
      const tp = openTrainPrs.get(number)
      if (!tp || tp.state !== 'open' || tp.head !== sha) return { merged: false, sha: '' }
      // Real git squash merge onto bare remote `main`!
      runGit(work, ['fetch', 'origin', 'main', tp.branch])
      runGit(work, ['checkout', '-B', 'main', 'origin/main'])
      if (mergeMethod === 'squash') {
        runGit(work, ['merge', '--squash', sha])
        runGit(work, ['commit', '-m', commitTitle || tp.title])
      } else {
        runGit(work, ['merge', '--no-ff', sha, '-m', tp.title])
      }
      const mergeSha = runGit(work, ['rev-parse', 'HEAD'])
      runGit(work, ['push', 'origin', 'main'])
      tp.state = 'closed'
      tp.merged = true
      tp.merge_commit_sha = mergeSha
      currentMainSha = mergeSha
      currentMainState = 'pending'
      // Simulate GitHub updating open PRs' live `baseRef.target.oid` to new `main`.
      for (const p of livePullsMap.values()) p.base = mergeSha
      return { merged: true, sha: mergeSha }
    },
  }

  const runTrainStep = () =>
    stepTrain(db, repo, {
      get: fakeGet,
      root,
      policy,
      git: realGit,
      writer: fakeWriter,
      readOverview: async () => ({
        branch: 'main',
        main: { sha: currentMainSha, state: currentMainState, problems: [] },
        truncated: false,
        pulls: [...livePullsMap.values()] as never,
      }),
      readHeadChecks: async (headSha) => {
        const st = headCheckState.get(headSha) ?? 'pending'
        if (st === 'passed') {
          return { sha: headSha, state: 'passed', count: 1, passed: ['CI gate'], problems: [] }
        }
        if (st === 'failed') {
          return {
            sha: headSha,
            state: 'failed',
            count: 1,
            passed: [],
            problems: [{ kind: 'check', name: 'CI gate', result: 'failure', url: '', id: 1 }],
          }
        }
        return {
          sha: headSha,
          state: 'pending',
          count: 1,
          passed: [],
          problems: [{ kind: 'check', name: 'CI gate', result: 'pending', url: '', id: 1 }],
        }
      },
      readAuthority: (pulls) => readEffectiveTrainAuthority(db, fakeGet, root, repo, pulls, policy, slots),
    })

  // Tick 1: stages Train 1 (#101, #102) on M0.
  const t1 = await runTrainStep()
  assert.equal(t1.action, 'staged_train')
  assert.deepEqual(
    t1.run.riders.map((r) => r.number),
    [101, 102],
  )
  assert.deepEqual(t1.run.touchedFiles, ['a.ts', 'b.ts'])
  assert.equal(Boolean(t1.run.speculative), false)

  // Tick 2: while Train 1 CI is pending, stages speculative Train 2 (#103, #104) stacked on Train 1,
  // automatically excluding overlapping #105 (touches `a.ts`).
  const t2 = await runTrainStep()
  assert.equal(t2.action, 'staged_train')
  assert.equal(t2.run.speculative, true)
  assert.equal(t2.run.parentTrainId, t1.run.id)
  assert.deepEqual(
    t2.run.riders.map((r) => r.number),
    [103, 104],
  )
  assert.equal(activeTrainRuns(db, repo).length, 2)

  // Both Train 1 and speculative Train 2 finish CI in parallel!
  headCheckState.set(t1.run.trainHead, 'passed')
  headCheckState.set(t2.run.trainHead, 'passed')

  // Tick 3: Train 1 squash-merges onto M0 -> M1 (`currentMainState = 'pending'`).
  const t3 = await runTrainStep()
  assert.equal(t3.action, 'landed_train')
  const m1 = t3.mergeSha
  assert.notEqual(m1, m0)
  // Real git exact-tree check proves `tree(merge(M1, T2)) === tree(T2)`!
  assert.equal(realGit.verifyMergeTreeMatches(m1, t2.run.trainHead), true)
  // Disjoint files (`c.ts`, `d.ts`) carry across M0 -> M1, while overlapping `a.ts` (#105) does NOT!
  assert.equal(isDisjointLandedTrainChain(db, repo, m0, m1, ['c.ts']), true)
  assert.equal(isDisjointLandedTrainChain(db, repo, m0, m1, ['a.ts']), false)

  // Tick 4: EVEN WHILE main CI on M1 is still `pending`, Train 2 promotes via real exact-tree check
  // + carried independent_subagent approvals and lands IMMEDIATELY onto M1 -> M2 with ZERO re-CI!
  const t4 = await runTrainStep()
  assert.equal(t4.action, 'landed_train')
  assert.deepEqual(
    t4.run.riders.map((r) => r.number),
    [103, 104],
  )
  const m2 = t4.mergeSha
  assert.notEqual(m2, m1)
  assert.equal(listLandedTrainRiders(db, repo).length, 4)

  // Verify external commit breaks disjoint chain (fail-closed!) and rejection survives base advance.
  const externalCommit = 'f'.repeat(40)
  assert.equal(isDisjointLandedTrainChain(db, repo, m0, externalCommit, ['c.ts']), false)

  // 2. Verify O(log N) binary bisection on a 4-PR failing train + downstream speculative abort:
  //    PR #203 is faulty; #201, #202, #204 (and speculative #205) are clean.
  currentMainState = 'passed'
  const h201 = makePrCommit('pr-201', 'f1.ts', 'export const f1 = 1\n', 'origin/main')
  const h202 = makePrCommit('pr-202', 'f2.ts', 'export const f2 = 2\n', 'origin/main')
  const h203Bad = makePrCommit('pr-203', 'f3.ts', 'export const f3 = "BAD"\n', 'origin/main')
  const h204 = makePrCommit('pr-204', 'f4.ts', 'export const f4 = 4\n', 'origin/main')
  const h205 = makePrCommit('pr-205', 'f5.ts', 'export const f5 = 5\n', 'origin/main')

  livePullsMap.clear()
  for (const [num, head, file] of [
    [201, h201, 'f1.ts'],
    [202, h202, 'f2.ts'],
    [203, h203Bad, 'f3.ts'],
    [204, h204, 'f4.ts'],
    [205, h205, 'f5.ts'],
  ] as const) {
    const pr = makePull(num, head, file, currentMainSha)
    livePullsMap.set(num, pr)
    recordImplementerProvenance(num, file)
    recordPullVerdict({
      db,
      repo,
      authenticatedSlot: slots[2],
      allSlots: slots,
      policy,
      main: { branch: 'main', sha: currentMainSha, state: 'passed' },
      pr: pr as never,
      args: {
        requestId: `66666666-6666-4666-8666-666666660${num}`,
        number: num,
        kind: 'approve',
        verdict: 'pass',
        head,
        base: currentMainSha,
        target: 'main',
        summary: `Verified exact PR #${num} diff and unit tests cleanly with zero regressions.`,
        verifiedFiles: [file],
        checksObserved: ['CI gate'],
        stopped: true,
      },
    })
  }
  policy.trainMaxSize = 4
  policy.trainPipelineDepth = 2

  // Stage front 4-rider train [#201, #202, #203, #204], then speculative [#205] behind it.
  const bStage1 = await runTrainStep()
  assert.equal(bStage1.action, 'staged_train')
  assert.deepEqual(
    bStage1.run.riders.map((r) => r.number),
    [201, 202, 203, 204],
  )
  const bStage2 = await runTrainStep()
  assert.equal(bStage2.action, 'staged_train')
  assert.equal(bStage2.run.speculative, true)
  assert.deepEqual(
    bStage2.run.riders.map((r) => r.number),
    [205],
  )

  // Front train fails because #203 is faulty -> speculative #205 is aborted and front bisects!
  headCheckState.set(bStage1.run.trainHead, 'failed')
  const bFail = await runTrainStep()
  assert.equal(bFail.action, 'failed_train')
  assert.equal(bFail.bisected, true)
  assert.equal(activeTrainRuns(db, repo).length, 0)

  // Drive bisection loop to completion and record every staged rider set to verify strict O(log N) isolation:
  // 1) After [201, 202] lands (advancing main), the pending right bisect half [203, 204] MUST survive
  //    across the disjoint main advance and run strictly by itself — NEVER dragging waiting #205 into it!
  // 2) No speculative train (#205) may stack behind an active bisect half.
  const stagedBisectBatches: number[][] = []
  const landedBisectNumbers = new Set<number>()
  for (let iter = 0; iter < 30; iter++) {
    for (const active of activeTrainRuns(db, repo)) {
      const hasBad = active.riders.some((r) => r.number === 203)
      headCheckState.set(active.trainHead, hasBad ? 'failed' : 'passed')
    }
    const res = await runTrainStep()
    if (res.action === 'staged_train') {
      stagedBisectBatches.push(res.run.riders.map((r) => r.number))
    } else if (res.action === 'landed_train') {
      for (const r of res.run.riders) landedBisectNumbers.add(r.number)
    } else if (res.action === 'idle') {
      break
    }
  }
  assert.deepEqual(stagedBisectBatches[0], [201, 202], 'first bisect half must be [201, 202]')
  assert.deepEqual(
    stagedBisectBatches[1],
    [203, 204],
    'second bisect half [203, 204] must survive clean left-half landing without dragging waiting #205 in',
  )
  assert.equal(
    stagedBisectBatches.some((b) => b.includes(203) && b.includes(205)),
    false,
    'waiting clean PR #205 must never be pulled into faulty #203 bisect half',
  )
  assert.deepEqual([...landedBisectNumbers].sort((a, b) => a - b), [201, 202, 204, 205])
  assert.equal(landedBisectNumbers.has(203), false, 'faulty PR #203 MUST NEVER land')

  // 2b. Blocker 1 regression: stacking speculative Train 3 on squash-promoted Train 2 when PR #303 (branched
  //     off M1) REVERTS a file edited by Train 1 MUST preserve #303's revert (never silently drop via stale M0 base!).
  currentMainState = 'passed'
  runGit(work, ['checkout', '-B', 'main', 'origin/main'])
  writeFileSync(join(work, 'shared.ts'), 'v0\n')
  runGit(work, ['add', 'shared.ts'])
  runGit(work, ['commit', '-m', 'chore: add shared v0'])
  runGit(work, ['push', 'origin', 'main'])
  const mBase300 = runGit(work, ['rev-parse', 'HEAD'])
  currentMainSha = mBase300

  const h301 = makePrCommit('pr-301', 'shared.ts', 'v1\n', 'origin/main')
  const h302 = makePrCommit('pr-302', 'other.ts', 'other-v1\n', 'origin/main')
  livePullsMap.clear()
  policy.trainMaxSize = 1
  policy.trainPipelineDepth = 3
  for (const [num, head, file] of [
    [301, h301, 'shared.ts'],
    [302, h302, 'other.ts'],
  ] as const) {
    const pr = makePull(num, head, file, mBase300)
    livePullsMap.set(num, pr)
    recordImplementerProvenance(num, file)
    recordPullVerdict({
      db,
      repo,
      authenticatedSlot: slots[1],
      allSlots: slots,
      policy,
      main: { branch: 'main', sha: mBase300, state: 'passed' },
      pr: pr as never,
      args: {
        requestId: `88888888-8888-4888-8888-888888880${num}`,
        number: num,
        kind: 'approve',
        verdict: 'pass',
        head,
        base: mBase300,
        target: 'main',
        summary: `Verified exact PR #${num} diff and unit tests cleanly with zero regressions.`,
        verifiedFiles: [file],
        checksObserved: ['CI gate'],
        stopped: true,
      },
    })
  }
  const s301 = await runTrainStep()
  assert.equal(s301.action, 'staged_train')
  const s302 = await runTrainStep()
  assert.equal(s302.action, 'staged_train')
  assert.equal(s302.run.speculative, true)
  // Train 1 passes and squash-merges -> M1 (shared.ts = "v1\n"); Train 2 stays pending!
  headCheckState.set(s301.run.trainHead, 'passed')
  const land301 = await runTrainStep()
  assert.equal(land301.action, 'landed_train')
  const mAfter301 = land301.mergeSha
  assert.equal(runGit(bare, ['show', `${mAfter301}:shared.ts`]), 'v1')

  // Now new PR #303 branches off M1 (mAfter301) and REVERTS shared.ts back to "v0\n"!
  runGit(work, ['fetch', 'origin', 'main'])
  const h303Revert = makePrCommit('pr-303', 'shared.ts', 'v0\n', mAfter301)
  const pr303 = makePull(303, h303Revert, 'shared.ts', mAfter301)
  livePullsMap.set(303, pr303)
  recordImplementerProvenance(303, 'shared.ts')
  recordPullVerdict({
    db,
    repo,
    authenticatedSlot: slots[2],
    allSlots: slots,
    policy,
    main: { branch: 'main', sha: mAfter301, state: 'pending' },
    pr: pr303 as never,
    args: {
      requestId: '88888888-8888-4888-8888-888888880303',
      number: 303,
      kind: 'approve',
      verdict: 'pass',
      head: h303Revert,
      base: mAfter301,
      target: 'main',
      summary: 'Verified exact PR #303 revert of shared.ts back to v0 with unit tests passing.',
      verifiedFiles: ['shared.ts'],
      checksObserved: ['CI gate'],
      stopped: true,
    },
  })
  // Next tick promotes Train 2 onto M1 (still waiting CI) and stages speculative Train 3 (#303)
  // anchored on M1 via anchorSpeculativeBase(M1, T2)!
  const s303 = await runTrainStep()
  assert.equal(s303.action, 'staged_train')
  assert.deepEqual(
    s303.run.riders.map((r) => r.number),
    [303],
  )
  assert.equal(runGit(bare, ['show', `${s303.run.trainHead}:shared.ts`]), 'v0', 'Train 3 must preserve #303 revert')

  // Train 2 and Train 3 both pass CI and squash-merge in sequence -> M3 MUST have shared.ts === "v0"!
  headCheckState.set(s302.run.trainHead, 'passed')
  headCheckState.set(s303.run.trainHead, 'passed')
  const land302 = await runTrainStep()
  assert.equal(land302.action, 'landed_train')
  const land303 = await runTrainStep()
  assert.equal(land303.action, 'landed_train')
  assert.equal(
    runGit(bare, ['show', `${land303.mergeSha}:shared.ts`]),
    'v0',
    'Landed main after Train 3 MUST preserve #303 revert of Train 1 file (zero silent data loss)',
  )
  assert.equal(
    runGit(bare, ['show', `${land303.mergeSha}:other.ts`]),
    'other-v1',
    'Landed main after Train 3 MUST also preserve Train 2 file',
  )

  // 2c. Blocker 2 regression: a failing downstream speculative train while upstream is still pending MUST
  //     NOT cause an infinite PR-spam / CI-burn loop; clean siblings behind it re-stage cleanly instead!
  currentMainState = 'passed'
  const mBase400 = currentMainSha
  const h401 = makePrCommit('pr-401', 'p401.ts', '1\n', 'origin/main')
  const h402FailDown = makePrCommit('pr-402', 'p402.ts', '2\n', 'origin/main')
  const h403Clean = makePrCommit('pr-403', 'p403.ts', '3\n', 'origin/main')
  livePullsMap.clear()
  policy.trainMaxSize = 1
  policy.trainPipelineDepth = 3
  for (const [num, head, file] of [
    [401, h401, 'p401.ts'],
    [402, h402FailDown, 'p402.ts'],
    [403, h403Clean, 'p403.ts'],
  ] as const) {
    const pr = makePull(num, head, file, mBase400)
    livePullsMap.set(num, pr)
    recordImplementerProvenance(num, file)
    recordPullVerdict({
      db,
      repo,
      authenticatedSlot: slots[1],
      allSlots: slots,
      policy,
      main: { branch: 'main', sha: mBase400, state: 'passed' },
      pr: pr as never,
      args: {
        requestId: `99999999-9999-4999-8999-999999990${num}`,
        number: num,
        kind: 'approve',
        verdict: 'pass',
        head,
        base: mBase400,
        target: 'main',
        summary: `Verified exact PR #${num} diff and unit tests cleanly with zero regressions.`,
        verifiedFiles: [file],
        checksObserved: ['CI gate'],
        stopped: true,
      },
    })
  }
  const st401 = await runTrainStep()
  assert.equal(st401.action, 'staged_train')
  const st402 = await runTrainStep()
  assert.equal(st402.action, 'staged_train')
  const st403 = await runTrainStep()
  assert.equal(st403.action, 'staged_train')
  // Downstream #402 fails while front #401 is still pending!
  headCheckState.set(st402.run.trainHead, 'failed')
  // Next tick aborts #402 (deferred while #401 frontHead is pending) and #403, and re-stages ONLY clean #403!
  const afterDownFail = await runTrainStep()
  assert.equal(afterDownFail.action, 'staged_train')
  assert.deepEqual(
    afterDownFail.run.riders.map((r) => r.number),
    [403],
    'clean sibling #403 must bypass failing downstream #402 while front #401 is pending',
  )
  // Another tick while #401 is STILL pending MUST return waiting_train_ci (NEVER re-stage #402)!
  const noSpamTick = await runTrainStep()
  assert.equal(noSpamTick.action, 'waiting_train_ci')
  assert.deepEqual(
    activeTrainRuns(db, repo).flatMap((r) => r.riders.map((x) => x.number)),
    [401, 403],
    'failing downstream #402 must remain deferred while #401 is pending (zero PR-spam loop)',
  )

  // 3. Strictly separated rolling 60m telemetry (NEVER conflate direct landings with real PRs!).
  const telDb = new DatabaseSync(':memory:')
  t.after(() => telDb.close())
  recordEvent(telDb, repo, 'batch_landed', { size: 5, batchId: 'b1', head: '1'.repeat(40) })
  recordEvent(telDb, repo, 'github_pr_merged', { number: 901 })
  recordEvent(telDb, repo, 'train_landed', {
    trainId: 1,
    trainNumber: 261,
    trainPullNumber: 902,
    riderCount: 4,
    stageToLandMs: 120_000,
    approveToLandMs: 180_000,
  })
  recordEvent(telDb, repo, 'train_failed', { trainId: 2, riderCount: 4, bisected: true })
  recordEvent(telDb, repo, 'train_superseded', { trainId: 3, riderCount: 2, reason: 'upstream_train_failed' })

  const metrics = summarizeTelemetry(telDb, repo, { sinceHours: 24 })
  assert.equal(metrics.rolling60m.githubMergedTrainPulls, 1)
  assert.equal(metrics.rolling60m.standaloneGithubMergedPulls, 1)
  assert.equal(metrics.rolling60m.githubMergedPulls, 2)
  assert.equal(metrics.rolling60m.trainRidersDelivered, 4)
  assert.equal(metrics.rolling60m.directLandedCandidates, 5)
  assert.equal(metrics.rolling60m.directLandedBatches, 1)
  assert.equal(metrics.rolling60m.trainFailed, 1)
  assert.equal(metrics.rolling60m.trainBisected, 1)
  assert.equal(metrics.rolling60m.trainSuperseded, 1)
  assert.equal(metrics.rolling60m.target50PrsPerHour.metric, 'githubMergedPulls')
  assert.equal(metrics.rolling60m.target50PrsPerHour.observedGithubMergedPullsPerHour, 2)
  assert.equal(metrics.rolling60m.target50PrsPerHour.gapGithubMergedPulls, 48)
  assert.equal(metrics.rolling60m.target50PrsPerHour.meetsTarget, false)
  assert.equal(metrics.rolling60m.target50PrsPerHour.observedTrainRidersPerHour, 4)
  assert.equal(metrics.rolling60m.target50PrsPerHour.directLandedCandidatesExcluded, 5)
  assert.equal(metrics.rolling60m.target50PrsPerHour.directExcludedFromPrTarget, true)
  assert.equal(metrics.rolling60m.target50PrsPerHour.ridersExcludedFromGithubMergeTarget, true)

  // 4. Deterministic 50 actual GitHub merged PRs/hour simulation proof + exact constraint quantification.
  const envA = evaluate50PrsPerHourEnvelope(20261231)
  const envB = evaluate50PrsPerHourEnvelope(20261231)
  assert.deepEqual(envA, envB, 'simulation must be 100% deterministic for a fixed seed')
  assert.equal(envA.achievable50GithubMergedPrsPerHour, true)
  assert.equal(envA.achievable50TrainRidersPerHour, true)
  for (const s of envA.scenarios) {
    assert.equal(s.totals.faultyPrsMerged, 0, `${s.label} must merge 0 faulty PRs`)
    assert.equal(s.throughputPerHour.directLandedCandidates, 0)
    assert.equal(s.throughputPerHour.directExcludedFromPrTarget, true)
    assert.equal(s.throughputPerHour.ridersExcludedFromGithubMergeTarget, true)
    assert.equal(
      s.meets50GithubMergedPrsPerHour,
      s.throughputPerHour.githubMergedPulls >= 50 && s.totals.faultyPrsMerged === 0,
      `${s.label} meets50GithubMergedPrsPerHour must judge strictly by githubMergedPulls`,
    )
  }
  assert.equal(envA.scenarios[0].meets50GithubMergedPrsPerHour, false, 'serial baseline cannot sustain 50 GitHub merges/h')
  assert.equal(envA.scenarios[1].meets50GithubMergedPrsPerHour, false, 'serial main CI concurrency queue blocks 50 GitHub merges/h')
  // Scenario 3: bundled train (B=6, D=4) delivers >=50 riders/h but MUST report meets50GithubMergedPrsPerHour=false!
  assert.equal(envA.scenarios[2].meets50TrainRidersPerHour, true, 'B=6 D=4 delivers >=50 riders/h')
  assert.equal(envA.scenarios[2].meets50GithubMergedPrsPerHour, false, 'bundled B=6 D=4 produces <50 actual GitHub mergedAt PRs/h')
  assert.ok(envA.scenarios[2].githubMergedGapTo50 > 0)
  // Scenario 4: B=1 D=4 at 6m CI is depth-capped below 50 GitHub merges/h.
  assert.equal(envA.scenarios[3].meets50GithubMergedPrsPerHour, false, 'B=1 D=4 at 6m CI is below 50 GitHub merges/h')
  // Scenario 5: strict-base re-CI collapses B=1 D=8 well below 50 GitHub merges/h.
  assert.equal(envA.scenarios[4].meets50GithubMergedPrsPerHour, false, 'strict-base re-CI blocks 50 GitHub merges/h')
  // Scenario 6 & 7: single-PR pipelined exact-tree trains sustain >=50 actual GitHub mergedAt PRs/h!
  assert.equal(envA.scenarios[5].meets50GithubMergedPrsPerHour, true, 'B=1 D=8 6m CI 2% defect sustains >= 50 actual GitHub merges/h')
  assert.equal(envA.scenarios[6].meets50GithubMergedPrsPerHour, true, 'B=1 D=12 10m CI 1% defect sustains >= 50 actual GitHub merges/h')

  // Verify direct simulator call respects exact separation invariant:
  // B=6 D=4 delivers >=50 riders/h while strictly reporting meets50GithubMergedPrsPerHour=false.
  const bundled = simulateOfficialTrainThroughput({
    seed: 42,
    durationHours: 3,
    warmupHours: 1,
    arrivalsPerHour: 120,
    maxTrainSize: 6,
    pipelineDepth: 4,
    continuousLanding: true,
    bisectOnFailure: true,
    trainCiMeanSec: 360,
    mainCiMeanSec: 360,
    mainCiMode: 'per_sha_parallel',
    strictBaseRequiresReCi: false,
    defectRate: 0.02,
  })
  assert.equal(bundled.totals.faultyPrsMerged, 0)
  assert.equal(bundled.meets50TrainRidersPerHour, true)
  assert.equal(bundled.meets50GithubMergedPrsPerHour, false)
  assert.ok(bundled.throughputPerHour.githubMergedPulls < 50)
})

test('declarative consumer requiredTests enforcement, immediate predecessor-SHA failure isolation with independent review continuity, and readable restacked/train commit titles', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { candidates: makeCandidates } = await import('../candidates.ts')
  const { dashboard, detectFailedPredecessorLanding } = await import('../coordinator.ts')
  const { integrate: runIntegrate, landingGit } = await import('../landing.ts')
  const { recordPullVerdict } = await import('../pullAuthority.ts')
  const { reservations } = await import('../queue.ts')
  const { repoPolicySchema } = await import('../repoPolicy.ts')
  const { formatOfficialTrainTitle } = await import('../trainWriter.ts')

  const repo = 'acme/widget'
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  // 1. Declarative consumerVerificationRules with requiredTests (fail-closed on candidate_report AND pull_verdict).
  const parsedPolicy = repoPolicySchema.parse({
    repo,
    trainPolicy: true,
    trainApprovalMode: 'independent_subagent',
    trainReviewerSlots: ['air-macbook-1'],
    consumerVerificationRules: [
      {
        name: 'core-cli-contract',
        whenPathMatches: '^packages/core/src/.*\\.ts$',
        gates: ['linux', 'review'],
        requiredConsumers: ['cli-core-missing-members'],
        requiredTests: ['packages/cli/test/core-missing-members.test.ts'],
        hint: 'Run packages/cli/test/core-missing-members.test.ts and cite result.',
      },
    ],
  })
  const jobs = reservations(db, repo)
  const queue = makeCandidates(db, repo, {
    gates: ['review', 'linux'],
    consumerRules: parsedPolicy.consumerVerificationRules,
  })
  const ticket1662 = {
    number: 1662,
    title: 'feat(core): adjust contract exports',
    url: `https://github.com/${repo}/issues/1662`,
    revision: 'rev-1662',
    group: 'Todo',
    workflow: 'ready',
    stage: 'Todo',
    labels: ['bakery:ready'],
    assign: null,
    owners: [],
    children: 0,
    scope: { paths: ['packages/core/src/exports.ts'], devices: [], dependsOn: [] },
  }
  const c1662 = jobs.claim(
    [ticket1662 as never],
    1662,
    'macmini-1@u1',
    '11111111-1111-4111-8111-111111111662',
    'rev-1662',
    ticket1662.scope,
  )
  const shaBase = 'a'.repeat(40)
  const shaCand = 'b'.repeat(40)
  const candId = queue.submit(c1662, shaCand, shaBase, {
    files: ['packages/core/src/exports.ts'],
  })
  const batch = queue.stageBatch({
    candidateIds: [candId],
    parent: shaBase,
    head: shaCand,
    commits: { [candId]: shaCand },
    core: false,
  })
  const linuxTake = queue.take('boat-linux-1@u2', '22222222-2222-4222-8222-222222221662', ['linux'])
  assert.ok(linuxTake)
  // Attesting verifiedConsumers WITHOUT citing required test path in evidence MUST fail closed!
  assert.throws(
    () =>
      queue.report(
        'boat-linux-1@u2',
        linuxTake.fence,
        batch.head,
        'pass',
        12,
        'ran pnpm test on core package',
        { verifiedConsumers: ['cli-core-missing-members'] },
      ),
    /Missing required consumer test evidence.*core-missing-members\.test\.ts/,
  )
  // Citing exact consumer test path in evidence + attesting verifiedConsumers succeeds!
  assert.equal(
    queue.report(
      'boat-linux-1@u2',
      linuxTake.fence,
      batch.head,
      'pass',
      13,
      'passed packages/cli/test/core-missing-members.test.ts (8/8) and core suite',
      { verifiedConsumers: ['cli-core-missing-members'] },
    ),
    'pass',
  )

  // PR review pull_verdict also enforces review-scoped consumerVerificationRules fail-closed!
  const slots = [
    { slot: 'macmini-1@u1', device: 'macmini', roles: ['build'], revoked: false },
    { slot: 'air-macbook-1@u2', device: 'air-macbook', roles: ['review'], revoked: false },
  ]
  const committedAt = new Date(Date.now() - 60_000).toISOString()
  const prContract = {
    number: 1662,
    title: 'feat(core): adjust contract exports',
    url: `https://github.com/${repo}/pull/1662`,
    author: 'alice',
    draft: false,
    head: shaCand,
    headAt: committedAt,
    headPushedAt: committedAt,
    base: shaBase,
    target: 'main',
    source: 'feat/1662',
    labels: [] as string[],
    files: ['packages/core/src/exports.ts'],
    issues: [1662],
    review: 'REVIEW_REQUIRED',
    mergeable: 'MERGEABLE',
    train: { fast: 'passed', scope: 'fast', previousFailure: false },
  }
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: slots[1],
        allSlots: slots,
        policy: parsedPolicy,
        main: { branch: 'main', sha: shaBase, state: 'passed' },
        pr: prContract as never,
        args: {
          requestId: '33333333-3333-4333-8333-333333331662',
          number: 1662,
          kind: 'approve',
          verdict: 'pass',
          head: shaCand,
          base: shaBase,
          target: 'main',
          summary: 'Verified core exports refactor and typecheck cleanly across core module.',
          verifiedFiles: ['packages/core/src/exports.ts'],
          checksObserved: ['CI gate'],
          stopped: true,
        },
      }),
    /Missing required consumer verification\(s\)/,
  )
  const prPass = recordPullVerdict({
    db,
    repo,
    authenticatedSlot: slots[1],
    allSlots: slots,
    policy: parsedPolicy,
    main: { branch: 'main', sha: shaBase, state: 'passed' },
    pr: prContract as never,
    args: {
      requestId: '33333333-3333-4333-8333-333333331663',
      number: 1662,
      kind: 'approve',
      verdict: 'pass',
      head: shaCand,
      base: shaBase,
      target: 'main',
      summary: 'Verified core exports and confirmed core-missing-members.test.ts passed cleanly.',
      verifiedFiles: ['packages/core/src/exports.ts'],
      checksObserved: ['CI gate'],
      verifiedConsumers: ['cli-core-missing-members'],
      stopped: true,
    },
  })
  assert.equal(prPass.recorded, true)

  // 2. Predecessor-SHA failure detection: pinpoints ce022120 under pending tip 2069a6ea,
  //    stops walking at a green recovery SHA (zero false alarms), isolates ONLY broken descendant writes/platform gates,
  //    prioritizes repair, and keeps independent review running!
  const predSha = 'c'.repeat(40)
  const tipSha = 'd'.repeat(40)
  const greenRepairSha = 'e'.repeat(40)
  const afterGreenTipSha = 'f'.repeat(40)
  const recordedAudits: { id: string; sha: string; state: string }[] = []
  const detected = await detectFailedPredecessorLanding({
    db,
    repo,
    tipSha,
    candidatesList: [
      { id: 'cand-1662', state: 'landed', landedSha: predSha, landedAt: Date.now() - 120_000, claim: { number: 1662 } },
      { id: 'cand-1669', state: 'landed', landedSha: tipSha, landedAt: Date.now() - 30_000, claim: { number: 1669 } },
    ],
    gitHasAncestor: () => true,
    checkSha: async (s) =>
      s === predSha
        ? { sha: predSha, state: 'failed', problems: [{ name: 'Linux 3/8', result: 'failure' }] }
        : { sha: s, state: 'pending', problems: [] },
    recordOriginalShaFailure: (id, sha, state) => {
      recordedAudits.push({ id, sha, state })
    },
  })
  assert.ok(detected)
  assert.equal(detected.sha, predSha)
  assert.deepEqual(detected.failingChecks, ['Linux 3/8'])
  assert.deepEqual(detected.suspectIssues, [1662])
  assert.deepEqual(detected.affectedDescendants, [tipSha])
  assert.equal(recordedAudits.length, 1)
  assert.equal(recordedAudits[0].sha, predSha)

  // Once a green repair SHA sits between predSha and a newer pending tip, detectFailedPredecessorLanding returns null!
  const afterRecovery = await detectFailedPredecessorLanding({
    db,
    repo,
    tipSha: afterGreenTipSha,
    candidatesList: [
      { id: 'cand-1662', state: 'landed', landedSha: predSha, landedAt: Date.now() - 300_000, claim: { number: 1662 } },
      { id: 'cand-1677', state: 'landed', landedSha: greenRepairSha, landedAt: Date.now() - 60_000, claim: { number: 1677 } },
      { id: 'cand-1678', state: 'landed', landedSha: afterGreenTipSha, landedAt: Date.now() - 10_000, claim: { number: 1678 } },
    ],
    gitHasAncestor: () => true,
    checkSha: async (s) =>
      s === greenRepairSha
        ? { sha: greenRepairSha, state: 'passed', problems: [] }
        : s === predSha
          ? { sha: predSha, state: 'failed', problems: [{ name: 'Linux 3/8', result: 'failure' }] }
          : { sha: s, state: 'pending', problems: [] },
  })
  assert.equal(afterRecovery, null, 'green recovery SHA must stop predecessor walk (zero false alarms)')

  // integrate() holds normal verified batch on predecessor_sha_failed while allowing repair targeting predSha!
  const intDb = new DatabaseSync(':memory:')
  t.after(() => intDb.close())
  const intJobs = reservations(intDb, repo)
  const intQueue = makeCandidates(intDb, repo, { gates: ['review'] })
  const normalTicket = {
    ...ticket1662,
    number: 1680,
    title: 'feat: normal feature',
    revision: 'rev-1680',
    scope: { paths: ['src/normal.ts'], devices: [], dependsOn: [] },
  }
  const cNorm = intJobs.claim(
    [normalTicket as never],
    1680,
    'macmini-1@u1',
    '44444444-4444-4444-8444-444444441680',
    'rev-1680',
    normalTicket.scope,
  )
  const normHead = '1'.repeat(40)
  const normId = intQueue.submit(cNorm, normHead, tipSha)
  const normBatch = intQueue.stageBatch({
    candidateIds: [normId],
    parent: tipSha,
    head: normHead,
    commits: { [normId]: normHead },
    core: false,
  })
  const revTake = intQueue.take('air-macbook-1@u2', '55555555-5555-4555-8555-555555551680', ['review'])
  assert.ok(revTake)
  intQueue.report('air-macbook-1@u2', revTake.fence, normBatch.head, 'pass', 1, 'review ok')

  let advancedCount = 0
  const mockIntGit = {
    tip: () => tipSha,
    tipAsync: async () => tipSha,
    anchorTip: () => {},
    anchorTipIfNewerAsync: async () => {},
    cleanupStaleTmpPacks: () => [],
    fetchCommit: () => {},
    ensureLocalCommit: () => {},
    ensureLocalCommitAsync: async () => {},
    hasAncestor: () => true,
    isAncestor: () => {},
    isAncestorAsync: async () => {},
    inspect: () => {},
    inspectAsync: async () => [],
    stack: () => '2'.repeat(40),
    stage: () => {},
    prune: () => true,
    listCheckRefs: () => [],
    listBranchNumbers: () => [],
    advance: () => {
      advancedCount++
    },
    assembleTrain: () => '2'.repeat(40),
    verifyMergeTreeMatches: () => true,
    anchorSpeculativeBase: (_t: string, h: string) => h,
    pushNewBranch: () => {},
    deleteRemoteBranch: () => true,
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
  }
  const heldResult = await runIntegrate(intQueue, mockIntGit as never, async () => {}, {
    continuousLanding: true,
    targetChecks: async () => ({ sha: tipSha, state: 'pending' }),
    predecessorFailureCheck: async () => detected,
  })
  assert.equal(advancedCount, 0, 'normal batch MUST NOT land onto broken predecessor descendant chain')
  assert.equal(heldResult.next, 'wait')
  assert.equal((heldResult as { reason?: string }).reason, 'predecessor_sha_failed')

  // dashboard() isolates broken descendant chain: holds normal builds & non-review gates, prioritizes repair,
  // AND keeps independent `review` gate + read-only PR reviews runnable!
  const board = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      truncated: false,
      main: { sha: tipSha, state: 'pending', problems: [] },
      pulls: [
        {
          number: 1690,
          title: 'feat: independent PR',
          url: `https://github.com/${repo}/pull/1690`,
          author: 'bob',
          draft: false,
          head: '7'.repeat(40),
          base: tipSha,
          target: 'main',
          source: 'feat/1690',
          labels: [],
          files: ['docs/readme.md'],
          issues: [],
          ci: 'SUCCESS',
          failedChecks: [],
          review: 'REVIEW_REQUIRED',
          mergeable: 'MERGEABLE',
          overlaps: [],
          waitingHours: 1,
          dependsOn: [],
          nextAction: 'Request independent queue approval',
        },
      ],
    } as never,
    [
      {
        ...normalTicket,
        number: 1681,
        title: 'feat: queued normal issue',
        group: 'Open',
        stage: 'Todo',
      } as never,
      {
        ...normalTicket,
        number: 1677,
        title: 'fix: repair cli consumer contract',
        group: 'Open',
        stage: 'Todo',
        labels: ['bakery:ready', 'bakery:repair'],
        scope: {
          paths: ['packages/cli/test/core-missing-members.test.ts'],
          devices: [],
          dependsOn: [],
          repair: { failingSha: predSha, repro: 'pnpm test', verify: 'pnpm test' },
        },
      } as never,
    ],
    [],
    10,
    [],
    null,
    [],
    {
      continuousLanding: true,
      lastLandedHead: tipSha,
      candidates: [],
      batches: [
        {
          id: 'b-normal-review',
          head: '8'.repeat(40),
          parent: tipSha,
          state: 'checking',
          issues: [1680],
          authors: ['macmini-1@u1'],
          missing: ['review', 'linux'],
          checks: [],
          staleToMain: false,
          heldForMainCi: false,
        },
      ],
      checks: [],
      staleChecks: [],
      slots: [
        { slot: 'macmini-1@u1', device: 'macmini', roles: ['build'], revoked: false },
        { slot: 'air-macbook-1@u2', device: 'air-macbook', roles: ['review'], revoked: false },
        { slot: 'boat-linux-1@u3', device: 'boat-linux', roles: ['linux'], revoked: false },
      ],
      metrics: { queuedCandidates: 0, blockedCandidates: 0, gates: {}, bottleneck: '' },
    } as never,
    { predecessorFailure: detected },
  )
  assert.equal(board.recovery.main.primaryBlocker?.kind, 'predecessor_main_ci')
  assert.equal(board.recovery.saturation.laneScopes.isolatedDescendantChain?.failingPredecessorSha, predSha)
  assert.equal(board.recovery.saturation.laneScopes.isolatedDescendantChain?.independentReviewAllowed, true)
  assert.equal(board.recovery.saturation.laneScopes.implementation.mode, 'repair_only')
  assert.equal(board.recovery.saturation.laneScopes.verification.allowed, true, 'independent review gate stays runnable')
  assert.equal(board.recovery.saturation.runnableVerifications, 1, 'ONLY review gate is runnable on broken chain (linux held)')
  assert.equal(board.recovery.saturation.laneScopes.readOnly.allowed, true, 'independent PR review stays runnable')

  // 3. Readable commit titles on main: landingGit.stack preserves actual readable commit message (never "Issue #... from ..."),
  //    and single-rider formatOfficialTrainTitle preserves readable Conventional Commit PR titles!
  const tmp = mkdtempSync(join(tmpdir(), 'bakery-readable-msg-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bare = join(tmp, 'remote.git')
  const work = join(tmp, 'work')
  const mirror = join(tmp, 'mirror.git')
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  const g = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  g(tmp, ['init', '--bare', '--initial-branch=main', bare])
  g(tmp, ['init', '--bare', mirror])
  g(tmp, ['clone', bare, work])
  writeFileSync(join(work, 'README.md'), 'init\n')
  g(work, ['add', 'README.md'])
  g(work, ['commit', '-m', 'chore: init'])
  g(work, ['push', '-u', 'origin', 'main'])
  const baseCommit = g(work, ['rev-parse', 'HEAD'])

  // Advance main with another commit so stack() MUST restack the candidate onto the newer parent!
  writeFileSync(join(work, 'other.txt'), 'other\n')
  g(work, ['add', 'other.txt'])
  g(work, ['commit', '-m', 'chore: advance main'])
  g(work, ['push', 'origin', 'main'])
  const newerParent = g(work, ['rev-parse', 'HEAD'])

  // Create candidate on baseCommit with a real readable Conventional Commit message.
  g(work, ['checkout', '-b', 'cand-1677', baseCommit])
  writeFileSync(join(work, 'fix.ts'), 'export const fixed = true\n')
  g(work, ['add', 'fix.ts'])
  g(work, ['commit', '-m', 'fix(cli): export missing core members'])
  const candCommit = g(work, ['rev-parse', 'HEAD'])
  g(work, ['push', 'origin', `${candCommit}:refs/heads/cand-1677`])

  const realGit = landingGit({ repo, remote: bare, target: 'main', directory: mirror } as never)
  realGit.ensureLocalCommit(newerParent, 'fetch_target')
  const restacked = realGit.stack(
    {
      id: 'c1',
      source: candCommit,
      claim: { number: 1677, owner: 'macmini-1', scope: { paths: ['fix.ts'], devices: [], dependsOn: [] } },
    } as never,
    newerParent,
  )
  const restackedMsg = g(mirror, ['show', '-s', '--format=%B', restacked])
  assert.ok(
    restackedMsg.startsWith('fix(cli): export missing core members'),
    `restacked commit must preserve actual readable subject, got: ${restackedMsg}`,
  )
  assert.ok(!restackedMsg.startsWith('Issue #'), 'restacked commit must NEVER start with "Issue #"')
  assert.ok(restackedMsg.includes('Refs: #1677'), 'restacked commit appends clean Refs trailer when issue ref absent')

  assert.equal(
    formatOfficialTrainTitle(261, 'main', [{ number: 1673, title: 'fix(starter): remove SVG transition' }], false),
    'fix(starter): remove SVG transition (#1673) [train 261]',
  )
  assert.equal(
    formatOfficialTrainTitle(262, 'main', [{ number: 1673, title: 'Remove SVG transition' }], true),
    'fix(train): Remove SVG transition (#1673) [train 262]',
  )
  // Uppercase "Fix:" must NOT bypass strict lowercase Conventional Commits check.
  assert.equal(
    formatOfficialTrainTitle(263, 'main', [{ number: 1673, title: 'Fix: uppercase prefix' }], true),
    'fix(train): Fix: uppercase prefix (#1673) [train 263]',
  )

  // 4. Recheck regression tests for Blockers 1–5:
  // 4a. missingRequiredTestCitations rejects cross-directory basename spoof and accepts Windows backslashes.
  const { missingRequiredTestCitations } = await import('../triage.ts')
  assert.deepEqual(
    missingRequiredTestCitations(
      ['passed other/dir/core-missing-members.test.ts (8/8)'],
      ['packages/cli/test/core-missing-members.test.ts'],
    ),
    ['packages/cli/test/core-missing-members.test.ts'],
    'cross-directory basename spoof must be rejected',
  )
  assert.deepEqual(
    missingRequiredTestCitations(
      ['passed packages\\cli\\test\\core-missing-members.test.ts (8/8)'],
      ['packages/cli/test/core-missing-members.test.ts'],
    ),
    [],
    'Windows backslash path must normalize and match',
  )
  // 4b. recordPullVerdict rejects PR modifying the test file in verifiedFiles without citing it in summary/checksObserved.
  const prTouchingTest = {
    ...prContract,
    number: 1663,
    files: ['packages/core/src/exports.ts', 'packages/cli/test/core-missing-members.test.ts'],
    issues: [1663],
  }
  const c1663 = jobs.claim(
    [{ ...ticket1662, number: 1663, revision: 'rev-1663', scope: { paths: ['packages/core/src/other.ts'], devices: [], dependsOn: [] } } as never],
    1663,
    'macmini-1@u1',
    '11111111-1111-4111-8111-111111111663',
    'rev-1663',
    { paths: ['packages/core/src/other.ts'], devices: [], dependsOn: [] },
  )
  jobs.finish(1663, c1663.fence, true)
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: slots[1],
        allSlots: slots,
        policy: parsedPolicy,
        main: { branch: 'main', sha: shaBase, state: 'passed' },
        pr: prTouchingTest as never,
        args: {
          requestId: '33333333-3333-4333-8333-333333331664',
          number: 1663,
          kind: 'approve',
          verdict: 'pass',
          head: shaCand,
          base: shaBase,
          target: 'main',
          summary: 'Verified core exports refactor and typecheck cleanly across core module.',
          verifiedFiles: ['packages/core/src/exports.ts', 'packages/cli/test/core-missing-members.test.ts'],
          checksObserved: ['CI gate'],
          verifiedConsumers: ['cli-core-missing-members'],
          stopped: true,
        },
      }),
    /Missing required consumer test evidence/,
  )

  // 4c. detectFailedPredecessorLanding fails closed on transient checkSha error (never walks past unreadable SHA or returns null).
  await assert.rejects(
    () =>
      detectFailedPredecessorLanding({
        db,
        repo,
        tipSha: afterGreenTipSha,
        candidatesList: [
          { id: 'cand-1662', state: 'landed', landedSha: predSha, landedAt: Date.now() - 300_000, claim: { number: 1662 } },
          { id: 'cand-1677', state: 'landed', landedSha: greenRepairSha, landedAt: Date.now() - 60_000, claim: { number: 1677 } },
          { id: 'cand-1678', state: 'landed', landedSha: afterGreenTipSha, landedAt: Date.now() - 10_000, claim: { number: 1678 } },
        ],
        gitHasAncestor: () => true,
        checkSha: async (s) => {
          if (s === greenRepairSha) throw Error('GitHub 502 transient')
          return { sha: predSha, state: 'failed', problems: [{ name: 'Linux 3/8', result: 'failure' }] }
        },
      }),
    /GitHub 502 transient/,
  )

  // 4d. integrate() with held normal batch in front stages and lands queued repair (repairBase=tip) on predecessor_sha_failed,
  //     AND Step 5b probes predecessorFailureCheck even when observeTip=false so normal batches are NOT staged!
  const repairTicket = {
    ...normalTicket,
    number: 1677,
    title: 'fix: repair broken cli contract',
    revision: 'rev-1677',
    labels: ['bakery:ready', 'bakery:repair'],
    scope: {
      paths: ['packages/cli/test/core-missing-members.test.ts'],
      devices: [],
      dependsOn: [],
      repair: { failingSha: predSha, repro: 'pnpm test', verify: 'pnpm test' },
    },
  }
  const cRep = intJobs.claim(
    [repairTicket as never],
    1677,
    'macmini-2@u3',
    '66666666-6666-4666-8666-666666661677',
    'rev-1677',
    repairTicket.scope,
    undefined,
    { repairBase: tipSha, delivery: 'direct' },
  )
  // Second competing repair worker on the same tip MUST be rejected atomically!
  assert.throws(
    () =>
      intJobs.claim(
        [{ ...repairTicket, number: 1679, revision: 'rev-1679', scope: { ...repairTicket.scope, paths: ['src/other.ts'] } } as never],
        1679,
        'macmini-3@u4',
        '66666666-6666-4666-8666-666666661679',
        'rev-1679',
        { ...repairTicket.scope, paths: ['src/other.ts'] },
        undefined,
        { repairBase: tipSha, delivery: 'direct' },
      ),
    /Repair reservation already active/,
  )
  const repHead = '3'.repeat(40)
  intQueue.submit(cRep, repHead, tipSha, { core: true, repair: true, repairBase: tipSha })
  // Even with verified normal batch held at front, integrate() MUST stage the queued repair batch!
  const stagedRep = await runIntegrate(intQueue, mockIntGit as never, async () => {}, {
    continuousLanding: true,
    repairMode: 'direct',
    targetChecks: async () => ({ sha: tipSha, state: 'pending' }),
    predecessorFailureCheck: async () => detected,
  })
  assert.equal(stagedRep.next, 'verify')
  assert.ok(intQueue.batches().some((b) => b.repair && b.state === 'checking' && b.repairBase === tipSha))

  // Verify Step 5b probes predecessorFailureCheck when observeTip=false and refuses to stage normal batches.
  const probeDb = new DatabaseSync(':memory:')
  t.after(() => probeDb.close())
  const probeJobs = reservations(probeDb, repo)
  const probeQueue = makeCandidates(probeDb, repo, { gates: ['review'] })
  const cProbe = probeJobs.claim(
    [normalTicket as never],
    1680,
    'macmini-1@u1',
    '77777777-7777-4777-8777-777777771680',
    'rev-1680',
    normalTicket.scope,
  )
  probeQueue.submit(cProbe, '4'.repeat(40), tipSha)
  await runIntegrate(probeQueue, mockIntGit as never, async () => {}, {
    continuousLanding: true,
    observeTip: false,
    targetChecks: async () => ({ sha: tipSha, state: 'pending' }),
    predecessorFailureCheck: async () => detected,
  })
  assert.equal(
    probeQueue.batches().filter((b) => b.state === 'checking' && !b.repair).length,
    0,
    'Step 5b must probe predecessorFailureCheck even when observeTip=false and refuse to stage normal batches',
  )

  // 4e. Repeated recordObservedBoardContext with identical predecessorFailure does NOT emit duplicate main_failed wakes.
  const { recordObservedBoardContext } = await import('../fleet.ts')
  const { readWakeEvents } = await import('../telemetry.ts')
  const wakeDb = new DatabaseSync(':memory:')
  t.after(() => wakeDb.close())
  recordObservedBoardContext(wakeDb, repo, {
    branch: 'main',
    mainSha: tipSha,
    mainState: 'pending',
    predecessorFailure: detected,
    now: 1_000_000,
  })
  const wakesAfter1 = readWakeEvents(wakeDb, repo, { afterId: 0 }).events.filter((e) => e.kind === 'main_failed').length
  recordObservedBoardContext(wakeDb, repo, {
    branch: 'main',
    mainSha: tipSha,
    mainState: 'pending',
    predecessorFailure: detected,
    now: 1_005_000,
  })
  const wakesAfter2 = readWakeEvents(wakeDb, repo, { afterId: 0 }).events.filter((e) => e.kind === 'main_failed').length
  assert.equal(wakesAfter1, 1)
  assert.equal(wakesAfter2, 1, 'repeated identical predecessorFailure must not emit duplicate wake loop events')

  // 4f. An already-landed repair SHA in `pending` state MUST NOT re-trigger predecessor_sha_failed from the
  //     prior broken chain, AND normal continuousLanding MUST wait for the repair SHA's own main CI to pass!
  const pendingRepairSha = '9'.repeat(40)
  const landedRepairPending = await detectFailedPredecessorLanding({
    db,
    repo,
    tipSha: pendingRepairSha,
    candidatesList: [
      { id: 'cand-1662', state: 'landed', landedSha: predSha, landedAt: Date.now() - 300_000, claim: { number: 1662 } },
      { id: 'cand-1669', state: 'landed', landedSha: tipSha, landedAt: Date.now() - 180_000, claim: { number: 1669 } },
      {
        id: 'cand-1677',
        state: 'landed',
        repair: true,
        landedSha: pendingRepairSha,
        landedAt: Date.now() - 10_000,
        claim: { number: 1677 },
      },
    ],
    gitHasAncestor: () => true,
    checkSha: async (s) =>
      s === predSha || s === tipSha
        ? { sha: s, state: 'failed', problems: [{ name: 'Linux 3/8', result: 'failure' }] }
        : { sha: s, state: 'pending', problems: [] },
  })
  assert.equal(
    landedRepairPending,
    null,
    'already-landed pending repair SHA must not re-block on prior failed chain or trigger duplicate repairs',
  )
  // Verify normal continuousLanding holds cleanly on target_ci (pending) when tip is a landed repair batch!
  const repHoldDb = new DatabaseSync(':memory:')
  t.after(() => repHoldDb.close())
  const repHoldJobs = reservations(repHoldDb, repo)
  const repHoldQueue = makeCandidates(repHoldDb, repo, { gates: ['review'] })
  const cLandedRep = repHoldJobs.claim(
    [repairTicket as never],
    1677,
    'macmini-2@u3',
    '88888888-8888-4888-8888-888888881677',
    'rev-1677',
    repairTicket.scope,
    undefined,
    { repairBase: tipSha, delivery: 'direct' },
  )
  const landedRepId = repHoldQueue.submit(cLandedRep, pendingRepairSha, tipSha, {
    core: true,
    repair: true,
    repairBase: tipSha,
  })
  const landedRepBatch = repHoldQueue.stageBatch({
    candidateIds: [landedRepId],
    parent: tipSha,
    head: pendingRepairSha,
    commits: { [landedRepId]: pendingRepairSha },
    core: true,
    repair: true,
    repairBase: tipSha,
  })
  const revRepTake = repHoldQueue.take('air-macbook-1@u2', '88888888-8888-4888-8888-888888881678', ['review'])
  assert.ok(revRepTake)
  repHoldQueue.report('air-macbook-1@u2', revRepTake.fence, landedRepBatch.head, 'pass', 1, 'ok')
  repHoldQueue.beginBatch(landedRepBatch.id, tipSha)
  repHoldQueue.landBatch(landedRepBatch.id, pendingRepairSha)
  assert.equal(repHoldQueue.status().lastLandedHead, undefined, 'landed repair batch must not set ownPendingLanding head')

  const cAfterRep = repHoldJobs.claim(
    [normalTicket as never],
    1680,
    'macmini-1@u1',
    '88888888-8888-4888-8888-888888881680',
    'rev-1680',
    normalTicket.scope,
  )
  const afterRepId = repHoldQueue.submit(cAfterRep, '5'.repeat(40), pendingRepairSha)
  const afterRepBatch = repHoldQueue.stageBatch({
    candidateIds: [afterRepId],
    parent: pendingRepairSha,
    head: '5'.repeat(40),
    commits: { [afterRepId]: '5'.repeat(40) },
    core: false,
  })
  const revAfterTake = repHoldQueue.take('air-macbook-1@u2', '88888888-8888-4888-8888-888888881681', ['review'])
  assert.ok(revAfterTake)
  repHoldQueue.report('air-macbook-1@u2', revAfterTake.fence, afterRepBatch.head, 'pass', 1, 'ok')
  let afterRepAdvanced = 0
  const afterRepRes = await runIntegrate(
    repHoldQueue,
    {
      ...mockIntGit,
      tip: () => pendingRepairSha,
      tipAsync: async () => pendingRepairSha,
      advance: () => {
        afterRepAdvanced++
      },
    } as never,
    async () => {},
    {
      continuousLanding: true,
      targetChecks: async () => ({ sha: pendingRepairSha, state: 'pending' }),
      predecessorFailureCheck: async () => landedRepairPending,
    },
  )
  assert.equal(afterRepAdvanced, 0, 'normal batch must wait for pending landed repair SHA main CI to pass')
  assert.equal(afterRepRes.next, 'wait')
  assert.equal((afterRepRes as { reason?: string }).reason, 'target_ci')

  // 4g. External / PR-merged repair SHA in `pending` state (NOT in local candidates or train_runs) MUST NOT
  //     re-trigger predecessor_sha_failed from the older broken chain!
  const externalPrRepairSha = 'a'.repeat(40)
  let extCheckCalls = 0
  const externalPendingRepair = await detectFailedPredecessorLanding({
    db,
    repo,
    tipSha: externalPrRepairSha,
    candidatesList: [
      { id: 'cand-1662', state: 'landed', landedSha: predSha, landedAt: Date.now() - 300_000, claim: { number: 1662 } },
      { id: 'cand-1669', state: 'landed', landedSha: tipSha, landedAt: Date.now() - 180_000, claim: { number: 1669 } },
    ],
    gitHasAncestor: () => true,
    checkSha: async (s) => {
      extCheckCalls++
      return { sha: s, state: 'failed', problems: [{ name: 'Linux 3/8', result: 'failure' }] }
    },
  })
  assert.equal(
    externalPendingRepair,
    null,
    'pending external/PR-merged repair SHA must not re-block on prior failed chain',
  )
  assert.equal(extCheckCalls, 0, 'external/PR tip must short-circuit without checking stale historical SHAs')

  // 4h. Normal batch N1 landed on top of a GREEN external/PR-merged repair R1 MUST check R1 (batch.parent)
  //     first, stop on green R1, and NEVER skip over R1 to falsely re-blame older failed predSha!
  const normalAfterExtRepairSha = 'b'.repeat(40)
  const batchCheckDb = new DatabaseSync(':memory:')
  t.after(() => batchCheckDb.close())
  batchCheckDb.exec('CREATE TABLE candidate_batches(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id))')
  batchCheckDb
    .prepare('INSERT INTO candidate_batches(repo, id, payload) VALUES(?, ?, ?)')
    .run(
      repo,
      'batch-n1',
      JSON.stringify({
        id: 'batch-n1',
        state: 'landed',
        head: normalAfterExtRepairSha,
        parent: externalPrRepairSha,
        repair: false,
        landedAt: Date.now() - 10_000,
        issues: [1682],
        candidateIds: ['cand-1682'],
      }),
    )
  const checkedOrder: string[] = []
  const normalAfterGreenExternal = await detectFailedPredecessorLanding({
    db: batchCheckDb,
    repo,
    tipSha: normalAfterExtRepairSha,
    candidatesList: [
      { id: 'cand-1662', state: 'landed', landedSha: predSha, landedAt: Date.now() - 300_000, claim: { number: 1662 } },
      {
        id: 'cand-1682',
        state: 'landed',
        landedSha: normalAfterExtRepairSha,
        landedAt: Date.now() - 10_000,
        claim: { number: 1682 },
      },
    ],
    gitHasAncestor: (anc, desc) => {
      const order = [predSha, externalPrRepairSha, normalAfterExtRepairSha]
      const ai = order.indexOf(anc)
      const di = order.indexOf(desc)
      return ai !== -1 && di !== -1 && ai <= di
    },
    checkSha: async (s) => {
      checkedOrder.push(s)
      if (s === externalPrRepairSha) return { sha: s, state: 'passed', problems: [] }
      return { sha: s, state: 'failed', problems: [{ name: 'Linux 3/8', result: 'failure' }] }
    },
  })
  assert.equal(
    normalAfterGreenExternal,
    null,
    'normal batch landed after a green external/PR repair must terminate on green parent R1',
  )
  assert.deepEqual(checkedOrder, [externalPrRepairSha], 'must check immediate parent R1 first and stop immediately')
})

test('landed write-path lock separation: unblocks overlapping ready issues after verified green main ancestry while preserving same-issue dedupe, dependsOn, unverified status, and stale-base guard', async (t) => {
  const {
    buildLandedWriteLockContext,
    verifySubmittedBaseAfterLandedOverlaps,
  } = await import('../coordinator.ts')
  const { candidates: makeCandidates } = await import('../candidates.ts')
  const { readObservedBoardContext, recordObservedBoardContext } = await import('../fleet.ts')
  const { applyLandedWriteLockSeparation, plan: planQueue, reservations } = await import('../queue.ts')

  const repo = 'acme/widget'
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const jobs = reservations(db, repo)
  const queue = makeCandidates(db, repo, { gates: ['review'] })

  // Real bare git history: preSha -> sha1659 (jobs=0 cancelled) -> greenSha (main CI passed) -> pendingSha1676 (pending)
  const tmp = mkdtempSync(join(tmpdir(), 'bakery-landed-lock-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bare = join(tmp, 'remote.git')
  const run = (args: string[], input?: string) =>
    execFileSync('git', args, { cwd: bare, env: gitEnv, input, encoding: 'utf8', stdio: 'pipe' }).trim()
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { env: gitEnv, stdio: 'pipe' })
  const commit = (files: Record<string, string>, parent?: string) => {
    const entries = Object.entries(files)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, content]) => `100644 blob ${run(['hash-object', '-w', '--stdin'], content)}\t${name}`)
      .join('\n')
    const tree = run(['mktree'], entries + '\n')
    return run(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'commit'])
  }
  const preSha = commit({ 'ci.yml': 'v0\n' })
  const sha1659 = commit({ 'ci.yml': 'v1-1659\n' }, preSha)
  const greenSha = commit({ 'ci.yml': 'v1-1659\n', 'other.ts': 'ok\n' }, sha1659)
  const pendingSha1676 = commit({ 'ci.yml': 'v1-1659\n', 'other.ts': 'ok2\n', 'new.ts': '1\n' }, greenSha)
  const rolledBackSha = commit({ 'ci.yml': 'rollback\n' }, preSha)
  const realGitHasAncestor = (anc: string, desc: string) => {
    try {
      execFileSync('git', ['--git-dir', bare, '--no-replace-objects', 'merge-base', '--is-ancestor', anc, desc], {
        stdio: 'ignore',
      })
      return true
    } catch {
      return false
    }
  }

  const makeTicket = (number: number, paths: string[], dependsOn: number[] = [], extra: Record<string, unknown> = {}) => ({
    repo,
    number,
    url: `https://github.com/${repo}/issues/${number}`,
    title: `Issue #${number}`,
    revision: `rev-${number}`,
    stage: 'Todo',
    githubStatus: 'Todo',
    stateReason: null,
    workflow: 'ready' as const,
    assign: null,
    scope: { paths, devices: [], dependsOn },
    group: 'Open' as const,
    labels: ['bakery:ready'],
    priority: 'P1',
    owners: [],
    parent: null,
    children: 0,
    ...extra,
  })

  const t1659 = makeTicket(1659, ['.github/workflows/ci.yml', 'tools/gate.test.ts'])
  const t1676 = makeTicket(1676, ['new.ts'])
  const t1678 = makeTicket(1678, ['.github/workflows/ci.yml', 'tools/gate.ts'])
  const t1685Dep = makeTicket(1685, ['docs/followup.md'], [1659])
  const t1686Compete = makeTicket(1686, ['.github/workflows/ci.yml'])
  const t1687OverlapPending = makeTicket(1687, ['new.ts'])

  // 1. Land #1659 at sha1659 (remains state='landed', NOT verified/closed because original push was jobs=0 cancelled)
  const c1659 = jobs.claim([t1659 as never], 1659, 'mini-1@u1', '11111111-1111-4111-8111-111111111659', 'rev-1659', t1659.scope)
  const id1659 = queue.submit(c1659, sha1659, preSha)
  const b1659 = queue.stageBatch({ candidateIds: [id1659], parent: preSha, head: sha1659, commits: { [id1659]: sha1659 }, core: true })
  const r1659 = queue.take('air-1@u2', '22222222-2222-4222-8222-222222221659', ['review'])
  assert.ok(r1659)
  queue.report('air-1@u2', r1659.fence, b1659.head, 'pass', 1, 'ok')
  queue.beginBatch(b1659.id, preSha)
  queue.landBatch(b1659.id, sha1659)

  // Also land #1676 at pendingSha1676 (its own main CI has NOT yet passed!)
  const c1676 = jobs.claim([t1676 as never], 1676, 'mini-2@u3', '11111111-1111-4111-8111-111111111676', 'rev-1676', t1676.scope)
  const id1676 = queue.submit(c1676, pendingSha1676, greenSha)
  const b1676 = queue.stageBatch({ candidateIds: [id1676], parent: greenSha, head: pendingSha1676, commits: { [id1676]: pendingSha1676 }, core: false })
  const r1676 = queue.take('air-1@u2', '22222222-2222-4222-8222-222222221676', ['review'])
  assert.ok(r1676)
  queue.report('air-1@u2', r1676.fence, b1676.head, 'pass', 1, 'ok')
  queue.beginBatch(b1676.id, greenSha)
  queue.landBatch(b1676.id, pendingSha1676)

  const allRows = [t1659, t1676, t1678, t1685Dep, t1686Compete, t1687OverlapPending] as never[]

  // 2. Before any green main observation (fresh/offline): fail closed — #1678 stays held on scope #1659!
  const noGreenCtx = await buildLandedWriteLockContext({
    db,
    repo,
    branch: 'main',
    liveMainTip: pendingSha1676,
    liveMainState: 'pending',
    claims: jobs.list(),
    gitHasAncestor: realGitHasAncestor,
  })
  assert.equal(noGreenCtx, null, 'missing green main watermark must fail closed')
  const beforePlan = planQueue(allRows, applyLandedWriteLockSeparation(jobs.list(), noGreenCtx), 10)
  assert.equal(beforePlan.held.find((h) => h.number === 1678)?.reason, 'scope #1659')

  // 3. Record green main observation at greenSha, then subsequent pending landing at pendingSha1676.
  //    Verify lastPassedMainSha is preserved monotonically even across pending -> failed -> stale TTL!
  const t0 = Date.now() - 30 * 60_000
  recordObservedBoardContext(db, repo, { branch: 'main', mainSha: greenSha, mainState: 'passed', now: t0 })
  recordObservedBoardContext(db, repo, { branch: 'main', mainSha: pendingSha1676, mainState: 'pending', now: t0 + 60_000 })
  const obsAfterPending = readObservedBoardContext(db, repo)
  assert.equal(obsAfterPending.stale, true, 'ephemeral board context is stale after 30m')
  assert.equal(obsAfterPending.context?.lastPassedMainSha, greenSha, 'immutable lastPassedMainSha is preserved')

  // 4. With real git ancestry (sha1659 <= greenSha <= pendingSha1676):
  //    - #1659 write lock separates, so #1678 becomes READY!
  //    - #1659 ITSELF stays held as 'candidate ...' (same-issue dedupe preserved) AND remains state='landed'!
  //    - #1685 (dependsOn: [1659]) stays held on 'dependency #1659'!
  //    - #1676 (pendingSha1676 > greenSha) KEEPS its write lock, so #1687 stays held on 'scope #1676'!
  const liveCtx = await buildLandedWriteLockContext({
    db,
    repo,
    branch: 'main',
    liveMainTip: pendingSha1676,
    liveMainState: 'pending',
    claims: jobs.list(),
    gitHasAncestor: realGitHasAncestor,
  })
  assert.ok(liveCtx)
  const separated = applyLandedWriteLockSeparation(jobs.list(), liveCtx)
  assert.equal(separated.find((c) => c.number === 1659)?.writeLockReleased, true)
  assert.equal(separated.find((c) => c.number === 1676)?.writeLockReleased, undefined)
  assert.equal(queue.list().find((c) => c.claim.number === 1659)?.state, 'landed', '#1659 never marked verified/complete')

  const afterPlan = planQueue(allRows, separated, 10)
  assert.ok(afterPlan.ready.some((r) => r.number === 1678), '#1678 must unblock once #1659 is on verified green main')
  assert.ok(
    afterPlan.held.find((h) => h.number === 1659)?.reason.startsWith('candidate '),
    '#1659 itself must remain blocked from duplicate claiming',
  )
  assert.equal(
    afterPlan.held.find((h) => h.number === 1685)?.reason,
    'dependency #1659',
    'dependsOn #1659 must stay blocked until #1659 is actually verified and closed',
  )
  assert.equal(
    afterPlan.held.find((h) => h.number === 1687)?.reason,
    'scope #1676',
    'unverified pending landed #1676 must keep its write-path lock',
  )

  // 5. Claiming #1678 succeeds atomically, renews cleanly under pending main, and blocks competing #1686!
  const c1678 = jobs.claim(
    allRows,
    1678,
    'mini-3@u4',
    '33333333-3333-4333-8333-333333331678',
    'rev-1678',
    t1678.scope,
    new Map(),
    { landedWriteLockContext: liveCtx },
  )
  assert.equal(c1678.number, 1678)
  const renewed1678 = jobs.finish(1678, c1678.fence, false, allRows, new Map(), undefined, liveCtx)
  assert.ok('fence' in renewed1678 && renewed1678.generation === 2)
  assert.throws(
    () =>
      jobs.claim(
        allRows,
        1686,
        'mini-4@u5',
        '33333333-3333-4333-8333-333333331686',
        'rev-1686',
        t1686Compete.scope,
        new Map(),
        { landedWriteLockContext: liveCtx },
      ),
    /Work is stale or unavailable/,
    'competing #1686 must still be serialized against active #1678',
  )
  // #1659 itself STILL cannot be claimed!
  assert.throws(
    () =>
      jobs.claim(
        allRows,
        1659,
        'mini-4@u5',
        '33333333-3333-4333-8333-333333331659',
        'rev-1659',
        t1659.scope,
        new Map(),
        { landedWriteLockContext: liveCtx },
      ),
    /Work is stale or unavailable/,
  )
  jobs.finish(1678, (renewed1678 as { fence: string }).fence, true)

  // 6. Fail-closed on force-push/rollback where liveMainTip no longer descends from greenSha!
  const rollbackCtx = await buildLandedWriteLockContext({
    db,
    repo,
    branch: 'main',
    liveMainTip: rolledBackSha,
    liveMainState: 'pending',
    claims: jobs.list(),
    gitHasAncestor: realGitHasAncestor,
  })
  const rollbackSep = applyLandedWriteLockSeparation(jobs.list(), rollbackCtx)
  assert.equal(rollbackSep.find((c) => c.number === 1659)?.writeLockReleased, undefined, 'rollback must fail closed')

  // 7. Stale-base guard at candidate_submit rejects pre-1659 base and accepts post-1659 base!
  await assert.rejects(
    () =>
      verifySubmittedBaseAfterLandedOverlaps({
        landedCandidates: queue.list(),
        claimNumber: 1678,
        claimPaths: t1678.scope.paths,
        claimDevices: [],
        inspectedFiles: ['.github/workflows/ci.yml'],
        baseSha: preSha,
        tipSha: pendingSha1676,
        targetBranch: 'main',
        hasAncestorAsync: async (a, d) => realGitHasAncestor(a, d),
      }),
    /predates landed overlapping issue #1659/,
  )
  await verifySubmittedBaseAfterLandedOverlaps({
    landedCandidates: queue.list(),
    claimNumber: 1678,
    claimPaths: t1678.scope.paths,
    claimDevices: [],
    inspectedFiles: ['.github/workflows/ci.yml'],
    baseSha: pendingSha1676,
    tipSha: pendingSha1676,
    targetBranch: 'main',
    hasAncestorAsync: async (a, d) => realGitHasAncestor(a, d),
  })

  // 8. Blocker 1 regression: GitHub-owned active state (In Progress, verify workflow, open PR, or GitHub owner)
  //    on #1659 MUST continue holding scope #1659 in plan() even when writeLockReleased=true!
  const { pullLinks } = await import('../queue.ts')
  for (const [label, override, linkedMap] of [
    ['In Progress', { group: 'Active', stage: 'In Progress' }, new Map()],
    ['workflow=verify', { workflow: 'verify' }, new Map()],
    ['GitHub owner', { owners: ['alice'] }, new Map()],
    [
      'open linked PR',
      {},
      pullLinks([{ number: 999, issues: [1659], files: ['.github/workflows/ci.yml'] }], allRows as never),
    ],
  ] as const) {
    const mutatedRows = allRows.map((r: any) => (r.number === 1659 ? { ...r, ...override } : r)) as never[]
    const p = planQueue(mutatedRows, separated, 10, linkedMap)
    assert.ok(
      !p.ready.some((r) => r.number === 1678),
      `#1678 must stay held when GitHub marks #1659 as ${label}`,
    )
  }

  // 9. Blocker 2 regression: un-fetched external main tip falls back cleanly to read-only GitHub /compare,
  //    while transient 502 sets indeterminate=true (fail-closed, retryable) and diverged sets indeterminate=false.
  const extRemoteSha = 'd'.repeat(40)
  const compareCalls: string[] = []
  const compareOkCtx = await buildLandedWriteLockContext({
    db,
    repo,
    branch: 'main',
    liveMainTip: extRemoteSha,
    liveMainState: 'pending',
    claims: jobs.list(),
    githubCompare: {
      root: `/repos/${repo}`,
      get: async (path: string) => {
        compareCalls.push(path)
        if (path.includes(`${greenSha}...${extRemoteSha}`)) {
          return { status: 'ahead', ahead_by: 1, behind_by: 0, merge_base_commit: { sha: greenSha } }
        }
        if (path.includes(`${sha1659}...${greenSha}`)) {
          return { status: 'ahead', ahead_by: 1, behind_by: 0, merge_base_commit: { sha: sha1659 } }
        }
        return { status: 'behind', ahead_by: 0, behind_by: 1, merge_base_commit: { sha: greenSha } }
      },
    },
  })
  assert.ok(compareOkCtx)
  assert.equal(compareOkCtx.indeterminate, false)
  assert.ok(compareCalls.some((p) => p.includes(`/compare/${greenSha}...${extRemoteSha}?per_page=1`)))
  const extSeparated = applyLandedWriteLockSeparation(jobs.list(), compareOkCtx)
  assert.equal(extSeparated.find((c) => c.number === 1659)?.writeLockReleased, true)
  assert.equal(extSeparated.find((c) => c.number === 1676)?.writeLockReleased, undefined)

  const compareTransientCtx = await buildLandedWriteLockContext({
    db,
    repo,
    branch: 'main',
    liveMainTip: extRemoteSha,
    liveMainState: 'pending',
    claims: jobs.list(),
    githubCompare: {
      root: `/repos/${repo}`,
      get: async () => {
        throw Error('GitHub 502 Bad Gateway')
      },
    },
  })
  assert.ok(compareTransientCtx)
  assert.equal(compareTransientCtx.indeterminate, true, 'transient 502 must flag indeterminate for non-destructive retry')
  assert.equal(
    applyLandedWriteLockSeparation(jobs.list(), compareTransientCtx).find((c) => c.number === 1659)?.writeLockReleased,
    undefined,
  )

  const compareDivergedCtx = await buildLandedWriteLockContext({
    db,
    repo,
    branch: 'main',
    liveMainTip: extRemoteSha,
    liveMainState: 'pending',
    claims: jobs.list(),
    githubCompare: {
      root: `/repos/${repo}`,
      get: async () => ({ status: 'diverged', ahead_by: 1, behind_by: 2, merge_base_commit: { sha: preSha } }),
    },
  })
  assert.ok(compareDivergedCtx)
  assert.equal(compareDivergedCtx.indeterminate, false, 'confirmed diverged history is definitive, not indeterminate')
  assert.equal(
    applyLandedWriteLockSeparation(jobs.list(), compareDivergedCtx).find((c) => c.number === 1659)?.writeLockReleased,
    undefined,
  )

  // 10. Failed unrepaired landed SHA (#1647) stays locked until a later repair SHA passes green main CI!
  const sha1647Failed = commit({ 'broken.ts': 'bad\n' }, greenSha)
  const sha1647RepairedGreen = commit({ 'broken.ts': 'fixed\n' }, sha1647Failed)
  const t1647 = makeTicket(1647, ['broken.ts'])
  const t1690Overlap1647 = makeTicket(1690, ['broken.ts'])
  const t1691Dep1647 = makeTicket(1691, ['other-dep.ts'], [1647])
  const c1647 = jobs.claim([t1647 as never], 1647, 'mini-5@u6', '11111111-1111-4111-8111-111111111647', 'rev-1647', t1647.scope)
  const id1647 = queue.submit(c1647, sha1647Failed, greenSha)
  const b1647 = queue.stageBatch({ candidateIds: [id1647], parent: greenSha, head: sha1647Failed, commits: { [id1647]: sha1647Failed }, core: false })
  const r1647 = queue.take('air-1@u2', '22222222-2222-4222-8222-222222221647', ['review'])
  assert.ok(r1647)
  queue.report('air-1@u2', r1647.fence, b1647.head, 'pass', 1, 'ok')
  queue.beginBatch(b1647.id, greenSha)
  queue.landBatch(b1647.id, sha1647Failed)
  // Before repair passes green (lastPassedMainSha is still greenSha < sha1647Failed): #1647 stays locked!
  const beforeRepCtx = await buildLandedWriteLockContext({
    db,
    repo,
    branch: 'main',
    liveMainTip: sha1647Failed,
    liveMainState: 'failed',
    claims: jobs.list(),
    gitHasAncestor: realGitHasAncestor,
  })
  const planBeforeRep = planQueue(
    [t1647, t1690Overlap1647, t1691Dep1647] as never[],
    applyLandedWriteLockSeparation(jobs.list(), beforeRepCtx),
    10,
  )
  assert.equal(planBeforeRep.held.find((h) => h.number === 1690)?.reason, 'scope #1647')
  // After repair passes green at sha1647RepairedGreen: #1690 unblocks while #1647 dedupe & #1691 dependsOn stay held!
  const afterRepCtx = await buildLandedWriteLockContext({
    db,
    repo,
    branch: 'main',
    liveMainTip: sha1647RepairedGreen,
    liveMainState: 'passed',
    claims: jobs.list(),
    gitHasAncestor: realGitHasAncestor,
  })
  const planAfterRep = planQueue(
    [t1647, t1690Overlap1647, t1691Dep1647] as never[],
    applyLandedWriteLockSeparation(jobs.list(), afterRepCtx),
    10,
  )
  assert.ok(planAfterRep.ready.some((r) => r.number === 1690))
  assert.equal(planAfterRep.held.find((h) => h.number === 1691)?.reason, 'dependency #1647')
  assert.equal(queue.list().find((c) => c.claim.number === 1647)?.state, 'landed')

  // 11. Blocker 4 regression: stale-base guard checks union of landed scope.paths AND files,
  //     and propagates GitTransientError instead of turning it into a rebase message.
  const { GitTransientError } = await import('../landing.ts')
  await assert.rejects(
    () =>
      verifySubmittedBaseAfterLandedOverlaps({
        landedCandidates: [
          {
            state: 'landed',
            landedSha: sha1659,
            files: ['tools/helper.ts'],
            claim: { number: 1659, scope: { paths: ['tools'], devices: [] } },
          },
        ],
        claimNumber: 1678,
        claimPaths: ['tools/gate.ts'],
        claimDevices: [],
        inspectedFiles: ['tools/gate.ts'],
        baseSha: preSha,
        tipSha: pendingSha1676,
        targetBranch: 'main',
        hasAncestorAsync: async (a, d) => realGitHasAncestor(a, d),
      }),
    /predates landed overlapping issue #1659/,
    'directory scope overlap (tools vs tools/gate.ts) must still enforce post-land base',
  )
  await assert.rejects(
    () =>
      verifySubmittedBaseAfterLandedOverlaps({
        landedCandidates: [
          {
            state: 'landed',
            landedSha: sha1659,
            files: ['tools/gate.ts'],
            claim: { number: 1659, scope: { paths: ['tools/gate.ts'], devices: [] } },
          },
        ],
        claimNumber: 1678,
        claimPaths: ['tools/gate.ts'],
        claimDevices: [],
        inspectedFiles: ['tools/gate.ts'],
        baseSha: pendingSha1676,
        tipSha: pendingSha1676,
        targetBranch: 'main',
        hasAncestorAsync: async () => {
          throw new GitTransientError({
            stage: 'inspect_commit',
            code: 'git_timeout',
            message: 'git timeout',
            retryableSameRequest: true,
          })
        },
      }),
    (err: unknown) => err instanceof GitTransientError,
    'GitTransientError must propagate instead of becoming a misleading rebase error',
  )
})

test('GitHub push CI telemetry separates per-SHA push queue/exec latencies and job/step critical path from local gates and writer holds', async (t) => {
  const {
    collectGithubPushCiTelemetry,
    recordEvent,
    summarizeTelemetry,
    unavailableGithubPushCi,
  } = await import('../telemetry.ts')

  const repo = 'acme/widget'
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  // Local SQLite has fast local gates (~2m) and ZERO writer holds, plus landed candidates mapping SHAs -> issues.
  const now = Date.parse('2026-12-31T05:05:00.000Z')
  const sha1676 = 'a'.repeat(40)
  const sha1679 = 'b'.repeat(40)
  const shaCancelled = 'c'.repeat(40)
  db.exec('CREATE TABLE candidates(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id))')
  db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(
    repo,
    'cand-1676',
    JSON.stringify({ id: 'cand-1676', state: 'landed', landedSha: sha1676, claim: { number: 1676 } }),
  )
  db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(
    repo,
    'cand-1679',
    JSON.stringify({ id: 'cand-1679', state: 'landed', landedSha: sha1679, claim: { number: 1679 } }),
  )
  recordEvent(db, repo, 'gate_reported', { batchId: 'b1', head: sha1679, gate: 'macos', durationMs: 156_000, verdict: 'pass' }, now - 600_000)

  const localMetrics = summarizeTelemetry(db, repo, { sinceHours: 1, now, gates: ['review', 'linux', 'macos', 'windows'] })
  assert.equal(localMetrics.holds.totalHolds, 0)
  assert.equal(localMetrics.latenciesMs.gateDurationByGate.macos.p95, 156_000)

  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()
  // #1676 push macOS workflow: created 65m ago, finished 2m17s ago -> total 62m43s (3,763,000ms) — MUST be included in 1h window!
  const run1676Created = -65 * 60_000
  const run1676Started = -64 * 60_000
  const run1676End = -2 * 60_000 - 17_000
  // #1679 push macOS workflow: created 34m ago, still in_progress; fast plan job started in 10s,
  // critical platform job queued 18m and has an active 15m30s step!
  const run1679Created = -34 * 60_000
  const run1679Started = -33 * 60_000 - 50_000

  const jobFetchLog: number[] = []
  const pushCi = await collectGithubPushCiTelemetry({
    repo,
    root: 'repos/acme/widget',
    branch: 'main',
    windowHours: 1,
    now,
    db,
    requiredWorkflows: ['.github/workflows/platform-a.yml'],
    get: async (path: string) => {
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 3,
          workflow_runs: [
            {
              id: 5002,
              name: 'Platform A',
              path: '.github/workflows/platform-a.yml',
              head_sha: sha1679,
              status: 'in_progress',
              conclusion: null,
              run_attempt: 1,
              created_at: iso(run1679Created),
              run_started_at: iso(run1679Started),
              updated_at: iso(-60_000),
              html_url: 'https://github.com/acme/widget/actions/runs/5002',
            },
            {
              id: 5001,
              name: 'Platform A',
              path: '.github/workflows/platform-a.yml',
              head_sha: sha1676,
              status: 'completed',
              conclusion: 'success',
              run_attempt: 1,
              created_at: iso(run1676Created),
              run_started_at: iso(run1676Started),
              updated_at: iso(run1676End),
              html_url: 'https://github.com/acme/widget/actions/runs/5001',
            },
            {
              id: 5000,
              name: 'Lint & Smoke',
              path: '.github/workflows/smoke.yml',
              head_sha: shaCancelled,
              status: 'completed',
              conclusion: 'cancelled',
              run_attempt: 1,
              created_at: iso(-20 * 60_000),
              run_started_at: iso(-20 * 60_000),
              updated_at: iso(-19 * 60_000),
            },
          ],
        }
      }
      if (path.includes('/actions/runs/5002/jobs')) {
        jobFetchLog.push(5002)
        return {
          total_count: 2,
          jobs: [
            {
              id: 9201,
              name: 'Plan Matrix',
              status: 'completed',
              conclusion: 'success',
              runner_name: 'private-secret-host-01',
              created_at: iso(run1679Created),
              started_at: iso(run1679Started),
              completed_at: iso(-33 * 60_000 - 20_000),
              steps: [
                {
                  name: 'Compute matrix',
                  number: 1,
                  status: 'completed',
                  conclusion: 'success',
                  started_at: iso(run1679Started),
                  completed_at: iso(-33 * 60_000 - 20_000),
                },
              ],
            },
            {
              id: 9202,
              name: 'Native Engine & Workspace',
              status: 'in_progress',
              conclusion: null,
              runner_name: 'private-secret-host-02',
              created_at: iso(-33 * 60_000 - 20_000),
              started_at: iso(-15 * 60_000 - 50_000),
              completed_at: null,
              steps: [
                {
                  name: 'Checkout',
                  number: 1,
                  status: 'completed',
                  conclusion: 'success',
                  started_at: iso(-15 * 60_000 - 50_000),
                  completed_at: iso(-15 * 60_000 - 30_000),
                },
                {
                  name: 'Build native engine',
                  number: 2,
                  status: 'in_progress',
                  conclusion: null,
                  started_at: iso(-15 * 60_000 - 30_000),
                  completed_at: null,
                },
              ],
            },
          ],
        }
      }
      if (path.includes('/actions/runs/5001/jobs')) {
        jobFetchLog.push(5001)
        return {
          total_count: 1,
          jobs: [
            {
              id: 9101,
              name: 'Native Engine & Workspace',
              status: 'completed',
              conclusion: 'success',
              created_at: iso(run1676Created),
              started_at: iso(-45 * 60_000),
              completed_at: iso(run1676End),
              steps: [
                {
                  name: 'Build native engine',
                  number: 1,
                  status: 'completed',
                  conclusion: 'success',
                  started_at: iso(-45 * 60_000),
                  completed_at: iso(-15 * 60_000),
                },
                {
                  name: 'Run conformance suite',
                  number: 2,
                  status: 'completed',
                  conclusion: 'success',
                  started_at: iso(-15 * 60_000),
                  completed_at: iso(run1676End),
                },
              ],
            },
          ],
        }
      }
      if (path.includes('/actions/runs/5000/jobs')) {
        jobFetchLog.push(5000)
        return { total_count: 0, jobs: [] }
      }
      throw Error('Unexpected path: ' + path)
    },
  })

  assert.equal(pushCi.observable, true)
  assert.equal(pushCi.summary.shasObserved, 3)
  assert.equal(pushCi.summary.runsObserved, 3)
  assert.equal(pushCi.summary.inProgressRuns, 1)
  assert.equal(pushCi.summary.completedRuns, 2)
  assert.equal(pushCi.summary.failedOrCancelledRuns, 1)
  assert.equal(pushCi.summary.jobsInspected, 3)
  // #1676 62m43s (3,763,000ms) run completed inside 1h window is preserved!
  const shaRow1676 = pushCi.bySha.find((s) => s.sha === sha1676)
  assert.ok(shaRow1676)
  assert.deepEqual(shaRow1676.issues, [1676])
  assert.equal(shaRow1676.shaWallClockMs, 62 * 60_000 + 43_000)
  assert.equal(shaRow1676.criticalWorkflow?.totalMs, 62 * 60_000 + 43_000)
  assert.equal(shaRow1676.criticalWorkflow?.criticalJob?.queueWaitMs, 20 * 60_000)
  assert.equal(shaRow1676.criticalWorkflow?.criticalJob?.slowestStep?.name, 'Build native engine')
  assert.equal(shaRow1676.criticalWorkflow?.criticalJob?.slowestStep?.durationMs, 30 * 60_000)

  // #1679 34m in-progress run surfaces critical job runner queue (17m30s) + active 15m30s step!
  const shaRow1679 = pushCi.bySha.find((s) => s.sha === sha1679)
  assert.ok(shaRow1679)
  assert.deepEqual(shaRow1679.issues, [1679])
  assert.equal(shaRow1679.inProgressRuns, 1)
  assert.equal(shaRow1679.shaWallClockMs, 34 * 60_000)
  assert.equal(shaRow1679.criticalWorkflow?.criticalJob?.jobName, 'Native Engine & Workspace')
  assert.equal(shaRow1679.criticalWorkflow?.criticalJob?.queueWaitMs, 17 * 60_000 + 30_000)
  assert.equal(shaRow1679.criticalWorkflow?.criticalJob?.slowestStep?.name, 'Build native engine')
  assert.equal(shaRow1679.criticalWorkflow?.criticalJob?.slowestStep?.durationMs, 15 * 60_000 + 30_000)
  assert.equal(shaRow1679.criticalWorkflow?.criticalJob?.slowestStep?.inProgress, true)

  // Jobs=0 cancelled run has jobsCount=0 and no fake criticalJob.
  const shaRowCancelled = pushCi.bySha.find((s) => s.sha === shaCancelled)
  assert.equal(shaRowCancelled?.workflows[0]?.jobsCount, 0)
  assert.equal(shaRowCancelled?.workflows[0]?.criticalJob, undefined)

  // Dedicated GitHub push CI bottlenecks surface slow workflow/job/step without leaking private runner names.
  assert.ok(pushCi.bottlenecks.some((b) => b.includes('Platform A') && b.includes('62m43s')))
  assert.ok(pushCi.bottlenecks.some((b) => b.includes('Build native engine')))
  assert.ok(!JSON.stringify(pushCi).includes('private-secret-host'), 'must never leak runner_name')
  assert.equal(localMetrics.holds.totalHolds, 0, 'local writer holds stay strictly separated')

  // Rate limit during job fetch stops further job calls cleanly with jobsPartial=true while keeping workflow timings.
  let rateCalls = 0
  const partialCi = await collectGithubPushCiTelemetry({
    repo,
    root: 'repos/acme/widget',
    branch: 'main',
    windowHours: 1,
    now,
    concurrency: 1,
    get: async (path: string) => {
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 2,
          workflow_runs: [
            { id: 7001, name: 'WF', path: '.github/workflows/a.yml', head_sha: sha1679, status: 'in_progress', created_at: iso(-10 * 60_000), run_started_at: iso(-9 * 60_000) },
            { id: 7002, name: 'WF', path: '.github/workflows/a.yml', head_sha: sha1676, status: 'completed', conclusion: 'success', created_at: iso(-20 * 60_000), run_started_at: iso(-19 * 60_000), updated_at: iso(-15 * 60_000) },
          ],
        }
      }
      rateCalls++
      const err = Error('API rate limit exceeded (429)')
      err.name = 'GitHubRateLimitError'
      throw err
    },
  })
  assert.equal(partialCi.observable, true)
  assert.equal(partialCi.jobsPartial, true)
  assert.equal(rateCalls, 1, 'rate limit must short-circuit remaining /jobs calls')
  assert.equal(partialCi.summary.runsObserved, 2)

  // Offline / unauthenticated fallback never throws and reports observable: false cleanly.
  const unauth = unavailableGithubPushCi(1, 'unauthenticated', 'main')
  assert.equal(unauth.observable, false)
  assert.equal(unauth.reason, 'unauthenticated')
  const offline = unavailableGithubPushCi(1, 'offline', 'main')
  assert.equal(offline.observable, false)
  assert.equal(offline.reason, 'offline')

  // Edge-case regressions (Blockers 2, 3, 4 & polish):
  // (a) Completed skipped/cancelled run & job 12h ago with started_at=null MUST NOT fabricate 12h queueWaitMs!
  // (b) Queued-only run with non-null run_started_at has executionMs=0 and queueWaitMs=now-createdAt.
  // (c) run_attempt=2 rerun of a 4h-old run anchors to attempt job creation, NOT 4h inter-attempt gap!
  // (d) Mature repo (total_count=500) whose oldest returned run predates 1h window is NOT falsely truncated!
  const { summarizeGithubPushCi } = await import('../telemetry.ts')
  const shaEdgeSkip = 'd'.repeat(40)
  const shaEdgeQueued = 'e'.repeat(40)
  const shaEdgeRerun = 'f'.repeat(40)
  const edgeJobs = new Map([
    [
      8001,
      [
        {
          id: 9801,
          name: 'Skipped Job',
          status: 'completed',
          conclusion: 'skipped',
          created_at: iso(-12 * 3_600_000),
          started_at: null,
          completed_at: iso(-12 * 3_600_000 + 5_000),
        },
        {
          id: 9802,
          name: 'Cancelled Queued Job',
          status: 'completed',
          conclusion: 'cancelled',
          created_at: iso(-12 * 3_600_000),
          started_at: null,
          completed_at: iso(-12 * 3_600_000 + 45_000),
        },
      ],
    ],
    [
      8003,
      [
        {
          id: 9803,
          name: 'Rerun Platform Job',
          status: 'completed',
          conclusion: 'success',
          created_at: iso(-10 * 60_000),
          started_at: iso(-8 * 60_000),
          completed_at: iso(-2 * 60_000),
        },
      ],
    ],
  ])
  const edgeSummary = summarizeGithubPushCi({
    branch: 'main',
    windowHours: 0,
    now,
    runs: [
      {
        id: 8001,
        name: 'Old Cancelled',
        path: '.github/workflows/old.yml',
        head_sha: shaEdgeSkip,
        status: 'completed',
        conclusion: 'cancelled',
        run_attempt: 1,
        created_at: iso(-12 * 3_600_000),
        run_started_at: null,
        updated_at: iso(-12 * 3_600_000 + 45_000),
      },
      {
        id: 8002,
        name: 'Queued Only',
        path: '.github/workflows/queued.yml',
        head_sha: shaEdgeQueued,
        status: 'queued',
        conclusion: null,
        run_attempt: 1,
        created_at: iso(-7 * 60_000),
        run_started_at: iso(-7 * 60_000),
        updated_at: iso(-7 * 60_000),
      },
      {
        id: 8003,
        name: 'Rerun Workflow',
        path: '.github/workflows/rerun.yml',
        head_sha: shaEdgeRerun,
        status: 'completed',
        conclusion: 'success',
        run_attempt: 2,
        created_at: iso(-4 * 3_600_000),
        run_started_at: iso(-8 * 60_000),
        updated_at: iso(-2 * 60_000),
      },
    ],
    jobsByRunId: edgeJobs,
  })
  const skipShaRow = edgeSummary.bySha.find((s) => s.sha === shaEdgeSkip)
  assert.equal(skipShaRow?.workflows[0]?.queueWaitMs, 45_000, 'completed run without start must use completedAt, not now')
  assert.equal(skipShaRow?.workflows[0]?.criticalJob?.jobName, 'Cancelled Queued Job')
  assert.equal(skipShaRow?.workflows[0]?.criticalJob?.queueWaitMs, 45_000, 'completed job without start must not use now')
  assert.equal(
    edgeSummary.topSlowJobs.find((j) => j.jobName === 'Skipped Job')?.queueWaitMs.max,
    0,
    'skipped job without start must report 0 queueWaitMs',
  )
  const queuedShaRow = edgeSummary.bySha.find((s) => s.sha === shaEdgeQueued)
  assert.equal(queuedShaRow?.workflows[0]?.executionMs, 0)
  assert.equal(queuedShaRow?.workflows[0]?.queueWaitMs, 7 * 60_000)

  const rerunShaRow = edgeSummary.bySha.find((s) => s.sha === shaEdgeRerun)
  assert.equal(rerunShaRow?.workflows[0]?.runAttempt, 2)
  assert.equal(rerunShaRow?.workflows[0]?.queueWaitMs, 2 * 60_000, 'rerun must not count 4h inter-attempt gap as queueWaitMs')
  assert.equal(rerunShaRow?.workflows[0]?.totalMs, 8 * 60_000)
  assert.equal(rerunShaRow?.shaWallClockMs, 8 * 60_000)

  // Mature repo with total_count=500 where oldest returned run is older than 1h window is NOT falsely truncated!
  const matureCi = await collectGithubPushCiTelemetry({
    repo,
    root: 'repos/acme/widget',
    branch: 'main',
    windowHours: 1,
    now,
    get: async (path: string) => {
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 500,
          workflow_runs: [
            {
              id: 8101,
              name: 'CI',
              path: '.github/workflows/ci.yml',
              head_sha: sha1679,
              status: 'completed',
              conclusion: 'success',
              created_at: iso(-20 * 60_000),
              run_started_at: iso(-19 * 60_000),
              updated_at: iso(-10 * 60_000),
            },
            {
              id: 8100,
              name: 'CI',
              path: '.github/workflows/ci.yml',
              head_sha: sha1676,
              status: 'completed',
              conclusion: 'success',
              created_at: iso(-3 * 3_600_000),
              run_started_at: iso(-3 * 3_600_000),
              updated_at: iso(-3 * 3_600_000 + 60_000),
            },
          ],
        }
      }
      return { total_count: 0, jobs: [] }
    },
  })
  assert.equal(matureCi.truncated, undefined, 'mature repo with older runs outside 1h window must not falsely set truncated=true')

  // CLI `bakery metrics` with BAKERY_OFFLINE=1 exits cleanly and reports reason='offline' without leaking or hanging.
  const cliDataDir = mkdtempSync(join(tmpdir(), 'bakery-cli-metrics-'))
  t.after(() => rmSync(cliDataDir, { recursive: true, force: true }))
  const cliOut = execFileSync(process.execPath, ['cli/main.ts', 'metrics', '--hours', '1', '--limit', '0', repo], {
    cwd: process.cwd(),
    env: { ...process.env, BAKERY_DATA_DIR: cliDataDir, BAKERY_OFFLINE: '1' },
    encoding: 'utf8',
    timeout: 10_000,
  })
  const cliJson = JSON.parse(cliOut)
  assert.equal(cliJson.githubPushCi?.observable, false)
  assert.equal(cliJson.githubPushCi?.reason, 'offline')
  assert.equal(cliJson.holds?.totalHolds, 0)
})

test('early speculative singleton defect isolation separates corroborated self-file defect behind unverified predecessor without touching predecessor or breaking fail-closed guards', async (t) => {
  const { candidates: makeCandidates } = await import('../candidates.ts')
  const { integrate: runIntegrate, isCorroboratedSelfFileSingletonDefect } = await import('../landing.ts')
  const { reservations } = await import('../queue.ts')

  const repo = 'acme/widget'
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const jobs = reservations(db, repo)
  const queue = makeCandidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })

  const tip = '1'.repeat(40)
  const head1678 = '2'.repeat(40)
  const head1681 = '3'.repeat(40)
  const headDownstream = '4'.repeat(40)

  const makeTicket = (number: number, paths: string[]) => ({
    repo,
    number,
    url: `https://github.com/${repo}/issues/${number}`,
    title: `Issue #${number}`,
    revision: `rev-${number}`,
    stage: 'Todo',
    githubStatus: 'Todo',
    stateReason: null,
    workflow: 'ready' as const,
    assign: null,
    scope: { paths, devices: [], dependsOn: [] },
    group: 'Open' as const,
    labels: ['bakery:ready'],
    priority: 'P1',
    owners: [],
    parent: null,
    children: 0,
  })

  const makeMockGit = (restackedHead: string, prunedHeads: string[]) => ({
    tip: () => tip,
    tipAsync: async () => tip,
    anchorTip: () => {},
    anchorTipIfNewerAsync: async () => {},
    cleanupStaleTmpPacks: () => [],
    fetchCommit: () => {},
    ensureLocalCommit: () => {},
    ensureLocalCommitAsync: async () => {},
    hasAncestor: () => true,
    isAncestor: () => {},
    isAncestorAsync: async () => {},
    inspect: () => [],
    inspectAsync: async () => [],
    stack: () => restackedHead,
    stage: () => {},
    prune: (h: string) => {
      prunedHeads.push(h)
      return true
    },
    listCheckRefs: () => [],
    listBranchNumbers: () => [],
    advance: () => {},
    assembleTrain: () => restackedHead,
    verifyMergeTreeMatches: () => true,
    anchorSpeculativeBase: (_t: string, h: string) => h,
    pushNewBranch: () => {},
    deleteRemoteBranch: () => true,
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
  })

  const t1678 = makeTicket(1678, ['.github/workflows/ci.yml', 'tools/gate.ts'])
  const t1681 = makeTicket(1681, ['packages/compiler/src/ui-issues.ts', 'packages/compiler/test/ui.test.ts'])
  const t1682 = makeTicket(1682, ['docs/readme.md'])

  // Predecessor #1678 (core=true) passes review/linux/windows, still running macos (unverified!).
  const c1678 = jobs.claim([t1678 as never], 1678, 'host-a-1@u1', '11111111-1111-4111-8111-111111111678', 'rev-1678', t1678.scope)
  const id1678 = queue.submit(c1678, head1678, tip, { core: true, files: ['.github/workflows/ci.yml', 'tools/gate.ts'] })
  const b1678 = queue.stageBatch({
    candidateIds: [id1678],
    parent: tip,
    head: head1678,
    commits: { [id1678]: head1678 },
    core: true,
  })
  const pRev = queue.take('host-b-2@u2', '22222222-2222-4222-8222-222222221678', ['review'])!
  queue.report('host-b-2@u2', pRev.fence, b1678.head, 'pass', 1, 'review ok')
  const pLin = queue.take('host-b-1@u3', '22222222-2222-4222-8222-222222221679', ['linux'])!
  queue.report('host-b-1@u3', pLin.fence, b1678.head, 'pass', 1, 'linux ok')
  const pWin = queue.take('host-c-2@u4', '22222222-2222-4222-8222-222222221680', ['windows'])!
  queue.report('host-c-2@u4', pWin.fence, b1678.head, 'pass', 1, 'windows ok')
  const pMacActive = queue.take('host-d-2@u5', '22222222-2222-4222-8222-222222221681', ['macos'])!
  assert.ok(pMacActive)

  // Speculative singleton #1681 stacked on unverified #1678, plus downstream #1682 stacked on #1681.
  const c1681 = jobs.claim([t1681 as never], 1681, 'host-a-2@u6', '11111111-1111-4111-8111-111111111681', 'rev-1681', t1681.scope)
  const id1681 = queue.submit(c1681, head1681, tip, {
    core: false,
    files: ['packages/compiler/src/ui-issues.ts', 'packages/compiler/test/ui.test.ts'],
  })
  const b1681 = queue.stageBatch({
    candidateIds: [id1681],
    parent: head1678,
    head: head1681,
    commits: { [id1681]: head1681 },
    core: false,
  })
  const c1682 = jobs.claim([t1682 as never], 1682, 'host-a-3@u7', '11111111-1111-4111-8111-111111111682', 'rev-1682', t1682.scope)
  const id1682 = queue.submit(c1682, headDownstream, tip, { core: false, files: ['docs/readme.md'] })
  const b1682 = queue.stageBatch({
    candidateIds: [id1682],
    parent: head1681,
    head: headDownstream,
    commits: { [id1682]: headDownstream },
    core: false,
  })

  // Claim BOTH macos (host-a-4) and review (host-c-3) on #1681 in parallel!
  const rMac = queue.take('host-a-4@u8', '33333333-3333-4333-8333-333333331681', ['macos'], undefined, undefined, { targetHead: head1681 })!
  const rRev = queue.take('host-c-3@u9', '33333333-3333-4333-8333-333333331682', ['review'], undefined, undefined, { targetHead: head1681 })!
  assert.ok(rMac && rRev)

  // Step A: After ONLY 1 gate (macos) blocks #1681 (while review is still active) -> MUST NOT isolate early!
  queue.report('host-a-4@u8', rMac.fence, head1681, 'blocked', 1, 'ios defect', {
    failure: { class: 'defect', test: 'shadowed import', location: 'packages/compiler/src/ui-issues.ts:241,329' },
  })
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: queue.batches().find((b) => b.id === b1681.id)!,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts(),
      missingFor: queue.missingFor,
    }),
    false,
    'single gate + active receipt must stay fail-closed',
  )

  // Step B: Second independent host + gate (host-c-3 review) corroborates the SAME self file!
  queue.report('host-c-3@u9', rRev.fence, head1681, 'blocked', 1, 'confirmed defect', {
    failure: { class: 'defect', test: 'same shadowed import', location: 'packages/compiler/src/ui-issues.ts' },
  })
  const b1681Blocked = queue.batches().find((b) => b.id === b1681.id)!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts(),
      missingFor: queue.missingFor,
    }),
    true,
    'two distinct gates + hosts corroborating exact self-owned file with innocent predecessor must qualify',
  )

  // Negative fail-closed unit checks on isCorroboratedSelfFileSingletonDefect:
  // (1) Same host (including mixed-case Host-A-3 vs host-a-4) -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts().map((r) => (r.request === rRev.request ? { ...r, agent: 'Host-A-3@u9' } : r)),
    }),
    false,
    'mixed-case same host corroboration must fail closed',
  )
  // (2) 'Unknown' host -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts().map((r) => (r.request === rRev.request ? { ...r, agent: 'Unknown@u9' } : r)),
    }),
    false,
    'Unknown host must fail closed',
  )
  // (3) Case-insensitive author self-report -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts().map((r) => (r.request === rRev.request ? { ...r, agent: 'HOST-A-2@u9' } : r)),
    }),
    false,
    'case-insensitive author self-report must fail closed',
  )
  // (4) Location in predecessor file (`tools/gate.ts`) -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts().map((r) =>
        r.id === b1681.id && r.outcome === 'blocked'
          ? { ...r, failure: { class: 'defect' as const, location: 'tools/gate.ts:10' } }
          : r,
      ),
    }),
    false,
    'location outside self files / in predecessor files must fail closed',
  )
  // (5) Predecessor root/glob/backslash path footprints -> REJECTED!
  for (const dangerousPredPath of ['.', './', '/', 'packages/**', 'packages/*', 'packages\\compiler\\src\\ui-issues.ts']) {
    assert.equal(
      isCorroboratedSelfFileSingletonDefect({
        batch: b1681Blocked,
        verifiedHeads: new Set([tip]),
        allBatches: queue.batches().map((b) =>
          b.id === b1678.id ? { ...b, paths: [dangerousPredPath] } : b,
        ),
        allCandidates: queue.list(),
        allReceipts: queue.receipts(),
      }),
      false,
      `dangerous predecessor path "${dangerousPredPath}" must fail closed`,
    )
  }
  // (6) Missing predecessor candidate record -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list().filter((c) => c.id !== id1678),
      allReceipts: queue.receipts(),
    }),
    false,
    'missing predecessor candidate record must fail closed',
  )
  // (7) Direct non-location file overlap between batch and predecessor (`shared.ts`) -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: { ...b1681Blocked, files: [...(b1681Blocked.files ?? []), 'packages/compiler/src/shared.ts'] },
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches().map((b) =>
        b.id === b1678.id ? { ...b, files: [...(b.files ?? []), 'packages/compiler/src/shared.ts'] } : b,
      ),
      allCandidates: queue.list(),
      allReceipts: queue.receipts(),
    }),
    false,
    'non-location file overlap between batch and predecessor must fail closed',
  )
  // (8) predecessorSha attribution in failure / blockDiagnostics -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: {
        ...b1681Blocked,
        blockDiagnostics: (b1681Blocked.blockDiagnostics ?? []).map((d, i) =>
          i === 0 ? { ...d, failure: { ...d.failure, predecessorSha: head1678 } } : d,
        ),
      },
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts(),
    }),
    false,
    'predecessorSha attribution must fail closed',
  )
  // (9) Predecessor has NOT passed any corroborated gate -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts().filter((r) => !(r.id === b1678.id && r.gate === 'review')),
    }),
    false,
    'missing predecessor innocence proof on corroborated gate must fail closed',
  )
  // (10) Consumer-rule missingFor rejects predecessor gate -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: queue.receipts(),
      missingFor: (b) => (b.id === b1678.id ? ['review', 'macos'] : []),
    }),
    false,
    'missingFor consumer-rule failure on predecessor gate must fail closed',
  )
  // (11) Candidate had passedAloneOn (potential interaction conflict with predecessor) -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list().map((c) => (c.id === id1681 ? { ...c, passedAloneOn: tip } : c)),
      allReceipts: queue.receipts(),
    }),
    false,
    'candidate that previously passed alone must wait for verified parent to diagnose interaction conflict',
  )
  // (12) Non-defect receipt (environment) present -> REJECTED!
  assert.equal(
    isCorroboratedSelfFileSingletonDefect({
      batch: b1681Blocked,
      verifiedHeads: new Set([tip]),
      allBatches: queue.batches(),
      allCandidates: queue.list(),
      allReceipts: [
        ...queue.receipts(),
        {
          id: b1681.id,
          head: b1681.head,
          agent: 'host-b-4@u10',
          request: 'req-env',
          gate: 'linux',
          fence: 'f-env',
          expires: Date.now() + 60_000,
          outcome: 'blocked' as const,
          failure: { class: 'environment' as const, location: 'packages/compiler/src/ui-issues.ts' },
        },
      ],
    }),
    false,
    'any non-defect receipt must fail closed',
  )

  // (13) Multi-hop unverified chain (tip -> P1 -> P2 -> S):
  // P1 passed review, P2 has NOT -> REJECTED; both P1 & P2 passed review -> QUALIFIES; P2 blocked -> REJECTED!
  {
    const headP2 = '6'.repeat(40)
    const fakeP2Cand = {
      ...queue.list().find((c) => c.id === id1682)!,
      id: 'cand-p2',
      files: ['scripts/helper.ts'],
      claim: { ...queue.list().find((c) => c.id === id1682)!.claim, number: 1690, scope: { paths: ['scripts/helper.ts'], devices: [], dependsOn: [] } },
    }
    const fakeP2Batch = {
      ...b1682,
      id: 'batch-p2',
      candidateIds: ['cand-p2'],
      issues: [1690],
      paths: ['scripts/helper.ts'],
      files: ['scripts/helper.ts'],
      parent: head1678,
      head: headP2,
    }
    const sBehindP2 = { ...b1681Blocked, parent: headP2 }
    const multiBatches = [...queue.batches().filter((b) => b.id !== b1681.id), fakeP2Batch, sBehindP2]
    const multiCands = [...queue.list(), fakeP2Cand]
    assert.equal(
      isCorroboratedSelfFileSingletonDefect({
        batch: sBehindP2,
        verifiedHeads: new Set([tip]),
        allBatches: multiBatches,
        allCandidates: multiCands,
        allReceipts: queue.receipts(),
      }),
      false,
      'multi-hop chain where P2 has not passed corroborated gate must fail closed',
    )
    const p2ReviewPass = {
      id: fakeP2Batch.id,
      head: fakeP2Batch.head,
      gate: 'review',
      agent: 'host-b-2@u2',
      request: 'req-p2-rev',
      fence: 'f-p2-rev',
      expires: Date.now() + 60_000,
      outcome: 'pass' as const,
      count: 1,
    }
    assert.equal(
      isCorroboratedSelfFileSingletonDefect({
        batch: sBehindP2,
        verifiedHeads: new Set([tip]),
        allBatches: multiBatches,
        allCandidates: multiCands,
        allReceipts: [...queue.receipts(), p2ReviewPass],
      }),
      true,
      'multi-hop chain where both P1 and P2 passed corroborated gate qualifies',
    )
    assert.equal(
      isCorroboratedSelfFileSingletonDefect({
        batch: sBehindP2,
        verifiedHeads: new Set([tip]),
        allBatches: multiBatches.map((b) => (b.id === fakeP2Batch.id ? { ...b, blockReason: 'linux: failed' } : b)),
        allCandidates: multiCands,
        allReceipts: [...queue.receipts(), p2ReviewPass],
      }),
      false,
      'multi-hop chain with blocked predecessor P2 must fail closed',
    )
  }

  // Step C1: maxAutoRework === 0 (disabled) MUST stay fail-closed (no terminal quarantine behind unverified #1678)!
  // Note: existing failedSpec downstream cleanup already prunes & restacks clean downstream #1682 onto healthy #1678.
  {
    const prunedDisabled: string[] = []
    await runIntegrate(queue, makeMockGit('5'.repeat(40), prunedDisabled) as never, async () => {}, {
      pipelineDepth: 3,
      maxBatchSize: 3,
      maxAutoRework: 0,
      targetChecks: async () => ({ sha: tip, state: 'passed' }),
    })
    assert.equal(queue.batches().find((b) => b.id === b1681.id)?.state, 'checking', 'maxAutoRework=0 must not early-quarantine #1681')
    assert.equal(queue.list().find((c) => c.id === id1681)?.state, 'batched', '#1681 stays batched when auto-rework is disabled')
    assert.ok(prunedDisabled.includes(headDownstream), 'downstream #1682 old head pruned and restacked onto healthy #1678')
  }

  // Step C2: Separate isolated DB proves exhausted maxAutoRework (attempts=2/2) stays fail-closed,
  // AND when predecessor #1678 later fails macos, parent-change invalidation cleanly restores #1681 to queued!
  {
    const db2 = new DatabaseSync(':memory:')
    t.after(() => db2.close())
    const jobs2 = reservations(db2, repo)
    const queue2 = makeCandidates(db2, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
    const cP = jobs2.claim([t1678 as never], 1678, 'host-a-1@u1', '44444444-1111-4111-8111-111111111678', 'rev-1678', t1678.scope)
    const idP = queue2.submit(cP, head1678, tip, { core: true, files: ['.github/workflows/ci.yml', 'tools/gate.ts'] })
    const bP = queue2.stageBatch({ candidateIds: [idP], parent: tip, head: head1678, commits: { [idP]: head1678 }, core: true })
    const pR = queue2.take('host-b-2@u2', '44444444-2222-4222-8222-222222221678', ['review'])!
    queue2.report('host-b-2@u2', pR.fence, bP.head, 'pass', 1, 'review ok')
    const pM = queue2.take('host-d-2@u5', '44444444-2222-4222-8222-222222221681', ['macos'])!

    const cS = jobs2.claim([t1681 as never], 1681, 'host-a-2@u6', '44444444-1111-4111-8111-111111111681', 'rev-1681', t1681.scope)
    const idS = queue2.submit(cS, head1681, tip, { core: false, files: ['packages/compiler/src/ui-issues.ts'] })
    const bS = queue2.stageBatch({ candidateIds: [idS], parent: head1678, head: head1681, commits: { [idS]: head1681 }, core: false })
    // Exhaust rework budget (2/2) for #1681.
    db2
      .prepare('INSERT INTO candidate_rework(repo,number,payload) VALUES(?,?,?)')
      .run(repo, 1681, JSON.stringify({ number: 1681, attempts: 2, lastHead: head1681, lastCategory: 'defect', updatedAt: Date.now() }))
    const sM = queue2.take('host-a-4@u8', '44444444-3333-4333-8333-333333331681', ['macos'], undefined, undefined, { targetHead: head1681 })!
    const sR = queue2.take('host-c-3@u9', '44444444-3333-4333-8333-333333331682', ['review'], undefined, undefined, { targetHead: head1681 })!
    queue2.report('host-a-4@u8', sM.fence, head1681, 'blocked', 1, 'ios defect', {
      failure: { class: 'defect', location: 'packages/compiler/src/ui-issues.ts:241' },
    })
    queue2.report('host-c-3@u9', sR.fence, head1681, 'blocked', 1, 'confirmed defect', {
      failure: { class: 'defect', location: 'packages/compiler/src/ui-issues.ts' },
    })

    const prunedExhausted: string[] = []
    await runIntegrate(queue2, makeMockGit('7'.repeat(40), prunedExhausted) as never, async () => {}, {
      pipelineDepth: 3,
      maxBatchSize: 3,
      maxAutoRework: 2,
      targetChecks: async () => ({ sha: tip, state: 'passed' }),
    })
    assert.equal(queue2.batches().find((b) => b.id === bS.id)?.state, 'checking', 'exhausted maxAutoRework must not early-quarantine #1681')

    // Now predecessor #1678 fails macos -> bisect(bP) supersedes #1681 back to queued & restacks cleanly on tip!
    queue2.report('host-d-2@u5', pM.fence, bP.head, 'blocked', 1, 'predecessor macos failed', {
      failure: { class: 'defect', location: 'tools/gate.ts:12' },
    })
    const restackedOnTip = '8'.repeat(40)
    await runIntegrate(queue2, makeMockGit(restackedOnTip, prunedExhausted) as never, async () => {}, {
      pipelineDepth: 3,
      maxBatchSize: 3,
      maxAutoRework: 2,
      targetChecks: async () => ({ sha: tip, state: 'passed' }),
    })
    assert.equal(queue2.batches().find((b) => b.id === bP.id)?.state, 'bisected', 'broken predecessor #1678 isolated')
    assert.equal(queue2.batches().find((b) => b.id === bS.id)?.state, 'superseded', '#1681 old speculative batch superseded')
    assert.equal(
      queue2.batches().some((b) => b.state === 'checking' && b.parent === tip && b.issues.includes(1681)),
      true,
      '#1681 was NOT permanently quarantined and restacks cleanly onto verified tip after predecessor fails',
    )
  }

  // Step D: Run full integrate cycle with maxAutoRework=2 while #1678 macos is STILL active!
  // Expect: #1681 is isolated early, auto-requeued (attempt 1/2 -> withdrawn so builder can immediately reclaim!),
  // #1682 is superseded & restacked directly behind healthy #1678, and #1678 stays untouched & checking!
  const prunedHeads: string[] = []
  const restackedHead1682 = '5'.repeat(40)
  const cycleRes = await runIntegrate(queue, makeMockGit(restackedHead1682, prunedHeads) as never, async () => {}, {
    pipelineDepth: 3,
    maxBatchSize: 3,
    maxAutoRework: 2,
    targetChecks: async () => ({ sha: tip, state: 'passed' }),
  })
  assert.equal(queue.batches().find((b) => b.id === b1678.id)?.state, 'checking', 'predecessor #1678 stays untouched')
  assert.equal(
    queue.receipts().some((r) => r.request === pMacActive.request && r.outcome === 'active'),
    true,
    'predecessor #1678 active macos check stays untouched',
  )
  assert.equal(queue.batches().find((b) => b.id === b1681.id)?.state, 'bisected', '#1681 batch isolated early')
  assert.equal(
    queue.list().find((c) => c.id === id1681)?.state,
    'withdrawn',
    '#1681 auto-reworked immediately (within maxAutoRework=2) while #1678 macos still running',
  )
  assert.ok(prunedHeads.includes(head1681), '#1681 old batch head pruned')
  assert.equal(
    queue.batches().some((b) => b.state === 'checking' && b.parent === head1678 && b.issues.includes(1682)),
    true,
    'clean downstream #1682 stays restacked directly onto healthy #1678',
  )
  assert.ok((cycleRes as { autoRequeued?: { number: number; attempt: number }[] }).autoRequeued?.some((r) => r.number === 1681 && r.attempt === 1))
})

test('small-sample nearest-rank p95/max bottlenecks, permit wait, and unclassified gate overhead breakdown work without double-counting', async (t) => {
  const { recordEvent, summarizeTelemetry } = await import('../telemetry.ts')
  const { candidates: makeCandidates } = await import('../candidates.ts')
  const { reservations } = await import('../queue.ts')
  const { workerActions } = await import('../worker.ts')

  const repo = 'acme/widget'
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const now = 1_800_000_000_000

  // Exact n=3 small-sample reproduction: 2 fast macos runs (no timings) + 1 36m25s run (1396900ms check + 788342ms unclassified)
  // vs 3 linux runs (~3m). Under old floor((n-1)*0.95), macos p95 collapsed onto p50 (156135) and lost to linux!
  recordEvent(db, repo, 'gate_reported', { batchId: 'b1', head: '1'.repeat(40), gate: 'macos', slotLabel: 'host-a-2', verdict: 'pass', count: 10, durationMs: 145_705 }, now - 50 * 60_000)
  recordEvent(db, repo, 'gate_reported', { batchId: 'b2', head: '2'.repeat(40), gate: 'macos', slotLabel: 'host-b-4', verdict: 'pass', count: 10, durationMs: 156_135 }, now - 35 * 60_000)
  recordEvent(
    db,
    repo,
    'gate_reported',
    {
      batchId: 'b3',
      head: '3'.repeat(40),
      gate: 'macos',
      slotLabel: 'host-a-2',
      verdict: 'pass',
      count: 41,
      durationMs: 2_185_242,
      timings: { full_check: 1_396_900 },
    },
    now - 5 * 60_000,
  )
  recordEvent(db, repo, 'gate_reported', { batchId: 'b1', head: '1'.repeat(40), gate: 'linux', slotLabel: 'host-c-1', verdict: 'pass', count: 10, durationMs: 175_722 }, now - 49 * 60_000)
  recordEvent(db, repo, 'gate_reported', { batchId: 'b2', head: '2'.repeat(40), gate: 'linux', slotLabel: 'host-c-2', verdict: 'pass', count: 10, durationMs: 191_446 }, now - 34 * 60_000)
  recordEvent(db, repo, 'gate_reported', { batchId: 'b3', head: '3'.repeat(40), gate: 'linux', slotLabel: 'host-c-1', verdict: 'pass', count: 10, durationMs: 198_994 }, now - 4 * 60_000)

  const tel1 = summarizeTelemetry(db, repo, { sinceHours: 1, now, gates: ['review', 'linux', 'macos', 'windows'] })
  assert.equal(tel1.latenciesMs.gateDurationByGate.macos.count, 3)
  assert.equal(tel1.latenciesMs.gateDurationByGate.macos.p50, 156_135)
  assert.equal(tel1.latenciesMs.gateDurationByGate.macos.p95, 2_185_242, 'nearest-rank p95 must expose n=3 tail outlier')
  assert.equal(tel1.latenciesMs.gateDurationByGate.macos.max, 2_185_242)
  assert.equal(tel1.latenciesMs.gateDurationByGate.linux.p95, 198_994)

  // Bottleneck #1 must be macos with max, n=3, and timings coverage (1/3), plus step + unclassified overhead!
  assert.ok(
    tel1.bottlenecks[0]?.includes('macos gate p95 36m25s') &&
      tel1.bottlenecks[0]?.includes('max 36m25s') &&
      tel1.bottlenecks[0]?.includes('n=3') &&
      tel1.bottlenecks[0]?.includes('timings 1/3'),
    `unexpected top bottleneck: ${tel1.bottlenecks[0]}`,
  )
  assert.ok(tel1.bottlenecks.some((b) => b.includes('step full_check') && b.includes('23m17s')))
  assert.ok(tel1.bottlenecks.some((b) => b.includes('unclassified gate overhead') && b.includes('13m8s') && b.includes('n=1')))

  // Breakdown cleanly separates runs with timings (unclassified 788342ms) vs uninstrumented runs (2 runs).
  assert.equal(tel1.latenciesMs.gateBreakdown.byGate.macos.runs, 3)
  assert.equal(tel1.latenciesMs.gateBreakdown.byGate.macos.runsWithTimings, 1)
  assert.equal(tel1.latenciesMs.gateBreakdown.byGate.macos.runsWithoutTimings, 2)
  assert.equal(tel1.latenciesMs.gateBreakdown.byGate.macos.unclassifiedWithTimingsMs.max, 788_342)
  assert.equal(tel1.latenciesMs.gateBreakdown.byGate.macos.uninstrumentedGateMs.count, 2)
  assert.equal(tel1.latenciesMs.gateBreakdown.byGate.macos.uninstrumentedGateMs.max, 156_135)

  // Permit wait via timings key + explicit permitWaitMs (deduped, no double-counting) + over-accounted nested steps.
  recordEvent(
    db,
    repo,
    'gate_reported',
    {
      batchId: 'b4',
      head: '4'.repeat(40),
      gate: 'windows',
      slotLabel: 'host-d-1',
      verdict: 'pass',
      count: 20,
      durationMs: 600_000,
      permitWaitMs: 180_000,
      timings: { permit_wait: 180_000, check: 300_000 },
    },
    now - 2 * 60_000,
  )
  recordEvent(
    db,
    repo,
    'gate_reported',
    {
      batchId: 'b5',
      head: '5'.repeat(40),
      gate: 'review',
      slotLabel: 'host-c-2',
      verdict: 'pass',
      count: 5,
      durationMs: 100_000,
      timings: { total_pass: 90_000, sub_step: 40_000 },
    },
    now - 60_000,
  )

  const tel2 = summarizeTelemetry(db, repo, { sinceHours: 1, now, gates: ['review', 'linux', 'macos', 'windows'] })
  assert.equal(tel2.latenciesMs.gateBreakdown.byGate.windows.permitWaitMs.count, 1)
  assert.equal(tel2.latenciesMs.gateBreakdown.byGate.windows.permitWaitMs.max, 180_000)
  assert.equal(tel2.latenciesMs.gateBreakdown.byGate.windows.accountedMs.max, 480_000, 'permit_wait + permitWaitMs must not double-count')
  assert.equal(tel2.latenciesMs.gateBreakdown.byGate.windows.unclassifiedWithTimingsMs.max, 120_000)
  assert.equal(tel2.latenciesMs.gateBreakdown.byGate.review.overAccountedRuns, 1)
  assert.equal(tel2.latenciesMs.gateBreakdown.byGate.review.unclassifiedWithTimingsMs.max, 0, 'over-accounted steps clamp unclassified to 0')
  assert.ok(!tel2.bottlenecks.some((b) => b.includes('step permit_wait')), 'permit_wait should not duplicate host permit wait bottleneck')

  // End-to-end candidates.report() + workerActions.candidate_report permitWaitMs validation.
  const db3 = new DatabaseSync(':memory:')
  t.after(() => db3.close())
  const jobs3 = reservations(db3, repo)
  const queue3 = makeCandidates(db3, repo, { gates: ['macos'] })
  const ticket = {
    repo,
    number: 1700,
    url: `https://github.com/${repo}/issues/1700`,
    title: 'Issue #1700',
    revision: 'rev-1700',
    stage: 'Todo',
    githubStatus: 'Todo',
    stateReason: null,
    workflow: 'ready' as const,
    assign: null,
    scope: { paths: ['src/a.ts'], devices: [], dependsOn: [] },
    group: 'Open' as const,
    labels: ['bakery:ready'],
    priority: 'P1',
    owners: [],
    parent: null,
    children: 0,
  }
  const c = jobs3.claim([ticket as never], 1700, 'host-a-1@u1', '55555555-1111-4111-8111-111111111700', 'rev-1700', ticket.scope)
  const cid = queue3.submit(c, 'a'.repeat(40), '0'.repeat(40), { files: ['src/a.ts'] })
  const b = queue3.stageBatch({ candidateIds: [cid], parent: '0'.repeat(40), head: 'a'.repeat(40), commits: { [cid]: 'a'.repeat(40) }, core: false })
  const chk = queue3.take('host-b-1@u2', '55555555-2222-4222-8222-222222221700', ['macos'])!
  assert.throws(
    () => queue3.report('host-b-1@u2', chk.fence, b.head, 'pass', 1, 'bad', { permitWaitMs: -5 }),
    /Invalid permitWaitMs/,
  )
  assert.throws(() =>
    workerActions.candidate_report.parse({
      fence: chk.fence,
      head: b.head,
      verdict: 'pass',
      count: 1,
      evidence: 'ok',
      permitWaitMs: -1,
      stopped: true,
    }),
  )
  queue3.report('host-b-1@u2', chk.fence, b.head, 'pass', 1, 'ok', {
    timings: { check: 5000 },
    permitWaitMs: 1200,
  })
  const tel3 = summarizeTelemetry(db3, repo, { sinceHours: 1, gates: ['macos'] })
  assert.equal(tel3.latenciesMs.gateBreakdown.permitWaitMs.max, 1200)

  // Permit-only reports (permitWaitMs=0, permitWaitMs>0, or timings:{permit_wait} with no execution steps)
  // must record permitWaitMs WITHOUT fabricating 100% unclassified overhead or hiding timings 0/N.
  {
    const dbPermitOnly = new DatabaseSync(':memory:')
    t.after(() => dbPermitOnly.close())
    recordEvent(dbPermitOnly, repo, 'gate_reported', { batchId: 'p1', head: 'a'.repeat(40), gate: 'macos', slotLabel: 'host-a-1', verdict: 'pass', count: 1, durationMs: 240_000, permitWaitMs: 0 }, now - 3 * 60_000)
    const tZero = summarizeTelemetry(dbPermitOnly, repo, { sinceHours: 1, now, gates: ['macos'] })
    assert.equal(tZero.latenciesMs.gateBreakdown.runsWithTimings, 0)
    assert.equal(tZero.latenciesMs.gateBreakdown.runsWithoutTimings, 1)
    assert.equal(tZero.latenciesMs.gateBreakdown.permitWaitMs.count, 1)
    assert.equal(tZero.latenciesMs.gateBreakdown.permitWaitMs.max, 0)
    assert.equal(tZero.latenciesMs.gateBreakdown.unclassifiedWithTimingsMs.count, 0)
    assert.equal(tZero.latenciesMs.gateBreakdown.uninstrumentedGateMs.max, 240_000)
    assert.ok(tZero.bottlenecks[0]?.includes('timings 0/1'))
    assert.ok(!tZero.bottlenecks.some((b) => b.includes('unclassified gate overhead')))

    recordEvent(dbPermitOnly, repo, 'gate_reported', { batchId: 'p2', head: 'b'.repeat(40), gate: 'macos', slotLabel: 'host-a-2', verdict: 'pass', count: 1, durationMs: 300_000, permitWaitMs: 30_000 }, now - 2 * 60_000)
    recordEvent(dbPermitOnly, repo, 'gate_reported', { batchId: 'p3', head: 'c'.repeat(40), gate: 'macos', slotLabel: 'host-a-2', verdict: 'pass', count: 1, durationMs: 310_000, timings: { permit_wait: 45_000 } }, now - 60_000)
    const tPermit = summarizeTelemetry(dbPermitOnly, repo, { sinceHours: 1, now, gates: ['macos'] })
    assert.equal(tPermit.latenciesMs.gateBreakdown.runsWithTimings, 0)
    assert.equal(tPermit.latenciesMs.gateBreakdown.runsWithoutTimings, 3)
    assert.equal(tPermit.latenciesMs.gateBreakdown.permitWaitMs.count, 3)
    assert.equal(tPermit.latenciesMs.gateBreakdown.permitWaitMs.max, 45_000)
    assert.equal(tPermit.latenciesMs.gateBreakdown.unclassifiedWithTimingsMs.count, 0)
    assert.ok(tPermit.bottlenecks.some((b) => b.includes('host permit wait') && b.includes('45s')))
    assert.ok(!tPermit.bottlenecks.some((b) => b.includes('unclassified gate overhead')))
  }

  // Percentile boundaries: n=2 (p95===max) and n=20 (p95 < max, bottlenecks still displays max alongside p95)
  // plus repo-agnostic step named permit_tests must NOT be misclassified as permit wait.
  {
    const dbBound = new DatabaseSync(':memory:')
    t.after(() => dbBound.close())
    recordEvent(dbBound, repo, 'gate_reported', { batchId: 'd1', head: 'd'.repeat(40), gate: 'linux', slotLabel: 'host-b-1', verdict: 'pass', count: 1, durationMs: 10_000, timings: { permit_tests: 8_000 } }, now - 25 * 60_000)
    recordEvent(dbBound, repo, 'gate_reported', { batchId: 'd2', head: 'e'.repeat(40), gate: 'linux', slotLabel: 'host-b-2', verdict: 'pass', count: 1, durationMs: 90_000, timings: { permit_tests: 80_000 } }, now - 24 * 60_000)
    for (let i = 1; i <= 20; i++) {
      const dur = i === 20 ? 900_000 : i * 10_000
      recordEvent(dbBound, repo, 'gate_reported', { batchId: `m${i}`, head: 'f'.repeat(40), gate: 'macos', slotLabel: 'host-a-1', verdict: 'pass', count: 1, durationMs: dur, timings: { check: dur } }, now - (21 - i) * 60_000)
    }
    const tBound = summarizeTelemetry(dbBound, repo, { sinceHours: 1, now, gates: ['linux', 'macos'] })
    assert.equal(tBound.latenciesMs.gateDurationByGate.linux.p95, 90_000, 'n=2 nearest-rank p95 equals max')
    assert.equal(tBound.latenciesMs.gateBreakdown.byGate.linux.permitWaitMs.count, 0, 'permit_tests is not a permit wait')
    assert.equal(tBound.latenciesMs.gateBreakdown.byGate.linux.runsWithTimings, 2)
    assert.equal(tBound.latenciesMs.gateDurationByGate.macos.count, 20)
    assert.equal(tBound.latenciesMs.gateDurationByGate.macos.p95, 190_000, 'n=20 nearest-rank p95 is 19th item')
    assert.equal(tBound.latenciesMs.gateDurationByGate.macos.max, 900_000)
    assert.ok(
      tBound.bottlenecks.some((b) => b.includes('macos gate p95 3m10s') && b.includes('max 15m') && b.includes('n=20')),
      'n=20 bottleneck must still surface max when max > p95',
    )
  }
})

test('activeMainWait isolates sole in-progress blocking job/step on main and throughputDiagnosis separates main CI wait from eligible PR shortage', async (t) => {
  const {
    diagnoseThroughputBottleneck,
    summarizeGithubPushCi,
    summarizeTelemetry,
    unavailableGithubPushCi,
  } = await import('../telemetry.ts')
  const { readObservedBoardContext, recordObservedBoardContext } = await import('../fleet.ts')

  const repo = 'acme/widget'
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const now = 1_800_000_000_000
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()
  const mainSha = 'a'.repeat(40)
  const olderSha = 'b'.repeat(40)

  // 6 push workflows on mainSha: 5 completed/success (including a slower 1200s completed workflow!),
  // and 1 sole remaining in-progress workflow "CI" whose sole in-progress job "Mobile Host & API"
  // is at 867s elapsed (active step "full check" at 773s), alongside an already-completed 950s job!
  const runs = [
    { id: 1001, name: 'Platform Slow Done', path: '.github/workflows/slow.yml', head_sha: mainSha, status: 'completed', conclusion: 'success', created_at: iso(-1_200_000), run_started_at: iso(-1_180_000), updated_at: iso(0) },
    { id: 1002, name: 'Lint', path: '.github/workflows/lint.yml', head_sha: mainSha, status: 'completed', conclusion: 'success', created_at: iso(-900_000), run_started_at: iso(-890_000), updated_at: iso(-700_000) },
    { id: 1003, name: 'Docs', path: '.github/workflows/docs.yml', head_sha: mainSha, status: 'completed', conclusion: 'success', created_at: iso(-900_000), run_started_at: iso(-895_000), updated_at: iso(-800_000) },
    { id: 1004, name: 'Schema', path: '.github/workflows/schema.yml', head_sha: mainSha, status: 'completed', conclusion: 'success', created_at: iso(-900_000), run_started_at: iso(-895_000), updated_at: iso(-750_000) },
    { id: 1005, name: 'Support', path: '.github/workflows/support.yml', head_sha: mainSha, status: 'completed', conclusion: 'success', created_at: iso(-900_000), run_started_at: iso(-895_000), updated_at: iso(-760_000) },
    { id: 1006, name: 'CI', path: '.github/workflows/ci.yml', head_sha: mainSha, status: 'in_progress', conclusion: null, created_at: iso(-900_000), run_started_at: iso(-880_000), updated_at: iso(-5_000) },
    // Older SHA also has an unrelated in-progress run to verify mainSha pinning.
    { id: 999, name: 'CI', path: '.github/workflows/ci.yml', head_sha: olderSha, status: 'in_progress', conclusion: null, created_at: iso(-3_000_000), run_started_at: iso(-2_990_000), updated_at: iso(-5_000) },
  ]
  const jobsByRunId = new Map([
    [
      1006,
      [
        {
          id: 2001,
          name: 'Already Done Heavy Job',
          status: 'completed',
          conclusion: 'success',
          created_at: iso(-950_000),
          started_at: iso(-940_000),
          completed_at: iso(0),
          steps: [{ name: 'heavy build', number: 1, status: 'completed', conclusion: 'success', started_at: iso(-940_000), completed_at: iso(-10_000) }],
        },
        {
          id: 2002,
          name: 'Mobile Host & API',
          status: 'in_progress',
          conclusion: null,
          created_at: iso(-867_000),
          started_at: iso(-850_000),
          completed_at: null,
          steps: [
            { name: 'setup', number: 1, status: 'completed', conclusion: 'success', started_at: iso(-850_000), completed_at: iso(-773_000) },
            { name: 'full check', number: 2, status: 'in_progress', conclusion: null, started_at: iso(-773_000), completed_at: null },
          ],
        },
      ],
    ],
  ])

  const pushCi = summarizeGithubPushCi({
    branch: 'main',
    mainSha,
    windowHours: 1,
    now,
    runs,
    jobsByRunId,
    requiredWorkflows: ['.github/workflows/ci.yml'],
  })

  assert.equal(pushCi.observable, true)
  assert.ok(pushCi.activeMainWait, 'activeMainWait must surface sole in-progress workflow even when completed workflow took longer')
  assert.equal(pushCi.activeMainWait.sha, mainSha)
  assert.equal(pushCi.activeMainWait.totalWorkflows, 6)
  assert.equal(pushCi.activeMainWait.passedWorkflows, 5)
  assert.equal(pushCi.activeMainWait.inProgressWorkflows, 1)
  assert.equal(pushCi.activeMainWait.parallelLocalVerificationAllowed, true)
  assert.equal(pushCi.activeMainWait.longestBlockingWorkflow.workflow, 'CI')
  assert.equal(pushCi.activeMainWait.longestBlockingWorkflow.inProgressJobsCount, 1)
  assert.equal(pushCi.activeMainWait.longestBlockingWorkflow.longestBlockingJob?.jobName, 'Mobile Host & API')
  assert.equal(pushCi.activeMainWait.longestBlockingWorkflow.longestBlockingJob?.totalMs, 867_000)
  assert.equal(pushCi.activeMainWait.longestBlockingWorkflow.longestBlockingJob?.activeStep?.name, 'full check')
  assert.equal(pushCi.activeMainWait.longestBlockingWorkflow.longestBlockingJob?.activeStep?.durationMs, 773_000)
  assert.ok(
    pushCi.bottlenecks[0]?.includes('1/6 in-progress') &&
      pushCi.bottlenecks[0]?.includes('5 passed') &&
      pushCi.bottlenecks[0]?.includes('Mobile Host & API') &&
      pushCi.bottlenecks[0]?.includes('full check'),
    `unexpected top push CI bottleneck: ${pushCi.bottlenecks[0]}`,
  )

  // Stale older-SHA protection: when mainSha is a newer SHA absent from push runs, do NOT attribute olderSha's in-progress run to main!
  const newerSha = 'c'.repeat(40)
  const pinnedNewer = summarizeGithubPushCi({
    branch: 'main',
    mainSha: newerSha,
    windowHours: 1,
    now,
    runs,
    jobsByRunId,
  })
  assert.equal(pinnedNewer.activeMainWait, undefined, 'older SHA in-progress run must not leak as activeMainWait for newer mainSha')

  // Persist pullSupply via recordObservedBoardContext and confirm subsequent main-only update preserves pullSupply + its observedAt!
  recordObservedBoardContext(db, repo, {
    branch: 'main',
    mainSha,
    mainState: 'pending',
    pullSupply: {
      openTotal: 19,
      excluded: 0,
      draft: 18,
      conflicting: 0,
      checksFailed: 0,
      checksPending: 0,
      actionRequired: 1,
      needsIndependentReviewOrApproval: 0,
      eligibleForTrain: 0,
      observedAt: now - 30_000,
    },
    now: now - 30_000,
  })
  recordObservedBoardContext(db, repo, {
    branch: 'main',
    mainSha,
    mainState: 'pending',
    now: now - 5_000,
  })
  const observed = readObservedBoardContext(db, repo, { now })
  assert.equal(observed.stale, false)
  assert.equal(observed.context?.pullSupply?.openTotal, 19)
  assert.equal(observed.context?.pullSupply?.observedAt, now - 30_000)

  const localTel = summarizeTelemetry(db, repo, { sinceHours: 1, now })
  // Case A: Both main push CI wait (1/6 in-progress job 867s / step 773s) AND eligible PR shortage (0/19)!
  const diagBoth = diagnoseThroughputBottleneck({
    rolling60m: localTel.rolling60m,
    githubPushCi: pushCi,
    observedBoard: observed,
    now,
  })
  assert.deepEqual(diagBoth.primaryCauses, ['main_push_ci_in_progress', 'eligible_pr_shortage'])
  assert.equal(diagBoth.mainWait.blocking, true)
  assert.equal(diagBoth.mainWait.longestBlockingJob, 'Mobile Host & API')
  assert.equal(diagBoth.mainWait.longestBlockingJobElapsedMs, 867_000)
  assert.equal(diagBoth.mainWait.longestBlockingStep, 'full check')
  assert.equal(diagBoth.mainWait.longestBlockingStepElapsedMs, 773_000)
  assert.equal(diagBoth.mainWait.parallelLocalVerificationAllowed, true)
  assert.equal(diagBoth.prSupply.shortage, true)
  assert.equal(diagBoth.prSupply.byBlocker?.draft, 18)
  assert.equal(diagBoth.prSupply.byBlocker?.actionRequired, 1)

  // Case B: main is green, ONLY eligible PR shortage!
  const passedPushCi = summarizeGithubPushCi({
    branch: 'main',
    mainSha,
    windowHours: 1,
    now,
    runs: runs.filter((r) => r.id >= 1001 && r.id <= 1005),
  })
  const diagShortageOnly = diagnoseThroughputBottleneck({
    rolling60m: localTel.rolling60m,
    githubPushCi: passedPushCi,
    observedBoard: {
      stale: false,
      context: { ...observed.context!, mainState: 'passed' },
    },
    now,
  })
  assert.deepEqual(diagShortageOnly.primaryCauses, ['eligible_pr_shortage'])
  assert.equal(diagShortageOnly.mainWait.blocking, false)
  assert.equal(diagShortageOnly.prSupply.shortage, true)

  // Case C: main waiting on CI, 3 eligible PRs ARE ready -> ONLY main_push_ci_in_progress (not PR shortage)!
  const diagMainWaitOnly = diagnoseThroughputBottleneck({
    rolling60m: localTel.rolling60m,
    githubPushCi: pushCi,
    observedBoard: {
      stale: false,
      context: {
        ...observed.context!,
        pullSupply: { ...observed.context!.pullSupply!, openTotal: 5, draft: 2, actionRequired: 0, eligibleForTrain: 3 },
      },
    },
    now,
  })
  assert.deepEqual(diagMainWaitOnly.primaryCauses, ['main_push_ci_in_progress'])
  assert.equal(diagMainWaitOnly.prSupply.shortage, false)
  assert.equal(diagMainWaitOnly.prSupply.eligibleForTrain, 3)

  // Case D: Offline + stale pullSupply fails closed (shortage: null, never guesses 0 eligible PRs!).
  const diagOfflineStale = diagnoseThroughputBottleneck({
    rolling60m: localTel.rolling60m,
    githubPushCi: unavailableGithubPushCi(1, 'offline', 'main'),
    observedBoard: { stale: true, context: observed.context },
    now: now + 30 * 60_000,
  })
  assert.deepEqual(diagOfflineStale.primaryCauses, ['pr_supply_unobserved_or_stale', 'github_push_ci_unobservable'])
  assert.equal(diagOfflineStale.prSupply.shortage, null)
  assert.equal(diagOfflineStale.mainWait.state, 'unobservable')

  // Case E: Live githubPushCi beats stale cached observedBoard (pending -> live failed / live passed / newer shaNew push),
  // plus simultaneous failed + in-progress workflows and /jobs partial degradation (inProgressJobsCount === null).
  {
    const failedLiveCi = summarizeGithubPushCi({
      branch: 'main',
      mainSha,
      mainShaObservedAt: now - 30_000,
      windowHours: 1,
      now,
      runs: [
        { id: 1001, name: 'CI', path: '.github/workflows/ci.yml', head_sha: mainSha, status: 'completed', conclusion: 'failure', created_at: iso(-900_000), run_started_at: iso(-880_000), updated_at: iso(-5_000) },
      ],
    })
    const diagLiveFail = diagnoseThroughputBottleneck({
      rolling60m: localTel.rolling60m,
      githubPushCi: failedLiveCi,
      observedBoard: { stale: false, context: { ...observed.context!, mainState: 'pending', observedAt: now - 30_000 } },
      now,
    })
    assert.equal(diagLiveFail.mainWait.state, 'failed', 'live failed push run must override cached pending board')
    assert.equal(diagLiveFail.mainWait.parallelLocalVerificationAllowed, false)
    assert.ok(diagLiveFail.primaryCauses.includes('main_ci_failed'))

    const passedAfterBoardCi = summarizeGithubPushCi({
      branch: 'main',
      mainSha,
      mainShaObservedAt: now - 30_000,
      windowHours: 1,
      now,
      runs: [
        { id: 1001, name: 'CI', path: '.github/workflows/ci.yml', head_sha: mainSha, status: 'completed', conclusion: 'success', created_at: iso(-900_000), run_started_at: iso(-880_000), updated_at: iso(-5_000) },
      ],
    })
    const diagLivePass = diagnoseThroughputBottleneck({
      rolling60m: localTel.rolling60m,
      githubPushCi: passedAfterBoardCi,
      observedBoard: { stale: false, context: { ...observed.context!, mainState: 'pending', observedAt: now - 30_000 } },
      now,
    })
    assert.equal(diagLivePass.mainWait.state, 'passed', 'live completion after observedAt must override cached pending board')
    assert.equal(diagLivePass.mainWait.blocking, false)

    // Newer push shaNew created AFTER cached shaOld observedAt must NOT be suppressed by old mainSha!
    const shaNew = 'd'.repeat(40)
    const newerPushCi = summarizeGithubPushCi({
      branch: 'main',
      mainSha,
      mainShaObservedAt: now - 120_000,
      windowHours: 1,
      now,
      runs: [
        { id: 1001, name: 'CI', path: '.github/workflows/ci.yml', head_sha: mainSha, status: 'completed', conclusion: 'success', created_at: iso(-900_000), run_started_at: iso(-880_000), updated_at: iso(-300_000) },
        { id: 2001, name: 'CI', path: '.github/workflows/ci.yml', head_sha: shaNew, status: 'in_progress', conclusion: null, run_attempt: 1, created_at: iso(-60_000), run_started_at: iso(-50_000), updated_at: iso(-5_000) },
      ],
    })
    assert.equal(newerPushCi.activeMainWait?.sha, shaNew, 'strictly newer push after mainShaObservedAt must surface in activeMainWait')
    assert.equal(newerPushCi.activeMainWait?.longestBlockingWorkflow.inProgressJobsCount, null, 'uninspected /jobs reports null rather than 0')

    // Simultaneous failed + in-progress workflows sets state=failed, parallelLocalVerificationAllowed=false, and mentions failed count.
    const mixedCi = summarizeGithubPushCi({
      branch: 'main',
      mainSha,
      windowHours: 1,
      now,
      runs: [
        { id: 3001, name: 'Fast', path: '.github/workflows/fast.yml', head_sha: mainSha, status: 'completed', conclusion: 'failure', created_at: iso(-300_000), run_started_at: iso(-290_000), updated_at: iso(-100_000) },
        { id: 3002, name: 'Slow', path: '.github/workflows/slow.yml', head_sha: mainSha, status: 'in_progress', conclusion: null, created_at: iso(-300_000), run_started_at: iso(-280_000), updated_at: iso(-5_000) },
      ],
    })
    const diagMixed = diagnoseThroughputBottleneck({
      rolling60m: localTel.rolling60m,
      githubPushCi: mixedCi,
      observedBoard: observed,
      now,
    })
    assert.equal(diagMixed.mainWait.state, 'failed')
    assert.equal(diagMixed.mainWait.parallelLocalVerificationAllowed, false)
    assert.ok(diagMixed.mainWait.summary.includes('1 failed/cancelled'))
  }

  // Case F: Direct GraphQL PullSummary classifier tests (UPPERCASE ci/review, deferred checks, mergeable,
  // CHANGES_REQUESTED, stale base, repair PR dual-control on green vs red main, non-train repo).
  {
    const { classifyObservedPullSupply } = await import('../train.ts')
    const basePr = (num: number, overrides: Record<string, unknown> = {}) => ({
      number: num,
      title: `PR #${num}`,
      url: `https://github.com/${repo}/pull/${num}`,
      author: 'alice',
      draft: false,
      head: String(num).padStart(40, '1'),
      base: mainSha,
      target: 'main',
      source: `branch-${num}`,
      labels: [] as string[],
      files: [`src/f${num}.ts`],
      issues: [num],
      mergeable: 'MERGEABLE',
      ci: 'FAILURE',
      review: 'REVIEW_REQUIRED',
      failedChecks: [] as string[],
      train: { deferred: true, fast: 'passed', scope: 'fast', previousFailure: false },
      ...overrides,
    })

    const policyTrain = {
      trainPolicy: true,
      trainApprovalMode: 'independent_subagent' as const,
      deferredCheckPolicy: { checkName: 'CI gate', message: 'only a train merges' },
      excludePullLabels: ['bakery:manual'],
    }
    const prReady = basePr(10)
    const prFastFailed = basePr(11, { train: { deferred: true, fast: 'failed', scope: 'fast', previousFailure: false } })
    const prFastRunning = basePr(12, { train: { deferred: true, fast: 'running', scope: 'fast', previousFailure: false } })
    const prPrevFail = basePr(13, { train: { deferred: true, fast: 'passed', scope: 'fast', previousFailure: true } })
    const prActionReq = basePr(14, { actionRequired: true })
    const prMergeUnknown = basePr(15, { mergeable: 'UNKNOWN' })
    const prChangesReq = basePr(16, { review: 'CHANGES_REQUESTED' })
    const prStaleBase = basePr(17, { base: olderSha })
    const prRepair = basePr(18, { labels: ['bakery:repair'], train: { deferred: true, fast: 'passed', scope: 'full', previousFailure: false } })
    const prRepairFastOnly = basePr(19, { labels: ['bakery:repair'], train: { deferred: true, fast: 'passed', scope: 'fast', previousFailure: false } })
    const prDraft = basePr(20, { draft: true })
    const prExcluded = basePr(21, { labels: ['bakery:manual'] })
    const prConflict = basePr(22, { mergeable: 'CONFLICTING' })

    const approvals = [
      { number: 10, head: prReady.head, base: mainSha, target: 'main', at: now - 1000, actor: 'host-b-1', actorHost: 'host-b', authorized: true, action: 'approve' as const, source: 'bakery_independent_review' as const },
      { number: 18, head: prRepair.head, base: mainSha, target: 'main', at: now - 1000, actor: 'host-b-1', actorHost: 'host-b', authorized: true, action: 'approve' as const, source: 'bakery_independent_review' as const },
    ]
    const repairAudits = [
      { number: 18, head: prRepair.head, base: mainSha, target: 'main', at: now - 1000, actor: 'host-c-1', actorHost: 'host-c', authorized: true, action: 'designate' as const, source: 'bakery_independent_review' as const },
    ]

    // On green main: #10 is eligible; repair PRs #18/#19 are excluded (reconcile_repair, never normal eligible).
    const onGreen = classifyObservedPullSupply(
      [prReady, prFastFailed, prFastRunning, prPrevFail, prActionReq, prMergeUnknown, prChangesReq, prStaleBase, prRepair, prRepairFastOnly, prDraft, prExcluded, prConflict] as never,
      { branch: 'main', mainSha, mainState: 'passed', policy: policyTrain, approvals, repairAudits, now },
    )
    assert.equal(onGreen.openTotal, 13)
    assert.equal(onGreen.eligibleForTrain, 1, 'only #10 is eligible on green main')
    assert.equal(onGreen.excluded, 3, 'excluded #21 + repair #18/#19 on green main')
    assert.equal(onGreen.draft, 1)
    assert.equal(onGreen.conflicting, 1)
    assert.equal(onGreen.actionRequired, 1)
    assert.equal(onGreen.checksFailed, 2, 'fast=failed #11 + previousFailure #13')
    assert.equal(onGreen.checksPending, 3, 'fast=running #12 + mergeable=UNKNOWN #15 + stale base #17')
    assert.equal(onGreen.needsIndependentReviewOrApproval, 1, 'CHANGES_REQUESTED #16')

    // On failing main: #18 (full CI + distinct audit & approval) becomes eligible, #19 (fast-only) stays checksPending!
    const onRed = classifyObservedPullSupply([prRepair, prRepairFastOnly] as never, {
      branch: 'main',
      mainSha,
      mainState: 'failed',
      policy: policyTrain,
      approvals,
      repairAudits,
      now,
    })
    assert.equal(onRed.eligibleForTrain, 1, 'full-CI audited+approved repair #18 eligible on red main')
    assert.equal(onRed.checksPending, 1, 'fast-only repair #19 not eligible on red main')

    // Non-train repo with UPPERCASE GraphQL ci='SUCCESS' and review='APPROVED'
    const nonTrainPr = basePr(30, { train: undefined, ci: 'SUCCESS', review: 'APPROVED' })
    const nonTrainFail = basePr(31, { train: undefined, ci: 'FAILURE', review: 'APPROVED' })
    const nonTrainSupply = classifyObservedPullSupply([nonTrainPr, nonTrainFail] as never, {
      branch: 'main',
      mainSha,
      mainState: 'passed',
      policy: { trainPolicy: false, excludePullLabels: [] },
      now,
    })
    assert.equal(nonTrainSupply.eligibleForTrain, 1, 'non-train repo recognizes UPPERCASE SUCCESS + APPROVED')
    assert.equal(nonTrainSupply.checksFailed, 1, 'non-train repo recognizes UPPERCASE FAILURE')
  }
})

test('bisect fail-fast reproHint gates suspect child without delaying clean sibling or reusing SHA passes, and single surviving linear bisect chain unblocks queued staging', async (t) => {
  const { candidates: makeCandidates, takeCandidate } = await import('../candidates.ts')
  const { integrate: runIntegrate } = await import('../landing.ts')
  const { reservations } = await import('../queue.ts')

  const repo = 'acme/widget'
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const jobs = reservations(db, repo)
  const queue = makeCandidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })

  const tip = '1'.repeat(40)
  const headCombo = '2'.repeat(40)
  const head1686 = '3'.repeat(40)
  const head1684 = '4'.repeat(40)
  const head1685 = '5'.repeat(40)

  const makeTicket = (number: number, paths: string[]) => ({
    repo,
    number,
    url: `https://github.com/${repo}/issues/${number}`,
    title: `Issue #${number}`,
    revision: `rev-${number}`,
    stage: 'Todo',
    githubStatus: 'Todo',
    stateReason: null,
    workflow: 'ready' as const,
    assign: null,
    scope: { paths, devices: [], dependsOn: [] },
    group: 'Open' as const,
    labels: ['bakery:ready'],
    priority: 'P1',
    owners: [],
    parent: null,
    children: 0,
  })

  const t1686 = makeTicket(1686, ['packages/signals/once.ts'])
  const t1684 = makeTicket(1684, ['packages/docs/guide.md'])
  const t1685 = makeTicket(1685, ['packages/ui/button.ts'])

  const c1686 = jobs.claim([t1686 as never], 1686, 'host-a-1@u1', '66666666-1111-4111-8111-111111111686', 'rev-1686', t1686.scope)
  const id1686 = queue.submit(c1686, head1686, tip, { core: false, files: ['packages/signals/once.ts'] })
  const c1684 = jobs.claim([t1684 as never], 1684, 'host-a-2@u2', '66666666-1111-4111-8111-111111111684', 'rev-1684', t1684.scope)
  const id1684 = queue.submit(c1684, head1684, tip, { core: false, files: ['packages/docs/guide.md'] })
  const c1685 = jobs.claim([t1685 as never], 1685, 'host-a-3@u3', '66666666-1111-4111-8111-111111111685', 'rev-1685', t1685.scope)
  const id1685 = queue.submit(c1685, head1685, tip, { core: false, files: ['packages/ui/button.ts'] })

  // Stage combo batch [#1686, #1684] at tip.
  const bCombo = queue.stageBatch({
    candidateIds: [id1686, id1684],
    parent: tip,
    head: headCombo,
    commits: { [id1686]: head1686, [id1684]: headCombo },
    core: false,
  })
  // review blocks combo batch citing ONLY #1686's exact file packages/signals/once.ts:42!
  const comboRev = queue.take('host-b-1@u4', '66666666-2222-4222-8222-222222221686', ['review'])!
  queue.report('host-b-1@u4', comboRev.fence, bCombo.head, 'blocked', 1, 'once signal re-emitted', {
    failure: { class: 'defect', test: 'once signal re-emit', location: 'packages/signals/once.ts:42' },
  })

  // Cycle 1: bisect combo -> stages BOTH #1684 (clean, no reproHint) and #1686 (suspect, reproHint=review) on tip.
  // While the parallel fork (2 active children on tip) exists, queued #1685 MUST NOT be staged!
  let stackSeq = 0
  const stackByIssue = new Map<number, string>([
    [1684, '4'.repeat(39) + 'a'],
    [1686, '3'.repeat(39) + 'b'],
    [1685, '5'.repeat(39) + 'c'],
  ])
  const mockGit = {
    tip: () => tip,
    tipAsync: async () => tip,
    anchorTip: () => {},
    anchorTipIfNewerAsync: async () => {},
    cleanupStaleTmpPacks: () => [],
    fetchCommit: () => {},
    ensureLocalCommit: () => {},
    ensureLocalCommitAsync: async () => {},
    hasAncestor: () => true,
    isAncestor: () => {},
    isAncestorAsync: async () => {},
    inspect: () => [],
    inspectAsync: async () => [],
    stack: (cand: { claim: { number: number } }) => stackByIssue.get(cand.claim.number) ?? String(++stackSeq).padStart(40, '9'),
    stage: () => {},
    prune: () => true,
    listCheckRefs: () => [],
    listBranchNumbers: () => [],
    advance: () => {},
    assembleTrain: () => '9'.repeat(40),
    verifyMergeTreeMatches: () => true,
    anchorSpeculativeBase: (_t: string, h: string) => h,
    pushNewBranch: () => {},
    deleteRemoteBranch: () => true,
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
  }

  await runIntegrate(queue, mockGit as never, async () => {}, {
    pipelineDepth: 3,
    maxBatchSize: 3,
    maxAutoRework: 2,
    targetChecks: async () => ({ sha: tip, state: 'pending' }),
  })
  const b1684 = queue.batches().find((b) => b.state === 'checking' && b.issues.includes(1684))!
  const b1686 = queue.batches().find((b) => b.state === 'checking' && b.issues.includes(1686))!
  assert.ok(b1684 && b1686, 'both bisect halves staged on tip')
  assert.equal(b1684.reproHint, undefined, 'clean sibling #1684 gets no reproHint')
  assert.equal(b1686.reproHint?.gate, 'review', 'suspect #1686 gets review reproHint')
  assert.equal(b1686.reproHint?.test, 'once signal re-emit')
  assert.deepEqual(b1686.reproHint?.matchedIssues, [1686])
  assert.equal(queue.list().find((c) => c.id === id1685)?.state, 'queued', '#1685 stays queued during branching bisect fork')

  // Status clearly reports heldGatesForRepro on suspect #1686.
  const stFork = queue.status()
  const st1686 = stFork.batches.find((b) => b.id === b1686.id)!
  assert.deepEqual(st1686.heldGatesForRepro, ['linux', 'macos', 'windows'])

  // Expensive OS gate (macos) targeting suspect #1686 MUST wait while review reproHint is pending!
  const blockedOsTake = takeCandidate(queue, 'host-d-1@u5', '66666666-3333-4333-8333-333333331686', ['macos'], undefined, undefined, {
    targetHead: b1686.head,
  })
  assert.equal(blockedOsTake.next, 'wait', 'expensive OS gate must not start on suspect #1686 before review repro runs')

  // Meanwhile clean sibling #1684 runs all 3 OS/review gates in parallel immediately (3/4 pass, macos pending)!
  const cleanLin = takeCandidate(queue, 'host-b-2@u6', '66666666-3333-4333-8333-333333331684', ['linux'])
  assert.equal(cleanLin.next, 'verify')
  if (cleanLin.next === 'verify') {
    assert.equal(cleanLin.candidate?.head, b1684.head)
    assert.equal('bisectReproHint' in (cleanLin.candidate ?? {}), false)
    queue.report('host-b-2@u6', cleanLin.check.fence, b1684.head, 'pass', 10, 'linux ok')
  }
  const cleanWin = takeCandidate(queue, 'host-c-1@u7', '66666666-3333-4333-8333-333333331685', ['windows'])
  assert.equal(cleanWin.next, 'verify')
  if (cleanWin.next === 'verify') {
    assert.equal(cleanWin.candidate?.head, b1684.head)
    queue.report('host-c-1@u7', cleanWin.check.fence, b1684.head, 'pass', 10, 'windows ok')
  }
  const cleanRev = takeCandidate(queue, 'host-c-2@u8', '66666666-3333-4333-8333-333333331687', ['review'], undefined, undefined, {
    targetHead: b1684.head,
  })
  assert.equal(cleanRev.next, 'verify')
  if (cleanRev.next === 'verify') queue.report('host-c-2@u8', cleanRev.check.fence, b1684.head, 'pass', 4, 'review ok')

  // Suspect #1686 receives review + bisectReproHint -> reproduces the exact defect immediately with ZERO OS gates run!
  const suspectRev = takeCandidate(queue, 'host-b-3@u9', '66666666-3333-4333-8333-333333331688', ['review'], undefined, undefined, {
    targetHead: b1686.head,
  })
  assert.equal(suspectRev.next, 'verify')
  assert.equal(suspectRev.next === 'verify' && suspectRev.candidate?.bisectReproHint?.test, 'once signal re-emit')
  assert.equal(suspectRev.next === 'verify' && suspectRev.candidate?.bisectReproHint?.location, 'packages/signals/once.ts:42')
  if (suspectRev.next === 'verify') {
    queue.report('host-b-3@u9', suspectRev.check.fence, b1686.head, 'blocked', 1, 'reproduced once signal bug on #1686 alone', {
      failure: { class: 'defect', test: 'once signal re-emit', location: 'packages/signals/once.ts:42' },
    })
  }
  assert.equal(
    queue.receipts().some((r) => r.id === b1686.id && r.gate !== 'review'),
    false,
    'zero expensive OS checks were ever wasted on faulty #1686',
  )

  // Cycle 2: #1686 is isolated & auto-requeued (withdrawn), pendingBisects=0, single healthy survivor #1684 (3/4 pass)
  // forms a non-branching linear chain on tip -> queued #1685 MUST now stage immediately behind #1684!
  await runIntegrate(queue, mockGit as never, async () => {}, {
    pipelineDepth: 3,
    maxBatchSize: 3,
    maxAutoRework: 2,
    targetChecks: async () => ({ sha: tip, state: 'pending' }),
  })
  assert.equal(queue.list().find((c) => c.id === id1686)?.state, 'withdrawn', '#1686 isolated & auto-reworked')
  const b1685 = queue.batches().find((b) => b.state === 'checking' && b.issues.includes(1685))
  assert.ok(b1685, 'queued #1685 stages immediately behind single healthy surviving bisect batch #1684')
  assert.equal(b1685.parent, b1684.head, '#1685 stacks cleanly onto surviving #1684')

  // Part 2: Prove zero SHA pass reuse AND unconfirmed-suspect linear guard:
  // In a fresh DB, when suspect #1686 is the ONLY surviving bisect batch with pending reproHint (review),
  // #1685 MUST NOT stack behind unconfirmed #1686; and once review PASSES on #1686's new SHA,
  // ALL remaining OS gates (linux/macos/windows) unlock fresh on #1686 AND #1685 can stage!
  {
    const db2 = new DatabaseSync(':memory:')
    t.after(() => db2.close())
    const jobs2 = reservations(db2, repo)
    const q2 = makeCandidates(db2, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
    const cS = jobs2.claim([t1686 as never], 1686, 'host-a-1@u1', '77777777-1111-4111-8111-111111111686', 'rev-1686', t1686.scope)
    const idS = q2.submit(cS, head1686, tip, { core: false, files: ['packages/signals/once.ts'] })
    const cQ = jobs2.claim([t1685 as never], 1685, 'host-a-3@u3', '77777777-1111-4111-8111-111111111685', 'rev-1685', t1685.scope)
    const idQ = q2.submit(cQ, head1685, tip, { core: false, files: ['packages/ui/button.ts'] })
    const bS = q2.stageBatch({
      candidateIds: [idS],
      parent: tip,
      head: head1686,
      commits: { [idS]: head1686 },
      core: false,
      bisectOf: 'old-combo',
      reproHint: {
        gate: 'review',
        failedBatchId: 'old-combo',
        failedBatchHead: headCombo,
        test: 'once signal re-emit',
        location: 'packages/signals/once.ts:42',
        matchedFiles: ['packages/signals/once.ts'],
        matchedIssues: [1686],
      },
    })
    // Before review passes on suspect bS: #1685 stays queued (do not stack onto unconfirmed suspect!)
    await runIntegrate(q2, mockGit as never, async () => {}, {
      pipelineDepth: 3,
      maxBatchSize: 3,
      targetChecks: async () => ({ sha: tip, state: 'pending' }),
    })
    assert.equal(q2.list().find((c) => c.id === idQ)?.state, 'queued', 'queued #1685 does not stack onto unconfirmed suspect bisect')

    // Now review PASSES on bS's new SHA -> linux/macos/windows all unlock fresh AND #1685 stages behind bS!
    const revPass = takeCandidate(q2, 'host-b-1@u4', '77777777-2222-4222-8222-222222221686', ['review'])
    assert.equal(revPass.next, 'verify')
    if (revPass.next === 'verify') q2.report('host-b-1@u4', revPass.check.fence, bS.head, 'pass', 5, 'review passed on isolated SHA')
    const macAfterPass = takeCandidate(q2, 'host-d-1@u5', '77777777-3333-4333-8333-333333331686', ['macos'])
    assert.equal(macAfterPass.next, 'verify', 'OS gate unlocks fresh on exact new SHA once reproHint gate passes')
    assert.deepEqual(q2.missingFor(bS), ['linux', 'macos', 'windows'], 'no pass evidence reused from old combo SHA')
    await runIntegrate(q2, mockGit as never, async () => {}, {
      pipelineDepth: 3,
      maxBatchSize: 3,
      targetChecks: async () => ({ sha: tip, state: 'pending' }),
    })
    assert.equal(
      q2.batches().some((b) => b.state === 'checking' && b.parent === bS.head && b.issues.includes(1685)),
      true,
      'once reproHint gate passes, #1685 stages behind confirmed linear survivor',
    )
  }
})

test('bisect reproHint and linear survivor fail-closed edge cases: pending-main filter, dashboard/metrics visibility, recover, pipelineDepth=1, and 4th-gate failure', async (t) => {
  const { candidates: makeCandidates, takeCandidate } = await import('../candidates.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { integrate: runIntegrate } = await import('../landing.ts')
  const { reservations } = await import('../queue.ts')

  const repo = 'acme/widget'
  const tip = 'a'.repeat(40)
  const makeTicket = (number: number, paths: string[]) => ({
    repo,
    number,
    url: `https://github.com/${repo}/issues/${number}`,
    title: `Issue #${number}`,
    revision: `rev-${number}`,
    stage: 'Todo',
    githubStatus: 'Todo',
    stateReason: null,
    workflow: 'ready' as const,
    assign: null,
    scope: { paths, devices: [], dependsOn: [] },
    group: 'Open' as const,
    labels: ['bakery:ready'],
    priority: 'P1',
    owners: [],
    parent: null,
    children: 0,
  })
  const makeMockGit = (stackFn: (cand: { claim: { number: number } }, parent: string) => string) => ({
    tip: () => tip,
    tipAsync: async () => tip,
    anchorTip: () => {},
    anchorTipIfNewerAsync: async () => {},
    cleanupStaleTmpPacks: () => [],
    fetchCommit: () => {},
    ensureLocalCommit: () => {},
    ensureLocalCommitAsync: async () => {},
    hasAncestor: () => true,
    isAncestor: () => {},
    isAncestorAsync: async () => {},
    inspect: () => [],
    inspectAsync: async () => [],
    stack: stackFn,
    stage: () => {},
    prune: () => true,
    listCheckRefs: () => [],
    listBranchNumbers: () => [],
    advance: () => {},
    assembleTrain: () => 'f'.repeat(40),
    verifyMergeTreeMatches: () => true,
    anchorSpeculativeBase: (_t: string, h: string) => h,
    pushNewBranch: () => {},
    deleteRemoteBranch: () => true,
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
  })

  // 1 & 2 & 4: Pending-main mainBatchFilter (`unclaimed.length > 1`), dashboard dispatchPlan/visibility,
  // queue.metrics() heldVerifications/bottleneck, targetHead wait reason, and release/recover keeping OS gates held.
  {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const jobs = reservations(db, repo)
    const q = makeCandidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })

    const t1686 = makeTicket(1686, ['packages/signals/once.ts'])
    const t1684 = makeTicket(1684, ['packages/docs/guide.md'])
    const head1686 = '1'.repeat(39) + '6'
    const head1684 = '1'.repeat(39) + '4'
    const c1686 = jobs.claim([t1686 as never], 1686, 'host-a-1@u1', '88888888-1111-4111-8111-111111111686', 'rev-1686', t1686.scope)
    const id1686 = q.submit(c1686, head1686, tip, { core: false, files: ['packages/signals/once.ts'] })
    const c1684 = jobs.claim([t1684 as never], 1684, 'host-a-2@u2', '88888888-1111-4111-8111-111111111684', 'rev-1684', t1684.scope)
    const id1684 = q.submit(c1684, head1684, tip, { core: false, files: ['packages/docs/guide.md'] })

    const b1686 = q.stageBatch({
      candidateIds: [id1686],
      parent: tip,
      head: head1686,
      commits: { [id1686]: head1686 },
      core: false,
      bisectOf: 'combo-1',
      reproHint: {
        gate: 'review',
        failedBatchId: 'combo-1',
        failedBatchHead: '9'.repeat(40),
        test: 'once signal re-emit',
        location: 'packages/signals/once.ts:42',
        matchedFiles: ['packages/signals/once.ts'],
        matchedIssues: [1686],
      },
    })

    // Metrics with ONLY suspect #1686 active: review is runnableWaiting=1, OS gates are heldWaiting=1 with bisect_repro_pending,
    // and bottleneck MUST point to review (not linux!).
    const mOnlySuspect = q.metrics()
    assert.equal(mOnlySuspect.gates.review.runnableWaiting, 1)
    assert.equal(mOnlySuspect.gates.review.heldWaiting, 0)
    assert.equal(mOnlySuspect.gates.linux.runnableWaiting, 0)
    assert.equal(mOnlySuspect.gates.linux.heldWaiting, 1)
    assert.equal(mOnlySuspect.gates.macos.heldWaiting, 1)
    assert.equal(mOnlySuspect.gates.windows.heldWaiting, 1)
    assert.equal(mOnlySuspect.heldVerifications.batches, 1)
    assert.equal(mOnlySuspect.heldVerifications.totalChecks, 3)
    assert.deepEqual(mOnlySuspect.heldVerifications.byGate, { linux: 1, macos: 1, windows: 1 })
    assert.ok(mOnlySuspect.heldVerifications.reasons.includes('bisect_repro_pending'))
    assert.match(mOnlySuspect.bottleneck, /^review verification/)

    // Now stage clean sibling #1684 on tip too -> verify dashboard() under main='pending' (!ownPendingLanding):
    // - #1686 schedules ONLY review (OS gates NOT dispatched, NOT counted in runnableVerifications)
    // - #1684 schedules OS gates in parallel (heldNormalGates did NOT leak from #1686!)
    // - candidates.batches exposes bisectOf, reproHint, heldGatesForRepro
    const b1684 = q.stageBatch({
      candidateIds: [id1684],
      parent: tip,
      head: head1684,
      commits: { [id1684]: head1684 },
      core: false,
      bisectOf: 'combo-1',
    })
    const st = q.status()
    const directSnap = {
      ...st,
      metrics: q.metrics(),
      slots: [
        { slot: 'host-b-1@u3', roles: ['review', 'linux'], active: 0, revoked: false, lastSeen: Date.now() },
        { slot: 'host-c-1@u4', roles: ['macos', 'review'], active: 0, revoked: false, lastSeen: Date.now() },
        { slot: 'host-d-1@u5', roles: ['windows', 'review'], active: 0, revoked: false, lastSeen: Date.now() },
        { slot: 'host-e-1@u6', roles: ['review'], active: 0, revoked: false, lastSeen: Date.now() },
      ],
      continuousLanding: false,
    } as never
    const board = dashboard(
      repo,
      'local-coordinator-only',
      { branch: 'main', main: { sha: tip, state: 'pending', count: 5, problems: [] }, truncated: false, pulls: [] as never },
      [],
      [],
      4,
      [],
      null,
      [],
      directSnap,
    )
    // runnableVerifications = 3 preliminary gates for clean #1684 (1 final gate reserved under continuousLanding=false pending main)
    // + 1 repro gate (review) for suspect #1686 = 4 (NOT 5 and NOT 8!).
    assert.equal(board.recovery.saturation.runnableVerifications, 4)
    const dp = board.recovery.saturation.dispatchPlan ?? []
    assert.equal(
      dp.some((d) => d.ref === '#1686' && d.gate !== 'review'),
      false,
      'dashboard must never dispatch held OS gates for suspect #1686',
    )
    assert.ok(dp.some((d) => d.ref === '#1686' && d.gate === 'review'), 'suspect #1686 schedules review under pending main')
    assert.ok(dp.some((d) => d.ref === '#1684' && d.gate === 'linux'), 'clean sibling #1684 schedules linux in parallel')
    assert.ok(dp.some((d) => d.ref === '#1684' && d.gate === 'macos'), 'clean sibling #1684 schedules macos in parallel')
    assert.ok(dp.some((d) => d.ref === '#1684' && d.gate === 'windows'), 'clean sibling #1684 schedules windows in parallel')
    const proj1686 = board.recovery.candidates.batches.find((b) => b.id === b1686.id)!
    assert.equal(proj1686.bisectOf, 'combo-1')
    assert.equal(proj1686.reproHint?.gate, 'review')
    assert.deepEqual(proj1686.heldGatesForRepro, ['linux', 'macos', 'windows'])
    assert.equal(proj1686.heldForMainCi, false)

    // Pending-main mainBatchFilter (`unclaimed.length > 1`) MUST allow claiming review on suspect #1686!
    const pendingMainBatchFilter = (b: { repair?: boolean }, unclaimed: readonly string[]) =>
      !b.repair && unclaimed.length > 1
    const osWait = takeCandidate(
      q,
      'host-c-1@u4',
      '88888888-2222-4222-8222-222222221686',
      ['macos'],
      pendingMainBatchFilter as never,
      undefined,
      { targetHead: b1686.head },
    )
    assert.equal(osWait.next, 'wait')
    if (osWait.next === 'wait') {
      assert.match(osWait.reason ?? '', /Held for fail-fast bisect repro on gate "review"/)
    }
    const revClaim = takeCandidate(
      q,
      'host-e-1@u6',
      '88888888-3333-4333-8333-333333331686',
      ['review'],
      pendingMainBatchFilter as never,
      undefined,
      { targetHead: b1686.head },
    )
    assert.equal(revClaim.next, 'verify', 'pending-main filter must NOT starve reproHint.gate as fake final gate')
    if (revClaim.next === 'verify') {
      assert.equal(revClaim.candidate?.bisectReproHint?.gate, 'review')
      // Release/recover review without verdict -> OS gates stay held AND review is re-claimable with bisectReproHint!
      q.recover('host-e-1@u6', revClaim.check.request)
    }
    const osStillHeld = takeCandidate(
      q,
      'host-c-1@u4',
      '88888888-4444-4444-8444-444444441686',
      ['macos'],
      pendingMainBatchFilter as never,
      undefined,
      { targetHead: b1686.head },
    )
    assert.equal(osStillHeld.next, 'wait', 'OS gates stay held after review is released without verdict')
    const revReclaim = takeCandidate(
      q,
      'host-e-1@u6',
      '88888888-5555-4555-8555-555555551686',
      ['review'],
      pendingMainBatchFilter as never,
      undefined,
      { targetHead: b1686.head },
    )
    assert.equal(revReclaim.next, 'verify', 'review re-claimable after release')
    if (revReclaim.next === 'verify') {
      assert.equal(revReclaim.candidate?.bisectReproHint?.test, 'once signal re-emit')
      q.report('host-e-1@u6', revReclaim.check.fence, b1686.head, 'pass', 4, 'review passed')
    }
    // Pass linux & macos so only 1 gate (windows) truly remains -> pending-main final-gate hold STILL triggers!
    const lPass = takeCandidate(q, 'host-b-1@u3', '88888888-6666-4666-8666-666666661686', ['linux'], pendingMainBatchFilter as never, undefined, { targetHead: b1686.head })
    assert.equal(lPass.next, 'verify')
    if (lPass.next === 'verify') q.report('host-b-1@u3', lPass.check.fence, b1686.head, 'pass', 4, 'linux ok')
    const mPass = takeCandidate(q, 'host-c-1@u4', '88888888-7777-4777-8777-777777771686', ['macos'], pendingMainBatchFilter as never, undefined, { targetHead: b1686.head })
    assert.equal(mPass.next, 'verify')
    if (mPass.next === 'verify') q.report('host-c-1@u4', mPass.check.fence, b1686.head, 'pass', 4, 'macos ok')
    const finalGateHeld = takeCandidate(q, 'host-d-1@u5', '88888888-8888-4888-8888-888888881686', ['windows'], pendingMainBatchFilter as never, undefined, { targetHead: b1686.head })
    assert.equal(finalGateHeld.next, 'wait', 'final-gate hold still triggers once only 1 gate truly remains')
    assert.ok(b1684.id)
  }

  // 3: deriveHalfReproHint fail-closed negatives
  for (const scenario of [
    'non_defect',
    'predecessor_sha',
    'empty_sibling_footprint',
    'root_sibling_scope',
    'glob_sibling_scope',
    'overlapping_sibling',
  ] as const) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const jobs = reservations(db, repo)
    const q = makeCandidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })

    const tA = makeTicket(101, ['packages/signals/once.ts'])
    const tB = makeTicket(102, ['packages/docs/guide.md'])
    const cA = jobs.claim([tA as never], 101, 'host-a-1@u1', '99999999-1111-4111-8111-111111110101', 'rev-101', tA.scope)
    const idA = q.submit(cA, '2'.repeat(39) + '1', tip, { core: false, files: ['packages/signals/once.ts'] })
    const cB = jobs.claim([tB as never], 102, 'host-a-2@u2', '99999999-1111-4111-8111-111111110102', 'rev-102', tB.scope)
    const idB = q.submit(cB, '2'.repeat(39) + '2', tip, {
      core: false,
      files: scenario === 'overlapping_sibling' ? ['packages/signals/once.ts'] : ['packages/docs/guide.md'],
    })
    if (
      scenario === 'empty_sibling_footprint' ||
      scenario === 'root_sibling_scope' ||
      scenario === 'glob_sibling_scope' ||
      scenario === 'overlapping_sibling'
    ) {
      const row = db.prepare('SELECT payload FROM candidates WHERE repo=? AND id=?').get(repo, idB) as { payload: string }
      const parsed = JSON.parse(row.payload)
      if (scenario === 'empty_sibling_footprint') {
        parsed.claim.scope.paths = []
        parsed.files = []
      } else if (scenario === 'root_sibling_scope') {
        parsed.claim.scope.paths = ['.']
      } else if (scenario === 'glob_sibling_scope') {
        parsed.claim.scope.paths = ['packages/**']
      } else if (scenario === 'overlapping_sibling') {
        parsed.claim.scope.paths = ['packages/signals/once.ts']
      }
      db.prepare('UPDATE candidates SET payload=? WHERE repo=? AND id=?').run(JSON.stringify(parsed), repo, idB)
    }
    const bCombo = q.stageBatch({
      candidateIds: [idA, idB],
      parent: tip,
      head: '2'.repeat(39) + '0',
      commits: { [idA]: '2'.repeat(39) + '1', [idB]: '2'.repeat(39) + '0' },
      core: false,
    })
    const rev = q.take('host-b-1@u3', '99999999-2222-4222-8222-222222220101', ['review'])!
    q.report('host-b-1@u3', rev.fence, bCombo.head, 'blocked', 1, 'blocked', {
      failure: {
        class: scenario === 'non_defect' ? 'environment' : 'defect',
        test: 'once signal re-emit',
        location: 'packages/signals/once.ts:42',
        ...(scenario === 'predecessor_sha' ? { predecessorSha: tip } : {}),
      },
    })
    const res = q.bisect(bCombo.id)
    assert.equal(res.action, 'bisected', `scenario ${scenario} bisects`)
    const groups = q.bisects()
    assert.equal(
      groups.every((g) => g.reproHint === undefined),
      true,
      `scenario ${scenario} must fail closed with no reproHint`,
    )
  }

  // 5: pipelineDepth=1 bisect ordering (innocent #1684 stages first, suspect #1686 waits in pendingBisects, #1685 stays blocked)
  {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const jobs = reservations(db, repo)
    const q = makeCandidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
    const t1686 = makeTicket(1686, ['packages/signals/once.ts'])
    const t1684 = makeTicket(1684, ['packages/docs/guide.md'])
    const t1685 = makeTicket(1685, ['packages/ui/button.ts'])
    const c1686 = jobs.claim([t1686 as never], 1686, 'host-a-1@u1', 'aaaaaaaa-1111-4111-8111-111111111686', 'rev-1686', t1686.scope)
    const id1686 = q.submit(c1686, '3'.repeat(39) + '6', tip, { core: false, files: ['packages/signals/once.ts'] })
    const c1684 = jobs.claim([t1684 as never], 1684, 'host-a-2@u2', 'aaaaaaaa-1111-4111-8111-111111111684', 'rev-1684', t1684.scope)
    const id1684 = q.submit(c1684, '3'.repeat(39) + '4', tip, { core: false, files: ['packages/docs/guide.md'] })
    const c1685 = jobs.claim([t1685 as never], 1685, 'host-a-3@u3', 'aaaaaaaa-1111-4111-8111-111111111685', 'rev-1685', t1685.scope)
    const id1685 = q.submit(c1685, '3'.repeat(39) + '5', tip, { core: false, files: ['packages/ui/button.ts'] })
    const bCombo = q.stageBatch({
      candidateIds: [id1686, id1684],
      parent: tip,
      head: '3'.repeat(39) + '0',
      commits: { [id1686]: '3'.repeat(39) + '6', [id1684]: '3'.repeat(39) + '0' },
      core: false,
    })
    const rev = q.take('host-b-1@u4', 'aaaaaaaa-2222-4222-8222-222222221686', ['review'])!
    q.report('host-b-1@u4', rev.fence, bCombo.head, 'blocked', 1, 'once bug', {
      failure: { class: 'defect', test: 'once', location: 'packages/signals/once.ts:42' },
    })
    let seq = 0
    await runIntegrate(
      q,
      makeMockGit(() => String(++seq).padStart(40, '4')) as never,
      async () => {},
      { pipelineDepth: 1, maxBatchSize: 3, targetChecks: async () => ({ sha: tip, state: 'pending' }) },
    )
    const active = q.batches().filter((b) => b.state === 'checking')
    assert.equal(active.length, 1, 'pipelineDepth=1 stages only 1 bisect group')
    assert.deepEqual(active[0].issues, [1684], 'innocent #1684 stages first ahead of suspect #1686')
    assert.equal(q.bisects().length, 1, 'suspect #1686 remains in pendingBisects')
    assert.equal(q.bisects()[0].reproHint?.gate, 'review')
    assert.equal(q.list().find((c) => c.id === id1685)?.state, 'queued', 'queued #1685 stays blocked while pendingBisects > 0')
  }

  // 6: Multi-level chain (tip -> verified B0 -> [#1686, #1684]) + surviving #1684 failing 4th gate after #1685 stages
  // and passes a gate on #1684.head -> #1685 supersedes cleanly onto B0 with zero SHA pass reuse!
  {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const jobs = reservations(db, repo)
    const q = makeCandidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })

    const tB0 = makeTicket(1680, ['packages/base/init.ts'])
    const t1686 = makeTicket(1686, ['packages/signals/once.ts'])
    const t1684 = makeTicket(1684, ['packages/docs/guide.md'])
    const t1685 = makeTicket(1685, ['packages/ui/button.ts'])

    const cB0 = jobs.claim([tB0 as never], 1680, 'host-a-0@u0', 'bbbbbbbb-1111-4111-8111-111111111680', 'rev-1680', tB0.scope)
    const idB0 = q.submit(cB0, '5'.repeat(39) + '0', tip, { core: false, files: ['packages/base/init.ts'] })
    const c1686 = jobs.claim([t1686 as never], 1686, 'host-a-1@u1', 'bbbbbbbb-1111-4111-8111-111111111686', 'rev-1686', t1686.scope)
    const id1686 = q.submit(c1686, '5'.repeat(39) + '6', tip, { core: false, files: ['packages/signals/once.ts'] })
    const c1684 = jobs.claim([t1684 as never], 1684, 'host-a-2@u2', 'bbbbbbbb-1111-4111-8111-111111111684', 'rev-1684', t1684.scope)
    const id1684 = q.submit(c1684, '5'.repeat(39) + '4', tip, { core: false, files: ['packages/docs/guide.md'] })
    const c1685 = jobs.claim([t1685 as never], 1685, 'host-a-3@u3', 'bbbbbbbb-1111-4111-8111-111111111685', 'rev-1685', t1685.scope)
    const id1685 = q.submit(c1685, '5'.repeat(39) + '5', tip, { core: false, files: ['packages/ui/button.ts'] })

    // B0 sits verified on tip (all 4 gates pass, held on pending main CI).
    const b0 = q.stageBatch({
      candidateIds: [idB0],
      parent: tip,
      head: '6'.repeat(39) + '0',
      commits: { [idB0]: '6'.repeat(39) + '0' },
      core: false,
    })
    for (const [idx, g] of (['review', 'linux', 'macos', 'windows'] as const).entries()) {
      const r = q.take(`host-v-${idx}@uv${idx}`, `bbbbbbbb-2222-4222-8222-22222222000${idx}`, [g])!
      q.report(`host-v-${idx}@uv${idx}`, r.fence, b0.head, 'pass', 4, `${g} ok`)
    }

    // Speculative combo [#1686, #1684] sits on verified B0 and fails review on #1686's file.
    const bCombo = q.stageBatch({
      candidateIds: [id1686, id1684],
      parent: b0.head,
      head: '6'.repeat(39) + 'c',
      commits: { [id1686]: '6'.repeat(39) + '6', [id1684]: '6'.repeat(39) + 'c' },
      core: false,
    })
    const revCombo = q.take('host-b-1@u4', 'bbbbbbbb-3333-4333-8333-333333331686', ['review'])!
    q.report('host-b-1@u4', revCombo.fence, bCombo.head, 'blocked', 1, 'once bug', {
      failure: { class: 'defect', test: 'once', location: 'packages/signals/once.ts:42' },
    })

    let seq = 0
    const mockGit = makeMockGit((cand, parent) => `${parent.slice(0, 2)}${cand.claim.number}${String(++seq).padStart(34, '7')}`)

    // Step A: Bisect on verified B0.head -> fork [#1684, #1686] on B0.head keeps #1685 queued.
    await runIntegrate(q, mockGit as never, async () => {}, {
      pipelineDepth: 4,
      maxBatchSize: 3,
      maxAutoRework: 2,
      targetChecks: async () => ({ sha: tip, state: 'pending' }),
    })
    const b1684 = q.batches().find((b) => b.state === 'checking' && b.issues.includes(1684))!
    const b1686 = q.batches().find((b) => b.state === 'checking' && b.issues.includes(1686))!
    assert.equal(b1684.parent, b0.head)
    assert.equal(b1686.parent, b0.head)
    assert.equal(q.list().find((c) => c.id === id1685)?.state, 'queued', 'fork on B0 blocks #1685')

    // Step B: #1686 fails review and is withdrawn -> linear chain tip -> B0 -> #1684 lets #1685 stage onto #1684!
    const rev1686 = q.take('host-b-2@u5', 'bbbbbbbb-4444-4444-8444-444444441686', ['review'], undefined, undefined, {
      targetHead: b1686.head,
    })!
    q.report('host-b-2@u5', rev1686.fence, b1686.head, 'blocked', 1, 'confirmed bug')
    await runIntegrate(q, mockGit as never, async () => {}, {
      pipelineDepth: 4,
      maxBatchSize: 3,
      maxAutoRework: 2,
      targetChecks: async () => ({ sha: tip, state: 'pending' }),
    })
    const b1685First = q.batches().find((b) => b.state === 'checking' && b.issues.includes(1685))!
    assert.ok(b1685First, '#1685 stages onto surviving #1684 in multi-level linear chain tip -> B0 -> #1684')
    assert.equal(b1685First.parent, b1684.head)

    // Pass review on #1685First (on #1684.head), then have #1684 fail its 4th gate (macos)!
    const r1685 = q.take('host-b-3@u6', 'bbbbbbbb-5555-4555-8555-555555551685', ['review'], undefined, undefined, {
      targetHead: b1685First.head,
    })!
    q.report('host-b-3@u6', r1685.fence, b1685First.head, 'pass', 4, 'review ok on #1684.head')
    const m1684 = q.take('host-c-1@u7', 'bbbbbbbb-6666-4666-8666-666666661684', ['macos'], undefined, undefined, {
      targetHead: b1684.head,
    })!
    q.report('host-c-1@u7', m1684.fence, b1684.head, 'blocked', 1, 'macos defect on #1684')

    // Step C: #1684 isolates & supersedes downstream #1685First; #1685 restages fresh onto B0.head with ZERO SHA pass reuse!
    await runIntegrate(q, mockGit as never, async () => {}, {
      pipelineDepth: 4,
      maxBatchSize: 3,
      maxAutoRework: 2,
      targetChecks: async () => ({ sha: tip, state: 'pending' }),
    })
    assert.equal(q.batches().find((b) => b.id === b1685First.id)?.state, 'superseded')
    const b1685Second = q.batches().find((b) => b.state === 'checking' && b.issues.includes(1685))!
    assert.ok(b1685Second, '#1685 restages cleanly onto B0 after surviving #1684 fails its 4th gate')
    assert.notEqual(b1685Second.id, b1685First.id)
    assert.notEqual(b1685Second.head, b1685First.head)
    assert.equal(b1685Second.parent, b0.head)
    assert.deepEqual(
      q.missingFor(b1685Second),
      ['review', 'linux', 'macos', 'windows'],
      'zero SHA pass reuse after surviving bisect parent fails 4th gate',
    )
  }
})

test('unique direct-repair idle-PR overlap deadlock breaker (#1695 vs #1359/#1360): fail-closed guards, atomic race recheck, reverse lock, and post-repair PR re-verification', async (t) => {
  const { dashboard } = await import('../coordinator.ts')
  const { inspections } = await import('../inspection.ts')
  const { evaluateBakeryPullAuthority, recordPullVerdict } = await import('../pullAuthority.ts')
  const { effectiveLinksForUniqueDirectRepair, pullLinks, reservations } = await import('../queue.ts')

  const repo = 'acme/widget'
  const failingSha = '2295787b11111111111111111111111111111111'
  const healedMainSha = '9995787b22222222222222222222222222222222'
  const pr1360Head = 'e9deb8e753a2a48f6b8006a0a05c77cf2eaa9153'
  const pr1359Head = 'bc4f62063725c915d96e2a8f6a8e880802fd515a'
  const sharedPath = 'native/uikit-tests/HiddenBarBackSwipeTests.swift'

  const makeRepairIssue = (number: number, sha = failingSha, overrides?: Record<string, unknown>) => ({
    repo,
    number,
    url: `https://github.com/${repo}/issues/${number}`,
    title: `Repair failing iOS assertions #${number}`,
    revision: `rev-${number}`,
    stage: 'Todo',
    githubStatus: 'Todo',
    stateReason: null,
    workflow: 'ready' as const,
    assign: null,
    scope: {
      paths: [sharedPath],
      devices: [],
      dependsOn: [],
      repair: {
        failingSha: sha,
        repro: 'xcodebuild test HiddenBarBackSwipeTests',
        verify: 'xcodebuild test HiddenBarBackSwipeTests',
      },
    },
    group: 'Open' as const,
    labels: ['bakery:ready', 'bakery:repair'],
    priority: 'P0',
    owners: [],
    parent: null,
    children: 0,
    ...overrides,
  })

  const pr1359 = {
    number: 1359,
    title: 'fix: swipe back',
    url: `https://github.com/${repo}/pull/1359`,
    author: 'dev1',
    draft: false,
    head: pr1359Head,
    base: failingSha,
    target: 'main',
    source: 'feat/1359',
    labels: [] as string[],
    files: [sharedPath],
    issues: [] as number[],
    ci: 'SUCCESS',
    review: 'REVIEW_REQUIRED',
    failedChecks: [] as string[],
  }
  const pr1360 = {
    number: 1360,
    title: 'feat: stack nav',
    url: `https://github.com/${repo}/pull/1360`,
    author: 'dev2',
    draft: false,
    head: pr1360Head,
    base: failingSha,
    target: 'main',
    source: 'feat/1360',
    labels: [] as string[],
    files: [sharedPath, 'native/ios/Sources/Screen1360.swift'],
    issues: [] as number[],
    ci: 'FAILURE',
    review: 'REVIEW_REQUIRED',
    failedChecks: ['CI'],
  }

  const issue1695 = makeRepairIssue(1695)
  const pullsByNum = new Map([
    [1359, { labels: pr1359.labels, labelsVerified: true }],
    [1360, { labels: pr1360.labels, labelsVerified: true }],
  ])
  const linked = pullLinks([pr1359, pr1360], [issue1695 as never])
  assert.deepEqual(linked.get(1695), { direct: [], possible: [1359, 1360] })

  const baseInput = () => ({
    rows: [issue1695 as never],
    linked,
    pullsByNumber: pullsByNum,
    mainFailed: true,
    failingSha,
    repairMode: 'direct' as 'direct' | 'pull_request',
    openRepairPullsCount: 0,
    activeTrain: false,
    claims: [] as never[],
    activePullEditLocks: [] as { number: number; paths: string[] }[],
    activePullInspectionNumbers: new Set<number>(),
    activeSlicePullNumbers: new Set<number>(),
    activeCandidateChecksOnOtherBatches: false,
    isRepairEligible: (r: { labels: string[]; scope?: { paths: string[]; repair?: { failingSha: string; repro?: string; verify?: string } } }, sha: string) =>
      r.labels.includes('bakery:repair') &&
      Boolean(r.scope?.paths.length) &&
      r.scope?.repair?.failingSha.toLowerCase() === sha.toLowerCase() &&
      Boolean(r.scope?.repair?.repro && r.scope?.repair?.verify),
    isRepairPullLabels: (labels: readonly string[]) => labels.some((l) => l === 'bakery:repair' || l === 'queue: repair'),
  })

  // 1. Happy path: sole failingSha-bound direct repair bypasses idle non-repair PR `possible` overlap (#1359, #1360).
  const ok = effectiveLinksForUniqueDirectRepair(baseInput())
  assert.equal(ok.linked.has(1695), false)
  assert.deepEqual(ok.bypassed, {
    issue: 1695,
    failingSha,
    idleOverlapPulls: [1359, 1360],
    reverifyPullsAfterLanding: true,
  })

  // 2. Every single fail-closed precondition MUST block the bypass!
  const failCases: [string, Partial<ReturnType<typeof baseInput>>][] = [
    ['main not failed', { mainFailed: false }],
    ['repairMode pull_request', { repairMode: 'pull_request' }],
    ['open repair PR exists', { openRepairPullsCount: 1 }],
    ['active train running', { activeTrain: true }],
    ['active check on another batch', { activeCandidateChecksOnOtherBatches: true }],
    ['two competing repair issues (non-unique)', { rows: [issue1695 as never, makeRepairIssue(1696) as never] }],
    ['wrong failingSha', { rows: [makeRepairIssue(1695, '0'.repeat(40)) as never] }],
    ['direct closing-link PR exists', { linked: new Map([[1695, { direct: [1360], possible: [1359] }]]) }],
    ['overlapping PR carries repair label', { pullsByNumber: new Map([[1359, { labels: [], labelsVerified: true }], [1360, { labels: ['bakery:repair'], labelsVerified: true }]]) }],
    ['overlapping PR labels unverified', { pullsByNumber: new Map([[1359, { labels: [], labelsVerified: true }], [1360, { labels: [], labelsVerified: false }]]) }],
    ['active pull_edit on #1360', { activePullEditLocks: [{ number: 1360, paths: [sharedPath] }] }],
    ['active pull_edit on unrelated PR touching same path', { activePullEditLocks: [{ number: 1701, paths: [sharedPath] }] }],
    ['active inspection on #1360', { activePullInspectionNumbers: new Set([1360]) }],
    ['active verification slice on #1360', { activeSlicePullNumbers: new Set([1360]) }],
    ['another active issue reservation exists', { claims: [{ number: 1700, fence: 'f1', owner: 'w1', expires: Date.now() + 60000, scope: { paths: ['other.ts'], devices: [], dependsOn: [] } } as never] }],
    ['another queued candidate exists', { claims: [{ number: 1700, candidate: 'c1', candidateState: 'queued', fence: 'f1', owner: 'w1', expires: Date.now() + 60000, scope: { paths: ['other.ts'], devices: [], dependsOn: [] } } as never] }],
  ]
  for (const [label, patch] of failCases) {
    const res = effectiveLinksForUniqueDirectRepair({ ...baseInput(), ...patch } as never)
    assert.equal(res.bypassed, null, `fail-closed case must block bypass: ${label}`)
    assert.equal(res.linked.has(1695), true, `linked entry preserved for fail-closed case: ${label}`)
  }

  // 3. Dashboard end-to-end: main='failed' unblocks #1695 into ready + dispatchPlan + recovery.repairIdlePullOverlapBypass,
  //    while main='unknown'/'pending'/incomplete/truncated keeps #1695 strictly held!
  const directSnap = {
    batches: [],
    staleChecks: [],
    candidates: [],
    pendingBisects: 0,
    slots: [
      { slot: 'macmini-1@u1', roles: ['build', 'review', 'macos'], active: 0, revoked: false, lastSeen: Date.now() },
      { slot: 'win-sgkang-1@u2', roles: ['build', 'review', 'windows'], active: 0, revoked: false, lastSeen: Date.now() },
    ],
    metrics: {
      queuedCandidates: 0,
      blockedCandidates: 0,
      gates: {},
      heldVerifications: { batches: 0, totalChecks: 0, byGate: {}, reasons: [] },
      bottleneck: 'idle',
      blockers: [],
    },
  } as never
  const makeBoard = (mainState: string, extra?: { incomplete?: boolean; truncated?: boolean; claims?: never[]; records?: never[] }) =>
    dashboard(
      repo,
      'local-coordinator-only',
      {
        branch: 'main',
        main: { sha: failingSha, state: mainState, count: 1, problems: [], ...(extra?.incomplete ? { incomplete: true } : {}) } as never,
        truncated: Boolean(extra?.truncated),
        pulls: [pr1359, pr1360] as never,
      },
      [issue1695 as never],
      extra?.claims ?? [],
      4,
      extra?.records ?? [],
      null,
      [],
      directSnap,
    )

  const redBoard = makeBoard('failed')
  assert.equal(redBoard.ready.some((r) => r.number === 1695), true, '#1695 unblocked into ready on failed main')
  assert.deepEqual(
    (redBoard.recovery as { repairIdlePullOverlapBypass?: { issue: number; idleOverlapPulls: number[]; reverifyPullsAfterLanding: boolean } }).repairIdlePullOverlapBypass,
    { issue: 1695, failingSha, idleOverlapPulls: [1359, 1360], reverifyPullsAfterLanding: true },
  )
  assert.ok(
    redBoard.recovery.saturation.dispatchPlan?.some((d) => d.action === 'build' && d.ref === '#1695' && d.reason === 'isolated_repair_build'),
    'dispatchPlan schedules sole direct repair #1695',
  )

  for (const [desc, state, extra] of [
    ['unknown main', 'unknown', {}],
    ['pending main', 'pending', {}],
    ['incomplete main checks', 'failed', { incomplete: true }],
    ['truncated board', 'failed', { truncated: true }],
  ] as const) {
    const b = makeBoard(state, extra)
    assert.equal(b.ready.some((r) => r.number === 1695), false, `${desc} must keep #1695 held`)
  }

  // 4. SQLite claim + atomic race check + reverse write-lock blocking #1360 edit + post-repair PR invalidation!
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const jobs = reservations(db, repo)
  const ledger = inspections(db, repo)

  // Prior inspection on #1360 at failingSha (completed before repair)
  const priorInspect = ledger.claim(
    { number: 1360, head: pr1360Head, base: failingSha, owner: 'reviewer-1', requestId: '11111111-1111-4111-8111-111111111360' },
    { number: 1360, head: pr1360Head, base: failingSha, target: 'main' },
  )
  ledger.finish(
    { number: 1360, fence: priorInspect.fence, stopped: true, outcome: 'inspected', evidence: 'pre-repair review' },
    { number: 1360, head: pr1360Head, base: failingSha, target: 'main' },
  )

  // Prior Bakery independent approval on #1360 at failingSha (with worker provenance on #1360)
  const prevEdit = ledger.claim(
    { number: 1360, head: pr1360Head, base: failingSha, owner: 'macmini-1@u1', requestId: '22222222-2222-4222-8222-222222221360', mode: 'edit', headRef: 'feat/1360', author: 'dev2', paths: [sharedPath] },
    { number: 1360, head: pr1360Head, base: failingSha, target: 'main', headRef: 'feat/1360', author: 'dev2' },
  )
  ledger.finish(
    { number: 1360, fence: prevEdit.fence, stopped: true, outcome: 'released', evidence: 'stopped before repair' },
    { number: 1360, head: pr1360Head, base: failingSha, target: 'main' },
  )
  const enrolled = [
    { slot: 'macmini-1@u1', roles: ['build', 'review'], device: 'dev-mac', revoked: false },
    { slot: 'win-sgkang-1@u2', roles: ['build', 'review'], device: 'dev-win', revoked: false },
  ]
  const pr1360GreenPreRepair = {
    ...pr1360,
    ci: 'passed',
    mergeable: 'MERGEABLE',
    failedChecks: [] as string[],
    train: { fast: 'passed', scope: 'full', deferred: false, complete: true, policyGateCount: 0, previousFailure: null },
  }
  recordPullVerdict({
    db,
    repo,
    authenticatedSlot: enrolled[1],
    allSlots: enrolled,
    policy: { trainPolicy: true, trainApprovalMode: 'independent_subagent' },
    main: { branch: 'main', sha: failingSha, state: 'failed' },
    pr: pr1360GreenPreRepair as never,
    args: {
      requestId: '33333333-3333-4333-8333-333333331360',
      number: 1360,
      kind: 'approve',
      verdict: 'pass',
      head: pr1360Head,
      base: failingSha,
      target: 'main',
      summary: 'Independent verification of #1360 against failingSha before repair landed.',
      verifiedFiles: [sharedPath],
      checksObserved: ['CI'],
      stopped: true,
    },
  })
  const authBefore = evaluateBakeryPullAuthority(db, repo, [pr1360GreenPreRepair as never], { trainApprovalMode: 'independent_subagent' }, enrolled)
  assert.equal(authBefore.approvals.length, 1, 'approval valid on pre-repair base')

  // Claim #1695 using bypassed links; once active, dashboard does NOT mark it conflicted, AND #1360 edit is blocked!
  const repairClaim = jobs.claim(
    [issue1695 as never],
    1695,
    'macmini-1@u1',
    '44444444-4444-4444-8444-444444441695',
    'rev-1695',
    issue1695.scope,
    ok.linked,
    { repairBase: failingSha, delivery: 'direct' },
  )
  const activeBoard = makeBoard('failed', { claims: [repairClaim] as never[] })
  assert.equal(activeBoard.reservations[0].conflicted, false, 'own active repair reservation is NOT falsely marked conflicted')
  assert.throws(
    () =>
      ledger.claim(
        {
          number: 1360,
          head: pr1360Head,
          base: failingSha,
          owner: 'win-sgkang-1@u2',
          requestId: '55555555-5555-4555-8555-555555551360',
          mode: 'edit',
          headRef: 'feat/1360',
          author: 'dev2',
          paths: [sharedPath],
        },
        { number: 1360, head: pr1360Head, base: failingSha, target: 'main', headRef: 'feat/1360', author: 'dev2' },
      ),
    /overlaps active issue #1695 reservation/i,
    'reverse lock blocks #1360 edit while #1695 direct repair is active',
  )

  // Atomic race check rejects claim if assertAtomicPreconditions fails inside BEGIN IMMEDIATE!
  assert.throws(
    () =>
      jobs.claim(
        [issue1695 as never],
        1695,
        'win-sgkang-1@u2',
        '66666666-6666-4666-8666-666666661695',
        'rev-1695',
        issue1695.scope,
        ok.linked,
        {
          repairBase: failingSha,
          delivery: 'direct',
          assertAtomicPreconditions: () => {
            throw Error('Concurrent work or PR activity invalidated direct-repair idle-PR overlap bypass.')
          },
        },
      ),
    /Concurrent work or PR activity invalidated/,
  )

  // After #1695 lands on main (advancing main to healedMainSha), #1360's prior inspection & approval are BOTH invalidated!
  const pr1360AfterRepair = { ...pr1360, base: healedMainSha }
  const authAfter = evaluateBakeryPullAuthority(db, repo, [pr1360AfterRepair as never], { trainApprovalMode: 'independent_subagent' }, enrolled)
  assert.equal(authAfter.approvals.length, 0, 'direct repair landing invalidates prior approval on #1360 (must re-verify on healedMainSha)')
  const freshInspect = ledger.claim(
    { number: 1360, head: pr1360Head, base: healedMainSha, owner: 'reviewer-1', requestId: '77777777-7777-4777-8777-777777771360' },
    { number: 1360, head: pr1360Head, base: healedMainSha, target: 'main' },
  )
  assert.equal(freshInspect.outcome, 'active', '#1360 reopens for fresh inspection after repair advances main')

  // 5. Additional Finding #1/#2/#5/#7/#8 regressions:
  //    - linksOnly dashboard NEVER spoofs labelsVerified=true
  //    - expired reservation, staleSession, staleChecks, blockedSameRev sibling repair, overlapping blocked candidate,
  //      and unrelated active pull_edit all fail closed
  //    - started (In Progress / running) own repair reservation reports conflicted=false
  //    - concurrent idempotent claim replay passes existing claim into assertAtomicPreconditions
  //    - nested-transaction safety: candidates.submit(), team.submit(), team.recover() all succeed with jobs.finish(..., true)
  const linksOnlyBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: failingSha, state: 'failed', count: 1, problems: [] } as never,
      truncated: false,
      linksOnly: true,
      pulls: [pr1359, pr1360] as never,
    } as never,
    [issue1695 as never],
    [],
    4,
    [],
    null,
    [],
    directSnap,
  )
  assert.equal(linksOnlyBoard.ready.some((r) => r.number === 1695), false, 'linksOnly board must NEVER bypass PR overlap')

  const staleSessionBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: failingSha, state: 'failed', count: 1, problems: [] } as never, truncated: false, pulls: [pr1359, pr1360] as never },
    [issue1695 as never],
    [],
    4,
    [],
    null,
    [],
    directSnap,
    { runtime: { version: '0.1.5', protocolVersion: 3, buildId: 'old', installedBuildId: 'new', staleSession: true } as never },
  )
  assert.equal(staleSessionBoard.ready.some((r) => r.number === 1695), false, 'staleSession blocks bypass')

  const staleCheckSnap = {
    ...(directSnap as Record<string, unknown>),
    staleChecks: [{ id: 'b-old', head: '1'.repeat(40), gate: 'macos', agent: 'macmini-2@u2', expires: Date.now() + 60000, issues: [999], outcome: 'active' }],
  } as never
  const staleCheckBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: failingSha, state: 'failed', count: 1, problems: [] } as never, truncated: false, pulls: [pr1359, pr1360] as never },
    [issue1695 as never],
    [],
    4,
    [],
    null,
    [],
    staleCheckSnap,
  )
  assert.equal(staleCheckBoard.ready.some((r) => r.number === 1695), false, 'direct.staleChecks blocks bypass (board/claim parity)')

  const expiredOtherClaim = {
    number: 1700,
    fence: 'expired-fence',
    owner: 'other@u9',
    revision: 'rev-1700',
    generation: 1,
    parentUrl: null,
    assignment: null,
    expires: Date.now() - 10_000,
    scope: { paths: ['unrelated.ts'], devices: [], dependsOn: [] },
  }
  const expiredBoard = makeBoard('failed', { claims: [expiredOtherClaim] as never[] })
  assert.equal(expiredBoard.ready.some((r) => r.number === 1695), false, 'expired active reservation blocks bypass')

  const unrelatedEditRes = effectiveLinksForUniqueDirectRepair({
    ...baseInput(),
    activePullEditLocks: [{ number: 1800, paths: ['totally-unrelated.ts'] }],
  })
  assert.equal(unrelatedEditRes.bypassed, null, 'unrelated repo-wide active PR edit blocks bypass')

  // Two eligible repairs where #1696 is candidate_blocked_same_revision -> still non-unique (blocks bypass, board/claim parity)!
  const blockedSiblingSnap = {
    ...(directSnap as Record<string, unknown>),
    candidates: [{ id: 'c-1696', number: 1696, revision: 'rev-1696', state: 'blocked', source: 'b', base: failingSha, core: false }],
  } as never
  const twoRepairBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: failingSha, state: 'failed', count: 1, problems: [] } as never, truncated: false, pulls: [pr1359, pr1360] as never },
    [issue1695 as never, makeRepairIssue(1696) as never],
    [],
    4,
    [],
    null,
    [],
    blockedSiblingSnap,
  )
  assert.equal(twoRepairBoard.ready.some((r) => r.number === 1695), false, 'blocked sibling repair keeps uniqueness count = 2 (blocks bypass)')

  // Overlapping blocked candidate #1700 keeps #1695 held in plan() AND omits recovery.repairIdlePullOverlapBypass!
  const blockedOverlapClaim = {
    number: 1700,
    candidate: 'c-1700',
    candidateState: 'blocked' as const,
    fence: 'candidate/c-1700',
    owner: 'other@u9',
    revision: 'rev-1700',
    generation: 1,
    parentUrl: null,
    assignment: null,
    expires: Date.now() + 60_000,
    scope: { paths: [sharedPath], devices: [], dependsOn: [] },
  }
  const blockedOverlapBoard = makeBoard('failed', { claims: [blockedOverlapClaim] as never[] })
  assert.equal(blockedOverlapBoard.ready.some((r) => r.number === 1695), false, 'overlapping blocked candidate keeps #1695 held')
  assert.equal(
    'repairIdlePullOverlapBypass' in blockedOverlapBoard.recovery,
    false,
    'recovery omits repairIdlePullOverlapBypass when plan() still held #1695',
  )

  // Active started (#1695 In Progress / running) reservation reports conflicted=false!
  const startedIssue1695 = makeRepairIssue(1695, failingSha, { group: 'Active', stage: 'In Progress', workflow: 'running' })
  const startedClaim = { ...repairClaim, started: true }
  const startedBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: failingSha, state: 'failed', count: 1, problems: [] } as never, truncated: false, pulls: [pr1359, pr1360] as never },
    [startedIssue1695 as never],
    [startedClaim as never],
    4,
    [],
    null,
    [],
    directSnap,
  )
  assert.equal(startedBoard.reservations[0].conflicted, false, 'started In Progress/running repair reservation reports conflicted=false')

  // Concurrent idempotent claim replay passes `existing` into assertAtomicPreconditions!
  const replayed = jobs.claim(
    [issue1695 as never],
    1695,
    'macmini-1@u1',
    '44444444-4444-4444-8444-444444441695',
    'rev-1695',
    issue1695.scope,
    ok.linked,
    {
      repairBase: failingSha,
      delivery: 'direct',
      assertAtomicPreconditions: (existing) => {
        assert.ok(existing, 'idempotent replay receives existing claim inside BEGIN IMMEDIATE')
        const check = effectiveLinksForUniqueDirectRepair({
          ...baseInput(),
          claims: jobs.list(),
          self: { number: existing.number, fence: existing.fence },
        })
        assert.ok(check.bypassed)
      },
    },
  )
  assert.equal(replayed.fence, repairClaim.fence)

  // Nested-transaction safety: candidates.submit (calls jobs.finish(..., true) inside atomic) succeeds cleanly,
  // and live renew (jobs.finish(..., false)) rejects atomically when assertAtomicPreconditions throws!
  const { candidates: makeCandQueue } = await import('../candidates.ts')
  const { team: makeTeam } = await import('../team.ts')
  assert.throws(
    () =>
      jobs.finish(1695, repairClaim.fence, false, [issue1695 as never], ok.linked, undefined, null, () => {
        throw Error('Concurrent PR edit invalidated renew')
      }),
    /Concurrent PR edit invalidated renew/,
  )
  const candQueue = makeCandQueue(db, repo)
  const repairCandId = candQueue.submit(repairClaim, '7'.repeat(40), failingSha, {
    core: false,
    repair: true,
    repairBase: failingSha,
    files: [sharedPath],
  })
  assert.ok(repairCandId, 'candidates.submit succeeds without nested-transaction crash')

  // team.submit and team.recover also succeed without nested-transaction crash!
  const dbTeam = new DatabaseSync(':memory:')
  t.after(() => dbTeam.close())
  const tJobs = reservations(dbTeam, repo)
  const tTeam = makeTeam(dbTeam, repo)
  const issueNormal = makeRepairIssue(1705, failingSha, { labels: ['bakery:ready'], scope: { paths: ['src/x.ts'], devices: [], dependsOn: [] } })
  const c1 = tJobs.claim([issueNormal as never], 1705, 'w1', '88888888-1111-4111-8111-111111111705', 'rev-1705', issueNormal.scope)
  assert.ok(c1.fence)
  tTeam.recover('w1', '88888888-1111-4111-8111-111111111705', 'issue')
  const c2 = tJobs.claim([issueNormal as never], 1705, 'w2', '88888888-2222-4222-8222-222222221705', 'rev-1705', issueNormal.scope)
  tTeam.submit('w2', 1705, c2.fence, { number: 1999, issues: [1705], labels: [], head: '8'.repeat(40), base: failingSha }, 'done')
  assert.equal(tJobs.list().length, 0, 'team.recover and team.submit cleanly release without nested-tx crash')
})

test('own landed repair pending tip allows 4/4 pre-verification while strictly holding normal landing, and non-repair pending caps dispatchPlan/runnableVerifications without cross-batch masking', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { buildQueueMetricsContext, candidates } = await import('../candidates.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { integrate } = await import('../landing.ts')
  const { reservations } = await import('../queue.ts')
  const { row } = await import('../src/mobileData.ts')

  const repo = 'org/repo'
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const baseFailedSha = '2295787b00000000000000000000000000000000'
  const repairTipSha = '04906f5b11111111111111111111111111111111'
  const head1657 = '4c2d572a22222222222222222222222222222222'
  const head1688 = '24b04a6c33333333333333333333333333333333'
  const secondRepairHead = '99906f5b44444444444444444444444444444444'
  const externalPendingSha = 'ee906f5b55555555555555555555555555555555'

  const q = candidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
  const jobs = reservations(db, repo)
  const makeTicket = (number: number, path: string, repairBase?: string) =>
    row({
      number,
      title: `Issue #${number}`,
      state: 'open',
      status: { name: 'Todo' },
      updated_at: 'r1',
      repository_url: 'https://api.github.com/repos/' + repo,
      labels: repairBase ? [{ name: 'bakery:ready' }, { name: 'bakery:repair' }] : [{ name: 'bakery:ready' }],
      assignees: [],
      sub_issues_summary: { total: 0 },
      body:
        '```bakery\n' +
        JSON.stringify({
          paths: [path],
          devices: [],
          dependsOn: [],
          ...(repairBase ? { repair: { failingSha: repairBase, repro: 'test', verify: 'test' } } : {}),
        }) +
        '\n```',
    })

  // 1. Land a direct repair batch at repairTipSha (04906f5b).
  const rIssue = makeTicket(1695, 'src/repair.ts', baseFailedSha)
  const rClaim = jobs.claim([rIssue], 1695, 'mini-1@u0', 'req-1695', 'r1', rIssue.scope!, undefined, {
    repairBase: baseFailedSha,
    delivery: 'direct',
  })
  const rCandId = q.submit(rClaim, repairTipSha, baseFailedSha, {
    core: false,
    repair: true,
    repairBase: baseFailedSha,
    files: ['src/repair.ts'],
  })
  const rBatch = q.stageBatch({
    candidateIds: [rCandId],
    parent: baseFailedSha,
    head: repairTipSha,
    commits: { [rCandId]: repairTipSha },
    core: false,
    repair: true,
    repairBase: baseFailedSha,
  })
  for (const [slot, gate] of [
    ['lin-1@s1', 'linux'],
    ['air-1@s2', 'macos'],
    ['win-1@s3', 'windows'],
    ['air-2@s4', 'review'],
  ] as const) {
    const taken = q.take(slot, 'req-r1-' + gate, [gate], undefined, undefined, { targetHead: repairTipSha })
    assert.ok(taken)
    q.report(taken.agent, taken.fence, taken.head, 'pass', 1, `${gate} passed`)
  }
  q.beginBatch(rBatch.id, baseFailedSha)
  q.landBatch(rBatch.id, repairTipSha)

  // Verify status() keeps lastLandedHead undefined (never allows continuous landing on repair tip!)
  // while exposing lastLandedRepairHead === repairTipSha for 4/4 pre-verification only.
  const statusAfterRepair = q.status()
  assert.equal(statusAfterRepair.lastLandedHead, undefined, 'landed repair never sets continuousLanding lastLandedHead')
  assert.equal(statusAfterRepair.lastLandedRepairHead, repairTipSha, 'landed repair sets lastLandedRepairHead')

  // Stage #1657 on repairTipSha and #1688 chained behind #1657.
  const t1657 = makeTicket(1657, 'src/a.ts')
  const t1688 = makeTicket(1688, 'src/b.ts')
  const c1657 = jobs.claim([t1657, t1688], 1657, 'mini-1@u1', 'req-1657', 'r1', t1657.scope!)
  const c1688 = jobs.claim([t1657, t1688], 1688, 'mini-2@u2', 'req-1688', 'r1', t1688.scope!)
  const cand1657 = q.submit(c1657, head1657, repairTipSha, { core: false, files: ['src/a.ts'] })
  const cand1688 = q.submit(c1688, head1688, repairTipSha, { core: false, files: ['src/b.ts'] })
  const b1657 = q.stageBatch({
    candidateIds: [cand1657],
    parent: repairTipSha,
    head: head1657,
    commits: { [cand1657]: head1657 },
    core: false,
  })
  const b1688 = q.stageBatch({
    candidateIds: [cand1688],
    parent: head1657,
    head: head1688,
    commits: { [cand1688]: head1688 },
    core: false,
  })

  const idleSlots = [
    { slot: 'lin-1@s1', roles: ['linux', 'review'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'air-1@s2', roles: ['macos', 'review'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'win-1@s3', roles: ['windows', 'review'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'air-2@s4', roles: ['review'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'lin-2@s5', roles: ['linux'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'air-3@s6', roles: ['macos'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'win-2@s7', roles: ['windows'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'mini-3@s8', roles: ['review'], active: 0, revoked: false, lastSeen: Date.now() },
  ]
  const liveStatus = q.status()
  const repairPendingDirect = {
    ...liveStatus,
    metrics: q.metrics(
      idleSlots.map((s) => s.roles),
      buildQueueMetricsContext({
        batches: q.batches(),
        records: q.receipts(),
        gates: ['review', 'linux', 'macos', 'windows'],
        policy: {},
        repairMode: 'direct',
        main: { branch: 'main', sha: repairTipSha, state: 'pending' },
        lastLandedHead: liveStatus.lastLandedHead,
        lastLandedRepairHead: liveStatus.lastLandedRepairHead,
        continuousLanding: true,
        contextSource: 'live',
      }),
    ),
    slots: idleSlots,
    continuousLanding: true,
  } as never

  // 2. Option 1: Own landed repair pending tip (no predecessor failure) plans ALL 4/4 gates for #1657 & #1688,
  //    while keeping writerLane strictly held (`waiting_on_repair_main_ci`).
  const repairPendingBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: repairTipSha, state: 'pending', count: 5, problems: [] }, truncated: false, pulls: [] as never },
    [],
    [],
    8,
    [],
    null,
    [],
    repairPendingDirect,
  )
  assert.equal(repairPendingBoard.recovery.saturation.runnableVerifications, 8, 'all 4/4 gates runnable on own landed repair pending tip')
  const dpRepair = repairPendingBoard.recovery.saturation.dispatchPlan ?? []
  assert.equal(dpRepair.filter((d) => d.ref === '#1657').length, 4, '#1657 plans all 4 gates including review')
  assert.equal(dpRepair.filter((d) => d.ref === '#1688').length, 4, '#1688 plans all 4 gates including review')
  assert.equal(repairPendingBoard.recovery.saturation.laneScopes.writer.allowed, false, 'normal landing remains strictly held while repair CI is pending')
  assert.equal(repairPendingBoard.recovery.saturation.laneScopes.writer.status, 'held_main_pending')
  assert.equal(repairPendingBoard.recovery.saturation.laneScopes.writer.reason, 'waiting_on_repair_main_ci')
  const b1657View = repairPendingBoard.recovery.candidates.batches.find((b) => b.id === b1657.id)!
  assert.equal(b1657View.heldForMainCi, false)
  assert.equal(b1657View.claimableGatesCount, 4)
  assert.equal(b1657View.reservedFinalGateCount, undefined)

  // 2b. Predecessor failure active on repairTipSha MUST disable ownPendingRepairPreverify fail-closed!
  const predFailBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: repairTipSha, state: 'pending', count: 5, problems: [] }, truncated: false, pulls: [] as never },
    [],
    [],
    8,
    [],
    null,
    [],
    repairPendingDirect,
    {
      predecessorFailure: {
        sha: baseFailedSha,
        state: 'failed',
        failingChecks: ['Apple Host'],
        suspectIssues: [1695],
        affectedDescendants: [repairTipSha],
        detectedAt: Date.now(),
      },
    },
  )
  const dpPred = predFailBoard.recovery.saturation.dispatchPlan ?? []
  assert.equal(
    dpPred.some((d) => d.gate !== 'review'),
    false,
    'predecessor failure disables repair-pending 4/4 pre-verification and holds OS gates',
  )
  assert.equal(predFailBoard.recovery.saturation.laneScopes.writer.allowed, false)

  // 3. Pass all 4/4 gates on #1657 -> real integrate() MUST STILL HOLD landing on pending repairTipSha,
  //    and if repairTipSha then FAILS and a new repair lands, #1657's 4/4 passes on repairTipSha are superseded!
  for (const [slot, gate] of [
    ['lin-1@s1', 'linux'],
    ['air-1@s2', 'macos'],
    ['win-1@s3', 'windows'],
    ['air-2@s4', 'review'],
  ] as const) {
    const taken = q.take(slot, 'req-' + gate, [gate], undefined, undefined, { targetHead: head1657 })
    assert.ok(taken, `claim ${gate} on #1657`)
    q.report(taken.agent, taken.fence, taken.head, 'pass', 1, `${gate} passed`)
  }
  assert.equal(q.missingFor(b1657).length, 0, '#1657 completed all 4/4 pre-verification gates')

  let liveTip = repairTipSha
  let advancedCount = 0
  const fakeGit = {
    tip: () => liveTip,
    hasAncestor: (a: string, d: string) => a === d || (a === repairTipSha && d === secondRepairHead),
    cleanupStaleTmpPacks: () => {},
    ensureLocalCommit: () => {},
    anchorTip: () => {},
    prune: () => {},
    listCheckRefs: () => [],
    exclusive: async <T>(fn: () => Promise<T> | T) => fn(),
    stack: () => {
      throw Error('unexpected stack')
    },
    advance: (_oldTip: string, newHead: string) => {
      advancedCount += 1
      liveTip = newHead
    },
  } as never

  const heldOnPendingRepair = await integrate(q, fakeGit, async () => {}, {
    continuousLanding: true,
    repairMode: 'direct',
    targetChecks: async () => ({ sha: repairTipSha, state: 'pending' as const }),
  })
  assert.equal(heldOnPendingRepair.next, 'wait', '4/4 verified #1657 MUST NOT land while repairTipSha CI is pending')
  assert.equal('reason' in heldOnPendingRepair ? heldOnPendingRepair.reason : undefined, 'target_ci')
  assert.equal('state' in heldOnPendingRepair ? heldOnPendingRepair.state : undefined, 'pending')
  assert.equal(advancedCount, 0, 'git.advance never called while repair CI is pending')

  // Repair tip Apple CI fails -> #1657 stays blocked, second repair on repairTipSha preempts and lands -> #1657 superseded!
  const heldOnFailedRepair = await integrate(q, fakeGit, async () => {}, {
    continuousLanding: true,
    repairMode: 'direct',
    targetChecks: async () => ({ sha: repairTipSha, state: 'failed' as const }),
  })
  assert.equal(heldOnFailedRepair.next, 'wait')
  assert.equal('state' in heldOnFailedRepair ? heldOnFailedRepair.state : undefined, 'failed')
  assert.equal(advancedCount, 0)

  const r2Issue = makeTicket(1699, 'src/repair2.ts', repairTipSha)
  const r2Claim = jobs.claim([r2Issue], 1699, 'mini-4@u9', 'req-1699', 'r1', r2Issue.scope!, undefined, {
    repairBase: repairTipSha,
    delivery: 'direct',
  })
  const r2CandId = q.submit(r2Claim, secondRepairHead, repairTipSha, {
    core: false,
    repair: true,
    repairBase: repairTipSha,
    files: ['src/repair2.ts'],
  })
  const r2Batch = q.stageBatch({
    candidateIds: [r2CandId],
    parent: repairTipSha,
    head: secondRepairHead,
    commits: { [r2CandId]: secondRepairHead },
    core: false,
    repair: true,
    repairBase: repairTipSha,
  })
  for (const [slot, gate] of [
    ['lin-1@s1', 'linux'],
    ['air-1@s2', 'macos'],
    ['win-1@s3', 'windows'],
    ['air-2@s4', 'review'],
  ] as const) {
    const taken = q.take(slot, 'req-r2-' + gate, [gate], undefined, undefined, { targetHead: secondRepairHead })
    assert.ok(taken)
    q.report(taken.agent, taken.fence, taken.head, 'pass', 1, `${gate} passed`)
  }
  const landedR2 = await integrate(q, fakeGit, async () => {}, {
    continuousLanding: true,
    repairMode: 'direct',
    targetChecks: async () => ({ sha: repairTipSha, state: 'failed' as const }),
  })
  assert.equal(landedR2.next, 'landed')
  assert.equal(landedR2.head, secondRepairHead)
  assert.equal(q.batches().find((b) => b.id === b1657.id)?.state, 'superseded', 'failed repair tip invalidates #1657 4/4 passes on old SHA')
  assert.equal(q.list().find((c) => c.id === cand1657)?.state, 'queued', '#1657 re-queues for fresh verification on new SHA')

  // 4. Option 2: External pending tip (NOT own landed repair, NOT own normal tip) strictly caps dispatchPlan
  //    & runnableVerifications to (unclaimed - 1) per batch, surfaces hold metadata upfront, and avoids cross-batch masking!
  const extSingleDirect = {
    gates: ['review', 'linux', 'macos', 'windows'],
    batches: [
      {
        id: 'b-ext-1657',
        candidateIds: ['c1'],
        authors: ['mini-1'],
        issues: [1657],
        core: false,
        parent: externalPendingSha,
        head: head1657,
        ref: 'refs/heads/bakery/check/' + head1657,
        state: 'checking',
        missing: ['linux', 'macos', 'windows', 'review'],
        checks: [],
      },
    ],
    staleChecks: [],
    candidates: [],
    metrics: q.metrics(idleSlots.map((s) => s.roles)),
    slots: idleSlots,
    continuousLanding: true,
  } as never
  const extSingleBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: externalPendingSha, state: 'pending', count: 5, problems: [] }, truncated: false, pulls: [] as never },
    [],
    [],
    8,
    [],
    null,
    [],
    extSingleDirect,
  )
  assert.equal(extSingleBoard.recovery.saturation.runnableVerifications, 3, 'external pending caps 4-gate batch to 3 runnable')
  const dpExtSingle = extSingleBoard.recovery.saturation.dispatchPlan ?? []
  assert.equal(dpExtSingle.length, 3, 'dispatchPlan never schedules the 4th gate that mainBatchFilter will reject')
  const extBatchView = extSingleBoard.recovery.candidates.batches[0]
  assert.equal(extBatchView.heldForMainCi, false)
  assert.equal(extBatchView.claimableGatesCount, 3)
  assert.equal(extBatchView.reservedFinalGateCount, 1)
  assert.equal(extBatchView.finalGateHoldReason, 'final_gate_awaits_main_ci')
  assert.ok(
    extSingleBoard.recovery.nextPermittedActions.some((a) => a.action === 'wait_main_ci_before_final_gate'),
    'upfront hold reason exposed when final gate is reserved',
  )
  assert.equal(extSingleBoard.recovery.saturation.laneScopes.writer.reason, 'waiting_on_external_main_ci')

  // 5. Option 2 multi-batch anti-cross-masking:
  //    #1657 held at 1 gate (`review`), #1688 has all 4 gates (`linux, macos, windows, review`).
  //    Even when NO `linux` slot is idle (only `macos`, `windows`, `review` idle), #1688 MUST still plan 3 gates (including `review`),
  //    and when two earlier batches hold `review` + `macos`, #1688 with `['macos', 'review']` MUST still keep 1 runnable gate (not 0!).
  const noLinuxSlots = [
    { slot: 'air-1@s2', roles: ['macos'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'win-1@s3', roles: ['windows'], active: 0, revoked: false, lastSeen: Date.now() },
    { slot: 'air-2@s4', roles: ['review'], active: 0, revoked: false, lastSeen: Date.now() },
  ]
  const multiNoMaskDirect = {
    gates: ['review', 'linux', 'macos', 'windows'],
    batches: [
      {
        id: 'b-held-1657',
        candidateIds: ['c1'],
        authors: ['mini-1'],
        issues: [1657],
        core: false,
        parent: externalPendingSha,
        head: head1657,
        ref: 'refs/heads/bakery/check/' + head1657,
        state: 'checking',
        missing: ['review'],
        checks: [],
      },
      {
        id: 'b-next-1688',
        candidateIds: ['c2'],
        authors: ['mini-2'],
        issues: [1688],
        core: false,
        parent: head1657,
        head: head1688,
        ref: 'refs/heads/bakery/check/' + head1688,
        state: 'checking',
        missing: ['linux', 'macos', 'windows', 'review'],
        checks: [],
      },
    ],
    staleChecks: [],
    candidates: [],
    metrics: q.metrics(noLinuxSlots.map((s) => s.roles)),
    slots: noLinuxSlots,
    continuousLanding: true,
  } as never
  const multiNoMaskBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: externalPendingSha, state: 'pending', count: 5, problems: [] }, truncated: false, pulls: [] as never },
    [],
    [],
    4,
    [],
    null,
    [],
    multiNoMaskDirect,
  )
  assert.equal(multiNoMaskBoard.recovery.saturation.runnableVerifications, 3)
  const dpMulti = multiNoMaskBoard.recovery.saturation.dispatchPlan ?? []
  assert.equal(dpMulti.length, 3, '#1688 still fills 3 gates (macos, windows, review) when linux is unavailable')
  assert.ok(dpMulti.some((d) => d.ref === '#1688' && d.gate === 'review'), '#1657 held review does not starve #1688 review slot')
  assert.equal(dpMulti.some((d) => d.ref === '#1657'), false, '#1657 remains strictly held at 1 gate')
  assert.equal(multiNoMaskBoard.recovery.candidates.batches[0].claimableGatesCount, 0)
  assert.equal(multiNoMaskBoard.recovery.candidates.batches[0].holdReason, 'final_gate_awaits_main_ci')
  assert.equal(multiNoMaskBoard.recovery.candidates.batches[1].claimableGatesCount, 3)
  assert.equal(multiNoMaskBoard.recovery.candidates.batches[1].reservedFinalGateCount, 1)

  const twoHeldDirect = {
    gates: ['review', 'linux', 'macos', 'windows'],
    batches: [
      {
        id: 'b-h1',
        candidateIds: ['c1'],
        authors: ['mini-1'],
        issues: [1657],
        core: false,
        parent: externalPendingSha,
        head: head1657,
        ref: 'refs/heads/bakery/check/' + head1657,
        state: 'checking',
        missing: ['review'],
        checks: [],
      },
      {
        id: 'b-h2',
        candidateIds: ['c2'],
        authors: ['mini-2'],
        issues: [1658],
        core: false,
        parent: head1657,
        head: '5555555555555555555555555555555555555555',
        ref: 'refs/heads/bakery/check/' + '5'.repeat(40),
        state: 'checking',
        missing: ['macos'],
        checks: [],
      },
      {
        id: 'b-h3',
        candidateIds: ['c3'],
        authors: ['mini-3'],
        issues: [1688],
        core: false,
        parent: '5555555555555555555555555555555555555555',
        head: head1688,
        ref: 'refs/heads/bakery/check/' + head1688,
        state: 'checking',
        missing: ['macos', 'review'],
        checks: [],
      },
    ],
    staleChecks: [],
    candidates: [],
    metrics: q.metrics(noLinuxSlots.map((s) => s.roles)),
    slots: noLinuxSlots,
    continuousLanding: true,
  } as never
  const twoHeldBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: externalPendingSha, state: 'pending', count: 5, problems: [] }, truncated: false, pulls: [] as never },
    [],
    [],
    4,
    [],
    null,
    [],
    twoHeldDirect,
  )
  assert.equal(twoHeldBoard.recovery.saturation.runnableVerifications, 1, 'two earlier held gates must NOT drop #1688 below its 1 claimable gate')
  assert.equal((twoHeldBoard.recovery.saturation.dispatchPlan ?? []).length, 1)
  assert.equal((twoHeldBoard.recovery.saturation.dispatchPlan ?? [])[0].ref, '#1688')
})

test('Option A+B (#1696~#1698 3-train burst vs direct #1654): eliminates doomed mid-burst waste, guarantees bounded anti-starvation turn-taking across restarts/aborts/blocks, and separates official_train_landed from external_main_advance strictly by exact mergeSha', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { candidates } = await import('../candidates.ts')
  const { integrate } = await import('../landing.ts')
  const { reservations } = await import('../queue.ts')
  const { row } = await import('../src/mobileData.ts')
  const {
    DIRECT_TURN_YIELD_MAX_MS,
    activeTrainRun,
    evaluateTrainDirectTurn,
    isOfficialTrainMergedSha,
    stepTrain,
  } = await import('../trainWriter.ts')

  const dir = mkdtempSync(join(tmpdir(), 'bakery-train-direct-ab-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'coordination.sqlite')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())

  const repo = 'org/repo'
  const policy = {
    branch: 'main',
    directVerify: true,
    trainPolicy: true,
    trainExecution: true,
    trainMaxSize: 1,
    trainPipelineDepth: 1,
    trainMergeMethod: 'squash' as const,
    trainMaxConsecutiveBeforeDirect: 3,
    trainAuthorizedActors: ['reviewer-a'],
    deferredCheckPolicy: { checkName: 'CI gate', trainBranchPrefix: 'train/' },
  }

  const baseSha = '1000000000000000000000000000000000000000'
  const sha1696 = '43cb452100000000000000000000000000001696'
  const sha1697 = '43cb452200000000000000000000000000001697'
  const sha1698 = '43cb452300000000000000000000000000001698'
  const sha1654 = 'df81204e00000000000000000000000000001654'
  const sha1699 = '43cb452400000000000000000000000000001699'
  const extHumanSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'

  const makeTicket = (number: number, path: string) =>
    row({
      number,
      title: `Issue #${number}`,
      state: 'open',
      status: { name: 'Todo' },
      updated_at: 'r1',
      repository_url: 'https://api.github.com/repos/' + repo,
      labels: [{ name: 'bakery:ready' }],
      assignees: [],
      sub_issues_summary: { total: 0 },
      body: '```bakery\n' + JSON.stringify({ paths: [path], devices: [], dependsOn: [] }) + '\n```',
    })

  // 1. Before/After waste comparison across 3 consecutive PR trains (#1696, #1697, #1698) + queued direct #1654 + 4th PR #1699!
  // Seed 5 pre-existing historical landed trains BEFORE #1654 is submitted (regression: real Candidate.submittedAt
  // MUST floor the burst watermark so historical landed trains never immediately exhaust the burst budget!).
  activeTrainRun(db, repo) // ensure train_runs table exists
  const historicBaseMs = Date.now() - 120_000
  for (let i = 1; i <= 5; i++) {
    db.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'landed',
      JSON.stringify({ id: i, repo, state: 'landed', repair: false, mergeSha: String(i).repeat(40), riders: [] }),
      historicBaseMs + i * 1_000,
    )
  }

  const q = candidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
  const jobs = reservations(db, repo)
  const t1654 = makeTicket(1654, 'src/direct-1654.ts')
  const cl1654 = jobs.claim([t1654], 1654, 'mini-1@u1', 'req-1654', 'r1', t1654.scope!)
  q.submit(cl1654, 'd'.repeat(40), baseSha, { core: false, files: ['src/direct-1654.ts'] })

  const initialTurn = evaluateTrainDirectTurn(db, repo, { candidates: q.list(), batches: q.batches() }, policy)
  assert.equal(initialTurn.consecutiveTrainsSinceDirect, 0, 'historical pre-submission trains must not exhaust burst budget')
  assert.equal(initialTurn.yieldBudgetExhausted, false)
  assert.equal(initialTurn.runTrainBeforeDirect, true)

  let liveTip = baseSha
  let nextPullNum = 500
  const openTrainPrs = new Map<number, { head: string; ref: string; title: string; merged: boolean; mergeSha?: string }>()
  const prDefs = [
    { number: 1696, head: 'a'.repeat(36) + '1696', mergeSha: sha1696, file: 'src/pr1696.ts' },
    { number: 1697, head: 'a'.repeat(36) + '1697', mergeSha: sha1697, file: 'src/pr1697.ts' },
    { number: 1698, head: 'a'.repeat(36) + '1698', mergeSha: sha1698, file: 'src/pr1698.ts' },
    { number: 1699, head: 'a'.repeat(36) + '1699', mergeSha: sha1699, file: 'src/pr1699.ts' },
  ]
  const landedPrNumbers = new Set<number>()
  let trainHeadSeq = 1
  const trainMergeShaByHead = new Map<string, string>()

  const sharedGit = {
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
    tip: () => liveTip,
    cleanupStaleTmpPacks: () => {},
    ensureLocalCommit: () => {},
    anchorTip: () => {},
    prune: () => {},
    listCheckRefs: () => [],
    listBranchNumbers: () => [],
    hasAncestor: (a: string, d: string) => a === d || a === baseSha || a === sha1696 || a === sha1697 || a === sha1698 || a === sha1654,
    stack: (_c: unknown, _parent: string) => sha1654,
    stage: () => {},
    advance: (_oldTip: string, newHead: string) => {
      liveTip = newHead
    },
    assembleTrain: (_base: string, riders: readonly { number: number }[]) => {
      const h = String(trainHeadSeq++).padStart(40, 'b')
      const def = prDefs.find((d) => d.number === riders[0].number)!
      trainMergeShaByHead.set(h, def.mergeSha)
      return h
    },
    pushNewBranch: () => {},
    deleteRemoteBranch: () => true,
  }

  const writerApi = {
    gitEnv: async () => ({}),
    createPull: async ({ title, head }: { title: string; body: string; head: string; base: string }) => {
      const num = nextPullNum++
      const active = activeTrainRun(db, repo)!
      openTrainPrs.set(num, { head: active.trainHead, ref: head, title, merged: false })
      return { number: num, html_url: `https://github.com/${repo}/pull/${num}` }
    },
    closePull: async (number: number) => {
      openTrainPrs.delete(number)
    },
    mergePull: async (number: number, sha: string) => {
      const pr = openTrainPrs.get(number)!
      const mergeSha = trainMergeShaByHead.get(sha)!
      pr.merged = true
      pr.mergeSha = mergeSha
      liveTip = mergeSha
      const active = activeTrainRun(db, repo)!
      for (const r of active.riders) landedPrNumbers.add(r.number)
      openTrainPrs.delete(number)
      return { merged: true, sha: mergeSha }
    },
  }

  const makeOverview = async () => ({
    branch: 'main',
    main: { sha: liveTip, state: 'passed', problems: [] },
    truncated: false,
    pulls: prDefs
      .filter((d) => !landedPrNumbers.has(d.number))
      .map((d) => ({
        number: d.number,
        title: `feat: PR #${d.number}`,
        url: `https://github.com/${repo}/pull/${d.number}`,
        author: 'dev-1',
        draft: false,
        head: d.head,
        base: liveTip,
        target: 'main',
        source: `feat/pr-${d.number}`,
        labels: ['queue: approved'],
        review: 'APPROVED',
        ci: 'SUCCESS',
        mergeable: 'MERGEABLE' as const,
        issues: [],
        files: [d.file],
        train: { fast: 'passed' as const, scope: 'full' as const, previousFailure: false },
      })),
  })

  const makeAuthority = async (pulls: readonly { number: number; head: string }[]) => ({
    approvals: pulls.map((p) => ({
      number: p.number,
      head: p.head,
      at: Date.now() - 1000,
      actor: 'reviewer-a',
      authorized: true,
      action: 'approve' as const,
      source: 'github_label' as const,
    })),
    repairAudits: [],
    truncatedPulls: [],
    unverifiableActors: [],
  })

  const mockGet = async (path: string) => {
    const m = path.match(/\/pulls\/(\d+)$/)
    if (m) {
      const pr = openTrainPrs.get(Number(m[1]))
      if (!pr) return null
      return {
        state: 'open',
        title: pr.title,
        mergeable: true,
        head: { sha: pr.head, ref: pr.ref },
        base: { ref: 'main' },
      }
    }
    return null
  }

  const runTurnCycle = async () => {
    const turn = evaluateTrainDirectTurn(db, repo, { candidates: q.list(), batches: q.batches() }, policy)
    const activeTrainHold = () => {
      const a = activeTrainRun(db, repo)
      return a ? { reason: 'active_train_in_flight:' + a.trainBranch } : null
    }
    const isOfficialTrainTip = (tipSha: string) => isOfficialTrainMergedSha(db, repo, tipSha)
    const runTrain = (tInfo: typeof turn) =>
      stepTrain(db, repo, {
        get: mockGet,
        root: `repos/${repo}`,
        policy,
        git: sharedGit as never,
        writer: writerApi,
        readOverview: makeOverview as never,
        readHeadChecks: async (headSha) => ({ sha: headSha, state: 'passed', count: 4, passed: ['CI gate'], problems: [] }),
        readAuthority: makeAuthority as never,
        suppressNewNormalTrainStaging: tInfo.suppressNewNormalTrainStaging,
        maxNewNormalTrains: tInfo.remainingTrainBurstBudget,
      })
    const runDirect = () =>
      integrate(q, sharedGit as never, async () => {}, {
        maxBatchSize: 1,
        pipelineDepth: 2,
        activeTrainHold,
        isOfficialTrainTip,
      })

    if (turn.runTrainBeforeDirect) {
      let tr = await runTrain(turn)
      if (tr.action === 'landed_train') {
        const afterLand = evaluateTrainDirectTurn(db, repo, { candidates: q.list(), batches: q.batches() }, policy)
        if (
          !afterLand.suppressNewNormalTrainStaging &&
          (afterLand.remainingTrainBurstBudget === undefined || afterLand.remainingTrainBurstBudget > 0)
        ) {
          const nextTr = await runTrain(afterLand)
          if (nextTr.action !== 'idle' && nextTr.action !== 'yielded_to_direct_queue') tr = nextTr
        }
      }
      const dr = await runDirect()
      return { turn, tr, dr }
    }
    const dr = await runDirect()
    const afterDirect = evaluateTrainDirectTurn(db, repo, { candidates: q.list(), batches: q.batches() }, policy)
    const tr = dr.next === 'landed' ? undefined : await runTrain(afterDirect)
    return { turn, tr, dr }
  }

  // Run trains #1696, #1697, #1698 back-to-back (burst cap = 3):
  const c1 = await runTurnCycle() // stages #1696, direct #1654 held queued!
  assert.equal(c1.tr?.action, 'staged_train')
  assert.equal(q.batches().length, 0, '#1654 stays queued (0 doomed direct batches staged while #1696 in flight)')

  const c2 = await runTurnCycle() // lands #1696 -> immediately stages #1697 -> direct #1654 stays queued!
  assert.equal(liveTip, sha1696)
  assert.equal(c2.tr?.action, 'staged_train')
  assert.equal(q.batches().length, 0, '#1654 never restacks onto intermediate tip #1696')

  // Simulate process restart mid-burst (re-open fresh SQLite handle on same DB file!):
  const dbRestart = new DatabaseSync(dbPath)
  const turnAfterRestart = evaluateTrainDirectTurn(
    dbRestart,
    repo,
    { candidates: q.list(), batches: q.batches() },
    policy,
  )
  assert.equal(turnAfterRestart.consecutiveTrainsSinceDirect, 1, 'persisted turn count survives process restart')
  assert.equal(turnAfterRestart.activeTrainsCount, 1)
  dbRestart.close()

  const c3 = await runTurnCycle() // lands #1697 -> immediately stages #1698 -> direct #1654 stays queued!
  assert.equal(liveTip, sha1697)
  assert.equal(c3.tr?.action, 'staged_train')
  assert.equal(q.batches().length, 0, '#1654 never restacks onto intermediate tip #1697')

  const c4 = await runTurnCycle() // lands #1698 (3rd consecutive train!) -> yields to direct #1654 -> #1654 stages ONCE on sha1698!
  assert.equal(liveTip, sha1698)
  assert.equal(c4.tr?.action, 'landed_train')
  assert.equal(c4.dr.next, 'verify', 'direct #1654 immediately stages once on post-burst tip sha1698')
  assert.equal(q.batches().length, 1, 'exactly 1 direct batch staged across entire 3-train burst (0 superseded batches!)')
  assert.equal(q.batches()[0].parent, sha1698)

  // Verify #1699 yields cleanly while #1654 is checking on its guaranteed direct turn!
  const c5 = await runTurnCycle()
  assert.equal(c5.tr?.action, 'yielded_to_direct_queue', '#1699 yields while direct #1654 completes its turn')
  assert.equal(activeTrainRun(db, repo), null)

  // Complete all 4 independent gates on #1654 -> #1654 lands cleanly with ZERO wasted checks!
  for (const [slot, gate] of [
    ['lin-1@s1', 'linux'],
    ['air-1@s2', 'macos'],
    ['win-1@s3', 'windows'],
    ['air-2@s4', 'review'],
  ] as const) {
    const chk = q.take(slot, 'req-' + gate, [gate])!
    q.report(chk.agent, chk.fence, chk.head, 'pass', 1, `${gate} ok`)
  }
  const c6 = await runTurnCycle()
  assert.equal(c6.dr.next, 'landed', 'direct #1654 lands cleanly on sha1698')
  assert.equal(liveTip, sha1654)

  // Immediately after #1654 lands, turn count resets and #1699 resumes staging!
  const c7 = await runTurnCycle()
  assert.equal(c7.tr?.action, 'staged_train', '#1699 resumes immediately after #1654 lands')
  assert.equal(q.telemetry({ sinceHours: 24 }).waste.supersededBatches, 0, '0 superseded direct batches across 3-train burst + direct turn')
  assert.equal(q.telemetry({ sinceHours: 24 }).waste.wastedChecks, 0, '0 wasted direct checks across 3-train burst + direct turn')

  // 2. Option B: Exact official mergeSha attribution vs genuine external push contrast!
  const dbB = new DatabaseSync(':memory:')
  t.after(() => dbB.close())
  const qB = candidates(dbB, repo, { gates: ['review', 'linux'] })
  const jobsB = reservations(dbB, repo)
  const tb1 = makeTicket(1710, 'src/b1.ts')
  const cb1 = jobsB.claim([tb1], 1710, 'mini-1@u1', 'req-1710', 'r1', tb1.scope!)
  const cid1 = qB.submit(cb1, '1'.repeat(40), baseSha, { core: false, files: ['src/b1.ts'] })
  const bOld1 = qB.stageBatch({ candidateIds: [cid1], parent: baseSha, head: '2'.repeat(40), commits: { [cid1]: '2'.repeat(40) }, core: false })
  const chkOld1 = qB.take('lin-1@s1', 'req-old1', ['linux'])!
  qB.report(chkOld1.agent, chkOld1.fence, chkOld1.head, 'pass', 1, 'passed')

  // Record official landed train merging exact sha1696 in dbB.
  assert.equal(isOfficialTrainMergedSha(dbB, repo, sha1696), false)
  dbB.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
    repo,
    'landed',
    JSON.stringify({ id: 1, repo, state: 'landed', repair: false, mergeSha: sha1696, riders: [] }),
    Date.now(),
  )
  assert.equal(isOfficialTrainMergedSha(dbB, repo, sha1696), true)
  assert.equal(isOfficialTrainMergedSha(dbB, repo, extHumanSha), false)

  // Advance main to official train mergeSha -> supersedes with reason='official_train_landed' (NOT external_main_advance!).
  let tipB = sha1696
  const gitB = {
    ...sharedGit,
    tip: () => tipB,
    hasAncestor: (a: string, d: string) => a === d,
    stack: () => '3'.repeat(40),
  }
  await integrate(qB, gitB as never, async () => {}, {
    maxBatchSize: 1,
    pipelineDepth: 1,
    isOfficialTrainTip: (s) => isOfficialTrainMergedSha(dbB, repo, s),
  })
  assert.equal(qB.batches().find((b) => b.id === bOld1.id)?.state, 'superseded')
  const telAfterOfficial = qB.telemetry({ sinceHours: 24 })
  assert.equal(telAfterOfficial.waste.byReason.official_train_landed?.batches, 1, 'official train SHA records official_train_landed')
  assert.equal(telAfterOfficial.waste.byReason.external_main_advance, undefined, 'official train SHA never misattributed to external_main_advance')

  // Now advance main to an external push extHumanSha -> supersedes with reason='external_main_advance'!
  const chkOld2 = qB.take('lin-1@s1', 'req-old2', ['linux'])!
  qB.report(chkOld2.agent, chkOld2.fence, chkOld2.head, 'pass', 1, 'passed')
  tipB = extHumanSha
  await integrate(qB, gitB as never, async () => {}, {
    maxBatchSize: 1,
    pipelineDepth: 1,
    isOfficialTrainTip: (s) => isOfficialTrainMergedSha(dbB, repo, s),
  })
  const telAfterExt = qB.telemetry({ sinceHours: 24 })
  assert.equal(telAfterExt.waste.byReason.official_train_landed?.batches, 1)
  assert.equal(telAfterExt.waste.byReason.external_main_advance?.batches, 1, 'genuine external push still records external_main_advance')

  // 3. Anti-starvation edge cases:
  // 3a. Blocked direct batch (even with a co-existing queued sibling after 3 landed trains!) MUST NOT starve trains.
  const preBurstAt = Date.now() - DIRECT_TURN_YIELD_MAX_MS - 60_000
  for (let i = 1; i <= 3; i++) {
    dbB.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'landed',
      JSON.stringify({ id: 100 + i, repo, state: 'landed', repair: false, mergeSha: String(i + 5).repeat(40), riders: [] }),
      preBurstAt + i * 5_000,
    )
  }
  const blockedTurn = evaluateTrainDirectTurn(
    dbB,
    repo,
    {
      candidates: [
        { state: 'blocked', repair: false, submittedAt: preBurstAt },
        { state: 'queued', repair: false, submittedAt: preBurstAt },
      ],
      batches: [{ state: 'checking', repair: false, blockReason: 'defect', createdAt: preBurstAt + 20_000 }],
    },
    policy,
  )
  assert.equal(blockedTurn.yieldBudgetExhausted, false, 'queued sibling behind blocked direct batch never exhausts train budget')
  assert.equal(blockedTurn.suppressNewNormalTrainStaging, false, 'blocked direct batch + queued sibling never starves trains')
  assert.equal(blockedTurn.remainingTrainBurstBudget, undefined, 'blocked direct chain never clamps train burst budget to 0')
  assert.equal(blockedTurn.runTrainBeforeDirect, true)

  // 3b. Stalled checking direct batch past DIRECT_TURN_YIELD_MAX_MS + co-existing queued sibling from before the 3-train burst
  // MUST NOT starve normal trains via yieldBudgetExhausted or remainingTrainBurstBudget=0!
  const stalledNow = Date.now()
  const stalledTurn = evaluateTrainDirectTurn(
    dbB,
    repo,
    {
      candidates: [{ state: 'queued', repair: false, submittedAt: preBurstAt }],
      batches: [{ state: 'checking', repair: false, createdAt: stalledNow - DIRECT_TURN_YIELD_MAX_MS - 1_000 }],
    },
    policy,
    stalledNow,
  )
  assert.equal(stalledTurn.checkingDirectActiveWithinCap, false, 'orphaned checking direct batch cannot starve trains past cap')
  assert.equal(stalledTurn.yieldBudgetExhausted, false, 'timed-out checking batch + queued sibling must not keep yieldBudgetExhausted true')
  assert.equal(stalledTurn.suppressNewNormalTrainStaging, false)
  assert.equal(stalledTurn.remainingTrainBurstBudget, undefined)
  assert.equal(stalledTurn.runTrainBeforeDirect, true)

  // 3c. Repair train NEVER yields to normal direct queue even when suppressNewNormalTrainStaging=true!
  const dbRepair = new DatabaseSync(':memory:')
  t.after(() => dbRepair.close())
  const repairHead = '9999000000000000000000000000000000000001'
  const repairTrainHead = '9999000000000000000000000000000000000002'
  const repairPolicy: RepoPolicy = {
    ...policy,
    repairAuditors: ['auditor-a'],
  }
  const repairRes = await stepTrain(dbRepair, repo, {
    get: async () => null,
    root: `repos/${repo}`,
    policy: repairPolicy,
    git: {
      ...sharedGit,
      tip: () => baseSha,
      assembleTrain: () => repairTrainHead,
    } as never,
    writer: {
      ...writerApi,
      createPull: async ({ title, head }: { title: string; body: string; head: string; base: string }) => {
        const num = 1799
        openTrainPrs.set(num, { head: repairTrainHead, ref: head, title, merged: false })
        return { number: num, html_url: `https://github.com/${repo}/pull/${num}` }
      },
    },
    readOverview: (async () => ({
      branch: 'main',
      main: { sha: baseSha, state: 'failed', problems: ['CI gate'] },
      truncated: false,
      pulls: [
        {
          number: 1673,
          title: 'fix: repair main',
          url: `https://github.com/${repo}/pull/1673`,
          author: 'dev-1',
          draft: false,
          head: repairHead,
          base: baseSha,
          target: 'main',
          source: 'fix/repair-main',
          labels: ['queue: approved', 'queue: repair'],
          review: 'APPROVED',
          ci: 'SUCCESS',
          mergeable: 'MERGEABLE' as const,
          issues: [],
          files: ['src/fix.ts'],
          train: { fast: 'passed' as const, scope: 'full' as const, previousFailure: false },
        },
      ],
    })) as never,
    readHeadChecks: async (headSha) => ({ sha: headSha, state: 'passed', count: 4, passed: ['CI gate'], problems: [] }),
    readAuthority: (async () => ({
      approvals: [
        {
          number: 1673,
          head: repairHead,
          at: Date.now() - 1000,
          actor: 'reviewer-a',
          authorized: true,
          action: 'approve' as const,
          source: 'github_label' as const,
        },
      ],
      repairAudits: [
        {
          number: 1673,
          head: repairHead,
          at: Date.now() - 1000,
          actor: 'auditor-a',
          authorized: true,
          action: 'designate' as const,
          source: 'github_label' as const,
        },
      ],
      truncatedPulls: [],
      unverifiableActors: [],
    })) as never,
    suppressNewNormalTrainStaging: true,
    maxNewNormalTrains: 0,
  })
  assert.equal(repairRes.action, 'staged_train', 'repair train MUST NEVER yield to direct queue even when suppressNewNormalTrainStaging=true')
  assert.equal(repairRes.run.repair, true)
})

test('speculative child train promotion waits bounded grace window on transient GitHub propagation (UNKNOWN mergeable / base lag) without discarding CI, while immediately aborting confirmed hazards and timing out fail-closed across restarts', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { activeTrainRuns, stepTrain } = await import('../trainWriter.ts')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')

  const dir = mkdtempSync(join(tmpdir(), 'bakery-train-prop-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'coordination.sqlite')

  const repo = 'acme/widget'
  const base0 = 'f013075700000000000000000000000000000001'
  const mergedParentSha = '3663801a00000000000000000000000000000002'
  const foreignSha = '9999999900000000000000000000000000000099'
  const rider1609Head = '015f2ef800000000000000000000000000001609'
  const rider1610Head = '015f2ef800000000000000000000000000001610'
  const train271Head = '3348390c00000000000000000000000000000271'
  const train272Head = '4448390c00000000000000000000000000000272'
  const train271MergeSha = '5558390c00000000000000000000000000000271'

  const policy: RepoPolicy = {
    branch: 'main',
    trainPolicy: true,
    trainExecution: true,
    trainMergeMethod: 'squash',
    trainMaxSize: 1,
    trainPipelineDepth: 3,
    trainContinuousLanding: true,
    trainAuthorizedActors: ['reviewer-a'],
    requiredPrChecks: ['CI gate'],
  }

  const seedPipeline = (targetDb: InstanceType<typeof DatabaseSync>, opts?: { multiRider?: boolean }) => {
    activeTrainRuns(targetDb, repo)
    const now0 = 1_800_000_000_000
    // Parent train/270 already landed via squash (base0 -> mergedParentSha).
    targetDb.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'landed',
      JSON.stringify({
        id: 1,
        trainNumber: 270,
        repo,
        baseSha: base0,
        targetBranch: 'main',
        trainBranch: 'train/270',
        trainHead: '1111111100000000000000000000000000000270',
        trainPullNumber: 1700,
        trainPullUrl: `https://github.com/${repo}/pull/1700`,
        repair: false,
        riders: [{ number: 1608, head: '1608'.padEnd(40, '0'), base: base0, target: 'main' }],
        state: 'landed',
        mergeSha: mergedParentSha,
        mergeMethod: 'squash',
        createdAt: now0 - 600_000,
        updatedAt: now0 - 1_000,
      }),
      now0 - 1_000,
    )
    const childRiders = opts?.multiRider
      ? [
          { number: 1609, head: rider1609Head, base: base0, target: 'main' },
          { number: 1610, head: rider1610Head, base: base0, target: 'main' },
        ]
      : [{ number: 1609, head: rider1609Head, base: base0, target: 'main' }]
    targetDb.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'checking',
      JSON.stringify({
        id: 2,
        trainNumber: 271,
        repo,
        baseSha: base0,
        targetBranch: 'main',
        trainBranch: 'train/271',
        trainHead: train271Head,
        trainPullNumber: 1701,
        trainPullUrl: `https://github.com/${repo}/pull/1701`,
        parentTrainId: 1,
        parentHead: '1111111100000000000000000000000000000270',
        speculative: true,
        pushedByUs: true,
        repair: false,
        riders: childRiders,
        state: 'checking',
        createdAt: now0 - 522_000,
        updatedAt: now0 - 5_000,
      }),
      now0 - 5_000,
    )
    if (!opts?.multiRider) {
      targetDb.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
        repo,
        'checking',
        JSON.stringify({
          id: 3,
          trainNumber: 272,
          repo,
          baseSha: base0,
          targetBranch: 'main',
          trainBranch: 'train/272',
          trainHead: train272Head,
          trainPullNumber: 1702,
          trainPullUrl: `https://github.com/${repo}/pull/1702`,
          parentTrainId: 2,
          parentHead: train271Head,
          speculative: true,
          pushedByUs: true,
          repair: false,
          riders: [{ number: 1610, head: rider1610Head, base: base0, target: 'main' }],
          state: 'checking',
          createdAt: now0 - 300_000,
          updatedAt: now0 - 5_000,
        }),
        now0 - 5_000,
      )
    }
    return now0
  }

  const makePull = (
    number: number,
    head: string,
    base: string,
    overrides?: Partial<{ mergeable: string | undefined; draft: boolean; review: string; labels: string[] }>,
  ) => ({
    number,
    title: `feat: PR #${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    author: 'dev-1',
    draft: overrides?.draft ?? false,
    head,
    base,
    target: 'main',
    source: `feat/pr-${number}`,
    labels: overrides?.labels ?? ['queue: approved'],
    review: overrides?.review ?? 'APPROVED',
    ci: 'SUCCESS',
    ...(overrides && 'mergeable' in overrides
      ? overrides.mergeable !== undefined
        ? { mergeable: overrides.mergeable }
        : {}
      : { mergeable: 'MERGEABLE' }),
    issues: [],
    files: [`src/pr-${number}.ts`],
    train: { fast: 'passed' as const, scope: 'full' as const, previousFailure: false },
  })

  // === Scenario 1: Post-squash promotion survives GraphQL main/base lag + UNKNOWN mergeable across restart, then lands #1701 with 0 duplicate PRs ===
  const db1 = new DatabaseSync(dbPath)
  const t0 = seedPipeline(db1)
  let clock = t0
  let closedPulls: number[] = []
  let deletedBranches: string[] = []
  let createdPulls = 0
  let mergedPulls: { number: number; sha: string }[] = []
  let liveTip = mergedParentSha
  let overviewMainSha = base0 // Tick 1: GraphQL read-replica lag still shows parent.baseSha!
  let pr1609Base = base0 // Tick 1: PR base still lags at rider.base!
  let pr1609Mergeable: string | undefined = 'UNKNOWN'
  let pr1610Mergeable: string | undefined = 'UNKNOWN'

  const makeDeps = (targetDb: InstanceType<typeof DatabaseSync>, opts?: { treeMatches?: boolean; withdrawApprovalFor?: number[]; graceMs?: number }) => ({
    get: async (path: string) => {
      if (path.endsWith('/pulls/1701')) {
        return { state: 'open', title: 'feat(train): #1609', head: { sha: train271Head, ref: 'train/271' }, base: { ref: 'main' } }
      }
      if (path.endsWith('/pulls/1702')) {
        return { state: 'open', title: 'feat(train): #1610', head: { sha: train272Head, ref: 'train/272' }, base: { ref: 'main' } }
      }
      return null
    },
    root: `repos/${repo}`,
    policy,
    git: {
      exclusive: async <T>(fn: () => Promise<T>) => fn(),
      tip: () => liveTip,
      assembleTrain: () => '8'.repeat(40),
      verifyMergeTreeMatches: () => opts?.treeMatches ?? true,
      pushNewBranch: () => {},
      deleteRemoteBranch: (branch: string) => {
        deletedBranches.push(branch)
        return true
      },
    },
    writer: {
      gitEnv: async () => ({}),
      createPull: async () => {
        createdPulls++
        return { number: 1999, html_url: `https://github.com/${repo}/pull/1999` }
      },
      closePull: async (n: number) => {
        closedPulls.push(n)
      },
      mergePull: async (n: number, sha: string) => {
        mergedPulls.push({ number: n, sha })
        liveTip = train271MergeSha
        return { merged: true, sha: train271MergeSha }
      },
    },
    readOverview: async () => ({
      branch: 'main',
      main: { sha: overviewMainSha, state: 'pending', problems: [] },
      truncated: false,
      pulls: [
        makePull(1609, rider1609Head, pr1609Base, { mergeable: pr1609Mergeable }) as never,
        makePull(1610, rider1610Head, pr1609Base, { mergeable: pr1610Mergeable }) as never,
      ],
    }),
    readHeadChecks: async (headSha: string) => ({
      sha: headSha,
      state: 'passed',
      count: 1,
      passed: ['CI gate'],
      problems: [],
    }),
    readAuthority: async (pulls: readonly { number: number; head: string }[]) => ({
      approvals: pulls
        .filter((p) => !(opts?.withdrawApprovalFor ?? []).includes(p.number))
        .map((p) => ({
          number: p.number,
          head: p.head,
          at: t0 - 10_000,
          actor: 'reviewer-a',
          authorized: true,
          action: 'approve' as const,
          source: 'github_label' as const,
        })),
      repairAudits: [],
      truncatedPulls: [],
      unverifiableActors: [],
    }),
    riderPropagationGraceMs: opts?.graceMs ?? 30_000,
    now: () => clock,
  })

  // Tick 1 (t0): GraphQL main/base lag + UNKNOWN mergeable on #1609 & #1610 -> waits cleanly (NO abort, NO merge!).
  const r1 = await stepTrain(db1, repo, makeDeps(db1))
  assert.equal(r1.action, 'waiting_rider_propagation')
  assert.equal(closedPulls.length, 0, 'train/271 and train/272 MUST NOT be closed during transient propagation')
  assert.equal(mergedPulls.length, 0, 'mergePull MUST NEVER run during transient propagation wait')
  assert.equal(activeTrainRuns(db1, repo).length, 2, 'both train/271 and downstream train/272 remain alive')
  assert.equal(activeTrainRuns(db1, repo)[0].transientRiderWaitSince, t0)
  assert.equal(activeTrainRuns(db1, repo)[1].transientRiderWaitSince, t0)
  db1.close()

  // Simulate process restart + Tick 2 (t0 + 4s): main & base caught up, #1609 still UNKNOWN -> continues bounded wait with persisted timer!
  clock = t0 + 4_000
  overviewMainSha = mergedParentSha
  pr1609Base = mergedParentSha
  const db2 = new DatabaseSync(dbPath)
  t.after(() => db2.close())
  const r2 = await stepTrain(db2, repo, makeDeps(db2))
  assert.equal(r2.action, 'waiting_rider_propagation')
  if (r2.action === 'waiting_rider_propagation') {
    assert.equal(r2.waitedMs, 4_000, 'grace timer persists across process restart')
    assert.equal(r2.reason, 'mergeable_unknown:#1609')
  }
  assert.equal(mergedPulls.length, 0)
  assert.equal(closedPulls.length, 0)

  // Tick 3 (t0 + 9s): GitHub finishes computing MERGEABLE -> train/271 promotes and lands cleanly without recreating #1702!
  clock = t0 + 9_000
  pr1609Mergeable = 'MERGEABLE'
  pr1610Mergeable = 'MERGEABLE'
  const r3 = await stepTrain(db2, repo, makeDeps(db2))
  assert.equal(r3.action, 'landed_train')
  assert.equal(mergedPulls.length, 1)
  assert.equal(mergedPulls[0].number, 1701)
  assert.equal(mergedPulls[0].sha, train271Head)
  assert.equal(createdPulls, 0, 'zero duplicate train PRs created')
  assert.equal(closedPulls.length, 0, 'zero wasted train aborts')
  const remaining = activeTrainRuns(db2, repo)
  assert.equal(remaining.length, 1, 'downstream train/272 stays alive as next front train')
  assert.equal(remaining[0].trainNumber, 272)

  // === Scenario 2: Grace timeout fails closed across restarts (NEVER waits forever, NEVER merges) ===
  const dbTimeout = new DatabaseSync(':memory:')
  t.after(() => dbTimeout.close())
  const tTo = seedPipeline(dbTimeout)
  clock = tTo
  liveTip = mergedParentSha
  overviewMainSha = mergedParentSha
  pr1609Base = mergedParentSha
  pr1609Mergeable = 'UNKNOWN'
  pr1610Mergeable = 'MERGEABLE'
  closedPulls = []
  mergedPulls = []
  const to1 = await stepTrain(dbTimeout, repo, makeDeps(dbTimeout, { graceMs: 15_000 }))
  assert.equal(to1.action, 'waiting_rider_propagation')
  clock = tTo + 15_001
  const to2 = await stepTrain(dbTimeout, repo, makeDeps(dbTimeout, { graceMs: 15_000 }))
  assert.equal(to2.action, 'aborted_train')
  if (to2.action === 'aborted_train') {
    assert.equal(to2.reason, 'rider_invalidated:#1609:mergeable_unknown_timeout')
  }
  assert.equal(mergedPulls.length, 0)
  assert.ok(closedPulls.includes(1701))

  // === Scenario 3: Confirmed hazards abort IMMEDIATELY with exact sub-reasons (never wait or get masked!) ===
  // 3a. CONFLICTING -> immediate abort with mergeable_conflicting
  const dbConflict = new DatabaseSync(':memory:')
  t.after(() => dbConflict.close())
  clock = seedPipeline(dbConflict)
  pr1609Mergeable = 'CONFLICTING'
  const cRes = await stepTrain(dbConflict, repo, makeDeps(dbConflict))
  assert.equal(cRes.action, 'aborted_train')
  if (cRes.action === 'aborted_train') assert.equal(cRes.reason, 'rider_invalidated:#1609:mergeable_conflicting')

  // 3b. Foreign base SHA (not rider.base / not liveTip) -> immediate abort with base_mismatch
  const dbForeign = new DatabaseSync(':memory:')
  t.after(() => dbForeign.close())
  clock = seedPipeline(dbForeign)
  pr1609Mergeable = 'UNKNOWN'
  pr1609Base = foreignSha
  const fRes = await stepTrain(dbForeign, repo, makeDeps(dbForeign))
  assert.equal(fRes.action, 'aborted_train')
  if (fRes.action === 'aborted_train') assert.equal(fRes.reason, 'rider_invalidated:#1609:base_mismatch')

  // 3c. Approval withdrawn while mergeable=UNKNOWN -> immediate abort with approval_withdrawn_or_stale
  const dbUnapproved = new DatabaseSync(':memory:')
  t.after(() => dbUnapproved.close())
  clock = seedPipeline(dbUnapproved)
  pr1609Base = mergedParentSha
  pr1609Mergeable = 'UNKNOWN'
  const uRes = await stepTrain(dbUnapproved, repo, makeDeps(dbUnapproved, { withdrawApprovalFor: [1609] }))
  assert.equal(uRes.action, 'aborted_train')
  if (uRes.action === 'aborted_train') assert.equal(uRes.reason, 'approval_withdrawn_or_stale:#1609')

  // 3d. Tree mismatch while mergeable=UNKNOWN -> immediate speculative_tree_mismatch
  const dbTree = new DatabaseSync(':memory:')
  t.after(() => dbTree.close())
  clock = seedPipeline(dbTree)
  pr1609Mergeable = 'UNKNOWN'
  const tmRes = await stepTrain(dbTree, repo, makeDeps(dbTree, { treeMatches: false }))
  assert.equal(tmRes.action, 'aborted_train')
  if (tmRes.action === 'aborted_train') assert.equal(tmRes.reason, 'speculative_tree_mismatch')

  // 3e. Multi-rider train: rider #1609 UNKNOWN + rider #1610 CONFLICTING -> immediate abort (never masked!)
  const dbMulti = new DatabaseSync(':memory:')
  t.after(() => dbMulti.close())
  clock = seedPipeline(dbMulti, { multiRider: true })
  pr1609Mergeable = 'UNKNOWN'
  pr1610Mergeable = 'CONFLICTING'
  const mRes = await stepTrain(dbMulti, repo, makeDeps(dbMulti))
  assert.equal(mRes.action, 'aborted_train')
  if (mRes.action === 'aborted_train') assert.equal(mRes.reason, 'rider_invalidated:#1610:mergeable_conflicting')

  // 3f. Downstream CONFLICTING aborts downstream immediately while front train stays untouched!
  const dbDown = new DatabaseSync(':memory:')
  t.after(() => dbDown.close())
  clock = seedPipeline(dbDown)
  pr1609Mergeable = 'UNKNOWN'
  pr1610Mergeable = 'CONFLICTING'
  closedPulls = []
  const dRes = await stepTrain(dbDown, repo, makeDeps(dbDown))
  assert.equal(dRes.action, 'waiting_rider_propagation', 'front train/271 waits on its own transient UNKNOWN')
  assert.deepEqual(closedPulls, [1702], 'downstream train/272 with CONFLICTING rider #1610 is aborted immediately')
  const abortedDown = dbDown.prepare('SELECT payload FROM train_runs WHERE id=3').get() as { payload: string }
  assert.equal(JSON.parse(abortedDown.payload).reason, 'downstream_rider_invalidated:#1610:mergeable_conflicting')

  // === Scenario 4: Depth-3 handoff (train/270 -> train/271 -> train/272) regression for Blockers 1 & 2 ===
  // train/272 starts downstream with transientRiderWaitSince=t0 on M1; train/271 lands M1->M2 at t0+25s (graceMs=30s).
  // train/272 then promotes onto M2 while GraphQL lags at M1 (parent.baseSha !== rider.base=B0!) and mergeable=UNKNOWN.
  // It MUST get a fresh grace window keyed to M2 (surviving past t0+35s) AND accept parent.baseSha=M1 as valid lag,
  // then land cleanly once M2 + MERGEABLE propagate!
  const dbDepth3 = new DatabaseSync(':memory:')
  t.after(() => dbDepth3.close())
  const tD3 = seedPipeline(dbDepth3)
  const train272MergeSha = '6668390c00000000000000000000000000000272'
  clock = tD3
  liveTip = mergedParentSha // M1
  overviewMainSha = mergedParentSha
  pr1609Base = mergedParentSha
  pr1609Mergeable = 'UNKNOWN'
  pr1610Mergeable = 'UNKNOWN'
  closedPulls = []
  mergedPulls = []
  const d3Deps = (graceMs = 30_000) => {
    const base = makeDeps(dbDepth3, { graceMs })
    return {
      ...base,
      writer: {
        ...base.writer,
        mergePull: async (n: number, sha: string) => {
          mergedPulls.push({ number: n, sha })
          const mSha = n === 1701 ? train271MergeSha : train272MergeSha
          liveTip = mSha
          return { merged: true, sha: mSha }
        },
      },
    }
  }
  // Tick 1 (tD3): train/271 waits on M1, downstream train/272 records transientRiderWaitSince=tD3 on M1.
  const d3t1 = await stepTrain(dbDepth3, repo, d3Deps(30_000))
  assert.equal(d3t1.action, 'waiting_rider_propagation')
  assert.equal(activeTrainRuns(dbDepth3, repo)[1].transientRiderWaitSince, tD3)
  assert.equal(activeTrainRuns(dbDepth3, repo)[1].transientRiderWaitBaseSha, mergedParentSha)

  // Tick 2 (tD3 + 25s): train/271 clears & lands M1 -> M2 (without pruning downstream!).
  clock = tD3 + 25_000
  pr1609Mergeable = 'MERGEABLE'
  pr1610Mergeable = 'MERGEABLE'
  const d3t2 = await stepTrain(dbDepth3, repo, d3Deps(30_000))
  assert.equal(d3t2.action, 'landed_train')
  assert.equal(liveTip, train271MergeSha) // M2!

  // Tick 3 (tD3 + 26s): train/272 becomes front for M2 while GraphQL still serves M1 (parent.baseSha !== B0) + UNKNOWN!
  // Blocker 1: M1 MUST be recognized as parent.baseSha lag (NOT base_mismatch)!
  // Blocker 2: waitSince MUST reset to tD3+26s for new liveTip M2 (NOT reuse stale tD3 from M1)!
  clock = tD3 + 26_000
  overviewMainSha = mergedParentSha // M1 lag!
  pr1609Base = mergedParentSha // PR #1610 base lags at M1 (!== rider.base=B0)!
  pr1610Mergeable = 'UNKNOWN'
  const d3t3 = await stepTrain(dbDepth3, repo, d3Deps(30_000))
  assert.equal(d3t3.action, 'waiting_rider_propagation', 'depth-3 child accepts parent.baseSha M1 lag and resets grace for M2')
  if (d3t3.action === 'waiting_rider_propagation') {
    assert.equal(d3t3.waitedMs, 0, 'fresh grace window begins on new liveTip M2')
  }
  assert.equal(activeTrainRuns(dbDepth3, repo)[0].transientRiderWaitBaseSha, train271MergeSha)

  // Tick 4 (tD3 + 35s > tD3 + 30s, but only 9s into M2 window!): still waits cleanly (proving stale M1 timer did NOT poison M2)!
  clock = tD3 + 35_000
  const d3t4 = await stepTrain(dbDepth3, repo, d3Deps(30_000))
  assert.equal(d3t4.action, 'waiting_rider_propagation')
  if (d3t4.action === 'waiting_rider_propagation') {
    assert.equal(d3t4.waitedMs, 9_000)
  }

  // Tick 5 (tD3 + 37s): GraphQL catches up to M2 + MERGEABLE -> train/272 lands cleanly!
  clock = tD3 + 37_000
  overviewMainSha = train271MergeSha
  pr1609Base = train271MergeSha
  pr1610Mergeable = 'MERGEABLE'
  const d3t5 = await stepTrain(dbDepth3, repo, d3Deps(30_000))
  assert.equal(d3t5.action, 'landed_train')
  assert.equal(mergedPulls.length, 2)
  assert.equal(mergedPulls[1].number, 1702)
  assert.equal(closedPulls.length, 0)

  // === Scenario 5: Non-speculative base_mismatch, third-SHA base_moved, and downstream UNKNOWN timeout ===
  // 5a. Non-speculative front train (parentTrainId == null) with livePr.base !== rider.base -> immediate base_mismatch!
  const dbNonSpec = new DatabaseSync(':memory:')
  t.after(() => dbNonSpec.close())
  activeTrainRuns(dbNonSpec, repo)
  clock = tD3
  liveTip = base0
  overviewMainSha = base0
  pr1609Base = foreignSha
  pr1609Mergeable = 'MERGEABLE'
  dbNonSpec.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
    repo,
    'checking',
    JSON.stringify({
      id: 20,
      trainNumber: 271,
      repo,
      baseSha: base0,
      targetBranch: 'main',
      trainBranch: 'train/271',
      trainHead: train271Head,
      trainPullNumber: 1701,
      trainPullUrl: `https://github.com/${repo}/pull/1701`,
      pushedByUs: true,
      repair: false,
      riders: [{ number: 1609, head: rider1609Head, base: base0, target: 'main' }],
      state: 'checking',
      createdAt: tD3 - 10_000,
      updatedAt: tD3 - 5_000,
    }),
    tD3 - 5_000,
  )
  const nsDeps = {
    ...makeDeps(dbNonSpec),
    readOverview: async () => ({
      branch: 'main',
      main: { sha: base0, state: 'passed', problems: [] },
      truncated: false,
      pulls: [makePull(1609, rider1609Head, foreignSha, { mergeable: 'MERGEABLE' }) as never],
    }),
  }
  const nsRes = await stepTrain(dbNonSpec, repo, nsDeps)
  assert.equal(nsRes.action, 'aborted_train')
  if (nsRes.action === 'aborted_train') assert.equal(nsRes.reason, 'rider_invalidated:#1609:base_mismatch')

  // 5b. Speculative train with third-SHA overview.main.sha (neither parent.mergeSha nor parent.baseSha) -> immediate base_moved!
  const dbThird = new DatabaseSync(':memory:')
  t.after(() => dbThird.close())
  clock = seedPipeline(dbThird)
  liveTip = mergedParentSha
  overviewMainSha = foreignSha
  pr1609Base = mergedParentSha
  pr1609Mergeable = 'UNKNOWN'
  const thirdRes = await stepTrain(dbThird, repo, makeDeps(dbThird))
  assert.equal(thirdRes.action, 'aborted_train')
  if (thirdRes.action === 'aborted_train') assert.equal(thirdRes.reason, 'base_moved')

  // 5c. Downstream UNKNOWN exceeding graceMs -> fails closed with downstream_rider_invalidated:#1610:mergeable_unknown_timeout!
  const dbDownTo = new DatabaseSync(':memory:')
  t.after(() => dbDownTo.close())
  const tDt = seedPipeline(dbDownTo)
  clock = tDt
  liveTip = mergedParentSha
  overviewMainSha = mergedParentSha
  pr1609Base = mergedParentSha
  pr1609Mergeable = 'MERGEABLE'
  pr1610Mergeable = 'UNKNOWN'
  closedPulls = []
  const downDeps = {
    ...makeDeps(dbDownTo, { graceMs: 15_000 }),
    readHeadChecks: async (headSha: string) => ({
      sha: headSha,
      state: 'pending',
      count: 1,
      passed: [],
      problems: [{ kind: 'check_run', name: 'CI gate', result: 'pending', url: '', id: 1 }],
    }),
  }
  const dt1 = await stepTrain(dbDownTo, repo, downDeps)
  assert.equal(dt1.action, 'waiting_train_ci')
  assert.equal(closedPulls.length, 0, 'downstream train/272 waits during grace window')
  clock = tDt + 15_001
  const dt2 = await stepTrain(dbDownTo, repo, downDeps)
  assert.equal(dt2.action, 'waiting_train_ci')
  assert.deepEqual(closedPulls, [1702], 'downstream train/272 aborts fail-closed once UNKNOWN exceeds grace window')
  const abortedDownTo = dbDownTo.prepare('SELECT payload FROM train_runs WHERE id=3').get() as { payload: string }
  assert.equal(
    JSON.parse(abortedDownTo.payload).reason,
    'downstream_rider_invalidated:#1610:mergeable_unknown_timeout',
  )
})

test('trustedAutomatedPullRules verifies unforgeable GitHub platform provenance for automated release PRs and rejects every spoofing/tampering attack', async (t) => {
  const {
    collectPullImplementerProvenance,
    evaluateBakeryPullAuthority,
    isDisjointLandedTrainChain,
    readEffectiveTrainAuthority,
    recordPullVerdict,
    verifyAutomatedPullProvenance,
  } = await import('../pullAuthority.ts')
  const { repoPolicySchema } = await import('../repoPolicy.ts')

  const repo = 'acme/widget'
  const root = `repos/${repo}`
  const headSha = 'd710ab4a9b506825148ee4f34d2a2331b1b69ba8'
  const baseSha = '2eb08e888c092bf171a5f8dda2205b5c3aa0b6c3'
  const nextBaseSha = '3eb08e888c092bf171a5f8dda2205b5c3aa0b6c4'
  const prevSha = '4729634670000000000000000000000000000000'

  const policy = repoPolicySchema.parse({
    branch: 'main',
    trainPolicy: true,
    trainApprovalMode: 'independent_subagent',
    trainReviewerSlots: ['win-sgkang-1', 'air-macbook-2', 'macmini-1'],
    trustedAutomatedPullRules: [
      {
        name: 'changeset-release',
        workflowPath: '.github/workflows/release.yml',
        targetBranch: 'main',
        headRefPattern: '^changeset-release/main$',
        actorLogin: 'github-actions',
        allowedPathPatterns: [
          '^package\\.json$',
          '^packages/[^/]+/package\\.json$',
          '^packages/[^/]+/CHANGELOG\\.md$',
          '^\\.changeset/[^/]+\\.md$',
          '^pnpm-lock\\.yaml$',
        ],
      },
    ],
  })

  const releaseFiles = [
    'packages/core/package.json',
    'packages/core/CHANGELOG.md',
    '.changeset/release-notes.md',
  ]
  const basePr = {
    number: 1649,
    title: 'chore: version packages',
    url: `https://github.com/${repo}/pull/1649`,
    author: 'github-actions',
    draft: false,
    head: headSha,
    base: baseSha,
    prBaseSha: baseSha,
    target: 'main',
    source: 'changeset-release/main',
    labels: [] as string[],
    issues: [] as number[],
    files: releaseFiles,
    changedFiles: releaseFiles.length,
    ci: 'SUCCESS',
    failedChecks: [] as string[],
    review: 'UNKNOWN',
    mergeable: 'MERGEABLE',
    headAt: '2026-12-31T19:42:35Z',
    headPushedAt: '2026-12-31T19:42:39Z',
    train: {
      fast: 'passed' as const,
      deferred: false,
      scope: 'fast' as const,
      policyGateCount: 0,
      policyGateRuns: [],
      previousFailure: null,
    },
  }

  const slots = [
    { slot: 'win-sgkang-1@u1', roles: ['review', 'windows'], device: 'win-box', revoked: false },
    { slot: 'air-macbook-2@u2', roles: ['review', 'macos'], device: 'air-box', revoked: false },
    { slot: 'macmini-1@u3', roles: ['build', 'review'], device: 'mini-box', revoked: false },
  ]

  const makeMockGitHub = (overrides?: {
    activity?: any[] | Error
    timelineNodes?: any[]
    runs?: any[]
    jobs?: any[]
    commits?: any[]
  }) => {
    const calls: string[] = []
    const get = async (path: string): Promise<any> => {
      calls.push(path)
      if (path.startsWith(`${root}/activity?`)) {
        if (overrides?.activity instanceof Error) throw overrides.activity
        if (overrides?.activity !== undefined) return overrides.activity
        return [
          {
            id: 901,
            ref: 'refs/heads/changeset-release/main',
            activity_type: 'force_push',
            before: prevSha,
            after: headSha,
            timestamp: '2026-12-31T19:42:39Z',
            actor: { login: 'github-actions[bot]', type: 'Bot' },
          },
        ]
      }
      if (path.startsWith(`${root}/actions/runs?`)) {
        return {
          workflow_runs:
            overrides?.runs ?? [
              {
                id: 53027057280,
                path: '.github/workflows/release.yml',
                event: 'push',
                head_branch: 'main',
                head_sha: baseSha,
                status: 'completed',
                conclusion: 'success',
                run_started_at: '2026-12-31T19:41:50Z',
                updated_at: '2026-12-31T19:42:45Z',
              },
            ],
        }
      }
      if (path.includes('/actions/runs/') && path.includes('/jobs')) {
        const jobs =
          overrides?.jobs ?? [
            {
              id: 7771,
              name: 'Version Packages pull request',
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-12-31T19:42:20Z',
              completed_at: '2026-12-31T19:42:42Z',
            },
          ]
        return { total_count: jobs.length, jobs }
      }
      if (path.startsWith(`${root}/pulls/1649/commits`)) {
        return (
          overrides?.commits ?? [
            {
              sha: headSha,
              parents: [{ sha: baseSha }],
              author: null,
              committer: null,
              commit: {
                committer: { date: '2026-12-31T19:42:35Z' },
              },
            },
          ]
        )
      }
      if (path.startsWith(`${root}/issues/1649/events`)) return []
      if (path.startsWith(`${root}/pulls/1649/reviews`)) return []
      throw Error(`unexpected REST path: ${path}`)
    }
    const query = async (fields: string) => {
      calls.push('graphql:' + fields.slice(0, 40))
      return {
        pullRequest: {
          timelineItems: {
            nodes:
              overrides?.timelineNodes ?? [
                {
                  createdAt: '2026-12-31T19:42:39Z',
                  actor: { __typename: 'Bot', login: 'github-actions' },
                  afterCommit: { oid: headSha },
                },
              ],
          },
        },
      }
    }
    return { get, query, calls }
  }

  // 1. Happy path A: REST /activity Bot force_push + completed release.yml push run + linear unsigned bot commit.
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const ghOk = makeMockGitHub()
  const provOk = await verifyAutomatedPullProvenance(ghOk.get, root, repo, basePr, policy, { query: ghOk.query })
  assert.equal(provOk.matchedRule, 'changeset-release')
  assert.ok(provOk.verified)
  assert.equal(provOk.verified.pushSource, 'repo_activity')
  assert.equal(provOk.verified.workflowRunId, 53027057280)
  assert.equal(provOk.verified.commitCount, 1)

  const verdictRes = recordPullVerdict({
    db,
    repo,
    authenticatedSlot: slots[0],
    allSlots: slots,
    policy,
    main: { branch: 'main', sha: baseSha, state: 'passed' },
    pr: basePr,
    automatedProvenance: provOk.verified,
    now: Date.parse('2026-12-31T19:45:00Z'),
    args: {
      requestId: '11111111-1111-4111-8111-111111111649',
      number: 1649,
      kind: 'approve',
      verdict: 'pass',
      head: headSha,
      base: baseSha,
      target: 'main',
      summary: 'Verified 70 release version bumps, changelog entries, and 22/22 green CI checks on exact head.',
      verifiedFiles: releaseFiles,
      checksObserved: ['CI gate', 'release-compatibility'],
      stopped: true,
    },
  })
  assert.equal(verdictRes.recorded, true)
  assert.equal(verdictRes.provenanceSource, 'automated_workflow')
  assert.equal(verdictRes.automatedRule, 'changeset-release')
  assert.equal(verdictRes.automatedWorkflowRunId, 53027057280)

  // readEffectiveTrainAuthority verifies live automated provenance and produces an authorized approval.
  const effAuth = await readEffectiveTrainAuthority(db, ghOk.get, root, repo, [basePr], policy, slots, {
    query: ghOk.query,
  })
  assert.equal(effAuth.approvals.length, 1)
  assert.equal(effAuth.approvals[0].authorized, true)
  assert.equal(effAuth.approvals[0].actor, 'win-sgkang-1@u1')

  // 2. Happy path B: GraphQL HeadRefForcePushedEvent fallback when /activity is unavailable or lagging behind force-push.
  const ghTimeline = makeMockGitHub({ activity: Error('403 forbidden') })
  const provTimeline = await verifyAutomatedPullProvenance(ghTimeline.get, root, repo, basePr, policy, {
    query: ghTimeline.query,
  })
  assert.ok(provTimeline.verified)
  assert.equal(provTimeline.verified.pushSource, 'timeline_force_push')

  const ghLagging = makeMockGitHub({
    activity: [
      {
        id: 900,
        ref: 'refs/heads/changeset-release/main',
        activity_type: 'force_push',
        before: baseSha,
        after: prevSha,
        timestamp: '2026-12-31T19:00:00Z',
        actor: { login: 'github-actions[bot]', type: 'Bot' },
      },
    ],
  })
  const provLagging = await verifyAutomatedPullProvenance(ghLagging.get, root, repo, basePr, policy, {
    query: ghLagging.query,
  })
  assert.ok(provLagging.verified)
  assert.equal(provLagging.verified.pushSource, 'timeline_force_push')

  // Unparseable /activity timestamp with mismatched head MUST fail closed (never fall open to GraphQL timeline!).
  const ghBadActTs = makeMockGitHub({
    activity: [
      {
        id: 900,
        ref: 'refs/heads/changeset-release/main',
        activity_type: 'force_push',
        before: baseSha,
        after: prevSha,
        timestamp: 'not-a-timestamp',
        actor: { login: 'gronxb', type: 'User' },
      },
    ],
  })
  const provBadActTs = await verifyAutomatedPullProvenance(ghBadActTs.get, root, repo, basePr, policy, {
    query: ghBadActTs.query,
  })
  assert.equal(provBadActTs.verified, null)
  assert.equal(provBadActTs.reason, 'automated_pull_activity_head_mismatch')

  // 3. Attack 1: Human pushes spoofed unsigned commit onto changeset-release/main -> REJECTED!
  const ghHumanPush = makeMockGitHub({
    activity: [
      {
        id: 902,
        ref: 'refs/heads/changeset-release/main',
        activity_type: 'force_push',
        before: prevSha,
        after: headSha,
        timestamp: '2026-12-31T19:42:39Z',
        actor: { login: 'gronxb', type: 'User' },
      },
    ],
  })
  const provHuman = await verifyAutomatedPullProvenance(ghHumanPush.get, root, repo, basePr, policy, {
    query: ghHumanPush.query,
  })
  assert.equal(provHuman.verified, null)
  assert.equal(provHuman.reason, 'automated_pull_pusher_not_trusted_bot')
  assert.throws(
    () =>
      recordPullVerdict({
        db,
        repo,
        authenticatedSlot: slots[1],
        allSlots: slots,
        policy,
        main: { branch: 'main', sha: baseSha, state: 'passed' },
        pr: basePr,
        automatedProvenance: provHuman.verified,
        automatedProvenanceReason: provHuman.reason,
        now: Date.parse('2026-12-31T19:46:00Z'),
        args: {
          requestId: '22222222-2222-4222-8222-222222222649',
          number: 1649,
          kind: 'approve',
          verdict: 'pass',
          head: headSha,
          base: baseSha,
          target: 'main',
          summary: 'Attempted approval on spoofed human push onto release branch must be rejected.',
          verifiedFiles: releaseFiles,
          checksObserved: ['CI gate'],
          stopped: true,
        },
      }),
    /pull_implementer_provenance_unknown: automated_pull_pusher_not_trusted_bot/,
  )

  // 4. Attack 2: Out-of-scope file change rejected with ZERO GitHub API calls!
  const ghScope = makeMockGitHub()
  const badScopePr = {
    ...basePr,
    files: [...releaseFiles, 'packages/core/src/backdoor.ts'],
    changedFiles: releaseFiles.length + 1,
  }
  const provBadScope = await verifyAutomatedPullProvenance(ghScope.get, root, repo, badScopePr, policy, {
    query: ghScope.query,
  })
  assert.equal(provBadScope.verified, null)
  assert.equal(provBadScope.reason, 'automated_pull_files_out_of_scope')
  assert.equal(ghScope.calls.length, 0, 'out-of-scope rejection must not make GitHub API calls')

  // 5. Attack 3: Failed / 0-job / wrong-head_sha / outside-window workflow runs -> all REJECTED!
  for (const badRunCase of [
    { label: '0 jobs', overrides: { jobs: [] } },
    {
      label: 'wrong head_sha',
      overrides: {
        runs: [
          {
            id: 53027057281,
            path: '.github/workflows/release.yml',
            event: 'push',
            head_branch: 'main',
            head_sha: prevSha,
            status: 'completed',
            conclusion: 'success',
            run_started_at: '2026-12-31T19:41:50Z',
            updated_at: '2026-12-31T19:42:45Z',
          },
        ],
      },
    },
    {
      label: 'timestamp outside window',
      overrides: {
        runs: [
          {
            id: 53027057282,
            path: '.github/workflows/release.yml',
            event: 'push',
            head_branch: 'main',
            head_sha: baseSha,
            status: 'completed',
            conclusion: 'success',
            run_started_at: '2026-12-31T18:00:00Z',
            updated_at: '2026-12-31T18:05:00Z',
          },
        ],
      },
    },
  ]) {
    const ghBadRun = makeMockGitHub(badRunCase.overrides)
    const res = await verifyAutomatedPullProvenance(ghBadRun.get, root, repo, basePr, policy, { query: ghBadRun.query })
    assert.equal(res.verified, null, badRunCase.label)
    assert.equal(res.reason, 'automated_pull_workflow_run_not_verified', badRunCase.label)
  }

  // 6. Attack 4: Smuggled commit (old timestamp / foreign GitHub user / merge commit / wrong parent) -> REJECTED!
  for (const badCommitCase of [
    {
      reason: 'automated_pull_commit_outside_workflow_window',
      commits: [
        {
          sha: headSha,
          parents: [{ sha: baseSha }],
          author: null,
          committer: null,
          commit: { committer: { date: '2026-12-31T17:00:00Z' } },
        },
      ],
    },
    {
      reason: 'automated_pull_commit_actor_mismatch',
      commits: [
        {
          sha: headSha,
          parents: [{ sha: baseSha }],
          author: { login: 'gronxb' },
          committer: null,
          commit: { committer: { date: '2026-12-31T19:42:35Z' } },
        },
      ],
    },
    {
      reason: 'automated_pull_non_linear_commit',
      commits: [
        {
          sha: headSha,
          parents: [{ sha: baseSha }, { sha: prevSha }],
          author: null,
          committer: null,
          commit: { committer: { date: '2026-12-31T19:42:35Z' } },
        },
      ],
    },
    {
      reason: 'automated_pull_commit_parent_mismatch',
      commits: [
        {
          sha: headSha,
          parents: [{ sha: prevSha }],
          author: null,
          committer: null,
          commit: { committer: { date: '2026-12-31T19:42:35Z' } },
        },
      ],
    },
  ]) {
    const ghBadCommit = makeMockGitHub({ commits: badCommitCase.commits })
    const res = await verifyAutomatedPullProvenance(ghBadCommit.get, root, repo, basePr, policy, {
      query: ghBadCommit.query,
    })
    assert.equal(res.verified, null)
    assert.equal(res.reason, badCommitCase.reason)
  }

  // 7. Attack 5: Local worker contamination MUST take precedence over automatedProvenance!
  db.exec('CREATE TABLE IF NOT EXISTS inspections (repo TEXT, number INTEGER, payload TEXT)')
  db.prepare('INSERT INTO inspections(repo, number, payload) VALUES(?, ?, ?)').run(
    repo,
    1649,
    JSON.stringify({ mode: 'edit', owner: 'macmini-1@u3', newHead: headSha }),
  )
  const contaminatedProv = collectPullImplementerProvenance(db, repo, basePr, slots, provOk.verified)
  assert.equal(contaminatedProv.hasWorkerRecord, true)
  assert.equal(contaminatedProv.provenanceSource, 'worker')
  assert.ok(contaminatedProv.hosts.has('macmini'), 'local editor host must remain blocked')

  // 8. Attack 6: Repair PR, draft PR, cross-repo fork, truncated files, and unconfigured policy all fail closed!
  for (const [label, mutatedPr, expectedReason] of [
    ['repair label', { ...basePr, labels: ['bakery:repair'] }, 'automated_pull_repair_not_allowed'],
    ['draft', { ...basePr, draft: true }, 'automated_pull_draft'],
    ['cross-repo fork', { ...basePr, source: null }, 'automated_pull_cross_repository'],
    ['truncated files', { ...basePr, changedFiles: 70 }, 'automated_pull_files_truncated'],
    ['missing changedFiles', { ...basePr, changedFiles: undefined }, 'automated_pull_files_truncated'],
  ] as [string, Omit<typeof basePr, 'source' | 'changedFiles'> & { source: string | null; changedFiles?: number }, string][]) {
    const ghMut = makeMockGitHub()
    const res = await verifyAutomatedPullProvenance(ghMut.get, root, repo, mutatedPr, policy, { query: ghMut.query })
    assert.equal(res.verified, null, label)
    assert.equal(res.reason, expectedReason, label)
    assert.equal(ghMut.calls.length, 0, `${label} must fail closed before API calls`)
  }
  const ghNoOptIn = makeMockGitHub()
  const noOptInRes = await verifyAutomatedPullProvenance(
    ghNoOptIn.get,
    root,
    repo,
    basePr,
    { branch: 'main' },
    { query: ghNoOptIn.query },
  )
  assert.equal(noOptInRes.verified, null)
  assert.equal(noOptInRes.reason, 'no_trusted_automated_pull_rules')
  assert.equal(ghNoOptIn.calls.length, 0)

  // 9. Attack 7: Base drift invalidation — automated PR approval NEVER carries across a moved base!
  const dbClean = new DatabaseSync(':memory:')
  t.after(() => dbClean.close())
  recordPullVerdict({
    db: dbClean,
    repo,
    authenticatedSlot: slots[0],
    allSlots: slots,
    policy,
    main: { branch: 'main', sha: baseSha, state: 'passed' },
    pr: basePr,
    automatedProvenance: provOk.verified,
    now: Date.parse('2026-12-31T19:45:00Z'),
    args: {
      requestId: '33333333-3333-4333-8333-333333333649',
      number: 1649,
      kind: 'approve',
      verdict: 'pass',
      head: headSha,
      base: baseSha,
      target: 'main',
      summary: 'Verified exact release PR diff and checks on baseSha before base drift test.',
      verifiedFiles: releaseFiles,
      checksObserved: ['CI gate'],
      stopped: true,
    },
  })
  // Seed a disjoint landed train from baseSha -> nextBaseSha with touchedFiles so isDisjointLandedTrainChain is genuinely true.
  dbClean.exec('CREATE TABLE IF NOT EXISTS train_runs (id INTEGER PRIMARY KEY, repo TEXT, state TEXT, payload TEXT, updated_at INTEGER)')
  dbClean.prepare('INSERT INTO train_runs(id, repo, state, payload, updated_at) VALUES(1, ?, ?, ?, ?)').run(
    repo,
    'landed',
    JSON.stringify({
      id: 1,
      repo,
      state: 'landed',
      baseSha,
      mergeSha: nextBaseSha,
      touchedFiles: ['docs/unrelated.md'],
      riders: [{ number: 1700, files: ['docs/unrelated.md'] }],
    }),
    Date.parse('2026-12-31T19:46:00Z'),
  )
  assert.equal(
    isDisjointLandedTrainChain(dbClean, repo, baseSha, nextBaseSha, releaseFiles),
    true,
    'precondition: disjoint landed train chain must be valid so the automated_workflow guard is actually tested',
  )
  const movedPr = { ...basePr, base: nextBaseSha }
  const movedAuth = evaluateBakeryPullAuthority(
    dbClean,
    repo,
    [movedPr],
    policy,
    slots,
    new Map([[1649, { ...provOk.verified, base: nextBaseSha }]]),
  )
  assert.equal(movedAuth.approvals.length, 0, 'automated workflow PR approval must never carry across a moved base')
})

test('diagnosePolicySourceDrift detects duplicated diverging keys across per-repo policy and fleet config without leaking secrets or paths', async (t) => {
  const { clearRepoPolicyCache, diagnosePolicySourceDrift } = await import('../repoPolicy.ts')
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const tmp = mkdtempSync(join(tmpdir(), 'bakery-drift-'))
  t.after(() => {
    clearRepoPolicyCache()
    rmSync(tmp, { recursive: true, force: true })
  })
  mkdirSync(join(tmp, 'policies'), { recursive: true })
  mkdirSync(join(tmp, 'fleet'), { recursive: true })

  const repo = 'acme/widget'
  const ruleA = {
    name: 'rule-alpha',
    whenPathMatches: '^packages/alpha/.*\\.ts$',
    gates: ['macos'],
    requiredConsumers: ['starter-a'],
    hint: 'Verify starter-a.',
  }
  const ruleB = {
    name: 'rule-beta',
    whenPathMatches: '^packages/core/platform\\.js$',
    gates: ['linux', 'review'],
    requiredConsumers: ['cli-inventory'],
    requiredTests: ['packages/cli/test/inventory.test.ts'],
    hint: 'Verify cli-inventory.',
  }

  writeFileSync(
    join(tmp, 'policies', 'acme__widget.json'),
    JSON.stringify({
      repo,
      branch: 'main',
      trainMaxSize: 1,
      consumerVerificationRules: [ruleA, ruleB],
    }),
  )
  const fleetPath = join(tmp, 'fleet', 'fleet.json')
  writeFileSync(
    fleetPath,
    JSON.stringify({
      repo,
      branch: 'main',
      directory: '/private/secret/checkout',
      remote: 'https://github.com/acme/widget.git',
      tokens: { 'slot-1': 'a'.repeat(64) },
      consumerVerificationRules: [ruleA],
    }),
  )

  // 1. Default dataDir/fleet/fleet.json fallback detects drift even when BAKERY_FLEET_FILE is unset!
  const prevFleetEnv = process.env.BAKERY_FLEET_FILE
  delete process.env.BAKERY_FLEET_FILE
  t.after(() => {
    if (prevFleetEnv === undefined) delete process.env.BAKERY_FLEET_FILE
    else process.env.BAKERY_FLEET_FILE = prevFleetEnv
  })
  const defaultDrift = diagnosePolicySourceDrift(repo, { dataDirOverride: tmp })
  assert.equal(defaultDrift.hasDrift, true)
  assert.equal(defaultDrift.fleetSource, 'default_data_dir')
  assert.deepEqual(defaultDrift.driftedKeys, ['consumerVerificationRules'])
  assert.equal(defaultDrift.details.length, 1)
  assert.match(defaultDrift.details[0].perRepoSummary, /rule-alpha, rule-beta/)
  assert.match(defaultDrift.details[0].fleetSummary, /rule-alpha/)
  const serialized = JSON.stringify(defaultDrift)
  assert.doesNotMatch(serialized, /\/private\/secret\/checkout/)
  assert.doesNotMatch(serialized, /aaaaaaaaaaaaaaaa/)

  // 2. Explicit fleetFile also detects drift; unrelated repo returns none.
  const explicitDrift = diagnosePolicySourceDrift(repo, { dataDirOverride: tmp, fleetFile: fleetPath })
  assert.equal(explicitDrift.hasDrift, true)
  assert.equal(explicitDrift.fleetSource, 'env')
  const unrelated = diagnosePolicySourceDrift('other/repo', { dataDirOverride: tmp, fleetFile: fleetPath })
  assert.equal(unrelated.hasDrift, false)
  assert.equal(unrelated.fleetSource, 'none')

  // 3. Aligning consumerVerificationRules (even with different key order) clears drift; disjoint keys (trainMaxSize) are not drift.
  writeFileSync(
    fleetPath,
    JSON.stringify({
      branch: 'main',
      repo,
      consumerVerificationRules: [
        { hint: ruleA.hint, requiredConsumers: ruleA.requiredConsumers, gates: ruleA.gates, whenPathMatches: ruleA.whenPathMatches, name: ruleA.name },
        ruleB,
      ],
    }),
  )
  clearRepoPolicyCache()
  const aligned = diagnosePolicySourceDrift(repo, { dataDirOverride: tmp })
  assert.equal(aligned.hasDrift, false)
  assert.deepEqual(aligned.driftedKeys, [])

  // 4. Malformed explicit fleetFile reports fleetParseError cleanly.
  const badFleetPath = join(tmp, 'fleet', 'bad.json')
  writeFileSync(badFleetPath, '{not valid json')
  const bad = diagnosePolicySourceDrift(repo, { dataDirOverride: tmp, fleetFile: badFleetPath })
  assert.equal(bad.hasDrift, false)
  assert.equal(bad.fleetParseError, true)

  // 5. Matching-repo invalid schema in default_data_dir fleet/fleet.json (BAKERY_FLEET_FILE unset) reports fleetParseError!
  writeFileSync(
    fleetPath,
    JSON.stringify({
      repo,
      trainMaxSize: 'not-a-number',
    }),
  )
  clearRepoPolicyCache()
  const badSchemaDefault = diagnosePolicySourceDrift(repo, { dataDirOverride: tmp })
  assert.equal(badSchemaDefault.hasDrift, false)
  assert.equal(badSchemaDefault.fleetSource, 'default_data_dir')
  assert.equal(badSchemaDefault.fleetParseError, true)

  // 6. BAKERY_REPO_POLICY_FILE (even without policies/<repo>.json) is compared against fleet config.
  const tmpPolicyOnly = mkdtempSync(join(tmpdir(), 'bakery-drift-envpol-'))
  t.after(() => rmSync(tmpPolicyOnly, { recursive: true, force: true }))
  mkdirSync(join(tmpPolicyOnly, 'fleet'), { recursive: true })
  const envPolicyPath = join(tmpPolicyOnly, 'repo-policy.json')
  writeFileSync(
    envPolicyPath,
    JSON.stringify({
      [repo]: {
        branch: 'main',
        consumerVerificationRules: [ruleA, ruleB],
      },
    }),
  )
  writeFileSync(
    join(tmpPolicyOnly, 'fleet', 'fleet.json'),
    JSON.stringify({
      repo,
      branch: 'main',
      consumerVerificationRules: [ruleA],
    }),
  )
  clearRepoPolicyCache()
  const envPolDrift = diagnosePolicySourceDrift(repo, {
    dataDirOverride: tmpPolicyOnly,
    policyFile: envPolicyPath,
  })
  assert.equal(envPolDrift.hasDrift, true)
  assert.equal(envPolDrift.fleetSource, 'default_data_dir')
  assert.deepEqual(envPolDrift.driftedKeys, ['consumerVerificationRules'])
})
