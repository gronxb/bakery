import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CandidateInvalidError, MergeConflictError, candidates, gates } from '../candidates.ts'
import { landingGit, integrate, isCoreScope } from '../landing.ts'
import { reservations, plan } from '../queue.ts'
import { team } from '../team.ts'
import { ticket } from '../src/issues.ts'

const repo = 'org/repo'
const validate = async () => {}

function fixture(t: test.TestContext, count = 12) {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-direct-'))
  const remote = join(dir, 'remote.git')
  const directory = join(dir, 'writer.git')
  const db = new DatabaseSync(join(dir, 'ledger'))
  const peer = new DatabaseSync(join(dir, 'ledger'))
  t.after(() => {
    db.close()
    peer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '--bare', '--initial-branch=main', remote)
  git('init', '--bare', directory)
  git('init', '--initial-branch=main')
  for (const path of [dir, directory]) {
    git('-C', path, 'config', 'user.name', 'Test')
    git('-C', path, 'config', 'user.email', 'test@example.invalid')
  }
  git('commit', '--allow-empty', '-m', 'root')
  git('push', remote, 'HEAD:main')
  const base = git('rev-parse', 'HEAD')
  const queue = candidates(db, repo)
  const other = candidates(peer, repo)
  const jobs = reservations(db, repo)
  const writer = landingGit({ repo, directory, remote, target: 'main', workers: {} })
  const rows = Array.from({ length: count }, (_, idx) => {
    const number = idx + 1
    return ticket({
      number,
      title: 'Change ' + number,
      url: 'issue/' + number,
      repository: { nameWithOwner: repo },
      state: 'OPEN',
      updatedAt: 'r1',
      labels: { nodes: [{ name: 'bakery:ready' }] },
      assignees: { nodes: [] },
      subIssues: { totalCount: 0 },
      body: '```bakery\n{"paths":["file' + number + '"]}\n```',
    })
  })
  const submit = (
    n: number,
    opts?: { core?: boolean; repair?: boolean; repairBase?: string; fromBase?: string; content?: string; owner?: string },
  ) => {
    const parent = opts?.fromBase ?? base
    git('switch', '--detach', parent)
    writeFileSync(join(dir, 'file' + n), opts?.content ?? 'value ' + n)
    git('add', 'file' + n)
    git('commit', '-m', 'change ' + n)
    const source = git('rev-parse', 'HEAD')
    git('push', remote, 'HEAD:refs/heads/input/' + n)
    const claim = jobs.claim(rows, n, opts?.owner ?? 'worker' + n, 'request' + n, 'r1', rows[n - 1].scope)
    assert.throws(() => writer.inspect(source, { ...claim, scope: { ...claim.scope, paths: ['other'] } }, parent))
    writer.inspect(source, claim, parent)
    const submitOpts = {
      core: opts?.core,
      repair: opts?.repair,
      repairBase: opts?.repair ? opts.repairBase ?? parent : undefined,
    }
    const id = queue.submit(claim, source, parent, submitOpts)
    assert.equal(queue.submit(claim, source, parent, submitOpts), id)
    assert.throws(() => jobs.finish(n, claim.fence, true))
    return id
  }
  let seq = 0
  function passBatch(head: string) {
    for (const gate of gates) {
      const r = queue.take('reader-' + gate, `pass-${++seq}-${gate}`, [gate])
      assert.ok(r, 'expected check for ' + gate)
      assert.equal(r.head, head)
      queue.report(r.agent, r.fence, head, 'pass', 1, 'checked')
    }
  }
  return { db, dir, queue, other, submit, jobs, rows, base, writer, passBatch, git, remote }
}

test('distinct devices share a fenced assignment and reject self-review, empty, expired and replayed results', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { db, queue, other, submit, jobs, rows, writer } = fixture(t, 3)
  const id = submit(1)
  assert.deepEqual(
    plan(rows, jobs.list(), 3).ready.map((r) => r.number),
    [2, 3],
  )
  assert.equal(queue.take('linux', 'early', ['linux']), null)
  await integrate(queue, writer, validate)
  assert.equal(queue.take('worker1', 'self', ['review']), null)
  const r = queue.take('one', 'retry', ['linux'])
  assert.ok(r)
  assert.deepEqual(other.take('one', 'retry', ['linux']), r)
  assert.equal(other.take('two', 'other', ['linux']), null)
  team(db, repo).setCapacity(1)
  assert.throws(() => other.take('two', 'more', ['windows']), /capacity/)
  assert.throws(() => jobs.claim(rows, 2, 'another', 'another', 'r1', rows[1].scope), /capacity/)
  assert.throws(() => queue.report('two', r.fence, r.head, 'pass', 1, 'wrong worker'))
  assert.throws(() => queue.report('one', r.fence, r.head, 'pass', 0, 'no tests'))
  t.mock.timers.tick(901000)
  assert.equal(other.take('two', 'takeover', ['linux']), null)
  assert.throws(() => queue.report('one', r.fence, r.head, 'pass', 1, 'late'))
  assert.throws(() => queue.withdraw(id, 'worker1'))
  other.report('one', r.fence, r.head, 'released', 0, 'stopped')
  const retry = other.take('two', 'new', ['linux'])
  assert.ok(retry)
  assert.notEqual(retry.fence, r.fence)
  other.report('two', retry.fence, retry.head, 'pass', 2, 'ran suite')
  queue.report('two', retry.fence, retry.head, 'pass', 2, 'ran suite')
  assert.throws(() => other.report('two', retry.fence, retry.head, 'blocked', 2, 'changed'))
  assert.ok(!JSON.stringify(queue.status()).includes(retry.fence))
})

test('test two speculative batches in parallel and recover a lost acknowledgement without replaying a push', async (t) => {
  const { queue, other, submit, base, writer, git, remote } = fixture(t, 3)
  submit(1)
  submit(2)
  const staged = await integrate(queue, writer, validate, { maxBatchSize: 1, pipelineDepth: 2 })
  assert.equal(staged.next, 'verify')
  assert.equal(staged.batches.length, 2)
  const [first, second] = staged.batches
  assert.equal(writer.tip(), base)

  for (const gate of gates) {
    const r = queue.take(gate, 'first' + gate, [gate])
    const s = other.take('peer-' + gate, 'second' + gate, [gate])
    assert.equal(r.head, first.head)
    assert.equal(s.head, second.head)
    other.report(s.agent, s.fence, s.head, 'pass', 2, 'passed')
    queue.report(gate, r.fence, first.head, 'pass', 1, 'checked')
  }

  // Lost acknowledgement during advance is recovered cleanly without replaying.
  await assert.rejects(
    integrate(
      queue,
      {
        ...writer,
        advance(parent, head, count) {
          writer.advance(parent, head, count)
          throw Error('lost acknowledgement')
        },
      },
      validate,
    ),
    /lost/,
  )
  assert.equal((await integrate(other, writer, validate)).next, 'recovered')
  assert.equal(writer.tip(), first.head)
  assert.equal((await integrate(other, writer, validate)).head, second.head)
  assert.equal(writer.tip(), second.head)
  assert.throws(() => writer.advance(base, second.head, 1))
  assert.equal(git('-C', remote, 'rev-list', '--merges', '--count', 'main'), '0')
  assert.equal(git('-C', remote, 'for-each-ref', 'refs/heads/bakery/check/'), '')
  assert.equal((await integrate(queue, writer, validate)).next, 'idle')
})

test('a failed predecessor is isolated and invalidates every downstream pass on the old SHA', async (t) => {
  const { queue, submit, writer, passBatch, base } = fixture(t, 3)
  submit(1)
  submit(2)
  const staged = await integrate(queue, writer, validate, { maxBatchSize: 1, pipelineDepth: 2 })
  assert.equal(staged.next, 'verify')
  const [first, second] = staged.batches

  const checks = gates.map((g) => queue.take(g, 'old' + g, [g]))
  // Second batch passes on top of first before first fails Windows.
  for (const g of gates) {
    const r = queue.take('peer-' + g, 'sec-' + g, [g])
    assert.equal(r.head, second.head)
    queue.report(r.agent, r.fence, second.head, 'pass', 1, 'ok')
  }
  for (const r of checks)
    queue.report(r.agent, r.fence, first.head, r.gate === 'windows' ? 'blocked' : 'pass', 1, 'result')

  const rebuilt = await integrate(queue, writer, validate, { maxBatchSize: 1, pipelineDepth: 2 })
  assert.equal(rebuilt.next, 'verify')
  assert.notEqual(rebuilt.head, second.head)
  assert.deepEqual(queue.status().batches[0].missing, gates)
  assert.equal((await integrate(queue, writer, validate)).next, 'wait')
  assert.equal(writer.tip(), base)
  passBatch(rebuilt.head)
  assert.equal((await integrate(queue, writer, validate)).next, 'landed')
  assert.equal(writer.tip(), rebuilt.head)
})

test('a parallel builder whose base is an ancestor of an advanced main still stacks cleanly and orphan bases fail', async (t) => {
  const { queue, submit, writer, passBatch, base, git } = fixture(t, 3)
  submit(1)
  const first = await integrate(queue, writer, validate)
  assert.equal(first.next, 'verify')
  passBatch(first.head)
  assert.equal((await integrate(queue, writer, validate)).next, 'landed')
  const advanced = writer.tip()
  assert.notEqual(advanced, base)
  writer.fetchCommit(advanced)
  writer.isAncestor(base, advanced)

  submit(2)
  const stacked = await integrate(queue, writer, validate)
  assert.equal(stacked.next, 'verify')
  assert.notEqual(stacked.head, base)
  passBatch(stacked.head)
  assert.equal((await integrate(queue, writer, validate)).next, 'landed')
  assert.equal(writer.tip(), stacked.head)

  git('checkout', '--orphan', 'orphan-test')
  git('rm', '-rf', '.')
  git('commit', '--allow-empty', '-m', 'orphan')
  const orphan = git('rev-parse', 'HEAD')
  assert.throws(() => writer.isAncestor(orphan, writer.tip()), /not on the target branch/)
})

test('batches up to 3 normal changes, isolates core changes alone, stacks speculatively and lands linearly', async (t) => {
  assert.equal(isCoreScope(['packages/core/runtime.ts'], [], ['packages/core']), true)
  assert.equal(isCoreScope(['src/ui/button.tsx'], ['ios-sim'], []), true)
  assert.equal(isCoreScope(['src/ui/button.tsx'], [], ['packages/core']), false)

  const { queue, submit, writer, base, git, remote } = fixture(t, 7)
  submit(1)
  submit(2)
  submit(3)
  submit(4, { core: true })
  submit(5)
  submit(6)
  submit(7)

  const staged = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 4 })
  assert.equal(staged.next, 'verify')
  assert.equal(staged.batches.length, 3)
  assert.deepEqual(staged.batches[0].issues, [1, 2, 3])
  assert.equal(staged.batches[0].core, false)
  assert.deepEqual(staged.batches[1].issues, [4])
  assert.equal(staged.batches[1].core, true)
  assert.deepEqual(staged.batches[2].issues, [5, 6, 7])
  assert.equal(staged.batches[2].core, false)

  // Verify all 3 batches in parallel (12 checks total for 7 commits instead of 28).
  let checksRun = 0
  for (let b = 0; b < 3; b++) {
    for (const gate of gates) {
      const r = queue.take(`v-${b}-${gate}`, `req-${b}-${gate}`, [gate])
      assert.ok(r)
      queue.report(r.agent, r.fence, r.head, 'pass', 1, 'passed')
      checksRun++
    }
  }
  assert.equal(checksRun, 12)

  // Land all 3 batches consecutively without re-verifying!
  for (const expectedIssues of [[1, 2, 3], [4], [5, 6, 7]]) {
    const landed = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 4 })
    assert.equal(landed.next, 'landed')
    assert.deepEqual(landed.landed, expectedIssues)
  }
  assert.equal(git('-C', remote, 'rev-list', '--count', base + '..main'), '7')
  assert.equal(git('-C', remote, 'rev-list', '--merges', '--count', 'main'), '0')
  assert.equal(git('-C', remote, 'for-each-ref', 'refs/heads/bakery/check/'), '')
  assert.equal(queue.metrics().landedCandidates, 7)
  assert.equal(queue.metrics().landedBatches, 3)
})

