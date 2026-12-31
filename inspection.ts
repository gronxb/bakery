import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  classifyLeaseLiveness,
  mergeLeaseProgress,
  normalizeEditPaths,
  pathMatches,
  progressReportSchema,
  type LeaseProgress,
  type ProgressInput,
} from './queue.ts'

export const MAX_PULL_RENEWALS = 3

const safeLocationRe = /^[a-z0-9._@+-]+(?:\/[a-z0-9._@+-]+)*(?::[1-9][0-9]*(?:[-–][1-9][0-9]*)?)?$/i

export const inheritedFailureSchema = z
  .strictObject({
    failingMainSha: z.string().regex(/^[0-9a-f]{40}$/i),
    checkName: z.string().trim().min(1).max(160),
    location: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((loc) => {
        const pathPart = loc.split(':', 1)[0]
        return (
          !pathPart.startsWith('/') &&
          !pathPart.endsWith('/') &&
          !pathPart.includes('//') &&
          pathPart.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..') &&
          safeLocationRe.test(loc)
        )
      }, 'location must be a safe repository-relative file path with optional :line or :start-end range'),
    diagnostic: z.string().trim().min(1).max(240),
    blobSha: z.string().regex(/^[0-9a-f]{40}$/i),
    prMergeSha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
    repairIssue: z.number().int().positive().optional(),
    repairPull: z.number().int().positive().optional(),
  })
  .refine(
    (v) => v.repairIssue !== undefined || v.repairPull !== undefined,
    'At least one linked repairIssue or repairPull is required to attest an inherited main failure.',
  )
export type InheritedFailureAttestation = z.infer<typeof inheritedFailureSchema>

export type PullEvidenceSnapshot = {
  draft: boolean
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  ci?: 'passed' | 'pending' | 'failed' | 'unknown'
  review?: string
  failedChecks: string[]
}

function normalizeEvidenceCi(raw?: string | null): 'passed' | 'pending' | 'failed' | 'unknown' {
  const v = String(raw ?? '').trim().toLowerCase()
  if (v === 'success' || v === 'passed') return 'passed'
  if (v === 'pending' || v === 'expected') return 'pending'
  if (v === 'failure' || v === 'error' || v === 'failed' || v === 'cancelled' || v === 'action_required')
    return 'failed'
  return 'unknown'
}

export function pullEvidenceSnapshot(input: {
  draft?: boolean
  mergeable?: string | boolean | null
  ci?: string | null
  review?: string | null
  failedChecks?: readonly string[]
}): PullEvidenceSnapshot {
  const mergeable =
    input.mergeable === true || String(input.mergeable ?? '').toUpperCase() === 'MERGEABLE'
      ? 'MERGEABLE'
      : input.mergeable === false || String(input.mergeable ?? '').toUpperCase() === 'CONFLICTING'
        ? 'CONFLICTING'
        : 'UNKNOWN'
  const ci = normalizeEvidenceCi(input.ci)
  const rawReview = String(input.review ?? '').trim().toUpperCase()
  const review = rawReview && rawReview !== 'UNKNOWN' ? rawReview : undefined
  const failedChecks = [
    ...new Set((input.failedChecks ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean)),
  ].sort()
  return {
    draft: Boolean(input.draft),
    mergeable,
    ...(ci !== 'unknown' ? { ci } : {}),
    ...(review ? { review } : {}),
    failedChecks,
  }
}

