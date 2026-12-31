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

export type HostContentionSnapshot = {
  host: string
  enrolledSlots: number
  activeSlots: number
  activeBuilds: number
  activeChecks: number
  concurrentHeavyJobs: number
  heavyByResource: Record<string, number>
  contended: boolean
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

  return [...byHost.entries()]
    .map(([host, h]) => {
      const contended = h.concurrentHeavyJobs >= 2 || h.activeBuilds + h.activeNonReviewChecks >= 3
      const resourceNote = [...h.heavyByResource.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ')
      const warning = contended
        ? `${h.activeBuilds + h.activeNonReviewChecks} concurrent build/verify job(s) on ${host}` +
          (resourceNote ? ` (${resourceNote})` : '') +
          ' — stagger heavy native builds or mix lightweight work while keeping isolated per-slot outputs'
        : undefined
      return {
        host,
        enrolledSlots: h.enrolledSlots,
        activeSlots: h.activeSlots,
        activeBuilds: h.activeBuilds,
        activeChecks: h.activeChecks,
        concurrentHeavyJobs: h.concurrentHeavyJobs,
        heavyByResource: Object.fromEntries(h.heavyByResource),
        contended,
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
  const pick = (p: number) => clean[Math.min(clean.length - 1, Math.floor((clean.length - 1) * p))]
  const total = clean.reduce((sum, v) => sum + v, 0)
  return {
    count: clean.length,
    p50: Math.round(pick(0.5)),
    p95: Math.round(pick(0.95)),
    max: Math.round(clean[clean.length - 1]),
    total: Math.round(total),
  }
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
      if (gate && typeof p.durationMs === 'number') {
        let arr = gateDuration.get(gate)
        if (!arr) {
          arr = []
          gateDuration.set(gate, arr)
        }
        arr.push(p.durationMs)
      }
      if (p.timings && typeof p.timings === 'object' && !Array.isArray(p.timings)) {
        for (const [step, ms] of Object.entries(p.timings as Record<string, unknown>)) {
          if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
            let arr = stepDurations.get(step)
            if (!arr) {
              arr = []
              stepDurations.set(step, arr)
            }
            arr.push(ms)
          }
        }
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

  const rankedFindings: { score: number; text: string }[] = []
  for (const [g, stat] of gateDurationEntries) {
    if (stat.count > 0) {
      rankedFindings.push({
        score: stat.p95,
        text: `${g} gate p95 ${formatDuration(stat.p95)} (p50 ${formatDuration(stat.p50)}, n=${stat.count})`,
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
    if (stat.count > 0 && stat.p95 > 0) {
      rankedFindings.push({
        score: stat.p95,
        text: `step ${step} p95 ${formatDuration(stat.p95)} (p50 ${formatDuration(stat.p50)}, n=${stat.count})`,
      })
    }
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
      text: `dispatch→claim p95 ${formatDuration(dispatchToClaimStats.p95)} (p50 ${formatDuration(dispatchToClaimStats.p50)}, n=${dispatchToClaimStats.count})`,
    })
  }
  if (verifiedToLandStats.count > 0 && verifiedToLandStats.p95 > 0) {
    rankedFindings.push({
      score: verifiedToLandStats.p95,
      text: `single-writer verified→land p95 ${formatDuration(verifiedToLandStats.p95)} (p50 ${formatDuration(verifiedToLandStats.p50)}, n=${verifiedToLandStats.count})`,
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
    bottlenecks: rankedFindings.slice(0, 3).map((f) => f.text),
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