test('automatic parallel bisection isolates one faulty change inside a batch of 3 and lands both clean siblings', async (t) => {
  const { queue, submit, writer, base, git, remote } = fixture(t, 3)
  submit(1)
  submit(2) // faulty on windows
  submit(3)

  const initial = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(initial.next, 'verify')
  assert.deepEqual(initial.batches[0].issues, [1, 2, 3])

  // Windows fails the batch of 3 -> immediately stops further checks on the broken batch.
  const win1 = queue.take('win-a', 'w1', ['windows'])
  assert.ok(win1)
  queue.report('win-a', win1.fence, win1.head, 'blocked', 1, 'test_2 failed on windows')
  assert.equal(queue.take('mac-a', 'm1', ['macos']), null)

  // Integrate bisects [1, 2, 3] into [1] and [2, 3] in parallel directly on base!
  const split1 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(split1.next, 'verify')
  assert.equal(split1.batches.length, 2)
  assert.deepEqual(split1.batches[0].issues, [1])
  assert.deepEqual(split1.batches[1].issues, [2, 3])
  assert.equal(split1.batches[0].parent, base)
  assert.equal(split1.batches[1].parent, base)

  // [1] passes all 4 gates, while [2, 3] fails Windows in the SAME parallel wave!
  for (const gate of gates) {
    const r = queue.take('v1-' + gate, 'r1-' + gate, [gate])
    assert.equal(r.head, split1.batches[0].head)
    queue.report(r.agent, r.fence, r.head, 'pass', 1, 'ok')
  }
  const win2 = queue.take('win-b', 'w2', ['windows'])
  assert.equal(win2.head, split1.batches[1].head)
  queue.report('win-b', win2.fence, win2.head, 'blocked', 1, 'test_2 failed on windows')

  // Next integrate bisects [2, 3] AND lands [1] immediately!
  const land1 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(land1.next, 'landed')
  assert.deepEqual(land1.landed, [1])

  // Next integrate stages [2] and [3] in parallel directly on top of [1]!
  const split2 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(split2.next, 'verify')
  assert.equal(split2.batches.length, 2)
  assert.deepEqual(split2.batches[0].issues, [2])
  assert.deepEqual(split2.batches[1].issues, [3])

  // [2] fails windows; [3] passes all 4 gates!
  const win3 = queue.take('win-c', 'w3', ['windows'])
  assert.equal(win3.head, split2.batches[0].head)
  queue.report('win-c', win3.fence, win3.head, 'blocked', 1, 'test_2 failed on windows')
  for (const gate of gates) {
    const r = queue.take('v3-' + gate, 'r3-' + gate, [gate])
    assert.equal(r.head, split2.batches[1].head)
    queue.report(r.agent, r.fence, r.head, 'pass', 1, 'ok')
  }

  // Integrate isolates [2] as blocked AND lands [3]!
  const land3 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(land3.next, 'landed')
  assert.deepEqual(land3.landed, [3])
  assert.equal((await integrate(queue, writer, validate)).next, 'idle')

  const states = Object.fromEntries(queue.list().map((c) => [c.claim.number, c.state]))
  assert.deepEqual(states, { 1: 'landed', 2: 'blocked', 3: 'landed' })
  assert.match(queue.list().find((c) => c.claim.number === 2)!.blockReason!, /windows: test_2 failed/)
  assert.equal(git('-C', remote, 'rev-list', '--count', base + '..main'), '2')
  assert.equal(git('-C', remote, 'rev-list', '--merges', '--count', 'main'), '0')
})

test('interaction quarantine lands one change and never lands an untested incompatible pair', async (t) => {
  const { queue, submit, writer, base, git, remote } = fixture(t, 2)
  submit(1)
  submit(2)

  // Batch [1, 2] fails linux together.
  const b1 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(b1.next, 'verify')
  const l1 = queue.take('lin-1', 'l1', ['linux'])
  queue.report('lin-1', l1.fence, l1.head, 'blocked', 1, 'symbol clash when combined')

  // Parallel bisect stages [1] and [2] on base; BOTH pass individually on base!
  const split = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(split.next, 'verify')
  assert.equal(split.batches.length, 2)
  for (let i = 0; i < 2; i++) {
    for (const gate of gates) {
      const r = queue.take(`v-${i}-${gate}`, `p-${i}-${gate}`, [gate])
      queue.report(r.agent, r.fence, r.head, 'pass', 1, 'ok alone')
    }
  }

  // [1] lands on main; [2] is invalidated because main moved and must be retested on top of [1]!
  const land1 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(land1.next, 'landed')
  assert.deepEqual(land1.landed, [1])

  const retest2 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(retest2.next, 'verify')
  assert.deepEqual(retest2.batches[0].issues, [2])
  assert.equal(retest2.batches[0].parent, land1.head)

  // [2] fails again when stacked on [1] -> quarantined specifically as interaction_conflict!
  const l2 = queue.take('lin-2', 'l2', ['linux'])
  queue.report('lin-2', l2.fence, l2.head, 'blocked', 1, 'symbol clash when combined')
  const done = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(done.next, 'idle')

  const c2 = queue.list().find((c) => c.claim.number === 2)!
  assert.equal(c2.state, 'blocked')
  assert.match(c2.blockReason!, /^interaction_conflict: linux: symbol clash/)
  assert.equal(git('-C', remote, 'rev-list', '--count', base + '..main'), '1')
})

test('a merge conflict or invalidated issue is auto-blocked without head-of-line stalling clean work', async (t) => {
  const { dir, queue, submit, writer, passBatch, base, git, remote } = fixture(t, 3)
  submit(1, { content: 'candidate 1 version\n' })
  submit(2)
  submit(3)

  // External push to main modifies file1 with conflicting content.
  git('switch', '--detach', base)
  writeFileSync(join(dir, 'file1'), 'conflicting main version\n')
  git('add', 'file1')
  git('commit', '-m', 'external main edit')
  git('push', remote, 'HEAD:main')

  // Issue #2 also becomes invalid on GitHub; #3 is clean.
  const customValidate = async (c: { claim: { number: number } }) => {
    if (c.claim.number === 2) throw new CandidateInvalidError('issue_closed')
  }
  const staged = await integrate(queue, writer, customValidate, { maxBatchSize: 3, pipelineDepth: 3 })
  assert.equal(staged.next, 'verify')
  assert.equal(staged.batches.length, 1)
  assert.deepEqual(staged.batches[0].issues, [3])

  passBatch(staged.batches[0].head)
  const landed = await integrate(queue, writer, customValidate)
  assert.equal(landed.next, 'landed')
  assert.deepEqual(landed.landed, [3])

  const byNum = Object.fromEntries(queue.list().map((c) => [c.claim.number, c]))
  assert.equal(byNum[1].state, 'blocked')
  assert.equal(byNum[1].blockReason, 'merge_conflict')
  assert.equal(byNum[2].state, 'blocked')
  assert.equal(byNum[2].blockReason, 'issue_closed')
  assert.equal(byNum[3].state, 'landed')
})

test('scaling compute from 1x serial to 4x batched speculative fleet reduces waves and check runs while landing all clean work', async (t) => {
  async function runScenario(opts: { workersPerGate: number; maxBatchSize: number; pipelineDepth: number }) {
    const f = fixture(t, 12)
    // 10 normal clean + 1 core clean (#5) + 1 faulty Windows change (#8)
    for (let n = 1; n <= 12; n++) f.submit(n, { core: n === 5 })

    let waves = 0
    let totalChecks = 0
    let reqSeq = 0
    while (waves < 100) {
      // Drain all ready landings and stage up to pipelineDepth.
      let step = await integrate(f.queue, f.writer, validate, {
        maxBatchSize: opts.maxBatchSize,
        pipelineDepth: opts.pipelineDepth,
      })
      while (step.next === 'landed' || step.next === 'recovered') {
        step = await integrate(f.queue, f.writer, validate, {
          maxBatchSize: opts.maxBatchSize,
          pipelineDepth: opts.pipelineDepth,
        })
      }
      if (step.next === 'idle') break

      // One parallel verification wave across all workersPerGate × 4 gates.
      waves++
      const taken: { agent: string; fence: string; head: string; gate: string; issues: number[] }[] = []
      const batchById = new Map(f.queue.batches().map((b) => [b.id, b]))
      for (const gate of gates) {
        for (let w = 0; w < opts.workersPerGate; w++) {
          const agent = `fleet-${gate}-${w}`
          const r = f.queue.take(agent, `w-${++reqSeq}`, [gate])
          if (!r) break
          taken.push({ agent, fence: r.fence, head: r.head, gate, issues: batchById.get(r.id)!.issues })
        }
      }
      assert.ok(taken.length > 0, 'expected verification progress in wave ' + waves)
      for (const item of taken) {
        totalChecks++
        const fails = item.gate === 'windows' && item.issues.includes(8)
        f.queue.report(item.agent, item.fence, item.head, fails ? 'blocked' : 'pass', 1, fails ? 'bug #8' : 'ok')
      }
    }

    const landed = f.queue.list().filter((c) => c.state === 'landed').map((c) => c.claim.number)
    const blocked = f.queue.list().filter((c) => c.state === 'blocked').map((c) => c.claim.number)
    assert.deepEqual(landed, [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12])
    assert.deepEqual(blocked, [8])
    assert.equal(f.git('-C', f.remote, 'rev-list', '--count', f.base + '..main'), '11')
    assert.equal(f.git('-C', f.remote, 'rev-list', '--merges', '--count', 'main'), '0')
    return { waves, totalChecks, metrics: f.queue.metrics() }
  }

  const serial1x = await runScenario({ workersPerGate: 1, maxBatchSize: 1, pipelineDepth: 1 })
  const scaled4x = await runScenario({ workersPerGate: 4, maxBatchSize: 3, pipelineDepth: 4 })

  assert.ok(
    scaled4x.waves < serial1x.waves,
    `expected 4x fleet waves (${scaled4x.waves}) < 1x serial waves (${serial1x.waves})`,
  )
  assert.ok(
    scaled4x.totalChecks < serial1x.totalChecks,
    `expected 4x batched checks (${scaled4x.totalChecks}) < 1x unbatched checks (${serial1x.totalChecks})`,
  )
  assert.equal(scaled4x.metrics.landedCandidates, 11)
  assert.ok(scaled4x.metrics.avgBatchSize > 1)
  assert.ok(scaled4x.metrics.bisectedBatches > 0)
})

