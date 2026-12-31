import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { dataDir } from './paths.ts'
import { DEFAULT_GATES, deviceCode, type DeviceRule } from './repoPolicy.ts'

const wakeBus = new EventEmitter()
wakeBus.setMaxListeners(128)
let wakeSeq = 0

export function defaultWakeFile() {
  return join(dataDir, 'wake', 'signal')
}

export function readWakeToken(wakeFile = defaultWakeFile()): string {
  try {
    return readFileSync(wakeFile, 'utf8').trim()
  } catch {
    return ''
  }
}

export function wakeCoordinator(wakeFile = defaultWakeFile()) {
  const token = `${Date.now()}-${++wakeSeq}-${process.pid}`
  try {
    mkdirSync(dirname(wakeFile), { recursive: true, mode: 0o700 })
    writeFileSync(wakeFile, token + '\n')
  } catch {
    // Non-fatal in read-only or ephemeral test environments; in-process wakeBus still notifies listeners.
  }
  wakeBus.emit('wake', wakeFile, token)
}

// Event-driven wakeup: resolves true within milliseconds when a coordination event fires (same process or cross-process),
// or false on timeout / abort. Compares signal token to ignore delayed FSEvents from prior writes. Zero busy-polling.
// Passing sinceToken captured before a slow step eliminates any lost-wakeup window between step start and wait start.
export function waitForWake(
  timeoutMs: number,
  signal?: AbortSignal,
  wakeFile = defaultWakeFile(),
  sinceToken?: string,
): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false)
  const initialToken = readWakeToken(wakeFile)
  if (sinceToken !== undefined && initialToken !== sinceToken) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    let watcher: FSWatcher | null = null
    const targetName = basename(wakeFile)
    const done = (woken: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      wakeBus.off('wake', onBus)
      signal?.removeEventListener('abort', onAbort)
      try {
        watcher?.close()
      } catch {
        // Ignore watcher close errors.
      }
      resolve(woken)
    }
    const onBus = (file: string, token: string) => {
      if (file === wakeFile && token !== initialToken) done(true)
    }
    const onAbort = () => done(false)
    const timer = setTimeout(() => done(false), timeoutMs)
    wakeBus.on('wake', onBus)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const dir = dirname(wakeFile)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      watcher = watch(dir, (_event, filename) => {
        if (!filename || filename === targetName) {
          const current = readWakeToken(wakeFile)
          if (current && current !== initialToken) done(true)
        }
      })
      watcher.on('error', () => {
        try {
          watcher?.close()
        } catch {}
        watcher = null
      })
    } catch {
      // Fall back to in-process wakeBus + timer if fs.watch is unavailable.
    }
  })
}

export const TELEMETRY_GATES = DEFAULT_GATES
export type TelemetryGate = string

export type CoordinationEventKind =
  | 'candidate_submitted'
  | 'batch_staged'
  | 'gate_claimed'
  | 'gate_reported'
  | 'build_claimed'
  | 'batch_superseded'
  | 'batch_bisected'
  | 'batch_landed'
  | 'train_staged'
  | 'train_landed'
  | 'train_failed'
  | 'train_superseded'
  | 'github_pr_merged'
  | 'integration_hold'
  | 'check_auto_reaped'
  | 'candidate_auto_requeued'
  | 'rate_limited'

export type CacheReport = {
  status: 'hit' | 'miss' | 'partial' | 'unknown'
  isolatedOutput?: boolean
}

export type HostPermitContentionItem = {
  resource: string
  max: number
  active: number
  queuedWaiters: number
  oldestWaitMs: number
  holders: string[]
  waiters: { owner: string; waitMs: number; position: number }[]
  sharedWithHosts: string[]
}

export type HostContentionSnapshot = {
  host: string
  enrolledSlots: number
  activeSlots: number
  activeBuilds: number
  activeChecks: number
  concurrentHeavyJobs: number
  heavyByResource: Record<string, number>
  contended: boolean
  permitContention?: HostPermitContentionItem[]
  warning?: string
}

export function slotHost(slotOrLabel: string): string {
  const base = slotOrLabel.split('@')[0].trim()
  if (!base) return 'unknown'
  const stem = base.replace(/[-_]\d+$/, '')
  return stem || base
}

