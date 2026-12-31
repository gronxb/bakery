import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { plan, pullLinks, reservations } from '../queue.ts'
import { ticket } from '../src/issues.ts'
import { designated, ensureLabels, definitions } from '../labels.ts'
import { gate } from '../delivery.ts'

function task(number: number, path: string, device = '', dependsOn: number[] = []) {
  return ticket({
    number,
    url: 'issue/' + number,
    title: 'Job ' + number,
    state: 'OPEN',
    updatedAt: 'r1',
    labels: { nodes: [{ name: 'bakery:ready' }] },
    assignees: { nodes: [] },
    subIssues: { totalCount: 0 },
    repository: { nameWithOwner: 'org/repo' },
    body:
      '```bakery\n' + JSON.stringify({ paths: [path], devices: device ? [device] : [], dependsOn }) + '\n```',
  })
}

test('parallel work respects directory boundaries, exclusive devices, unknown scopes and unverified dependencies', () => {
  const rows = [
    task(1, 'src', 'iphone'),
    task(2, 'src/a.ts'),
    task(3, 'lib', 'iphone'),
    task(4, 'src2'),
    task(5, 'web', '', [9]),
    task(6, '*'),
  ]
  const result = plan(rows, [], 8)
  assert.deepEqual(
    result.ready.map((i) => i.number),
    [1, 4],
  )
  assert.deepEqual(
    result.held.map((i) => i.reason),
    ['scope #1', 'scope #1', 'dependency #9', 'declare_scope'],
  )
  assert.equal(
    plan(
      [...rows, { ...task(9, 'x'), group: 'Closed' as const, workflow: 'verified' as const }],
      [],
      8,
    ).ready.at(-1).number,
    5,
  )
})

test('two agents cannot own the same scope, retries reuse the fence, stale releases fail and timeout requires reconciliation', (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const db = new DatabaseSync(':memory:')
  const a = reservations(db, 'org/repo'),
    b = reservations(db, 'ORG/repo')
  const rows = [task(1, 'file'), task(2, 'file'), task(3, 'lib')]
  assert.throws(() => a.claim(rows, 1, 'a', 'old', 'r0', rows[0].scope), /stale/)
  const job = a.claim(rows, 1, 'a', 'key', 'r1', rows[0].scope)
  assert.deepEqual(b.claim(rows, 1, 'a', 'key', 'r1', rows[0].scope), job)
  assert.throws(() => b.claim(rows, 2, 'b', 'other', 'r1', rows[0].scope), /unavailable/)
  const conflict = { ...task(9, 'file'), group: 'Active' as const, stage: 'In Progress' }
  assert.throws(() => a.claim([...rows, conflict], 1, 'a', 'key', 'r1', rows[0].scope), /conflicted/)
  assert.throws(() => a.finish(1, job.fence, false, [task(1, 'different')]), /conflicted/)
  const next = a.finish(1, job.fence, false, rows)
  assert.throws(() => a.claim(rows, 1, 'a', 'key', 'r1', rows[0].scope), /Spent/)
  assert.ok('fence' in next)
  assert.throws(() => a.finish(1, job.fence, true), /Stale/)
  t.mock.timers.tick(901000)
  assert.throws(() => b.claim(rows, 1, 'b', 'retry', 'r1', rows[0].scope), /unavailable/)
  assert.throws(() => a.finish(1, next.fence, false), /Stale/)
  a.finish(1, next.fence, true)
  assert.throws(() => a.claim(rows, 1, 'a', 'key', 'r1', rows[0].scope), /Spent/)
  assert.equal(b.claim(rows, 1, 'b', 'retry', 'r1', rows[0].scope).owner, 'b')
  db.close()
})

test('label setup leaves existing labels unchanged and retries without duplicates', async () => {
  const existing = [
    { name: 'BAKERY:READY', color: 'custom' },
    { name: 'queue: approved', color: 'other' },
  ]
  const get = async () => existing
  const post = async (path: string, body: { name: string; color: string }) => {
    assert.equal(path, 'repos/org/repo/labels')
    existing.push(body)
  }
  assert.equal((await ensureLabels('org/repo', get)).missing.length, definitions.length - 1)
  await ensureLabels('org/repo', get, post)
  assert.deepEqual((await ensureLabels('org/repo', get, post)).ensured, [])
  assert.equal(existing.length, definitions.length + 1)
  assert.equal(existing[0].color, 'custom')
})

