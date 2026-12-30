// Formal TLA-ts model of Bakery's per-slot local worker requestId recovery journal
// across 2 concurrent slots on one host (e.g. air-macbook-1 and air-macbook-2).
//
// Traceability to implementation:
// - worker.ts:workerJournal()        -> isolated s1Journal / s2Journal (written before take)
// - worker.ts:executeWorkerTool()    -> beginTake, commitTake, reconnectReconcile, submitReport, recoverSlot
// - candidates.ts:inspectRequest()   -> coordinator per-slot status lookup (active/completed/expired/superseded)
//
// Bounds: 2 concurrent slots on one machine, up to 2 assignments per slot, crashes before/after take
// and after coordinator accepts report, plus SHA supersession and expiry.

type JournalState = 'empty' | 'taking' | 'active'
type CoordState = 'none' | 'active' | 'completed' | 'expired' | 'superseded'

// Slot 1 (sibling slot that stays healthy while slot 2 disconnects)
let s1Journal: JournalState = 'empty'
let s1JournalSha: 0 | 1 | 2 = 0
let s1Coord: CoordState = 'none'
let s1CoordSha: 0 | 1 | 2 = 0

// Slot 2 (slot that can disconnect before take, after take, or after report commit)
let s2Journal: JournalState = 'empty'
let s2JournalSha: 0 | 1 | 2 = 0
let s2Coord: CoordState = 'none'
let s2CoordSha: 0 | 1 | 2 = 0
let s2Disconnected = false

// Safety audit flags
let duplicateTakeViolation = false
let rerunAfterAcceptedViolation = false
let siblingCorruptedViolation = false
let wrongShaAcceptedViolation = false

// Slot 1 normal lifecycle (runs concurrently with Slot 2)
export const s1Take = () => {
  if (s1Journal !== 'empty' || s1Coord !== 'none') return
  s1Journal = 'active'
  s1JournalSha = 1
  s1Coord = 'active'
  s1CoordSha = 1
}

export const s1Report = () => {
  if (s1Journal !== 'active' || s1Coord !== 'active') return
  if (s1JournalSha !== s1CoordSha) {
    wrongShaAcceptedViolation = true
    return
  }
  s1Coord = 'completed'
  s1Journal = 'empty'
  s1JournalSha = 0
}

// Slot 2 atomic pre-take journal write (worker.ts:executeWorkerTool before postWorkerAction)
export const s2BeginTake = () => {
  if (s2Disconnected || s2Journal !== 'empty') return
  // If local journal was cleared while coordinator still holds an active/expired/superseded
  // assignment, issuing a new take violates fail-closed reconciliation!
  if (s2Coord === 'active' || s2Coord === 'expired' || s2Coord === 'superseded') {
    duplicateTakeViolation = true
    return
  }
  s2Journal = 'taking'
  s2JournalSha = 0
}

// Coordinator commits Slot 2's take and response arrives cleanly.
export const s2CommitTake = () => {
  if (s2Disconnected || s2Journal !== 'taking' || s2Coord === 'active') return
  s2Coord = 'active'
  s2CoordSha = 2
  s2Journal = 'active'
  s2JournalSha = 2
}

// Slot 2 disconnects mid-flight:
// (a) before coordinator saw take, (b) after coordinator committed take but before HTTP response arrived,
// or (c) after response arrived and slot started working.
export const s2DisconnectBeforeCoordinator = () => {
  if (s2Disconnected || s2Journal !== 'taking') return
  s2Disconnected = true
}

export const s2DisconnectAfterCoordCommit = () => {
  if (s2Disconnected || s2Journal !== 'taking' || s2Coord === 'active') return
  // Coordinator committed the take, then the HTTP response dropped before worker updated journal to 'active'!
  s2Coord = 'active'
  s2CoordSha = 2
  s2Disconnected = true
}

export const s2DisconnectAfterTake = () => {
  if (s2Disconnected || s2Journal !== 'active') return
  s2Disconnected = true
}

