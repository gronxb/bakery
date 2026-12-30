import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { dataDir } from './paths.ts'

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

export const TELEMETRY_GATES = ['review', 'linux', 'macos', 'windows'] as const
export type TelemetryGate = (typeof TELEMETRY_GATES)[number]

export type CoordinationEventKind =
  | 'candidate_submitted'
  | 'batch_staged'
  | 'gate_claimed'
  | 'gate_reported'
  | 'batch_superseded'
  | 'batch_bisected'
  | 'batch_landed'
  | 'integration_hold'
  | 'check_auto_reaped'
  | 'candidate_auto_requeued'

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
  options?: { sinceHours?: number; limit?: number; now?: number },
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
  const firstGateSeen = new Set<string>()
  const gateDuration: Record<TelemetryGate, number[]> = {
    review: [],
    linux: [],
    macos: [],
    windows: [],
  }
  const stageToLand: number[] = []
  const submitToLand: number[] = []

  let supersededBatches = 0
  let wastedChecks = 0
  const wasteByReason: Record<string, { batches: number; wastedChecks: number }> = {}

  let totalHolds = 0
  const holdsByReason: Record<string, number> = {}
  const holdStartByBatch = new Map<string, number>()
  let estimatedHoldMs = 0
  let reapedChecks = 0
  let requeuedCandidates = 0

  for (const ev of events) {
    const p = ev.payload
    if (ev.kind === 'candidate_submitted') {
      submitted++
    } else if (ev.kind === 'batch_staged') {
      stagedBatches++
      if (typeof p.queueWaitMs === 'number') submitToStage.push(p.queueWaitMs)
    } else if (ev.kind === 'gate_claimed') {
      const batchId = typeof p.batchId === 'string' ? p.batchId : ''
      if (batchId && !firstGateSeen.has(batchId) && typeof p.waitMs === 'number') {
        firstGateSeen.add(batchId)
        stageToFirstGate.push(p.waitMs)
      }
    } else if (ev.kind === 'gate_reported') {
      const gate = p.gate as TelemetryGate
      if (TELEMETRY_GATES.includes(gate) && typeof p.durationMs === 'number') {
        gateDuration[gate].push(p.durationMs)
      }
    } else if (ev.kind === 'batch_superseded') {
      supersededBatches++
      const checks = typeof p.wastedChecks === 'number' ? p.wastedChecks : 0
      wastedChecks += checks
      const reason = typeof p.reason === 'string' ? p.reason : 'unknown'
      const cur = wasteByReason[reason] ?? { batches: 0, wastedChecks: 0 }
      cur.batches++
      cur.wastedChecks += checks
      wasteByReason[reason] = cur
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
      holdsByReason[reason] = (holdsByReason[reason] ?? 0) + 1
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
      const holdStart = batchId ? holdStartByBatch.get(batchId) : undefined
      if (holdStart !== undefined && ev.ts >= holdStart) {
        estimatedHoldMs += ev.ts - holdStart
        holdStartByBatch.delete(batchId)
      }
    } else if (ev.kind === 'check_auto_reaped') {
      reapedChecks++
    } else if (ev.kind === 'candidate_auto_requeued') {
      requeuedCandidates++
    }
  }
  // Include ongoing unresolved holds up to `now`.
  for (const startedAt of holdStartByBatch.values()) {
    if (now >= startedAt) estimatedHoldMs += now - startedAt
  }

  const gateDurationByGate = Object.fromEntries(
    TELEMETRY_GATES.map((g) => [g, percentiles(gateDuration[g])]),
  ) as Record<TelemetryGate, PercentileStats>

  const rankedFindings: { score: number; text: string }[] = []
  for (const g of TELEMETRY_GATES) {
    const stat = gateDurationByGate[g]
    if (stat.count > 0) {
      rankedFindings.push({
        score: stat.p95,
        text: `${g} gate p95 ${formatDuration(stat.p95)} (p50 ${formatDuration(stat.p50)}, n=${stat.count})`,
      })
    }
  }
  if (estimatedHoldMs > 0) {
    rankedFindings.push({
      score: estimatedHoldMs,
      text: `CI/integration hold waited ${formatDuration(estimatedHoldMs)} across ${totalHolds} hold(s)`,
    })
  }
  if (supersededBatches > 0) {
    const topCause = Object.entries(wasteByReason).sort((a, b) => b[1].batches - a[1].batches)[0]
    rankedFindings.push({
      score: wastedChecks * 60000 + supersededBatches * 30000,
      text: `${supersededBatches} batch(es) superseded (${wastedChecks} check(s) invalidated; top cause: ${topCause?.[0] ?? 'unknown'})`,
    })
  }
  rankedFindings.sort((a, b) => b.score - a.score)

  return {
    repo,
    windowHours: sinceHours,
    eventCount: events.length,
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
      gateDurationByGate,
      stageToLand: percentiles(stageToLand),
      submitToLand: percentiles(submitToLand),
    },
    waste: {
      supersededBatches,
      wastedChecks,
      byReason: wasteByReason,
    },
    holds: {
      totalHolds,
      byReason: holdsByReason,
      estimatedHoldMs: Math.round(estimatedHoldMs),
    },
    ...(reapedChecks || requeuedCandidates
      ? { autoRecovered: { reapedChecks, requeuedCandidates } }
      : {}),
    bottlenecks: rankedFindings.slice(0, 3).map((f) => f.text),
    ...(limit > 0 ? { recentEvents: events.slice(-limit) } : {}),
  }
}
