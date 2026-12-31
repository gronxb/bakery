import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { z, ZodError } from 'zod'
import { auth } from './auth.ts'
import { coordinate, liveIssueOverlay, previewLimit } from './coordinator.ts'
import { execute } from './engine.ts'
import { forViewer } from './markdown.ts'
import {
  buildPairingUrl,
  dedupeHostUrls,
  isPrivateLanIPv4Host,
  isTailscaleIPv4Host,
  VIEWER_HEADER,
  VIEWER_HEADER_VALUE,
} from './src/hostPairing.ts'

export const DEFAULT_MOBILE_PORT = 4389
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000
const LAST_SEEN_THROTTLE_MS = 30 * 1000
const REPO_PATTERN = /^[\w-]+\/[\w.-]+$/
const PUBLIC_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

const pairRequestSchema = z.strictObject({
  code: z.string().min(16).max(128),
  deviceName: z.string().trim().min(1).max(64).optional(),
})

export class ViewerAuthError extends Error {
  status: number
  constructor(message: string, status = 401) {
    super(message)
    this.name = 'ViewerAuthError'
    this.status = status
  }
}

type StoredPairing = {
  hostName: string
  repo?: string
  urls: string[]
  createdAt: number
  expiresAt: number
}

type StoredViewerSession = {
  id: string
  deviceName: string
  repo?: string
  hostName: string
  tokenHash: string
  createdAt: number
  lastSeenAt: number
  revokedAt?: number
}

export type ViewerSessionSummary = {
  id: string
  deviceName: string
  repo?: string
  hostName: string
  createdAt: number
  lastSeenAt: number
  revoked: boolean
  revokedAt?: number
}

export type PairingTicket = {
  code: string
  pairingUrl: string
  urls: string[]
  hostName: string
  repo?: string
  createdAt: number
  expiresAt: number
}

export function hashViewerSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex')
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

export function defaultHostName(): string {
  const raw = hostname().replace(/\.local$/i, '').trim()
  return (raw || 'Bakery Host').slice(0, 64)
}

export function discoverLanIPv4s(max = 2): string[] {
  const nets = networkInterfaces()
  const primary: string[] = []
  const secondary: string[] = []
  const seen = new Set<string>()
  for (const [name, entries] of Object.entries(nets)) {
    if (!entries) continue
    const preferredIface = /^(en|eth|wl|wi-fi|ethernet)/i.test(name)
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (isPrivateLanIPv4Host(entry.address) && !seen.has(entry.address)) {
        seen.add(entry.address)
        if (preferredIface) primary.push(entry.address)
        else secondary.push(entry.address)
      }
    }
  }
  return [...primary, ...secondary].slice(0, Math.max(0, max))
}

export function discoverHostUrls(
  port: number,
  options?: {
    publicHost?: string
    tailscaleIp?: string | null
    lanIps?: readonly string[]
    includeLoopback?: boolean
  },
): string[] {
  const urls: string[] = []
  const publicHost = options?.publicHost?.trim().toLowerCase()
  if (publicHost && PUBLIC_HOST_PATTERN.test(publicHost)) {
    urls.push(`https://${publicHost}`)
  }
  if (options?.tailscaleIp && isTailscaleIPv4Host(options.tailscaleIp)) {
    urls.push(`http://${options.tailscaleIp}:${port}`)
  }
  for (const ip of options?.lanIps ?? []) {
    if (isPrivateLanIPv4Host(ip)) urls.push(`http://${ip}:${port}`)
  }
  if (options?.includeLoopback !== false) {
    urls.push(`http://127.0.0.1:${port}`)
  }
  return dedupeHostUrls(urls)
}