test('speculative downstream failure never permanently quarantines a clean singleton behind a broken predecessor', async (t) => {
  const { queue, submit, writer, passBatch } = fixture(t, 4)
  submit(1) // broken on linux
  submit(2)
  submit(3)
  submit(4, { core: true }) // clean singleton stacked speculatively on [1,2,3]

  const staged = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 2 })
  assert.equal(staged.next, 'verify')
  assert.equal(staged.batches.length, 2)
  const [front, spec] = staged.batches
  assert.deepEqual(front.issues, [1, 2, 3])
  assert.deepEqual(spec.issues, [4])

  // Speculative batch [4] reports blocked 1s BEFORE front batch [1, 2, 3] fails!
  const l0 = queue.take('lin-a', 'la', ['linux'])
  const l1 = queue.take('lin-b', 'lb', ['linux'])
  assert.equal(l0.head, front.head)
  assert.equal(l1.head, spec.head)
  queue.report('lin-b', l1.fence, l1.head, 'blocked', 1, 'inherited bug from #1')

  // Integrate must NOT isolate clean #4 yet because spec.parent !== tip!
  const waiting = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 2 })
  assert.equal(waiting.next, 'wait')
  assert.equal(queue.list().find((c) => c.claim.number === 4)?.state, 'batched')

  // Now front batch fails -> bisects [1, 2, 3] and supersedes spec [4] back to queued!
  queue.report('lin-a', l0.fence, l0.head, 'blocked', 1, 'bug in #1')
  const split = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 2 })
  assert.equal(split.next, 'verify')
  assert.equal(queue.list().find((c) => c.claim.number === 4)?.state, 'queued')

  // #1 fails alone, [2, 3] passes, and clean #4 later stages on main and lands!
  const f1 = queue.take('lin-c', 'lc', ['linux'])
  assert.equal(f1.head, split.batches[0].head)
  queue.report('lin-c', f1.fence, f1.head, 'blocked', 1, 'bug in #1')
  for (const gate of gates) {
    const r = queue.take('v23-' + gate, 'r23-' + gate, [gate])
    assert.equal(r.head, split.batches[1].head)
    queue.report(r.agent, r.fence, r.head, 'pass', 1, 'ok')
  }
  const landed23 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 2 })
  assert.equal(landed23.next, 'landed')
  assert.deepEqual(landed23.landed, [2, 3])

  const staged4 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 2 })
  assert.equal(staged4.next, 'verify')
  assert.deepEqual(staged4.batches[0].issues, [4])
  passBatch(staged4.batches[0].head)
  const landed4 = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 2 })
  assert.equal(landed4.next, 'landed')
  assert.deepEqual(landed4.landed, [4])
  assert.equal(queue.list().find((c) => c.claim.number === 1)?.state, 'blocked')
})

test('transient GitHub outages abort integrate without blocking clean candidates', async (t) => {
  const { queue, submit, writer, passBatch } = fixture(t, 2)
  submit(1)
  submit(2)
  const outage = async () => {
    throw Error('GitHub App request failed (502).')
  }
  await assert.rejects(integrate(queue, writer, outage, { maxBatchSize: 3, pipelineDepth: 2 }), /502/)
  assert.deepEqual(
    queue.list().map((c) => c.state),
    ['queued', 'queued'],
  )

  // Once GitHub recovers, stage and verify; an outage right before landing must also preserve the batch!
  const staged = await integrate(queue, writer, validate, { maxBatchSize: 3, pipelineDepth: 2 })
  assert.equal(staged.next, 'verify')
  passBatch(staged.batches[0].head)
  await assert.rejects(integrate(queue, writer, outage), /502/)
  assert.equal(queue.batches()[0].state, 'checking')

  const landed = await integrate(queue, writer, validate)
  assert.equal(landed.next, 'landed')
  assert.deepEqual(landed.landed, [1, 2])
})

test('batch packing preserves at least one independent verifier per gate on mixed build+linux fleets', async (t) => {
  const { queue, submit, writer } = fixture(t, 3)
  submit(1) // worker1
  submit(2) // worker2
  submit(3) // worker3
  // Fleet has 3 mixed Linux workers (matching authors worker1/worker2/worker3) plus macos/windows/review peers.
  const activeSlots = [
    { slot: 'worker1', roles: ['build', 'linux'] as const },
    { slot: 'worker2', roles: ['build', 'linux'] as const },
    { slot: 'worker3', roles: ['build', 'linux'] as const },
    { slot: 'win-1', roles: ['windows', 'review'] as const },
    { slot: 'mac-1', roles: ['macos'] as const },
  ]
  const staged = await integrate(queue, writer, validate, {
    maxBatchSize: 3,
    pipelineDepth: 2,
    activeSlots,
  })
  assert.equal(staged.next, 'verify')
  assert.equal(staged.batches.length, 2)
  // Batch 1 caps at [1, 2] so worker3 remains an independent linux verifier; Batch 2 holds [3] for worker1/worker2!
  assert.deepEqual(staged.batches[0].issues, [1, 2])
  assert.deepEqual(staged.batches[1].issues, [3])

  const l1 = queue.take('worker3', 'lin-b1', ['linux'])
  assert.equal(l1?.head, staged.batches[0].head)
  const l2 = queue.take('worker1', 'lin-b2', ['linux'])
  assert.equal(l2?.head, staged.batches[1].head)
})

test('external fast-forward advance during publishing recovers cleanly both before and after advance', async (t) => {
  // Case A: external commit lands BEFORE our advance (--force-with-lease rejects push).
  {
    const { dir, queue, submit, writer, passBatch, base, git, remote } = fixture(t, 2)
    submit(1)
    const staged = await integrate(queue, writer, validate)
    assert.equal(staged.next, 'verify')
    passBatch(staged.batches[0].head)

    // External fast-forward to an unrelated file right before advance().
    await assert.rejects(
      integrate(
        queue,
        {
          ...writer,
          advance(parent, head, count) {
            git('switch', '--detach', base)
            writeFileSync(join(dir, 'external.txt'), 'ext\n')
            git('add', 'external.txt')
            git('commit', '-m', 'external push')
            git('push', remote, 'HEAD:main')
            writer.advance(parent, head, count)
          },
        },
        validate,
      ),
    )
    assert.equal(queue.batches()[0].state, 'publishing')

    // Next integrate aborts publishing, restacks #1 onto external commit, and lands cleanly!
    const restacked = await integrate(queue, writer, validate)
    assert.equal(restacked.next, 'verify')
    assert.notEqual(restacked.head, staged.batches[0].head)
    passBatch(restacked.head)
    const landed = await integrate(queue, writer, validate)
    assert.equal(landed.next, 'landed')
    assert.deepEqual(landed.landed, [1])
  }

  // Case B: our push succeeds, then an external commit lands ON TOP of our head before we record landed.
  {
    const { dir, queue, submit, writer, passBatch, git, remote } = fixture(t, 2)
    submit(1)
    const staged = await integrate(queue, writer, validate)
    assert.equal(staged.next, 'verify')
    passBatch(staged.batches[0].head)

    await assert.rejects(
      integrate(
        queue,
        {
          ...writer,
          advance(parent, head, count) {
            writer.advance(parent, head, count)
            git('switch', '--detach', head)
            writeFileSync(join(dir, 'after.txt'), 'after\n')
            git('add', 'after.txt')
            git('commit', '-m', 'external after')
            git('push', remote, 'HEAD:main')
            throw Error('lost ack after external push')
          },
        },
        validate,
      ),
      /lost ack/,
    )
    const recovered = await integrate(queue, writer, validate)
    assert.equal(recovered.next, 'recovered')
    assert.equal(recovered.head, staged.batches[0].head)
    assert.equal(queue.list().find((c) => c.claim.number === 1)?.state, 'landed')
  }
})


test('a replacement credential for the author slot cannot review its own batch', async (t) => {
  const { queue, submit, writer } = fixture(t, 1)
  submit(1, { owner: 'mini-1@old' })
  await integrate(queue, writer, validate)
  assert.equal(queue.take('mini-1@new', 'rotated', ['review']), null)
  assert.ok(queue.take('mini-2@new', 'independent', ['review']))
})

test('release verifiers while tip CI is pending and check again on interrupted publication', async (t) => {
  const { queue, submit, base, writer, passBatch } = fixture(t, 1)
  submit(1)
  const staged = await integrate(queue, writer, validate)
  assert.equal(staged.next, 'verify')
  const head = staged.batches[0].head
  passBatch(head)
  let state = 'pending'
  const options = {
    targetChecks: async (tip: string) => {
      assert.equal(tip, base)
      return { sha: tip, state }
    },
  }
  for (state of ['pending', 'failed', 'unknown', 'cancelled']) {
    assert.equal((await integrate(queue, writer, validate, options)).next, 'wait')
    assert.equal(writer.tip(), base)
  }
  const stale = { targetChecks: async () => ({ sha: head, state: 'passed' }) }
  assert.equal((await integrate(queue, writer, validate, stale)).next, 'wait')
  state = 'passed'
  const interrupted = { ...writer, advance() { throw Error('offline') } }
  await assert.rejects(integrate(queue, interrupted, validate, options), /offline/)
  state = 'failed'
  assert.equal((await integrate(queue, writer, validate, options)).next, 'wait')
  assert.equal(writer.tip(), base)
  state = 'passed'
  assert.equal((await integrate(queue, writer, validate, options)).next, 'landed')
  assert.equal(writer.tip(), head)
})

for (const changed of ['issue', 'review']) {
  test('recheck ' + changed + ' when retrying a publication after network loss', async (t) => {
    const { queue, submit, base, writer, passBatch } = fixture(t, 1)
    submit(1)
    const staged = await integrate(queue, writer, validate)
    assert.equal(staged.next, 'verify')
    passBatch(staged.batches[0].head)
    const interrupted = { ...writer, advance() { throw Error('offline') } }
    await assert.rejects(integrate(queue, interrupted, validate), /offline/)
    if (changed === 'review') t.mock.method(queue, 'missingFor', () => ['review'])
    await integrate(queue, writer, async () => {
      if (changed === 'issue') throw new CandidateInvalidError('issue closed')
    })
    assert.equal(writer.tip(), base)
    assert.equal(queue.batches().some((b) => b.state === 'publishing'), false)
    assert.equal(queue.list()[0].state, changed === 'issue' ? 'blocked' : 'batched')
  })
}