// Live per-host resource contention snapshot (read-only). Uses repository-configured deviceRules
// to spot multiple concurrent heavy/native builds or verification jobs saturating one machine
// without skipping gates or altering slot caps.
export function summarizeHostContention(
  slots: readonly {
    slot: string
    revoked?: boolean
    active: { reservations: number; candidateChecks: number; slices: number; inspections: number }
  }[],
  activeReservations: readonly { owner: string; candidate?: string; scope?: { paths?: string[] } }[],
  receipts: readonly { id: string; head: string; agent: string; gate: string; outcome: string }[],
  batches: readonly { id: string; head: string; candidateIds: string[] }[],
  candidates: readonly { id: string; claim: { scope?: { paths?: string[] } } }[],
  deviceRules?: readonly DeviceRule[],
  livePermits?: readonly {
    resource: string
    max: number
    active: number
    queuedWaiters: number
    oldestWaitMs: number
    holders: readonly { owner: string }[]
    waiters: readonly { owner: string; waitMs: number; position: number }[]
  }[],
): HostContentionSnapshot[] {
  const byHost = new Map<
    string,
    {
      enrolledSlots: number
      activeSlots: number
      activeBuilds: number
      activeChecks: number
      activeNonReviewChecks: number
      concurrentHeavyJobs: number
      heavyByResource: Map<string, number>
      permitContention: HostPermitContentionItem[]
    }
  >()
  const ensure = (host: string) => {
    let cur = byHost.get(host)
    if (!cur) {
      cur = {
        enrolledSlots: 0,
        activeSlots: 0,
        activeBuilds: 0,
        activeChecks: 0,
        activeNonReviewChecks: 0,
        concurrentHeavyJobs: 0,
        heavyByResource: new Map(),
        permitContention: [],
      }
      byHost.set(host, cur)
    }
    return cur
  }
  for (const s of slots) {
    const busy = Boolean(
      s.active.reservations || s.active.candidateChecks || s.active.slices || s.active.inspections,
    )
    if (s.revoked && !busy) continue
    const h = ensure(slotHost(s.slot))
    if (!s.revoked) h.enrolledSlots++
    if (busy) h.activeSlots++
  }

  const candById = new Map(candidates.map((c) => [c.id, c]))
  const batchByKey = new Map(batches.map((b) => [`${b.id}:${b.head}`, b]))

  for (const res of activeReservations) {
    if (res.candidate) continue
    const h = ensure(slotHost(res.owner))
    h.activeBuilds++
    const paths = res.scope?.paths ?? []
    const resource = paths.length ? deviceCode(paths, deviceRules) : 'none'
    if (resource && resource !== 'none') {
      h.concurrentHeavyJobs++
      h.heavyByResource.set(resource, (h.heavyByResource.get(resource) ?? 0) + 1)
    }
  }

  for (const r of receipts) {
    if (r.outcome !== 'active') continue
    const h = ensure(slotHost(r.agent))
    h.activeChecks++
    if (r.gate !== 'review') {
      h.activeNonReviewChecks++
      const batch = batchByKey.get(`${r.id}:${r.head}`)
      const paths = batch
        ? batch.candidateIds.flatMap((cid) => candById.get(cid)?.claim.scope?.paths ?? [])
        : []
      const resource = paths.length ? deviceCode(paths, deviceRules) : 'none'
      if (resource && resource !== 'none') {
        h.concurrentHeavyJobs++
        h.heavyByResource.set(resource, (h.heavyByResource.get(resource) ?? 0) + 1)
      }
    }
  }

  // Overlay real physical-host permit contention (holders + FIFO waiters) so slots under different
  // logical host names sharing one physical host permit never falsely show contended=false.
  for (const p of livePermits ?? []) {
    if (p.queuedWaiters <= 0) continue
    const holders = p.holders.map((h) => h.owner)
    const waiters = p.waiters.map((w) => ({
      owner: w.owner,
      waitMs: Math.max(0, Math.round(w.waitMs)),
      position: w.position,
    }))
    const participantHosts = [
      ...new Set([...holders.map((o) => slotHost(o)), ...waiters.map((w) => slotHost(w.owner))]),
    ]
      .filter((h) => h && h !== 'unknown')
      .sort()
    for (const host of participantHosts) {
      const h = ensure(host)
      h.permitContention.push({
        resource: p.resource,
        max: p.max,
        active: p.active,
        queuedWaiters: p.queuedWaiters,
        oldestWaitMs: Math.max(0, Math.round(p.oldestWaitMs)),
        holders,
        waiters,
        sharedWithHosts: participantHosts.filter((other) => other !== host),
      })
    }
  }

  return [...byHost.entries()]
    .map(([host, h]) => {
      const hasPermitContention = h.permitContention.length > 0
      const contended =
        hasPermitContention ||
        h.concurrentHeavyJobs >= 2 ||
        h.activeBuilds + h.activeNonReviewChecks >= 3
      const resourceNote = [...h.heavyByResource.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ')
      const permitNotes = h.permitContention.map((pc) => {
        const oldestSec = Math.round(pc.oldestWaitMs / 1000)
        const sharedNote = pc.sharedWithHosts.length
          ? `; shared physical permit with ${pc.sharedWithHosts.join(', ')}`
          : ''
        return `permit "${pc.resource}" (${pc.active}/${pc.max}) has ${pc.queuedWaiters} FIFO waiter(s), oldest wait ${oldestSec}s${sharedNote}`
      })
      const baseWarning =
        h.concurrentHeavyJobs >= 2 || h.activeBuilds + h.activeNonReviewChecks >= 3
          ? `${h.activeBuilds + h.activeNonReviewChecks} concurrent build/verify job(s) on ${host}` +
            (resourceNote ? ` (${resourceNote})` : '') +
            ' — stagger heavy native builds or mix lightweight work while keeping isolated per-slot outputs'
          : undefined
      const warning = [baseWarning, ...permitNotes].filter(Boolean).join('; ') || undefined
      return {
        host,
        enrolledSlots: h.enrolledSlots,
        activeSlots: h.activeSlots,
        activeBuilds: h.activeBuilds,
        activeChecks: h.activeChecks,
        concurrentHeavyJobs: h.concurrentHeavyJobs,
        heavyByResource: Object.fromEntries(h.heavyByResource),
        contended,
        ...(hasPermitContention ? { permitContention: h.permitContention } : {}),
        ...(warning ? { warning } : {}),
      }
    })
    .sort((a, b) => Number(b.contended) - Number(a.contended) || b.activeSlots - a.activeSlots || a.host.localeCompare(b.host))
}

export function clampDispatchWaitMs(claimedAt: number, dispatchedAt?: number): number | undefined {
  if (typeof dispatchedAt !== 'number' || !Number.isFinite(dispatchedAt)) return undefined
  const delta = Math.round(claimedAt - dispatchedAt)
  if (delta < 0 || delta > 86_400_000) return undefined
  return delta
}

export type CoordinationEvent = {
  id: number
  ts: number
  kind: CoordinationEventKind
  payload: Record<string, unknown>
}

export type PercentileStats = {
  count: number
  p50: number
  p95: number
  max: number
  total: number
}

export function ensureTelemetryTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS coordination_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_coord_events_repo_ts ON coordination_events(repo, ts);`)
}

export function recordEvent(
  db: DatabaseSync,
  repository: string,
  kind: CoordinationEventKind,
  payload: Record<string, unknown>,
  ts = Date.now(),
) {
  ensureTelemetryTable(db)
  db.prepare('INSERT INTO coordination_events(repo, ts, kind, payload) VALUES(?,?,?,?)').run(
    repository.toLowerCase(),
    ts,
    kind,
    JSON.stringify(payload),
  )
}

// Deduplicate identical watch-loop hold events within 60s so continuous integration never bloats SQLite.
export function recordHold(
  db: DatabaseSync,
  repository: string,
  payload: { batchId?: string; head?: string; reason: string; state?: string },
  ts = Date.now(),
) {
  ensureTelemetryTable(db)
  const repo = repository.toLowerCase()
  const latest = db
    .prepare(
      "SELECT ts, payload FROM coordination_events WHERE repo=? AND kind='integration_hold' ORDER BY id DESC LIMIT 1",
    )
    .get(repo) as { ts: number; payload: string } | undefined
  if (latest && ts - Number(latest.ts) < 60000) {
    try {
      const prev = JSON.parse(String(latest.payload)) as Record<string, unknown>
      if (
        prev.batchId === payload.batchId &&
        prev.head === payload.head &&
        prev.reason === payload.reason &&
        prev.state === payload.state
      ) {
        return
      }
    } catch {
      // Ignore corrupt prior payload and record fresh hold.
    }
  }
  recordEvent(db, repo, 'integration_hold', payload, ts)
}

function percentiles(values: readonly number[]): PercentileStats {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b)
  if (!clean.length) return { count: 0, p50: 0, p95: 0, max: 0, total: 0 }
  // Nearest-rank percentile (ceil(n * p) - 1) so small samples (e.g. n=2..19) never collapse p95 onto p50/min.
  const pick = (p: number) => clean[Math.min(clean.length - 1, Math.max(0, Math.ceil(clean.length * p) - 1))]
  const total = clean.reduce((sum, v) => sum + v, 0)
  return {
    count: clean.length,
    p50: Math.round(pick(0.5)),
    p95: Math.round(pick(0.95)),
    max: Math.round(clean[clean.length - 1]),
    total: Math.round(total),
  }
}

const PERMIT_TIMING_KEY_RE = /^(?:permit(?:wait|[_.:-]wait(?:[_.:-].*)?|:.*)?|.*[_.:-]permit(?:wait|[_.:-]?wait)?)$/i

function formatLatencyFinding(label: string, stat: PercentileStats, extra?: string): string {
  const showMax = stat.count < 20 || stat.max > stat.p95
  const details = [
    `p50 ${formatDuration(stat.p50)}`,
    ...(showMax ? [`max ${formatDuration(stat.max)}`] : []),
    `n=${stat.count}`,
    ...(extra ? [extra] : []),
  ]
  return `${label} p95 ${formatDuration(stat.p95)} (${details.join(', ')})`
}

function formatDuration(ms: number): string {
  if (ms < 1000) return ms + 'ms'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return sec + 's'
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem ? `${min}m${rem}s` : `${min}m`
}

export function summarizeTelemetry(
  db: DatabaseSync,
  repository: string,
  options?: { sinceHours?: number; limit?: number; now?: number; gates?: readonly string[] },
) {
  ensureTelemetryTable(db)
  const repo = repository.toLowerCase()
  const now = options?.now ?? Date.now()
  const sinceHours = options?.sinceHours ?? 24
  const sinceMs = sinceHours > 0 ? now - sinceHours * 3600000 : 0
  const limit = options?.limit ?? 20

  const rows = db
    .prepare('SELECT id, ts, kind, payload FROM coordination_events WHERE repo=? AND ts>=? ORDER BY id ASC')
    .all(repo, sinceMs) as { id: number; ts: number; kind: CoordinationEventKind; payload: string }[]

  const events: CoordinationEvent[] = []
  for (const r of rows) {
    try {
      events.push({
        id: Number(r.id),
        ts: Number(r.ts),
        kind: r.kind,
        payload: JSON.parse(String(r.payload)),
      })
    } catch {
      // Skip malformed rows rather than crashing telemetry reads.
    }
  }

  let submitted = 0
  let stagedBatches = 0
  let landedBatches = 0
  let landedCandidates = 0
  let landedRepairs = 0
  let bisectedBatches = 0
  let isolatedCandidates = 0

  const submitToStage: number[] = []
  const stageToFirstGate: number[] = []
  const stageToAllGates: number[] = []
  const dispatchToClaim: number[] = []
  const firstGateSeen = new Set<string>()
  const baseGates = options?.gates?.length ? [...new Set(options.gates)] : [...TELEMETRY_GATES]
  const gateDuration = new Map<string, number[]>(baseGates.map((g) => [g, []]))
  const stepDurations = new Map<string, number[]>()
  type BreakdownBucket = {
    runs: number
    runsWithTimings: number
    runsWithoutTimings: number
    overAccountedRuns: number
    accounted: number[]
    permitWait: number[]
    unclassifiedWithTimings: number[]
    uninstrumentedGate: number[]
  }
  const newBreakdownBucket = (): BreakdownBucket => ({
    runs: 0,
    runsWithTimings: 0,
    runsWithoutTimings: 0,
    overAccountedRuns: 0,
    accounted: [],
    permitWait: [],
    unclassifiedWithTimings: [],
    uninstrumentedGate: [],
  })
  const totalBreakdown = newBreakdownBucket()
  const gateBreakdownMap = new Map<string, BreakdownBucket>(baseGates.map((g) => [g, newBreakdownBucket()]))
  const recordGateBreakdown = (
    bucket: BreakdownBucket,
    durationMs: number,
    hasTimingData: boolean,
    hasPermitSample: boolean,
    accountedMs: number,
    effectivePermitWaitMs: number,
  ) => {
    bucket.runs++
    if (hasPermitSample) bucket.permitWait.push(effectivePermitWaitMs)
    if (hasTimingData) {
      bucket.runsWithTimings++
      bucket.accounted.push(accountedMs)
      if (accountedMs > durationMs) {
        bucket.overAccountedRuns++
        bucket.unclassifiedWithTimings.push(0)
      } else {
        bucket.unclassifiedWithTimings.push(durationMs - accountedMs)
      }
    } else {
      bucket.runsWithoutTimings++
      bucket.uninstrumentedGate.push(durationMs)
    }
  }
  const cacheSummary = {
    hits: 0,
    misses: 0,
    partial: 0,
    unknown: 0,
    isolatedOutputs: 0,
    sharedOutputWarnings: 0,
  }
  const hostActive = new Map<string, Map<string, string>>()
  const hostStats = new Map<string, { claims: number; peakConcurrent: number; contendedClaims: number }>()
  const bumpHostClaim = (label: unknown, token: string) => {
    if (typeof label !== 'string') return
    const slot = label.trim()
    if (!slot) return
    const host = slotHost(slot)
    let active = hostActive.get(host)
    if (!active) {
      active = new Map()
      hostActive.set(host, active)
    }
    // Evict any prior unclosed token for the same slot (e.g. manual operator release without an event).
    active.delete(slot)
    const stat = hostStats.get(host) ?? { claims: 0, peakConcurrent: 0, contendedClaims: 0 }
    if (active.size >= 2) stat.contendedClaims++
    active.set(slot, token)
    stat.claims++
    if (active.size > stat.peakConcurrent) stat.peakConcurrent = active.size
    hostStats.set(host, stat)
  }
  const clearHostClaim = (label: unknown, token?: string) => {
    if (typeof label !== 'string') return
    const slot = label.trim()
    if (!slot) return
    const active = hostActive.get(slotHost(slot))
    if (!active) return
    if (token === undefined || active.get(slot) === token) active.delete(slot)
  }
  const lastPassByBatchHead = new Map<string, number>()
  const verifiedToLand: number[] = []
  const stageToLand: number[] = []
  const submitToLand: number[] = []

  let supersededBatches = 0
  let wastedChecks = 0
  const wasteByReason = new Map<string, { batches: number; wastedChecks: number }>()

  let totalHolds = 0
  const holdsByReason = new Map<string, number>()
  const holdStartByBatch = new Map<string, number>()
  let estimatedHoldMs = 0
  let reapedChecks = 0
  let requeuedCandidates = 0
  let rateLimitedCount = 0
  const rateLimitsByAction = new Map<string, number>()

  for (const ev of events) {
    const p = ev.payload
    if (ev.kind === 'candidate_submitted') {
      submitted++
    } else if (ev.kind === 'batch_staged') {
      stagedBatches++
      if (typeof p.queueWaitMs === 'number') submitToStage.push(p.queueWaitMs)
    } else if (ev.kind === 'gate_claimed') {
      const batchId = typeof p.batchId === 'string' ? p.batchId : ''
      const gate = typeof p.gate === 'string' ? p.gate.trim() : ''
      if (batchId && gate && gate !== 'review') {
        bumpHostClaim(p.slotLabel, `gate:${batchId}:${typeof p.head === 'string' ? p.head : ''}:${gate}`)
      } else if (gate === 'review') {
        clearHostClaim(p.slotLabel)
      }
      if (typeof p.waitMs === 'number') {
        stageToAllGates.push(p.waitMs)
        if (batchId && !firstGateSeen.has(batchId)) {
          firstGateSeen.add(batchId)
          stageToFirstGate.push(p.waitMs)
        }
      }
      if (typeof p.dispatchWaitMs === 'number') dispatchToClaim.push(p.dispatchWaitMs)
    } else if (ev.kind === 'build_claimed') {
      clearHostClaim(p.slotLabel)
      if (typeof p.dispatchWaitMs === 'number') dispatchToClaim.push(p.dispatchWaitMs)
    } else if (ev.kind === 'gate_reported') {
      const batchId = typeof p.batchId === 'string' ? p.batchId : ''
      const gate = typeof p.gate === 'string' ? p.gate.trim() : ''
      if (batchId && gate && gate !== 'review') {
        clearHostClaim(p.slotLabel, `gate:${batchId}:${typeof p.head === 'string' ? p.head : ''}:${gate}`)
      }
      if (gate && typeof p.durationMs === 'number' && Number.isFinite(p.durationMs) && p.durationMs >= 0) {
        let arr = gateDuration.get(gate)
        if (!arr) {
          arr = []
          gateDuration.set(gate, arr)
        }
        arr.push(p.durationMs)
      }
      let timingsPermitCount = 0
      let timingsPermitSum = 0
      let nonPermitTimingsCount = 0
      let nonPermitTimingsSum = 0
      if (p.timings && typeof p.timings === 'object' && !Array.isArray(p.timings)) {
        for (const [step, ms] of Object.entries(p.timings as Record<string, unknown>)) {
          if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
            let arr = stepDurations.get(step)
            if (!arr) {
              arr = []
              stepDurations.set(step, arr)
            }
            arr.push(ms)
            if (PERMIT_TIMING_KEY_RE.test(step)) {
              timingsPermitCount++
              timingsPermitSum += ms
            } else {
              nonPermitTimingsCount++
              nonPermitTimingsSum += ms
            }
          }
        }
      }
      const explicitPermitWaitMs =
        typeof p.permitWaitMs === 'number' && Number.isFinite(p.permitWaitMs) && p.permitWaitMs >= 0
          ? Math.round(p.permitWaitMs)
          : undefined
      if (gate && typeof p.durationMs === 'number' && Number.isFinite(p.durationMs) && p.durationMs >= 0) {
        const hasPermitSample = explicitPermitWaitMs !== undefined || timingsPermitCount > 0
        // Require at least one non-permit execution step timing before treating a run as instrumented;
        // permit-only reports still populate permitWaitMs without fabricating 100% unclassified overhead.
        const hasTimingData = nonPermitTimingsCount > 0
        const effectivePermitWaitMs = Math.max(explicitPermitWaitMs ?? 0, Math.round(timingsPermitSum))
        const accountedMs = Math.round(nonPermitTimingsSum) + effectivePermitWaitMs
        let gb = gateBreakdownMap.get(gate)
        if (!gb) {
          gb = newBreakdownBucket()
          gateBreakdownMap.set(gate, gb)
        }
        recordGateBreakdown(totalBreakdown, p.durationMs, hasTimingData, hasPermitSample, accountedMs, effectivePermitWaitMs)
        recordGateBreakdown(gb, p.durationMs, hasTimingData, hasPermitSample, accountedMs, effectivePermitWaitMs)
      }
      if (p.cache && typeof p.cache === 'object' && !Array.isArray(p.cache)) {
        const c = p.cache as Record<string, unknown>
        if (c.status === 'hit') cacheSummary.hits++
        else if (c.status === 'miss') cacheSummary.misses++
        else if (c.status === 'partial') cacheSummary.partial++
        else if (c.status === 'unknown') cacheSummary.unknown++
        if (c.isolatedOutput === true) cacheSummary.isolatedOutputs++
        else if (c.isolatedOutput === false) cacheSummary.sharedOutputWarnings++
      }
      if (p.verdict === 'pass' && batchId && typeof p.head === 'string') {
        const key = `${batchId}:${p.head}`
        const prev = lastPassByBatchHead.get(key)
        if (prev === undefined || ev.ts > prev) lastPassByBatchHead.set(key, ev.ts)
      }
    } else if (ev.kind === 'batch_superseded') {
      supersededBatches++
      const checks = typeof p.wastedChecks === 'number' ? p.wastedChecks : 0
      wastedChecks += checks
      const reason = typeof p.reason === 'string' ? p.reason : 'unknown'
      const cur = wasteByReason.get(reason) ?? { batches: 0, wastedChecks: 0 }
      cur.batches++
      cur.wastedChecks += checks
      wasteByReason.set(reason, cur)
      if (typeof p.batchId === 'string') {
        const holdStart = holdStartByBatch.get(p.batchId)
        if (holdStart !== undefined && ev.ts >= holdStart) estimatedHoldMs += ev.ts - holdStart
        holdStartByBatch.delete(p.batchId)
      }
    } else if (ev.kind === 'batch_bisected') {
      bisectedBatches++
      if (p.action === 'isolated') isolatedCandidates++
      if (typeof p.batchId === 'string') {
        const holdStart = holdStartByBatch.get(p.batchId)
        if (holdStart !== undefined && ev.ts >= holdStart) estimatedHoldMs += ev.ts - holdStart
        holdStartByBatch.delete(p.batchId)
      }
    } else if (ev.kind === 'integration_hold') {
      totalHolds++
      const reason = typeof p.reason === 'string' ? p.reason : 'target_ci'
      holdsByReason.set(reason, (holdsByReason.get(reason) ?? 0) + 1)
      const key = typeof p.batchId === 'string' && p.batchId ? p.batchId : String(p.head ?? 'main')
      if (!holdStartByBatch.has(key)) holdStartByBatch.set(key, ev.ts)
    } else if (ev.kind === 'batch_landed') {
      landedBatches++
      const size = typeof p.size === 'number' ? p.size : 1
      landedCandidates += size
      if (p.repair) landedRepairs++
      if (typeof p.stageToLandMs === 'number') stageToLand.push(p.stageToLandMs)
      if (typeof p.totalMs === 'number') submitToLand.push(p.totalMs)
      const batchId = typeof p.batchId === 'string' ? p.batchId : ''
      const head = typeof p.head === 'string' ? p.head : ''
      if (typeof p.verifiedToLandMs === 'number') {
        verifiedToLand.push(p.verifiedToLandMs)
      } else if (batchId && head) {
        const lastPass = lastPassByBatchHead.get(`${batchId}:${head}`)
        if (lastPass !== undefined && ev.ts >= lastPass) verifiedToLand.push(ev.ts - lastPass)
      }
      const holdStart = batchId ? holdStartByBatch.get(batchId) : undefined
      if (holdStart !== undefined && ev.ts >= holdStart) {
        estimatedHoldMs += ev.ts - holdStart
        holdStartByBatch.delete(batchId)
      }
    } else if (ev.kind === 'check_auto_reaped') {
      reapedChecks++
      const batchId = typeof p.batchId === 'string' ? p.batchId : ''
      const gate = typeof p.gate === 'string' ? p.gate.trim() : ''
      if (batchId && gate && gate !== 'review') {
        clearHostClaim(p.slotLabel, `gate:${batchId}:${typeof p.head === 'string' ? p.head : ''}:${gate}`)
      }
    } else if (ev.kind === 'candidate_auto_requeued') {
      requeuedCandidates++
    } else if (ev.kind === 'rate_limited') {
      rateLimitedCount++
      const action = typeof p.action === 'string' && p.action ? p.action : 'unknown'
      rateLimitsByAction.set(action, (rateLimitsByAction.get(action) ?? 0) + 1)
    }
  }
  // Include ongoing unresolved holds up to `now`.
  for (const startedAt of holdStartByBatch.values()) {
    if (now >= startedAt) estimatedHoldMs += now - startedAt
  }

  const gateDurationEntries = [...gateDuration.entries()].map(([g, vals]) => [g, percentiles(vals)] as const)
  const gateDurationByGate = Object.fromEntries(gateDurationEntries) as Record<string, PercentileStats>
  const serializeBreakdown = (b: BreakdownBucket) => ({
    runs: b.runs,
    runsWithTimings: b.runsWithTimings,
    runsWithoutTimings: b.runsWithoutTimings,
    overAccountedRuns: b.overAccountedRuns,
    accountedMs: percentiles(b.accounted),
    permitWaitMs: percentiles(b.permitWait),
    unclassifiedWithTimingsMs: percentiles(b.unclassifiedWithTimings),
    uninstrumentedGateMs: percentiles(b.uninstrumentedGate),
  })
  const gateBreakdownByGate = Object.fromEntries(
    [...gateBreakdownMap.entries()].map(([g, b]) => [g, serializeBreakdown(b)] as const),
  )
  const gateBreakdown = {
    ...serializeBreakdown(totalBreakdown),
    byGate: gateBreakdownByGate,
  }

  const rankedFindings: { score: number; text: string }[] = []
  for (const [g, stat] of gateDurationEntries) {
    if (stat.count > 0) {
      const bd = gateBreakdownMap.get(g)
      const timingNote =
        bd && bd.runsWithoutTimings > 0 ? `timings ${bd.runsWithTimings}/${bd.runs}` : undefined
      rankedFindings.push({
        score: stat.p95,
        text: formatLatencyFinding(`${g} gate`, stat, timingNote),
      })
    }
  }
  const stepDurationEntries = [...stepDurations.entries()].map(([step, vals]) => [step, percentiles(vals)] as const)
  const stepDurationByStep = Object.fromEntries(stepDurationEntries) as Record<string, PercentileStats>
  const hostContentionHistory = Object.fromEntries(hostStats.entries())

  const verifiedToLandStats = percentiles(verifiedToLand)
  const stageToAllGatesStats = percentiles(stageToAllGates)
  const dispatchToClaimStats = percentiles(dispatchToClaim)
  for (const [step, stat] of stepDurationEntries) {
    if (stat.count > 0 && stat.p95 > 0 && !PERMIT_TIMING_KEY_RE.test(step)) {
      rankedFindings.push({
        score: stat.p95,
        text: formatLatencyFinding(`step ${step}`, stat),
      })
    }
  }
  if (gateBreakdown.permitWaitMs.count > 0 && gateBreakdown.permitWaitMs.p95 > 0) {
    rankedFindings.push({
      score: gateBreakdown.permitWaitMs.p95,
      text: formatLatencyFinding('host permit wait', gateBreakdown.permitWaitMs),
    })
  }
  if (gateBreakdown.unclassifiedWithTimingsMs.count > 0 && gateBreakdown.unclassifiedWithTimingsMs.p95 > 0) {
    rankedFindings.push({
      score: gateBreakdown.unclassifiedWithTimingsMs.p95,
      text: formatLatencyFinding('unclassified gate overhead', gateBreakdown.unclassifiedWithTimingsMs),
    })
  }
  for (const [host, h] of hostStats.entries()) {
    if (h.peakConcurrent >= 3 || h.contendedClaims > 0) {
      rankedFindings.push({
        score: h.contendedClaims * 60000 + h.peakConcurrent * 30000,
        text: `host ${host} peak ${h.peakConcurrent} concurrent verify jobs (${h.contendedClaims} contended claim(s))`,
      })
    }
  }
  if (cacheSummary.sharedOutputWarnings > 0) {
    rankedFindings.push({
      score: cacheSummary.sharedOutputWarnings * 120000,
      text: `${cacheSummary.sharedOutputWarnings} run(s) reported non-isolated mutable build outputs`,
    })
  }
  if (dispatchToClaimStats.count > 0 && dispatchToClaimStats.p95 > 0) {
    rankedFindings.push({
      score: dispatchToClaimStats.p95,
      text: formatLatencyFinding('dispatch→claim', dispatchToClaimStats),
    })
  }
  if (verifiedToLandStats.count > 0 && verifiedToLandStats.p95 > 0) {
    rankedFindings.push({
      score: verifiedToLandStats.p95,
      text: formatLatencyFinding('single-writer verified→land', verifiedToLandStats),
    })
  }
  if (rateLimitedCount > 0) {
    const topAction = [...rateLimitsByAction.entries()].sort((a, b) => b[1] - a[1])[0]
    rankedFindings.push({
      score: rateLimitedCount * 15000,
      text: `GitHub rate limit hit ${rateLimitedCount} time(s) (top action: ${topAction?.[0] ?? 'unknown'})`,
    })
  }
  if (estimatedHoldMs > 0) {
    rankedFindings.push({
      score: estimatedHoldMs,
      text: `CI/integration hold waited ${formatDuration(estimatedHoldMs)} across ${totalHolds} hold(s)`,
    })
  }
  if (supersededBatches > 0) {
    const topCause = [...wasteByReason.entries()].sort((a, b) => b[1].batches - a[1].batches)[0]
    rankedFindings.push({
      score: wastedChecks * 60000 + supersededBatches * 30000,
      text: `${supersededBatches} batch(es) superseded (${wastedChecks} check(s) invalidated; top cause: ${topCause?.[0] ?? 'unknown'})`,
    })
  }
  rankedFindings.sort((a, b) => b.score - a.score)

  // Strictly separated rolling 60-minute throughput metrics:
  // NEVER conflate GitHub merged PRs, train riders delivered, and direct non-PR landings into one number!
  const cutoff60m = now - 3_600_000
  const events60m: { kind: CoordinationEventKind; ts: number; payload: Record<string, unknown> }[] = []
  for (const r of db
    .prepare(
      'SELECT kind, ts, payload FROM coordination_events WHERE repo=? AND ts >= ? AND ts <= ? ORDER BY id ASC',
    )
    .all(repo, cutoff60m, now)) {
    try {
      events60m.push({
        kind: String(r.kind) as CoordinationEventKind,
        ts: Number(r.ts),
        payload: JSON.parse(String(r.payload)) as Record<string, unknown>,
      })
    } catch {
      // Ignore malformed legacy row.
    }
  }

  let directLandedBatches60m = 0
  let directLandedCandidates60m = 0
  const standaloneGithubMergedKeys60m = new Set<string>()
  let trainBisected60m = 0
  let trainSuperseded60m = 0
  let trainFailed60m = 0
  const trainStageToLand60m: number[] = []
  const trainApproveToLand60m: number[] = []
  const landedTrainsByPullOrId = new Map<string, { riderCount: number; trainPullNumber: number | null }>()

  for (const ev of events60m) {
    if (ev.kind === 'batch_landed') {
      directLandedBatches60m++
      directLandedCandidates60m += Number(ev.payload.size ?? 1)
    } else if (ev.kind === 'github_pr_merged') {
      const prNum = typeof ev.payload.number === 'number' ? ev.payload.number : null
      standaloneGithubMergedKeys60m.add(prNum ? `pr:${prNum}` : `ts:${ev.ts}:${standaloneGithubMergedKeys60m.size}`)
    } else if (ev.kind === 'train_landed') {
      const pullNum = typeof ev.payload.trainPullNumber === 'number' ? ev.payload.trainPullNumber : null
      const trainId = typeof ev.payload.trainId === 'number' ? ev.payload.trainId : null
      const key = pullNum ? `pr:${pullNum}` : trainId ? `id:${trainId}` : `ts:${ev.ts}`
      if (!landedTrainsByPullOrId.has(key)) {
        landedTrainsByPullOrId.set(key, {
          riderCount: Math.max(0, Number(ev.payload.riderCount ?? 0)),
          trainPullNumber: pullNum,
        })
      }
      if (typeof ev.payload.stageToLandMs === 'number' && ev.payload.stageToLandMs >= 0) {
        trainStageToLand60m.push(ev.payload.stageToLandMs)
      }
      if (typeof ev.payload.approveToLandMs === 'number' && ev.payload.approveToLandMs >= 0) {
        trainApproveToLand60m.push(ev.payload.approveToLandMs)
      }
    } else if (ev.kind === 'train_failed') {
      trainFailed60m++
      if (ev.payload.bisected === true) trainBisected60m++
    } else if (ev.kind === 'train_superseded') {
      trainSuperseded60m++
    }
  }

  // Cross-check durable train_runs table so landed trains recorded before telemetry or across restarts
  // are counted exactly once without double-counting events already seen in coordination_events.
  const hasTrainRunsTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='train_runs'").get(),
  )
  if (hasTrainRunsTable) {
    const trainRows = db
      .prepare(
        "SELECT id, payload, updated_at FROM train_runs WHERE repo=? AND state='landed' AND updated_at >= ? AND updated_at <= ?",
      )
      .all(repo, cutoff60m, now) as { id: number; payload: string; updated_at: number }[]
    for (const row of trainRows) {
      try {
        const run = JSON.parse(String(row.payload)) as {
          trainPullNumber?: number | null
          riders?: unknown[]
          landedRiders?: unknown[]
          createdAt?: number
          updatedAt?: number
        }
        const pullNum = typeof run.trainPullNumber === 'number' ? run.trainPullNumber : null
        const key = pullNum ? `pr:${pullNum}` : `id:${Number(row.id)}`
        if (!landedTrainsByPullOrId.has(key)) {
          const riderCount = Array.isArray(run.landedRiders) && run.landedRiders.length
            ? run.landedRiders.length
            : Array.isArray(run.riders)
              ? run.riders.length
              : 0
          landedTrainsByPullOrId.set(key, { riderCount, trainPullNumber: pullNum })
          if (typeof run.createdAt === 'number' && Number(row.updated_at) >= run.createdAt) {
            trainStageToLand60m.push(Number(row.updated_at) - run.createdAt)
          }
        }
      } catch {
        // Ignore malformed legacy row.
      }
    }
  }

  // Exclude any train PR number from standalone count so a train PR can never be double-counted.
  for (const key of landedTrainsByPullOrId.keys()) {
    if (key.startsWith('pr:')) standaloneGithubMergedKeys60m.delete(key)
  }
  const standaloneGithubMergedPulls60m = standaloneGithubMergedKeys60m.size

  const githubMergedTrainPulls60m = landedTrainsByPullOrId.size
  const trainRidersDelivered60m = [...landedTrainsByPullOrId.values()].reduce((s, r) => s + r.riderCount, 0)
  const githubMergedPulls60m = githubMergedTrainPulls60m + standaloneGithubMergedPulls60m
  const rolling60m = {
    windowMinutes: 60 as const,
    githubMergedPulls: githubMergedPulls60m,
    githubMergedTrainPulls: githubMergedTrainPulls60m,
    standaloneGithubMergedPulls: standaloneGithubMergedPulls60m,
    trainRidersDelivered: trainRidersDelivered60m,
    directLandedCandidates: directLandedCandidates60m,
    directLandedBatches: directLandedBatches60m,
    trainAvgBatchSize: githubMergedTrainPulls60m
      ? Number((trainRidersDelivered60m / githubMergedTrainPulls60m).toFixed(2))
      : 0,
    trainFailed: trainFailed60m,
    trainBisected: trainBisected60m,
    trainSuperseded: trainSuperseded60m,
    trainStageToLandMs: percentiles(trainStageToLand60m),
    trainApproveToLandMs: percentiles(trainApproveToLand60m),
    target50PrsPerHour: {
      target: 50 as const,
      metric: 'githubMergedPulls' as const,
      observedGithubMergedPullsPerHour: githubMergedPulls60m,
      gapGithubMergedPulls: Math.max(0, 50 - githubMergedPulls60m),
      meetsTarget: githubMergedPulls60m >= 50,
      observedTrainRidersPerHour: trainRidersDelivered60m,
      directLandedCandidatesExcluded: directLandedCandidates60m,
      directExcludedFromPrTarget: true as const,
      ridersExcludedFromGithubMergeTarget: true as const,
    },
  }

  return {
    repo,
    windowHours: sinceHours,
    eventCount: events.length,
    rolling60m,
    throughput: {
      submitted,
      stagedBatches,
      landedBatches,
      landedCandidates,
      landedRepairs,
      avgBatchSize: landedBatches ? Number((landedCandidates / landedBatches).toFixed(2)) : 0,
      bisectedBatches,
      isolatedCandidates,
    },
    latenciesMs: {
      submitToStage: percentiles(submitToStage),
      stageToFirstGate: percentiles(stageToFirstGate),
      stageToAllGates: stageToAllGatesStats,
      dispatchToClaim: dispatchToClaimStats,
      gateDurationByGate,
      gateBreakdown,
      ...(stepDurationEntries.length ? { stepDurationByStep } : {}),
      verifiedToLand: verifiedToLandStats,
      stageToLand: percentiles(stageToLand),
      submitToLand: percentiles(submitToLand),
    },
    waste: {
      supersededBatches,
      wastedChecks,
      byReason: Object.fromEntries(wasteByReason),
    },
    holds: {
      totalHolds,
      byReason: Object.fromEntries(holdsByReason),
      estimatedHoldMs: Math.round(estimatedHoldMs),
    },
    rateLimits: {
      count: rateLimitedCount,
      byAction: Object.fromEntries(rateLimitsByAction),
    },
    ...(hostStats.size ? { hostContention: hostContentionHistory } : {}),
    ...(cacheSummary.hits ||
    cacheSummary.misses ||
    cacheSummary.partial ||
    cacheSummary.unknown ||
    cacheSummary.isolatedOutputs ||
    cacheSummary.sharedOutputWarnings
      ? { cacheSummary }
      : {}),
    ...(reapedChecks || requeuedCandidates
      ? { autoRecovered: { reapedChecks, requeuedCandidates } }
      : {}),
    bottlenecks: rankedFindings.slice(0, 5).map((f) => f.text),
    ...(limit > 0 ? { recentEvents: events.slice(-limit) } : {}),
  }
}

export const WAKE_EVENT_KINDS = [
  'main_failed',
  'main_recovered',
  'slot_released',
  'approval_arrived',
  'repair_audit_arrived',
  'batch_landed',
] as const

export type WakeEventKind = (typeof WAKE_EVENT_KINDS)[number]

export type WakeEventRecord = {
  id: number
  repo: string
  kind: WakeEventKind
  ts: number
  detail: Record<string, string | number | boolean>
}

export type ExternalOrchestratorState = 'active' | 'paused' | 'cleared' | 'disconnected'

export const WAKE_CONSUMER_STALE_MS = 120_000
const WAKE_CONSUMER_FUTURE_SKEW_MS = 30_000

export type OrchestratorConsumerHeartbeat = {
  repo: string
  consumerId: string
  state: 'active' | 'stopped'
  lastSeenAt: number
  lastEventId: number
}

export type ObservedOrchestratorConsumer = {
  observable: boolean
  connected: boolean
  liveness: 'live' | 'stale' | 'stopped' | 'none' | 'unknown'
  ageMs?: number
  staleAfterMs: number
  consumer?: OrchestratorConsumerHeartbeat
}

const allowedWakeEventKinds = new Set<string>(WAKE_EVENT_KINDS)
const safeConsumerIdRe = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const safeSha40Re = /^[a-f0-9]{40}$/i
const safeDetailKeyRe = /^[a-z][a-zA-Z0-9_]{0,31}$/
// Preserve GitHub App `[bot]` logins and safe labels while blocking leading-slash / home / Windows / traversal paths.
const safeDetailStrRe = /^[a-zA-Z0-9@][a-zA-Z0-9._:@/#\[\] -]{0,79}$/
const unsafePathPrefixRe = /^(?:\/|~\/|[a-zA-Z]:[\\/])/

function sanitizeWakeDetail(
  detail: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return {}
  const out: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [k, v] of Object.entries(detail)) {
    if (count >= 12 || !safeDetailKeyRe.test(k)) continue
    if (typeof v === 'boolean') {
      out[k] = v
      count++
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
      count++
    } else if (typeof v === 'string') {
      const trimmed = v.trim().slice(0, 80)
      if (
        trimmed &&
        !unsafePathPrefixRe.test(trimmed) &&
        !trimmed.includes('..') &&
        !trimmed.includes('\\') &&
        safeDetailStrRe.test(trimmed)
      ) {
        out[k] = trimmed
        count++
      }
    }
  }
  return out
}

export function ensureWakeEventsTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS wake_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    kind TEXT NOT NULL,
    ts INTEGER NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wake_events_repo_id ON wake_events(repo, id);
  CREATE TABLE IF NOT EXISTS queue_changes(repo TEXT PRIMARY KEY, revision INTEGER NOT NULL);`)
}

