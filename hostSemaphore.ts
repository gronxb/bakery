import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const hostResourceRe = /^[a-z0-9][a-z0-9_.:-]{0,47}$/i
export const MAX_PERMIT_SLOTS = 16
export const DEFAULT_PERMIT_LEASE_MS = 900_000
export const DEFAULT_WAITER_TTL_MS = 60_000
const STALE_HEARTBEAT_GRACE_MS = 60_000
const CORRUPT_GRACE_MS = 5_000

export type HostPermitRecord = {
  resource: string
  slotIndex: number
  max: number
  permitId: string
  owner: string
  pid: number
  acquiredAt: number
  heartbeatAt: number
  expiresAt: number
}

export type HostPermitHolder = {
  slotIndex: number
  owner: string
  pid: number
  acquiredAt: number
  expiresAt: number
}

export type HostPermitWaiterRecord = {
  resource: string
  waiterId: string
  owner: string
  pid: number
  enqueuedAt: number
  heartbeatAt: number
  expiresAt: number
}

export type HostPermitWaiter = {
  waiterId: string
  owner: string
  pid: number
  enqueuedAt: number
  waitMs: number
  position: number
  expiresAt: number
}

export type HostPermitSummary = {
  resource: string
  max: number
  active: number
  available: number
  holders: HostPermitHolder[]
  queuedWaiters: number
  oldestWaitMs: number
  waiters: HostPermitWaiter[]
}

export type HostPermitOptions = {
  dir?: string
  pid?: number
  isAlive?: (pid: number) => boolean
  now?: () => number
  env?: NodeJS.ProcessEnv
  waiterTtlMs?: number
}

function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function normalizeHostResource(raw: string): string {
  const clean = raw.trim()
  if (!hostResourceRe.test(clean))
    throw Error('Invalid host permit resource name. Use 1-48 chars matching [a-z0-9_.:-].')
  return clean.toLowerCase()
}

export function resolvePermitDir(options?: { dir?: string; env?: NodeJS.ProcessEnv }): string {
  const env = options?.env ?? process.env
  const raw = options?.dir?.trim() || env.BAKERY_PERMIT_DIR?.trim()
  const baseHome = options?.env?.HOME?.trim() || homedir()
  const dir = raw || join(baseHome, '.bakery', 'host-permits')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.isSymbolicLink())
    throw Error('Host permit directory must be a real directory.')
  return dir
}

function resolvePermitDirReadOnly(options?: { dir?: string; env?: NodeJS.ProcessEnv }): string | null {
  const env = options?.env ?? process.env
  const raw = options?.dir?.trim() || env.BAKERY_PERMIT_DIR?.trim()
  const baseHome = options?.env?.HOME?.trim() || homedir()
  const dir = raw || join(baseHome, '.bakery', 'host-permits')
  if (!existsSync(dir)) return null
  try {
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    return dir
  } catch {
    return null
  }
}

function resolveWaiterTtlMs(raw?: number): number {
  if (raw === undefined) return DEFAULT_WAITER_TTL_MS
  if (!Number.isFinite(raw)) return DEFAULT_WAITER_TTL_MS
  return Math.max(200, Math.min(120_000, Math.floor(raw)))
}

export function resolvePermitMax(
  resource: string,
  requestedMax?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (requestedMax !== undefined) {
    if (!Number.isInteger(requestedMax) || requestedMax < 1 || requestedMax > MAX_PERMIT_SLOTS)
      throw Error(`Host permit max must be an integer between 1 and ${MAX_PERMIT_SLOTS}.`)
    return requestedMax
  }
  const key = normalizeHostResource(resource)
  const raw = env.BAKERY_HOST_PERMITS?.trim()
  if (raw) {
    let wildcard: number | undefined
    for (const part of raw.split(',')) {
      const [name, val] = part.split('=').map((s) => s.trim())
      if (!name || !val) continue
      const parsed = Number(val)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_PERMIT_SLOTS) continue
      if (name.toLowerCase() === key) return parsed
      if (name === '*') wildcard = parsed
    }
    if (wildcard !== undefined) return wildcard
  }
  return 1
}

function resourceHash(resource: string): string {
  return createHash('sha256').update(resource, 'utf8').digest('hex').slice(0, 24)
}

function permitFileFor(dir: string, resource: string, slotIndex: number): string {
  return join(dir, `${resourceHash(resource)}-${slotIndex}.permit`)
}

function waiterFileFor(dir: string, resource: string, waiterId: string): string {
  return join(dir, `${resourceHash(resource)}-${waiterId}.waiter`)
}

function compareWaiter(a: HostPermitWaiterRecord, b: HostPermitWaiterRecord): number {
  return a.enqueuedAt - b.enqueuedAt || a.waiterId.localeCompare(b.waiterId)
}

