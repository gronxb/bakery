import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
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
  const stateDir = mkdtempSync(join(tmpdir(), 'bakery-worker-state-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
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
        BAKERY_WORKER_STATE_DIR: stateDir,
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

  // Capturing tokenBefore before a slow step prevents lost wakeups when wakeCoordinator fires mid-step.
  const { readWakeToken, waitForWake } = await import('../telemetry.ts')
  const tokenBefore = readWakeToken(wakeFile)
  wakeCoordinator(wakeFile)
  const wakeStarted = Date.now()
  assert.equal(await waitForWake(5000, undefined, wakeFile, tokenBefore), true)
  assert.ok(Date.now() - wakeStarted < 500)
})

test('per-slot worker journal atomically persists requestId before take, recovers active work on restart, confirms already-accepted reports without re-run, fails closed on SHA/expiry/slot mismatch, and isolates 2 concurrent slots', async (t) => {
  const { executeWorkerTool, workerJournal } = await import('../worker.ts')
  const dir = mkdtempSync(join(tmpdir(), 'bakery-journal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const slots = fleetSlots(db, repo)
  const air1 = slots.enroll({ name: 'air-macbook-1', roles: ['build', 'macos', 'review'] })
  const air2 = slots.enroll({ name: 'air-macbook-2', roles: ['build', 'macos', 'review'] })
  const builder = slots.enroll({ name: 'macmini-1', roles: ['build', 'macos', 'review'] })
  const queue = candidates(db, repo)
  const jobs = reservations(db, repo)

  const rows = [makeIssue(1632, 'packages/a'), makeIssue(1633, 'packages/b')]
  const claim1 = jobs.claim(rows, 1632, builder.slot, uuid1, 'r1', rows[0].scope)
  const cid1 = queue.submit(claim1, shaA, shaB)
  const batch1 = queue.stageBatch({
    candidateIds: [cid1],
    parent: shaB,
    head: shaA,
    commits: { [cid1]: shaA },
    core: false,
  })
  const shaC = 'c'.repeat(40)
  const claim2 = jobs.claim(rows, 1633, builder.slot, uuid2, 'r1', rows[1].scope)
  const cid2 = queue.submit(claim2, shaC, shaA)
  const batch2 = queue.stageBatch({
    candidateIds: [cid2],
    parent: shaA,
    head: shaC,
    commits: { [cid2]: shaC },
    core: false,
  })

  const observedBeforeTake: { sawJournalOnDisk: boolean; journalState?: string; requestId?: string } = {
    sawJournalOnDisk: false,
  }
  const server = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: makeConfig(),
    run: async (action, args, slot) => {
      if (action === 'register') return { ok: true }
      if (action === 'reconcile_request') return queue.inspectRequest(slot!, args.requestId)
      if (action === 'candidate_take') {
        if (slot === air2.slot && !observedBeforeTake.sawJournalOnDisk) {
          const j = workerJournal(air2.slot, server.addresses[0], { stateDir: dir }).read()
          if (j.ok && j.entry) {
            observedBeforeTake.sawJournalOnDisk = true
            observedBeforeTake.journalState = j.entry.state
            observedBeforeTake.requestId = j.entry.requestId
          }
        }
        return takeCandidate(queue, slot!, args.requestId, args.gates ?? ['macos'])
      }
      if (action === 'candidate_report')
        return queue.report(slot!, args.fence, args.head, args.verdict, args.count, args.evidence)
      if (action === 'candidate_recover') return queue.recover(slot!, args.requestId)
      throw Error('Unexpected action ' + action)
    },
  })
  t.after(() => server.close())

  const endpoint = server.addresses[0]
  const j1 = workerJournal(air1.slot, endpoint, { stateDir: dir })
  const j2 = workerJournal(air2.slot, endpoint, { stateDir: dir })
  const reqAir1 = '10000000-0000-4000-8000-000000000001'
  const reqAir2 = '20000000-0000-4000-8000-000000000002'
  const reqRestart = '30000000-0000-4000-8000-000000000003'
  const reqAfterReport = '40000000-0000-4000-8000-000000000004'

  // 1. Both concurrent slots on Air claim verification on batch1 and batch2.
  const take1 = await executeWorkerTool({
    slot: air1.slot,
    endpoint,
    token: air1.token,
    repo,
    action: 'candidate_take',
    args: { requestId: reqAir1, gates: ['macos'] },
    journal: j1,
    send: fetch,
  })
  assert.equal(take1.isError, false)
  const data1 = JSON.parse(take1.text)
  assert.equal(data1.next, 'verify')
  assert.equal(data1.check.head, batch1.head)

  const take2 = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_take',
    args: { requestId: reqAir2, gates: ['macos'] },
    journal: j2,
    send: fetch,
  })
  assert.equal(take2.isError, false)
  const data2 = JSON.parse(take2.text)
  assert.equal(data2.next, 'verify')
  assert.equal(data2.check.head, batch2.head)

  // Atomic pre-take write happened BEFORE coordinator processed candidate_take.
  assert.equal(observedBeforeTake.sawJournalOnDisk, true)
  assert.equal(observedBeforeTake.journalState, 'taking')
  assert.equal(observedBeforeTake.requestId, reqAir2)

  // Journal file on disk NEVER contains token or fence, and is 0o600 on POSIX.
  const rawJournal2 = readFileSync(j2.path, 'utf8')
  assert.ok(!rawJournal2.includes(air2.token!))
  assert.ok(!rawJournal2.includes(data2.check.fence))
  assert.ok(rawJournal2.includes(reqAir2))
  assert.ok(rawJournal2.includes(batch2.head))
  if (process.platform !== 'win32') {
    assert.equal(statSync(j2.path).mode & 0o777, 0o600)
  }

  // 2. air-macbook-2 disconnects and restarts while air-macbook-1 keeps running cleanly.
  // Restarted air-macbook-2 calls candidate_take with a brand-new requestId; journal auto-recovers
  // ONLY air-macbook-2's active assignment with reqAir2!
  const j2Restarted = workerJournal(air2.slot, endpoint, { stateDir: dir })
  const resumed2 = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_take',
    args: { requestId: reqRestart, gates: ['macos'] },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(resumed2.isError, false)
  const resumedData2 = JSON.parse(resumed2.text)
  assert.equal(resumedData2.recovered, true)
  assert.equal(resumedData2.recoveredRequestId, reqAir2)
  assert.equal(resumedData2.check.head, batch2.head)
  assert.equal(resumedData2.check.fence, data2.check.fence)

  // air-macbook-1's journal and assignment were completely untouched and it reports cleanly.
  const j1Check = j1.read()
  assert.equal(j1Check.ok, true)
  assert.equal(j1Check.ok && j1Check.entry?.requestId, reqAir1)
  const rep1 = await executeWorkerTool({
    slot: air1.slot,
    endpoint,
    token: air1.token,
    repo,
    action: 'candidate_report',
    args: { fence: data1.check.fence, head: batch1.head, verdict: 'pass', count: 47, evidence: '47/47 pass', stopped: true },
    journal: j1,
    send: fetch,
  })
  assert.equal(rep1.isError, false)
  assert.equal(j1.read().ok && (j1.read() as { ok: true; entry: unknown }).entry, null)

  // 3. Report head SHA mismatch fails closed before hitting coordinator.
  const badShaReport = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_report',
    args: { fence: data2.check.fence, head: batch1.head, verdict: 'pass', count: 47, evidence: 'wrong sha', stopped: true },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(badShaReport.isError, true)
  assert.equal(JSON.parse(badShaReport.text).code, 'sha_mismatch')

  // 4. Simulate report accepted on coordinator but response lost on the wire (journal still present).
  queue.report(air2.slot, data2.check.fence, batch2.head, 'pass', 47, '47/47 macOS pass')
  const afterAccepted = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_take',
    args: { requestId: reqAfterReport, gates: ['macos'] },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(afterAccepted.isError, false)
  const acceptedData = JSON.parse(afterAccepted.text)
  assert.equal(acceptedData.next, 'already_reported')
  assert.equal(acceptedData.recovered, true)
  assert.equal(acceptedData.requestId, reqAir2)
  assert.equal(acceptedData.outcome, 'pass')
  assert.equal(acceptedData.count, 47)
  assert.equal(acceptedData.head, batch2.head)
  assert.ok(!afterAccepted.text.includes(air2.token!))
  assert.ok(!afterAccepted.text.includes(data2.check.fence))
  // Journal cleared now that worker observed the accepted report.
  assert.equal((j2Restarted.read() as { ok: true; entry: unknown }).entry, null)

  // 5. Superseded SHA, expiry, and slot mismatch all fail closed and refuse a new take.
  const shaD = 'd'.repeat(40)
  const rows2 = [makeIssue(1634, 'packages/c')]
  const claim3 = jobs.claim(rows2, 1634, builder.slot, uuid3, 'r1', rows2[0].scope)
  const cid3 = queue.submit(claim3, shaD, shaC)
  const batch3 = queue.stageBatch({
    candidateIds: [cid3],
    parent: shaC,
    head: shaD,
    commits: { [cid3]: shaD },
    core: false,
  })
  const reqSuperseded = '50000000-0000-4000-8000-000000000005'
  const take3 = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_take',
    args: { requestId: reqSuperseded, gates: ['macos'] },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(take3.isError, false)
  const data3 = JSON.parse(take3.text)
  // Supersede batch3 on coordinator (parent moved / invalidated).
  queue.supersedeDownstream(batch3.parent, 'external_main_advance')
  const blockedOnSuperseded = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_take',
    args: { requestId: '60000000-0000-4000-8000-000000000006', gates: ['macos'] },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(blockedOnSuperseded.isError, true)
  const supErr = JSON.parse(blockedOnSuperseded.text)
  assert.equal(supErr.code, 'sha_mismatch')
  assert.equal(supErr.next, 'stop_and_reconcile')
  assert.equal(supErr.requestId, reqSuperseded)
  assert.ok(!blockedOnSuperseded.text.includes(air2.token!))
  assert.ok(!blockedOnSuperseded.text.includes(data3.check.fence))

  // Recover with saved requestId clears the journal cleanly.
  const recSup = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_recover',
    args: { requestId: reqSuperseded, stopped: true },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(recSup.isError, false)
  assert.equal((j2Restarted.read() as { ok: true; entry: unknown }).entry, null)

  // Expired receipt fails closed and refuses new take.
  const batch3Re = queue.stageBatch({
    candidateIds: [cid3],
    parent: shaC,
    head: shaD,
    commits: { [cid3]: shaD },
    core: false,
  })
  const reqExpired = '70000000-0000-4000-8000-000000000007'
  const takeExp = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_take',
    args: { requestId: reqExpired, gates: ['macos'] },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(takeExp.isError, false)
  const expData = JSON.parse(takeExp.text)
  // Force expiry on coordinator.
  db.prepare(
    `UPDATE candidate_checks SET payload=json_set(payload,'$.expires',?) WHERE repo=? AND request=?`,
  ).run(Date.now() - 1000, repo, reqExpired)
  const blockedOnExpired = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_take',
    args: { requestId: '80000000-0000-4000-8000-000000000008', gates: ['macos'] },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(blockedOnExpired.isError, true)
  assert.equal(JSON.parse(blockedOnExpired.text).code, 'assignment_expired')
  assert.equal(JSON.parse(blockedOnExpired.text).next, 'stop_and_reconcile')
  assert.ok(!blockedOnExpired.text.includes(expData.check.fence))
  assert.ok(batch3Re.head === shaD)

  // Slot mismatch: cross-slot requestId lookup returns slot_mismatch (no leak) and local journal tampering fails closed.
  const crossSlot = queue.inspectRequest(air1.slot, reqExpired)
  assert.equal(crossSlot.status, 'slot_mismatch')
  assert.ok(!JSON.stringify(crossSlot).includes(air2.slot))
  assert.ok(!JSON.stringify(crossSlot).includes(expData.check.fence))
  writeFileSync(
    j2Restarted.path,
    JSON.stringify({
      version: 1,
      slot: air1.slot,
      endpoint,
      action: 'candidate_take',
      requestId: reqExpired,
      state: 'active',
      savedAt: Date.now(),
      updatedAt: Date.now(),
    }),
  )
  const blockedOnSlotMismatch = await executeWorkerTool({
    slot: air2.slot,
    endpoint,
    token: air2.token,
    repo,
    action: 'candidate_take',
    args: { requestId: '90000000-0000-4000-8000-000000000009', gates: ['macos'] },
    journal: j2Restarted,
    send: fetch,
  })
  assert.equal(blockedOnSlotMismatch.isError, true)
  assert.equal(JSON.parse(blockedOnSlotMismatch.text).code, 'slot_mismatch')
  assert.equal(JSON.parse(blockedOnSlotMismatch.text).next, 'stop_and_reconcile')

  // 6. Builder lost-response recovery after candidate_submit committed on coordinator:
  // fence rotation in reservations.finish must NOT misclassify a submitted candidate as 'released'.
  const shaE = 'e'.repeat(40)
  const buildIssue = makeIssue(1635, 'packages/d')
  const reqBuild = 'a0000000-0000-4000-8000-00000000000a'
  const reqBuildRestart = 'b0000000-0000-4000-8000-00000000000b'
  const jBuilder = workerJournal(builder.slot, endpoint, { stateDir: dir })
  const buildClaim = jobs.claim([buildIssue], 1635, builder.slot, reqBuild, 'r1', buildIssue.scope)
  // Persist the active issue journal as worker would after take/work.
  jBuilder.save({
    version: 1,
    slot: builder.slot,
    endpoint,
    action: 'take',
    requestId: reqBuild,
    repo,
    state: 'active',
    kind: 'issue',
    number: 1635,
    expires: buildClaim.expires,
    savedAt: Date.now(),
    updatedAt: Date.now(),
  })
  // Simulate candidate_submit committing on coordinator (which rotates fence in reservations)
  // while the HTTP response is dropped before reaching the worker.
  const submittedCid = queue.submit(buildClaim, shaE, shaD)
  const builderAfterSubmit = await executeWorkerTool({
    slot: builder.slot,
    endpoint,
    token: builder.token,
    repo,
    action: 'take',
    args: { requestId: reqBuildRestart },
    journal: jBuilder,
    send: fetch,
  })
  assert.equal(builderAfterSubmit.isError, false)
  const builderRes = JSON.parse(builderAfterSubmit.text)
  assert.equal(builderRes.next, 'already_reported')
  assert.equal(builderRes.recovered, true)
  assert.equal(builderRes.requestId, reqBuild)
  assert.equal(builderRes.kind, 'issue')
  assert.equal(builderRes.outcome, 'submitted')
  assert.equal(builderRes.candidateId, submittedCid)
  assert.equal(builderRes.candidateState, 'queued')
  assert.equal(builderRes.head, shaE)
  assert.equal(builderRes.number, 1635)
  assert.ok(!builderAfterSubmit.text.includes(builder.token!))
  assert.ok(!builderAfterSubmit.text.includes(buildClaim.fence))
  assert.equal((jBuilder.read() as { ok: true; entry: unknown }).entry, null)
})

test('worker capability handshake records live contact (never enrollment alone), flags legacy workers outdated, and prefers scarce OS gates over review', async (t) => {
  const { WORKER_FEATURES, WORKER_PROTOCOL_VERSION, executeWorkerTool, workerJournal } = await import('../worker.ts')
  const dir = mkdtempSync(join(tmpdir(), 'bakery-handshake-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const slots = fleetSlots(db, repo)
  const winModern = slots.enroll({ name: 'win-modern', roles: ['build', 'windows', 'review'] })
  const winLegacy = slots.enroll({ name: 'win-legacy', roles: ['build', 'windows', 'review'] })
  const builder = slots.enroll({ name: 'mac-builder', roles: ['build', 'macos', 'review'] })

  // Enrollment alone never marks a slot as seen or outdated.
  const beforeContact = slots.list()
  assert.equal(beforeContact.find((s) => s.slot === winModern.slot)?.lastSeenAt, undefined)
  assert.equal(beforeContact.find((s) => s.slot === winModern.slot)?.outdatedWorker, false)

  const queue = candidates(db, repo)
  const jobs = reservations(db, repo)
  const rows = [makeIssue(1640, 'packages/cli')]
  const claim = jobs.claim(rows, 1640, builder.slot, uuid1, 'r1', rows[0].scope)
  const cid = queue.submit(claim, shaA, shaB)
  queue.stageBatch({ candidateIds: [cid], parent: shaB, head: shaA, commits: { [cid]: shaA }, core: false })

  const server = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: makeConfig(),
    run: async (action, args, slot) => {
      if (action === 'register') return { ok: true }
      if (action === 'candidate_take') return takeCandidate(queue, slot!, args.requestId, ['windows', 'review'])
      return { next: 'wait' }
    },
  })
  t.after(() => server.close())

  // 1. Unauthenticated and revoked requests carrying headers NEVER mutate slot contact metadata.
  const revokedSlot = slots.enroll({ name: 'win-revoked', roles: ['build', 'windows', 'review'] })
  slots.revoke(revokedSlot.slot)
  const badAuthRes = await fetch(server.addresses[0], {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer wrong-token',
      'X-Bakery-Worker-Protocol': '1',
    },
    body: JSON.stringify({ slot: winModern.slot, action: 'candidate_take', args: { requestId: uuid2 } }),
  })
  assert.equal(badAuthRes.status, 403)
  assert.equal(slots.list().find((s) => s.slot === winModern.slot)?.lastSeenAt, undefined)
  const revokedRes = await fetch(server.addresses[0], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + revokedSlot.token },
    body: JSON.stringify({ slot: revokedSlot.slot, action: 'candidate_take', args: { requestId: uuid2 } }),
  })
  assert.equal(revokedRes.status, 403)
  assert.equal(slots.list().find((s) => s.slot === revokedSlot.slot)?.lastSeenAt, undefined)
  assert.equal(slots.list().find((s) => s.slot === revokedSlot.slot)?.outdatedWorker, false)

  // 2. Legacy worker (no X-Bakery-Worker-Protocol / Features headers) connects -> flagged outdatedWorker=true,
  //    receives in-band upgradeRecommended + missingFeatures, AND still grabs its scarce 'windows' OS gate BEFORE 'review'!
  const legacyRes = await fetch(server.addresses[0], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + winLegacy.token },
    body: JSON.stringify({ slot: winLegacy.slot, action: 'candidate_take', args: { requestId: uuid2 } }),
  })
  assert.equal(legacyRes.status, 200)
  assert.equal(legacyRes.headers.get('x-bakery-coordinator-protocol'), String(WORKER_PROTOCOL_VERSION))
  const legacyBody = (await legacyRes.json()) as {
    next: string
    check?: { gate: string }
    upgradeRecommended?: boolean
    workerProtocol?: number
    coordinatorProtocol?: number
    missingFeatures?: string[]
  }
  assert.equal(legacyBody.next, 'verify')
  assert.equal(legacyBody.check?.gate, 'windows')
  assert.equal(legacyBody.upgradeRecommended, true)
  assert.equal(legacyBody.workerProtocol, 1)
  assert.equal(legacyBody.coordinatorProtocol, WORKER_PROTOCOL_VERSION)
  assert.deepEqual(legacyBody.missingFeatures, [...WORKER_FEATURES])

  const afterLegacy = slots.list().find((s) => s.slot === winLegacy.slot)!
  assert.ok(typeof afterLegacy.lastSeenAt === 'number')
  assert.equal(afterLegacy.workerProtocol, 1)
  assert.deepEqual(afterLegacy.workerFeatures, [])
  assert.equal(afterLegacy.outdatedWorker, true)

  // 2b. Legacy worker guard: when 'windows' is already claimed and only 'review' remains, a legacy
  //     ['windows', 'review'] worker MUST NOT be misassigned 'review' (returns wait instead).
  const legacyGuardRes = takeCandidate(
    queue,
    winModern.slot,
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    ['windows', 'review'],
    undefined,
    (_b, gate) => gate === 'windows',
  )
  assert.equal(legacyGuardRes.next, 'wait')

  // 2c. Multi-batch scarce OS gate preference: Batch 1 missing only ['review'], Batch 2 missing ['review', 'windows'] ->
  //     Windows slot picks 'windows' on Batch 2 rather than burning its scarce OS slot on Batch 1's 'review'!
  const shaC2 = 'c'.repeat(40)
  const rows2 = [makeIssue(1641, 'packages/web')]
  const claim2 = jobs.claim(rows2, 1641, builder.slot, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'r1', rows2[0].scope)
  const cid2 = queue.submit(claim2, shaC2, shaA)
  const batch2 = queue.stageBatch({ candidateIds: [cid2], parent: shaA, head: shaC2, commits: { [cid2]: shaC2 }, core: false })
  const multiWin = takeCandidate(queue, winModern.slot, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', ['windows', 'review'])
  assert.equal(multiWin.next, 'verify')
  assert.equal(multiWin.check.gate, 'windows')
  assert.equal(multiWin.check.head, batch2.head)
  queue.report(winModern.slot, multiWin.check.fence, batch2.head, 'released', 0, 'done')

  // 3. Modern worker connects via executeWorkerTool -> sends protocol & features headers -> outdatedWorker=false!
  const jModern = workerJournal(winModern.slot, server.addresses[0], { stateDir: dir })
  const modernRes = await executeWorkerTool({
    slot: winModern.slot,
    endpoint: server.addresses[0],
    token: winModern.token,
    repo,
    action: 'candidate_take',
    args: { requestId: uuid3 },
    journal: jModern,
    send: fetch,
  })
  assert.equal(modernRes.isError, false)
  const modernBody = JSON.parse(modernRes.text)
  assert.equal(modernBody.next, 'verify')
  assert.equal(modernBody.upgradeRecommended, undefined)

  const afterModern = slots.list().find((s) => s.slot === winModern.slot)!
  assert.ok(typeof afterModern.lastSeenAt === 'number')
  assert.equal(afterModern.workerProtocol, WORKER_PROTOCOL_VERSION)
  assert.deepEqual(afterModern.workerFeatures, [...WORKER_FEATURES])
  assert.equal(afterModern.outdatedWorker, false)

  // 4. Config-sourced slots (fleet.json) also persist contact and surface outdatedWorker in list() / resolve() / dashboard().
  const cfgSlot = 'cfg-win@12345678-1234-4123-8123-1234567890ab'
  const cfgToken = 'cfg-secret-token'
  const cfg = makeConfig({
    workers: { [cfgSlot]: ['build', 'windows', 'review'] },
    tokens: { [cfgSlot]: hashWorkerToken(cfgToken) },
  })
  const cfgRes = (await fleetRequest(
    repo,
    { token: cfgToken },
    { slot: cfgSlot, action: 'work', args: { requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4' } },
    {
      db,
      config: cfg,
      workerClient: { protocol: 1, features: [] },
      run: async () => ({ next: 'wait' }),
    },
  )) as { next: string; upgradeRecommended?: boolean }
  assert.equal(cfgRes.upgradeRecommended, true)
  const cfgListed = slots.list(cfg).find((s) => s.slot === cfgSlot)!
  assert.equal(cfgListed.source, 'config')
  assert.equal(cfgListed.outdatedWorker, true)
  const cfgResolved = slots.resolve(cfgSlot, cfg)
  assert.equal(cfgResolved.status, 'active')
  assert.equal(cfgResolved.status === 'active' && cfgResolved.outdatedWorker, true)

  // Dashboard recovery surfaces upgrade_outdated_workers with slot prefixes only (no tokens/devices)
  // and clears it once the slot reconnects with v3 headers.
  const { dashboard } = await import('../coordinator.ts')
  const boardWithOutdated = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: shaA, state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] },
    [],
    [],
    4,
    [],
    null,
    [],
    {
      ...queue.status(),
      metrics: queue.metrics([['windows', 'review']]),
      slots: slots.list(cfg).map(({ device, ...visible }) => visible),
    },
  )
  const upgAct = boardWithOutdated.recovery.nextPermittedActions.find((a) => a.action === 'upgrade_outdated_workers')
  assert.ok(upgAct)
  assert.equal(upgAct.readOnly, true)
  assert.ok(upgAct.reason.includes('win-legacy'))
  assert.ok(upgAct.reason.includes('cfg-win'))
  assert.ok(upgAct.reason.includes('reconcile_request'))
  assert.ok(!upgAct.reason.includes(cfgToken))
  assert.ok(!upgAct.reason.includes(winLegacy.token!))

  // 5. executeWorkerTool annotates upgradeRecommended when coordinator advertises a newer protocol (including on journal recovery).
  const futureDir = mkdtempSync(join(tmpdir(), 'bakery-future-proto-'))
  t.after(() => rmSync(futureDir, { recursive: true, force: true }))
  const jFuture = workerJournal(winModern.slot, 'http://127.0.0.1:4388/worker', { stateDir: futureDir })
  jFuture.save({
    version: 1,
    slot: winModern.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    action: 'candidate_take',
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
    state: 'active',
    kind: 'verify',
    gate: 'windows',
    head: shaA,
    savedAt: Date.now(),
    updatedAt: Date.now(),
  })
  const futureSend: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        status: 'completed',
        kind: 'verify',
        repo,
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
        outcome: 'pass',
        count: 10,
        head: shaA,
        gate: 'windows',
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Bakery-Coordinator-Protocol': String(WORKER_PROTOCOL_VERSION + 1),
        },
      },
    )
  const futureOutcome = await executeWorkerTool({
    slot: winModern.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    token: winModern.token,
    repo,
    action: 'candidate_take',
    args: { requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6' },
    journal: jFuture,
    send: futureSend,
  })
  assert.equal(futureOutcome.isError, false)
  const futureParsed = JSON.parse(futureOutcome.text)
  assert.equal(futureParsed.next, 'already_reported')
  assert.equal(futureParsed.upgradeRecommended, true)
  assert.equal(futureParsed.coordinatorProtocol, WORKER_PROTOCOL_VERSION + 1)
})

