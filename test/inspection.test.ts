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
