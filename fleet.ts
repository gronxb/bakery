import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { z, ZodError } from 'zod'
import { candidates } from './candidates.ts'
import { GitHubRateLimitError, GitHubTransientError } from './installation.ts'
import { fleetConfig, fleetRole, GitTransientError, type FleetConfig, type FleetRole } from './landing.ts'
import {
  discoverHostUrls,
  discoverLanIPv4s,
  handleViewerRequest,
  type ViewerHandlerContext,
} from './mobileHost.ts'
import { dataDir } from './paths.ts'
import type { RepairAfterShaLineage, RepoPolicy } from './repoPolicy.ts'
import { LOADED_BUILD_ID, LOADED_VERSION, PROTOCOL_VERSION } from './runtime.ts'
import { team } from './team.ts'
import {
  ensureWakeEventsTable,
  isValidConsumerId,
  readLocalOrchestratorConsumerHeartbeat,
  readOrchestratorConsumerHeartbeat,
  readWakeEvents,
  readWakeToken,
  recordEvent,
  recordObservedAuthorityEvents,
  recordOrchestratorConsumerHeartbeat,
  recordWakeEvent,
  waitForWake,
  WAKE_CONSUMER_STALE_MS,
  WAKE_EVENT_KINDS,
  wakeCoordinator,
  type ExternalOrchestratorState,
  type ObservedOrchestratorConsumer,
  type OrchestratorConsumerHeartbeat,
  type WakeEventKind,
  type WakeEventRecord,
} from './telemetry.ts'
export {
  isValidConsumerId,
  readLocalOrchestratorConsumerHeartbeat,
  readOrchestratorConsumerHeartbeat,
  readWakeEvents,
  recordObservedAuthorityEvents,
  recordOrchestratorConsumerHeartbeat,
  recordWakeEvent,
  WAKE_CONSUMER_STALE_MS,
  WAKE_EVENT_KINDS,
  type ExternalOrchestratorState,
  type ObservedOrchestratorConsumer,
  type OrchestratorConsumerHeartbeat,
  type WakeEventKind,
  type WakeEventRecord,
}
import {
  WRITER_HEARTBEAT_STALE_MS,
  type ObservedWriterHeartbeat,
  type WriterHeartbeat,
  type WriterLiveness,
} from './train.ts'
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

const safeLogReason = (error: unknown) => {
  const raw = error instanceof Error ? error.message : 'unknown_error'
  return raw
    .replace(/https?:\/\/[^\s'"]+/gi, '<url>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[0-9a-f]{40}\b/gi, '<sha>')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|bks_[0-9a-f]+)\b/gi, '<token>')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

export class FleetAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FleetAuthError'
  }
}