// Record a durable, sanitized coordination wake event in SQLite, advance `queue_changes` so
// cursor-based waiters (`bakery_wait`) wake immediately, and trigger `wakeCoordinator()`.
// Pass `emitWake: false` when called inside an outer SQLite transaction and call `wakeCoordinator()` after COMMIT.
export function recordWakeEvent(
  db: DatabaseSync,
  repository: string,
  kind: WakeEventKind,
  detail?: Record<string, unknown>,
  options?: { now?: number; wakeFile?: string; emitWake?: boolean },
): WakeEventRecord | null {
  if (!allowedWakeEventKinds.has(kind)) return null
  const repo = repository.toLowerCase()
  const ts = options?.now ?? Date.now()
  const cleanDetail = sanitizeWakeDetail(detail)
  if (options?.emitWake !== false) {
    ensureWakeEventsTable(db)
  }
  const inserted = db
    .prepare('INSERT INTO wake_events(repo, kind, ts, payload) VALUES(?, ?, ?, ?)')
    .run(repo, kind, ts, JSON.stringify(cleanDetail))
  const id = Number(inserted.lastInsertRowid)
  db.prepare(
    'INSERT INTO queue_changes VALUES(?, 1) ON CONFLICT(repo) DO UPDATE SET revision=revision+1',
  ).run(repo)
  db.prepare(
    `DELETE FROM wake_events
     WHERE repo=? AND id NOT IN (
       SELECT id FROM wake_events WHERE repo=? ORDER BY id DESC LIMIT 500
     )`,
  ).run(repo, repo)
  if (options?.emitWake !== false) {
    try {
      wakeCoordinator(options?.wakeFile)
    } catch {
      // Best-effort wakeup signal.
    }
  }
  return { id, repo, kind, ts, detail: cleanDetail }
}

