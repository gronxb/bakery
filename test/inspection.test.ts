import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { inspections } from '../inspection.ts'

const live = { number: 11, head: 'head', base: 'main' }
const request = { ...live, owner: 'a', requestId: 'first' }
const other = { ...live, owner: 'b', requestId: 'second' }

test('two leads cannot reserve the same PR, and a lost response can be retried safely', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const a = inspections(db, 'org/project')
  const b = inspections(db, 'ORG/PROJECT')
  const job = a.claim(request, live)
  assert.deepEqual(b.claim(request, live), job)
  assert.throws(() => b.claim(other, live))
  assert.throws(() => b.claim({ ...other, requestId: 'first' }, live))
  const separate = { ...live, number: 12 }
  b.claim({ ...other, ...separate }, separate)
  assert.equal(a.list().length, 2)
  for (const item of a.list()) {
    assert.ok(!('fence' in item))
    assert.ok(!('requestId' in item))
  }
  const done = {
    number: 11,
    fence: job.fence,
    stopped: true,
    outcome: 'inspected',
    evidence: 'CI red',
  } as const
  assert.throws(() => a.finish(done))
  assert.throws(() => a.finish({ ...done, evidence: ' ' }, live))
  const result = a.finish(done, live)
  assert.equal(result.outcome, 'inspected')
  assert.deepEqual(b.finish(done, live), result)
  assert.throws(() => b.finish({ ...done, evidence: 'CI green' }, live))
  assert.throws(() => a.claim(request, live))
})

test('changing either SHA holds the old worker until explicit stop, including after timeout', (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = inspections(db, 'org/project')
  const job = queue.claim(request, live)
  const done = {
    number: 11,
    fence: job.fence,
    stopped: true,
    outcome: 'blocked',
    evidence: 'test failed',
  } as const
  for (const next of [
    { ...live, head: 'new' },
    { ...live, base: 'new' },
  ]) {
    assert.throws(() => queue.finish(done, next))
    assert.throws(() => queue.claim(request, next))
    assert.throws(() => queue.claim({ ...other, ...next }, next))
  }
  t.mock.timers.tick(900001)
  assert.throws(() => queue.claim(request, live))
  assert.throws(() => queue.claim(other, live))
  assert.throws(() => queue.finish(done, live))
  assert.equal(queue.list()[0].outcome, 'active')
  queue.finish({ number: 11, fence: job.fence, stopped: true, outcome: 'released' })
  assert.deepEqual(queue.list(), [])
  const replacement = queue.claim(other, live)
  assert.throws(() => queue.finish(done, live))
  queue.finish({ ...done, fence: replacement.fence }, live)
  assert.equal(queue.list()[0].outcome, 'blocked')
})

test('blocked work permits deliberate retry while a completed inspection suppresses the same pair for the lease', (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = inspections(db, 'org/project')
  const first = queue.claim(request, live)
  const stopped = { number: 11, stopped: true, evidence: 'Reviewed exact head' } as const
  queue.finish({ ...stopped, fence: first.fence, outcome: 'blocked' }, live)
  assert.throws(() => queue.claim(request, live), /Spent/)
  const retry = queue.claim(other, live)
  queue.finish({ ...stopped, fence: retry.fence, outcome: 'inspected' }, live)
  assert.equal(queue.list().length, 1)
  const next = { ...other, requestId: 'third' }
  assert.throws(() => queue.claim(next, live), /already inspected/)
  t.mock.timers.tick(900001)
  const fresh = queue.claim(next, live)
  queue.finish({ ...stopped, fence: fresh.fence, outcome: 'inspected' }, live)
  const changed = { ...live, base: 'updated' }
  queue.claim({ ...other, ...changed, requestId: 'fourth' }, changed)
  assert.equal(queue.list()[0].base, changed.base)
})

test('a lost claim followed by a new commit allows release only by the original stopped request', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = inspections(db, 'org/repo')
  queue.claim(request, live)
  const next = { ...live, head: 'updated' }
  assert.throws(() => queue.claim(request, next))
  const release = { ...request, stopped: true, outcome: 'released' } as const
  assert.throws(() => queue.finish({ ...release, owner: 'b' }))
  assert.throws(() => queue.finish({ ...release, requestId: 'wrong' }))
  assert.throws(() => queue.finish({ ...release, outcome: 'inspected', evidence: 'pass' }, live))
  assert.equal(queue.finish(release).outcome, 'released')
  const newClaim = queue.claim({ ...other, ...next }, next)
  assert.ok(newClaim.fence)
  assert.throws(() => queue.finish(release))
})

