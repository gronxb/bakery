import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'

function workspace(t: test.TestContext, repo: string) {
  const home = mkdtempSync(join(tmpdir(), 'bakery-stdio-'))
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'coordinator-id'), 'a'.repeat(24))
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
  const { home, connect } = workspace(t, 'gronxb/bake-native')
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
  const { home, connect } = workspace(t, 'gronxb/bake-native')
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