// Strictly read-only query over wake_events (never creates tables or mutates SQLite).
// Returns lossless page cursor `lastEventId` (last returned event ID when events are returned,
// or MAX(id) when empty) plus `latestEventId` and `hasMore` so paginated consumers never skip events.
export function readWakeEvents(
  db: DatabaseSync,
  repository: string,
  options?: { afterId?: number; limit?: number },
): { events: WakeEventRecord[]; lastEventId: number; latestEventId: number; hasMore: boolean } {
  const repo = repository.toLowerCase()
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wake_events'").get(),
  )
  if (!hasTable) return { events: [], lastEventId: 0, latestEventId: 0, hasMore: false }
  const afterId =
    typeof options?.afterId === 'number' && Number.isSafeInteger(options.afterId) && options.afterId >= 0
      ? options.afterId
      : 0
  const limit = Math.max(1, Math.min(100, options?.limit ?? 50))
  const latestRow = db
    .prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM wake_events WHERE repo=?')
    .get(repo) as { maxId: number } | undefined
  const latestEventId = Number(latestRow?.maxId ?? 0)
  const rows = db
    .prepare('SELECT id, kind, ts, payload FROM wake_events WHERE repo=? AND id>? ORDER BY id ASC LIMIT ?')
    .all(repo, afterId, limit) as { id: number; kind: string; ts: number; payload: string }[]
  const events: WakeEventRecord[] = []
  for (const row of rows) {
    if (!allowedWakeEventKinds.has(row.kind)) continue
    let detail: Record<string, string | number | boolean> = {}
    try {
      detail = sanitizeWakeDetail(JSON.parse(String(row.payload)) as Record<string, unknown>)
    } catch {
      detail = {}
    }
    events.push({
      id: Number(row.id),
      repo,
      kind: row.kind as WakeEventKind,
      ts: Number(row.ts),
      detail,
    })
  }
  const pageEndId = events.length ? events[events.length - 1].id : latestEventId
  return {
    events,
    lastEventId: pageEndId,
    latestEventId,
    hasMore: events.length > 0 && pageEndId < latestEventId,
  }
}

function ensureObservedAuthorityTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS observed_authority_proofs (
    repo TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`)
}

// Atomically detect newly verified independent PR approvals / repair audits (exact PR number + head SHA)
// under BEGIN IMMEDIATE and emit durable `approval_arrived` / `repair_audit_arrived` wake events once per
// unique (number, head), firing `wakeCoordinator()` only after COMMIT.
export function recordObservedAuthorityEvents(
  db: DatabaseSync,
  repository: string,
  verified: {
    approvals?: readonly { number: number; head: string; actor: string }[]
    repairAudits?: readonly { number: number; head: string; actor: string }[]
  },
  options?: { now?: number; wakeFile?: string },
): WakeEventRecord[] {
  const repo = repository.toLowerCase()
  const now = options?.now ?? Date.now()
  ensureObservedAuthorityTable(db)
  ensureWakeEventsTable(db)
  const emitted: WakeEventRecord[] = []
  db.exec('BEGIN IMMEDIATE')
  try {
    const row = db
      .prepare('SELECT payload FROM observed_authority_proofs WHERE repo=?')
      .get(repo) as { payload: string } | undefined
    let seenApprovals: string[] = []
    let seenRepairAudits: string[] = []
    if (row) {
      try {
        const parsed = JSON.parse(String(row.payload)) as {
          approvals?: unknown
          repairAudits?: unknown
        }
        if (Array.isArray(parsed.approvals)) {
          seenApprovals = parsed.approvals.filter((s): s is string => typeof s === 'string').slice(-200)
        }
        if (Array.isArray(parsed.repairAudits)) {
          seenRepairAudits = parsed.repairAudits.filter((s): s is string => typeof s === 'string').slice(-200)
        }
      } catch {
        seenApprovals = []
        seenRepairAudits = []
      }
    }
    const approvalSet = new Set(seenApprovals)
    const repairSet = new Set(seenRepairAudits)
    let mutated = false
    for (const a of verified.approvals ?? []) {
      if (!Number.isSafeInteger(a.number) || a.number <= 0 || !safeSha40Re.test(a.head) || !a.actor?.trim()) continue
      const key = `${a.number}:${a.head.toLowerCase()}`
      if (approvalSet.has(key)) continue
      approvalSet.add(key)
      seenApprovals.push(key)
      mutated = true
      const ev = recordWakeEvent(
        db,
        repo,
        'approval_arrived',
        { number: a.number, head: a.head.slice(0, 12).toLowerCase(), actor: a.actor.trim().slice(0, 64) },
        { ...options, emitWake: false },
      )
      if (ev) emitted.push(ev)
    }
    for (const r of verified.repairAudits ?? []) {
      if (!Number.isSafeInteger(r.number) || r.number <= 0 || !safeSha40Re.test(r.head) || !r.actor?.trim()) continue
      const key = `${r.number}:${r.head.toLowerCase()}`
      if (repairSet.has(key)) continue
      repairSet.add(key)
      seenRepairAudits.push(key)
      mutated = true
      const ev = recordWakeEvent(
        db,
        repo,
        'repair_audit_arrived',
        { number: r.number, head: r.head.slice(0, 12).toLowerCase(), actor: r.actor.trim().slice(0, 64) },
        { ...options, emitWake: false },
      )
      if (ev) emitted.push(ev)
    }
    if (mutated || !row) {
      db.prepare(
        `INSERT INTO observed_authority_proofs(repo, payload, updated_at)
         VALUES(?, ?, ?)
         ON CONFLICT(repo) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
      ).run(
        repo,
        JSON.stringify({
          approvals: seenApprovals.slice(-200),
          repairAudits: seenRepairAudits.slice(-200),
        }),
        now,
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback error.
    }
    throw error
  }
  if (emitted.length) {
    try {
      wakeCoordinator(options?.wakeFile)
    } catch {
      // Best-effort post-commit wakeup.
    }
  }
  return emitted
}

function ensureOrchestratorConsumerTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS orchestrator_consumers (
    repo TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`)
}

export function isValidConsumerId(consumerId: string): boolean {
  return safeConsumerIdRe.test(consumerId.trim())
}

// Record a non-secret heartbeat for an approved external orchestrator event consumer subscribed
// to `bakery_wait` / `bakery events --consumer <id>`. Never stores credentials, thread IDs, or private paths.
export function recordOrchestratorConsumerHeartbeat(
  db: DatabaseSync,
  repository: string,
  consumerId: string,
  options?: { state?: 'active' | 'stopped'; lastEventId?: number; now?: number },
): OrchestratorConsumerHeartbeat {
  const cleanId = consumerId.trim()
  if (!safeConsumerIdRe.test(cleanId)) {
    throw Error('Invalid orchestrator consumerId; use 1-64 alphanumeric, dot, dash, or underscore characters.')
  }
  const repo = repository.toLowerCase()
  const now = options?.now ?? Date.now()
  const state = options?.state === 'stopped' ? 'stopped' : 'active'
  const lastEventId =
    typeof options?.lastEventId === 'number' && Number.isSafeInteger(options.lastEventId) && options.lastEventId >= 0
      ? options.lastEventId
      : 0
  ensureOrchestratorConsumerTable(db)
  const record: OrchestratorConsumerHeartbeat = {
    repo,
    consumerId: cleanId,
    state,
    lastSeenAt: now,
    lastEventId,
  }
  db.prepare(
    `INSERT INTO orchestrator_consumers(repo, payload, updated_at)
     VALUES(?, ?, ?)
     ON CONFLICT(repo) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
  ).run(repo, JSON.stringify(record), now)
  return record
}

export function readOrchestratorConsumerHeartbeat(
  db: DatabaseSync,
  repository: string,
  options?: { now?: number; staleAfterMs?: number },
): ObservedOrchestratorConsumer {
  const repo = repository.toLowerCase()
  const now = options?.now ?? Date.now()
  const staleAfterMs = options?.staleAfterMs ?? WAKE_CONSUMER_STALE_MS
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestrator_consumers'").get(),
  )
  if (!hasTable) {
    return { observable: true, connected: false, liveness: 'none', staleAfterMs }
  }
  const row = db.prepare('SELECT payload FROM orchestrator_consumers WHERE repo=?').get(repo) as
    | { payload: string }
    | undefined
  if (!row) {
    return { observable: true, connected: false, liveness: 'none', staleAfterMs }
  }
  try {
    const parsed = JSON.parse(String(row.payload)) as Partial<OrchestratorConsumerHeartbeat>
    if (
      !parsed ||
      parsed.repo !== repo ||
      typeof parsed.consumerId !== 'string' ||
      !safeConsumerIdRe.test(parsed.consumerId) ||
      (parsed.state !== 'active' && parsed.state !== 'stopped') ||
      typeof parsed.lastSeenAt !== 'number' ||
      !Number.isFinite(parsed.lastSeenAt)
    ) {
      return { observable: true, connected: false, liveness: 'none', staleAfterMs }
    }
    if (parsed.lastSeenAt - now > WAKE_CONSUMER_FUTURE_SKEW_MS) {
      return { observable: true, connected: false, liveness: 'unknown', staleAfterMs }
    }
    const ageMs = Math.max(0, now - parsed.lastSeenAt)
    const stale = now - parsed.lastSeenAt > staleAfterMs
    const liveness: ObservedOrchestratorConsumer['liveness'] =
      parsed.state === 'stopped' ? 'stopped' : stale ? 'stale' : 'live'
    return {
      observable: true,
      connected: liveness === 'live',
      liveness,
      ageMs,
      staleAfterMs,
      consumer: {
        repo,
        consumerId: parsed.consumerId,
        state: parsed.state,
        lastSeenAt: parsed.lastSeenAt,
        lastEventId:
          typeof parsed.lastEventId === 'number' && Number.isSafeInteger(parsed.lastEventId) && parsed.lastEventId >= 0
            ? parsed.lastEventId
            : 0,
      },
    }
  } catch {
    return { observable: true, connected: false, liveness: 'none', staleAfterMs }
  }
}

// Read-only observation from local coordination.sqlite without creating or mutating any DB file.
export function readLocalOrchestratorConsumerHeartbeat(
  repository: string,
  options?: { db?: DatabaseSync | null; dbPath?: string; now?: number; staleAfterMs?: number },
): ObservedOrchestratorConsumer {
  const staleAfterMs = options?.staleAfterMs ?? WAKE_CONSUMER_STALE_MS
  if (options?.db) {
    return readOrchestratorConsumerHeartbeat(options.db, repository, { now: options.now, staleAfterMs })
  }
  const dbPath = options?.dbPath ?? join(dataDir, 'coordination.sqlite')
  if (!existsSync(dbPath)) {
    return { observable: false, connected: false, liveness: 'unknown', staleAfterMs }
  }
  let localDb: DatabaseSync | null = null
  try {
    localDb = new DatabaseSync(dbPath, { readOnly: true })
    localDb.exec('PRAGMA busy_timeout=5000')
    return readOrchestratorConsumerHeartbeat(localDb, repository, { now: options?.now, staleAfterMs })
  } catch {
    return { observable: false, connected: false, liveness: 'unknown', staleAfterMs }
  } finally {
    try {
      localDb?.close()
    } catch {
      // Ignore close error.
    }
  }
}