function readWaiterFile(path: string): { record?: HostPermitWaiterRecord; mtimeMs?: number; exists: boolean } {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink()) return { exists: true, mtimeMs: info.mtimeMs }
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<HostPermitWaiterRecord>
    if (
      typeof parsed?.resource === 'string' &&
      typeof parsed?.waiterId === 'string' &&
      typeof parsed?.owner === 'string' &&
      typeof parsed?.pid === 'number' &&
      typeof parsed?.enqueuedAt === 'number' &&
      typeof parsed?.heartbeatAt === 'number' &&
      typeof parsed?.expiresAt === 'number'
    ) {
      return { record: parsed as HostPermitWaiterRecord, mtimeMs: info.mtimeMs, exists: true }
    }
    return { exists: true, mtimeMs: info.mtimeMs }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { exists: false }
    try {
      const info = lstatSync(path)
      return { exists: true, mtimeMs: info.mtimeMs }
    } catch {
      return { exists: false }
    }
  }
}

function isWaiterReclaimable(
  entry: { record?: HostPermitWaiterRecord; mtimeMs?: number; exists: boolean },
  isAlive: (pid: number) => boolean,
  nowMs: number,
): boolean {
  if (!entry.exists) return false
  if (!entry.record) {
    return typeof entry.mtimeMs === 'number' && nowMs - entry.mtimeMs >= CORRUPT_GRACE_MS
  }
  if (!isAlive(entry.record.pid)) return true
  if (entry.record.expiresAt <= nowMs) return true
  return false
}

function safeReclaimWaiter(
  path: string,
  expectedWaiterId: string | undefined,
  isAlive: (pid: number) => boolean,
  nowMs: number,
): boolean {
  const fresh = readWaiterFile(path)
  if (!fresh.exists) return true
  if (!isWaiterReclaimable(fresh, isAlive, nowMs)) return false
  if (expectedWaiterId && fresh.record?.waiterId !== expectedWaiterId) return false
  const trash = `${path}.reclaim.${randomUUID()}`
  try {
    renameSync(path, trash)
    try {
      unlinkSync(trash)
    } catch {
      // Best-effort cleanup after atomic rename away from active waiter path.
    }
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
  }
}

function scanWaiters(
  dir: string,
  resource: string,
  isAlive: (pid: number) => boolean,
  nowMs: number,
  reclaimStale: boolean,
): HostPermitWaiterRecord[] {
  const prefix = `${resourceHash(resource)}-`
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const live: HostPermitWaiterRecord[] = []
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.waiter')) continue
    const file = join(dir, name)
    const entry = readWaiterFile(file)
    if (!entry.exists) continue
    if (isWaiterReclaimable(entry, isAlive, nowMs)) {
      if (reclaimStale) safeReclaimWaiter(file, entry.record?.waiterId, isAlive, nowMs)
      continue
    }
    if (entry.record && entry.record.resource === resource) {
      live.push(entry.record)
    } else if (!entry.record) {
      // Newly created in-flight waiter file; conservatively count it as live until CORRUPT_GRACE_MS elapses.
      const fallbackEnqueuedAt =
        typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs)
          ? Math.floor(entry.mtimeMs)
          : nowMs
      live.push({
        resource,
        waiterId: name.slice(prefix.length, -'.waiter'.length) || 'initializing',
        owner: 'initializing',
        pid: 0,
        enqueuedAt: fallbackEnqueuedAt,
        heartbeatAt: fallbackEnqueuedAt,
        expiresAt: fallbackEnqueuedAt + CORRUPT_GRACE_MS,
      })
    }
  }
  live.sort(compareWaiter)
  return live
}

function writeWaiterAtomically(file: string, record: HostPermitWaiterRecord): void {
  const tmp = `${file}.tmp.${randomUUID()}`
  let fd: number | undefined
  try {
    fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
    writeSync(fd, JSON.stringify(record))
    closeSync(fd)
    fd = undefined
    try {
      chmodSync(tmp, 0o600)
    } catch {
      // Ignore on filesystems without POSIX chmod semantics.
    }
    renameSync(tmp, file)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close error.
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // Best-effort cleanup.
    }
    throw error
  }
}

function toWaiters(live: readonly HostPermitWaiterRecord[], nowMs: number): HostPermitWaiter[] {
  return live.map((w, idx) => ({
    waiterId: w.waiterId,
    owner: w.owner,
    pid: w.pid,
    enqueuedAt: w.enqueuedAt,
    waitMs: Math.max(0, nowMs - w.enqueuedAt),
    position: idx + 1,
    expiresAt: w.expiresAt,
  }))
}

function oldestWaitMsFor(waiters: readonly HostPermitWaiter[]): number {
  return waiters.length ? Math.max(...waiters.map((w) => w.waitMs)) : 0
}