test('openPullLinks avoids mergeable/statusCheckRollup while preserving fail-closed pagination, truncation, and head-change guards', async () => {
  const { openPullLinks, overview } = await import('../delivery.ts')
  const seenQueries: string[] = []
  const pulled = await openPullLinks(assert.fail, repo, async (fields, cursor) => {
    seenQueries.push(fields)
    if (fields.startsWith('pullRequest(number:42)')) {
      assert.equal(cursor, 'file-c1')
      return {
        pullRequest: {
          headRefOid: shaA,
          baseRefOid: shaB,
          files: {
            nodes: [{ path: 'packages/b/index.ts' }],
            pageInfo: { hasNextPage: false, endCursor: 'file-c2' },
          },
        },
      }
    }
    return {
      pullRequests: {
        pageInfo: { hasNextPage: false, endCursor: 'pr-c1' },
        nodes: [
          {
            number: 42,
            headRefOid: shaA,
            baseRefOid: shaB,
            baseRefName: 'main',
            baseRef: { target: { oid: 'c'.repeat(40) } },
            changedFiles: 2,
            files: {
              nodes: [{ path: 'packages/a/index.ts' }],
              pageInfo: { hasNextPage: true, endCursor: 'file-c1' },
            },
            closingIssuesReferences: {
              pageInfo: { hasNextPage: false },
              nodes: [{ number: 1643, repository: { nameWithOwner: repo } }],
            },
          },
        ],
      },
    }
  })

  assert.equal(pulled.truncated, false)
  assert.equal(pulled.rows.length, 1)
  assert.deepEqual(pulled.rows[0].files, ['packages/a/index.ts', 'packages/b/index.ts'])
  assert.deepEqual(pulled.rows[0].issues, [1643])
  assert.equal(pulled.rows[0].base, 'c'.repeat(40))
  assert.equal(pulled.rows[0].prBaseSha, shaB)
  // Verify the lightweight GraphQL contract: first:25, no mergeable, no statusCheckRollup, no labels.
  assert.ok(seenQueries[0].includes('pullRequests(first:25,states:OPEN'))
  assert.ok(!seenQueries[0].includes('mergeable'))
  assert.ok(!seenQueries[0].includes('statusCheckRollup'))
  assert.ok(!seenQueries[0].includes('labels('))

  // Fail closed when changedFiles disagrees with collected files.
  const truncated = await openPullLinks(assert.fail, repo, async () => ({
    pullRequests: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          number: 43,
          headRefOid: shaA,
          baseRefOid: shaB,
          baseRefName: 'main',
          changedFiles: 3,
          files: { nodes: [{ path: 'a.ts' }], pageInfo: { hasNextPage: false, endCursor: null } },
          closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
        },
      ],
    },
  }))
  assert.equal(truncated.truncated, true)

  // Fail closed when PR head changes mid file-pagination.
  await assert.rejects(
    () =>
      openPullLinks(assert.fail, repo, async (fields) => {
        if (fields.startsWith('pullRequest(number:44)')) {
          return {
            pullRequest: {
              headRefOid: 'd'.repeat(40),
              baseRefOid: shaB,
              files: { nodes: [{ path: 'b.ts' }], pageInfo: { hasNextPage: false, endCursor: 'c2' } },
            },
          }
        }
        return {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 44,
                headRefOid: shaA,
                baseRefOid: shaB,
                baseRefName: 'main',
                changedFiles: 2,
                files: { nodes: [{ path: 'a.ts' }], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
                closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            ],
          },
        }
      }),
    /Pull request changed/,
  )

  // overview({ linksOnly: true }) uses openPullLinks without requesting mergeable/statusCheckRollup.
  const overviewQueries: string[] = []
  const ov = await overview(
    async (p) => {
      if (p === 'repos/' + repo) return { default_branch: 'main' }
      if (p === 'repos/' + repo + '/branches/main') return { commit: { sha: shaA } }
      if (p.includes('/check-runs')) return { total_count: 1, check_runs: [{ name: 'CI', conclusion: 'success', html_url: 'https://example.com', id: 1 }] }
      if (p.includes('/status')) return { total_count: 0, statuses: [] }
      throw Error('unexpected REST ' + p)
    },
    repo,
    async (fields) => {
      overviewQueries.push(fields)
      return { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }
    },
    { linksOnly: true },
  )
  assert.equal(ov.main.state, 'passed')
  assert.equal(ov.truncated, false)
  assert.equal(overviewQueries.length, 1)
  assert.ok(!overviewQueries[0].includes('mergeable'))
  assert.ok(!overviewQueries[0].includes('statusCheckRollup'))
})

test('GitHub rate limits surface as retryable 503 with Retry-After and transparent worker renew retry without leaking secrets', async (t) => {
  const { GitHubRateLimitError, installationReader } = await import('../installation.ts')
  const { postWorkerAction } = await import('../worker.ts')

  // 1. installationReader classifies HTTP 429 and secondary 403 rate limits as GitHubRateLimitError,
  // while leaving ordinary 403 permission errors untouched.
  const secondaryReader = installationReader(
    { appId: 1, installationId: 2, repositoryId: 3, repo },
    async () => 'tok',
    async () =>
      new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }), {
        status: 403,
        headers: { 'Retry-After': '7' },
      }),
  )
  await assert.rejects(
    () => secondaryReader({ account: 'app-2-3', path: `repos/${repo}/issues` }),
    (err: unknown) => err instanceof GitHubRateLimitError && err.retryAfterSec === 7,
  )

  const forbiddenReader = installationReader(
    { appId: 1, installationId: 2, repositoryId: 3, repo },
    async () => 'tok',
    async () => new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 }),
  )
  await assert.rejects(
    () => forbiddenReader({ account: 'app-2-3', path: `repos/${repo}/issues` }),
    (err: unknown) => err instanceof Error && !(err instanceof GitHubRateLimitError) && /403/.test(err.message),
  )

  // 2. Host returns HTTP 503 + Retry-After + rate_limited (not 409) when coordinator hits GitHubRateLimitError,
  // and worker postWorkerAction transparently retries idempotent renew and succeeds on attempt 2.
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const w = slots.enroll({ name: 'macmini-rate', roles: ['build', 'macos', 'review'] })
  let attempts = 0
  const loggedLines: string[] = []
  const origErr = console.error
  console.error = (...args: unknown[]) => {
    loggedLines.push(args.map(String).join(' '))
  }
  t.after(() => {
    console.error = origErr
  })

  const srv = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: makeConfig(),
    run: async (action) => {
      attempts++
      if (attempts === 1) throw new GitHubRateLimitError('GitHub GraphQL rate limit reached.', 2)
      return { action, renewed: true, generation: 6, fence: uuid2 }
    },
  })
  t.after(() => srv.close())

  const sleepCalls: number[] = []
  const result = await postWorkerAction(
    fetch,
    srv.addresses[0],
    { 'Content-Type': 'application/json', Authorization: 'Bearer ' + w.token },
    JSON.stringify({ slot: w.slot, action: 'renew', args: { number: 1643, revision: 'r1', fence: uuid1 } }),
    {
      retryDelaysMs: [50, 100],
      sleep: async (ms) => {
        sleepCalls.push(ms)
      },
    },
  )
  assert.equal(result.ok, true)
  assert.equal(result.status, 200)
  assert.equal(attempts, 2)
  assert.deepEqual(sleepCalls, [2000])
  assert.equal(JSON.parse(result.text).renewed, true)
  // Verify host.log diagnostic was emitted and contains NO token or fence UUID.
  assert.ok(loggedLines.some((l) => l.includes('action=renew') && l.includes('status=503') && l.includes('code=rate_limited')))
  for (const line of loggedLines) {
    assert.ok(!line.includes(w.token!))
    assert.ok(!line.includes(uuid1))
    assert.ok(!line.includes(uuid2))
  }
})

test('4-slot concurrent renew and work handoff under GraphQL quota=0 recover cleanly and telemetry measures rateLimits + single-writer verifiedToLand delay', async (t) => {
  const { GitHubRateLimitError } = await import('../installation.ts')
  const { executeWorkerTool, workerJournal } = await import('../worker.ts')
  const { recordEvent, recordHold, summarizeTelemetry } = await import('../telemetry.ts')

  const dir = mkdtempSync(join(tmpdir(), 'bakery-4slot-quota-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const slotsStore = fleetSlots(db, repo)
  const workers = [1, 2, 3, 4].map((i) =>
    slotsStore.enroll({ name: `macmini-${i}`, roles: ['build', 'macos', 'review'] }),
  )
  const jobs = reservations(db, repo)
  const queue = candidates(db, repo)
  const rows = [
    makeIssue(1643, 'packages/cli/src/dev.ts'),
    makeIssue(1644, 'tests/fail-closed/app-rules.test.ts'),
    makeIssue(1645, 'packages/react/src/primitives.css'),
    makeIssue(1646, 'packages/react/src/layout-event.js'),
    makeIssue(1647, 'packages/core/src/extra-a.ts'),
    makeIssue(1648, 'packages/core/src/extra-b.ts'),
    makeIssue(1649, 'packages/core/src/extra-c.ts'),
  ]
  const reqIds = [
    '11111111-1111-4111-8111-111111111101',
    '11111111-1111-4111-8111-111111111102',
    '11111111-1111-4111-8111-111111111103',
    '11111111-1111-4111-8111-111111111104',
  ]
  const initialClaims = workers.map((w, idx) =>
    jobs.claim(rows, rows[idx].number, w.slot, reqIds[idx], 'r1', rows[idx].scope),
  )

  // Simulate GraphQL quota=0 for the first 4 concurrent renew attempts, then quota restored.
  let renewQuotaZeroRemaining = 4
  let workQuotaZeroRemaining = 4
  const origErr = console.error
  const loggedLines: string[] = []
  console.error = (...args: unknown[]) => {
    loggedLines.push(args.map(String).join(' '))
  }
  t.after(() => {
    console.error = origErr
  })

  const srv = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: makeConfig(),
    run: async (action, args, slot) => {
      if (action === 'reconcile_request') return queue.inspectRequest(slot!, args.requestId)
      if (action === 'renew') {
        if (renewQuotaZeroRemaining > 0) {
          renewQuotaZeroRemaining--
          throw new GitHubRateLimitError('GitHub GraphQL rate limit reached. Retry shortly.', 1)
        }
        return jobs.finish(args.number, args.fence, false, rows)
      }
      if (action === 'work') {
        if (workQuotaZeroRemaining > 0) {
          workQuotaZeroRemaining--
          throw new GitHubRateLimitError('GitHub GraphQL rate limit reached. Retry shortly.', 1)
        }
        const existing = jobs.request(slot!, args.requestId)
        if (existing) {
          return { next: 'implement', repo, issue: rows.find((r) => r.number === existing.number), claim: existing }
        }
        for (const candidateIssue of rows) {
          if (jobs.list().some((c) => c.number === candidateIssue.number)) continue
          try {
            const claim = jobs.claim(rows, candidateIssue.number, slot!, args.requestId, 'r1', candidateIssue.scope)
            return { next: 'implement', repo, issue: candidateIssue, claim }
          } catch {
            // Contended with a sibling worker; advance to the next independent issue.
          }
        }
        return { next: 'wait', reason: 'No independent issue matches this worker.' }
      }
      throw Error('Unexpected action ' + action)
    },
  })
  t.after(() => srv.close())

  // 1. All 4 slots concurrently call renew while GraphQL quota=0 -> every slot retries 503 and succeeds at gen 2.
  const renewResults = await Promise.all(
    workers.map((w, idx) => {
      const journal = workerJournal(w.slot, srv.addresses[0], { stateDir: dir })
      return executeWorkerTool({
        slot: w.slot,
        endpoint: srv.addresses[0],
        token: w.token,
        repo,
        action: 'renew',
        args: { number: initialClaims[idx].number, revision: 'r1', fence: initialClaims[idx].fence },
        journal,
        send: fetch,
        retryDelaysMs: [10, 20, 40],
      })
    }),
  )
  const renewedFences = new Set<string>()
  for (let i = 0; i < 4; i++) {
    assert.equal(renewResults[i].isError, false, renewResults[i].text)
    const parsed = JSON.parse(renewResults[i].text)
    assert.equal(parsed.generation, 2)
    assert.equal(parsed.number, initialClaims[i].number)
    assert.notEqual(parsed.fence, initialClaims[i].fence)
    renewedFences.add(parsed.fence)
  }
  assert.equal(renewedFences.size, 4)

  // 2. Release slots 2..4 (keeping slot 1's active reservation in its journal), then fire 4 concurrent `work`
  // calls under GraphQL quota=0: slot 1 resumes #1643 via journal reconciliation, slots 2..4 claim 3 distinct issues.
  const liveClaims = jobs.list()
  for (let i = 1; i < 4; i++) {
    const claim = liveClaims.find((c) => c.owner === workers[i].slot)!
    jobs.finish(claim.number, claim.fence, true)
  }
  // Reset slot 1 to a fresh reservation for the GraphQL quota=0 concurrent work handoff scenario below.
  const slot1Live = jobs.list().find((c) => c.owner === workers[0].slot)!
  jobs.finish(slot1Live.number, slot1Live.fence, true)
  const resumedReqId = '22222222-2222-4222-8222-222222222201'
  const slot1ResumedClaim = jobs.claim(rows, 1643, workers[0].slot, resumedReqId, 'r1', rows[0].scope)
  const j0 = workerJournal(workers[0].slot, srv.addresses[0], { stateDir: dir })
  j0.save({
    version: 1,
    slot: workers[0].slot,
    endpoint: srv.addresses[0],
    action: 'work',
    requestId: resumedReqId,
    repo,
    state: 'active',
    kind: 'issue',
    number: slot1ResumedClaim.number,
    expires: slot1ResumedClaim.expires,
    savedAt: Date.now(),
    updatedAt: Date.now(),
  })

  const workReqIds = [
    '22222222-2222-4222-8222-222222222299', // slot 1 must ignore this and resume resumedReqId from journal
    '22222222-2222-4222-8222-222222222202',
    '22222222-2222-4222-8222-222222222203',
    '22222222-2222-4222-8222-222222222204',
  ]
  const workResults = await Promise.all(
    workers.map((w, idx) =>
      executeWorkerTool({
        slot: w.slot,
        endpoint: srv.addresses[0],
        token: w.token,
        repo,
        action: 'work',
        args: { requestId: workReqIds[idx] },
        journal: workerJournal(w.slot, srv.addresses[0], { stateDir: dir }),
        send: fetch,
        retryDelaysMs: [10, 20, 40],
      }),
    ),
  )
  const assignedNumbers = new Set<number>()
  for (let i = 0; i < 4; i++) {
    assert.equal(workResults[i].isError, false, workResults[i].text)
    const parsed = JSON.parse(workResults[i].text)
    assert.equal(parsed.next, 'implement')
    assignedNumbers.add(parsed.claim.number)
    if (i === 0) {
      assert.equal(parsed.recovered, true)
      assert.equal(parsed.recoveredRequestId, resumedReqId)
      assert.equal(parsed.claim.number, 1643)
    }
  }
  assert.equal(assignedNumbers.size, 4, 'all 4 concurrent workers must receive 4 distinct issues')

  // 3. Single-writer processing latency (`verifiedToLand`) + `rateLimits` telemetry verification.
  const t0 = Date.now()
  const bId = 'batch-single-writer-latency'
  recordEvent(db, repo, 'gate_reported', { batchId: bId, head: shaA, gate: 'review', verdict: 'pass', count: 1, durationMs: 12000 }, t0)
  recordEvent(db, repo, 'gate_reported', { batchId: bId, head: shaA, gate: 'macos', verdict: 'pass', count: 10, durationMs: 45000 }, t0 + 30000)
  recordHold(db, repo, { batchId: bId, head: shaA, reason: 'target_ci_concurrency_queue', state: 'pending' }, t0 + 35000)
  recordEvent(db, repo, 'batch_landed', { batchId: bId, head: shaA, issues: [1643], size: 1, repair: false, stageToLandMs: 120000, totalMs: 150000 }, t0 + 95000)

  const tel = summarizeTelemetry(db, repo, { sinceHours: 24, limit: 20, now: t0 + 100000 })
  assert.equal(tel.rateLimits.count, 8)
  assert.equal(tel.rateLimits.byAction.renew, 4)
  assert.equal(tel.rateLimits.byAction.work, 4)
  assert.equal(tel.latenciesMs.verifiedToLand.count, 1)
  assert.equal(tel.latenciesMs.verifiedToLand.p50, 65000)
  assert.equal(tel.latenciesMs.verifiedToLand.p95, 65000)
  assert.equal(tel.holds.totalHolds, 1)
  assert.equal(tel.holds.estimatedHoldMs, 60000)
  assert.ok(tel.bottlenecks.some((b) => b.includes('single-writer verified→land') || b.includes('GitHub rate limit')))

  // Verify no worker tokens or fences leaked into host.log lines.
  for (const line of loggedLines) {
    for (const w of workers) assert.ok(!line.includes(w.token!))
    for (const f of renewedFences) assert.ok(!line.includes(f))
  }
})

