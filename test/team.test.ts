import { frame } from '../swarm.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { fork } from 'node:child_process'
import { dashboard } from '../coordinator.ts'
import { once } from 'node:events'
import { team } from '../team.ts'
import { reservations, plan } from '../queue.ts'
import { inspections } from '../inspection.ts'
import { agentId } from '../agentId.ts'
import { ticket } from '../src/issues.ts'
import { profile } from '../triage.ts'
const repo = 'org/project'
function issue(number: number) {
  return ticket({
    number,
    title: 'Task',
    url: 'issue/' + number,
    repository: { nameWithOwner: repo },
    updatedAt: 'r1',
    state: 'OPEN',
    status: { name: 'Todo' },
    labels: { nodes: [{ name: 'bakery:ready' }] },
    assignees: { nodes: [] },
    subIssues: { totalCount: 0 },
    body: '```bakery\n' + JSON.stringify({ paths: ['src/' + number] }) + '\n```',
  })
}
const pull = {
  number: 9,
  head: 'head',
  base: 'main',
  issues: [1],
  labels: [],
  profile: profile(['native/uikit/a.swift'], 25),
}
test('two devices racing on the same coordinator yield exactly one reservation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-team-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'db')
  const row = issue(1)
  const owners = ['first', 'second'].map((d) => agentId('dev', join(dir, d)))
  assert.notEqual(owners[0], owners[1])
  assert.equal(owners[0], agentId('dev', join(dir, 'first')))
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  const queue = reservations(db, repo)
  const workers = owners.map(() => fork(new URL('./fixtures/race.ts', import.meta.url), [], { execArgv: [] }))
  workers.forEach((w, i) => w.send({ file, row, repo, owner: owners[i] }))
  await Promise.all(workers.map((w) => once(w, 'message')))
  const pending = workers.map((w) => once(w, 'message'))
  workers.forEach((w) => w.send('go'))
  const results = (await Promise.all(pending)).map(([result]) => result)
  assert.deepEqual(results.sort(), ['busy', 'claimed'])
  assert.equal(queue.list().length, 1)
})

test('stopped work transfers to parallel verification, never back to its author or an obsolete revision', (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const pool = team(db, repo)
  const jobs = reservations(db, repo)
  const row = issue(1)
  const old = jobs.claim([row], 1, 'a', 'request', 'r1', row.scope)
  t.mock.timers.tick(901000)
  assert.throws(() => pool.submit('a', 1, old.fence, pull, 'late'))
  jobs.finish(1, old.fence, true)
  const current = jobs.claim([row], 1, 'b', 'retry', 'r1', row.scope)
  assert.throws(() => pool.submit('a', 1, old.fence, pull, 'late'))
  assert.throws(() => pool.submit('b', 1, current.fence, { ...pull, issues: [] }, 'unrelated'))
  const report = pool.submit('b', 1, current.fence, pull, 'built')
  assert.deepEqual(pool.submit('b', 1, current.fence, pull, 'built'), report)
  assert.equal(jobs.list().length, 0)
  assert.throws(() => inspections(db, repo).claim({ ...pull, owner: 'other', requestId: 'legacy' }, pull))
  for (const agent of ['b', 'one', 'two', 'three', 'four'])
    pool.register({ agent, role: 'verify', capabilities: pull.profile.slices })
  assert.equal(pool.take('b', 'self', [pull]), null)
  const first = pool.take('one', '1', [pull])
  assert.deepEqual(pool.take('one', '1', [pull]), first)
  const unlinked = { ...pull, issues: [] }
  assert.throws(() => pool.take('one', '1', [unlinked]), /Reconcile/)
  assert.throws(() => pool.finish('one', first.fence, 'pass', 'no link', unlinked), /Stale/)
  const second = pool.take('two', '2', [pull])
  const third = pool.take('three', '3', [pull])
  assert.equal(pool.take('four', '4', [pull]), null)
  assert.equal(new Set([first.check, second.check, third.check]).size, 3)
  assert.throws(() => pool.finish('two', first.fence, 'pass', 'fake', pull))
  assert.throws(() => pool.finish('one', first.fence, 'pass', 'obsolete', { ...pull, base: 'advanced' }))
  for (const check of [first, second, third])
    pool.finish(check.agent, check.fence, 'pass', 'method + result', pull)
  const ready = pool.summary([pull])
  assert.equal(ready.work[0].next, 'Check independent approval')
  assert.equal(ready.canMerge, false)
  assert.ok(!JSON.stringify(ready).includes(first.fence))
  assert.equal(pool.summary([{ ...pull, base: 'advanced' }]).work[0].missing.length, 3)
  assert.equal(pool.summary([{ ...pull, head: 'changed' }]).work[0].next, 'Refresh handoff')
})

