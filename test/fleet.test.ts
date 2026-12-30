import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { candidates, takeCandidate, takeWork } from '../candidates.ts'
import { fleetRequest, fleetSlots, hashWorkerToken, host } from '../fleet.ts'
import { installationReader } from '../installation.ts'
import type { FleetConfig } from '../landing.ts'
import { reservations } from '../queue.ts'
import { ticket } from '../src/issues.ts'
import { capacityFull, team } from '../team.ts'
import { acquirePoolSlot, loadSlotPool, parseCoordinatorUrl, postWorkerAction, readWorkerToken, worker } from '../worker.ts'

const repo = 'org/repo'
const cli = fileURLToPath(new URL('../cli/main.ts', import.meta.url))
const uuid1 = '11111111-1111-4111-8111-111111111111'
const uuid2 = '22222222-2222-4222-8222-222222222222'
const uuid3 = '33333333-3333-4333-8333-333333333333'
const shaA = 'a'.repeat(40)
const shaB = 'b'.repeat(40)

function makeConfig(overrides: Partial<FleetConfig> = {}): FleetConfig {
  return {
    repo,
    directory: '/tmp/unused.git',
    remote: '/tmp/remote.git',
    target: 'main',
    ...overrides,
  }
}

function makeIssue(number: number, path: string) {
  return ticket({
    number,
    title: 'Task ' + number,
    url: 'https://github.com/' + repo + '/issues/' + number,
    repository: { nameWithOwner: repo },
    state: 'OPEN',
    updatedAt: 'r1',
    labels: { nodes: [{ name: 'bakery:ready' }] },
    assignees: { nodes: [] },
    subIssues: { totalCount: 0 },
    body: '```bakery\n' + JSON.stringify({ paths: [path] }) + '\n```',
  })
}

