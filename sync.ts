import { overlay, mergePatch } from './src/issues.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

export const changes = z
  .object({
    title: z.string().trim().min(1).max(256).optional(),
    priority: z.enum(['P0', 'P1', 'P2', 'P3', 'P4']).nullable().optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0, 'No changes')

export class Store {
  db: DatabaseSync
  constructor(file) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS cache (
        key TEXT PRIMARY KEY, started INTEGER, synced INTEGER, data TEXT
      );
      CREATE TABLE IF NOT EXISTS issue_rows (
        key TEXT, number INTEGER, data TEXT, PRIMARY KEY(key,number)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        key TEXT PRIMARY KEY, base TEXT, version TEXT, patch TEXT
      );
    `)
  }
  cached(key) {
    const row = this.db.prepare('SELECT * FROM cache WHERE key=?').get(key)
    if (!row) return
    const data = JSON.parse(String(row.data))
    if (key.endsWith('/issues') && data.full) {
      const rows = this.db.prepare('SELECT data FROM issue_rows WHERE key=? ORDER BY number').all(key)
      return { data: rows.map((r) => JSON.parse(String(r.data))), full: data.full, synced: row.synced }
    }
    return { data, synced: row.synced }
  }
  applyIssues(key: string, started: number, rows: { number: number }[], full?: number) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const prior = this.db.prepare('SELECT started, data FROM cache WHERE key=?').get(key)
      if (prior && Number(prior.started) >= started) {
        this.db.exec('ROLLBACK')
        return
      }
      if (full && (!prior || JSON.parse(String(prior.data)).full !== full))
        throw Error('Issue snapshot changed. Refresh.')
      if (!full) this.db.prepare('DELETE FROM issue_rows WHERE key=?').run(key)
      const write = this.db.prepare(`INSERT INTO issue_rows VALUES(?,?,?)
        ON CONFLICT(key,number) DO UPDATE SET data=excluded.data WHERE data<>excluded.data`)
      for (const row of rows) write.run(key, row.number, JSON.stringify(row))
      this.remember(key, started, { full: full ?? started })
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  remember(key, started, data) {
    this.db
      .prepare(
        `INSERT INTO cache VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET started=excluded.started,synced=excluded.synced,data=excluded.data
      WHERE excluded.started>=cache.started`,
      )
      .run(key, started, Date.now(), JSON.stringify(data))
  }
  pending(key) {
    return this.db.prepare('SELECT * FROM outbox WHERE key=?').get(key)
  }
  overlay(row, edit = this.pending(issueKey(row))) {
    return overlay(row, edit)
  }
  edit(key, version, input) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.cached(key)?.data
      const prior = this.pending(key)
      if (!row || version !== (prior?.version ?? row.revision) || (prior && prior.base !== row.revision))
        throw Error('Conflict. Reopen the issue before editing.')
      const patch = mergePatch(row, prior, changes.parse(input))
      if (Object.keys(patch).length)
        this.db
          .prepare('INSERT OR REPLACE INTO outbox VALUES(?,?,?,?)')
          .run(key, row.revision, randomUUID(), JSON.stringify(patch))
      else this.db.prepare('DELETE FROM outbox WHERE key=?').run(key)
      const result = this.overlay(row)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  discard(key, version) {
    if (!this.db.prepare('DELETE FROM outbox WHERE key=? AND version=?').run(key, version).changes)
      throw Error('Conflict. Reopen the issue.')
    return this.cached(key).data
  }
  // Only a simulated transport is used in tests. Production has no publisher.
  async deliver(key, transport) {
    const edit = this.pending(key)
    if (!edit) return
    const patch = JSON.parse(String(edit.patch))
    const current = await transport.get(key)
    const applied = Object.entries(patch).every(([k, v]) => current[k] === v)
    if (!applied && current.revision !== edit.base) return 'conflict'
    if (this.pending(key)?.version !== edit.version) return 'superseded'
    const confirmed = applied ? current : await transport.update(key, patch, edit.base)
    if (!Object.entries(patch).every(([k, v]) => confirmed[k] === v)) throw Error('Unconfirmed update')
    this.remember(key, Date.now(), confirmed)
    this.db.prepare('DELETE FROM outbox WHERE key=? AND version=?').run(key, edit.version)
    return 'confirmed'
  }
}
export const issueKey = ({ repo, number }) => repo.toLowerCase() + '#' + number
