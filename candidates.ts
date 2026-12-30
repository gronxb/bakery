import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { reservations, type Claim } from './queue.ts'
import { capacityFull, team } from './team.ts'
import {
  ensureTelemetryTable,
  recordEvent,
  recordHold as recordTelemetryHold,
  summarizeTelemetry,
  wakeCoordinator,
} from './telemetry.ts'

export class CandidateInvalidError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CandidateInvalidError'
  }
}

export class MergeConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MergeConflictError'
  }
}

// Slot enrollment rotates the UUID. Auth and receipt ownership still require the full ID.
export function slotLabel(agent: string) {
  return agent.split('@', 1)[0]
}

function authoredBy(batch: Batch, agent: string) {
  return batch.authors.some((author) => slotLabel(author) === slotLabel(agent))
}

export const gates = ['review', 'linux', 'macos', 'windows'] as const
export type Gate = (typeof gates)[number]

export type Candidate = {
  id: string
  requestId?: string
  claim: Claim
  source: string
  base: string
  head: string
  core: boolean
  repair?: boolean
  repairBase?: string
  state: 'queued' | 'batched' | 'blocked' | 'landed' | 'withdrawn' | 'complete'
  blockReason?: string
  batchId?: string
  passedAloneOn?: string
  acceptance?: { agent: string; count: number; evidence: string; issue: string; head: string; landed: string }
  landedSha?: string
  submittedAt: number
  landedAt?: number
}

export type Batch = {
  id: string
  candidateIds: string[]
  authors: string[]
  issues: number[]
  paths: string[]
  core: boolean
  repair?: boolean
  repairBase?: string
  parent: string
  head: string
  commits: Record<string, string>
  bisectOf?: string
  state: 'checking' | 'publishing' | 'landed' | 'bisected' | 'superseded'
  blockReason?: string
  createdAt: number
  landedAt?: number
}

export type BisectGroup = {
  id: string
  parentBatchId: string
  candidateIds: string[]
}

export type Receipt = {
  id: string
  head: string
  gate: Gate
  agent: string
  request: string
  fence: string
  expires: number
  outcome: 'active' | 'pass' | 'blocked' | 'released'
  count?: number
  evidence?: string
}

export type ReworkRecord = {
  number: number
  attempts: number
  lastHead: string
  lastCategory: string
  updatedAt: number
}

// Strict enum categorization so raw worker evidence (which could include local paths or logs)
// is never echoed into rework state, telemetry, or builder hints.
export function categorizeBlockReason(reason?: string): string {
  const raw = (reason ?? '').trim()
  if (!raw) return 'blocked'
  if (raw.startsWith('interaction_conflict:')) {
    const inner = raw.slice('interaction_conflict:'.length).trim()
    const gate = inner.split(':', 1)[0].trim()
    return (gates as readonly string[]).includes(gate) ? `interaction_conflict:${gate}` : 'interaction_conflict'
  }
  const prefix = raw.split(':', 1)[0].trim()
  if ((gates as readonly string[]).includes(prefix)) return `gate_blocked:${prefix}`
  const lower = raw.toLowerCase()
  if (
    lower.includes('merge_conflict') ||
    lower.includes('out-of-scope') ||
    lower.includes('not an ancestor')
  )
    return 'merge_conflict'
  if (lower.includes('changed') || lower.includes('invalid') || lower.includes('revision') || lower.includes('scope'))
    return 'candidate_invalid'
  return 'blocked'
}

