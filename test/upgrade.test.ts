import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { atomicUpgrade, hasPublishingBatch, inspectWorkerConnections, waitForPublishDrain } from '../macos/upgrade.ts'
import { atomicWorkerUpgrade } from '../windows/upgrade.ts'

test('waitForPublishDrain detects active publishing batches and fails closed until publication clears', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-drain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'coordination.sqlite')
  assert.equal(hasPublishingBatch(dbPath), false)

  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE candidate_batches(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id))')
  db.prepare('INSERT INTO candidate_batches VALUES(?,?,?)').run(
    'org/repo',
    'b1',
    JSON.stringify({ id: 'b1', state: 'publishing' }),
  )
  db.close()

  assert.equal(hasPublishingBatch(dbPath), true)
  await assert.rejects(
    waitForPublishDrain({ dbPath, timeoutMs: 40, pollMs: 10 }),
    /active main publication is still in progress/,
  )

  // Clear publishing state while polling -> drain completes cleanly.
  setTimeout(() => {
    const w = new DatabaseSync(dbPath)
    w.prepare('UPDATE candidate_batches SET payload=? WHERE id=?').run(
      JSON.stringify({ id: 'b1', state: 'landed' }),
      'b1',
    )
    w.close()
  }, 25)
  await waitForPublishDrain({ dbPath, timeoutMs: 500, pollMs: 10 })
  assert.equal(hasPublishingBatch(dbPath), false)
})

test('atomicUpgrade swaps cleanly on healthy check and automatically rolls back when post-swap healthcheck fails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-upgrade-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const appPath = join(dir, 'Bakery App.app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'version.txt'), 'v1')

  // 1. Failing post-swap healthcheck triggers full automatic rollback to v1.
  const events: string[] = []
  const rolled = await atomicUpgrade({
    appPath,
    openGui: false,
    drainPublishing: async () => {
      events.push('drain')
    },
    stage: async () => {
      const staged = join(dir, 'staged-v2.app')
      mkdirSync(staged)
      writeFileSync(join(staged, 'version.txt'), 'v2-broken')
      events.push('stage')
      return staged
    },
    isGuiRunning: async () => true,
    stopGui: async () => {
      events.push('stopGui:' + readFileSync(join(appPath, 'version.txt'), 'utf8'))
    },
    restartDaemons: async () => {
      events.push('restart:' + readFileSync(join(appPath, 'version.txt'), 'utf8'))
    },
    startGui: async () => {
      events.push('startGui:' + readFileSync(join(appPath, 'version.txt'), 'utf8'))
    },
    verifyHealth: async () => {
      const ver = readFileSync(join(appPath, 'version.txt'), 'utf8')
      events.push('verify:' + ver)
      if (ver === 'v2-broken') throw Error('Healthcheck failed: port 4387 did not answer')
    },
  })

  assert.equal(rolled.status, 'rolled_back')
  assert.equal(rolled.rollbackHealthy, true)
  assert.match(rolled.reason, /port 4387/)
  assert.equal(readFileSync(join(appPath, 'version.txt'), 'utf8'), 'v1')
  assert.deepEqual(events, [
    'stage',
    'drain',
    'stopGui:v1',
    'restart:v2-broken',
    'startGui:v2-broken',
    'verify:v2-broken',
    'stopGui:v2-broken',
    'restart:v1',
    'startGui:v1',
    'verify:v1',
  ])

  // 2. Healthy v3 upgrade commits cleanly and deletes backup.
  const ok = await atomicUpgrade({
    appPath,
    openGui: true,
    drainPublishing: async () => {},
    stage: async () => {
      const staged = join(dir, 'staged-v3.app')
      mkdirSync(staged)
      writeFileSync(join(staged, 'version.txt'), 'v3-good')
      return staged
    },
    isGuiRunning: async () => false,
    stopGui: async () => {},
    restartDaemons: async () => {},
    startGui: async () => {},
    verifyHealth: async ({ guiExpected }) => {
      assert.equal(guiExpected, true)
      assert.equal(readFileSync(join(appPath, 'version.txt'), 'utf8'), 'v3-good')
    },
  })
  assert.deepEqual(ok, { status: 'upgraded', appPath, guiReopened: true })
  assert.equal(readFileSync(join(appPath, 'version.txt'), 'utf8'), 'v3-good')
  assert.equal(existsSync(join(dir, 'staged-v3.app')), false)
})

