import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { check, compile } from 'tla'

const landingSpecPath = fileURLToPath(new URL('../specs/continuous-landing.tla.ts', import.meta.url))
const workerSpecPath = fileURLToPath(new URL('../specs/worker-recovery.tla.ts', import.meta.url))

test('TLA-ts formally verifies Bakery continuousLanding concurrency guard and reproduces 52714740004 eviction when unguarded', async () => {
  const source = readFileSync(landingSpecPath, 'utf8')
  const compiled = await compile({ source, fileName: 'continuous-landing.tla.ts' })
  const result = await check({ ...compiled })
  assert.equal(result.status, 'success', `Expected TLA-ts success, got ${result.status}: ${result.violation?.name}`)
  assert.ok(result.distinctStates > 50, 'Model should explore non-trivial state graph')
  assert.equal(result.queuedStates, 0, 'Model checking must finish completely')

  // Mutation falsification: removing `&& queuedSha === 0` MUST violate noBakeryConcurrencyEviction
  // (reproducing the exact production GitHub Actions macos.yml 52714740004 eviction defect).
  const mutated = source.replace(
    'tipStatus === \'pending\' && mainIsOwnLanded && tipSpawned && queuedSha === 0',
    'tipStatus === \'pending\' && mainIsOwnLanded && tipSpawned',
  )
  assert.notEqual(mutated, source, 'Mutation must alter the concurrency guard')
  const badCompiled = await compile({ source: mutated, fileName: 'continuous-landing-mutated.tla.ts' })
  const badResult = await check({ ...badCompiled })
  assert.equal(badResult.status, 'invariant-violation')
  assert.equal(badResult.violation?.name, 'noBakeryConcurrencyEviction')

  // Real-workflow trace validation: 14-step trace matching continuousLanding + mainPushQueue
  // (land #1 -> spawn running -> stage & pass #2 -> land #2 -> spawn #2 queued ->
  // stage & pass #3 while held on concurrency queue -> finish #1 -> land #3 -> spawn #3 queued).
  const trace = [
    {
      mainTip: 0, mainIsOwnLanded: true, nextCommit: 1,
      stagedFront: 0, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 0, queuedSha: 0, tipSpawned: true, tipStatus: 'passed',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'none', lastLandedVerified: false,
    },
    {
      mainTip: 0, mainIsOwnLanded: true, nextCommit: 2,
      stagedFront: 1, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 0, queuedSha: 0, tipSpawned: true, tipStatus: 'passed',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'none', lastLandedVerified: false,
    },
    {
      mainTip: 0, mainIsOwnLanded: true, nextCommit: 2,
      stagedFront: 1, frontGatesPassed: true, frontIsRepair: false, stagedBehind: false,
      runningSha: 0, queuedSha: 0, tipSpawned: true, tipStatus: 'passed',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'none', lastLandedVerified: false,
    },
    {
      mainTip: 1, mainIsOwnLanded: true, nextCommit: 2,
      stagedFront: 0, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 0, queuedSha: 0, tipSpawned: false, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    {
      mainTip: 1, mainIsOwnLanded: true, nextCommit: 2,
      stagedFront: 0, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 1, queuedSha: 0, tipSpawned: true, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    {
      mainTip: 1, mainIsOwnLanded: true, nextCommit: 3,
      stagedFront: 2, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 1, queuedSha: 0, tipSpawned: true, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    {
      mainTip: 1, mainIsOwnLanded: true, nextCommit: 3,
      stagedFront: 2, frontGatesPassed: true, frontIsRepair: false, stagedBehind: false,
      runningSha: 1, queuedSha: 0, tipSpawned: true, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    {
      mainTip: 2, mainIsOwnLanded: true, nextCommit: 3,
      stagedFront: 0, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 1, queuedSha: 0, tipSpawned: false, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    {
      mainTip: 2, mainIsOwnLanded: true, nextCommit: 3,
      stagedFront: 0, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 1, queuedSha: 2, tipSpawned: true, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    // Stage & pass #3 while #1 is running and #2 is queued (landing #3 is held on concurrency slot!).
    {
      mainTip: 2, mainIsOwnLanded: true, nextCommit: 4,
      stagedFront: 3, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 1, queuedSha: 2, tipSpawned: true, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    {
      mainTip: 2, mainIsOwnLanded: true, nextCommit: 4,
      stagedFront: 3, frontGatesPassed: true, frontIsRepair: false, stagedBehind: false,
      runningSha: 1, queuedSha: 2, tipSpawned: true, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    // Run #1 finishes -> Run #2 promotes from queued -> running (queuedSha becomes 0).
    {
      mainTip: 2, mainIsOwnLanded: true, nextCommit: 4,
      stagedFront: 3, frontGatesPassed: true, frontIsRepair: false, stagedBehind: false,
      runningSha: 2, queuedSha: 0, tipSpawned: true, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    // Now #3 safely lands into the open queued slot (zero eviction)!
    {
      mainTip: 3, mainIsOwnLanded: true, nextCommit: 4,
      stagedFront: 0, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 2, queuedSha: 0, tipSpawned: false, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
    {
      mainTip: 3, mainIsOwnLanded: true, nextCommit: 4,
      stagedFront: 0, frontGatesPassed: false, frontIsRepair: false, stagedBehind: false,
      runningSha: 2, queuedSha: 3, tipSpawned: true, tipStatus: 'pending',
      bakeryEvictedRuns: 0, landedWithout4Gates: false, normalLandedOnRedMain: false,
      lastLandedStatus: 'pending', lastLandedVerified: false,
    },
  ]
  const traceResult = await check({ ...compiled, trace })
  assert.equal(traceResult.status, 'success', `Trace validation failed: ${JSON.stringify(traceResult.mismatch)}`)
})

test('TLA-ts formally verifies 2-slot per-slot worker recovery journal and catches fail-open journal clearing on mutation', async () => {
  const source = readFileSync(workerSpecPath, 'utf8')
  const compiled = await compile({ source, fileName: 'worker-recovery.tla.ts' })
  const result = await check({ ...compiled })
  assert.equal(result.status, 'success', `Expected TLA-ts success, got ${result.status}: ${result.violation?.name}`)
  assert.ok(result.distinctStates > 20, 'Worker recovery model should explore multi-slot interleavings')
  assert.equal(result.queuedStates, 0, 'Model checking must finish completely')

  // Mutation falsification: failing open by clearing s2Journal on expired/superseded MUST violate noDuplicateTakeWhileUnresolved.
  const mutated = source.replace(
    '// expired / superseded / state mismatch -> fail closed, keep journal, refuse new take!',
    "s2Journal = 'empty'; s2JournalSha = 0",
  )
  assert.notEqual(mutated, source, 'Mutation must alter fail-closed branch')
  const badCompiled = await compile({ source: mutated, fileName: 'worker-recovery-mutated.tla.ts' })
  const badResult = await check({ ...badCompiled })
  assert.equal(badResult.status, 'invariant-violation')
  assert.equal(badResult.violation?.name, 'noDuplicateTakeWhileUnresolved')
})
