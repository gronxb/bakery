import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { candidates, gates } from '../candidates.ts'
import { acceptDirect, verifyDirect } from '../direct.ts'

const repo = 'acme/widget'
const requiredWorkflows = ['.github/workflows/ci.yml', '.github/workflows/macos.yml']
const verifyOpts = { repo, branch: 'main', requiredMainWorkflows: requiredWorkflows }
const sha = 'a'.repeat(40)
const head = 'b'.repeat(40)
const main = 'c'.repeat(40)
const input = { number: 42, landed: sha, head }
const digest = (raw: { title: string; body: string; closed_at: string }) =>
  createHash('sha256').update(JSON.stringify([raw.title, raw.body, raw.closed_at])).digest('hex')
const receipt = { ...input, issueDigest: digest({ title: 'First request', body: '```bakery\n{"paths":["src/index.ts"],"devices":[],"dependsOn":[]}\n```', closed_at: '2026-01-01T00:00:00Z' }), evidence: 'Integration request succeeded in both builds', count: 2 }

function fixture(t: test.TestContext, customGates?: readonly string[]) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = candidates(db, repo, customGates ? { gates: customGates } : undefined)
  const scope = { paths: ['src/index.ts'], devices: [], dependsOn: [] }
  const issue = {
    number: 42, title: 'First request', body: '```bakery\n' + JSON.stringify(scope) + '\n```',
    state: 'closed', state_reason: 'completed', labels: [{ name: 'bakery:ready' }, { name: 'keep' }],
    repository_url: 'https://api.github.com/repos/' + repo, assignees: [], updated_at: 'v2',
    html_url: 'https://github.com/' + repo + '/issues/42', closed_at: '2026-01-01T00:00:00Z',
  }
  const claim = { number: 42, owner: 'mini@old', scope, assignment: null, parentUrl: null }
  db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(repo, 'item', JSON.stringify({
    id: 'item', claim, state: 'complete', landedSha: sha, landedAt: 1,
  }))
  db.prepare('INSERT INTO candidate_batches VALUES(?,?,?)').run(repo, 'batch', JSON.stringify({
    id: 'batch', candidateIds: ['item','other'], issues: [42,43], authors: ['mini@old','other'],
    commits: { item: sha, other: head }, state: 'landed', head, landedAt: 1,
  }))
  for (const gate of customGates ?? gates) {
    db.prepare('INSERT INTO candidate_checks(repo,request,payload) VALUES(?,?,?)').run(repo, gate,
      JSON.stringify({ id: 'batch', head, gate, agent: gate, outcome: 'pass', count: 1, evidence: 'checked' }))
  }
  const run = { id: 101, event: 'push', status: 'completed', head_branch: 'main', head_sha: head, path: '.github/workflows/ci.yml', conclusion: 'success' }
  const io = {
    async get(path: string) {
      const local = path.replace('repos/' + repo + '/', '')
      if (local === 'issues/42') return issue
      if (local === 'branches/main') return { commit: { sha: main } }
      if (local.startsWith('compare/' + sha + '...' + head)) return { status: 'ahead', merge_base_commit: { sha } }
      if (local.startsWith('compare/' + head + '...' + main)) return { status: 'ahead', merge_base_commit: { sha: head } }
      if (local.startsWith('actions/runs?')) return { total_count: 2, workflow_runs: [run, { ...run, id: 102, path: '.github/workflows/macos.yml' }] }
      if (local.startsWith('actions/runs/101/jobs') || local.startsWith('actions/runs/102/jobs'))
        return { total_count: 2, jobs: [{ id: 1 }, { id: 2 }] }
      if (local.startsWith('commits/' + head + '/check-runs')) return { total_count: 1, check_runs: [{ name: 'tests', conclusion: 'success' }] }
      if (local.startsWith('commits/' + head + '/status')) return { total_count: 0, statuses: [] }
      throw Error('unexpected ' + local)
    },
    async guard() {},
    async add(_: string, name: string) { issue.labels.push({ name }) },
    async remove(_: string, name: string) { issue.labels = issue.labels.filter((l) => l.name !== name) },
  }
  return { queue, issue, io, run, db }
}

test('a closed direct issue needs a separate post-landing acceptance, then keeps unrelated labels on replay', async (t) => {
  const { queue, issue, io } = fixture(t)
  await assert.rejects(verifyDirect(queue, input, io, verifyOpts))
  for (const actor of ['mini@new', 'other', 'outsider']) {
    await assert.rejects(acceptDirect(queue, receipt, actor, io.get))
  }
  await acceptDirect(queue, receipt, 'linux', io.get)
  await acceptDirect(queue, receipt, 'linux', io.get)
  await assert.rejects(acceptDirect(queue, { ...receipt, count: 3 }, 'linux', io.get))
  await verifyDirect(queue, input, io, verifyOpts)
  await verifyDirect(queue, input, io, verifyOpts)
  assert.deepEqual(issue.labels.map(l => l.name), ['keep', 'bakery:verified'])
})

test('a wrong commit, incomplete gate, changed acceptance scope or pending CI cannot verify a landing', async (t) => {
  const { queue, issue, io, run, db } = fixture(t)
  await assert.rejects(acceptDirect(queue, { ...receipt, landed: head }, 'linux', io.get))
  await acceptDirect(queue, receipt, 'linux', io.get)
  run.conclusion = 'pending'
  await assert.rejects(verifyDirect(queue, input, io, verifyOpts))
  run.conclusion = 'success'
  issue.title = 'New requirements'
  await assert.rejects(verifyDirect(queue, input, io, verifyOpts))
  issue.title = 'First request'
  db.prepare("DELETE FROM candidate_checks WHERE request='windows'").run()
  await assert.rejects(verifyDirect(queue, input, io, verifyOpts))
  assert.deepEqual(issue.labels.map(l => l.name), ['bakery:ready','keep'])
})

test('fail closed on a missing push, unrelated branch, offline compare and changed main', async (t) => {
  const { queue, issue, io } = fixture(t)
  await acceptDirect(queue, receipt, 'linux', io.get)
  for (const failure of ['no-push', 'fork', 'offline', 'moved', 'pending-check', 'reopened']) {
    let tips = 0
    await assert.rejects(verifyDirect(queue, input, {
      ...io,
      async get(path) {
        if (failure === 'no-push' && path.includes('/actions/runs')) return { total_count: 0, workflow_runs: [] }
        if (failure === 'fork' && path.includes('/compare/')) return { status: 'diverged' }
        if (failure === 'offline' && path.includes('/compare/')) throw Error('offline')
        if (failure === 'moved' && path.endsWith('/branches/main') && ++tips > 1) return { commit: { sha: head } }
        if (failure === 'pending-check' && path.includes('/check-runs'))
          return { total_count: 1, check_runs: [{ name: 'tests', conclusion: null }] }
        if (failure === 'reopened' && path.endsWith('/issues/42')) return { ...issue, state: 'open' }
        return io.get(path)
      },
    }, verifyOpts))
    assert.deepEqual(issue.labels.map(l => l.name), ['bakery:ready','keep'])
  }
})

test('a lost label acknowledgement resumes without creating a second verification', async (t) => {
  const { queue, issue, io } = fixture(t)
  await acceptDirect(queue, receipt, 'linux', io.get)
  await assert.rejects(verifyDirect(queue, input, {
    ...io,
    async add(path, name) { await io.add(path, name); throw Error('offline') },
  }, verifyOpts), /offline/)
  await verifyDirect(queue, input, io, verifyOpts)
  assert.deepEqual(issue.labels.map(l => l.name), ['keep', 'bakery:verified'])
})

test('reject a delayed acceptance after an issue edit and require explicit revalidation', async (t) => {
  const { queue, io, issue } = fixture(t)
  issue.title = 'Changed offline'
  await assert.rejects(acceptDirect(queue, receipt, 'linux', io.get))
  issue.title = 'First request'
  await acceptDirect(queue, receipt, 'linux', io.get)
  issue.title = 'New requirement'
  const fresh = { ...receipt, issueDigest: digest(issue), evidence: 'Rechecked changed requirement' }
  await assert.rejects(acceptDirect(queue, fresh, 'linux', io.get))
  await acceptDirect(queue, { ...fresh, revalidate: true }, 'linux', io.get)
  await verifyDirect(queue, input, io, verifyOpts)
})

