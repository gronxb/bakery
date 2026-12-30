import type { Ticket } from './src/issues.ts'
import type { Scope } from './src/workflow.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'

export type TaskIdentity = {
  number: number
  scope: Scope
  parentUrl: string | null
  assignment: string | null
}
export function matchesTask(ticket: Ticket, expected: TaskIdentity) {
  return (
    !!expected &&
    ticket.number === expected.number &&
    !ticket.children &&
    !ticket.owners.length &&
    (ticket.parent?.url ?? null) === expected.parentUrl &&
    ticket.assign === expected.assignment &&
    ticket.labels.filter((l) => l.toLowerCase().startsWith('bakery:assign:')).length <= 1 &&
    isDeepStrictEqual(ticket.scope, expected.scope)
  )
}
export type Claim = TaskIdentity & {
  candidate?: string
  starting?: boolean
  started?: boolean
  generation: number
  owner: string
  fence: string
  expires: number
  revision: string
}
const normalize = (s: string) => s.normalize().toLowerCase()
function overlaps(a: Scope, b: Scope) {
  if (!a || !b) return true
  const paths = b.paths.map(normalize)
  const devices = b.devices.map(normalize)
  return (
    a.devices.some((d) => devices.includes(normalize(d))) ||
    a.paths
      .map(normalize)
      .some((x) => paths.some((y) => x === y || x.startsWith(y + '/') || y.startsWith(x + '/')))
  )
}

type Links = Map<number, { direct: number[]; possible: number[] }>
export function pullLinks(pulls: { number: number; issues: number[]; files?: string[] }[], rows: Ticket[]) {
  const linked: Links = new Map()
  for (const pull of pulls) {
    const touched = new Set(pull.issues)
    const files = pull.files?.length ? { paths: pull.files, devices: [], dependsOn: [] } : null
    const unknown = !files && rows.some((r) => !r.scope && touched.has(r.number))
    for (const row of rows) {
      if (row.scope && (unknown || (files && overlaps(row.scope, files)))) touched.add(row.number)
    }
    for (const n of touched) {
      const refs = linked.get(n) ?? { direct: [], possible: [] }
      const group = pull.issues.includes(n) ? refs.direct : refs.possible
      group.push(pull.number)
      linked.set(n, refs)
    }
  }
  return linked
}

export function plan(rows: Ticket[], claims: Claim[], limit: number, linked: Links = new Map()) {
  const issues = new Map(rows.map((row) => [row.number, row]))
  if (issues.size !== rows.length) throw Error('Duplicate issues. Refresh the snapshot.')
  const busy = rows.filter(
    (r) =>
      r.group !== 'Closed' &&
      ((linked.get(r.number)?.direct.length && !!r.scope) ||
        (r.group === 'Active' && r.stage !== 'Blocked' && (r.scope || r.workflow !== 'unplanned')) ||
        ['running', 'review', 'train', 'verify', 'conflict'].includes(r.workflow) ||
        r.owners.length > 0),
  )
  const locks = [...busy, ...claims]
  const ready: Ticket[] = []
  const held: { number: number; reason: string; owner?: string }[] = []
  const open = rows.filter((r) => r.group !== 'Closed')
  const rank = (row: Ticket) => row.priority?.slice(-2).toUpperCase() || 'Z'
  open.sort((a, b) => rank(a).localeCompare(rank(b)) || a.number - b.number)
  for (const row of open) {
    const { number, scope, workflow } = row
    const claim = claims.find((c) => c.number === number)
    const wait = (reason: string) =>
      held.push({ number, reason, owner: claim?.owner || row.owners.join(',') || undefined })
    if (claim?.candidate) wait('candidate ' + claim.candidate)
    else if (claim) wait(claim.expires <= Date.now() ? 'confirm_worker_stopped' : 'claimed')
    else if (linked.has(number)) {
      const { direct, possible } = linked.get(number)
      wait([
        direct.length && 'PR #' + direct.join(', #'),
        possible.length && 'Check overlap with PR #' + possible.join(', #'),
      ].filter(Boolean).join(' · '))
    } else if (row.priority?.includes(' / ')) wait('conflicting_priorities')
    else if (row.children) wait('split_into_children')
    else if (workflow === 'unplanned' && row.group === 'Active') wait('check_status_or_owner')
    else if (workflow !== 'ready') wait(workflow === 'unplanned' ? 'triage' : workflow)
    else if (row.stage !== 'Todo' || row.owners.length) wait('check_status_or_owner')
    else if (!scope) wait('declare_scope')
    else {
      const dep = scope.dependsOn.find(
        (n) =>
          issues.get(n)?.workflow !== 'verified' ||
          issues.get(n)?.group !== 'Closed' ||
          ['Not planned', 'Duplicate'].includes(issues.get(n)?.stage),
      )
      const conflict = locks.find((lock) => overlaps(scope, lock.scope))
      if (dep) wait('dependency #' + dep)
      else if (conflict) wait('scope #' + conflict.number)
      else if (ready.length >= limit) wait('capacity')
      else {
        ready.push(row)
        locks.push(row)
      }
    }
  }
  return { ready, held }
}

export function validClaim(rows: Ticket[], own: Claim, claims: Claim[], linked: Links) {
  const other = claims.filter((c) => c.fence !== own.fence)
  const candidates = own.started
    ? rows.map((r) =>
        r.number === own.number && r.stage === 'In Progress' && ['ready', 'running'].includes(r.workflow)
          ? { ...r, stage: 'Todo', group: 'Open', workflow: 'ready' as const }
          : r,
      )
    : rows
  const row = plan(candidates, other, rows.length, linked).ready.find((r) => r.number === own.number)
  return !!row && row.revision === own.revision && matchesTask(row, own)
}

