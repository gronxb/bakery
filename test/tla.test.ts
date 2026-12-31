import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { check, compile } from 'tla'

const landingSpecPath = fileURLToPath(new URL('../specs/continuous-landing.tla.ts', import.meta.url))
const workerSpecPath = fileURLToPath(new URL('../specs/worker-recovery.tla.ts', import.meta.url))
const selfHealingSpecPath = fileURLToPath(new URL('../specs/self-healing.tla.ts', import.meta.url))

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

test('TLA-ts formally verifies bounded auto-rework and read-only check reaping safety', async () => {
  const source = readFileSync(selfHealingSpecPath, 'utf8')
  const compiled = await compile({ source, fileName: 'self-healing.tla.ts' })
  const result = await check({ ...compiled })
  assert.equal(result.status, 'success', `Expected TLA-ts success, got ${result.status}: ${result.violation?.name}`)
  assert.ok(result.distinctStates > 30, 'Self-healing model should explore non-trivial state graph')
  assert.equal(result.queuedStates, 0, 'Model checking must finish completely')

  // Mutation 1: removing the MAX_AUTO_REWORK bound MUST violate noInfiniteReworkLoop.
  const unbounded = source.replace('if (reworkAttempts >= MAX_AUTO_REWORK) return', '// unbounded!')
  assert.notEqual(unbounded, source, 'Mutation 1 must alter rework bound')
  const bad1 = await check({ ...(await compile({ source: unbounded, fileName: 'self-healing-unbounded.tla.ts' })) })
  assert.equal(bad1.status, 'invariant-violation')
  assert.equal(bad1.violation?.name, 'noInfiniteReworkLoop')

  // Mutation 2: allowing reapExpiredCheck to reap a live unexpired check MUST violate noLiveUnexpiredCheckReaped.
  const eagerReap = source.replace(
    'checkState === \'expired_past_grace\' || (checkState === \'expired_in_grace\' && inactiveBatch)',
    'checkState === \'live\' || checkState === \'expired_past_grace\'',
  )
  assert.notEqual(eagerReap, source, 'Mutation 2 must alter reap guard')
  const bad2 = await check({ ...(await compile({ source: eagerReap, fileName: 'self-healing-eager.tla.ts' })) })
  assert.equal(bad2.status, 'invariant-violation')
  assert.equal(bad2.violation?.name, 'noLiveUnexpiredCheckReaped')

  // Mutation 3: removing the active-check guard before auto-requeue MUST violate noRequeueWithActiveCheck.
  const prematureRequeue = source.replace('if (hasActiveCheck) return', '// premature requeue!')
  assert.notEqual(prematureRequeue, source, 'Mutation 3 must alter active-check guard')
  const bad3 = await check({ ...(await compile({ source: prematureRequeue, fileName: 'self-healing-premature.tla.ts' })) })
  assert.equal(bad3.status, 'invariant-violation')
  assert.equal(bad3.violation?.name, 'noRequeueWithActiveCheck')

  // Mutation 4: removing the non-defect guard before auto-requeue MUST violate noAutoReworkOnNonDefect.
  const reworkNonDefect = source.replace("if (blockClass !== 'defect' && blockClass !== 'none') return", '// allow non-defect rework!')
  assert.notEqual(reworkNonDefect, source, 'Mutation 4 must alter non-defect guard')
  const bad4 = await check({ ...(await compile({ source: reworkNonDefect, fileName: 'self-healing-nondefect.tla.ts' })) })
  assert.equal(bad4.status, 'invariant-violation')
  assert.equal(bad4.violation?.name, 'noAutoReworkOnNonDefect')
})
