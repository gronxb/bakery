import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { atomicUpgrade, hasPublishingBatch, waitForPublishDrain } from '../macos/upgrade.ts'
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
