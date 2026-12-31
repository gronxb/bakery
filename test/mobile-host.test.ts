import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fleetSlots, host } from '../fleet.ts'
import type { FleetConfig } from '../landing.ts'
import { mobileViewers, startMobileViewerHost } from '../mobileHost.ts'
import {
  buildPairingUrl,
  firstReachableHostUrl,
  normalizeHostUrl,
  parsePairingUrl,
  VIEWER_HEADER,
  VIEWER_HEADER_VALUE,
} from '../src/hostPairing.ts'
import {
  clearHostCache,
  disconnectHostSession,
  hostRequest,
  HostUnauthorizedError,
  pairWithHost,
  readHostSession,
  type BakeryStorageBridge,
} from '../src/mobile.ts'
import { encodeQr, qrSvgPath, qrTerminal } from '../src/qr.ts'

const repo = 'org/repo'

function mockMobileStorage(): BakeryStorageBridge & {
  cache: Map<string, string>
  getHostRaw: () => string
} {
  const cache = new Map<string, string>()
  let hostRaw = ''
  return {
    cache,
    getHostRaw: () => hostRaw,
    open: async () => {},
    auth: async () => '{}',
    issueStatus: async () => '{}',
    github: async () => '{}',
    read: async (key) => cache.get(key) ?? '',
    write: async (key, value) => {
      cache.set(key, value)
    },
    clearPrefix: async (prefix) => {
      for (const key of [...cache.keys()]) {
        if (key.startsWith(prefix)) cache.delete(key)
      }
    },
    hostSessionRead: async () => hostRaw,
    hostSessionWrite: async (value) => {
      hostRaw = value
    },
  }
}

function makeConfig(): FleetConfig {
  return {
    repo,
    directory: '/tmp/unused.git',
    remote: '/tmp/remote.git',
    target: 'main',
  }
}

test('QR encoder produces valid ISO matrices, SVG paths, and terminal half-blocks across payload sizes', () => {
  const small = encodeQr('bakery://pair?u=http%3A%2F%2F127.0.0.1%3A4389&c=bkp_1234567890abcdef123456')
  assert.ok(small.version >= 1 && small.version <= 12)
  assert.equal(small.size, 17 + small.version * 4)
  assert.equal(small.modules.length, small.size)
  assert.equal(small.modules[0].length, small.size)
  // Top-left finder pattern center (3,3) is dark, separator (7,0..7) is light, dark module (size-8, 8) is dark.
  assert.equal(small.modules[3][3], true)
  assert.equal(small.modules[0][0], true)
  assert.equal(small.modules[1][1], false)
  assert.equal(small.modules[7][0], false)
  assert.equal(small.modules[small.size - 8][8], true)

  const longUrl =
    'bakery://pair?u=https%3A%2F%2Fmac-mini.tail12345.ts.net&u=http%3A%2F%2F100.64.10.2%3A4389&u=http%3A%2F%2F192.168.1.42%3A4389&u=http%3A%2F%2F127.0.0.1%3A4389&c=bkp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345&r=gronxb%2Fbake-native&h=Mac-mini'
  const svg = qrSvgPath(longUrl, 3)
  assert.match(svg.viewBox, /^0 0 \d+ \d+$/)
  assert.ok(svg.path.startsWith('M') && svg.path.includes('Z'))

  const term = qrTerminal(longUrl)
  assert.ok(term.includes('█') && (term.includes('▀') || term.includes('▄')))

  assert.throws(() => encodeQr('x'.repeat(400)), /maximum supported length/)
})

test('pairing URL validation accepts HTTPS, loopback, Tailscale, and LAN while rejecting public plaintext HTTP', () => {
  assert.equal(normalizeHostUrl('https://coordinator.example/'), 'https://coordinator.example')
  assert.equal(normalizeHostUrl('http://127.0.0.1:4389'), 'http://127.0.0.1:4389')
  assert.equal(normalizeHostUrl('http://100.64.1.9:4388'), 'http://100.64.1.9:4388')
  assert.equal(normalizeHostUrl('http://192.168.1.15:4389'), 'http://192.168.1.15:4389')
  assert.equal(normalizeHostUrl('http://10.0.0.5:4389'), 'http://10.0.0.5:4389')
  assert.equal(normalizeHostUrl('http://172.16.4.2:4389'), 'http://172.16.4.2:4389')

  for (const bad of [
    'http://example.com:4389',
    'http://8.8.8.8:4389',
    'http://100.63.255.255:4389',
    'http://100.128.0.1:4389',
    'https://user:pass@coordinator.example',
    'https://coordinator.example/worker',
    'https://coordinator.example?x=1',
    'ftp://127.0.0.1:4389',
  ]) {
    assert.throws(() => normalizeHostUrl(bad), 'Expected rejection for ' + bad)
  }

  const built = buildPairingUrl({
    code: 'bkp_abcdefghijklmnopqrstuvwxyz',
    urls: ['http://100.64.1.9:4389', 'http://192.168.1.15:4389', 'http://100.64.1.9:4389'],
    repo: 'gronxb/bake-native',
    hostName: 'Mac Studio',
  })
  const parsed = parsePairingUrl(built)
  assert.deepEqual(parsed.urls, ['http://100.64.1.9:4389', 'http://192.168.1.15:4389'])
  assert.equal(parsed.code, 'bkp_abcdefghijklmnopqrstuvwxyz')
  assert.equal(parsed.repo, 'gronxb/bake-native')
  assert.equal(parsed.hostName, 'Mac Studio')

  assert.throws(() => parsePairingUrl('https://github.com/gronxb/bakery'), /not a Bakery host pairing QR/)
  assert.throws(() => parsePairingUrl('bakery://pair?u=http%3A%2F%2Fexample.com&c=bkp_1234567890abcdef'), /no allowed host/)
})