test('worker URL validation allows HTTPS, loopback tunnels and Tailscale while rejecting plaintext public HTTP', (t) => {
  assert.equal(parseCoordinatorUrl({ url: 'https://mac-mini.tail.ts.net' }), 'https://mac-mini.tail.ts.net/worker')
  assert.equal(parseCoordinatorUrl({ url: 'https://mac-mini.tail.ts.net/worker' }), 'https://mac-mini.tail.ts.net/worker')
  assert.equal(parseCoordinatorUrl({ url: 'http://127.0.0.1:4388' }), 'http://127.0.0.1:4388/worker')
  assert.equal(parseCoordinatorUrl({ url: 'http://[::1]:4388/worker' }), 'http://[::1]:4388/worker')
  assert.equal(parseCoordinatorUrl({ host: '100.64.0.1', port: 4388 }), 'http://100.64.0.1:4388/worker')
  assert.equal(parseCoordinatorUrl({ url: 'http://100.127.255.254:4388/worker' }), 'http://100.127.255.254:4388/worker')

  for (const bad of [
    { url: 'http://192.168.1.20:4388/worker' },
    { url: 'http://example.com:4388/worker' },
    { url: 'http://100.63.255.255:4388/worker' },
    { url: 'http://100.128.0.1:4388/worker' },
    { url: 'https://user:pass@mac-mini.tail.ts.net/worker' },
    { url: 'https://mac-mini.tail.ts.net/other' },
    { url: 'https://mac-mini.tail.ts.net/worker?x=1' },
    { url: 'file:///etc/passwd' },
    {},
  ]) {
    assert.throws(() => parseCoordinatorUrl(bad))
  }

  const dir = mkdtempSync(join(tmpdir(), 'bakery-token-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'worker.token')
  writeFileSync(file, '  bks_from_file\n', { mode: 0o600 })
  assert.equal(readWorkerToken(file, {}), 'bks_from_file')
  assert.equal(readWorkerToken(undefined, { BAKERY_WORKER_TOKEN: ' bks_from_env ' }), 'bks_from_env')
  assert.equal(readWorkerToken(undefined, {}), undefined)
})

test('coordinator enforces dual auth across Boat.dev tokens, Tailscale devices, mixed roles and HTTP guards', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)

  const boat = slots.enroll({ name: 'boat-1', roles: ['build', 'linux'] })
  assert.equal(boat.auth, 'token')
  assert.ok(boat.token?.startsWith('bks_'))

  const win = slots.enroll({ name: 'win-1', roles: ['windows', 'review'], device: 'n-win-stable', withToken: false })
  assert.equal(win.auth, 'device')
  assert.equal(win.token, undefined)

  const air = slots.enroll({ name: 'air-1', roles: ['macos'], device: 'n-air-stable' })
  assert.equal(air.auth, 'device+token')
  assert.ok(air.token)

  assert.throws(() => slots.enroll({ name: 'bad', roles: ['linux'], withToken: false }), /device ID or a bearer token/)

  const unauthSlot = 'local@' + uuid1
  const config = makeConfig({
    workers: { [unauthSlot]: ['build'] },
    tokens: {},
  })

  const calls: { action: string; slot?: string; args: any }[] = []
  const dispatch = async (action: string, args: any, slot?: string) => {
    calls.push({ action, slot, args })
    return { ok: true, action, slot }
  }

  await assert.rejects(
    fleetRequest(repo, { token: 'bks_wrong' }, { slot: boat.slot, action: 'take', args: { requestId: uuid1 } }, { db, config, run: dispatch }),
    /Invalid worker token/,
  )
  await fleetRequest(repo, { token: boat.token }, { slot: boat.slot, action: 'work', args: { requestId: uuid1 } }, { db, config, run: dispatch })
  await fleetRequest(repo, { token: boat.token }, { slot: boat.slot, action: 'take', args: { requestId: uuid1 } }, { db, config, run: dispatch })
  await fleetRequest(repo, { token: boat.token }, { slot: boat.slot, action: 'candidate_take', args: { requestId: uuid2 } }, { db, config, run: dispatch })
  await fleetRequest(repo, { token: boat.token }, { slot: boat.slot, action: 'recover', args: { requestId: uuid1, kind: 'issue', stopped: true } }, { db, config, run: dispatch })
  assert.deepEqual(
    calls.map((c) => [c.action, c.slot]),
    [
      ['work', boat.slot],
      ['register', boat.slot],
      ['take', boat.slot],
      ['register', boat.slot],
      ['candidate_take', boat.slot],
      ['recover', boat.slot],
    ],
  )

  await fleetRequest(repo, { node: 'n-win-stable' }, { slot: win.slot, action: 'candidate_take', args: { requestId: uuid3 } }, { db, config, run: dispatch })
  await assert.rejects(
    fleetRequest(repo, { node: 'n-win-stable' }, { slot: win.slot, action: 'take', args: { requestId: uuid3 } }, { db, config, run: dispatch }),
    /outside assigned role/,
  )
  await assert.rejects(
    fleetRequest(repo, {}, { slot: win.slot, action: 'candidate_take', args: { requestId: uuid3 } }, { db, config, run: dispatch }),
    /Unregistered device/,
  )

  await assert.rejects(
    fleetRequest(repo, { node: 'n-air-stable' }, { slot: air.slot, action: 'candidate_take', args: { requestId: uuid3 } }, { db, config, run: dispatch }),
    /Invalid worker token/,
  )
  await assert.rejects(
    fleetRequest(repo, { token: air.token }, { slot: air.slot, action: 'candidate_take', args: { requestId: uuid3 } }, { db, config, run: dispatch }),
    /Unregistered device/,
  )
  await fleetRequest(
    repo,
    { node: 'n-air-stable', token: air.token },
    { slot: air.slot, action: 'candidate_take', args: { requestId: uuid3 } },
    { db, config, run: dispatch },
  )

  await assert.rejects(
    fleetRequest(repo, {}, { slot: unauthSlot, action: 'take', args: { requestId: uuid1 } }, { db, config, run: dispatch }),
    /no remote authentication proof/,
  )

  const server = await host(repo, {
    port: 0,
    bind: 'loopback',
    publicHost: 'mac-mini.tail.ts.net',
    db,
    config,
    run: dispatch,
  })
  t.after(() => server.close())
  const endpoint = server.addresses[0]

  const ok = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + boat.token },
    body: JSON.stringify({ slot: boat.slot, action: 'work', args: { requestId: uuid1 } }),
  })
  assert.equal(ok.status, 200)

  const csrf = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
      Authorization: 'Bearer ' + boat.token,
    },
    body: JSON.stringify({ slot: boat.slot, action: 'take', args: { requestId: uuid1 } }),
  })
  assert.equal(csrf.status, 403)

  const deviceOnLoopback = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slot: win.slot, action: 'candidate_take', args: { requestId: uuid3 } }),
  })
  assert.equal(deviceOnLoopback.status, 403)

  const forbidden = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + boat.token },
    body: JSON.stringify({ slot: boat.slot, action: 'integrate', args: {} }),
  })
  assert.equal(forbidden.status, 400)

  // Stale assignment reports receive an actionable code so remote workers know to release cleanly.
  const staleServer = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config,
    run: async () => {
      throw Error('Stale or empty result. Stop and release.')
    },
  })
  t.after(() => staleServer.close())
  const stale = await fetch(staleServer.addresses[0], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + boat.token },
    body: JSON.stringify({
      slot: boat.slot,
      action: 'candidate_report',
      args: { fence: uuid1, head: shaA, verdict: 'pass', count: 1, evidence: 'ok', stopped: true },
    }),
  })
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).code, 'stale_assignment')
})

