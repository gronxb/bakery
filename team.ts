import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { reservations, type Claim, type TaskIdentity } from './queue.ts'
import { inspections } from './inspection.ts'
import { isExcludedPull, repoPolicy } from './repoPolicy.ts'
import type { PullSummary } from './delivery.ts'
import {
  readWakeEvents,
  readWakeToken,
  recordOrchestratorConsumerHeartbeat,
  waitForWake,
} from './telemetry.ts'

export const capacityFull = 'Coordinator capacity reached. Wait for a free slot.'

export type Member = { agent: string; role: 'implement' | 'verify'; capabilities: string[] }
type Work = { number: number; head: string; base: string }
type Check = Work & {
  agent: string
  check: string
  requestId: string
  fence: string
  expires: number
  outcome: 'active' | 'pass' | 'blocked' | 'released'
  evidence?: string
}
type Report = Work & { task?: TaskIdentity; agent: string; issue: number; evidence: string; at: number }
type LivePull = Pick<PullSummary, 'number' | 'head' | 'base' | 'profile' | 'issues' | 'labels'> & { blocker?: boolean }

export function team(db: DatabaseSync, repo: string) {
  const jobs = reservations(db, repo)
  const reviews = inspections(db, repo)
  db.exec(`CREATE TABLE IF NOT EXISTS agents(repo TEXT, agent TEXT, payload TEXT, seen INTEGER, PRIMARY KEY(repo,agent));
    CREATE TABLE IF NOT EXISTS landings(repo TEXT, issue INTEGER, number INTEGER, head TEXT, sha TEXT, PRIMARY KEY(repo,issue));
    CREATE TABLE IF NOT EXISTS reports(repo TEXT, fence TEXT, payload TEXT, PRIMARY KEY(repo,fence));
    CREATE TABLE IF NOT EXISTS candidate_checks(repo TEXT, request TEXT, payload TEXT, PRIMARY KEY(repo,request));
    CREATE TABLE IF NOT EXISTS candidate_batches(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id));
    CREATE TABLE IF NOT EXISTS slices(repo TEXT, request TEXT, payload TEXT, PRIMARY KEY(repo,request));`)
  db.exec('CREATE TABLE IF NOT EXISTS capacity(repo TEXT PRIMARY KEY, slots INTEGER CHECK(slots BETWEEN 1 AND 64))')
  // Check at insertion under the writer lock, including claims from other MCP processes.
  for (const table of ['reservations', 'inspections', 'slices', 'candidate_checks']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS fleet_limit_${table} BEFORE INSERT ON ${table}
      WHEN (SELECT slots FROM capacity WHERE repo=NEW.repo) IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, '${capacityFull}') WHERE
          (SELECT count(*) FROM reservations WHERE repo=NEW.repo AND released=0) +
          (SELECT count(*) FROM inspections WHERE repo=NEW.repo AND json_extract(payload,'$.outcome')='active') +
          (SELECT count(*) FROM candidate_checks WHERE repo=NEW.repo AND json_extract(payload,'$.outcome')='active') +
          (SELECT count(*) FROM slices WHERE repo=NEW.repo AND json_extract(payload,'$.outcome')='active')
          >= (SELECT slots FROM capacity WHERE repo=NEW.repo);
      END`)
  }
  // A slot is exclusive across implementation, PR inspection and both verification paths.
  for (const [table, field] of Object.entries({
    reservations: 'owner', inspections: 'owner', slices: 'agent', candidate_checks: 'agent',
  })) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS slot_${table} BEFORE INSERT ON ${table}
      WHEN instr(json_extract(NEW.payload,'$.${field}'),'@') > 0
      BEGIN
        SELECT RAISE(ABORT,'Finish active work first.') WHERE
          EXISTS (SELECT 1 FROM reservations WHERE repo=NEW.repo AND released=0 AND json_extract(payload,'$.owner')=json_extract(NEW.payload,'$.${field}'))
          OR EXISTS (SELECT 1 FROM inspections WHERE repo=NEW.repo AND json_extract(payload,'$.outcome')='active' AND json_extract(payload,'$.owner')=json_extract(NEW.payload,'$.${field}'))
          OR EXISTS (SELECT 1 FROM slices WHERE repo=NEW.repo AND json_extract(payload,'$.outcome')='active' AND json_extract(payload,'$.agent')=json_extract(NEW.payload,'$.${field}'))
          OR EXISTS (SELECT 1 FROM candidate_checks WHERE repo=NEW.repo AND json_extract(payload,'$.outcome')='active' AND json_extract(payload,'$.agent')=json_extract(NEW.payload,'$.${field}'));
      END`)
  }
  function maxActive() {
    const slots = db.prepare('SELECT slots FROM capacity WHERE repo=?').get(repo)?.slots
    return slots == null ? null : Number(slots)
  }
  function setCapacity(slots: number | null) {
    db.prepare(`INSERT INTO capacity VALUES(?,?) ON CONFLICT(repo) DO UPDATE SET slots=excluded.slots
      WHERE capacity.slots IS NOT excluded.slots`).run(repo, slots)
  }
  // Publish a wake-up in the same transaction as a reservation or handoff.
  db.exec('CREATE TABLE IF NOT EXISTS queue_changes(repo TEXT PRIMARY KEY, revision INTEGER NOT NULL)')
  for (const table of ['reservations', 'inspections', 'reports', 'slices', 'landings', 'agents', 'capacity', 'candidates', 'candidate_batches', 'candidate_checks']) {
    for (const event of ['INSERT', 'UPDATE']) {
      if (table === 'agents' && event === 'UPDATE') continue // Last-seen heartbeats.
      db.exec(`CREATE TRIGGER IF NOT EXISTS notify_${table}_${event} AFTER ${event} ON ${table}
        BEGIN
          INSERT INTO queue_changes VALUES(NEW.repo,1)
          ON CONFLICT(repo) DO UPDATE SET revision=revision+1;
        END`)
    }
  }
  const readRevision = db.prepare('SELECT revision FROM queue_changes WHERE repo=?')
  const cursor = () => Number(readRevision.get(repo)?.revision ?? 0)
  async function wait(
    after: number,
    seconds: number,
    signal?: AbortSignal,
    options?: { afterEventId?: number; consumerId?: string; wakeFile?: string },
  ) {
    const startEvents = readWakeEvents(db, repo, { afterId: options?.afterEventId })
    const baselineEventId = options?.afterEventId ?? startEvents.latestEventId
    if (options?.consumerId && !signal?.aborted) {
      recordOrchestratorConsumerHeartbeat(db, repo, options.consumerId, {
        state: 'active',
        lastEventId: startEvents.lastEventId,
      })
    }
    const hasNewEvent = () => {
      if (options?.afterEventId === undefined) return false
      return readWakeEvents(db, repo, { afterId: options.afterEventId, limit: 1 }).events.length > 0
    }
    if (signal?.aborted) {
      const revision = cursor()
      const currentEvents = readWakeEvents(db, repo, { afterId: baselineEventId })
      return {
        changed: revision !== after || currentEvents.events.length > 0,
        cursor: revision,
        lastEventId: currentEvents.lastEventId,
        ...(currentEvents.hasMore ? { hasMore: true as const } : {}),
        events: currentEvents.events,
        triggers: [...new Set(currentEvents.events.map((e) => e.kind))],
        scope: 'local-reservations',
        next: 'refresh_required',
        callCancelled: true as const,
        workersAffected: false as const,
        autoResume: false as const,
      }
    }
    const deadline = performance.now() + seconds * 1000
    let tokenBefore = readWakeToken(options?.wakeFile)
    while (cursor() === after && !hasNewEvent() && performance.now() < deadline && !signal?.aborted) {
      const remaining = Math.max(0, deadline - performance.now())
      if (remaining <= 0) break
      await waitForWake(Math.min(500, remaining), signal, options?.wakeFile, tokenBefore)
      tokenBefore = readWakeToken(options?.wakeFile)
    }
    const revision = cursor()
    const currentEvents = readWakeEvents(db, repo, { afterId: baselineEventId })
    if (options?.consumerId && !signal?.aborted) {
      recordOrchestratorConsumerHeartbeat(db, repo, options.consumerId, {
        state: 'active',
        lastEventId: currentEvents.lastEventId,
      })
    }
    const cancelled = Boolean(signal?.aborted)
    return {
      changed: revision !== after || currentEvents.events.length > 0,
      cursor: revision,
      lastEventId: currentEvents.lastEventId,
      ...(currentEvents.hasMore ? { hasMore: true as const } : {}),
      events: currentEvents.events,
      triggers: [...new Set(currentEvents.events.map((e) => e.kind))],
      scope: 'local-reservations',
      next: 'refresh_required',
      ...(cancelled
        ? {
            callCancelled: true as const,
            workersAffected: false as const,
            autoResume: false as const,
          }
        : {}),
    }
  }
  function atomic<T>(run: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      db.exec('COMMIT')
      return result
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  function register(entry: Member) {
    const { agent } = entry
    const existing = db.prepare('SELECT payload FROM agents WHERE repo=? AND agent=?').get(repo, agent)
    if (existing) {
      const prior: Member = JSON.parse(String(existing.payload))
      if (prior.role === entry.role && isDeepStrictEqual(new Set(prior.capabilities), new Set(entry.capabilities)))
        return member(agent)
    }
    if (
      jobs.list().some((j) => j.owner === agent) ||
      checks().some((c) => c.agent === agent && c.outcome === 'active') ||
      reviews.list().some((r) => r.owner === agent && r.outcome === 'active') ||
      Number(
        db
          .prepare(
            "SELECT count(*) AS n FROM candidate_checks WHERE repo=? AND json_extract(payload,'$.agent')=? AND json_extract(payload,'$.outcome')='active'",
          )
          .get(repo, agent).n,
      ) > 0
    )
      throw Error('Stop active work before changing roles.')
    db.prepare('INSERT OR REPLACE INTO agents VALUES(?,?,?,?)').run(repo, agent, JSON.stringify(entry), Date.now())
    return entry
  }
  function member(agent: string) {
    const row = db.prepare('SELECT payload FROM agents WHERE repo=? AND agent=?').get(repo, agent)
    if (!row) throw Error('Register this agent first.')
    db.prepare('UPDATE agents SET seen=? WHERE repo=? AND agent=?').run(Date.now(), repo, agent)
    return JSON.parse(String(row.payload)) as Member
  }
  const checks = (): Check[] =>
    db
      .prepare('SELECT payload FROM slices WHERE repo=? ORDER BY rowid')
      .all(repo)
      .map((r) => JSON.parse(String(r.payload)))
  const reports = (): Report[] =>
    db
      .prepare('SELECT payload FROM reports WHERE repo=? ORDER BY rowid DESC')
      .all(repo)
      .map((r) => JSON.parse(String(r.payload)))
  function latest() {
    const seen = new Set<number>()
    return reports().filter((r) => !seen.has(r.issue) && seen.add(r.issue))
  }
  function recover(agent: string, requestId: string, kind: 'issue' | 'check') {
    return atomic(() => {
      if (kind === 'issue') {
        const row = db
          .prepare('SELECT payload,released FROM reservations WHERE repo=? AND request=?')
          .get(repo, requestId)
        const claim: Claim = row && JSON.parse(String(row.payload))
        if (!claim || claim.owner !== agent) throw Error('Unknown reservation.')
        if (!row.released) jobs.finish(claim.number, claim.fence, true)
      } else {
        const job = checks().find((c) => c.agent === agent && c.requestId === requestId)
        if (!job || !['active', 'released'].includes(job.outcome)) throw Error('Unknown or completed check.')
        if (job.outcome === 'active')
          db.prepare('UPDATE slices SET payload=? WHERE repo=? AND request=?').run(
            JSON.stringify({ ...job, outcome: 'released' }),
            repo,
            requestId,
          )
      }
      return { released: true }
    })
  }
  function refresh(agent: string, issue: number, previousHead: string, pull: LivePull, evidence: string) {
    return atomic(() => {
      const old = reports().find((r) => r.issue === issue)
      if (
        !old ||
        old.agent !== agent ||
        old.number !== pull.number ||
        !pull.issues.includes(issue) ||
        !evidence.trim()
      )
        throw Error('Original owner and linked PR required.')
      if (same(old, pull) && old.evidence === evidence) return old
      if (
        old.head !== previousHead ||
        checks().some((c) => c.number === pull.number && c.outcome === 'active')
      )
        throw Error('Refresh the handoff and confirm all checks stopped.')
      const report = { ...old, head: pull.head, base: pull.base, evidence, at: Date.now() }
      db.prepare('INSERT INTO reports VALUES(?,?,?)').run(repo, randomUUID(), JSON.stringify(report))
      return report
    })
  }
  function replaySubmit(
    agent: string,
    issue: number,
    fence: string,
    pullNumber: number,
    head: string,
    base: string,
    evidence: string,
    author?: string,
  ): (Report & {
    author?: string
    repair?: boolean
    repairBase?: string
    delivery?: 'pull_request' | 'direct'
    files?: string[]
    labels?: string[]
  }) | null {
    const old = db.prepare('SELECT payload FROM reports WHERE repo=? AND fence=?').get(repo, fence)
    if (!old) return null
    const parsed = JSON.parse(String(old.payload))
    if (
      parsed.agent !== agent ||
      parsed.issue !== issue ||
      parsed.number !== pullNumber ||
      parsed.head !== head ||
      parsed.base !== base ||
      parsed.evidence !== evidence ||
      (author && parsed.author && String(parsed.author).toLowerCase() !== author.trim().toLowerCase())
    ) {
      throw Error('Report changed. Reconcile the original submission.')
    }
    return parsed
  }
  function submit(
    agent: string,
    issue: number,
    fence: string,
    pull: LivePull,
    evidence: string,
    extra?: {
      author?: string
      repair?: boolean
      repairBase?: string
      delivery?: 'pull_request' | 'direct'
      files?: string[]
      labels?: string[]
    },
  ) {
    return atomic(() => {
      const replayed = replaySubmit(agent, issue, fence, pull.number, pull.head, pull.base, evidence, extra?.author)
      if (replayed) return replayed
      const claim = jobs.list().find((j) => j.number === issue && j.owner === agent && j.fence === fence)
      if (!claim || claim.expires <= Date.now() || !pull.issues.includes(issue) || !evidence.trim())
        throw Error('An active reservation and an explicitly linked PR are required.')
      const resRow = db
        .prepare("SELECT request FROM reservations WHERE repo=? AND number=? AND released=0 AND json_extract(payload,'$.fence')=?")
        .get(repo, issue, fence) as { request?: string } | undefined
      const { number, scope, parentUrl, assignment } = claim
      const report = {
        agent,
        issue,
        number: pull.number,
        head: pull.head,
        base: pull.base,
        evidence,
        ...(resRow?.request ? { requestId: resRow.request } : {}),
        ...(extra?.author ? { author: extra.author } : {}),
        ...(extra?.repair ? { repair: true } : {}),
        ...(extra?.repairBase ? { repairBase: extra.repairBase } : {}),
        ...(extra?.delivery ? { delivery: extra.delivery } : {}),
        ...(extra?.files?.length ? { files: extra.files } : {}),
        ...(extra?.labels?.length ? { labels: extra.labels } : {}),
      }
      const saved = { ...report, task: { number, scope, parentUrl, assignment }, at: Date.now() }
      jobs.finish(issue, fence, true)
      db.prepare('INSERT INTO reports VALUES(?,?,?)').run(repo, fence, JSON.stringify(saved))
      return saved
    })
  }
  const same = (p: Work, q: Work) => p.number === q.number && p.head === q.head && p.base === q.base
  function linked(p: LivePull, agent: string, submitted: Report[]) {
    return (
      !isExcludedPull(p.labels, repoPolicy(repo)) &&
      submitted.some((r) => r.number === p.number && r.head === p.head && p.issues.includes(r.issue)) &&
      !submitted.some((r) => r.number === p.number && r.agent === agent)
    )
  }
  function take(agent: string, requestId: string, pulls: LivePull[]) {
    return atomic(() => {
      const worker = member(agent)
      if (worker.role !== 'verify') throw Error('Register for verification first.')
      const list = checks()
      const submitted = latest()
      const retry = list.find((c) => c.requestId === requestId)
      if (retry) {
        if (
          retry.agent !== agent ||
          retry.outcome !== 'active' ||
          retry.expires <= Date.now() ||
          !pulls.some((p) => same(p, retry) && linked(p, agent, submitted))
        )
          throw Error('Reconcile the previous check.')
        return retry
      }
      if (
        list.some((c) => c.agent === agent && c.outcome === 'active') ||
        jobs.list().some((j) => j.owner === agent)
      )
        throw Error('Finish the current assignment first.')
      for (const handoff of handoffs(pulls, submitted, list)) {
        if (handoff.next !== 'Verify changes') continue
        const p = pulls.find((p) => p.number === handoff.number)
        if (!p?.head || !p.base || !linked(p, agent, submitted)) continue
        for (const check of handoff.missing ?? []) {
          if (!worker.capabilities.includes(check) ||
              list.some((c) => same(c, p) && c.check === check && c.outcome === 'active'))
            continue
          const job: Check = {
            number: p.number,
            head: p.head,
            base: p.base,
            check,
            agent,
            requestId,
            fence: randomUUID(),
            expires: Date.now() + 900000,
            outcome: 'active',
          }
          db.prepare('INSERT INTO slices VALUES(?,?,?)').run(repo, requestId, JSON.stringify(job))
          return job
        }
      }
      return null
    })
  }
  function finish(
    agent: string,
    fence: string,
    outcome: Exclude<Check['outcome'], 'active'>,
    evidence: string,
    live?: LivePull,
  ) {
    return atomic(() => {
      const job = checks().find((c) => c.fence === fence && c.agent === agent)
      if (!job) throw Error('Unknown verification assignment.')
      if (job.outcome === outcome && job.evidence === evidence) return job
      if (
        job.outcome !== 'active' ||
        (outcome !== 'released' &&
          (!live ||
            !same(job, live) ||
            job.expires <= Date.now() ||
            !linked(live, agent, latest()) ||
            !evidence.trim()))
      )
        throw Error('Stale assignment. Confirm stop and release the check.')
      const saved = { ...job, outcome, evidence }
      db.prepare('UPDATE slices SET payload=? WHERE repo=? AND request=?').run(
        JSON.stringify(saved),
        repo,
        job.requestId,
      )
      return saved
    })
  }
  function completed(issue: number, number: number, head: string, main: string) {
    db.prepare('INSERT OR REPLACE INTO landings VALUES(?,?,?,?,?)').run(repo, issue, number, head, main)
  }
  function handoffs(pulls: LivePull[], submissions: Report[], all: Check[]) {
    const blockers = new Set(pulls.filter((p) => p.blocker).map((p) => p.number))
    const reserved = reviews.list()
    const work = pulls.flatMap((p) => {
      const report = submissions.find((r) => r.number === p.number)
      if (!report) return []
      const relevant = all.filter((c) => same(c, p) && c.outcome !== 'released')
      const missing = p.profile?.slices.filter(
        (check) => !relevant.some((c) => c.check === check && c.outcome === 'pass'),
      )
      const next =
        report.head !== p.head || !p.issues.includes(report.issue)
          ? 'Refresh handoff'
          : isExcludedPull(p.labels, repoPolicy(repo))
            ? 'Parked'
            : reserved.some((r) => r.number === p.number && r.outcome === 'active')
              ? 'Finish existing inspection'
              : all.some(
                    (c) =>
                      c.number === p.number &&
                      c.outcome === 'active' &&
                      (c.expires <= Date.now() || !same(c, p)),
                  )
                ? 'Confirm worker stopped'
                : relevant.some((c) => c.outcome === 'blocked')
                  ? 'Return to owner'
                  : !missing || missing.length
                    ? 'Verify changes'
                    : 'Check independent approval'
      return [{ ...report, base: p.base, missing, next }]
    })
    return work.sort((a, b) =>
      Number(blockers.has(b.number)) - Number(blockers.has(a.number)) ||
      Number(b.missing?.length === 1) - Number(a.missing?.length === 1) ||
      a.at - b.at || a.number - b.number,
    )
  }
  function summary(pulls: LivePull[]) {
    const all = checks()
    const roster = db
      .prepare('SELECT payload,seen FROM agents WHERE repo=?')
      .all(repo)
      .map((r) => ({ ...(JSON.parse(String(r.payload)) as Member), seen: Number(r.seen) }))
    const submissions = latest()
    const landed = db.prepare('SELECT * FROM landings WHERE repo=?').all(repo)
    const awaitingMain = submissions
      .filter(
        (r) =>
          !pulls.some((p) => p.number === r.number) &&
          !landed.some((l) => l.issue === r.issue && l.number === r.number && l.head === r.head),
      )
      .map((r) => ({ ...r, next: 'Check closure and main evidence' }))
    const work = handoffs(pulls, submissions, all)
    return {
      activeCandidateChecks: Number(db.prepare(
        "SELECT count(*) AS n FROM candidate_checks WHERE repo=? AND json_extract(payload,'$.outcome')='active'",
      ).get(repo).n),
      maxActive: maxActive(),
      roster,
      work,
      awaitingMain,
      checks: all.map(({ fence, requestId, ...c }) => c),
      canMerge: false,
      canApprove: false,
    }
  }
  function verified(
    agent: string,
    issue: number,
    number: number,
    head: string,
    base: string,
    required: string[],
  ) {
    const report = reports().find((r) => r.issue === issue)
    if (
      !report ||
      report.agent === agent ||
      report.number !== number ||
      report.head !== head ||
      !required.length
    )
      return false
    const results = checks().filter(
      (c) => same(c, { number, head, base }) && c.outcome === 'pass' && c.agent !== report.agent,
    )
    return required.every((check) => results.some((c) => c.check === check))
  }
  return {
    cursor,
    setCapacity,
    wait,
    register: (m: Member) => atomic(() => register(m)),
    member,
    completed,
    task: (issue: number) => reports().find((r) => r.issue === issue)?.task,
    recover,
    refresh,
    replaySubmit,
    submit,
    take,
    finish,
    summary,
    verified,
  }
}
