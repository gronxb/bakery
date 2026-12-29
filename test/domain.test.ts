import test from 'node:test'
import assert from 'node:assert/strict'
import { issueTree } from '../src/issues.ts'
import { ticket, search } from '../domain.ts'
import { plan, repo } from '../migration/bake-native.ts'

function issue(number, labels = [], state = 'OPEN') {
  return {
    parent: undefined,
    number,
    title: 'Job ' + number,
    repository: { nameWithOwner: repo },
    state,
    url: 'issue/' + number,
    subIssues: { totalCount: 0 },
    labels: { nodes: labels.map((name) => ({ name })) },
    assignees: { nodes: [] },
  }
}

test('closed wins over labels, active is counted once and children remain searchable', () => {
  const rows = [
    issue(1, ['status:in-progress', 'P1']),
    issue(2, ['blocked', 'review']),
    issue(3, ['Todo']),
    issue(4, ['blocked'], 'CLOSED'),
    { ...issue(5), parent: { number: 3 } },
  ].map(ticket)
  assert.deepEqual(
    search(rows).map((t) => t.group),
    ['Active', 'Active', 'Open', 'Closed'],
  )
  assert.equal(rows[1].stage, 'Blocked')
  assert.equal(search(rows, 'P1')[0].number, 1)
  assert.equal(search(rows, 'Job 5')[0].parent.number, 3)
})

test('migration protects already linked, foreign, closed, ambiguous, duplicate and full destinations', () => {
  const issues = [
    351, 702, 738, 1158, 1159, 1160, 1161, 1162, 1163, 1164, 1165, 1166, 1167, 1168, 1170, 460, 532, 970,
  ].map((n) => issue(n))
  const find = (n) => issues.find((i) => i.number === n)
  const rows = [
    { id: 'F1', section: 'feed', n: 351, label: '**F1 · #1160** Job 702' },
    { id: 'F1.1', section: 'steps' },
    { id: 'F2', section: 'feed', n: 351, label: '**F2 · #1159 #1160** Other' },
  ]
  find(460).parent = find(1160)
  find(532).parent = find(1161)
  find(970).state = 'CLOSED'
  const { mapping } = plan(rows, issues)
  assert.deepEqual(
    Object.values(mapping).map((m) => m.status),
    ['already-linked', 'other-parent', 'closed', 'possible-duplicate', 'review-parent'],
  )
  assert.deepEqual(mapping.F1.conditions, ['F1.1'])
  find(460).parent = null
  find(1160).subIssues.totalCount = 100
  find(532).repository.nameWithOwner = 'another/project'
  const next = plan(rows, issues, mapping)
  assert.equal(next.mapping['issue-460'].status, 'full')
  assert.equal(next.mapping['issue-532'].status, 'missing-or-foreign')
  rows[0].label = '**F1 · #1161** Moved'
  assert.throws(() => plan(rows, issues, mapping), /Mapping changed/)
})

test('closed sub-issues retain their reason instead of counting every closure as done', () => {
  const items = ['COMPLETED', 'NOT_PLANNED', 'DUPLICATE'].map((stateReason, index) =>
    ticket({ ...issue(index + 1, [], 'CLOSED'), stateReason }),
  )
  assert.deepEqual(
    items.map((i) => i.stage),
    ['Done', 'Not planned', 'Duplicate'],
  )
  assert.ok(items.every((i) => i.group === 'Closed'))
})

test('inline expansion keeps closed descendants under their own parent and search flat', () => {
  const root = ticket(issue(1))
  const child = ticket({ ...issue(2), parent: { url: root.url } })
  const closed = ticket({ ...issue(3, [], 'CLOSED'), parent: { url: child.url } })
  const other = ticket({ ...issue(4), parent: { number: 1, url: 'other/1' } })
  const rows = [closed, other, child, root]
  const tree = issueTree(search(rows, '', undefined, true))
  assert.deepEqual(tree.roots, [root])
  assert.deepEqual(tree.children.get(root.url), [child])
  assert.deepEqual(tree.children.get(child.url), [closed])
  assert.deepEqual(search(rows, '#3', undefined, true), [closed])
})