export type GithubWorkflowRunInput = {
  id: number
  name?: string | null
  path?: string | null
  head_sha?: string | null
  status?: string | null
  conclusion?: string | null
  run_attempt?: number | null
  created_at?: string | null
  run_started_at?: string | null
  updated_at?: string | null
  html_url?: string | null
}

export type GithubJobStepInput = {
  name?: string | null
  number?: number | null
  status?: string | null
  conclusion?: string | null
  started_at?: string | null
  completed_at?: string | null
}

export type GithubWorkflowJobInput = {
  id: number
  name?: string | null
  status?: string | null
  conclusion?: string | null
  created_at?: string | null
  started_at?: string | null
  completed_at?: string | null
  steps?: readonly GithubJobStepInput[] | null
}

export type GithubPushStepTiming = {
  name: string
  number: number
  status: string
  conclusion: string | null
  durationMs: number
  inProgress: boolean
}

export type GithubPushCriticalJob = {
  jobId: number
  jobName: string
  status: string
  conclusion: string | null
  inProgress: boolean
  queueWaitMs: number
  executionMs: number
  totalMs: number
  runCreatedToJobEndMs: number
  activeStep?: GithubPushStepTiming
  slowestStep?: GithubPushStepTiming
  topSteps: GithubPushStepTiming[]
}

export type GithubPushWorkflowRunSummary = {
  runId: number
  workflow: string
  workflowPath: string | null
  required: boolean
  status: string
  conclusion: string | null
  inProgress: boolean
  runAttempt: number
  createdAt: number
  startedAt: number | null
  completedAt: number | null
  queueWaitMs: number
  executionMs: number
  totalMs: number
  jobsCount: number | null
  inProgressJobsCount: number | null
  criticalJob?: GithubPushCriticalJob
  activeBlockingJob?: GithubPushCriticalJob
  url?: string
}

export type GithubActiveMainWait = {
  sha: string
  issues: number[]
  totalWorkflows: number
  passedWorkflows: number
  inProgressWorkflows: number
  failedOrCancelledWorkflows: number
  elapsedMs: number
  longestBlockingWorkflow: {
    runId: number
    workflow: string
    workflowPath: string | null
    required: boolean
    elapsedMs: number
    queueWaitMs: number
    executionMs: number
    inProgressJobsCount: number | null
    longestBlockingJob?: GithubPushCriticalJob
  }
  parallelLocalVerificationAllowed: boolean
}

export type GithubPushShaSummary = {
  sha: string
  issues: number[]
  runCount: number
  passedRuns: number
  inProgressRuns: number
  completedRuns: number
  failedOrCancelledRuns: number
  firstCreatedAt: number
  lastEndedAt: number
  shaWallClockMs: number
  maxQueueWaitMs: number
  maxExecutionMs: number
  maxTotalMs: number
  criticalWorkflow?: {
    runId: number
    workflow: string
    workflowPath: string | null
    status: string
    conclusion: string | null
    inProgress: boolean
    queueWaitMs: number
    executionMs: number
    totalMs: number
    criticalJob?: GithubPushCriticalJob
  }
  activeBlockingWorkflow?: {
    runId: number
    workflow: string
    workflowPath: string | null
    required: boolean
    status: string
    conclusion: string | null
    inProgress: true
    queueWaitMs: number
    executionMs: number
    totalMs: number
    inProgressJobsCount: number | null
    activeBlockingJob?: GithubPushCriticalJob
  }
  workflows: GithubPushWorkflowRunSummary[]
}

export type GithubPushWorkflowAggregate = {
  workflow: string
  workflowPath: string | null
  required: boolean
  count: number
  inProgress: number
  completed: number
  failedOrCancelled: number
  queueWaitMs: PercentileStats
  executionMs: PercentileStats
  totalMs: PercentileStats
  criticalJobQueueWaitMs?: PercentileStats
  criticalJobExecutionMs?: PercentileStats
  slowestJobName?: string
  slowestJobMaxMs?: number
  slowestStepName?: string
  slowestStepMaxMs?: number
}

export type GithubPushSlowJobSummary = {
  workflow: string
  jobName: string
  count: number
  inProgressCount: number
  queueWaitMs: PercentileStats
  executionMs: PercentileStats
  totalMs: PercentileStats
}

export type GithubPushSlowStepSummary = {
  workflow: string
  jobName: string
  stepName: string
  count: number
  inProgressCount: number
  durationMs: PercentileStats
}

export type GithubPushCiTelemetry = {
  observable: boolean
  reason?: 'unauthenticated' | 'offline' | 'rate_limited' | 'github_unavailable' | 'no_target_branch'
  branch?: string
  windowHours: number
  truncated?: boolean
  jobsPartial?: boolean
  separationNote: string
  summary: {
    shasObserved: number
    runsObserved: number
    inProgressRuns: number
    completedRuns: number
    failedOrCancelledRuns: number
    jobsInspected: number
    shaWallClockMs: PercentileStats
    runQueueWaitMs: PercentileStats
    runExecutionMs: PercentileStats
    runTotalMs: PercentileStats
    criticalJobQueueWaitMs: PercentileStats
    criticalJobExecutionMs: PercentileStats
    criticalJobTotalMs: PercentileStats
  }
  byWorkflow: Record<string, GithubPushWorkflowAggregate>
  bySha: GithubPushShaSummary[]
  activeMainWait?: GithubActiveMainWait
  topSlowJobs: GithubPushSlowJobSummary[]
  topSlowSteps: GithubPushSlowStepSummary[]
  bottlenecks: string[]
}

const PUSH_CI_SEPARATION_NOTE =
  'Strictly separated from local fleet gate durations (latenciesMs.gateDurationByGate) and local single-writer holds (holds); read-only GitHub Actions push telemetry.'

const EMPTY_PERCENTILES: PercentileStats = { count: 0, p50: 0, p95: 0, max: 0, total: 0 }

export function unavailableGithubPushCi(
  windowHours: number,
  reason: NonNullable<GithubPushCiTelemetry['reason']>,
  branch?: string,
): GithubPushCiTelemetry {
  return {
    observable: false,
    reason,
    ...(branch ? { branch } : {}),
    windowHours,
    separationNote: PUSH_CI_SEPARATION_NOTE,
    summary: {
      shasObserved: 0,
      runsObserved: 0,
      inProgressRuns: 0,
      completedRuns: 0,
      failedOrCancelledRuns: 0,
      jobsInspected: 0,
      shaWallClockMs: { ...EMPTY_PERCENTILES },
      runQueueWaitMs: { ...EMPTY_PERCENTILES },
      runExecutionMs: { ...EMPTY_PERCENTILES },
      runTotalMs: { ...EMPTY_PERCENTILES },
      criticalJobQueueWaitMs: { ...EMPTY_PERCENTILES },
      criticalJobExecutionMs: { ...EMPTY_PERCENTILES },
      criticalJobTotalMs: { ...EMPTY_PERCENTILES },
    },
    byWorkflow: {},
    bySha: [],
    topSlowJobs: [],
    topSlowSteps: [],
    bottlenecks: [],
  }
}

function parseIsoMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function sanitizeTelemetryName(raw: string | null | undefined, fallback: string, maxLen = 120): string {
  const clean = (raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
  return clean || fallback
}

function normalizeWorkflowPathKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
  return clean || null
}

function sanitizeGithubUrl(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return /^https:\/\/github\.com\/[a-z0-9._-]+\/[a-z0-9._-]+\/actions\/runs\/\d+$/i.test(trimmed)
    ? trimmed
    : undefined
}

const QUEUED_RUN_STATUSES = new Set(['queued', 'waiting', 'requested', 'pending'])
const FAILED_OR_CANCELLED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'])

