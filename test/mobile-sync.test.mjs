import test from 'node:test'
import assert from 'node:assert/strict'
import { readMobile } from '../src/mobileData.mjs'

const repo = 'team/private'
const issue = {
  number: 7,
  title: 'Private work',
  state: 'open',
  updated_at: 'r1',
  repository_url: 'https://api.github.com/repos/' + repo,
  labels: [],
  assignees: [],
}
function device() {
  const records = new Map()
  return { read: (key) => records.get(key), write: (key, value) => records.set(key, value) }
}

test('GitHub App picker follows installations and skips suspended installs, disabled issues and duplicates', async () => {
  const db = device()
  const get = async (path) => {
    if (path.startsWith('user/installations?'))
      return { installations: [{ id: 1 }, { id: 2, suspended_at: 'today' }] }
    assert.match(path, /^user\/installations\/1\/repositories/)
    const row = { full_name: repo, has_issues: true, private: true }
    return {
      repositories: path.endsWith('page=1')
        ? Array(100).fill(row)
        : [{ ...row, full_name: 'team/other' }, { has_issues: false }],
    }
  }
  const result = await readMobile(db, '42', get, 'repos?mode=refresh')
  assert.deepEqual(result.data, ['team/other', repo])
  assert.deepEqual(await readMobile(db, '42', null, 'repos?mode=cache'), result)
  assert.equal(await readMobile(db, '43', null, 'repos?mode=cache'), null)
  assert.deepEqual((await readMobile(db, null, null, 'repos?mode=cache')).data, [])
})

test('two devices converge on GitHub while only the original device sees its pending edit and conflict', async () => {
  const first = device(),
    second = device()
  let remote = issue
  const get = async (path) => {
    if (path.endsWith('/issues/7')) return remote
    assert.match(path, /state=all/)
    return [remote, { pull_request: {} }]
  }
  const read = (db, action, body) => readMobile(db, '42', get, action, body)
  const detail = 'get?repo=' + repo + '&number=7&mode=refresh'
  const list = 'search?repo=' + repo + '&mode=refresh'
  await read(first, detail)
  await read(first, 'update', { repo, number: 7, version: 'r1', patch: { title: 'My draft' } })
  assert.equal((await read(first, list)).data[0].sync, 'pending')
  assert.equal((await read(second, list)).data[0].title, issue.title)
  remote = { ...issue, title: 'Changed on GitHub', state: 'closed', updated_at: 'r2' }
  for (const db of [first, second]) {
    const { data } = await read(db, list)
    assert.equal(data.length, 1)
    assert.equal(data[0].group, 'Closed')
  }
  const draft = (await read(first, detail)).data
  assert.equal(draft.sync, 'conflict')
  assert.equal(draft.remoteTitle, remote.title)
  assert.equal((await read(second, detail)).data.title, remote.title)
  await assert.rejects(
    readMobile(
      first,
      '42',
      async () => {
        throw Error('offline')
      },
      detail,
    ),
    /offline/,
  )
  const cached = detail.replace('refresh', 'cache')
  assert.equal((await readMobile(first, '42', null, cached)).data.title, 'My draft')
  for (const account of [null, '43']) assert.equal(await readMobile(first, account, null, cached), null)
  assert.equal(
    (await read(first, 'discard', { repo, number: 7, version: draft.version })).data.title,
    remote.title,
  )
})
