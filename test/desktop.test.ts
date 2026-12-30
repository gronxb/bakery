import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installSkill, skillInstalled } from '../skill.ts'
import { updatePriority } from '../priority.ts'

const repo = 'org/project'
const request = { repo, number: 14, account: '1', revision: 'v1', priority: 'P0', previous: 'Priority: P3' }
function fixture() {
  const labels = new Set(['Priority: P3', 'bug', 'bakery:ready'])
  const issue = {
    state: 'open',
    number: 14,
    updated_at: 'v1',
    repository_url: 'https://api.github.com/repos/' + repo,
  }
  const calls: string[] = []
  const client = {
    confirm: async () => true,
    names: async () => new Set(['p0']),
    get: async () => ({ ...issue, labels: Array.from(labels, (name) => ({ name })) }),
    add: async (path: string, body: { labels: string[] }) => {
      assert.equal(path, 'repos/org/project/issues/14/labels')
      calls.push('add')
      labels.add(body.labels[0])
    },
    remove: async (path: string, name: string) => {
      calls.push('remove')
      labels.delete(name)
    },
  }
  return { labels, client, calls, issue }
}

test('a confirmed promotion changes only the priority and a retry is idempotent', async () => {
  const { client, labels, calls } = fixture()
  await updatePriority(request, repo, client)
  await updatePriority(request, repo, client)
  assert.deepEqual(calls, ['add', 'remove'])
  assert.deepEqual([...labels], ['bug', 'bakery:ready', 'P0'])
})
test('a cancelled drop, another repository, changed priority and stale revision never write', async () => {
  const { client, labels, calls, issue } = fixture()
  await updatePriority(request, repo, { ...client, confirm: async () => false })
  await assert.rejects(updatePriority(request, 'other/repo', client), /disabled/)
  labels.delete(request.previous)
  await assert.rejects(updatePriority(request, repo, client), /changed/)
  labels.add(request.previous)
  issue.updated_at = 'v2'
  await assert.rejects(updatePriority(request, repo, client), /changed/)
  assert.deepEqual(calls, [])
})
test('skill setup is repeatable and cannot overwrite another installation', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'bakery-skill-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const swarm = join(home, 'skills', 'bakery-swarm')
  const triage = join(home, 'skills', 'bakery-triage')
  assert.equal(skillInstalled(home), false)
  installSkill(home)
  assert.equal(skillInstalled(home), true)
  installSkill(home)
  assert.equal(realpathSync(swarm), realpathSync('skills/bakery-swarm'))
  assert.equal(realpathSync(triage), realpathSync('skills/bakery-triage'))
  rmSync(swarm)
  symlinkSync(home, swarm, 'junction')
  assert.equal(skillInstalled(home), false)
  assert.throws(() => installSkill(home), /Nothing was replaced/)
  assert.equal(realpathSync(swarm), realpathSync(home))
})

test('a second drop cannot race a pending confirmation and an interrupted replacement can be reconciled', async () => {
  const { client, labels, calls } = fixture()
  const interrupt = updatePriority(request, repo, {
    ...client,
    remove: async () => {
      throw Error('disconnected')
    },
  })
  await assert.rejects(updatePriority({ ...request, priority: 'P1' }, repo, client), /already/)
  await assert.rejects(interrupt, /disconnected/)
  assert.ok(labels.has('P0') && labels.has('Priority: P3'))
  await assert.rejects(updatePriority(request, repo, client), /changed/)
  await updatePriority({ ...request, previous: 'P0 / Priority: P3' }, repo, client)
  assert.deepEqual([...labels], ['bug', 'bakery:ready', 'P0'])
  assert.deepEqual(calls, ['add', 'remove'])
})
