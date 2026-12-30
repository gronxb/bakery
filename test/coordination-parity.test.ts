import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { dashboard, previewLimit } from '../coordinator.ts'
import { openPulls, orderPulls } from '../delivery.ts'
import { reservations } from '../queue.ts'
import { ticket, search } from '../src/issues.ts'
import { frame } from '../swarm.ts'

const repo = 'org/repo'
const authority = 'local-coordinator-only'
const delivery = {
  branch: 'main',
  main: { sha: 'base', state: 'passed', problems: [], count: 1 },
  pulls: [],
  truncated: false,
}

function issue(number: number, path: string) {
  return ticket({
    number,
    title: 'Issue ' + number,
    url: 'https://github.com/' + repo + '/issues/' + number,
    repository: { nameWithOwner: repo },
    state: 'OPEN',
    updatedAt: 'r1',
    labels: { nodes: [{ name: 'bakery:ready' }] },
    assignees: { nodes: [] },
    subIssues: { totalCount: 0 },
    body: '```bakery\n' + JSON.stringify({ paths: [path] }) + '\n```',
  })
}

async function pullSnapshot(incomplete: boolean) {
  const linked = {
    number: 42,
    headRefOid: 'head',
    baseRefOid: 'base',
    baseRefName: 'main',
    headRefName: 'feature',
    isDraft: false,
    commits: { nodes: [] },
    labels: { nodes: [] },
    closingIssuesReferences: {
      pageInfo: { hasNextPage: incomplete },
      nodes: [{ number: 3, repository: { nameWithOwner: repo } }],
    },
  }
  const { rows, truncated } = await openPulls(assert.fail, repo, async () => ({
    pullRequests: { nodes: [linked], pageInfo: { hasNextPage: false } },
  }))
  return { ...delivery, pulls: orderPulls(rows, delivery.branch), truncated }
}

test('a new PR covering a sibling issue invalidates only the overlapping reservation', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = reservations(db, repo)
  const rows = [issue(1, 'src/a'), issue(2, 'docs'), issue(3, 'src')]
  for (const i of rows.slice(0, 2))
    queue.claim(rows, i.number, 'agent-' + i.number, 'request-' + i.number, i.revision, i.scope)

  const claims = queue.list()
  const before = dashboard(repo, authority, delivery, rows, claims, 16)
  assert.ok(before.reservations.every((claim) => !claim.conflicted))
  const after = dashboard(repo, authority, await pullSnapshot(false), rows, claims, 16)
  const conflicts = after.reservations.filter((claim) => claim.conflicted)
  assert.deepEqual(
    conflicts.map((claim) => claim.number),
    [1],
  )
  assert.ok(after.reservations.some((claim) => claim.number === 2 && !claim.conflicted))
})

test('16 independent issues fill the desktop preview and the 16-slot MCP wave in the same order', () => {
  const rows = Array.from({ length: 16 }, (_, i) => issue(i + 1, 'src/task-' + i))
  const preview = frame(dashboard(repo, authority, delivery, rows, [], previewLimit), 16)
  const mcp = frame(dashboard(repo, authority, delivery, rows, [], 16), 16)
  assert.deepEqual(
    preview.briefs.map((b) => b.kind === 'candidate' && b.number),
    rows.map((i) => i.number),
  )
  assert.deepEqual(preview.briefs, mcp.briefs)
})

test('incomplete closing links hold even independent work until a complete refresh', async () => {
  const rows = [issue(1, 'docs'), issue(3, 'src')]
  const board = dashboard(repo, authority, await pullSnapshot(true), rows, [], 16)
  assert.equal(board.truncated, true)
  assert.deepEqual(board.ready, [])
  assert.equal(board.held.find((item) => item.number === 1)?.reason, 'verify_pr_links')
  assert.ok(frame(board, 16).briefs.every((brief) => brief.kind !== 'candidate'))
  const complete = dashboard(repo, authority, await pullSnapshot(false), rows, [], 16)
  assert.deepEqual(
    complete.ready.map((i) => i.number),
    [1],
  )
})