export function pullEvidenceMatches(
  stored: PullEvidenceSnapshot | undefined,
  live: PullEvidenceSnapshot,
): boolean {
  if (!stored) return true
  if (Boolean(stored.draft) !== Boolean(live.draft)) return false
  if (live.mergeable === 'CONFLICTING' && stored.mergeable !== 'CONFLICTING') return false
  if (
    stored.mergeable !== 'UNKNOWN' &&
    live.mergeable !== 'UNKNOWN' &&
    stored.mergeable !== live.mergeable
  )
    return false
  if (stored.ci && stored.ci !== 'unknown' && live.ci && live.ci !== 'unknown' && stored.ci !== live.ci)
    return false
  if (stored.review && live.review && stored.review !== live.review) return false
  const a = [...stored.failedChecks].sort()
  const b = [...live.failedChecks].sort()
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export type InspectionMode = 'inspect' | 'edit' | 'replace_from_main'

export function isWriteInspectionMode(mode: InspectionMode | string | undefined): boolean {
  return mode === 'edit' || mode === 'replace_from_main'
}
type Revision = { number: number; head: string; base: string; target?: string; headRef?: string; author?: string }
type Outcome = 'released' | 'blocked' | 'inspected' | 'updated'
type Request = Revision & {
  owner: string
  requestId: string
  mode?: InspectionMode
  paths?: string[]
}
type Renew = {
  number: number
  fence: string
  owner: string
  head: string
  base: string
  paths?: string[]
  progress: ProgressInput
}
type Finish = {
  number: number
  fence?: string
  requestId?: string
  owner?: string
  stopped: true
  outcome: Outcome
  evidence?: string
  newHead?: string
  inheritedFailure?: InheritedFailureAttestation
  evidenceSnapshot?: PullEvidenceSnapshot
}
export type Inspection = Revision & {
  mode?: InspectionMode
  paths?: string[]
  newHead?: string
  updatedBase?: string
  owner: string
  expires: number
  renewals?: number
  progress?: LeaseProgress
  outcome: 'active' | Outcome
  evidence?: string
  inheritedFailure?: InheritedFailureAttestation
  evidenceSnapshot?: PullEvidenceSnapshot
}

const fullShaRe = /^[0-9a-f]{40}$/i

function sameOwnerIdentity(a: string, b: string) {
  const x = a.trim().toLowerCase()
  const y = b.trim().toLowerCase()
  return x === y || x.split('@', 1)[0] === y.split('@', 1)[0]
}

function pathsOverlap(a: readonly string[], b: readonly string[]) {
  return a.some((x) => b.some((y) => pathMatches(x, y)))
}

function matches(a: Revision, b?: Revision) {
  return (
    a.number === b?.number &&
    a.head === b.head &&
    a.base === b.base &&
    (!a.target || !b.target || a.target === b.target) &&
    (!a.headRef || !b.headRef || a.headRef === b.headRef)
  )
}

export function inspections(db: DatabaseSync, repository: string) {
  const repo = repository.toLowerCase()
  db.exec(`CREATE TABLE IF NOT EXISTS inspections (
    id INTEGER PRIMARY KEY, repo TEXT, number INTEGER, request TEXT, fence TEXT, payload TEXT,
    UNIQUE(repo, request))`)
  function list(): Inspection[] {
    return db
      .prepare(
        'SELECT payload FROM inspections WHERE id IN (SELECT max(id) FROM inspections WHERE repo=? GROUP BY number)',
      )
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)) as Inspection)
      .filter((item) => item.outcome !== 'released')
  }
  const latest = db.prepare('SELECT * FROM inspections WHERE repo=? AND number=? ORDER BY id DESC LIMIT 1')
  function peek(number: number): (Inspection & { fence: string; request: string }) | null {
    const row = latest.get(repo, number)
    if (!row) return null
    const item = JSON.parse(String(row.payload)) as Inspection
    return { ...item, fence: String(row.fence), request: String(row.request) }
  }
  function activeEdits(): { number: number; paths: string[] }[] {
    return list()
      .filter(
        (i) =>
          i.outcome === 'active' &&
          isWriteInspectionMode(i.mode) &&
          Array.isArray(i.paths) &&
          i.paths.length > 0,
      )
      .map((i) => ({ number: i.number, paths: i.paths! }))
  }
  function updatedEditors(): { number: number; newHead: string; owner: string }[] {
    return db
      .prepare(
        `SELECT payload FROM inspections WHERE id IN (
          SELECT max(id) FROM inspections
          WHERE repo=? AND json_extract(payload,'$.outcome')='updated' AND json_extract(payload,'$.newHead') IS NOT NULL
          GROUP BY number, json_extract(payload,'$.newHead')
        )`,
      )
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)) as Inspection)
      .filter((item): item is Inspection & { newHead: string } => typeof item.newHead === 'string' && Boolean(item.newHead))
      .map((item) => ({ number: item.number, newHead: item.newHead, owner: item.owner }))
  }
  function claim(
    input: Request,
    live: Revision,
    claimOptions?: { liveEvidence?: PullEvidenceSnapshot; reverifyAfterMainRecovery?: boolean },
  ) {
    const mode: InspectionMode = input.mode ?? 'inspect'
    const writeMode = isWriteInspectionMode(mode)
    if (!matches(input, live))
      throw Error(writeMode ? 'PR changed. Refresh before editing.' : 'PR changed. Refresh before inspection.')
    const { number, head, base, owner, requestId } = input
    const normalizedPaths = writeMode ? normalizeEditPaths(input.paths) : undefined
    const headRef = writeMode ? input.headRef?.trim() : undefined
    const author = writeMode ? input.author?.trim() : undefined
    if (writeMode) {
      if (!headRef || !live.headRef || headRef !== live.headRef)
        throw Error('PR head branch changed. Refresh before editing.')
      if (!author || !live.author || author.toLowerCase() !== live.author.toLowerCase())
        throw Error('PR author mismatch. Refresh and verify PR ownership before editing.')
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      if (
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reports'").get() &&
        db.prepare("SELECT 1 FROM reports WHERE repo=? AND json_extract(payload,'$.number')=?").get(repo, number)
      )
        throw Error(
          writeMode
            ? 'Use the existing issue handoff flow for this PR.'
            : 'Use the verification slices for this handoff.',
        )
      if (
        writeMode &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='slices'").get() &&
        db
          .prepare(
            "SELECT 1 FROM slices WHERE repo=? AND json_extract(payload,'$.number')=? AND json_extract(payload,'$.outcome')='active'",
          )
          .get(repo, number)
      )
        throw Error('Active verification slice on this PR. Stop verification before editing.')
      const prior = latest.get(repo, number)
      if (prior) {
        const item: Inspection = JSON.parse(String(prior.payload))
        const priorMode: InspectionMode = item.mode ?? 'inspect'
        if (item.outcome === 'active') {
          if ((item.renewals ?? 0) > 0)
            throw Error('PR reservation was renewed. Use the latest fence or reconcile.')
          if (
            prior.request !== requestId ||
            item.owner !== owner ||
            priorMode !== mode ||
            !matches(item, live) ||
            (writeMode &&
              (item.headRef !== headRef ||
                item.author?.toLowerCase() !== author?.toLowerCase() ||
                !isDeepStrictEqual(item.paths, normalizedPaths))) ||
            item.expires <= Date.now()
          )
            throw Error(
              writeMode
                ? 'PR reservation active. Confirm the previous worker stopped.'
                : 'Inspection reserved. Confirm the previous worker stopped.',
            )
          db.exec('COMMIT')
          return { ...item, fence: String(prior.fence) }
        }
        if (mode === 'inspect' && item.outcome === 'inspected' && matches(item, live)) {
          const alreadySuppressed =
            claimOptions?.liveEvidence && item.evidenceSnapshot
              ? !claimOptions.reverifyAfterMainRecovery &&
                pullEvidenceMatches(item.evidenceSnapshot, claimOptions.liveEvidence)
              : item.expires > Date.now()
          if (alreadySuppressed) throw Error('This PR revision was already inspected.')
        }
      }
      if (mode === 'inspect') {
        const updatedRows = db
          .prepare(
            "SELECT payload FROM inspections WHERE repo=? AND number=? AND json_extract(payload,'$.outcome')='updated' AND json_extract(payload,'$.newHead')=?",
          )
          .all(repo, number, live.head)
          .map((row) => JSON.parse(String(row.payload)) as Inspection)
        if (updatedRows.some((u) => sameOwnerIdentity(u.owner, owner)))
          throw Error('Editor cannot self-inspect an updated PR revision. Assign an independent reviewer.')
      }
      if (db.prepare('SELECT 1 FROM inspections WHERE repo=? AND request=?').get(repo, requestId))
        throw Error(
          writeMode
            ? 'Spent PR edit request. Reconcile before retrying.'
            : 'Spent inspection request. Reconcile before retrying.',
        )
      if (writeMode && normalizedPaths) {
        // Mutual exclusion across other active PR edits / rebase replacements.
        const otherActiveEdits = list().filter(
          (i) =>
            i.number !== number &&
            i.outcome === 'active' &&
            isWriteInspectionMode(i.mode) &&
            Array.isArray(i.paths),
        )
        const editConflict = otherActiveEdits.find((i) => pathsOverlap(normalizedPaths, i.paths!))
        if (editConflict)
          throw Error('PR edit scope overlaps active PR #' + editConflict.number + ' edit reservation.')
        // Mutual exclusion across active issue reservations and queued/batched direct candidates.
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reservations'").get()) {
          const activeRes = db
            .prepare('SELECT payload FROM reservations WHERE repo=? AND released=0')
            .all(repo)
            .map((r) => JSON.parse(String(r.payload)) as { number?: number; scope?: { paths?: string[] } })
          const resConflict = activeRes.find((r) => r.scope?.paths?.length && pathsOverlap(normalizedPaths, r.scope.paths))
          if (resConflict)
            throw Error('PR edit scope overlaps active issue #' + resConflict.number + ' reservation.')
        }
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidates'").get()) {
          const activeCands = db
            .prepare(
              "SELECT payload FROM candidates WHERE repo=? AND json_extract(payload,'$.state') NOT IN ('withdrawn','complete')",
            )
            .all(repo)
            .map((r) => JSON.parse(String(r.payload)) as { claim?: { number?: number; scope?: { paths?: string[] } } })
          const candConflict = activeCands.find(
            (c) => c.claim?.scope?.paths?.length && pathsOverlap(normalizedPaths, c.claim.scope.paths),
          )
          if (candConflict)
            throw Error('PR edit scope overlaps active candidate #' + candConflict.claim?.number + '.')
        }
      }
      const item: Inspection = {
        number,
        head,
        base,
        ...(live.target ? { target: live.target } : {}),
        ...(writeMode ? { mode, headRef, author: live.author ?? author, paths: normalizedPaths } : {}),
        owner,
        expires: Date.now() + 900000,
        outcome: 'active',
      }
      const fence = randomUUID()
      db.prepare('INSERT INTO inspections (repo,number,request,fence,payload) VALUES (?,?,?,?,?)').run(
        repo,
        number,
        requestId,
        fence,
        JSON.stringify(item),
      )
      db.exec('COMMIT')
      return { ...item, fence }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function finish(input: Finish, live?: Revision): Inspection {
    const { number, fence, outcome } = input
    const row = latest.get(repo, number)
    if (input.stopped !== true || !row) throw Error('Confirm worker stop and current reservation.')
    const item: Inspection = JSON.parse(String(row.payload))
    const mode: InspectionMode = item.mode ?? 'inspect'
    const lostResponse =
      !fence && outcome === 'released' && input.requestId === row.request && input.owner === item.owner
    if (row.fence !== fence && !lostResponse) throw Error('Confirm worker stop and current reservation.')
    if (mode === 'inspect' && outcome === 'updated')
      throw Error('Read-only PR inspection cannot record an update.')
    if (isWriteInspectionMode(mode) && outcome === 'inspected')
      throw Error('PR edit reservation cannot record an inspection verdict.')
    const evidence = outcome === 'released' ? undefined : input.evidence?.trim()
    let cleanInherited: InheritedFailureAttestation | undefined
    if (input.inheritedFailure !== undefined) {
      if (outcome !== 'blocked' && outcome !== 'inspected')
        throw Error('inheritedFailure attestation is only valid for blocked or inspected PR outcomes.')
      cleanInherited = inheritedFailureSchema.parse(input.inheritedFailure)
      if (
        cleanInherited.failingMainSha.toLowerCase() !== item.base.toLowerCase() ||
        (live?.base && cleanInherited.failingMainSha.toLowerCase() !== live.base.toLowerCase())
      )
        throw Error('inheritedFailure.failingMainSha must match the live target branch SHA.')
    }
    if (outcome === 'updated') {
      const newHead = input.newHead?.trim()
      if (
        !evidence ||
        !newHead ||
        !fullShaRe.test(newHead) ||
        newHead === item.head ||
        !live ||
        live.number !== item.number ||
        live.head !== newHead ||
        (item.target && live.target && live.target !== item.target) ||
        (item.headRef && live.headRef && live.headRef !== item.headRef)
      )
        throw Error('Fresh fast-forward PR head and evidence required.')
      if (item.outcome === 'updated' && item.newHead === newHead && item.evidence === evidence) return item
      if (item.outcome !== 'active' || item.expires <= Date.now())
        throw Error('Stale PR edit reservation. Reconcile before retrying.')
      const result: Inspection = {
        ...item,
        outcome: 'updated',
        newHead,
        ...(live.base ? { updatedBase: live.base } : {}),
        evidence,
      }
      const changed = db
        .prepare('UPDATE inspections SET payload=? WHERE id=? AND payload=?')
        .run(JSON.stringify(result), row.id, row.payload)
      if (!changed.changes) throw Error('PR edit changed. Retry with the same result.')
      return result
    }
    if (outcome !== 'released' && (!evidence || !matches(item, live)))
      throw Error('Fresh PR revision and evidence required.')
    if (
      item.outcome === outcome &&
      item.evidence === evidence &&
      isDeepStrictEqual(item.inheritedFailure, cleanInherited)
    )
      return item
    if (item.outcome !== 'active' || (outcome !== 'released' && item.expires <= Date.now()))
      throw Error('Stale inspection. Reconcile before retrying.')
    const result = {
      ...item,
      outcome,
      ...(evidence ? { evidence } : {}),
      ...(cleanInherited ? { inheritedFailure: cleanInherited } : {}),
      ...(input.evidenceSnapshot && (outcome === 'blocked' || outcome === 'inspected')
        ? { evidenceSnapshot: input.evidenceSnapshot }
        : {}),
    }
    const changed = db
      .prepare('UPDATE inspections SET payload=? WHERE id=? AND payload=?')
      .run(JSON.stringify(result), row.id, row.payload)
    if (!changed.changes) throw Error('Inspection changed. Retry with the same result.')
    return result
  }
  function renew(input: Renew, live: Revision) {
    const cleanProgressInput = progressReportSchema.parse(input.progress)
    const now = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      const prior = latest.get(repo, input.number)
      if (!prior) throw Error('Confirm current active PR reservation.')
      const item: Inspection = JSON.parse(String(prior.payload))
      const mode: InspectionMode = item.mode ?? 'inspect'
      const writeMode = isWriteInspectionMode(mode)
      if (item.outcome !== 'active' || item.expires <= now)
        throw Error('Stale PR reservation. Reconcile before renewing.')
      if (String(prior.fence) !== input.fence)
        throw Error('Stale PR reservation fence. Reconcile before renewing.')
      if (item.owner !== input.owner)
        throw Error('Owner does not hold this PR reservation.')
      if (
        !matches(item, { number: input.number, head: input.head, base: input.base }) ||
        !matches(item, live)
      )
        throw Error('PR changed. Refresh before renewing.')
      if (
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reports'").get() &&
        db.prepare("SELECT 1 FROM reports WHERE repo=? AND json_extract(payload,'$.number')=?").get(repo, input.number)
      )
        throw Error(
          writeMode
            ? 'Use the existing issue handoff flow for this PR.'
            : 'Use the verification slices for this handoff.',
        )
      if (!writeMode && input.paths?.length)
        throw Error('Read-only PR inspection renewal does not accept edit paths.')
      if (writeMode) {
        const normalizedPaths = normalizeEditPaths(input.paths)
        if (!isDeepStrictEqual(item.paths, normalizedPaths))
          throw Error('PR edit paths mismatch. Refresh before renewing.')
        if (!live.headRef || !item.headRef || live.headRef !== item.headRef)
          throw Error('PR head branch changed. Refresh before renewing.')
        if (!live.author || !item.author || live.author.toLowerCase() !== item.author.toLowerCase())
          throw Error('PR author mismatch. Refresh and verify PR ownership before renewing.')
        if (
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='slices'").get() &&
          db
            .prepare(
              "SELECT 1 FROM slices WHERE repo=? AND json_extract(payload,'$.number')=? AND json_extract(payload,'$.outcome')='active'",
            )
            .get(repo, input.number)
        )
          throw Error('Active verification slice on this PR. Stop verification before editing.')
      }
      const prevRenewals = item.renewals ?? 0
      if (prevRenewals >= MAX_PULL_RENEWALS)
        throw Error('PR reservation renewal limit reached. Finish or release and reconcile.')
      const nextRenewals = prevRenewals + 1
      const nextFence = randomUUID()
      const updated: Inspection = {
        ...item,
        expires: now + 900000,
        renewals: nextRenewals,
        progress: mergeLeaseProgress(item.progress, cleanProgressInput, now),
      }
      const changed = db
        .prepare('UPDATE inspections SET fence=?, payload=? WHERE id=? AND fence=? AND payload=?')
        .run(nextFence, JSON.stringify(updated), prior.id, prior.fence, prior.payload)
      if (!changed.changes) throw Error('PR reservation changed. Reconcile before retrying.')
      db.exec('COMMIT')
      return {
        ...updated,
        fence: nextFence,
        renewals: nextRenewals,
        maxRenewals: MAX_PULL_RENEWALS,
        remainingRenewals: MAX_PULL_RENEWALS - nextRenewals,
        liveness: classifyLeaseLiveness(updated, now),
      }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return { list, peek, activeEdits, updatedEditors, claim, renew, finish }
}