function findMatchingWaiter(
  liveWaiters: readonly HostPermitWaiterRecord[],
  owner: string,
  pid: number,
  waiterId?: string,
): { waiter: HostPermitWaiterRecord; index: number } | null {
  if (waiterId) {
    const idx = liveWaiters.findIndex(
      (w) => w.waiterId === waiterId && w.owner === owner && w.pid === pid,
    )
    if (idx >= 0) return { waiter: liveWaiters[idx], index: idx }
  }
  const idx = liveWaiters.findIndex((w) => w.owner === owner && w.pid === pid)
  return idx >= 0 ? { waiter: liveWaiters[idx], index: idx } : null
}

function refreshWaiterFile(
  dir: string,
  record: HostPermitWaiterRecord,
  nowMs: number,
  waiterTtlMs: number,
): HostPermitWaiterRecord | null {
  const file = waiterFileFor(dir, record.resource, record.waiterId)
  const fresh = readWaiterFile(file)
  if (
    !fresh.record ||
    fresh.record.waiterId !== record.waiterId ||
    fresh.record.pid !== record.pid ||
    fresh.record.owner !== record.owner ||
    fresh.record.expiresAt <= nowMs
  ) {
    return null
  }
  const updated: HostPermitWaiterRecord = {
    ...fresh.record,
    heartbeatAt: nowMs,
    expiresAt: nowMs + waiterTtlMs,
  }
  try {
    writeWaiterAtomically(file, updated)
    return updated
  } catch {
    return null
  }
}

function ensureWaiter(input: {
  dir: string
  resource: string
  owner: string
  pid: number
  waiterId?: string
  waiterTtlMs: number
  isAlive: (pid: number) => boolean
  nowMs: number
}): HostPermitWaiterRecord {
  const existing = scanWaiters(input.dir, input.resource, input.isAlive, input.nowMs, true)
  const matched = findMatchingWaiter(existing, input.owner, input.pid, input.waiterId)
  if (matched) {
    const refreshed = refreshWaiterFile(input.dir, matched.waiter, input.nowMs, input.waiterTtlMs)
    if (refreshed) return refreshed
  }
  const waiterId = randomUUID()
  const record: HostPermitWaiterRecord = {
    resource: input.resource,
    waiterId,
    owner: input.owner,
    pid: input.pid,
    enqueuedAt: input.nowMs,
    heartbeatAt: input.nowMs,
    expiresAt: input.nowMs + input.waiterTtlMs,
  }
  const file = waiterFileFor(input.dir, input.resource, waiterId)
  writeWaiterAtomically(file, record)
  return record
}

function removeWaiterFile(dir: string, resource: string, waiterId: string, pid?: number): boolean {
  const file = waiterFileFor(dir, resource, waiterId)
  const fresh = readWaiterFile(file)
  if (!fresh.exists) return false
  if (pid !== undefined && fresh.record && fresh.record.pid !== pid) return false
  try {
    unlinkSync(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
    throw error
  }
}

function readPermitFile(path: string): { record?: HostPermitRecord; mtimeMs?: number; exists: boolean } {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink()) return { exists: true, mtimeMs: info.mtimeMs }
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<HostPermitRecord>
    if (
      typeof parsed?.resource === 'string' &&
      typeof parsed?.slotIndex === 'number' &&
      typeof parsed?.permitId === 'string' &&
      typeof parsed?.owner === 'string' &&
      typeof parsed?.pid === 'number' &&
      typeof parsed?.acquiredAt === 'number' &&
      typeof parsed?.heartbeatAt === 'number' &&
      typeof parsed?.expiresAt === 'number'
    ) {
      return { record: parsed as HostPermitRecord, mtimeMs: info.mtimeMs, exists: true }
    }
    return { exists: true, mtimeMs: info.mtimeMs }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { exists: false }
    try {
      const info = lstatSync(path)
      return { exists: true, mtimeMs: info.mtimeMs }
    } catch {
      return { exists: false }
    }
  }
}

function isReclaimable(
  entry: { record?: HostPermitRecord; mtimeMs?: number; exists: boolean },
  isAlive: (pid: number) => boolean,
  nowMs: number,
): boolean {
  if (!entry.exists) return false
  if (!entry.record) {
    return typeof entry.mtimeMs === 'number' && nowMs - entry.mtimeMs >= CORRUPT_GRACE_MS
  }
  if (!isAlive(entry.record.pid)) return true
  if (entry.record.expiresAt <= nowMs && nowMs - entry.record.heartbeatAt >= STALE_HEARTBEAT_GRACE_MS) {
    return true
  }
  return false
}

const GUARD_STALE_MS = 5_000