import { inspections } from '../inspection.ts'

test('two leads inspect once, hand off evidence and reopen only the changed revision', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = inspections(db, repo)
  const live = await pullSnapshot(false)
  const plan = () => dashboard(repo, authority, live, [], [], previewLimit, store.list())
  const brief = frame(plan(), 1).briefs[0]
  assert.ok(brief.kind === 'inspect_pull' && brief.claimRequired)
  const pair = { number: brief.number, head: brief.head, base: brief.base }
  const mine = store.claim({ ...pair, owner: 'reviewer', requestId: '1' }, pair)
  assert.deepEqual(frame(plan(), 1).briefs, [])
  assert.throws(() => store.claim({ ...pair, owner: 'other', requestId: '2' }, pair), /reserved/)
  store.finish(
    { number: pair.number, stopped: true, outcome: 'blocked', evidence: 'mac failure', fence: mine.fence },
    pair,
  )
  assert.equal(plan().pulls[0].inspection.evidence, 'mac failure')
  assert.equal(plan().canMerge, false)
  assert.deepEqual(frame(plan(), 1).briefs, [])
  live.pulls[0].head = 'new'
  assert.equal(plan().pulls[0].inspection, null)
  assert.equal(frame(plan(), 1).briefs.length, 1)
})

test('native sub-issues stay searchable and only independent leaves can be reserved', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = reservations(db, repo)
  const parent = { ...issue(1, 'src'), children: 2 }
  const rows = [
    parent,
    ...[2, 3].map((n) => ({
      ...issue(n, 'src/' + n),
      parent: { number: 1, url: parent.url, repository: { nameWithOwner: repo } },
    })),
  ]
  assert.deepEqual(
    search(rows).map((r) => r.number),
    [1],
  )
  assert.deepEqual(
    search(rows, '#2').map((r) => r.number),
    [2],
  )
  const board = dashboard(repo, authority, delivery, rows, [], 16)
  assert.deepEqual(
    board.ready.map((r) => r.number),
    [2, 3],
  )
  assert.equal(board.held[0].reason, 'split_into_children')
  assert.throws(() => queue.claim(rows, 1, 'a', 'parent', parent.revision, parent.scope), /unavailable/)
  for (const row of board.ready)
    queue.claim(rows, row.number, 'worker-' + row.number, 'id-' + row.number, row.revision, row.scope)
  assert.equal(queue.list().length, 2)
})

test('an unscoped parent with an open PR holds only files the PR changes, including later pages', async () => {
  const pulled = await openPulls(assert.fail, repo, async (_, cursor) => {
    const files = {
      nodes: [{ path: cursor ? 'src/b.ts' : 'src/a.ts' }],
      pageInfo: { hasNextPage: !cursor, endCursor: cursor ? null : 'next' },
    }
    const node = {
      number: 501,
      headRefOid: 'head',
      baseRefOid: 'base',
      changedFiles: 2,
      files,
      labels: { nodes: [] },
      commits: { nodes: [] },
      closingIssuesReferences: {
        pageInfo: { hasNextPage: false },
        nodes: [{ number: 1, repository: { nameWithOwner: repo } }],
      },
    }
    return cursor
      ? { pullRequest: node }
      : { pullRequests: { nodes: [node], pageInfo: { hasNextPage: false } } }
  })
  const rows = [
    {
      ...issue(1, 'src'),
      scope: undefined,
      workflow: 'unplanned' as const,
      group: 'Active' as const,
      stage: 'In Progress',
    },
    issue(2, 'docs'),
    issue(3, 'src/b.ts'),
  ]
  const board = dashboard(
    repo,
    authority,
    { ...delivery, pulls: orderPulls(pulled.rows, 'main') },
    rows,
    [],
    16,
  )
  assert.deepEqual(
    board.ready.map((i) => i.number),
    [2],
  )
  assert.deepEqual(
    board.held.map((i) => i.reason),
    ['PR #501', 'Check overlap with PR #501'],
  )
})