test('stopped or destroyed Boat.dev VMs stay held until confirmed stopped, revoke cleanly and allow operator withdrawal', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const queue = candidates(db, repo)
  const jobs = reservations(db, repo)
  const roster = team(db, repo)
  const config = makeConfig()

  const boatBuilder = slots.enroll({ name: 'boat-build-1', roles: ['build', 'linux'] })
  const boatVerifier = slots.enroll({ name: 'boat-linux-1', roles: ['linux'] })
  const boatFork = slots.enroll({ name: 'boat-linux-2', roles: ['linux'] })

  const rows = [makeIssue(1, 'src/a'), makeIssue(2, 'src/b')]
  const claim1 = jobs.claim(rows, 1, boatBuilder.slot, uuid1, 'r1', rows[0].scope)
  const cid = queue.submit(claim1, shaA, shaB)
  const batch1 = queue.stageBatch({ candidateIds: [cid], parent: shaB, head: shaA, commits: { [cid]: shaA }, core: false })
  jobs.claim(rows, 2, boatBuilder.slot, uuid2, 'r1', rows[1].scope)

  roster.register({ agent: boatVerifier.slot, role: 'verify', capabilities: ['linux'] })
  const check1 = queue.take(boatVerifier.slot, uuid3, ['linux'])
  assert.equal(check1?.gate, 'linux')
  assert.equal(check1?.id, batch1.id)

  assert.throws(
    () => roster.register({ agent: boatVerifier.slot, role: 'implement', capabilities: ['build', 'linux'] }),
    /Stop active work/,
  )

  const listed = slots.list(config)
  const listedText = JSON.stringify(listed)
  assert.ok(!listedText.includes(boatVerifier.token!))
  assert.ok(!listedText.includes(hashWorkerToken(boatVerifier.token!)))
  assert.equal(listed.find((s) => s.slot === boatVerifier.slot)?.active.candidateChecks, 1)
  assert.equal(listed.find((s) => s.slot === boatBuilder.slot)?.active.reservations, 1)

  t.mock.timers.tick(901000)
  assert.equal(queue.take(boatFork.slot, '44444444-4444-4444-8444-444444444444', ['linux']), null)

  const cursorBefore = roster.cursor()
  const revoked = slots.revoke(boatVerifier.slot, true)
  assert.equal(revoked.revoked, true)
  assert.equal(revoked.released?.candidateChecks, 1)
  assert.ok(roster.cursor() > cursorBefore)

  await assert.rejects(
    fleetRequest(
      repo,
      { token: boatVerifier.token },
      {
        slot: boatVerifier.slot,
        action: 'candidate_report',
        args: { fence: check1.fence, head: shaA, verdict: 'pass', count: 1, evidence: 'stale', stopped: true },
      },
      { db, config, run: async () => assert.fail('must not dispatch revoked slot') },
    ),
    /revoked/,
  )

  const check2 = queue.take(boatFork.slot, '55555555-5555-4555-8555-555555555555', ['linux'])
  assert.equal(check2?.head, shaA)
  assert.notEqual(check2?.fence, check1.fence)

  // Revoking + releasing builder frees issue #2 while preserving candidate #1 in its active batch.
  const builderRevoked = slots.revoke(boatBuilder.slot, true)
  assert.equal(builderRevoked.released?.reservations, 1)
  assert.equal(queue.list().find((c) => c.id === cid)?.state, 'batched')
  assert.deepEqual(slots.releaseStopped(boatBuilder.slot).released, {
    reservations: 0,
    candidateChecks: 0,
    slices: 0,
    inspections: 0,
  })

  // Windows marks the destroyed builder's batch blocked while boatFork is still active.
  const win = slots.enroll({ name: 'win-1', roles: ['windows'], device: 'n-win', withToken: false })
  const winCheck = queue.take(win.slot, '66666666-6666-4666-8666-666666666666', ['windows'])
  assert.equal(winCheck?.gate, 'windows')
  queue.report(win.slot, winCheck.fence, shaA, 'blocked', 1, 'windows test failed')

  // Operator cannot withdraw while boatFork's check on the batch is still active.
  assert.throws(() => queue.operatorWithdraw(cid), /Stop active checks/)

  // Once boatFork releases its check, operator withdraws candidate #1 so a fresh builder can reclaim issue #1.
  queue.report(boatFork.slot, check2.fence, shaA, 'released', 0, 'stopped')
  const withdrawn = queue.operatorWithdraw(cid)
  assert.deepEqual(withdrawn, { id: cid, number: 1, state: 'withdrawn' })
  assert.equal(queue.operatorWithdraw(cid).state, 'withdrawn')

  const freshBuilder = slots.enroll({ name: 'boat-build-2', roles: ['build', 'linux'] })
  const reclaimed = jobs.claim(rows, 1, freshBuilder.slot, '77777777-7777-4777-8777-777777777777', 'r1', rows[0].scope)
  assert.equal(reclaimed.owner, freshBuilder.slot)

  // Operator withdrawal can NEVER withdraw a candidate inside a publishing batch.
  const cid2 = queue.submit(reclaimed, shaA, shaB)
  const batch2 = queue.stageBatch({ candidateIds: [cid2], parent: shaB, head: shaA, commits: { [cid2]: shaA }, core: false })
  for (const gate of ['review', 'linux', 'macos', 'windows'] as const) {
    const r = queue.take('v-' + gate + '@00000000-0000-4000-8000-00000000000' + gate.length, 'req-' + gate, [gate])
    queue.report(r.agent, r.fence, shaA, 'pass', 1, 'ok')
  }
  queue.beginBatch(batch2.id, shaB)
  assert.throws(() => queue.operatorWithdraw(cid2), /reconcile publication/)
})