test('scoped PR edit reservations serialize overlapping writes, enforce fast-forward newHead, and block self-review', async (t) => {
  const { reservations, plan, pathWithinScope, normalizeEditPaths } = await import('../queue.ts')
  const { candidates } = await import('../candidates.ts')
  const { row } = await import('../src/mobileData.ts')

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/widget'
  const ledger = inspections(db, repo)
  const jobs = reservations(db, repo)
  const directQueue = candidates(db, repo, { gates: ['review'] })

  const head1 = '1'.repeat(40)
  const head2 = '2'.repeat(40)
  const base1 = 'a'.repeat(40)
  const base2 = 'b'.repeat(40)

  // Path normalization rejects unsafe / wildcard / empty / dot / duplicate-slash paths fail-closed.
  assert.throws(() => normalizeEditPaths([]))
  assert.throws(() => normalizeEditPaths(['../secret']))
  assert.throws(() => normalizeEditPaths(['/etc/passwd']))
  assert.throws(() => normalizeEditPaths(['tools/*']))
  assert.throws(() => normalizeEditPaths(['tools/./a.ts']))
  assert.throws(() => normalizeEditPaths(['tools//a.ts']))
  assert.throws(() => normalizeEditPaths(['././']))
  assert.deepEqual(normalizeEditPaths(['././tools/ci-exceptions.json/', 'src/b.ts']), [
    'src/b.ts',
    'tools/ci-exceptions.json',
  ])
  assert.equal(pathWithinScope('tools/ci-exceptions.json', ['tools/ci-exceptions.json']), true)
  assert.equal(pathWithinScope('tools/sub/a.ts', ['tools']), true)
  assert.equal(pathWithinScope('tools-other/a.ts', ['tools']), false)
  assert.equal(pathWithinScope('tools', ['tools/ci-exceptions.json']), false)

  // First: read-only inspection finds blocker -> finishes blocked.
  const prLive = {
    number: 1578,
    head: head1,
    base: base1,
    target: 'main',
    headRef: 'fix/markdown',
    author: 'alice',
  }
  const insp = ledger.claim({ ...prLive, owner: 'reviewer-1@slot', requestId: 'insp-1' }, prLive)
  assert.throws(
    () =>
      ledger.finish(
        { number: 1578, fence: insp.fence, stopped: true, outcome: 'updated', newHead: head2, evidence: 'nope' },
        { ...prLive, head: head2 },
      ),
    /Read-only PR inspection cannot record an update/,
  )
  ledger.finish(
    { number: 1578, fence: insp.fence, stopped: true, outcome: 'blocked', evidence: 'Remove stale exception entry' },
    prLive,
  )

  // Claim scoped edit reservation on PR #1578.
  const editReq = {
    ...prLive,
    mode: 'edit' as const,
    owner: 'editor-1@slot',
    requestId: 'edit-1',
    paths: ['tools/ci-exceptions.json'],
  }
  const editClaim = ledger.claim(editReq, prLive)
  assert.equal(editClaim.mode, 'edit')
  assert.deepEqual(editClaim.paths, ['tools/ci-exceptions.json'])
  // Idempotent retry returns the same fence.
  assert.deepEqual(ledger.claim(editReq, prLive), editClaim)
  // Competing PR edit on overlapping path fails closed.
  const prOther = { ...prLive, number: 1579, headRef: 'fix/other' }
  assert.throws(
    () =>
      ledger.claim(
        { ...prOther, mode: 'edit', owner: 'editor-2@slot', requestId: 'edit-2', paths: ['tools'] },
        prOther,
      ),
    /overlaps active PR #1578 edit reservation/,
  )

  // Overlapping backlog issue is held by active PR edit in plan() AND rejected atomically in reservations.claim().
  const issueRow = row({
    number: 901,
    title: 'Touch exceptions',
    state: 'open',
    status: { name: 'Todo' },
    updated_at: 'r1',
    repository_url: 'https://api.github.com/repos/' + repo,
    labels: [{ name: 'bakery:ready' }],
    assignees: [],
    sub_issues_summary: { total: 0 },
    body: '```bakery\n{"paths":["tools/ci-exceptions.json"]}\n```',
  })
  const planned = plan([issueRow], [], 4, new Map(), [{ number: 1578, paths: ['tools/ci-exceptions.json'] }])
  assert.equal(planned.ready.length, 0)
  assert.equal(planned.held[0].reason, 'pr_edit #1578')
  assert.throws(
    () => jobs.claim([issueRow], 901, 'builder-1@slot', 'issue-req-1', 'r1', issueRow.scope!),
    /Work is stale or unavailable/,
  )

  // Edit reservation cannot record an inspection verdict, nor finish without a fresh 40-hex newHead.
  assert.throws(
    () =>
      ledger.finish(
        { number: 1578, fence: editClaim.fence, stopped: true, outcome: 'inspected', evidence: 'ok' },
        prLive,
      ),
    /cannot record an inspection verdict/,
  )
  assert.throws(
    () =>
      ledger.finish(
        { number: 1578, fence: editClaim.fence, stopped: true, outcome: 'updated', newHead: head1, evidence: 'unchanged' },
        prLive,
      ),
    /Fresh fast-forward PR head/,
  )

  // Complete edit with fast-forward head2 (even if main moved base1 -> base2 during edit).
  const updated = ledger.finish(
    {
      number: 1578,
      fence: editClaim.fence,
      stopped: true,
      outcome: 'updated',
      newHead: head2,
      evidence: 'Removed stale exception entry; tests 6/6 pass',
    },
    { ...prLive, head: head2, base: base2 },
  )
  assert.equal(updated.outcome, 'updated')
  assert.equal(updated.newHead, head2)
  assert.equal(updated.updatedBase, base2)
  // Idempotent finish retry returns the exact same record.
  assert.deepEqual(
    ledger.finish(
      {
        number: 1578,
        fence: editClaim.fence,
        stopped: true,
        outcome: 'updated',
        newHead: head2,
        evidence: 'Removed stale exception entry; tests 6/6 pass',
      },
      { ...prLive, head: head2, base: base2 },
    ),
    updated,
  )

  // After edit finishes: editor CANNOT self-inspect head2 (including case variants), while independent reviewer CAN.
  // Even after another reviewer claims and releases on head2, self-inspection by the editor stays blocked!
  const prUpdatedLive = { ...prLive, head: head2, base: base2 }
  assert.throws(
    () => ledger.claim({ ...prUpdatedLive, owner: 'editor-1@other-session', requestId: 'self-insp' }, prUpdatedLive),
    /Editor cannot self-inspect an updated PR revision/,
  )
  assert.throws(
    () => ledger.claim({ ...prUpdatedLive, owner: 'EDITOR-1', requestId: 'self-insp-case' }, prUpdatedLive),
    /Editor cannot self-inspect an updated PR revision/,
  )
  const indepInsp = ledger.claim(
    { ...prUpdatedLive, owner: 'reviewer-2@slot', requestId: 'indep-insp' },
    prUpdatedLive,
  )
  assert.equal(indepInsp.outcome, 'active')
  ledger.finish({ number: 1578, fence: indepInsp.fence, stopped: true, outcome: 'released' })
  // Self-inspection MUST still be blocked after reviewer-2's released inspection became latest(number)!
  assert.throws(
    () => ledger.claim({ ...prUpdatedLive, owner: 'editor-1@slot', requestId: 'self-insp-after-release' }, prUpdatedLive),
    /Editor cannot self-inspect an updated PR revision/,
  )
  assert.deepEqual(ledger.updatedEditors(), [{ number: 1578, newHead: head2, owner: 'editor-1@slot' }])

  // Reverse mutual exclusion: active issue reservation or candidate blocks overlapping PR edit claim.
  const issueClaim = jobs.claim([issueRow], 901, 'builder-1@slot', 'issue-req-2', 'r1', issueRow.scope!)
  assert.throws(
    () =>
      ledger.claim(
        {
          ...prUpdatedLive,
          mode: 'edit',
          owner: 'editor-2@slot',
          requestId: 'edit-blocked-by-issue',
          paths: ['tools/ci-exceptions.json'],
        },
        prUpdatedLive,
      ),
    /overlaps active issue #901 reservation/,
  )
  // Submit as candidate -> still blocks PR edit while candidate is queued!
  directQueue.submit(issueClaim, '3'.repeat(40), base2)
  assert.throws(
    () =>
      ledger.claim(
        {
          ...prUpdatedLive,
          mode: 'edit',
          owner: 'editor-2@slot',
          requestId: 'edit-blocked-by-cand',
          paths: ['tools/ci-exceptions.json'],
        },
        prUpdatedLive,
      ),
    /overlaps active candidate #901/,
  )
})
