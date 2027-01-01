import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'

function workspace(t: test.TestContext, repo: string, policy?: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), 'bakery-stdio-'))
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'coordinator-id'), 'a'.repeat(24))
  if (policy) {
    mkdirSync(join(data, 'policies'), { recursive: true })
    writeFileSync(join(data, 'policies', repo.toLowerCase().replace('/', '__') + '.json'), JSON.stringify(policy))
  }
  const clients: Client[] = []
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()))
    rmSync(home, { recursive: true, force: true })
  })
  async function connect(name: string, role: string, capabilities = ['acceptance', 'regression']) {
    const client = new Client({ name, version: '1' })
    clients.push(client)
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          '--import',
          new URL('./fixtures/github.ts', import.meta.url).href,
          fileURLToPath(new URL('../cli/main.ts', import.meta.url)),
          'mcp',
          ...(name === 'builder' ? [] : ['--agent', name + '@' + randomUUID()]),
        ],
        env: { HOME: home, LOCALAPPDATA: home, BAKERY_COORDINATOR: repo },
      }),
    )
    const call = async (action: string, args = {}) => {
      const result = await client.callTool({ name: 'bakery_' + action, arguments: { repo, ...args } })
      const text = (result.content[0] as { text: string }).text
      if (result.isError) throw Error(text)
      return JSON.parse(text)
    }
    await call('register', { name, role, capabilities })
    return call
  }
  return { home, connect }
}
test('three isolated MCP clients hand off one issue, split checks and stop safely offline', async (t) => {
  const { home, connect } = workspace(t, 'org/repo')
  const writer = await connect('builder', 'implement')
  const readers = await Promise.all(['one', 'two'].map((name) => connect(name, 'verify')))
  await assert.rejects(writer('register', { name: 'other', role: 'implement', capabilities: [] }), /identity/)
  const requestId = randomUUID()
  const { claim } = await writer('take', { requestId })
  assert.equal((await writer('take', { requestId })).claim.fence, claim.fence)
  await writer('start', { number: 1, fence: claim.fence })
  writeFileSync(join(home, 'linked'), '')
  await writer('submit', {
    number: 1,
    pull: 2,
    head: 'head',
    base: 'base',
    fence: claim.fence,
    stopped: true,
    evidence: 'docs built',
  })
  const ids = readers.map(() => randomUUID())
  const jobs = await Promise.all(readers.map((call, i) => call('take', { requestId: ids[i] })))
  assert.deepEqual(jobs.map((j) => j.check.check).sort(), ['acceptance', 'regression'])
  assert.equal((await writer('team')).progress.active, 2)
  const { cursor } = await writer('team')
  const full = await writer('swarm', { limit: 2 })
  assert.equal(full.capacity.available, 0)
  assert.deepEqual(full.briefs, [])
  writeFileSync(join(home, 'offline'), '')
  const wake = writer('wait', { cursor, seconds: 3 })
  await assert.rejects(writer('take', { requestId: randomUUID() }), /Offline/)
  await Promise.all(
    readers.map((call, i) => call('recover', { kind: 'check', requestId: ids[i], stopped: true })),
  )
  assert.equal((await wake).changed, true)
  assert.equal((await writer('wait', { cursor, seconds: 1 })).changed, true)
  rmSync(join(home, 'offline'))
  const team = await writer('team')
  assert.equal((await writer('wait', { cursor: team.cursor, seconds: 1 })).changed, false)
  assert.equal(team.progress.active, 0)
  assert.equal(team.work[0].missing.length, 2)
  const check = await readers[0]('take', { requestId: randomUUID() })
  const refill = await writer('swarm', { limit: 2 })
  assert.deepEqual(refill.capacity, { total: 2, active: 1, available: 1 })
  assert.equal(refill.briefs.length, 1)
  assert.equal(refill.briefs[0].kind, 'verify_pull')
  assert.notEqual(refill.briefs[0].check, check.check.check)
})

test('a worker accepts, resumes a split label write and hands off through verified main without a merge writer', async (t) => {
  const { readFileSync } = await import('node:fs')
  const { home, connect } = workspace(t, 'acme/widget', {
    workflowLifecycle: true,
    requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/macos.yml'],
    requiredMainChecks: ['CI gate', 'macOS Host Suite', 'Core Engine Suite'],
  })
  const writer = await connect('builder', 'implement')
  const verifier = await connect('tester', 'verify', ['acceptance', 'regression', 'main'])
  const get = () => JSON.parse(readFileSync(join(home, 'issue'), 'utf8'))
  const labels = () => get().labels.map((l) => l.name)
  const requestId = randomUUID()
  writeFileSync(join(home, 'interrupt'), '')
  await assert.rejects(writer('accept', { requestId }), /Interrupted label/)
  assert.deepEqual(labels(), ['bakery:ready', 'area:docs', 'bakery:running'])
  rmSync(join(home, 'interrupt'))
  const original = get()
  const save = (value: unknown) => writeFileSync(join(home, 'issue'), JSON.stringify(value))
  save({ ...original, labels: [...original.labels, { name: 'bakery:assign:verification' }] })
  await assert.rejects(writer('accept', { requestId }), /assignment changed/)
  save(original)
  const accepted = await writer('accept', { requestId })
  assert.equal(accepted.next, 'implement')
  assert.equal(get().status.name, 'In progress')
  assert.deepEqual(labels(), ['area:docs', 'bakery:running'])
  assert.equal((await writer('accept', { requestId })).claim.fence, accepted.claim.fence)
  const { fence } = await writer('renew', {
    number: 1,
    revision: accepted.claim.revision,
    fence: accepted.claim.fence,
  })
  writeFileSync(join(home, 'linked'), '')
  await writer('submit', {
    number: 1,
    pull: 2,
    head: 'b'.repeat(40),
    base: 'a'.repeat(40),
    fence,
    stopped: true,
    evidence: 'checks',
  })
  assert.equal(get().status.name, 'In review')
  assert.deepEqual(labels(), ['area:docs', 'bakery:review'])
  for (const name of ['acceptance', 'regression']) {
    const { check } = await verifier('accept', { requestId: randomUUID() })
    assert.equal(check.check, name)
    await verifier('report_check', {
      number: 2,
      fence: check.fence,
      stopped: true,
      verdict: 'pass',
      evidence: 'checked ' + name,
    })
  }
  assert.equal(get().state, 'open')
  writeFileSync(join(home, 'merged'), '')
  await assert.rejects(writer('orchestrate'), /independent lead/)
  const reviewed = get()
  for (const patch of [
    { parent_issue_url: reviewed.parent_issue_url + '0' },
    { body: reviewed.body.replace('docs', 'src') },
    { assignees: [{ login: 'human' }] },
  ]) {
    save({ ...reviewed, ...patch })
    const refused = await verifier('orchestrate')
    assert.match(refused.deliveries[0].blocked, /assignment changed/)
    assert.equal(get().state, 'open')
    assert.deepEqual(labels(), ['area:docs', 'bakery:review'])
  }
  save(reviewed)
  const result = await verifier('orchestrate')
  assert.equal(result.deliveries[0].result.workflow, 'verified')
  assert.equal(result.next, 'complete')
  assert.deepEqual((await verifier('orchestrate')).deliveries, [])
  assert.equal(get().state_reason, 'completed')
  assert.deepEqual(labels(), ['area:docs', 'bakery:verified'])
  const board = await writer('team')
  assert.equal(board.next, 'complete')
  assert.equal(board.canMerge, false)
})

test('a root issue keeps its native status and a last-moment reassignment prevents dispatch', async (t) => {
  const { readFileSync } = await import('node:fs')
  const { home, connect } = workspace(t, 'acme/widget', {
    workflowLifecycle: true,
    requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/macos.yml'],
    requiredMainChecks: ['CI gate', 'macOS Host Suite', 'Core Engine Suite'],
  })
  const writer = await connect('builder', 'implement')
  const file = join(home, 'issue')
  const raw = () => JSON.parse(readFileSync(file, 'utf8'))
  const root = raw()
  delete root.parent_issue_url
  writeFileSync(file, JSON.stringify(root))
  writeFileSync(join(home, 'change-before-return'), '')
  const requestId = randomUUID()
  await assert.rejects(writer('accept', { requestId }), /Assignment changed before execution/)
  assert.equal(raw().status.name, 'Todo')
  assert.deepEqual(
    raw().labels.map((l) => l.name),
    ['area:docs', 'bakery:running'],
  )
  assert.equal((await writer('team')).reservations.length, 1)
})

test('eight writers race for four independent issues and refill one freed slot exactly once', async (t) => {
  const { home, connect } = workspace(t, 'org/repo')
  writeFileSync(join(home, 'parallel'), '')
  const lead = await connect('lead', 'verify', ['main'])
  const workers = await Promise.all(
    Array.from({ length: 8 }, (_, i) => connect('worker-' + i, 'implement')),
  )
  const wave = (clients: typeof workers) =>
    Promise.all(
      clients.map(async (call) => {
        const requestId = randomUUID()
        return { call, requestId, job: await call('accept', { requestId }) }
      }),
    )
  const first = await wave(workers)
  const running = first.filter((r) => r.job.next === 'implement')
  const waiting = first.filter((r) => r.job.next === 'wait')
  assert.deepEqual(running.map((r) => r.job.issue.number).sort(), [1, 2, 3, 4])
  assert.equal(waiting.length, 4)
  const { cursor, progress } = await lead('team')
  assert.equal(progress.active, 4)
  const stopped = running[0]
  await stopped.call('recover', { kind: 'issue', requestId: stopped.requestId, stopped: true })
  assert.equal((await lead('wait', { cursor, seconds: 1 })).changed, true)
  const next = await wave(waiting.map((r) => r.call))
  const replacement = next.filter((r) => r.job.next === 'implement')
  assert.equal(replacement.length, 1)
  assert.equal(replacement[0].job.issue.number, stopped.job.issue.number)
  assert.notEqual(replacement[0].job.claim.fence, stopped.job.claim.fence)
  assert.equal((await lead('orchestrate', { limit: 4 })).progress.active, 4)
})

test('a lead can wait directly on a cycle and wakes only for meaningful roster changes', async (t) => {
  const { connect } = workspace(t, 'org/repo')
  const lead = await connect('lead', 'verify', ['main'])
  const first = await lead('orchestrate')
  assert.equal(typeof first.cursor, 'number')
  const worker = await connect('newcomer', 'implement', ['apple'])
  assert.equal((await lead('wait', { cursor: first.cursor, seconds: 1 })).changed, true)
  const second = await lead('orchestrate')
  await worker('register', { role: 'implement', capabilities: ['apple'] })
  assert.equal((await lead('team')).cursor, second.cursor)
  await worker('register', { role: 'implement', capabilities: ['apple', 'android'] })
  const changed = await lead('wait', { cursor: second.cursor, seconds: 1 })
  assert.equal(changed.changed, true)
  await worker('register', { role: 'implement', capabilities: ['android', 'apple'] })
  assert.equal((await lead('team')).cursor, changed.cursor)
})

test('the lead can safely scale concurrent self-acceptance up and down across processes', async (t) => {
  const { home, connect } = workspace(t, 'org/repo')
  writeFileSync(join(home, 'parallel'), '')
  const lead = await connect('lead', 'verify', ['main'])
  const workers = await Promise.all(
    Array.from({ length: 4 }, (_, i) => connect('builder-' + i, 'implement')),
  )
  const first = await lead('orchestrate', { maxActive: 2, limit: 4 })
  assert.equal(first.capacity.total, 2)
  const wave = await Promise.all(workers.map(async (call) => {
    const requestId = randomUUID()
    return { call, requestId, job: await call('accept', { requestId }) }
  }))
  const busy = wave.filter((r) => r.job.next === 'implement')
  const idle = wave.filter((r) => r.job.next === 'wait')
  assert.equal(busy.length, 2)
  assert.equal(idle.length, 2)
  const [a, b] = busy
  assert.equal((await a.call('accept', { requestId: a.requestId })).claim.fence, a.job.claim.fence)
  const full = await lead('swarm', { limit: 10 })
  assert.equal(full.capacity.available, 0)
  assert.equal(full.next, 'monitor_workers')
  assert.equal((await lead('orchestrate', { maxActive: 1 })).progress.active, 2)
  await a.call('recover', { kind: 'issue', requestId: a.requestId, stopped: true })
  const accept = () => idle[0].call('accept', { requestId: randomUUID() })
  assert.equal((await accept()).next, 'wait')
  const { cursor, maxActive } = await lead('team')
  assert.equal(maxActive, 1)
  assert.equal((await lead('orchestrate', { maxActive: 3 })).next, 'claim_scoped_work')
  assert.equal((await b.call('wait', { cursor, seconds: 1 })).changed, true)
  assert.equal((await accept()).next, 'implement')
  await lead('orchestrate', { maxActive: null })
  assert.equal((await lead('team')).maxActive, null)
})

test('a relay retry after reconnect preserves one reservation and a stopped request cannot start again', async (t) => {
  const { connect } = workspace(t, 'org/repo')
  const lead = await connect('lead', 'verify', ['main'])
  // The same named worker recovers its persisted identity on a new stdio connection.
  const first = await connect('builder', 'implement')
  const retry = await connect('builder', 'implement')
  const other = await connect('other', 'implement')
  const requestId = randomUUID()
  const [job, replay] = await Promise.all([
    first('accept', { requestId }),
    retry('accept', { requestId }),
  ])
  assert.equal(job.next, 'implement')
  assert.equal(job.claim.fence, replay.claim.fence)
  assert.equal((await other('accept', { requestId: randomUUID() })).next, 'wait')
  assert.equal((await lead('team')).progress.active, 1)
  await retry('recover', { kind: 'issue', stopped: true, requestId })
  assert.equal((await lead('team')).progress.active, 0)
  await assert.rejects(first('accept', { requestId }), /Spent or mismatched request/)
  const replacement = await other('accept', { requestId: randomUUID() })
  assert.notEqual(replacement.claim.fence, job.claim.fence)
})