test('native status prevents a stale ready label from dispatching work twice', () => {
  const rows = ['Draft', 'Backlog', 'Todo', 'In progress', 'In review'].map((name, i) =>
    ticket({
      number: i + 1,
      title: name,
      url: 'issue/' + i,
      repository: { nameWithOwner: repo },
      state: 'OPEN',
      status: { name },
      labels: { nodes: [{ name: 'bakery:ready' }] },
      assignees: { nodes: [] },
      subIssues: { totalCount: 0 },
      body: '```bakery\n' + JSON.stringify({ paths: ['file' + i] }) + '\n```',
    }),
  )
  const board = dashboard(repo, authority, delivery, rows, [], 16)
  assert.deepEqual(
    board.ready.map((i) => i.githubStatus),
    ['Todo'],
  )
  assert.deepEqual(
    rows.map((i) => i.group),
    ['Open', 'Open', 'Open', 'Active', 'Active'],
  )
})

test('a file collision does not reserve every other file in an idle issue', async () => {
  const idle = issue(1, 'a')
  idle.scope.paths.push('b')
  const snapshot = await pullSnapshot(false)
  snapshot.pulls[0].files = ['a']
  snapshot.pulls[0].issues = []
  const board = dashboard(repo, authority, snapshot, [idle, issue(2, 'b')], [], 16)
  assert.deepEqual(
    board.ready.map((i) => i.number),
    [2],
  )
})

test('active workflow labels protect paths even if GitHub still shows Backlog', () => {
  for (const workflow of ['running', 'review'] as const) {
    const busy = { ...issue(1, 'src'), workflow, stage: 'Backlog', githubStatus: 'Backlog' }
    assert.deepEqual(dashboard(repo, authority, delivery, [busy, issue(2, 'src/file')], [], 16).ready, [])
  }
})

test('zero open items requires complete live evidence, healthy main and no coordinator work',()=>{
  const team={activeCandidateChecks:0,maxActive:null,roster:[],checks:[],work:[],awaitingMain:[],canMerge:false,canApprove:false}
  const board=dashboard(repo,authority,delivery,[],[],4,[],team)
  assert.equal(frame(board,4).next,'complete')
  assert.notEqual(dashboard(repo,'recommendation-only',delivery,[],[],4).next,'complete')
  assert.notEqual(dashboard(repo,authority,{...delivery,truncated:true},[],[],4,[],team).next,'complete')
  assert.notEqual(dashboard(repo,authority,{...delivery,main:{...delivery.main,state:'failed'}},[],[],4,[],team).next,'complete')
  const blocked=dashboard(repo,authority,delivery,[{...issue(1,'src'),workflow:'blocked'}],[],4,[],team)
  assert.equal(blocked.progress.ready,0)
  assert.equal(blocked.progress.issues,1)
  assert.notEqual(blocked.next,'complete')
  const db=new DatabaseSync(':memory:')
  const item=issue(1,'src')
  const job=reservations(db,repo).claim([item],1,'one','id','r1',item.scope)
  assert.equal(dashboard(repo,authority,delivery,[],[job],4,[],team).next,'monitor_workers')
  db.close()
})

test('a follow-up opened between the issue scan and last PR closing prevents a false empty snapshot',async()=>{
  const {confirmEmpty}=await import('../coordinator.ts')
  const counts={issues:{totalCount:1},pullRequests:{totalCount:0},defaultBranchRef:{target:{oid:'old'}}}
  const query=async(fields:string)=>{
    assert.match(fields,/issues\(states:OPEN/)
    assert.match(fields,/pullRequests\(states:OPEN/)
    return counts
  }
  await assert.rejects(confirmEmpty(query,'old'),/Repository changed/)
  counts.issues.totalCount=0
  await assert.rejects(confirmEmpty(query,'new'),/Repository changed/)
  counts.pullRequests.totalCount=1
  await assert.rejects(confirmEmpty(query,'old'),/Repository changed/)
  counts.pullRequests.totalCount=0
  await confirmEmpty(query,'old')
})