test('both mandatory main workflows must still be green when publishing', async (t) => {
  const { queue, issue, io, run } = fixture(t)
  await acceptDirect(queue, receipt, 'linux', io.get)
  for (const scenario of ['late-apple', 'rerun']) {
    let calls = 0
    await assert.rejects(verifyDirect(queue, input, {
      ...io,
      async get(path) {
        if (path.includes('/actions/runs')) {
          if (scenario === 'late-apple') return { total_count: 1, workflow_runs: [run] }
          if (++calls > 1) return { total_count: 2, workflow_runs: [run, { ...run, path: '.github/workflows/macos.yml', status: 'queued' }] }
        }
        return io.get(path)
      },
    }, verifyOpts))
    assert.deepEqual(issue.labels.map(l => l.name), ['bakery:ready','keep'])
  }
})

test('cancelled jobs=0 push workflow run cannot mark verified, while a newer approved green rerun with jobs > 0 succeeds', async (t) => {
  const { queue, issue, io, run } = fixture(t)
  await acceptDirect(queue, receipt, 'linux', io.get)

  const ciRun = { ...run, id: 52714740001, path: '.github/workflows/ci.yml', conclusion: 'success' }
  const evictedMacRun = {
    ...run,
    id: 52714740004,
    path: '.github/workflows/macos.yml',
    status: 'completed',
    conclusion: 'cancelled',
  }

  // 1. Evicted cancelled run (jobs=0) MUST fail closed with exact run ID and NEVER add bakery:verified.
  await assert.rejects(
    verifyDirect(queue, input, {
      ...io,
      async get(path) {
        if (path.includes('/actions/runs?')) return { total_count: 2, workflow_runs: [ciRun, evictedMacRun] }
        if (path.includes('/actions/runs/52714740004/jobs')) return { total_count: 0, jobs: [] }
        if (path.includes('/actions/runs/52714740001/jobs')) return { total_count: 5, jobs: [{ id: 1 }] }
        return io.get(path)
      },
    }, verifyOpts),
    /52714740004.*cancelled/i,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['bakery:ready', 'keep'])

  // 2. Even a phantom success with 0 jobs MUST fail closed.
  const zeroJobSuccess = { ...evictedMacRun, id: 52714740009, conclusion: 'success' }
  await assert.rejects(
    verifyDirect(queue, input, {
      ...io,
      async get(path) {
        if (path.includes('/actions/runs?')) return { total_count: 2, workflow_runs: [ciRun, zeroJobSuccess] }
        if (path.includes('/actions/runs/52714740009/jobs')) return { total_count: 0, jobs: [] }
        if (path.includes('/actions/runs/52714740001/jobs')) return { total_count: 5, jobs: [{ id: 1 }] }
        return io.get(path)
      },
    }, verifyOpts),
    /0 jobs/i,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['bakery:ready', 'keep'])

  // 2b. Missing or non-positive run ID MUST also fail closed (never skip jobs > 0 verification).
  await assert.rejects(
    verifyDirect(queue, input, {
      ...io,
      async get(path) {
        if (path.includes('/actions/runs?'))
          return {
            total_count: 2,
            workflow_runs: [ciRun, { ...evictedMacRun, id: undefined, conclusion: 'success' }],
          }
        if (path.includes('/actions/runs/52714740001/jobs')) return { total_count: 5, jobs: [{ id: 1 }] }
        return io.get(path)
      },
    }, verifyOpts),
    /Missing numeric run ID/i,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['bakery:ready', 'keep'])

  // 3. Once a maintainer explicitly approves a rerun that succeeds with jobs > 0, verifyDirect succeeds.
  const rerunMacSuccess = { ...evictedMacRun, id: 52720000000, conclusion: 'success' }
  await verifyDirect(queue, input, {
    ...io,
    async get(path) {
      if (path.includes('/actions/runs?'))
        return { total_count: 3, workflow_runs: [ciRun, evictedMacRun, rerunMacSuccess] }
      if (path.includes('/actions/runs/52720000000/jobs')) return { total_count: 3, jobs: [{ id: 1 }] }
      if (path.includes('/actions/runs/52714740001/jobs')) return { total_count: 5, jobs: [{ id: 1 }] }
      return io.get(path)
    },
  }, verifyOpts)
  assert.deepEqual(issue.labels.map((l) => l.name), ['keep', 'bakery:verified'])
})

test('custom 2-gate repository verifies direct landings using only its configured gates', async (t) => {
  const { queue, issue, io } = fixture(t, ['review', 'web'])
  await acceptDirect(queue, receipt, 'web', io.get)
  await verifyDirect(queue, input, io, { repo, branch: 'main', requiredMainWorkflows: [] })
  assert.deepEqual(issue.labels.map((l) => l.name), ['keep', 'bakery:verified'])
})

test('verifyDirect blocks on cancelled unwatched push workflows and missing requiredMainChecks, then passes after approved rerun', async (t) => {
  const { queue, issue, io } = fixture(t)
  await acceptDirect(queue, receipt, 'macos', io.get)
  const verifyOpts = {
    repo,
    branch: 'main',
    requiredMainWorkflows: ['.github/workflows/ci.yml'],
    requiredMainChecks: ['ci', 'Scaffold smoke'],
  }
  const ciRun = {
    id: 601,
    path: '.github/workflows/ci.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: input.head,
    status: 'completed',
    conclusion: 'success',
  }
  const evictedScaffold = {
    id: 602,
    path: '.github/workflows/scaffold.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: input.head,
    status: 'completed',
    conclusion: 'cancelled',
  }
  const passedCheckRuns = {
    total_count: 2,
    check_runs: [
      { id: 1, name: 'ci', conclusion: 'success', html_url: 'https://ci/1' },
      { id: 2, name: 'Scaffold smoke', conclusion: 'success', html_url: 'https://ci/2' },
    ],
  }

  // 1. Missing requiredMainChecks ('Scaffold smoke' absent) fails closed even if ci.yml passed.
  await assert.rejects(
    verifyDirect(
      queue,
      input,
      {
        ...io,
        async get(path) {
          if (path.includes('/actions/runs?')) return { total_count: 1, workflow_runs: [ciRun] }
          if (path.includes('/actions/runs/601/jobs')) return { total_count: 3, jobs: [{ id: 1 }] }
          return io.get(path)
        },
      },
      verifyOpts,
    ),
    /Missing required default-branch CI check.*Scaffold smoke/i,
  )

  // 2. Unwatched push workflow cancelled (jobs=0) fails closed with exact workflow path and run ID.
  await assert.rejects(
    verifyDirect(
      queue,
      input,
      {
        ...io,
        async get(path) {
          if (path.includes('/check-runs?')) return passedCheckRuns
          if (path.includes('/actions/runs?')) return { total_count: 2, workflow_runs: [ciRun, evictedScaffold] }
          if (path.includes('/actions/runs/601/jobs')) return { total_count: 3, jobs: [{ id: 1 }] }
          return io.get(path)
        },
      },
      verifyOpts,
    ),
    /scaffold\.yml.*602.*cancelled/i,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['bakery:ready', 'keep'])

  // 3. After maintainer-approved rerun produces a newer passing run (jobs > 0) for scaffold.yml, verifyDirect succeeds.
  const rerunScaffold = { ...evictedScaffold, id: 609, conclusion: 'success' }
  await verifyDirect(
    queue,
    input,
    {
      ...io,
      async get(path) {
        if (path.includes('/check-runs?')) return passedCheckRuns
        if (path.includes('/actions/runs?'))
          return { total_count: 3, workflow_runs: [ciRun, evictedScaffold, rerunScaffold] }
        if (path.includes('/actions/runs/601/jobs')) return { total_count: 3, jobs: [{ id: 1 }] }
        if (path.includes('/actions/runs/609/jobs')) return { total_count: 2, jobs: [{ id: 2 }] }
        return io.get(path)
      },
    },
    verifyOpts,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['keep', 'bakery:verified'])
})