test('direct repair lane heals failed main after 4 independent gates while holding normal work and rejecting duplicates', async (t) => {
  const { queue, submit, base, writer, jobs, rows, git, remote } = fixture(t, 4)

  // Normal batch #1 finishes all 4 passes on red main, but stays held by target_ci.
  submit(1, { owner: 'norm-1@11111111-1111-4111-8111-111111111111' })
  const stagedNormal = await integrate(queue, writer, validate)
  assert.equal(stagedNormal.next, 'verify')
  for (const gate of gates) {
    const r = queue.take('ver-' + gate + '@22222222-2222-4222-8222-222222222222', 'n-' + gate, [gate])
    assert.ok(r)
    queue.report(r.agent, r.fence, r.head, 'pass', 1, 'ok')
  }

  let mainState = 'failed'
  const options = {
    targetChecks: async (tip: string) => ({ sha: tip, state: mainState }),
  }
  const heldNormal = await integrate(queue, writer, validate, options)
  assert.equal(heldNormal.next, 'wait')
  assert.equal('reason' in heldNormal ? heldNormal.reason : undefined, 'target_ci')
  assert.equal(writer.tip(), base)

  // Submit 1 repair candidate bound to exact failing main SHA; a competing second repair on the same SHA is rejected.
  const repairId = submit(2, {
    repair: true,
    repairBase: base,
    owner: 'mini-1@33333333-3333-4333-8333-333333333333',
  })
  assert.equal(queue.hasActiveRepair(base), true)
  const claim3 = jobs.claim(rows, 3, 'mini-2@44444444-4444-4444-8444-444444444444', 'req-dup-repair', 'r1', rows[2].scope)
  assert.throws(
    () => queue.submit(claim3, base, base, { repair: true, repairBase: base }),
    /repair candidate is already active/i,
  )

  // Integrate stages repair ALONE on failed main even while normal batch is checking.
  const stagedRepair = await integrate(queue, writer, validate, options)
  assert.equal(stagedRepair.next, 'verify')
  const repairBatch = queue.batches().find((b) => b.repair && b.state === 'checking')
  assert.ok(repairBatch)
  assert.deepEqual(repairBatch.candidateIds, [repairId])
  assert.equal(repairBatch.core, true)

  // Author slot (even with rotated UUID) cannot self-verify its own repair batch.
  assert.equal(queue.take('mini-1@99999999-9999-4999-8999-999999999999', 'self-rep', ['review']), null)

  // Independent verifiers pull the repair batch FIRST and pass all 4 gates.
  for (const gate of gates) {
    const r = queue.take('rep-ver-' + gate + '@55555555-5555-4555-8555-555555555555', 'r-' + gate, [gate])
    assert.ok(r)
    assert.equal(r.id, repairBatch.id)
    queue.report(r.agent, r.fence, r.head, 'pass', 1, 'fixed test passes')
  }

  // Pending main still holds even the repair batch; failed main lets the 4-gate-verified repair land directly.
  mainState = 'pending'
  assert.equal((await integrate(queue, writer, validate, options)).next, 'wait')
  assert.equal(writer.tip(), base)

  mainState = 'failed'
  const landedRepair = await integrate(queue, writer, validate, options)
  assert.equal(landedRepair.next, 'landed')
  assert.equal('repair' in landedRepair && landedRepair.repair, true)
  const healedTip = writer.tip()
  assert.notEqual(healedTip, base)
  assert.equal(queue.list().find((c) => c.id === repairId)?.state, 'landed')
  // Normal candidate #1 was cleanly superseded back to queued to restack on the healed main.
  assert.equal(queue.list().find((c) => c.claim.number === 1)?.state, 'queued')

  // Once main CI passes on the healed tip, the normal candidate automatically restacks and lands.
  mainState = 'passed'
  const restacked = await integrate(queue, writer, validate, options)
  assert.equal(restacked.next, 'verify')
  for (const gate of gates) {
    const r = queue.take('post-' + gate + '@66666666-6666-4666-8666-666666666666', 'p-' + gate, [gate])
    assert.ok(r)
    queue.report(r.agent, r.fence, r.head, 'pass', 1, 'green on healed main')
  }
  const landedNormal = await integrate(queue, writer, validate, options)
  assert.equal(landedNormal.next, 'landed')
  assert.deepEqual(landedNormal.landed, [1])
  assert.notEqual(writer.tip(), healedTip)
  void remote
})

test('repair candidate retires cleanly if main already passed or moved, and unblocks slot if repair fails a gate', async (t) => {
  const { queue, submit, base, writer, passBatch } = fixture(t, 3)

  // Case 1: repair fails a gate -> bisected/blocked, freeing repair slot for a fixed retry.
  const badRepair = submit(1, { repair: true, repairBase: base })
  const failedOpts = { targetChecks: async (tip: string) => ({ sha: tip, state: 'failed' }) }
  await integrate(queue, writer, validate, failedOpts)
  const r1 = queue.take('ver-1@11111111-1111-4111-8111-111111111111', 'bad-rep-check', ['macos'])
  assert.ok(r1)
  queue.report(r1.agent, r1.fence, r1.head, 'blocked', 1, 'still failing')
  await integrate(queue, writer, validate, failedOpts)
  assert.equal(queue.list().find((c) => c.id === badRepair)?.state, 'blocked')
  assert.equal(queue.hasActiveRepair(base), false)

  // Case 2: second repair passes all 4 gates, but main already healed to passed -> retired without pushing.
  const obsRepair = submit(2, { repair: true, repairBase: base })
  const staged = await integrate(queue, writer, validate, failedOpts)
  assert.equal(staged.next, 'verify')
  passBatch(staged.batches[0].head)
  const passedOpts = { targetChecks: async (tip: string) => ({ sha: tip, state: 'passed' }) }
  const held = await integrate(queue, writer, validate, passedOpts)
  assert.equal(held.next, 'wait')
  assert.equal('reason' in held ? held.reason : undefined, 'repair_not_needed')
  assert.equal(writer.tip(), base)
  assert.equal(queue.list().find((c) => c.id === obsRepair)?.state, 'blocked')
  assert.equal(queue.list().find((c) => c.id === obsRepair)?.blockReason, 'main_already_passed')
})

test('interrupted publishing normal batch yields to repair on red main, and checking repair retires immediately if main turns green', async (t) => {
  const { queue, submit, base, writer, passBatch } = fixture(t, 4)

  // Blocker 3a: Normal batch #1 crashes mid-publishing, then main turns failed and repair #2 is submitted.
  submit(1)
  const stagedNorm = await integrate(queue, writer, validate)
  assert.equal(stagedNorm.next, 'verify')
  passBatch(stagedNorm.batches[0].head)
  const crashWriter = { ...writer, advance() { throw Error('network_drop') } }
  await assert.rejects(integrate(queue, crashWriter, validate), /network_drop/)
  assert.equal(queue.batches().some((b) => b.state === 'publishing'), true)

  const repairId = submit(2, { repair: true, repairBase: base })
  const failedOpts = { targetChecks: async (tip: string) => ({ sha: tip, state: 'failed' }) }
  const stagedRepair = await integrate(queue, writer, validate, failedOpts)
  assert.equal(stagedRepair.next, 'verify')
  assert.equal(queue.batches().some((b) => b.state === 'publishing'), false)
  const repBatch = queue.batches().find((b) => b.repair && b.state === 'checking')
  assert.ok(repBatch && repBatch.candidateIds[0] === repairId)
  passBatch(repBatch.head)
  const landedRep = await integrate(queue, writer, validate, failedOpts)
  assert.equal(landedRep.next, 'landed')
  assert.equal('repair' in landedRep && landedRep.repair, true)

  // Blocker 3b: Repair #3 is checking (<4 passes) when main turns passed -> retired immediately without stalling normal #1.
  const newTip = writer.tip()
  const repair3 = submit(3, { repair: true, repairBase: newTip, fromBase: newTip })
  const stagedRep3 = await integrate(queue, writer, validate, failedOpts)
  assert.equal(stagedRep3.next, 'verify')
  const passedOpts = { targetChecks: async (tip: string) => ({ sha: tip, state: 'passed' }) }
  const afterGreen = await integrate(queue, writer, validate, passedOpts)
  assert.equal(queue.list().find((c) => c.id === repair3)?.state, 'blocked')
  assert.equal(queue.list().find((c) => c.id === repair3)?.blockReason, 'main_already_passed')
  assert.equal(afterGreen.next, 'verify')
  assert.equal(afterGreen.batches.some((b) => b.issues.includes(1)), true)
})

test('takeWork honors red-main batchFilter (falls through to build repair) and explicit gates filter', async (t) => {
  const { queue, submit, base, writer } = fixture(t, 2)
  const { takeWork } = await import('../candidates.ts')
  submit(1)
  await integrate(queue, writer, validate)

  // With red-main batchFilter excluding normal batches, a multi-role worker falls through to build repair instead of verifying held normal batch.
  let built = false
  const workRes = (await takeWork({
    queue,
    agent: 'mini-1@11111111-1111-4111-8111-111111111111',
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    allowed: ['build', 'review', 'macos'],
    maxPending: 10,
    hasActiveReservation: () => false,
    registerRole: () => {},
    batchFilter: (b) => Boolean(b.repair && b.repairBase === base && b.parent === base),
    takeBuild: async () => {
      built = true
      return { next: 'implement', issue: { number: 1660 } }
    },
  })) as { next: string }
  assert.equal(built, true)
  assert.equal(workRes.next, 'implement')

  // With requestedGates: ['windows'], a ['windows', 'review'] slot pulls windows (never review first).
  const winOnly = (await takeWork({
    queue,
    agent: 'win-1@22222222-2222-4222-8222-222222222222',
    requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    allowed: ['build', 'review', 'windows'],
    maxPending: 10,
    hasActiveReservation: () => false,
    registerRole: () => {},
    requestedGates: ['windows'],
    takeBuild: async () => ({ next: 'wait' }),
  })) as { next: string; check?: { gate: string } }
  assert.equal(winOnly.next, 'verify')
  assert.equal(winOnly.check?.gate, 'windows')
})