// Pure deterministic aggregator for per-SHA GitHub push workflow latency (created -> started -> completed/now)
// and per-job / per-step critical path diagnostics. Completely repo-agnostic and strictly separated from
// local fleet gate metrics and writer holds.
export function summarizeGithubPushCi(input: {
  branch: string
  windowHours: number
  now?: number
  mainSha?: string
  mainShaObservedAt?: number
  runs: readonly GithubWorkflowRunInput[]
  jobsByRunId?: ReadonlyMap<number, readonly GithubWorkflowJobInput[]>
  requiredWorkflows?: readonly string[]
  issuesBySha?: ReadonlyMap<string, readonly number[]>
  truncated?: boolean
  jobsPartial?: boolean
}): GithubPushCiTelemetry {
  const now = input.now ?? Date.now()
  const requiredSet = new Set(
    (input.requiredWorkflows ?? [])
      .map((w) => normalizeWorkflowPathKey(w)?.toLowerCase())
      .filter((w): w is string => Boolean(w)),
  )

  const runQueueWaits: number[] = []
  const runExecutions: number[] = []
  const runTotals: number[] = []
  const critJobQueueWaits: number[] = []
  const critJobExecutions: number[] = []
  const critJobTotals: number[] = []
  let jobsInspected = 0

  type JobAgg = {
    workflow: string
    jobName: string
    queueWaits: number[]
    executions: number[]
    totals: number[]
    inProgressCount: number
  }
  type StepAgg = {
    workflow: string
    jobName: string
    stepName: string
    durations: number[]
    inProgressCount: number
  }
  const jobAggs = new Map<string, JobAgg>()
  const stepAggs = new Map<string, StepAgg>()

  type WorkflowBucket = {
    workflow: string
    workflowPath: string | null
    required: boolean
    count: number
    inProgress: number
    completed: number
    failedOrCancelled: number
    queueWaits: number[]
    executions: number[]
    totals: number[]
    critJobQueueWaits: number[]
    critJobExecutions: number[]
    slowestJobName?: string
    slowestJobMaxMs: number
    slowestStepName?: string
    slowestStepMaxMs: number
  }
  const workflowBuckets = new Map<string, WorkflowBucket>()
  const shaGroups = new Map<string, GithubPushWorkflowRunSummary[]>()

  let inProgressRuns = 0
  let completedRuns = 0
  let failedOrCancelledRuns = 0

  for (const run of input.runs) {
    if (!Number.isSafeInteger(run.id) || run.id <= 0) continue
    const sha = typeof run.head_sha === 'string' ? run.head_sha.trim().toLowerCase() : ''
    if (!/^[a-f0-9]{40}$/.test(sha)) continue
    const createdAt = parseIsoMs(run.created_at)
    if (createdAt === null) continue

    const status = sanitizeTelemetryName(run.status, 'unknown', 32).toLowerCase()
    const conclusion = run.conclusion ? sanitizeTelemetryName(run.conclusion, '', 32).toLowerCase() || null : null
    const inProgress = status !== 'completed'
    const isQueuedOnly = QUEUED_RUN_STATUSES.has(status)
    const runAttempt =
      typeof run.run_attempt === 'number' && Number.isInteger(run.run_attempt) && run.run_attempt > 0
        ? run.run_attempt
        : 1
    const workflowPath = normalizeWorkflowPathKey(run.path)
    const workflow = sanitizeTelemetryName(run.name, workflowPath ?? `workflow-${run.id}`)
    const required = Boolean(
      (workflowPath && requiredSet.has(workflowPath.toLowerCase())) ||
        requiredSet.has(workflow.toLowerCase()),
    )

    const rawJobs = input.jobsByRunId?.get(run.id)
    const parsedRunStart = isQueuedOnly ? null : parseIsoMs(run.run_started_at)
    let minJobCreatedMs: number | null = null
    if (rawJobs) {
      for (const job of rawJobs) {
        const jc = parseIsoMs(job.created_at)
        if (jc !== null && (minJobCreatedMs === null || jc < minJobCreatedMs)) minJobCreatedMs = jc
      }
    }
    // For re-runs (`run_attempt > 1`), GitHub keeps `run.created_at` pinned to attempt 1 while jobs
    // reflect the latest attempt (`filter=latest`). Anchor attempt timing to the latest attempt's
    // earliest job creation (or `run_started_at`) so inter-attempt idle delay never fabricates runner queue wait.
    const effectiveCreatedAt =
      runAttempt > 1 ? (minJobCreatedMs ?? parsedRunStart ?? createdAt) : createdAt
    let criticalJob: GithubPushCriticalJob | undefined
    let activeBlockingJob: GithubPushCriticalJob | undefined
    let inProgressJobsCount: number | null = null
    let maxCompletedJobEndMs: number | null = null
    let allJobsCompleted = false

    if (rawJobs) {
      jobsInspected += rawJobs.length
      allJobsCompleted = rawJobs.length > 0 && rawJobs.every((j) => (j.status ?? '').toLowerCase() === 'completed')
      const evaluatedJobs: GithubPushCriticalJob[] = []
      for (const job of rawJobs) {
        if (!Number.isSafeInteger(job.id) || job.id <= 0) continue
        const jobStatus = sanitizeTelemetryName(job.status, 'unknown', 32).toLowerCase()
        const jobConclusion = job.conclusion ? sanitizeTelemetryName(job.conclusion, '', 32).toLowerCase() || null : null
        const jobInProgress = jobStatus !== 'completed'
        const jobQueuedOnly = QUEUED_RUN_STATUSES.has(jobStatus)
        const jobName = sanitizeTelemetryName(job.name, `job-${job.id}`)
        const jobCreatedMs = parseIsoMs(job.created_at) ?? effectiveCreatedAt
        const jobStartedMs = jobQueuedOnly ? null : parseIsoMs(job.started_at)
        const jobCompletedMs = !jobInProgress ? parseIsoMs(job.completed_at) : null
        if (jobCompletedMs !== null && (maxCompletedJobEndMs === null || jobCompletedMs > maxCompletedJobEndMs)) {
          maxCompletedJobEndMs = jobCompletedMs
        }
        const jobEffectiveEndMs = jobCompletedMs ?? now
        const skippedWithoutStart = jobStartedMs === null && jobConclusion === 'skipped'
        const jobQueueWaitMs = skippedWithoutStart
          ? 0
          : jobStartedMs !== null
            ? Math.max(0, jobStartedMs - jobCreatedMs)
            : Math.max(0, jobEffectiveEndMs - jobCreatedMs)
        const jobExecutionMs =
          jobStartedMs !== null ? Math.max(0, jobEffectiveEndMs - jobStartedMs) : 0
        const jobTotalMs = skippedWithoutStart ? 0 : Math.max(0, jobEffectiveEndMs - jobCreatedMs)
        const runCreatedToJobEndMs = skippedWithoutStart ? 0 : Math.max(0, jobEffectiveEndMs - effectiveCreatedAt)

        const jKey = `${workflow}::${jobName}`
        let jAgg = jobAggs.get(jKey)
        if (!jAgg) {
          jAgg = { workflow, jobName, queueWaits: [], executions: [], totals: [], inProgressCount: 0 }
          jobAggs.set(jKey, jAgg)
        }
        jAgg.queueWaits.push(jobQueueWaitMs)
        jAgg.executions.push(jobExecutionMs)
        jAgg.totals.push(jobTotalMs)
        if (jobInProgress) jAgg.inProgressCount++

        const stepTimings: GithubPushStepTiming[] = []
        for (const step of job.steps ?? []) {
          const stepStartMs = parseIsoMs(step.started_at)
          if (stepStartMs === null) continue
          const stepStatus = sanitizeTelemetryName(step.status, 'unknown', 32).toLowerCase()
          const stepConclusion = step.conclusion
            ? sanitizeTelemetryName(step.conclusion, '', 32).toLowerCase() || null
            : null
          const stepInProgress = stepStatus !== 'completed'
          const stepEndMs = !stepInProgress
            ? parseIsoMs(step.completed_at) ?? jobCompletedMs ?? stepStartMs
            : stepStatus === 'in_progress'
              ? now
              : null
          if (stepEndMs === null) continue
          const durationMs = Math.max(0, stepEndMs - stepStartMs)
          const stepName = sanitizeTelemetryName(step.name, `step-${step.number ?? 0}`)
          const stepNum =
            typeof step.number === 'number' && Number.isInteger(step.number) && step.number >= 0
              ? step.number
              : 0
          stepTimings.push({
            name: stepName,
            number: stepNum,
            status: stepStatus,
            conclusion: stepConclusion,
            durationMs,
            inProgress: stepInProgress,
          })
          const sKey = `${workflow}::${jobName}::${stepName}`
          let sAgg = stepAggs.get(sKey)
          if (!sAgg) {
            sAgg = { workflow, jobName, stepName, durations: [], inProgressCount: 0 }
            stepAggs.set(sKey, sAgg)
          }
          sAgg.durations.push(durationMs)
          if (stepInProgress) sAgg.inProgressCount++
        }
        stepTimings.sort((a, b) => b.durationMs - a.durationMs || a.number - b.number)
        const activeStep = stepTimings.find((s) => s.inProgress)

        evaluatedJobs.push({
          jobId: job.id,
          jobName,
          status: jobStatus,
          conclusion: jobConclusion,
          inProgress: jobInProgress,
          queueWaitMs: Math.round(jobQueueWaitMs),
          executionMs: Math.round(jobExecutionMs),
          totalMs: Math.round(jobTotalMs),
          runCreatedToJobEndMs: Math.round(runCreatedToJobEndMs),
          ...(activeStep ? { activeStep } : {}),
          ...(stepTimings[0] ? { slowestStep: stepTimings[0] } : {}),
          topSteps: stepTimings.slice(0, 3),
        })
      }

      if (evaluatedJobs.length) {
        evaluatedJobs.sort(
          (a, b) =>
            b.runCreatedToJobEndMs - a.runCreatedToJobEndMs ||
            b.totalMs - a.totalMs ||
            b.executionMs - a.executionMs ||
            a.jobName.localeCompare(b.jobName),
        )
        criticalJob = evaluatedJobs[0]
        critJobQueueWaits.push(criticalJob.queueWaitMs)
        critJobExecutions.push(criticalJob.executionMs)
        critJobTotals.push(criticalJob.totalMs)
      }
      const liveJobs = evaluatedJobs
        .filter((j) => j.inProgress)
        .sort((a, b) => b.totalMs - a.totalMs || b.executionMs - a.executionMs || a.jobName.localeCompare(b.jobName))
      inProgressJobsCount = liveJobs.length
      activeBlockingJob = liveJobs[0]
    }

    const completedAt = !inProgress
      ? (allJobsCompleted && maxCompletedJobEndMs !== null ? maxCompletedJobEndMs : parseIsoMs(run.updated_at)) ?? now
      : null
    const effectiveEndMs = completedAt ?? now
    const runSkippedWithoutStart = parsedRunStart === null && conclusion === 'skipped'
    const queueWaitMs = runSkippedWithoutStart
      ? 0
      : parsedRunStart !== null
        ? Math.max(0, parsedRunStart - effectiveCreatedAt)
        : Math.max(0, effectiveEndMs - effectiveCreatedAt)
    const executionMs = parsedRunStart !== null ? Math.max(0, effectiveEndMs - parsedRunStart) : 0
    const totalMs = runSkippedWithoutStart ? 0 : Math.max(0, effectiveEndMs - effectiveCreatedAt)

    runQueueWaits.push(queueWaitMs)
    runExecutions.push(executionMs)
    runTotals.push(totalMs)
    if (inProgress) inProgressRuns++
    else completedRuns++
    const failedOrCancelled = Boolean(conclusion && FAILED_OR_CANCELLED_CONCLUSIONS.has(conclusion))
    if (failedOrCancelled) failedOrCancelledRuns++

    const url = sanitizeGithubUrl(run.html_url)
    const summaryRow: GithubPushWorkflowRunSummary = {
      runId: run.id,
      workflow,
      workflowPath,
      required,
      status,
      conclusion,
      inProgress,
      runAttempt,
      createdAt: effectiveCreatedAt,
      startedAt: parsedRunStart,
      completedAt,
      queueWaitMs: Math.round(queueWaitMs),
      executionMs: Math.round(executionMs),
      totalMs: Math.round(totalMs),
      jobsCount: rawJobs ? rawJobs.length : null,
      inProgressJobsCount,
      ...(criticalJob ? { criticalJob } : {}),
      ...(activeBlockingJob ? { activeBlockingJob } : {}),
      ...(url ? { url } : {}),
    }

    const shaList = shaGroups.get(sha) ?? []
    shaList.push(summaryRow)
    shaGroups.set(sha, shaList)

    const wfKey = workflowPath ?? workflow
    let bucket = workflowBuckets.get(wfKey)
    if (!bucket) {
      bucket = {
        workflow,
        workflowPath,
        required,
        count: 0,
        inProgress: 0,
        completed: 0,
        failedOrCancelled: 0,
        queueWaits: [],
        executions: [],
        totals: [],
        critJobQueueWaits: [],
        critJobExecutions: [],
        slowestJobMaxMs: -1,
        slowestStepMaxMs: -1,
      }
      workflowBuckets.set(wfKey, bucket)
    }
    bucket.count++
    if (inProgress) bucket.inProgress++
    else bucket.completed++
    if (failedOrCancelled) bucket.failedOrCancelled++
    bucket.queueWaits.push(queueWaitMs)
    bucket.executions.push(executionMs)
    bucket.totals.push(totalMs)
    if (criticalJob) {
      bucket.critJobQueueWaits.push(criticalJob.queueWaitMs)
      bucket.critJobExecutions.push(criticalJob.executionMs)
      if (criticalJob.totalMs > bucket.slowestJobMaxMs) {
        bucket.slowestJobMaxMs = criticalJob.totalMs
        bucket.slowestJobName = criticalJob.jobName
      }
      if (criticalJob.slowestStep && criticalJob.slowestStep.durationMs > bucket.slowestStepMaxMs) {
        bucket.slowestStepMaxMs = criticalJob.slowestStep.durationMs
        bucket.slowestStepName = criticalJob.slowestStep.name
      }
    }
  }

  const shaWallClocks: number[] = []
  const bySha: GithubPushShaSummary[] = []
  for (const [sha, wfRuns] of shaGroups.entries()) {
    wfRuns.sort((a, b) => b.totalMs - a.totalMs || a.workflow.localeCompare(b.workflow))
    const firstCreatedAt = Math.min(...wfRuns.map((r) => r.createdAt))
    const hasInProgress = wfRuns.some((r) => r.inProgress)
    const lastEndedAt = hasInProgress
      ? now
      : Math.max(...wfRuns.map((r) => r.completedAt ?? r.createdAt))
    const shaWallClockMs = Math.max(0, lastEndedAt - firstCreatedAt)
    shaWallClocks.push(shaWallClockMs)
    const critWf = wfRuns[0]
    const passedRuns = wfRuns.filter((r) => !r.inProgress && r.conclusion === 'success').length
    const activeWf = [...wfRuns]
      .filter((r) => r.inProgress)
      .sort(
        (a, b) =>
          (b.activeBlockingJob?.totalMs ?? b.totalMs) - (a.activeBlockingJob?.totalMs ?? a.totalMs) ||
          b.totalMs - a.totalMs ||
          a.workflow.localeCompare(b.workflow),
      )[0]
    const linkedIssues = [...new Set(input.issuesBySha?.get(sha) ?? [])].sort((a, b) => a - b)
    bySha.push({
      sha,
      issues: linkedIssues,
      runCount: wfRuns.length,
      passedRuns,
      inProgressRuns: wfRuns.filter((r) => r.inProgress).length,
      completedRuns: wfRuns.filter((r) => !r.inProgress).length,
      failedOrCancelledRuns: wfRuns.filter((r) => r.conclusion && FAILED_OR_CANCELLED_CONCLUSIONS.has(r.conclusion)).length,
      firstCreatedAt,
      lastEndedAt,
      shaWallClockMs: Math.round(shaWallClockMs),
      maxQueueWaitMs: Math.max(...wfRuns.map((r) => Math.max(r.queueWaitMs, r.criticalJob?.queueWaitMs ?? 0))),
      maxExecutionMs: Math.max(...wfRuns.map((r) => Math.max(r.executionMs, r.criticalJob?.executionMs ?? 0))),
      maxTotalMs: Math.max(...wfRuns.map((r) => r.totalMs)),
      ...(critWf
        ? {
            criticalWorkflow: {
              runId: critWf.runId,
              workflow: critWf.workflow,
              workflowPath: critWf.workflowPath,
              status: critWf.status,
              conclusion: critWf.conclusion,
              inProgress: critWf.inProgress,
              queueWaitMs: critWf.queueWaitMs,
              executionMs: critWf.executionMs,
              totalMs: critWf.totalMs,
              ...(critWf.criticalJob ? { criticalJob: critWf.criticalJob } : {}),
            },
          }
        : {}),
      ...(activeWf
        ? {
            activeBlockingWorkflow: {
              runId: activeWf.runId,
              workflow: activeWf.workflow,
              workflowPath: activeWf.workflowPath,
              required: activeWf.required,
              status: activeWf.status,
              conclusion: activeWf.conclusion,
              inProgress: true as const,
              queueWaitMs: activeWf.queueWaitMs,
              executionMs: activeWf.executionMs,
              totalMs: activeWf.totalMs,
              inProgressJobsCount: activeWf.inProgressJobsCount,
              ...(activeWf.activeBlockingJob ? { activeBlockingJob: activeWf.activeBlockingJob } : {}),
            },
          }
        : {}),
      workflows: wfRuns,
    })
  }
  bySha.sort((a, b) => b.firstCreatedAt - a.firstCreatedAt || a.sha.localeCompare(b.sha))

  const normalizedMainSha =
    typeof input.mainSha === 'string' && /^[a-f0-9]{40}$/i.test(input.mainSha.trim())
      ? input.mainSha.trim().toLowerCase()
      : undefined
  const newestBySha = bySha[0]
  const newestIsStrictlyNewerPush = Boolean(
    normalizedMainSha &&
      newestBySha &&
      newestBySha.sha !== normalizedMainSha &&
      typeof input.mainShaObservedAt === 'number' &&
      Number.isFinite(input.mainShaObservedAt) &&
      newestBySha.workflows.some((w) => w.runAttempt === 1 && w.createdAt > input.mainShaObservedAt!),
  )
  const tipShaSummary = normalizedMainSha
    ? newestIsStrictlyNewerPush
      ? newestBySha
      : bySha.find((s) => s.sha === normalizedMainSha)
    : newestBySha
  let activeMainWait: GithubActiveMainWait | undefined
  if (tipShaSummary && tipShaSummary.inProgressRuns > 0 && tipShaSummary.activeBlockingWorkflow) {
    const aw = tipShaSummary.activeBlockingWorkflow
    activeMainWait = {
      sha: tipShaSummary.sha,
      issues: tipShaSummary.issues,
      totalWorkflows: tipShaSummary.runCount,
      passedWorkflows: tipShaSummary.passedRuns,
      inProgressWorkflows: tipShaSummary.inProgressRuns,
      failedOrCancelledWorkflows: tipShaSummary.failedOrCancelledRuns,
      elapsedMs: tipShaSummary.shaWallClockMs,
      longestBlockingWorkflow: {
        runId: aw.runId,
        workflow: aw.workflow,
        workflowPath: aw.workflowPath,
        required: aw.required,
        elapsedMs: aw.totalMs,
        queueWaitMs: aw.queueWaitMs,
        executionMs: aw.executionMs,
        inProgressJobsCount: aw.inProgressJobsCount,
        ...(aw.activeBlockingJob ? { longestBlockingJob: aw.activeBlockingJob } : {}),
      },
      parallelLocalVerificationAllowed: tipShaSummary.failedOrCancelledRuns === 0,
    }
  }

  const byWorkflow: Record<string, GithubPushWorkflowAggregate> = {}
  const rankedFindings: { score: number; text: string }[] = []
  for (const [key, b] of [...workflowBuckets.entries()].sort(
    (a, c) => percentiles(c[1].totals).p95 - percentiles(a[1].totals).p95 || a[0].localeCompare(c[0]),
  )) {
    const qStats = percentiles(b.queueWaits)
    const eStats = percentiles(b.executions)
    const tStats = percentiles(b.totals)
    const cjQ = b.critJobQueueWaits.length ? percentiles(b.critJobQueueWaits) : undefined
    const cjE = b.critJobExecutions.length ? percentiles(b.critJobExecutions) : undefined
    byWorkflow[key] = {
      workflow: b.workflow,
      workflowPath: b.workflowPath,
      required: b.required,
      count: b.count,
      inProgress: b.inProgress,
      completed: b.completed,
      failedOrCancelled: b.failedOrCancelled,
      queueWaitMs: qStats,
      executionMs: eStats,
      totalMs: tStats,
      ...(cjQ ? { criticalJobQueueWaitMs: cjQ } : {}),
      ...(cjE ? { criticalJobExecutionMs: cjE } : {}),
      ...(b.slowestJobName ? { slowestJobName: b.slowestJobName, slowestJobMaxMs: Math.round(b.slowestJobMaxMs) } : {}),
      ...(b.slowestStepName ? { slowestStepName: b.slowestStepName, slowestStepMaxMs: Math.round(b.slowestStepMaxMs) } : {}),
    }
    if (tStats.count > 0 && tStats.p95 > 0) {
      const breakdown =
        cjQ && cjE
          ? `job queue p95 ${formatDuration(cjQ.p95)}, job exec p95 ${formatDuration(cjE.p95)}`
          : `queue p95 ${formatDuration(qStats.p95)}, exec p95 ${formatDuration(eStats.p95)}`
      rankedFindings.push({
        score: tStats.p95 + (b.inProgress > 0 ? 60_000 : 0),
        text:
          `GitHub push CI ${b.workflow} total p95 ${formatDuration(tStats.p95)} ` +
          `(${breakdown}, n=${tStats.count}` +
          `${b.inProgress ? `, ${b.inProgress} in-progress` : ''})`,
      })
    }
  }

  const topSlowJobs: GithubPushSlowJobSummary[] = [...jobAggs.values()]
    .map((j) => ({
      workflow: j.workflow,
      jobName: j.jobName,
      count: j.totals.length,
      inProgressCount: j.inProgressCount,
      queueWaitMs: percentiles(j.queueWaits),
      executionMs: percentiles(j.executions),
      totalMs: percentiles(j.totals),
    }))
    .sort((a, b) => b.totalMs.p95 - a.totalMs.p95 || b.totalMs.max - a.totalMs.max || a.jobName.localeCompare(b.jobName))
    .slice(0, 5)

  const topSlowSteps: GithubPushSlowStepSummary[] = [...stepAggs.values()]
    .map((s) => ({
      workflow: s.workflow,
      jobName: s.jobName,
      stepName: s.stepName,
      count: s.durations.length,
      inProgressCount: s.inProgressCount,
      durationMs: percentiles(s.durations),
    }))
    .sort((a, b) => b.durationMs.p95 - a.durationMs.p95 || b.durationMs.max - a.durationMs.max || a.stepName.localeCompare(b.stepName))
    .slice(0, 5)

  if (topSlowJobs[0] && topSlowJobs[0].totalMs.max > 0) {
    const j = topSlowJobs[0]
    rankedFindings.push({
      score: j.totalMs.p95,
      text:
        `GitHub push CI critical job "${j.jobName}" (${j.workflow}) p95 ${formatDuration(j.totalMs.p95)} ` +
        `(queue p95 ${formatDuration(j.queueWaitMs.p95)}, exec p95 ${formatDuration(j.executionMs.p95)}, max ${formatDuration(j.totalMs.max)}` +
        `${j.inProgressCount ? `, ${j.inProgressCount} in-progress` : ''})`,
    })
  }
  if (topSlowSteps[0] && topSlowSteps[0].durationMs.max > 0) {
    const s = topSlowSteps[0]
    rankedFindings.push({
      score: s.durationMs.p95,
      text:
        `GitHub push CI slowest step "${s.stepName}" in "${s.jobName}" p95 ${formatDuration(s.durationMs.p95)} ` +
        `(max ${formatDuration(s.durationMs.max)}, n=${s.count}${s.inProgressCount ? `, ${s.inProgressCount} in-progress` : ''})`,
    })
  }
  if (activeMainWait) {
    const bw = activeMainWait.longestBlockingWorkflow
    const bj = bw.longestBlockingJob
    const activeStep = bj?.activeStep ?? bj?.slowestStep
    const jobPart = bj
      ? ` job "${bj.jobName}" ${formatDuration(bj.totalMs)} elapsed` +
        (activeStep ? ` (${activeStep.inProgress ? 'active' : 'slowest'} step "${activeStep.name}" ${formatDuration(activeStep.durationMs)})` : '')
      : ` ${formatDuration(bw.elapsedMs)} elapsed`
    rankedFindings.push({
      score: 1e12 + (bj?.totalMs ?? bw.elapsedMs),
      text:
        `main ${activeMainWait.sha.slice(0, 7)} waiting on ${activeMainWait.inProgressWorkflows}/${activeMainWait.totalWorkflows} ` +
        `in-progress workflow(s) (${activeMainWait.passedWorkflows} passed): "${bw.workflow}"${jobPart}`,
    })
  }
  rankedFindings.sort((a, b) => b.score - a.score)

  return {
    observable: true,
    branch: input.branch,
    windowHours: input.windowHours,
    ...(input.truncated ? { truncated: true } : {}),
    ...(input.jobsPartial ? { jobsPartial: true } : {}),
    separationNote: PUSH_CI_SEPARATION_NOTE,
    summary: {
      shasObserved: bySha.length,
      runsObserved: runTotals.length,
      inProgressRuns,
      completedRuns,
      failedOrCancelledRuns,
      jobsInspected,
      shaWallClockMs: percentiles(shaWallClocks),
      runQueueWaitMs: percentiles(runQueueWaits),
      runExecutionMs: percentiles(runExecutions),
      runTotalMs: percentiles(runTotals),
      criticalJobQueueWaitMs: percentiles(critJobQueueWaits),
      criticalJobExecutionMs: percentiles(critJobExecutions),
      criticalJobTotalMs: percentiles(critJobTotals),
    },
    byWorkflow,
    bySha,
    ...(activeMainWait ? { activeMainWait } : {}),
    topSlowJobs,
    topSlowSteps,
    bottlenecks: rankedFindings.slice(0, 5).map((f) => f.text),
  }
}

