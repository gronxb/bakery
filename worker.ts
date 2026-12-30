import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { isIPv4 } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

export const slotPattern = /^[a-z0-9][a-z0-9_-]{0,31}@[a-f0-9-]{36}$/
export const WORKER_PROTOCOL_VERSION = 3
export const WORKER_FEATURES = ['gates', 'waitSeconds', 'journal', 'reconcile_request'] as const
export type WorkerFeature = (typeof WORKER_FEATURES)[number]

const requestId = z.string().uuid()
const stopped = z.literal(true)
const fence = z.string().uuid()
const head = z.string().regex(/^[a-f0-9]{40}$/)
const number = z.number().int().positive()
const revision = z.string().min(1)

const gateChoice = z.enum(['review', 'linux', 'macos', 'windows'])
const waitSeconds = z.number().int().min(0).max(25).optional()

export const workerActions = {
  work: z.strictObject({ requestId, gates: z.array(gateChoice).min(1).max(4).optional(), waitSeconds }),
  take: z.strictObject({ requestId }),
  release: z.strictObject({ number, fence, stopped }),
  renew: z.strictObject({ number, revision, fence }),
  recover: z.strictObject({ requestId, kind: z.literal('issue'), stopped }),
  candidate_submit: z.strictObject({ number, revision, fence, base: head, head, repair: z.boolean().optional(), stopped }),
  candidate_withdraw: z.strictObject({ candidate: requestId, stopped }),
  candidate_acceptance: z.strictObject({
    number, landed: head, head,
    issueDigest: z.string().regex(/^[a-f0-9]{64}$/), revalidate: z.boolean().optional(),
    count: z.number().int().positive(), evidence: z.string().trim().min(1).max(4000), stopped,
  }),
  candidate_take: z.strictObject({ requestId, gates: z.array(gateChoice).min(1).max(4).optional(), waitSeconds }),
  candidate_recover: z.strictObject({ requestId, stopped }),
  candidate_report: z.strictObject({
    fence,
    head,
    verdict: z.enum(['pass', 'blocked', 'released']),
    count: z.number().int().nonnegative(),
    evidence: z.string().trim().min(1).max(4000),
    stopped,
  }),
  reconcile_request: z.strictObject({ requestId }),
} as const

export type WorkerAction = keyof typeof workerActions
export const workerActionList = Object.keys(workerActions) as [WorkerAction, ...WorkerAction[]]
export const builderActions = new Set<WorkerAction>([
  'take',
  'release',
  'renew',
  'recover',
  'candidate_submit',
  'candidate_withdraw',
])
export const verifierActions = new Set<WorkerAction>([
  'candidate_acceptance',
  'candidate_take',
  'candidate_recover',
  'candidate_report',
])