test('bakery worker CLI serves stdio MCP over loopback bearer auth without coordinator credentials', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const boat = slots.enroll({ name: 'boat-mcp', roles: ['build', 'linux'] })
  const config = makeConfig()
  const seen: string[] = []
  const server = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config,
    run: async (action, args, slot) => {
      seen.push(action + ':' + slot)
      return { action, slot, requestId: args.requestId }
    },
  })
  t.after(() => server.close())

  const client = new Client({ name: 'boat-worker-test', version: '1' })
  t.after(() => client.close())
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'worker', '--url', server.addresses[0]],
      env: {
        ...process.env,
        BAKERY_WORKER_SLOT: boat.slot,
        BAKERY_WORKER_TOKEN: boat.token!,
      },
    }),
  )
  const { tools } = await client.listTools()
  const workTool = tools.find((tool) => tool.name === 'bakery_work')
  const candidateTakeTool = tools.find((tool) => tool.name === 'bakery_candidate_take')
  assert.ok(workTool?.description && workTool.annotations?.readOnlyHint === false)
  assert.ok(candidateTakeTool?.description?.includes('ref'))
  assert.ok(!tools.some((tool) => tool.name === 'bakery_integrate'))

  const response = await client.callTool({
    name: 'bakery_work',
    arguments: { requestId: uuid1 },
  })
  assert.equal(response.isError, false)
  const content = (response.content as { type: string; text: string }[])[0].text
  assert.deepEqual(JSON.parse(content), { action: 'work', slot: boat.slot, requestId: uuid1 })
  assert.deepEqual(seen, ['work:' + boat.slot])
})