export function mobileViewers(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS viewer_pairings (
    code_hash TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS viewer_sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0
  )`)

  function atomic<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function createPairing(input: {
    urls: readonly string[]
    repo?: string
    hostName?: string
    ttlMs?: number
    now?: number
  }): PairingTicket {
    const urls = dedupeHostUrls(input.urls)
    if (!urls.length) throw Error('At least one host URL is required to create a pairing QR.')
    const repo = input.repo?.trim() ? input.repo.trim().toLowerCase() : undefined
    if (repo && (!REPO_PATTERN.test(repo) || /\/\.{1,2}$/.test(repo))) {
      throw Error('Invalid repository name.')
    }
    const hostName = (input.hostName?.trim() || defaultHostName()).slice(0, 64)
    const createdAt = input.now ?? Date.now()
    const ttlMs = Math.max(30_000, Math.min(30 * 60 * 1000, input.ttlMs ?? DEFAULT_PAIRING_TTL_MS))
    const expiresAt = createdAt + ttlMs
    const code = 'bkp_' + randomBytes(24).toString('base64url')
    const codeHash = hashViewerSecret(code)
    const stored: StoredPairing = {
      hostName,
      ...(repo ? { repo } : {}),
      urls,
      createdAt,
      expiresAt,
    }
    atomic(() => {
      // Prune expired or consumed pairings older than 1 hour.
      const rows = db.prepare('SELECT code_hash, payload, consumed FROM viewer_pairings').all() as {
        code_hash: string
        payload: string
        consumed: number
      }[]
      const del = db.prepare('DELETE FROM viewer_pairings WHERE code_hash=?')
      for (const row of rows) {
        try {
          const parsed: StoredPairing = JSON.parse(row.payload)
          if (parsed.expiresAt <= createdAt || (Number(row.consumed) && createdAt - parsed.createdAt > 3600_000)) {
            del.run(row.code_hash)
          }
        } catch {
          del.run(row.code_hash)
        }
      }
      db.prepare('INSERT INTO viewer_pairings(code_hash, payload, consumed) VALUES(?,?,0)').run(
        codeHash,
        JSON.stringify(stored),
      )
    })
    const pairingUrl = buildPairingUrl({ code, urls, repo, hostName })
    return { code, pairingUrl, urls, hostName, ...(repo ? { repo } : {}), createdAt, expiresAt }
  }

  function redeemPairing(code: string, deviceName = 'iPhone', now = Date.now()) {
    const trimmed = code.trim()
    if (!trimmed) throw new ViewerAuthError('Invalid pairing code.', 403)
    const codeHash = hashViewerSecret(trimmed)
    const cleanDevice = deviceName.trim().slice(0, 64) || 'Mobile Viewer'

    return atomic(() => {
      const row = db
        .prepare('SELECT payload, consumed FROM viewer_pairings WHERE code_hash=?')
        .get(codeHash) as { payload: string; consumed: number } | undefined
      if (!row) throw new ViewerAuthError('Pairing code not recognized. Generate a new QR code on the host.', 403)
      if (Number(row.consumed)) {
        throw new ViewerAuthError('This pairing QR code was already used. Generate a new QR code on the host.', 403)
      }
      const parsed: StoredPairing = JSON.parse(row.payload)
      if (now > parsed.expiresAt) {
        throw new ViewerAuthError('This pairing QR code expired. Generate a new QR code on the host.', 403)
      }
      db.prepare('UPDATE viewer_pairings SET consumed=1 WHERE code_hash=?').run(codeHash)
      const sessionId = 'mv_' + randomUUID()
      const token = 'bkv_' + randomBytes(32).toString('hex')
      const tokenHash = hashViewerSecret(token)
      const session: StoredViewerSession = {
        id: sessionId,
        deviceName: cleanDevice,
        ...(parsed.repo ? { repo: parsed.repo } : {}),
        hostName: parsed.hostName,
        tokenHash,
        createdAt: now,
        lastSeenAt: now,
      }
      db.prepare('INSERT INTO viewer_sessions(id, token_hash, payload, revoked) VALUES(?,?,?,0)').run(
        sessionId,
        tokenHash,
        JSON.stringify(session),
      )
      return {
        sessionId,
        token,
        deviceName: cleanDevice,
        hostName: parsed.hostName,
        ...(parsed.repo ? { repo: parsed.repo } : {}),
        createdAt: now,
      }
    })
  }

  function authenticate(token: string | undefined, now = Date.now()): ViewerSessionSummary {
    if (!token || !token.startsWith('bkv_')) {
      throw new ViewerAuthError('Mobile viewer session unauthorized. Scan a new QR code.', 401)
    }
    const tokenHash = hashViewerSecret(token)
    const row = db
      .prepare('SELECT id, token_hash, payload, revoked FROM viewer_sessions WHERE token_hash=?')
      .get(tokenHash) as { id: string; token_hash: string; payload: string; revoked: number } | undefined
    if (!row || !safeEqual(row.token_hash, tokenHash)) {
      throw new ViewerAuthError('Mobile viewer session unauthorized. Scan a new QR code.', 401)
    }
    if (Number(row.revoked)) {
      throw new ViewerAuthError('This device was disconnected by the host. Scan a new QR code to reconnect.', 401)
    }
    const parsed: StoredViewerSession = JSON.parse(row.payload)
    if (now - parsed.lastSeenAt >= LAST_SEEN_THROTTLE_MS) {
      const updated: StoredViewerSession = { ...parsed, lastSeenAt: now }
      try {
        db.prepare('UPDATE viewer_sessions SET payload=? WHERE id=?').run(JSON.stringify(updated), row.id)
      } catch {
        // Non-fatal if concurrent read/write contention occurs.
      }
      parsed.lastSeenAt = now
    }
    return {
      id: parsed.id,
      deviceName: parsed.deviceName,
      ...(parsed.repo ? { repo: parsed.repo } : {}),
      hostName: parsed.hostName,
      createdAt: parsed.createdAt,
      lastSeenAt: parsed.lastSeenAt,
      revoked: false,
    }
  }

  function listSessions(): ViewerSessionSummary[] {
    const rows = db
      .prepare('SELECT payload, revoked FROM viewer_sessions ORDER BY rowid DESC')
      .all() as { payload: string; revoked: number }[]
    return rows.map((row) => {
      const parsed: StoredViewerSession = JSON.parse(row.payload)
      return {
        id: parsed.id,
        deviceName: parsed.deviceName,
        ...(parsed.repo ? { repo: parsed.repo } : {}),
        hostName: parsed.hostName,
        createdAt: parsed.createdAt,
        lastSeenAt: parsed.lastSeenAt,
        revoked: Boolean(row.revoked),
        ...(parsed.revokedAt ? { revokedAt: parsed.revokedAt } : {}),
      }
    })
  }

  function revokeSession(sessionId: string, now = Date.now()) {
    const trimmed = sessionId.trim()
    if (!trimmed) throw Error('Session ID required.')
    return atomic(() => {
      const row = db.prepare('SELECT payload, revoked FROM viewer_sessions WHERE id=?').get(trimmed) as
        | { payload: string; revoked: number }
        | undefined
      if (!row) throw Error('Mobile viewer session not found.')
      const parsed: StoredViewerSession = JSON.parse(row.payload)
      const revokedAt = parsed.revokedAt ?? now
      db.prepare('UPDATE viewer_sessions SET payload=?, revoked=1 WHERE id=?').run(
        JSON.stringify({ ...parsed, revokedAt }),
        trimmed,
      )
      return { id: trimmed, revoked: true, revokedAt }
    })
  }

  function isPairingActive(code: string, now = Date.now()): boolean {
    const trimmed = code.trim()
    if (!trimmed) return false
    const codeHash = hashViewerSecret(trimmed)
    const row = db
      .prepare('SELECT payload, consumed FROM viewer_pairings WHERE code_hash=?')
      .get(codeHash) as { payload: string; consumed: number } | undefined
    if (!row || Number(row.consumed)) return false
    try {
      const parsed: StoredPairing = JSON.parse(row.payload)
      return parsed.expiresAt > now
    } catch {
      return false
    }
  }

  return { createPairing, isPairingActive, redeemPairing, authenticate, listSessions, revokeSession }
}

function bearerToken(header?: string): string | undefined {
  if (!header) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1]
}

export type ViewerHandlerContext = {
  db: DatabaseSync
  hostName?: string
  scopedRepo?: string
  allowedHost: (header: string | undefined) => boolean
  inflightNext?: Map<string, Promise<unknown>>
  ops?: {
    accountStatus?: (repo?: string) => Promise<{ id?: string; login?: string }>
    next?: (args: { repo: string; account: string; mode?: 'cache' }) => Promise<unknown>
    execute?: (action: string, args: Record<string, unknown>, mode?: string) => Promise<any>
    liveOverlay?: (repo: string) => unknown
  }
}

export async function handleViewerRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ViewerHandlerContext,
): Promise<boolean> {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (!url.pathname.startsWith('/viewer/')) return false

  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json')

  if (req.headers.origin || !ctx.allowedHost(req.headers.host)) {
    res.writeHead(403).end(JSON.stringify({ error: 'Forbidden host or origin.' }))
    return true
  }

  const hostName = ctx.hostName || defaultHostName()
  const action = url.pathname.slice('/viewer/'.length)
  const viewers = mobileViewers(ctx.db)
  const accountStatus = ctx.ops?.accountStatus ?? (async (repo?: string) => auth('status', repo))
  const runNext =
    ctx.ops?.next ??
    (async ({ repo, account, mode }: { repo: string; account: string; mode?: 'cache' }) =>
      coordinate('next', { repo, account, limit: previewLimit, ...(mode ? { mode } : {}) }))
  const runExecute = ctx.ops?.execute ?? ((act: string, args: any, mode?: string) => execute(act, args, mode))
  const getLiveOverlay = ctx.ops?.liveOverlay ?? ((repo: string) => liveIssueOverlay(repo))
  const inflight = ctx.inflightNext ?? new Map<string, Promise<unknown>>()

  try {
    if (req.method === 'GET' && action === 'health') {
      res.end(JSON.stringify({ ok: true, service: 'bakery-host', version: 1, hostName }))
      return true
    }

    if (req.headers[VIEWER_HEADER.toLowerCase()] !== VIEWER_HEADER_VALUE) {
      res.writeHead(403).end(JSON.stringify({ error: 'Missing viewer header.' }))
      return true
    }

    if (req.method === 'POST' && action === 'pair') {
      const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase()
      if (contentType !== 'application/json') {
        res.writeHead(400).end(JSON.stringify({ error: 'JSON body required.' }))
        return true
      }
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (body.length > 4096) {
          res.writeHead(413).end(JSON.stringify({ error: 'Request too large.' }))
          return true
        }
      }
      const parsed = pairRequestSchema.parse(JSON.parse(body))
      const redeemed = viewers.redeemPairing(parsed.code, parsed.deviceName)
      const effectiveRepo = ctx.scopedRepo?.toLowerCase() || redeemed.repo
      let acct: { id?: string; login?: string } = {}
      try {
        const status = await accountStatus(effectiveRepo)
        acct = {
          ...(status.id ? { id: String(status.id) } : {}),
          ...(status.login ? { login: String(status.login) } : {}),
        }
      } catch {
        // Public or unattended coordinator without user profile.
      }
      res.end(
        JSON.stringify({
          sessionId: redeemed.sessionId,
          token: redeemed.token,
          hostName: redeemed.hostName,
          ...(effectiveRepo ? { repo: effectiveRepo } : {}),
          account: acct,
          readOnly: true,
        }),
      )
      return true
    }

    // All remaining /viewer/* routes require an active, unrevoked viewer session token.
    const session = viewers.authenticate(bearerToken(req.headers.authorization))
    const scopeRepo = (ctx.scopedRepo || session.repo)?.toLowerCase()

    const requireRepo = (raw: string | null) => {
      const value = raw?.trim().toLowerCase() || ''
      if (!value || !REPO_PATTERN.test(value) || /\/\.{1,2}$/.test(value)) {
        throw Error('Missing or invalid repository.')
      }
      if (scopeRepo && value !== scopeRepo) {
        throw new ViewerAuthError('Repository outside paired host scope.', 403)
      }
      return value
    }

    if (req.method === 'GET' && action === 'session') {
      let acct: { id?: string; login?: string } = {}
      try {
        const status = await accountStatus(scopeRepo)
        acct = {
          ...(status.id ? { id: String(status.id) } : {}),
          ...(status.login ? { login: String(status.login) } : {}),
        }
      } catch {
        // Public or unattended host.
      }
      res.end(
        JSON.stringify({
          sessionId: session.id,
          deviceName: session.deviceName,
          hostName: session.hostName,
          ...(scopeRepo ? { repo: scopeRepo } : {}),
          account: acct,
          readOnly: true,
        }),
      )
      return true
    }

    if (req.method === 'GET' && action === 'repos') {
      if (scopeRepo) {
        res.end(JSON.stringify({ data: [scopeRepo], synced: Date.now(), scoped: true }))
        return true
      }
      const mode = url.searchParams.get('mode') === 'cache' ? 'cache' : 'refresh'
      const status = await accountStatus()
      const result = await runExecute('repos', { account: status.id || 'public' }, mode)
      res.end(JSON.stringify(result))
      return true
    }

    if (req.method === 'GET' && action === 'next') {
      const repo = requireRepo(url.searchParams.get('repo'))
      const mode = url.searchParams.get('mode') === 'cache' ? ('cache' as const) : undefined
      const status = await accountStatus(repo)
      const account = status.id || 'public'
      if (mode === 'cache') {
        const board = await runNext({ repo, account, mode: 'cache' })
        res.end(JSON.stringify({ board, editable: false, cached: true }))
        return true
      }
      const key = account + ':' + repo
      let pending = inflight.get(key)
      if (!pending) {
        pending = runNext({ repo, account }).finally(() => {
          if (inflight.get(key) === pending) inflight.delete(key)
        })
        inflight.set(key, pending)
      }
      const board = await pending
      res.end(JSON.stringify({ board, editable: false }))
      return true
    }

    if (req.method === 'GET' && (action === 'search' || action === 'get')) {
      const repo = requireRepo(url.searchParams.get('repo'))
      const mode = url.searchParams.get('mode') === 'cache' ? 'cache' : 'refresh'
      const status = await accountStatus(repo)
      const account = status.id || 'public'
      const params = Object.fromEntries(url.searchParams)
      const args = {
        ...params,
        repo,
        account,
        ...(action === 'get' ? { number: Number(params.number) } : {}),
        mode,
      }
      const raw = forViewer(await runExecute(action, args, mode))
      const result =
        raw && action === 'search' && Array.isArray(raw.data)
          ? { ...raw, liveOverlay: getLiveOverlay(repo) }
          : raw
      res.end(JSON.stringify(result))
      return true
    }

    res.writeHead(404).end(JSON.stringify({ error: 'Unsupported viewer operation.' }))
    return true
  } catch (error) {
    if (error instanceof ViewerAuthError) {
      res.writeHead(error.status).end(JSON.stringify({ error: error.message }))
      return true
    }
    if (error instanceof SyntaxError || error instanceof ZodError) {
      res.writeHead(400).end(JSON.stringify({ error: 'Malformed viewer request.' }))
      return true
    }
    const message = error instanceof Error ? error.message : 'Viewer request failed.'
    res.writeHead(400).end(JSON.stringify({ error: message }))
    return true
  }
}

export type MobileViewerHost = {
  port: number
  hostName: string
  urls: string[]
  addresses: string[]
  servers: Server[]
  close: () => Promise<void>
}

export async function startMobileViewerHost(options: {
  db: DatabaseSync
  port?: number
  hostName?: string
  scopedRepo?: string
  publicHost?: string
  tailscaleIp?: string | null
  lanIps?: readonly string[]
  includeLoopback?: boolean
  ops?: ViewerHandlerContext['ops']
}): Promise<MobileViewerHost> {
  const hostName = options.hostName || defaultHostName()
  const publicHost = options.publicHost?.trim().toLowerCase()
  if (publicHost && !PUBLIC_HOST_PATTERN.test(publicHost)) {
    throw Error('Use a valid public host name.')
  }
  const requestedPort = options.port ?? DEFAULT_MOBILE_PORT
  const bindTargets: { ip: string; kind: 'loopback' | 'tailscale' | 'lan' }[] = []
  const seenIp = new Set<string>()
  const addTarget = (ip: string, kind: 'loopback' | 'tailscale' | 'lan') => {
    if (seenIp.has(ip)) return
    seenIp.add(ip)
    bindTargets.push({ ip, kind })
  }
  if (options.includeLoopback !== false) addTarget('127.0.0.1', 'loopback')
  if (options.tailscaleIp && isTailscaleIPv4Host(options.tailscaleIp)) {
    addTarget(options.tailscaleIp, 'tailscale')
  }
  for (const ip of options.lanIps ?? discoverLanIPv4s()) {
    if (isPrivateLanIPv4Host(ip)) addTarget(ip, 'lan')
  }
  if (!bindTargets.length) throw Error('No bindable network addresses available for mobile host.')

  const inflightNext = new Map<string, Promise<unknown>>()
  const servers: Server[] = []
  const boundTargets: { ip: string; kind: 'loopback' | 'tailscale' | 'lan'; port: number }[] = []
  let resolvedPort = requestedPort

  for (const target of bindTargets) {
    const server = createServer(async (req, res) => {
      const actualPort = (server.address() as AddressInfo).port
      const allowedHost = (header: string | undefined) => {
        if (!header) return false
        const value = header.toLowerCase()
        const allowed = new Set<string>([`${target.ip}:${actualPort}`])
        if (target.kind === 'loopback') {
          allowed.add(`localhost:${actualPort}`)
          allowed.add(`[::1]:${actualPort}`)
          if (publicHost) {
            allowed.add(publicHost)
            allowed.add(`${publicHost}:443`)
            allowed.add(`${publicHost}:${actualPort}`)
          }
        }
        return allowed.has(value)
      }
      const handled = await handleViewerRequest(req, res, {
        db: options.db,
        hostName,
        scopedRepo: options.scopedRepo,
        allowedHost,
        inflightNext,
        ops: options.ops,
      })
      if (!handled) res.writeHead(404).end('{}')
    })

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(resolvedPort, target.ip, () => {
          server.off('error', reject)
          resolve()
        })
      })
      const actualPort = (server.address() as AddressInfo).port
      if (resolvedPort === 0) resolvedPort = actualPort
      boundTargets.push({ ip: target.ip, kind: target.kind, port: actualPort })
      servers.push(server)
    } catch (error) {
      server.close()
      // Loopback failure or zero listeners bound is fatal; skip transient secondary LAN bind failure.
      if (target.kind === 'loopback' || (!servers.length && target === bindTargets[bindTargets.length - 1])) {
        await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))))
        throw error
      }
    }
  }

  const tsBound = boundTargets.find((t) => t.kind === 'tailscale')?.ip ?? null
  const lanBound = boundTargets.filter((t) => t.kind === 'lan').map((t) => t.ip)
  const urls = discoverHostUrls(resolvedPort, {
    publicHost,
    tailscaleIp: tsBound,
    lanIps: lanBound,
    includeLoopback: boundTargets.some((t) => t.kind === 'loopback'),
  })
  const addresses = boundTargets.map((t) => `http://${t.ip}:${t.port}/viewer/health`)

  return {
    port: resolvedPort,
    hostName,
    urls,
    addresses,
    servers,
    close: () =>
      Promise.all(
        servers.map(
          (s) => new Promise<void>((resolve, reject) => s.close((err) => (err ? reject(err) : resolve()))),
        ),
      ).then(() => {}),
  }
}