test('continuousLanding advances speculative batches on own pending landed tip, holds external pending and failed main, and records telemetry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { db, queue, submit, base, writer, passBatch, git, remote, dir } = fixture(t, 4)
  const { summarizeTelemetry } = await import('../telemetry.ts')

  // Submit #1 and #2 into two speculative batches (maxBatchSize: 1).
  submit(1, { owner: 'b1@11111111-1111-4111-8111-111111111111' })
  t.mock.timers.tick(2000)
  submit(2, { owner: 'b2@22222222-2222-4222-8222-222222222222' })
  let mainState = 'passed'
  const opts = {
    maxBatchSize: 1,
    pipelineDepth: 3,
    continuousLanding: true,
    targetChecks: async (tip: string) => ({ sha: tip, state: mainState }),
  }
  const staged = await integrate(queue, writer, validate, opts)
  assert.equal(staged.next, 'verify')
  assert.equal(staged.batches.length, 2)
  const [b1, b2] = staged.batches

  // Verify both speculative batches in parallel (simulate 5s gate durations).
  t.mock.timers.tick(1000)
  for (const b of [b1, b2]) {
    for (const gate of gates) {
      const r = queue.take('v-' + gate + '@33333333-3333-4333-8333-333333333333', `${b.id}-${gate}`, [gate])
      assert.ok(r)
      t.mock.timers.tick(5000)
      queue.report(r.agent, r.fence, r.head, 'pass', 1, 'ok')
    }
  }

  // Batch 1 lands on green main -> main CI is now pending on b1.head (Bakery's own landing).
  const land1 = await integrate(queue, writer, validate, opts)
  assert.equal(land1.next, 'landed')
  assert.equal(writer.tip(), b1.head)

  // Continuous landing: Batch 2 (4-gate verified on b1.head) lands IMMEDIATELY even while main CI on b1.head is pending!
  mainState = 'pending'
  const land2 = await integrate(queue, writer, validate, opts)
  assert.equal(land2.next, 'landed')
  assert.equal(writer.tip(), b2.head)

  // External push moves main to an unverified commit E (pending): continuousLanding MUST hold Batch 3!
  git('fetch', remote, 'main')
  submit(3, { fromBase: b2.head, owner: 'b3@44444444-4444-4444-8444-444444444444' })
  const staged3 = await integrate(queue, writer, validate, opts)
  assert.equal(staged3.next, 'verify')
  passBatch(staged3.batches[0].head)

  // Simulate external PR landing on main while Batch 3 was verifying -> supersedes Batch 3 with external_main_advance!
  git('switch', '--detach', b2.head)
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  writeFileSync(join(dir, 'external.txt'), 'external pr')
  git('add', 'external.txt')
  git('commit', '-m', 'external PR')
  git('push', remote, 'HEAD:main')
  const externalTip = git('rev-parse', 'HEAD')

  const restaged3 = await integrate(queue, writer, validate, opts)
  assert.equal(restaged3.next, 'verify')
  assert.equal(restaged3.batches[0].parent, externalTip)
  passBatch(restaged3.batches[0].head)

  // Because externalTip was NOT landed by Bakery, pending CI MUST hold Batch 3!
  mainState = 'pending'
  const heldExternal = await integrate(queue, writer, validate, opts)
  assert.equal(heldExternal.next, 'wait')
  assert.equal('reason' in heldExternal ? heldExternal.reason : undefined, 'target_ci')
  assert.equal(writer.tip(), externalTip)

  // Once externalTip turns green, Batch 3 lands cleanly.
  t.mock.timers.tick(15000)
  mainState = 'passed'
  const land3 = await integrate(queue, writer, validate, opts)
  assert.equal(land3.next, 'landed')

  // Inspect structured telemetry summary: verifies throughput, per-gate latencies, external waste, holds, and zero path leaks.
  const summary = summarizeTelemetry(db, repo, { sinceHours: 24, limit: 10, now: Date.now() })
  assert.equal(summary.throughput.landedBatches, 3)
  assert.equal(summary.throughput.landedCandidates, 3)
  assert.equal(summary.waste.supersededBatches, 1)
  assert.equal(summary.waste.wastedChecks, 4)
  assert.equal(summary.waste.byReason.external_main_advance?.batches, 1)
  assert.equal(summary.holds.totalHolds, 1)
  assert.ok(summary.holds.estimatedHoldMs >= 15000)
  assert.ok(summary.latenciesMs.gateDurationByGate.macos.count >= 3)
  assert.ok(summary.bottlenecks.length > 0)
  assert.ok(!JSON.stringify(summary).includes(dir))

  // Verify batch_bisected telemetry never leaks raw worker evidence or local paths.
  const secretPath = '/Users/private-secret-user/worktree/secret.rs'
  submit(4, { fromBase: externalTip, owner: 'b4@55555555-5555-4555-8555-555555555555' })
  git('fetch', remote, 'main')
  const staged4 = await integrate(queue, writer, validate, opts)
  assert.equal(staged4.next, 'verify')
  const r4 = queue.take('v-mac@66666666-6666-4666-8666-666666666666', 'bisect-privacy', ['macos'])
  assert.ok(r4)
  queue.report(r4.agent, r4.fence, r4.head, 'blocked', 1, 'panic at ' + secretPath)
  await integrate(queue, writer, validate, opts)
  const afterBisect = summarizeTelemetry(db, repo, { sinceHours: 24, limit: 20, now: Date.now() })
  assert.ok(!JSON.stringify(afterBisect).includes(secretPath))
  assert.equal(afterBisect.throughput.isolatedCandidates, 1)

  // Event-driven wakeup: waitForWake wakes immediately (<500ms) when wakeCoordinator fires (zero busy-polling).
  const { waitForWake, wakeCoordinator } = await import('../telemetry.ts')
  t.mock.timers.reset()
  const wakeFile = join(dir, 'test.wake')
  const t0 = Date.now()
  setTimeout(() => wakeCoordinator(wakeFile), 30)
  const woken = await waitForWake(5000, undefined, wakeFile)
  assert.equal(woken, true)
  assert.ok(Date.now() - t0 < 1500)
})

test('continuousLanding holds landing when concurrency group already has a queued run, keeps staging & verification running behind it, and lands once queued slot clears', async (t) => {
  const { remote, git, queue, writer, submit, passBatch, base } = fixture(t, 4)
  const validate = async () => {}

  // Batch 1 lands on green main.
  submit(1, { owner: 'b1@11111111-1111-4111-8111-111111111111' })
  await integrate(queue, writer, validate, { maxBatchSize: 1, pipelineDepth: 4, continuousLanding: true })
  const b1 = queue.batches().find((b) => b.state === 'checking')!
  passBatch(b1.head)
  const land1 = await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 4,
    continuousLanding: true,
    targetChecks: async (tip) => ({ sha: tip, state: 'passed' }),
  })
  assert.equal(land1.next, 'landed')
  const tip1 = writer.tip()

  // Batch 2 is staged and passes all 4 gates while tip1 is pending on main.
  git('fetch', remote, 'main')
  submit(2, { fromBase: tip1, owner: 'b2@22222222-2222-4222-8222-222222222222' })
  await integrate(queue, writer, validate, { maxBatchSize: 1, pipelineDepth: 4, continuousLanding: true })
  const b2 = queue.batches().find((b) => b.state === 'checking')!
  passBatch(b2.head)

  // Simulate GitHub Actions macos.yml concurrency group: older SHA running + tip1 queued (run 52714740004).
  // Submit candidate 3 while landing is held: landing MUST hold (no eviction!) AND candidate 3 MUST still stage behind b2!
  submit(3, { fromBase: tip1, owner: 'b3@33333333-3333-4333-8333-333333333333' })
  let concurrencySafe = false
  const opts = {
    maxBatchSize: 1,
    pipelineDepth: 4,
    continuousLanding: true,
    targetChecks: async (tip: string) => ({ sha: tip, state: 'pending' }),
    pendingAdvanceCheck: async (tip: string) =>
      concurrencySafe
        ? { safeToAdvance: true }
        : {
            safeToAdvance: false,
            reason: 'target_ci_concurrency_queue',
            workflow: '.github/workflows/macos.yml',
            queuedRunId: 52714740004,
            queuedHead: tip,
            runningRunId: 52710920937,
            runningHead: base,
          },
  }
  const duringHold = await integrate(queue, writer, validate, opts)
  // Landing did NOT advance main (preventing GitHub Actions from cancelling run 52714740004),
  // yet candidate 3 was STILL staged speculatively behind b2 for immediate 4-gate verification!
  assert.equal(writer.tip(), tip1)
  assert.equal(duringHold.next, 'verify')
  const landingHold = 'landingHold' in duringHold ? duringHold.landingHold : undefined
  assert.equal(landingHold?.reason, 'target_ci_concurrency_queue')
  assert.equal(landingHold && 'queuedRunId' in landingHold ? landingHold.queuedRunId : undefined, 52714740004)
  const b3 = queue.batches().find((b) => b.state === 'checking' && b.parent === b2.head)!
  assert.ok(b3, 'candidate 3 should stage speculatively behind held front batch b2')

  // Next tick with nothing new to stage reports explicit concurrency queue hold with exact queuedRunId.
  const waitingHold = await integrate(queue, writer, validate, opts)
  assert.equal(waitingHold.next, 'wait')
  assert.equal('reason' in waitingHold ? waitingHold.reason : undefined, 'target_ci_concurrency_queue')
  assert.equal('queuedRunId' in waitingHold ? waitingHold.queuedRunId : undefined, 52714740004)
  assert.equal(writer.tip(), tip1)

  // Meanwhile verification on b3 keeps progressing while b2 waits on concurrency slot.
  passBatch(b3.head)

  // Once older run completes and tip1 moves from queued -> in_progress (0 queued runs), b2 lands immediately!
  concurrencySafe = true
  const land2 = await integrate(queue, writer, validate, opts)
  assert.equal(land2.next, 'landed')
  assert.equal(land2.head, b2.head)
  assert.equal(writer.tip(), b2.head)

  // Interrupted publishing ('retry') held on target_ci_concurrency_queue MUST return wait directly
  // and MUST NOT stage a competing batch on tip bypassing the publishing batch.
  const tip2 = writer.tip()
  queue.beginBatch(b3.id, tip2)
  git('fetch', remote, 'main')
  submit(4, { fromBase: tip2, owner: 'b4@44444444-4444-4444-8444-444444444444' })
  concurrencySafe = false
  const retryHold = await integrate(queue, writer, validate, opts)
  assert.equal(retryHold.next, 'wait')
  assert.equal('reason' in retryHold ? retryHold.reason : undefined, 'target_ci_concurrency_queue')
  assert.equal(queue.batches().filter((b) => b.state === 'checking').length, 0)
  assert.equal(writer.tip(), tip2)

  // Recover retry into checking and verify target_ci_inflight_cap also keeps behind staging flowing.
  queue.abortPublishing(b3.id)
  await integrate(queue, writer, validate, { maxBatchSize: 1, pipelineDepth: 4, continuousLanding: true })
  const b3Re = queue.batches().find((b) => b.state === 'checking' && b.parent === tip2)!
  passBatch(b3Re.head)
  const capHold = await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 4,
    continuousLanding: true,
    targetChecks: async (tip) => ({ sha: tip, state: 'pending' }),
    pendingAdvanceCheck: async () => ({
      safeToAdvance: false,
      reason: 'target_ci_inflight_cap',
      workflow: '.github/workflows/macos.yml',
    }),
  })
  assert.equal(writer.tip(), tip2)
  assert.equal(capHold.next, 'wait')
  assert.equal('reason' in capHold ? capHold.reason : undefined, 'target_ci_inflight_cap')

  // Even when targetChecks(tip) returns 'passed', publicationHold MUST still call pendingAdvanceCheck(tip)
  // so a serial deployment workflow running on an earlier SHA or an unspawned discovered workflow cannot be evicted.
  let passedGuardSafe = false
  const passedHold = await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 4,
    continuousLanding: true,
    targetChecks: async (tip) => ({ sha: tip, state: 'passed' }),
    pendingAdvanceCheck: async () =>
      passedGuardSafe
        ? { safeToAdvance: true }
        : {
            safeToAdvance: false,
            reason: 'workflow_run_not_spawned',
            workflow: '.github/workflows/release.yml',
          },
  })
  assert.equal(writer.tip(), tip2)
  assert.equal(passedHold.next, 'wait')
  assert.equal('reason' in passedHold ? passedHold.reason : undefined, 'workflow_run_not_spawned')
  assert.equal('workflow' in passedHold ? passedHold.workflow : undefined, '.github/workflows/release.yml')

  passedGuardSafe = true
  const passedLand = await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 4,
    continuousLanding: true,
    targetChecks: async (tip) => ({ sha: tip, state: 'passed' }),
    pendingAdvanceCheck: async () => ({ safeToAdvance: true }),
  })
  assert.equal(passedLand.next, 'landed')
  assert.equal(writer.tip(), b3Re.head)
})

