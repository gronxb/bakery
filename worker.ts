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
export const WORKER_FEATURES = ['gates', 'waitSeconds', 'journal', 'reconcile_request', 'submit', 'pull_verdict'] as const
export type WorkerFeature = (typeof WORKER_FEATURES)[number]

const requestId = z.string().uuid()
const stopped = z.literal(true)
const fence = z.string().uuid()
const head = z.string().regex(/^[a-f0-9]{40}$/)
const number = z.number().int().positive()
const revision = z.string().min(1)

import { gateNameSchema } from './repoPolicy.ts'
import { consumerVerificationIdRe } from './repoPolicy.ts'
import { pullVerdictInputSchema } from './pullAuthority.ts'
import { progressReportSchema } from './queue.ts'
import { acquirePermit, cancelPermitWait, permitStatus, releasePermit, releaseWaitersForPid, renewPermit } from './hostSemaphore.ts'

const gateChoice = gateNameSchema
const workMode = z.enum(['auto', 'build_only']).optional()
const dispatchedAt = z.number().int().min(1_000_000_000_000).max(9_999_999_999_999).optional()
const stepTimings = z
  .record(z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,47}$/i), z.number().int().min(0).max(86_400_000))
  .refine((o) => Object.keys(o).length <= 16, 'At most 16 step timing entries allowed.')
  .optional()
const cacheReport = z
  .strictObject({
    status: z.enum(['hit', 'miss', 'partial', 'unknown']),
    isolatedOutput: z.boolean().optional(),
  })
  .optional()
const controlCharRe = /[\x00-\x1f\x7f]/
const relativeLocation = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(
    (v) =>
      !v.includes('://') &&
      !controlCharRe.test(v) &&
      !/(^|\s)([/~\\]|[a-zA-Z]:)/.test(v) &&
      !v.includes('\\') &&
      !/(^|\/)\.\.($|\/|:)/.test(v),
    'Location must be a repository-relative path (optionally with :line or :line:col) without URI schemes, control characters, or absolute paths.',
  )
export const failureReport = z
  .strictObject({
    class: z.enum(['defect', 'environment', 'upstream', 'undetermined']),
    test: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((v) => !controlCharRe.test(v), 'Test name must not contain control characters.')
      .optional(),
    location: relativeLocation.optional(),
    predecessorSha: head.optional(),
    elapsedMs: z.number().finite().min(0).max(86_400_000).optional(),
    timeoutMs: z.number().finite().positive().max(86_400_000).optional(),
    cpuCount: z.number().int().min(1).max(1024).optional(),
    loadAvg: z
      .tuple([
        z.number().finite().min(0).max(10_000),
        z.number().finite().min(0).max(10_000),
        z.number().finite().min(0).max(10_000),
      ])
      .optional(),
  })
  .optional()
const waitSeconds = z.number().int().min(0).max(25).optional()

