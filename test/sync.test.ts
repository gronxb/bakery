import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../sync.ts'

const key = 'owner/repo#1'
const original = {
  repo: 'owner/repo',
  number: 1,
  title: 'Bug',
  priority: 'P2',
  labels: ['P2', 'bug'],
  revision: 'a',
}
function fixture() {
  const db = new Store(':memory:')
  db.remember(key, 1, original)
  return db
}

test('concurrent clients cannot overwrite each other or a remote change', () => {
  const db = fixture()
  const first = db.edit(key, 'a', { priority: 'P0' })
  assert.throws(() => db.edit(key, 'a', { title: 'Old client' }), /Conflict/)
  const second = db.edit(key, first.version, { title: 'New title' })
  assert.deepEqual(second.labels, ['bug', 'P0'])
  assert.equal(second.sync, 'pending')
  db.remember(key, 3, { ...original, title: 'Remote', revision: 'b' })
  db.remember(key, 2, original)
  const view = db.overlay(db.cached(key).data)
  assert.equal(view.sync, 'conflict')
  assert.equal(view.remoteTitle, 'Remote')
  assert.throws(() => db.edit(key, second.version, { priority: 'P1' }), /Conflict/)
  assert.throws(() => db.discard(key, first.version), /Conflict/)
  assert.equal(db.discard(key, second.version).title, 'Remote')
})

test('lost acknowledgement retries without a second write', async () => {
  const db = fixture()
  db.edit(key, 'a', { title: 'Fixed' })
  let remote = original,
    writes = 0
  const fake = {
    get: async () => remote,
    update: async (_, patch) => {
      writes++
      remote = { ...original, ...patch, revision: 'b' }
      throw Error('offline')
    },
  }
  await assert.rejects(db.deliver(key, fake), /offline/)
  assert.ok(db.pending(key))
  assert.equal(await db.deliver(key, fake), 'confirmed')
  assert.equal(writes, 1)
  assert.equal(db.pending(key), undefined)
})

test('conflict before delivery never writes', async () => {
  const db = fixture()
  db.edit(key, 'a', { priority: null })
  assert.equal(await db.deliver(key, { get: async () => ({ ...original, revision: 'b' }) }), 'conflict')
  assert.ok(db.pending(key))
})

test('incremental sync preserves untouched rows, rejects late deltas and reconciles transfers', () => {
  const db = new Store(':memory:')
  const list = 'owner/repo/issues'
  const one = { ...original, number: 1 }
  const two = { ...one, number: 2 }
  db.remember(list, 1, [one])
  assert.deepEqual(db.cached(list).data, [one])
  db.applyIssues(list, 2, [one, two])
  const changed = { ...one, title: 'Updated' }
  db.applyIssues(list, 4, [changed], 2)
  db.applyIssues(list, 3, [one], 2)
  assert.deepEqual(db.cached(list).data, [changed, two])
  db.applyIssues(list, 5, [changed])
  assert.throws(() => db.applyIssues(list, 6, [two], 2), /changed/)
  assert.deepEqual(db.cached(list).data, [changed])
  db.db.close()
})