function withSlotGuard<T>(
  file: string,
  pid: number,
  isAlive: (pid: number) => boolean,
  nowMs: number,
  fn: () => T,
): { acquired: true; value: T } | { acquired: false } {
  const guardPath = `${file}.guard`
  const token = randomUUID()
  const tryGrab = () => {
    let fd: number | undefined
    try {
      fd = openSync(guardPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
      writeSync(fd, JSON.stringify({ pid, token, at: nowMs }))
      closeSync(fd)
      fd = undefined
      return true
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close error.
        }
      }
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return false
      throw error
    }
  }
  let grabbed = tryGrab()
  if (!grabbed) {
    // Reclaim a dead or stale guard lockfile safely (never stealing a live guard holder).
    try {
      const info = lstatSync(guardPath)
      let stale = nowMs - info.mtimeMs >= GUARD_STALE_MS
      if (!stale && info.isFile()) {
        try {
          const parsed = JSON.parse(readFileSync(guardPath, 'utf8')) as { pid?: number }
          if (typeof parsed.pid === 'number' && !isAlive(parsed.pid)) stale = true
        } catch {
          // Leave newly created guard file alone until GUARD_STALE_MS elapses.
        }
      }
      if (stale) {
        const trash = `${guardPath}.stale.${randomUUID()}`
        try {
          renameSync(guardPath, trash)
          try {
            unlinkSync(trash)
          } catch {
            // Best-effort cleanup.
          }
        } catch {
          // Another process already cleaned it.
        }
        grabbed = tryGrab()
      }
    } catch {
      grabbed = tryGrab()
    }
  }
  if (!grabbed) return { acquired: false }
  try {
    return { acquired: true, value: fn() }
  } finally {
    try {
      const current = JSON.parse(readFileSync(guardPath, 'utf8')) as { token?: string }
      if (current.token === token) unlinkSync(guardPath)
    } catch {
      // Guard already removed or unreadable.
    }
  }
}

function safeReclaim(
  path: string,
  expectedPermitId: string | undefined,
  pid: number,
  isAlive: (pid: number) => boolean,
  nowMs: number,
): boolean {
  const guarded = withSlotGuard(path, pid, isAlive, nowMs, () => {
    const fresh = readPermitFile(path)
    if (!fresh.exists) return true
    if (!isReclaimable(fresh, isAlive, nowMs)) return false
    if (expectedPermitId && fresh.record?.permitId !== expectedPermitId) return false
    const trash = `${path}.reclaim.${randomUUID()}`
    try {
      renameSync(path, trash)
      try {
        unlinkSync(trash)
      } catch {
        // Best-effort cleanup after atomic rename away from active slot path.
      }
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
    }
  })
  return guarded.acquired ? guarded.value : false
}

function scanResource(
  dir: string,
  resource: string,
  isAlive: (pid: number) => boolean,
  nowMs: number,
  reclaimStale: boolean,
  reclaimPid = process.pid,
): { live: HostPermitRecord[]; freeSlots: number[] } {
  const live: HostPermitRecord[] = []
  const freeSlots: number[] = []
  for (let i = 0; i < MAX_PERMIT_SLOTS; i++) {
    const file = permitFileFor(dir, resource, i)
    const entry = readPermitFile(file)
    if (!entry.exists) {
      freeSlots.push(i)
      continue
    }
    if (isReclaimable(entry, isAlive, nowMs)) {
      if (reclaimStale) {
        if (safeReclaim(file, entry.record?.permitId, reclaimPid, isAlive, nowMs)) {
          freeSlots.push(i)
        } else {
          // Another process beat us and installed a fresh live permit; re-read so live count stays accurate.
          const latest = readPermitFile(file)
          if (latest.record && !isReclaimable(latest, isAlive, nowMs)) live.push(latest.record)
        }
      }
      continue
    }
    if (entry.record) {
      live.push(entry.record)
    } else {
      // Newly created in-flight lockfile; treat slot as occupied for this scan.
      live.push({
        resource,
        slotIndex: i,
        max: 1,
        permitId: '',
        owner: 'initializing',
        pid: 0,
        acquiredAt: nowMs,
        heartbeatAt: nowMs,
        expiresAt: nowMs + CORRUPT_GRACE_MS,
      })
    }
  }
  return { live, freeSlots }
}

function toHolders(live: readonly HostPermitRecord[]): HostPermitHolder[] {
  return live.map(({ slotIndex, owner, pid, acquiredAt, expiresAt }) => ({
    slotIndex,
    owner,
    pid,
    acquiredAt,
    expiresAt,
  }))
}

export function permitStatus(
  input: { resource: string; max?: number } & HostPermitOptions,
): HostPermitSummary {
  const resource = normalizeHostResource(input.resource)
  const max = resolvePermitMax(resource, input.max, input.env)
  const dir = resolvePermitDir(input)
  const isAlive = input.isAlive ?? defaultIsAlive
  const nowMs = (input.now ?? Date.now)()
  const { live } = scanResource(dir, resource, isAlive, nowMs, false)
  const liveWaiters = scanWaiters(dir, resource, isAlive, nowMs, false)
  const waiters = toWaiters(liveWaiters, nowMs)
  return {
    resource,
    max,
    active: live.length,
    available: Math.max(0, max - live.length),
    holders: toHolders(live),
    queuedWaiters: waiters.length,
    oldestWaitMs: oldestWaitMsFor(waiters),
    waiters,
  }
}