export function candidates(db: DatabaseSync, repository: string) {
  const repo = repository.toLowerCase()
  const jobs = reservations(db, repo)
  team(db, repo)
  db.exec(`CREATE TABLE IF NOT EXISTS candidate_batches(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id));
    CREATE TABLE IF NOT EXISTS candidate_bisects(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id));
    CREATE TABLE IF NOT EXISTS candidate_rework(repo TEXT NOT NULL, number INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(repo,number));`)
  ensureTelemetryTable(db)

  let pendingWake = false
  function atomic<T>(run: () => T) {
    pendingWake = false
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      db.exec('COMMIT')
      if (pendingWake) {
        pendingWake = false
        wakeCoordinator()
      }
      return result
    } catch (error) {
      pendingWake = false
      db.exec('ROLLBACK')
      throw error
    }
  }

  const list = (): Candidate[] =>
    db
      .prepare('SELECT payload FROM candidates WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const batches = (): Batch[] =>
    db
      .prepare('SELECT payload FROM candidate_batches WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const bisects = (): BisectGroup[] =>
    db
      .prepare('SELECT payload FROM candidate_bisects WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const receipts = (): Receipt[] =>
    db
      .prepare('SELECT payload FROM candidate_checks WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const reworkList = (): ReworkRecord[] =>
    db
      .prepare('SELECT payload FROM candidate_rework WHERE repo=? ORDER BY number ASC')
      .all(repo)
      .map((row) => JSON.parse(String(row.payload)))

  const reworkInfo = (number: number): ReworkRecord | null => {
    const row = db
      .prepare('SELECT payload FROM candidate_rework WHERE repo=? AND number=?')
      .get(repo, number) as { payload: string } | undefined
    return row ? (JSON.parse(String(row.payload)) as ReworkRecord) : null
  }

  function saveRework(record: ReworkRecord) {
    db.prepare(
      'INSERT INTO candidate_rework(repo,number,payload) VALUES(?,?,?) ON CONFLICT(repo,number) DO UPDATE SET payload=excluded.payload',
    ).run(repo, record.number, JSON.stringify(record))
  }

  function clearRework(numbers: readonly number[]) {
    for (const number of numbers) {
      db.prepare('DELETE FROM candidate_rework WHERE repo=? AND number=?').run(repo, number)
    }
  }

  function saveCandidate(c: Candidate) {
    db.prepare('UPDATE candidates SET payload=? WHERE repo=? AND id=?').run(JSON.stringify(c), repo, c.id)
  }

  function recordAcceptance(id: string, proof: NonNullable<Candidate['acceptance']>, revalidate = false) {
    return atomic(() => {
      const current = list().find((c) => c.id === id)
      if (!current || current.state !== 'complete' || current.landedSha !== proof.landed)
        throw Error('Direct landing changed.')
      if (current.acceptance && (!revalidate || current.acceptance.issue === proof.issue)) {
        if (JSON.stringify(current.acceptance) !== JSON.stringify(proof)) throw Error('Acceptance changed.')
        return
      }
      saveCandidate({ ...current, acceptance: proof })
    })
  }

  function saveBatch(b: Batch) {
    db.prepare('UPDATE candidate_batches SET payload=? WHERE repo=? AND id=?').run(JSON.stringify(b), repo, b.id)
  }

  function missingFor(b: Batch, records: Receipt[]) {
    return gates.filter(
      (gate) =>
        !records.some(
          (r) =>
            r.id === b.id &&
            r.head === b.head &&
            r.gate === gate &&
            r.outcome === 'pass' &&
            !authoredBy(b, r.agent) &&
            (r.count ?? 0) > 0,
        ),
    )
  }

  function downstreamIds(rootHead: string, allBatches: Batch[]) {
    const affected = new Set<string>()
    const frontier = [rootHead]
    while (frontier.length) {
      const parent = frontier.shift()!
      for (const b of allBatches) {
        if (b.state !== 'checking' || affected.has(b.id) || b.parent !== parent) continue
        affected.add(b.id)
        frontier.push(b.head)
      }
    }
    return affected
  }

  function supersedeLocked(batchIds: Set<string>, excludeCandidate?: string, reason = 'superseded') {
    if (!batchIds.size) return [] as string[]
    const allCandidates = new Map(list().map((c) => [c.id, c]))
    const allReceipts = receipts()
    const pruned: string[] = []
    for (const b of batches()) {
      if (!batchIds.has(b.id) || b.state !== 'checking') continue
      const wastedChecks = allReceipts.filter(
        (r) => r.id === b.id && r.head === b.head && (r.outcome === 'pass' || r.outcome === 'active'),
      ).length
      saveBatch({ ...b, state: 'superseded' })
      recordEvent(db, repo, 'batch_superseded', {
        batchId: b.id,
        issues: b.issues,
        head: b.head,
        reason,
        wastedChecks,
      })
      pendingWake = true
      pruned.push(b.head)
      for (const cid of b.candidateIds) {
        if (cid === excludeCandidate) continue
        const c = allCandidates.get(cid)
        if (c && c.state === 'batched') saveCandidate({ ...c, state: 'queued', batchId: undefined })
      }
    }
    return pruned
  }

  function status() {
    const records = receipts()
    const allBatches = batches()
    const batchById = new Map(allBatches.map((b) => [b.id, b]))
    const activeBatches = allBatches.filter((b) => b.state === 'checking' || b.state === 'publishing')
    const landedBatches = allBatches
      .filter((b) => b.state === 'landed')
      .sort((a, b) => (a.landedAt ?? 0) - (b.landedAt ?? 0))
    const lastLandedHead = landedBatches.length ? landedBatches[landedBatches.length - 1].head : undefined
    const activeCandidates = list().filter((c) => c.state !== 'withdrawn' && c.state !== 'complete')
    const staleChecks = records
      .filter((r) => {
        if (r.outcome !== 'active') return false
        const b = batchById.get(r.id)
        return !b || (b.state !== 'checking' && b.state !== 'publishing') || b.head !== r.head
      })
      .map(({ fence, request, ...r }) => ({
        ...r,
        issues: batchById.get(r.id)?.issues ?? [],
        reconcile: true as const,
      }))
    return {
      batches: activeBatches.map((b) => ({
        id: b.id,
        candidateIds: b.candidateIds,
        authors: [...new Set(b.authors.map((a) => a.split('@')[0]))],
        issues: b.issues,
        core: b.core,
        ...(b.repair ? { repair: true as const, repairBase: b.repairBase } : {}),
        parent: b.parent,
        head: b.head,
        ref: 'refs/heads/bakery/check/' + b.head,
        state: b.state,
        ...(b.blockReason ? { blockReason: b.blockReason } : {}),
        ...(b.bisectOf ? { bisectOf: b.bisectOf } : {}),
        missing: missingFor(b, records),
        checks: records
          .filter((r) => r.id === b.id && r.head === b.head && r.outcome !== 'released')
          .map(({ fence, request, ...r }) => ({ ...r, reconcile: r.outcome === 'active' && r.expires <= Date.now() })),
      })),
      staleChecks,
      ...(lastLandedHead ? { lastLandedHead } : {}),
      ...(reworkList().length ? { rework: reworkList() } : {}),
      candidates: activeCandidates.map((c) => ({
        id: c.id,
        number: c.claim.number,
        source: c.source,
        base: c.base,
        core: c.core,
        ...(c.repair ? { repair: true as const, repairBase: c.repairBase } : {}),
        state: c.state,
        ...(c.batchId ? { batchId: c.batchId } : {}),
        ...(c.blockReason ? { blockReason: c.blockReason } : {}),
        ...(c.landedSha ? { landedSha: c.landedSha } : {}),
      })),
      pendingBisects: bisects().length,
    }
  }

  function metrics(slotCaps?: readonly (readonly string[])[]) {
    const allCandidates = list()
    const allBatches = batches()
    const records = receipts()
    const landedBatches = allBatches.filter((b) => b.state === 'landed')
    const activeBatches = allBatches.filter((b) => b.state === 'checking' && !b.blockReason)
    const landedCandidates = allCandidates.filter((c) => c.state === 'landed' || c.state === 'complete')
    const avgBatchSize = landedBatches.length
      ? Number((landedBatches.reduce((sum, b) => sum + b.candidateIds.length, 0) / landedBatches.length).toFixed(2))
      : 0
    const gateStats = Object.fromEntries(
      gates.map((g) => {
        const waiting = activeBatches.filter(
          (b) =>
            missingFor(b, records).includes(g) &&
            !records.some((r) => r.id === b.id && r.head === b.head && r.gate === g && r.outcome === 'active'),
        ).length
        const active = activeBatches.filter((b) =>
          records.some((r) => r.id === b.id && r.head === b.head && r.gate === g && r.outcome === 'active'),
        ).length
        const slots = slotCaps ? slotCaps.filter((caps) => caps.includes(g)).length : undefined
        return [g, { waiting, active, ...(slots !== undefined ? { slots } : {}) }]
      }),
    ) as Record<Gate, { waiting: number; active: number; slots?: number }>

    const sortedGates = [...gates].sort((a, b) => gateStats[b].waiting - gateStats[a].waiting)
    const topGate = sortedGates[0]
    const queuedCount = allCandidates.filter((c) => c.state === 'queued').length
    const blockedCount = allCandidates.filter((c) => c.state === 'blocked').length
    const bottleneck =
      gateStats[topGate].waiting > 0
        ? `${topGate} verification (${gateStats[topGate].waiting} batch(es) waiting)`
        : queuedCount > 0
          ? `integration staging (${queuedCount} candidate(s) queued)`
          : 'builders (merge queue has spare capacity)'

    return {
      landedCandidates: landedCandidates.length,
      landedBatches: landedBatches.length,
      avgBatchSize,
      bisectedBatches: allBatches.filter((b) => b.state === 'bisected').length,
      supersededBatches: allBatches.filter((b) => b.state === 'superseded').length,
      activeBatches: activeBatches.length,
      queuedCandidates: queuedCount,
      blockedCandidates: blockedCount,
      pendingBisects: bisects().length,
      gates: gateStats,
      bottleneck,
    }
  }

  function hasActiveRepair(repairBase?: string) {
    return list().some(
      (c) =>
        Boolean(c.repair) &&
        (c.state === 'queued' || c.state === 'batched') &&
        (!repairBase || c.repairBase === repairBase),
    )
  }

  function submit(
    claim: Claim,
    source: string,
    base: string,
    options?: { core?: boolean; repair?: boolean; repairBase?: string },
  ) {
    return atomic(() => {
      const prior = list().find((c) => c.claim.fence === claim.fence)
      if (prior) {
        if (prior.source !== source || prior.claim.owner !== claim.owner) throw Error('Submission changed.')
        return prior.id
      }
      const current = jobs.list().find((j) => j.fence === claim.fence)
      if (!current || current.expires <= Date.now() || JSON.stringify(current) !== JSON.stringify(claim))
        throw Error('Reservation changed.')
      const repair = Boolean(options?.repair)
      const repairBase = repair ? options?.repairBase : undefined
      if (repair) {
        if (!repairBase || repairBase !== base)
          throw Error('Repair candidate must be based on the exact failing target SHA.')
        if (
          list().some(
            (c) =>
              Boolean(c.repair) &&
              c.repairBase === repairBase &&
              (c.state === 'queued' || c.state === 'batched'),
          )
        )
          throw Error('A repair candidate is already active for this main SHA.')
      }
      const resRow = db
        .prepare("SELECT request FROM reservations WHERE repo=? AND number=? AND released=0 AND json_extract(payload,'$.fence')=?")
        .get(repo, claim.number, claim.fence) as { request?: string } | undefined
      const requestId = typeof resRow?.request === 'string' ? resRow.request : undefined
      const c: Candidate = {
        id: randomUUID(),
        ...(requestId ? { requestId } : {}),
        claim,
        source,
        base,
        head: source,
        core: Boolean(repair || options?.core || claim.scope.devices.length > 0),
        ...(repair ? { repair: true, repairBase } : {}),
        state: 'queued',
        submittedAt: Date.now(),
      }
      jobs.finish(claim.number, claim.fence, true)
      db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(repo, c.id, JSON.stringify(c))
      recordEvent(
        db,
        repo,
        'candidate_submitted',
        { candidateId: c.id, issue: claim.number, base, head: source, core: c.core, repair },
        c.submittedAt,
      )
      pendingWake = true
      return c.id
    })
  }

  function stageBatch(input: {
    candidateIds: string[]
    parent: string
    head: string
    commits: Record<string, string>
    core: boolean
    repair?: boolean
    repairBase?: string
    bisectOf?: string
    bisectGroupId?: string
  }) {
    return atomic(() => {
      if (!input.candidateIds.length) throw Error('Empty batch.')
      if (input.repair && input.candidateIds.length !== 1)
        throw Error('Repair batches must contain exactly one candidate.')
      const all = new Map(list().map((c) => [c.id, c]))
      const items = input.candidateIds.map((id) => {
        const c = all.get(id)
        if (!c || c.state !== 'queued') throw Error('Candidate changed before staging.')
        return c
      })
      const batch: Batch = {
        id: randomUUID(),
        candidateIds: [...input.candidateIds],
        authors: [...new Set(items.map((c) => c.claim.owner))],
        issues: items.map((c) => c.claim.number),
        paths: [...new Set(items.flatMap((c) => c.claim.scope.paths))],
        core: Boolean(input.core || input.repair),
        ...(input.repair ? { repair: true, repairBase: input.repairBase } : {}),
        parent: input.parent,
        head: input.head,
        commits: { ...input.commits },
        ...(input.bisectOf ? { bisectOf: input.bisectOf } : {}),
        state: 'checking',
        createdAt: Date.now(),
      }
      db.prepare('INSERT INTO candidate_batches VALUES(?,?,?)').run(repo, batch.id, JSON.stringify(batch))
      for (const c of items) saveCandidate({ ...c, state: 'batched', batchId: batch.id })
      if (input.bisectGroupId)
        db.prepare('DELETE FROM candidate_bisects WHERE repo=? AND id=?').run(repo, input.bisectGroupId)
      const earliestSubmit = items.reduce((min, c) => Math.min(min, c.submittedAt), batch.createdAt)
      recordEvent(
        db,
        repo,
        'batch_staged',
        {
          batchId: batch.id,
          candidateIds: batch.candidateIds,
          issues: batch.issues,
          parent: batch.parent,
          head: batch.head,
          size: batch.candidateIds.length,
          core: batch.core,
          repair: Boolean(batch.repair),
          queueWaitMs: Math.max(0, batch.createdAt - earliestSubmit),
        },
        batch.createdAt,
      )
      pendingWake = true
      return batch
    })
  }

  function take(
    agent: string,
    request: string,
    allowed: readonly Gate[],
    batchFilter?: (b: Batch, unclaimed: Gate[]) => boolean,
    gateFilter?: (b: Batch, gate: Gate, unclaimed: Gate[]) => boolean,
  ) {
    return atomic(() => {
      const records = receipts()
      const activeBatches = batches().filter((b) => b.state === 'checking' && !b.blockReason)
      const old = records.find((r) => r.request === request)
      if (old) {
        if (
          old.agent !== agent ||
          old.outcome !== 'active' ||
          old.expires <= Date.now() ||
          !allowed.includes(old.gate) ||
          !activeBatches.some((b) => b.id === old.id && b.head === old.head && !authoredBy(b, agent))
        )
          throw Error('Reconcile the prior assignment.')
        return old
      }
      if (
        records.some((r) => r.agent === agent && r.outcome === 'active') ||
        jobs.list().some((j) => j.owner === agent)
      )
        throw Error('Finish active work first.')

      // Repair batches jump ahead of normal work so failing main heals immediately;
      // otherwise use finish-first ordering (fewest missing gates, then front of chain).
      const ranked = activeBatches
        .map((b, index) => {
          const missing = missingFor(b, records)
          const unclaimed = missing.filter(
            (g) => !records.some((r) => r.id === b.id && r.head === b.head && r.gate === g && r.outcome === 'active'),
          )
          return { b, index, missing, unclaimed }
        })
        .filter((x) => !authoredBy(x.b, agent) && x.unclaimed.length > 0 && (!batchFilter || batchFilter(x.b, x.unclaimed)))
        .sort(
          (a, b) =>
            Number(Boolean(b.b.repair)) - Number(Boolean(a.b.repair)) ||
            a.missing.length - b.missing.length ||
            a.index - b.index,
        )

      // Two-pass gate selection across all ranked batches:
      // Pass 1 prefers scarce OS-specific gates (linux/macos/windows) across every eligible batch
      // before Pass 2 ever falls back to review (preventing OS slots from burning on review when
      // a speculative batch still needs their OS gate).
      const pick = (preferOsOnly: boolean) => {
        for (const { b, unclaimed } of ranked) {
          const gate = unclaimed.find(
            (g) =>
              allowed.includes(g) &&
              (preferOsOnly ? g !== 'review' : true) &&
              (!gateFilter || gateFilter(b, g, unclaimed)),
          )
          if (gate) return { b, gate }
        }
        return null
      }
      const selected = pick(true) ?? pick(false)
      if (selected) {
        const { b, gate } = selected
        const claimedAt = Date.now()
        const item: Receipt = {
          id: b.id,
          head: b.head,
          agent,
          request,
          gate,
          fence: randomUUID(),
          expires: claimedAt + 900000,
          outcome: 'active',
        }
        db.prepare('INSERT INTO candidate_checks VALUES(?,?,?)').run(repo, request, JSON.stringify(item))
        recordEvent(
          db,
          repo,
          'gate_claimed',
          {
            batchId: b.id,
            head: b.head,
            gate,
            slotLabel: slotLabel(agent),
            waitMs: Math.max(0, claimedAt - b.createdAt),
          },
          claimedAt,
        )
        return item
      }
      return null
    })
  }

  function report(
    agent: string,
    fence: string,
    head: string,
    outcome: 'pass' | 'blocked' | 'released',
    count: number,
    evidence: string,
  ) {
    return atomic(() => {
      const records = receipts()
      const r = records.find((x) => x.fence === fence && x.agent === agent && x.head === head)
      if (!r) throw Error('Wrong worker or candidate.')
      if (r.outcome !== 'active') {
        if (r.outcome === 'released' && outcome === 'released') return 'released'
        if (r.outcome === outcome && r.count === count && r.evidence === evidence) return outcome
        throw Error('Report changed.')
      }
      const b = batches().find((x) => x.id === r.id)
      if (
        outcome !== 'released' &&
        (!b ||
          b.state !== 'checking' ||
          b.head !== head ||
          r.expires <= Date.now() ||
          !evidence.trim() ||
          !Number.isSafeInteger(count) ||
          count < 0 ||
          (outcome === 'pass' && !count))
      )
        throw Error('Stale or empty result. Stop and release.')
      const reportedAt = Date.now()
      const updated = { ...r, outcome, count, evidence }
      db.prepare('UPDATE candidate_checks SET payload=? WHERE repo=? AND request=?').run(
        JSON.stringify(updated),
        repo,
        r.request,
      )
      const claimedAt = r.expires - 900000
      recordEvent(
        db,
        repo,
        'gate_reported',
        {
          batchId: r.id,
          head: r.head,
          gate: r.gate,
          slotLabel: slotLabel(agent),
          verdict: outcome,
          count,
          durationMs: Math.max(0, reportedAt - claimedAt),
        },
        reportedAt,
      )
      pendingWake = true
      if (b && outcome === 'blocked' && !b.blockReason) {
        saveBatch({ ...b, blockReason: `${r.gate}: ${evidence}` })
      } else if (b && outcome === 'pass' && b.candidateIds.length === 1) {
        const nextRecords = records.map((x) => (x.request === r.request ? updated : x))
        if (!missingFor(b, nextRecords).length) {
          const c = list().find((x) => x.id === b.candidateIds[0])
          if (c) saveCandidate({ ...c, passedAloneOn: b.parent })
        }
      }
      return outcome
    })
  }

  function recover(agent: string, request: string) {
    const prior = receipts().find((r) => r.agent === agent && r.request === request)
    if (!prior || !['released', 'active'].includes(prior.outcome)) throw Error('Unknown or completed assignment.')
    if (prior.outcome === 'active') report(agent, prior.fence, prior.head, 'released', 0, 'Confirmed stopped')
    return { released: true }
  }

  function bisect(batchId: string) {
    return atomic(() => {
      const allBatches = batches()
      const b = allBatches.find((x) => x.id === batchId)
      if (!b || b.state !== 'checking' || !b.blockReason) throw Error('Batch is not awaiting bisection.')
      const downstream = downstreamIds(b.head, allBatches)
      const pruned = [b.head, ...supersedeLocked(downstream, undefined, 'upstream_failed')]
      saveBatch({ ...b, state: 'bisected' })

      const failedGate = b.blockReason.split(':', 1)[0].trim()
      const sanitizedGate = (gates as readonly string[]).includes(failedGate) ? failedGate : 'unknown'
      const allCandidates = new Map(list().map((c) => [c.id, c]))
      if (b.candidateIds.length === 1) {
        const c = allCandidates.get(b.candidateIds[0])!
        const interaction = Boolean(c.passedAloneOn && c.passedAloneOn !== b.parent)
        const reason = interaction ? `interaction_conflict: ${b.blockReason}` : b.blockReason
        saveCandidate({ ...c, state: 'blocked', blockReason: reason, batchId: undefined })
        recordEvent(db, repo, 'batch_bisected', {
          batchId: b.id,
          issues: b.issues,
          head: b.head,
          action: 'isolated',
          gate: sanitizedGate,
          interaction,
        })
        pendingWake = true
        return { action: 'isolated' as const, candidateId: c.id, issue: c.claim.number, reason, pruned }
      }

      const mid = Math.floor(b.candidateIds.length / 2)
      const left = b.candidateIds.slice(0, mid)
      const right = b.candidateIds.slice(mid)
      for (const cid of b.candidateIds) {
        const c = allCandidates.get(cid)
        if (c && c.state === 'batched') saveCandidate({ ...c, state: 'queued', batchId: undefined })
      }
      for (const groupIds of [left, right]) {
        const group: BisectGroup = { id: randomUUID(), parentBatchId: b.id, candidateIds: groupIds }
        db.prepare('INSERT INTO candidate_bisects VALUES(?,?,?)').run(repo, group.id, JSON.stringify(group))
      }
      recordEvent(db, repo, 'batch_bisected', {
        batchId: b.id,
        issues: b.issues,
        head: b.head,
        action: 'bisected',
        gate: sanitizedGate,
      })
      pendingWake = true
      return { action: 'bisected' as const, left, right, parentBatchId: b.id, pruned }
    })
  }

  function supersedeStale(tip: string, reason = 'external_main_advance') {
    return atomic(() => {
      const allBatches = batches()
      const checking = allBatches.filter((b) => b.state === 'checking')
      const valid = new Set<string>()
      const validHeads = new Set<string>([tip])
      let grew = true
      while (grew) {
        grew = false
        for (const b of checking) {
          if (valid.has(b.id) || !validHeads.has(b.parent)) continue
          valid.add(b.id)
          validHeads.add(b.head)
          grew = true
        }
      }
      const stale = new Set(checking.filter((b) => !valid.has(b.id)).map((b) => b.id))
      return supersedeLocked(stale, undefined, reason)
    })
  }

  function blockCandidate(id: string, reason: string) {
    return atomic(() => {
      const c = list().find((x) => x.id === id)
      if (!c || !['queued', 'batched'].includes(c.state)) return [] as string[]
      let pruned: string[] = []
      if (c.state === 'batched' && c.batchId) {
        const allBatches = batches()
        const b = allBatches.find((x) => x.id === c.batchId)
        if (b && b.state === 'checking') {
          const affected = new Set<string>([b.id, ...downstreamIds(b.head, allBatches)])
          pruned = supersedeLocked(affected, id, 'candidate_blocked')
        }
      }
      saveCandidate({ ...c, state: 'blocked', blockReason: reason, batchId: undefined })
      return pruned
    })
  }

  function withdrawLocked(id: string, owner?: string) {
    const c = list().find((x) => x.id === id && (owner === undefined || x.claim.owner === owner))
    if (!c || !['queued', 'batched', 'blocked', 'withdrawn'].includes(c.state))
      throw Error('Stop active checks and reconcile publication first.')
    if (c.state === 'withdrawn') return { id: c.id, number: c.claim.number, state: 'withdrawn' as const }
    if (c.state === 'batched' && c.batchId) {
      const allBatches = batches()
      const b = allBatches.find((x) => x.id === c.batchId)
      if (!b || b.state === 'publishing' || b.state === 'landed')
        throw Error('Stop active checks and reconcile publication first.')
      const affected = new Set<string>([b.id, ...downstreamIds(b.head, allBatches)])
      if (receipts().some((r) => affected.has(r.id) && r.outcome === 'active'))
        throw Error('Stop active checks and reconcile publication first.')
      supersedeLocked(affected, id)
    }
    // Remove candidate from any pending bisect groups so it isn't re-staged.
    for (const g of bisects()) {
      if (!g.candidateIds.includes(id)) continue
      const remaining = g.candidateIds.filter((cid) => cid !== id)
      if (remaining.length)
        db.prepare('UPDATE candidate_bisects SET payload=? WHERE repo=? AND id=?').run(
          JSON.stringify({ ...g, candidateIds: remaining }),
          repo,
          g.id,
        )
      else db.prepare('DELETE FROM candidate_bisects WHERE repo=? AND id=?').run(repo, g.id)
    }
    saveCandidate({ ...c, state: 'withdrawn', batchId: undefined })
    return { id: c.id, number: c.claim.number, state: 'withdrawn' as const }
  }

  function withdraw(id: string, owner: string) {
    return atomic(() => withdrawLocked(id, owner))
  }

  function operatorWithdraw(id: string) {
    return atomic(() => {
      const prior = list().find((c) => c.id === id)
      const res = withdrawLocked(id)
      // Explicit operator withdrawal of a blocked candidate resets auto-rework attempts for a fresh retry.
      if (prior && prior.state === 'blocked') clearRework([prior.claim.number])
      return res
    })
  }

  // Strictly read-only self-healing: auto-reap expired verification receipts in candidate_checks
  // (immediately after expiry on inactive/blocked/superseded batches, or after graceMs on checking batches).
  // NEVER touches writable build reservations.
  function reapStaleChecks(now = Date.now(), graceMs = 120_000) {
    return atomic(() => {
      const batchById = new Map(batches().map((b) => [b.id, b]))
      const reaped: {
        batchId: string
        head: string
        gate: Gate
        agent: string
        reason: 'inactive_batch_expired' | 'grace_elapsed'
      }[] = []
      for (const r of receipts()) {
        if (r.outcome !== 'active' || r.expires > now) continue
        const b = batchById.get(r.id)
        const inactiveBatch = !b || b.state !== 'checking' || b.head !== r.head || Boolean(b.blockReason)
        const graceElapsed = r.expires + graceMs <= now
        if (!inactiveBatch && !graceElapsed) continue
        const updated: Receipt = {
          ...r,
          outcome: 'released',
          count: 0,
          evidence: 'Auto-reaped expired read-only verification lease',
        }
        db.prepare('UPDATE candidate_checks SET payload=? WHERE repo=? AND request=?').run(
          JSON.stringify(updated),
          repo,
          r.request,
        )
        const reason = inactiveBatch ? 'inactive_batch_expired' : 'grace_elapsed'
        recordEvent(
          db,
          repo,
          'check_auto_reaped',
          { batchId: r.id, head: r.head, gate: r.gate, slotLabel: slotLabel(r.agent), reason },
          now,
        )
        pendingWake = true
        reaped.push({ batchId: r.id, head: r.head, gate: r.gate, agent: slotLabel(r.agent), reason })
      }
      return reaped
    })
  }

  // Bounded autonomous rework: withdraw blocked non-repair candidates up to maxAttempts once zero
  // active checks remain on their batches, so the issue immediately re-enters ready for a builder to fix.
  // Once attempts >= maxAttempts, leave blocked in Needs you for human attention (no infinite rework loop).
  function requeueBlocked(maxAttempts = 2, now = Date.now()) {
    if (maxAttempts <= 0) return [] as {
      candidateId: string
      number: number
      attempt: number
      maxAttempts: number
      category: string
    }[]
    return atomic(() => {
      const allCandidates = list()
      const allBatches = batches()
      const allReceipts = receipts()
      const activeReservations = jobs.list().filter((j) => !j.candidate)
      const activeIssues = new Set<number>([
        ...activeReservations.map((j) => j.number),
        ...allCandidates
          .filter((c) => c.state === 'queued' || c.state === 'batched' || c.state === 'landed')
          .map((c) => c.claim.number),
      ])
      const requeued: {
        candidateId: string
        number: number
        attempt: number
        maxAttempts: number
        category: string
      }[] = []
      for (const c of allCandidates) {
        if (c.state !== 'blocked' || c.repair) continue
        if (c.blockReason === 'main_already_passed' || c.blockReason === 'repair_base_moved') continue
        if (activeIssues.has(c.claim.number)) continue
        const candidateBatchIds = new Set(
          allBatches.filter((b) => b.candidateIds.includes(c.id)).map((b) => b.id),
        )
        if (allReceipts.some((r) => r.outcome === 'active' && candidateBatchIds.has(r.id))) continue
        const prior = reworkInfo(c.claim.number)
        const priorAttempts = prior?.attempts ?? 0
        if (priorAttempts >= maxAttempts) continue
        const attempt = priorAttempts + 1
        const category = categorizeBlockReason(c.blockReason)
        for (const g of bisects()) {
          if (!g.candidateIds.includes(c.id)) continue
          const remaining = g.candidateIds.filter((cid) => cid !== c.id)
          if (remaining.length)
            db.prepare('UPDATE candidate_bisects SET payload=? WHERE repo=? AND id=?').run(
              JSON.stringify({ ...g, candidateIds: remaining }),
              repo,
              g.id,
            )
          else db.prepare('DELETE FROM candidate_bisects WHERE repo=? AND id=?').run(repo, g.id)
        }
        saveCandidate({ ...c, state: 'withdrawn', batchId: undefined })
        saveRework({
          number: c.claim.number,
          attempts: attempt,
          lastHead: c.source,
          lastCategory: category,
          updatedAt: now,
        })
        activeIssues.add(c.claim.number)
        recordEvent(
          db,
          repo,
          'candidate_auto_requeued',
          { candidateId: c.id, issue: c.claim.number, attempt, maxAttempts, category },
          now,
        )
        pendingWake = true
        requeued.push({ candidateId: c.id, number: c.claim.number, attempt, maxAttempts, category })
      }
      return requeued
    })
  }

  function beginBatch(id: string, tip: string) {
    return atomic(() => {
      const all = batches()
      const b = all.find((x) => x.id === id)
      if (
        !b ||
        b.state !== 'checking' ||
        b.blockReason ||
        b.parent !== tip ||
        missingFor(b, receipts()).length ||
        all.some((other) => other.state === 'publishing')
      )
        throw Error('Not ready to publish.')
      saveBatch({ ...b, state: 'publishing' })
    })
  }

  function landBatch(id: string, tip: string) {
    return atomic(() => {
      const b = batches().find((x) => x.id === id)
      if (!b || b.head !== tip || !['publishing', 'landed'].includes(b.state))
        throw Error('Reconcile the remote tip.')
      const wasLanded = b.state === 'landed'
      const landedAt = b.landedAt ?? Date.now()
      saveBatch({ ...b, state: 'landed', landedAt })
      const allCandidates = new Map(list().map((c) => [c.id, c]))
      let earliestSubmit = b.createdAt
      for (const cid of b.candidateIds) {
        const c = allCandidates.get(cid)
        if (!c) continue
        earliestSubmit = Math.min(earliestSubmit, c.submittedAt)
        saveCandidate({
          ...c,
          state: 'landed',
          batchId: undefined,
          landedSha: b.commits[cid] ?? tip,
          landedAt,
        })
      }
      if (!wasLanded) {
        clearRework(b.issues)
        recordEvent(
          db,
          repo,
          'batch_landed',
          {
            batchId: b.id,
            issues: b.issues,
            head: b.head,
            size: b.candidateIds.length,
            repair: Boolean(b.repair),
            stageToLandMs: Math.max(0, landedAt - b.createdAt),
            totalMs: Math.max(0, landedAt - earliestSubmit),
          },
          landedAt,
        )
        pendingWake = true
      }
      return b
    })
  }

  function pendingCount() {
    return list().filter((c) => c.state === 'queued' || c.state === 'batched').length
  }

  function supersedeDownstream(rootHead: string, reason = 'upstream_failed') {
    return atomic(() => supersedeLocked(downstreamIds(rootHead, batches()), undefined, reason))
  }

  function abortPublishing(id: string, reason = 'publishing_aborted') {
    return atomic(() => {
      const allBatches = batches()
      const b = allBatches.find((x) => x.id === id)
      if (!b || b.state !== 'publishing') throw Error('Batch is not publishing.')
      const downstream = downstreamIds(b.head, allBatches)
      const pruned = [b.head, ...supersedeLocked(downstream, undefined, reason)]
      const wastedChecks = receipts().filter(
        (r) => r.id === b.id && r.head === b.head && (r.outcome === 'pass' || r.outcome === 'active'),
      ).length
      saveBatch({ ...b, state: 'superseded' })
      recordEvent(db, repo, 'batch_superseded', {
        batchId: b.id,
        issues: b.issues,
        head: b.head,
        reason,
        wastedChecks,
      })
      pendingWake = true
      const allCandidates = new Map(list().map((c) => [c.id, c]))
      for (const cid of b.candidateIds) {
        const c = allCandidates.get(cid)
        if (c && c.state === 'batched') saveCandidate({ ...c, state: 'queued', batchId: undefined })
      }
      return pruned
    })
  }

  function recordHold(payload: { batchId?: string; head?: string; reason: string; state?: string }) {
    recordTelemetryHold(db, repo, payload)
  }

  function telemetry(options?: { sinceHours?: number; limit?: number; now?: number }) {
    return summarizeTelemetry(db, repo, options)
  }

  function inspectRequest(agent: string, request: string) {
    const records = receipts()
    const hasOtherActive =
      records.some((r) => r.agent === agent && r.outcome === 'active' && r.request !== request) ||
      jobs.list().some((j) => j.owner === agent && !j.candidate)
    const check = records.find((r) => r.request === request)
    if (check) {
      if (check.agent !== agent) {
        return { status: 'slot_mismatch' as const, repo, requestId: request, hasOtherActive }
      }
      const b = batches().find((x) => x.id === check.id)
      if (check.outcome !== 'active') {
        return {
          status: 'completed' as const,
          kind: 'verify' as const,
          repo,
          requestId: request,
          gate: check.gate,
          head: check.head,
          parent: b?.parent ?? null,
          issues: b?.issues ?? [],
          outcome: check.outcome,
          count: check.count ?? 0,
          batchState: b?.state ?? 'unknown',
          hasOtherActive,
        }
      }
      if (!b || b.state !== 'checking' || b.head !== check.head || Boolean(b.blockReason)) {
        return {
          status: 'superseded' as const,
          kind: 'verify' as const,
          repo,
          requestId: request,
          gate: check.gate,
          head: check.head,
          currentHead: b?.head ?? null,
          batchState: b?.state ?? 'missing',
          expires: check.expires,
          hasOtherActive,
        }
      }
      if (check.expires <= Date.now()) {
        return {
          status: 'expired' as const,
          kind: 'verify' as const,
          repo,
          requestId: request,
          gate: check.gate,
          head: check.head,
          batchState: b.state,
          expires: check.expires,
          hasOtherActive,
        }
      }
      return {
        status: 'active' as const,
        kind: 'verify' as const,
        repo,
        requestId: request,
        gate: check.gate,
        head: check.head,
        parent: b.parent,
        issues: b.issues,
        batchState: b.state,
        expires: check.expires,
        hasOtherActive,
      }
    }
    const resRow = db
      .prepare('SELECT payload, released FROM reservations WHERE repo=? AND request=?')
      .get(repo, request)
    if (resRow) {
      const claim = JSON.parse(String(resRow.payload)) as Claim
      if (claim.owner !== agent) {
        return { status: 'slot_mismatch' as const, repo, requestId: request, hasOtherActive }
      }
      const hasOther =
        records.some((r) => r.agent === agent && r.outcome === 'active') ||
        jobs.list().some((j) => j.owner === agent && !j.candidate && j.fence !== claim.fence)
      const submitted = list().find(
        (c) => c.claim.owner === agent && (c.requestId === request || c.claim.fence === claim.fence),
      )
      if (Number(resRow.released)) {
        return {
          status: 'completed' as const,
          kind: 'issue' as const,
          repo,
          requestId: request,
          number: claim.number,
          revision: claim.revision,
          outcome: submitted ? ('submitted' as const) : ('released' as const),
          ...(submitted ? { candidateId: submitted.id, candidateState: submitted.state, head: submitted.source } : {}),
          hasOtherActive: hasOther,
        }
      }
      if (claim.expires <= Date.now()) {
        return {
          status: 'expired' as const,
          kind: 'issue' as const,
          repo,
          requestId: request,
          number: claim.number,
          revision: claim.revision,
          expires: claim.expires,
          hasOtherActive: hasOther,
        }
      }
      return {
        status: 'active' as const,
        kind: 'issue' as const,
        repo,
        requestId: request,
        number: claim.number,
        revision: claim.revision,
        expires: claim.expires,
        hasOtherActive: hasOther,
      }
    }
    return { status: 'not_found' as const, repo, requestId: request, hasOtherActive }
  }

  function clearBisect(id: string) {
    atomic(() => {
      db.prepare('DELETE FROM candidate_bisects WHERE repo=? AND id=?').run(repo, id)
    })
  }

  return {
    repo,
    list,
    receipts,
    recordAcceptance,
    batches,
    bisects,
    missingFor: (b: Batch) => missingFor(b, receipts()),
    status,
    metrics,
    telemetry,
    recordHold,
    hasActiveRepair,
    inspectRequest,
    submit,
    stageBatch,
    take,
    report,
    recover,
    bisect,
    clearBisect,
    supersedeStale,
    supersedeDownstream,
    abortPublishing,
    blockCandidate,
    withdraw,
    operatorWithdraw,
    reapStaleChecks,
    requeueBlocked,
    reworkInfo,
    beginBatch,
    landBatch,
    pendingCount,
  }
}

export async function takeWork(options: {
  queue: ReturnType<typeof candidates>
  agent: string
  requestId: string
  allowed: readonly ('build' | Gate)[]
  maxPending: number
  hasActiveReservation: () => boolean
  registerRole: (role: 'implement' | 'verify') => Promise<void> | void
  takeBuild: () => Promise<unknown>
  takeRepair?: () => Promise<unknown>
  batchFilter?: (b: Batch, unclaimed: Gate[]) => boolean
  gateFilter?: (b: Batch, gate: Gate, unclaimed: Gate[]) => boolean
  requestedGates?: readonly Gate[]
}) {
  const {
    queue,
    agent,
    requestId,
    allowed,
    maxPending,
    hasActiveReservation,
    registerRole,
    takeBuild,
    takeRepair,
    batchFilter,
    gateFilter,
    requestedGates,
  } = options
  const gatesAllowed = allowed.filter(
    (g): g is Gate => g !== 'build' && (!requestedGates?.length || requestedGates.includes(g)),
  )

  // If this requestId already reserved an issue, resume that build path directly.
  if (allowed.includes('build') && hasActiveReservation()) {
    await registerRole('implement')
    return takeBuild()
  }

  // Priority 1: Finish-first verification (repair batches first, then batches closest to landing).
  if (gatesAllowed.length) {
    await registerRole('verify')
    const check = takeCandidate(queue, agent, requestId, gatesAllowed, batchFilter, gateFilter)
    if (check.next === 'verify') return check
    if ('reason' in check && check.reason === capacityFull) return check
  }

  // Priority 2: Build an independent ready issue unless merge queue WIP backpressure is reached.
  // Even when saturated, allow claiming a scoped repair issue if main is failing so self-healing never deadlocks.
  if (allowed.includes('build')) {
    const pending = queue.pendingCount()
    if (pending >= maxPending) {
      const saturatedReason = `Merge queue saturated (${pending}/${maxPending} pending). Add verification compute or wait for landings.`
      if (takeRepair) {
        await registerRole('implement')
        const repair = (await takeRepair()) as { next?: string } | null | undefined
        if (repair && repair.next && repair.next !== 'wait') return repair
      }
      return {
        next: 'wait' as const,
        reason: saturatedReason,
      }
    }
    await registerRole('implement')
    return takeBuild()
  }

  return { next: 'wait' as const, reason: 'No verification check matches this worker.' }
}

export function takeCandidate(
  queue: ReturnType<typeof candidates>,
  agent: string,
  requestId: string,
  allowed: readonly ('build' | Gate)[],
  batchFilter?: (b: Batch, unclaimed: Gate[]) => boolean,
  gateFilter?: (b: Batch, gate: Gate, unclaimed: Gate[]) => boolean,
) {
  try {
    const check = queue.take(
      agent,
      requestId,
      allowed.filter((g): g is Gate => g !== 'build'),
      batchFilter,
      gateFilter,
    )
    if (!check) return { next: 'wait' as const }
    const batch = queue.batches().find((b) => b.id === check.id)
    return {
      next: 'verify' as const,
      repo: queue.repo,
      check,
      ...(batch
        ? {
            candidate: {
              id: batch.id,
              batchId: batch.id,
              number: batch.issues[0],
              issues: batch.issues,
              candidateIds: batch.candidateIds,
              core: batch.core,
              ...(batch.repair ? { repair: true, repairBase: batch.repairBase } : {}),
              parent: batch.parent,
              head: batch.head,
              ref: 'refs/heads/bakery/check/' + batch.head,
              scope: { paths: batch.paths, devices: [] as string[], dependsOn: [] as number[] },
              commits: batch.commits,
            },
          }
        : {}),
    }
  } catch (error) {
    if (error instanceof Error && error.message === capacityFull)
      return { next: 'wait' as const, reason: capacityFull }
    throw error
  }
}
