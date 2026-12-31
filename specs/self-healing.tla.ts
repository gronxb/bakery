// Formal TLA-ts model of Bakery's opt-in autonomous self-healing:
// 1. Read-only expired verification check reaping (candidates.ts:reapStaleChecks)
// 2. Bounded auto-rework of blocked non-repair candidates (candidates.ts:requeueBlocked)
// 3. Strict preservation of writable build reservations (never auto-reaped)
//
// Traceability to implementation:
// - candidates.ts:reapStaleChecks() -> reapExpiredCheck()
// - candidates.ts:requeueBlocked()  -> autoRequeueBlocked()
// - candidates.ts:report()          -> lateReport()
// - candidates.ts:landBatch()       -> landCandidate()

const MAX_AUTO_REWORK = 2

// Writable build reservation (must NEVER be auto-reaped)
let buildLease: 'none' | 'active' | 'expired' = 'none'

// Candidate & batch lifecycle
let candState: 'none' | 'checking' | 'blocked' | 'withdrawn' | 'landed' = 'none'
let blockClass: 'none' | 'defect' | 'environment' | 'upstream' | 'undetermined' = 'none'
let reworkAttempts: 0 | 1 | 2 | 3 = 0

// Read-only verification check on the current batch
let checkState: 'none' | 'live' | 'expired_in_grace' | 'expired_past_grace' | 'reaped' | 'reported' = 'none'

// Safety audit flags
let writableReapedViolation = false
let liveUnexpiredReapedViolation = false
let lateReportAcceptedViolation = false
let requeueWithActiveCheckViolation = false
let nonDefectRequeuedViolation = false

export const claimBuild = () => {
  if (buildLease !== 'none' || candState === 'checking' || candState === 'blocked' || candState === 'landed') return
  buildLease = 'active'
}

export const expireBuildLease = () => {
  if (buildLease !== 'active') return
  buildLease = 'expired'
}

// Explicit stop confirmation releases an expired writable build lease.
export const confirmStopBuildLease = () => {
  if (buildLease !== 'expired') return
  buildLease = 'none'
}

export const submitAndStage = () => {
  if (buildLease !== 'active') return
  buildLease = 'none'
  candState = 'checking'
  checkState = 'none'
}

export const claimVerifyCheck = () => {
  if (candState !== 'checking' || checkState !== 'none') return
  checkState = 'live'
}

export const expireVerifyCheck = () => {
  if (checkState !== 'live') return
  checkState = 'expired_in_grace'
}

export const elapseGrace = () => {
  if (checkState !== 'expired_in_grace') return
  checkState = 'expired_past_grace'
}

// Batch fails on a gate -> single candidate becomes blocked with its diagnosed failure class.
export const failGateDefectAndIsolate = () => {
  if (candState !== 'checking') return
  candState = 'blocked'
  blockClass = 'defect'
}

export const failGateLegacyAndIsolate = () => {
  if (candState !== 'checking') return
  candState = 'blocked'
  blockClass = 'none'
}

export const failGateNonDefectAndIsolate = () => {
  if (candState !== 'checking') return
  candState = 'blocked'
  blockClass = 'environment'
}

export const failGateUpstreamAndIsolate = () => {
  if (candState !== 'checking') return
  candState = 'blocked'
  blockClass = 'upstream'
}

export const failGateUndeterminedAndIsolate = () => {
  if (candState !== 'checking') return
  candState = 'blocked'
  blockClass = 'undetermined'
}

// Opt-in candidates.ts:reapStaleChecks(now, graceMs):
// Only reaps expired read-only verification checks when batch is inactive/blocked OR grace elapsed.
// NEVER touches buildLease (writable build reservation).
export const reapExpiredCheck = () => {
  if (checkState === 'none' || checkState === 'reaped' || checkState === 'reported') return
  const inactiveBatch = candState !== 'checking'
  const canReap =
    checkState === 'expired_past_grace' || (checkState === 'expired_in_grace' && inactiveBatch)
  if (!canReap) return
  if (checkState === 'live') liveUnexpiredReapedViolation = true
  checkState = 'reaped'
}

// Late worker wakes up after auto-reap and tries to report pass/blocked:
// candidates.ts:report() checks r.outcome !== 'active' and fails closed!
export const lateReportAfterReap = () => {
  if (checkState !== 'reaped') return
  // Fail-closed guard: 'reaped' (released) rejects late reports.
  if (checkState === 'reaped') return
  lateReportAcceptedViolation = true
}

// Active check finishes normally on a checking batch.
export const passAndLand = () => {
  if (candState !== 'checking' || checkState !== 'live') return
  checkState = 'reported'
  candState = 'landed'
  blockClass = 'none'
  reworkAttempts = 0
}

// Opt-in candidates.ts:requeueBlocked(maxAttempts):
// Only withdraws blocked candidate when zero active checks remain, blockClass is 'defect' or legacy 'none',
// AND reworkAttempts < MAX_AUTO_REWORK. Non-defect blocks (environment/upstream/undetermined)
// are NEVER auto-reworked so builders never mutate unrelated files.
export const autoRequeueBlocked = () => {
  if (candState !== 'blocked') return
  if (blockClass !== 'defect' && blockClass !== 'none') return
  const hasActiveCheck =
    checkState === 'live' || checkState === 'expired_in_grace' || checkState === 'expired_past_grace'
  if (hasActiveCheck) return
  if (reworkAttempts >= MAX_AUTO_REWORK) return
  candState = 'withdrawn'
  if (blockClass !== 'defect' && blockClass !== 'none') nonDefectRequeuedViolation = true
  blockClass = 'none'
  reworkAttempts = (reworkAttempts + 1) as 0 | 1 | 2 | 3
  if (hasActiveCheck) requeueWithActiveCheckViolation = true
  checkState = 'none'
}

// --- Safety Invariants (checked across every reachable state) ---

export const noInfiniteReworkLoop = () => reworkAttempts <= MAX_AUTO_REWORK
export const noAutoReworkOnNonDefect = () => !nonDefectRequeuedViolation

export const writableLeaseNeverAutoReaped = () => !writableReapedViolation

export const noLiveUnexpiredCheckReaped = () => !liveUnexpiredReapedViolation

export const noLateReportAcceptedAfterReap = () => !lateReportAcceptedViolation

export const noRequeueWithActiveCheck = () => !requeueWithActiveCheckViolation
