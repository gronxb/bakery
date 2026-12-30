import { createHash, randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

export const slotPattern = /^[a-z0-9][a-z0-9_-]{0,31}@[a-f0-9-]{36}$/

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
): Promise<{ ok: boolean; status: number; text: string }> {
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
      return { ok: response.ok, status: response.status, text: await response.text() }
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

// A remote worker never opens a local coordinator database, keyring or GitHub App key.
export async function worker(options: {
  url?: string
  host?: string
  port?: number
  slot?: string
  slotPool?: string
  tokenFile?: string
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
        instructions: `Remote Bakery worker (slot: ${slot}) connected to a designated coordinator. Reuse the same requestId UUID on retries. Pass stopped: true only after stopping work. When multiple workers share one machine, isolate each slot in its own git worktree (writable worktree for builds, detached read-only worktree for verification) and serialize exclusive devices. Never attempt to merge or push the default branch.`,
      },
    )
    for (const action of workerActionList) {
      server.registerTool(
        'bakery_' + action,
        {
          description: workerActionDescriptions[action],
          inputSchema: workerActions[action].shape,
          annotations: { readOnlyHint: false },
        },
        async (args) => {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' }
          if (token) headers.Authorization = 'Bearer ' + token
          const waitSec =
            typeof (args as { waitSeconds?: unknown }).waitSeconds === 'number'
              ? ((args as { waitSeconds: number }).waitSeconds)
              : 0
          const result = await postWorkerAction(send, endpoint, headers, JSON.stringify({ slot, action, args }), {
            retryDelaysMs: options.retryDelaysMs,
            timeoutMs: 120000 + waitSec * 1000,
          })
          return { isError: !result.ok, content: [{ type: 'text' as const, text: result.text }] }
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