export function isTailscaleIPv4(ip: string) {
  if (!isIPv4(ip)) return false
  const parts = ip.split('.').map(Number)
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

export function isLoopbackHost(host: string) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

export function parseCoordinatorUrl(input: { url?: string; host?: string; port?: number }) {
  const raw = input.url ?? (input.host ? `http://${input.host}:${input.port ?? 4388}/worker` : '')
  if (!raw) throw Error('Provide --url (https, loopback, or Tailscale) or --host.')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw Error('Invalid coordinator URL.')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw Error('Coordinator URL must not include credentials, query or fragment.')
  if (parsed.pathname === '' || parsed.pathname === '/') parsed.pathname = '/worker'
  if (parsed.pathname !== '/worker') throw Error('Coordinator URL path must be /worker.')
  if (parsed.protocol === 'https:') return parsed.toString()
  if (parsed.protocol === 'http:') {
    if (isLoopbackHost(parsed.hostname) || isTailscaleIPv4(parsed.hostname)) return parsed.toString()
    throw Error('Plain HTTP is only allowed on loopback (127.0.0.1/[::1]) or Tailscale IPv4. Use https:// otherwise.')
  }
  throw Error('Coordinator URL must use https://, loopback http://, or Tailscale http://.')
}

export function readWorkerToken(tokenFile?: string, env: NodeJS.ProcessEnv = process.env) {
  if (tokenFile) {
    const info = lstatSync(tokenFile)
    if (!info.isFile()) throw Error('Token file must be a regular file.')
    const token = readFileSync(tokenFile, 'utf8').trim()
    if (!token) throw Error('Token file is empty.')
    return token
  }
  const fromEnv = env.BAKERY_WORKER_TOKEN?.trim()
  return fromEnv || undefined
}

export const workerActionDescriptions: Record<WorkerAction, string> = {
  work: 'Unified pull-loop step: assigns the highest-leverage verification check first (unblocking main), or an independent ready issue when verification is caught up. Reuse requestId UUID on retry.',
  take: 'Reserve one independent ready issue for this worker slot. Reuse the same requestId UUID on retry.',
  release: 'Release your active issue reservation only after stopping work (stopped: true).',
  renew: 'Renew an active issue reservation with its current fence and GitHub revision.',
  recover: 'Release a lost issue reservation by its original requestId after confirming the worker stopped.',
  candidate_submit: 'Hand off one linear, scoped commit built on an ancestor of target. No PR or merge.',
  candidate_withdraw: 'Withdraw your own unmerged candidate after all active checks stop.',
  candidate_acceptance: 'Attest independent acceptance after a completed direct landing. Supply exact issue commit, batch head and issueDigest = SHA256 of UTF-8 JSON.stringify([title, body, closed_at]) as reviewed. Use revalidate only after retesting changed requirements. Does not publish labels.',
  candidate_take: 'Reserve one independent exact-commit verification check. Returns candidate ref, parent, head, issue number and scope.',
  candidate_recover: 'Release a lost candidate verification check by its original requestId after confirming stop.',
  candidate_report: 'Report verification evidence for the exact tested candidate SHA after stopping. Pass requires count > 0.',
  reconcile_request: 'Read-only status check for one of this slot’s own requestIds (never exposes tokens or fences). Used on reconnect to resume active work or confirm an already-accepted report without re-running checks.',
}

const poolEntrySchema = z.object({
  slot: z.string().regex(slotPattern),
  token: z.string().min(1).optional(),
  roles: z.array(z.string().min(1)).optional(),
})

export type PoolSlotEntry = z.infer<typeof poolEntrySchema>

export function loadSlotPool(poolFile: string): PoolSlotEntry[] {
  const info = lstatSync(poolFile)
  if (!info.isFile()) throw Error('Slot pool file must be a regular file.')
  const raw = JSON.parse(readFileSync(poolFile, 'utf8'))
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray(raw.slots)
      ? raw.slots
      : raw && typeof raw === 'object' && typeof raw.slot === 'string'
        ? [raw]
        : null
  if (!list || !list.length) throw Error('Slot pool file must contain at least one slot.')
  const entries = list.map((item) => poolEntrySchema.parse(item))
  const seen = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.slot)) throw Error('Duplicate slot in slot pool file.')
    seen.add(entry.slot)
  }
  return entries
}

function defaultIsAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function acquirePoolSlot(
  poolFile: string,
  options?: {
    lockDir?: string
    pid?: number
    isAlive?: (pid: number) => boolean
    now?: () => number
  },
) {
  const entries = loadSlotPool(poolFile)
  const lockDir =
    options?.lockDir ??
    process.env.BAKERY_WORKER_LOCK_DIR ??
    join(dirname(resolve(poolFile)), '.bakery-slot-locks')
  mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  if (!lstatSync(lockDir).isDirectory()) throw Error('Slot lock directory must be a real directory.')
  const pid = options?.pid ?? process.pid
  const isAlive = options?.isAlive ?? defaultIsAlive
  const now = options?.now ?? Date.now
  const leaseId = randomUUID()

  const lockFileFor = (slot: string) =>
    join(lockDir, createHash('sha256').update(slot, 'utf8').digest('hex').slice(0, 24) + '.lock')

  const tryCreate = (path: string, id: string) => {
    let fd: number | undefined
    let created = false
    try {
      fd = openSync(path, 'wx', 0o600)
      created = true
      writeSync(fd, JSON.stringify({ pid, leaseId: id, acquiredAt: now() }) + '\n')
      return true
    } catch (error) {
      if (fd !== undefined) {
        closeSync(fd)
        fd = undefined
      }
      if (created) {
        try {
          unlinkSync(path)
        } catch {
          // Best-effort cleanup of half-written lockfile.
        }
      }
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return false
      throw error
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  const removeOwned = (path: string, id: string) => {
    try {
      if (!lstatSync(path).isFile()) return
      const current = JSON.parse(readFileSync(path, 'utf8'))
      if (current?.leaseId === id && current?.pid === pid) unlinkSync(path)
    } catch {
      // Already removed or replaced.
    }
  }

  const makeLease = (entry: PoolSlotEntry, lockPath: string) => {
    let released = false
    const release = () => {
      if (released) return
      released = true
      removeOwned(lockPath, leaseId)
    }
    return { ...entry, lockPath, release }
  }

  const isStaleLock = (path: string) => {
    const stat = lstatSync(path)
    if (!stat.isFile()) return false
    const raw = readFileSync(path, 'utf8')
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed?.pid === 'number') return !isAlive(parsed.pid)
    } catch {
      // Corrupt or truncated lockfile; only reclaim after grace window.
    }
    return now() - stat.mtimeMs > 5000
  }

  const tryAcquireReclaimGuard = (reclaimPath: string, guardId: string) => {
    if (tryCreate(reclaimPath, guardId)) return true
    try {
      const stat = lstatSync(reclaimPath)
      if (!stat.isFile()) return false
      let stale = now() - stat.mtimeMs > 5000
      if (stale) {
        try {
          const parsed = JSON.parse(readFileSync(reclaimPath, 'utf8'))
          if (typeof parsed?.pid === 'number' && isAlive(parsed.pid)) stale = false
        } catch {
          // Truncated/corrupt reclaim guard older than grace window can be replaced.
        }
      }
      if (stale) {
        unlinkSync(reclaimPath)
        return tryCreate(reclaimPath, guardId)
      }
    } catch {
      return false
    }
    return false
  }

  // Pass 1: Prefer cleanly unlocked slots first.
  for (const entry of entries) {
    const lockPath = lockFileFor(entry.slot)
    if (tryCreate(lockPath, leaseId)) return makeLease(entry, lockPath)
  }

  // Pass 2: Guarded dead-PID reclamation (coordinator still enforces active work reconciliation).
  for (const entry of entries) {
    const lockPath = lockFileFor(entry.slot)
    const reclaimPath = lockPath + '.reclaim'
    const guardId = randomUUID()
    if (!tryAcquireReclaimGuard(reclaimPath, guardId)) continue
    try {
      let shouldUnlink = false
      try {
        shouldUnlink = isStaleLock(lockPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          if (tryCreate(lockPath, leaseId)) return makeLease(entry, lockPath)
        }
        continue
      }
      if (!shouldUnlink) continue
      try {
        unlinkSync(lockPath)
      } catch {
        continue
      }
      if (tryCreate(lockPath, leaseId)) return makeLease(entry, lockPath)
    } finally {
      removeOwned(reclaimPath, guardId)
    }
  }

  throw Error(`All ${entries.length} local worker slot(s) in pool are currently leased.`)
}

const defaultRetryDelaysMs = [300, 600, 1200, 2400, 4000, 5000] as const
const retryableStatuses = new Set([502, 503, 504])

function isTransientFetchError(error: unknown) {
  if (!(error instanceof Error)) return false
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return false
  const cause = (error as { cause?: { code?: string; message?: string } }).cause
  const code = cause?.code ?? (error as NodeJS.ErrnoException).code
  if (code && /^(ERR_TLS|CERT_|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED|ERR_INVALID)/i.test(code)) return false
  if (cause?.message && /redirect|certificate|tls|ssl/i.test(cause.message)) return false
  if (
    code &&
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'EPIPE',
      'ETIMEDOUT',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'UND_ERR_SOCKET',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
    ].includes(code)
  )
    return true
  return error instanceof TypeError && /fetch failed|network|socket|connect/i.test(error.message)
}

// All worker actions carry an idempotent requestId or fence+head, so retrying transient
// transport/502/503/504 errors during a coordinator restart never duplicates work.
export async function postWorkerAction(
  send: typeof fetch,
  endpoint: string,
  headers: Record<string, string>,
  payload: string,
  options?: {
    retryDelaysMs?: readonly number[]
    timeoutMs?: number
    sleep?: (ms: number) => Promise<void>
  },
): Promise<{ ok: boolean; status: number; text: string; coordinatorProtocol?: number }> {
  const delays = options?.retryDelaysMs ?? defaultRetryDelaysMs
  const timeoutMs = options?.timeoutMs ?? 120000
  const sleep = options?.sleep ?? ((ms: number) => delay(ms))
  const deadline = Date.now() + timeoutMs

  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return {
        ok: false,
        status: 503,
        text: JSON.stringify({
          code: 'coordinator_unreachable',
          error: 'Coordinator unreachable before request deadline. Retry with the same requestId.',
        }),
      }
    }
    try {
      const response = await send(endpoint, {
        method: 'POST',
        headers,
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(remaining),
      })
      if (retryableStatuses.has(response.status) && attempt < delays.length) {
        await response.body?.cancel().catch(() => {})
        const waitMs = Math.min(delays[attempt], Math.max(0, deadline - Date.now()))
        if (waitMs > 0) {
          await sleep(waitMs)
          continue
        }
      }
      const coordHeader = response.headers?.get?.('x-bakery-coordinator-protocol')
      const coordProto = coordHeader ? Number(coordHeader) : NaN
      return {
        ok: response.ok,
        status: response.status,
        text: await response.text(),
        ...(Number.isInteger(coordProto) && coordProto > 0 ? { coordinatorProtocol: coordProto } : {}),
      }
    } catch (error) {
      if (isTransientFetchError(error) && attempt < delays.length) {
        const waitMs = Math.min(delays[attempt], Math.max(0, deadline - Date.now()))
        if (waitMs > 0) {
          await sleep(waitMs)
          continue
        }
      }
      return {
        ok: false,
        status: 503,
        text: JSON.stringify({
          code: 'coordinator_unreachable',
          error: 'Coordinator unreachable during restart or network outage. Retry with the same requestId.',
        }),
      }
    }
  }
}