test('atomicUpgrade leaves live app untouched if staging fails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-upgrade-stagefail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const appPath = join(dir, 'Bakery App.app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'version.txt'), 'v1')

  let restarted = false
  await assert.rejects(
    atomicUpgrade({
      appPath,
      openGui: false,
      drainPublishing: async () => {},
      stage: async () => {
        throw Error('codesign failed')
      },
      isGuiRunning: async () => true,
      stopGui: async () => {
        assert.fail('must not stop live GUI before staging succeeds')
      },
      restartDaemons: async () => {
        restarted = true
      },
      startGui: async () => {},
      verifyHealth: async () => {},
    }),
    /codesign failed/,
  )
  assert.equal(restarted, false)
  assert.equal(readFileSync(join(appPath, 'version.txt'), 'utf8'), 'v1')

  // If drainPublishing times out after staging, staged bundle is removed and live app/GUI stay untouched.
  const stagedPath = join(dir, 'staged-after-drain-fail.app')
  await assert.rejects(
    atomicUpgrade({
      appPath,
      openGui: false,
      stage: async () => {
        mkdirSync(stagedPath)
        writeFileSync(join(stagedPath, 'version.txt'), 'v2')
        return stagedPath
      },
      drainPublishing: async () => {
        throw Error('Active publication still in progress')
      },
      isGuiRunning: async () => true,
      stopGui: async () => {
        assert.fail('must not stop live GUI when drain fails')
      },
      restartDaemons: async () => {
        assert.fail('must not restart daemons when drain fails')
      },
      startGui: async () => {},
      verifyHealth: async () => {},
    }),
    /Active publication still in progress/,
  )
  assert.equal(existsSync(stagedPath), false)
  assert.equal(readFileSync(join(appPath, 'version.txt'), 'utf8'), 'v1')
})

test('atomicWorkerUpgrade refuses dirty checkouts, fast-forwards cleanly, and auto-rolls back on Windows healthcheck failure', async () => {
  // 1. Dirty worker checkout is refused before touching git state.
  await assert.rejects(
    atomicWorkerUpgrade({
      directory: 'C:\\src\\bakery',
      checkClean: async () => false,
      currentSha: async () => 'aaa',
      fetchAndFastForward: async () => assert.fail('must not fetch on dirty checkout'),
      installDeps: async () => {},
      verifyHealth: async () => {},
      resetToSha: async () => {},
    }),
    /dirty worker checkout/,
  )

  // 2. Healthcheck failure rolls back to prior SHA and reinstalls prior lockfile deps.
  let head = 'sha-v1'
  const log: string[] = []
  const rolled = await atomicWorkerUpgrade({
    directory: 'C:\\src\\bakery',
    checkClean: async () => true,
    currentSha: async () => head,
    fetchAndFastForward: async () => {
      head = 'sha-v2-bad'
      log.push('ff:' + head)
      return { newSha: head, lockfileChanged: true }
    },
    installDeps: async () => {
      log.push('install:' + head)
    },
    verifyHealth: async () => {
      log.push('verify:' + head)
      if (head === 'sha-v2-bad') throw Error('CLI smoke failed')
    },
    resetToSha: async (sha) => {
      head = sha
      log.push('reset:' + sha)
    },
  })
  assert.deepEqual(rolled, {
    status: 'rolled_back',
    previousSha: 'sha-v1',
    reason: 'CLI smoke failed',
    rollbackHealthy: true,
  })
  assert.equal(head, 'sha-v1')
  assert.deepEqual(log, ['ff:sha-v2-bad', 'install:sha-v2-bad', 'verify:sha-v2-bad', 'reset:sha-v1', 'install:sha-v1', 'verify:sha-v1'])

  // 3. Clean fast-forward upgrade succeeds.
  const upgraded = await atomicWorkerUpgrade({
    directory: 'C:\\src\\bakery',
    checkClean: async () => true,
    currentSha: async () => head,
    fetchAndFastForward: async () => {
      head = 'sha-v3-good'
      return { newSha: head, lockfileChanged: false }
    },
    installDeps: async () => assert.fail('must not reinstall when lockfile unchanged'),
    verifyHealth: async () => {},
    resetToSha: async () => assert.fail('must not reset on healthy upgrade'),
  })
  assert.deepEqual(upgraded, {
    status: 'upgraded',
    previousSha: 'sha-v1',
    sha: 'sha-v3-good',
    reinstalledDeps: false,
  })
})