export const workerActions = {
  work: z.strictObject({
    requestId,
    gates: z.array(gateChoice).min(1).max(16).optional(),
    mode: workMode,
    head: head.optional(),
    dispatchedAt,
    waitSeconds,
  }),
  take: z.strictObject({ requestId, dispatchedAt }),
  submit: z.strictObject({
    number,
    pull: number,
    head,
    base: head,
    fence,
    author: z.string().trim().min(1).max(100).optional(),
    evidence: z.string().trim().min(1).max(4000),
    stopped,
  }),
  release: z.strictObject({ number, fence, stopped }),
  renew: z.strictObject({ number, revision, fence, progress: progressReportSchema.optional() }),
  recover: z.strictObject({ requestId, kind: z.literal('issue'), stopped }),
  candidate_submit: z.strictObject({ number, revision, fence, base: head, head, repair: z.boolean().optional(), stopped }),
  candidate_withdraw: z.strictObject({ candidate: requestId, stopped }),
  candidate_acceptance: z.strictObject({
    number, landed: head, head,
    issueDigest: z.string().regex(/^[a-f0-9]{64}$/), revalidate: z.boolean().optional(),
    reverifyOnDescendant: z.boolean().optional(),
    gate: gateChoice.optional(),
    verifiedConsumers: z.array(z.string().trim().regex(consumerVerificationIdRe)).max(32).optional(),
    count: z.number().int().positive(), evidence: z.string().trim().min(1).max(4000), stopped,
  }),
  candidate_take: z.strictObject({
    requestId,
    gates: z.array(gateChoice).min(1).max(16).optional(),
    head: head.optional(),
    dispatchedAt,
    waitSeconds,
  }),
  candidate_recover: z.strictObject({ requestId, stopped }),
  candidate_renew: z.strictObject({ fence, head, progress: progressReportSchema.optional() }),
  candidate_report: z.strictObject({
    fence,
    head,
    verdict: z.enum(['pass', 'blocked', 'released']),
    count: z.number().int().nonnegative(),
    evidence: z.string().trim().min(1).max(4000),
    timings: stepTimings,
    permitWaitMs: z.number().int().min(0).max(86_400_000).optional(),
    cache: cacheReport,
    failure: failureReport,
    verifiedConsumers: z.array(z.string().trim().regex(consumerVerificationIdRe)).max(32).optional(),
    stopped,
  }),
  pull_verdict: pullVerdictInputSchema,
  reconcile_request: z.strictObject({ requestId }),
} as const