test('opt-in autoReapExpiredChecks and bounded maxAutoRework self-heal read-only checks and blocked candidates without touching writable leases', async (t) => {
  const { db, dir, queue, jobs, rows, base, writer, git, remote } = fixture(t, 6)
  let submitSeq = 0
  const submitAttempt = (n: number, owner: string, content: string) => {
    git('switch', '--detach', base)
    writeFileSync(join(dir, 'file' + n), content)
    git('add', 'file' + n)
    git('commit', '-m', `change ${n} attempt ${++submitSeq}`)
    const source = git('rev-parse', 'HEAD')
    git('push', remote, `HEAD:refs/heads/input/${n}-${submitSeq}`)
    const claim = jobs.claim(rows, n, owner, `req-build-${n}-${submitSeq}`, 'r1', rows[n - 1].scope)
    writer.inspect(source, claim, base)
    return queue.submit(claim, source, base)
  }

  // 1. Submit #1, stage it, and hold active read-only verification checks + an expired WRITABLE build reservation on #2.
  const id1a = submitAttempt(1, 'macmini-1@11111111-1111-4111-8111-111111111111', 'attempt 1')
  await integrate(queue, writer, validate, { maxBatchSize: 1, pipelineDepth: 3 })
  const winCheck = queue.take('win-sgkang-1@22222222-2222-4222-8222-222222222222', 'req-win-1', ['windows'])!
  const macCheck = queue.take('air-macbook-1@33333333-3333-4333-8333-333333333333', 'req-mac-1', ['macos'])!

  // Reserve writable build #2 and force-expire it in SQLite to prove reapStaleChecks NEVER touches writable reservations.
  const writableClaim = jobs.claim(
    rows,
    2,
    'macmini-2@44444444-4444-4444-8444-444444444444',
    'req-write-2',
    'r1',
    rows[1].scope,
  )
  db.prepare("UPDATE reservations SET payload=json_set(payload,'$.expires',?) WHERE request=?").run(
    Date.now() - 600_000,
    'req-write-2',
  )

  // Unexpired checks are NEVER reaped; expired check on an active batch within 2m grace is NOT reaped either.
  assert.equal(queue.reapStaleChecks(Date.now(), 120_000).length, 0)
  db.prepare("UPDATE candidate_checks SET payload=json_set(payload,'$.expires',?) WHERE request=?").run(
    Date.now() - 30_000,
    'req-win-1',
  )
  assert.equal(queue.reapStaleChecks(Date.now(), 120_000).length, 0, 'within 2m grace on active checking batch')

  // Once 2m grace elapses on active batch, reapStaleChecks frees win-sgkang-1's read-only check cleanly.
  db.prepare("UPDATE candidate_checks SET payload=json_set(payload,'$.expires',?) WHERE request=?").run(
    Date.now() - 180_000,
    'req-win-1',
  )
  const reapedGrace = queue.reapStaleChecks(Date.now(), 120_000)
  assert.equal(reapedGrace.length, 1)
  assert.equal(reapedGrace[0].gate, 'windows')
  assert.equal(reapedGrace[0].reason, 'grace_elapsed')
  // Writable build reservation #2 is STILL untouched!
  assert.ok(jobs.list().some((j) => j.number === 2 && j.fence === writableClaim.fence))
  // Late pass/blocked reports from the auto-reaped verifier fail closed, while stop-confirmation
  // released retries succeed idempotently so worker journals clear cleanly without 409 deadlocks.
  assert.throws(
    () => queue.report(winCheck.agent, winCheck.fence, winCheck.head, 'pass', 10, 'late pass'),
    /Report changed/,
  )
  assert.throws(
    () => queue.report(winCheck.agent, winCheck.fence, winCheck.head, 'blocked', 1, 'late block'),
    /Report changed/,
  )
  assert.equal(
    queue.report(winCheck.agent, winCheck.fence, winCheck.head, 'released', 0, 'Worker confirmed stop'),
    'released',
  )
  const reconciled = queue.inspectRequest(winCheck.agent, 'req-win-1')
  assert.equal(reconciled.status, 'completed')
  assert.equal('outcome' in reconciled ? reconciled.outcome : undefined, 'released')

  // 2. Another healthy Windows slot claims the freed gate and reports blocked with a raw private path in evidence.
  const winCheck2 = queue.take('win-sgkang-2@55555555-5555-4555-8555-555555555555', 'req-win-2', ['windows'])!
  queue.report(
    winCheck2.agent,
    winCheck2.fence,
    winCheck2.head,
    'blocked',
    1,
    'Failed at /Users/secret/private/src/a.rs:42',
  )

  // While macCheck is still live/unexpired on the batch, integrate bisects batch -> candidate #1 blocked,
  // but auto-rework MUST wait until macCheck is no longer active!
  await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 3,
    autoReapExpiredChecks: true,
    maxAutoRework: 2,
  })
  assert.equal(queue.list().find((c) => c.id === id1a)?.state, 'blocked', 'do not requeue while live check remains')

  // Once macCheck expires on the now-bisected (inactive) batch, integrate immediately reaps it (no 2m grace needed
  // on dead batch) AND auto-requeues #1 (attempt 1/2) with strictly sanitized category (no raw path leak!).
  db.prepare("UPDATE candidate_checks SET payload=json_set(payload,'$.expires',?) WHERE request=?").run(
    Date.now() - 1000,
    'req-mac-1',
  )
  const healed1 = await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 3,
    autoReapExpiredChecks: true,
    maxAutoRework: 2,
  })
  assert.equal(healed1.next, 'recovered_queue')
  assert.equal('autoReaped' in healed1 ? healed1.autoReaped?.length : 0, 1)
  assert.equal('autoRequeued' in healed1 ? healed1.autoRequeued?.length : 0, 1)
  assert.equal(queue.list().find((c) => c.id === id1a)?.state, 'withdrawn')
  const rw1 = queue.reworkInfo(1)
  assert.equal(rw1?.attempts, 1)
  assert.equal(rw1?.lastCategory, 'gate_blocked:windows')
  assert.ok(!JSON.stringify(rw1).includes('/Users/secret/private'), 'rework record must never echo raw local paths')

  // 3. Builder re-claims #1 (now unlocked!), submits attempt 2, fails again -> auto-requeued (attempt 2/2).
  const id1b = submitAttempt(1, 'macmini-1@11111111-1111-4111-8111-111111111111', 'attempt 2')
  await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 3,
    autoReapExpiredChecks: true,
    maxAutoRework: 2,
  })
  const w2 = queue.take('win-sgkang-2@55555555-5555-4555-8555-555555555555', 'req-win-3', ['windows'])!
  queue.report(w2.agent, w2.fence, w2.head, 'blocked', 1, 'still failing')
  const healed2 = await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 3,
    autoReapExpiredChecks: true,
    maxAutoRework: 2,
  })
  assert.equal(healed2.next, 'recovered_queue')
  assert.equal(queue.list().find((c) => c.id === id1b)?.state, 'withdrawn')
  assert.equal(queue.reworkInfo(1)?.attempts, 2)

  // 4. Attempt 3 fails -> attempts (2) >= maxAutoRework (2), so #1 stays BLOCKED in Needs you (bounded, no loop!).
  const id1c = submitAttempt(1, 'macmini-1@11111111-1111-4111-8111-111111111111', 'attempt 3')
  await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 3,
    autoReapExpiredChecks: true,
    maxAutoRework: 2,
  })
  const w3 = queue.take('win-sgkang-2@55555555-5555-4555-8555-555555555555', 'req-win-4', ['windows'])!
  queue.report(w3.agent, w3.fence, w3.head, 'blocked', 1, 'persistent failure')
  const escalated = await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 3,
    autoReapExpiredChecks: true,
    maxAutoRework: 2,
  })
  assert.equal(escalated.next, 'idle')
  assert.equal(queue.list().find((c) => c.id === id1c)?.state, 'blocked')

  // Telemetry surfaces autoRecovered counts cleanly without leaking private paths.
  const metrics = queue.telemetry({ sinceHours: 24, limit: 20 })
  assert.equal(metrics.autoRecovered?.reapedChecks, 2)
  assert.equal(metrics.autoRecovered?.requeuedCandidates, 2)
  assert.ok(!JSON.stringify(metrics).includes('/Users/secret/private'))

  // Operator withdrawal of blocked candidate resets rework counter.
  queue.operatorWithdraw(id1c)
  assert.equal(queue.reworkInfo(1), null)

  // A historical 'complete' candidate row for a previously closed & reopened issue MUST NOT suppress auto-rework.
  db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(
    repo,
    'historical-complete-3',
    JSON.stringify({
      id: 'historical-complete-3',
      claim: { number: 3, scope: rows[2].scope, parentUrl: null, assignment: null, generation: 1, owner: 'old', fence: 'f-old', expires: 1, revision: 'r0' },
      source: base,
      base,
      head: base,
      core: false,
      state: 'complete',
      submittedAt: 1,
    }),
  )
  const id3 = submitAttempt(3, 'macmini-1@11111111-1111-4111-8111-111111111111', 'reopened attempt 1')
  await integrate(queue, writer, validate, { maxBatchSize: 1, pipelineDepth: 3, autoReapExpiredChecks: true, maxAutoRework: 2 })
  const w3reopen = queue.take('win-sgkang-2@55555555-5555-4555-8555-555555555555', 'req-win-reopen', ['windows'])!
  queue.report(w3reopen.agent, w3reopen.fence, w3reopen.head, 'blocked', 1, 'reopened failure')
  const reopenedHealed = await integrate(queue, writer, validate, {
    maxBatchSize: 1,
    pipelineDepth: 3,
    autoReapExpiredChecks: true,
    maxAutoRework: 2,
  })
  assert.equal(reopenedHealed.next, 'recovered_queue')
  assert.equal(queue.list().find((c) => c.id === id3)?.state, 'withdrawn')
  assert.equal(queue.reworkInfo(3)?.attempts, 1)
})

