import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { implementationStep } from '../coordinator.ts'
import { reservations } from '../queue.ts'
import { ticket } from '../src/issues.ts'
import { installationReader } from '../installation.ts'

const config = { appId: 1, installationId: 2, repositoryId: 3, repo: 'org/project' }
const account = 'app-2-3'
const path = 'repos/org/project/issues'

test('an expired installation token renews once and repeats the same repository query', async () => {
  const refreshes: boolean[] = []
  const query = 'query Bakery {repository(owner:"org",name:"project"){name}}'
  const read = installationReader(config, async (refresh) => {
    refreshes.push(refresh)
    return refresh ? 'renewed' : 'old'
  }, async (url, init) => {
    assert.equal(String(url), 'https://api.github.com/graphql')
    assert.equal(init.redirect, 'error')
    assert.equal(init.body, JSON.stringify({ query }))
    return new Headers(init.headers).get('authorization') === 'Bearer renewed'
      ? Response.json({ name: 'project' }) : new Response(null, { status: 401 })
  })
  assert.deepEqual(await read({ account, path: 'graphql', query }), { name: 'project' })
  assert.deepEqual(refreshes, [false, true])
})

test('permission errors stop immediately and a rejected replacement never loops', async () => {
  for (const status of [403, 401]) {
    let attempts = 0
    const read = installationReader(config, async () => 'test', async () => {
      attempts++
      return new Response(null, { status })
    })
    await assert.rejects(read({ account, path }), new RegExp(String(status)))
    assert.equal(attempts, status === 403 ? 1 : 2)
  }
})

test('wrong repository, account or write attempts do not request an installation grant', async () => {
  let grants = 0
  const read = installationReader(config, async () => { grants++; return 'test' })
  assert.equal((await read({ action: 'status', repo: 'Org/Project' })).id, account)
  await assert.rejects(read({ action: 'status', repo: 'org/other' }))
  await assert.rejects(read({ account: 'personal', path }))
  await assert.rejects(read({ account, path: 'repos/org/project/../other' }))
  await assert.rejects(read({ account, path: 'graphql', query: 'mutation { change }' }))
  await assert.rejects(read({ account, path, ...{ label: '{}' } }))
  assert.equal(grants, 0)
})

test('an installation reservation keeps its fence but never authorizes implementation', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const jobs = reservations(db, config.repo)
    const row = ticket({
      number: 7, url: 'issue/7', title: 'Fix sorting', repository: { nameWithOwner: config.repo },
      updatedAt: 'r1', state: 'OPEN', labels: { nodes: [{ name: 'bakery:ready' }] },
      assignees: { nodes: [] }, subIssues: { totalCount: 0 },
      body: '```bakery\n{"paths":["src/sort.ts"]}\n```',
    })
    const claim = jobs.claim([row], 7, 'alice', 'request', 'r1', row.scope)
    const held = { ...implementationStep(true), claim }
    assert.equal(held.next, 'reserved')
    assert.equal(held.canStart, false)
    assert.equal(jobs.claim([row], 7, 'alice', 'request', 'r1', row.scope).fence, held.claim.fence)
    assert.throws(() => jobs.claim([row], 7, 'bob', 'second', 'r1', row.scope))
    assert.equal(implementationStep(false).next, 'implement')
  } finally {
    db.close()
  }
})

test('installationReader exposes trainExecution opt-in on status without enabling directLanding', async () => {
  const trainOnly = installationReader(
    { appId: 1, installationId: 2, repositoryId: 3, repo: 'acme/widget', trainExecution: true },
    async () => 'token',
    async () => new Response('{}'),
  )
  const status = await trainOnly({ action: 'status', repo: 'acme/widget' })
  assert.deepEqual(status, {
    id: 'app-2-3',
    login: 'GitHub App',
    readOnly: true,
    trainExecution: true,
  })
})
