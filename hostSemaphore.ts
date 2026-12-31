import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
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

export type HostPermitOptions = {
  dir?: string
  pid?: number
  isAlive?: (pid: number) => boolean
  now?: () => number
  env?: NodeJS.ProcessEnv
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
  const dir = raw || join(homedir(), '.bakery', 'host-permits')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.isSymbolicLink())
    throw Error('Host permit directory must be a real directory.')
  return dir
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

function permitFileFor(dir: string, resource: string, slotIndex: number): string {
  const hash = createHash('sha256').update(resource, 'utf8').digest('hex').slice(0, 24)
  return join(dir, `${hash}-${slotIndex}.permit`)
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
) {
  const resource = normalizeHostResource(input.resource)
  const max = resolvePermitMax(resource, input.max, input.env)
  const dir = resolvePermitDir(input)
  const isAlive = input.isAlive ?? defaultIsAlive
  const nowMs = (input.now ?? Date.now)()
  const { live } = scanResource(dir, resource, isAlive, nowMs, false)
  return {
    resource,
    max,
    active: live.length,
    available: Math.max(0, max - live.length),
    holders: toHolders(live),
  }
}

export function tryAcquirePermit(
  input: { resource: string; owner: string; max?: number; leaseMs?: number } & HostPermitOptions,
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
  if (live.length >= max) {
    return {
      acquired: false as const,
      resource,
      max,
      active: live.length,
      holders: toHolders(live),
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
      // Post-create check: if another process concurrently grabbed a higher slot under a lower max,
      // stay strictly within `max` by releasing and returning busy.
      const after = scanResource(dir, resource, isAlive, now(), false)
      if (after.live.length > max) {
        releasePermit({ resource, permitId, dir, pid, isAlive, now })
        return {
          acquired: false as const,
          resource,
          max,
          active: after.live.length - 1,
          holders: toHolders(after.live.filter((h) => h.permitId !== permitId)),
          next: 'run_other_steps_or_wait' as const,
        }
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

  const finalScan = scanResource(dir, resource, isAlive, now(), false)
  return {
    acquired: false as const,
    resource,
    max,
    active: finalScan.live.length,
    holders: toHolders(finalScan.live),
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
    signal?: AbortSignal
  } & HostPermitOptions,
) {
  const waitSec =
    input.waitSeconds !== undefined
      ? Math.max(0, Math.min(60, Math.floor(input.waitSeconds)))
      : 0
  const pollMs = Math.max(25, Math.min(2_000, Math.floor(input.pollMs ?? 250)))
  const started = Date.now()
  let attempt = tryAcquirePermit(input)
  if (attempt.acquired || waitSec === 0) {
    return { ...attempt, waitedMs: 0 }
  }
  const deadline = started + waitSec * 1000
  while (!input.signal?.aborted) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    try {
      await delay(Math.min(pollMs, remaining), undefined, { signal: input.signal })
    } catch {
      break
    }
    attempt = tryAcquirePermit(input)
    if (attempt.acquired) {
      return { ...attempt, waitedMs: Math.max(0, Date.now() - started) }
    }
  }
  return {
    ...attempt,
    timedOut: true as const,
    waitedMs: Math.max(0, Date.now() - started),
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