test('concurrent host reachability prefers encrypted/trusted transports over faster plaintext LAN and falls back when needed', async () => {
  // Even when LAN responds instantly, Tailscale/HTTPS wins if reachable.
  const secureWinner = await firstReachableHostUrl(
    ['http://192.168.1.42:4389', 'http://100.64.10.5:4389', 'https://host.example'],
    async (url) => {
      if (url.includes('192.168.1.42')) return
      if (url.includes('100.64.10.5')) {
        await new Promise((r) => setTimeout(r, 30))
        return
      }
      throw Error('dns failed')
    },
  )
  assert.equal(secureWinner, 'http://100.64.10.5:4389')

  // When all preferred transports fail, LAN fallback succeeds cleanly.
  const lanWinner = await firstReachableHostUrl(
    ['https://dead.example', 'http://100.64.99.99:4389', 'http://192.168.1.42:4389'],
    async (url) => {
      if (url.includes('192.168.1.42')) return
      throw Error('unreachable')
    },
  )
  assert.equal(lanWinner, 'http://192.168.1.42:4389')

  // Dead preferred address does not block a reachable preferred loopback address.
  const started = Date.now()
  const loopbackWinner = await firstReachableHostUrl(
    ['http://100.64.99.99:4389', 'http://127.0.0.1:4389'],
    async (url) => {
      if (url.includes('100.64.99.99')) {
        await new Promise((_, reject) => setTimeout(() => reject(Error('timeout')), 1500))
      }
    },
  )
  assert.equal(loopbackWinner, 'http://127.0.0.1:4389')
  assert.ok(Date.now() - started < 500)
})