export type ThroughputDiagnosisCause =
  | 'main_push_ci_in_progress'
  | 'main_ci_failed'
  | 'eligible_pr_shortage'
  | 'pr_supply_unobserved_or_stale'
  | 'github_push_ci_unobservable'
  | 'below_target_rate'
  | 'on_track'

export type ThroughputDiagnosis = {
  primaryCauses: ThroughputDiagnosisCause[]
  mainWait: {
    blocking: boolean
    state: 'in_progress' | 'failed' | 'passed' | 'unobservable'
    sha?: string
    passedWorkflows?: number
    totalWorkflows?: number
    inProgressWorkflows?: number
    longestBlockingWorkflow?: string
    longestBlockingJob?: string
    longestBlockingJobElapsedMs?: number
    longestBlockingStep?: string
    longestBlockingStepElapsedMs?: number
    parallelLocalVerificationAllowed: boolean
    summary: string
  }
  prSupply: {
    observable: boolean
    stale: boolean
    shortage: boolean | null
    eligibleForTrain?: number
    openTotal?: number
    byBlocker?: {
      draft: number
      conflicting: number
      checksFailed: number
      checksPending: number
      actionRequired: number
      needsIndependentReviewOrApproval: number
      excluded: number
    }
    summary: string
  }
  summary: string
}

// Separates active default-branch push CI waiting (with longest in-progress job/step elapsed)
// from an actual shortage of eligible open PRs when diagnosing rolling 60m PR merge throughput.
export function diagnoseThroughputBottleneck(input: {
  rolling60m: {
    githubMergedPulls: number
    directLandedCandidates: number
    target50PrsPerHour: { target: number; meetsTarget: boolean }
  }
  githubPushCi: GithubPushCiTelemetry
  observedBoard?: {
    context?: {
      mainSha?: string
      mainState?: string
      observedAt?: number
      pullSupply?: {
        openTotal: number
        excluded: number
        draft: number
        conflicting: number
        checksFailed: number
        checksPending: number
        actionRequired: number
        needsIndependentReviewOrApproval: number
        eligibleForTrain: number
        observedAt: number
      }
    }
    stale: boolean
  }
  now?: number
  staleAfterMs?: number
}): ThroughputDiagnosis {
  const now = input.now ?? Date.now()
  const staleAfterMs = input.staleAfterMs ?? 10 * 60_000
  const { githubPushCi, observedBoard, rolling60m } = input

  let mainWait: ThroughputDiagnosis['mainWait']
  if (githubPushCi.observable && githubPushCi.activeMainWait) {
    const aw = githubPushCi.activeMainWait
    const bw = aw.longestBlockingWorkflow
    const bj = bw.longestBlockingJob
    const step = bj?.activeStep ?? bj?.slowestStep
    const state = aw.failedOrCancelledWorkflows > 0 ? 'failed' : 'in_progress'
    const jobPart = bj
      ? ` job "${bj.jobName}" ${formatDuration(bj.totalMs)} elapsed` +
        (step ? ` (${step.inProgress ? 'active' : 'slowest'} step "${step.name}" ${formatDuration(step.durationMs)})` : '')
      : ` ${formatDuration(bw.elapsedMs)} elapsed`
    const failedPart = aw.failedOrCancelledWorkflows
      ? `, ${aw.failedOrCancelledWorkflows} failed/cancelled`
      : ''
    mainWait = {
      blocking: true,
      state,
      sha: aw.sha,
      passedWorkflows: aw.passedWorkflows,
      totalWorkflows: aw.totalWorkflows,
      inProgressWorkflows: aw.inProgressWorkflows,
      longestBlockingWorkflow: bw.workflow,
      ...(bj ? { longestBlockingJob: bj.jobName, longestBlockingJobElapsedMs: bj.totalMs } : {}),
      ...(step ? { longestBlockingStep: step.name, longestBlockingStepElapsedMs: step.durationMs } : {}),
      parallelLocalVerificationAllowed: aw.parallelLocalVerificationAllowed,
      summary:
        `main ${aw.sha.slice(0, 7)} waiting on ${aw.inProgressWorkflows}/${aw.totalWorkflows} in-progress workflow(s) ` +
        `(${aw.passedWorkflows} passed${failedPart}): "${bw.workflow}"${jobPart}` +
        (aw.parallelLocalVerificationAllowed ? '; independent local verification may continue in parallel.' : '.'),
    }
  } else {
    const freshBoard = Boolean(observedBoard && !observedBoard.stale && observedBoard.context?.mainSha)
    const boardSha = freshBoard ? observedBoard!.context!.mainSha!.toLowerCase() : undefined
    const boardObservedAt = freshBoard ? observedBoard!.context!.observedAt : undefined
    const boardState = freshBoard ? observedBoard!.context!.mainState : undefined
    const newestBySha = githubPushCi.observable ? githubPushCi.bySha[0] : undefined
    const newestPushAfterBoard = Boolean(
      newestBySha &&
        boardSha &&
        newestBySha.sha !== boardSha &&
        typeof boardObservedAt === 'number' &&
        Number.isFinite(boardObservedAt) &&
        newestBySha.workflows.some((w) => w.runAttempt === 1 && w.createdAt > boardObservedAt),
    )
    const liveTipSha = githubPushCi.observable
      ? boardSha
        ? newestPushAfterBoard
          ? newestBySha
          : githubPushCi.bySha.find((s) => s.sha === boardSha)
        : newestBySha
      : undefined
    const sameShaBoardFailing = Boolean(
      freshBoard &&
        boardState &&
        ['failed', 'cancelled', 'action_required'].includes(boardState) &&
        (!liveTipSha || liveTipSha.sha === boardSha),
    )

    if (liveTipSha && liveTipSha.failedOrCancelledRuns > 0) {
      mainWait = {
        blocking: true,
        state: 'failed',
        sha: liveTipSha.sha,
        passedWorkflows: liveTipSha.passedRuns,
        totalWorkflows: liveTipSha.runCount,
        inProgressWorkflows: liveTipSha.inProgressRuns,
        parallelLocalVerificationAllowed: false,
        summary: `main ${liveTipSha.sha.slice(0, 7)} has ${liveTipSha.failedOrCancelledRuns}/${liveTipSha.runCount} failed/cancelled push workflow(s); normal merges are blocked pending repair.`,
      }
    } else if (liveTipSha && liveTipSha.inProgressRuns > 0) {
      mainWait = {
        blocking: true,
        state: 'in_progress',
        sha: liveTipSha.sha,
        passedWorkflows: liveTipSha.passedRuns,
        totalWorkflows: liveTipSha.runCount,
        inProgressWorkflows: liveTipSha.inProgressRuns,
        parallelLocalVerificationAllowed: true,
        summary: `main ${liveTipSha.sha.slice(0, 7)} has ${liveTipSha.inProgressRuns}/${liveTipSha.runCount} in-progress push workflow(s) (${liveTipSha.passedRuns} passed); independent local verification may continue in parallel.`,
      }
    } else if (sameShaBoardFailing && boardSha && boardState) {
      mainWait = {
        blocking: true,
        state: 'failed',
        sha: boardSha,
        parallelLocalVerificationAllowed: false,
        summary: `main ${boardSha.slice(0, 7)} CI is ${boardState}; normal merges are blocked pending repair.`,
      }
    } else if (
      liveTipSha &&
      liveTipSha.passedRuns > 0 &&
      (!freshBoard ||
        boardState === 'passed' ||
        newestPushAfterBoard ||
        (typeof boardObservedAt === 'number' && liveTipSha.lastEndedAt > boardObservedAt))
    ) {
      mainWait = {
        blocking: false,
        state: 'passed',
        sha: liveTipSha.sha,
        passedWorkflows: liveTipSha.passedRuns,
        totalWorkflows: liveTipSha.runCount,
        inProgressWorkflows: 0,
        parallelLocalVerificationAllowed: true,
        summary: `main ${liveTipSha.sha.slice(0, 7)} push workflows completed (${liveTipSha.passedRuns}/${liveTipSha.runCount} passed; not blocking merges).`,
      }
    } else if (freshBoard && boardSha && boardState) {
      if (boardState === 'pending') {
        mainWait = {
          blocking: true,
          state: 'in_progress',
          sha: boardSha,
          parallelLocalVerificationAllowed: true,
          summary: `main ${boardSha.slice(0, 7)} CI is pending; independent local verification may continue in parallel.`,
        }
      } else if (boardState === 'passed') {
        mainWait = {
          blocking: false,
          state: 'passed',
          sha: boardSha,
          parallelLocalVerificationAllowed: true,
          summary: `main ${boardSha.slice(0, 7)} CI passed (not blocking merges).`,
        }
      } else {
        mainWait = {
          blocking: false,
          state: 'unobservable',
          sha: boardSha,
          parallelLocalVerificationAllowed: false,
          summary: `main ${boardSha.slice(0, 7)} CI state is unknown.`,
        }
      }
    } else {
      mainWait = {
        blocking: false,
        state: 'unobservable',
        parallelLocalVerificationAllowed: false,
        summary: `Default-branch push CI is unobservable (${githubPushCi.reason ?? 'no_runs'}).`,
      }
    }
  }

  const ps = observedBoard?.context?.pullSupply
  const psValid = Boolean(
    ps &&
      typeof ps.observedAt === 'number' &&
      Number.isFinite(ps.observedAt) &&
      ps.observedAt <= now + 60_000 &&
      now - ps.observedAt <= staleAfterMs,
  )
  let prSupply: ThroughputDiagnosis['prSupply']
  if (ps && psValid) {
    const shortage = ps.eligibleForTrain === 0
    const blockerParts = [
      ps.draft ? `${ps.draft} draft` : '',
      ps.conflicting ? `${ps.conflicting} conflicting` : '',
      ps.actionRequired ? `${ps.actionRequired} action_required` : '',
      ps.checksFailed ? `${ps.checksFailed} checks_failed` : '',
      ps.checksPending ? `${ps.checksPending} checks_pending` : '',
      ps.needsIndependentReviewOrApproval
        ? `${ps.needsIndependentReviewOrApproval} awaiting_independent_review_or_approval`
        : '',
      ps.excluded ? `${ps.excluded} excluded` : '',
    ].filter(Boolean)
    prSupply = {
      observable: true,
      stale: false,
      shortage,
      eligibleForTrain: ps.eligibleForTrain,
      openTotal: ps.openTotal,
      byBlocker: {
        draft: ps.draft,
        conflicting: ps.conflicting,
        checksFailed: ps.checksFailed,
        checksPending: ps.checksPending,
        actionRequired: ps.actionRequired,
        needsIndependentReviewOrApproval: ps.needsIndependentReviewOrApproval,
        excluded: ps.excluded,
      },
      summary: shortage
        ? `0 eligible PR(s) ready out of ${ps.openTotal} open on default branch${blockerParts.length ? ` (${blockerParts.join(', ')})` : ''}.`
        : `${ps.eligibleForTrain} eligible PR(s) ready out of ${ps.openTotal} open on default branch${blockerParts.length ? ` (${blockerParts.join(', ')})` : ''}.`,
    }
  } else {
    prSupply = {
      observable: Boolean(ps),
      stale: true,
      shortage: null,
      summary: 'Open PR supply is unobserved or stale; refresh the board to verify eligible PR count.',
    }
  }

  const primaryCauses: ThroughputDiagnosisCause[] = []
  if (mainWait.state === 'failed') primaryCauses.push('main_ci_failed')
  else if (mainWait.state === 'in_progress') primaryCauses.push('main_push_ci_in_progress')
  if (prSupply.shortage === true) primaryCauses.push('eligible_pr_shortage')
  else if (prSupply.shortage === null) primaryCauses.push('pr_supply_unobserved_or_stale')
  if (!githubPushCi.observable) primaryCauses.push('github_push_ci_unobservable')
  if (!primaryCauses.length) {
    primaryCauses.push(rolling60m.target50PrsPerHour.meetsTarget ? 'on_track' : 'below_target_rate')
  }

  return {
    primaryCauses,
    mainWait,
    prSupply,
    summary: `${mainWait.summary} ${prSupply.summary}`,
  }
}