test('failed speculative batch behind a 4-gate-verified held front is isolated so independent queued candidates restack on the last verified parent without waiting for main CI concurrency', async (t) => {
  const { queue, submit, writer, passBatch, git, remote } = fixture(t, 6)
  submit(1) // front batch (#1660 analog) — passes all 4 gates, held on main CI concurrency
  submit(2) // speculative #2 (#1661 analog) — singleton, hits macos blocked with undetermined diagnostic
  submit(3) // speculative #3 (#1655 analog) — independent, stacked behind #2
  submit(4) // queued (#1662 analog) — independent

  let ciHeld = true
  const concurrencyOpts = {
    maxBatchSize: 1,
    pipelineDepth: 3,
    maxAutoRework: 2,
    continuousLanding: true,
    targetChecks: async (t: string) => ({ sha: t, state: ciHeld ? 'pending' : 'passed' }),
    pendingAdvanceCheck: async () =>
      ciHeld
        ? { safeToAdvance: false, reason: 'target_ci_concurrency_queue' }
        : { safeToAdvance: true },
  }

  // Stage 3-deep chain: B1(#1 on tip) -> B2(#2 on H1) -> B3(#3 on H2); #4 stays queued.
  const initial = await integrate(queue, writer, validate, concurrencyOpts)
  assert.equal(initial.next, 'verify')
  assert.equal(initial.batches.length, 3)
  const [b1, b2, b3] = initial.batches
  assert.deepEqual(b1.issues, [1])
  assert.deepEqual(b2.issues, [2])
  assert.deepEqual(b3.issues, [3])
  assert.equal(b2.parent, b1.head)
  assert.equal(b3.parent, b2.head)

  // Pass all 4 gates on front batch B1 (#1); B1 is now 100% gate-verified, held ONLY on main CI concurrency.
  passBatch(b1.head)
  // Speculative B2 (#2) reports macos blocked with undetermined diagnostic (non-defect).
  const m2 = queue.take('mac-2', 'req-mac-2', ['macos'])!
  assert.equal(m2.head, b2.head)
  queue.report(m2.agent, m2.fence, m2.head, 'blocked', 19, 'timeout under load', {
    failure: {
      class: 'undetermined',
      test: 'doc-examples',
      location: 'docs/examples.test.ts:42',
      predecessorSha: b1.head,
      elapsedMs: 67563,
      timeoutMs: 60000,
      cpuCount: 10,
      loadAvg: [23.76, 28.66, 36.1],
    },
  })

  // Run integrate while B1 is STILL held on target_ci_concurrency_queue (with maxBatchSize=2 to pack #3 and #4):
  // - B2 (#2) is isolated as blocked (diagnostic preserved, NO auto-rework!)
  // - B3 (#3) is superseded and #3 + #4 immediately re-stack onto H1 (b1.head) as a fresh batch!
  const bypassed = await integrate(queue, writer, validate, { ...concurrencyOpts, maxBatchSize: 2 })
  assert.equal(bypassed.next, 'verify')
  assert.equal(bypassed.landingHold?.reason, 'target_ci')
  assert.equal(bypassed.batches.length, 1)
  const bNew = bypassed.batches[0]
  assert.equal(bNew.parent, b1.head)
  assert.deepEqual(bNew.issues, [3, 4])
  assert.notEqual(bNew.head, b2.head)
  assert.notEqual(bNew.head, b3.head)

  // #2 is isolated as blocked with full blockDiagnostic preserved and ZERO auto-rework.
  const blocked2 = queue.list().find((c) => c.claim.number === 2)!
  assert.equal(blocked2.state, 'blocked')
  assert.equal(blocked2.blockDiagnostic?.failure.class, 'undetermined')
  assert.equal(blocked2.blockDiagnostic?.parentSha, b1.head)
  assert.equal(queue.reworkInfo(2), null)

  // Fresh 4-gate verification passes on the bypassed batch [#3, #4] (still while B1 waits for main CI!).
  passBatch(bNew.head)

  // Now main CI concurrency clears: B1 lands, preserving B_new's 4-gate passes, and B_new lands next with ZERO re-checks!
  ciHeld = false
  const landed1 = await integrate(queue, writer, validate, { ...concurrencyOpts, maxBatchSize: 2 })
  assert.equal(landed1.next, 'landed')
  assert.deepEqual(landed1.landed, [1])
  assert.equal(landed1.head, b1.head)

  const landed34 = await integrate(queue, writer, validate, { ...concurrencyOpts, maxBatchSize: 2 })
  assert.equal(landed34.next, 'landed')
  assert.deepEqual(landed34.landed, [3, 4])
  assert.equal(landed34.head, bNew.head)
  assert.equal(git('-C', remote, 'rev-parse', 'main'), bNew.head)
  assert.equal(queue.list().find((c) => c.claim.number === 2)?.state, 'blocked')

  // Multi-candidate defect batch [#2, #3] stacked behind a verified held front bisects in parallel onto the verified parent!
  const f2 = fixture(t, 3)
  f2.submit(1)
  f2.submit(2) // defective
  f2.submit(3) // clean
  let hold2 = true
  const opts2 = {
    maxBatchSize: 2,
    pipelineDepth: 3,
    continuousLanding: true,
    targetChecks: async (t: string) => ({ sha: t, state: hold2 ? 'pending' : 'passed' }),
    pendingAdvanceCheck: async () =>
      hold2 ? { safeToAdvance: false, reason: 'target_ci_concurrency_queue' } : { safeToAdvance: true },
  }
  const sFront = await integrate(f2.queue, f2.writer, validate, { ...opts2, maxBatchSize: 1, pipelineDepth: 1 })
  assert.equal(sFront.next, 'verify')
  const front2 = sFront.batches[0]
  f2.passBatch(front2.head)
  const sMulti = await integrate(f2.queue, f2.writer, validate, opts2)
  assert.equal(sMulti.next, 'verify')
  assert.equal(sMulti.batches.length, 1)
  const multi2 = sMulti.batches[0]
  assert.equal(multi2.parent, front2.head)
  assert.deepEqual(multi2.issues, [2, 3])
  const mMulti = f2.queue.take('lin-m', 'req-lin-m', ['linux'])!
  f2.queue.report(mMulti.agent, mMulti.fence, mMulti.head, 'blocked', 1, 'unit test failed', {
    failure: { class: 'defect', test: 't2', location: 'src/t2.test.ts:10' },
  })
  const splitOnVerified = await integrate(f2.queue, f2.writer, validate, opts2)
  assert.equal(splitOnVerified.next, 'verify')
  assert.equal(splitOnVerified.batches.length, 2)
  assert.equal(splitOnVerified.batches[0].parent, front2.head)
  assert.equal(splitOnVerified.batches[1].parent, front2.head)
  // #2 fails alone, #3 passes all 4 gates on front2.head; once main CI clears, front2 then #3 land without re-checking #3!
  const b2Check = f2.queue.take('lin-2', 'req-lin-2', ['linux'])!
  const b2Half = splitOnVerified.batches.find((b) => b.issues.includes(2))!
  const b3Half = splitOnVerified.batches.find((b) => b.issues.includes(3))!
  assert.ok(b2Check.head === b2Half.head || b2Check.head === b3Half.head)
  if (b2Check.head === b2Half.head) {
    f2.queue.report(b2Check.agent, b2Check.fence, b2Check.head, 'blocked', 1, 'unit test failed', {
      failure: { class: 'defect' },
    })
    f2.passBatch(b3Half.head)
  } else {
    f2.queue.report(b2Check.agent, b2Check.fence, b2Check.head, 'pass', 1, 'ok')
    for (const g of gates.filter((x) => x !== 'linux')) {
      const r = f2.queue.take('v3-' + g, 'r3-' + g, [g])!
      f2.queue.report(r.agent, r.fence, r.head, 'pass', 1, 'ok')
    }
    const r2 = f2.queue.take('lin-2b', 'req-lin-2b', ['linux'])!
    f2.queue.report(r2.agent, r2.fence, r2.head, 'blocked', 1, 'unit test failed', {
      failure: { class: 'defect' },
    })
  }
  hold2 = false
  const landF2 = await integrate(f2.queue, f2.writer, validate, opts2)
  assert.equal(landF2.next, 'landed')
  assert.deepEqual(landF2.landed, [1])
  const land3 = await integrate(f2.queue, f2.writer, validate, opts2)
  assert.equal(land3.next, 'landed')
  assert.deepEqual(land3.landed, [3])
  assert.equal(f2.queue.list().find((c) => c.claim.number === 2)?.state, 'blocked')

  // Edge case A: MergeConflictError in tryStageGroup on unlanded bisectParent !== tip MUST defer cleanly
  // (never permanently block clean candidates against an unlanded parent) and fall back to tip if front is invalidated!
  const f3 = fixture(t, 3)
  f3.submit(1)
  f3.submit(2)
  f3.submit(3)
  const opts3 = {
    maxBatchSize: 2,
    pipelineDepth: 3,
    continuousLanding: true,
    targetChecks: async (t: string) => ({ sha: t, state: 'pending' }),
  }
  const s3Front = await integrate(f3.queue, f3.writer, validate, { ...opts3, maxBatchSize: 1, pipelineDepth: 1 })
  assert.equal(s3Front.next, 'verify')
  const front3 = s3Front.batches[0]
  f3.passBatch(front3.head)
  const s3Multi = await integrate(f3.queue, f3.writer, validate, opts3)
  assert.equal(s3Multi.next, 'verify')
  const r3m = f3.queue.take('lin-3m', 'req-lin-3m', ['linux'])!
  f3.queue.report(r3m.agent, r3m.fence, r3m.head, 'blocked', 1, 'defect', { failure: { class: 'defect' } })

  // Inject MergeConflictError ONLY when stacking onto unlanded front3.head during bisect staging.
  const conflictOnUnlandedWriter = {
    ...f3.writer,
    stack: (c: Parameters<typeof f3.writer.stack>[0], parent: string) => {
      if (parent === front3.head) throw new MergeConflictError('transient unlanded conflict')
      return f3.writer.stack(c, parent)
    },
  }
  const deferred = await integrate(f3.queue, conflictOnUnlandedWriter, validate, opts3)
  assert.equal(deferred.next, 'wait')
  // Candidates #2 and #3 remain queued (NOT permanently blocked!) and BisectGroups stay pending.
  assert.equal(f3.queue.list().find((c) => c.claim.number === 2)?.state, 'queued')
  assert.equal(f3.queue.list().find((c) => c.claim.number === 3)?.state, 'queued')
  assert.equal(f3.queue.bisects().length, 2)

  // Now front #1 fails publish-time validation (CandidateInvalidError): bisect groups fall back to live tip and stage cleanly!
  const fallback = await integrate(
    f3.queue,
    f3.writer,
    async (c) => {
      if (c.claim.number === 1) throw new CandidateInvalidError('issue_closed')
    },
    opts3,
  )
  assert.equal(fallback.next, 'verify')
  assert.equal(fallback.batches.length, 2)
  assert.equal(fallback.batches[0].parent, f3.base)
  assert.equal(fallback.batches[1].parent, f3.base)

  // Edge case B: Multi-candidate batch blocked with non-defect diagnostic behind a verified held front
  // pauses as 'Paused · diagnosis' without auto-bisecting while superseding downstream speculative work.
  const { batchPositionLabel } = await import('../src/fleetView.ts')
  const f4 = fixture(t, 4)
  f4.submit(1)
  f4.submit(2)
  f4.submit(3)
  f4.submit(4)
  const opts4 = {
    maxBatchSize: 2,
    pipelineDepth: 3,
    continuousLanding: true,
    targetChecks: async (t: string) => ({ sha: t, state: 'pending' }),
  }
  const s4Front = await integrate(f4.queue, f4.writer, validate, { ...opts4, maxBatchSize: 1, pipelineDepth: 1 })
  assert.equal(s4Front.next, 'verify')
  const front4 = s4Front.batches[0]
  f4.passBatch(front4.head)
  const s4Chain = await integrate(f4.queue, f4.writer, validate, opts4)
  assert.equal(s4Chain.next, 'verify')
  assert.equal(s4Chain.batches.length, 2)
  const [mid4, tail4] = s4Chain.batches
  assert.deepEqual(mid4.issues, [2, 3])
  assert.deepEqual(tail4.issues, [4])
  const r4m = f4.queue.take('mac-4m', 'req-mac-4m', ['macos'])!
  f4.queue.report(r4m.agent, r4m.fence, r4m.head, 'blocked', 19, 'overloaded', {
    failure: { class: 'environment', cpuCount: 10, loadAvg: [24, 28, 35] },
  })
  const paused4 = await integrate(f4.queue, f4.writer, validate, opts4)
  assert.equal(paused4.next, 'wait')
  const st4 = f4.queue.status()
  assert.equal(st4.pendingBisects, 0)
  const midStatus = st4.batches.find((b) => b.id === mid4.id)!
  assert.equal(midStatus.blockDiagnostic?.failure.class, 'environment')
  assert.equal(f4.queue.batches().find((b) => b.id === tail4.id)?.state, 'superseded')
  assert.equal(batchPositionLabel(midStatus, f4.base, 1, st4.batches), 'Paused · diagnosis')
})