const workerJournalSchema = z.strictObject({
  version: z.literal(1),
  slot: z.string().regex(slotPattern),
  endpoint: z.string().min(1),
  action: z.enum(['work', 'take', 'candidate_take']),
  requestId,
  repo: z.string().min(1).optional(),
  gates: z.array(gateChoice).min(1).max(4).optional(),
  state: z.enum(['taking', 'active']),
  kind: z.enum(['verify', 'issue']).optional(),
  gate: gateChoice.optional(),
  head: head.optional(),
  parent: head.optional(),
  number: number.optional(),
  expires: z.number().int().positive().optional(),
  savedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})

export type WorkerJournalEntry = z.infer<typeof workerJournalSchema>

export type WorkerJournal = {
  path: string
  read: () =>
    | { ok: true; entry: WorkerJournalEntry | null }
    | { ok: false; reason: 'corrupt_journal' | 'slot_mismatch' }
  save: (entry: WorkerJournalEntry) => void
  clear: () => void
}

export function defaultWorkerStateDir(poolFile?: string, env: NodeJS.ProcessEnv = process.env) {
  if (env.BAKERY_WORKER_STATE_DIR?.trim()) return resolve(env.BAKERY_WORKER_STATE_DIR.trim())
  if (poolFile) return join(dirname(resolve(poolFile)), '.bakery-worker-state')
  return join(homedir(), '.bakery', 'worker-state')
}