test('takeCandidate returns batch metadata and takeWork enforces finish-first verification and WIP backpressure', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = candidates(db, repo)
  const jobs = reservations(db, repo)
  const roster = team(db, repo)
  const rows = [makeIssue(1, 'src/a'), makeIssue(2, 'src/b')]
  const claim = jobs.claim(rows, 1, 'builder@' + uuid1, uuid1, 'r1', rows[0].scope)
  const cid = queue.submit(claim, shaA, shaB)
  const batch = queue.stageBatch({ candidateIds: [cid], parent: shaB, head: shaA, commits: { [cid]: shaA }, core: false })

  // Mixed boat slot starts previously registered as implementer -> takeWork prioritizes linux verification first!
  const boatSlot = 'boat-1@' + uuid2
  roster.register({ agent: boatSlot, role: 'implement', capabilities: ['build', 'linux'] })
  let buildCalls = 0
  const assigned = (await takeWork({
    queue,
    agent: boatSlot,
    requestId: uuid2,
    allowed: ['build', 'linux'],
    maxPending: 2,
    hasActiveReservation: () => false,
    registerRole: (role) => {
      roster.register({ agent: boatSlot, role, capabilities: ['build', 'linux'] })
    },
    takeBuild: async () => {
      buildCalls++
      return { next: 'implement', issue: 2 }
    },
  })) as ReturnType<typeof takeCandidate>
  assert.equal(assigned.next, 'verify')
  assert.equal(buildCalls, 0)
  assert.equal(assigned.check.gate, 'linux')
  assert.deepEqual(assigned.candidate, {
    id: batch.id,
    batchId: batch.id,
    number: 1,
    issues: [1],
    candidateIds: [cid],
    core: false,
    parent: shaB,
    head: shaA,
    ref: 'refs/heads/bakery/check/' + shaA,
    scope: { paths: ['src/a'], devices: [], dependsOn: [] },
    commits: { [cid]: shaA },
  })

  // Finish the check, then with maxPending=1 (1 pending candidate already), WIP backpressure pauses new builds!
  queue.report(boatSlot, assigned.check.fence, shaA, 'pass', 1, 'passed')
  const throttled = (await takeWork({
    queue,
    agent: boatSlot,
    requestId: '88888888-8888-4888-8888-888888888888',
    allowed: ['build', 'linux'],
    maxPending: 1,
    hasActiveReservation: () => false,
    registerRole: (role) => {
      roster.register({ agent: boatSlot, role, capabilities: ['build', 'linux'] })
    },
    takeBuild: async () => {
      buildCalls++
      return { next: 'implement', issue: 2 }
    },
  })) as { next: string; reason?: string }
  assert.equal(throttled.next, 'wait')
  assert.match(throttled.reason!, /Merge queue saturated/)
  assert.equal(buildCalls, 0)

  // With spare WIP headroom (maxPending=4), the idle boat slot automatically picks up a build!
  const built = (await takeWork({
    queue,
    agent: boatSlot,
    requestId: '99999999-9999-4999-8999-999999999999',
    allowed: ['build', 'linux'],
    maxPending: 4,
    hasActiveReservation: () => false,
    registerRole: (role) => {
      roster.register({ agent: boatSlot, role, capabilities: ['build', 'linux'] })
    },
    takeBuild: async () => {
      buildCalls++
      return { next: 'implement', issue: 2 }
    },
  })) as { next: string; issue: number }
  assert.equal(built.next, 'implement')
  assert.equal(buildCalls, 1)

  // At global capacity, takeCandidate returns a clean wait response instead of throwing.
  roster.setCapacity(1)
  jobs.claim(rows, 2, 'other@' + uuid3, uuid3, 'r1', rows[1].scope)
  assert.deepEqual(takeCandidate(queue, 'win-1@' + uuid3, uuid3, ['windows']), {
    next: 'wait',
    reason: capacityFull,
  })
})

test('opt-in directLanding installation signals direct fleet mode while keeping REST API reads strictly read-only', async () => {
  const base = { appId: 1, installationId: 2, repositoryId: 3, repo: 'org/project' }
  const readOnly = installationReader(base, async () => 'tok')
  assert.deepEqual(await readOnly({ action: 'status', repo: 'org/project' }), {
    id: 'app-2-3',
    login: 'GitHub App',
    readOnly: true,
  })

  const direct = installationReader({ ...base, directLanding: true }, async () => 'tok')
  assert.deepEqual(await direct({ action: 'status', repo: 'org/project' }), {
    id: 'app-2-3',
    login: 'GitHub App',
    readOnly: true,
    directLanding: true,
  })
  // Even with directLanding enabled, the installation reader still refuses any REST/GraphQL mutation.
  await assert.rejects(
    direct({ account: 'app-2-3', path: 'graphql', query: 'mutation { change }' }),
    /Outside the installation repository/,
  )
})