test('verifyDirect with empty requiredMainWorkflows still rejects cancelled push workflows and allows skipped optional push workflows', async (t) => {
  const { queue, issue, io } = fixture(t)
  await acceptDirect(queue, receipt, 'macos', io.get)
  const emptyOpts = { repo, branch: 'main', requiredMainWorkflows: [], requiredMainChecks: [] }
  const ciRun = {
    id: 701,
    path: '.github/workflows/ci.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: input.head,
    status: 'completed',
    conclusion: 'success',
  }
  const cancelledRun = {
    id: 702,
    path: '.github/workflows/scaffold.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: input.head,
    status: 'completed',
    conclusion: 'cancelled',
  }
  const skippedOptional = {
    id: 703,
    path: '.github/workflows/docs-deploy.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: input.head,
    status: 'completed',
    conclusion: 'skipped',
  }

  // Even with requiredMainWorkflows=[], a cancelled push workflow MUST fail closed.
  await assert.rejects(
    verifyDirect(
      queue,
      input,
      {
        ...io,
        async get(path) {
          if (path.includes('/actions/runs?')) return { total_count: 2, workflow_runs: [ciRun, cancelledRun] }
          if (path.includes('/actions/runs/701/jobs')) return { total_count: 3, jobs: [{ id: 1 }] }
          return io.get(path)
        },
      },
      emptyOpts,
    ),
    /scaffold\.yml.*702.*cancelled/i,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['bakery:ready', 'keep'])

  // A skipped optional (non-required) push workflow alongside passing push workflows succeeds (consistent with mainChecks).
  await verifyDirect(
    queue,
    input,
    {
      ...io,
      async get(path) {
        if (path.includes('/actions/runs?')) return { total_count: 2, workflow_runs: [ciRun, skippedOptional] }
        if (path.includes('/actions/runs/701/jobs')) return { total_count: 3, jobs: [{ id: 1 }] }
        return io.get(path)
      },
    },
    emptyOpts,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['keep', 'bakery:verified'])
})

test('consumerVerificationRules surfaces requiredConsumers on take/swarm and fails closed on candidate_report pass when missing', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { randomUUID } = await import('node:crypto')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { reservations } = await import('../queue.ts')
  const { candidates, takeCandidate } = await import('../candidates.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { clearRepoPolicyCache } = await import('../repoPolicy.ts')

  const testRepo = 'acme/consumer-guard'
  const consumerRules = [
    {
      name: 'shared-runtime-starters',
      whenPathMatches: '^packages/(?:runtime|core)/src(?:/|$)',
      excludePathMatches: '\\.(?:test|spec)\\.[cm]?[jt]sx?$',
      requiredConsumers: ['starter-react', 'starter-vue', 'starter-native'],
      gates: ['linux', 'macos'],
      hint: 'Shared runtime changes must verify all downstream starters before reporting pass.',
    },
  ]
  const tempDir = mkdtempSync(join(tmpdir(), 'bakery-consumer-policy-'))
  const policyPath = join(tempDir, 'policy.json')
  const prevPolicyEnv = process.env.BAKERY_REPO_POLICY_FILE
  process.env.BAKERY_REPO_POLICY_FILE = policyPath
  t.after(() => {
    if (prevPolicyEnv === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevPolicyEnv
    rmSync(tempDir, { recursive: true, force: true })
    clearRepoPolicyCache()
  })
  writeFileSync(policyPath, JSON.stringify({ repo: testRepo, consumerVerificationRules: consumerRules }))
  clearRepoPolicyCache()

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const jobs = reservations(db, testRepo)
  const queue = candidates(db, testRepo, { gates: ['review', 'linux', 'macos'], consumerRules })
  const sharedIssue = {
    number: 1647,
    title: 'Shared runtime change',
    revision: 'r1',
    url: 'https://example.com/1647',
    group: 'Open' as const,
    stage: 'Todo',
    workflow: 'ready' as const,
    priority: 'P1',
    labels: ['bakery:ready'],
    owners: [],
    assign: null,
    children: 0,
    blockedBy: [],
    scope: { paths: ['packages/runtime/src/svg.ts'], devices: [], dependsOn: [] },
  }

  // 1. Dashboard & swarm surface requiredConsumers before assignment.
  const preBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: 'a'.repeat(40), state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] } as never,
    [sharedIssue] as never,
    [],
    4,
  )
  assert.deepEqual(preBoard.ready[0].requiredConsumers, ['starter-react', 'starter-vue', 'starter-native'])
  const swarmed = frame(preBoard, 4)
  const candBrief = swarmed.briefs.find((b) => b.kind === 'candidate' && b.number === 1647)
  assert.ok(candBrief && candBrief.kind === 'candidate')
  assert.deepEqual(candBrief.requiredConsumers, ['starter-react', 'starter-vue', 'starter-native'])

  // 2. Staged candidate exposes requiredConsumers on takeCandidate for linux/macos gates, NOT review.
  const claim = jobs.claim([sharedIssue] as never, 1647, 'builder-1@11111111-1111-4111-8111-111111111111', randomUUID(), 'r1', sharedIssue.scope)
  const baseSha = 'a'.repeat(40)
  const headSha = 'b'.repeat(40)
  const cid = queue.submit(claim, headSha, baseSha)
  queue.stageBatch({ parent: baseSha, head: headSha, candidateIds: [cid], commits: { [cid]: headSha }, core: false })
  assert.deepEqual(queue.status().batches[0].requiredConsumers, ['starter-react', 'starter-vue', 'starter-native'])

  const linuxTake = takeCandidate(queue, 'linux-1@22222222-2222-4222-8222-222222222222', randomUUID(), ['linux'])
  assert.equal(linuxTake.next, 'verify')
  assert.deepEqual(linuxTake.candidate?.requiredConsumers, ['starter-react', 'starter-vue', 'starter-native'])

  // 3. Reporting pass WITHOUT verifiedConsumers or with partial consumers FAILS CLOSED.
  assert.throws(
    () => queue.report('linux-1@22222222-2222-4222-8222-222222222222', linuxTake.check.fence, headSha, 'pass', 40, 'all tests passed'),
    /Missing required consumer verification.*starter-react.*starter-vue.*starter-native/i,
  )
  assert.throws(
    () =>
      queue.report('linux-1@22222222-2222-4222-8222-222222222222', linuxTake.check.fence, headSha, 'pass', 40, 'partial', {
        verifiedConsumers: ['starter-react'],
      }),
    /Missing required consumer verification.*starter-vue.*starter-native/i,
  )

  // 4. Reporting pass WITH all required consumers attested succeeds (including order-insensitive idempotent replay,
  //    while rejecting conflicting replay).
  assert.equal(
    queue.report('linux-1@22222222-2222-4222-8222-222222222222', linuxTake.check.fence, headSha, 'pass', 40, 'all consumers pass', {
      verifiedConsumers: ['starter-react', 'starter-vue', 'starter-native'],
    }),
    'pass',
  )
  assert.equal(
    queue.report('linux-1@22222222-2222-4222-8222-222222222222', linuxTake.check.fence, headSha, 'pass', 40, 'all consumers pass', {
      verifiedConsumers: ['starter-native', 'starter-react', 'starter-vue'],
    }),
    'pass',
  )
  assert.throws(
    () =>
      queue.report('linux-1@22222222-2222-4222-8222-222222222222', linuxTake.check.fence, headSha, 'pass', 40, 'all consumers pass', {
        verifiedConsumers: ['starter-react'],
      }),
    /Report changed/,
  )

  // 5. Non-matching gate ('review') does not require consumer attestation.
  const reviewTake = takeCandidate(queue, 'reviewer-1@33333333-3333-4333-8333-333333333333', randomUUID(), ['review'])
  assert.equal(reviewTake.next, 'verify')
  assert.equal(reviewTake.candidate?.requiredConsumers, undefined)
  assert.equal(
    queue.report('reviewer-1@33333333-3333-4333-8333-333333333333', reviewTake.check.fence, headSha, 'pass', 5, 'reviewed'),
    'pass',
  )

  // 6. Parent-directory scope ("packages/core") cannot bypass consumerVerificationRules when actual
  //    submitted git diff files include "packages/core/src/svg.ts", and mid-flight policy addition
  //    still keeps missingFor() unfulfilled for receipts without verifiedConsumers.
  const parentScopeIssue = {
    ...sharedIssue,
    number: 1648,
    scope: { paths: ['packages/core'], devices: [], dependsOn: [] },
  }
  const parentClaim = jobs.claim(
    [parentScopeIssue] as never,
    1648,
    'builder-2@44444444-4444-4444-8444-444444444444',
    randomUUID(),
    'r1',
    parentScopeIssue.scope,
  )
  const headSha2 = 'c'.repeat(40)
  // Submit on a queue without rules first (simulating mid-flight policy addition), recording actual diff files!
  const noRuleQueue = candidates(db, testRepo, { gates: ['review', 'linux'], consumerRules: [] })
  const cid2 = noRuleQueue.submit(parentClaim, headSha2, baseSha, { files: ['packages/core/src/svg.ts'] })
  const batch2 = noRuleQueue.stageBatch({
    parent: baseSha,
    head: headSha2,
    candidateIds: [cid2],
    commits: { [cid2]: headSha2 },
    core: false,
  })
  const prePolicyLinux = takeCandidate(noRuleQueue, 'linux-2@55555555-5555-4555-8555-555555555555', randomUUID(), ['linux'])
  assert.equal(prePolicyLinux.next, 'verify')
  assert.equal(
    noRuleQueue.report('linux-2@55555555-5555-4555-8555-555555555555', prePolicyLinux.check.fence, headSha2, 'pass', 10, 'no consumer attestation'),
    'pass',
  )
  // Once consumerRules are active, missingFor() STILL treats 'linux' as missing because verifiedConsumers was absent!
  const enforcedQueue = candidates(db, testRepo, { gates: ['review', 'linux'], consumerRules })
  const liveBatch2 = enforcedQueue.batches().find((b) => b.id === batch2.id)!
  assert.deepEqual(enforcedQueue.missingFor(liveBatch2), ['review', 'linux'])
})