test('lost renewals and expired checks release only the stopped identity and original request', (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const jobs = reservations(db, repo),
    pool = team(db, repo),
    row = issue(1)
  const claim = jobs.claim([row], 1, 'owner', 'lost', 'r1', row.scope)
  jobs.finish(1, claim.fence, false, [row])
  assert.throws(() => pool.recover('other', 'lost', 'issue'))
  pool.recover('owner', 'lost', 'issue')
  const current = jobs.claim([row], 1, 'owner', 'new', 'r1', row.scope)
  pool.recover('owner', 'lost', 'issue')
  pool.submit('owner', 1, current.fence, pull, 'built')
  pool.register({ agent: 'tester', role: 'verify', capabilities: ['acceptance'] })
  const check = pool.take('tester', 'check', [pull])
  t.mock.timers.tick(901000)
  assert.throws(() => pool.recover('other', 'check', 'check'))
  assert.throws(() => pool.finish('tester', check.fence, 'pass', 'late', pull))
  pool.recover('tester', 'check', 'check')
  assert.ok(pool.take('tester', 'retry', [pull]))
})

test('inspection hands off to slices, target changes invalidate passes and red CI stays visible', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const pool = team(db, repo),
    row = issue(1),
    reviews = inspections(db, repo)
  const inspector = reviews.claim({ ...pull, owner: 'legacy', requestId: 'first' }, pull)
  const claim = reservations(db, repo).claim([row], 1, 'owner', 'request', 'r1', row.scope)
  pool.submit('owner', 1, claim.fence, pull, 'built')
  pool.register({ agent: 'verifier', role: 'verify', capabilities: pull.profile.slices })
  assert.equal(pool.take('verifier', '1', [pull]), null)
  reviews.finish(
    { number: 9, fence: inspector.fence, stopped: true, outcome: 'inspected', evidence: 'reviewed' },
    pull,
  )
  const moved = { ...pull, base: 'moved' }
  const changed = { ...moved, head: 'new' }
  for (const p of [pull, moved]) {
    for (const name of p.profile.slices) {
      const check = pool.take('verifier', p.base + name, [p])
      assert.throws(() => pool.refresh('owner', 1, p.head, changed, 'new evidence'))
      pool.finish('verifier', check.fence, 'pass', 'verified', p)
    }
    assert.equal(pool.verified('verifier', 1, 9, p.head, 'moved', p.profile.slices), p === moved)
  }
  const delivery = {
    branch: 'main',
    main: { sha: 'moved', state: 'passed', problems: [], count: 1 },
    truncated: false,
    pulls: [{ ...moved, ci: 'FAILURE', nextAction: 'Inspect checks', target: 'main' }],
  }
  const board = dashboard(
    repo,
    'local-coordinator-only',
    delivery as any,
    [row],
    [],
    1,
    [],
    pool.summary([moved]),
  )
  assert.equal(board.pulls[0].nextAction, 'Inspect checks')
  assert.throws(() => pool.refresh('another', 1, pull.head, changed, 'new evidence'))
  pool.refresh('owner', 1, pull.head, changed, 'new evidence')
  assert.equal(pool.take('verifier', 'obsolete', [pull]), null)
  assert.equal(pool.summary([changed]).work[0].missing.length, 3)
  assert.equal(pool.summary([]).awaitingMain.length, 1)
  pool.completed(1, 9, changed.head, 'landed')
  assert.deepEqual(pool.summary([]).awaitingMain, [])
})

