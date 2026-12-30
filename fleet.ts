import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { z, ZodError } from 'zod'
import { candidates } from './candidates.ts'
import { fleetConfig, fleetRole, type FleetConfig, type FleetRole } from './landing.ts'
import {
  discoverHostUrls,
  discoverLanIPv4s,
  handleViewerRequest,
  type ViewerHandlerContext,
} from './mobileHost.ts'
import { dataDir } from './paths.ts'
import { team } from './team.ts'
import { readWakeToken, waitForWake, wakeCoordinator } from './telemetry.ts'
import {
  WORKER_FEATURES,
  WORKER_PROTOCOL_VERSION,
  builderActions,
  isTailscaleIPv4,
  slotPattern,
  verifierActions,
  workerActionList,
  workerActions,
  type WorkerFeature,
} from './worker.ts'

const run = promisify(execFile)
const namePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/
const publicHostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i
const envelope = z.strictObject({
  slot: z.string().regex(slotPattern),
  action: z.enum(workerActionList),
  args: z.unknown(),
})

export class FleetAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FleetAuthError'
  }
}

type StoredSlot = {
  slot: string
  roles: FleetRole[]
  device?: string
  tokenHash?: string
  createdAt: number
  revokedAt?: number
  lastSeenAt?: number
  workerProtocol?: number
  workerFeatures?: WorkerFeature[]
}

export type WorkerClientInfo = {
  protocol: number
  features: WorkerFeature[]
}

const allowedFeatureSet = new Set<string>(WORKER_FEATURES)

export function parseWorkerClientHeaders(
  headers: Record<string, string | string[] | undefined>,
): WorkerClientInfo {
  const rawProto = Array.isArray(headers['x-bakery-worker-protocol'])
    ? headers['x-bakery-worker-protocol'][0]
    : headers['x-bakery-worker-protocol']
  const parsedProto = rawProto ? Number(rawProto) : NaN
  const protocol = Number.isInteger(parsedProto) && parsedProto >= 1 && parsedProto <= 100 ? parsedProto : 1
  const rawFeatures = Array.isArray(headers['x-bakery-worker-features'])
    ? headers['x-bakery-worker-features'][0]
    : headers['x-bakery-worker-features']
  const features = rawFeatures
    ? [
        ...new Set(
          rawFeatures
            .split(',')
            .map((s) => s.trim())
            .filter((s): s is WorkerFeature => allowedFeatureSet.has(s)),
        ),
      ]
    : []
  return { protocol, features }
}

type StoredContact = {
  lastSeenAt: number
  workerProtocol: number
  workerFeatures: WorkerFeature[]
}

export type ResolvedSlot =
  | { status: 'unknown' }
  | { status: 'revoked' }
  | {
      status: 'active'
      source: 'enrolled' | 'config'
      roles: FleetRole[]
      device?: string
      tokenHash?: string
      lastSeenAt?: number
      workerProtocol?: number
      workerFeatures?: WorkerFeature[]
      outdatedWorker?: boolean
    }

export type PeerProof = {
  node?: string | (() => Promise<string | undefined>)
  token?: string
}

export function hashWorkerToken(token: string) {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

export function openCoordinationDb() {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dataDir, 'coordination.sqlite'))
  db.exec('PRAGMA busy_timeout=5000')
  return db
}

