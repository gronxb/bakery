import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { parseCoordinatorUrl, readWorkerToken } from '../worker.ts'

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