function readLocalIssuesBySha(db: DatabaseSync | null | undefined, repository: string): Map<string, number[]> {
  const map = new Map<string, Set<number>>()
  if (!db) return new Map()
  const repo = repository.toLowerCase()
  const add = (shaRaw: unknown, issueNum: unknown) => {
    if (typeof shaRaw !== 'string' || typeof issueNum !== 'number' || !Number.isInteger(issueNum) || issueNum <= 0)
      return
    const sha = shaRaw.trim().toLowerCase()
    if (!/^[a-f0-9]{40}$/.test(sha)) return
    let set = map.get(sha)
    if (!set) {
      set = new Set()
      map.set(sha, set)
    }
    set.add(issueNum)
  }
  try {
    const hasCandidates = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidates'").get(),
    )
    if (hasCandidates) {
      for (const r of db
        .prepare('SELECT payload FROM candidates WHERE lower(repo)=? ORDER BY rowid DESC LIMIT 200')
        .all(repo) as { payload: string }[]) {
        try {
          const c = JSON.parse(String(r.payload)) as { landedSha?: string; claim?: { number?: number } }
          add(c.landedSha, c.claim?.number)
        } catch {}
      }
    }
    const hasBatches = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidate_batches'").get(),
    )
    if (hasBatches) {
      for (const r of db
        .prepare('SELECT payload FROM candidate_batches WHERE lower(repo)=? ORDER BY rowid DESC LIMIT 100')
        .all(repo) as { payload: string }[]) {
        try {
          const b = JSON.parse(String(r.payload)) as { state?: string; head?: string; issues?: number[] }
          if (b.state === 'landed' && Array.isArray(b.issues)) {
            for (const n of b.issues) add(b.head, n)
          }
        } catch {}
      }
    }
    const hasTrains = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='train_runs'").get(),
    )
    if (hasTrains) {
      for (const r of db
        .prepare("SELECT payload FROM train_runs WHERE lower(repo)=? AND state='landed' ORDER BY updated_at DESC LIMIT 60")
        .all(repo) as { payload: string }[]) {
        try {
          const t = JSON.parse(String(r.payload)) as { mergeSha?: string; riders?: { number?: number }[] }
          if (Array.isArray(t.riders)) {
            for (const rider of t.riders) add(t.mergeSha, rider.number)
          }
        } catch {}
      }
    }
  } catch {
    // Best-effort read-only local cross-reference only.
  }
  return new Map([...map.entries()].map(([sha, set]) => [sha, [...set].sort((a, b) => a - b)]))
}

function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if ((err as { name?: string }).name === 'GitHubRateLimitError') return true
  const msg = (err as { message?: string }).message ?? ''
  return /rate limit|403.*limit|429/i.test(msg)
}

// Read-only bounded GitHub Actions push CI collector.
// Never mutates GitHub or SQLite, never blocks local metrics on offline/rate-limit errors,
// and bounds API calls to 1 runs list + at most `maxJobRuns` job-detail reads (concurrency 4).
export async function collectGithubPushCiTelemetry(input: {
  get: (path: string) => Promise<any>
  root: string
  repo: string
  branch?: string
  mainSha?: string
  mainShaObservedAt?: number
  windowHours?: number
  now?: number
  db?: DatabaseSync | null
  requiredWorkflows?: readonly string[]
  maxShas?: number
  maxJobRuns?: number
  concurrency?: number
}): Promise<GithubPushCiTelemetry> {
  const now = input.now ?? Date.now()
  const windowHours = input.windowHours ?? 24
  const sinceMs = windowHours > 0 ? now - windowHours * 3_600_000 : 0
  const maxShas = Math.max(1, Math.min(20, input.maxShas ?? 8))
  const maxJobRuns = Math.max(0, Math.min(24, input.maxJobRuns ?? 12))
  const concurrency = Math.max(1, Math.min(6, input.concurrency ?? 4))

  let branch = input.branch?.trim() || ''
  if (!branch) {
    try {
      const repoInfo = await input.get(input.root)
      branch = typeof repoInfo?.default_branch === 'string' ? repoInfo.default_branch.trim() : ''
    } catch (err) {
      return unavailableGithubPushCi(windowHours, isRateLimitError(err) ? 'rate_limited' : 'github_unavailable')
    }
  }
  if (!branch) return unavailableGithubPushCi(windowHours, 'no_target_branch')

  let runsResp: { total_count?: number; workflow_runs?: GithubWorkflowRunInput[] }
  try {
    runsResp = await input.get(
      `${input.root}/actions/runs?event=push&branch=${encodeURIComponent(branch)}&per_page=100`,
    )
  } catch (err) {
    return unavailableGithubPushCi(windowHours, isRateLimitError(err) ? 'rate_limited' : 'github_unavailable', branch)
  }

  const allRuns = Array.isArray(runsResp?.workflow_runs) ? runsResp.workflow_runs : []
  const returnedCreatedTimes = allRuns
    .map((r) => parseIsoMs(r.created_at))
    .filter((ms): ms is number => ms !== null)
  const oldestReturnedCreatedMs = returnedCreatedTimes.length ? Math.min(...returnedCreatedTimes) : null
  let truncated =
    Number(runsResp?.total_count ?? 0) > allRuns.length &&
    (sinceMs === 0 || oldestReturnedCreatedMs === null || oldestReturnedCreatedMs >= sinceMs)

  const inWindowRuns = allRuns.filter((r) => {
    const status = (r.status ?? '').toLowerCase()
    if (status && status !== 'completed') return true
    const createdMs = parseIsoMs(r.created_at)
    const updatedMs = parseIsoMs(r.updated_at)
    return (createdMs !== null && createdMs >= sinceMs) || (updatedMs !== null && updatedMs >= sinceMs)
  })

  // Keep the newest `maxShas` unique SHAs (ordered by latest run creation time).
  const latestBySha = new Map<string, number>()
  for (const r of inWindowRuns) {
    const sha = typeof r.head_sha === 'string' ? r.head_sha.trim().toLowerCase() : ''
    if (!/^[a-f0-9]{40}$/.test(sha)) continue
    const createdMs = parseIsoMs(r.created_at) ?? 0
    const prev = latestBySha.get(sha) ?? -1
    if (createdMs > prev) latestBySha.set(sha, createdMs)
  }
  const orderedShas = [...latestBySha.entries()].sort((a, b) => b[1] - a[1]).map(([sha]) => sha)
  if (orderedShas.length > maxShas) truncated = true
  const selectedShas = new Set(orderedShas.slice(0, maxShas))
  const selectedRuns = inWindowRuns.filter(
    (r) => typeof r.head_sha === 'string' && selectedShas.has(r.head_sha.trim().toLowerCase()),
  )

  const requiredSet = new Set(
    (input.requiredWorkflows ?? [])
      .map((w) => normalizeWorkflowPathKey(w)?.toLowerCase())
      .filter((w): w is string => Boolean(w)),
  )
  const mainShaLc =
    typeof input.mainSha === 'string' && /^[a-f0-9]{40}$/i.test(input.mainSha.trim())
      ? input.mainSha.trim().toLowerCase()
      : undefined
  // Prioritize job inspection for: (1) current mainSha in-progress runs, (2) other in-progress runs,
  // (3) required workflows, (4) longest total duration.
  const rankedForJobs = [...selectedRuns]
    .filter((r) => Number.isSafeInteger(r.id) && r.id > 0)
    .sort((a, b) => {
      const aProg = (a.status ?? '').toLowerCase() !== 'completed' ? 1 : 0
      const bProg = (b.status ?? '').toLowerCase() !== 'completed' ? 1 : 0
      if (aProg !== bProg) return bProg - aProg
      if (aProg && mainShaLc) {
        const aTip = (a.head_sha ?? '').trim().toLowerCase() === mainShaLc ? 1 : 0
        const bTip = (b.head_sha ?? '').trim().toLowerCase() === mainShaLc ? 1 : 0
        if (aTip !== bTip) return bTip - aTip
      }
      const aPath = normalizeWorkflowPathKey(a.path)?.toLowerCase() ?? ''
      const bPath = normalizeWorkflowPathKey(b.path)?.toLowerCase() ?? ''
      const aName = sanitizeTelemetryName(a.name, '', 120).toLowerCase()
      const bName = sanitizeTelemetryName(b.name, '', 120).toLowerCase()
      const aReq = (aPath && requiredSet.has(aPath)) || (aName && requiredSet.has(aName)) ? 1 : 0
      const bReq = (bPath && requiredSet.has(bPath)) || (bName && requiredSet.has(bName)) ? 1 : 0
      if (aReq !== bReq) return bReq - aReq
      const aCreated = parseIsoMs(a.created_at) ?? now
      const bCreated = parseIsoMs(b.created_at) ?? now
      const aEnd = aProg ? now : parseIsoMs(a.updated_at) ?? aCreated
      const bEnd = bProg ? now : parseIsoMs(b.updated_at) ?? bCreated
      return Math.max(0, bEnd - bCreated) - Math.max(0, aEnd - aCreated)
    })
  const runsToInspect = rankedForJobs.slice(0, maxJobRuns)
  let jobsPartial = rankedForJobs.length > runsToInspect.length

  const jobsByRunId = new Map<number, readonly GithubWorkflowJobInput[]>()
  let rateLimitedDuringJobs = false
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, runsToInspect.length) }, async () => {
    while (cursor < runsToInspect.length && !rateLimitedDuringJobs) {
      const run = runsToInspect[cursor++]
      if (!run) break
      try {
        const resp = await input.get(`${input.root}/actions/runs/${run.id}/jobs?per_page=100`)
        const jobs = Array.isArray(resp?.jobs) ? (resp.jobs as GithubWorkflowJobInput[]) : []
        if (Number(resp?.total_count ?? 0) > jobs.length) jobsPartial = true
        jobsByRunId.set(run.id, jobs)
      } catch (err) {
        jobsPartial = true
        if (isRateLimitError(err)) rateLimitedDuringJobs = true
      }
    }
  })
  await Promise.all(workers)

  const issuesBySha = readLocalIssuesBySha(input.db, input.repo)
  return summarizeGithubPushCi({
    branch,
    windowHours,
    now,
    mainSha: input.mainSha,
    mainShaObservedAt: input.mainShaObservedAt,
    runs: selectedRuns,
    jobsByRunId,
    requiredWorkflows: input.requiredWorkflows,
    issuesBySha,
    truncated,
    jobsPartial,
  })
}