test('work mode=build_only, target head SHA filter, and dispatch-to-claim latency preserve WIP backpressure, finish-first default, and verifier independence', async (t) => {
  const { takeCandidate, takeWork } = await import('../candidates.ts')
  const { clampDispatchWaitMs, recordEvent, summarizeTelemetry } = await import('../telemetry.ts')
  const { executeWorkerTool, workerJournal } = await import('../worker.ts')

  const dir = mkdtempSync(join(tmpdir(), 'bakery-work-filters-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const slotsStore = fleetSlots(db, repo)
  const mini1 = slotsStore.enroll({ name: 'macmini-1', roles: ['build', 'macos', 'review'] })
  const mini2 = slotsStore.enroll({ name: 'macmini-2', roles: ['build', 'macos', 'review'] })
  const mini3 = slotsStore.enroll({ name: 'macmini-3', roles: ['build', 'macos', 'review'] })
  const air1 = slotsStore.enroll({ name: 'air-1', roles: ['macos', 'review'] })
  const air2 = slotsStore.enroll({ name: 'air-2', roles: ['macos', 'review'] })
  const boat1 = slotsStore.enroll({ name: 'boat-1', roles: ['linux', 'review'] })

  const jobs = reservations(db, repo)
  const queue = candidates(db, repo)
  const rows = [
    makeIssue(1643, 'packages/a'),
    makeIssue(1644, 'packages/b'),
    makeIssue(1646, 'packages/c'),
  ]
  const sha1 = '1'.repeat(40)
  const sha2 = '2'.repeat(40)
  const shaMissing = '9'.repeat(40)
  const baseSha = '0'.repeat(40)

  const c1 = jobs.claim(rows, 1643, mini1.slot, '33333333-3333-4333-8333-333333333301', 'r1', rows[0].scope)
  const cid1 = queue.submit(c1, sha1, baseSha)
  queue.stageBatch({ candidateIds: [cid1], parent: baseSha, head: sha1, commits: { [cid1]: sha1 }, core: false })

  const c2 = jobs.claim(rows, 1644, mini2.slot, '33333333-3333-4333-8333-333333333302', 'r1', rows[1].scope)
  const cid2 = queue.submit(c2, sha2, sha1)
  queue.stageBatch({ candidateIds: [cid2], parent: sha1, head: sha2, commits: { [cid2]: sha2 }, core: false })

  // 1. Target SHA filter pins verifier air-1 specifically to later batch sha2 (never stealing front batch sha1).
  const dispatchAt1 = Date.now() - 1250
  const targeted = takeCandidate(queue, air1.slot, '33333333-3333-4333-8333-333333333303', ['macos', 'review'], undefined, undefined, {
    targetHead: sha2,
    dispatchedAt: dispatchAt1,
  })
  assert.equal(targeted.next, 'verify')
  assert.equal(targeted.check.head, sha2)
  assert.equal(targeted.check.gate, 'macos')

  // 2. Independence enforced even when author explicitly passes target head SHA.
  const selfAttempt = takeCandidate(queue, mini2.slot, '33333333-3333-4333-8333-333333333304', ['macos', 'review'], undefined, undefined, {
    targetHead: sha2,
  })
  assert.equal(selfAttempt.next, 'wait')

  // 3. Passing head on bakery_work never silently falls through to building an issue when head has no matching gate.
  let buildCalls = 0
  const noFallthrough = await takeWork({
    queue,
    agent: mini3.slot,
    requestId: '33333333-3333-4333-8333-333333333305',
    allowed: ['build', 'macos', 'review'],
    maxPending: 10,
    hasActiveReservation: () => false,
    registerRole: () => {},
    takeBuild: async () => {
      buildCalls++
      return { next: 'implement', number: 1646 }
    },
    targetHead: shaMissing,
  })
  assert.equal((noFallthrough as { next: string }).next, 'wait')
  assert.equal(buildCalls, 0)

  // 4. Default mode="auto" preserves finish-first verification priority (boat-1 claims sha1 linux gate).
  const dispatchAt2 = Date.now() - 2500
  const defaultVerify = await takeWork({
    queue,
    agent: boat1.slot,
    requestId: '33333333-3333-4333-8333-333333333306',
    allowed: ['linux', 'review'],
    maxPending: 10,
    hasActiveReservation: () => false,
    registerRole: () => {},
    takeBuild: async () => ({ next: 'implement' }),
    dispatchedAt: dispatchAt2,
  })
  assert.equal((defaultVerify as { next: string }).next, 'verify')
  assert.equal((defaultVerify as { check: { head: string; gate: string } }).check.head, sha1)
  assert.equal((defaultVerify as { check: { gate: string } }).check.gate, 'linux')

  // 5. Explicit mode="build_only" skips unclaimed review/macos checks on sha1/sha2 so idle mini-3 builds without stealing verification,
  // while STILL enforcing WIP backpressure (maxPending).
  const saturated = await takeWork({
    queue,
    agent: mini3.slot,
    requestId: '33333333-3333-4333-8333-333333333307',
    allowed: ['build', 'macos', 'review'],
    maxPending: 2, // 2 pending candidates already in queue
    hasActiveReservation: () => false,
    registerRole: () => {},
    takeBuild: async () => {
      buildCalls++
      return { next: 'implement', number: 1646 }
    },
    mode: 'build_only',
  })
  assert.equal((saturated as { next: string }).next, 'wait')
  assert.ok((saturated as { reason: string }).reason.includes('saturated'))
  assert.equal(buildCalls, 0)

  const buildOnlyOk = await takeWork({
    queue,
    agent: mini3.slot,
    requestId: '33333333-3333-4333-8333-333333333308',
    allowed: ['build', 'macos', 'review'],
    maxPending: 10,
    hasActiveReservation: () => false,
    registerRole: () => {},
    takeBuild: async () => {
      buildCalls++
      recordEvent(db, repo, 'build_claimed', { number: 1646, slotLabel: 'macmini-3', dispatchWaitMs: 900 })
      return { next: 'implement', number: 1646 }
    },
    mode: 'build_only',
  })
  assert.equal((buildOnlyOk as { next: string }).next, 'implement')
  assert.equal(buildCalls, 1)
  // Verify sha1 still has its macos/review gates unclaimed (mini-3 did not steal them!).
  const sha1Batch = queue.batches().find((b) => b.head === sha1)!
  assert.ok(queue.missingFor(sha1Batch).includes('macos'))
  assert.ok(queue.missingFor(sha1Batch).includes('review'))

  // 6. Incompatible combinations (build_only + gates/head) and verifier-only build_only fail closed via fleetRequest & executeWorkerTool.
  await assert.rejects(
    () =>
      fleetRequest(
        repo,
        { token: mini3.token },
        { slot: mini3.slot, action: 'work', args: { requestId: uuid1, mode: 'build_only', gates: ['review'] } },
        { db, config: makeConfig(), run: async () => ({ next: 'wait' }) },
      ),
    /cannot be combined with gates or head/,
  )
  await assert.rejects(
    () =>
      fleetRequest(
        repo,
        { token: air2.token },
        { slot: air2.slot, action: 'work', args: { requestId: uuid1, mode: 'build_only' } },
        { db, config: makeConfig(), run: async () => ({ next: 'wait' }) },
      ),
    /Action outside assigned role/,
  )
  const badLocal = await executeWorkerTool({
    slot: mini3.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    token: mini3.token,
    repo,
    action: 'work',
    args: { requestId: uuid2, mode: 'build_only', head: sha1 },
    journal: workerJournal(mini3.slot, 'http://127.0.0.1:4388/worker', { stateDir: dir }),
    send: fetch,
  })
  assert.equal(badLocal.isError, true)
  assert.equal(JSON.parse(badLocal.text).code, 'invalid_work_filters')

  // 7. Telemetry measures stageToAllGates (all gates, not just first gate) and dispatchToClaim, while clamping invalid clocks.
  assert.equal(clampDispatchWaitMs(1000, 2000), undefined)
  assert.equal(clampDispatchWaitMs(100_000_000, 0), undefined)
  assert.equal(clampDispatchWaitMs(5000, 3500), 1500)

  const tel = summarizeTelemetry(db, repo, { sinceHours: 24, limit: 20 })
  assert.equal(tel.latenciesMs.stageToAllGates.count, 2)
  assert.equal(tel.latenciesMs.dispatchToClaim.count, 3)
  assert.ok(tel.latenciesMs.dispatchToClaim.p50 >= 1200)
  assert.ok(tel.latenciesMs.dispatchToClaim.max >= 2400)
  assert.ok(tel.bottlenecks.some((b) => b.includes('dispatch→claim')))

  // 8. Blocker regression: a dual-role slot holding an active verification check MUST be rejected on mode="build_only"
  // for BOTH the same requestId and a new requestId, BEFORE mutating its role or calling takeBuild().
  const miniDual = slotsStore.enroll({ name: 'macmini-dual', roles: ['build', 'macos', 'review'] })
  const checkReqId = '33333333-3333-4333-8333-333333333311'
  const dualTake = takeCandidate(queue, miniDual.slot, checkReqId, ['macos', 'review'], undefined, undefined, {
    targetHead: sha1,
  })
  assert.equal(dualTake.next, 'verify')
  let dualRoleChanges = 0
  let dualBuildCalls = 0
  await assert.rejects(
    () =>
      takeWork({
        queue,
        agent: miniDual.slot,
        requestId: checkReqId,
        allowed: ['build', 'macos', 'review'],
        maxPending: 10,
        hasActiveReservation: () => false,
        registerRole: () => {
          dualRoleChanges++
        },
        takeBuild: async () => {
          dualBuildCalls++
          return { next: 'implement' }
        },
        mode: 'build_only',
      }),
    /Reconcile the prior assignment/,
  )
  await assert.rejects(
    () =>
      takeWork({
        queue,
        agent: miniDual.slot,
        requestId: '33333333-3333-4333-8333-333333333312',
        allowed: ['build', 'macos', 'review'],
        maxPending: 10,
        hasActiveReservation: () => false,
        registerRole: () => {
          dualRoleChanges++
        },
        takeBuild: async () => {
          dualBuildCalls++
          return { next: 'implement' }
        },
        mode: 'build_only',
      }),
    /Finish active work first/,
  )
  assert.equal(dualRoleChanges, 0)
  assert.equal(dualBuildCalls, 0)

  // 9. queue.take retry with mismatched targetHead on same requestId fails closed.
  assert.throws(
    () => queue.take(miniDual.slot, checkReqId, ['macos', 'review'], undefined, undefined, { targetHead: sha2 }),
    /Reconcile the prior assignment/,
  )

  // 10. Atomic local.claim onCreated emits build_claimed at most once across sequential & concurrent same-requestId retries.
  const idempDb = new DatabaseSync(':memory:')
  t.after(() => idempDb.close())
  const idempJobs = reservations(idempDb, repo)
  const { ensureTelemetryTable } = await import('../telemetry.ts')
  ensureTelemetryTable(idempDb)
  const idempReq = '33333333-3333-4333-8333-333333333313'
  const idempDispatched = Date.now() - 800
  const onCreated = (created: { number: number; owner: string }) => {
    const claimedAt = Date.now()
    const dispatchWaitMs = clampDispatchWaitMs(claimedAt, idempDispatched)
    recordEvent(
      idempDb,
      repo,
      'build_claimed',
      { number: created.number, slotLabel: created.owner.split('@')[0], ...(dispatchWaitMs !== undefined ? { dispatchWaitMs } : {}) },
      claimedAt,
    )
  }
  const [rA, rB, rC] = await Promise.all([
    Promise.resolve().then(() => idempJobs.claim(rows, 1646, mini3.slot, idempReq, 'r1', rows[2].scope, new Map(), { onCreated })),
    Promise.resolve().then(() => idempJobs.claim(rows, 1646, mini3.slot, idempReq, 'r1', rows[2].scope, new Map(), { onCreated })),
    Promise.resolve().then(() => idempJobs.claim(rows, 1646, mini3.slot, idempReq, 'r1', rows[2].scope, new Map(), { onCreated })),
  ])
  assert.equal(rA.fence, rB.fence)
  assert.equal(rB.fence, rC.fence)
  const idempTel = summarizeTelemetry(idempDb, repo, { sinceHours: 24, limit: 10 })
  assert.equal(idempTel.latenciesMs.dispatchToClaim.count, 1)

  // 11. executeWorkerTool journal recovery replays mode & targetHead and fails closed on head mismatch (including missing rec.head).
  const recDir = mkdtempSync(join(tmpdir(), 'bakery-journal-mode-'))
  t.after(() => rmSync(recDir, { recursive: true, force: true }))
  const jRec = workerJournal(air1.slot, 'http://127.0.0.1:4388/worker', { stateDir: recDir })
  jRec.save({
    version: 1,
    slot: air1.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    action: 'work',
    requestId: '33333333-3333-4333-8333-333333333314',
    repo,
    gates: ['macos'],
    mode: 'auto',
    targetHead: sha2,
    state: 'active',
    kind: 'verify',
    gate: 'macos',
    head: sha2,
    savedAt: Date.now(),
    updatedAt: Date.now(),
  })
  const replayedPayloads: Record<string, unknown>[] = []
  const okReplay = await executeWorkerTool({
    slot: air1.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    token: air1.token,
    repo,
    action: 'work',
    args: { requestId: '33333333-3333-4333-8333-333333333399' },
    journal: jRec,
    send: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      replayedPayloads.push(body)
      if (body.action === 'reconcile_request') {
        return new Response(
          JSON.stringify({ status: 'active', kind: 'verify', repo, requestId: body.args.requestId, gate: 'macos', head: sha2, expires: Date.now() + 60000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({ next: 'verify', repo, check: { gate: 'macos', head: sha2, expires: Date.now() + 60000 }, candidate: { parent: sha1, head: sha2 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    },
  })
  assert.equal(okReplay.isError, false)
  const resumedCall = replayedPayloads.find((p) => p.action === 'work') as { args: { head?: string; mode?: string; gates?: string[] } }
  assert.equal(resumedCall.args.head, sha2)
  assert.equal(resumedCall.args.mode, 'auto')
  assert.deepEqual(resumedCall.args.gates, ['macos'])

  // Missing rec.head when prior.targetHead is set fails closed immediately without replaying.
  let replayCountOnMismatch = 0
  const mismatchReplay = await executeWorkerTool({
    slot: air1.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    token: air1.token,
    repo,
    action: 'work',
    args: { requestId: '33333333-3333-4333-8333-333333333398' },
    journal: jRec,
    send: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.action === 'reconcile_request') {
        return new Response(
          JSON.stringify({ status: 'active', kind: 'issue', repo, requestId: body.args.requestId, number: 1643, expires: Date.now() + 60000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      replayCountOnMismatch++
      return new Response('{}', { status: 200 })
    },
  })
  assert.equal(mismatchReplay.isError, true)
  assert.equal(JSON.parse(mismatchReplay.text).code, 'sha_mismatch')
  assert.equal(replayCountOnMismatch, 0)
})

test('step-level timings, cache isolation summary, and per-host resource contention diagnostics work repository-agnostically', async (t) => {
  const { slotHost, summarizeHostContention, summarizeTelemetry } = await import('../telemetry.ts')
  const { workerActions } = await import('../worker.ts')

  assert.equal(slotHost('macmini-3@fc2d880b-9382-4d07-bd1f-facb357bed4c'), 'macmini')
  assert.equal(slotHost('boat-linux-2'), 'boat-linux')
  assert.equal(slotHost('single-host@11111111-1111-4111-8111-111111111111'), 'single-host')

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slotsStore = fleetSlots(db, repo)
  const m1 = slotsStore.enroll({ name: 'macmini-1', roles: ['build', 'macos', 'review'] })
  const m2 = slotsStore.enroll({ name: 'macmini-2', roles: ['build', 'macos', 'review'] })
  const m3 = slotsStore.enroll({ name: 'macmini-3', roles: ['build', 'macos', 'review'] })
  const m4 = slotsStore.enroll({ name: 'macmini-4', roles: ['build', 'macos', 'review'] })
  const air1 = slotsStore.enroll({ name: 'air-macbook-1', roles: ['build', 'macos', 'review'] })

  const jobs = reservations(db, repo)
  const queue = candidates(db, repo, { gates: ['review', 'macos'] })
  const rows = [
    makeIssue(1645, 'native/rust/crates/engine/src/lib.rs'),
    makeIssue(1648, 'native/android/feature/Main.kt'),
    makeIssue(1650, 'native/uikit/Host.swift'),
    makeIssue(1651, 'docs/guide.md'),
  ]
  const r1 = jobs.claim(rows, 1645, m1.slot, '44444444-4444-4444-8444-444444444401', 'r1', rows[0].scope)
  const r2 = jobs.claim(rows, 1648, m2.slot, '44444444-4444-4444-8444-444444444402', 'r1', rows[1].scope)
  const r3 = jobs.claim(rows, 1650, m3.slot, '44444444-4444-4444-8444-444444444403', 'r1', rows[2].scope)
  const r4 = jobs.claim(rows, 1651, air1.slot, '44444444-4444-4444-8444-444444444404', 'r1', rows[3].scope)

  const deviceRules = [
    { name: 'shared', pattern: '(^|/)rust/|\\.rs$', shared: true },
    { name: 'android', pattern: '(^|/)android/|\\.kt$' },
    { name: 'apple', pattern: '(^|/)uikit/|\\.swift$' },
  ]
  const liveContention = summarizeHostContention(
    slotsStore.list(makeConfig()),
    jobs.list(),
    queue.receipts(),
    queue.batches(),
    queue.list(),
    deviceRules,
  )
  const macHost = liveContention.find((h) => h.host === 'macmini')!
  const airHost = liveContention.find((h) => h.host === 'air-macbook')!
  assert.equal(macHost.enrolledSlots, 4)
  assert.equal(macHost.activeSlots, 3)
  assert.equal(macHost.activeBuilds, 3)
  assert.equal(macHost.concurrentHeavyJobs, 3)
  assert.deepEqual(macHost.heavyByResource, { shared: 1, android: 1, apple: 1 })
  assert.equal(macHost.contended, true)
  assert.ok(macHost.warning?.includes('macmini'))

  assert.equal(airHost.enrolledSlots, 1)
  assert.equal(airHost.activeSlots, 1)
  assert.equal(airHost.concurrentHeavyJobs, 0)
  assert.equal(airHost.contended, false)
  assert.equal(airHost.warning, undefined)

  // Step-level timings + cache isolation telemetry + historical host concurrency across 3 concurrent macos checks on macmini.
  const base = '0'.repeat(40)
  const s1 = '1'.repeat(40)
  const s2 = '2'.repeat(40)
  const s3 = '3'.repeat(40)
  const cid1 = queue.submit(r1, s1, base)
  const cid2 = queue.submit(r2, s2, s1)
  const cid3 = queue.submit(r3, s3, s2)
  jobs.finish(r4.number, r4.fence, true)
  queue.stageBatch({ candidateIds: [cid1], parent: base, head: s1, commits: { [cid1]: s1 }, core: false })
  queue.stageBatch({ candidateIds: [cid2], parent: s1, head: s2, commits: { [cid2]: s2 }, core: false })
  queue.stageBatch({ candidateIds: [cid3], parent: s2, head: s3, commits: { [cid3]: s3 }, core: false })

  // Three slots on macmini claim non-review macos checks concurrently on batches authored by other slots.
  const chk1 = queue.take(m4.slot, '44444444-4444-4444-8444-444444444411', ['macos'])!
  const chk2 = queue.take(m3.slot, '44444444-4444-4444-8444-444444444412', ['macos'], undefined, undefined, { targetHead: s2 })!
  const chk3 = queue.take(m2.slot, '44444444-4444-4444-8444-444444444413', ['macos'], undefined, undefined, { targetHead: s3 })!
  assert.equal(chk1.gate, 'macos')
  assert.equal(chk2.gate, 'macos')
  assert.equal(chk3.gate, 'macos')

  queue.report(m4.slot, chk1.fence, chk1.head, 'pass', 40, 'macos ok', {
    timings: { rust: 629900, lint: 227700 },
    cache: { status: 'hit', isolatedOutput: true },
  })
  queue.report(m3.slot, chk2.fence, chk2.head, 'pass', 40, 'macos ok', {
    timings: { rust: 410000, android: 580000 },
    cache: { status: 'partial', isolatedOutput: true },
  })
  queue.report(m2.slot, chk3.fence, chk3.head, 'pass', 40, 'macos ok', {
    timings: { xcframework: 600600 },
    cache: { status: 'miss', isolatedOutput: false },
  })

  const tel = summarizeTelemetry(db, repo, { sinceHours: 24, limit: 20, gates: ['review', 'macos'] })
  assert.equal(tel.latenciesMs.stepDurationByStep?.rust.count, 2)
  assert.equal(tel.latenciesMs.stepDurationByStep?.rust.max, 629900)
  assert.equal(tel.latenciesMs.stepDurationByStep?.android.p50, 580000)
  assert.equal(tel.latenciesMs.stepDurationByStep?.xcframework.p50, 600600)
  assert.deepEqual(tel.cacheSummary, {
    hits: 1,
    misses: 1,
    partial: 1,
    unknown: 0,
    isolatedOutputs: 2,
    sharedOutputWarnings: 1,
  })
  assert.equal(tel.hostContention?.macmini.peakConcurrent, 3)
  assert.equal(tel.hostContention?.macmini.contendedClaims, 1)
  assert.ok(tel.bottlenecks.some((b) => b.includes('step rust') || b.includes('step xcframework')))

  // Schema rejects invalid step names and negative/oversized timings fail-closed.
  assert.throws(() =>
    workerActions.candidate_report.parse({
      fence: uuid1,
      head: s1,
      verdict: 'pass',
      count: 1,
      evidence: 'ok',
      timings: { 'bad step name!': 100 },
      stopped: true,
    }),
  )
  assert.throws(() =>
    workerActions.candidate_report.parse({
      fence: uuid1,
      head: s1,
      verdict: 'pass',
      count: 1,
      evidence: 'ok',
      timings: { rust: -1 },
      stopped: true,
    }),
  )

  // Regression: idempotent retry with timings/cache emits gate_reported once, mismatched payload still throws,
  // and pass with count=0 still fails closed even when timings/cache are present.
  const beforeReportEvents = summarizeTelemetry(db, repo, { sinceHours: 24, limit: 100, gates: ['review', 'macos'] }).eventCount
  assert.equal(
    queue.report(m4.slot, chk1.fence, chk1.head, 'pass', 40, 'macos ok', {
      timings: { rust: 629900 },
      cache: { status: 'hit', isolatedOutput: true },
    }),
    'pass',
  )
  assert.equal(
    summarizeTelemetry(db, repo, { sinceHours: 24, limit: 100, gates: ['review', 'macos'] }).eventCount,
    beforeReportEvents,
  )
  assert.throws(
    () =>
      queue.report(m4.slot, chk1.fence, chk1.head, 'pass', 41, 'macos ok', {
        timings: { rust: 100 },
      }),
    /Report changed\./,
  )

  const chkRev = queue.take(m4.slot, '44444444-4444-4444-8444-444444444414', ['review'])!
  assert.throws(
    () =>
      queue.report(m4.slot, chkRev.fence, chkRev.head, 'pass', 0, 'ok', {
        timings: { lint: 500 },
        cache: { status: 'hit', isolatedOutput: true },
      }),
    /Stale or empty result/,
  )
  // Defense-in-depth: prototype-property step names, array timings, and untrusted extra keys on cache never crash or leak.
  queue.report(m4.slot, chkRev.fence, chkRev.head, 'pass', 3, 'review ok', {
    timings: { toString: 100, constructor: 50 },
    cache: { status: 'hit', isolatedOutput: true, secret: 'do-not-persist' } as unknown as {
      status: 'hit'
      isolatedOutput: true
    },
  })
  const telProto = summarizeTelemetry(db, repo, { sinceHours: 24, limit: 100, gates: ['review', 'macos'] })
  const protoSteps = new Map(Object.entries(telProto.latenciesMs.stepDurationByStep ?? {}))
  assert.equal(protoSteps.get('toString')?.p50, 100)
  assert.equal(protoSteps.get('constructor')?.p50, 50)
  const lastReportEv = telProto.recentEvents?.filter((e) => e.kind === 'gate_reported').at(-1)
  assert.deepEqual(lastReportEv?.payload.cache, { status: 'hit', isolatedOutput: true })

  // Regression: underscore host suffixes match coordinator saturation grouping.
  assert.equal(slotHost('worker_1'), 'worker')
  assert.equal(slotHost('worker_2'), 'worker')

  // Regression: check_auto_reaped clears historical hostActive so subsequent serial checks do not false-positive contention.
  const reapRepo = 'acme/reap-host'
  const reapSlots = fleetSlots(db, reapRepo)
  const reapQueue = candidates(db, reapRepo, { gates: ['macos'] })
  const reapJobs = reservations(db, reapRepo)
  const w1 = reapSlots.enroll({ name: 'reaphost_1', roles: ['build', 'macos'] })
  const w2 = reapSlots.enroll({ name: 'reaphost_2', roles: ['build', 'macos'] })
  const w3 = reapSlots.enroll({ name: 'reaphost_3', roles: ['build', 'macos'] })
  const reapRows = [makeIssue(401, 'src/a.ts')]
  const br1 = reapJobs.claim(reapRows, 401, w1.slot, '55555555-5555-4555-8555-555555555501', 'r1', reapRows[0].scope)
  const rc1 = reapQueue.submit(br1, 'a'.repeat(40), base)
  reapQueue.stageBatch({ candidateIds: [rc1], parent: base, head: 'a'.repeat(40), commits: { [rc1]: 'a'.repeat(40) }, core: false })
  const c1 = reapQueue.take(w2.slot, '55555555-5555-4555-8555-555555555511', ['macos'])!
  // Reap c1 after expiry + grace; then w3 and w2 run serially.
  const reaped1 = reapQueue.reapStaleChecks(Date.now() + 20 * 60_000, 120_000)
  assert.equal(reaped1.length, 1)
  const c2 = reapQueue.take(w3.slot, '55555555-5555-4555-8555-555555555512', ['macos'])!
  const reaped2 = reapQueue.reapStaleChecks(Date.now() + 40 * 60_000, 120_000)
  assert.equal(reaped2.length, 1)
  const c3 = reapQueue.take(w2.slot, '55555555-5555-4555-8555-555555555513', ['macos'])!
  reapQueue.report(w2.slot, c3.fence, c3.head, 'pass', 10, 'macos ok', {
    timings: [100, 200] as unknown as Record<string, number>,
  })
  const reapTel = summarizeTelemetry(db, reapRepo, { sinceHours: 24, limit: 50, gates: ['macos'], now: Date.now() + 41 * 60_000 })
  assert.equal(reapTel.hostContention?.reaphost.peakConcurrent, 1)
  assert.equal(reapTel.hostContention?.reaphost.contendedClaims, 0)
  assert.equal(reapTel.latenciesMs.stepDurationByStep, undefined)
  assert.ok(c1.fence && c2.fence)
})

test('per-host heavy-step semaphore bounds contention, keeps lightweight steps moving, reclaims dead PIDs, and pairs with candidate_renew', async (t) => {
  const {
    acquirePermit,
    permitStatus,
    releasePermit,
    renewPermit,
    resolvePermitMax,
    tryAcquirePermit,
  } = await import('../hostSemaphore.ts')
  const { executeWorkerTool, workerJournal } = await import('../worker.ts')

  const permitDir = mkdtempSync(join(tmpdir(), 'bakery-permits-'))
  t.after(() => rmSync(permitDir, { recursive: true, force: true }))

  // Invalid/unsafe resource names fail closed.
  assert.throws(() => tryAcquirePermit({ resource: '../escape', owner: 'w1', dir: permitDir }))
  assert.throws(() => tryAcquirePermit({ resource: 'bad resource!', owner: 'w1', dir: permitDir }))
  assert.equal(resolvePermitMax('native-build', undefined, { BAKERY_HOST_PERMITS: 'native-build=2,*=1' }), 2)
  assert.equal(resolvePermitMax('other-step', undefined, { BAKERY_HOST_PERMITS: 'native-build=2,*=1' }), 1)

  const alivePids = new Set([1001, 1002, 1003, 1004])
  const isAlive = (pid: number) => alivePids.has(pid)
  let clock = 1_700_000_000_000
  const now = () => clock

  // 4 concurrent workers on a 10-core host enter a heavy step capped at max=1:
  // exactly 1 acquires; the other 3 immediately get run_other_steps_or_wait so lightweight steps continue.
  const p1 = tryAcquirePermit({ resource: 'heavy-compile', owner: 'host-1', max: 1, dir: permitDir, pid: 1001, isAlive, now })
  assert.equal(p1.acquired, true)
  const p2 = tryAcquirePermit({ resource: 'heavy-compile', owner: 'host-2', max: 1, dir: permitDir, pid: 1002, isAlive, now })
  assert.equal(p2.acquired, false)
  if (!p2.acquired) {
    assert.equal(p2.next, 'run_other_steps_or_wait')
    assert.equal(p2.active, 1)
    assert.equal(p2.holders[0].owner, 'host-1')
  }
  const st = permitStatus({ resource: 'heavy-compile', max: 1, dir: permitDir, isAlive, now })
  assert.equal(st.active, 1)
  assert.equal(st.available, 0)

  // Wrong PID cannot renew or release another worker's permit.
  assert.throws(() =>
    renewPermit({ resource: 'heavy-compile', permitId: p1.permitId, dir: permitDir, pid: 1002, now }),
    /another process/,
  )
  assert.throws(() =>
    releasePermit({ resource: 'heavy-compile', permitId: p1.permitId, dir: permitDir, pid: 1002 }),
    /another process/,
  )

  // Owner renews permit cleanly; even after initial expiry, active renewed permit is NOT stolen.
  clock += 600_000
  const renewed = renewPermit({ resource: 'heavy-compile', permitId: p1.permitId, leaseMs: 900_000, dir: permitDir, pid: 1001, now })
  assert.equal(renewed.renewed, true)
  assert.equal(renewed.expiresAt, clock + 900_000)

  // Waiting worker acquires promptly once holder releases.
  const waiting = acquirePermit({
    resource: 'heavy-compile',
    owner: 'host-2',
    max: 1,
    waitSeconds: 2,
    pollMs: 30,
    dir: permitDir,
    pid: 1002,
    isAlive,
    now,
  })
  setTimeout(() => {
    releasePermit({ resource: 'heavy-compile', permitId: p1.permitId, dir: permitDir, pid: 1001 })
  }, 60)
  const acquired2 = await waiting
  assert.equal(acquired2.acquired, true)
  assert.equal(acquired2.owner, 'host-2')

  // Lowering max from 2 -> 1 while slotIndex=1 is held never oversubscribes.
  const slot1 = tryAcquirePermit({ resource: 'heavy-compile', owner: 'host-3', max: 2, dir: permitDir, pid: 1003, isAlive, now })
  assert.equal(slot1.acquired, true)
  assert.equal(slot1.slotIndex, 1)
  releasePermit({ resource: 'heavy-compile', permitId: acquired2.permitId, dir: permitDir, pid: 1002 })
  const capped = tryAcquirePermit({ resource: 'heavy-compile', owner: 'host-4', max: 1, dir: permitDir, pid: 1004, isAlive, now })
  assert.equal(capped.acquired, false)

  // Crash recovery: dead PID lockfile is automatically reclaimed without deadlocking the host.
  alivePids.delete(1003)
  const afterCrash = tryAcquirePermit({ resource: 'heavy-compile', owner: 'host-4', max: 1, dir: permitDir, pid: 1004, isAlive, now })
  assert.equal(afterCrash.acquired, true)
  assert.equal(afterCrash.owner, 'host-4')
  releasePermit({ resource: 'heavy-compile', permitId: afterCrash.permitId, dir: permitDir, pid: 1004 })

  // candidate_renew extends active verification checks while waiting, rotates fence, preserves claimedAt duration,
  // updates worker journal expires (without storing fence), and fails closed if batch is superseded or blocked.
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const rRepo = 'acme/semaphore-renew'
  const slots = fleetSlots(db, rRepo)
  const bSlot = slots.enroll({ name: 'macmini-1', roles: ['build', 'macos'] })
  const vSlot = slots.enroll({ name: 'macmini-2', roles: ['macos'] })
  const jobs = reservations(db, rRepo)
  const queue = candidates(db, rRepo, { gates: ['macos'] })
  const issueRow = makeIssue(701, 'src/heavy.rs')
  const claim = jobs.claim([issueRow], 701, bSlot.slot, uuid1, 'r1', issueRow.scope)
  const base = '0'.repeat(40)
  const head = 'a'.repeat(40)
  const cid = queue.submit(claim, head, base)
  const batch = queue.stageBatch({ candidateIds: [cid], parent: base, head, commits: { [cid]: head }, core: false })
  const chk = queue.take(vSlot.slot, uuid2, ['macos'])!
  const originalFence = chk.fence
  const renewedChk = queue.renew(vSlot.slot, originalFence, head)
  assert.equal(renewedChk.renewed, true)
  assert.notEqual(renewedChk.fence, originalFence)
  assert.ok(renewedChk.expires >= chk.expires)
  // Old fence rejected after rotation.
  assert.throws(() => queue.renew(vSlot.slot, originalFence, head), /Wrong worker or candidate/)
  assert.throws(() => queue.report(vSlot.slot, originalFence, head, 'pass', 10, 'ok'), /Wrong worker or candidate/)

  // Worker journal updates expires on candidate_renew without persisting fence.
  const stateDir = mkdtempSync(join(tmpdir(), 'bakery-renew-journal-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const journal = workerJournal(vSlot.slot, 'http://127.0.0.1:4388/worker', { stateDir })
  journal.save({
    version: 1,
    slot: vSlot.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    action: 'candidate_take',
    state: 'active',
    kind: 'verify',
    requestId: uuid2,
    head,
    expires: chk.expires,
    savedAt: Date.now(),
    updatedAt: Date.now(),
  })
  const renewedViaWorker = await executeWorkerTool({
    slot: vSlot.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    action: 'candidate_renew',
    args: { fence: renewedChk.fence, head },
    journal,
    send: (async () =>
      new Response(JSON.stringify({ renewed: true, fence: uuid3, expires: renewedChk.expires + 60_000 }), {
        status: 200,
      })) as typeof fetch,
  })
  assert.equal(renewedViaWorker.isError, false)
  const savedJournal = journal.read()
  assert.equal(savedJournal.ok, true)
  assert.equal(savedJournal.entry?.expires, renewedChk.expires + 60_000)
  assert.equal('fence' in (savedJournal.entry as Record<string, unknown>), false)

  // Superseded batch fails closed on candidate_renew so waiting verifiers stop immediately.
  queue.supersedeStale('f'.repeat(40))
  assert.throws(
    () => queue.renew(vSlot.slot, renewedChk.fence, head),
    /Batch changed or blocked/,
  )
  queue.report(vSlot.slot, renewedChk.fence, head, 'released', 0, 'confirmed stopped')
  assert.ok(batch.id)

  // End-to-end host HTTP /worker candidate_renew (without `stopped`) rotates fence and maps superseded batch to stale_assignment.
  const srv = await host(rRepo, {
    port: 0,
    bind: 'loopback',
    db,
    config: makeConfig({ repo: rRepo }),
    run: async (action, args, slot) => {
      if (action === 'candidate_renew') {
        assert.equal('stopped' in args, false)
        return queue.renew(slot!, args.fence, args.head)
      }
      throw Error('Unexpected action ' + action)
    },
  })
  t.after(() => srv.close())
  const batch2 = queue.stageBatch({ candidateIds: [cid], parent: 'f'.repeat(40), head, commits: { [cid]: head }, core: false })
  const chk2 = queue.take(vSlot.slot, '66666666-6666-4666-8666-666666666601', ['macos'])!
  const renewOk = await fetch(srv.addresses[0], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + vSlot.token },
    body: JSON.stringify({ slot: vSlot.slot, action: 'candidate_renew', args: { fence: chk2.fence, head } }),
  })
  assert.equal(renewOk.status, 200)
  const renewOkBody = (await renewOk.json()) as { renewed: boolean; fence: string; expires: number }
  assert.equal(renewOkBody.renewed, true)
  assert.notEqual(renewOkBody.fence, chk2.fence)
  queue.supersedeStale('e'.repeat(40))
  const renewStale = await fetch(srv.addresses[0], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + vSlot.token },
    body: JSON.stringify({ slot: vSlot.slot, action: 'candidate_renew', args: { fence: renewOkBody.fence, head } }),
  })
  assert.equal(renewStale.status, 409)
  assert.equal((await renewStale.json()).code, 'stale_assignment')
  assert.ok(batch2.id)

  // Interleaved reclaim & stale-release TOCTOU protection:
  // Once a fresh live winner replaces a dead holder on slot-0, neither a stale releasePermit nor a competing tryAcquirePermit can delete the live winner.
  const raceDead = tryAcquirePermit({ resource: 'race-step', owner: 'dead-slot', max: 1, dir: permitDir, pid: 1002, isAlive, now })
  assert.equal(raceDead.acquired, true)
  alivePids.delete(1002)
  const freshWinner = tryAcquirePermit({ resource: 'race-step', owner: 'live-winner', max: 1, dir: permitDir, pid: 1001, isAlive, now })
  assert.equal(freshWinner.acquired, true)
  assert.equal(freshWinner.slotIndex, 0)
  // Stale dead holder attempting release with old permitId MUST NOT unlink freshWinner's permit!
  const staleRelease = releasePermit({ resource: 'race-step', permitId: raceDead.permitId, dir: permitDir, pid: 1002, isAlive, now })
  assert.equal(staleRelease.released, true)
  assert.equal(staleRelease.alreadyReleased, true)
  // Competing worker attempting acquire MUST still see live-winner holding slot-0!
  const loser = tryAcquirePermit({ resource: 'race-step', owner: 'competing', max: 1, dir: permitDir, pid: 1004, isAlive, now })
  assert.equal(loser.acquired, false)
  if (!loser.acquired) assert.equal(loser.holders[0].owner, 'live-winner')
  // Live winner can still renew & release its own permit intact.
  const winnerRenew = renewPermit({ resource: 'race-step', permitId: freshWinner.permitId, dir: permitDir, pid: 1001, now })
  assert.equal(winnerRenew.renewed, true)
  releasePermit({ resource: 'race-step', permitId: freshWinner.permitId, dir: permitDir, pid: 1001, isAlive, now })

  // Expired permit refuses renew fail-closed.
  const exp = tryAcquirePermit({ resource: 'exp-step', owner: 'host-1', max: 1, leaseMs: 5_000, dir: permitDir, pid: 1001, isAlive, now })
  assert.equal(exp.acquired, true)
  clock += 10_000
  assert.throws(
    () => renewPermit({ resource: 'exp-step', permitId: exp.permitId, dir: permitDir, pid: 1001, now }),
    /expired/,
  )
  releasePermit({ resource: 'exp-step', permitId: exp.permitId, dir: permitDir, pid: 1001, isAlive, now })

  // End-to-end CLI `bakery permit` rejects --pid 1 fail-closed and supports acquire -> busy (exit 2) -> status -> renew -> release.
  const { execFileSync } = await import('node:child_process')
  assert.throws(() =>
    execFileSync(process.execPath, [cli, 'permit', 'acquire', 'cli-step', '--pid', '1', '--dir', permitDir], {
      encoding: 'utf8',
      stdio: 'pipe',
    }),
  )
  const acqOut = JSON.parse(
    execFileSync(process.execPath, [cli, 'permit', 'acquire', 'cli-step', '--max', '1', '--owner', 'slot-a', '--dir', permitDir], {
      encoding: 'utf8',
    }),
  )
  assert.equal(acqOut.acquired, true)
  let busyExitCode = 0
  try {
    execFileSync(process.execPath, [cli, 'permit', 'acquire', 'cli-step', '--max', '1', '--owner', 'slot-b', '--dir', permitDir], {
      encoding: 'utf8',
    })
  } catch (err) {
    busyExitCode = (err as { status?: number }).status ?? 0
    const busyBody = JSON.parse(String((err as { stdout?: string }).stdout ?? '{}'))
    assert.equal(busyBody.acquired, false)
    assert.equal(busyBody.next, 'run_other_steps_or_wait')
  }
  assert.equal(busyExitCode, 2)
  const relOut = JSON.parse(
    execFileSync(process.execPath, [cli, 'permit', 'release', 'cli-step', '--id', acqOut.permitId, '--dir', permitDir], {
      encoding: 'utf8',
    }),
  )
  assert.equal(relOut.released, true)
})

test('git fetch/ls-remote timeouts surface sanitized stage + retryableSameRequest without secrets, while push timeouts fail closed', async (t) => {
  const { GitTransientError, classifyGitError } = await import('../landing.ts')

  // Read-only fetch timeout classifies as retryableSameRequest=true and strips raw stderr/URLs/tokens.
  const fetchTimeout = classifyGitError(
    'fetch_candidate',
    Object.assign(Error('spawnSync git ETIMEDOUT https://x-access-token:ghs_SECRET@github.com/org/repo.git'), {
      code: 'ETIMEDOUT',
    }),
    true,
  )
  assert.ok(fetchTimeout instanceof GitTransientError)
  assert.equal(fetchTimeout.code, 'git_timeout')
  assert.equal(fetchTimeout.stage, 'fetch_candidate')
  assert.equal(fetchTimeout.retryableSameRequest, true)
  assert.ok(!fetchTimeout.message.includes('ghs_SECRET'))
  assert.ok(!fetchTimeout.message.includes('github.com'))

  // Mutating push timeout classifies as retryableSameRequest=false (fail closed).
  const pushTimeout = classifyGitError(
    'push_advance',
    Object.assign(Error('spawnSync git ETIMEDOUT'), { killed: true, signal: 'SIGTERM' }),
    false,
  )
  assert.ok(pushTimeout instanceof GitTransientError)
  assert.equal(pushTimeout.code, 'git_timeout')
  assert.equal(pushTimeout.stage, 'push_advance')
  assert.equal(pushTimeout.retryableSameRequest, false)

  // Permanent HTTP 403/401/404 and TLS cert errors prefixed with "unable to access" MUST NOT classify as retryable 503.
  const auth403 = classifyGitError(
    'fetch_candidate',
    Object.assign(Error('git failed'), {
      stderr: "fatal: unable to access 'https://x-access-token:ghs_SECRET@github.com/org/repo.git/': The requested URL returned error: 403",
    }),
    true,
  )
  assert.equal(auth403 instanceof GitTransientError, false)
  const tlsCert = classifyGitError(
    'fetch_candidate',
    Object.assign(Error('git failed'), {
      stderr: "fatal: unable to access 'https://github.com/org/repo.git/': SSL certificate problem: unable to get local issuer certificate",
    }),
    true,
  )
  assert.equal(tlsCert instanceof GitTransientError, false)

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const slots = fleetSlots(db, repo)
  const w = slots.enroll({ name: 'macmini-2', roles: ['build', 'macos'] })
  let attempts = 0
  const srv = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: makeConfig(),
    run: async () => {
      attempts++
      if (attempts === 1) throw fetchTimeout
      if (attempts === 2) return { id: uuid1, state: 'queued', core: false }
      if (attempts === 3) throw pushTimeout
      throw auth403
    },
  })
  t.after(() => srv.close())

  // 1. Worker postWorkerAction transparently retries HTTP 503 git_timeout with Retry-After and succeeds on same request.
  const sleepCalls: number[] = []
  const submitRes = await postWorkerAction(
    fetch,
    srv.addresses[0],
    { 'Content-Type': 'application/json', Authorization: 'Bearer ' + w.token },
    JSON.stringify({
      slot: w.slot,
      action: 'candidate_submit',
      args: { number: 1660, revision: 'r1', fence: uuid1, base: shaA, head: shaB, stopped: true },
    }),
    {
      retryDelaysMs: [50, 100],
      sleep: async (ms) => {
        sleepCalls.push(ms)
      },
    },
  )
  assert.equal(submitRes.ok, true)
  assert.equal(attempts, 2)
  assert.deepEqual(sleepCalls, [5000])
  assert.equal(JSON.parse(submitRes.text).state, 'queued')

  // 2. Non-retryable push timeout returns HTTP 409 with retryableSameRequest=false (never auto-retried, no secrets).
  const pushRes = await postWorkerAction(
    fetch,
    srv.addresses[0],
    { 'Content-Type': 'application/json', Authorization: 'Bearer ' + w.token },
    JSON.stringify({
      slot: w.slot,
      action: 'candidate_submit',
      args: { number: 1660, revision: 'r1', fence: uuid1, base: shaA, head: shaB, stopped: true },
    }),
    { retryDelaysMs: [50, 100], sleep: async () => {} },
  )
  assert.equal(pushRes.ok, false)
  assert.equal(pushRes.status, 409)
  assert.equal(attempts, 3)
  const pushBody = JSON.parse(pushRes.text)
  assert.equal(pushBody.code, 'git_timeout')
  assert.equal(pushBody.stage, 'push_advance')
  assert.equal(pushBody.retryableSameRequest, false)
  assert.ok(!pushRes.text.includes('ghs_SECRET'))

  // 2b. Permanent 403 git error ("unable to access ... 403") returns HTTP 409 (never 503, never auto-retried, no secret leak).
  const authRes = await postWorkerAction(
    fetch,
    srv.addresses[0],
    { 'Content-Type': 'application/json', Authorization: 'Bearer ' + w.token },
    JSON.stringify({
      slot: w.slot,
      action: 'candidate_submit',
      args: { number: 1660, revision: 'r1', fence: uuid1, base: shaA, head: shaB, stopped: true },
    }),
    { retryDelaysMs: [50, 100], sleep: async () => {} },
  )
  assert.equal(authRes.ok, false)
  assert.equal(authRes.status, 409)
  assert.equal(attempts, 4)
  assert.ok(!authRes.text.includes('ghs_SECRET'))

  // 3. Real bare repo: local-only refs/bakery/cache/<target> enables delta negotiation (avoiding full-history
  //    re-downloads), never mutates refs/heads/<target> or remote refs, runs lock-free alongside integrate's
  //    exclusive lock, and sweeps orphaned objects/pack/tmp_pack_* files.
  const { execFileSync } = await import('node:child_process')
  const { randomBytes } = await import('node:crypto')
  const { readdirSync, utimesSync } = await import('node:fs')
  const { landingGit } = await import('../landing.ts')
  const gitRoot = mkdtempSync(join(tmpdir(), 'bakery-git-async-'))
  t.after(() => rmSync(gitRoot, { recursive: true, force: true }))
  const remoteDir = join(gitRoot, 'remote.git')
  const bareDir = join(gitRoot, 'coord.git')
  const workDir = join(gitRoot, 'work')
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim()
  execFileSync('git', ['init', '--bare', '-b', 'main', remoteDir])
  execFileSync('git', ['init', '--bare', '-b', 'main', bareDir])
  execFileSync('git', ['clone', remoteDir, workDir])
  // Seed incompressible 512 KiB history blob on main so a full-history re-transfer vs small delta is unmistakable.
  writeFileSync(join(workDir, 'history.bin'), randomBytes(512 * 1024))
  runGit(workDir, 'add', 'history.bin')
  runGit(workDir, 'commit', '-m', 'seed large history')
  runGit(workDir, 'push', 'origin', 'HEAD:refs/heads/main')
  const baseSha = runGit(workDir, 'rev-parse', 'HEAD')
  writeFileSync(join(workDir, 'a.ts'), 'export const a = 1\n')
  runGit(workDir, 'add', 'a.ts')
  runGit(workDir, 'commit', '-m', 'add tiny 1-file change')
  const candSha = runGit(workDir, 'rev-parse', 'HEAD')
  runGit(workDir, 'push', 'origin', candSha + ':refs/heads/cand-1660')

  const lg = landingGit({ repo, directory: bareDir, remote: remoteDir, target: 'main' })
  const packDir = join(bareDir, 'objects', 'pack')
  // Hold bakery-writer.sqlite EXCLUSIVE lock (simulating an active integrate cycle) while running candidate_submit's async git inspection!
  await lg.exclusive(async () => {
    const fakeClaim = {
      generation: 1,
      number: 1660,
      owner: w.slot,
      revision: 'r1',
      scope: { paths: ['a.ts'], devices: [], dependsOn: [] },
      parentUrl: null,
      assignment: null,
      fence: uuid1,
      expires: Date.now() + 900_000,
    }
    const tip = await lg.tipAsync()
    assert.equal(tip, baseSha)
    await lg.ensureLocalCommitAsync(tip, 'fetch_target')
    await lg.anchorTipIfNewerAsync(tip)
    // Verify local-only refs/bakery/cache/main is anchored and refs/heads/main is NOT created.
    const localRefs = runGit(bareDir, 'show-ref')
    assert.ok(localRefs.includes(`${baseSha} refs/bakery/cache/main`))
    assert.ok(!localRefs.includes('refs/heads/main'))
    const packsBefore = new Set(readdirSync(packDir).filter((f) => f.endsWith('.pack')))

    await lg.inspectAsync(candSha, fakeClaim, baseSha)
    await lg.isAncestorAsync(baseSha, tip)

    // Candidate fetch negotiated with refs/bakery/cache/main: no new >= 256 KiB full-history pack was downloaded!
    const newPacks = readdirSync(packDir).filter((f) => f.endsWith('.pack') && !packsBefore.has(f))
    const newPackBytes = newPacks.reduce((sum, f) => sum + statSync(join(packDir, f)).size, 0)
    assert.ok(newPackBytes < 32 * 1024, `expected tiny delta fetch (<32 KiB), got ${newPackBytes} bytes`)
  })
  // Remote refs remain completely untouched by local cache ref.
  const remoteRefs = runGit(remoteDir, 'show-ref')
  assert.ok(!remoteRefs.includes('refs/bakery/cache/'))

  // Orphaned tmp_pack_* cleanup sweeps stale orphans (>60s) while preserving active in-flight tmp_pack_* files.
  const staleTmp = join(packDir, 'tmp_pack_stale123')
  const freshTmp = join(packDir, 'tmp_pack_active456')
  writeFileSync(staleTmp, 'stale-orphan')
  writeFileSync(freshTmp, 'active-download')
  const oldTime = new Date(Date.now() - 120_000)
  utimesSync(staleTmp, oldTime, oldTime)
  const cleaned = lg.cleanupStaleTmpPacks()
  assert.deepEqual(cleaned, ['tmp_pack_stale123'])
  assert.ok(readdirSync(packDir).includes('tmp_pack_active456'))
  rmSync(freshTmp, { force: true })
})

test('peer identity outage retries via 503, pool slot affinity re-binds unresolved journals, sibling slots reject cross-slot requestId, and 409/not_found clears taking journals', async (t) => {
  const { FleetAuthError, PeerIdentityError, resolveTailscalePeer } = await import('../fleet.ts')
  const { acquirePoolSlot, executeWorkerTool, workerJournal } = await import('../worker.ts')

  // 1. resolveTailscalePeer classifies transient CLI errors as PeerIdentityError (503) and unknown peers as FleetAuthError (403).
  await assert.rejects(
    () =>
      resolveTailscalePeer('100.64.0.9', async () => {
        throw Object.assign(new Error('failed to connect to local tailscaled'), { stderr: 'localapi timeout' })
      }),
    PeerIdentityError,
  )
  await assert.rejects(
    () =>
      resolveTailscalePeer('100.64.0.9', async () => {
        throw Object.assign(new Error('exit 1'), { stderr: 'no node found for 100.64.0.9' })
      }),
    FleetAuthError,
  )
  await assert.rejects(
    () => resolveTailscalePeer('100.64.0.9', async () => '{"Node":{}}'),
    FleetAuthError,
  )

  // 2. Token check runs before tailscale whois so invalid tokens get 403 without invoking peer lookup,
  //    and transient PeerIdentityError returns HTTP 503 + Retry-After (retried transparently by worker).
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/pool-binding'
  const slots = fleetSlots(db, repo)
  const poolEnrolled = slots.enrollMany({
    name: 'win-pool',
    count: 4,
    roles: ['build', 'windows'],
    device: 'node-win-1',
    withToken: true,
  }).slots
  const [w1, w2, w3, w4] = poolEnrolled
  const baseConfig = { repo, directory: '/tmp/unused', remote: '/tmp/unused', target: 'main', workers: {}, devices: {} }
  let whoisCalls = 0
  await assert.rejects(
    () =>
      fleetRequest(
        repo,
        {
          token: 'bks_wrong_token',
          node: async () => {
            whoisCalls += 1
            return 'node-win-1'
          },
        },
        { slot: w4.slot, action: 'work', args: { requestId: '77777777-7777-4777-8777-777777777701' } },
        { db, config: baseConfig },
      ),
    FleetAuthError,
  )
  assert.equal(whoisCalls, 0)

  let peerAttempt = 0
  const srv = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: baseConfig,
    run: async (action) => {
      peerAttempt += 1
      if (action === 'work' && peerAttempt === 1) throw new PeerIdentityError()
      return { next: 'wait', reason: 'no_ready_work' }
    },
  })
  t.after(() => srv.close())
  const endpoint = srv.addresses[0]
  const tmpRoot = mkdtempSync(join(tmpdir(), 'bakery-pool-affinity-'))
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))
  const stateDir = join(tmpRoot, 'state')
  const lockDir = join(tmpRoot, 'locks')
  const poolFile = join(tmpRoot, 'win-pool.json')
  writeFileSync(
    poolFile,
    JSON.stringify([
      { slot: w1.slot, token: w1.token },
      { slot: w2.slot, token: w2.token },
      { slot: w3.slot, token: w3.token },
      { slot: w4.slot, token: w4.token },
    ]),
  )

  // Worker automatically retries HTTP 503 peer_identity_unavailable on the same slot and succeeds cleanly.
  const j4 = workerJournal(w4.slot, endpoint, { stateDir })
  const retryReq = '77777777-7777-4777-8777-777777777702'
  // Enroll loopback token-only slot for direct HTTP test through host().
  const wLoop = slots.enroll({ name: 'win-loop-4', roles: ['build', 'windows'], withToken: true })
  const jLoop = workerJournal(wLoop.slot, endpoint, { stateDir })
  const res503 = await executeWorkerTool({
    slot: wLoop.slot,
    endpoint,
    token: wLoop.token,
    action: 'work',
    args: { requestId: retryReq },
    journal: jLoop,
    send: fetch,
    retryDelaysMs: [5, 5],
  })
  assert.equal(res503.isError, false)
  assert.equal(peerAttempt, 2)
  const afterLoop = jLoop.read()
  assert.equal(afterLoop.ok, true)
  if (afterLoop.ok) assert.equal(afterLoop.entry, null)

  // 3. 409 on take/work reconciles immediately: clears local taking journal when coordinator confirms
  //    not_found + hasOtherActive: false, and preserves journal when hasOtherActive: true.
  const req409Clean = '77777777-7777-4777-8777-777777777703'
  const send409Clean: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    if (body.action === 'work') {
      return new Response(JSON.stringify({ error: 'Request refused. Reconcile on the coordinator.' }), { status: 409 })
    }
    assert.equal(body.action, 'reconcile_request')
    return new Response(
      JSON.stringify({ status: 'not_found', repo, requestId: req409Clean, hasOtherActive: false }),
      { status: 200 },
    )
  }
  const out409Clean = await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'work',
    args: { requestId: req409Clean },
    journal: j4,
    send: send409Clean,
  })
  assert.equal(out409Clean.isError, true)
  const parsed409 = JSON.parse(out409Clean.text)
  assert.equal(parsed409.reconciled?.status, 'not_found')
  assert.equal(parsed409.reconciled?.journalCleared, true)
  const after409 = j4.read()
  assert.equal(after409.ok, true)
  if (after409.ok) assert.equal(after409.entry, null)

  const req409Busy = '77777777-7777-4777-8777-777777777704'
  const send409Busy: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    if (body.action === 'work') {
      return new Response(JSON.stringify({ error: 'Request refused.' }), { status: 409 })
    }
    return new Response(
      JSON.stringify({ status: 'not_found', repo, requestId: req409Busy, hasOtherActive: true }),
      { status: 200 },
    )
  }
  const out409Busy = await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'work',
    args: { requestId: req409Busy },
    journal: j4,
    send: send409Busy,
  })
  assert.equal(out409Busy.isError, true)
  const afterBusy = j4.read()
  assert.equal(afterBusy.ok, true)
  if (afterBusy.ok) assert.equal(afterBusy.entry?.state, 'taking')

  // 4. Explicit reconcile_request clears taking journal on not_found (hasOtherActive: false), never active journal.
  const recTaking = await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'reconcile_request',
    args: { requestId: req409Busy },
    journal: j4,
    send: async () =>
      new Response(JSON.stringify({ status: 'not_found', repo, requestId: req409Busy, hasOtherActive: false }), {
        status: 200,
      }),
  })
  assert.equal(recTaking.isError, false)
  const afterRecTaking = j4.read()
  assert.equal(afterRecTaking.ok, true)
  if (afterRecTaking.ok) assert.equal(afterRecTaking.entry, null)

  const reqActive = '77777777-7777-4777-8777-777777777705'
  j4.save({
    version: 1,
    slot: w4.slot,
    endpoint,
    action: 'work',
    requestId: reqActive,
    state: 'active',
    kind: 'issue',
    number: 1660,
    savedAt: 1000,
    updatedAt: 1000,
  })
  await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'reconcile_request',
    args: { requestId: reqActive },
    journal: j4,
    send: async () =>
      new Response(JSON.stringify({ status: 'not_found', repo, requestId: reqActive, hasOtherActive: false }), {
        status: 200,
      }),
  })
  const stillActive = j4.read()
  assert.equal(stillActive.ok, true)
  if (stillActive.ok) assert.equal(stillActive.entry?.requestId, reqActive)

  // 5. Pool slot affinity: restarted worker re-binds to win-pool-4 (even over unlocked win-pool-1..3 and dead-PID lock),
  //    while never stealing a live process's lock.
  const deadLease = acquirePoolSlot(poolFile, { lockDir, pid: 999991, isAlive: () => true })
  assert.equal(deadLease.slot, w1.slot)
  deadLease.release()
  // Simulate win-pool-4 crashed with a dead-PID lockfile AND its unresolved journal on disk.
  const crashHolders = [
    acquirePoolSlot(poolFile, { lockDir, pid: 2001, isAlive: (p) => p >= 2001 && p <= 2003 }),
    acquirePoolSlot(poolFile, { lockDir, pid: 2002, isAlive: (p) => p >= 2001 && p <= 2003 }),
    acquirePoolSlot(poolFile, { lockDir, pid: 2003, isAlive: (p) => p >= 2001 && p <= 2003 }),
    acquirePoolSlot(poolFile, { lockDir, pid: 2004, isAlive: (p) => p >= 2001 && p <= 2004 }),
  ]
  assert.equal(crashHolders[3].slot, w4.slot)
  // Release win-pool-1 and win-pool-2 cleanly, leave win-pool-4 with dead PID 2004 (not released!).
  crashHolders[0].release()
  crashHolders[1].release()
  const rebound = acquirePoolSlot(poolFile, {
    lockDir,
    endpoint,
    stateDir,
    pid: 3001,
    isAlive: (p) => p === 2003 || p === 3001,
  })
  assert.equal(rebound.slot, w4.slot)
  // A competing worker starting while rebound (PID 3001) is alive on win-pool-4 MUST NOT steal w4; it lands on w1.
  const competing = acquirePoolSlot(poolFile, {
    lockDir,
    endpoint,
    stateDir,
    pid: 3002,
    isAlive: (p) => p === 2003 || p === 3001 || p === 3002,
  })
  assert.equal(competing.slot, w1.slot)
  competing.release()
  rebound.release()
  crashHolders[2].release()

  // 6. Pre-take reconciliation fails closed on omitted hasOtherActive, unknown status, or mismatched requestId,
  //    and post-409 reconciliation keeps taking journal intact on offline/503 or mismatched requestId.
  const j3 = workerJournal(w3.slot, endpoint, { stateDir })
  const reqBadRec = '77777777-7777-4777-8777-777777777706'
  j3.save({
    version: 1,
    slot: w3.slot,
    endpoint,
    action: 'work',
    requestId: reqBadRec,
    state: 'taking',
    savedAt: 1000,
    updatedAt: 1000,
  })
  for (const badPayload of [
    { status: 'not_found', repo, requestId: reqBadRec }, // omitted hasOtherActive
    { status: 'unknown_future_status', repo, requestId: reqBadRec, hasOtherActive: false }, // unknown status
    { status: 'not_found', repo, requestId: '77777777-7777-4777-8777-777777777799', hasOtherActive: false }, // mismatched requestId
  ]) {
    const out = await executeWorkerTool({
      slot: w3.slot,
      endpoint,
      action: 'work',
      args: { requestId: '77777777-7777-4777-8777-777777777707' },
      journal: j3,
      send: async () => new Response(JSON.stringify(badPayload), { status: 200 }),
    })
    assert.equal(out.isError, true)
    const afterBad = j3.read()
    assert.equal(afterBad.ok, true)
    if (afterBad.ok) assert.equal(afterBad.entry?.requestId, reqBadRec)
  }
  j3.clear()

  const req409Offline = '77777777-7777-4777-8777-777777777708'
  const out409Offline = await executeWorkerTool({
    slot: w3.slot,
    endpoint,
    action: 'work',
    args: { requestId: req409Offline },
    journal: j3,
    retryDelaysMs: [1],
    send: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.action === 'work') return new Response(JSON.stringify({ error: 'refused' }), { status: 409 })
      return new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 })
    },
  })
  assert.equal(out409Offline.isError, true)
  const after409Offline = j3.read()
  assert.equal(after409Offline.ok, true)
  if (after409Offline.ok) assert.equal(after409Offline.entry?.requestId, req409Offline)
  j3.clear()

  const req409Mismatch = '77777777-7777-4777-8777-777777777709'
  const out409Mismatch = await executeWorkerTool({
    slot: w3.slot,
    endpoint,
    action: 'work',
    args: { requestId: req409Mismatch },
    journal: j3,
    send: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.action === 'work') return new Response(JSON.stringify({ error: 'refused' }), { status: 409 })
      return new Response(
        JSON.stringify({
          status: 'not_found',
          repo,
          requestId: '77777777-7777-4777-8777-777777777799',
          hasOtherActive: false,
        }),
        { status: 200 },
      )
    },
  })
  assert.equal(out409Mismatch.isError, true)
  const after409Mismatch = j3.read()
  assert.equal(after409Mismatch.ok, true)
  if (after409Mismatch.ok) assert.equal(after409Mismatch.entry?.requestId, req409Mismatch)
  j3.clear()

  // 7. Sibling-slot binding guard: if win-pool-4 owns reqActive in its local journal, retrying the same
  //    requestId on win-pool-2 fails closed BEFORE calling the coordinator.
  const j2 = workerJournal(w2.slot, endpoint, { stateDir })
  let networkCalls = 0
  const crossSlot = await executeWorkerTool({
    slot: w2.slot,
    endpoint,
    action: 'work',
    args: { requestId: reqActive },
    journal: j2,
    siblingSlots: [{ slot: w4.slot, journal: j4 }],
    send: async () => {
      networkCalls += 1
      return new Response('{}', { status: 200 })
    },
  })
  assert.equal(crossSlot.isError, true)
  assert.equal(networkCalls, 0)
  const crossParsed = JSON.parse(crossSlot.text)
  assert.equal(crossParsed.code, 'slot_binding_mismatch')
  assert.equal(crossParsed.boundSlot, w4.slot)
  assert.equal(crossParsed.currentSlot, w2.slot)
  assert.equal(crossParsed.boundState, 'active')
  const afterCross = j2.read()
  assert.equal(afterCross.ok, true)
  if (afterCross.ok) assert.equal(afterCross.entry, null)

  // 8. Official confirmed-stop recovery for stranded taking journal whose requestId moved to another slot
  //    and became terminal (e.g., win-sgkang-2 released #1663 while win-sgkang-4 kept local taking):
  //    - While win-sgkang-2's claim is still ACTIVE (ownerTerminal=false), both pre-take and recover(stopped=true) fail closed.
  //    - Once win-sgkang-2 releases (ownerTerminal=true), pre-take still fails closed with explicit recoveryAction,
  //      and bakery_recover/bakery_candidate_recover(stopped=true) clears the stale taking journal (never active journals,
  //      never when hasOtherActive=true, and never on 403 revoked slot).
  const smJobs = reservations(db, repo)
  const smQueue = candidates(db, repo)
  const smRows = [makeIssue(1663, 'src/win.ts')]
  const smReq = '77777777-7777-4777-8777-777777777710'
  const smClaim = smJobs.claim(smRows, 1663, w2.slot, smReq, smRows[0].revision, smRows[0].scope)
  const smInspectActive = smQueue.inspectRequest(w4.slot, smReq)
  assert.equal(smInspectActive.status, 'slot_mismatch')
  assert.equal('ownerTerminal' in smInspectActive && smInspectActive.ownerTerminal, false)

  const j4Stranded = workerJournal(w4.slot, endpoint, { stateDir: join(tmpRoot, 'stranded-state') })
  j4Stranded.save({
    version: 1,
    slot: w4.slot,
    endpoint,
    action: 'work',
    requestId: smReq,
    state: 'taking',
    savedAt: 1000,
    updatedAt: 1000,
  })
  const dispatchSm: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    if (body.action === 'reconcile_request') {
      return new Response(JSON.stringify(smQueue.inspectRequest(body.slot, body.args.requestId)), { status: 200 })
    }
    if (body.action === 'recover' || body.action === 'candidate_recover') {
      return new Response(JSON.stringify({ error: 'Request refused. Reconcile on the coordinator.' }), { status: 409 })
    }
    return new Response(JSON.stringify({ next: 'wait' }), { status: 200 })
  }
  // While w2 is still active on smReq, recover(stopped=true) on w4 MUST fail closed and keep journal.
  const recWhileActive = await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'recover',
    args: { requestId: smReq, stopped: true },
    journal: j4Stranded,
    send: dispatchSm,
  })
  assert.equal(recWhileActive.isError, true)
  const jStillStranded = j4Stranded.read()
  assert.equal(jStillStranded.ok, true)
  if (jStillStranded.ok) assert.equal(jStillStranded.entry?.requestId, smReq)

  // Release w2's #1663 claim (ownerTerminal becomes true).
  smJobs.finish(1663, smClaim.fence, true)
  const smInspectTerminal = smQueue.inspectRequest(w4.slot, smReq)
  assert.equal(smInspectTerminal.status, 'slot_mismatch')
  assert.equal('ownerTerminal' in smInspectTerminal && smInspectTerminal.ownerTerminal, true)
  assert.equal(smInspectTerminal.hasOtherActive, false)

  // Pre-take on w4 still fails closed (never silently swallows cross-slot anomaly) and names recoveryAction.
  const preTakeSm = await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'candidate_take',
    args: { requestId: '77777777-7777-4777-8777-777777777711' },
    journal: j4Stranded,
    send: dispatchSm,
  })
  assert.equal(preTakeSm.isError, true)
  const preTakeParsed = JSON.parse(preTakeSm.text)
  assert.equal(preTakeParsed.code, 'slot_mismatch')
  assert.equal(preTakeParsed.ownerTerminal, true)
  assert.equal(preTakeParsed.recoveryAction, 'bakery_recover')

  // 403 unauthorized/revoked on recover MUST NOT clear local taking journal.
  const rec403 = await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'recover',
    args: { requestId: smReq, stopped: true },
    journal: j4Stranded,
    send: async () => new Response(JSON.stringify({ error: 'Slot unauthorized or revoked.' }), { status: 403 }),
  })
  assert.equal(rec403.isError, true)
  const after403 = j4Stranded.read()
  assert.equal(after403.ok, true)
  if (after403.ok) assert.equal(after403.entry?.requestId, smReq)

  // Official confirmed-stop recovery clears the stale taking journal once w2 is terminal and w4 has no active work.
  const recCleared = await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'recover',
    args: { requestId: smReq, stopped: true },
    journal: j4Stranded,
    send: dispatchSm,
  })
  assert.equal(recCleared.isError, false)
  const recClearedParsed = JSON.parse(recCleared.text)
  assert.equal(recClearedParsed.recovered, true)
  assert.equal(recClearedParsed.journalCleared, true)
  assert.equal(recClearedParsed.ownerTerminal, true)
  const afterCleared = j4Stranded.read()
  assert.equal(afterCleared.ok, true)
  if (afterCleared.ok) assert.equal(afterCleared.entry, null)

  // Active journal (state='active') is NEVER cleared via slot_mismatch recover fallback.
  j4Stranded.save({
    version: 1,
    slot: w4.slot,
    endpoint,
    action: 'work',
    requestId: smReq,
    state: 'active',
    kind: 'issue',
    number: 1663,
    savedAt: 1000,
    updatedAt: 1000,
  })
  const recActiveRefused = await executeWorkerTool({
    slot: w4.slot,
    endpoint,
    action: 'recover',
    args: { requestId: smReq, stopped: true },
    journal: j4Stranded,
    send: dispatchSm,
  })
  assert.equal(recActiveRefused.isError, true)
  const afterActiveRefused = j4Stranded.read()
  assert.equal(afterActiveRefused.ok, true)
  if (afterActiveRefused.ok) assert.equal(afterActiveRefused.entry?.requestId, smReq)
})