test('post-recovery exact-SHA lineage preserves failed original SHA, keeps dependent issues held, and requires separate independent descendant re-verification', async (t) => {
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { queue, issue, io } = fixture(t)
  const landedSha = input.landed
  const recoverySha = '9'.repeat(40)
  const unrelatedSha = '8'.repeat(40)
  const verifyOpts = { repo, branch: 'main', requiredMainWorkflows: ['.github/workflows/ci.yml'], requiredMainChecks: ['ci'] }

  // 1. Original landed SHA fails main CI -> exact-SHA verifyDirect fails closed AND permanently records postMergeAudit.originalState='failed'.
  await acceptDirect(queue, receipt, 'macos', io.get)
  await assert.rejects(
    verifyDirect(
      queue,
      input,
      {
        ...io,
        async get(path) {
          if (path.includes('/check-runs?'))
            return {
              total_count: 1,
              check_runs: [{ id: 1, name: 'Scaffold smoke', conclusion: 'failure', html_url: 'https://ci/fail' }],
            }
          return io.get(path)
        },
      },
      verifyOpts,
    ),
    /Successful default-branch push CI required/,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['bakery:ready', 'keep'])
  const auditAfterFail = queue.status().postMergeAudits?.[0]
  assert.equal(auditAfterFail?.audit.originalLandedSha, landedSha)
  assert.equal(auditAfterFail?.audit.originalState, 'failed')
  assert.deepEqual(auditAfterFail?.audit.failingChecks, ['Scaffold smoke'])

  // 2. While main is still failed on landedSha, dashboard shows awaiting_main_recovery and dependent issue #1664 stays strictly held.
  const closedOriginalRow = {
    number: 42,
    title: issue.title,
    revision: 'r1',
    url: 'https://example.com/42',
    group: 'Closed' as const,
    stage: 'Done',
    workflow: 'ready' as const,
    labels: ['bakery:ready'],
    owners: [],
    assign: null,
    children: 0,
    blockedBy: [],
    scope: { paths: ['src/index.ts'], devices: [], dependsOn: [] },
  }
  const dependentRow = {
    number: 1664,
    title: 'Follow-up depending on #42',
    revision: 'r1',
    url: 'https://example.com/1664',
    group: 'Open' as const,
    stage: 'Todo',
    workflow: 'ready' as const,
    priority: 'P1',
    labels: ['bakery:ready'],
    owners: [],
    assign: null,
    children: 0,
    blockedBy: [],
    scope: { paths: ['b.ts'], devices: [], dependsOn: [42] },
  }
  const directStatus = { ...queue.status(), metrics: queue.metrics([]), slots: [] }
  const failedMainBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: landedSha, state: 'failed', count: 1, problems: [{ name: 'Scaffold smoke', result: 'failure', url: '' }] },
      truncated: false,
      pulls: [],
    } as never,
    [closedOriginalRow, dependentRow] as never,
    [],
    4,
    [],
    null,
    [],
    directStatus as never,
  )
  assert.equal(failedMainBoard.recovery.postMergeReverification?.[0]?.status, 'awaiting_main_recovery')
  assert.equal(failedMainBoard.recovery.postMergeReverification?.[0]?.originalShaState, 'failed')
  assert.deepEqual(failedMainBoard.recovery.postMergeReverification?.[0]?.dependentIssues, [1664])
  assert.equal(failedMainBoard.ready.length, 0)
  assert.equal(failedMainBoard.held[0].number, 1664)
  assert.equal(failedMainBoard.held[0].reason, 'dependency #42')
  assert.equal(failedMainBoard.held[0].dependencyPostMerge?.status, 'awaiting_main_recovery')

  // 3. After recovery commit lands and main becomes green on recoverySha:
  //    - original landedSha remains failed (NEVER overwritten),
  //    - dependent #1664 STILL stays strictly held (NO auto-unlock or repair-CI substitution!),
  //    - board & swarm surface independent_reverification_required.
  const recoveredMainBoard = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: recoverySha, state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [],
    } as never,
    [closedOriginalRow, dependentRow] as never,
    [],
    4,
    [],
    null,
    [],
    directStatus as never,
  )
  assert.equal(recoveredMainBoard.recovery.postMergeReverification?.[0]?.status, 'independent_reverification_required')
  assert.equal(recoveredMainBoard.recovery.postMergeReverification?.[0]?.originalLandedSha, landedSha)
  assert.equal(recoveredMainBoard.recovery.postMergeReverification?.[0]?.originalShaState, 'failed')
  assert.equal(recoveredMainBoard.recovery.postMergeReverification?.[0]?.separateDescendantProof, null)
  assert.equal(recoveredMainBoard.ready.length, 0)
  assert.equal(recoveredMainBoard.held[0].number, 1664)
  assert.equal(recoveredMainBoard.held[0].dependencyPostMerge?.status, 'independent_reverification_required')
  assert.ok(recoveredMainBoard.recovery.nextPermittedActions.some((a) => a.action === 'reverify_post_recovery_issue'))
  const swarmed = frame(recoveredMainBoard, 4)
  if (swarmed.stale !== false || !('held' in swarmed)) assert.fail('expected live swarm')
  assert.equal(swarmed.held[0].dependencyPostMerge?.status, 'independent_reverification_required')

  // 4. Separate descendant re-verification guards:
  //    - Author self-review rejected
  //    - Same SHA (head === landed) and original batch head rejected
  //    - Non-ancestor descendant rejected
  //    - Missing descendant acceptance rejected
  const recoveryIo = {
    ...io,
    async get(path: string) {
      if (path.includes('/branches/main')) return { commit: { sha: recoverySha } }
      if (path.includes(`/compare/${landedSha}...${input.head}`))
        return { status: 'ahead', merge_base_commit: { sha: landedSha } }
      if (path.includes(`/compare/${input.head}...${recoverySha}`))
        return { status: 'ahead', merge_base_commit: { sha: input.head } }
      if (path.includes(`/compare/${input.head}...${unrelatedSha}`))
        return { status: 'diverged', merge_base_commit: { sha: '0'.repeat(40) } }
      if (path.includes(`/compare/${landedSha}...${unrelatedSha}`))
        return { status: 'ahead', merge_base_commit: { sha: landedSha } }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 1,
          workflow_runs: [
            {
              id: 801,
              path: '.github/workflows/ci.yml',
              event: 'push',
              head_branch: 'main',
              head_sha: recoverySha,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }
      if (path.includes('/actions/runs/801/jobs')) return { total_count: 2, jobs: [{ id: 1 }] }
      if (path.includes('/check-runs?'))
        return { total_count: 1, check_runs: [{ id: 1, name: 'ci', conclusion: 'success', html_url: 'https://ci/ok' }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      return io.get(path)
    },
  }
  await assert.rejects(
    acceptDirect(
      queue,
      { ...receipt, landed: landedSha, head: recoverySha, reverifyOnDescendant: true },
      'mini@new-uuid',
      recoveryIo.get,
    ),
    /Independent non-author verifier required/i,
  )
  await assert.rejects(
    acceptDirect(
      queue,
      { ...receipt, landed: landedSha, head: landedSha, reverifyOnDescendant: true },
      'independent-verifier@9',
      recoveryIo.get,
    ),
    /distinct 40-hex descendant head SHA/i,
  )
  await assert.rejects(
    acceptDirect(
      queue,
      { ...receipt, landed: landedSha, head: input.head, reverifyOnDescendant: true },
      'independent-verifier@9',
      recoveryIo.get,
    ),
    /distinct 40-hex descendant head SHA/i,
  )
  await assert.rejects(
    acceptDirect(
      queue,
      { ...receipt, landed: landedSha, head: unrelatedSha, reverifyOnDescendant: true },
      'independent-verifier@9',
      recoveryIo.get,
    ),
    /outside the tested history/i,
  )
  await assert.rejects(
    verifyDirect(queue, { number: 42, landed: landedSha, head: recoverySha, reverifyOnDescendant: true }, recoveryIo, verifyOpts),
    /Independent descendant-SHA acceptance required/i,
  )

  // 5. Independent verifier accepts on green descendant recoverySha + verifyDirect succeeds:
  //    publishes bakery:verified while PERMANENTLY preserving originalLandedSha as 'failed' alongside separateDescendantProof.
  const descAccepted = await acceptDirect(
    queue,
    { ...receipt, landed: landedSha, head: recoverySha, reverifyOnDescendant: true },
    'independent-verifier@9',
    recoveryIo.get,
  )
  assert.equal(descAccepted.separateDescendantProof, true)
  assert.equal(descAccepted.originalShaState, 'failed')

  const descVerified = await verifyDirect(
    queue,
    { number: 42, landed: landedSha, head: recoverySha, reverifyOnDescendant: true },
    recoveryIo,
    verifyOpts,
  )
  assert.equal(descVerified.workflow, 'verified')
  assert.equal(descVerified.separateDescendantProof, true)
  assert.equal(descVerified.originalShaState, 'failed')
  assert.deepEqual(issue.labels.map((l) => l.name), ['keep', 'bakery:verified'])

  // Original failure is NEVER overwritten in SQLite!
  const finalAudit = queue.status().postMergeAudits?.[0]?.audit
  assert.equal(finalAudit?.originalLandedSha, landedSha)
  assert.equal(finalAudit?.originalState, 'failed')
  assert.equal(finalAudit?.reverification?.head, recoverySha)
  assert.equal(finalAudit?.reverification?.agent, 'independent-verifier@9')

  // 6. Dashboard reflects verified_on_github (when verified via normal rerun on GitHub) and
  //    original_sha_passed_on_rerun (when main passes on rerun of originalLandedSha) without false reverify prompts.
  const verifiedOnGhBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: recoverySha, state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] } as never,
    [{ ...closedOriginalRow, workflow: 'verified' as const }, dependentRow] as never,
    [],
    4,
    [],
    null,
    [],
    directStatus as never,
  )
  assert.equal(verifiedOnGhBoard.recovery.postMergeReverification?.[0]?.status, 'verified_on_github')
  assert.ok(!verifiedOnGhBoard.recovery.nextPermittedActions.some((a) => a.action === 'reverify_post_recovery_issue'))
  assert.equal(verifiedOnGhBoard.ready[0]?.number, 1664)

  const rerunPassedBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: landedSha, state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] } as never,
    [closedOriginalRow, dependentRow] as never,
    [],
    4,
    [],
    null,
    [],
    directStatus as never,
  )
  assert.equal(rerunPassedBoard.recovery.postMergeReverification?.[0]?.status, 'original_sha_passed_on_rerun')
  assert.ok(!rerunPassedBoard.recovery.nextPermittedActions.some((a) => a.action === 'reverify_post_recovery_issue'))

  // 7. Post-recovery deadlock elimination: when main already moved past the failed batch before loadBoard()
  //    recorded postMergeAudit locally, acceptDirect(..., reverifyOnDescendant: true) checks live GitHub CI
  //    on batch.head, records the failure fail-closed, and proceeds (while rejecting if batch.head actually passed!).
  const f2 = fixture(t)
  const deadlockIo = {
    async get(path: string) {
      if (path.includes('/branches/main')) return { commit: { sha: recoverySha } }
      if (path.includes(`/compare/${sha}...${head}`)) return { status: 'ahead', merge_base_commit: { sha } }
      if (path.includes(`/compare/${head}...${recoverySha}`)) return { status: 'ahead', merge_base_commit: { sha: head } }
      if (path.includes(`/commits/${head}/check-runs`))
        return { total_count: 1, check_runs: [{ id: 1, name: 'Scaffold smoke', conclusion: 'failure', html_url: '' }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/actions/runs?')) return { total_count: 0, workflow_runs: [] }
      return f2.io.get(path)
    },
  }
  const lateAccepted = await acceptDirect(
    f2.queue,
    { ...receipt, landed: sha, head: recoverySha, reverifyOnDescendant: true },
    'independent-verifier@10',
    deadlockIo.get,
    { repo, branch: 'main', requiredMainWorkflows: [], requiredMainChecks: [] },
  )
  assert.equal(lateAccepted.separateDescendantProof, true)
  assert.equal(lateAccepted.originalShaState, 'failed')
  assert.equal(f2.queue.status().postMergeAudits?.[0]?.audit.originalState, 'failed')
})