test('bakery_claim_pull(mode="edit") enforces author/branch/scope/fast-forward guards end-to-end and blocks self-review', async (t) => {
  const { home, connect } = workspace(t, 'org/repo', {
    trainBranchPattern: '^release-train/[0-9]+$',
    toolCacheRules: [
      {
        name: 'css-tool',
        manifestPath: 'tools/css-tool/Cargo.toml',
        cacheKeyScope: 'head_manifest',
        hint: 'Verify cached tool version matches PR head manifest.',
      },
      {
        name: 'runtime-compiler',
        manifestPath: '.tool-versions',
        cacheKeyScope: 'toolchain',
        whenPathMatches: '^packages/runtime/',
        hint: 'Verify runtime compiler version matches PR head.',
      },
    ],
  })
  const lead = await connect('lead', 'verify', ['main'])
  const editor = await connect('editor-1', 'implement')
  const reviewer = await connect('reviewer-2', 'verify')

  const base1 = 'a'.repeat(40)
  const base2 = 'b'.repeat(40)
  const head1 = '1'.repeat(40)
  const head2 = '2'.repeat(40)
  const headDiv = '3'.repeat(40)
  const headOos = '4'.repeat(40)
  const pullStatePath = join(home, 'pull-edit.json')

  const basePr = (overrides: Record<string, unknown> = {}) => ({
    number: 1578,
    state: 'open',
    draft: true,
    mergeable: true,
    user: { login: 'org' },
    assignees: [],
    labels: [],
    head: { sha: head1, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } },
    base: { ref: 'main', sha: base1 },
    ...overrides,
  })
  const writePullState = (state: Record<string, unknown>) =>
    writeFileSync(pullStatePath, JSON.stringify(state))

  // 1. Cross-owner PR (author 'stranger' != repo owner 'org' and not in allowedPullEditAuthors) refused.
  writePullState({
    mainSha: base1,
    pulls: {
      1578: basePr({ user: { login: 'stranger' } }),
      1579: basePr({ number: 1579, head: { sha: head1, ref: 'fix/fork', repo: { full_name: 'stranger/repo' } } }),
      1580: basePr({ number: 1580, assignees: [{ login: 'other-owner' }] }),
      1581: basePr({ number: 1581, labels: [{ name: 'bakery:manual' }] }),
      1582: basePr({ number: 1582, head: { sha: head1, ref: 'train/99', repo: { full_name: 'org/repo' } } }),
      1583: basePr({ number: 1583, head: { sha: head1, ref: 'release-train/42', repo: { full_name: 'org/repo' } } }),
    },
    compares: {},
  })
  await assert.rejects(
    editor('claim_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'stranger',
      paths: ['tools/ci-exceptions.json'],
    }),
    /Cross-owner PR edit refused/,
  )
  // 2. Fork PR refused.
  await assert.rejects(
    editor('claim_pull', {
      number: 1579,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['tools/ci-exceptions.json'],
    }),
    /same-repository branches/,
  )
  // 3. Foreign assignee refused.
  await assert.rejects(
    editor('claim_pull', {
      number: 1580,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['tools/ci-exceptions.json'],
    }),
    /assigned to another owner/,
  )
  // 4. Excluded label (bakery:manual) refused.
  await assert.rejects(
    editor('claim_pull', {
      number: 1581,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['tools/ci-exceptions.json'],
    }),
    /excluded from agent assignment/,
  )
  // 5. Train branch and custom trainBranchPattern refused.
  for (const num of [1582, 1583]) {
    await assert.rejects(
      editor('claim_pull', {
        number: num,
        head: head1,
        base: base1,
        owner: 'editor-1',
        requestId: randomUUID(),
        mode: 'edit',
        author: 'org',
        paths: ['tools/ci-exceptions.json'],
      }),
      /default branch or a train branch/,
    )
  }

  // 5b. Unexecutable edit_pull feasibility guards (preserving 300-file finish_pull verification cap):
  //     - PR touching >=300 files refused with replacement_from_main guidance
  //     - Conflicting stale PR (#617 analog) whose target-branch divergence has >=300 files refused
  //     - Conflicting PR whose target-branch divergence pulls unrelated files outside reserved paths refused
  //     - Conflicting PR with <300 diverged files strictly within reserved paths IS allowed
  const manyFiles = Array.from({ length: 300 }, (_, i) => ({ filename: `src/file-${i}.ts` }))
  writePullState({
    mainSha: base1,
    pulls: {
      1617: basePr({ number: 1617, changed_files: 305 }),
      1618: basePr({ number: 1618, mergeable: false, changed_files: 12 }),
      1619: basePr({ number: 1619, mergeable: false, changed_files: 2 }),
      1620: basePr({ number: 1620, mergeable: false, changed_files: 1 }),
      1621: basePr({ number: 1621, mergeable: null, mergeable_state: 'unknown', changed_files: 2 }),
    },
    compares: {
      [`${head1}...${base1}`]: { status: 'ahead', ahead_by: 231, files: manyFiles },
    },
  })
  await assert.rejects(
    editor('claim_pull', {
      number: 1621,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['tools/ci-exceptions.json'],
    }),
    /mergeability is still computing/i,
  )
  await assert.rejects(
    editor('claim_pull', {
      number: 1617,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['src/'],
    }),
    /300 finish_pull compare limit.*replacement handoff/i,
  )
  await assert.rejects(
    editor('claim_pull', {
      number: 1618,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['tools/ci-exceptions.json'],
    }),
    /231 commits behind.*300.*replacement handoff/i,
  )
  writePullState({
    mainSha: base1,
    pulls: {
      1619: basePr({ number: 1619, mergeable: false, changed_files: 2 }),
      1620: basePr({ number: 1620, mergeable: false, changed_files: 1 }),
    },
    compares: {
      [`${head1}...${base1}`]: {
        status: 'ahead',
        ahead_by: 2,
        files: [{ filename: 'tools/ci-exceptions.json' }, { filename: 'src/unrelated-on-main.ts' }],
      },
    },
  })
  await assert.rejects(
    editor('claim_pull', {
      number: 1619,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['tools/ci-exceptions.json'],
    }),
    /outside reserved edit paths.*src\/unrelated-on-main\.ts.*replacement handoff/i,
  )
  writePullState({
    mainSha: base1,
    pulls: { 1620: basePr({ number: 1620, mergeable: false, changed_files: 1 }) },
    compares: {
      [`${head1}...${base1}`]: {
        status: 'ahead',
        ahead_by: 1,
        files: [{ filename: 'tools/ci-exceptions.json' }],
      },
    },
  })
  const smallConflictClaim = await editor('claim_pull', {
    number: 1620,
    head: head1,
    base: base1,
    owner: 'editor-1',
    requestId: randomUUID(),
    mode: 'edit',
    author: 'org',
    paths: ['tools/ci-exceptions.json'],
  })
  assert.equal(smallConflictClaim.mode, 'edit')
  await editor('finish_pull', {
    number: 1620,
    fence: smallConflictClaim.fence,
    stopped: true,
    outcome: 'released',
    evidence: 'done testing small conflict claim',
  })

  // 6. Valid scoped edit claim succeeds on org's own same-repo PR #1578.
  writePullState({
    mainSha: base1,
    pulls: { 1578: basePr() },
    compares: {},
  })
  const editReqId = randomUUID()
  const claimed = await editor('claim_pull', {
    number: 1578,
    head: head1,
    base: base1,
    owner: 'editor-1',
    requestId: editReqId,
    mode: 'edit',
    author: 'org',
    paths: ['tools/ci-exceptions.json'],
  })
  assert.equal(claimed.mode, 'edit')
  assert.equal(claimed.readOnly, false)
  assert.equal(claimed.constraints.existingBranchOnly, 'fix/markdown-test')
  assert.equal(claimed.constraints.fastForwardOnly, true)
  assert.equal(claimed.constraints.noNewPullRequest, true)
  // toolPreflight keeps whenPathMatches rules fail-closed even when edit paths are narrower than the rule.
  assert.equal(claimed.toolPreflight.targetHead, head1)
  assert.equal(claimed.toolPreflight.cacheKeyDimension, 'head:' + head1)
  assert.equal(claimed.toolPreflight.recomputeShardsFromHead, true)
  assert.equal(claimed.toolPreflight.rebuildPolicy, 'isolated_worktree_only')
  assert.equal(claimed.toolPreflight.noGlobalEnvMutation, true)
  assert.equal(claimed.toolPreflight.noCheckWeakening, true)
  assert.deepEqual(
    claimed.toolPreflight.requiredChecks?.map((c: { name: string }) => c.name),
    ['css-tool', 'runtime-compiler'],
  )

  // 6b. Bounded renew_pull rotates fence immediately, rejects old fence & stale claim_pull replay,
  //     checks owner/head/base/paths/labels/assignees/sanitized progress, and caps renewals at 3.
  const fence1 = claimed.fence
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'other-editor',
      fence: fence1,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'rust_build', stepElapsedMs: 239000 },
    }),
    /Owner does not hold this PR reservation/,
  )
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: fence1,
      paths: ['tools/other.json'],
      progress: { step: 'rust_build' },
    }),
    /PR edit paths mismatch/,
  )
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: fence1,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'raw /secret/path with spaces' },
    }),
    /Invalid|progress|step/i,
  )
  // Live GitHub drift (base moved, head force-pushed, changed author, excluded label, foreign assignee) blocks renewal fail-closed.
  writePullState({ mainSha: base2, pulls: { 1578: basePr() }, compares: {} })
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: fence1,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'rust_build' },
    }),
    /PR changed\. Refresh before renewing/,
  )
  writePullState({
    mainSha: base1,
    pulls: { 1578: basePr({ head: { sha: headDiv, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    compares: {},
  })
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: fence1,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'rust_build' },
    }),
    /PR changed\. Refresh before renewing/,
  )
  writePullState({
    mainSha: base1,
    pulls: { 1578: basePr({ user: { login: 'stranger' } }) },
    compares: {},
  })
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: fence1,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'rust_build' },
    }),
    /PR author mismatch/,
  )
  writePullState({
    mainSha: base1,
    pulls: { 1578: basePr({ labels: [{ name: 'bakery:manual' }] }) },
    compares: {},
  })
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: fence1,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'rust_build' },
    }),
    /excluded from agent assignment/,
  )
  writePullState({
    mainSha: base1,
    pulls: { 1578: basePr({ assignees: [{ login: 'other-owner' }] }) },
    compares: {},
  })
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: fence1,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'rust_build' },
    }),
    /assigned to another owner/,
  )
  // Restore exact live PR state: 3 bounded renewals succeed, each rotating fence immediately.
  writePullState({ mainSha: base1, pulls: { 1578: basePr() }, compares: {} })
  const renewed1 = await editor('renew_pull', {
    number: 1578,
    head: head1,
    base: base1,
    owner: 'editor-1',
    fence: fence1,
    paths: ['tools/ci-exceptions.json'],
    progress: { step: 'rust_build', stepElapsedMs: 239000, completedSteps: 1, totalSteps: 3 },
  })
  assert.notEqual(renewed1.fence, fence1)
  assert.equal(renewed1.renewals, 1)
  assert.equal(renewed1.maxRenewals, 3)
  assert.equal(renewed1.remainingRenewals, 2)
  assert.equal(renewed1.progress.step, 'rust_build')
  assert.equal(renewed1.toolPreflight.recomputeShardsFromHead, true)
  // Old fence1 is IMMEDIATELY invalidated for renew_pull, finish_pull, AND claim_pull replay!
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: fence1,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'shard_tests' },
    }),
    /Stale PR reservation fence/,
  )
  await assert.rejects(
    editor('finish_pull', {
      number: 1578,
      fence: fence1,
      stopped: true,
      outcome: 'updated',
      newHead: head2,
      evidence: 'stale fence attempt',
    }),
    /Confirm worker stop and current reservation/,
  )
  await assert.rejects(
    editor('claim_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: editReqId,
      mode: 'edit',
      author: 'org',
      paths: ['tools/ci-exceptions.json'],
    }),
    /PR reservation was renewed/,
  )
  const renewed2 = await editor('renew_pull', {
    number: 1578,
    head: head1,
    base: base1,
    owner: 'editor-1',
    fence: renewed1.fence,
    paths: ['tools/ci-exceptions.json'],
    progress: { step: 'shard_tests', lastCompletedStep: 'rust_build', completedSteps: 2, totalSteps: 3 },
  })
  assert.equal(renewed2.renewals, 2)
  const renewed3 = await editor('renew_pull', {
    number: 1578,
    head: head1,
    base: base1,
    owner: 'editor-1',
    fence: renewed2.fence,
    paths: ['tools/ci-exceptions.json'],
    progress: { step: 'final_verify', lastCompletedStep: 'shard_tests', completedSteps: 3, totalSteps: 3 },
  })
  assert.equal(renewed3.renewals, 3)
  assert.equal(renewed3.remainingRenewals, 0)
  // 4th renewal is refused (bounded cap).
  await assert.rejects(
    editor('renew_pull', {
      number: 1578,
      head: head1,
      base: base1,
      owner: 'editor-1',
      fence: renewed3.fence,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'extra_step' },
    }),
    /renewal limit reached/,
  )
  // Use latest rotated fence for subsequent finish_pull assertions.
  claimed.fence = renewed3.fence

  // 7. Force-pushed / diverged compare rejected fail-closed.
  writePullState({
    mainSha: base1,
    pulls: { 1578: basePr({ head: { sha: headDiv, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    compares: {
      [`${head1}...${headDiv}`]: { status: 'diverged', files: [{ filename: 'tools/ci-exceptions.json' }] },
    },
  })
  await assert.rejects(
    editor('finish_pull', {
      number: 1578,
      fence: claimed.fence,
      stopped: true,
      outcome: 'updated',
      newHead: headDiv,
      evidence: 'rebased',
    }),
    /strict fast-forward/,
  )

  // 8. Out-of-scope file modification rejected fail-closed.
  writePullState({
    mainSha: base1,
    pulls: { 1578: basePr({ head: { sha: headOos, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    compares: {
      [`${head1}...${headOos}`]: {
        status: 'ahead',
        files: [{ filename: 'tools/ci-exceptions.json' }, { filename: 'packages/core/unrelated.ts' }],
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', {
      number: 1578,
      fence: claimed.fence,
      stopped: true,
      outcome: 'updated',
      newHead: headOos,
      evidence: 'edited',
    }),
    /outside reserved paths: packages\/core\/unrelated\.ts/,
  )

  // 9. Valid fast-forward in-scope commit succeeds (even when main moved base1 -> base2), requiring fresh CI & independent review.
  writePullState({
    mainSha: base2,
    pulls: { 1578: basePr({ head: { sha: head2, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    compares: {
      [`${head1}...${head2}`]: {
        status: 'ahead',
        files: [{ filename: 'tools/ci-exceptions.json' }],
      },
    },
  })
  const finished = await editor('finish_pull', {
    number: 1578,
    fence: claimed.fence,
    stopped: true,
    outcome: 'updated',
    newHead: head2,
    evidence: 'Removed stale exception entry; 6/6 tests pass',
  })
  assert.equal(finished.outcome, 'updated')
  assert.equal(finished.newHead, head2)
  assert.equal(finished.baseMoved, true)
  assert.equal(finished.requiresFreshCi, true)
  assert.equal(finished.requiresIndependentReview, true)
  assert.equal(finished.selfReviewBlockedFor, 'editor-1')
  assert.equal('fence' in finished, false)
  assert.equal('request' in finished, false)

  // 9b. Idempotent finish_pull retry succeeds even after the PR moves to head3 AND never leaks fence/request.
  const head3 = '5'.repeat(40)
  writePullState({
    mainSha: base2,
    pulls: { 1578: basePr({ head: { sha: head3, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    compares: {},
  })
  const retryFinished = await editor('finish_pull', {
    number: 1578,
    fence: claimed.fence,
    stopped: true,
    outcome: 'updated',
    newHead: head2,
    evidence: 'Removed stale exception entry; 6/6 tests pass',
  })
  assert.equal(retryFinished.outcome, 'updated')
  assert.equal(retryFinished.newHead, head2)
  assert.equal('fence' in retryFinished, false)
  assert.equal('request' in retryFinished, false)

  // Restore PR at head2 for independent review check.
  writePullState({
    mainSha: base2,
    pulls: { 1578: basePr({ head: { sha: head2, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    compares: {},
  })

  // 10. Editor cannot self-inspect head2 (including case-variants and even after another reviewer releases), while independent reviewer can!
  await assert.rejects(
    editor('claim_pull', {
      number: 1578,
      head: head2,
      base: base2,
      owner: 'EDITOR-1',
      requestId: randomUUID(),
    }),
    /Editor cannot self-inspect/,
  )
  const indepReqId = randomUUID()
  const indep = await reviewer('claim_pull', {
    number: 1578,
    head: head2,
    base: base2,
    owner: 'reviewer-2',
    requestId: indepReqId,
  })
  assert.equal(indep.outcome, 'active')
  assert.equal(indep.toolPreflight.targetHead, head2)
  assert.equal(indep.toolPreflight.cacheKeyDimension, 'head:' + head2)
  assert.equal(indep.toolPreflight.divergedFromTarget, true)
  assert.equal(indep.toolPreflight.recomputeShardsFromHead, true)
  assert.equal(indep.toolPreflight.rebuildPolicy, 'isolated_worktree_only')
  assert.deepEqual(
    indep.toolPreflight.requiredChecks?.map((c: { name: string }) => c.name),
    ['css-tool', 'runtime-compiler'],
  )
  // Read-only inspect renewal rejects edit paths, rotates fence on valid progress, fails closed offline,
  // and still permits offline stopped release via original owner + requestId (lost-renewal recovery).
  await assert.rejects(
    reviewer('renew_pull', {
      number: 1578,
      head: head2,
      base: base2,
      owner: 'reviewer-2',
      fence: indep.fence,
      paths: ['tools/ci-exceptions.json'],
      progress: { step: 'inspect_checks' },
    }),
    /does not accept edit paths/,
  )
  const indepRenewed = await reviewer('renew_pull', {
    number: 1578,
    head: head2,
    base: base2,
    owner: 'reviewer-2',
    fence: indep.fence,
    progress: { step: 'inspect_checks', stepElapsedMs: 120000 },
  })
  assert.notEqual(indepRenewed.fence, indep.fence)
  assert.equal(indepRenewed.readOnly, true)
  assert.equal(indepRenewed.renewals, 1)
  // Offline renew_pull fails closed, while offline lost-response release works cleanly without GitHub.
  writeFileSync(join(home, 'offline'), '')
  await assert.rejects(
    reviewer('renew_pull', {
      number: 1578,
      head: head2,
      base: base2,
      owner: 'reviewer-2',
      fence: indepRenewed.fence,
      progress: { step: 'inspect_checks' },
    }),
  )
  const released = await reviewer('finish_pull', {
    number: 1578,
    owner: 'reviewer-2',
    requestId: indepReqId,
    stopped: true,
    outcome: 'released',
  })
  assert.equal(released.outcome, 'released')
  // Restore online: editor STILL cannot self-inspect head2 after reviewer-2's release!
  rmSync(join(home, 'offline'))
  await assert.rejects(
    editor('claim_pull', {
      number: 1578,
      head: head2,
      base: base2,
      owner: 'editor-1',
      requestId: randomUUID(),
    }),
    /Editor cannot self-inspect/,
  )

  // 11. Independent reviewer can record an advisory inheritedFailure attestation on outcome="blocked"
  //     ONLY when live main and live PR head actually fail that check; rejects spoofing, supports
  //     idempotent retry even after main recovers, and bakery_gate stays strictly in parity with dashboard.
  const infClaim = await reviewer('claim_pull', {
    number: 1578,
    head: head2,
    base: base2,
    owner: 'reviewer-2',
    requestId: randomUUID(),
  })
  const blobSha = '7'.repeat(40)
  const base3Failing = 'c'.repeat(40)
  const base4Recovered = 'd'.repeat(40)
  const validInherited = {
    failingMainSha: base2,
    checkName: 'Scaffold smoke',
    location: 'templates/starter/src/App.tsx:33-34',
    diagnostic: 'rejected CSS transform',
    blobSha,
    repairIssue: 1668,
    repairPull: 1673,
  }
  await assert.rejects(
    reviewer('finish_pull', {
      number: 1578,
      fence: infClaim.fence,
      stopped: true,
      outcome: 'released',
      inheritedFailure: validInherited,
    }),
    /only valid for blocked or inspected/,
  )
  await assert.rejects(
    reviewer('finish_pull', {
      number: 1578,
      fence: infClaim.fence,
      stopped: true,
      outcome: 'blocked',
      evidence: 'mismatched failingMainSha',
      inheritedFailure: { ...validInherited, failingMainSha: base1 },
    }),
    /failingMainSha must match the live target branch SHA/,
  )
  // Spoofed attestation rejected when live main is green (Scaffold smoke not failing on main).
  writePullState({
    mainSha: base2,
    pulls: { 1578: basePr({ head: { sha: head2, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    checksBySha: {
      [base2]: [{ name: 'Scaffold smoke', conclusion: 'success', html_url: 'https://ci/main-green' }],
      [head2]: [{ name: 'Scaffold smoke', conclusion: 'failure', html_url: 'https://ci/pr-fail' }],
    },
    compares: {},
  })
  await assert.rejects(
    reviewer('finish_pull', {
      number: 1578,
      fence: infClaim.fence,
      stopped: true,
      outcome: 'blocked',
      evidence: 'spoofed against green main',
      inheritedFailure: validInherited,
    }),
    /not failing on the live default branch SHA/,
  )
  // Spoofed attestation rejected when checkName is failing on main but NOT failing on PR head.
  writePullState({
    mainSha: base2,
    pulls: { 1578: basePr({ head: { sha: head2, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    checksBySha: {
      [base2]: [{ name: 'Scaffold smoke', conclusion: 'failure', html_url: 'https://ci/main-fail' }],
      [head2]: [{ name: 'Scaffold smoke', conclusion: 'success', html_url: 'https://ci/pr-pass' }],
    },
    compares: {},
  })
  await assert.rejects(
    reviewer('finish_pull', {
      number: 1578,
      fence: infClaim.fence,
      stopped: true,
      outcome: 'blocked',
      evidence: 'spoofed against passing PR check',
      inheritedFailure: validInherited,
    }),
    /not failing on the live PR head SHA/,
  )
  // Genuine live failure on BOTH main and PR head succeeds.
  writePullState({
    mainSha: base2,
    pulls: { 1578: basePr({ head: { sha: head2, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    checksBySha: {
      [base2]: [{ name: 'Scaffold smoke', conclusion: 'failure', html_url: 'https://ci/main-fail' }],
      [head2]: [
        { name: 'Scaffold smoke', conclusion: 'failure', html_url: 'https://ci/pr-fail' },
        { name: 'unit-tests', conclusion: 'failure', html_url: 'https://ci/pr-unit-fail' },
      ],
    },
    compares: {},
  })
  const infRecorded = await reviewer('finish_pull', {
    number: 1578,
    fence: infClaim.fence,
    stopped: true,
    outcome: 'blocked',
    evidence: 'Verified inherited main failure matching #1668/#1673',
    inheritedFailure: validInherited,
  })
  assert.equal(infRecorded.outcome, 'blocked')
  assert.equal(infRecorded.inheritedFailure?.failingMainSha, base2)
  assert.equal(infRecorded.inheritedFailure?.blobSha, blobSha)
  assert.equal(infRecorded.inheritedFailure?.repairIssue, 1668)
  assert.equal(infRecorded.inheritedFailure?.repairPull, 1673)

  // bakery_gate parity:
  // (a) On failing main with PR also failing unit-tests -> waiting_for_main_recovery, additionalNonInheritedFailures=['unit-tests'], doNotDuplicateFixOnPull=false, canMerge=false.
  const gateBothFailing = await reviewer('gate', { number: 1578 })
  assert.equal(gateBothFailing.canMerge, false)
  assert.equal(gateBothFailing.inheritedFailure?.advisoryOnly, true)
  assert.equal(gateBothFailing.inheritedFailure?.status, 'waiting_for_main_recovery')
  assert.deepEqual(gateBothFailing.inheritedFailure?.additionalNonInheritedFailures, ['unit-tests'])
  assert.equal(gateBothFailing.inheritedFailure?.doNotDuplicateFixOnPull, false)

  // (b) When main moves to ANOTHER failing SHA (base3Failing), gate must NOT falsely claim main recovered!
  writePullState({
    mainSha: base3Failing,
    pulls: { 1578: basePr({ head: { sha: head2, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    checksBySha: {
      [base3Failing]: [{ name: 'other-check', conclusion: 'failure', html_url: 'https://ci/main-fail-2' }],
      [head2]: [{ name: 'Scaffold smoke', conclusion: 'failure', html_url: 'https://ci/pr-fail' }],
    },
    compares: {},
  })
  const gateMovedStillFailing = await reviewer('gate', { number: 1578 })
  assert.equal(gateMovedStillFailing.inheritedFailure, undefined)

  // (c) When main recovers to green base4Recovered:
  //     - bakery_gate transitions to ready_to_reverify_after_main_recovery (still canMerge=false).
  //     - Idempotent finish_pull retry with original fence STILL succeeds cleanly without leaking fence/request!
  writePullState({
    mainSha: base4Recovered,
    pulls: { 1578: basePr({ head: { sha: head2, ref: 'fix/markdown-test', repo: { full_name: 'org/repo' } } }) },
    checksBySha: {
      [base4Recovered]: [{ name: 'Scaffold smoke', conclusion: 'success', html_url: 'https://ci/main-green' }],
      [head2]: [{ name: 'Scaffold smoke', conclusion: 'failure', html_url: 'https://ci/pr-fail' }],
    },
    compares: {},
  })
  const gateRecovered = await reviewer('gate', { number: 1578 })
  assert.equal(gateRecovered.canMerge, false)
  assert.equal(gateRecovered.inheritedFailure?.status, 'ready_to_reverify_after_main_recovery')
  assert.equal(gateRecovered.inheritedFailure?.doNotDuplicateFixOnPull, false)

  const infRetry = await reviewer('finish_pull', {
    number: 1578,
    fence: infClaim.fence,
    stopped: true,
    outcome: 'blocked',
    evidence: 'Verified inherited main failure matching #1668/#1673',
    inheritedFailure: validInherited,
  })
  assert.equal(infRetry.outcome, 'blocked')
  assert.equal(infRetry.inheritedFailure?.blobSha, blobSha)
  assert.equal('fence' in infRetry, false)
  assert.equal('request' in infRetry, false)
  assert.ok(lead)
})

test('bakery_candidate_renew succeeds end-to-end through coordinator.ts without stopped and fails closed on superseded batch', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { fleetSlots } = await import('../fleet.ts')
  const { candidates } = await import('../candidates.ts')
  const { reservations } = await import('../queue.ts')
  const { row } = await import('../src/mobileData.ts')

  const repo = 'org/repo'
  const { home, connect } = workspace(t, repo)
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  const fleetFile = join(home, 'fleet.json')
  writeFileSync(
    fleetFile,
    JSON.stringify({
      repo,
      directory: join(home, 'unused.git'),
      remote: 'https://github.com/org/repo.git',
      target: 'main',
      gates: ['macos'],
    }),
  )
  const db = new DatabaseSync(join(data, 'coordination.sqlite'))
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const bSlot = slots.enroll({ name: 'mini-1', roles: ['build', 'macos'] })
  const vSlot = slots.enroll({ name: 'mini-2', roles: ['macos'] })
  const jobs = reservations(db, repo)
  const queue = candidates(db, repo, { gates: ['macos'] })
  const issueRow = row({
    number: 1,
    title: 'Heavy build',
    state: 'open',
    status: { name: 'Todo' },
    updated_at: 'r1',
    repository_url: 'https://api.github.com/repos/' + repo,
    labels: [{ name: 'bakery:ready' }],
    assignees: [],
    sub_issues_summary: { total: 0 },
    body: '```bakery\n{"paths":["docs"]}\n```',
  })
  const base = '0'.repeat(40)
  const head = 'a'.repeat(40)
  const claim = jobs.claim([issueRow], 1, bSlot.slot, randomUUID(), 'r1', issueRow.scope!)
  const cid = queue.submit(claim, head, base)
  queue.stageBatch({ candidateIds: [cid], parent: base, head, commits: { [cid]: head }, core: false })
  const chk = queue.take(vSlot.slot, randomUUID(), ['macos'])!

  // Connect real stdio MCP server as the enrolled verifier slot with BAKERY_FLEET_FILE set.
  const client = new Client({ name: 'verifier', version: '1' })
  t.after(() => client.close())
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        new URL('./fixtures/github.ts', import.meta.url).href,
        fileURLToPath(new URL('../cli/main.ts', import.meta.url)),
        'mcp',
        '--agent',
        vSlot.slot,
      ],
      env: {
        HOME: home,
        LOCALAPPDATA: home,
        BAKERY_COORDINATOR: repo,
        BAKERY_FLEET_FILE: fleetFile,
        BAKERY_FLEET_SLOT: vSlot.slot,
      },
    }),
  )
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args })
    const text = (res.content[0] as { text: string }).text
    if (res.isError) throw Error(text)
    return JSON.parse(text)
  }

  // Real coordinator.ts path: candidate_renew MUST succeed without `stopped`!
  const renewed = await call('bakery_candidate_renew', { repo, fence: chk.fence, head })
  assert.equal(renewed.renewed, true)
  assert.notEqual(renewed.fence, chk.fence)
  assert.ok(renewed.expires >= chk.expires)
  // Old fence fails closed after rotation.
  await assert.rejects(call('bakery_candidate_renew', { repo, fence: chk.fence, head }), /Wrong worker or candidate/)
  // Superseded batch fails closed through real coordinator.ts.
  queue.supersedeStale('f'.repeat(40))
  await assert.rejects(
    call('bakery_candidate_renew', { repo, fence: renewed.fence, head }),
    /Batch changed or blocked/,
  )
  assert.ok(connect)
})

test('isolated repair PR reservations work end-to-end through real MCP claim, take, accept, renew, and swarm while blocking normal/duplicate/direct paths', async (t) => {
  const { home, connect } = workspace(t, 'org/repo')
  const failingSha = 'b'.repeat(40)
  const movedSha = 'c'.repeat(40)
  const stateFile = join(home, 'repair-pr.json')
  const makeGhIssue = (number: number, path: string, labels: string[], repair?: { failingSha: string; repro: string; verify: string }) => ({
    number,
    title: 'Issue #' + number,
    state: 'open',
    updated_at: 'r1',
    repository_url: 'https://api.github.com/repos/org/repo',
    labels: labels.map((name) => ({ name })),
    assignees: [],
    sub_issues_summary: { total: 0 },
    body:
      '```bakery\n' +
      JSON.stringify({ paths: [path], devices: [], dependsOn: [], ...(repair ? { repair } : {}) }) +
      '\n```',
  })
  const repairContract = {
    failingSha,
    repro: 'pnpm test -- svg',
    verify: 'Scaffold smoke + Linux CI + independent review',
  }
  const writeState = (patch: Record<string, unknown> = {}) =>
    writeFileSync(
      stateFile,
      JSON.stringify({
        mainSha: failingSha,
        mainConclusion: 'failure',
        openPulls: [],
        issues: [
          makeGhIssue(10, 'src/normal.ts', ['bakery:ready']),
          makeGhIssue(11, 'src/r-nocontract.ts', ['bakery:ready', 'bakery:repair']),
          makeGhIssue(13, 'src/r1.ts', ['bakery:ready', 'bakery:repair'], repairContract),
          makeGhIssue(14, 'src/r2.ts', ['bakery:ready', 'bakery:repair'], repairContract),
        ],
        ...patch,
      }),
    )
  writeState()

  const b1 = await connect('builder-1', 'implement')
  const b2 = await connect('builder-2', 'implement')

  // 1. Direct bakery_claim on failing main (even with NO explicit policy.repairMode on PR-only repo!)
  //    rejects normal issue #10 and contractless repair #11, and rejects action_required!
  await assert.rejects(
    b1('claim', {
      number: 10,
      revision: 'r1',
      scope: { paths: ['src/normal.ts'], devices: [], dependsOn: [] },
      owner: 'builder-1',
      requestId: randomUUID(),
    }),
    /Main CI is failing; normal work is held/,
  )
  await assert.rejects(
    b1('claim', {
      number: 11,
      revision: 'r1',
      scope: { paths: ['src/r-nocontract.ts'], devices: [], dependsOn: [] },
      owner: 'builder-1',
      requestId: randomUUID(),
    }),
    /Isolated repair PR reservation requires/,
  )
  writeState({ mainConclusion: 'action_required' })
  await assert.rejects(
    b1('claim', {
      number: 13,
      revision: 'r1',
      scope: { paths: ['src/r1.ts'], devices: [], dependsOn: [], repair: repairContract },
      owner: 'builder-1',
      requestId: randomUUID(),
    }),
    /action_required/,
  )
  writeState()

  // 2. Open repair PR on GitHub causes bakery_take to return clean { next: 'wait' } (via findOpenRepairPull)
  //    without breaking lean openPullLinks GraphQL!
  writeState({ openPulls: [{ number: 99, labels: [{ name: 'queue: repair' }] }] })
  const waitOnOpenPr = await b1('take', { requestId: randomUUID() })
  assert.equal(waitOnOpenPr.next, 'wait')
  assert.ok(waitOnOpenPr.reason.includes('Repair PR #99'))
  writeState()

  // 3. MCP bakery_claim schema preserves scope.repair and reserves #13 cleanly!
  const claimReq = randomUUID()
  const directClaim = await b1('claim', {
    number: 13,
    revision: 'r1',
    scope: { paths: ['src/r1.ts'], devices: [], dependsOn: [], repair: repairContract },
    owner: 'builder-1',
    requestId: claimReq,
    repairBase: failingSha,
  })
  assert.equal(directClaim.number, 13)
  assert.equal(directClaim.repairBase, failingSha)
  assert.equal(directClaim.delivery, 'pull_request')
  await b1('release', { number: 13, fence: directClaim.fence, stopped: true })

  // 4. Competing builders racing via bakery_take on #13 & #14: winner gets implement_repair_pr,
  //    loser gets clean { next: 'wait' } (NOT an unhandled throw!).
  const [r1, r2] = await Promise.all([
    b1('take', { requestId: randomUUID() }),
    b2('take', { requestId: randomUUID() }),
  ])
  const winner = [r1, r2].find((r) => r.next === 'implement_repair_pr')
  const loser = [r1, r2].find((r) => r.next === 'wait')
  assert.ok(winner, 'expected one builder to win implement_repair_pr')
  assert.ok(loser, 'expected competing builder to receive clean wait')
  assert.equal(winner.delivery, 'pull_request')
  assert.equal(winner.directLandingBlocked, true)
  assert.equal(winner.repairBase, failingSha)
  assert.equal(winner.repro, repairContract.repro)
  assert.equal(winner.verify, repairContract.verify)

  // 5. Moving main SHA invalidates renew on the active repair reservation fail-closed!
  writeState({ mainSha: movedSha })
  const winnerClient = winner === r1 ? b1 : b2
  await assert.rejects(
    winnerClient('renew', { number: winner.claim.number, revision: 'r1', fence: winner.claim.fence }),
    /Failing main SHA changed or recovered/,
  )
  await winnerClient('release', { number: winner.claim.number, fence: winner.claim.fence, stopped: true })

  // 6. bakery_accept preserves implement_repair_pr, delivery='pull_request', directLandingBlocked=true!
  writeState()
  const accepted = await b1('accept', { requestId: randomUUID() })
  assert.equal(accepted.next, 'implement_repair_pr')
  assert.equal(accepted.delivery, 'pull_request')
  assert.equal(accepted.directLandingBlocked, true)
  assert.equal(accepted.repairBase, failingSha)
  assert.equal(accepted.repro, repairContract.repro)
  assert.ok(accepted.instructions.includes('bakery_submit'))

  // 7. Verified isolated repair PR handoff via bakery_submit:
  //    enforces author, head, base, issue link, declared scope, and bakery:repair label (forbidding queue: repair),
  //    atomically releases the active claim, and replays idempotently on retry while rejecting mutated replays.
  const repairHead = 'f'.repeat(40)
  const validPr = {
    number: 200,
    state: 'open',
    user: { login: 'org' },
    assignees: [],
    body: 'Fixes #13\nMinimal repair for failing main.',
    head: { sha: repairHead, ref: 'fix/repair-13', repo: { full_name: 'org/repo' } },
    base: { ref: 'main', sha: failingSha },
    labels: [{ name: 'bakery:repair' }],
    changed_files: 1,
  }
  const validFiles = [{ filename: 'src/r1.ts' }]
  const validCompare = { status: 'ahead', merge_base_commit: { sha: failingSha } }
  const submitArgs = {
    number: 13,
    pull: 200,
    head: repairHead,
    base: failingSha,
    fence: accepted.claim.fence,
    author: 'org',
    evidence: 'repro reproduced on failingSha; pnpm test src/r1.test.ts passed (4/4)',
    stopped: true as const,
  }

  // 7a. Wrong PR author rejected fail-closed.
  writeState({
    openPulls: [validPr],
    pullDetails: { 200: { ...validPr, user: { login: 'intruder' } } },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /author/i)

  // 7b. Missing Fixes #13 issue link rejected fail-closed.
  writeState({
    openPulls: [validPr],
    pullDetails: { 200: { ...validPr, body: 'No issue reference here' } },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /explicitly link issue #13/i)

  // 7c. Audit-only queue: repair label rejected fail-closed; missing bakery:repair rejected fail-closed.
  writeState({
    openPulls: [validPr],
    pullDetails: { 200: { ...validPr, labels: [{ name: 'bakery:repair' }, { name: 'queue: repair' }] } },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /audit-only label "queue: repair"/i)

  writeState({
    openPulls: [validPr],
    pullDetails: { 200: { ...validPr, labels: [] } },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /must carry the "bakery:repair" label/i)

  // 7d. Out-of-scope file rejected fail-closed.
  writeState({
    openPulls: [validPr],
    pullDetails: { 200: { ...validPr, changed_files: 2 } },
    pullFiles: { 200: [{ filename: 'src/r1.ts' }, { filename: 'src/unrelated.ts' }] },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /outside declared scope.*src\/unrelated\.ts/i)

  // 7e. Duplicate open repair PR #201 rejected fail-closed.
  writeState({
    openPulls: [validPr, { number: 201, labels: [{ name: 'bakery:repair' }] }],
    pullDetails: { 200: validPr },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /Duplicate repair PR #201/i)

  // 7e2. Out-of-scope rename (previous_filename), fork PR (and deleted-fork head.repo:null),
  //      foreign assignee, moved main, readOnly:true/directLanding:false, and TOCTOU mutation mid-handoff ALL fail closed!
  writeState({
    openPulls: [validPr],
    pullDetails: { 200: validPr },
    pullFiles: { 200: [{ filename: 'src/r1.ts', previous_filename: 'src/outside-old.ts' }] },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /outside declared scope.*src\/outside-old\.ts/i)

  writeState({
    openPulls: [validPr],
    pullDetails: { 200: { ...validPr, head: { sha: repairHead, ref: 'fix', repo: { full_name: 'fork/repo' } } } },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /same-repository branch/i)

  writeState({
    openPulls: [validPr],
    pullDetails: { 200: { ...validPr, head: { sha: repairHead, ref: 'fix', repo: null } } },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /same-repository branch/i)

  writeState({
    openPulls: [validPr],
    pullDetails: { 200: { ...validPr, assignees: [{ login: 'someone-else' }] } },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /assigned to another owner/i)

  writeState({
    mainSha: movedSha,
    openPulls: [validPr],
    pullDetails: { 200: validPr },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /Failing main SHA changed before PR handoff/i)

  // Read-only non-directLanding installation refuses submit fail-closed.
  writeState({
    authOverride: { id: 'fixture', login: 'GitHub App', readOnly: true },
    openPulls: [validPr],
    pullDetails: { 200: validPr },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
  })
  await assert.rejects(b1('submit', submitArgs), /Read-only installation/i)

  // TOCTOU: foreign assignee added mid-handoff (between initial pr read and prAfter) fails closed!
  const toctouMarker = join(home, 'repair-toctou-armed')
  rmSync(toctouMarker, { force: true })
  writeState({
    openPulls: [validPr],
    pullDetails: { 200: validPr },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
    toctouAfterFiles: true,
    toctouPrAfter: { ...validPr, assignees: [{ login: 'late-owner' }] },
  })
  await assert.rejects(b1('submit', submitArgs), /PR changed during handoff verification/i)
  rmSync(toctouMarker, { force: true })

  // TOCTOU: main tip moves mid-handoff (between initial branchTip and tipAfter) fails closed!
  writeState({
    openPulls: [validPr],
    pullDetails: { 200: validPr },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
    toctouAfterFiles: true,
    toctouMovedMain: movedSha,
  })
  await assert.rejects(b1('submit', submitArgs), /PR changed during handoff verification/i)
  rmSync(toctouMarker, { force: true })

  // 7f. readOnly:true + directLanding:true (GitHub App fleet coordinator) + GraphQL closingIssuesReferences fallback
  //     (when PR body omits Fixes #13) succeeds with zero GitHub mutations, atomically releases active claim,
  //     and preserves independent review/CI/approval!
  const gqlLinkedPr = { ...validPr, body: 'Linked via GitHub Development panel only.' }
  writeState({
    authOverride: { id: 'fixture', login: 'GitHub App', readOnly: true, directLanding: true },
    openPulls: [gqlLinkedPr],
    pullDetails: { 200: gqlLinkedPr },
    pullFiles: { 200: validFiles },
    compares: { [`${failingSha}...${repairHead}`]: validCompare },
    gqlLinkedIssues: [{ number: 13, repository: { nameWithOwner: 'org/repo' } }],
  })
  const handedOff = await b1('submit', submitArgs)
  assert.equal(handedOff.released, true)
  assert.equal(handedOff.number, 200)
  assert.equal(handedOff.issue, 13)
  assert.equal(handedOff.head, repairHead)
  assert.equal(handedOff.base, failingSha)
  assert.equal(handedOff.author, 'org')
  assert.equal(handedOff.repair, true)
  assert.equal(handedOff.next, 'await_pr_review_and_ci')
  assert.equal(handedOff.requiresIndependentReview, true)
  assert.equal(handedOff.requiresFreshCi, true)
  assert.equal(handedOff.requiresApproval, true)

  // 7g. Exact retry after release is 100% idempotent, while mutating head/evidence on same fence fails closed.
  const replayed = await b1('submit', submitArgs)
  assert.equal(replayed.idempotent, true)
  assert.equal(replayed.released, true)
  assert.equal(replayed.number, 200)
  await assert.rejects(
    b1('submit', { ...submitArgs, evidence: 'different evidence' }),
    /Report changed/i,
  )
})

test('bakery_claim_pull(mode="replace_from_main") preserves existing <300-file diverged PR, enforces 300-file/scope/base-rebase guards, and blocks self-review', async (t) => {
  const { home, connect } = workspace(t, 'org/repo')
  const editor = await connect('editor-1', 'implement')
  const otherEditor = await connect('editor-2', 'implement')
  const reviewer = await connect('reviewer-2', 'verify')

  const base1 = 'a'.repeat(40)
  const base2 = 'b'.repeat(40)
  const head1 = '1'.repeat(40)
  const headStale = '2'.repeat(40)
  const headOos = '3'.repeat(40)
  const headRebased = '4'.repeat(40)
  const pullStatePath = join(home, 'pull-edit.json')
  const writePullState = (state: Record<string, unknown>) =>
    writeFileSync(pullStatePath, JSON.stringify(state))

  // #1552 analog: 34 files, 73 commits & 300 files behind main, conflicting.
  const pr1552Files = Array.from({ length: 34 }, (_, i) => ({ filename: `packages/feature/file-${i}.ts` }))
  const manyMainFiles = Array.from({ length: 300 }, (_, i) => ({ filename: `packages/unrelated/main-${i}.ts` }))
  const basePr = (overrides: Record<string, unknown> = {}) => ({
    number: 1552,
    state: 'open',
    draft: false,
    mergeable: false,
    mergeable_state: 'dirty',
    changed_files: 34,
    user: { login: 'org' },
    assignees: [],
    labels: [],
    head: { sha: head1, ref: 'feat/pr-1552', repo: { full_name: 'org/repo' } },
    base: { ref: 'main', sha: base1 },
    ...overrides,
  })

  writePullState({
    mainSha: base1,
    pulls: {
      1552: basePr(),
      1553: basePr({ number: 1553, head: { sha: head1, ref: 'feat/pr-1553', repo: { full_name: 'org/repo' } }, changed_files: 1, mergeable: true, mergeable_state: 'clean' }),
      1617: basePr({ number: 1617, changed_files: 305 }),
      1554: basePr({ number: 1554, head: { sha: head1, ref: 'feat/up-to-date', repo: { full_name: 'org/repo' } }, changed_files: 2, mergeable: true, mergeable_state: 'clean' }),
    },
    pullFiles: {
      1552: pr1552Files,
      1553: [{ filename: 'packages/feature/file-0.ts' }],
      1554: [{ filename: 'packages/feature/file-0.ts' }, { filename: 'packages/feature/file-1.ts' }],
    },
    compares: {
      [`${head1}...${base1}`]: { status: 'ahead', ahead_by: 73, files: manyMainFiles },
    },
  })

  // 1. Fast-forward mode="edit" still refused (300-file limit preserved), directing to mode="replace_from_main".
  await assert.rejects(
    editor('claim_pull', {
      number: 1552,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['packages/feature'],
    }),
    /73 commits behind.*replace_from_main/i,
  )

  // 2. >=300-file PR (#1617) still refused even under mode="replace_from_main" (cap never relaxed).
  await assert.rejects(
    editor('claim_pull', {
      number: 1617,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'replace_from_main',
      author: 'org',
      paths: ['packages/feature'],
    }),
    /300 finish_pull compare limit/i,
  )

  // 3. Under-scoped paths missing PR #1552 files refused at claim time.
  await assert.rejects(
    editor('claim_pull', {
      number: 1552,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'replace_from_main',
      author: 'org',
      paths: ['packages/feature/file-0.ts'],
    }),
    /must cover all existing PR #1552 files.*packages\/feature\/file-1\.ts/i,
  )

  // 4. Up-to-date PR (ahead_by: 0) refused under replace_from_main (must use fast-forward mode="edit").
  writePullState({
    mainSha: base1,
    pulls: { 1554: basePr({ number: 1554, head: { sha: head1, ref: 'feat/up-to-date', repo: { full_name: 'org/repo' } }, changed_files: 2, mergeable: true, mergeable_state: 'clean' }) },
    pullFiles: { 1554: [{ filename: 'packages/feature/file-0.ts' }, { filename: 'packages/feature/file-1.ts' }] },
    compares: { [`${head1}...${base1}`]: { status: 'identical', ahead_by: 0, files: [] } },
  })
  await assert.rejects(
    editor('claim_pull', {
      number: 1554,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'replace_from_main',
      author: 'org',
      paths: ['packages/feature'],
    }),
    /already up to date.*mode="edit"/i,
  )

  // 4b. Pagination fail-closed guards: 300-entry full-3-page cap, short pagination (< changed_files),
  //     malformed previous_filename, and mid-pagination head-push TOCTOU all fail closed!
  writePullState({
    mainSha: base1,
    pulls: { 1555: basePr({ number: 1555, changed_files: 299 }) },
    pullFiles: { 1555: Array.from({ length: 300 }, (_, i) => ({ filename: `packages/feature/f-${i}.ts` })) },
    compares: { [`${head1}...${base1}`]: { status: 'ahead', ahead_by: 73, files: manyMainFiles } },
  })
  await assert.rejects(
    editor('claim_pull', {
      number: 1555,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'replace_from_main',
      author: 'org',
      paths: ['packages/feature'],
    }),
    /300-file limit/i,
  )
  writePullState({
    mainSha: base1,
    pulls: { 1556: basePr({ number: 1556, changed_files: 34 }) },
    pullFiles: { 1556: pr1552Files.slice(0, 10) },
    compares: { [`${head1}...${base1}`]: { status: 'ahead', ahead_by: 73, files: manyMainFiles } },
  })
  await assert.rejects(
    editor('claim_pull', {
      number: 1556,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'replace_from_main',
      author: 'org',
      paths: ['packages/feature'],
    }),
    /Incomplete live PR file list/i,
  )
  writePullState({
    mainSha: base1,
    pulls: { 1557: basePr({ number: 1557, changed_files: 1 }) },
    pullFiles: { 1557: [{ filename: 'packages/feature/file-0.ts', previous_filename: '   ' }] },
    compares: { [`${head1}...${base1}`]: { status: 'ahead', ahead_by: 73, files: manyMainFiles } },
  })
  await assert.rejects(
    editor('claim_pull', {
      number: 1557,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'replace_from_main',
      author: 'org',
      paths: ['packages/feature'],
    }),
    /Unable to verify live PR file list/i,
  )
  writePullState({
    mainSha: base1,
    pulls: { 1558: basePr({ number: 1558, changed_files: 34 }) },
    pullFiles: { 1558: pr1552Files },
    compares: { [`${head1}...${base1}`]: { status: 'ahead', ahead_by: 73, files: manyMainFiles } },
    mutateHeadAfterFiles: '9'.repeat(40),
  })
  await assert.rejects(
    editor('claim_pull', {
      number: 1558,
      head: head1,
      base: base1,
      owner: 'editor-1',
      requestId: randomUUID(),
      mode: 'replace_from_main',
      author: 'org',
      paths: ['packages/feature'],
    }),
    /PR changed during replace_from_main verification/i,
  )

  // 5. Valid replace_from_main claim on #1552 succeeds (and idempotent retry returns same fence),
  //    returns CAS force-with-lease & noNewPullRequest constraints, and locks overlapping paths against competing PR edits.
  writePullState({
    mainSha: base1,
    pulls: {
      1552: basePr(),
      1553: basePr({ number: 1553, head: { sha: head1, ref: 'feat/pr-1553', repo: { full_name: 'org/repo' } }, changed_files: 1, mergeable: true, mergeable_state: 'clean' }),
    },
    pullFiles: { 1552: pr1552Files, 1553: [{ filename: 'packages/feature/file-0.ts' }] },
    compares: { [`${head1}...${base1}`]: { status: 'ahead', ahead_by: 73, files: manyMainFiles } },
  })
  const reqId = randomUUID()
  const claimed = await editor('claim_pull', {
    number: 1552,
    head: head1,
    base: base1,
    owner: 'editor-1',
    requestId: reqId,
    mode: 'replace_from_main',
    author: 'org',
    paths: ['packages/feature'],
  })
  assert.equal(claimed.mode, 'replace_from_main')
  assert.equal(claimed.readOnly, false)
  assert.equal(claimed.constraints.existingBranchOnly, 'feat/pr-1552')
  assert.equal(claimed.constraints.rebaseOntoBase, base1)
  assert.equal(claimed.constraints.forceWithLeaseExpectedHead, head1)
  assert.equal(claimed.constraints.noNewPullRequest, true)
  assert.equal(claimed.constraints.requiresReverificationOnNewHead, true)
  // Idempotent retry with same requestId returns same fence.
  const replayedClaim = await editor('claim_pull', {
    number: 1552,
    head: head1,
    base: base1,
    owner: 'editor-1',
    requestId: reqId,
    mode: 'replace_from_main',
    author: 'org',
    paths: ['packages/feature'],
  })
  assert.equal(replayedClaim.fence, claimed.fence)

  // Overlapping PR edit on #1553 (touches packages/feature/file-0.ts) blocked while #1552 replace_from_main is active!
  await assert.rejects(
    otherEditor('claim_pull', {
      number: 1553,
      head: head1,
      base: base1,
      owner: 'editor-2',
      requestId: randomUUID(),
      mode: 'edit',
      author: 'org',
      paths: ['packages/feature/file-0.ts'],
    }),
    /overlaps active PR #1552/i,
  )

  // 6. Bounded renew_pull works on replace_from_main and rotates fence (old fence immediately rejected).
  const renewed = await editor('renew_pull', {
    number: 1552,
    head: head1,
    base: base1,
    owner: 'editor-1',
    fence: claimed.fence,
    paths: ['packages/feature'],
    progress: { step: 'rebase-replay', completedSteps: 1, totalSteps: 2 },
  })
  assert.notEqual(renewed.fence, claimed.fence)
  assert.equal(renewed.readOnly, false)

  // 7. finish_pull(outcome="updated") rejects non-rebased head (diverged from base1), out-of-scope file, and dirty mergeable.
  writePullState({
    mainSha: base1,
    pulls: { 1552: basePr({ head: { sha: headStale, ref: 'feat/pr-1552', repo: { full_name: 'org/repo' } }, mergeable: true, mergeable_state: 'clean' }) },
    compares: { [`${base1}...${headStale}`]: { status: 'diverged', files: pr1552Files } },
  })
  await assert.rejects(
    editor('finish_pull', {
      number: 1552,
      fence: renewed.fence,
      stopped: true,
      outcome: 'updated',
      newHead: headStale,
      evidence: 'stale rebase',
    }),
    /strictly based on reserved target base/i,
  )

  writePullState({
    mainSha: base1,
    pulls: { 1552: basePr({ head: { sha: headOos, ref: 'feat/pr-1552', repo: { full_name: 'org/repo' } }, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${base1}...${headOos}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: headOos, parents: [{ sha: base1 }] }],
        files: [...pr1552Files, { filename: 'packages/outside/sneaky.ts' }],
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', {
      number: 1552,
      fence: renewed.fence,
      stopped: true,
      outcome: 'updated',
      newHead: headOos,
      evidence: 'oos edit',
    }),
    /outside reserved paths.*packages\/outside\/sneaky\.ts/i,
  )

  // Dirty/conflicting rebased PR and non-ancestor target rewrite fail closed!
  writePullState({
    mainSha: base1,
    pulls: { 1552: basePr({ head: { sha: headRebased, ref: 'feat/pr-1552', repo: { full_name: 'org/repo' } }, mergeable: false, mergeable_state: 'dirty', changed_files: 34 }) },
    compares: {
      [`${base1}...${headRebased}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: headRebased, parents: [{ sha: base1 }] }],
        files: pr1552Files,
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', {
      number: 1552,
      fence: renewed.fence,
      stopped: true,
      outcome: 'updated',
      newHead: headRebased,
      evidence: 'still dirty',
    }),
    /still has merge conflicts/i,
  )
  writePullState({
    mainSha: base2,
    pulls: { 1552: basePr({ head: { sha: headRebased, ref: 'feat/pr-1552', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: base2 }, mergeable: true, mergeable_state: 'clean', changed_files: 34 }) },
    compares: {
      [`${base1}...${headRebased}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: headRebased, parents: [{ sha: base1 }] }],
        files: pr1552Files,
      },
      [`${base1}...${base2}`]: { status: 'diverged', files: [] },
    },
  })
  await assert.rejects(
    editor('finish_pull', {
      number: 1552,
      fence: renewed.fence,
      stopped: true,
      outcome: 'updated',
      newHead: headRebased,
      evidence: 'main rewritten',
    }),
    /no longer an ancestor/i,
  )

  // 8. Clean rebase onto base1 (even after main advances to base2) verifies base1->headRebased (<300 files, in-scope),
  //    preserves PR #1552, is idempotent on retry, and blocks editor-1 from self-inspecting headRebased while allowing reviewer-2!
  writePullState({
    mainSha: base2,
    pulls: {
      1552: basePr({
        head: { sha: headRebased, ref: 'feat/pr-1552', repo: { full_name: 'org/repo' } },
        base: { ref: 'main', sha: base2 },
        mergeable: true,
        mergeable_state: 'clean',
        changed_files: 34,
      }),
    },
    compares: {
      [`${base1}...${headRebased}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: headRebased, parents: [{ sha: base1 }] }],
        files: pr1552Files,
      },
      [`${base1}...${base2}`]: { status: 'ahead', files: [{ filename: 'docs/other.md' }] },
    },
  })
  const updated = await editor('finish_pull', {
    number: 1552,
    fence: renewed.fence,
    stopped: true,
    outcome: 'updated',
    newHead: headRebased,
    evidence: 'rebased 34 files onto base1 and verified tests',
  })
  assert.equal(updated.outcome, 'updated')
  assert.equal(updated.newHead, headRebased)
  assert.equal(updated.rebasedFromBase, base1)
  assert.equal(updated.baseMoved, true)
  assert.equal(updated.currentBase, base2)
  assert.equal(updated.editedFiles.length, 34)
  assert.equal(updated.requiresFreshCi, true)
  assert.equal(updated.requiresIndependentReview, true)
  assert.equal(updated.selfReviewBlockedFor, 'editor-1')
  const replayedUpdate = await editor('finish_pull', {
    number: 1552,
    fence: renewed.fence,
    stopped: true,
    outcome: 'updated',
    newHead: headRebased,
    evidence: 'rebased 34 files onto base1 and verified tests',
  })
  assert.equal(replayedUpdate.rebasedFromBase, base1)
  assert.equal(replayedUpdate.newHead, headRebased)

  // Editor cannot self-inspect updated headRebased; independent reviewer-2 can!
  await assert.rejects(
    editor('claim_pull', {
      number: 1552,
      head: headRebased,
      base: base2,
      owner: 'editor-1',
      requestId: randomUUID(),
    }),
    /Editor cannot self-inspect/i,
  )
  const indInspect = await reviewer('claim_pull', {
    number: 1552,
    head: headRebased,
    base: base2,
    owner: 'reviewer-2',
    requestId: randomUUID(),
  })
  assert.equal(indInspect.outcome, 'active')
  assert.equal(indInspect.owner, 'reviewer-2')
})

test('stale-base diverged PR (#1360 analog): isolates false overlap, enforces linear single-parent replace_from_main recovery, preserves new main changes, and fails closed on ambiguity/TOCTOU', async (t) => {
  const { openPullLinks, openPulls, gate: checkGate } = await import('../delivery.ts')
  const { pullLinks } = await import('../queue.ts')

  const staleBase = '49bbe3a097aca880807ba3481c6b4db3a394b932'
  const mergeBase = '2c95e1f38a0e9773f821c9a4a0730efccd581a59'
  const liveMain = 'b1a0a22811111111111111111111111111111111'
  const headMerged = 'e9deb8e753a2a48f6b8006a0a05c77cf2eaa9153'
  const headLinear = 'f1234567890abcdef1234567890abcdef1234567'
  const headMergeAttempt = 'd1234567890abcdef1234567890abcdef1234567'
  const headClobber = 'c1234567890abcdef1234567890abcdef1234567'

  const real21Files = Array.from({ length: 21 }, (_, i) => ({ filename: `packages/feature/real-${i}.ts` }))
  const real21Paths = real21Files.map((f) => f.filename)
  const unrelatedAndroidFile = 'tests/e2e/parity5/android-host.ts'
  const newMainFile = 'packages/core/new-main-fix.ts'

  // Part A: openPullLinks + openPulls + gate — stale base 1659 files -> resolves exact 21 files,
  // unblocks unrelated #1688 (android-host.ts), STILL blocks real overlap (packages/feature/real-5.ts),
  // and fails closed on merge_base===prBaseSha / >=300 real files / GraphQL TOCTOU!
  {
    const makeGet = (overrides?: Record<string, unknown>) => async (path: string) => {
      if (path === 'repos/org/repo') return { default_branch: 'main' }
      if (path === 'repos/org/repo/branches/main') return { commit: { sha: liveMain } }
      if (path.includes('/check-runs?')) return { total_count: 1, check_runs: [{ name: 'CI', conclusion: 'success', html_url: 'https://ci/1', id: 1 }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/reviews?')) return []
      if (path === 'repos/org/repo/pulls/1360') {
        return {
          number: 1360,
          state: 'open',
          draft: false,
          merged: false,
          user: { login: 'org' },
          head: { sha: headMerged, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } },
          base: { ref: 'main', sha: staleBase },
          changed_files: 1659,
          mergeable: true,
          mergeable_state: 'blocked',
          labels: [],
          ...(overrides?.pr1360 as Record<string, unknown> | undefined),
        }
      }
      if (path === `repos/org/repo/compare/${liveMain}...${headMerged}`) {
        return (
          overrides?.compareMainHead ?? {
            status: 'diverged',
            ahead_by: 60,
            behind_by: 1,
            merge_base_commit: { sha: mergeBase },
            files: real21Files,
          }
        )
      }
      if (path === `repos/org/repo/compare/${mergeBase}...${liveMain}`) {
        return (
          overrides?.compareMbMain ?? {
            status: 'ahead',
            ahead_by: 1,
            files: [{ filename: newMainFile }, { filename: 'packages/feature/real-0.ts' }],
          }
        )
      }
      throw Error('Unexpected GET ' + path)
    }

    let toctouShiftHead: string | null = null
    const makeGql = () => async (fields: string) => {
      if (fields.includes('pullRequest(number:1360)')) {
        return {
          pullRequest: {
            state: 'OPEN',
            headRefOid: toctouShiftHead ?? headMerged,
            baseRefOid: staleBase,
            baseRefName: 'main',
            baseRef: { target: { oid: liveMain } },
          },
        }
      }
      return {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 1360,
              title: 'feat: 21-file PR with stale base',
              url: 'https://github.com/org/repo/pull/1360',
              author: { login: 'org' },
              isDraft: false,
              headRefOid: headMerged,
              baseRefOid: staleBase,
              baseRefName: 'main',
              headRefName: 'feat/pr-1360',
              isCrossRepository: false,
              labels: { nodes: [] },
              reviewDecision: 'REVIEW_REQUIRED',
              baseRef: { target: { oid: liveMain } },
              mergeable: 'MERGEABLE',
              additions: 12000,
              deletions: 8000,
              updatedAt: '2026-12-31T00:00:00Z',
              changedFiles: 1659,
              files: {
                nodes: [{ path: unrelatedAndroidFile }, ...real21Paths.map((path) => ({ path }))],
                pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
              },
              closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
              commits: { nodes: [{ commit: { oid: headMerged, committedDate: '2026-12-31T00:00:00Z', statusCheckRollup: { state: 'SUCCESS', contexts: { pageInfo: { hasPreviousPage: false }, nodes: [] } } } }] },
            },
          ],
        },
      }
    }

    const links = await openPullLinks(makeGet(), 'org/repo', makeGql(), { defaultBranch: 'main' })
    assert.equal(links.truncated, false)
    assert.equal(links.rows.length, 1)
    assert.equal(links.rows[0].files.length, 21)
    assert.equal(links.rows[0].files.includes(unrelatedAndroidFile), false, 'stale main file excluded from overlap')
    assert.equal(links.rows[0].files.includes('packages/feature/real-5.ts'), true, 'real PR file preserved in overlap')

    const issue1688 = { number: 1688, scope: { paths: [unrelatedAndroidFile], devices: [], dependsOn: [] } } as never
    const issueOverlap = { number: 1699, scope: { paths: ['packages/feature/real-5.ts'], devices: [], dependsOn: [] } } as never
    const map = pullLinks(links.rows, [issue1688, issueOverlap])
    assert.equal(map.has(1688), false, 'unrelated #1688 is NOT falsely overlapped by stale-base #1360')
    assert.deepEqual(map.get(1699)?.possible, [1360], 'real overlap #1699 IS still blocked by #1360')

    const open = await openPulls(makeGet(), 'org/repo', makeGql(), { defaultBranch: 'main' })
    assert.equal(open.truncated, false)
    assert.equal(open.rows[0].changedFiles, 21)
    assert.equal(open.rows[0].staleBaseDiff?.reportedChangedFiles, 1659)
    assert.equal(open.rows[0].staleBaseDiff?.actualChangedFiles, 21)
    assert.equal(open.rows[0].staleBaseDiff?.status, 'diverged')
    assert.deepEqual(open.rows[0].staleBaseDiff?.mainChangedOverlappingFiles, ['packages/feature/real-0.ts'])

    // Gate exposes replaceFromMainEligible=true for clean diverged stale-base, and false when MB..M >= 300 or mergeable unknown.
    const gateOk = await checkGate(makeGet(), 'org/repo', 1360, undefined, { canEditPull: true })
    assert.equal(gateOk.editFeasibility?.editPath, 'replacement_from_main')
    assert.equal(gateOk.editFeasibility?.editEligible, false)
    assert.equal(gateOk.editFeasibility?.replaceFromMainEligible, true)
    assert.equal(gateOk.editFeasibility?.staleBaseDiff?.actualChangedFiles, 21)

    const gateGiantMainDiff = await checkGate(
      makeGet({
        compareMbMain: {
          status: 'ahead',
          ahead_by: 50,
          files: Array.from({ length: 300 }, (_, i) => ({ filename: `packages/other/m-${i}.ts` })),
        },
      }),
      'org/repo',
      1360,
      undefined,
      { canEditPull: true },
    )
    assert.equal(gateGiantMainDiff.editFeasibility?.replaceFromMainEligible, false, 'ambiguous >=300 MB..M diff fails closed')

    const gateUnknownMergeable = await checkGate(
      makeGet({ pr1360: { mergeable: null, mergeable_state: 'unknown' } }),
      'org/repo',
      1360,
      undefined,
      { canEditPull: true },
    )
    assert.equal(gateUnknownMergeable.editFeasibility?.replaceFromMainEligible, false, 'unknown mergeability fails closed')

    // GraphQL TOCTOU mutation after compare fails closed!
    toctouShiftHead = '9'.repeat(40)
    await assert.rejects(
      openPullLinks(makeGet(), 'org/repo', makeGql(), { defaultBranch: 'main' }),
      /Pull request changed\. Refresh before assigning work\./,
    )
    toctouShiftHead = null

    // When merge_base === prBaseSha (real 1659-file PR, NO stale-base inflation), fails closed (falls back to full files/truncated)!
    const nonStaleLinks = await openPullLinks(
      makeGet({
        compareMainHead: {
          status: 'diverged',
          ahead_by: 60,
          behind_by: 1,
          merge_base_commit: { sha: staleBase },
          files: real21Files,
        },
      }),
      'org/repo',
      async (fields: string) => {
        if (fields.includes('pullRequest(number:1360)')) {
          return {
            pullRequest: {
              headRefOid: headMerged,
              baseRefOid: staleBase,
              files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: 'cursor-end' } },
            },
          }
        }
        return makeGql()(fields)
      },
      { defaultBranch: 'main' },
    )
    assert.equal(nonStaleLinks.truncated, true, 'merge_base === prBaseSha refuses stale-base shortcut and fails closed')
  }

  // Part B: Full MCP claim_pull(mode="replace_from_main") + finish_pull(outcome="updated") lifecycle for diverged stale-base #1360!
  const { home, connect } = workspace(t, 'org/repo')
  const editor = await connect('editor-1', 'implement')
  const otherEditor = await connect('editor-2', 'implement')
  const reviewer = await connect('reviewer-2', 'verify')
  const pullStatePath = join(home, 'pull-edit.json')
  const writePullState = (state: Record<string, unknown>) => writeFileSync(pullStatePath, JSON.stringify(state))
  const makePr1360 = (overrides?: Record<string, unknown>) => ({
    number: 1360,
    state: 'open',
    draft: false,
    user: { login: 'org' },
    assignees: [],
    labels: [],
    head: { sha: headMerged, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } },
    base: { ref: 'main', sha: staleBase },
    mergeable: true,
    mergeable_state: 'blocked',
    changed_files: 1659,
    ...overrides,
  })

  // 1. Fail closed when mergeability is unknown on diverged stale-base PR.
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makePr1360({ mergeable: null, mergeable_state: 'unknown' }) },
    compares: {
      [`${liveMain}...${headMerged}`]: { status: 'diverged', ahead_by: 60, behind_by: 1, merge_base_commit: { sha: mergeBase }, files: real21Files },
      [`${mergeBase}...${liveMain}`]: { status: 'ahead', ahead_by: 1, files: [{ filename: newMainFile }] },
    },
  })
  await assert.rejects(
    editor('claim_pull', { number: 1360, head: headMerged, base: liveMain, owner: 'editor-1', requestId: randomUUID(), mode: 'replace_from_main', author: 'org', paths: real21Paths }),
    /mergeability is still computing/i,
  )

  // 2. Fail closed when MB..M has >= 300 files (ambiguous diverged recovery).
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makePr1360() },
    compares: {
      [`${liveMain}...${headMerged}`]: { status: 'diverged', ahead_by: 60, behind_by: 50, merge_base_commit: { sha: mergeBase }, files: real21Files },
      [`${mergeBase}...${liveMain}`]: { status: 'ahead', ahead_by: 50, files: Array.from({ length: 300 }, (_, i) => ({ filename: `packages/other/m-${i}.ts` })) },
    },
  })
  await assert.rejects(
    editor('claim_pull', { number: 1360, head: headMerged, base: liveMain, owner: 'editor-1', requestId: randomUUID(), mode: 'replace_from_main', author: 'org', paths: real21Paths }),
    /diverged_main_diff_unverifiable_or_above_limit/i,
  )

  // 3. Fail closed when main advances (TOCTOU) during stale-base compare verification!
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makePr1360() },
    compares: {
      [`${liveMain}...${headMerged}`]: { status: 'diverged', ahead_by: 60, behind_by: 1, merge_base_commit: { sha: mergeBase }, files: real21Files },
      [`${mergeBase}...${liveMain}`]: { status: 'ahead', ahead_by: 1, files: [{ filename: newMainFile }] },
    },
    mutateMainAfterCompare: { range: `${mergeBase}...${liveMain}`, newMainSha: '8'.repeat(40) },
  })
  await assert.rejects(
    editor('claim_pull', { number: 1360, head: headMerged, base: liveMain, owner: 'editor-1', requestId: randomUUID(), mode: 'replace_from_main', author: 'org', paths: real21Paths }),
    /PR or target branch changed during stale-base replace_from_main verification/i,
  )

  // 4. Fail closed when reserved paths miss even 1 of the actual 21 files.
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makePr1360() },
    compares: {
      [`${liveMain}...${headMerged}`]: { status: 'diverged', ahead_by: 60, behind_by: 1, merge_base_commit: { sha: mergeBase }, files: real21Files },
      [`${mergeBase}...${liveMain}`]: { status: 'ahead', ahead_by: 1, files: [{ filename: newMainFile }, { filename: 'packages/feature/real-0.ts' }] },
    },
  })
  await assert.rejects(
    editor('claim_pull', { number: 1360, head: headMerged, base: liveMain, owner: 'editor-1', requestId: randomUUID(), mode: 'replace_from_main', author: 'org', paths: real21Paths.slice(0, 20) }),
    /must cover all existing PR #1360 files.*real-20\.ts/i,
  )

  // 5. Valid diverged stale-base claim succeeds with all 21 paths, returns linearHistoryOnly + staleBaseRecovery,
  //    and blocks a second competing reservation (single reservation + write lock)!
  const claimed = await editor('claim_pull', {
    number: 1360,
    head: headMerged,
    base: liveMain,
    owner: 'editor-1',
    requestId: randomUUID(),
    mode: 'replace_from_main',
    author: 'org',
    paths: real21Paths,
  })
  assert.equal(claimed.mode, 'replace_from_main')
  assert.equal(claimed.constraints.linearHistoryOnly, true)
  assert.equal(claimed.constraints.noMergeCommits, true)
  assert.equal(claimed.constraints.staleBaseRecovery.actualChangedFiles, 21)
  assert.deepEqual(claimed.constraints.staleBaseRecovery.mainChangedOverlappingFiles, ['packages/feature/real-0.ts'])
  await assert.rejects(
    otherEditor('claim_pull', { number: 1360, head: headMerged, base: liveMain, owner: 'editor-2', requestId: randomUUID(), mode: 'replace_from_main', author: 'org', paths: real21Paths }),
    /PR reservation active/i,
  )

  // 6. finish_pull REJECTS a merge commit (2 parents — reproducing #1360 e9deb8e7 merge-FF mistake)!
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makePr1360({ head: { sha: headMergeAttempt, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: liveMain }, changed_files: 21, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${liveMain}...${headMergeAttempt}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: headMergeAttempt, parents: [{ sha: liveMain }, { sha: headMerged }] }],
        files: real21Files,
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', { number: 1360, fence: claimed.fence, stopped: true, outcome: 'updated', newHead: headMergeAttempt, evidence: 'merge commit' }),
    /strictly linear single-parent commits \(no merge commits\)/i,
  )

  // 7. finish_pull REJECTS clobbering new main file outside reserved paths!
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makePr1360({ head: { sha: headClobber, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: liveMain }, changed_files: 22, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${liveMain}...${headClobber}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: headClobber, parents: [{ sha: liveMain }] }],
        files: [...real21Files, { filename: newMainFile }],
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', { number: 1360, fence: claimed.fence, stopped: true, outcome: 'updated', newHead: headClobber, evidence: 'clobbered new main' }),
    /outside reserved paths.*packages\/core\/new-main-fix\.ts/i,
  )

  // 8. finish_pull REJECTS when GitHub still reports stale base.sha with 1659 changed_files (300-file limit never relaxed)!
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makePr1360({ head: { sha: headLinear, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: staleBase }, changed_files: 1659, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${liveMain}...${headLinear}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: headLinear, parents: [{ sha: liveMain }] }],
        files: real21Files,
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', { number: 1360, fence: claimed.fence, stopped: true, outcome: 'updated', newHead: headLinear, evidence: 'waiting for gh refresh' }),
    /still reports stale base\.sha.*1659 changed files/i,
  )

  // 9. Clean linear single-parent commit rooted at liveMain touching ONLY the 21 reserved files succeeds once GitHub shows 21 files,
  //    preserving new main changes, blocking self-review, and allowing independent reviewer-2!
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makePr1360({ head: { sha: headLinear, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: liveMain }, changed_files: 21, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${liveMain}...${headLinear}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: headLinear, parents: [{ sha: liveMain }] }],
        files: real21Files,
      },
    },
  })
  const finished = await editor('finish_pull', {
    number: 1360,
    fence: claimed.fence,
    stopped: true,
    outcome: 'updated',
    newHead: headLinear,
    evidence: 'rebased linearly onto b1a0a228 preserving new main changes',
  })
  assert.equal(finished.outcome, 'updated')
  assert.equal(finished.newHead, headLinear)
  assert.equal(finished.editedFiles.length, 21)
  assert.equal(finished.requiresFreshCi, true)
  assert.equal(finished.requiresIndependentReview, true)
  assert.equal(finished.selfReviewBlockedFor, 'editor-1')

  await assert.rejects(
    editor('claim_pull', { number: 1360, head: headLinear, base: liveMain, owner: 'editor-1', requestId: randomUUID() }),
    /Editor cannot self-inspect/i,
  )
  const indReview = await reviewer('claim_pull', { number: 1360, head: headLinear, base: liveMain, owner: 'reviewer-2', requestId: randomUUID() })
  assert.equal(indReview.outcome, 'active')
})

test('stale-base boundary & #1359 squash-conflict recovery: 300-file boundary, renames, non-default target, ahead/diverged checks, MB..M>=300 parity, GraphQL state TOCTOU, multi-commit linear chain, and 21->15 conflict resolution', async (t) => {
  const { openPullLinks, openPulls, gate: checkGate, resolveStaleBaseCompare, assessPullEditPath } = await import('../delivery.ts')
  const { pullLinks } = await import('../queue.ts')

  const staleBase = '49bbe3a097aca880807ba3481c6b4db3a394b932'
  const mergeBase = '2c95e1f38a0e9773f821c9a4a0730efccd581a59'
  const liveMain = '2295787b11111111111111111111111111111111'
  const liveMain2 = '3395787b22222222222222222222222222222222'
  const headOld = 'e9deb8e753a2a48f6b8006a0a05c77cf2eaa9153'

  // 1. Exact 300-file truncation boundary, rename previous_filename, malformed previous_filename, non-default branch,
  //    ahead behind_by=0 vs ahead behind_by>0, diverged mainCmp.status!=='ahead', and malformed mainCmp entry.
  {
    const runResolve = (cmp: unknown, mainCmp?: unknown, overrides?: Record<string, unknown>) =>
      resolveStaleBaseCompare(
        async (path: string) => {
          if (path.includes(`${liveMain}...${headOld}`)) return cmp
          if (path.includes(`${mergeBase}...${liveMain}`)) return mainCmp
          throw Error('Unexpected ' + path)
        },
        'repos/org/repo',
        {
          prNumber: 1360,
          headSha: headOld,
          prBaseSha: staleBase,
          targetSha: liveMain,
          targetRef: 'main',
          defaultBranch: 'main',
          reportedChangedFiles: 1659,
          requireDivergedMainCheck: true,
          ...overrides,
        },
      )

    // 300 files exact truncation boundary -> fail closed
    const r300 = await runResolve({
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
      merge_base_commit: { sha: liveMain },
      files: Array.from({ length: 300 }, (_, i) => ({ filename: `a/f-${i}.ts` })),
    })
    assert.equal(r300.applied, false)

    // Non-default target branch -> fail closed
    const rStacked = await runResolve(
      { status: 'ahead', ahead_by: 1, behind_by: 0, merge_base_commit: { sha: liveMain }, files: [{ filename: 'a.ts' }] },
      undefined,
      { targetRef: 'feat/parent-stack' },
    )
    assert.equal(rStacked.applied, false)

    // ahead with behind_by === 0 -> applied & mainSinceMergeBaseVerified=true
    const rAheadOk = await runResolve({
      status: 'ahead',
      ahead_by: 2,
      behind_by: 0,
      merge_base_commit: { sha: liveMain },
      files: [{ filename: 'pkg/new-name.ts', previous_filename: 'pkg/old-name.ts' }],
    })
    assert.equal(rAheadOk.applied, true)
    if (rAheadOk.applied) {
      assert.deepEqual(rAheadOk.files.sort(), ['pkg/new-name.ts', 'pkg/old-name.ts'])
      assert.equal(rAheadOk.diff.mainSinceMergeBaseVerified, true)
    }

    // ahead with inconsistent behind_by > 0 -> fail closed (B2)
    const rAheadBadBehind = await runResolve({
      status: 'ahead',
      ahead_by: 2,
      behind_by: 1,
      merge_base_commit: { sha: liveMain },
      files: [{ filename: 'pkg/a.ts' }],
    })
    assert.equal(rAheadBadBehind.applied, false)

    // Malformed blank previous_filename -> fail closed
    const rBadRename = await runResolve({
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
      merge_base_commit: { sha: liveMain },
      files: [{ filename: 'pkg/a.ts', previous_filename: '   ' }],
    })
    assert.equal(rBadRename.applied, false)

    // Diverged with mainCmp.status !== 'ahead' -> fail closed
    const rBadMainStatus = await runResolve(
      { status: 'diverged', ahead_by: 1, behind_by: 1, merge_base_commit: { sha: mergeBase }, files: [{ filename: 'pkg/a.ts' }] },
      { status: 'diverged', files: [{ filename: 'pkg/b.ts' }] },
    )
    assert.equal(rBadMainStatus.applied, false)

    // Diverged with malformed mainCmp entry -> fail closed when requireDivergedMainCheck=true
    const rBadMainEntry = await runResolve(
      { status: 'diverged', ahead_by: 1, behind_by: 1, merge_base_commit: { sha: mergeBase }, files: [{ filename: 'pkg/a.ts' }] },
      { status: 'ahead', files: [{ filename: '   ' }] },
    )
    assert.equal(rBadMainEntry.applied, false)

    // assessPullEditPath fails closed when mergeable is undefined (B3)
    const undefMergeable = assessPullEditPath(
      { number: 1360, source: 'feat/pr-1360', author: 'org', target: 'main', base: liveMain, labels: [], changedFiles: 15 },
      'main',
      {} as never,
      { canEditPull: true, targetDivergenceCommits: 10, targetDivergenceFiles: 300 },
    )
    assert.equal(undefMergeable.replaceFromMainEligible, false, 'undefined mergeable fails closed')
  }

  // 2. openPullLinks vs openPulls parity when MB..M >= 300 (B4) + rename overlap on BOTH old/new path + GraphQL state TOCTOU (B1)!
  {
    const renameFiles = [{ filename: 'pkg/new-name.ts', previous_filename: 'pkg/old-name.ts' }]
    const giantMain = { status: 'ahead', ahead_by: 80, files: Array.from({ length: 300 }, (_, i) => ({ filename: `m/f-${i}.ts` })) }
    const makeGet = () => async (path: string) => {
      if (path === 'repos/org/repo') return { default_branch: 'main' }
      if (path === 'repos/org/repo/branches/main') return { commit: { sha: liveMain } }
      if (path.includes('/check-runs?')) return { total_count: 1, check_runs: [{ name: 'CI', conclusion: 'success', html_url: 'https://ci/1', id: 1 }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/reviews?')) return []
      if (path === 'repos/org/repo/pulls/1360') {
        return {
          number: 1360, state: 'open', draft: false, merged: false, user: { login: 'org' },
          head: { sha: headOld, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } },
          base: { ref: 'main', sha: staleBase }, changed_files: 1659, mergeable: false, mergeable_state: 'dirty', labels: [],
        }
      }
      if (path === `repos/org/repo/compare/${liveMain}...${headOld}`) {
        return { status: 'diverged', ahead_by: 5, behind_by: 80, merge_base_commit: { sha: mergeBase }, files: renameFiles }
      }
      if (path === `repos/org/repo/compare/${mergeBase}...${liveMain}`) return giantMain
      throw Error('Unexpected ' + path)
    }
    const makeGql = (verifyState?: unknown, verifyTip?: string) => async (fields: string) => {
      if (fields.includes('pullRequest(number:1360)')) {
        return {
          pullRequest: {
            ...(verifyState !== undefined ? { state: verifyState } : {}),
            headRefOid: headOld,
            baseRefOid: staleBase,
            baseRefName: 'main',
            baseRef: { target: { oid: verifyTip ?? liveMain } },
          },
        }
      }
      return {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 1360, title: 'feat: rename', url: 'https://github.com/org/repo/pull/1360', author: { login: 'org' },
              isDraft: false, headRefOid: headOld, baseRefOid: staleBase, baseRefName: 'main', headRefName: 'feat/pr-1360',
              isCrossRepository: false, labels: { nodes: [] }, reviewDecision: 'REVIEW_REQUIRED',
              baseRef: { target: { oid: liveMain } }, mergeable: 'CONFLICTING', additions: 5000, deletions: 2000,
              updatedAt: '2026-12-31T00:00:00Z', changedFiles: 1659,
              files: { nodes: [{ path: 'tests/unrelated.ts' }], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
              closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
              commits: { nodes: [{ commit: { oid: headOld, committedDate: '2026-12-31T00:00:00Z', statusCheckRollup: { state: 'SUCCESS', contexts: { pageInfo: { hasPreviousPage: false }, nodes: [] } } } }] },
            },
          ],
        },
      }
    }

    const links = await openPullLinks(makeGet(), 'org/repo', makeGql('OPEN'), { defaultBranch: 'main' })
    const open = await openPulls(makeGet(), 'org/repo', makeGql('OPEN'), { defaultBranch: 'main' })
    assert.deepEqual(links.rows[0].files.sort(), ['pkg/new-name.ts', 'pkg/old-name.ts'])
    assert.deepEqual(open.rows[0].files?.sort(), ['pkg/new-name.ts', 'pkg/old-name.ts'], 'openPulls and openPullLinks agree on files when MB..M>=300')
    assert.equal(open.rows[0].staleBaseDiff?.mainSinceMergeBaseVerified, false)
    const map = pullLinks(links.rows, [
      { number: 1, scope: { paths: ['tests/unrelated.ts'], devices: [], dependsOn: [] } } as never,
      { number: 2, scope: { paths: ['pkg/old-name.ts'], devices: [], dependsOn: [] } } as never,
      { number: 3, scope: { paths: ['pkg/new-name.ts'], devices: [], dependsOn: [] } } as never,
    ])
    assert.equal(map.has(1), false)
    assert.deepEqual(map.get(2)?.possible, [1360], 'rename old path blocks overlap')
    assert.deepEqual(map.get(3)?.possible, [1360], 'rename new path blocks overlap')

    // gate() reports accurate staleBaseDiff (actual=1) while keeping replaceFromMainEligible=false when MB..M>=300!
    const g = await checkGate(makeGet(), 'org/repo', 1360, undefined, { canEditPull: true })
    assert.equal(g.editFeasibility?.staleBaseDiff?.actualChangedFiles, 1)
    assert.equal(g.editFeasibility?.staleBaseDiff?.mainSinceMergeBaseVerified, false)
    assert.equal(g.editFeasibility?.replaceFromMainEligible, false)

    // GraphQL TOCTOU rejects missing state (undefined), CLOSED, MERGED, and shifted baseRef.target.oid!
    for (const [st, tipOverride] of [
      [undefined, undefined],
      ['CLOSED', undefined],
      ['MERGED', undefined],
      ['OPEN', liveMain2],
    ] as const) {
      await assert.rejects(
        openPullLinks(makeGet(), 'org/repo', makeGql(st, tipOverride), { defaultBranch: 'main' }),
        /Pull request changed\. Refresh before assigning work\./,
      )
    }
  }

  // 3. Exact #1359 squash-conflict scenario (2295787b...e9deb8e7: mergeable=false, 2 conflicts in 6 #1359 files + 15 remaining #1360 files,
  //    2 unrelated Markdown files on main), plus multi-commit linear chain, truncated >250 commits, wrong first parent, unknown finish mergeable,
  //    and main advance during refresh!
  const { home, connect } = workspace(t, 'org/repo')
  const editor = await connect('editor-1', 'implement')
  const pullStatePath = join(home, 'pull-edit.json')
  const writePullState = (state: Record<string, unknown>) => writeFileSync(pullStatePath, JSON.stringify(state))

  const pr1359OverlapFiles = [
    'native/ios/Tests/HiddenBarBackSwipeTests.swift',
    'native/ios/Sources/BakeScreenStack.swift',
    'native/ios/Sources/NavA.swift',
    'native/ios/Sources/NavB.swift',
    'native/ios/Sources/NavC.swift',
    'native/ios/Sources/NavD.swift',
  ]
  const remaining15Files = Array.from({ length: 15 }, (_, i) => `native/ios/Sources/Screen1360_${i}.swift`)
  const all21Paths = [...pr1359OverlapFiles, ...remaining15Files]
  const all21FileObjs = all21Paths.map((filename) => ({ filename }))
  const mainSqFiles = [...pr1359OverlapFiles, 'docs/changelog-a.md', 'docs/changelog-b.md'].map((filename) => ({ filename }))

  const makeConflictPr = (overrides?: Record<string, unknown>) => ({
    number: 1360,
    state: 'open',
    draft: false,
    user: { login: 'org' },
    assignees: [],
    labels: [],
    head: { sha: headOld, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } },
    base: { ref: 'main', sha: staleBase },
    mergeable: false,
    mergeable_state: 'dirty',
    changed_files: 1659,
    ...overrides,
  })

  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makeConflictPr() },
    compares: {
      [`${liveMain}...${headOld}`]: { status: 'diverged', ahead_by: 60, behind_by: 1, merge_base_commit: { sha: mergeBase }, files: all21FileObjs },
      [`${mergeBase}...${liveMain}`]: { status: 'ahead', ahead_by: 1, files: mainSqFiles },
    },
  })

  // Fast-forward mode="edit" is strictly refused on conflicting stale-base PR!
  await assert.rejects(
    editor('claim_pull', { number: 1360, head: headOld, base: liveMain, owner: 'editor-1', requestId: randomUUID(), mode: 'edit', author: 'org', paths: all21Paths }),
    /300 finish_pull compare limit/i,
  )

  // Reserving replace_from_main with all 21 paths succeeds and surfaces the 6 overlapping #1359 files on main!
  const claimed = await editor('claim_pull', {
    number: 1360,
    head: headOld,
    base: liveMain,
    owner: 'editor-1',
    requestId: randomUUID(),
    mode: 'replace_from_main',
    author: 'org',
    paths: all21Paths,
  })
  assert.deepEqual(
    claimed.constraints.staleBaseRecovery.mainChangedOverlappingFiles,
    [...pr1359OverlapFiles].sort(),
  )

  const c1 = 'a1'.repeat(20)
  const c2 = 'a2'.repeat(20)
  const c3 = 'a3'.repeat(20)

  // Unresolved conflict (mergeable=false) still fails closed on finish_pull!
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makeConflictPr({ head: { sha: c3, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: liveMain }, changed_files: 15, mergeable: false, mergeable_state: 'dirty' }) },
    compares: {
      [`${liveMain}...${c3}`]: {
        status: 'ahead',
        ahead_by: 3,
        commits: [
          { sha: c1, parents: [{ sha: liveMain }] },
          { sha: c2, parents: [{ sha: c1 }] },
          { sha: c3, parents: [{ sha: c2 }] },
        ],
        files: remaining15Files.map((filename) => ({ filename })),
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', { number: 1360, fence: claimed.fence, stopped: true, outcome: 'updated', newHead: c3, evidence: 'still conflicting' }),
    /still has merge conflicts/i,
  )

  // Unknown/undefined mergeability on finish_pull fails closed (B3)!
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makeConflictPr({ head: { sha: c3, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: liveMain }, changed_files: 15, mergeable: undefined, mergeable_state: 'unknown' }) },
    compares: {
      [`${liveMain}...${c3}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: c3, parents: [{ sha: liveMain }] }],
        files: remaining15Files.map((filename) => ({ filename })),
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', { number: 1360, fence: claimed.fence, stopped: true, outcome: 'updated', newHead: c3, evidence: 'unknown mergeable' }),
    /mergeability is still computing/i,
  )

  // Truncated >250 commits (ahead_by > commits.length) and wrong first parent both fail closed!
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makeConflictPr({ head: { sha: c3, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: liveMain }, changed_files: 15, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${liveMain}...${c3}`]: {
        status: 'ahead',
        ahead_by: 260,
        commits: [{ sha: c3, parents: [{ sha: liveMain }] }],
        files: remaining15Files.map((filename) => ({ filename })),
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', { number: 1360, fence: claimed.fence, stopped: true, outcome: 'updated', newHead: c3, evidence: 'truncated commits' }),
    /complete linear commit history.*1\/260/i,
  )
  writePullState({
    mainSha: liveMain,
    pulls: { 1360: makeConflictPr({ head: { sha: c3, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: liveMain }, changed_files: 15, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${liveMain}...${c3}`]: {
        status: 'ahead',
        ahead_by: 1,
        commits: [{ sha: c3, parents: [{ sha: mergeBase }] }],
        files: remaining15Files.map((filename) => ({ filename })),
      },
    },
  })
  await assert.rejects(
    editor('finish_pull', { number: 1360, fence: claimed.fence, stopped: true, outcome: 'updated', newHead: c3, evidence: 'wrong first parent' }),
    /descend linearly from reserved target base/i,
  )

  // Clean 3-commit linear replay of remaining 15 files (preserving #1359's landed files & 2 unrelated Markdown files)
  // even after main advances to liveMain2: still fails while GitHub changed_files is stale 1659, then succeeds at 15!
  writePullState({
    mainSha: liveMain2,
    pulls: { 1360: makeConflictPr({ head: { sha: c3, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: staleBase }, changed_files: 1659, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${liveMain}...${c3}`]: {
        status: 'ahead',
        ahead_by: 3,
        commits: [
          { sha: c1, parents: [{ sha: liveMain }] },
          { sha: c2, parents: [{ sha: c1 }] },
          { sha: c3, parents: [{ sha: c2 }] },
        ],
        files: remaining15Files.map((filename) => ({ filename })),
      },
      [`${liveMain}...${liveMain2}`]: { status: 'ahead', ahead_by: 1, files: [{ filename: 'docs/another.md' }] },
    },
  })
  await assert.rejects(
    editor('finish_pull', { number: 1360, fence: claimed.fence, stopped: true, outcome: 'updated', newHead: c3, evidence: 'gh not refreshed yet' }),
    /still reports stale base\.sha.*1659 changed files/i,
  )

  writePullState({
    mainSha: liveMain2,
    pulls: { 1360: makeConflictPr({ head: { sha: c3, ref: 'feat/pr-1360', repo: { full_name: 'org/repo' } }, base: { ref: 'main', sha: liveMain2 }, changed_files: 15, mergeable: true, mergeable_state: 'clean' }) },
    compares: {
      [`${liveMain}...${c3}`]: {
        status: 'ahead',
        ahead_by: 3,
        commits: [
          { sha: c1, parents: [{ sha: liveMain }] },
          { sha: c2, parents: [{ sha: c1 }] },
          { sha: c3, parents: [{ sha: c2 }] },
        ],
        files: remaining15Files.map((filename) => ({ filename })),
      },
      [`${liveMain}...${liveMain2}`]: { status: 'ahead', ahead_by: 1, files: [{ filename: 'docs/another.md' }] },
    },
  })
  const done = await editor('finish_pull', {
    number: 1360,
    fence: claimed.fence,
    stopped: true,
    outcome: 'updated',
    newHead: c3,
    evidence: 'linearly replayed remaining 15 files onto 2295787b preserving #1359 squash & 2 markdown files',
  })
  assert.equal(done.outcome, 'updated')
  assert.equal(done.editedFiles.length, 15)
  assert.equal(done.baseMoved, true)
  assert.equal(done.currentBase, liveMain2)
  assert.equal(done.requiresFreshCi, true)
  assert.equal(done.requiresIndependentReview, true)
})

test('live coordinator direct-repair idle-PR overlap path: next, take_build full-label reload, claim replay, validate_start, renew, validate_candidate selfBatchId/502/edit-lock/moved-main', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { DatabaseSync } = await import('node:sqlite')
  const { fleetSlots } = await import('../fleet.ts')

  const repo = 'org/repo'
  const { home } = workspace(t, repo, { directVerify: true, repairMode: 'direct', branch: 'main' })
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  const fleetFile = join(home, 'fleet.json')
  writeFileSync(
    fleetFile,
    JSON.stringify({
      repo,
      directory: join(home, 'unused.git'),
      remote: 'https://github.com/org/repo.git',
      target: 'main',
      gates: ['review', 'linux', 'macos', 'windows'],
    }),
  )
  const dbPath = join(data, 'coordination.sqlite')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const builderSlot = slots.enroll({ name: 'macmini-1', roles: ['build', 'review', 'macos'] })
  const verifierSlot = slots.enroll({ name: 'win-sgkang-1', roles: ['review', 'windows'] })

  const failingSha = '2295787b11111111111111111111111111111111'
  const movedMainSha = '9995787b22222222222222222222222222222222'
  const sharedPath = 'native/uikit-tests/HiddenBarBackSwipeTests.swift'
  const repairContract = {
    failingSha,
    repro: 'xcodebuild test HiddenBarBackSwipeTests',
    verify: 'xcodebuild test HiddenBarBackSwipeTests',
  }
  const makeGhIssue = (number: number, path: string, labels: string[], repair?: typeof repairContract) => ({
    number,
    title: `Repair #${number}`,
    state: 'open',
    updated_at: 'r1',
    repository_url: 'https://api.github.com/repos/org/repo',
    assignees: [],
    sub_issues_summary: { total: 0 },
    labels: labels.map((name) => ({ name })),
    body:
      '```bakery\n' +
      JSON.stringify({ paths: [path], devices: [], dependsOn: [], ...(repair ? { repair } : {}) }) +
      '\n```\n',
  })
  const stateFile = join(home, 'repair-pr.json')
  const baseOpenPulls = [
    {
      number: 1359,
      state: 'open',
      draft: false,
      user: { login: 'org' },
      head: { sha: 'bc4f62063725c915d96e2a8f6a8e880802fd515a', ref: 'feat/1359' },
      base: { ref: 'main', sha: failingSha },
      labels: [],
      filePaths: [sharedPath],
    },
    {
      number: 1360,
      state: 'open',
      draft: false,
      user: { login: 'org' },
      head: { sha: 'e9deb8e753a2a48f6b8006a0a05c77cf2eaa9153', ref: 'feat/1360' },
      base: { ref: 'main', sha: failingSha },
      labels: [],
      filePaths: [sharedPath, 'native/ios/Sources/Screen1360.swift'],
    },
  ]
  const writeState = (patch?: Record<string, unknown>) =>
    writeFileSync(
      stateFile,
      JSON.stringify({
        mainSha: failingSha,
        mainConclusion: 'failure',
        openPulls: baseOpenPulls,
        issues: [makeGhIssue(1695, sharedPath, ['bakery:ready', 'bakery:repair'], repairContract)],
        ...patch,
      }),
    )
  writeState()

  const fixtureUrl = new URL('./fixtures/github.ts', import.meta.url).href
  const coordinatorUrl = new URL('../coordinator.ts', import.meta.url).href
  const candidatesUrl = new URL('../candidates.ts', import.meta.url).href
  const inspectionsUrl = new URL('../inspection.ts', import.meta.url).href

  const script = `
    import assert from 'node:assert/strict'
    import { randomUUID } from 'node:crypto'
    import { writeFileSync, readFileSync } from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    import { coordinate } from ${JSON.stringify(coordinatorUrl)}
    import { candidates as makeQueue, CandidateInvalidError } from ${JSON.stringify(candidatesUrl)}
    import { inspections } from ${JSON.stringify(inspectionsUrl)}

    const repo = ${JSON.stringify(repo)}
    const builderSlot = ${JSON.stringify(builderSlot.slot)}
    const verifierSlot = ${JSON.stringify(verifierSlot.slot)}
    const dbPath = ${JSON.stringify(dbPath)}
    const stateFile = ${JSON.stringify(stateFile)}
    const failingSha = ${JSON.stringify(failingSha)}
    const movedMainSha = ${JSON.stringify(movedMainSha)}
    const sharedPath = ${JSON.stringify(sharedPath)}
    const baseState = JSON.parse(readFileSync(stateFile, 'utf8'))
    const setState = (patch = {}) => writeFileSync(stateFile, JSON.stringify({ ...baseState, ...patch }))
    await coordinate('register', { repo, name: 'macmini-1', role: 'implement', capabilities: ['build'] }, builderSlot)

    // 1. Live dashboard ('next') exposes #1695 as ready with recovery.repairIdlePullOverlapBypass.
    const board = await coordinate('next', { repo })
    assert.equal(board.ready.some((r) => r.number === 1695), true, 'next surfaces #1695 as ready')
    assert.deepEqual(board.recovery?.repairIdlePullOverlapBypass, {
      issue: 1695,
      failingSha,
      idleOverlapPulls: [1359, 1360],
      reverifyPullsAfterLanding: true,
    })

    // 2. Overlapping PR carrying bakery:repair keeps take_build in wait (linksOnly never spoofs labelsVerified).
    setState({
      openPulls: [
        {
          ...baseState.openPulls[1],
          labels: [{ name: 'bakery:repair' }],
        },
      ],
    })
    const waitRes = await coordinate('take_build', { repo, requestId: randomUUID() }, builderSlot)
    assert.equal(waitRes.next, 'wait', 'open repair PR keeps take_build blocked')

    // 3. Idle ordinary PRs #1359/#1360: take_build reloads full labels and claims sole direct repair #1695.
    setState()
    const takeReqId = randomUUID()
    const taken = await coordinate('take_build', { repo, requestId: takeReqId }, builderSlot)
    assert.equal(taken.next, 'implement', 'take_build reloads full labels and claims #1695')
    assert.equal(taken.issue.number, 1695)
    assert.equal(taken.claim.repairBase, failingSha)
    assert.equal(taken.claim.delivery, 'direct')

    // 4. Idempotent replay of the exact same claim requestId succeeds cleanly (Finding #5).
    const replayed = await coordinate(
      'claim',
      {
        repo,
        number: 1695,
        owner: builderSlot,
        requestId: takeReqId,
        revision: taken.issue.revision,
        scope: taken.issue.scope,
      },
      builderSlot,
    )
    assert.equal(replayed.fence, taken.claim.fence, 'idempotent claim replay succeeds')

    // 5. validate_start and renew both pass while preconditions hold.
    const started = await coordinate('validate_start', {
      repo,
      number: 1695,
      fence: taken.claim.fence,
      revision: taken.issue.revision,
    })
    assert.equal(started.fence, taken.claim.fence)
    const renewed = await coordinate('renew', {
      repo,
      number: 1695,
      fence: taken.claim.fence,
      revision: taken.issue.revision,
    })
    assert.notEqual(renewed.fence, taken.claim.fence)

    // 6. Submit repair candidate -> stage batch -> own active review check does NOT self-block validate_candidate (Finding #4).
    const db = new DatabaseSync(dbPath)
    const q = makeQueue(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
    const repairHead = '7'.repeat(40)
    const candId = q.submit(
      renewed,
      repairHead,
      failingSha,
      { core: false, repair: true, repairBase: failingSha, files: [sharedPath] },
    )
    const repairBatch = q.stageBatch({
      candidateIds: [candId],
      parent: failingSha,
      head: repairHead,
      commits: { [candId]: repairHead },
      core: false,
      repair: true,
      repairBase: failingSha,
    })
    assert.ok(repairBatch.id)
    const ownReviewCheck = q.take(verifierSlot, randomUUID(), ['review'])
    assert.ok(ownReviewCheck)

    const validated = await coordinate('validate_candidate', {
      repo,
      number: 1695,
      candidate: repairHead,
      revision: taken.issue.revision,
      repairBase: failingSha,
    })
    assert.equal(validated.number, 1695, 'own batch active check does not self-block validate_candidate')

    // 7. Transient REST 502 on /pulls/1360 during validate_candidate throws retryable Error (NOT CandidateInvalidError, Finding #6).
    setState({ failPullDetail: { 1360: 'HTTP 502 Bad Gateway' } })
    let transientErr
    try {
      await coordinate('validate_candidate', {
        repo,
        number: 1695,
        candidate: repairHead,
        revision: taken.issue.revision,
        repairBase: failingSha,
      })
    } catch (err) {
      transientErr = err
    }
    assert.ok(transientErr instanceof Error, 'transient REST error aborts validate_candidate')
    assert.equal(
      transientErr instanceof CandidateInvalidError,
      false,
      'transient REST error must NOT be destructive CandidateInvalidError',
    )

    // 8a. Reverse lock blocks editing overlapping PR #1360 while #1695 candidate is active!
    setState()
    const ins = inspections(db, repo)
    const pr1360Live = {
      number: 1360,
      head: baseState.openPulls[1].head.sha,
      base: failingSha,
      target: 'main',
      headRef: baseState.openPulls[1].head.ref,
      author: 'org',
    }
    assert.throws(
      () =>
        ins.claim(
          {
            ...pr1360Live,
            owner: 'other-editor@33333333-3333-4333-8333-333333333333',
            requestId: randomUUID(),
            mode: 'edit',
            paths: [sharedPath],
          },
          pr1360Live,
        ),
      /PR edit scope overlaps active candidate #1695/,
      'reverse lock blocks overlapping PR edit while #1695 is active',
    )
    // 8b. Even an UNRELATED active edit_pull lock repo-wide fails validate_candidate with CandidateInvalidError (Finding #8)!
    const pr1370Live = {
      number: 1370,
      head: 'c'.repeat(40),
      base: failingSha,
      target: 'main',
      headRef: 'feat/unrelated-1370',
      author: 'org',
    }
    ins.claim(
      {
        ...pr1370Live,
        owner: 'other-editor@33333333-3333-4333-8333-333333333333',
        requestId: randomUUID(),
        mode: 'edit',
        paths: ['native/ios/Sources/Unrelated1370.swift'],
      },
      pr1370Live,
    )
    await assert.rejects(
      coordinate('validate_candidate', {
        repo,
        number: 1695,
        candidate: repairHead,
        revision: taken.issue.revision,
        repairBase: failingSha,
      }),
      (err) => err instanceof CandidateInvalidError,
      'any active edit_pull lock repo-wide fails validate_candidate fail-closed',
    )
    db.prepare('DELETE FROM inspections WHERE repo=?').run(repo)

    // 9. Moved live main tip fails validate_candidate with CandidateInvalidError (Finding #3).
    setState({ mainSha: movedMainSha, mainConclusion: 'success' })
    await assert.rejects(
      coordinate('validate_candidate', {
        repo,
        number: 1695,
        candidate: repairHead,
        revision: taken.issue.revision,
        repairBase: failingSha,
      }),
      (err) => err instanceof CandidateInvalidError,
      'moved main tip fails validate_candidate fail-closed',
    )
    db.close()
    console.log('LIVE_COORDINATOR_REPAIR_BYPASS_OK')
  `

  const out = execFileSync(process.execPath, ['--import', fixtureUrl, '--input-type=module', '-e', script], {
    env: {
      ...process.env,
      HOME: home,
      LOCALAPPDATA: home,
      BAKERY_COORDINATOR: repo,
      BAKERY_FLEET_FILE: fleetFile,
      BAKERY_FLEET_SLOT: builderSlot.slot,
    },
    encoding: 'utf8',
  })
  assert.match(out, /LIVE_COORDINATOR_REPAIR_BYPASS_OK/)
})

test('live coordinator mainBatchFilter: own landed repair pending tip allows 4/4 candidate_take (chained only, blocked on predecessorFailure), while external pending holds 4th gate and skips held front to claim downstream', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { DatabaseSync } = await import('node:sqlite')
  const { fleetSlots } = await import('../fleet.ts')

  const repo = 'org/repo'
  const { home } = workspace(t, repo, { directVerify: true, repairMode: 'direct', branch: 'main' })
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  const fleetFile = join(home, 'fleet.json')
  writeFileSync(
    fleetFile,
    JSON.stringify({
      repo,
      directory: join(home, 'unused.git'),
      remote: 'https://github.com/org/repo.git',
      target: 'main',
      gates: ['review', 'linux', 'macos', 'windows'],
      continuousLanding: true,
    }),
  )
  const dbPath = join(data, 'coordination.sqlite')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const builder1 = slots.enroll({ name: 'mini-1', roles: ['build', 'macos'] })
  const lin1 = slots.enroll({ name: 'lin-1', roles: ['linux'] })
  const air1 = slots.enroll({ name: 'air-1', roles: ['macos'] })
  const win1 = slots.enroll({ name: 'win-1', roles: ['windows'] })
  const air2 = slots.enroll({ name: 'air-2', roles: ['review'] })

  const baseSha = '2295787b00000000000000000000000000000000'
  const repairTipSha = '04906f5b11111111111111111111111111111111'
  const extTipSha = 'ee906f5b55555555555555555555555555555555'
  const stateFile = join(home, 'repair-pr.json')
  writeFileSync(
    stateFile,
    JSON.stringify({
      mainSha: repairTipSha,
      mainConclusion: 'pending',
      openPulls: [],
      issues: [
        {
          number: 1657,
          title: 'Issue #1657',
          state: 'open',
          updated_at: 'r1',
          repository_url: 'https://api.github.com/repos/org/repo',
          labels: [{ name: 'bakery:ready' }],
          assignees: [],
          sub_issues_summary: { total: 0 },
          body: '```bakery\n{"paths":["src/a.ts"],"devices":[],"dependsOn":[]}\n```',
        },
        {
          number: 1695,
          title: 'Issue #1695',
          state: 'closed',
          updated_at: 'r1',
          repository_url: 'https://api.github.com/repos/org/repo',
          labels: [{ name: 'bakery:ready' }, { name: 'bakery:repair' }],
          assignees: [],
          sub_issues_summary: { total: 0 },
          body:
            '```bakery\n' +
            JSON.stringify({
              paths: ['src/repair.ts'],
              devices: [],
              dependsOn: [],
              repair: { failingSha: baseSha, repro: 't', verify: 't' },
            }) +
            '\n```',
        },
      ],
    }),
  )

  const fixtureUrl = new URL('./fixtures/github.ts', import.meta.url).href
  const coordinatorUrl = new URL('../coordinator.ts', import.meta.url).href
  const candidatesUrl = new URL('../candidates.ts', import.meta.url).href
  const queueUrl = new URL('../queue.ts', import.meta.url).href
  const fleetUrl = new URL('../fleet.ts', import.meta.url).href
  const mobileDataUrl = new URL('../src/mobileData.ts', import.meta.url).href

  const script = `
    import assert from 'node:assert/strict'
    import { randomUUID } from 'node:crypto'
    import { writeFileSync } from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    import { coordinate } from ${JSON.stringify(coordinatorUrl)}
    import { candidates } from ${JSON.stringify(candidatesUrl)}
    import { reservations } from ${JSON.stringify(queueUrl)}
    import { recordObservedBoardContext } from ${JSON.stringify(fleetUrl)}
    import { row } from ${JSON.stringify(mobileDataUrl)}

    const repo = ${JSON.stringify(repo)}
    const dbPath = ${JSON.stringify(dbPath)}
    const stateFile = ${JSON.stringify(stateFile)}
    const baseSha = ${JSON.stringify(baseSha)}
    const repairTipSha = ${JSON.stringify(repairTipSha)}
    const extTipSha = ${JSON.stringify(extTipSha)}
    const builder1 = ${JSON.stringify(builder1.slot)}
    const lin1 = ${JSON.stringify(lin1.slot)}
    const air1 = ${JSON.stringify(air1.slot)}
    const win1 = ${JSON.stringify(win1.slot)}
    const air2 = ${JSON.stringify(air2.slot)}

    const db = new DatabaseSync(dbPath)
    const q = candidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
    const jobs = reservations(db, repo)
    const makeTicket = (number, path, repairBase) =>
      row({
        number,
        title: 'Issue #' + number,
        state: 'open',
        status: { name: 'Todo' },
        updated_at: 'r1',
        repository_url: 'https://api.github.com/repos/' + repo,
        labels: repairBase ? [{ name: 'bakery:ready' }, { name: 'bakery:repair' }] : [{ name: 'bakery:ready' }],
        assignees: [],
        sub_issues_summary: { total: 0 },
        body:
          '\`\`\`bakery\\n' +
          JSON.stringify({
            paths: [path],
            devices: [],
            dependsOn: [],
            ...(repairBase ? { repair: { failingSha: repairBase, repro: 't', verify: 't' } } : {}),
          }) +
          '\\n\`\`\`',
      })

    // Land own direct repair at repairTipSha.
    const rTicket = makeTicket(1695, 'src/repair.ts', baseSha)
    const rClaim = jobs.claim([rTicket], 1695, builder1, randomUUID(), 'r1', rTicket.scope, undefined, {
      repairBase: baseSha,
      delivery: 'direct',
    })
    const rCand = q.submit(rClaim, repairTipSha, baseSha, { core: false, repair: true, repairBase: baseSha, files: ['src/repair.ts'] })
    const rBatch = q.stageBatch({ candidateIds: [rCand], parent: baseSha, head: repairTipSha, commits: { [rCand]: repairTipSha }, core: false, repair: true, repairBase: baseSha })
    for (const [slot, gate] of [[lin1, 'linux'], [air1, 'macos'], [win1, 'windows'], [air2, 'review']]) {
      const rc = q.take(slot, randomUUID(), [gate], undefined, undefined, { targetHead: repairTipSha })
      q.report(rc.agent, rc.fence, rc.head, 'pass', 1, 'ok')
    }
    q.beginBatch(rBatch.id, baseSha)
    q.landBatch(rBatch.id, repairTipSha)

    // Stage #1657 chained to repairTipSha AND a stale unchained batch on baseSha with only 1 gate remaining.
    const t1657 = makeTicket(1657, 'src/a.ts')
    const c1657 = jobs.claim([t1657], 1657, builder1, randomUUID(), 'r1', t1657.scope)
    const head1657 = '4c2d572a22222222222222222222222222222222'
    const cand1657 = q.submit(c1657, head1657, repairTipSha, { core: false, files: ['src/a.ts'] })
    q.stageBatch({ candidateIds: [cand1657], parent: repairTipSha, head: head1657, commits: { [cand1657]: head1657 }, core: false })

    // 1. Own landed repair pending tip: ALL 4/4 gates of #1657 claim cleanly via live coordinator candidate_take (no 25s wait on 4th review!).
    const gLin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, lin1)
    const gMac = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, air1)
    const gWin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, win1)
    const gRev = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, air2)
    assert.equal(gLin.check?.gate, 'linux')
    assert.equal(gMac.check?.gate, 'macos')
    assert.equal(gWin.check?.gate, 'windows')
    assert.equal(gRev.check?.gate, 'review', '4th final gate (review) is claimable on own landed repair pending tip')

    // Release active checks on #1657 to test predecessorFailure fail-closed guard.
    for (const res of [gLin, gMac, gWin, gRev]) {
      q.report(res.check.agent, res.check.fence, res.check.head, 'released', 0, 'test release')
    }

    // 2. Active predecessorFailure on repairTipSha MUST block OS gates even on own landed repair pending tip
    //    across live candidate_take, live next, AND cached next({ mode: 'cache' })!
    // Prime local SQLite cache first via live next, then inject predecessorFailure and verify cached board parity.
    const liveWarmBoard = await coordinate('next', { repo })
    assert.equal(liveWarmBoard.stale, false, 'live warm next must succeed: ' + JSON.stringify(liveWarmBoard.error))
    recordObservedBoardContext(db, repo, {
      branch: 'main',
      mainSha: repairTipSha,
      mainState: 'pending',
      predecessorFailure: {
        sha: baseSha,
        state: 'failed',
        failingChecks: ['Apple Host'],
        suspectIssues: [1695],
        affectedDescendants: [repairTipSha],
        detectedAt: Date.now(),
      },
    })
    const cachedPredBoard = await coordinate('next', { repo, mode: 'cache' })
    assert.equal(cachedPredBoard.cached, true)
    const cachedB1657 = cachedPredBoard.recovery.candidates.batches.find((b) => b.head === head1657)
    assert.equal(cachedB1657?.heldForMainCi, true, 'cached board holds #1657 on predecessor_sha_failed')
    assert.equal(cachedB1657?.holdReason, 'predecessor_sha_failed')
    assert.equal(cachedB1657?.claimableGatesCount, 1, 'cached board allows only review during predecessor_sha_failed')
    assert.equal(
      (cachedPredBoard.recovery.saturation.dispatchPlan ?? []).some((d) => d.gate !== 'review'),
      false,
      'cached board dispatchPlan never schedules OS gates during predecessor_sha_failed',
    )
    assert.equal(cachedPredBoard.recovery.saturation.laneScopes.writer.allowed, false)
    assert.equal(cachedPredBoard.recovery.saturation.laneScopes.writer.status, 'blocked_main_ci')

    const blockedLin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, lin1)
    assert.equal(blockedLin.next, 'wait', 'predecessorFailure blocks linux gate on repair pending tip')
    const allowedRev = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, air2)
    assert.equal(allowedRev.check?.gate, 'review', 'predecessorFailure still allows independent review')
    q.report(allowedRev.check.agent, allowedRev.check.fence, allowedRev.check.head, 'released', 0, 'test release')
    recordObservedBoardContext(db, repo, { branch: 'main', mainSha: repairTipSha, mainState: 'pending', predecessorFailure: null })

    // 3. Unchained stale batch (parent=baseSha, 1 gate left) MUST NOT get ownPendingRepairPreverify bypass!
    const tStale = makeTicket(1656, 'src/stale.ts')
    const cStale = jobs.claim([tStale], 1656, builder1, randomUUID(), 'r1', tStale.scope)
    const headStale = '5555555555555555555555555555555555555555'
    const candStale = q.submit(cStale, headStale, baseSha, { core: false, files: ['src/stale.ts'] })
    q.stageBatch({ candidateIds: [candStale], parent: baseSha, head: headStale, commits: { [candStale]: headStale }, core: false })
    for (const [slot, gate] of [[lin1, 'linux'], [air1, 'macos'], [win1, 'windows']]) {
      const c = q.take(slot, randomUUID(), [gate], undefined, undefined, { targetHead: headStale })
      q.report(c.agent, c.fence, c.head, 'pass', 1, 'ok')
    }
    const staleRevWait = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: headStale }, air2)
    assert.equal(staleRevWait.next, 'wait', 'unchained stale batch is NOT granted repair-pending 4/4 bypass')

    // 4. External pending tip (NOT latestLanded.head): holds 4th gate on #1657 AND skips #1657 to claim #1688 review!
    writeFileSync(stateFile, JSON.stringify({ mainSha: extTipSha, mainConclusion: 'pending', openPulls: [], issues: [] }))
    const t1688 = makeTicket(1688, 'src/b.ts')
    const c1688 = jobs.claim([t1688], 1688, builder1, randomUUID(), 'r1', t1688.scope)
    const head1688 = '24b04a6c33333333333333333333333333333333'
    const cand1688 = q.submit(c1688, head1688, head1657, { core: false, files: ['src/b.ts'] })
    q.stageBatch({ candidateIds: [cand1688], parent: head1657, head: head1688, commits: { [cand1688]: head1688 }, core: false })
    // Take 3 gates on #1657 under external pending tip.
    const e1 = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, lin1)
    const e2 = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, air1)
    const e3 = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, win1)
    assert.equal(e1.check?.gate, 'linux')
    assert.equal(e2.check?.gate, 'macos')
    assert.equal(e3.check?.gate, 'windows')
    // 4th gate on #1657 MUST wait under external pending tip!
    const e4Wait = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1657 }, air2)
    assert.equal(e4Wait.next, 'wait', 'external pending tip strictly holds 4th final gate of #1657')
    // Unpinned review worker skips held #1657 and claims #1688 review cleanly!
    const e1688Rev = await coordinate('candidate_take', { repo, requestId: randomUUID() }, air2)
    assert.equal(e1688Rev.check?.head, head1688, 'review worker skips held #1657 and claims downstream #1688')
    assert.equal(e1688Rev.check?.gate, 'review')

    db.close()
    console.log('LIVE_MAIN_BATCH_FILTER_REPAIR_PENDING_OK')
  `

  const out = execFileSync(process.execPath, ['--import', fixtureUrl, '--input-type=module', '-e', script], {
    env: {
      ...process.env,
      HOME: home,
      LOCALAPPDATA: home,
      BAKERY_COORDINATOR: repo,
      BAKERY_FLEET_FILE: fleetFile,
    },
    encoding: 'utf8',
  })
  assert.match(out, /LIVE_MAIN_BATCH_FILTER_REPAIR_PENDING_OK/)
})

test('live coordinator active official train hold: board (live + cache) and candidate_take agree fail-closed, existing active check renew/report still works, trainExecution=false does not hold, and aborting train immediately resumes direct take', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { DatabaseSync } = await import('node:sqlite')
  const { fleetSlots } = await import('../fleet.ts')

  const repo = 'org/repo'
  const { home } = workspace(t, repo, {
    directVerify: true,
    repairMode: 'direct',
    branch: 'main',
    trainPolicy: true,
    trainExecution: true,
    trainAuthorizedActors: ['reviewer-a'],
  })
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  const fleetFile = join(home, 'fleet.json')
  writeFileSync(
    fleetFile,
    JSON.stringify({
      repo,
      directory: join(home, 'unused.git'),
      remote: 'https://github.com/org/repo.git',
      target: 'main',
      gates: ['review', 'linux', 'macos', 'windows'],
      continuousLanding: true,
    }),
  )
  const dbPath = join(data, 'coordination.sqlite')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const builder1 = slots.enroll({ name: 'mini-1', roles: ['build'] })
  const lin1 = slots.enroll({ name: 'lin-1', roles: ['linux'] })
  const air1 = slots.enroll({ name: 'air-1', roles: ['macos'] })
  const air2 = slots.enroll({ name: 'air-2', roles: ['review'] })
  const win1 = slots.enroll({ name: 'win-1', roles: ['windows'] })

  const mainSha = '1000000000000000000000000000000000000000'
  const stateFile = join(home, 'repair-pr.json')
  writeFileSync(
    stateFile,
    JSON.stringify({
      mainSha,
      mainConclusion: 'success',
      openPulls: [],
      issues: [
        {
          number: 1654,
          title: 'Issue #1654',
          state: 'open',
          updated_at: 'r1',
          repository_url: 'https://api.github.com/repos/org/repo',
          labels: [{ name: 'bakery:ready' }],
          assignees: [],
          sub_issues_summary: { total: 0 },
          body: '```bakery\n{"paths":["src/a.ts"],"devices":[],"dependsOn":[]}\n```',
        },
        {
          number: 1655,
          title: 'Issue #1655',
          state: 'open',
          updated_at: 'r1',
          repository_url: 'https://api.github.com/repos/org/repo',
          labels: [{ name: 'bakery:ready' }],
          assignees: [],
          sub_issues_summary: { total: 0 },
          body: '```bakery\n{"paths":["src/b.ts"],"devices":[],"dependsOn":[]}\n```',
        },
      ],
    }),
  )

  const fixtureUrl = new URL('./fixtures/github.ts', import.meta.url).href
  const coordinatorUrl = new URL('../coordinator.ts', import.meta.url).href
  const candidatesUrl = new URL('../candidates.ts', import.meta.url).href
  const queueUrl = new URL('../queue.ts', import.meta.url).href
  const trainWriterUrl = new URL('../trainWriter.ts', import.meta.url).href
  const mobileDataUrl = new URL('../src/mobileData.ts', import.meta.url).href

  const script = `
    import assert from 'node:assert/strict'
    import { randomUUID } from 'node:crypto'
    import { writeFileSync } from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    import { coordinate } from ${JSON.stringify(coordinatorUrl)}
    import { candidates } from ${JSON.stringify(candidatesUrl)}
    import { reservations } from ${JSON.stringify(queueUrl)}
    import { activeTrainRun } from ${JSON.stringify(trainWriterUrl)}
    import { row } from ${JSON.stringify(mobileDataUrl)}

    const repo = ${JSON.stringify(repo)}
    const dbPath = ${JSON.stringify(dbPath)}
    const policyFile = ${JSON.stringify(join(data, 'policies', repo.toLowerCase().replace('/', '__') + '.json'))}
    const fleetFilePath = ${JSON.stringify(fleetFile)}
    const stateFilePath = ${JSON.stringify(stateFile)}
    const mainSha = ${JSON.stringify(mainSha)}
    const builder1 = ${JSON.stringify(builder1.slot)}
    const lin1 = ${JSON.stringify(lin1.slot)}
    const air1 = ${JSON.stringify(air1.slot)}
    const air2 = ${JSON.stringify(air2.slot)}
    const win1 = ${JSON.stringify(win1.slot)}

    const db = new DatabaseSync(dbPath)
    const q = candidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
    const jobs = reservations(db, repo)
    const t1654 = row({
      number: 1654,
      title: 'Issue #1654',
      state: 'open',
      status: { name: 'Todo' },
      updated_at: 'r1',
      repository_url: 'https://api.github.com/repos/' + repo,
      labels: [{ name: 'bakery:ready' }],
      assignees: [],
      sub_issues_summary: { total: 0 },
      body: '\`\`\`bakery\\n{"paths":["src/a.ts"],"devices":[],"dependsOn":[]}\\n\`\`\`',
    })
    const c1654 = jobs.claim([t1654], 1654, builder1, randomUUID(), 'r1', t1654.scope)
    const head1654 = 'df81204e11111111111111111111111111111111'
    const cand1654 = q.submit(c1654, head1654, mainSha, { core: false, files: ['src/a.ts'] })
    q.stageBatch({ candidateIds: [cand1654], parent: mainSha, head: head1654, commits: { [cand1654]: head1654 }, core: false })

    // Pre-existing active check (review) claimed BEFORE train started MUST still be able to renew and report!
    const preExisting = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1654 }, air2)
    assert.equal(preExisting.check?.gate, 'review')

    // Insert an active official train (train/260) in SQLite.
    assert.equal(activeTrainRun(db, repo), null)
    const trainRow = {
      id: 1,
      trainNumber: 260,
      repo,
      baseSha: mainSha,
      targetBranch: 'main',
      trainBranch: 'train/260',
      trainHead: '9'.repeat(40),
      trainPullNumber: 1696,
      trainPullUrl: 'https://github.com/org/repo/pull/1696',
      repair: false,
      riders: [],
      state: 'checking',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    db.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'checking',
      JSON.stringify(trainRow),
      Date.now(),
    )

    // 1. Live board ('next') AND cached board ('next', mode='cache') BOTH hold #1654 with active_train_in_flight!
    const liveBoard = await coordinate('next', { repo })
    assert.equal(liveBoard.stale, false)
    const liveB = liveBoard.recovery.candidates.batches.find((b) => b.head === head1654)
    assert.equal(liveB?.heldForActiveTrain, true)
    assert.equal(liveB?.heldForMainCi, false)
    assert.equal(liveB?.holdReason, 'active_train_in_flight')
    assert.equal(liveB?.claimableGatesCount, 0)
    assert.equal(liveBoard.recovery.saturation.runnableVerifications, 0)
    assert.ok(
      liveBoard.recovery.nextPermittedActions.some((a) => a.action === 'wait_active_train_before_direct_verify'),
      'live board emits wait_active_train_before_direct_verify',
    )

    const cachedBoard = await coordinate('next', { repo, mode: 'cache' })
    assert.equal(cachedBoard.cached, true)
    const cachedB = cachedBoard.recovery.candidates.batches.find((b) => b.head === head1654)
    assert.equal(cachedB?.heldForActiveTrain, true)
    assert.equal(cachedB?.holdReason, 'active_train_in_flight')
    assert.equal(cachedB?.claimableGatesCount, 0)
    assert.equal(cachedBoard.recovery.saturation.runnableVerifications, 0)

    // 2. Live candidate_take for NEW linux gate returns wait (exact parity with board)!
    const heldLin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1654 }, lin1)
    assert.equal(heldLin.next, 'wait', 'new direct gate claim held while official train is in flight')

    // 2b. candidate_status exposes the same active_train_in_flight hold, AND non-conflicting build take STILL works!
    const candStatus = await coordinate('candidate_status', { repo })
    assert.ok(
      candStatus.metrics?.heldVerifications?.reasons?.includes('active_train_in_flight'),
      'candidate_status metrics reports active_train_in_flight in heldVerifications.reasons',
    )
    assert.equal(candStatus.metrics?.heldVerifications?.batches, 1)
    assert.equal(candStatus.metrics?.gates?.linux?.runnableWaiting, 0)
    assert.equal(candStatus.metrics?.gates?.linux?.heldWaiting, 1)
    await coordinate('register', { repo, name: 'mini-1', role: 'implement', capabilities: ['build'] }, builder1)
    const buildClaim = await coordinate('take', { repo, requestId: randomUUID() }, builder1)
    assert.equal(buildClaim.claim?.number, 1655, 'independent scoped build take remains unblocked while official train is in flight')

    // 3. Existing active review check can STILL renew and report cleanly while train is active!
    const renewed = await coordinate(
      'candidate_renew',
      { repo, fence: preExisting.check.fence, head: head1654 },
      air2,
    )
    assert.equal(renewed.renewed, true)
    const reported = await coordinate(
      'candidate_report',
      { repo, fence: renewed.fence, head: head1654, verdict: 'pass', count: 1, evidence: 'review passed', stopped: true },
      air2,
    )
    assert.equal(reported, 'pass')
    assert.ok(
      q.receipts().some((r) => r.gate === 'review' && r.head === head1654 && r.outcome === 'pass'),
      'pre-existing review receipt persisted as pass',
    )

    // 4. With trainExecution=false, a stale/non-executing train row MUST NOT hold direct verification!
    writeFileSync(
      policyFile,
      JSON.stringify({
        directVerify: true,
        repairMode: 'direct',
        branch: 'main',
        trainPolicy: true,
        trainExecution: false,
        trainAuthorizedActors: ['reviewer-a'],
      }),
    )
    const disabledBoard = await coordinate('next', { repo })
    const disabledB = disabledBoard.recovery.candidates.batches.find((b) => b.head === head1654)
    assert.equal(disabledB?.heldForActiveTrain, undefined, 'trainExecution=false never holds direct batch')
    assert.equal(disabledB?.holdReason, undefined, 'trainExecution=false emits no holdReason on healthy main')
    assert.notEqual(
      disabledBoard.recovery.saturation.laneScopes.writer.status,
      'active_train',
      'trainExecution=false aligns writerLane away from active_train',
    )
    assert.ok((disabledB?.claimableGatesCount ?? 0) > 0, 'trainExecution=false keeps remaining gates claimable')
    const unheldLin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1654 }, lin1)
    assert.equal(unheldLin.check?.gate, 'linux', 'trainExecution=false allows direct candidate_take')
    await coordinate(
      'candidate_report',
      { repo, fence: unheldLin.check.fence, head: head1654, verdict: 'released', count: 0, evidence: 'release for resume check', stopped: true },
      lin1,
    )

    // 4b. fleet.json trainExecution=true override MUST be honored identically by dashboard() (next), candidate_status, AND candidate_take!
    // Also verify main=pending with 1 unclaimed gate (macos+windows passed, only linux left) reports active_train_in_flight
    // identically across next AND candidate_status (never diverging into final_gate_awaits_main_ci).
    const macTake = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1654, gates: ['macos'] }, air1)
    assert.equal(macTake.check?.gate, 'macos')
    await coordinate('candidate_report', { repo, fence: macTake.check.fence, head: head1654, verdict: 'pass', count: 1, evidence: 'mac ok', stopped: true }, air1)
    const winTake = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1654, gates: ['windows'] }, win1)
    assert.equal(winTake.check?.gate, 'windows')
    await coordinate('candidate_report', { repo, fence: winTake.check.fence, head: head1654, verdict: 'pass', count: 1, evidence: 'win ok', stopped: true }, win1)

    writeFileSync(
      fleetFilePath,
      JSON.stringify({
        repo,
        directory: ${JSON.stringify(join(home, 'unused.git'))},
        remote: 'https://github.com/org/repo.git',
        target: 'main',
        gates: ['review', 'linux', 'macos', 'windows'],
        continuousLanding: true,
        trainExecution: true,
      }),
    )
    writeFileSync(
      stateFilePath,
      JSON.stringify({
        mainSha,
        mainConclusion: 'pending',
        openPulls: [],
        issues: [
          {
            number: 1654,
            title: 'Issue #1654',
            state: 'open',
            updated_at: 'r1',
            repository_url: 'https://api.github.com/repos/org/repo',
            labels: [{ name: 'bakery:ready' }],
            assignees: [],
            sub_issues_summary: { total: 0 },
            body: '\`\`\`bakery\\n{"paths":["src/a.ts"],"devices":[],"dependsOn":[]}\\n\`\`\`',
          },
        ],
      }),
    )
    const pendingOverrideBoard = await coordinate('next', { repo })
    const pendingB = pendingOverrideBoard.recovery.candidates.batches.find((b) => b.head === head1654)
    assert.equal(pendingB?.heldForActiveTrain, true, 'fleet.json trainExecution=true override holds direct batch in dashboard()')
    assert.equal(pendingB?.holdReason, 'active_train_in_flight', 'main=pending + 1 unclaimed gate + active train reports active_train_in_flight on next')
    assert.equal(pendingOverrideBoard.recovery.saturation.laneScopes.writer.status, 'active_train')
    const pendingStatus = await coordinate('candidate_status', { repo })
    assert.ok(
      pendingStatus.metrics?.heldVerifications?.reasons?.includes('active_train_in_flight'),
      'main=pending + 1 unclaimed gate + active train reports active_train_in_flight on candidate_status (parity with next)',
    )
    assert.equal(
      pendingStatus.metrics?.heldVerifications?.reasons?.includes('final_gate_awaits_main_ci'),
      false,
      'candidate_status does not diverge into final_gate_awaits_main_ci while active train is in flight',
    )
    const reheldLin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1654 }, lin1)
    assert.equal(reheldLin.next, 'wait', 'fleet.json trainExecution=true re-engages active-train direct hold on candidate_take')

    // 5. Aborting/failing the train IMMEDIATELY resumes direct candidate_take (restore main=success so 1 final gate is claimable)!
    writeFileSync(
      stateFilePath,
      JSON.stringify({
        mainSha,
        mainConclusion: 'success',
        openPulls: [],
        issues: [],
      }),
    )
    db.prepare("UPDATE train_runs SET state='aborted', payload=? WHERE repo=?").run(
      JSON.stringify({ ...trainRow, state: 'aborted', reason: 'train_checks_failed' }),
      repo,
    )
    const resumedLin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1654 }, lin1)
    assert.equal(resumedLin.check?.gate, 'linux', 'direct verification resumes immediately once train aborts/fails')

    db.close()
    console.log('LIVE_ACTIVE_TRAIN_DIRECT_HOLD_OK')
  `

  const out = execFileSync(process.execPath, ['--import', fixtureUrl, '--input-type=module', '-e', script], {
    env: {
      ...process.env,
      HOME: home,
      LOCALAPPDATA: home,
      BAKERY_COORDINATOR: repo,
      BAKERY_FLEET_FILE: fleetFile,
    },
    encoding: 'utf8',
  })
  assert.match(out, /LIVE_ACTIVE_TRAIN_DIRECT_HOLD_OK/)
})

test('live coordinator candidate_acceptance + verify_direct enforces fleet_slots gate roles and fleet.json retroactive consumerVerificationRules on exact descendant SHA', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { createHash } = await import('node:crypto')
  const { DatabaseSync } = await import('node:sqlite')
  const { fleetSlots } = await import('../fleet.ts')

  const repo = 'acme/widget'
  const { home } = workspace(t, repo, {
    directVerify: true,
    workflowLifecycle: true,
    branch: 'main',
  })
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  const sixConsumers = ['starter-a', 'starter-b', 'starter-c', 'starter-d', 'starter-e', 'starter-f']
  const fleetFile = join(home, 'fleet.json')
  writeFileSync(
    fleetFile,
    JSON.stringify({
      repo,
      directory: join(home, 'unused.git'),
      remote: `https://github.com/${repo}.git`,
      target: 'main',
      gates: ['review', 'linux', 'macos', 'windows'],
      consumerVerificationRules: [
        {
          name: 'compiler-starters',
          whenPathMatches: '^packages/compiler/',
          requiredConsumers: sixConsumers,
          requiredTests: ['packages/compiler/test/starters.test.ts'],
          gates: ['macos'],
          hint: 'Verify all 6 starters on macOS.',
        },
      ],
    }),
  )

  const dbPath = join(data, 'coordination.sqlite')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const authorMini = slots.enroll({ name: 'mini-1', roles: ['build', 'macos'] })
  const lin1 = slots.enroll({ name: 'lin-1', roles: ['linux'] })
  const air1 = slots.enroll({ name: 'air-1', roles: ['macos', 'review'] })
  const win1 = slots.enroll({ name: 'win-1', roles: ['windows', 'review'] })

  const baseSha = '1000000000000000000000000000000000000000'
  const landedSha = 'b35829b600000000000000000000000000000001'
  const batchHead = 'b35829b600000000000000000000000000000002'
  const recoverySha = 'a'.repeat(40)
  const landedAt = Date.now() - 60_000
  const closedIssue = {
    number: 1,
    title: 'Compiler feature',
    body: '```bakery\n{"paths":["packages/compiler/src/index.ts"],"devices":[],"dependsOn":[]}\n```',
    state: 'closed',
    state_reason: 'completed',
    status: { name: 'Done' },
    updated_at: '1',
    closed_at: new Date(landedAt + 5_000).toISOString(),
    repository_url: `https://api.github.com/repos/${repo}`,
    labels: [{ name: 'bakery:ready' }],
    assignees: [],
    sub_issues_summary: { total: 0 },
  }
  const issueDigest = createHash('sha256')
    .update(JSON.stringify([closedIssue.title, closedIssue.body, closedIssue.closed_at]))
    .digest('hex')

  writeFileSync(join(home, 'issue'), JSON.stringify(closedIssue))
  writeFileSync(
    join(home, 'repair-pr.json'),
    JSON.stringify({
      mainSha: recoverySha,
      mainConclusion: 'success',
      openPulls: [],
      issues: [closedIssue],
      compares: {
        [`${landedSha}...${batchHead}`]: { status: 'ahead', merge_base_commit: { sha: landedSha } },
        [`${batchHead}...${recoverySha}`]: { status: 'ahead', merge_base_commit: { sha: batchHead } },
        [`${recoverySha}...${recoverySha}`]: { status: 'identical', merge_base_commit: { sha: recoverySha } },
      },
    }),
  )

  const fixtureUrl = new URL('./fixtures/github.ts', import.meta.url).href
  const coordinatorUrl = new URL('../coordinator.ts', import.meta.url).href
  const candidatesUrl = new URL('../candidates.ts', import.meta.url).href
  const queueUrl = new URL('../queue.ts', import.meta.url).href
  const mobileDataUrl = new URL('../src/mobileData.ts', import.meta.url).href

  const script = `
    import assert from 'node:assert/strict'
    import { randomUUID } from 'node:crypto'
    import { readFileSync } from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    import { coordinate } from ${JSON.stringify(coordinatorUrl)}
    import { candidates } from ${JSON.stringify(candidatesUrl)}
    import { reservations } from ${JSON.stringify(queueUrl)}
    import { row } from ${JSON.stringify(mobileDataUrl)}

    const repo = ${JSON.stringify(repo)}
    const dbPath = ${JSON.stringify(dbPath)}
    const issueFile = ${JSON.stringify(join(home, 'issue'))}
    const baseSha = ${JSON.stringify(baseSha)}
    const landedSha = ${JSON.stringify(landedSha)}
    const batchHead = ${JSON.stringify(batchHead)}
    const recoverySha = ${JSON.stringify(recoverySha)}
    const landedAt = ${JSON.stringify(landedAt)}
    const issueDigest = ${JSON.stringify(issueDigest)}
    const sixConsumers = ${JSON.stringify(sixConsumers)}
    const authorMini = ${JSON.stringify(authorMini.slot)}
    const lin1 = ${JSON.stringify(lin1.slot)}
    const air1 = ${JSON.stringify(air1.slot)}
    const win1 = ${JSON.stringify(win1.slot)}

    const db = new DatabaseSync(dbPath)
    // Seed historical pre-landing 4-gate pass receipts BEFORE consumerVerificationRules existed.
    const legacyQ = candidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'], consumerRules: [] })
    const jobs = reservations(db, repo)
    const ticket = row({
      number: 1,
      title: 'Compiler feature',
      state: 'open',
      status: { name: 'Todo' },
      updated_at: '1',
      repository_url: 'https://api.github.com/repos/' + repo,
      labels: [{ name: 'bakery:ready' }],
      assignees: [],
      sub_issues_summary: { total: 0 },
      body: '\`\`\`bakery\\n{"paths":["packages/compiler/src/index.ts"],"devices":[],"dependsOn":[]}\\n\`\`\`',
    })
    const cl = jobs.claim([ticket], 1, authorMini, randomUUID(), '1', ticket.scope)
    const candId = legacyQ.submit(cl, landedSha, baseSha, { core: false, files: ['packages/compiler/src/index.ts'] })
    const batch = legacyQ.stageBatch({
      candidateIds: [candId],
      parent: baseSha,
      head: batchHead,
      commits: { [candId]: landedSha },
      core: false,
    })
    for (const [gate, slot, count] of [
      ['review', air1, 7],
      ['linux', lin1, 222],
      ['macos', air1, 240],
      ['windows', win1, 222],
    ]) {
      const chk = legacyQ.take(slot, randomUUID(), [gate])
      legacyQ.report(chk.agent, chk.fence, chk.head, 'pass', count, gate + ' passed pre-landing')
    }
    db.prepare('UPDATE candidate_batches SET payload=? WHERE repo=? AND id=?').run(
      JSON.stringify({ ...batch, state: 'landed', landedAt }),
      repo,
      batch.id,
    )
    const candRow = legacyQ.list().find((c) => c.id === candId)
    db.prepare('UPDATE candidates SET payload=? WHERE repo=? AND id=?').run(
      JSON.stringify({ ...candRow, state: 'complete', landedSha, landedAt }),
      repo,
      candId,
    )
    legacyQ.recordOriginalShaFailure(candId, landedSha, 'failed', ['Scaffold'])
    const receiptsBefore = JSON.stringify(legacyQ.receipts())

    // 1. Windows slot cannot forge macos gate consumer attestation via live coordinator!
    await assert.rejects(
      coordinate(
        'candidate_acceptance',
        {
          repo,
          number: 1,
          landed: landedSha,
          head: recoverySha,
          reverifyOnDescendant: true,
          gate: 'macos',
          verifiedConsumers: sixConsumers,
          count: 6,
          evidence: 'packages/compiler/test/starters.test.ts 6/6',
          issueDigest,
          stopped: true,
        },
        win1,
      ),
      /not authorized for gate "macos"/i,
    )

    // 2. Windows slot records general descendant acceptance cleanly and sees pending macos consumer requirement.
    const winRes = await coordinate(
      'candidate_acceptance',
      {
        repo,
        number: 1,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        count: 245,
        evidence: 'windows full suite 245/245 on 827be538',
        issueDigest,
        stopped: true,
      },
      win1,
    )
    assert.equal(winRes.accepted, true)
    assert.equal(winRes.pendingDescendantConsumerVerifications?.[0]?.gate, 'macos')

    // 3. verify_direct MUST fail closed until macOS slot attests the 6 starters on exact recoverySha!
    await assert.rejects(
      coordinate('verify_direct', { repo, number: 1, landed: landedSha, head: recoverySha, reverifyOnDescendant: true }),
      /Missing required consumer verification\\(s\\) on descendant SHA aaaaaaa: macos/i,
    )

    // 4. Enrolled non-author macOS slot (air-1) attests all 6 starters + required test citation on exact recoverySha.
    const macRes = await coordinate(
      'candidate_acceptance',
      {
        repo,
        number: 1,
        landed: landedSha,
        head: recoverySha,
        reverifyOnDescendant: true,
        gate: 'macos',
        verifiedConsumers: sixConsumers,
        count: 6,
        evidence: 'packages/compiler/test/starters.test.ts passed 6/6 on 827be538',
        issueDigest,
        stopped: true,
      },
      air1,
    )
    assert.equal(macRes.consumerVerificationRecorded, true)
    assert.equal(macRes.pendingDescendantConsumerVerifications, undefined)

    // 5. verify_direct now SUCCEEDS, publishes bakery:verified, and preserves historical receipts & failed SHA verbatim!
    const verified = await coordinate('verify_direct', {
      repo,
      number: 1,
      landed: landedSha,
      head: recoverySha,
      reverifyOnDescendant: true,
    })
    assert.equal(verified.workflow, 'verified')
    assert.equal(verified.separateDescendantProof, true)
    assert.equal(verified.originalShaState, 'failed')
    assert.equal(JSON.stringify(legacyQ.receipts()), receiptsBefore)
    const updatedIssue = JSON.parse(readFileSync(issueFile, 'utf8'))
    assert.ok(updatedIssue.labels.some((l) => l.name === 'bakery:verified'))

    db.close()
    console.log('LIVE_RETROACTIVE_DESCENDANT_CONSUMER_VERIFY_OK')
  `

  const out = execFileSync(process.execPath, ['--import', fixtureUrl, '--input-type=module', '-e', script], {
    env: {
      ...process.env,
      HOME: home,
      LOCALAPPDATA: home,
      BAKERY_COORDINATOR: repo,
      BAKERY_FLEET_FILE: fleetFile,
    },
    encoding: 'utf8',
  })
  assert.match(out, /LIVE_RETROACTIVE_DESCENDANT_CONSUMER_VERIFY_OK/)
})

test('official landed train pending tip (normal & repair via isOfficialTrainMergedSha): unlocks 4/4 pre-verification across live/cache board, candidate_status, CLI status, and candidate_take while preserving publicationHold, author isolation, and all fail-closed negative controls', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { DatabaseSync } = await import('node:sqlite')
  const { fleetSlots } = await import('../fleet.ts')

  const repo = 'org/repo'
  const { home } = workspace(t, repo, {
    directVerify: true,
    repairMode: 'direct',
    branch: 'main',
    trainPolicy: true,
    trainExecution: true,
    trainAuthorizedActors: ['reviewer-a'],
  })
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  const fleetFile = join(home, 'fleet.json')
  writeFileSync(
    fleetFile,
    JSON.stringify({
      repo,
      directory: join(home, 'unused.git'),
      remote: 'https://github.com/org/repo.git',
      target: 'main',
      gates: ['review', 'linux', 'macos', 'windows'],
    }),
  )
  const dbPath = join(data, 'coordination.sqlite')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const builder1 = slots.enroll({ name: 'mini-1', roles: ['build', 'review'] })
  const lin1 = slots.enroll({ name: 'lin-1', roles: ['linux'] })
  const air1 = slots.enroll({ name: 'air-1', roles: ['macos'] })
  const win1 = slots.enroll({ name: 'win-1', roles: ['windows'] })
  const air2 = slots.enroll({ name: 'air-2', roles: ['review'] })

  const oldBaseSha = '1000000000000000000000000000000000000000'
  const normalTrainTipSha = '2eb08e8800000000000000000000000000001702'
  const repairTrainTipSha = '3eb08e8800000000000000000000000000001703'
  const extTipSha = '9eb08e8800000000000000000000000000009999'
  const mismatchedSha = '8eb08e8800000000000000000000000000008888'
  const makeIssuePayload = (num: number, path: string) => ({
    number: num,
    title: `Issue #${num}`,
    state: 'open',
    updated_at: 'r1',
    repository_url: 'https://api.github.com/repos/org/repo',
    labels: [{ name: 'bakery:ready' }],
    assignees: [],
    sub_issues_summary: { total: 0 },
    body: '```bakery\n' + JSON.stringify({ paths: [path], devices: [], dependsOn: [] }) + '\n```',
  })
  const baseIssues = [
    makeIssuePayload(1664, 'src/a.ts'),
    makeIssuePayload(1665, 'src/old.ts'),
    makeIssuePayload(1666, 'src/r.ts'),
    makeIssuePayload(1667, 'src/ext.ts'),
  ]
  const stateFile = join(home, 'repair-pr.json')
  writeFileSync(
    stateFile,
    JSON.stringify({
      mainSha: normalTrainTipSha,
      mainConclusion: 'pending',
      openPulls: [],
      issues: baseIssues,
    }),
  )

  const fixtureUrl = new URL('./fixtures/github.ts', import.meta.url).href
  const cliMainPath = fileURLToPath(new URL('../cli/main.ts', import.meta.url))
  const coordinatorUrl = new URL('../coordinator.ts', import.meta.url).href
  const candidatesUrl = new URL('../candidates.ts', import.meta.url).href
  const landingUrl = new URL('../landing.ts', import.meta.url).href
  const queueUrl = new URL('../queue.ts', import.meta.url).href
  const fleetUrl = new URL('../fleet.ts', import.meta.url).href
  const trainWriterUrl = new URL('../trainWriter.ts', import.meta.url).href
  const mobileDataUrl = new URL('../src/mobileData.ts', import.meta.url).href

  const script = `
    import assert from 'node:assert/strict'
    import { execFileSync } from 'node:child_process'
    import { randomUUID } from 'node:crypto'
    import { writeFileSync } from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    import { coordinate } from ${JSON.stringify(coordinatorUrl)}
    import { candidates } from ${JSON.stringify(candidatesUrl)}
    import { integrate } from ${JSON.stringify(landingUrl)}
    import { reservations } from ${JSON.stringify(queueUrl)}
    import { recordObservedBoardContext } from ${JSON.stringify(fleetUrl)}
    import { activeTrainRun } from ${JSON.stringify(trainWriterUrl)}
    import { row } from ${JSON.stringify(mobileDataUrl)}

    const repo = ${JSON.stringify(repo)}
    const dbPath = ${JSON.stringify(dbPath)}
    const stateFile = ${JSON.stringify(stateFile)}
    const baseIssues = ${JSON.stringify(baseIssues)}
    const cliMainPath = ${JSON.stringify(cliMainPath)}
    const oldBaseSha = ${JSON.stringify(oldBaseSha)}
    const normalTrainTipSha = ${JSON.stringify(normalTrainTipSha)}
    const repairTrainTipSha = ${JSON.stringify(repairTrainTipSha)}
    const extTipSha = ${JSON.stringify(extTipSha)}
    const mismatchedSha = ${JSON.stringify(mismatchedSha)}
    const builder1 = ${JSON.stringify(builder1.slot)}
    const lin1 = ${JSON.stringify(lin1.slot)}
    const air1 = ${JSON.stringify(air1.slot)}
    const win1 = ${JSON.stringify(win1.slot)}
    const air2 = ${JSON.stringify(air2.slot)}

    const readCliStatus = () =>
      JSON.parse(execFileSync(process.execPath, [cliMainPath, 'status', repo], { env: process.env, encoding: 'utf8' }))

    const db = new DatabaseSync(dbPath)
    activeTrainRun(db, repo) // ensure train_runs table exists
    const q = candidates(db, repo, { gates: ['review', 'linux', 'macos', 'windows'] })
    const jobs = reservations(db, repo)
    const makeTicket = (number, path) =>
      row({
        number,
        title: 'Issue #' + number,
        state: 'open',
        status: { name: 'Todo' },
        updated_at: 'r1',
        repository_url: 'https://api.github.com/repos/' + repo,
        labels: [{ name: 'bakery:ready' }],
        assignees: [],
        sub_issues_summary: { total: 0 },
        body: '\`\`\`bakery\\n' + JSON.stringify({ paths: [path], devices: [], dependsOn: [] }) + '\\n\`\`\`',
      })

    // Seed direct candidate #1664 chained on normalTrainTipSha (2eb08e88).
    const t1664 = makeTicket(1664, 'src/a.ts')
    const c1664 = jobs.claim([t1664], 1664, builder1, randomUUID(), 'r1', t1664.scope)
    const head1664 = '7135898a00000000000000000000000000001664'
    const cand1664 = q.submit(c1664, head1664, normalTrainTipSha, { core: false, files: ['src/a.ts'] })
    q.stageBatch({ candidateIds: [cand1664], parent: normalTrainTipSha, head: head1664, commits: { [cand1664]: head1664 }, core: false })

    // === 1. Negative baseline (before exact landed train row exists: non-landed/mismatched train SHA) -> 3/4 held! ===
    db.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'aborted',
      JSON.stringify({ id: 1, trainNumber: 1700, repo, state: 'aborted', repair: false, mergeSha: normalTrainTipSha, riders: [] }),
      Date.now() - 20_000,
    )
    db.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'landed',
      JSON.stringify({ id: 2, trainNumber: 1701, repo, state: 'landed', repair: false, mergeSha: mismatchedSha, riders: [] }),
      Date.now() - 10_000,
    )
    recordObservedBoardContext(db, repo, { branch: 'main', mainSha: normalTrainTipSha, mainState: 'pending' })

    const preLin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1664 }, lin1)
    const preMac = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1664 }, air1)
    const preWin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1664 }, win1)
    assert.equal(preLin.check?.gate, 'linux')
    assert.equal(preMac.check?.gate, 'macos')
    assert.equal(preWin.check?.gate, 'windows')
    // 4th final gate (review) MUST wait when 2eb08e88 is NOT an exact landed official train mergeSha!
    const preRevWait = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1664 }, air2)
    assert.equal(preRevWait.next, 'wait', 'non-landed/mismatched SHA holds 4th final gate at 3/4')
    const preLiveBoard = await coordinate('next', { repo })
    const preB = preLiveBoard.recovery.candidates.batches.find((b) => b.head === head1664)
    assert.equal(preB?.holdReason, 'final_gate_awaits_main_ci')
    assert.equal(preB?.claimableGatesCount, 0)
    const preStatus = await coordinate('candidate_status', { repo })
    assert.ok(preStatus.metrics?.heldVerifications?.reasons?.includes('final_gate_awaits_main_ci'))
    const preCli = readCliStatus()
    assert.ok(preCli.metrics?.heldVerifications?.reasons?.includes('final_gate_awaits_main_ci'))

    // === 2. Record exact landed normal official train #1702 (mergeSha = 2eb08e88) -> 4/4 unlocked with 100% parity! ===
    db.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'landed',
      JSON.stringify({ id: 3, trainNumber: 1702, repo, state: 'landed', repair: false, mergeSha: normalTrainTipSha, riders: [] }),
      Date.now(),
    )
    const postLiveBoard = await coordinate('next', { repo })
    const postB = postLiveBoard.recovery.candidates.batches.find((b) => b.head === head1664)
    assert.equal(postB?.holdReason, undefined, 'live board unblocks 4th gate on landed official train pending tip')
    assert.equal(postB?.claimableGatesCount, 1, 'remaining 4th review gate is claimable')
    assert.equal(postB?.reservedFinalGateCount, undefined)
    assert.equal(postLiveBoard.recovery.saturation.laneScopes.writer.allowed, false, 'writerLane keeps landing strictly held while main CI pending')
    assert.ok(['held_main_pending', 'held_concurrency'].includes(postLiveBoard.recovery.saturation.laneScopes.writer.status))

    const postCachedBoard = await coordinate('next', { repo, mode: 'cache' })
    const postCachedB = postCachedBoard.recovery.candidates.batches.find((b) => b.head === head1664)
    assert.equal(postCachedB?.holdReason, undefined, 'cached board matches live board')
    assert.equal(postCachedB?.claimableGatesCount, 1)
    assert.equal(postCachedBoard.recovery.saturation.laneScopes.writer.allowed, false)
    assert.equal(postCachedBoard.recovery.saturation.laneScopes.writer.status, 'held_main_pending')
    assert.equal(postCachedBoard.recovery.saturation.laneScopes.writer.reason, 'waiting_on_official_train_main_ci')

    const postStatus = await coordinate('candidate_status', { repo })
    assert.equal(postStatus.metrics?.heldVerifications?.batches, 0, 'candidate_status agrees: 0 held batches')
    assert.equal(postStatus.metrics?.gates?.review?.runnableWaiting, 1)
    assert.equal(postStatus.metrics?.gates?.review?.heldWaiting, 0)

    const postCli = readCliStatus()
    assert.equal(postCli.metrics?.heldVerifications?.batches, 0, 'CLI status agrees: 0 held batches')
    assert.equal(postCli.metrics?.gates?.review?.runnableWaiting, 1)

    // Author slot (builder1, even with review role!) MUST STILL be rejected by author isolation!
    const authorRevAttempt = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1664 }, builder1)
    assert.equal(authorRevAttempt.next, 'wait', 'author slot cannot take 4th review gate even on official train pending tip')

    // Independent review slot air2 claims the 4th gate cleanly!
    const postRev = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1664 }, air2)
    assert.equal(postRev.check?.gate, 'review', 'independent air-2 claims 4th review gate on official train pending tip')

    // Complete all 4/4 gates -> landing.ts:publicationHold MUST STILL strictly hold landing while main CI is pending!
    for (const res of [preLin, preMac, preWin, postRev]) {
      q.report(res.check.agent, res.check.fence, res.check.head, 'pass', 1, 'passed')
    }
    let advanced = 0
    const mockGit = {
      exclusive: async (fn) => fn(),
      tip: () => normalTrainTipSha,
      cleanupStaleTmpPacks: () => {},
      ensureLocalCommit: () => {},
      anchorTip: () => {},
      prune: () => {},
      listCheckRefs: () => [],
      hasAncestor: (a, d) => a === d,
      advance: () => {
        advanced++
      },
    }
    const pubHold = await integrate(q, mockGit, async () => {}, {
      continuousLanding: true,
      targetChecks: async () => ({ sha: normalTrainTipSha, state: 'pending' }),
    })
    assert.equal(pubHold.next, 'wait', 'publicationHold MUST strictly block landing onto pending official train tip')
    assert.equal(pubHold.reason, 'target_ci')
    assert.equal(advanced, 0)

    // === 3. Negative control: old-base unchained batch (parent = oldBaseSha) MUST NOT get 4/4 bypass! ===
    const tOld = makeTicket(1665, 'src/old.ts')
    const cOld = jobs.claim([tOld], 1665, builder1, randomUUID(), 'r1', tOld.scope)
    const headOld = '7135898a00000000000000000000000000001665'
    const candOld = q.submit(cOld, headOld, oldBaseSha, { core: false, files: ['src/old.ts'] })
    q.stageBatch({ candidateIds: [candOld], parent: oldBaseSha, head: headOld, commits: { [candOld]: headOld }, core: false })
    for (const [slot, gate] of [[lin1, 'linux'], [air1, 'macos'], [win1, 'windows']]) {
      const ch = q.take(slot, randomUUID(), [gate], undefined, undefined, { targetHead: headOld })
      q.report(ch.agent, ch.fence, ch.head, 'pass', 1, 'ok')
    }
    const oldRevWait = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: headOld }, air2)
    assert.equal(oldRevWait.next, 'wait', 'unchained old-base batch MUST NOT receive official-train pending 4/4 bypass')

    // === 4. Official REPAIR train landed tip (repair = true, state = 'landed') ALSO unlocks 4/4 preverify! ===
    db.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'landed',
      JSON.stringify({ id: 4, trainNumber: 1703, repo, state: 'landed', repair: true, mergeSha: repairTrainTipSha, riders: [] }),
      Date.now(),
    )
    writeFileSync(stateFile, JSON.stringify({ mainSha: repairTrainTipSha, mainConclusion: 'pending', openPulls: [], issues: baseIssues }))
    recordObservedBoardContext(db, repo, { branch: 'main', mainSha: repairTrainTipSha, mainState: 'pending' })
    const t1666 = makeTicket(1666, 'src/r.ts')
    const c1666 = jobs.claim([t1666], 1666, builder1, randomUUID(), 'r1', t1666.scope)
    const head1666 = '7135898a00000000000000000000000000001666'
    const cand1666 = q.submit(c1666, head1666, repairTrainTipSha, { core: false, files: ['src/r.ts'] })
    q.stageBatch({ candidateIds: [cand1666], parent: repairTrainTipSha, head: head1666, commits: { [cand1666]: head1666 }, core: false })
    const rBoard = await coordinate('next', { repo })
    const rB = rBoard.recovery.candidates.batches.find((b) => b.head === head1666)
    assert.equal(rB?.claimableGatesCount, 4, 'official repair train pending tip unlocks 4/4 preverify on board')
    assert.equal(rB?.reservedFinalGateCount, undefined)
    const rLin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1666 }, lin1)
    const rMac = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1666 }, air1)
    const rWin = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1666 }, win1)
    const rRev = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1666 }, air2)
    assert.deepEqual([rLin.check?.gate, rMac.check?.gate, rWin.check?.gate, rRev.check?.gate], ['linux', 'macos', 'windows', 'review'])
    for (const res of [rLin, rMac, rWin, rRev]) q.report(res.check.agent, res.check.fence, res.check.head, 'released', 0, 'release')

    // === 5. Higher-priority negative controls on repairTrainTipSha ===
    // 5a. Active official train in flight -> active_train_in_flight takes precedence over 4/4 preverify!
    const activeRow = {
      id: 5,
      trainNumber: 1704,
      repo,
      baseSha: repairTrainTipSha,
      targetBranch: 'main',
      trainBranch: 'train/1704',
      trainHead: '5'.repeat(40),
      trainPullNumber: 1704,
      trainPullUrl: 'https://github.com/org/repo/pull/1704',
      repair: false,
      riders: [],
      state: 'checking',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    db.prepare('INSERT INTO train_runs(repo, state, payload, updated_at) VALUES(?,?,?,?)').run(
      repo,
      'checking',
      JSON.stringify(activeRow),
      Date.now(),
    )
    const activeTrainTake = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1666 }, lin1)
    assert.equal(activeTrainTake.next, 'wait', 'active official train blocks direct claims even on landed train tip')
    const activeTrainBoard = await coordinate('next', { repo })
    assert.equal(
      activeTrainBoard.recovery.candidates.batches.find((b) => b.head === head1666)?.holdReason,
      'active_train_in_flight',
    )
    db.prepare("UPDATE train_runs SET state='aborted', payload=? WHERE id=5").run(
      JSON.stringify({ ...activeRow, state: 'aborted' }),
    )

    // 5b. Active predecessorFailure -> blocks OS gates (only review allowed)!
    recordObservedBoardContext(db, repo, {
      branch: 'main',
      mainSha: repairTrainTipSha,
      mainState: 'pending',
      predecessorFailure: {
        sha: normalTrainTipSha,
        state: 'failed',
        failingChecks: ['Apple Host'],
        suspectIssues: [1702],
        affectedDescendants: [repairTrainTipSha],
        detectedAt: Date.now(),
      },
    })
    const predLinWait = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1666 }, lin1)
    assert.equal(predLinWait.next, 'wait', 'predecessorFailure blocks linux gate even on official train tip')
    const predRevOk = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1666 }, air2)
    assert.equal(predRevOk.check?.gate, 'review', 'predecessorFailure keeps independent review runnable')
    q.report(predRevOk.check.agent, predRevOk.check.fence, predRevOk.check.head, 'released', 0, 'release')
    recordObservedBoardContext(db, repo, { branch: 'main', mainSha: repairTrainTipSha, mainState: 'pending', predecessorFailure: null })

    // 5c. Failed main -> main_ci_failed blocks ALL normal gates (including review)!
    writeFileSync(stateFile, JSON.stringify({ mainSha: repairTrainTipSha, mainConclusion: 'failure', openPulls: [], issues: baseIssues }))
    const failRevWait = await coordinate('candidate_take', { repo, requestId: randomUUID(), head: head1666 }, air2)
    assert.equal(failRevWait.next, 'wait', 'failed main blocks all normal gates even on official train tip')

    // 5d. External pending tip (extTipSha not in train_runs) -> strictly 3/4 held!
    writeFileSync(stateFile, JSON.stringify({ mainSha: extTipSha, mainConclusion: 'pending', openPulls: [], issues: baseIssues }))
    const tExt = makeTicket(1667, 'src/ext.ts')
    const cExt = jobs.claim([tExt], 1667, builder1, randomUUID(), 'r1', tExt.scope)
    const headExt = '7135898a00000000000000000000000000001667'
    const candExt = q.submit(cExt, headExt, extTipSha, { core: false, files: ['src/ext.ts'] })
    q.stageBatch({ candidateIds: [candExt], parent: extTipSha, head: headExt, commits: { [candExt]: headExt }, core: false })
    const extBoard = await coordinate('next', { repo })
    const extB = extBoard.recovery.candidates.batches.find((b) => b.head === headExt)
    assert.equal(extB?.claimableGatesCount, 3, 'external pending tip reserves 4th final gate (3/4)')
    assert.equal(extB?.reservedFinalGateCount, 1)

    db.close()
    console.log('LIVE_OFFICIAL_TRAIN_PENDING_PREVERIFY_OK')
  `

  const out = execFileSync(process.execPath, ['--import', fixtureUrl, '--input-type=module', '-e', script], {
    env: {
      ...process.env,
      HOME: home,
      LOCALAPPDATA: home,
      BAKERY_COORDINATOR: repo,
      BAKERY_FLEET_FILE: fleetFile,
    },
    encoding: 'utf8',
  })
  assert.match(out, /LIVE_OFFICIAL_TRAIN_PENDING_PREVERIFY_OK/)
})

test('live coordinator preflight surfaces policySourceDrift and fleetParseError and gates all readiness flags', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { DatabaseSync } = await import('node:sqlite')
  const { pathToFileURL } = await import('node:url')
  const { resolve } = await import('node:path')
  const { fleetSlots, recordWriterHeartbeat } = await import('../fleet.ts')

  const repo = 'acme/preflight-drift'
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

  const { home } = workspace(t, repo, {
    branch: 'main',
    trainPolicy: true,
    trainExecution: true,
    trainApprovalMode: 'independent_subagent',
    trainReviewerSlots: ['win-1'],
    repairAuditorSlots: ['air-1'],
    trainMergeMethod: 'squash',
    repairMode: 'direct',
    directVerify: true,
    consumerVerificationRules: [ruleA, ruleB],
  })
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  mkdirSync(join(data, 'fleet'), { recursive: true })
  const defaultFleetPath = join(data, 'fleet', 'fleet.json')

  const dbPath = join(data, 'coordination.sqlite')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  slots.enroll({ name: 'win-1', roles: ['review', 'windows'], device: 'win-box' })
  slots.enroll({ name: 'air-1', roles: ['audit', 'macos'], device: 'air-box' })
  recordWriterHeartbeat(db, repo, {
    instanceId: 'writer-test-1',
    watch: true,
    directLanding: true,
    trainPolicy: true,
    trainExecution: true,
    trainWriterAuth: 'local_gh',
    trainWriterVerified: true,
    installationTrainEnabled: false,
    buildId: 'test-build',
    lastOutcome: 'idle',
  })

  const mainSha = '2000000000000000000000000000000000000001'
  writeFileSync(
    join(home, 'repair-pr.json'),
    JSON.stringify({
      mainSha,
      mainConclusion: 'success',
      openPulls: [],
      issues: [],
    }),
  )
  const fixtureUrl = new URL('./fixtures/github.ts', import.meta.url).href
  const coordUrl = pathToFileURL(resolve('coordinator.ts')).href
  const policyUrl = pathToFileURL(resolve('repoPolicy.ts')).href

  const script = `
    import assert from 'node:assert/strict'
    import { writeFileSync } from 'node:fs'
    import { coordinate } from ${JSON.stringify(coordUrl)}
    import { clearRepoPolicyCache } from ${JSON.stringify(policyUrl)}

    const repo = ${JSON.stringify(repo)}
    const fleetPath = ${JSON.stringify(defaultFleetPath)}
    const ruleA = ${JSON.stringify(ruleA)}
    const ruleB = ${JSON.stringify(ruleB)}

    // 1. Aligned fleet.json -> no drift, readiness flags reflect healthy prerequisites.
    writeFileSync(fleetPath, JSON.stringify({ repo, branch: 'main', consumerVerificationRules: [ruleA, ruleB] }))
    clearRepoPolicyCache()
    const aligned = await coordinate('preflight', { repo })
    assert.equal(aligned.policySourceDrift.hasDrift, false)
    assert.equal(aligned.policySourceDrift.fleetSource, 'default_data_dir')
    assert.equal(aligned.readyForFutureDirectRepair, true)
    assert.equal(aligned.readyForIndependentSubagentAttestation, true)

    // 2. Drifted consumerVerificationRules in default_data_dir fleet.json (BAKERY_FLEET_FILE unset!) ->
    //    preflight surfaces policy_source_drift:consumerVerificationRules AND gates ALL readiness flags to false!
    writeFileSync(fleetPath, JSON.stringify({ repo, branch: 'main', consumerVerificationRules: [ruleA] }))
    clearRepoPolicyCache()
    const drifted = await coordinate('preflight', { repo })
    assert.equal(drifted.policySourceDrift.hasDrift, true)
    assert.equal(drifted.policySourceDrift.fleetSource, 'default_data_dir')
    assert.deepEqual(drifted.policySourceDrift.driftedKeys, ['consumerVerificationRules'])
    assert.ok(drifted.blockingGaps.includes('policy_source_drift:consumerVerificationRules'))
    assert.ok(drifted.nextSteps.some((s) => /Policy source drift detected.*consumerVerificationRules/.test(s)))
    assert.equal(drifted.readyForAutoTrain, false)
    assert.equal(drifted.readyForIndependentSubagentAttestation, false)
    assert.equal(drifted.readyForFutureDirectRepair, false)

    // 3. Matching-repo invalid schema in default_data_dir fleet.json -> fleetParseError + blockingGap + nextSteps + readiness false!
    writeFileSync(fleetPath, JSON.stringify({ repo, trainMaxSize: 'bad-schema' }))
    clearRepoPolicyCache()
    const badSchema = await coordinate('preflight', { repo })
    assert.equal(badSchema.policySourceDrift.fleetParseError, true)
    assert.equal(badSchema.policySourceDrift.fleetSource, 'default_data_dir')
    assert.ok(badSchema.blockingGaps.includes('fleet_policy_file_unreadable'))
    assert.ok(badSchema.nextSteps.some((s) => /failed JSON or schema validation/.test(s)))
    assert.equal(badSchema.readyForAutoTrain, false)
    assert.equal(badSchema.readyForIndependentSubagentAttestation, false)
    assert.equal(badSchema.readyForFutureDirectRepair, false)

    console.log('LIVE_PREFLIGHT_POLICY_DRIFT_OK')
  `

  const cleanEnv = { ...process.env }
  delete cleanEnv.BAKERY_FLEET_FILE
  delete cleanEnv.BAKERY_REPO_POLICY_FILE
  const out = execFileSync(process.execPath, ['--import', fixtureUrl, '--input-type=module', '-e', script], {
    env: {
      ...cleanEnv,
      HOME: home,
      LOCALAPPDATA: home,
      BAKERY_COORDINATOR: repo,
    },
    encoding: 'utf8',
  })
  assert.match(out, /LIVE_PREFLIGHT_POLICY_DRIFT_OK/)
})