test('transient GitHub HTTP fetch failures retry and map to 503 instead of 409, and renewed build reservations resume cleanly across reconnect with the same requestId', async (t) => {
  const { GitHubTransientError, installationReader } = await import('../installation.ts')
  const { executeWorkerTool, workerJournal } = await import('../worker.ts')

  // 1. installationReader transparently retries transient socket/502 errors on read-only GitHub calls,
  //    fails closed immediately on TLS/certificate/403 errors, and throws sanitized GitHubTransientError when exhausted.
  const appCfg = { appId: 1, installationId: 2, repositoryId: 3, repo: 'acme/http-retry', directLanding: true }
  const accountId = 'app-2-3'
  let transientCalls = 0
  const readerRetry = installationReader(
    appCfg,
    async () => 'ghs_SECRET_TOKEN',
    async () => {
      transientCalls += 1
      if (transientCalls === 1) {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } })
      }
      if (transientCalls === 2) {
        return new Response('bad gateway', { status: 502 })
      }
      return new Response(JSON.stringify({ number: 1665, labels: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    },
    { retryDelaysMs: [1, 1] },
  )
  const issueBody = await readerRetry({ account: accountId, path: 'repos/acme/http-retry/issues/1665' })
  assert.equal(issueBody.number, 1665)
  assert.equal(transientCalls, 3)

  // TLS/SSL/certificate errors (including ERR_SSL_*, EPROTO, and depth-2 wrapped CERT_HAS_EXPIRED)
  // NEVER retry and NEVER become GitHubTransientError.
  for (const tlsErr of [
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ERR_SSL_WRONG_VERSION_NUMBER' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'EPROTO' } }),
    Object.assign(new Error('request failed'), {
      status: 500,
      cause: Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } }),
    }),
  ]) {
    let tlsCalls = 0
    const readerTls = installationReader(
      appCfg,
      async () => 'ghs_SECRET_TOKEN',
      async () => {
        tlsCalls += 1
        throw tlsErr
      },
      { retryDelaysMs: [1, 1] },
    )
    await assert.rejects(
      () => readerTls({ account: accountId, path: 'repos/acme/http-retry/issues/1665' }),
      (err: unknown) => !(err instanceof GitHubTransientError),
    )
    assert.equal(tlsCalls, 1)
  }

  // Wrapped @octokit/request RequestError-shaped errors in token minting:
  // - depth-2 cause.cause.code = 'ECONNRESET' and status=503 retry transparently and succeed / throw GitHubTransientError.
  // - status=403 fails closed immediately without retry.
  let tokenDepth2Calls = 0
  const readerTokenRetry = installationReader(
    appCfg,
    async () => {
      tokenDepth2Calls += 1
      if (tokenDepth2Calls === 1) {
        throw Object.assign(new Error('HttpError: fetch failed'), {
          status: 500,
          cause: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }),
        })
      }
      if (tokenDepth2Calls === 2) {
        throw Object.assign(new Error('Service Unavailable'), { status: 503 })
      }
      return 'ghs_SECRET_TOKEN'
    },
    async () =>
      new Response(JSON.stringify({ number: 1665, labels: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    { retryDelaysMs: [1, 1] },
  )
  const issueAfterTokenRetry = await readerTokenRetry({ account: accountId, path: 'repos/acme/http-retry/issues/1665' })
  assert.equal(issueAfterTokenRetry.number, 1665)
  assert.equal(tokenDepth2Calls, 3)

  let token403Calls = 0
  const readerToken403 = installationReader(
    appCfg,
    async () => {
      token403Calls += 1
      throw Object.assign(new Error('Forbidden'), { status: 403 })
    },
    async () => new Response('{}', { status: 200 }),
    { retryDelaysMs: [1, 1] },
  )
  await assert.rejects(
    () => readerToken403({ account: accountId, path: 'repos/acme/http-retry/issues/1665' }),
    (err: unknown) => !(err instanceof GitHubTransientError) && /Could not authorize/.test((err as Error).message),
  )
  assert.equal(token403Calls, 1)

  // Exhausted transient fetch failures throw sanitized GitHubTransientError (no token/URL leak).
  let exhaustedCalls = 0
  const readerExhausted = installationReader(
    appCfg,
    async () => 'ghs_SECRET_TOKEN',
    async () => {
      exhaustedCalls += 1
      throw new TypeError('fetch failed')
    },
    { retryDelaysMs: [1, 1] },
  )
  await assert.rejects(
    () => readerExhausted({ account: accountId, path: 'repos/acme/http-retry/issues/1665' }),
    (err: unknown) =>
      err instanceof GitHubTransientError &&
      err.code === 'github_http_transient' &&
      !err.message.includes('ghs_SECRET_TOKEN'),
  )
  assert.equal(exhaustedCalls, 3)

  // 2. End-to-end: candidate_submit hits GitHubTransientError after git objects are ready -> host returns HTTP 503
  //    (NOT 409) -> worker transparently retries same fence+head and lands 1 candidate in DB without duplicates.
  //    AND a renewed reservation (generation 1 -> 2 -> 3) resumes cleanly across reconnect with the same requestId
  //    without triggering "Stop active work before changing roles." or "Spent or mismatched request."
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/http-retry'
  const slots = fleetSlots(db, repo)
  const wWin = slots.enroll({ name: 'win-renew-1', roles: ['build', 'windows', 'review'], withToken: true })
  const jobs = reservations(db, repo)
  const queue = candidates(db, repo)
  const members = team(db, repo)
  const rows = [{ ...makeIssue(1665, 'src/win-fix.ts'), repo }]
  const baseSha = 'a'.repeat(40)
  const candSha = 'b'.repeat(40)

  let submitAttempts = 0
  const srv = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: { repo, directory: '/tmp/unused', remote: '/tmp/unused', target: 'main', workers: {}, devices: {} },
    run: async (action, args, slot) => {
      if (action === 'reconcile_request') return queue.inspectRequest(slot!, args.requestId)
      if (action === 'work') {
        return takeWork({
          queue,
          agent: slot!,
          requestId: args.requestId,
          allowed: ['build', 'windows', 'review'],
          maxPending: 6,
          hasActiveReservation: () => Boolean(jobs.request(slot!, args.requestId, { allowRenewed: true })),
          registerRole: (role) => {
            members.register({ agent: slot!, role, capabilities: ['build', 'windows', 'review'] })
          },
          takeBuild: async () => {
            const claim = jobs.claim(rows, 1665, slot!, args.requestId, rows[0].revision, rows[0].scope, new Map(), {
              allowRenewed: true,
            })
            return { next: 'build', repo, issue: rows[0], claim, base: baseSha }
          },
        })
      }
      if (action === 'renew') {
        return jobs.finish(args.number, args.fence, false, rows)
      }
      if (action === 'candidate_submit') {
        submitAttempts += 1
        // Simulate git object already fetched, followed by transient GitHub REST fetch failure on attempt 1.
        if (submitAttempts === 1) {
          throw new GitHubTransientError('GitHub API connection interrupted. Safe to retry.', 1)
        }
        const live = jobs.list().find((c) => c.number === args.number && c.fence === args.fence && c.owner === slot)
        if (!live) throw Error('Reservation changed before start.')
        return { id: queue.submit(live, args.head, args.base), state: 'queued' }
      }
      throw Error('unexpected action ' + action)
    },
  })
  t.after(() => srv.close())

  const endpoint = srv.addresses[0]
  const tmpRoot = mkdtempSync(join(tmpdir(), 'bakery-renew-resume-'))
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))
  const jWin = workerJournal(wWin.slot, endpoint, { stateDir: tmpRoot })
  const reqId = '88888888-8888-4888-8888-888888888801'

  // Step A: Initial claim (generation 1).
  const firstWork = await executeWorkerTool({
    slot: wWin.slot,
    endpoint,
    token: wWin.token,
    repo,
    action: 'work',
    args: { requestId: reqId },
    journal: jWin,
    send: fetch,
    retryDelaysMs: [5, 5],
  })
  assert.equal(firstWork.isError, false, firstWork.text)
  const claim1 = JSON.parse(firstWork.text).claim
  assert.equal(claim1.generation, 1)

  // Step B: Renew twice (generation 1 -> 2 -> 3, rotating fence each time).
  const ren1 = await executeWorkerTool({
    slot: wWin.slot,
    endpoint,
    token: wWin.token,
    repo,
    action: 'renew',
    args: { number: 1665, revision: rows[0].revision, fence: claim1.fence },
    journal: jWin,
    send: fetch,
  })
  assert.equal(ren1.isError, false, ren1.text)
  const claim2 = JSON.parse(ren1.text)
  assert.equal(claim2.generation, 2)
  assert.notEqual(claim2.fence, claim1.fence)

  const ren2 = await executeWorkerTool({
    slot: wWin.slot,
    endpoint,
    token: wWin.token,
    repo,
    action: 'renew',
    args: { number: 1665, revision: rows[0].revision, fence: claim2.fence },
    journal: jWin,
    send: fetch,
  })
  assert.equal(ren2.isError, false, ren2.text)
  const claim3 = JSON.parse(ren2.text)
  assert.equal(claim3.generation, 3)
  assert.notEqual(claim3.fence, claim2.fence)

  // Step C: Worker reconnects with a fresh requestId call — journal triggers reconcile_request(reqId)
  // and replays work(reqId), recovering generation=3 and current fence=claim3.fence cleanly!
  const resumed = await executeWorkerTool({
    slot: wWin.slot,
    endpoint,
    token: wWin.token,
    repo,
    action: 'work',
    args: { requestId: '88888888-8888-4888-8888-888888888899' },
    journal: jWin,
    send: fetch,
  })
  assert.equal(resumed.isError, false, resumed.text)
  const resumedPayload = JSON.parse(resumed.text)
  assert.equal(resumedPayload.recovered, true)
  assert.equal(resumedPayload.recoveredRequestId, reqId)
  assert.equal(resumedPayload.claim.generation, 3)
  assert.equal(resumedPayload.claim.fence, claim3.fence)

  // Step D: Old pre-renew fence (claim1.fence) is still rejected; recovered fence (claim3.fence) survives
  // transient post-git HTTP 503 via automatic retry and lands 1 candidate in DB.
  assert.throws(() => jobs.finish(1665, claim1.fence, false, rows), /Stale reservation/)

  const submitted = await executeWorkerTool({
    slot: wWin.slot,
    endpoint,
    token: wWin.token,
    repo,
    action: 'candidate_submit',
    args: {
      number: 1665,
      revision: rows[0].revision,
      fence: resumedPayload.claim.fence,
      head: candSha,
      base: baseSha,
      stopped: true,
    },
    journal: jWin,
    send: fetch,
    retryDelaysMs: [5, 5],
  })
  assert.equal(submitted.isError, false, submitted.text)
  assert.equal(submitAttempts, 2)
  assert.equal(queue.list().length, 1)
  assert.equal(queue.list()[0].source, candSha)
  const jAfterSubmit = jWin.read()
  assert.equal(jAfterSubmit.ok, true)
  if (jAfterSubmit.ok) assert.equal(jAfterSubmit.entry, null)

  // Step E: Once submitted (released=1), replaying the old requestId MUST still fail closed even with allowRenewed=true.
  assert.equal(jobs.request(wWin.slot, reqId, { allowRenewed: true }), undefined)
  assert.throws(
    () =>
      jobs.claim(rows, 1665, wWin.slot, reqId, rows[0].revision, rows[0].scope, new Map(), { allowRenewed: true }),
    /Spent or mismatched request/,
  )
})