export class PeerIdentityError extends Error {
  readonly retryAfterSec: number
  constructor(
    message = 'Coordinator peer identity lookup temporarily unavailable. Retry shortly.',
    retryAfterSec = 2,
  ) {
    super(message)
    this.name = 'PeerIdentityError'
    this.retryAfterSec = retryAfterSec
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
  db.exec('PRAGMA busy_timeout=15000')
  db.exec('PRAGMA journal_mode=WAL')
  return db
}

const sanitizedOutcomeRe = /^[a-z][a-z0-9_]{0,47}$/
const sanitizedPermRe = /^[a-z][a-z0-9_]{0,31}:(?:read|write|admin)$/
const MAX_HEARTBEAT_FUTURE_SKEW_MS = 60_000

function sanitizeWriterOutcome(outcome?: string): string | undefined {
  if (typeof outcome !== 'string') return undefined
  const clean = outcome.trim().toLowerCase()
  return sanitizedOutcomeRe.test(clean) ? clean : undefined
}

function sanitizeMissingPerms(perms?: readonly string[]): string[] | undefined {
  if (!Array.isArray(perms) || !perms.length) return undefined
  const clean = [...new Set(perms.map((p) => String(p).trim().toLowerCase()).filter((p) => sanitizedPermRe.test(p)))]
  return clean.length ? clean.slice(0, 16) : undefined
}

function ensureWriterHeartbeatTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS writer_heartbeats (
    repo TEXT PRIMARY KEY,
    instance_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`)
}

export function recordWriterHeartbeat(
  db: DatabaseSync,
  repository: string,
  input: {
    instanceId: string
    state?: 'running' | 'stopped'
    watch: boolean
    directLanding: boolean
    trainPolicy: boolean
    trainExecution: boolean
    trainWriterAuth?: 'installation' | 'local_gh'
    trainWriterVerified?: boolean
    installationTrainEnabled: boolean
    appPermissionsVerified?: boolean
    missingAppPermissions?: readonly string[]
    lastOutcome?: string
    buildId?: string
    version?: string
    protocolVersion?: number
    now?: number
  },
): WriterHeartbeat {
  const repo = repository.toLowerCase()
  const now = input.now ?? Date.now()
  const lastOutcome = sanitizeWriterOutcome(input.lastOutcome)
  const missingAppPermissions = sanitizeMissingPerms(input.missingAppPermissions)
  const trainWriterAuth = input.trainWriterAuth === 'local_gh' ? 'local_gh' : 'installation'
  const trainCapable =
    trainWriterAuth === 'local_gh'
      ? Boolean(input.trainPolicy && input.trainExecution && input.trainWriterVerified)
      : Boolean(
          input.trainPolicy &&
            input.trainExecution &&
            input.installationTrainEnabled &&
            !missingAppPermissions?.length &&
            input.appPermissionsVerified !== false,
        )
  const heartbeat: WriterHeartbeat = {
    repo,
    state: input.state ?? 'running',
    lastSeenAt: now,
    buildId: input.buildId ?? LOADED_BUILD_ID,
    version: input.version ?? LOADED_VERSION,
    protocolVersion: input.protocolVersion ?? PROTOCOL_VERSION,
    watch: Boolean(input.watch),
    directLanding: Boolean(input.directLanding),
    trainPolicy: Boolean(input.trainPolicy),
    trainExecution: Boolean(input.trainExecution),
    trainWriterAuth,
    ...(typeof input.trainWriterVerified === 'boolean'
      ? { trainWriterVerified: input.trainWriterVerified }
      : {}),
    installationTrainEnabled: Boolean(input.installationTrainEnabled),
    trainCapable,
    ...(typeof input.appPermissionsVerified === 'boolean'
      ? { appPermissionsVerified: input.appPermissionsVerified }
      : {}),
    ...(missingAppPermissions ? { missingAppPermissions } : {}),
    ...(lastOutcome ? { lastOutcome } : {}),
  }
  ensureWriterHeartbeatTable(db)
  db.prepare(
    `INSERT INTO writer_heartbeats (repo, instance_id, payload, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(repo) DO UPDATE SET
       instance_id=excluded.instance_id,
       payload=excluded.payload,
       updated_at=excluded.updated_at`,
  ).run(repo, input.instanceId, JSON.stringify(heartbeat), now)
  return heartbeat
}

// CAS-guarded shutdown: only marks stopped if this exact writer instance still owns the row,
// so a shutting-down previous writer can never clobber a newly started replacement writer.
export function markWriterStopped(
  db: DatabaseSync,
  repository: string,
  instanceId: string,
  lastOutcome?: string,
  now = Date.now(),
): boolean {
  const repo = repository.toLowerCase()
  ensureWriterHeartbeatTable(db)
  db.exec('BEGIN IMMEDIATE')
  try {
    const row = db
      .prepare('SELECT payload FROM writer_heartbeats WHERE repo=? AND instance_id=?')
      .get(repo, instanceId) as { payload: string } | undefined
    if (!row) {
      db.exec('COMMIT')
      return false
    }
    const prior = JSON.parse(String(row.payload)) as WriterHeartbeat
    const cleanOutcome = sanitizeWriterOutcome(lastOutcome) ?? prior.lastOutcome
    const next: WriterHeartbeat = {
      ...prior,
      state: 'stopped',
      lastSeenAt: now,
      ...(cleanOutcome ? { lastOutcome: cleanOutcome } : {}),
    }
    const res = db
      .prepare('UPDATE writer_heartbeats SET payload=?, updated_at=? WHERE repo=? AND instance_id=?')
      .run(JSON.stringify(next), now, repo, instanceId)
    db.exec('COMMIT')
    return Number(res.changes) > 0
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function readWriterHeartbeat(
  db: DatabaseSync,
  repository: string,
  options?: { now?: number; staleAfterMs?: number },
): ObservedWriterHeartbeat {
  const repo = repository.toLowerCase()
  const now = options?.now ?? Date.now()
  const staleAfterMs = options?.staleAfterMs ?? WRITER_HEARTBEAT_STALE_MS
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='writer_heartbeats'").get(),
  )
  if (!hasTable) {
    return { observable: false, liveness: 'unknown', staleAfterMs }
  }
  const row = db.prepare('SELECT payload FROM writer_heartbeats WHERE repo=?').get(repo) as
    | { payload: string }
    | undefined
  if (!row) {
    return { observable: false, liveness: 'unknown', staleAfterMs }
  }
  try {
    const parsed = JSON.parse(String(row.payload)) as Partial<WriterHeartbeat>
    if (
      !parsed ||
      parsed.repo !== repo ||
      (parsed.state !== 'running' && parsed.state !== 'stopped') ||
      typeof parsed.lastSeenAt !== 'number' ||
      !Number.isFinite(parsed.lastSeenAt) ||
      typeof parsed.buildId !== 'string' ||
      typeof parsed.version !== 'string' ||
      typeof parsed.protocolVersion !== 'number'
    ) {
      return { observable: false, liveness: 'unknown', staleAfterMs }
    }
    if (parsed.lastSeenAt - now > MAX_HEARTBEAT_FUTURE_SKEW_MS) {
      return { observable: false, liveness: 'unknown', staleAfterMs }
    }
    const ageMs = Math.max(0, now - parsed.lastSeenAt)
    const lastOutcome = sanitizeWriterOutcome(parsed.lastOutcome)
    const missingAppPermissions = sanitizeMissingPerms(parsed.missingAppPermissions)
    const appPermissionsVerified =
      typeof parsed.appPermissionsVerified === 'boolean' ? parsed.appPermissionsVerified : undefined
    const trainWriterAuth = parsed.trainWriterAuth === 'local_gh' ? 'local_gh' : 'installation'
    const trainWriterVerified =
      typeof parsed.trainWriterVerified === 'boolean' ? parsed.trainWriterVerified : undefined
    const trainCapable =
      trainWriterAuth === 'local_gh'
        ? Boolean(parsed.trainPolicy && parsed.trainExecution && trainWriterVerified)
        : Boolean(
            parsed.trainPolicy &&
              parsed.trainExecution &&
              parsed.installationTrainEnabled &&
              !missingAppPermissions?.length &&
              appPermissionsVerified !== false,
          )
    const heartbeat: WriterHeartbeat = {
      repo,
      state: parsed.state,
      lastSeenAt: parsed.lastSeenAt,
      buildId: parsed.buildId,
      version: parsed.version,
      protocolVersion: parsed.protocolVersion,
      watch: Boolean(parsed.watch),
      directLanding: Boolean(parsed.directLanding),
      trainPolicy: Boolean(parsed.trainPolicy),
      trainExecution: Boolean(parsed.trainExecution),
      trainWriterAuth,
      ...(trainWriterVerified !== undefined ? { trainWriterVerified } : {}),
      installationTrainEnabled: Boolean(parsed.installationTrainEnabled),
      trainCapable,
      ...(appPermissionsVerified !== undefined ? { appPermissionsVerified } : {}),
      ...(missingAppPermissions ? { missingAppPermissions } : {}),
      ...(lastOutcome ? { lastOutcome } : {}),
    }
    const liveness: WriterLiveness =
      heartbeat.state === 'stopped' ? 'stopped' : ageMs > staleAfterMs ? 'stale' : 'live'
    return { observable: true, liveness, ageMs, staleAfterMs, heartbeat }
  } catch {
    return { observable: false, liveness: 'unknown', staleAfterMs }
  }
}

export const OBSERVED_BOARD_STALE_MS = 10 * 60_000

export function isObservedTimestampStale(
  timestamp: number,
  now = Date.now(),
  staleAfterMs = OBSERVED_BOARD_STALE_MS,
): boolean {
  if (!Number.isFinite(timestamp)) return true
  if (timestamp - now > MAX_HEARTBEAT_FUTURE_SKEW_MS) return true
  return now - timestamp > staleAfterMs
}

export type ObservedRepairPull = {
  number: number
  author?: string
  fullCiPassed?: boolean
  hasAuditRepairLabel?: boolean
  hasIndependentApproval?: boolean
}

export type ObservedPredecessorFailure = {
  sha: string
  state: 'failed' | 'cancelled'
  failingChecks: string[]
  suspectIssues: number[]
  affectedDescendants: string[]
  detectedAt: number
}

export type ObservedPullSupply = {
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

export type ObservedBoardContext = {
  repo: string
  branch: string
  mainSha: string
  mainState: string
  observedAt: number
  lastPassedMainSha?: string
  lastPassedMainAt?: number
  repairPulls?: ObservedRepairPull[]
  directRepairAfterSha?: string
  directRepairAfterShaLineage?: RepairAfterShaLineage
  predecessorFailure?: ObservedPredecessorFailure
  pullSupply?: ObservedPullSupply
}

const safeBranchRe = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]{0,127}$/
const safeShaRe = /^[a-f0-9]{40}$/i
const allowedMainStates = new Set(['passed', 'pending', 'failed', 'cancelled', 'action_required', 'unknown'])
const allowedRepairLineages = new Set<RepairAfterShaLineage>(['descendant', 'same', 'ancestor', 'diverged', 'unknown'])

function sanitizeObservedPredecessorFailure(
  raw: ObservedPredecessorFailure | null | undefined,
): ObservedPredecessorFailure | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const sha = typeof raw.sha === 'string' ? raw.sha.trim().toLowerCase() : ''
  if (!safeShaRe.test(sha)) return undefined
  const state = raw.state === 'failed' || raw.state === 'cancelled' ? raw.state : null
  if (!state) return undefined
  const failingChecks = Array.isArray(raw.failingChecks)
    ? [...new Set(raw.failingChecks.map((s) => String(s).trim().slice(0, 128)).filter(Boolean))].slice(0, 16)
    : []
  const suspectIssues = Array.isArray(raw.suspectIssues)
    ? [...new Set(raw.suspectIssues.filter((n): n is number => Number.isInteger(n) && n > 0))].slice(0, 16)
    : []
  const affectedDescendants = Array.isArray(raw.affectedDescendants)
    ? [
        ...new Set(
          raw.affectedDescendants
            .map((s) => (typeof s === 'string' ? s.trim().toLowerCase() : ''))
            .filter((s) => safeShaRe.test(s)),
        ),
      ].slice(0, 16)
    : []
  const detectedAt = typeof raw.detectedAt === 'number' && Number.isFinite(raw.detectedAt) ? raw.detectedAt : Date.now()
  return { sha, state, failingChecks, suspectIssues, affectedDescendants, detectedAt }
}

function sanitizeObservedPullSupply(
  raw: Partial<ObservedPullSupply> | null | undefined,
): ObservedPullSupply | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const nn = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : null)
  const openTotal = nn(raw.openTotal)
  const excluded = nn(raw.excluded)
  const draft = nn(raw.draft)
  const conflicting = nn(raw.conflicting)
  const checksFailed = nn(raw.checksFailed)
  const checksPending = nn(raw.checksPending)
  const actionRequired = nn(raw.actionRequired)
  const needsIndependentReviewOrApproval = nn(raw.needsIndependentReviewOrApproval)
  const eligibleForTrain = nn(raw.eligibleForTrain)
  const observedAt =
    typeof raw.observedAt === 'number' && Number.isFinite(raw.observedAt) && raw.observedAt > 0
      ? raw.observedAt
      : null
  if (
    openTotal === null ||
    excluded === null ||
    draft === null ||
    conflicting === null ||
    checksFailed === null ||
    checksPending === null ||
    actionRequired === null ||
    needsIndependentReviewOrApproval === null ||
    eligibleForTrain === null ||
    observedAt === null
  ) {
    return undefined
  }
  return {
    openTotal,
    excluded,
    draft,
    conflicting,
    checksFailed,
    checksPending,
    actionRequired,
    needsIndependentReviewOrApproval,
    eligibleForTrain,
    observedAt,
  }
}

function ensureObservedBoardTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS observed_board_context (
    repo TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`)
}

export function recordObservedBoardContext(
  db: DatabaseSync,
  repository: string,
  input: {
    branch: string
    mainSha: string
    mainState: string
    repairPulls?: readonly ObservedRepairPull[]
    preserveRepairPullsOnSameSha?: boolean
    directRepairAfterSha?: string
    directRepairAfterShaLineage?: RepairAfterShaLineage
    predecessorFailure?: ObservedPredecessorFailure | null
    pullSupply?: ObservedPullSupply | null
    now?: number
  },
): ObservedBoardContext | null {
  const repo = repository.toLowerCase()
  const branch = input.branch.trim()
  const mainSha = input.mainSha.trim().toLowerCase()
  const mainState = input.mainState.trim().toLowerCase()
  if (!safeBranchRe.test(branch) || !safeShaRe.test(mainSha) || !allowedMainStates.has(mainState)) {
    return null
  }
  const now = input.now ?? Date.now()
  ensureObservedBoardTable(db)
  ensureWakeEventsTable(db)
  let context: ObservedBoardContext
  let mainRecovered = false
  let mainFailed = false
  let newPredecessorFailure = false
  db.exec('BEGIN IMMEDIATE')
  try {
    const prior = readObservedBoardContext(db, repo, { now, staleAfterMs: OBSERVED_BOARD_STALE_MS })
    const priorState = prior.context?.mainState
    const priorSha = prior.context?.mainSha
    const isNowFailing = mainState === 'failed' || mainState === 'cancelled' || mainState === 'action_required'
    const wasFailing = priorState === 'failed' || priorState === 'cancelled' || priorState === 'action_required'
    mainRecovered = Boolean(
      priorState &&
        ((wasFailing && (mainState === 'pending' || mainState === 'passed')) ||
          (priorState === 'pending' && mainState === 'passed')),
    )
    mainFailed = Boolean(priorState && isNowFailing && (!wasFailing || priorSha !== mainSha))
    let repairPulls: ObservedRepairPull[] | undefined
    if (input.repairPulls !== undefined) {
      repairPulls = input.repairPulls
        .filter((p) => Number.isInteger(p.number) && p.number > 0)
        .slice(0, 10)
        .map((p) => ({
          number: p.number,
          ...(typeof p.author === 'string' && p.author.trim() ? { author: p.author.trim().slice(0, 100) } : {}),
          ...(typeof p.fullCiPassed === 'boolean' ? { fullCiPassed: p.fullCiPassed } : {}),
          ...(typeof p.hasAuditRepairLabel === 'boolean' ? { hasAuditRepairLabel: p.hasAuditRepairLabel } : {}),
          ...(typeof p.hasIndependentApproval === 'boolean'
            ? { hasIndependentApproval: p.hasIndependentApproval }
            : {}),
        }))
    } else if (input.preserveRepairPullsOnSameSha && mainState !== 'passed') {
      if (!prior.stale && prior.context && prior.context.mainSha === mainSha && prior.context.repairPulls?.length) {
        repairPulls = prior.context.repairPulls
      }
    }
    let directRepairAfterSha: string | undefined
    let directRepairAfterShaLineage: RepairAfterShaLineage | undefined
    if (
      typeof input.directRepairAfterSha === 'string' &&
      safeShaRe.test(input.directRepairAfterSha.trim()) &&
      input.directRepairAfterShaLineage &&
      allowedRepairLineages.has(input.directRepairAfterShaLineage)
    ) {
      directRepairAfterSha = input.directRepairAfterSha.trim().toLowerCase()
      directRepairAfterShaLineage = input.directRepairAfterShaLineage
    } else if (
      input.preserveRepairPullsOnSameSha &&
      !prior.stale &&
      prior.context &&
      prior.context.mainSha === mainSha &&
      prior.context.directRepairAfterSha &&
      prior.context.directRepairAfterShaLineage
    ) {
      directRepairAfterSha = prior.context.directRepairAfterSha
      directRepairAfterShaLineage = prior.context.directRepairAfterShaLineage
    }
    let predecessorFailure: ObservedPredecessorFailure | undefined
    if (mainState === 'passed') {
      predecessorFailure = undefined
    } else if (input.predecessorFailure !== undefined) {
      predecessorFailure = sanitizeObservedPredecessorFailure(input.predecessorFailure)
    } else if (
      !prior.stale &&
      prior.context?.predecessorFailure &&
      prior.context.predecessorFailure.affectedDescendants.includes(mainSha)
    ) {
      predecessorFailure = prior.context.predecessorFailure
    }
    newPredecessorFailure = Boolean(
      predecessorFailure && prior.context?.predecessorFailure?.sha !== predecessorFailure.sha,
    )
    const priorSameBranch = prior.context?.branch === branch
    const priorPassedSha = priorSameBranch
      ? prior.context?.lastPassedMainSha ??
        (prior.context?.mainState === 'passed' ? prior.context.mainSha : undefined)
      : undefined
    const priorPassedAt = priorSameBranch
      ? prior.context?.lastPassedMainAt ??
        (prior.context?.mainState === 'passed' ? prior.context.observedAt : undefined)
      : undefined
    const lastPassedMainSha = mainState === 'passed' ? mainSha : priorPassedSha
    const lastPassedMainAt = mainState === 'passed' ? now : priorPassedAt
    const pullSupply =
      input.pullSupply !== undefined
        ? sanitizeObservedPullSupply(input.pullSupply)
        : priorSameBranch
          ? sanitizeObservedPullSupply(prior.context?.pullSupply)
          : undefined
    context = {
      repo,
      branch,
      mainSha,
      mainState,
      observedAt: now,
      ...(lastPassedMainSha ? { lastPassedMainSha } : {}),
      ...(lastPassedMainAt !== undefined ? { lastPassedMainAt } : {}),
      ...(repairPulls?.length ? { repairPulls } : {}),
      ...(directRepairAfterSha && directRepairAfterShaLineage
        ? { directRepairAfterSha, directRepairAfterShaLineage }
        : {}),
      ...(predecessorFailure ? { predecessorFailure } : {}),
      ...(pullSupply ? { pullSupply } : {}),
    }
    db.prepare(
      `INSERT INTO observed_board_context (repo, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(repo) DO UPDATE SET
         payload=excluded.payload,
         updated_at=excluded.updated_at`,
    ).run(repo, JSON.stringify(context), now)
    if (mainRecovered) {
      recordWakeEvent(
        db,
        repo,
        'main_recovered',
        {
          branch,
          sha: mainSha.slice(0, 12),
          fromState: priorState ?? 'unknown',
          toState: mainState,
        },
        { now, emitWake: false },
      )
    }
    if (mainFailed || newPredecessorFailure) {
      recordWakeEvent(
        db,
        repo,
        'main_failed',
        {
          branch,
          sha: (predecessorFailure?.sha ?? mainSha).slice(0, 12),
          tip: mainSha.slice(0, 12),
          fromState: priorState ?? 'unknown',
          toState: predecessorFailure?.state ?? mainState,
          ...(predecessorFailure ? { predecessorFailure: true } : {}),
        },
        { now, emitWake: false },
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
  if (mainRecovered || mainFailed || newPredecessorFailure) {
    try {
      wakeCoordinator()
    } catch {
      // Best-effort post-commit wakeup.
    }
  }
  return context
}

export type LocalPoolLockHolder = {
  slot: string
  pid: number
  acquiredAt: number
  poolFile: string
}

function defaultProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

// Strictly read-only inspection of local `.bakery-slot-locks` under the coordinator's official pools directory.
// Never reads/exposes tokens, never mutates lock files, and never kills processes.
export function inspectLocalPoolLocksReadOnly(options?: {
  poolsDir?: string
  isAlive?: (pid: number) => boolean
}): Map<string, LocalPoolLockHolder> {
  const poolsDir = options?.poolsDir ?? join(dataDir, 'fleet', 'pools')
  const isAlive = options?.isAlive ?? defaultProcessAlive
  const lockDir = join(poolsDir, '.bakery-slot-locks')
  const result = new Map<string, LocalPoolLockHolder>()
  if (!existsSync(poolsDir) || !existsSync(lockDir)) return result
  try {
    for (const entry of readdirSync(poolsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const fullPath = join(poolsDir, entry.name)
      try {
        const raw = JSON.parse(readFileSync(fullPath, 'utf8'))
        const list: { slot?: unknown }[] = Array.isArray(raw)
          ? raw
          : raw && typeof raw === 'object' && Array.isArray(raw.slots)
            ? raw.slots
            : raw && typeof raw === 'object' && typeof raw.slot === 'string'
              ? [raw]
              : []
        for (const item of list) {
          const slot = typeof item?.slot === 'string' ? item.slot.trim() : ''
          if (!slot) continue
          const lockFile = join(
            lockDir,
            createHash('sha256').update(slot, 'utf8').digest('hex').slice(0, 24) + '.lock',
          )
          if (!existsSync(lockFile)) continue
          try {
            const parsed = JSON.parse(readFileSync(lockFile, 'utf8')) as { pid?: unknown; acquiredAt?: unknown }
            const pid = Number(parsed?.pid)
            const acquiredAt = Number(parsed?.acquiredAt ?? 0)
            if (isAlive(pid)) {
              result.set(slot, { slot, pid, acquiredAt: Number.isFinite(acquiredAt) ? acquiredAt : 0, poolFile: entry.name })
            }
          } catch {
            // Ignore unreadable or concurrently released lock file.
          }
        }
      } catch {
        // Ignore malformed JSON file.
      }
    }
  } catch {
    // Ignore unreadable pools directory.
  }
  return result
}

export function readObservedBoardContext(
  db: DatabaseSync,
  repository: string,
  options?: { now?: number; staleAfterMs?: number },
): { context?: ObservedBoardContext; stale: boolean; ageMs?: number } {
  const repo = repository.toLowerCase()
  const now = options?.now ?? Date.now()
  const staleAfterMs = options?.staleAfterMs ?? OBSERVED_BOARD_STALE_MS
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observed_board_context'").get(),
  )
  if (!hasTable) return { stale: true }
  const row = db.prepare('SELECT payload FROM observed_board_context WHERE repo=?').get(repo) as
    | { payload: string }
    | undefined
  if (!row) return { stale: true }
  try {
    const parsed = JSON.parse(String(row.payload)) as Partial<ObservedBoardContext>
    if (
      !parsed ||
      parsed.repo !== repo ||
      typeof parsed.branch !== 'string' ||
      !safeBranchRe.test(parsed.branch) ||
      typeof parsed.mainSha !== 'string' ||
      !safeShaRe.test(parsed.mainSha) ||
      typeof parsed.mainState !== 'string' ||
      !allowedMainStates.has(parsed.mainState) ||
      typeof parsed.observedAt !== 'number' ||
      !Number.isFinite(parsed.observedAt)
    ) {
      return { stale: true }
    }
    if (parsed.observedAt - now > MAX_HEARTBEAT_FUTURE_SKEW_MS) {
      return { stale: true }
    }
    const ageMs = Math.max(0, now - parsed.observedAt)
    const repairPulls = Array.isArray(parsed.repairPulls)
      ? parsed.repairPulls
          .filter((p) => p && Number.isInteger(p.number) && p.number > 0)
          .slice(0, 10)
          .map((p) => ({
            number: p.number,
            ...(typeof p.author === 'string' && p.author.trim() ? { author: p.author.trim().slice(0, 100) } : {}),
            ...(typeof p.fullCiPassed === 'boolean' ? { fullCiPassed: p.fullCiPassed } : {}),
            ...(typeof p.hasAuditRepairLabel === 'boolean' ? { hasAuditRepairLabel: p.hasAuditRepairLabel } : {}),
            ...(typeof p.hasIndependentApproval === 'boolean'
              ? { hasIndependentApproval: p.hasIndependentApproval }
              : {}),
          }))
      : undefined
    const directRepairAfterSha =
      typeof parsed.directRepairAfterSha === 'string' && safeShaRe.test(parsed.directRepairAfterSha.trim())
        ? parsed.directRepairAfterSha.trim().toLowerCase()
        : undefined
    const directRepairAfterShaLineage =
      typeof parsed.directRepairAfterShaLineage === 'string' &&
      allowedRepairLineages.has(parsed.directRepairAfterShaLineage as RepairAfterShaLineage)
        ? (parsed.directRepairAfterShaLineage as RepairAfterShaLineage)
        : undefined
    const predecessorFailure = sanitizeObservedPredecessorFailure(parsed.predecessorFailure)
    const pullSupply = sanitizeObservedPullSupply(parsed.pullSupply)
    const lastPassedMainSha =
      typeof parsed.lastPassedMainSha === 'string' && safeShaRe.test(parsed.lastPassedMainSha.trim())
        ? parsed.lastPassedMainSha.trim().toLowerCase()
        : parsed.mainState === 'passed'
          ? parsed.mainSha.toLowerCase()
          : undefined
    const lastPassedMainAt =
      typeof parsed.lastPassedMainAt === 'number' && Number.isFinite(parsed.lastPassedMainAt)
        ? parsed.lastPassedMainAt
        : parsed.mainState === 'passed'
          ? parsed.observedAt
          : undefined
    return {
      context: {
        repo,
        branch: parsed.branch,
        mainSha: parsed.mainSha.toLowerCase(),
        mainState: parsed.mainState,
        observedAt: parsed.observedAt,
        ...(lastPassedMainSha ? { lastPassedMainSha } : {}),
        ...(lastPassedMainAt !== undefined ? { lastPassedMainAt } : {}),
        ...(repairPulls?.length ? { repairPulls } : {}),
        ...(directRepairAfterSha && directRepairAfterShaLineage
          ? { directRepairAfterSha, directRepairAfterShaLineage }
          : {}),
        ...(predecessorFailure && parsed.mainState !== 'passed' ? { predecessorFailure } : {}),
        ...(pullSupply ? { pullSupply } : {}),
      },
      stale: isObservedTimestampStale(parsed.observedAt, now, staleAfterMs),
      ageMs,
    }
  } catch {
    return { stale: true }
  }
}

// Fail-closed offline/cache reader for `directRepairAfterSha` lineage:
// returns cached lineage ONLY when observed context is fresh and matches both `directRepairAfterSha`
// and `mainSha`. Stale/missing/mismatched cache returns `'unknown'` (keeps PR repair mode).
export function observedRepairAfterShaLineage(
  observed: { context?: ObservedBoardContext; stale: boolean },
  policy: Pick<RepoPolicy, 'repairMode' | 'directRepairAfterSha'>,
  mainSha?: string,
): RepairAfterShaLineage | undefined {
  if (policy.repairMode === 'pull_request' || !policy.directRepairAfterSha) return undefined
  const afterLc = policy.directRepairAfterSha.trim().toLowerCase()
  const shaLc = mainSha?.trim().toLowerCase()
  if (shaLc && shaLc === afterLc) return 'same'
  if (observed.stale || !observed.context) return 'unknown'
  if (
    observed.context.directRepairAfterSha?.toLowerCase() === afterLc &&
    (!shaLc || observed.context.mainSha.toLowerCase() === shaLc) &&
    observed.context.directRepairAfterShaLineage
  ) {
    return observed.context.directRepairAfterShaLineage
  }
  return 'unknown'
}

// Read-only observation from local coordination.sqlite without creating or mutating any DB file.
// Returns liveness='unknown' whenever no local coordination DB or heartbeat row exists for this repo.
export function readLocalWriterHeartbeat(
  repository: string,
  options?: { db?: DatabaseSync | null; dbPath?: string; now?: number; staleAfterMs?: number },
): ObservedWriterHeartbeat {
  const staleAfterMs = options?.staleAfterMs ?? WRITER_HEARTBEAT_STALE_MS
  if (options?.db) {
    return readWriterHeartbeat(options.db, repository, { now: options.now, staleAfterMs })
  }
  const dbPath = options?.dbPath ?? join(dataDir, 'coordination.sqlite')
  if (!existsSync(dbPath)) {
    return { observable: false, liveness: 'unknown', staleAfterMs }
  }
  let ro: DatabaseSync | undefined
  try {
    ro = new DatabaseSync(dbPath, { readOnly: true })
    ro.exec('PRAGMA busy_timeout=5000')
    return readWriterHeartbeat(ro, repository, { now: options?.now, staleAfterMs })
  } catch {
    return { observable: false, liveness: 'unknown', staleAfterMs }
  } finally {
    ro?.close()
  }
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
    if (entry.tokenHash) {
      if (!proof.token || !safeEqual(hashWorkerToken(proof.token), entry.tokenHash))
        throw new FleetAuthError('Invalid worker token.')
    }
    if (entry.device) {
      const node = typeof proof.node === 'function' ? await proof.node() : proof.node
      if (!node || !safeEqual(node, entry.device))
        throw new FleetAuthError('Unregistered device or slot.')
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
    const total = released.reservations + released.candidateChecks + released.slices + released.inspections
    if (total > 0) {
      recordWakeEvent(db, repo, 'slot_released', { slot, reason: 'operator_release_stopped', released: total })
    }
    return { slot, released }
  }

  function revoke(slot: string, releaseStoppedWork = false) {
    if (!slotPattern.test(slot)) throw Error('Invalid worker slot.')
    if (releaseStoppedWork) ensureCoordinationTables()
    const result = atomic(() => {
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
    const total = result.released
      ? result.released.reservations +
        result.released.candidateChecks +
        result.released.slices +
        result.released.inspections
      : 0
    if (total > 0) {
      recordWakeEvent(db, repo, 'slot_released', { slot, reason: 'operator_revoke', released: total })
    }
    return result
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

export async function resolveTailscalePeer(
  ip: string,
  execWhois: (ip: string) => Promise<string> = async (targetIp) => {
    const { stdout } = await run('tailscale', ['whois', '--json', targetIp], { timeout: 5000 })
    return stdout
  },
): Promise<string> {
  if (!isTailscaleIPv4(ip)) throw new FleetAuthError('Tailscale peer required.')
  let stdout: string
  try {
    stdout = await execWhois(ip)
  } catch (error) {
    if (error instanceof FleetAuthError || error instanceof PeerIdentityError) throw error
    const detail = [(error as { stderr?: unknown })?.stderr, (error as Error)?.message]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .join(' ')
    if (/no node found|not found|invalid ip/i.test(detail)) {
      throw new FleetAuthError('Unrecognized Tailscale peer.')
    }
    throw new PeerIdentityError()
  }
  try {
    return z.string().min(1).parse(JSON.parse(stdout).Node?.StableID)
  } catch {
    throw new FleetAuthError('Unrecognized Tailscale peer.')
  }
}

async function who(ip: string): Promise<string> {
  return resolveTailscalePeer(ip)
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
    if (action === 'work') {
      const workParams = params as { mode?: 'auto' | 'build_only'; gates?: string[]; head?: string }
      if (workParams.mode === 'build_only' && (workParams.gates?.length || workParams.head))
        throw new ZodError([
          {
            code: 'custom',
            path: ['mode'],
            message: 'mode="build_only" cannot be combined with gates or head verification filters.',
          },
        ])
      if (workParams.mode === 'build_only' && !roles.includes('build'))
        throw new FleetAuthError('Action outside assigned role.')
      if (workParams.head && !roles.some((r) => r !== 'build'))
        throw new FleetAuthError('Action outside assigned role.')
    }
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
    if (options?.signal?.aborted) {
      return {
        next: 'wait',
        aborted: true,
        callCancelled: true,
        workersAffected: false,
        autoResume: false,
      }
    }
    let tokenBefore = options?.run && waitSec > 0 ? readWakeToken(options?.wakeFile) : ''
    let result = await dispatch(
      action,
      {
        ...(params as Record<string, unknown>),
        repo,
        ...(options?.run ? {} : { signal: options?.signal, wakeFile: options?.wakeFile }),
      } as Parameters<typeof dispatch>[1],
      slot,
    )
    if (['release', 'recover', 'submit', 'candidate_recover', 'candidate_withdraw'].includes(action)) {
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
        result = await dispatch(action, { ...(params as Record<string, unknown>), repo } as Parameters<typeof dispatch>[1], slot)
        if (!result || typeof result !== 'object' || (result as { next?: unknown }).next !== 'wait') break
      }
      if (result && typeof result === 'object' && (result as { next?: unknown }).next === 'wait') {
        result = {
          ...(result as Record<string, unknown>),
          waitedMs: Math.max(0, Date.now() - started),
          ...(options?.signal?.aborted
            ? { aborted: true, callCancelled: true, workersAffected: false, autoResume: false }
            : {}),
        }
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
        let actionName = 'unknown'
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
          const parsedBody = JSON.parse(body)
          if (parsedBody && typeof parsedBody === 'object' && typeof (parsedBody as { action?: unknown }).action === 'string') {
            actionName = (parsedBody as { action: string }).action.replace(/[^a-z0-9_]/gi, '').slice(0, 32) || 'unknown'
          }
          const result = await fleetRequest(repo, { node, token }, parsedBody, {
            db: opts.db,
            config: opts.config,
            wakeFile: opts.wakeFile,
            workerClient: parseWorkerClientHeaders(req.headers),
            signal: abort.signal,
            run: opts.run,
          })
          if (!res.writableEnded && !res.destroyed) res.end(JSON.stringify(result))
        } catch (error) {
          if (error instanceof FleetAuthError) {
            console.error(`[bakery-host] action=${actionName} status=403 code=unauthorized`)
            return res.writeHead(403).end(JSON.stringify({ error: 'Slot unauthorized or revoked.' }))
          }
          if (error instanceof PeerIdentityError) {
            console.error(
              `[bakery-host] action=${actionName} status=503 code=peer_identity_unavailable retryAfterSec=${error.retryAfterSec}`,
            )
            res.setHeader('Retry-After', String(error.retryAfterSec))
            return res.writeHead(503).end(
              JSON.stringify({
                code: 'peer_identity_unavailable',
                retryable: true,
                retryAfterSec: error.retryAfterSec,
                error: error.message,
              }),
            )
          }
          if (error instanceof SyntaxError || error instanceof ZodError) {
            console.error(`[bakery-host] action=${actionName} status=400 code=malformed`)
            return res.writeHead(400).end(JSON.stringify({ error: 'Malformed worker request.' }))
          }
          if (error instanceof GitHubRateLimitError) {
            const retrySec = error.retryAfterSec ?? 5
            console.error(`[bakery-host] action=${actionName} status=503 code=rate_limited retryAfterSec=${retrySec}`)
            try {
              recordEvent(viewerDb, repo, 'rate_limited', { action: actionName, retryAfterSec: retrySec })
            } catch {
              // Never allow telemetry write failures to obscure the retryable 503 response.
            }
            res.setHeader('Retry-After', String(retrySec))
            return res.writeHead(503).end(
              JSON.stringify({
                code: 'rate_limited',
                retryable: true,
                retryAfterSec: retrySec,
                error: 'GitHub API rate limit reached on the coordinator. Retry shortly without releasing work.',
              }),
            )
          }
          if (error instanceof GitHubTransientError) {
            console.error(
              `[bakery-host] action=${actionName} status=503 code=${error.code} retryAfterSec=${error.retryAfterSec}`,
            )
            res.setHeader('Retry-After', String(error.retryAfterSec))
            return res.writeHead(503).end(
              JSON.stringify({
                code: error.code,
                retryable: true,
                retryableSameRequest: true,
                retryAfterSec: error.retryAfterSec,
                error: error.message,
              }),
            )
          }
          if (error instanceof GitTransientError) {
            const status = error.retryableSameRequest ? 503 : 409
            console.error(
              `[bakery-host] action=${actionName} status=${status} code=${error.code} stage=${error.stage} retryableSameRequest=${error.retryableSameRequest}`,
            )
            if (error.retryableSameRequest) res.setHeader('Retry-After', String(error.retryAfterSec))
            return res.writeHead(status).end(
              JSON.stringify({
                code: error.code,
                stage: error.stage,
                retryable: error.retryableSameRequest,
                retryableSameRequest: error.retryableSameRequest,
                ...(error.retryableSameRequest ? { retryAfterSec: error.retryAfterSec } : {}),
                error: error.message,
              }),
            )
          }
          if (
            error instanceof Error &&
            (error.message === 'Stale or empty result. Stop and release.' ||
              error.message === 'Reconcile the prior assignment.' ||
              error.message === 'Stale or expired candidate check. Stop and release.' ||
              error.message === 'Batch changed or blocked. Stop and release.')
          ) {
            console.error(`[bakery-host] action=${actionName} status=409 code=stale_assignment`)
            return res.writeHead(409).end(
              JSON.stringify({
                code: 'stale_assignment',
                error: 'Assignment superseded or expired. Stop work and release with verdict released.',
              }),
            )
          }
          if (error instanceof Error && error.message.startsWith('Missing required consumer verification(s)')) {
            console.error(`[bakery-host] action=${actionName} status=409 code=missing_verified_consumers`)
            return res.writeHead(409).end(
              JSON.stringify({
                code: 'missing_verified_consumers',
                error: error.message,
              }),
            )
          }
          console.error(`[bakery-host] action=${actionName} status=409 reason=${JSON.stringify(safeLogReason(error))}`)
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