test('end-to-end mobile host pairing, replay/expiry protection, competing devices, revocation, and offline cache', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  let nextCalls = 0
  let searchCalls = 0
  const started = await startMobileViewerHost({
    db,
    port: 0,
    hostName: 'Studio-Mac',
    lanIps: [],
    tailscaleIp: null,
    ops: {
      accountStatus: async () => ({ id: '42', login: 'gronxb' }),
      next: async ({ repo: r, mode }) => {
        nextCalls++
        return {
          stale: false,
          repo: r,
          branch: 'main',
          authority: 'local-coordinator-only',
          synced: Date.now(),
          main: { sha: 'a'.repeat(40), state: 'SUCCESS' },
          progress: { active: 2, ready: 3, held: 1 },
          pulls: [],
          approvals: [],
          ready: [],
          held: [],
          direct: null,
          mode: mode || 'live',
        }
      },
      execute: async (action, args) => {
        if (action === 'repos') return { data: [repo, 'org/other'], synced: Date.now() }
        if (action === 'search') {
          searchCalls++
          return {
            data: [{ number: 12, title: 'Live task', repo: args.repo, url: 'https://github.com/org/repo/issues/12', stage: 'In Progress', group: 'Active', owners: [], labels: [], children: 0, revision: '2026-12-30T00:00:00Z' }],
            synced: Date.now(),
          }
        }
        return { data: { number: args.number, title: 'Live task', body: 'Hello host', items: [], comments: [] }, synced: Date.now() }
      },
      liveOverlay: () => ({ 12: { stage: 'In Progress', worker: 'mac-1' } }),
    },
  })
  t.after(() => started.close())

  const viewers = mobileViewers(db)

  // 1. Expired pairing ticket is rejected.
  const expired = viewers.createPairing({
    urls: started.urls,
    repo,
    hostName: 'Studio-Mac',
    now: Date.now() - 10 * 60 * 1000,
    ttlMs: 60_000,
  })
  await assert.rejects(pairWithHost(expired.pairingUrl, { db: mockMobileStorage() }), /expired/)

  // 2. Two phones pair independently; replaying phone1's one-time QR fails closed.
  const phone1Db = mockMobileStorage()
  const phone2Db = mockMobileStorage()
  phone1Db.cache.set('unrelated:key', 'preserve-me')

  const ticket1 = viewers.createPairing({ urls: started.urls, repo, hostName: 'Studio-Mac' })
  assert.equal(viewers.isPairingActive(ticket1.code), true)
  const session1 = await pairWithHost(ticket1.pairingUrl, { deviceName: 'iPhone 17 Pro', db: phone1Db })
  // Once redeemed, the one-time QR is immediately inactive so host UI stops displaying it.
  assert.equal(viewers.isPairingActive(ticket1.code), false)
  assert.equal(viewers.isPairingActive(expired.code), false)
  assert.equal(session1.hostName, 'Studio-Mac')
  assert.equal(session1.repo, repo)
  assert.equal(session1.account?.login, 'gronxb')
  assert.equal((await readHostSession(phone1Db))?.sessionId, session1.sessionId)

  // Replay of ticket1 must fail closed.
  await assert.rejects(pairWithHost(ticket1.pairingUrl, { deviceName: 'Attacker', db: mockMobileStorage() }), /already used/)

  const ticket2 = viewers.createPairing({ urls: started.urls, hostName: 'Studio-Mac' })
  const session2 = await pairWithHost(ticket2.pairingUrl, { deviceName: 'iPad', db: phone2Db })
  assert.notEqual(session2.sessionId, session1.sessionId)
  assert.equal(viewers.listSessions().filter((s) => !s.revoked).length, 2)

  // 3. Phone 1 reads live Agent Queue, Search (with liveOverlay), Detail, and saves Queue last-view.
  const boardLive = await hostRequest(session1, 'next?repo=' + encodeURIComponent(repo), undefined, { db: phone1Db })
  assert.equal(boardLive.editable, false)
  assert.equal(boardLive.board.repo, repo)
  assert.equal(boardLive.board.authority, 'local-coordinator-only')

  const boardCache = await hostRequest(session1, 'next?repo=' + encodeURIComponent(repo) + '&mode=cache', undefined, { db: phone1Db })
  assert.equal(boardCache.cached, true)
  assert.equal(nextCalls, 2)

  const searchLive = await hostRequest(session1, 'search?tree=1&mode=refresh&repo=' + encodeURIComponent(repo), undefined, { db: phone1Db })
  assert.equal(searchLive.data.length, 1)
  assert.deepEqual(searchLive.liveOverlay, { 12: { stage: 'In Progress', worker: 'mac-1' } })

  // Local cache read succeeds with 0 network calls.
  const searchBefore = searchCalls
  const searchCached = await hostRequest(session1, 'search?tree=1&mode=cache&repo=' + encodeURIComponent(repo), undefined, { db: phone1Db })
  assert.equal(searchCalls, searchBefore)
  assert.equal(searchCached.data[0].number, 12)

  // Last-view on paired mobile preserves Queue!
  await hostRequest(session1, 'last-view', { repo, group: 'Queue', queueTab: 'Fleet' }, { db: phone1Db })
  const restored = await hostRequest(session1, 'last-view', undefined, { db: phone1Db })
  assert.deepEqual(restored.view, { repo, group: 'Queue', queueTab: 'Fleet' })

  // Read-only boundary: mutations rejected on mobile client.
  await assert.rejects(
    hostRequest(session1, 'update', { repo, number: 12, patch: { title: 'Nope' } }, { db: phone1Db }),
    /read-only/,
  )

  // 4. Offline fallback when host is unreachable: cached board and issues stay readable.
  const offlineSession = { ...session1, url: 'http://127.0.0.1:1', urls: ['http://127.0.0.1:1'] }
  const offlineBoard = await hostRequest(
    offlineSession,
    'next?repo=' + encodeURIComponent(repo) + '&mode=cache',
    undefined,
    { db: phone1Db },
  )
  assert.equal(offlineBoard.offline, true)
  assert.equal(offlineBoard.board.cached, true)
  assert.equal(offlineBoard.board.repo, repo)

  // 5. Candidate URL failover when primary URL fails and secondary URL is live.
  let updatedSessionUrl = ''
  const failoverSession = { ...session1, url: 'http://127.0.0.1:1', urls: ['http://127.0.0.1:1', started.urls[0]] }
  const recovered = await hostRequest(
    failoverSession,
    'repos?mode=refresh',
    undefined,
    {
      db: phone1Db,
      onSessionUpdate: (next) => {
        updatedSessionUrl = next.url
      },
    },
  )
  assert.deepEqual(recovered.data, [repo])
  assert.equal(updatedSessionUrl, started.urls[0])

  // 6. Revoking Phone 1 immediately blocks Phone 1 with HostUnauthorizedError while Phone 2 stays live.
  viewers.revokeSession(session1.sessionId)
  await assert.rejects(
    hostRequest(session1, 'next?repo=' + encodeURIComponent(repo), undefined, { db: phone1Db }),
    (err: unknown) => err instanceof HostUnauthorizedError && err.status === 401,
  )
  const phone2Repos = await hostRequest(session2, 'repos?mode=refresh', undefined, { db: phone2Db })
  assert.deepEqual(phone2Repos.data, [repo, 'org/other'])

  // 7. Replacing or disconnecting clears only the old session's host:<sessionId>: cache keys.
  phone1Db.cache.set(`host:${session2.sessionId}:repos`, '{"data":[]}')
  await clearHostCache(session1, phone1Db)
  assert.equal([...phone1Db.cache.keys()].some((k) => k.startsWith('host:' + session1.sessionId + ':')), false)
  assert.equal(phone1Db.cache.get(`host:${session2.sessionId}:repos`), '{"data":[]}')
  await disconnectHostSession(session1, phone1Db)
  assert.equal(phone1Db.getHostRaw(), '')
  assert.equal(phone1Db.cache.get('unrelated:key'), 'preserve-me')
})