test('structured blocked failure diagnostics preserve test/location/predecessor/load and pause autoRework on environment, upstream, and undetermined blocks while keeping defect rework', async (t) => {
  const { formatBlockDiagnostic } = await import('../src/fleetView.ts')
  const { categorizeBlockReason } = await import('../candidates.ts')
  const { workerActions } = await import('../worker.ts')

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/failure-diag'
  const slots = fleetSlots(db, repo)
  const b1 = slots.enroll({ name: 'builder-1', roles: ['build', 'macos'] })
  const v1 = slots.enroll({ name: 'verifier-1', roles: ['macos', 'review'] })
  const jobs = reservations(db, repo)
  const queue = candidates(db, repo, { gates: ['macos'] })

  const predecessorSha = '1'.repeat(40)
  const docsSha = '4'.repeat(40)
  const defectSha = '5'.repeat(40)
  const rows = [
    { ...makeIssue(1661, 'docs/guide.md'), repo },
    { ...makeIssue(1662, 'src/widget.ts'), repo },
  ]

  // 1. Schema & domain validation: reject absolute/traversal/URI/whitespace-abs locations, control chars, and failure on pass/released.
  for (const badLoc of [
    '/Users/private/secret.ts:10',
    '../escape/test.ts:10',
    'file:///Users/alice/private/repo/foo.test.ts:42',
    'https://user:tok@host/path',
    'docs/a.md /Users/alice/secret',
    'src/a.ts\x1b[31m:10',
  ]) {
    assert.throws(() =>
      workerActions.candidate_report.parse({
        fence: '99999999-9999-4999-8999-999999999901',
        head: docsSha,
        verdict: 'blocked',
        count: 19,
        evidence: 'timeout',
        failure: { class: 'undetermined', location: badLoc },
        stopped: true,
      }),
    )
  }
  assert.throws(() =>
    workerActions.candidate_report.parse({
      fence: '99999999-9999-4999-8999-999999999901',
      head: docsSha,
      verdict: 'blocked',
      count: 19,
      evidence: 'timeout',
      failure: { class: 'undetermined', test: 'suite\x1b[31mfail' },
      stopped: true,
    }),
  )

  // 2. Docs-only #1661 stacked on predecessorSha hits undetermined timeout under heavy macOS load:
  //    preserves exact test, location, predecessorSha, elapsedMs/timeoutMs, cpuCount, loadAvg,
  //    and pauses autoRework so unrelated docs files are NEVER auto-reworked.
  const claimDocs = jobs.claim(rows, 1661, b1.slot, '99999999-9999-4999-8999-999999999911', rows[0].revision, rows[0].scope)
  const candDocs = queue.submit(claimDocs, docsSha, predecessorSha)
  const batchDocs = queue.stageBatch({
    candidateIds: [candDocs],
    parent: predecessorSha,
    head: docsSha,
    commits: { [candDocs]: docsSha },
    core: false,
  })
  const checkDocs = queue.take(v1.slot, '99999999-9999-4999-8999-999999999912', ['macos'])!

  // Failure diagnostic on verdict='pass' MUST fail closed.
  assert.throws(
    () =>
      queue.report(v1.slot, checkDocs.fence, checkDocs.head, 'pass', 20, 'ok', {
        failure: { class: 'undetermined' },
      }),
    /only allowed when verdict is blocked/,
  )

  const diagPayload = {
    class: 'undetermined' as const,
    test: 'doc-examples platform-a',
    location: 'packages/docs/examples.test.ts:42',
    predecessorSha,
    elapsedMs: 67563,
    timeoutMs: 60000,
    cpuCount: 10,
    loadAvg: [23.76, 28.66, 36.1] as [number, number, number],
  }
  assert.equal(
    queue.report(v1.slot, checkDocs.fence, checkDocs.head, 'blocked', 19, '19/20 pass; timeout under load', {
      failure: diagPayload,
    }),
    'blocked',
  )
  // Exact replay is idempotent; mutating failure class fails closed.
  assert.equal(
    queue.report(v1.slot, checkDocs.fence, checkDocs.head, 'blocked', 19, '19/20 pass; timeout under load', {
      failure: diagPayload,
    }),
    'blocked',
  )
  assert.throws(
    () =>
      queue.report(v1.slot, checkDocs.fence, checkDocs.head, 'blocked', 19, '19/20 pass; timeout under load', {
        failure: { ...diagPayload, class: 'defect' },
      }),
    /Report changed/,
  )

  const beforeBisect = queue.status()
  assert.equal(beforeBisect.batches[0].blockDiagnostic?.failure.class, 'undetermined')
  assert.equal(beforeBisect.batches[0].blockDiagnostic?.parentSha, predecessorSha)
  assert.deepEqual(beforeBisect.batches[0].blockDiagnostic?.failure.loadAvg, [23.76, 28.66, 36.1])

  // Bisect isolates #1661 as blocked while preserving full blockDiagnostic.
  const isolated = queue.bisect(batchDocs.id)
  assert.equal(isolated.action, 'isolated')
  const afterBisect = queue.status()
  const blockedDocs = afterBisect.candidates.find((c) => c.number === 1661)!
  assert.equal(blockedDocs.state, 'blocked')
  assert.equal(blockedDocs.blockDiagnostic?.failure.class, 'undetermined')
  assert.equal(blockedDocs.blockDiagnostic?.failure.test, 'doc-examples platform-a')
  assert.equal(blockedDocs.blockDiagnostic?.failure.location, 'packages/docs/examples.test.ts:42')
  assert.equal(blockedDocs.blockDiagnostic?.failure.predecessorSha, predecessorSha)
  assert.equal(blockedDocs.blockDiagnostic?.failure.elapsedMs, 67563)
  assert.equal(blockedDocs.blockDiagnostic?.failure.timeoutMs, 60000)
  assert.equal(blockedDocs.blockDiagnostic?.failure.cpuCount, 10)
  assert.deepEqual(blockedDocs.blockDiagnostic?.failure.loadAvg, [23.76, 28.66, 36.1])

  // UI summary distinguishes undetermined/environment/upstream from defects and includes key evidence.
  const formatted = formatBlockDiagnostic(blockedDocs.blockDiagnostic)!
  assert.ok(formatted.includes('Undetermined failure (auto-rework paused)'))
  assert.ok(formatted.includes('67563/60000ms'))
  assert.ok(formatted.includes('load 23.76/28.66/36.10 (10 CPU)'))
  assert.ok(formatted.includes(`predecessor ${predecessorSha.slice(0, 7)}`))
  assert.equal(categorizeBlockReason('macos: timeout', ['macos'], 'environment'), 'environment_blocked:macos')
  assert.equal(categorizeBlockReason('macos: timeout', ['macos'], 'upstream'), 'upstream_blocked:macos')
  assert.equal(categorizeBlockReason('macos: timeout', ['macos'], 'undetermined'), 'undetermined_blocked:macos')

  // CRITICAL: autoRework MUST NOT withdraw or re-queue #1661 (non-defect block stays parked for diagnosis).
  assert.deepEqual(queue.requeueBlocked(2), [])
  assert.equal(queue.list().find((c) => c.id === candDocs)?.state, 'blocked')
  assert.equal(queue.reworkInfo(1661), null)

  // 3. Contrast: confirmed implementation defect ('defect') IS still eligible for bounded autoRework.
  const claimDefect = jobs.claim(rows, 1662, b1.slot, '99999999-9999-4999-8999-999999999921', rows[1].revision, rows[1].scope)
  const candDefect = queue.submit(claimDefect, defectSha, predecessorSha)
  const batchDefect = queue.stageBatch({
    candidateIds: [candDefect],
    parent: predecessorSha,
    head: defectSha,
    commits: { [candDefect]: defectSha },
    core: false,
  })
  const checkDefect = queue.take(v1.slot, '99999999-9999-4999-8999-999999999922', ['macos'])!
  queue.report(v1.slot, checkDefect.fence, checkDefect.head, 'blocked', 1, 'unit assertion failed', {
    failure: { class: 'defect', test: 'widget renders', location: 'src/widget.test.ts:18' },
  })
  queue.bisect(batchDefect.id)
  const requeued = queue.requeueBlocked(2)
  assert.equal(requeued.length, 1)
  assert.equal(requeued[0].number, 1662)
  assert.equal(requeued[0].attempt, 1)
  assert.equal(queue.list().find((c) => c.id === candDocs)?.state, 'blocked')

  // 4. Competing verifiers on the same batch: legacy worker (no failure) reports blocked FIRST,
  //    then second gate reports blocked with failure.class='environment' -> diagnostic is preserved
  //    and autoRework is STILL paused fail-closed!
  const compQueue = candidates(db, 'acme/failure-competing', { gates: ['review', 'macos'] })
  const compJobs = reservations(db, 'acme/failure-competing')
  const compSlots = fleetSlots(db, 'acme/failure-competing')
  const cb = compSlots.enroll({ name: 'cb-1', roles: ['build'] })
  const cv1 = compSlots.enroll({ name: 'cv-1', roles: ['review'] })
  const cv2 = compSlots.enroll({ name: 'cv-2', roles: ['macos'] })
  const compRows = [{ ...makeIssue(1663, 'docs/comp.md'), repo: 'acme/failure-competing' }]
  const compClaim = compJobs.claim(compRows, 1663, cb.slot, '99999999-9999-4999-8999-999999999931', compRows[0].revision, compRows[0].scope)
  const compCand = compQueue.submit(compClaim, '6'.repeat(40), predecessorSha)
  const compBatch = compQueue.stageBatch({
    candidateIds: [compCand],
    parent: predecessorSha,
    head: '6'.repeat(40),
    commits: { [compCand]: '6'.repeat(40) },
    core: false,
  })
  const cr1 = compQueue.take(cv1.slot, '99999999-9999-4999-8999-999999999932', ['review'])!
  const cr2 = compQueue.take(cv2.slot, '99999999-9999-4999-8999-999999999933', ['macos'])!
  // Gate 1 (legacy worker) reports blocked first without failure object.
  compQueue.report(cv1.slot, cr1.fence, cr1.head, 'blocked', 0, 'legacy blocked')
  // Gate 2 reports blocked second with structured environment failure.
  compQueue.report(cv2.slot, cr2.fence, cr2.head, 'blocked', 19, 'host overloaded', {
    failure: { class: 'environment', cpuCount: 10, loadAvg: [25, 28, 32] },
  })
  compQueue.bisect(compBatch.id)
  const compStatus = compQueue.status()
  assert.equal(compStatus.candidates[0].blockDiagnostic?.failure.class, 'environment')
  assert.equal(compStatus.candidates[0].blockDiagnostics?.length, 1)
  assert.deepEqual(compQueue.requeueBlocked(2), [])
  assert.equal(compQueue.list()[0].state, 'blocked')

  // 5. Multi-candidate batch blocked by non-defect diagnostic MUST pause in integrate() without
  //    auto-bisecting or parallel auto-retrying, while superseding downstream speculative batches.
  const { integrate } = await import('../landing.ts')
  const { batchPositionLabel } = await import('../src/fleetView.ts')
  const multiRepo = 'acme/failure-multi'
  const multiQueue = candidates(db, multiRepo, { gates: ['macos'] })
  const multiJobs = reservations(db, multiRepo)
  const multiSlots = fleetSlots(db, multiRepo)
  const mb = multiSlots.enroll({ name: 'mb-1', roles: ['build'] })
  const mv = multiSlots.enroll({ name: 'mv-1', roles: ['macos'] })
  const multiRows = [
    { ...makeIssue(1670, 'docs/a.md'), repo: multiRepo },
    { ...makeIssue(1671, 'docs/b.md'), repo: multiRepo },
    { ...makeIssue(1672, 'docs/c.md'), repo: multiRepo },
  ]
  const tipSha = '0'.repeat(40)
  const frontHead = '7'.repeat(40)
  const specHead = '8'.repeat(40)
  const cA = multiQueue.submit(multiJobs.claim(multiRows, 1670, mb.slot, '99999999-9999-4999-8999-999999999941', 'r1', multiRows[0].scope), 'a'.repeat(40), tipSha)
  const cB = multiQueue.submit(multiJobs.claim(multiRows, 1671, mb.slot, '99999999-9999-4999-8999-999999999942', 'r1', multiRows[1].scope), 'b'.repeat(40), tipSha)
  const cC = multiQueue.submit(multiJobs.claim(multiRows, 1672, mb.slot, '99999999-9999-4999-8999-999999999943', 'r1', multiRows[2].scope), 'c'.repeat(40), tipSha)
  const frontMulti = multiQueue.stageBatch({
    candidateIds: [cA, cB],
    parent: tipSha,
    head: frontHead,
    commits: { [cA]: 'a'.repeat(40), [cB]: frontHead },
    core: false,
  })
  const specDown = multiQueue.stageBatch({
    candidateIds: [cC],
    parent: frontHead,
    head: specHead,
    commits: { [cC]: specHead },
    core: false,
  })
  const multiCheck = multiQueue.take(mv.slot, '99999999-9999-4999-8999-999999999944', ['macos'])!
  multiQueue.report(mv.slot, multiCheck.fence, multiCheck.head, 'blocked', 19, 'overloaded', {
    failure: { class: 'environment', elapsedMs: 67563, timeoutMs: 60000, cpuCount: 10, loadAvg: [24, 29, 36] },
  })
  const prunedRefs: string[] = []
  let stagedCalls = 0
  await integrate(
    multiQueue,
    {
      tip: () => tipSha,
      anchorTip: () => {},
      anchorTipIfNewerAsync: async () => {},
      cleanupStaleTmpPacks: () => [],
      tipAsync: async () => tipSha,
      fetchCommit: () => {},
      ensureLocalCommit: () => {},
      ensureLocalCommitAsync: async () => {},
      hasAncestor: () => true,
      isAncestor: () => {},
      isAncestorAsync: async () => {},
      inspect: () => {},
      inspectAsync: async () => [],
      stack: () => {
        stagedCalls += 1
        return '9'.repeat(40)
      },
      stage: () => {
        stagedCalls += 1
      },
      prune: (h: string) => {
        prunedRefs.push(h)
        return true
      },
      listCheckRefs: () => [],
      listBranchNumbers: () => [],
      advance: () => {},
      assembleTrain: () => '9'.repeat(40),
      verifyMergeTreeMatches: () => true,
      anchorSpeculativeBase: (_tip: string, head: string) => head,
      pushNewBranch: () => {},
      deleteRemoteBranch: () => true,
      exclusive: async <T>(fn: () => Promise<T>) => fn(),
    },
    async () => {},
    { maxAutoRework: 2 },
  )
  // Front multi-candidate batch stayed paused in checking (NOT bisected, NOT re-staged, diagnostic preserved!),
  // while downstream speculative batch was superseded and pruned.
  assert.equal(stagedCalls, 0)
  assert.deepEqual(prunedRefs, [specHead])
  const multiAfter = multiQueue.status()
  assert.equal(multiAfter.pendingBisects, 0)
  assert.equal(multiAfter.batches.length, 1)
  assert.equal(multiAfter.batches[0].id, frontMulti.id)
  assert.equal(multiAfter.batches[0].blockDiagnostic?.failure.class, 'environment')
  assert.equal(multiQueue.batches().find((b) => b.id === specDown.id)?.state, 'superseded')
  assert.equal(batchPositionLabel(multiAfter.batches[0], tipSha, 0, multiAfter.batches), 'Paused · diagnosis')
})

