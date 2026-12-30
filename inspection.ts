import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

type Revision = { number: number; head: string; base: string; target?: string }
type Outcome = 'released' | 'blocked' | 'inspected'
type Request = Revision & { owner: string; requestId: string }
type Finish = {
  number: number
  fence?: string
  requestId?: string
  owner?: string
  stopped: true
  outcome: Outcome
  evidence?: string
}
export type Inspection = Revision & {
  owner: string
  expires: number
  outcome: 'active' | Outcome
  evidence?: string
}

function matches(a: Revision, b?: Revision) {
  return (
    a.number === b?.number &&
    a.head === b.head &&
    a.base === b.base &&
    (!a.target || !b.target || a.target === b.target)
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
  function claim(input: Request, live: Revision) {
    if (!matches(input, live)) throw Error('PR changed. Refresh before inspection.')
    const { number, head, base, owner, requestId } = input
    db.exec('BEGIN IMMEDIATE')
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reports'").get() &&
          db.prepare("SELECT 1 FROM reports WHERE repo=? AND json_extract(payload,'$.number')=?").get(repo,number))
        throw Error('Use the verification slices for this handoff.')
      const prior = latest.get(repo, number)
      if (prior) {
        const item: Inspection = JSON.parse(String(prior.payload))
        if (item.outcome === 'active') {
          if (
            prior.request !== requestId ||
            item.owner !== owner ||
            !matches(item, live) ||
            item.expires <= Date.now()
          )
            throw Error('Inspection reserved. Confirm the previous worker stopped.')
          db.exec('COMMIT')
          return { ...item, fence: String(prior.fence) }
        }
        if (item.outcome === 'inspected' && matches(item, live) && item.expires > Date.now())
          throw Error('This PR revision was already inspected.')
      }
      if (db.prepare('SELECT 1 FROM inspections WHERE repo=? AND request=?').get(repo, requestId))
        throw Error('Spent inspection request. Reconcile before retrying.')
      const item: Inspection = {
        number,
        head,
        base,
        ...(live.target ? { target: live.target } : {}),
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
    const lostResponse =
      !fence && outcome === 'released' && input.requestId === row.request && input.owner === item.owner
    if (row.fence !== fence && !lostResponse) throw Error('Confirm worker stop and current reservation.')
    const evidence = outcome === 'released' ? undefined : input.evidence?.trim()
    if (outcome !== 'released' && (!evidence || !matches(item, live)))
      throw Error('Fresh PR revision and evidence required.')
    if (item.outcome === outcome && item.evidence === evidence) return item
    if (item.outcome !== 'active' || (outcome !== 'released' && item.expires <= Date.now()))
      throw Error('Stale inspection. Reconcile before retrying.')
    const result = { ...item, outcome, ...(evidence ? { evidence } : {}) }
    const changed = db
      .prepare('UPDATE inspections SET payload=? WHERE id=? AND payload=?')
      .run(JSON.stringify(result), row.id, row.payload)
    if (!changed.changes) throw Error('Inspection changed. Retry with the same result.')
    return result
  }
  return { list, claim, finish }
}