test('more slots drain independent issues sooner while shared files serialize and closed work needs verification', (t) => {
  for (const slots of [1, 2, 4, 8]) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const jobs = reservations(db, repo)
    const rows = Array.from({ length: 16 }, (_, i) => issue(i + 1))
    const sibling = issue(17),
      dependent = issue(18)
    sibling.scope.paths = ['src/1/detail']
    dependent.scope.dependsOn = [1]
    rows.push(sibling, dependent)
    const reserve = (row, worker) =>
      jobs.claim(rows, row.number, worker, String(row.number), row.revision, row.scope)
    let waves = 0
    while (rows.slice(0, 16).some((r) => r.group !== 'Closed')) {
      const claims = plan(rows, jobs.list(), slots).ready.map((row, i) => reserve(row, 'worker@' + i))
      assert.ok(claims.length)
      if (!waves) assert.throws(() => reserve(sibling, 'other@x'), /unavailable/)
      for (const claim of claims) {
        jobs.finish(claim.number, claim.fence, true)
        rows[claim.number - 1].group = 'Closed'
      }
      waves++
    }
    assert.equal(waves, 16 / slots)
    assert.throws(() => reserve(dependent, 'other@x'), /unavailable/)
    rows[0].workflow = 'verified'
    assert.equal(reserve(dependent, 'other@x').number, 18)
  }
})

test('expired inspections, verification and issues share one slot until a confirmed stop', (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const pool = team(db, repo)
  pool.setCapacity(1)
  const jobs = reservations(db, repo)
  const row = issue(1)
  const claim = () => jobs.claim([row], 1, 'writer', 'job', 'r1', row.scope)
  const reviews = inspections(db, repo)
  const pr = { number: 11, head: 'abc', base: 'base' }
  const inspect = () => reviews.claim({ ...pr, requestId: 'inspect', owner: 'reviewer' }, pr)
  const review = inspect()
  assert.equal(inspect().fence, review.fence)
  t.mock.timers.tick(901000)
  assert.throws(claim, /capacity reached/)
  reviews.finish({ number: 11, outcome: 'released', fence: review.fence, stopped: true })
  const job = claim()
  pool.submit('writer', 1, job.fence, pull, 'built')
  pool.register({ agent: 'tester', role: 'verify', capabilities: pull.profile.slices })
  const check = () => pool.take('tester', 'verify', [pull])
  const other = () => reviews.claim({ ...pr, requestId: 'other', owner: 'reviewer' }, pr)
  const inspected = other()
  assert.throws(check, /capacity reached/)
  reviews.finish({ number: 11, outcome: 'released', fence: inspected.fence, stopped: true })
  const verification = check()
  assert.equal(check().fence, verification.fence)
  assert.throws(() => reviews.claim({ ...pr, requestId: 'new', owner: 'reviewer' }, pr), /capacity reached/)
  const independent = issue(2)
  const start = () => jobs.claim([independent], 2, 'builder', 'another', 'r1', independent.scope)
  assert.throws(start, /capacity reached/)
  pool.finish('tester', verification.fence, 'pass', 'tested', pull)
  assert.equal(start().number, 2)
})

test('verification briefs and claims prioritize blockers, then the last missing check on the current base', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const pool = team(db, repo)
  const jobs = reservations(db, repo)
  const pulls = [1, 2].map((n) => {
    const row = issue(n)
    const p = { ...pull, number: n + 10, issues: [n], profile: profile(['src/a.ts'], 5), blocker: false }
    const claim = jobs.claim([row], n, 'owner', 'job' + n, 'r1', row.scope)
    pool.submit('owner', n, claim.fence, p, 'built')
    return p
  })
  pool.register({ agent: 'reviewer', role: 'verify', capabilities: pulls[0].profile.slices })
  const first = pool.take('reviewer', 'first', [pulls[1]])
  pool.finish('reviewer', first.fence, 'pass', 'reproduced', pulls[1])
  function recommended() {
    const delivery = {
      branch: 'main', main: { sha: 'main', state: 'passed', problems: [], count: 1 }, truncated: false,
      pulls: pulls.map(p => ({ ...p, target: 'main', ci: 'SUCCESS', nextAction: 'Inspect checks' })),
    }
    const board = dashboard(repo, 'local-coordinator-only', delivery as any, [], [], 2, [], pool.summary(pulls))
    const brief = frame(board, 2).briefs[0]
    assert.equal(brief.kind, 'verify_pull')
    return brief.number
  }
  assert.equal(recommended(), 12)
  pulls[0].blocker = true
  assert.equal(recommended(), 11)
  const urgent = pool.take('reviewer', 'urgent', pulls)
  assert.equal(urgent.number, 11)
  pool.finish('reviewer', urgent.fence, 'released', 'stopped')
  pulls[0].blocker = false
  assert.equal(pool.take('reviewer', 'last', pulls).number, 12)
  pulls[1].base = 'new-main'
  assert.equal(recommended(), 11)
})