test('fleet worker bakery_submit enforces build role, clears local issue journal, wakes coordinator, and reconciles as submitted_pr', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { randomUUID } = await import('node:crypto')
  const { fleetRequest, fleetSlots } = await import('../fleet.ts')
  const { executeWorkerTool, workerJournal } = await import('../worker.ts')
  const { candidates } = await import('../candidates.ts')
  const { reservations } = await import('../queue.ts')
  const { team } = await import('../team.ts')

  const dir = mkdtempSync(join(tmpdir(), 'bakery-worker-submit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/widget'
  const slots = fleetSlots(db, repo)
  const builder = slots.enroll({ name: 'macmini-1', roles: ['build', 'macos', 'review'], device: 'mac-mini', withToken: true })
  const verifier = slots.enroll({ name: 'win-verify-1', roles: ['windows'], device: 'win-box', withToken: true })
  const wakeFile = join(dir, 'wake')
  const cfg = { repo, remote: 'https://github.com/acme/widget.git', target: 'main', directory: dir }

  const baseSha = 'a'.repeat(40)
  const headSha = 'b'.repeat(40)
  const reqId = randomUUID()
  const jobs = reservations(db, repo)
  const members = team(db, repo)
  const rows = [
    {
      number: 1668,
      title: 'Repair main',
      revision: 'r1',
      url: 'https://github.com/acme/widget/issues/1668',
      group: 'Open' as const,
      stage: 'Todo',
      workflow: 'ready',
      labels: ['bakery:ready', 'bakery:repair'],
      owners: [],
      blockedBy: [],
      subIssues: 0,
      scope: { paths: ['src/repair.ts'], devices: [], dependsOn: [] },
    },
  ]
  const claim = jobs.claim(rows as never, 1668, builder.slot, reqId, 'r1', rows[0].scope, undefined, {
    repairBase: baseSha,
    delivery: 'pull_request',
  })

  // 1. Verifier-only slot cannot invoke builder action `submit`.
  await assert.rejects(
    fleetRequest(
      repo,
      { node: 'win-box', token: verifier.token },
      {
        slot: verifier.slot,
        action: 'submit',
        args: {
          number: 1668,
          pull: 1669,
          head: headSha,
          base: baseSha,
          fence: claim.fence,
          evidence: 'tested',
          stopped: true,
        },
      },
      { db, config: cfg, wakeFile, run: async () => ({}) },
    ),
    /Action outside assigned role/,
  )

  // 2. Builder slot executes bakery_submit via worker tool -> records handoff, releases claim, clears issue journal!
  const journal = workerJournal(builder.slot, 'http://127.0.0.1:4388/worker', { stateDir: dir })
  journal.save({
    version: 1,
    slot: builder.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    action: 'work',
    requestId: reqId,
    repo,
    state: 'active',
    kind: 'issue',
    number: 1668,
    expires: claim.expires,
    savedAt: Date.now(),
    updatedAt: Date.now(),
  })
  const submitOutcome = await executeWorkerTool({
    slot: builder.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    token: builder.token,
    repo,
    action: 'submit',
    args: {
      number: 1668,
      pull: 1669,
      head: headSha,
      base: baseSha,
      fence: claim.fence,
      author: 'acme',
      evidence: 'repro confirmed; unit tests pass',
      stopped: true,
    },
    journal,
    send: (async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      const res = await fleetRequest(
        repo,
        { node: 'mac-mini', token: builder.token },
        body,
        {
          db,
          config: cfg,
          wakeFile,
          run: async (action, args, slot) => {
            assert.equal(action, 'submit')
            assert.equal(slot, builder.slot)
            const saved = members.submit(
              slot!,
              args.number,
              args.fence,
              { number: args.pull, head: args.head, base: args.base, issues: [args.number], labels: ['bakery:repair'] },
              args.evidence,
              { author: args.author, repair: true, repairBase: baseSha, delivery: 'pull_request' },
            )
            return { ...saved, released: true, next: 'await_pr_review_and_ci' }
          },
        },
      )
      return new Response(JSON.stringify(res), { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(submitOutcome.isError, false)
  const parsed = JSON.parse(submitOutcome.text)
  assert.equal(parsed.released, true)
  assert.equal(parsed.number, 1669)
  assert.equal(jobs.list().length, 0)
  // Local issue journal was cleared cleanly on successful PR handoff.
  const jAfter = journal.read()
  assert.equal(jAfter.ok, true)
  assert.equal(jAfter.ok ? jAfter.entry : 'bad', null)

  // 3. Reconciling the requestId reports status='completed', outcome='submitted_pr', pull=1669!
  const rec = candidates(db, repo).inspectRequest(builder.slot, reqId)
  assert.equal(rec.status, 'completed')
  assert.equal(rec.kind, 'issue')
  assert.equal(rec.outcome, 'submitted_pr')
  assert.equal(rec.pull, 1669)
  assert.equal(rec.head, headSha)
  assert.equal(rec.base, baseSha)

  // 4. Lost-ack reconnect flow: if worker crashed after submit committed on coordinator (leaving stale active journal),
  //    calling bakery_work reconciles via reconcile_request -> returns next='already_reported', outcome='submitted_pr',
  //    forwards pull/head/base, and clears the stale journal without re-running work!
  journal.save({
    version: 1,
    slot: builder.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    action: 'work',
    requestId: reqId,
    repo,
    state: 'active',
    kind: 'issue',
    number: 1668,
    expires: claim.expires,
    savedAt: Date.now(),
    updatedAt: Date.now(),
  })
  const reconnectOutcome = await executeWorkerTool({
    slot: builder.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    token: builder.token,
    repo,
    action: 'work',
    args: { requestId: randomUUID() },
    journal,
    send: (async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      const res = await fleetRequest(
        repo,
        { node: 'mac-mini', token: builder.token },
        body,
        {
          db,
          config: cfg,
          wakeFile,
          run: async (action, args, slot) => {
            assert.equal(action, 'reconcile_request')
            return candidates(db, repo).inspectRequest(slot!, args.requestId)
          },
        },
      )
      return new Response(JSON.stringify(res), { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(reconnectOutcome.isError, false)
  const reconnectParsed = JSON.parse(reconnectOutcome.text)
  assert.equal(reconnectParsed.next, 'already_reported')
  assert.equal(reconnectParsed.outcome, 'submitted_pr')
  assert.equal(reconnectParsed.pull, 1669)
  assert.equal(reconnectParsed.head, headSha)
  assert.equal(reconnectParsed.base, baseSha)
  const jReconnectAfter = journal.read()
  assert.equal(jReconnectAfter.ok, true)
  assert.equal(jReconnectAfter.ok ? jReconnectAfter.entry : 'bad', null)

  // 5. HTTP 403 on standalone --slot returns actionable slot_unauthorized hint pointing to official --slot-pool without leaking tokens.
  const secretTok = 'super-secret-standalone-tok'
  const unauthOutcome = await executeWorkerTool({
    slot: builder.slot,
    endpoint: 'http://127.0.0.1:4388/worker',
    token: secretTok,
    repo,
    connectionMode: 'standalone',
    action: 'work',
    args: { requestId: randomUUID() },
    journal,
    send: (async () => new Response(JSON.stringify({ error: 'Slot unauthorized or revoked.' }), { status: 403 })) as typeof fetch,
  })
  assert.equal(unauthOutcome.isError, true)
  assert.ok(!unauthOutcome.text.includes(secretTok))
  const unauthParsed = JSON.parse(unauthOutcome.text)
  assert.equal(unauthParsed.code, 'slot_unauthorized')
  assert.equal(unauthParsed.connectionMode, 'standalone')
  assert.ok(unauthParsed.hint.includes('--slot-pool'))
})

test('sanitized lease progress heartbeats on renew and candidate_renew distinguish active long-step progress from lease expiry without raw logs or secrets', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { randomUUID } = await import('node:crypto')
  const {
    LEASE_HEARTBEAT_FRESH_MS,
    classifyLeaseLiveness,
    mergeLeaseProgress,
    progressReportSchema,
    reservations,
  } = await import('../queue.ts')
  const { candidates } = await import('../candidates.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { workerActions } = await import('../worker.ts')
  const { parallelWorkItems, formatLeaseProgress } = await import('../src/fleetView.ts')

  // 1. Strict schema rejects raw logs, whitespace, CLI flags, filesystem paths, credential prefixes, unknown keys (argv/token/stdout), and completedSteps > totalSteps.
  assert.throws(() => progressReportSchema.parse({ step: 'cargo test --all' }))
  assert.throws(() => progressReportSchema.parse({ step: '--token=secret' }))
  assert.throws(() => progressReportSchema.parse({ step: '/Users/dev/project' }))
  assert.throws(() => progressReportSchema.parse({ step: 'ghp_1234567890abcdef' }))
  assert.throws(() => progressReportSchema.parse({ step: 'github_pat_abcdef1234' }))
  assert.throws(() => progressReportSchema.parse({ step: 'sk-proj-secret1234' }))
  assert.throws(() => progressReportSchema.parse({ step: 'AKIAIOSFODNN7EXAMPLE' }))
  assert.throws(() => progressReportSchema.parse({ step: 'vitest', argv: ['node', 'vitest'] }))
  assert.throws(() => progressReportSchema.parse({ step: 'vitest', logs: 'raw stdout line' }))
  assert.throws(() => progressReportSchema.parse({ step: 'vitest', completedSteps: 10, totalSteps: 5 }))
  const validProg = workerActions.renew.parse({
    number: 1668,
    revision: 'r1',
    fence: randomUUID(),
    progress: {
      step: 'vitest',
      lastCompletedStep: 'rust_workspace',
      completedSteps: 1320,
      totalSteps: 1400,
      stepElapsedMs: 420_000,
      activeChildren: 1,
    },
  })
  assert.equal(validProg.progress?.step, 'vitest')

  // 2. Active reservation renew records authoritative heartbeatAt, preserves lastCompletedStep & stepStartedAt,
  //    and board separates active_progress / heartbeat_alive / awaiting_heartbeat / expired!
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/widget'
  const jobs = reservations(db, repo)
  const queue = candidates(db, repo)
  const rows = [
    {
      number: 1668,
      title: 'Repair starter',
      revision: 'r1',
      url: 'https://github.com/acme/widget/issues/1668',
      group: 'Open' as const,
      stage: 'Todo',
      workflow: 'ready',
      labels: ['bakery:ready'],
      owners: [],
      blockedBy: [],
      subIssues: 0,
      scope: { paths: ['src/a.ts'], devices: [], dependsOn: [] },
    },
    {
      number: 1669,
      title: 'Silent builder',
      revision: 'r1',
      url: 'https://github.com/acme/widget/issues/1669',
      group: 'Open' as const,
      stage: 'Todo',
      workflow: 'ready',
      labels: ['bakery:ready'],
      owners: [],
      blockedBy: [],
      subIssues: 0,
      scope: { paths: ['src/b.ts'], devices: [], dependsOn: [] },
    },
    {
      number: 1670,
      title: 'Expired builder',
      revision: 'r1',
      url: 'https://github.com/acme/widget/issues/1670',
      group: 'Open' as const,
      stage: 'Todo',
      workflow: 'ready',
      labels: ['bakery:ready'],
      owners: [],
      blockedBy: [],
      subIssues: 0,
      scope: { paths: ['src/c.ts'], devices: [], dependsOn: [] },
    },
  ]

  const builder1 = 'macmini-1@11111111-1111-4111-8111-111111111111'
  const builder2 = 'macmini-2@22222222-2222-4222-8222-222222222222'
  const builder3 = 'macmini-3@33333333-3333-4333-8333-333333333333'
  const verifier1 = 'air-1@44444444-4444-4444-8444-444444444444'

  const c1 = jobs.claim(rows as never, 1668, builder1, randomUUID(), 'r1', rows[0].scope)
  const r1 = jobs.finish(1668, c1.fence, false, rows as never, new Map(), {
    step: 'signal_engine_rust',
    completedSteps: 1300,
    activeChildren: 2,
  }) as typeof c1
  assert.equal(r1.progress?.step, 'signal_engine_rust')
  const r1Next = jobs.finish(1668, r1.fence, false, rows as never, new Map(), {
    step: 'vitest_suite',
    lastCompletedStep: 'signal_engine_rust',
    completedSteps: 1320,
    stepElapsedMs: 420_000,
    activeChildren: 1,
  }) as typeof c1
  assert.equal(r1Next.progress?.step, 'vitest_suite')
  assert.equal(r1Next.progress?.lastCompletedStep, 'signal_engine_rust')

  // Builder 2 renewed without progress -> heartbeat_alive (and never fabricates progressAt);
  // Builder 3 expired after reporting a step -> leaseExpired: true!
  const c2 = jobs.claim(rows as never, 1669, builder2, randomUUID(), 'r1', rows[1].scope)
  const r2 = jobs.finish(1669, c2.fence, false, rows as never) as typeof c2
  assert.equal(r2.progress?.progressAt, undefined)
  // Heartbeat-only renew after structured progress drops volatile activeChildren/stepElapsedMs and ages into heartbeat_alive.
  const t0 = 1_700_000_000_000
  const structuredProg = mergeLeaseProgress(
    undefined,
    { step: 'vitest', lastCompletedStep: 'cargo_test', completedSteps: 12, activeChildren: 2, stepElapsedMs: 60_000 },
    t0,
  )
  const keepaliveLater = mergeLeaseProgress(structuredProg, undefined, t0 + LEASE_HEARTBEAT_FRESH_MS + 60_000)
  assert.equal(keepaliveLater.activeChildren, undefined)
  assert.equal(keepaliveLater.stepElapsedMs, undefined)
  assert.equal(keepaliveLater.step, 'vitest')
  assert.equal(keepaliveLater.lastCompletedStep, 'cargo_test')
  assert.equal(keepaliveLater.progressAt, t0)
  assert.equal(
    classifyLeaseLiveness({ expires: t0 + LEASE_HEARTBEAT_FRESH_MS + 600_000, progress: keepaliveLater }, t0 + LEASE_HEARTBEAT_FRESH_MS + 60_000),
    'heartbeat_alive',
  )

  const c3 = jobs.claim(rows as never, 1670, builder3, randomUUID(), 'r1', rows[2].scope)
  const r3 = jobs.finish(1670, c3.fence, false, rows as never, new Map(), {
    step: 'android_build',
    lastCompletedStep: 'lint',
  }) as typeof c3
  const expiredClaim = { ...r3, expires: Date.now() - 60_000 }
  assert.equal(classifyLeaseLiveness(expiredClaim), 'expired')
  assert.equal(
    classifyLeaseLiveness({
      expires: Date.now() + 600_000,
      progress: { heartbeatAt: Date.now() - LEASE_HEARTBEAT_FRESH_MS - 1000, progressAt: Date.now() - 600_000 },
    }),
    'awaiting_heartbeat',
  )

  // Candidate check renew with progress metadata flows through candidates.status() into dashboard activeVerifications!
  const baseSha = 'a'.repeat(40)
  const headSha = 'b'.repeat(40)
  const candId = queue.submit(r1Next, headSha, baseSha)
  queue.stageBatch({ parent: baseSha, head: headSha, candidateIds: [candId], commits: { [candId]: headSha }, core: false })
  const chk = queue.take(verifier1, randomUUID(), ['macos'])!
  const chkRenewed = queue.renew(verifier1, chk.fence, chk.head, {
    step: 'signal_engine_vitest',
    lastCompletedStep: 'cargo_test',
    completedSteps: 1325,
    activeChildren: 1,
  })
  assert.equal(chkRenewed.progress.step, 'signal_engine_vitest')
  assert.equal(chkRenewed.progress.lastCompletedStep, 'cargo_test')
  // Competing slot cannot renew another worker's check even with valid progress (using live rotated fence).
  assert.throws(
    () => queue.renew(builder2, chkRenewed.fence, chk.head, { step: 'vitest' }),
    /Wrong worker/,
  )
  const directStatus = { ...queue.status(), metrics: queue.metrics([]), slots: [] }

  const board = dashboard(
    repo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: baseSha, state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [],
    } as never,
    rows as never,
    [r1Next, r2, expiredClaim],
    4,
    [],
    null,
    [],
    directStatus as never,
  )
  const active1668 = board.recovery.work.activeReservations.find((x) => x.number === 1668)!
  assert.equal(active1668.liveness, 'active_progress')
  assert.equal(active1668.progress?.step, 'vitest_suite')
  assert.equal(active1668.progress?.lastCompletedStep, 'signal_engine_rust')
  assert.ok(active1668.expiresInMs > 0)
  const active1669 = board.recovery.work.activeReservations.find((x) => x.number === 1669)!
  assert.equal(active1669.liveness, 'heartbeat_alive')
  const expired1670 = board.recovery.work.expiredOrStopRequired.find((x) => x.ref === '#1670')!
  assert.equal(expired1670.leaseExpired, true)
  assert.equal(expired1670.lastStep, 'android_build')
  assert.equal(expired1670.lastCompletedStep, 'lint')
  const activeVerify = board.recovery.work.activeVerifications.find((v) => v.kind === 'candidate_check')!
  assert.equal(activeVerify.liveness, 'active_progress')
  assert.equal(activeVerify.progress?.step, 'signal_engine_vitest')
  assert.equal(activeVerify.progress?.lastCompletedStep, 'cargo_test')

  // UI helper formats active progress cleanly and separates expired leases (including when UI clock advances past verify expires).
  const formatted = formatLeaseProgress(active1668.progress, Date.now())
  assert.ok(formatted.includes('step vitest_suite'))
  assert.ok(formatted.includes('done signal_engine_rust'))
  assert.ok(formatted.includes('1320 done'))
  assert.ok(formatted.includes('1 child'))
  const uiItems = parallelWorkItems(board)
  const buildCard = uiItems.find((i) => i.refLabel === '#1668' && i.kind === 'build')!
  assert.ok(buildCard.detail.includes('step vitest_suite'))
  assert.equal(buildCard.needsStop, false)
  const verifyCardNow = uiItems.find((i) => i.kind === 'verify')!
  assert.equal(verifyCardNow.needsStop, false)
  assert.ok(verifyCardNow.detail.includes('step signal_engine_vitest'))
  const futureUiItems = parallelWorkItems(board, chkRenewed.expires + 5_000)
  const verifyCardExpired = futureUiItems.find((i) => i.kind === 'verify')!
  assert.equal(verifyCardExpired.needsStop, true)
  assert.ok(verifyCardExpired.detail.includes('Lease expired'))
  assert.ok(verifyCardExpired.detail.includes('last: signal_engine_vitest'))
  const expiredCard = uiItems.find((i) => i.refLabel === '#1670' && i.kind === 'build')!
  assert.equal(expiredCard.needsStop, true)
  assert.ok(expiredCard.detail.includes('Lease expired'))
  assert.ok(expiredCard.detail.includes('last: android_build'))

  // Progress never relaxes fail-closed expiry or superseded/blocked batch rejection.
  db.prepare("UPDATE reservations SET payload = json_set(payload, '$.expires', ?) WHERE repo = ? AND number = ? AND released = 0").run(
    Date.now() - 10_000,
    repo,
    1669,
  )
  assert.throws(() => jobs.finish(1669, r2.fence, false, rows as never, new Map(), { step: 'still_running' }))
  const otherVerifier = 'linux-1@55555555-5555-4555-8555-555555555555'
  const linuxChk = queue.take(otherVerifier, randomUUID(), ['linux'])!
  queue.report(otherVerifier, linuxChk.fence, linuxChk.head, 'blocked', 1, 'linux check failed')
  assert.throws(
    () => queue.renew(verifier1, chkRenewed.fence, chk.head, { step: 'still_running' }),
    /Batch changed or blocked/,
  )
})

test('reservation conflicted stays fail-closed while distinguishing actual_conflict, board_truncated, and stale_mcp_session with resync guidance', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { randomUUID } = await import('node:crypto')
  const { reservations } = await import('../queue.ts')
  const { candidates } = await import('../candidates.ts')
  const { team } = await import('../team.ts')
  const { buildTeamView, dashboard } = await import('../coordinator.ts')
  const { groupSlotsByMachine, parallelWorkItems } = await import('../src/fleetView.ts')

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const repo = 'acme/widget'
  const jobs = reservations(db, repo)
  const queue = candidates(db, repo)
  const rosterStub = team(db, repo).summary([])
  const baseRow = {
    number: 1668,
    title: 'Repair starter',
    revision: 'r1',
    url: 'https://github.com/acme/widget/issues/1668',
    group: 'Open' as const,
    stage: 'Todo',
    workflow: 'ready',
    labels: ['bakery:ready'],
    owners: [],
    blockedBy: [],
    subIssues: 0,
    scope: { paths: ['src/a.ts'], devices: [], dependsOn: [] },
  }
  const slotId = 'macmini-1@11111111-1111-4111-8111-111111111111'
  const claim = jobs.claim([baseRow] as never, 1668, slotId, randomUUID(), 'r1', baseRow.scope)
  const baseSha = 'a'.repeat(40)
  const freshRuntime = { version: '0.1.4', protocolVersion: 3, buildId: 'fresh123', installedBuildId: 'fresh123', staleSession: false }
  const staleRuntime = { version: '0.1.4', protocolVersion: 3, buildId: 'old00000', installedBuildId: 'fresh123', staleSession: true }
  const directStub = {
    ...queue.status(),
    metrics: queue.metrics([]),
    slots: [{ slot: slotId, roles: ['build', 'review'], auth: 'token', revoked: false, active: [{ kind: 'reservation', ref: '#1668' }] }],
  } as never

  // 1. Complete, fresh board with matching revision -> conflicted: false, no conflictReason.
  const cleanBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: baseSha, state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] } as never,
    [baseRow] as never,
    [claim],
    4,
    [],
    null,
    [],
    null,
    { runtime: freshRuntime },
  )
  assert.equal(cleanBoard.reservations[0].conflicted, false)
  assert.equal(cleanBoard.reservations[0].conflictReason, undefined)
  assert.equal(cleanBoard.recovery.work.expiredOrStopRequired.length, 0)

  // 2. Truncated board keeps conflicted: true (fail-closed) but marks conflictReason='board_truncated' with full-board resync guidance
  //    and does not falsely push an unexpired worker into expiredOrStopRequired.
  const truncBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: baseSha, state: 'passed', count: 1, problems: [] }, truncated: true, pulls: [] } as never,
    [baseRow] as never,
    [claim],
    4,
    [],
    rosterStub,
    [],
    directStub,
    { runtime: freshRuntime },
  )
  assert.equal(truncBoard.reservations[0].conflicted, true)
  assert.equal(truncBoard.reservations[0].conflictReason, 'board_truncated')
  assert.equal(truncBoard.reservations[0].conflictDetail, 'delivery_truncated')
  assert.ok(truncBoard.reservations[0].reconcileGuidance?.includes('bakery_next'))
  assert.equal(truncBoard.recovery.work.expiredOrStopRequired.length, 0)
  assert.equal(truncBoard.recovery.work.activeReservations[0].conflictReason, 'board_truncated')
  const truncCard = parallelWorkItems(truncBoard).find((i) => i.refLabel === '#1668')!
  assert.equal(truncCard.needsStop, false)
  assert.ok(truncCard.detail.includes('resync full board'))
  const truncSlot = groupSlotsByMachine(truncBoard).groups[0].slots[0]
  assert.equal(truncSlot.needsStop, false)
  assert.equal(truncSlot.activity, 'Resync board · Building #1668')
  assert.throws(
    () => buildTeamView(truncBoard, 1),
    /Board snapshot is truncated\/incomplete.*bakery_next/,
  )

  // 3. Stale MCP session with a rawConflict keeps conflicted: true (fail-closed) but classifies conflictReason='stale_mcp_session'
  //    with reconnect + full-board resync guidance rather than ordering a premature worker stop.
  const changedRow = { ...baseRow, revision: 'r2' }
  const staleBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: baseSha, state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] } as never,
    [changedRow] as never,
    [claim],
    4,
    [],
    rosterStub,
    [],
    directStub,
    { runtime: staleRuntime },
  )
  assert.equal(staleBoard.reservations[0].conflicted, true)
  assert.equal(staleBoard.reservations[0].conflictReason, 'stale_mcp_session')
  assert.equal(staleBoard.reservations[0].conflictDetail, 'revision_changed')
  assert.ok(staleBoard.reservations[0].reconcileGuidance?.includes('reconnect'))
  assert.equal(staleBoard.recovery.work.expiredOrStopRequired.length, 0)
  assert.equal(staleBoard.recovery.work.activeReservations[0].conflictReason, 'stale_mcp_session')
  const staleCard = parallelWorkItems(staleBoard).find((i) => i.refLabel === '#1668')!
  assert.equal(staleCard.needsStop, false)
  assert.ok(staleCard.detail.includes('Stale MCP session'))
  const staleSlot = groupSlotsByMachine(staleBoard).groups[0].slots[0]
  assert.equal(staleSlot.needsStop, false)
  assert.equal(staleSlot.activity, 'Resync board · Building #1668')
  const staleTeamView = buildTeamView(staleBoard, 7)
  assert.equal(staleTeamView.stale, false)
  assert.equal(staleTeamView.truncated, false)
  assert.ok(staleTeamView.resyncGuidance?.includes('bakery_next'))
  assert.equal(staleTeamView.reservations[0].conflictReason, 'stale_mcp_session')

  // 4. Fresh, non-truncated board with real revision conflict -> conflictReason='actual_conflict' and routes to expiredOrStopRequired.
  const actualConflictBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: baseSha, state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] } as never,
    [changedRow] as never,
    [claim],
    4,
    [],
    rosterStub,
    [],
    directStub,
    { runtime: freshRuntime },
  )
  assert.equal(actualConflictBoard.reservations[0].conflicted, true)
  assert.equal(actualConflictBoard.reservations[0].conflictReason, 'actual_conflict')
  assert.equal(actualConflictBoard.reservations[0].conflictDetail, 'revision_changed')
  assert.equal(actualConflictBoard.recovery.work.expiredOrStopRequired.length, 1)
  assert.equal(actualConflictBoard.recovery.work.expiredOrStopRequired[0].reason, 'reconcile_changed_target')
  assert.equal(actualConflictBoard.recovery.work.expiredOrStopRequired[0].conflictReason, 'actual_conflict')
  const actualCard = parallelWorkItems(actualConflictBoard).find((i) => i.refLabel === '#1668')!
  assert.equal(actualCard.needsStop, true)
  assert.ok(actualCard.detail.includes('Reservation conflicted'))
  const actualSlot = groupSlotsByMachine(actualConflictBoard).groups[0].slots[0]
  assert.equal(actualSlot.needsStop, true)
  assert.equal(actualSlot.activity, 'Confirm stop · Building #1668')

  // 5. Expired lease ALWAYS takes precedence and requires confirmed stop even on a truncated or stale board,
  //    and reconcileGuidance never tells callers to delay stopping ("before stopping").
  const expiredClaim = { ...claim, expires: Date.now() - 10_000 }
  const expiredTruncBoard = dashboard(
    repo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: baseSha, state: 'passed', count: 1, problems: [] }, truncated: true, pulls: [] } as never,
    [baseRow] as never,
    [expiredClaim],
    4,
    [],
    rosterStub,
    [],
    directStub,
    { runtime: staleRuntime },
  )
  assert.equal(expiredTruncBoard.recovery.work.expiredOrStopRequired.length, 1)
  assert.equal(expiredTruncBoard.recovery.work.expiredOrStopRequired[0].leaseExpired, true)
  assert.equal(expiredTruncBoard.recovery.work.expiredOrStopRequired[0].reason, 'confirm_stop')
  assert.ok(expiredTruncBoard.reservations[0].reconcileGuidance?.includes('confirm the worker stopped'))
  assert.ok(!expiredTruncBoard.reservations[0].reconcileGuidance?.includes('before stopping'))
  assert.ok(
    expiredTruncBoard.recovery.work.expiredOrStopRequired[0].reconcileGuidance?.includes('confirm the worker stopped'),
  )
  assert.ok(
    !expiredTruncBoard.recovery.work.expiredOrStopRequired[0].reconcileGuidance?.includes('before stopping'),
  )
  const expiredCard = parallelWorkItems(expiredTruncBoard).find((i) => i.refLabel === '#1668')!
  assert.equal(expiredCard.needsStop, true)
  assert.ok(expiredCard.detail.includes('Lease expired'))
  const expiredSlot = groupSlotsByMachine(expiredTruncBoard).groups[0].slots[0]
  assert.equal(expiredSlot.needsStop, true)
  assert.equal(expiredSlot.activity, 'Confirm stop · Building #1668')
})