test('green checks alone never grant merge authority, stale and self reviews cannot approve a new head', async () => {
  let head = 'h2',
    base = 'base',
    reviewer = 'author',
    reviewed = 'h2',
    move = false,
    conclusion = 'success'
  const get = async (path: string) => {
    if (path.endsWith('/repo')) return { default_branch: 'main' }
    if (path.includes('/branches/')) return { commit: { sha: base } }
    if (path.includes('/reviews?'))
      return [{ user: { login: reviewer }, state: 'APPROVED', commit_id: reviewed }]
    if (path.includes('/check-runs')) {
      if (move) base = 'changed'
      return { total_count: 1, check_runs: [{ name: 'test', conclusion }] }
    }
    if (path.includes('/status?')) return { total_count: 0, statuses: [] }
    return {
      state: 'open',
      head: { sha: head },
      base: { ref: 'main' },
      mergeable: true,
      user: { login: 'author' },
    }
  }
  const check = () => gate(get, 'org/repo', 3)
  assert.equal((await check()).next, 'request_review')
  reviewer = 'peer'
  assert.equal((await check()).next, 'verify_integration_on_current_base')
  assert.equal((await check()).canMerge, false)
  head = 'h3'
  assert.equal((await check()).next, 'request_review')
  conclusion = 'cancelled'
  assert.equal((await check()).next, 'restore_main_ci')
  move = true
  assert.equal((await check()).next, 'refresh')
})

test('a repository elects only one installation, including when markers span pages', async () => {
  const a = 'bakery:coordinator:a',
    b = 'bakery:coordinator:b'
  const get = async () => [{ name: a }]
  assert.equal(await designated('org/repo', get, a), true)
  assert.equal(await designated('org/repo', get, b), false)
  assert.equal(await designated('org/repo', async () => [], a), false)
  const split = async (path: string) =>
    path.endsWith('page=1') ? [{ name: a }, ...Array(99).fill({ name: 'other' })] : [{ name: b }]
  assert.equal(await designated('org/repo', split, a), false)
})

import { dashboard } from '../coordinator.ts'
import { frame } from '../swarm.ts'

test('swarm bounds the wave and withholds writers on observer hosts and stale snapshots', () => {
  const rows = [task(1, 'src'), task(2, 'src/a.ts'), task(3, 'docs')]
  const delivery = {
    branch: 'main',
    main: { sha: 'base', state: 'passed', problems: [], count: 1 },
    pulls: [],
    truncated: false,
  }
  const board = dashboard('org/repo', 'local-coordinator-only', delivery, rows, [], 8)
  const brief = frame(board, 1)
  assert.deepEqual(
    brief.briefs.map((b) => b.kind === 'candidate' && [b.kind, b.number, b.claimRequired]),
    [['candidate', 1, true]],
  )
  // Frame limit cap is separated from incomplete GitHub board truncation (consistent with next/team).
  assert.equal(brief.truncated, false)
  assert.equal(brief.boardTruncated, false)
  assert.equal(brief.briefsTruncated, true)
  assert.equal(brief.totalBriefs, 2)
  const truncatedBoard = dashboard(
    'org/repo',
    'local-coordinator-only',
    { ...delivery, truncated: true },
    rows,
    [],
    8,
  )
  const truncatedFrame = frame(truncatedBoard, 8)
  assert.equal(truncatedFrame.truncated, true)
  assert.equal(truncatedFrame.boardTruncated, true)
  assert.equal(truncatedFrame.briefsTruncated, false)
  const observer = frame({ ...board, authority: 'recommendation-only' }, 8)
  assert.deepEqual(
    observer.briefs.map((b) => b.kind === 'triage' && [b.number, b.readOnly]),
    [
      [1, true],
      [3, true],
    ],
  )
  const offline = frame(
    {
      ...board,
      stale: true,
      authority: 'offline',
      error: 'offline',
      truncated: false,
      ready: [],
      held: [],
      pulls: [],
      reservations: [],
    },
    8,
  )
  assert.deepEqual(offline.briefs, [])
})

test('rejects a stale brief when the scope moves within the same GitHub timestamp', () => {
  const db = new DatabaseSync(':memory:')
  const queue = reservations(db, 'org/repo')
  const brief = task(1, 'src')
  const rows = [task(1, 'lib'), task(2, 'src')]
  assert.throws(() => queue.claim(rows, 1, 'a', 'first', brief.revision, brief.scope), /stale/)
  assert.equal(queue.claim(rows, 2, 'b', 'second', 'r1', rows[1].scope).owner, 'b')
  assert.deepEqual(
    queue.list().map((c) => c.number),
    [2],
  )
  db.close()
})

test('the planner ranks published priority labels regardless of prefix and holds interrupted replacements', () => {
  const rows = [
    { ...task(1, 'a'), priority: 'P2' },
    { ...task(2, 'b'), priority: 'Priority: p0' },
    { ...task(3, 'c'), priority: 'P0 / P3' },
  ]
  const wave = plan(rows, [], 3)
  assert.deepEqual(
    wave.ready.map((r) => r.number),
    [2, 1],
  )
  assert.equal(wave.held[0].reason, 'conflicting_priorities')
})

import { overview } from '../delivery.ts'