test('diagnoseCheckRefs and reapOrphanCheckRefs prune only proven terminal check refs with zero active receipts and retain active/unknown refs fail-closed', async () => {
  const { diagnoseCheckRefs, reapOrphanCheckRefs } = await import('../landing.ts')
  const activeHead = '1'.repeat(40)
  const publishingHead = '2'.repeat(40)
  const supersededCleanHead = '0'.repeat(40) // e.g. 0582d56f... superseded with 0 active receipts
  const supersededActiveReceiptHead = '3'.repeat(40) // superseded, but worker still has active receipt awaiting stop!
  const landedCleanHead = '4'.repeat(40)
  const unknownHead = '5'.repeat(40)

  const batches = [
    { head: activeHead, state: 'checking' as const },
    { head: publishingHead, state: 'publishing' as const },
    { head: supersededCleanHead, state: 'superseded' as const },
    { head: supersededActiveReceiptHead, state: 'superseded' as const },
    { head: landedCleanHead, state: 'landed' as const },
  ]
  const receipts = [
    { head: activeHead, outcome: 'active' },
    { head: supersededActiveReceiptHead, outcome: 'active' },
    { head: supersededCleanHead, outcome: 'released' },
  ]
  const remoteRefs = [
    activeHead,
    publishingHead,
    supersededCleanHead,
    supersededActiveReceiptHead,
    landedCleanHead,
    unknownHead,
  ]

  const diag = diagnoseCheckRefs(remoteRefs, batches, receipts)
  assert.deepEqual(diag.active, [activeHead, publishingHead])
  assert.deepEqual(diag.retainedForActiveChecks, [supersededActiveReceiptHead])
  assert.deepEqual(diag.prunableOrphans, [supersededCleanHead, landedCleanHead])
  assert.deepEqual(diag.unknownRefs, [unknownHead])

  // Reaping prunes ONLY prunableOrphans, tracks failures cleanly, and never touches active/retained/unknown refs.
  const attempted: string[] = []
  const cleanup = reapOrphanCheckRefs(
    { batches: () => batches as never, receipts: () => receipts as never },
    {
      listCheckRefs: () => remoteRefs,
      prune: (h) => {
        attempted.push(h)
        return h === supersededCleanHead // simulate landedCleanHead failing transiently
      },
    },
  )
  assert.ok(cleanup)
  assert.deepEqual(attempted, [supersededCleanHead, landedCleanHead])
  assert.deepEqual(cleanup.pruned, [supersededCleanHead])
  assert.deepEqual(cleanup.failed, [landedCleanHead])
  assert.deepEqual(cleanup.retainedForActiveChecks, [supersededActiveReceiptHead])
  assert.deepEqual(cleanup.unknownRefs, [unknownHead])
})