test('repairMode="pull_request" binds single isolated repair PR reservation to failing SHA, blocks normal/duplicate/direct integration, and preserves PR review/CI/approval', async (t) => {
  const { scope } = await import('../src/workflow.ts')
  const { dashboard, isEligibleRepairIssue } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')

  const failingSha = 'b'.repeat(40)
  const otherSha = 'c'.repeat(40)

  // 1. Strict repair contract parsing in ```bakery``` block.
  const validBody =
    '```bakery\n' +
    JSON.stringify({
      paths: ['packages/compiler/src/svg.ts'],
      devices: [],
      dependsOn: [],
      repair: {
        failingSha,
        repro: 'pnpm test -- svg-transform',
        verify: 'Scaffold smoke + Linux CI + independent review',
      },
    }) +
    '\n```'
  const parsedValid = scope(validBody)
  assert.ok(parsedValid?.repair)
  assert.equal(parsedValid!.repair!.failingSha, failingSha)
  // Malformed repair contracts fail closed (return undefined -> declare_scope).
  assert.equal(
    scope('```bakery\n{"paths":["a.ts"],"repair":{"failingSha":"short","repro":"x","verify":"y"}}\n```'),
    undefined,
  )
  assert.equal(
    scope(`\`\`\`bakery\n{"paths":["a.ts"],"repair":{"failingSha":"${failingSha}","repro":"  ","verify":"y"}}\n\`\`\``),
    undefined,
  )
  assert.equal(
    scope(`\`\`\`bakery\n{"paths":["a.ts"],"repair":{"failingSha":"${failingSha}","repro":"x","verify":"y","extra":1}}\n\`\`\``),
    undefined,
  )

  // 2. Eligibility checks: pull_request mode requires exact failingSha + repro + verify.
  const makeTicket = (number: number, path: string, labels: string[], body?: string) =>
    ticket({
      number,
      title: 'Issue #' + number,
      url: 'https://github.com/org/repo/issues/' + number,
      state: 'OPEN',
      updatedAt: '2026-12-31T00:00:00Z',
      repository: { nameWithOwner: 'org/repo' },
      status: { name: 'Todo' },
      assignees: { nodes: [] },
      subIssues: { totalCount: 0 },
      labels: { nodes: labels.map((name) => ({ name })) },
      body: body ?? '```bakery\n{"paths":["' + path + '"],"devices":[],"dependsOn":[]}\n```',
    })

  const normalIssue = makeTicket(10, 'src/normal.ts', ['bakery:ready'])
  const repairNoContract = makeTicket(11, 'src/r1.ts', ['bakery:ready', 'bakery:repair'])
  const repairWrongSha = makeTicket(
    12,
    'src/r2.ts',
    ['bakery:ready', 'bakery:repair'],
    `\`\`\`bakery\n{"paths":["src/r2.ts"],"repair":{"failingSha":"${otherSha}","repro":"pnpm test","verify":"CI"}}\n\`\`\``,
  )
  const repairValid = makeTicket(13, 'src/r3.ts', ['bakery:ready', 'bakery:repair'], validBody)
  const repairValid2 = makeTicket(
    14,
    'src/r4.ts',
    ['bakery:ready', 'bakery:repair'],
    `\`\`\`bakery\n{"paths":["src/r4.ts"],"repair":{"failingSha":"${failingSha}","repro":"pnpm test","verify":"CI"}}\n\`\`\``,
  )

  assert.equal(isEligibleRepairIssue(normalIssue, failingSha, 'pull_request'), false)
  assert.equal(isEligibleRepairIssue(repairNoContract, failingSha, 'pull_request'), false)
  assert.equal(isEligibleRepairIssue(repairWrongSha, failingSha, 'pull_request'), false)
  assert.equal(isEligibleRepairIssue(repairValid, failingSha, 'pull_request'), true)
  // Even in direct mode, mismatched failingSha is rejected fail-closed.
  assert.equal(isEligibleRepairIssue(repairWrongSha, failingSha, 'direct'), false)

  // 3. Atomic single-repair mutual exclusion in queue.ts:claim (two builders racing on #13 and #14).
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const jobs = reservations(db, 'org/repo')
  const rows = [normalIssue, repairNoContract, repairWrongSha, repairValid, repairValid2]
  const c1 = jobs.claim(rows, 13, 'slot-1@11111111-1111-4111-8111-111111111111', 'req-r1', repairValid.revision, repairValid.scope!, new Map(), {
    repairBase: failingSha,
    delivery: 'pull_request',
  })
  assert.equal(c1.repairBase, failingSha)
  assert.equal(c1.delivery, 'pull_request')
  // Second repair reservation on a different issue (#14) MUST be rejected atomically!
  assert.throws(
    () =>
      jobs.claim(rows, 14, 'slot-2@22222222-2222-4222-8222-222222222222', 'req-r2', repairValid2.revision, repairValid2.scope!, new Map(), {
        repairBase: failingSha,
        delivery: 'pull_request',
      }),
    /Repair reservation already active/,
  )
  // Replaying with wrong repairBase fails closed.
  assert.throws(
    () =>
      jobs.claim(rows, 13, 'slot-1@11111111-1111-4111-8111-111111111111', 'req-r1', repairValid.revision, repairValid.scope!, new Map(), {
        repairBase: otherSha,
        delivery: 'pull_request',
      }),
    /Spent or mismatched request/,
  )

  // 4. Dashboard & swarm visibility: normal candidates suppressed on failing main; single repair_pr brief
  //    emitted ONLY when valid contract matches failingSha and NO active repair reservation/PR exists.
  const failingDelivery = {
    branch: 'main',
    main: { sha: failingSha, state: 'failed' as const, problems: [{ name: 'Scaffold smoke', result: 'failure', url: 'https://github.com/org/repo/runs/1' }] },
    pulls: [] as any[],
    truncated: false,
  }
  // When no active repair reservation or PR exists, dashboard + swarm surface single claim_repair_pr_work / repair_pr brief
  // and NEVER emit normal candidate #10.
  const boardReady = dashboard('org/repo', 'local-coordinator-only', failingDelivery as any, rows, [], 8, [], null, [], null)
  assert.ok(boardReady.recovery.nextPermittedActions.some((a) => a.action === 'claim_repair_pr_work' && a.ref === '#13'))
  const waveReady = frame(boardReady, 8)
  const repairBriefs = waveReady.briefs.filter(
    (b): b is Extract<typeof b, { kind: 'repair_pr' | 'repair' }> => b.kind === 'repair_pr',
  )
  assert.equal(repairBriefs.length, 1)
  assert.equal(repairBriefs[0].number, 13)
  assert.equal(waveReady.briefs.some((b) => b.kind === 'candidate'), false)

  // Once repair reservation c1 is active, duplicate claim_repair_pr_work / repair_pr brief is suppressed.
  const boardReserved = dashboard('org/repo', 'local-coordinator-only', failingDelivery as any, rows, [c1], 8, [], null, [], null)
  assert.equal(boardReserved.recovery.nextPermittedActions.some((a) => a.action === 'claim_repair_pr_work'), false)
  assert.equal(frame(boardReserved, 8).briefs.some((b) => b.kind === 'repair_pr'), false)

  // Once an open repair PR exists on GitHub, duplicate repair reservation is also suppressed.
  const withOpenRepairPr = {
    ...failingDelivery,
    pulls: [
      {
        number: 99,
        title: 'fix: restore main',
        url: 'https://github.com/org/repo/pull/99',
        draft: false,
        author: 'alice',
        source: 'fix/main-repair',
        head: 'd'.repeat(40),
        base: failingSha,
        target: 'main',
        labels: ['queue: repair'],
        ci: 'PENDING',
        review: 'REVIEW_REQUIRED',
        nextAction: 'Independent review',
        overlaps: [],
        waitingHours: 0,
        dependsOn: [],
        issues: [13],
        failedChecks: [],
      },
    ],
  }
  const boardWithPr = dashboard('org/repo', 'local-coordinator-only', withOpenRepairPr as any, rows, [], 8, [], null, [], null)
  assert.equal(boardWithPr.recovery.nextPermittedActions.some((a) => a.action === 'claim_repair_pr_work'), false)
  assert.equal(frame(boardWithPr, 8).briefs.some((b) => b.kind === 'repair_pr'), false)

  // 5. Direct integration stays strictly BLOCKED under repairMode="pull_request":
  //    integrate() refuses to stage or land any repair candidate on failing main — even when
  //    targetChecks is omitted OR when a repair batch was already 4-gate-verified / publishing!
  const fPr = fixture(t, 3)
  const rCandId = fPr.submit(1, { repair: true, repairBase: fPr.base })
  const resPr = await integrate(fPr.queue, fPr.writer, validate, {
    repairMode: 'pull_request',
    targetChecks: async (tip) => ({ sha: tip, state: 'failed' }),
  })
  assert.notEqual(resPr.next, 'landed')
  assert.notEqual(resPr.next, 'verify')
  const blockedRepair = fPr.queue.list().find((c) => c.id === rCandId)!
  assert.equal(blockedRepair.state, 'blocked')
  assert.equal(blockedRepair.blockReason, 'repair_pr_required')
  assert.equal(fPr.git('-C', fPr.remote, 'rev-parse', 'main'), fPr.base)

  // Already-staged & 4-gate-verified repair batch (and even without targetChecks!) is STILL blocked, never landed!
  const rCandId2 = fPr.submit(2, { repair: true, repairBase: fPr.base })
  const stagedR2 = await integrate(fPr.queue, fPr.writer, validate, {
    repairMode: 'direct',
    targetChecks: async (tip) => ({ sha: tip, state: 'failed' }),
  })
  assert.equal(stagedR2.next, 'verify')
  fPr.passBatch(stagedR2.batches[0].head)
  const resPrNoTargetChecks = await integrate(fPr.queue, fPr.writer, validate, {
    repairMode: 'pull_request',
  })
  assert.equal(resPrNoTargetChecks.next, 'wait')
  assert.equal('reason' in resPrNoTargetChecks && resPrNoTargetChecks.reason, 'repair_pr_required')
  assert.equal(fPr.queue.list().find((c) => c.id === rCandId2)?.state, 'blocked')
  assert.equal(fPr.queue.list().find((c) => c.id === rCandId2)?.blockReason, 'repair_pr_required')
  assert.equal(fPr.git('-C', fPr.remote, 'rev-parse', 'main'), fPr.base)

  // 6. Historical blocked or landed repair candidates in `candidates` MUST NOT brick future repair reservations!
  const histDb = new DatabaseSync(':memory:')
  t.after(() => histDb.close())
  const histJobs = reservations(histDb, 'org/repo')
  const histQueue = candidates(histDb, 'org/repo')
  const histOldClaim = histJobs.claim(rows, 13, 'slot-old@11111111-1111-4111-8111-111111111111', 'req-old', repairValid.revision, repairValid.scope!, new Map(), {
    repairBase: otherSha,
    delivery: 'direct',
  })
  const histCandId = histQueue.submit(histOldClaim, 'e'.repeat(40), otherSha, { core: true, repair: true, repairBase: otherSha })
  histQueue.blockCandidate(histCandId, 'repair_base_moved')
  assert.equal(histQueue.list().find((c) => c.id === histCandId)?.state, 'blocked')
  // Now a fresh repair reservation for the new failingSha MUST succeed cleanly!
  const freshRepair = histJobs.claim(rows, 14, 'slot-new@22222222-2222-4222-8222-222222222222', 'req-new', repairValid2.revision, repairValid2.scope!, new Map(), {
    repairBase: failingSha,
    delivery: 'pull_request',
  })
  assert.equal(freshRepair.number, 14)
  assert.equal(freshRepair.repairBase, failingSha)
})