export type WorkerAction = keyof typeof workerActions
export const workerActionList = Object.keys(workerActions) as [WorkerAction, ...WorkerAction[]]
export const builderActions = new Set<WorkerAction>([
  'take',
  'submit',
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
  'candidate_renew',
  'candidate_report',
  'pull_verdict',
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
  work: 'Unified pull-loop step: assigns the highest-leverage verification check first (unblocking main), or an independent ready issue when verification is caught up. Optional mode="build_only" reserves build work directly (still enforcing WIP backpressure); optional head pins verification to one exact 40-hex candidate SHA without falling through to build; optional dispatchedAt (epoch ms) measures dispatch-to-claim latency. Reuse requestId UUID on retry.',
  take: 'Reserve one independent ready issue for this worker slot. Optional dispatchedAt (epoch ms) records dispatch-to-claim latency. Reuse the same requestId UUID on retry.',
  submit: 'Idempotently hand off an open PR linked to your active issue reservation (for example an isolated repair PR under repairMode="pull_request") after stopping work (stopped: true). Verifies matching author, head/base SHAs, linked issue, declared scope paths, and repair labels before recording the handoff and releasing the active reservation. Preserves independent PR review, CI, and approval.',
  release: 'Release your active issue reservation only after stopping work (stopped: true).',
  renew: 'Renew an active issue reservation with its current fence and GitHub revision. Optional sanitized aggregate progress ({ step, lastCompletedStep, completedSteps, totalSteps, stepElapsedMs, activeChildren }) records heartbeat liveness during long steps without sending raw logs, argv, paths, or credentials.',
  recover: 'Release a lost issue reservation by its original requestId after confirming the worker stopped.',
  candidate_submit: 'Hand off one linear, scoped commit built on an ancestor of target. No PR or merge.',
  candidate_withdraw: 'Withdraw your own unmerged candidate after all active checks stop.',
  candidate_acceptance: 'Attest independent acceptance after a completed direct landing. Supply exact issue commit, batch head and issueDigest = SHA256 of UTF-8 JSON.stringify([title, body, closed_at]) as reviewed. Set reverifyOnDescendant=true only when the original landed SHA failed/cancelled main CI and you independently verified a green descendant SHA (never overwrites the original failed SHA record). When current consumerVerificationRules require downstream consumer checks not present on historical pre-landing receipts, pass gate (matching an authorized gate on this slot) and verifiedConsumers (plus any requiredTests citations in evidence) with reverifyOnDescendant=true to separately attest them on the exact descendant SHA without modifying historical receipts. Use revalidate only after retesting changed requirements. Does not publish labels.',
  candidate_take: 'Reserve one independent exact-commit verification check. Optional gates and head (40-hex batch SHA) pin which check this verifier claims; optional dispatchedAt (epoch ms) records dispatch-to-claim latency. Returns candidate ref, parent, head, issue number and scope.',
  candidate_recover: 'Release a lost candidate verification check by its original requestId after confirming stop.',
  candidate_renew: 'Extend an active verification check lease and rotate its fence (for example while waiting on a per-host heavy-step permit or during a long verification step). Optional sanitized aggregate progress ({ step, lastCompletedStep, completedSteps, totalSteps, stepElapsedMs, activeChildren }) distinguishes live long-step progress from lease expiry without sending raw logs, argv, paths, or credentials. Fails closed if the batch was superseded or blocked.',
  candidate_report: 'Report verification evidence for the exact tested candidate SHA after stopping. Pass requires count > 0 and must attest verifiedConsumers when the repository configures consumerVerificationRules for the touched files and gate. Optional timings (step name -> duration ms, e.g. setup/check/permit_wait), permitWaitMs (total ms spent waiting on host permits), and cache ({ status, isolatedOutput }) record step p95, permit waits, unclassified gate overhead, and cache hygiene metrics. When verdict="blocked", optional failure ({ class: "defect"|"environment"|"upstream"|"undetermined", test, location, predecessorSha, elapsedMs, timeoutMs, cpuCount, loadAvg }) preserves exact diagnostics and prevents auto-rework on non-defect failures.',
  pull_verdict: 'Record a verifiable Bakery independent reviewer approval (kind="approve") or designated repair audit verdict (kind="repair_audit") from this authenticated enrolled worker slot on an exact PR head/base/target under opt-in trainApprovalMode="independent_subagent". Enforces author/implementer/host/device separation, dual-control separation on repair PRs, substantive technical evidence (rejecting bare PASS text), verified PR diff files, and exact CI checks. Never spoofs GitHub approvals or applies audit-only labels.',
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
    endpoint?: string
    stateDir?: string
    preferredSlot?: string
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

  const affinityRank = (slot: string) => {
    if (options?.preferredSlot && slot === options.preferredSlot) return 0
    if (!options?.endpoint) return 3
    try {
      const loaded = workerJournal(slot, options.endpoint, { stateDir: options.stateDir, poolFile }).read()
      if (loaded.ok && loaded.entry) return loaded.entry.state === 'active' ? 1 : 2
    } catch {
      // Ignore unreadable state dir while selecting a pool slot; slot's own read still fails closed.
    }
    return 3
  }
  const ranked = entries
    .map((entry, index) => ({ entry, rank: affinityRank(entry.slot), index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)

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

  const tryReclaimEntry = (entry: PoolSlotEntry) => {
    const lockPath = lockFileFor(entry.slot)
    const reclaimPath = lockPath + '.reclaim'
    const guardId = randomUUID()
    if (!tryAcquireReclaimGuard(reclaimPath, guardId)) return null
    try {
      let shouldUnlink = false
      try {
        shouldUnlink = isStaleLock(lockPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          if (tryCreate(lockPath, leaseId)) return makeLease(entry, lockPath)
        }
        return null
      }
      if (!shouldUnlink) return null
      try {
        unlinkSync(lockPath)
      } catch {
        return null
      }
      if (tryCreate(lockPath, leaseId)) return makeLease(entry, lockPath)
      return null
    } finally {
      removeOwned(reclaimPath, guardId)
    }
  }

  // Pass 0: Prefer slots with unresolved local journals (or explicit affinity) so restarts re-bind
  // to the exact slot that owns an active/taking requestId instead of migrating to a sibling slot.
  // Never steal a lock owned by a live process; only acquire unlocked or reclaim dead-PID locks.
  for (const { entry, rank } of ranked) {
    if (rank >= 3) break
    const lockPath = lockFileFor(entry.slot)
    if (tryCreate(lockPath, leaseId)) return makeLease(entry, lockPath)
    const reclaimed = tryReclaimEntry(entry)
    if (reclaimed) return reclaimed
  }

  // Pass 1: Prefer cleanly unlocked slots first.
  for (const { entry } of ranked) {
    const lockPath = lockFileFor(entry.slot)
    if (tryCreate(lockPath, leaseId)) return makeLease(entry, lockPath)
  }

  // Pass 2: Guarded dead-PID reclamation (coordinator still enforces active work reconciliation).
  for (const { entry } of ranked) {
    const reclaimed = tryReclaimEntry(entry)
    if (reclaimed) return reclaimed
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
        const retryHeader = response.headers?.get?.('retry-after')
        const retryAfterSec = retryHeader ? Number(retryHeader.trim()) : NaN
        const headerDelayMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.min(15000, Math.ceil(retryAfterSec) * 1000) : 0
        await response.body?.cancel().catch(() => {})
        const waitMs = Math.min(Math.max(delays[attempt], headerDelayMs), Math.max(0, deadline - Date.now()))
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
  gates: z.array(gateChoice).min(1).max(16).optional(),
  mode: workMode,
  targetHead: head.optional(),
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
      ...(entry.mode ? { mode: entry.mode } : {}),
      ...(entry.targetHead ? { targetHead: entry.targetHead } : {}),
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
  gate?: string
  head?: string
  base?: string
  pull?: number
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
  ownerTerminal?: boolean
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
    const parsedGate = typeof check.gate === 'string' ? gateChoice.safeParse(check.gate) : null
    const gate = parsedGate?.success ? parsedGate.data : base.gate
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

function enrichUnauthorizedResponse(mode: 'pool' | 'standalone', text: string): string {
  const hint =
    mode === 'standalone'
      ? 'Standalone --slot authentication failed (HTTP 403). Verify you are not using a stale/revoked slot or token; reconnect using the machine’s official --slot-pool file and reuse the same requestId on retry.'
      : 'Pool slot authentication failed (HTTP 403). Check whether this slot was revoked or its token rotated on the coordinator, and refresh the official --slot-pool file before retrying.'
  const parsed = tryJson(text)
  if (parsed && !Array.isArray(parsed)) {
    return JSON.stringify({
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : 'Slot unauthorized or revoked.',
      ...parsed,
      code: 'slot_unauthorized',
      connectionMode: mode,
      hint,
    })
  }
  return JSON.stringify({
    code: 'slot_unauthorized',
    connectionMode: mode,
    error: text || 'Slot unauthorized or revoked.',
    hint,
  })
}

export async function executeWorkerTool(options: {
  slot: string
  endpoint: string
  token?: string
  repo?: string
  connectionMode?: 'pool' | 'standalone'
  action: WorkerAction
  args: Record<string, unknown>
  journal: WorkerJournal
  siblingSlots?: readonly { slot: string; journal: WorkerJournal }[]
  send: typeof fetch
  retryDelaysMs?: readonly number[]
  now?: () => number
}): Promise<{ isError: boolean; text: string }> {
  const { slot, endpoint, token, repo, action, args, journal, send, retryDelaysMs } = options
  const connectionMode = options.connectionMode ?? 'standalone'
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
    if (!res.ok && res.status === 403) {
      return { ...res, text: enrichUnauthorizedResponse(connectionMode, res.text) }
    }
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
      if (!rec || typeof rec.status !== 'string' || rec.requestId !== prior.requestId) {
        return maybeWarnUpgrade(
          failClosed(
            'reconcile_invalid',
            'Malformed or mismatched reconciliation response from coordinator. Stop and reconcile before taking new work.',
            { requestId: prior.requestId },
          ),
        )
      }
      if (rec.status === 'slot_mismatch') {
        const canRecoverTaking =
          prior.state === 'taking' && rec.ownerTerminal === true && rec.hasOtherActive === false
        const recoveryAction = prior.action === 'candidate_take' ? 'bakery_candidate_recover' : 'bakery_recover'
        return maybeWarnUpgrade(
          failClosed(
            'slot_mismatch',
            canRecoverTaking
              ? `Saved taking requestId was completed on a different slot and this slot has no active work. Confirm stop and run ${recoveryAction} with stopped=true and this requestId to clear the stale taking journal.`
              : 'Saved requestId belongs to a different worker slot. Stop work and refuse new take.',
            {
              requestId: prior.requestId,
              ...(typeof rec.ownerTerminal === 'boolean' ? { ownerTerminal: rec.ownerTerminal } : {}),
              ...(typeof rec.hasOtherActive === 'boolean' ? { hasOtherActive: rec.hasOtherActive } : {}),
              ...(canRecoverTaking ? { recoveryAction } : {}),
            },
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
            ...(rec.base ? { base: rec.base } : {}),
            ...(typeof rec.pull === 'number' ? { pull: rec.pull } : {}),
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
        if (prior.targetHead && rec.head !== prior.targetHead) {
          return maybeWarnUpgrade(
            failClosed(
              'sha_mismatch',
              'Saved target candidate SHA does not match coordinator active assignment. Stop work and reconcile.',
              { requestId: prior.requestId, expectedHead: prior.targetHead, ...(rec.head ? { head: rec.head } : {}) },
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
          ...(prior.mode ? { mode: prior.mode } : {}),
          ...(prior.targetHead ? { head: prior.targetHead } : {}),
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
      if (
        prior.state === 'taking' &&
        rec.status === 'not_found' &&
        rec.hasOtherActive === false &&
        rec.requestId === prior.requestId
      ) {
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
    if (options.siblingSlots?.length) {
      for (const sibling of options.siblingSlots) {
        if (sibling.slot === slot) continue
        const siblingLoaded = sibling.journal.read()
        if (siblingLoaded.ok && siblingLoaded.entry && siblingLoaded.entry.requestId === reqId) {
          return maybeWarnUpgrade(
            failClosed(
              'slot_binding_mismatch',
              `requestId is already bound to local pool slot ${sibling.slot} (${siblingLoaded.entry.state}). Reconcile or retry on ${sibling.slot} instead of moving the request to ${slot}.`,
              {
                requestId: reqId,
                boundSlot: sibling.slot,
                currentSlot: slot,
                boundState: siblingLoaded.entry.state,
              },
            ),
          )
        }
      }
    }
    const gates = Array.isArray(args.gates)
      ? args.gates
          .map((g) => gateChoice.safeParse(g))
          .filter((r): r is { success: true; data: string } => r.success)
          .map((r) => r.data)
      : undefined
    const mode = args.mode === 'build_only' || args.mode === 'auto' ? args.mode : undefined
    const targetHead = typeof args.head === 'string' && head.safeParse(args.head).success ? args.head : undefined
    if (action === 'work' && mode === 'build_only' && (gates?.length || targetHead)) {
      return maybeWarnUpgrade(
        failClosed(
          'invalid_work_filters',
          'mode="build_only" cannot be combined with gates or head verification filters.',
        ),
      )
    }
    const ts = now()
    const entry: WorkerJournalEntry = {
      version: 1,
      slot,
      endpoint,
      action,
      requestId: reqId,
      ...(repo ? { repo } : {}),
      ...(gates?.length ? { gates } : {}),
      ...(mode ? { mode } : {}),
      ...(targetHead ? { targetHead } : {}),
      state: 'taking',
      savedAt: ts,
      updatedAt: ts,
    }
    journal.save(entry)
    const result = await callCoordinator(action, args)
    if (!result.ok) {
      if (result.status === 400 || result.status === 403) {
        journal.clear()
        return maybeWarnUpgrade({ isError: true, text: result.text })
      }
      if (result.status === 409) {
        const recRes = await callCoordinator('reconcile_request', { requestId: reqId })
        if (recRes.ok) {
          const rec = tryJson(recRes.text) as ReconcilePayload | null
          if (rec?.status === 'not_found' && rec.hasOtherActive === false && rec.requestId === reqId) {
            journal.clear()
            const parsedErr = tryJson(result.text)
            if (parsedErr && !Array.isArray(parsedErr)) {
              return maybeWarnUpgrade({
                isError: true,
                text: JSON.stringify({
                  ...parsedErr,
                  requestId: reqId,
                  reconciled: { status: 'not_found', hasOtherActive: false, journalCleared: true },
                }),
              })
            }
          }
        }
      }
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
      return maybeWarnUpgrade({ isError: false, text: result.text })
    }
    if (result.status === 409 && args.stopped === true) {
      const loaded = journal.read()
      if (
        loaded.ok &&
        loaded.entry &&
        loaded.entry.state === 'taking' &&
        loaded.entry.requestId === args.requestId
      ) {
        const recRes = await callCoordinator('reconcile_request', { requestId: loaded.entry.requestId })
        if (recRes.ok) {
          const rec = tryJson(recRes.text) as ReconcilePayload | null
          if (
            rec &&
            rec.requestId === loaded.entry.requestId &&
            rec.hasOtherActive === false &&
            (rec.status === 'not_found' || (rec.status === 'slot_mismatch' && rec.ownerTerminal === true))
          ) {
            journal.clear()
            return maybeWarnUpgrade({
              isError: false,
              text: JSON.stringify({
                recovered: true,
                journalCleared: true,
                status: rec.status,
                ...(typeof rec.ownerTerminal === 'boolean' ? { ownerTerminal: rec.ownerTerminal } : {}),
                hasOtherActive: false,
                requestId: loaded.entry.requestId,
                message:
                  'Confirmed stop: cleared stale local taking journal after coordinator verified this slot has no active work and the requestId is terminal or absent.',
              }),
            })
          }
        }
      }
    }
    return maybeWarnUpgrade({ isError: true, text: result.text })
  }

  if (action === 'release' || action === 'candidate_submit' || action === 'submit') {
    const result = await callCoordinator(action, args)
    if (result.ok) {
      const loaded = journal.read()
      if (loaded.ok && loaded.entry && loaded.entry.kind === 'issue') journal.clear()
    }
    return maybeWarnUpgrade({ isError: !result.ok, text: result.text })
  }

  const result = await callCoordinator(action, args)
  if ((action === 'renew' || action === 'candidate_renew') && result.ok) {
    const data = tryJson(result.text)
    const loaded = journal.read()
    if (loaded.ok && loaded.entry && typeof data?.expires === 'number') {
      journal.save({ ...loaded.entry, expires: data.expires, updatedAt: now() })
    }
  }
  if (action === 'reconcile_request' && result.ok) {
    const data = tryJson(result.text)
    const loaded = journal.read()
    if (loaded.ok && loaded.entry && data?.requestId === loaded.entry.requestId) {
      if (
        data?.status === 'completed' ||
        (data?.status === 'not_found' && data?.hasOtherActive === false && loaded.entry.state === 'taking')
      ) {
        journal.clear()
      }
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
  let siblingSlots: { slot: string; journal: WorkerJournal }[] = []
  const heldPermits = new Map<string, { resource: string; permitId: string }>()
  const cleanup = () => {
    for (const { resource, permitId } of heldPermits.values()) {
      try {
        releasePermit({ resource, permitId, pid: process.pid })
      } catch {
        // Best-effort local permit cleanup on exit.
      }
    }
    heldPermits.clear()
    try {
      releaseWaitersForPid(process.pid)
    } catch {
      // Best-effort local FIFO waiter cleanup on exit.
    }
    releaseLease?.()
  }
  try {
    if (poolFile) {
      const leased = acquirePoolSlot(poolFile, { endpoint, stateDir: options.stateDir })
      releaseLease = leased.release
      slot = leased.slot
      token = leased.token ?? readWorkerToken(options.tokenFile)
      siblingSlots = loadSlotPool(poolFile)
        .filter((entry) => entry.slot !== slot)
        .map((entry) => ({
          slot: entry.slot,
          journal: workerJournal(entry.slot, endpoint, { stateDir: options.stateDir, poolFile }),
        }))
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
      { name: 'bakery-worker', version: '0.1.5' },
      {
        instructions: `Remote Bakery worker (slot: ${slot}) connected to a designated coordinator. This worker atomically persists non-secret per-slot requestId/gate/head state locally before taking work and automatically resumes its own active assignment on reconnect without re-running already-accepted reports. Pass stopped: true only after stopping work. When multiple workers share one machine, verify toolchain/PATH readiness before starting, keep each slot in its own git worktree and isolated per-slot mutable build output directory (never share mutable build targets across concurrent slots; share only read-only or content-addressed toolchain caches keyed by OS/toolchain/lockfile), and serialize exclusive devices. Never attempt to merge or push the default branch.`,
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
            connectionMode: poolFile ? 'pool' : 'standalone',
            action,
            args: args as Record<string, unknown>,
            journal,
            siblingSlots,
            send,
            retryDelaysMs: options.retryDelaysMs,
          })
          return { isError: outcome.isError, content: [{ type: 'text' as const, text: outcome.text }] }
        },
      )
    }
    server.registerTool(
      'bakery_host_permit',
      {
        description:
          'Local per-host FIFO heavy-step semaphore (zero daemon, repo-agnostic). Use action="acquire" with waitSeconds=0 first so lightweight steps keep running immediately if the heavy resource is busy; loop bounded waits (waitSeconds<=60, preserving FIFO queue position across renewals) while calling bakery_renew or bakery_candidate_renew to keep active claims alive, cancel if abandoning wait early, then release after the heavy step finishes. Never raises test timeouts or auto-retries failing tests.',
        inputSchema: {
          action: z.enum(['status', 'acquire', 'renew', 'release', 'cancel']),
          resource: z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,47}$/i),
          max: z.number().int().min(1).max(16).optional(),
          waitSeconds: z.number().int().min(0).max(60).optional(),
          permitId: z.string().uuid().optional(),
          waiterId: z.string().uuid().optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async (args, extra) => {
        try {
          if (args.action === 'status') {
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(permitStatus({ resource: args.resource, max: args.max })) }],
            }
          }
          if (args.action === 'acquire') {
            const res = await acquirePermit({
              resource: args.resource,
              owner: slot.split('@', 1)[0],
              max: args.max,
              waitSeconds: args.waitSeconds ?? 0,
              waiterId: args.waiterId,
              pid: process.pid,
              signal: extra?.signal,
            })
            if (res.acquired) heldPermits.set(res.permitId, { resource: res.resource, permitId: res.permitId })
            return { content: [{ type: 'text' as const, text: JSON.stringify(res) }] }
          }
          if (args.action === 'cancel') {
            const res = cancelPermitWait({
              resource: args.resource,
              waiterId: args.waiterId,
              owner: slot.split('@', 1)[0],
              pid: process.pid,
            })
            return { content: [{ type: 'text' as const, text: JSON.stringify(res) }] }
          }
          if (args.action === 'renew') {
            if (!args.permitId) throw Error('permitId is required for action="renew".')
            const res = renewPermit({ resource: args.resource, permitId: args.permitId, pid: process.pid })
            return { content: [{ type: 'text' as const, text: JSON.stringify(res) }] }
          }
          if (!args.permitId) throw Error('permitId is required for action="release".')
          const res = releasePermit({ resource: args.resource, permitId: args.permitId, pid: process.pid })
          heldPermits.delete(args.permitId)
          return { content: [{ type: 'text' as const, text: JSON.stringify(res) }] }
        } catch (error) {
          return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] }
        }
      },
    )
    const transport = new StdioServerTransport()
    transport.onclose = cleanup
    await server.connect(transport)
  } catch (error) {
    cleanup()
    throw error
  }
}