test('enrollMany and acquirePoolSlot saturate one machine across distinct slots without leaking tokens or stealing live leases', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)

  // Atomic batch enrollment rejects invalid count or overlong generated names without partial inserts.
  assert.throws(() => slots.enrollMany({ name: 'mac', count: 0, roles: ['build'] }), /between 1 and 16/)
  assert.throws(() => slots.enrollMany({ name: 'a'.repeat(31), count: 2, roles: ['build'] }), /short lowercase/)
  assert.equal(slots.list().length, 0)

  const pool = slots.enrollMany({ name: 'win-box', count: 3, roles: ['build', 'windows', 'review'], device: 'n-win' })
  assert.equal(pool.slots.length, 3)
  assert.deepEqual(
    pool.slots.map((s) => s.slot.split('@')[0]),
    ['win-box-1', 'win-box-2', 'win-box-3'],
  )

  const dir = mkdtempSync(join(tmpdir(), 'bakery-pool-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const poolFile = join(dir, 'pool.json')
  writeFileSync(poolFile, JSON.stringify(pool, null, 2), { mode: 0o600 })
  const linkFile = join(dir, 'pool-link.json')
  symlinkSync(poolFile, linkFile)
  assert.throws(() => loadSlotPool(linkFile), /regular file/)

  const lockDir = join(dir, 'locks')
  const alive = new Set([101, 102, 103, 104])
  const isAlive = (pid: number) => alive.has(pid)

  const l1 = acquirePoolSlot(poolFile, { lockDir, pid: 101, isAlive })
  const l2 = acquirePoolSlot(poolFile, { lockDir, pid: 102, isAlive })
  const l3 = acquirePoolSlot(poolFile, { lockDir, pid: 103, isAlive })
  assert.equal(new Set([l1.slot, l2.slot, l3.slot]).size, 3)

  // Lockfiles must never store worker tokens.
  const lockBody = readFileSync(l1.lockPath, 'utf8')
  assert.ok(!lockBody.includes(l1.token!))

  // Pool exhaustion fails closed while all owning PIDs are alive.
  assert.throws(
    () => acquirePoolSlot(poolFile, { lockDir, pid: 104, isAlive }),
    /All 3 local worker slot\(s\) in pool are currently leased/,
  )

  // Clean release frees the slot; stale release after re-lease cannot delete the new owner's lock.
  l2.release()
  const l4 = acquirePoolSlot(poolFile, { lockDir, pid: 104, isAlive })
  assert.equal(l4.slot, l2.slot)
  l2.release() // idempotent no-op
  assert.throws(
    () => acquirePoolSlot(poolFile, { lockDir, pid: 105, isAlive: (p) => alive.has(p) || p === 105 }),
    /All 3 local worker slot\(s\)/,
  )

  // Dead PID lockfile is recovered cleanly when no unlocked slot remains.
  alive.delete(101)
  const recovered = acquirePoolSlot(poolFile, { lockDir, pid: 106, isAlive: (p) => alive.has(p) || p === 106 })
  assert.equal(recovered.slot, l1.slot)

  // Guarded reclaim refuses to touch a slot whose .reclaim guard is held by another live reclaimer.
  alive.delete(106)
  writeFileSync(recovered.lockPath + '.reclaim', JSON.stringify({ pid: 104, leaseId: uuid1, acquiredAt: Date.now() }))
  assert.throws(
    () => acquirePoolSlot(poolFile, { lockDir, pid: 107, isAlive: (p) => alive.has(p) || p === 107 }),
    /All 3 local worker slot\(s\)/,
  )
  rmSync(recovered.lockPath + '.reclaim', { force: true })
  const recovered2 = acquirePoolSlot(poolFile, { lockDir, pid: 107, isAlive: (p) => alive.has(p) || p === 107 })
  assert.equal(recovered2.slot, l1.slot)

  // Symlinked lockDir is rejected; single-slot (--count 1) JSON object is accepted by loadSlotPool.
  const singleFile = join(dir, 'single.json')
  writeFileSync(singleFile, JSON.stringify(pool.slots[0], null, 2), { mode: 0o600 })
  assert.equal(loadSlotPool(singleFile).length, 1)
  const symlinkLockDir = join(dir, 'locks-link')
  symlinkSync(lockDir, symlinkLockDir)
  assert.throws(() => acquirePoolSlot(singleFile, { lockDir: symlinkLockDir }), /real directory/)

  l3.release()
  l4.release()
  recovered2.release()
})

