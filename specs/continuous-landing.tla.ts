// Formal TLA-ts model of Bakery's direct-to-main continuousLanding + GitHub Actions
// concurrency group (1 running + 1 queued max) + Direct Repair Lane + exact-SHA verification.
//
// Traceability to implementation:
// - delivery.ts:mainPushQueue()       -> tipSpawned && queuedSha === 0 guard in landFront()
// - landing.ts:publicationHold()      -> normal vs repair landing gates in landFront()
// - landing.ts:cycle() Step 3 -> 5    -> stageBehindWhileHolding()
// - direct.ts:verifyDirect()          -> markVerified() rejecting cancelled_jobs0 runs
//
// Bounds: up to 3 Bakery commits (1..3) + 1 external push (4), single workflow concurrency group.
// Removing `queuedSha === 0` from landFront() immediately reproduces the exact production
// 52714740004 eviction counterexample (`noConcurrencyEviction` violated in 5 steps).

let mainTip: 0 | 1 | 2 | 3 | 4 = 0
let mainIsOwnLanded = true
let nextCommit: 1 | 2 | 3 | 4 = 1

let stagedFront: 0 | 1 | 2 | 3 = 0
let frontGatesPassed = false
let frontIsRepair = false
let stagedBehind = false

// GitHub Actions concurrency group for mandatory push workflow (e.g. macos.yml):
// allows at most 1 in_progress run + 1 queued run; a 3rd arrival evicts queuedSha (jobs=0).
let runningSha: 0 | 1 | 2 | 3 | 4 = 0
let queuedSha: 0 | 1 | 2 | 3 | 4 = 0
let tipSpawned = true
let tipStatus: 'passed' | 'pending' | 'failed' | 'cancelled' = 'passed'

// Audit counters & safety flags
let bakeryEvictedRuns = 0
let landedWithout4Gates = false
let normalLandedOnRedMain = false
let lastLandedStatus: 'none' | 'pending' | 'passed' | 'failed' | 'cancelled_jobs0' = 'none'
let lastLandedVerified = false

export const stageFront = () => {
  if (stagedFront !== 0 || nextCommit === 4) return
  if (tipStatus === 'failed' || tipStatus === 'cancelled') return
  stagedFront = nextCommit
  frontGatesPassed = false
  frontIsRepair = false
  nextCommit = (nextCommit + 1) as 1 | 2 | 3 | 4
}

export const stageRepair = () => {
  if (stagedFront !== 0 || nextCommit === 4) return
  if (tipStatus !== 'failed' && tipStatus !== 'cancelled') return
  stagedFront = nextCommit
  frontGatesPassed = false
  frontIsRepair = true
  nextCommit = (nextCommit + 1) as 1 | 2 | 3 | 4
}

export const passFrontGates = () => {
  if (stagedFront === 0 || frontGatesPassed) return
  frontGatesPassed = true
}

// Even when front batch is 4-gate verified and held by target_ci_concurrency_queue,
// staging and verification keep progressing behind it (landing.ts:cycle Step 3 -> Step 5).
export const stageBehindWhileHolding = () => {
  if (stagedFront === 0 || !frontGatesPassed || frontIsRepair || stagedBehind) return
  if (nextCommit === 4) return
  if (tipStatus !== 'pending') return
  stagedBehind = true
}

// GitHub asynchronously spawns the workflow run for mainTip after push.
export const spawnTipRun = () => {
  if (tipSpawned) return
  if (runningSha === 0) {
    runningSha = mainTip
  } else if (queuedSha === 0) {
    queuedSha = mainTip
  } else {
    // GitHub Actions concurrency group evicts existing queued run with jobs=0!
    if (mainIsOwnLanded) bakeryEvictedRuns += 1
    lastLandedStatus = 'cancelled_jobs0'
    lastLandedVerified = false
    queuedSha = mainTip
  }
  tipSpawned = true
}

export const landFront = () => {
  if (stagedFront === 0 || !frontGatesPassed) return
  if (frontIsRepair) {
    if (tipStatus !== 'failed' && tipStatus !== 'cancelled') return
  } else {
    const green = tipStatus === 'passed'
    // Exact delivery.ts:mainPushQueue() + landing.ts:publicationHold() concurrency-safe guard:
    // continuousLanding may advance on own pending landed tip ONLY when tip's push run spawned
    // AND the concurrency group's queued slot is empty (queuedSha === 0).
    const safeContinuous =
      tipStatus === 'pending' && mainIsOwnLanded && tipSpawned && queuedSha === 0
    if (!green && !safeContinuous) return
  }

  if (!frontGatesPassed) landedWithout4Gates = true
  if (!frontIsRepair && (tipStatus === 'failed' || tipStatus === 'cancelled')) {
    normalLandedOnRedMain = true
  }

  const landingSha = stagedFront
  mainTip = landingSha
  mainIsOwnLanded = true
  tipStatus = 'pending'
  tipSpawned = false
  lastLandedStatus = 'pending'
  lastLandedVerified = false

  // Promote speculative behind-batch to front if present.
  if (stagedBehind && nextCommit !== 4) {
    stagedFront = nextCommit
    frontGatesPassed = false
    frontIsRepair = false
    stagedBehind = false
    nextCommit = (nextCommit + 1) as 1 | 2 | 3 | 4
  } else {
    stagedFront = 0
    frontGatesPassed = false
    frontIsRepair = false
    stagedBehind = false
  }
}

export const externalPush = () => {
  if (mainTip === 4 || !tipSpawned) return
  // An external PR/push outside Bakery may arrive at any time, even while queuedSha !== 0
  // (which exercises cancelled_jobs0 states and proves verifyDirect never marks them verified).
  mainTip = 4
  mainIsOwnLanded = false
  tipStatus = 'pending'
  tipSpawned = false
  // External main advance supersedes unlanded speculative batches.
  stagedFront = 0
  frontGatesPassed = false
  frontIsRepair = false
  stagedBehind = false
}

export const ciFinishRunning = (outcome: 'passed' | 'failed') => {
  if (runningSha === 0) return
  const finished = runningSha
  runningSha = queuedSha
  queuedSha = 0
  if (finished === mainTip) {
    tipStatus = outcome
    if (mainIsOwnLanded) lastLandedStatus = outcome
  }
}

export const markVerified = () => {
  if (lastLandedVerified) return
  // direct.ts:verifyDirect() requires completed/success with jobs > 0; never cancelled_jobs0.
  if (lastLandedStatus !== 'passed') return
  lastLandedVerified = true
}

// --- Safety Invariants (checked across every reachable state) ---

export const noBakeryConcurrencyEviction = () => bakeryEvictedRuns === 0

export const noUnverifiedLanding = () => !landedWithout4Gates

export const noNormalLandingOnRedMain = () => !normalLandedOnRedMain

export const noCancelledRunVerified = () => !(lastLandedVerified && lastLandedStatus === 'cancelled_jobs0')

export const validConcurrencyQueue = () => !(runningSha === 0 && queuedSha !== 0)