// Per-slot local recovery journal. Persists ONLY non-secret requestId/slot/repo/gate/head metadata
// (never tokens or fences) atomically before taking work so a disconnected slot recovers only its
// own active assignment without manual coordinator lookup or affecting sibling slots.
export function workerJournal(
  slot: string,
  endpoint: string,
  options?: { stateDir?: string; poolFile?: string; env?: NodeJS.ProcessEnv },
): WorkerJournal {
  if (!slotPattern.test(slot)) throw Error('Invalid worker slot.')
  const stateDir = options?.stateDir ?? defaultWorkerStateDir(options?.poolFile, options?.env)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  if (!lstatSync(stateDir).isDirectory()) throw Error('Worker state directory must be a real directory.')
  const path = join(stateDir, createHash('sha256').update(slot, 'utf8').digest('hex').slice(0, 24) + '.json')

  function read(): ReturnType<WorkerJournal['read']> {
    let info
    try {
      info = lstatSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, entry: null }
      return { ok: false, reason: 'corrupt_journal' }
    }
    if (!info.isFile()) return { ok: false, reason: 'corrupt_journal' }
    try {
      const parsed = workerJournalSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
      if (parsed.slot !== slot || parsed.endpoint !== endpoint) return { ok: false, reason: 'slot_mismatch' }
      return { ok: true, entry: parsed }
    } catch {
      return { ok: false, reason: 'corrupt_journal' }
    }
  }

  function save(entry: WorkerJournalEntry) {
    // Strictly whitelist non-secret fields via schema parse; never persist tokens or fences.
    const safe = workerJournalSchema.parse({
      version: 1,
      slot,
      endpoint,
      action: entry.action,
      requestId: entry.requestId,
      ...(entry.repo ? { repo: entry.repo } : {}),
      ...(entry.gates?.length ? { gates: entry.gates } : {}),
      state: entry.state,
      ...(entry.kind ? { kind: entry.kind } : {}),
      ...(entry.gate ? { gate: entry.gate } : {}),
      ...(entry.head ? { head: entry.head } : {}),
      ...(entry.parent ? { parent: entry.parent } : {}),
      ...(typeof entry.number === 'number' ? { number: entry.number } : {}),
      ...(typeof entry.expires === 'number' ? { expires: entry.expires } : {}),
      savedAt: entry.savedAt,
      updatedAt: entry.updatedAt,
    })
    const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`
    try {
      writeFileSync(tmp, JSON.stringify(safe, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      try {
        chmodSync(tmp, 0o600)
      } catch {
        // Windows NTFS ignores POSIX chmod; file stays user-profile scoped.
      }
      renameSync(tmp, path)
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {
        // Best-effort cleanup of temp journal file on write/rename error.
      }
      throw error
    }
  }

  function clear() {
    try {
      const info = lstatSync(path)
      if (info.isFile()) unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
  }

  return { path, read, save, clear }
}

type ReconcilePayload = {
  status: 'active' | 'completed' | 'expired' | 'superseded' | 'slot_mismatch' | 'not_found'
  kind?: 'verify' | 'issue'
  repo?: string
  requestId?: string
  gate?: 'review' | 'linux' | 'macos' | 'windows'
  head?: string
  currentHead?: string | null
  parent?: string | null
  issues?: number[]
  number?: number
  outcome?: string
  count?: number
  batchState?: string
  candidateId?: string
  candidateState?: string
  expires?: number
  hasOtherActive?: boolean
}

function tryJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function failClosed(code: string, message: string, extra: Record<string, unknown> = {}) {
  return {
    isError: true,
    text: JSON.stringify({
      code,
      next: 'stop_and_reconcile',
      ...extra,
      error: message,
    }),
  }
}

function updateJournalFromTakeResponse(
  journal: WorkerJournal,
  base: WorkerJournalEntry,
  data: Record<string, unknown> | null,
  now: number,
) {
  if (!data) {
    journal.save({ ...base, state: 'active', updatedAt: now })
    return
  }
  if (data.next === 'wait') {
    journal.clear()
    return
  }
  const repo = typeof data.repo === 'string' && data.repo ? data.repo : base.repo
  const check = data.check && typeof data.check === 'object' ? (data.check as Record<string, unknown>) : null
  const candidate =
    data.candidate && typeof data.candidate === 'object' ? (data.candidate as Record<string, unknown>) : null
  if (data.next === 'verify' && check && typeof check.head === 'string') {
    const gate =
      check.gate === 'review' || check.gate === 'linux' || check.gate === 'macos' || check.gate === 'windows'
        ? check.gate
        : base.gate
    journal.save({
      ...base,
      state: 'active',
      kind: 'verify',
      ...(repo ? { repo } : {}),
      ...(gate ? { gate } : {}),
      head: check.head,
      ...(typeof candidate?.parent === 'string' ? { parent: candidate.parent } : {}),
      ...(typeof check.expires === 'number' ? { expires: check.expires } : {}),
      updatedAt: now,
    })
    return
  }
  const claim = data.claim && typeof data.claim === 'object' ? (data.claim as Record<string, unknown>) : null
  if (claim && typeof claim.number === 'number') {
    const issue = data.issue && typeof data.issue === 'object' ? (data.issue as Record<string, unknown>) : null
    const issueRepo = typeof issue?.repo === 'string' && issue.repo ? issue.repo : repo
    journal.save({
      ...base,
      state: 'active',
      kind: 'issue',
      ...(issueRepo ? { repo: issueRepo } : {}),
      number: claim.number,
      ...(typeof claim.expires === 'number' ? { expires: claim.expires } : {}),
      updatedAt: now,
    })
    return
  }
  // Custom test doubles or unknown OK shapes: clear non-assignment responses only if explicitly wait,
  // otherwise keep no stale entry if neither verify nor claim metadata exists.
  journal.clear()
}

export async function executeWorkerTool(options: {
  slot: string
  endpoint: string
  token?: string
  repo?: string
  action: WorkerAction
  args: Record<string, unknown>
  journal: WorkerJournal
  send: typeof fetch
  retryDelaysMs?: readonly number[]
  now?: () => number
}): Promise<{ isError: boolean; text: string }> {
  const { slot, endpoint, token, repo, action, args, journal, send, retryDelaysMs } = options
  const now = options.now ?? Date.now
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Bakery-Worker-Protocol': String(WORKER_PROTOCOL_VERSION),
    'X-Bakery-Worker-Features': WORKER_FEATURES.join(','),
  }
  if (token) headers.Authorization = 'Bearer ' + token

  let observedCoordProtocol: number | undefined
  const callCoordinator = async (act: WorkerAction, actArgs: Record<string, unknown>) => {
    const waitSec = typeof actArgs.waitSeconds === 'number' ? actArgs.waitSeconds : 0
    const res = await postWorkerAction(send, endpoint, headers, JSON.stringify({ slot, action: act, args: actArgs }), {
      retryDelaysMs,
      timeoutMs: 120000 + waitSec * 1000,
    })
    if (res.coordinatorProtocol) observedCoordProtocol = res.coordinatorProtocol
    return res
  }
  const maybeWarnUpgrade = (outcome: { isError: boolean; text: string }) => {
    if (!observedCoordProtocol || observedCoordProtocol <= WORKER_PROTOCOL_VERSION) return outcome
    const parsed = tryJson(outcome.text)
    if (!parsed || Array.isArray(parsed)) return outcome
    return {
      isError: outcome.isError,
      text: JSON.stringify({
        ...parsed,
        upgradeRecommended: true,
        workerProtocol: WORKER_PROTOCOL_VERSION,
        coordinatorProtocol: observedCoordProtocol,
      }),
    }
  }

  if (action === 'work' || action === 'candidate_take' || action === 'take') {
    const loaded = journal.read()
    if (!loaded.ok) {
      return failClosed(
        'reason' in loaded ? loaded.reason : 'corrupt_journal',
        'Local worker journal is corrupted or belongs to another slot. Stop work and reconcile before taking new work.',
      )
    }
    if (loaded.entry) {
      const prior = loaded.entry
      const recRes = await callCoordinator('reconcile_request', { requestId: prior.requestId })
      if (!recRes.ok) {
        if (recRes.status === 403) return maybeWarnUpgrade({ isError: true, text: recRes.text })
        return maybeWarnUpgrade(
          failClosed(
            'reconcile_unavailable',
            'Could not verify saved requestId with coordinator. Retry with the same slot before taking new work.',
            { requestId: prior.requestId },
          ),
        )
      }
      const rec = tryJson(recRes.text) as ReconcilePayload | null
      if (!rec || typeof rec.status !== 'string') {
        return maybeWarnUpgrade(
          failClosed(
            'reconcile_invalid',
            'Malformed reconciliation response from coordinator. Stop and reconcile before taking new work.',
            { requestId: prior.requestId },
          ),
        )
      }
      if (rec.status === 'slot_mismatch') {
        return maybeWarnUpgrade(
          failClosed(
            'slot_mismatch',
            'Saved requestId belongs to a different worker slot. Stop work and refuse new take.',
            { requestId: prior.requestId },
          ),
        )
      }
      if (rec.status === 'expired' || rec.status === 'superseded') {
        return maybeWarnUpgrade(
          failClosed(
            rec.status === 'expired' ? 'assignment_expired' : 'sha_mismatch',
            rec.status === 'expired'
              ? 'Prior assignment expired. Confirm stop and recover with the saved requestId before taking new work.'
              : 'Prior assignment head was superseded or invalidated. Confirm stop and recover before taking new work.',
            {
              requestId: prior.requestId,
              ...(rec.repo ? { repo: rec.repo } : {}),
              ...(prior.head ? { expectedHead: prior.head } : {}),
              ...(rec.head ? { head: rec.head } : {}),
              ...(rec.currentHead ? { currentHead: rec.currentHead } : {}),
              ...(rec.gate ? { gate: rec.gate } : {}),
              ...(typeof rec.number === 'number' ? { number: rec.number } : {}),
            },
          ),
        )
      }
      if (rec.status === 'completed') {
        journal.clear()
        return maybeWarnUpgrade({
          isError: false,
          text: JSON.stringify({
            next: 'already_reported',
            recovered: true,
            requestId: prior.requestId,
            ...(rec.repo ? { repo: rec.repo } : {}),
            kind: rec.kind,
            outcome: rec.outcome,
            ...(rec.gate ? { gate: rec.gate } : {}),
            ...(rec.head ? { head: rec.head } : {}),
            ...(typeof rec.number === 'number' ? { number: rec.number } : {}),
            ...(typeof rec.count === 'number' ? { count: rec.count } : {}),
            ...(rec.batchState ? { batchState: rec.batchState } : {}),
            ...(rec.candidateId ? { candidateId: rec.candidateId } : {}),
            ...(rec.candidateState ? { candidateState: rec.candidateState } : {}),
            message: 'Prior report was already accepted by the coordinator. Do not re-run work.',
          }),
        })
      }
      if (rec.status === 'active') {
        if (prior.head && rec.head && prior.head !== rec.head) {
          return maybeWarnUpgrade(
            failClosed(
              'sha_mismatch',
              'Saved candidate SHA does not match coordinator active assignment. Stop work and reconcile.',
              { requestId: prior.requestId, expectedHead: prior.head, head: rec.head },
            ),
          )
        }
        if (typeof prior.number === 'number' && typeof rec.number === 'number' && prior.number !== rec.number) {
          return maybeWarnUpgrade(
            failClosed(
              'issue_mismatch',
              'Saved issue number does not match coordinator active assignment. Stop work and reconcile.',
              { requestId: prior.requestId, expectedNumber: prior.number, number: rec.number },
            ),
          )
        }
        if (prior.repo && rec.repo && prior.repo.toLowerCase() !== rec.repo.toLowerCase()) {
          return maybeWarnUpgrade(
            failClosed(
              'repo_mismatch',
              'Saved repository does not match coordinator active assignment. Stop work and reconcile.',
              { requestId: prior.requestId, expectedRepo: prior.repo, repo: rec.repo },
            ),
          )
        }
        if (typeof rec.expires === 'number' && rec.expires <= now()) {
          return maybeWarnUpgrade(
            failClosed(
              'assignment_expired',
              'Prior assignment expired before recovery. Confirm stop and recover before taking new work.',
              { requestId: prior.requestId, ...(rec.head ? { head: rec.head } : {}) },
            ),
          )
        }
        const replayArgs: Record<string, unknown> = {
          requestId: prior.requestId,
          ...(prior.gates?.length ? { gates: prior.gates } : {}),
        }
        const resumed = await callCoordinator(prior.action, replayArgs)
        if (!resumed.ok) {
          return maybeWarnUpgrade(
            failClosed(
              'recovery_rejected',
              'Coordinator refused to resume saved assignment. Confirm stop and reconcile before taking new work.',
              { requestId: prior.requestId },
            ),
          )
        }
        const resumedData = tryJson(resumed.text)
        if (!resumedData || resumedData.next === 'wait') {
          return maybeWarnUpgrade(
            failClosed(
              'recovery_rejected',
              'Saved assignment is no longer active on coordinator. Stop and reconcile before taking new work.',
              { requestId: prior.requestId },
            ),
          )
        }
        updateJournalFromTakeResponse(journal, prior, resumedData, now())
        return maybeWarnUpgrade({
          isError: false,
          text: JSON.stringify({ ...resumedData, recovered: true, recoveredRequestId: prior.requestId }),
        })
      }
      // rec.status === 'not_found'
      if (prior.state === 'taking' && !rec.hasOtherActive) {
        journal.clear()
      } else {
        return maybeWarnUpgrade(
          failClosed(
            'assignment_state_mismatch',
            'Local journal or coordinator has an unresolved active assignment. Stop and reconcile before taking new work.',
            { requestId: prior.requestId },
          ),
        )
      }
    }

    const reqId = String(args.requestId)
    const gates = Array.isArray(args.gates)
      ? (args.gates.filter((g): g is 'review' | 'linux' | 'macos' | 'windows' =>
          ['review', 'linux', 'macos', 'windows'].includes(String(g)),
        ) as ('review' | 'linux' | 'macos' | 'windows')[])
      : undefined
    const ts = now()
    const entry: WorkerJournalEntry = {
      version: 1,
      slot,
      endpoint,
      action,
      requestId: reqId,
      ...(repo ? { repo } : {}),
      ...(gates?.length ? { gates } : {}),
      state: 'taking',
      savedAt: ts,
      updatedAt: ts,
    }
    journal.save(entry)
    const result = await callCoordinator(action, args)
    if (!result.ok) {
      if (result.status === 400 || result.status === 403) journal.clear()
      return maybeWarnUpgrade({ isError: true, text: result.text })
    }
    updateJournalFromTakeResponse(journal, entry, tryJson(result.text), now())
    return maybeWarnUpgrade({ isError: false, text: result.text })
  }

  if (action === 'candidate_report') {
    const loaded = journal.read()
    if (!loaded.ok) {
      return failClosed(
        'reason' in loaded ? loaded.reason : 'corrupt_journal',
        'Local worker journal is corrupted or mismatched. Stop work and reconcile before reporting.',
      )
    }
    if (
      loaded.entry?.head &&
      args.verdict !== 'released' &&
      typeof args.head === 'string' &&
      loaded.entry.head !== args.head
    ) {
      return failClosed(
        'sha_mismatch',
        'Report head SHA does not match this slot’s locally recorded assignment SHA. Stop and reconcile.',
        { expectedHead: loaded.entry.head, head: args.head },
      )
    }
    const result = await callCoordinator(action, args)
    if (result.ok) journal.clear()
    return maybeWarnUpgrade({ isError: !result.ok, text: result.text })
  }

  if (action === 'candidate_recover' || action === 'recover') {
    const result = await callCoordinator(action, args)
    if (result.ok) {
      const loaded = journal.read()
      if (loaded.ok && loaded.entry && loaded.entry.requestId === args.requestId) journal.clear()
    }
    return maybeWarnUpgrade({ isError: !result.ok, text: result.text })
  }

  if (action === 'release' || action === 'candidate_submit') {
    const result = await callCoordinator(action, args)
    if (result.ok) {
      const loaded = journal.read()
      if (loaded.ok && loaded.entry && loaded.entry.kind === 'issue') journal.clear()
    }
    return maybeWarnUpgrade({ isError: !result.ok, text: result.text })
  }

  const result = await callCoordinator(action, args)
  if (action === 'reconcile_request' && result.ok) {
    const data = tryJson(result.text)
    const loaded = journal.read()
    if (
      loaded.ok &&
      loaded.entry &&
      data?.status === 'completed' &&
      data.requestId === loaded.entry.requestId
    ) {
      journal.clear()
    }
  }
  return maybeWarnUpgrade({ isError: !result.ok, text: result.text })
}

// A remote worker never opens a local coordinator database, keyring or GitHub App key.
export async function worker(options: {
  url?: string
  host?: string
  port?: number
  slot?: string
  slotPool?: string
  tokenFile?: string
  repo?: string
  stateDir?: string
  fetchImpl?: typeof fetch
  retryDelaysMs?: readonly number[]
}) {
  const endpoint = parseCoordinatorUrl(options)
  const poolFile = options.slotPool ?? process.env.BAKERY_WORKER_POOL
  const explicitSlot = options.slot ?? process.env.BAKERY_WORKER_SLOT
  if (poolFile && explicitSlot) throw Error('Use either --slot or --slot-pool, not both.')
  let slot: string
  let token: string | undefined
  let releaseLease: (() => void) | undefined
  const cleanup = () => releaseLease?.()
  try {
    if (poolFile) {
      const leased = acquirePoolSlot(poolFile)
      releaseLease = leased.release
      slot = leased.slot
      token = leased.token ?? readWorkerToken(options.tokenFile)
    } else {
      if (!explicitSlot || !slotPattern.test(explicitSlot))
        throw Error('Provide a valid worker --slot, BAKERY_WORKER_SLOT, or --slot-pool.')
      slot = explicitSlot
      token = readWorkerToken(options.tokenFile)
    }
    const journal = workerJournal(slot, endpoint, { stateDir: options.stateDir, poolFile })
    const repoHint = options.repo ?? process.env.BAKERY_WORKER_REPO?.trim() ?? undefined
    process.once('exit', cleanup)
    process.once('SIGINT', () => {
      cleanup()
      process.exit(130)
    })
    process.once('SIGTERM', () => {
      cleanup()
      process.exit(143)
    })
    const send = options.fetchImpl ?? fetch
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
    const server = new McpServer(
      { name: 'bakery-worker', version: '0.1.4' },
      {
        instructions: `Remote Bakery worker (slot: ${slot}) connected to a designated coordinator. This worker atomically persists non-secret per-slot requestId/gate/head state locally before taking work and automatically resumes its own active assignment on reconnect without re-running already-accepted reports. Pass stopped: true only after stopping work. When multiple workers share one machine, isolate each slot in its own git worktree (writable worktree for builds, detached read-only worktree for verification) and serialize exclusive devices. Never attempt to merge or push the default branch.`,
      },
    )
    for (const action of workerActionList) {
      server.registerTool(
        'bakery_' + action,
        {
          description: workerActionDescriptions[action],
          inputSchema: workerActions[action].shape,
          annotations: { readOnlyHint: action === 'reconcile_request' },
        },
        async (args) => {
          const outcome = await executeWorkerTool({
            slot,
            endpoint,
            token,
            repo: repoHint,
            action,
            args: args as Record<string, unknown>,
            journal,
            send,
            retryDelaysMs: options.retryDelaysMs,
          })
          return { isError: outcome.isError, content: [{ type: 'text' as const, text: outcome.text }] }
        },
      )
    }
    const transport = new StdioServerTransport()
    transport.onclose = cleanup
    await server.connect(transport)
  } catch (error) {
    cleanup()
    throw error
  }
}