test('FIFO host permit queue prevents latecomer overtaking across bounded retries, recovers on crash/abort/expiry/cancel, and surfaces shared physical-host contention across distinct logical host names', async (t) => {
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const {
    acquirePermit,
    cancelPermitWait,
    listHostPermits,
    permitStatus,
    releasePermit,
    releaseWaitersForPid,
    tryAcquirePermit,
  } = await import('../hostSemaphore.ts')
  const { summarizeHostContention } = await import('../telemetry.ts')

  const baseDir = mkdtempSync(join(tmpdir(), 'bakery-fifo-permit-'))
  t.after(() => rmSync(baseDir, { recursive: true, force: true }))
  const permitDir = join(baseDir, 'permits')

  // 0. Read-only listHostPermits on a non-existent directory returns [] without creating it.
  assert.deepEqual(listHostPermits({ dir: permitDir }), [])
  assert.equal(existsSync(permitDir), false, 'listHostPermits must stay strictly read-only')

  let clock = 1_700_000_000_000
  const now = () => clock
  const alive = new Set<number>([1001, 1002, 1003, 1004])
  const isAlive = (pid: number) => alive.has(pid)

  // 1. Reproduce production starvation: macmini-1 (pid 1001) holds heavy (max=1),
  //    boat-linux-1 (pid 1002) starts waiting first and loops across bounded waitSeconds timeouts.
  const h1 = tryAcquirePermit({ resource: 'heavy', owner: 'macmini-1', max: 1, dir: permitDir, pid: 1001, isAlive, now })
  assert.equal(h1.acquired, true)

  // Non-blocking waitSeconds=0 probe NEVER leaves a stale waiter file behind.
  const probe0 = await acquirePermit({
    resource: 'heavy',
    owner: 'probe-1',
    max: 1,
    waitSeconds: 0,
    dir: permitDir,
    pid: 1004,
    isAlive,
    now,
  })
  assert.equal(probe0.acquired, false)
  assert.equal(permitStatus({ resource: 'heavy', max: 1, dir: permitDir, isAlive, now }).queuedWaiters, 0)

  // boat-linux-1 waits via bounded waitSeconds=1 -> times out keeping its FIFO ticket & original enqueuedAt.
  const boatEnqueuedAt = clock
  const boatLoop1 = await acquirePermit({
    resource: 'heavy',
    owner: 'boat-linux-1',
    max: 1,
    waitSeconds: 1,
    pollMs: 25,
    waiterTtlMs: 15_000,
    dir: permitDir,
    pid: 1002,
    isAlive,
    now,
  })
  assert.equal(boatLoop1.acquired, false)
  assert.equal('timedOut' in boatLoop1 && boatLoop1.timedOut, true)
  const originalWaiterId = 'waiterId' in boatLoop1 ? boatLoop1.waiterId : undefined
  assert.ok(originalWaiterId, 'timed-out bounded wait returns stable waiterId')
  assert.equal('queuePosition' in boatLoop1 ? boatLoop1.queuePosition : undefined, 1)

  // Advance logical clock by 10s (within 15s waiterTtlMs) -> boat-linux-1 re-enters bounded wait and keeps exact enqueuedAt!
  clock += 10_000
  const boatLoop2 = await acquirePermit({
    resource: 'heavy',
    owner: 'boat-linux-1',
    max: 1,
    waitSeconds: 1,
    pollMs: 25,
    waiterTtlMs: 15_000,
    dir: permitDir,
    pid: 1002,
    isAlive,
    now,
  })
  assert.equal(boatLoop2.acquired, false)
  assert.equal('waiterId' in boatLoop2 ? boatLoop2.waiterId : undefined, originalWaiterId, 'FIFO waiterId preserved across bounded retries')
  assert.equal('enqueuedAt' in boatLoop2 ? boatLoop2.enqueuedAt : undefined, boatEnqueuedAt, 'original enqueuedAt preserved across bounded retries')
  assert.equal('waitMs' in boatLoop2 ? boatLoop2.waitMs : undefined, 10_000)

  // 2. Real physical-host contention visibility across macmini-1 (holder) and boat-linux-1 (waiter)!
  const livePermits = listHostPermits({ dir: permitDir, isAlive, now })
  assert.equal(livePermits.length, 1)
  assert.equal(livePermits[0].resource, 'heavy')
  assert.equal(livePermits[0].queuedWaiters, 1)
  assert.equal(livePermits[0].oldestWaitMs, 10_000)
  assert.equal(livePermits[0].waiters[0].owner, 'boat-linux-1')
  assert.equal(livePermits[0].waiters[0].position, 1)

  const contention = summarizeHostContention(
    [
      { slot: 'macmini-1@u1', active: { reservations: 1, candidateChecks: 0, slices: 0, inspections: 0 } },
      { slot: 'boat-linux-1@u2', active: { reservations: 0, candidateChecks: 1, slices: 0, inspections: 0 } },
      { slot: 'win-sgkang-1@u3', active: { reservations: 0, candidateChecks: 1, slices: 0, inspections: 0 } },
    ],
    [{ owner: 'macmini-1@u1', scope: { paths: ['src/app.ts'] } }],
    [{ id: 'b1', head: 'a'.repeat(40), agent: 'boat-linux-1@u2', gate: 'linux', outcome: 'active' }],
    [{ id: 'b1', head: 'a'.repeat(40), candidateIds: ['c1'] }],
    [{ id: 'c1', claim: { scope: { paths: ['src/app.ts'] } } }],
    undefined,
    livePermits,
  )
  const macRow = contention.find((c) => c.host === 'macmini')!
  const boatRow = contention.find((c) => c.host === 'boat-linux')!
  const winRow = contention.find((c) => c.host === 'win-sgkang')!
  assert.equal(macRow.contended, true, 'holder logical host macmini MUST show contended=true when physical permit has FIFO waiter')
  assert.equal(boatRow.contended, true, 'waiter logical host boat-linux MUST show contended=true when waiting on physical permit')
  assert.equal(winRow.contended, false, 'unrelated remote host win-sgkang stays contended=false')
  assert.deepEqual(macRow.permitContention?.[0].sharedWithHosts, ['boat-linux'])
  assert.deepEqual(boatRow.permitContention?.[0].sharedWithHosts, ['macmini'])
  assert.equal(boatRow.permitContention?.[0].oldestWaitMs, 10_000)
  assert.ok(macRow.warning?.includes('permit "heavy"') && macRow.warning?.includes('boat-linux'))
  assert.ok(boatRow.warning?.includes('permit "heavy"') && boatRow.warning?.includes('macmini'))

  // 3. Anti-line-jumping: macmini-1 releases heavy -> latecomer macmini-2 tries BEFORE boat-linux-1 polls -> REJECTED!
  //    Then boat-linux-1 acquires FIRST; only after boat-linux-1 releases can macmini-2 acquire!
  clock += 5_000
  releasePermit({ resource: 'heavy', permitId: h1.permitId, dir: permitDir, pid: 1001, isAlive, now })

  const lateJump = tryAcquirePermit({ resource: 'heavy', owner: 'macmini-2', max: 1, dir: permitDir, pid: 1003, isAlive, now })
  assert.equal(lateJump.acquired, false, 'latecomer macmini-2 MUST NOT overtake earlier live waiter boat-linux-1')
  assert.equal('queuedAhead' in lateJump ? lateJump.queuedAhead : undefined, 1)

  const boatAcquired = tryAcquirePermit({
    resource: 'heavy',
    owner: 'boat-linux-1',
    max: 1,
    dir: permitDir,
    pid: 1002,
    waiterId: originalWaiterId,
    isAlive,
    now,
  })
  assert.equal(boatAcquired.acquired, true, 'earlier FIFO waiter boat-linux-1 acquires first')
  assert.equal('totalWaitMs' in boatAcquired ? boatAcquired.totalWaitMs : undefined, 15_000)
  assert.equal(permitStatus({ resource: 'heavy', max: 1, dir: permitDir, isAlive, now }).queuedWaiters, 0, 'waiter file removed upon acquire')

  // After boat-linux-1 releases, macmini-2 now acquires cleanly.
  releasePermit({ resource: 'heavy', permitId: boatAcquired.permitId, dir: permitDir, pid: 1002, isAlive, now })
  const mac2Acquired = tryAcquirePermit({ resource: 'heavy', owner: 'macmini-2', max: 1, dir: permitDir, pid: 1003, isAlive, now })
  assert.equal(mac2Acquired.acquired, true, 'macmini-2 acquires once FIFO predecessor completes')

  // 4. Crash / Abort / Expiry / Cancel safety (ZERO deadlock):
  // 4a. Dead waiter PID is reclaimed immediately so next waiter acquires without stalling.
  const deadWait = await acquirePermit({
    resource: 'heavy',
    owner: 'crashed-worker',
    max: 1,
    waitSeconds: 1,
    pollMs: 25,
    waiterTtlMs: 15_000,
    dir: permitDir,
    pid: 1004,
    isAlive,
    now,
  })
  assert.equal(deadWait.acquired, false)
  assert.equal(permitStatus({ resource: 'heavy', max: 1, dir: permitDir, isAlive, now }).queuedWaiters, 1)
  alive.delete(1004)
  releasePermit({ resource: 'heavy', permitId: mac2Acquired.permitId, dir: permitDir, pid: 1003, isAlive, now })
  const afterDeadWaiter = tryAcquirePermit({ resource: 'heavy', owner: 'boat-linux-1', max: 1, dir: permitDir, pid: 1002, isAlive, now })
  assert.equal(afterDeadWaiter.acquired, true, 'dead waiter PID reclaimed immediately without deadlocking queue')

  // 4b. AbortSignal removes waiter file immediately on cancellation.
  alive.add(1004)
  const ac = new AbortController()
  const abortingWait = acquirePermit({
    resource: 'heavy',
    owner: 'abort-worker',
    max: 1,
    waitSeconds: 5,
    pollMs: 25,
    waiterTtlMs: 15_000,
    dir: permitDir,
    pid: 1004,
    isAlive,
    now,
    signal: ac.signal,
  })
  setTimeout(() => ac.abort(), 50)
  const abortedRes = await abortingWait
  assert.equal(abortedRes.acquired, false)
  assert.equal('aborted' in abortedRes && abortedRes.aborted, true)
  assert.equal(permitStatus({ resource: 'heavy', max: 1, dir: permitDir, isAlive, now }).queuedWaiters, 0, 'aborted waiter cleaned up immediately')

  // 4c. Abandoned timed-out waiter expires after waiterTtlMs and is automatically reclaimed by next waiter.
  const abandoned = await acquirePermit({
    resource: 'heavy',
    owner: 'abandoned-worker',
    max: 1,
    waitSeconds: 1,
    pollMs: 25,
    waiterTtlMs: 500,
    dir: permitDir,
    pid: 1004,
    isAlive,
    now,
  })
  assert.equal(abandoned.acquired, false)
  releasePermit({ resource: 'heavy', permitId: afterDeadWaiter.permitId, dir: permitDir, pid: 1002, isAlive, now })
  // Before expiry: macmini-2 cannot jump ahead.
  assert.equal(
    tryAcquirePermit({ resource: 'heavy', owner: 'macmini-2', max: 1, dir: permitDir, pid: 1003, isAlive, now }).acquired,
    false,
  )
  // After waiterTtlMs elapses without renewal: expired waiter reclaimed cleanly!
  clock += 501
  const afterExpiredWaiter = tryAcquirePermit({ resource: 'heavy', owner: 'macmini-2', max: 1, dir: permitDir, pid: 1003, isAlive, now })
  assert.equal(afterExpiredWaiter.acquired, true, 'expired abandoned waiter reclaimed automatically')

  // 4d. Explicit cancelPermitWait and releaseWaitersForPid clean up waiters without touching other PIDs.
  const wA = await acquirePermit({
    resource: 'heavy',
    owner: 'boat-linux-1',
    max: 1,
    waitSeconds: 1,
    pollMs: 25,
    waiterTtlMs: 15_000,
    dir: permitDir,
    pid: 1002,
    isAlive,
    now,
  })
  const wB = await acquirePermit({
    resource: 'heavy',
    owner: 'macmini-1',
    max: 1,
    waitSeconds: 1,
    pollMs: 25,
    waiterTtlMs: 15_000,
    dir: permitDir,
    pid: 1001,
    isAlive,
    now,
  })
  assert.equal(wA.acquired, false)
  assert.equal(wB.acquired, false)
  assert.equal(permitStatus({ resource: 'heavy', max: 1, dir: permitDir, isAlive, now }).queuedWaiters, 2)
  assert.equal(cancelPermitWait({ resource: 'heavy', owner: 'boat-linux-1', pid: 1002, dir: permitDir, isAlive, now }).cancelled, true)
  assert.equal(permitStatus({ resource: 'heavy', max: 1, dir: permitDir, isAlive, now }).queuedWaiters, 1)
  assert.equal(releaseWaitersForPid(1001, { dir: permitDir }), 1)
  assert.equal(permitStatus({ resource: 'heavy', max: 1, dir: permitDir, isAlive, now }).queuedWaiters, 0)
  releasePermit({ resource: 'heavy', permitId: afterExpiredWaiter.permitId, dir: permitDir, pid: 1003, isAlive, now })

  // 5. Multi-slot max=2 fairness: 1 free slot reserved for head waiter W1; 2 free slots allow W2 without starving W1.
  const m1 = tryAcquirePermit({ resource: 'heavy2', owner: 'macmini-1', max: 2, dir: permitDir, pid: 1001, isAlive, now })
  const m2 = tryAcquirePermit({ resource: 'heavy2', owner: 'macmini-2', max: 2, dir: permitDir, pid: 1003, isAlive, now })
  assert.equal(m1.acquired, true)
  assert.equal(m2.acquired, true)
  const w1Multi = await acquirePermit({
    resource: 'heavy2',
    owner: 'boat-linux-1',
    max: 2,
    waitSeconds: 1,
    pollMs: 25,
    waiterTtlMs: 15_000,
    dir: permitDir,
    pid: 1002,
    isAlive,
    now,
  })
  assert.equal(w1Multi.acquired, false)
  // Only 1 slot freed (1/2 active, 1 free) -> newcomer pid 1004 MUST NOT steal W1's reserved slot!
  releasePermit({ resource: 'heavy2', permitId: m1.permitId, dir: permitDir, pid: 1001, isAlive, now })
  assert.equal(
    tryAcquirePermit({ resource: 'heavy2', owner: 'newcomer-1', max: 2, dir: permitDir, pid: 1004, isAlive, now }).acquired,
    false,
    'max=2 with 1 free slot reserves it for head waiter W1',
  )
  // 2nd slot also freed (0/2 active, 2 free, 1 waiter ahead) -> newcomer can take the spare 2nd slot while 1 stays free for W1!
  releasePermit({ resource: 'heavy2', permitId: m2.permitId, dir: permitDir, pid: 1003, isAlive, now })
  const spare = tryAcquirePermit({ resource: 'heavy2', owner: 'newcomer-1', max: 2, dir: permitDir, pid: 1004, isAlive, now })
  assert.equal(spare.acquired, true, 'max=2 with 2 free slots and 1 waiter lets newcomer use the spare slot')
  const w1Take = tryAcquirePermit({ resource: 'heavy2', owner: 'boat-linux-1', max: 2, dir: permitDir, pid: 1002, isAlive, now })
  assert.equal(w1Take.acquired, true, 'head waiter W1 still gets its reserved slot')
  releasePermit({ resource: 'heavy2', permitId: spare.permitId, dir: permitDir, pid: 1004, isAlive, now })
  releasePermit({ resource: 'heavy2', permitId: w1Take.permitId, dir: permitDir, pid: 1002, isAlive, now })

  // 6. Blocker regression checks:
  // 6a. Default waiterTtlMs (60s) survives a 30s LLM renewal gap between bounded retries without losing FIFO position.
  const h6 = tryAcquirePermit({ resource: 'heavy6', owner: 'macmini-1', max: 1, dir: permitDir, pid: 1001, isAlive, now })
  assert.equal(h6.acquired, true)
  const start6 = clock
  const loop6a = await acquirePermit({
    resource: 'heavy6',
    owner: 'boat-linux-1',
    max: 1,
    waitSeconds: 1,
    pollMs: 25,
    dir: permitDir,
    pid: 1002,
    isAlive,
    now,
  })
  assert.equal(loop6a.acquired, false)
  const w6Id = 'waiterId' in loop6a ? loop6a.waiterId : undefined
  assert.ok(w6Id)
  clock += 30_000
  const loop6b = await acquirePermit({
    resource: 'heavy6',
    owner: 'boat-linux-1',
    max: 1,
    waitSeconds: 1,
    pollMs: 25,
    dir: permitDir,
    pid: 1002,
    isAlive,
    now,
  })
  assert.equal(loop6b.acquired, false)
  assert.equal('waiterId' in loop6b ? loop6b.waiterId : undefined, w6Id, 'default 60s waiter TTL survives 30s LLM renewal gap')
  assert.equal('enqueuedAt' in loop6b ? loop6b.enqueuedAt : undefined, start6)
  cancelPermitWait({ resource: 'heavy6', waiterId: w6Id, pid: 1002, dir: permitDir, isAlive, now })
  releasePermit({ resource: 'heavy6', permitId: h6.permitId, dir: permitDir, pid: 1001, isAlive, now })

  // 6b. In-flight unreadable .waiter file blocks latecomers until CORRUPT_GRACE_MS elapses, then reclaims cleanly.
  const { createHash } = await import('node:crypto')
  const { writeFileSync } = await import('node:fs')
  const hashInflight = createHash('sha256').update('inflight-res', 'utf8').digest('hex').slice(0, 24)
  const corruptWaiterPath = join(permitDir, `${hashInflight}-partial.waiter`)
  writeFileSync(corruptWaiterPath, '{')
  const blockedByInflight = tryAcquirePermit({
    resource: 'inflight-res',
    owner: 'late-1',
    max: 1,
    dir: permitDir,
    pid: 1003,
    isAlive,
    now: () => Date.now(),
  })
  assert.equal(blockedByInflight.acquired, false, 'unreadable in-flight waiter file conservatively blocks latecomer')
  const afterCorruptGrace = tryAcquirePermit({
    resource: 'inflight-res',
    owner: 'late-1',
    max: 1,
    dir: permitDir,
    pid: 1003,
    isAlive,
    now: () => Date.now() + 10_000,
  })
  assert.equal(afterCorruptGrace.acquired, true, 'corrupt waiter file reclaimed after CORRUPT_GRACE_MS')
  releasePermit({ resource: 'inflight-res', permitId: afterCorruptGrace.permitId, dir: permitDir, pid: 1003, isAlive, now: () => Date.now() + 10_000 })

  // 6c. Malformed .permit file does not crash listHostPermits() or hide other live resources.
  const validLive = tryAcquirePermit({ resource: 'healthy-res', owner: 'macmini-1', max: 1, dir: permitDir, pid: 1001, isAlive, now })
  assert.equal(validLive.acquired, true)
  writeFileSync(
    join(permitDir, 'deadbeef-0.permit'),
    JSON.stringify({
      resource: '../escape',
      slotIndex: 0,
      max: 999,
      permitId: 'bad-id',
      owner: 'bad',
      pid: 1001,
      acquiredAt: clock,
      heartbeatAt: clock,
      expiresAt: clock + 60_000,
    }),
  )
  const listedPermits = listHostPermits({ dir: permitDir, isAlive, now })
  assert.ok(listedPermits.some((p) => p.resource === 'healthy-res'), 'malformed permit file never drops valid resources')
  releasePermit({ resource: 'healthy-res', permitId: validLive.permitId, dir: permitDir, pid: 1001, isAlive, now })

  // 6d. Real CLI `bakery permit acquire` with omitted --owner preserves stable `cli-<pid>` across retries (no self-deadlock)
  //     and supports `--waiter-id` + `bakery permit cancel` parity.
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const cliPath = fileURLToPath(new URL('../cli/main.ts', import.meta.url))
  const cliPermitDir = join(baseDir, 'cli-permits')
  const cliHolder = tryAcquirePermit({
    resource: 'cli-heavy',
    owner: 'holder-1',
    max: 1,
    dir: cliPermitDir,
    pid: process.pid,
  })
  assert.equal(cliHolder.acquired, true)
  const runCliPermit = (cliArgs: string[]) => {
    try {
      const out = execFileSync(process.execPath, [cliPath, 'permit', ...cliArgs, '--dir', cliPermitDir], {
        encoding: 'utf8',
      })
      return { status: 0, json: JSON.parse(out) }
    } catch (err) {
      const e = err as { status?: number; stdout?: string }
      return { status: e.status ?? 1, json: JSON.parse(String(e.stdout ?? '{}')) }
    }
  }
  const rCli1 = runCliPermit(['acquire', 'cli-heavy', '--wait-seconds', '1', '--pid', String(process.pid)])
  assert.equal(rCli1.status, 2)
  assert.ok(rCli1.json.waiterId)
  assert.equal(rCli1.json.queuedWaiters, 1)
  const rCli2 = runCliPermit([
    'acquire',
    'cli-heavy',
    '--wait-seconds',
    '1',
    '--pid',
    String(process.pid),
    '--waiter-id',
    String(rCli1.json.waiterId),
  ])
  assert.equal(rCli2.status, 2)
  assert.equal(rCli2.json.waiterId, rCli1.json.waiterId, 'omitted --owner defaults to cli-<ownerPid> and reuses exact FIFO waiter')
  assert.equal(rCli2.json.queuedWaiters, 1, 'no duplicate ghost waiter on retry')

  const rCancel = runCliPermit(['cancel', 'cli-heavy', '--pid', String(process.pid)])
  assert.equal(rCancel.status, 0)
  assert.equal(rCancel.json.cancelled, true)
  assert.equal(permitStatus({ resource: 'cli-heavy', dir: cliPermitDir }).queuedWaiters, 0)
  releasePermit({ resource: 'cli-heavy', permitId: cliHolder.permitId, dir: cliPermitDir, pid: process.pid })
})