test('retroactive consumerVerificationRules on descendant re-verification: preserves historical receipts & failed SHA, blocks unverified/unauthorized/wrong-SHA attempts, and verifies via authorized exact-SHA descendant consumer attestation (2-slot and 1-slot)', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { candidates } = await import('../candidates.ts')
  const { reservations } = await import('../queue.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { workerActions } = await import('../worker.ts')
  const { row } = await import('../src/mobileData.ts')
  const { createHash } = await import('node:crypto')

  const repo = 'acme/widget'
  const baseSha = '1000000000000000000000000000000000000000'
  const landedSha = 'b35829b600000000000000000000000000000001'
  const batchHead = 'b35829b600000000000000000000000000000002'
  const otherDescendantSha = '7111111100000000000000000000000000000001'
  const recoverySha = '827be53800000000000000000000000000000001'
  const gates = ['review', 'linux', 'macos', 'windows'] as const
  const sixConsumers = ['starter-a', 'starter-b', 'starter-c', 'starter-d', 'starter-e', 'starter-f']
  const consumerRules = [
    {
      name: 'compiler-consumer-matrix',
      whenPathMatches: '^packages/compiler/',
      requiredConsumers: sixConsumers,
      requiredTests: ['packages/compiler/test/consumer-matrix.test.ts'],
      gates: ['macos'],
      hint: 'Verify all 6 downstream starter consumers on macOS.',
    },
  ]

  // Helper to set up a DB with a landed batch that passed all 4 base gates BEFORE consumerRules existed.
  const setupRetroactiveCase = (opts?: { omitMacosBaseGate?: boolean }) => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const legacyQueue = candidates(db, repo, { gates: [...gates], consumerRules: [] })
    const jobs = reservations(db, repo)
    const ticket = row({
      number: 1647,
      title: 'Compiler update',
      state: 'open',
      status: { name: 'Todo' },
      updated_at: 'r1',
      repository_url: `https://api.github.com/repos/${repo}`,
      labels: [{ name: 'bakery:ready' }],
      assignees: [],
      sub_issues_summary: { total: 0 },
      body: '```bakery\n{"paths":["packages/compiler/src/emit.ts"],"devices":[],"dependsOn":[]}\n```',
    })
    const cl = jobs.claim([ticket], 1647, 'mini-1@author-1', '11111111-1111-4111-8111-111111111101', 'r1', ticket.scope)
    const candId = legacyQueue.submit(cl, landedSha, baseSha, {
      core: false,
      files: ['packages/compiler/src/emit.ts'],
    })
    const batch = legacyQueue.stageBatch({
      candidateIds: [candId],
      parent: baseSha,
      head: batchHead,
      commits: { [candId]: landedSha },
      core: false,
    })
    const gateVerifiers: readonly (readonly [string, string, number])[] = [
      ['review', 'air-2@rev-1', 7],
      ['linux', 'lin-1@lin-1', 222],
      ...(opts?.omitMacosBaseGate ? [] : ([['macos', 'air-1@mac-1', 240]] as const)),
      ['windows', 'win-1@win-1', 222],
    ]
    for (const [gate, verifier, count] of gateVerifiers) {
      const chk = legacyQueue.take(verifier, `req-${gate}`, [gate])!
      legacyQueue.report(chk.agent, chk.fence, chk.head, 'pass', count, `${gate} passed pre-landing`)
    }
    // Mark batch landed + candidate complete directly (matching landing.ts finalization).
    const landedAt = Date.now() - 60_000
    db.prepare('UPDATE candidate_batches SET payload=? WHERE repo=? AND id=?').run(
      JSON.stringify({ ...batch, state: 'landed', landedAt }),
      repo,
      batch.id,
    )
    const candRow = legacyQueue.list().find((c) => c.id === candId)!
    db.prepare('UPDATE candidates SET payload=? WHERE repo=? AND id=?').run(
      JSON.stringify({ ...candRow, state: 'complete', landedSha, landedAt }),
      repo,
      candId,
    )
    legacyQueue.recordOriginalShaFailure(candId, landedSha, 'failed', ['Scaffold smoke'])
    // Now reopen candidates with the NEW retroactive consumerVerificationRules enabled!
    const currentQueue = candidates(db, repo, { gates: [...gates], consumerRules })
    const issue = {
      number: 1647,
      title: 'Compiler update',
      body: '```bakery\n{"paths":["packages/compiler/src/emit.ts"],"devices":[],"dependsOn":[]}\n```',
      state: 'closed',
      state_reason: 'completed',
      closed_at: new Date(landedAt + 5_000).toISOString(),
      repository_url: `https://api.github.com/repos/${repo}`,
      labels: [{ name: 'keep' }, { name: 'bakery:ready' }],
      assignees: [],
    }
    const issueDigest = createHash('sha256')
      .update(JSON.stringify([issue.title, issue.body, issue.closed_at]))
      .digest('hex')
    const io = {
      async get(path: string) {
        if (path.endsWith('/issues/1647')) return issue
        if (path.includes('/branches/main')) return { commit: { sha: recoverySha } }
        if (path.includes(`/compare/${landedSha}...${batchHead}`))
          return { status: 'ahead', merge_base_commit: { sha: landedSha } }
        if (path.includes(`/compare/${batchHead}...${recoverySha}`))
          return { status: 'ahead', merge_base_commit: { sha: batchHead } }
        if (path.includes(`/compare/${batchHead}...${otherDescendantSha}`))
          return { status: 'ahead', merge_base_commit: { sha: batchHead } }
        if (path.includes(`/compare/${recoverySha}...${recoverySha}`))
          return { status: 'identical', merge_base_commit: { sha: recoverySha } }
        if (path.includes('/actions/runs?'))
          return {
            total_count: 1,
            workflow_runs: [
              {
                id: 901,
                path: '.github/workflows/ci.yml',
                event: 'push',
                head_branch: 'main',
                head_sha: recoverySha,
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }
        if (path.includes('/actions/runs/901/jobs')) return { total_count: 7, jobs: [{ id: 1 }] }
        if (path.includes('/check-runs?'))
          return { total_count: 1, check_runs: [{ id: 1, name: 'ci', conclusion: 'success', html_url: 'https://ci/ok' }] }
        if (path.includes('/status?')) return { total_count: 0, statuses: [] }
        throw Error('Unexpected GET ' + path)
      },
      async guard() {},
      async add(_path: string, name: string) {
        issue.labels.push({ name })
      },
      async remove(_path: string, name: string) {
        issue.labels = issue.labels.filter((l) => l.name !== name)
      },
    }
    return { db, queue: currentQueue, candId, issue, issueDigest, io }
  }

  // Validate workerActions schema accepts both legacy (without gate/verifiedConsumers) and new descendant consumer fields.
  const parsedLegacyWorkerCall = workerActions.candidate_acceptance.parse({
    number: 1647,
    landed: landedSha,
    head: recoverySha,
    issueDigest: 'a'.repeat(64),
    reverifyOnDescendant: true,
    count: 245,
    evidence: 'independent windows suite 245/245',
    stopped: true,
  })
  assert.equal(parsedLegacyWorkerCall.gate, undefined)
  assert.equal(parsedLegacyWorkerCall.verifiedConsumers, undefined)

  const parsedWorkerCall = workerActions.candidate_acceptance.parse({
    number: 1647,
    landed: landedSha,
    head: recoverySha,
    issueDigest: 'a'.repeat(64),
    reverifyOnDescendant: true,
    gate: 'macos',
    verifiedConsumers: sixConsumers,
    count: 6,
    evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 6/6',
    stopped: true,
  })
  assert.equal(parsedWorkerCall.gate, 'macos')
  assert.deepEqual(parsedWorkerCall.verifiedConsumers, sixConsumers)

  // === Flow 1: Two-slot flow (Windows general acceptance + authorized macOS descendant consumer attestation) ===
  const f1 = setupRetroactiveCase()
  const historicalReceiptsSnapshot = JSON.stringify(f1.queue.receipts())
  const verifyOpts = { repo, branch: 'main', requiredMainWorkflows: ['.github/workflows/ci.yml'], requiredMainChecks: [] }

  // 1a. Non-descendant acceptance rejects gate / verifiedConsumers.
  await assert.rejects(
    acceptDirect(
      f1.queue,
      {
        number: 1647,
        landed: landedSha,
        head: batchHead,
        count: 6,
        evidence: 'packages/compiler/test/consumer-matrix.test.ts',
        issueDigest: f1.issueDigest,
        gate: 'macos',
        verifiedConsumers: sixConsumers,
      },
      'air-1@mac-2',
      f1.io.get,
      { repo, allowedGates: ['macos', 'review'] },
    ),
    /require reverifyOnDescendant=true/i,
  )

  // 1b. Independent Windows verifier records general descendant acceptance on recoverySha (NO 409!)
  //     and receives explicit pendingDescendantConsumerVerifications for macos!
  const winAcc = await acceptDirect(
    f1.queue,
    {
      number: 1647,
      landed: landedSha,
      head: recoverySha,
      reverifyOnDescendant: true,
      count: 245,
      evidence: 'independent windows suite 245/245 on 827be538',
      issueDigest: f1.issueDigest,
    },
    'win-sgkang-1@u1',
    f1.io.get,
    { repo, allowedGates: ['windows', 'review'] },
  )
  assert.equal(winAcc.accepted, true)
  assert.equal(winAcc.separateDescendantProof, true)
  assert.equal(winAcc.pendingDescendantConsumerVerifications?.length, 1)
  assert.equal(winAcc.pendingDescendantConsumerVerifications?.[0].gate, 'macos')
  assert.deepEqual(winAcc.pendingDescendantConsumerVerifications?.[0].missingConsumers, sixConsumers)

  // 1c. Dashboard surfaces missingDescendantConsumerVerifications & actionable guidance while holding #1664.
  const closedOriginalRow = row({ ...f1.issue, status: { name: 'Done' } })
  const depRow = row({
    number: 1664,
    title: 'Dependent issue',
    state: 'open',
    status: { name: 'Todo' },
    repository_url: `https://api.github.com/repos/${repo}`,
    labels: [{ name: 'bakery:ready' }],
    assignees: [],
    sub_issues_summary: { total: 0 },
    body: '```bakery\n{"paths":["packages/compiler/src/other.ts"],"devices":[],"dependsOn":[1647]}\n```',
  })
  const boardBeforeConsumer = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: recoverySha, state: 'passed', count: 7, problems: [] }, truncated: false, pulls: [] } as never,
    [closedOriginalRow, depRow] as never,
    [],
    4,
    [],
    null,
    [],
    { ...f1.queue.status(), slots: [], metrics: f1.queue.metrics() } as never,
  )
  const pmEntry = boardBeforeConsumer.recovery.postMergeReverification?.[0]
  assert.equal(pmEntry?.status, 'independent_reverification_required')
  assert.equal(pmEntry?.missingDescendantConsumerVerifications?.[0]?.gate, 'macos')
  assert.match(pmEntry?.guidance ?? '', /candidate_acceptance\(reverifyOnDescendant=true, gate=/)
  assert.equal(boardBeforeConsumer.ready.length, 0)
  assert.equal(boardBeforeConsumer.held[0]?.number, 1664)

  // 1d. verifyDirect FAILS CLOSED before authorized macOS consumer verification is recorded!
  await assert.rejects(
    verifyDirect(f1.queue, { number: 1647, landed: landedSha, head: recoverySha, reverifyOnDescendant: true }, f1.io, verifyOpts),
    /Missing required consumer verification\(s\) on descendant SHA 827be53: macos/i,
  )

  // 1e. Guard rejections on descendant consumer attestation:
  //     - Unauthorized wrong-gate slot (windows trying macos)
  await assert.rejects(
    acceptDirect(
      f1.queue,
      {
        number: 1647,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        gate: 'macos',
        verifiedConsumers: sixConsumers,
        count: 6,
        evidence: 'packages/compiler/test/consumer-matrix.test.ts 6/6',
        issueDigest: f1.issueDigest,
      },
      'win-sgkang-1@u1',
      f1.io.get,
      { repo, allowedGates: ['windows', 'review'] },
    ),
    /not authorized for gate "macos"/i,
  )
  //     - Author slot (same slot label mini-1 with rotated UUID) trying macos
  await assert.rejects(
    acceptDirect(
      f1.queue,
      {
        number: 1647,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        gate: 'macos',
        verifiedConsumers: sixConsumers,
        count: 6,
        evidence: 'packages/compiler/test/consumer-matrix.test.ts 6/6',
        issueDigest: f1.issueDigest,
      },
      'mini-1@rotated-uuid',
      f1.io.get,
      { repo, allowedGates: ['macos', 'review'] },
    ),
    /Independent non-author verifier required/i,
  )
  //     - Partial consumers (only 5/6)
  await assert.rejects(
    acceptDirect(
      f1.queue,
      {
        number: 1647,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        gate: 'macos',
        verifiedConsumers: sixConsumers.slice(0, 5),
        count: 5,
        evidence: 'packages/compiler/test/consumer-matrix.test.ts 5/6',
        issueDigest: f1.issueDigest,
      },
      'air-1@u2',
      f1.io.get,
      { repo, allowedGates: ['macos', 'review'] },
    ),
    /starter-f/i,
  )
  //     - Missing requiredTests citation in evidence
  await assert.rejects(
    acceptDirect(
      f1.queue,
      {
        number: 1647,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        gate: 'macos',
        verifiedConsumers: sixConsumers,
        count: 6,
        evidence: 'all 6 starters passed (no test file cited)',
        issueDigest: f1.issueDigest,
      },
      'air-1@u2',
      f1.io.get,
      { repo, allowedGates: ['macos', 'review'] },
    ),
    /Missing required consumer test evidence.*consumer-matrix\.test\.ts/i,
  )

  // 1f. Attesting on a DIFFERENT descendant SHA (otherDescendantSha) MUST NOT satisfy verifyDirect on recoverySha!
  await acceptDirect(
    f1.queue,
    {
      number: 1647,
      landed: landedSha,
      head: otherDescendantSha,
      reverifyOnDescendant: true,
      gate: 'macos',
      verifiedConsumers: sixConsumers,
      count: 6,
      evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 6/6 on other descendant',
      issueDigest: f1.issueDigest,
    },
    'air-1@u2',
    f1.io.get,
    { repo, allowedGates: ['macos', 'review'] },
  )
  await assert.rejects(
    verifyDirect(f1.queue, { number: 1647, landed: landedSha, head: recoverySha, reverifyOnDescendant: true }, f1.io, verifyOpts),
    /Missing required consumer verification\(s\) on descendant SHA 827be53: macos/i,
  )

  // 1g. Authorized independent macOS slot attests all 6 consumers + requiredTests on EXACT recoverySha!
  const macAttest = await acceptDirect(
    f1.queue,
    {
      number: 1647,
      landed: landedSha,
      head: recoverySha,
      reverifyOnDescendant: true,
      gate: 'macos',
      verifiedConsumers: sixConsumers,
      count: 6,
      evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 6/6 on 827be538',
      issueDigest: f1.issueDigest,
    },
    'air-1@u2',
    f1.io.get,
    { repo, allowedGates: ['macos', 'review'] },
  )
  assert.equal(macAttest.consumerVerificationRecorded, true)
  assert.equal(macAttest.gate, 'macos')
  assert.equal(macAttest.pendingDescendantConsumerVerifications, undefined)
  // Idempotent retry succeeds; conflicting update without revalidate rejects.
  const macRetry = await acceptDirect(
    f1.queue,
    {
      number: 1647,
      landed: landedSha,
      head: recoverySha,
      reverifyOnDescendant: true,
      gate: 'macos',
      verifiedConsumers: [...sixConsumers].reverse(),
      count: 6,
      evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 6/6 on 827be538',
      issueDigest: f1.issueDigest,
    },
    'air-1@u2',
    f1.io.get,
    { repo, allowedGates: ['macos', 'review'] },
  )
  assert.equal(macRetry.consumerVerificationRecorded, true)
  await assert.rejects(
    acceptDirect(
      f1.queue,
      {
        number: 1647,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        gate: 'macos',
        verifiedConsumers: sixConsumers,
        count: 7,
        evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 7/7',
        issueDigest: f1.issueDigest,
      },
      'air-1@u2',
      f1.io.get,
      { repo, allowedGates: ['macos', 'review'] },
    ),
    /Descendant consumer verification changed/i,
  )

  // 1h. verifyDirect now SUCCEEDS, publishes bakery:verified, preserves original failed SHA & historical receipts verbatim!
  const verified = await verifyDirect(
    f1.queue,
    { number: 1647, landed: landedSha, head: recoverySha, reverifyOnDescendant: true },
    f1.io,
    verifyOpts,
  )
  assert.equal(verified.workflow, 'verified')
  assert.equal(verified.separateDescendantProof, true)
  assert.equal(verified.originalShaState, 'failed')
  assert.deepEqual(f1.issue.labels.map((l) => l.name), ['keep', 'bakery:verified'])
  // Historical pre-landing receipts are 100% immutable!
  assert.equal(JSON.stringify(f1.queue.receipts()), historicalReceiptsSnapshot)
  const finalAudit = f1.queue.status().postMergeAudits?.[0]?.audit
  assert.equal(finalAudit?.originalLandedSha, landedSha)
  assert.equal(finalAudit?.originalState, 'failed')
  assert.equal(finalAudit?.descendantAcceptance?.agent, 'win-sgkang-1@u1')
  assert.equal(finalAudit?.reverification?.head, recoverySha)
  assert.equal(finalAudit?.reverification?.consumerVerifications?.length, 1)
  assert.equal(finalAudit?.reverification?.consumerVerifications?.[0].gate, 'macos')
  assert.equal(finalAudit?.reverification?.consumerVerifications?.[0].agent, 'air-1@u2')

  // === Flow 2: Single-slot 1-step combined acceptance + consumer verification (authorized macOS slot, no gate arg) ===
  const f2 = setupRetroactiveCase()
  const singleStep = await acceptDirect(
    f2.queue,
    {
      number: 1647,
      landed: landedSha,
      head: recoverySha,
      reverifyOnDescendant: true,
      verifiedConsumers: sixConsumers,
      count: 6,
      evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 6/6 on 827be538',
      issueDigest: f2.issueDigest,
    },
    'air-2@u3',
    f2.io.get,
    { repo, allowedGates: ['macos', 'review'] },
  )
  assert.equal(singleStep.accepted, true)
  assert.equal(singleStep.consumerVerificationRecorded, true)
  assert.equal(singleStep.gate, 'macos')
  assert.equal(singleStep.pendingDescendantConsumerVerifications, undefined)
  // Exact retry after a lost HTTP response MUST succeed idempotently (regression: Blocker 1)!
  const singleStepRetry = await acceptDirect(
    f2.queue,
    {
      number: 1647,
      landed: landedSha,
      head: recoverySha,
      reverifyOnDescendant: true,
      verifiedConsumers: [...sixConsumers].reverse(),
      count: 6,
      evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 6/6 on 827be538',
      issueDigest: f2.issueDigest,
    },
    'air-2@u3',
    f2.io.get,
    { repo, allowedGates: ['macos', 'review'] },
  )
  assert.equal(singleStepRetry.accepted, true)
  assert.equal(singleStepRetry.consumerVerificationRecorded, true)
  assert.equal(singleStepRetry.gate, 'macos')
  // Conflicting retry without revalidate MUST fail closed!
  await assert.rejects(
    acceptDirect(
      f2.queue,
      {
        number: 1647,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        verifiedConsumers: sixConsumers,
        count: 7,
        evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 7/7 on 827be538',
        issueDigest: f2.issueDigest,
      },
      'air-2@u3',
      f2.io.get,
      { repo, allowedGates: ['macos', 'review'] },
    ),
    /Descendant acceptance changed/i,
  )
  const verified2 = await verifyDirect(
    f2.queue,
    { number: 1647, landed: landedSha, head: recoverySha, reverifyOnDescendant: true },
    f2.io,
    verifyOpts,
  )
  assert.equal(verified2.workflow, 'verified')

  // === Flow 2b: Reverse 2-slot order (macOS gate attestation BEFORE general Windows acceptance; regression: Blocker 2) ===
  const f2b = setupRetroactiveCase()
  const macFirst = await acceptDirect(
    f2b.queue,
    {
      number: 1647,
      landed: landedSha,
      head: recoverySha,
      reverifyOnDescendant: true,
      gate: 'macos',
      verifiedConsumers: sixConsumers,
      count: 6,
      evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 6/6 on 827be538',
      issueDigest: f2b.issueDigest,
    },
    'air-1@u5',
    f2b.io.get,
    { repo, allowedGates: ['macos', 'review'] },
  )
  assert.equal(macFirst.consumerVerificationRecorded, true)
  assert.equal(macFirst.accepted, false, 'gate-only attestation before general acceptance must report accepted=false')
  assert.equal(macFirst.pendingDescendantAcceptance, true, 'signals general descendantAcceptance is still required')
  assert.equal(macFirst.pendingDescendantConsumerVerifications, undefined)
  // status() and dashboard() MUST NOT contradictorily claim macos consumers are still missing!
  const statusAfterMacFirst = f2b.queue.status()
  assert.equal(statusAfterMacFirst.postMergeAudits?.[0]?.missingConsumerVerifications, undefined)
  const boardAfterMacFirst = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: recoverySha, state: 'passed', count: 7, problems: [] }, truncated: false, pulls: [] } as never,
    [row({ ...f2b.issue, status: { name: 'Done' } }), depRow] as never,
    [],
    4,
    [],
    null,
    [],
    { ...statusAfterMacFirst, slots: [], metrics: f2b.queue.metrics() } as never,
  )
  const pmAfterMacFirst = boardAfterMacFirst.recovery.postMergeReverification?.[0]
  assert.equal(pmAfterMacFirst?.descendantConsumerVerifications?.length, 1)
  assert.equal(pmAfterMacFirst?.missingDescendantConsumerVerifications, undefined)
  // verifyDirect still fails closed until general descendantAcceptance arrives!
  await assert.rejects(
    verifyDirect(f2b.queue, { number: 1647, landed: landedSha, head: recoverySha, reverifyOnDescendant: true }, f2b.io, verifyOpts),
    /Independent descendant-SHA acceptance required/i,
  )
  // Windows general acceptance arrives second -> verifyDirect succeeds!
  const winSecond = await acceptDirect(
    f2b.queue,
    {
      number: 1647,
      landed: landedSha,
      head: recoverySha,
      reverifyOnDescendant: true,
      count: 245,
      evidence: 'independent windows suite 245/245 on 827be538',
      issueDigest: f2b.issueDigest,
    },
    'win-sgkang-1@u6',
    f2b.io.get,
    { repo, allowedGates: ['windows', 'review'] },
  )
  assert.equal(winSecond.accepted, true)
  assert.equal(winSecond.pendingDescendantConsumerVerifications, undefined)
  const verified2b = await verifyDirect(
    f2b.queue,
    { number: 1647, landed: landedSha, head: recoverySha, reverifyOnDescendant: true },
    f2b.io,
    verifyOpts,
  )
  assert.equal(verified2b.workflow, 'verified')
  // Already-verified on GitHub suppresses missingDescendantConsumerVerifications on dashboard!
  const verifiedBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: recoverySha, state: 'passed', count: 7, problems: [] }, truncated: false, pulls: [] } as never,
    [row({ ...f1.issue, status: { name: 'Done' }, labels: [{ name: 'bakery:verified' }] }), depRow] as never,
    [],
    4,
    [],
    null,
    [],
    { ...f2b.queue.status(), slots: [], metrics: f2b.queue.metrics() } as never,
  )
  assert.equal(verifiedBoard.recovery.postMergeReverification?.[0]?.missingDescendantConsumerVerifications, undefined)

  // === Flow 3: Actual missing base pre-landing gate STILL FAILS CLOSED (never relaxed!) ===
  const f3 = setupRetroactiveCase({ omitMacosBaseGate: true })
  await assert.rejects(
    acceptDirect(
      f3.queue,
      {
        number: 1647,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        gate: 'macos',
        verifiedConsumers: sixConsumers,
        count: 6,
        evidence: 'packages/compiler/test/consumer-matrix.test.ts passed 6/6',
        issueDigest: f3.issueDigest,
      },
      'air-1@u4',
      f3.io.get,
      { repo, allowedGates: ['macos', 'review'] },
    ),
    /Require all configured pre-landing gates on the original landed batch/i,
  )
})
