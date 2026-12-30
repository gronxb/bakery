import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { candidates, gates } from '../candidates.ts'
import { acceptDirect, verifyDirect } from '../direct.ts'

const repo = 'gronxb/bake-native'
const sha = 'a'.repeat(40)
const head = 'b'.repeat(40)
const main = 'c'.repeat(40)
const input = { number: 42, landed: sha, head }
const digest = (raw: { title: string; body: string; closed_at: string }) =>
  createHash('sha256').update(JSON.stringify([raw.title, raw.body, raw.closed_at])).digest('hex')
const receipt = { ...input, issueDigest: digest({ title: 'First request', body: '```bakery\n{"paths":["src/index.ts"],"devices":[],"dependsOn":[]}\n```', closed_at: '2026-01-01T00:00:00Z' }), evidence: 'Hermes first request succeeded in both builds', count: 2 }

function fixture(t: test.TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = candidates(db, repo)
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
  for (const gate of gates) {
    db.prepare('INSERT INTO candidate_checks(repo,request,payload) VALUES(?,?,?)').run(repo, gate,
      JSON.stringify({ id: 'batch', head, gate, agent: gate, outcome: 'pass', count: 1, evidence: 'checked' }))
  }
  const run = { id: 101, event: 'push', status: 'completed', head_branch: 'main', head_sha: head, path: '.github/workflows/parity.yml', conclusion: 'success' }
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
  await assert.rejects(verifyDirect(queue, input, io))
  for (const actor of ['mini@new', 'other', 'outsider']) {
    await assert.rejects(acceptDirect(queue, receipt, actor, io.get))
  }
  await acceptDirect(queue, receipt, 'linux', io.get)
  await acceptDirect(queue, receipt, 'linux', io.get)
  await assert.rejects(acceptDirect(queue, { ...receipt, count: 3 }, 'linux', io.get))
  await verifyDirect(queue, input, io)
  await verifyDirect(queue, input, io)
  assert.deepEqual(issue.labels.map(l => l.name), ['keep', 'bakery:verified'])
})

test('a wrong commit, incomplete gate, changed acceptance scope or pending CI cannot verify a landing', async (t) => {
  const { queue, issue, io, run, db } = fixture(t)
  await assert.rejects(acceptDirect(queue, { ...receipt, landed: head }, 'linux', io.get))
  await acceptDirect(queue, receipt, 'linux', io.get)
  run.conclusion = 'pending'
  await assert.rejects(verifyDirect(queue, input, io))
  run.conclusion = 'success'
  issue.title = 'New requirements'
  await assert.rejects(verifyDirect(queue, input, io))
  issue.title = 'First request'
  db.prepare("DELETE FROM candidate_checks WHERE request='windows'").run()
  await assert.rejects(verifyDirect(queue, input, io))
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
    }))
    assert.deepEqual(issue.labels.map(l => l.name), ['bakery:ready','keep'])
  }
})

test('a lost label acknowledgement resumes without creating a second verification', async (t) => {
  const { queue, issue, io } = fixture(t)
  await acceptDirect(queue, receipt, 'linux', io.get)
  await assert.rejects(verifyDirect(queue, input, {
    ...io,
    async add(path, name) { await io.add(path, name); throw Error('offline') },
  }), /offline/)
  await verifyDirect(queue, input, io)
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
  await verifyDirect(queue, input, io)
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
    }))
    assert.deepEqual(issue.labels.map(l => l.name), ['bakery:ready','keep'])
  }
})

test('cancelled jobs=0 push workflow run cannot mark verified, while a newer approved green rerun with jobs > 0 succeeds', async (t) => {
  const { queue, issue, io, run } = fixture(t)
  await acceptDirect(queue, receipt, 'linux', io.get)

  const parityRun = { ...run, id: 52714740001, path: '.github/workflows/parity.yml', conclusion: 'success' }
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
        if (path.includes('/actions/runs?')) return { total_count: 2, workflow_runs: [parityRun, evictedMacRun] }
        if (path.includes('/actions/runs/52714740004/jobs')) return { total_count: 0, jobs: [] }
        if (path.includes('/actions/runs/52714740001/jobs')) return { total_count: 5, jobs: [{ id: 1 }] }
        return io.get(path)
      },
    }),
    /52714740004.*cancelled/i,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['bakery:ready', 'keep'])

  // 2. Even a phantom success with 0 jobs MUST fail closed.
  const zeroJobSuccess = { ...evictedMacRun, id: 52714740009, conclusion: 'success' }
  await assert.rejects(
    verifyDirect(queue, input, {
      ...io,
      async get(path) {
        if (path.includes('/actions/runs?')) return { total_count: 2, workflow_runs: [parityRun, zeroJobSuccess] }
        if (path.includes('/actions/runs/52714740009/jobs')) return { total_count: 0, jobs: [] }
        if (path.includes('/actions/runs/52714740001/jobs')) return { total_count: 5, jobs: [{ id: 1 }] }
        return io.get(path)
      },
    }),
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
            workflow_runs: [parityRun, { ...evictedMacRun, id: undefined, conclusion: 'success' }],
          }
        if (path.includes('/actions/runs/52714740001/jobs')) return { total_count: 5, jobs: [{ id: 1 }] }
        return io.get(path)
      },
    }),
    /Missing numeric run ID/i,
  )
  assert.deepEqual(issue.labels.map((l) => l.name), ['bakery:ready', 'keep'])

  // 3. Once a maintainer explicitly approves a rerun that succeeds with jobs > 0, verifyDirect succeeds.
  const rerunMacSuccess = { ...evictedMacRun, id: 52720000000, conclusion: 'success' }
  await verifyDirect(queue, input, {
    ...io,
    async get(path) {
      if (path.includes('/actions/runs?'))
        return { total_count: 3, workflow_runs: [parityRun, evictedMacRun, rerunMacSuccess] }
      if (path.includes('/actions/runs/52720000000/jobs')) return { total_count: 3, jobs: [{ id: 1 }] }
      if (path.includes('/actions/runs/52714740001/jobs')) return { total_count: 5, jobs: [{ id: 1 }] }
      return io.get(path)
    },
  })
  assert.deepEqual(issue.labels.map((l) => l.name), ['keep', 'bakery:verified'])
})