// Coordinator commits Slot 2's report, then HTTP response drops before worker clears journal.
export const s2ReportDroppedResponse = () => {
  if (s2Disconnected || s2Journal !== 'active' || s2Coord !== 'active') return
  if (s2JournalSha !== s2CoordSha) return
  s2Coord = 'completed'
  s2Disconnected = true
  // Notice: s2Journal stays 'active' on disk because response was lost!
}

// Coordinator supersedes or expires Slot 2's assignment while Slot 2 is working or disconnected.
export const s2Supersede = () => {
  if (s2Coord !== 'active') return
  s2Coord = 'superseded'
}

export const s2Expire = () => {
  if (s2Coord !== 'active') return
  s2Coord = 'expired'
}

// Slot 2 restarts and calls work/candidate_take: worker.ts reconciles s2Journal FIRST.
export const s2RestartAndReconcile = () => {
  if (!s2Disconnected) return
  const s1BeforeJournal = s1Journal
  const s1BeforeCoord = s1Coord
  s2Disconnected = false

  if (s2Journal === 'empty') return

  if (s2Coord === 'active') {
    // Verify SHA matches before resuming exact saved requestId.
    if (s2JournalSha !== 0 && s2JournalSha !== s2CoordSha) {
      // Fail closed: stop_and_reconcile, never issue a new take.
      return
    }
    // Auto-resume exact active assignment with saved requestId.
    s2Journal = 'active'
    s2JournalSha = s2CoordSha
  } else if (s2Coord === 'completed') {
    // Already accepted on coordinator: clear journal and return already_reported without re-running!
    s2Journal = 'empty'
    s2JournalSha = 0
  } else if (s2Coord === 'none' && s2Journal === 'taking') {
    // Original HTTP request never reached coordinator before crash: safe to clear unreached 'taking'.
    s2Journal = 'empty'
    s2JournalSha = 0
  } else {
    // expired / superseded / state mismatch -> fail closed, keep journal, refuse new take!
  }

  if (s1Journal !== s1BeforeJournal || s1Coord !== s1BeforeCoord) {
    siblingCorruptedViolation = true
  }
}

// Slot 2 attempts to submit report with either the matching SHA (2) or a mismatched SHA (1).
export const s2SubmitReport = (reportedSha: 1 | 2) => {
  if (s2Disconnected || s2Journal !== 'active') return
  if (s2Coord === 'completed') {
    rerunAfterAcceptedViolation = true
    return
  }
  // Local worker guard (worker.ts:candidate_report): rejects mismatched head SHA before hitting coordinator.
  if (reportedSha !== s2JournalSha) return
  // Coordinator guard (candidates.ts:report): rejects non-active (expired/superseded) receipts with 409.
  if (s2Coord !== 'active') return
  if (reportedSha !== s2CoordSha) {
    wrongShaAcceptedViolation = true
    return
  }
  s2Coord = 'completed'
  s2Journal = 'empty'
  s2JournalSha = 0
}

// Explicit operator/worker stop + candidate_recover(savedRequestId, stopped: true) clears expired/superseded state.
export const s2RecoverStopped = () => {
  if (s2Disconnected) return
  if (s2Coord !== 'expired' && s2Coord !== 'superseded') return
  s2Coord = 'none'
  s2CoordSha = 0
  s2Journal = 'empty'
  s2JournalSha = 0
}

// --- Safety Invariants (checked across every reachable state) ---

export const noDuplicateTakeWhileUnresolved = () => !duplicateTakeViolation

export const noRerunAfterAcceptedReport = () => !rerunAfterAcceptedViolation

export const siblingSlotIsolated = () => !siblingCorruptedViolation

export const noWrongShaReport = () => !wrongShaAcceptedViolation

export const activeJournalNeverLosesSlot1 = () =>
  !(s1Coord === 'active' && s1Journal === 'empty')