export function listHostPermits(options?: HostPermitOptions): HostPermitSummary[] {
  const dir = resolvePermitDirReadOnly(options)
  if (!dir) return []
  const isAlive = options?.isAlive ?? defaultIsAlive
  const nowMs = (options?.now ?? Date.now)()
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const resources = new Map<string, number | undefined>()
  for (const name of names) {
    if (name.endsWith('.permit')) {
      const entry = readPermitFile(join(dir, name))
      if (entry.record && !isReclaimable(entry, isAlive, nowMs)) {
        const key = entry.record.resource.trim().toLowerCase()
        if (!hostResourceRe.test(key)) continue
        const validMax =
          Number.isInteger(entry.record.max) && entry.record.max >= 1 && entry.record.max <= MAX_PERMIT_SLOTS
            ? entry.record.max
            : undefined
        const prev = resources.get(key)
        resources.set(
          key,
          validMax !== undefined ? (prev !== undefined ? Math.max(prev, validMax) : validMax) : prev,
        )
      }
    } else if (name.endsWith('.waiter')) {
      const entry = readWaiterFile(join(dir, name))
      if (entry.record && !isWaiterReclaimable(entry, isAlive, nowMs)) {
        const key = entry.record.resource.trim().toLowerCase()
        if (!hostResourceRe.test(key)) continue
        if (!resources.has(key)) resources.set(key, undefined)
      }
    }
  }
  const summaries: HostPermitSummary[] = []
  for (const [resource, recordedMax] of resources.entries()) {
    const max = resolvePermitMax(resource, recordedMax, options?.env)
    const { live } = scanResource(dir, resource, isAlive, nowMs, false)
    const liveWaiters = scanWaiters(dir, resource, isAlive, nowMs, false)
    if (!live.length && !liveWaiters.length) continue
    const waiters = toWaiters(liveWaiters, nowMs)
    summaries.push({
      resource,
      max,
      active: live.length,
      available: Math.max(0, max - live.length),
      holders: toHolders(live),
      queuedWaiters: waiters.length,
      oldestWaitMs: oldestWaitMsFor(waiters),
      waiters,
    })
  }
  summaries.sort((a, b) => b.queuedWaiters - a.queuedWaiters || b.oldestWaitMs - a.oldestWaitMs || a.resource.localeCompare(b.resource))
  return summaries
}

export function cancelPermitWait(
  input: { resource: string; waiterId?: string; owner?: string } & HostPermitOptions,
) {
  const resource = normalizeHostResource(input.resource)
  const dir = resolvePermitDirReadOnly(input)
  if (!dir) return { cancelled: false as const, resource }
  const isAlive = input.isAlive ?? defaultIsAlive
  const nowMs = (input.now ?? Date.now)()
  const pid = input.pid
  if (input.waiterId?.trim()) {
    const removed = removeWaiterFile(dir, resource, input.waiterId.trim(), pid)
    return { cancelled: removed, resource, waiterId: input.waiterId.trim() }
  }
  const owner = input.owner?.trim()
  if (!owner || pid === undefined) return { cancelled: false as const, resource }
  const liveWaiters = scanWaiters(dir, resource, isAlive, nowMs, false)
  let removedAny = false
  for (const w of liveWaiters) {
    if (w.owner === owner && w.pid === pid) {
      if (removeWaiterFile(dir, resource, w.waiterId, pid)) removedAny = true
    }
  }
  return { cancelled: removedAny, resource }
}

export function releaseWaitersForPid(pid: number, options?: HostPermitOptions): number {
  const dir = resolvePermitDirReadOnly(options)
  if (!dir || !Number.isInteger(pid) || pid <= 0) return 0
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!name.endsWith('.waiter')) continue
    const file = join(dir, name)
    const entry = readWaiterFile(file)
    if (entry.record && entry.record.pid === pid) {
      try {
        unlinkSync(file)
        removed += 1
      } catch {
        // Best-effort cleanup.
      }
    }
  }
  return removed
}