export function fleetSlots(db: DatabaseSync, repository: string) {
  const repo = repository.toLowerCase()
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_slots (
    repo TEXT NOT NULL,
    slot TEXT NOT NULL,
    payload TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repo, slot)
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_slot_contacts (
    repo TEXT NOT NULL,
    slot TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (repo, slot)
  )`)

  function readContact(slot: string): StoredContact | undefined {
    const row = db
      .prepare('SELECT payload FROM fleet_slot_contacts WHERE repo=? AND slot=?')
      .get(repo, slot) as { payload: string } | undefined
    if (!row) return undefined
    try {
      const parsed = JSON.parse(String(row.payload)) as StoredContact
      if (typeof parsed.lastSeenAt === 'number') return parsed
    } catch {
      // Ignore malformed contact row.
    }
    return undefined
  }

  function isContactOutdated(contact?: StoredContact) {
    if (!contact) return false
    return (
      contact.workerProtocol < WORKER_PROTOCOL_VERSION ||
      !WORKER_FEATURES.every((f) => contact.workerFeatures.includes(f))
    )
  }

  function atomic<T>(fn: () => T) {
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

  function enroll(input: { name: string; roles: readonly FleetRole[]; device?: string; withToken?: boolean }) {
    return enrollMany({ ...input, count: 1 }).slots[0]
  }

  function enrollMany(input: {
    name: string
    count: number
    roles: readonly FleetRole[]
    device?: string
    withToken?: boolean
  }) {
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > 16)
      throw Error('Slot count must be between 1 and 16.')
    const names =
      input.count === 1
        ? [input.name]
        : Array.from({ length: input.count }, (_, index) => `${input.name}-${index + 1}`)
    for (const candidate of names) {
      if (!namePattern.test(candidate)) throw Error('Use a short lowercase worker slot name.')
    }
    const roles = [...new Set(input.roles.map((r) => fleetRole.parse(r)))]
    if (!roles.length) throw Error('Assign at least one capability.')
    const device = input.device?.trim() || undefined
    const withToken = input.withToken ?? true
    if (!withToken && !device) throw Error('Require a Tailscale device ID or a bearer token for remote slots.')
    const createdAt = Date.now()
    const created = names.map((label) => {
      const slot = label + '@' + randomUUID()
      const token = withToken ? 'bks_' + randomBytes(32).toString('hex') : undefined
      const record: StoredSlot = {
        slot,
        roles,
        ...(device ? { device } : {}),
        ...(token ? { tokenHash: hashWorkerToken(token) } : {}),
        createdAt,
      }
      return {
        record,
        result: {
          slot,
          roles,
          ...(device ? { device } : {}),
          ...(token ? { token } : {}),
          auth: (device && token ? 'device+token' : device ? 'device' : 'token') as 'device+token' | 'device' | 'token',
        },
      }
    })
    atomic(() => {
      const insert = db.prepare('INSERT INTO fleet_slots(repo, slot, payload, revoked) VALUES(?,?,?,0)')
      for (const item of created) insert.run(repo, item.record.slot, JSON.stringify(item.record))
    })
    return { slots: created.map((item) => item.result) }
  }

  function resolve(slot: string, config?: FleetConfig): ResolvedSlot {
    const row = db.prepare('SELECT payload, revoked FROM fleet_slots WHERE repo=? AND slot=?').get(repo, slot)
    if (row) {
      if (Number(row.revoked)) return { status: 'revoked' }
      const parsed: StoredSlot = JSON.parse(String(row.payload))
      const contact = readContact(slot)
      return {
        status: 'active',
        source: 'enrolled',
        roles: parsed.roles,
        device: parsed.device,
        tokenHash: parsed.tokenHash,
        ...(contact
          ? {
              lastSeenAt: contact.lastSeenAt,
              workerProtocol: contact.workerProtocol,
              workerFeatures: contact.workerFeatures,
              outdatedWorker: isContactOutdated(contact),
            }
          : { outdatedWorker: false }),
      }
    }
    const roles = config?.workers && Object.hasOwn(config.workers, slot) ? config.workers[slot] : undefined
    if (!roles) return { status: 'unknown' }
    const contact = readContact(slot)
    return {
      status: 'active',
      source: 'config',
      roles,
      device: config?.devices?.[slot],
      tokenHash: config?.tokens?.[slot],
      ...(contact
        ? {
            lastSeenAt: contact.lastSeenAt,
            workerProtocol: contact.workerProtocol,
            workerFeatures: contact.workerFeatures,
            outdatedWorker: isContactOutdated(contact),
          }
        : { outdatedWorker: false }),
    }
  }

  async function authenticate(slot: string, proof: PeerProof, config?: FleetConfig) {
    const entry = resolve(slot, config)
    if (entry.status !== 'active') throw new FleetAuthError('Unregistered or revoked slot.')
    if (!entry.device && !entry.tokenHash)
      throw new FleetAuthError('Slot has no remote authentication proof.')
    if (entry.device) {
      const node = typeof proof.node === 'function' ? await proof.node() : proof.node
      if (!node || !safeEqual(node, entry.device))
        throw new FleetAuthError('Unregistered device or slot.')
    }
    if (entry.tokenHash) {
      if (!proof.token || !safeEqual(hashWorkerToken(proof.token), entry.tokenHash))
        throw new FleetAuthError('Invalid worker token.')
    }
    return entry
  }

  function releaseActiveLocked(slot: string) {
    const evidence = 'Coordinator confirmed worker stopped'
    const res = Number(
      db
        .prepare("UPDATE reservations SET released=1 WHERE repo=? AND released=0 AND json_extract(payload,'$.owner')=?")
        .run(repo, slot).changes,
    )
    const checks = Number(
      db
        .prepare(
          `UPDATE candidate_checks SET payload=json_set(payload,'$.outcome','released','$.count',0,'$.evidence',?)
           WHERE repo=? AND json_extract(payload,'$.agent')=? AND json_extract(payload,'$.outcome')='active'`,
        )
        .run(evidence, repo, slot).changes,
    )
    const slices = Number(
      db
        .prepare(
          `UPDATE slices SET payload=json_set(payload,'$.outcome','released','$.evidence',?)
           WHERE repo=? AND json_extract(payload,'$.agent')=? AND json_extract(payload,'$.outcome')='active'`,
        )
        .run(evidence, repo, slot).changes,
    )
    const pulls = Number(
      db
        .prepare(
          `UPDATE inspections SET payload=json_set(payload,'$.outcome','released','$.evidence',?)
           WHERE repo=? AND json_extract(payload,'$.owner')=? AND json_extract(payload,'$.outcome')='active'`,
        )
        .run(evidence, repo, slot).changes,
    )
    return { reservations: res, candidateChecks: checks, slices, inspections: pulls }
  }

  function ensureCoordinationTables() {
    team(db, repo)
    candidates(db, repo)
  }

  function releaseStopped(slot: string) {
    if (!slotPattern.test(slot)) throw Error('Invalid worker slot.')
    ensureCoordinationTables()
    const released = atomic(() => releaseActiveLocked(slot))
    wakeCoordinator()
    return { slot, released }
  }

  function revoke(slot: string, releaseStoppedWork = false) {
    if (!slotPattern.test(slot)) throw Error('Invalid worker slot.')
    if (releaseStoppedWork) ensureCoordinationTables()
    return atomic(() => {
      const existing = db.prepare('SELECT payload FROM fleet_slots WHERE repo=? AND slot=?').get(repo, slot)
      const now = Date.now()
      if (existing) {
        const parsed: StoredSlot = JSON.parse(String(existing.payload))
        db.prepare('UPDATE fleet_slots SET payload=?, revoked=1 WHERE repo=? AND slot=?').run(
          JSON.stringify({ ...parsed, revokedAt: parsed.revokedAt ?? now }),
          repo,
          slot,
        )
      } else {
        const tombstone: StoredSlot = { slot, roles: [], createdAt: now, revokedAt: now }
        db.prepare('INSERT INTO fleet_slots(repo, slot, payload, revoked) VALUES(?,?,?,1)').run(
          repo,
          slot,
          JSON.stringify(tombstone),
        )
      }
      const released = releaseStoppedWork ? releaseActiveLocked(slot) : undefined
      return { slot, revoked: true, ...(released ? { released } : {}) }
    })
  }

  function recordContact(slot: string, client: WorkerClientInfo, now = Date.now()) {
    if (!slotPattern.test(slot)) return
    atomic(() => {
      const revokedRow = db
        .prepare('SELECT revoked FROM fleet_slots WHERE repo=? AND slot=?')
        .get(repo, slot) as { revoked: number } | undefined
      if (revokedRow && Number(revokedRow.revoked)) return
      const payload: StoredContact = {
        lastSeenAt: now,
        workerProtocol: client.protocol,
        workerFeatures: [...client.features],
      }
      db.prepare(
        'INSERT INTO fleet_slot_contacts(repo, slot, payload) VALUES(?,?,?) ON CONFLICT(repo, slot) DO UPDATE SET payload=excluded.payload',
      ).run(repo, slot, JSON.stringify(payload))
    })
  }

  function list(config?: FleetConfig) {
    ensureCoordinationTables()
    const rows = db
      .prepare('SELECT slot, payload, revoked FROM fleet_slots WHERE repo=? ORDER BY rowid')
      .all(repo) as { slot: string; payload: string; revoked: number }[]
    const seen = new Set<string>()
    const activeFor = (slot: string) => ({
      reservations: Number(
        db
          .prepare("SELECT count(*) AS n FROM reservations WHERE repo=? AND released=0 AND json_extract(payload,'$.owner')=?")
          .get(repo, slot).n,
      ),
      candidateChecks: Number(
        db
          .prepare("SELECT count(*) AS n FROM candidate_checks WHERE repo=? AND json_extract(payload,'$.agent')=? AND json_extract(payload,'$.outcome')='active'")
          .get(repo, slot).n,
      ),
      slices: Number(
        db
          .prepare("SELECT count(*) AS n FROM slices WHERE repo=? AND json_extract(payload,'$.agent')=? AND json_extract(payload,'$.outcome')='active'")
          .get(repo, slot).n,
      ),
      inspections: Number(
        db
          .prepare("SELECT count(*) AS n FROM inspections WHERE repo=? AND json_extract(payload,'$.owner')=? AND json_extract(payload,'$.outcome')='active'")
          .get(repo, slot).n,
      ),
    })
    const authKind = (device?: string, tokenHash?: string) =>
      device && tokenHash ? 'device+token' : device ? 'device' : tokenHash ? 'token' : 'local-only'
    const items = rows.map((row) => {
      seen.add(row.slot)
      const parsed: StoredSlot = JSON.parse(String(row.payload))
      const revoked = Boolean(row.revoked)
      const contact = readContact(row.slot)
      const outdatedWorker = !revoked && isContactOutdated(contact)
      return {
        slot: row.slot,
        roles: parsed.roles,
        auth: authKind(parsed.device, parsed.tokenHash),
        ...(parsed.device ? { device: parsed.device } : {}),
        source: 'enrolled' as 'enrolled' | 'config',
        revoked,
        ...(contact
          ? {
              lastSeenAt: contact.lastSeenAt,
              workerProtocol: contact.workerProtocol,
              workerFeatures: contact.workerFeatures,
            }
          : {}),
        outdatedWorker,
        active: activeFor(row.slot),
      }
    })
    for (const [slot, roles] of Object.entries(config?.workers ?? {})) {
      if (seen.has(slot)) continue
      const device = config?.devices?.[slot]
      const tokenHash = config?.tokens?.[slot]
      const contact = readContact(slot)
      items.push({
        slot,
        roles,
        auth: authKind(device, tokenHash),
        ...(device ? { device } : {}),
        source: 'config' as const,
        revoked: false,
        ...(contact
          ? {
              lastSeenAt: contact.lastSeenAt,
              workerProtocol: contact.workerProtocol,
              workerFeatures: contact.workerFeatures,
            }
          : {}),
        outdatedWorker: isContactOutdated(contact),
        active: activeFor(slot),
      })
    }
    return items
  }

  return { enroll, enrollMany, resolve, authenticate, recordContact, revoke, releaseStopped, list }
}

function normalizeAddress(ip?: string) {
  if (!ip) return ''
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

export async function tailscaleIPv4(): Promise<string | null> {
  try {
    const { stdout } = await run('tailscale', ['ip', '-4'], { timeout: 5000 })
    const ip = stdout.trim().split(/\s+/)[0] || ''
    return isTailscaleIPv4(ip) ? ip : null
  } catch {
    return null
  }
}

async function who(ip: string): Promise<string> {
  if (!isTailscaleIPv4(ip)) throw new FleetAuthError('Tailscale peer required.')
  const { stdout } = await run('tailscale', ['whois', '--json', ip], { timeout: 5000 })
  return z.string().min(1).parse(JSON.parse(stdout).Node?.StableID)
}

function bearerToken(header?: string) {
  if (!header) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1]
}

export async function fleetRequest(
  repo: string,
  proof: PeerProof | string,
  input: unknown,
  options?: {
    db?: DatabaseSync
    config?: FleetConfig
    signal?: AbortSignal
    wakeFile?: string
    workerClient?: WorkerClientInfo
    run?: (action: string, args: any, slot?: string) => Promise<unknown>
  },
) {
  const { slot, action, args } = envelope.parse(input)
  const config = options?.config ?? fleetConfig(repo)
  const ownDb = options?.db ? null : openCoordinationDb()
  const db = options?.db ?? ownDb
  try {
    const peer: PeerProof = typeof proof === 'string' ? { node: proof } : proof
    const slotsStore = fleetSlots(db, repo)
    const entry = await slotsStore.authenticate(slot, peer, config)
    if (options?.workerClient) slotsStore.recordContact(slot, options.workerClient)
    const roles = entry.roles
    const isBuilderAction = builderActions.has(action)
    const isVerifierAction = verifierActions.has(action)
    if (isBuilderAction && !roles.includes('build')) throw new FleetAuthError('Action outside assigned role.')
    if (isVerifierAction && !roles.some((r) => r !== 'build'))
      throw new FleetAuthError('Action outside assigned role.')
    const params = workerActions[action].parse(args)
    const dispatch = options?.run ?? (await import('./coordinator.ts')).coordinate
    if (action === 'take')
      await dispatch('register', { repo, role: 'implement', capabilities: roles }, slot)
    else if (action === 'candidate_take')
      await dispatch('register', { repo, role: 'verify', capabilities: roles }, slot)
    const waitSec =
      (action === 'work' || action === 'candidate_take') &&
      'waitSeconds' in params &&
      typeof params.waitSeconds === 'number'
        ? params.waitSeconds
        : 0
    if (options?.signal?.aborted) return { next: 'wait', aborted: true }
    let tokenBefore = options?.run && waitSec > 0 ? readWakeToken(options?.wakeFile) : ''
    let result = await dispatch(
      action,
      { ...params, repo, ...(options?.run ? {} : { signal: options?.signal, wakeFile: options?.wakeFile }) },
      slot,
    )
    if (['release', 'recover', 'candidate_recover', 'candidate_withdraw'].includes(action)) {
      wakeCoordinator(options?.wakeFile)
    }
    if (
      options?.run &&
      waitSec > 0 &&
      result &&
      typeof result === 'object' &&
      (result as { next?: unknown }).next === 'wait'
    ) {
      const started = Date.now()
      const deadline = started + waitSec * 1000
      while (!options?.signal?.aborted) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const woken = await waitForWake(remaining, options?.signal, options?.wakeFile, tokenBefore)
        if (!woken || options?.signal?.aborted) break
        tokenBefore = readWakeToken(options?.wakeFile)
        result = await dispatch(action, { ...params, repo }, slot)
        if (!result || typeof result !== 'object' || (result as { next?: unknown }).next !== 'wait') break
      }
      if (result && typeof result === 'object' && (result as { next?: unknown }).next === 'wait') {
        result = { ...(result as Record<string, unknown>), waitedMs: Math.max(0, Date.now() - started) }
      }
    }
    if (options?.workerClient && result && typeof result === 'object' && !Array.isArray(result)) {
      const missingFeatures = WORKER_FEATURES.filter((f) => !options.workerClient!.features.includes(f))
      if (options.workerClient.protocol < WORKER_PROTOCOL_VERSION || missingFeatures.length) {
        result = {
          ...(result as Record<string, unknown>),
          upgradeRecommended: true,
          workerProtocol: options.workerClient.protocol,
          coordinatorProtocol: WORKER_PROTOCOL_VERSION,
          ...(missingFeatures.length ? { missingFeatures } : {}),
        }
      }
    }
    return result
  } finally {
    ownDb?.close()
  }
}

export type BindMode = 'auto' | 'both' | 'tailscale' | 'loopback'

export async function host(
  repo: string,
  options:
    | number
    | {
        port: number
        bind?: BindMode
        lan?: boolean
        publicHost?: string
        hostName?: string
        db?: DatabaseSync
        config?: FleetConfig
        wakeFile?: string
        whois?: (ip: string) => Promise<string>
        tailscaleIp?: () => Promise<string | null>
        lanIps?: readonly string[]
        run?: (action: string, args: any, slot?: string) => Promise<unknown>
        viewerOps?: ViewerHandlerContext['ops']
      },
) {
  const opts = typeof options === 'number' ? { port: options } : options
  const bind: BindMode = opts.bind ?? 'auto'
  const publicHost = opts.publicHost?.trim().toLowerCase()
  if (publicHost && !publicHostPattern.test(publicHost)) throw Error('Use a valid --public-host hostname.')
  if (!opts.config) fleetConfig(repo)
  const getTsIp = opts.tailscaleIp ?? tailscaleIPv4
  const tsIp = bind === 'loopback' ? null : await getTsIp()
  if ((bind === 'tailscale' || bind === 'both') && !tsIp)
    throw Error('Tailscale IPv4 address not available on this coordinator.')

  const listeners: { ip: string; kind: 'loopback' | 'tailscale' | 'lan' }[] = []
  const seenIp = new Set<string>()
  const addListener = (ip: string, kind: 'loopback' | 'tailscale' | 'lan') => {
    if (seenIp.has(ip)) return
    seenIp.add(ip)
    listeners.push({ ip, kind })
  }
  if (bind === 'loopback' || bind === 'both' || bind === 'auto') addListener('127.0.0.1', 'loopback')
  if (tsIp && (bind === 'tailscale' || bind === 'both' || bind === 'auto')) addListener(tsIp, 'tailscale')
  if (opts.lan) {
    for (const ip of opts.lanIps ?? discoverLanIPv4s()) addListener(ip, 'lan')
  }

  const resolvePeer = opts.whois ?? who
  const servers: Server[] = []
  const addresses: string[] = []
  const boundViewerIps: { ip: string; kind: 'loopback' | 'tailscale' | 'lan'; port: number }[] = []
  const ownViewerDb = opts.db ? null : openCoordinationDb()
  const viewerDb = opts.db ?? ownViewerDb!
  const inflightNext = new Map<string, Promise<unknown>>()
  let resolvedPort = opts.port

  const allowedHost = (
    header: string | undefined,
    listenIp: string,
    actualPort: number,
    kind: 'loopback' | 'tailscale' | 'lan',
  ) => {
    if (!header) return false
    const value = header.toLowerCase()
    const allowed = new Set<string>([`${listenIp}:${actualPort}`])
    if (kind === 'loopback') {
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

  try {
    for (const target of listeners) {
      const server = createServer(async (req, res) => {
        const actualPort = (server.address() as AddressInfo).port
        const hostCheck = (header: string | undefined) => allowedHost(header, target.ip, actualPort, target.kind)
        if (req.url?.startsWith('/viewer/')) {
          await handleViewerRequest(req, res, {
            db: viewerDb,
            scopedRepo: repo,
            hostName: opts.hostName,
            allowedHost: hostCheck,
            inflightNext,
            ops: opts.viewerOps,
          })
          return
        }
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('X-Bakery-Coordinator-Protocol', String(WORKER_PROTOCOL_VERSION))
        const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase()
        if (
          target.kind === 'lan' ||
          req.method !== 'POST' ||
          req.url !== '/worker' ||
          req.headers.origin ||
          !hostCheck(req.headers.host) ||
          contentType !== 'application/json'
        )
          return res.writeHead(403).end('{}')
        try {
          let body = ''
          req.setEncoding('utf8')
          for await (const chunk of req) {
            body += chunk
            if (body.length > 16384) return res.writeHead(413).end('{}')
          }
          const remote = normalizeAddress(req.socket.remoteAddress)
          const token = bearerToken(req.headers.authorization)
          const node =
            target.kind === 'tailscale' && isTailscaleIPv4(remote) ? () => resolvePeer(remote) : undefined
          const abort = new AbortController()
          if (res.destroyed || res.closed) {
            abort.abort()
            return
          }
          res.on('close', () => {
            if (!res.writableEnded) abort.abort()
          })
          const result = await fleetRequest(repo, { node, token }, JSON.parse(body), {
            db: opts.db,
            config: opts.config,
            wakeFile: opts.wakeFile,
            workerClient: parseWorkerClientHeaders(req.headers),
            signal: abort.signal,
            run: opts.run,
          })
          if (!res.writableEnded && !res.destroyed) res.end(JSON.stringify(result))
        } catch (error) {
          if (error instanceof FleetAuthError)
            return res.writeHead(403).end(JSON.stringify({ error: 'Slot unauthorized or revoked.' }))
          if (error instanceof SyntaxError || error instanceof ZodError)
            return res.writeHead(400).end(JSON.stringify({ error: 'Malformed worker request.' }))
          if (
            error instanceof Error &&
            (error.message === 'Stale or empty result. Stop and release.' ||
              error.message === 'Reconcile the prior assignment.')
          )
            return res.writeHead(409).end(
              JSON.stringify({
                code: 'stale_assignment',
                error: 'Assignment superseded or expired. Stop work and release with verdict released.',
              }),
            )
          res.writeHead(409).end(JSON.stringify({ error: 'Request refused. Reconcile on the coordinator.' }))
        }
      })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(resolvedPort, target.ip, () => {
            server.off('error', reject)
            resolve()
          })
        })
      } catch (error) {
        server.close()
        if (target.kind === 'lan' && servers.length > 0) continue
        throw error
      }
      const actualPort = (server.address() as AddressInfo).port
      if (resolvedPort === 0) resolvedPort = actualPort
      if (target.kind !== 'lan') addresses.push(`http://${target.ip}:${actualPort}/worker`)
      boundViewerIps.push({ ip: target.ip, kind: target.kind, port: actualPort })
      servers.push(server)
    }
  } catch (error) {
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))))
    ownViewerDb?.close()
    throw error
  }

  const viewerUrls = discoverHostUrls(resolvedPort, {
    publicHost,
    tailscaleIp: boundViewerIps.find((b) => b.kind === 'tailscale')?.ip ?? null,
    lanIps: boundViewerIps.filter((b) => b.kind === 'lan').map((b) => b.ip),
    includeLoopback: boundViewerIps.some((b) => b.kind === 'loopback'),
  })

  return {
    servers,
    addresses,
    viewerUrls,
    close: async () => {
      try {
        await Promise.all(
          servers.map(
            (s) => new Promise<void>((resolve, reject) => s.close((err) => (err ? reject(err) : resolve()))),
          ),
        )
      } finally {
        ownViewerDb?.close()
      }
    },
  }
}