test('bakery host enforces strict separation between worker slots, mobile viewer tokens, origins, and repo scope', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const enrolled = fleetSlots(db, repo).enroll({ name: 'win-1', roles: ['build', 'windows'] })
  const started = await host(repo, {
    port: 0,
    bind: 'loopback',
    db,
    config: makeConfig(),
    run: async () => ({ next: 'idle' }),
    viewerOps: {
      accountStatus: async () => ({ id: '9', login: 'lead' }),
      next: async ({ repo: r }) => ({ stale: false, repo: r, branch: 'main', authority: 'local-coordinator-only', main: { sha: 'b'.repeat(40), state: 'SUCCESS' }, progress: { active: 0, ready: 0, held: 0 }, pulls: [], approvals: [], ready: [], held: [], direct: null }),
    },
  })
  t.after(() => started.close())

  const baseUrl = started.viewerUrls[0]
  const ticket = mobileViewers(db).createPairing({ urls: [baseUrl], repo })
  const session = await pairWithHost(ticket.pairingUrl, { db: mockMobileStorage() })

  // Viewer token CANNOT call /worker!
  const workerAttempt = await fetch(baseUrl + '/worker', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + session.token,
    },
    body: JSON.stringify({ slot: enrolled.slot, action: 'work', args: {} }),
  })
  assert.equal(workerAttempt.status, 403)

  // Worker slot token CANNOT call /viewer/*!
  const viewerAttempt = await fetch(baseUrl + '/viewer/next?repo=' + encodeURIComponent(repo), {
    method: 'GET',
    headers: {
      Authorization: 'Bearer ' + enrolled.token,
      [VIEWER_HEADER]: VIEWER_HEADER_VALUE,
    },
  })
  assert.equal(viewerAttempt.status, 401)

  // Cross-repo access on a repo-scoped coordinator host is rejected (403) and does NOT trigger HostUnauthorizedError (401).
  const crossRepo = await fetch(baseUrl + '/viewer/next?repo=other%2Fsecret', {
    method: 'GET',
    headers: {
      Authorization: 'Bearer ' + session.token,
      [VIEWER_HEADER]: VIEWER_HEADER_VALUE,
    },
  })
  assert.equal(crossRepo.status, 403)
  await assert.rejects(
    hostRequest(session, 'next?repo=other%2Fsecret', undefined, { db: mockMobileStorage() }),
    (err: unknown) => err instanceof Error && !(err instanceof HostUnauthorizedError) && /outside paired host scope/.test(err.message),
  )

  // Browser Origin header is rejected (anti-CSRF / DNS rebinding).
  const csrf = await fetch(baseUrl + '/viewer/session', {
    method: 'GET',
    headers: {
      Origin: 'https://evil.example',
      Authorization: 'Bearer ' + session.token,
      [VIEWER_HEADER]: VIEWER_HEADER_VALUE,
    },
  })
  assert.equal(csrf.status, 403)

  // Missing X-Bakery-Viewer header is rejected.
  const noHeader = await fetch(baseUrl + '/viewer/session', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + session.token },
  })
  assert.equal(noHeader.status, 403)

  // Legitimate viewer request for the scoped repo succeeds.
  const ok = await fetch(baseUrl + '/viewer/next?repo=' + encodeURIComponent(repo), {
    method: 'GET',
    headers: {
      Authorization: 'Bearer ' + session.token,
      [VIEWER_HEADER]: VIEWER_HEADER_VALUE,
    },
  })
  assert.equal(ok.status, 200)
  const payload = await ok.json()
  assert.equal(payload.editable, false)
  assert.equal(payload.board.repo, repo)
})