export function tryAcquirePermit(
  input: { resource: string; owner: string; max?: number; leaseMs?: number; waiterId?: string } & HostPermitOptions,
) {
  const resource = normalizeHostResource(input.resource)
  const owner = input.owner.trim()
  if (!owner || owner.length > 128) throw Error('Host permit owner must be a non-empty string (<= 128 chars).')
  const max = resolvePermitMax(resource, input.max, input.env)
  const leaseMs =
    input.leaseMs !== undefined
      ? Math.max(5_000, Math.min(3_600_000, Math.floor(input.leaseMs)))
      : DEFAULT_PERMIT_LEASE_MS
  const dir = resolvePermitDir(input)
  const isAlive = input.isAlive ?? defaultIsAlive
  const now = input.now ?? Date.now
  const pid = input.pid ?? process.pid
  const nowMs = now()

  const { live, freeSlots } = scanResource(dir, resource, isAlive, nowMs, true, pid)
  const liveWaiters = scanWaiters(dir, resource, isAlive, nowMs, true)
  const waitersView = toWaiters(liveWaiters, nowMs)
  const matchedWaiter = findMatchingWaiter(liveWaiters, owner, pid, input.waiterId)
  const aheadCount = matchedWaiter ? matchedWaiter.index : liveWaiters.length
  const available = Math.max(0, max - live.length)

  if (live.length >= max || aheadCount >= available) {
    return {
      acquired: false as const,
      resource,
      max,
      active: live.length,
      holders: toHolders(live),
      queuedWaiters: waitersView.length,
      oldestWaitMs: oldestWaitMsFor(waitersView),
      waiters: waitersView,
      ...(matchedWaiter
        ? {
            waiterId: matchedWaiter.waiter.waiterId,
            enqueuedAt: matchedWaiter.waiter.enqueuedAt,
            queuePosition: matchedWaiter.index + 1,
            waitMs: Math.max(0, nowMs - matchedWaiter.waiter.enqueuedAt),
          }
        : {}),
      ...(live.length < max && aheadCount >= available ? { queuedAhead: aheadCount } : {}),
      next: 'run_other_steps_or_wait' as const,
    }
  }

  for (const slotIndex of freeSlots) {
    if (slotIndex >= max) break
    const file = permitFileFor(dir, resource, slotIndex)
    const permitId = randomUUID()
    const record: HostPermitRecord = {
      resource,
      slotIndex,
      max,
      permitId,
      owner,
      pid,
      acquiredAt: nowMs,
      heartbeatAt: nowMs,
      expiresAt: nowMs + leaseMs,
    }
    let fd: number | undefined
    try {
      fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
      writeSync(fd, JSON.stringify(record))
      closeSync(fd)
      fd = undefined
      try {
        chmodSync(file, 0o600)
      } catch {
        // Ignore on filesystems without POSIX chmod semantics.
      }
      // Post-create check: stay strictly within `max` AND never jump ahead of a strictly earlier live waiter.
      const checkNow = now()
      const after = scanResource(dir, resource, isAlive, checkNow, false)
      const afterWaiters = scanWaiters(dir, resource, isAlive, checkNow, false)
      const olderAhead = afterWaiters.filter((w) => {
        if (matchedWaiter && w.waiterId === matchedWaiter.waiter.waiterId) return false
        return matchedWaiter
          ? compareWaiter(w, matchedWaiter.waiter) < 0
          : w.enqueuedAt < record.acquiredAt
      }).length
      const otherLiveHolders = after.live.filter((h) => h.permitId !== permitId)
      if (after.live.length > max || otherLiveHolders.length + olderAhead >= max) {
        releasePermit({ resource, permitId, dir, pid, isAlive, now })
        const afterWaitersView = toWaiters(afterWaiters, checkNow)
        const afterMatched = findMatchingWaiter(afterWaiters, owner, pid, matchedWaiter?.waiter.waiterId ?? input.waiterId)
        return {
          acquired: false as const,
          resource,
          max,
          active: otherLiveHolders.length,
          holders: toHolders(otherLiveHolders),
          queuedWaiters: afterWaitersView.length,
          oldestWaitMs: oldestWaitMsFor(afterWaitersView),
          waiters: afterWaitersView,
          ...(afterMatched
            ? {
                waiterId: afterMatched.waiter.waiterId,
                enqueuedAt: afterMatched.waiter.enqueuedAt,
                queuePosition: afterMatched.index + 1,
                waitMs: Math.max(0, checkNow - afterMatched.waiter.enqueuedAt),
              }
            : {}),
          ...(otherLiveHolders.length < max && olderAhead > 0 ? { queuedAhead: olderAhead } : {}),
          next: 'run_other_steps_or_wait' as const,
        }
      }
      if (matchedWaiter) {
        removeWaiterFile(dir, resource, matchedWaiter.waiter.waiterId, pid)
      }
      return {
        acquired: true as const,
        resource,
        slotIndex,
        max,
        permitId,
        owner,
        pid,
        acquiredAt: record.acquiredAt,
        expiresAt: record.expiresAt,
        ...(matchedWaiter
          ? {
              enqueuedAt: matchedWaiter.waiter.enqueuedAt,
              totalWaitMs: Math.max(0, checkNow - matchedWaiter.waiter.enqueuedAt),
            }
          : {}),
      }
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close error.
        }
      }
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue
      throw error
    }
  }

  const finalNow = now()
  const finalScan = scanResource(dir, resource, isAlive, finalNow, false)
  const finalWaiters = scanWaiters(dir, resource, isAlive, finalNow, false)
  const finalWaitersView = toWaiters(finalWaiters, finalNow)
  const finalMatched = findMatchingWaiter(finalWaiters, owner, pid, matchedWaiter?.waiter.waiterId ?? input.waiterId)
  return {
    acquired: false as const,
    resource,
    max,
    active: finalScan.live.length,
    holders: toHolders(finalScan.live),
    queuedWaiters: finalWaitersView.length,
    oldestWaitMs: oldestWaitMsFor(finalWaitersView),
    waiters: finalWaitersView,
    ...(finalMatched
      ? {
          waiterId: finalMatched.waiter.waiterId,
          enqueuedAt: finalMatched.waiter.enqueuedAt,
          queuePosition: finalMatched.index + 1,
          waitMs: Math.max(0, finalNow - finalMatched.waiter.enqueuedAt),
        }
      : {}),
    next: 'run_other_steps_or_wait' as const,
  }
}