test('worker releases leased pool slot immediately if post-acquire startup fails', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const single = slots.enroll({ name: 'win-only', roles: ['build', 'windows'], device: 'n-win', withToken: false })
  const dir = mkdtempSync(join(tmpdir(), 'bakery-worker-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const poolFile = join(dir, 'single.json')
  writeFileSync(poolFile, JSON.stringify(single, null, 2), { mode: 0o600 })

  await assert.rejects(
    worker({
      url: 'http://127.0.0.1:4388/worker',
      slotPool: poolFile,
      tokenFile: join(dir, 'missing-token'),
    }),
    /ENOENT/,
  )
  // The slot must NOT remain leaked after failed startup.
  const leased = acquirePoolSlot(poolFile)
  assert.equal(leased.slot, single.slot)
  leased.release()
})

test('postWorkerAction transparently survives coordinator restarts while never retrying auth or conflict refusals', async () => {
  const sleepCalls: number[] = []
  const sleep = async (ms: number) => {
    sleepCalls.push(ms)
  }

  // 1. ECONNREFUSED -> HTTP 503 (Funnel during restart) -> HTTP 200 succeeds transparently!
  let attempts = 0
  const flakySend = (async () => {
    attempts++
    if (attempts === 1) {
      const err = new TypeError('fetch failed') as TypeError & { cause?: { code?: string } }
      err.cause = { code: 'ECONNREFUSED' }
      throw err
    }
    if (attempts === 2) return new Response('restarting', { status: 503 })
    return new Response(JSON.stringify({ next: 'wait' }), { status: 200 })
  }) as unknown as typeof fetch

  const recovered = await postWorkerAction(
    flakySend,
    'http://127.0.0.1:4388/worker',
    { 'Content-Type': 'application/json' },
    '{"slot":"a@' + uuid1 + '","action":"work","args":{"requestId":"' + uuid1 + '"}}',
    { retryDelaysMs: [10, 20, 40], sleep },
  )
  assert.equal(recovered.ok, true)
  assert.equal(attempts, 3)
  assert.deepEqual(sleepCalls, [10, 20])
  assert.deepEqual(JSON.parse(recovered.text), { next: 'wait' })

  // 2. HTTP 400/403/409/413 (malformed, revoked, stale_assignment, payload too large) are NEVER retried.
  for (const status of [400, 403, 409, 413]) {
    let calls = 0
    const refusedSend = (async () => {
      calls++
      return new Response(JSON.stringify({ error: 'refused' }), { status })
    }) as unknown as typeof fetch
    const res = await postWorkerAction(
      refusedSend,
      'http://127.0.0.1:4388/worker',
      { 'Content-Type': 'application/json' },
      '{}',
      { retryDelaysMs: [10, 20], sleep },
    )
    assert.equal(res.ok, false)
    assert.equal(res.status, status)
    assert.equal(calls, 1)
  }

  // 3. Exhausted transient retries return an actionable coordinator_unreachable payload.
  let downCalls = 0
  const downSend = (async () => {
    downCalls++
    const err = new TypeError('fetch failed') as TypeError & { cause?: { code?: string } }
    err.cause = { code: 'ECONNREFUSED' }
    throw err
  }) as unknown as typeof fetch
  const failed = await postWorkerAction(
    downSend,
    'http://127.0.0.1:4388/worker',
    { 'Content-Type': 'application/json' },
    '{}',
    { retryDelaysMs: [5, 10], sleep },
  )
  assert.equal(failed.ok, false)
  assert.equal(downCalls, 3)
  assert.equal(JSON.parse(failed.text).code, 'coordinator_unreachable')
})

test('concurrent bakery worker CLI processes auto-lease distinct slots from one --slot-pool file', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const pool = slots.enrollMany({ name: 'mac-pool', count: 2, roles: ['build', 'macos', 'review'] })
  const config = makeConfig()
  const seen: string[] = []
  const server = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config,
    run: async (action, args, slot) => {
      seen.push(action + ':' + slot)
      return { action, slot, requestId: args.requestId }
    },
  })
  t.after(() => server.close())

  const dir = mkdtempSync(join(tmpdir(), 'bakery-mcp-pool-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const poolFile = join(dir, 'slots.json')
  writeFileSync(poolFile, JSON.stringify(pool, null, 2), { mode: 0o600 })

  const clientA = new Client({ name: 'worker-a', version: '1' })
  const clientB = new Client({ name: 'worker-b', version: '1' })
  const env = { ...process.env }
  delete env.BAKERY_WORKER_SLOT
  delete env.BAKERY_WORKER_TOKEN
  delete env.BAKERY_WORKER_POOL

  await Promise.all([
    clientA.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'worker', '--url', server.addresses[0], '--slot-pool', poolFile],
        env,
      }),
    ),
    clientB.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'worker', '--url', server.addresses[0], '--slot-pool', poolFile],
        env,
      }),
    ),
  ])

  const [resA, resB] = await Promise.all([
    clientA.callTool({ name: 'bakery_work', arguments: { requestId: uuid1 } }),
    clientB.callTool({ name: 'bakery_work', arguments: { requestId: uuid2 } }),
  ])
  assert.equal(resA.isError, false)
  assert.equal(resB.isError, false)
  const slotA = JSON.parse((resA.content as { type: string; text: string }[])[0].text).slot
  const slotB = JSON.parse((resB.content as { type: string; text: string }[])[0].text).slot
  assert.notEqual(slotA, slotB)
  assert.equal(new Set([slotA, slotB]).size, 2)
  assert.equal(seen.length, 2)

  // Closing clientA releases its local lock so a third worker can lease the freed slot.
  await clientA.close()
  const clientC = new Client({ name: 'worker-c', version: '1' })
  t.after(() => Promise.all([clientB.close(), clientC.close()]))
  await clientC.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'worker', '--url', server.addresses[0], '--slot-pool', poolFile],
      env,
    }),
  )
  const resC = await clientC.callTool({ name: 'bakery_work', arguments: { requestId: uuid3 } })
  assert.equal(resC.isError, false)
  const slotC = JSON.parse((resC.content as { type: string; text: string }[])[0].text).slot
  assert.equal(slotC, slotA)
})