test('inspectWorkerConnections pre-detects stale/revoked standalone slots, maps official pools without leaking tokens, and flags outdated workers', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-worker-audit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'coordination.sqlite')
  const poolsDir = join(dir, 'pools')
  mkdirSync(poolsDir, { recursive: true })
  const appPath = join(dir, 'Bakery App.app')

  const activeUuid = '11111111-1111-4111-8111-111111111111'
  const revokedUuid = '22222222-2222-4222-8222-222222222222'
  const activeSlot = `macmini-1@${activeUuid}`
  const revokedSlot = `macmini-1@${revokedUuid}`
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE fleet_slots(repo TEXT NOT NULL, slot TEXT NOT NULL, payload TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repo, slot))')
  db.prepare('INSERT INTO fleet_slots VALUES(?,?,?,?)').run('acme/widget', activeSlot, '{}', 0)
  db.prepare('INSERT INTO fleet_slots VALUES(?,?,?,?)').run('acme/widget', revokedSlot, '{}', 1)
  db.close()

  const secretToken = 'secret-pool-token-must-never-leak'
  const spacedPoolsDir = join(dir, 'Application Support', 'Bakery Preview', 'fleet', 'pools')
  mkdirSync(spacedPoolsDir, { recursive: true })
  const poolPath = join(spacedPoolsDir, 'macmini-pool.json')
  writeFileSync(poolPath, JSON.stringify({ slots: [{ slot: activeSlot, token: secretToken }] }))

  const externalRevokedPool = join(dir, 'external-revoked-pool.json')
  writeFileSync(externalRevokedPool, JSON.stringify({ slots: [{ slot: revokedSlot, token: secretToken }] }))
  const deletedSameBasenamePool = join(dir, 'deleted-dir', 'macmini-pool.json')

  const psOutput = [
    `101 node /Users/test/.local/bin/bakery worker --url http://127.0.0.1:4388/worker --slot ${revokedSlot}`,
    `102 node /Users/test/.local/bin/bakery worker --url http://127.0.0.1:4388/worker --slot ${activeSlot}`,
    `103 node /old/checkout/cli/main.ts worker --url http://127.0.0.1:4388/worker --slot-pool ${poolPath}`,
    `104 node /Users/test/.local/bin/bakery worker --url http://127.0.0.1:4388/worker --slot-pool ${poolPath} --repo acme/widget`,
    `105 node /Users/test/.local/bin/bakery worker --url http://127.0.0.1:4388/worker --slot-pool ${externalRevokedPool}`,
    `106 node /Users/test/.local/bin/bakery worker --url http://127.0.0.1:4388/worker --slot-pool ${deletedSameBasenamePool}`,
  ].join('\n')

  const report = inspectWorkerConnections({ psOutput, appPath, dbPath, poolsDir: spacedPoolsDir })
  assert.equal(report.officialPools.length, 1)
  assert.equal(report.officialPools[0].poolFile, 'macmini-pool.json')
  assert.equal(report.officialPools[0].activeSlots, 1)
  assert.equal(report.runningWorkers.length, 6)
  // PID 101: revoked standalone slot (HTTP 403 risk) -> points to official macmini-pool.json
  const w101 = report.runningWorkers.find((w) => w.pid === 101)!
  assert.equal(w101.revokedOrUnregistered, true)
  assert.equal(w101.standaloneMatchesPool, 'macmini-pool.json')
  assert.ok(w101.recommendation.includes('macmini-pool.json'))
  // PID 102: active standalone slot duplicating official pool -> recommends --slot-pool macmini-pool.json
  const w102 = report.runningWorkers.find((w) => w.pid === 102)!
  assert.equal(w102.revokedOrUnregistered, false)
  assert.equal(w102.standaloneMatchesPool, 'macmini-pool.json')
  // PID 103: non-installed old checkout path -> flagged outdatedBinary
  const w103 = report.runningWorkers.find((w) => w.pid === 103)!
  assert.equal(w103.outdatedBinary, true)
  // PID 104: clean official pool worker using unquoted macOS space-containing path + trailing flag -> NOT stale!
  const w104 = report.runningWorkers.find((w) => w.pid === 104)!
  assert.equal(w104.poolFile, 'macmini-pool.json')
  assert.equal(w104.stalePoolFile, false)
  assert.equal(w104.outdatedBinary, false)
  // PID 105: external pool outside poolsDir whose slots are all revoked -> flagged stalePoolFile!
  const w105 = report.runningWorkers.find((w) => w.pid === 105)!
  assert.equal(w105.stalePoolFile, true)
  // PID 106: deleted pool file sharing basename with poolsDir -> flagged stalePoolFile!
  const w106 = report.runningWorkers.find((w) => w.pid === 106)!
  assert.equal(w106.stalePoolFile, true)
  assert.deepEqual(
    report.staleOrStandaloneWorkers.map((w) => w.pid).sort((a, b) => a - b),
    [101, 102, 103, 105, 106],
  )
  // Never leaks raw tokens!
  assert.ok(!JSON.stringify(report).includes(secretToken))
})
