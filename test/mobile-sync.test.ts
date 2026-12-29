import test from 'node:test'
import assert from 'node:assert/strict'
import { issueTree } from '../src/issues.ts'
import { readMobile } from '../src/mobileData.ts'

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
  const read = (db, action, body = undefined) => readMobile(db, '42', get, action, body)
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

test('a slow sub-issue response does not delay the comment request or expose partial details', async () => {
  const children = Promise.withResolvers()
  const seen = []
  const db = device()
  const get = async (path) => {
    seen.push(path)
    if (path.endsWith('/issues/7')) return { ...issue, comments: 1, sub_issues_summary: { total: 1 } }
    if (path.includes('/sub_issues')) return children.promise
    return [{ body: 'Update', html_url: 'https://github.com/team/private/issues/7#comment' }]
  }
  const path = 'get?repo=team/private&number=7&mode='
  const loading = readMobile(db, '42', get, path + 'refresh')
  assert.equal(await readMobile(db, '42', get, path + 'cache'), null)
  assert.ok(seen.some((url) => url.includes('/comments?')))
  children.resolve([{ ...issue, number: 8 }])
  const { data } = await loading
  assert.equal(data.items[0].number, 8)
  assert.equal(data.comments.length, 1)
})

test('a visible list refresh includes boundary edits and keeps unchanged issues offline', async () => {
  const db = device()
  const url = 'search?repo=' + repo + '&mode=refresh'
  const updated_at = '2026-12-20T01:00:00Z'
  await readMobile(
    db,
    '42',
    async () => [
      { ...issue, updated_at },
      { ...issue, updated_at, number: 8 },
    ],
    url,
  )
  const result = await readMobile(
    db,
    '42',
    async (path) => {
      assert.match(decodeURIComponent(path), /since=2026-12-20T00:59:59/)
      return [{ ...issue, updated_at, title: 'Same second' }]
    },
    url,
  )
  assert.deepEqual(
    result.data.map((i) => i.title),
    ['Same second', issue.title],
  )
  assert.equal((await readMobile(db, '42', null, url.replace('refresh', 'cache'))).data.length, 2)
})

test('a new sub-issue refreshes its unchanged parent but stays out of the default list', async () => {
  const db = device()
  const path = 'search?repo=' + repo + '&mode=refresh'
  const parent = { ...issue, html_url: 'https://github.com/' + repo + '/issues/7', updated_at: '2026-12-20T01:00:00Z' }
  await readMobile(db, '42', async () => [parent], path)
  const child = {
    ...parent,
    number: 8,
    html_url: 'https://github.com/' + repo + '/issues/8',
    updated_at: '2026-12-20T02:00:00Z',
    parent_issue_url: parent.repository_url + '/issues/7',
    status: { name: 'In review' },
  }
  const result = await readMobile(
    db,
    '42',
    async (url) => (url.endsWith('/issues/7') ? { ...parent, sub_issues_summary: { total: 1 } } : [child]),
    path,
  )
  assert.deepEqual(
    result.data.map((r) => [r.number, r.children]),
    [[7, 1]],
  )
  const cached = await readMobile(db, '42', null, path.replace('refresh', 'cache') + '&tree=1')
  const tree = issueTree(cached.data)
  assert.deepEqual(tree.roots, result.data)
  assert.deepEqual(tree.children.get(parent.html_url).map(i => [i.number, i.githubStatus]), [[8, 'In review']])
  const found = await readMobile(db, '42', null, path.replace('refresh', 'cache') + '&query=%238')
  assert.equal(found.data[0].githubStatus, 'In review')
})

test('a late parent read cannot advance the issue cursor past other edits', async () => {
  const db = device()
  const path = 'search?repo=' + repo + '&mode=refresh'
  const parent = { ...issue, updated_at: '2026-12-20T01:00:00Z' }
  await readMobile(db, '42', async () => [parent], path)
  const child = {
    ...parent,
    number: 8,
    updated_at: '2026-12-20T02:00:00Z',
    parent_issue_url: parent.repository_url + '/issues/7',
  }
  await readMobile(
    db,
    '42',
    async (url) =>
      url.endsWith('/issues/7')
        ? { ...parent, updated_at: '2026-12-20T03:00:00Z', sub_issues_summary: { total: 1 } }
        : [child],
    path,
  )
  await readMobile(
    db,
    '42',
    async (url) => {
      assert.match(decodeURIComponent(url), /since=2026-12-20T01:59:59/)
      return []
    },
    path,
  )
})