test('post-landing acceptance uses a pinned verifier role and rejects caller-supplied identities', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const author = slots.enroll({ name: 'build', roles: ['build'] })
  const verifier = slots.enroll({ name: 'verify', roles: ['linux'] })
  const args = { number: 42, issueDigest: 'd'.repeat(64), landed: 'a'.repeat(40), head: 'b'.repeat(40), stopped: true, count: 3, evidence: 'tested' }
  const send = (worker: typeof author, body: object) => fleetRequest(repo, { token: worker.token },
    { slot: worker.slot, action: 'candidate_acceptance', args: body },
    { db, config: makeConfig(), run: async (_action, _params, slot) => slot })
  await assert.rejects(send(author, args), /outside assigned role/)
  await assert.rejects(send(verifier, { ...args, agent: author.slot }))
  await assert.rejects(send(verifier, { ...args, count: 0 }))
  assert.equal(await send(verifier, args), verifier.slot)
})

test('fleetRequest wakes idle bakery_work(waitSeconds) workers immediately on coordination events without busy-polling', async (t) => {
  const { wakeCoordinator } = await import('../telemetry.ts')
  const dir = mkdtempSync(join(tmpdir(), 'bakery-wake-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const wakeFile = join(dir, 'coordination.wake')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const w = slots.enroll({ name: 'mac-wake', roles: ['build', 'macos'] })
  let calls = 0
  let ready = false
  setTimeout(() => {
    ready = true
    wakeCoordinator(wakeFile)
  }, 40)
  const started = Date.now()
  const result = (await fleetRequest(
    repo,
    { token: w.token },
    { slot: w.slot, action: 'work', args: { requestId: uuid1, waitSeconds: 5 } },
    {
      db,
      config: makeConfig(),
      wakeFile,
      run: async () => {
        calls++
        return ready ? { next: 'verify', gate: 'macos' } : { next: 'wait' }
      },
    },
  )) as { next: string; gate?: string }
  assert.equal(result.next, 'verify')
  assert.equal(result.gate, 'macos')
  assert.equal(calls, 2)
  assert.ok(Date.now() - started < 1500)

  // Client HTTP disconnect while parked in waitSeconds aborts waitForWake and never dispatches a phantom claim.
  const srv = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: makeConfig(),
    wakeFile,
    run: async () => {
      calls++
      return { next: 'wait' }
    },
  })
  t.after(() => srv.close())
  const callsBefore = calls
  const clientAbort = new AbortController()
  const reqPromise = fetch(srv.addresses[0], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + w.token },
    body: JSON.stringify({ slot: w.slot, action: 'work', args: { requestId: uuid2, waitSeconds: 5 } }),
    signal: clientAbort.signal,
  }).catch(() => null)
  await new Promise((r) => setTimeout(r, 60))
  clientAbort.abort()
  await reqPromise
  await new Promise((r) => setTimeout(r, 40))
  wakeCoordinator(wakeFile)
  await new Promise((r) => setTimeout(r, 60))
  // Only the initial attempt ran; no second dispatch happened after the client disconnected.
  assert.equal(calls, callsBefore + 1)
})