// One coordinator database. Expiration requires reconciliation, never silent reassignment.
export function reservations(db: DatabaseSync, repository: string) {
  const repo = repository.toLowerCase()
  db.exec(`CREATE TABLE IF NOT EXISTS reservations (
    repo TEXT, request TEXT, number INTEGER, payload TEXT, released INTEGER DEFAULT 0,
    PRIMARY KEY(repo,request))`)
  db.exec('CREATE TABLE IF NOT EXISTS candidates(repo TEXT, id TEXT, payload TEXT, PRIMARY KEY(repo,id))')
  const list = (): Claim[] => [
    ...db
      .prepare('SELECT payload FROM reservations WHERE repo=? AND released=0')
      .all(repo)
      .map((r) => JSON.parse(String(r.payload))),
    ...db.prepare("SELECT payload FROM candidates WHERE repo=? AND json_extract(payload,'$.state') NOT IN ('withdrawn','complete')")
      .all(repo).map(row => {
        const { id, claim, head } = JSON.parse(String(row.payload))
        return { ...claim, fence: 'candidate/' + id, owner: 'candidate/' + id, candidate: head, expires: Number.MAX_SAFE_INTEGER }
      }),
  ]
  function reconcileClosed(rows: Ticket[]) {
    const release = db.prepare(`UPDATE candidates SET payload=json_set(payload,'$.state','complete')
      WHERE repo=? AND json_extract(payload,'$.state')='landed' AND json_extract(payload,'$.claim.number')=?`)
    for (const row of rows) if (row.group === 'Closed') release.run(repo, row.number)
  }
  function validate(rows: Ticket[], own: Claim, linked: Links) {
    if (!validClaim(rows, own, list(), linked))
      throw Error('Reservation conflicted. Stop the worker and reconcile.')
  }
  function claim(
    rows: Ticket[],
    number: number,
    owner: string,
    request: string,
    revision: string,
    scope: Scope,
    linked: Links = new Map(),
  ) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const old = db.prepare('SELECT * FROM reservations WHERE repo=? AND request=?').get(repo, request)
      let value: Claim
      if (old) {
        value = JSON.parse(String(old.payload))
        if (
          old.released ||
          value.generation !== 1 ||
          value.owner !== owner ||
          value.number !== number ||
          value.revision !== revision ||
          !isDeepStrictEqual(value.scope, scope) ||
          value.expires <= Date.now()
        )
          throw Error('Spent or mismatched request. Reconcile the previous worker.')
        validate(rows, value, linked)
      } else {
        if (owner.includes('@') && list().some((c) => c.owner === owner))
          throw Error('Finish the current assignment first.')
        const row = plan(rows, list(), rows.length, linked).ready.find((r) => r.number === number)
        if (!row || row.revision !== revision || !isDeepStrictEqual(row.scope, scope))
          throw Error('Work is stale or unavailable. Run bakery_next again.')
        value = {
          generation: 1,
          number,
          owner,
          revision,
          scope: row.scope,
          parentUrl: row.parent?.url ?? null,
          assignment: row.assign,
          fence: randomUUID(),
          expires: Date.now() + 900000,
        }
        db.prepare('INSERT INTO reservations(repo,request,number,payload) VALUES(?,?,?,?)').run(
          repo,
          request,
          number,
          JSON.stringify(value),
        )
      }
      db.exec('COMMIT')
      return value
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function finish(
    number: number,
    fence: string,
    stopped: boolean,
    rows?: Ticket[],
    linked: Links = new Map(),
  ) {
    const current = list().find((c) => c.number === number && c.fence === fence)
    if (!current || current.candidate || (!stopped && current.expires <= Date.now())) throw Error('Stale reservation')
    if (!stopped) {
      if (!rows) throw Error('Refresh required')
      validate(rows, current, linked)
    }
    const next = {
      ...current,
      generation: current.generation + 1,
      expires: Date.now() + 900000,
      fence: randomUUID(),
    }
    const changed = db
      .prepare(
        'UPDATE reservations SET released=?,payload=? WHERE repo=? AND number=? AND payload=? AND released=0',
      )
      .run(Number(stopped), JSON.stringify(next), repo, number, JSON.stringify(current))
    if (!changed.changes) throw Error('Reservation changed')
    return stopped ? { released: true } : next
  }
  function request(owner: string, requestId: string): Claim | undefined {
    const item = db
      .prepare('SELECT payload FROM reservations WHERE repo=? AND request=? AND released=0')
      .get(repo, requestId)
    const claim = item && (JSON.parse(String(item.payload)) as Claim)
    if (claim && claim.owner === owner && claim.generation === 1 && claim.expires > Date.now()) return claim
  }
  function started(own: Claim, revision?: string) {
    if (own.expires <= Date.now()) throw Error('Worker expired.')
    const next = { ...own, starting: !revision, started: !!revision, revision: revision ?? own.revision }
    const result = db
      .prepare('UPDATE reservations SET payload=? WHERE repo=? AND number=? AND payload=? AND released=0')
      .run(JSON.stringify(next), repo, own.number, JSON.stringify(own))
    if (!result.changes || own.expires <= Date.now())
      throw Error('Worker changed. Reconcile before starting.')
    return next
  }
  return { list, claim, finish, started, request, reconcileClosed }
}