export async function acquirePermit(
  input: {
    resource: string
    owner: string
    max?: number
    waitSeconds?: number
    leaseMs?: number
    pollMs?: number
    waiterId?: string
    signal?: AbortSignal
  } & HostPermitOptions,
) {
  const waitSec =
    input.waitSeconds !== undefined
      ? Math.max(0, Math.min(60, Math.floor(input.waitSeconds)))
      : 0
  const pollMs = Math.max(25, Math.min(2_000, Math.floor(input.pollMs ?? 250)))
  const now = input.now ?? Date.now
  const isAlive = input.isAlive ?? defaultIsAlive
  const pid = input.pid ?? process.pid
  const waiterTtlMs = resolveWaiterTtlMs(input.waiterTtlMs)
  const wallStarted = Date.now()
  let attempt = tryAcquirePermit(input)
  if (attempt.acquired || waitSec === 0) {
    return {
      ...attempt,
      waitedMs: 0,
      ...(attempt.acquired && 'totalWaitMs' in attempt && attempt.totalWaitMs !== undefined
        ? { totalWaitMs: attempt.totalWaitMs }
        : {}),
    }
  }

  const resource = normalizeHostResource(input.resource)
  const owner = input.owner.trim()
  const dir = resolvePermitDir(input)
  let waiter = ensureWaiter({
    dir,
    resource,
    owner,
    pid,
    waiterId: input.waiterId ?? ('waiterId' in attempt ? attempt.waiterId : undefined),
    waiterTtlMs,
    isAlive,
    nowMs: now(),
  })
  let lastHeartbeatWallMs = Date.now()
  const heartbeatIntervalMs = Math.max(50, Math.min(2_000, Math.floor(waiterTtlMs / 3)))

  // Retry once immediately after registering FIFO waiter in case the holder released concurrently.
  attempt = tryAcquirePermit({ ...input, waiterId: waiter.waiterId })
  if (attempt.acquired) {
    const waitedMs = Math.max(0, Date.now() - wallStarted)
    return {
      ...attempt,
      waitedMs,
      totalWaitMs: 'totalWaitMs' in attempt && attempt.totalWaitMs !== undefined ? attempt.totalWaitMs : waitedMs,
    }
  }

  const wallDeadline = wallStarted + waitSec * 1000
  let aborted = Boolean(input.signal?.aborted)
  while (!aborted) {
    const remaining = wallDeadline - Date.now()
    if (remaining <= 0) break
    try {
      await delay(Math.min(pollMs, heartbeatIntervalMs, remaining), undefined, { signal: input.signal })
    } catch {
      aborted = true
      break
    }
    if (input.signal?.aborted) {
      aborted = true
      break
    }
    const wallNow = Date.now()
    if (wallNow - lastHeartbeatWallMs >= heartbeatIntervalMs) {
      const tickNow = now()
      const refreshed = refreshWaiterFile(dir, waiter, tickNow, waiterTtlMs)
      if (refreshed) {
        waiter = refreshed
        lastHeartbeatWallMs = wallNow
      } else {
        waiter = ensureWaiter({
          dir,
          resource,
          owner,
          pid,
          waiterId: waiter.waiterId,
          waiterTtlMs,
          isAlive,
          nowMs: tickNow,
        })
        lastHeartbeatWallMs = wallNow
      }
    }
    attempt = tryAcquirePermit({ ...input, waiterId: waiter.waiterId })
    if (attempt.acquired) {
      const waitedMs = Math.max(0, Date.now() - wallStarted)
      return {
        ...attempt,
        waitedMs,
        totalWaitMs:
          'totalWaitMs' in attempt && attempt.totalWaitMs !== undefined
            ? attempt.totalWaitMs
            : Math.max(waitedMs, now() - waiter.enqueuedAt),
      }
    }
  }

  const endedWallAt = Date.now()
  const endedLogicalAt = now()
  if (aborted) {
    // Aborted wait releases queue position immediately so downstream waiters never stall.
    removeWaiterFile(dir, resource, waiter.waiterId, pid)
    return {
      ...attempt,
      aborted: true as const,
      timedOut: true as const,
      waitedMs: Math.max(0, endedWallAt - wallStarted),
      next: 'renew_claim_and_retry_or_run_other_steps' as const,
    }
  }

  // Bounded wait timeout preserves FIFO position for waiterTtlMs so caller can renew claim and re-enter acquirePermit.
  refreshWaiterFile(dir, waiter, endedLogicalAt, waiterTtlMs)
  const latestWaiters = scanWaiters(dir, resource, isAlive, endedLogicalAt, false)
  const waitersView = toWaiters(latestWaiters, endedLogicalAt)
  const selfIdx = latestWaiters.findIndex((w) => w.waiterId === waiter.waiterId)
  return {
    ...attempt,
    timedOut: true as const,
    waiterId: waiter.waiterId,
    enqueuedAt: waiter.enqueuedAt,
    ...(selfIdx >= 0 ? { queuePosition: selfIdx + 1 } : {}),
    waitMs: Math.max(0, endedLogicalAt - waiter.enqueuedAt),
    queuedWaiters: waitersView.length,
    oldestWaitMs: oldestWaitMsFor(waitersView),
    waiters: waitersView,
    waitedMs: Math.max(0, endedWallAt - wallStarted),
    next: 'renew_claim_and_retry_or_run_other_steps' as const,
  }
}