test('an unlinked parent PR comes first and its stacked child holds linked work across pages', async () => {
  const get = async (path: string) => {
    if (path.endsWith('/repo')) return { default_branch: 'main' }
    if (path.includes('/branches/')) return { commit: { sha: 'base' } }
    if (path.includes('/check-runs'))
      return { total_count: 1, check_runs: [{ name: 'build', conclusion: 'success' }] }
    return { total_count: 0, statuses: [] }
  }
  const delivery = await overview(get, 'org/repo', async (_, cursor) => {
    const parent = !!cursor
    const number = parent ? 12 : 13
    const node = {
      number,
      title: 'Change',
      url: 'pr/' + number,
      isDraft: false,
      headRefOid: 'h' + number,
      baseRefOid: parent ? 'base' : 'h12',
      baseRefName: parent ? 'main' : 'feature',
      headRefName: parent ? 'feature' : 'child',
      labels: { nodes: [] },
      closingIssuesReferences: {
        pageInfo: { hasNextPage: false },
        nodes: parent
          ? []
          : [
              { number: 1, repository: { nameWithOwner: 'org/repo' } },
              { number: 2, repository: { nameWithOwner: 'other/repo' } },
            ],
      },
      commits: {
        nodes: [
          {
            commit: {
              oid: parent ? 'h12' : 'stale',
              statusCheckRollup: {
                state: 'FAILURE',
                contexts: { nodes: [{ name: 'mac', conclusion: 'FAILURE' }] },
              },
            },
          },
        ],
      },
    }
    return { pullRequests: { nodes: [node], pageInfo: { hasNextPage: !parent, endCursor: 'next' } } }
  })
  const board = dashboard(
    'org/repo',
    'local-coordinator-only',
    delivery,
    [task(1, 'src'), task(2, 'docs'), task(3, 'src/lib')],
    [],
    8,
  )
  assert.deepEqual(
    board.pulls.map((p) => p.number),
    [12, 13],
  )
  assert.deepEqual(board.pulls[0].failedChecks, ['mac'])
  assert.deepEqual(board.pulls[1].dependsOn, [12])
  assert.equal(board.pulls[1].ci, 'UNKNOWN')
  assert.deepEqual(
    board.ready.map((i) => i.number),
    [2],
  )
  assert.deepEqual(
    board.held.map((i) => i.reason),
    ['PR #13', 'scope #1'],
  )
  const briefs = frame(board, 3).briefs
  assert.deepEqual(
    briefs.map((b) => [b.kind, b.base]),
    [
      ['inspect_pull', 'base'],
      ['candidate', 'base'],
      ['inspect_pull', 'h12'],
    ],
  )
  assert.equal(board.canMerge, false)
})

test('a newly opened PR holds overlapping claims, retries and renewals while unrelated work continues', () => {
  const db = new DatabaseSync(':memory:')
  const queue = reservations(db, 'org/repo')
  const rows = [task(1, 'src/a'), task(2, 'docs'), task(3, 'src')]
  const first = queue.claim(rows, 1, 'agent', 'request', 'r1', rows[0].scope)
  const linked = new Map([[3, { direct: [101], possible: [] }]])
  assert.throws(() => queue.claim(rows, 1, 'agent', 'request', 'r1', rows[0].scope, linked), /conflicted/)
  assert.throws(() => queue.finish(1, first.fence, false, rows, linked), /conflicted/)
  queue.finish(1, first.fence, true)
  assert.throws(() => queue.claim(rows, 1, 'next', 'second', 'r1', rows[0].scope, linked), /unavailable/)
  assert.equal(queue.claim(rows, 2, 'next', 'third', 'r1', rows[1].scope, linked).number, 2)
  db.close()
})

test('a stack target advancing during review invalidates the gate even on a stable main', async () => {
  let target = 'a'
  const result = await gate(
    async (path) => {
      if (path.endsWith('/repo')) return { default_branch: 'main' }
      if (path.includes('/branches/'))
        return { commit: { sha: path.endsWith('/branches/main') ? 'main' : target } }
      if (path.includes('/reviews?')) return []
      if (path.includes('/check-runs')) {
        target = 'b'
        return { total_count: 0, check_runs: [] }
      }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      return { head: { sha: 'h' }, base: { ref: 'feature', sha: target }, state: 'open' }
    },
    'org/repo',
    10,
  )
  assert.equal(result.target.sha, 'a')
  assert.equal(result.next, 'refresh')
})

test('a PR touching a shared declaration holds the issue without claiming to implement it', () => {
  const rows = [task(1, 'src/index.d.ts')]
  const overlap = { number: 12, issues: [], files: ['src/index.d.ts'] }
  const linked = { number: 15, issues: [1], files: ['src/index.d.ts'] }
  const board = plan(rows, [], 2, pullLinks([overlap], rows))
  assert.deepEqual(board.ready, [])
  assert.equal(board.held[0].reason, 'Check overlap with PR #12')
  assert.equal(plan(rows, [], 2, pullLinks([overlap, linked], rows)).held[0].reason,
    'PR #15 · Check overlap with PR #12')
})