export function renewPermit(
  input: { resource: string; permitId: string; leaseMs?: number } & HostPermitOptions,
) {
  const resource = normalizeHostResource(input.resource)
  const permitId = input.permitId.trim()
  if (!permitId) throw Error('Host permitId is required.')
  const leaseMs =
    input.leaseMs !== undefined
      ? Math.max(5_000, Math.min(3_600_000, Math.floor(input.leaseMs)))
      : DEFAULT_PERMIT_LEASE_MS
  const dir = resolvePermitDir(input)
  const nowMs = (input.now ?? Date.now)()
  const pid = input.pid

  for (let i = 0; i < MAX_PERMIT_SLOTS; i++) {
    const file = permitFileFor(dir, resource, i)
    const entry = readPermitFile(file)
    if (!entry.record || entry.record.permitId !== permitId) continue
    if (pid !== undefined && entry.record.pid !== pid)
      throw Error('Host permit is owned by another process.')
    if (entry.record.expiresAt <= nowMs)
      throw Error('Host permit already expired. Re-acquire before continuing.')
    const updated: HostPermitRecord = {
      ...entry.record,
      heartbeatAt: nowMs,
      expiresAt: nowMs + leaseMs,
    }
    let fd: number | undefined
    try {
      fd = openSync(file, constants.O_RDWR)
      const current = JSON.parse(readFileSync(fd, 'utf8')) as Partial<HostPermitRecord>
      if (
        current.permitId !== permitId ||
        (pid !== undefined && current.pid !== pid) ||
        typeof current.expiresAt !== 'number' ||
        current.expiresAt <= nowMs
      )
        throw Error('Host permit changed or expired.')
      ftruncateSync(fd, 0)
      writeSync(fd, JSON.stringify(updated), 0, 'utf8')
      closeSync(fd)
      fd = undefined
      return {
        renewed: true as const,
        resource,
        slotIndex: i,
        permitId,
        expiresAt: updated.expiresAt,
      }
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close error.
        }
      }
      throw error
    }
  }
  throw Error('Host permit not held or already expired.')
}

export function releasePermit(
  input: { resource: string; permitId: string } & HostPermitOptions,
) {
  const resource = normalizeHostResource(input.resource)
  const permitId = input.permitId.trim()
  if (!permitId) throw Error('Host permitId is required.')
  const dir = resolvePermitDir(input)
  const isAlive = input.isAlive ?? defaultIsAlive
  const nowMs = (input.now ?? Date.now)()
  const guardPid = input.pid ?? process.pid
  for (let i = 0; i < MAX_PERMIT_SLOTS; i++) {
    const file = permitFileFor(dir, resource, i)
    const entry = readPermitFile(file)
    if (!entry.record || entry.record.permitId !== permitId) continue
    const guarded = withSlotGuard(file, guardPid, isAlive, nowMs, () => {
      const fresh = readPermitFile(file)
      if (!fresh.record || fresh.record.permitId !== permitId) {
        return { released: true as const, alreadyReleased: true as const, resource, permitId }
      }
      if (input.pid !== undefined && fresh.record.pid !== input.pid)
        throw Error('Host permit is owned by another process.')
      try {
        unlinkSync(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
      }
      return { released: true as const, resource, permitId, slotIndex: i }
    })
    if (guarded.acquired) return guarded.value
    // Guard held concurrently by a reclaimer/holder; re-check once if permit already changed.
    const after = readPermitFile(file)
    if (!after.record || after.record.permitId !== permitId) {
      return { released: true as const, alreadyReleased: true as const, resource, permitId }
    }
    throw Error('Host permit is busy; retry release.')
  }
  return { released: true as const, alreadyReleased: true as const, resource, permitId }
}
