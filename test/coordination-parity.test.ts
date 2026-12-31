import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { dashboard, previewLimit, type DirectSnapshot } from '../coordinator.ts'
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
  counts.pullRequests.totalCount = 0
  await confirmEmpty(query, 'old')
})

import { candidates } from '../candidates.ts'
import { fleetSlots } from '../fleet.ts'
import {
  activeCheckForAgent,
  batchPositionLabel,
  buildLoopColumns,
  factoryHealth,
  fleetAlerts,
  formatHeldMeta,
  gateCells,
  groupSlotsByMachine,
  hasDirectActivity,
  humanBatchStatus,
  humanWaitReason,
  machineGroupNames,
  parallelWorkItems,
  predictedNextAssignments,
  queueOverview,
  slotActivityLabel,
  slotTone,
} from '../src/fleetView.ts'

test('dashboard exposes direct merge queue, fleet slots and UI helpers without leaking secrets or false completion', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = candidates(db, repo)
  const jobs = reservations(db, repo)
  const slots = fleetSlots(db, repo)
  const boat = slots.enroll({ name: 'boat-1', roles: ['build', 'linux'] })
  const win = slots.enroll({ name: 'win-1', roles: ['windows'], device: 'n-win-secret', withToken: false })
  const mac = slots.enroll({ name: 'mac-1', roles: ['macos'], device: 'n-mac-secret', withToken: false })
  const rows = [issue(1, 'src/a'), issue(2, 'src/b')]
  const claim1 = jobs.claim(rows, 1, boat.slot, '11111111-1111-4111-8111-111111111111', 'r1', rows[0].scope)
  const claim2 = jobs.claim(rows, 2, 'builder2@' + '99999999-9999-4999-8999-999999999999', '11111111-1111-4111-8111-111111111112', 'r1', rows[1].scope)
  const sha = 'a'.repeat(40)
  const sha2 = 'b'.repeat(40)
  const cid1 = queue.submit(claim1, sha, 'base')
  const cid2 = queue.submit(claim2, sha2, 'base')
  const batch = queue.stageBatch({ candidateIds: [cid1, cid2], parent: 'base', head: sha, commits: { [cid1]: sha, [cid2]: sha2 }, core: false })
  const winCheck = queue.take(win.slot, '22222222-2222-4222-8222-222222222222', ['windows'])
  const macCheck = queue.take(mac.slot, '22222222-2222-4222-8222-222222222223', ['macos'])
  assert.ok(winCheck && macCheck)

  const buildDirect = () => {
    const listed = slots.list().map(({ device, ...visible }) => visible)
    return {
      ...queue.status(),
      metrics: queue.metrics(listed.filter((s) => !s.revoked).map((s) => s.roles)),
      slots: listed,
    }
  }
  const emptyTeam = {
    activeCandidateChecks: 2,
    maxActive: null,
    roster: [],
    checks: [],
    work: [],
    awaitingMain: [],
    canMerge: false,
    canApprove: false,
  }
  const direct = buildDirect()
  const board = dashboard(repo, authority, delivery, [], [], 4, [], emptyTeam, [], direct)
  assert.equal(board.next, 'monitor_workers')
  assert.ok(hasDirectActivity(board.direct))
  assert.ok(!JSON.stringify(board).includes(boat.token!))
  assert.ok(!JSON.stringify(board).includes(winCheck.fence))
  assert.ok(!JSON.stringify(board).includes('n-win-secret'))

  assert.equal(batchPositionLabel(board.direct!.batches[0], 'base', 0, board.direct!.batches), 'Front')
  assert.equal(batchPositionLabel(board.direct!.batches[0], 'moved-main', 0, board.direct!.batches), 'Stale · restage')
  assert.deepEqual(
    gateCells(board.direct!.batches[0]).map((c) => [c.gate, c.state]),
    [
      ['review', 'waiting'],
      ['linux', 'waiting'],
      ['macos', 'active'],
      ['windows', 'active'],
    ],
  )
  assert.equal(activeCheckForAgent(board.direct, win.slot)?.gate, 'windows')
  assert.equal(slotActivityLabel(direct.slots.find((s) => s.slot === win.slot)!, direct), 'windows · #1, #2')
  assert.deepEqual(formatHeldMeta('candidate ' + sha, 'candidate/' + cid1), {
    reason: 'Merge queue · aaaaaaaa',
    owner: '',
  })

  // Expired check shows reconcile state in gateCells and Confirm stop on slot.
  t.mock.timers.tick(901000)
  const expiredDirect = buildDirect()
  assert.equal(gateCells(expiredDirect.batches[0]).find((c) => c.gate === 'macos')?.state, 'reconcile')
  assert.equal(
    slotActivityLabel(expiredDirect.slots.find((s) => s.slot === mac.slot)!, expiredDirect),
    'Confirm stop · macos · #1, #2',
  )

  // Revoking a slot without --release-stopped keeps Confirm stop visible instead of hiding behind "Revoked".
  slots.revoke(mac.slot, false)
  const revokedBusy = buildDirect()
  assert.equal(
    slotActivityLabel(revokedBusy.slots.find((s) => s.slot === mac.slot)!, revokedBusy),
    'Revoked · Confirm stop',
  )

  // Bisecting Batch 1 while mac-1 still holds an active check surfaces staleChecks so mac-1 still shows Confirm stop!
  queue.report(win.slot, winCheck.fence, sha, 'released', 0, 'stop')
  const winFresh = queue.take(win.slot, '22222222-2222-4222-8222-222222222224', ['windows'])
  assert.ok(winFresh)
  queue.report(win.slot, winFresh.fence, sha, 'blocked', 1, 'windows failed')
  const blockedDirect = buildDirect()
  assert.equal(batchPositionLabel(blockedDirect.batches[0], 'base', 0, blockedDirect.batches), 'Bisecting')
  queue.bisect(batch.id)
  const bisectedDirect = buildDirect()
  assert.equal(bisectedDirect.staleChecks.length, 1)
  assert.equal(activeCheckForAgent(bisectedDirect, mac.slot)?.reconcile, true)
  assert.equal(
    slotActivityLabel(bisectedDirect.slots.find((s) => s.slot === mac.slot)!, bisectedDirect),
    'Revoked · Confirm stop',
  )

  // Ready-to-land bisect batch displays "Bisect · Ready to land" (not just "Bisect").
  const readyBisect = {
    ...blockedDirect.batches[0],
    blockReason: undefined,
    bisectOf: batch.id,
    missing: [],
    parent: 'base',
  }
  assert.equal(batchPositionLabel(readyBisect, 'base', 0, [readyBisect]), 'Bisect · Ready to land')
  assert.equal(humanBatchStatus(readyBisect, 'base', 0, [readyBisect]), 'All 4 gates passed · ready to land on main')

  // Human-readable cockpit helpers: real titles, exclude synthetic candidate/ locks, preserve IDs, detect fleet alerts.
  const rowsFull = [issue(1, 'src/a'), issue(2, 'src/b'), issue(3, 'src/c'), issue(4, 'src/d')]
  const activeBuilder = jobs.claim(rowsFull, 3, boat.slot, '33333333-3333-4333-8333-333333333333', 'r1', rowsFull[2].scope)
  assert.ok(activeBuilder)
  const fullBoard = dashboard(
    repo,
    authority,
    delivery,
    rowsFull,
    jobs.list(),
    4,
    [],
    emptyTeam,
    [],
    buildDirect(),
  ) as Extract<typeof board, { stale: false }>

  const items = parallelWorkItems(fullBoard, 100000)
  // Synthetic candidate/<id> locks for issues #1/#2 must NEVER appear as active builders.
  assert.ok(!items.some((i) => i.worker.startsWith('candidate/')))
  // Issue #3 is the only real builder, plus win & mac active verifications on batch (#1, #2).
  assert.equal(items.filter((i) => i.kind === 'build').length, 1)
  assert.equal(items.find((i) => i.kind === 'build')?.title, 'Issue 3')
  assert.equal(items.find((i) => i.kind === 'verify')?.title, 'Issue 1 (+1 more)')

  // Alerts detect missing Review gate (0 slots), single-slot build+linux self-review hazard, and blocked batches before bisect.
  const alerts = fleetAlerts(fullBoard, repo, 100000)
  assert.ok(alerts.some((a) => a.id === 'missing-gate-review'))
  assert.ok(alerts.some((a) => a.id === 'single-slot-deadlock-linux'))
  const blockedBatchBoard = {
    ...fullBoard,
    direct: blockedDirect,
  }
  assert.ok(fleetAlerts(blockedBatchBoard, repo, 100000).some((a) => a.id === 'blocked-batches'))

  // Expired builder lease triggers Confirm stop in both parallelWorkItems and groupSlotsByMachine.
  const futureExpired = Date.now() + 950000
  const expiredOverview = queueOverview(fullBoard, futureExpired)
  assert.equal(expiredOverview.needsStop > 0, true)
  const groupedExpired = groupSlotsByMachine(fullBoard, futureExpired)
  const boatGroup = groupedExpired.groups.find((g) => g.machine === 'boat-1')
  assert.ok(boatGroup?.slots.some((s) => s.needsStop && s.activity.includes('Confirm stop')))

  // machineGroupNames keeps singleton numbered names (win-11) intact while grouping multi-slot pools (mac-1..2).
  const multiSlots = [
    { slot: 'win-11@' + '11111111-1111-4111-8111-111111111111' },
    { slot: 'mac-1@' + '11111111-1111-4111-8111-111111111112' },
    { slot: 'mac-2@' + '11111111-1111-4111-8111-111111111113' },
  ] as DirectSnapshot['slots']
  const mappedNames = machineGroupNames(multiSlots)
  assert.equal(mappedNames.get(multiSlots[0].slot), 'win-11')
  assert.equal(mappedNames.get(multiSlots[1].slot), 'mac')
  assert.equal(mappedNames.get(multiSlots[2].slot), 'mac')

  // predictedNextAssignments shows finish-first read-only preview: waiting batch gates first, then ready issues.
  const preBisectBoard = dashboard(
    repo,
    authority,
    delivery,
    rowsFull,
    jobs.list(),
    4,
    [],
    emptyTeam,
    [],
    direct,
  ) as Extract<typeof board, { stale: false }>
  const nextPreds = predictedNextAssignments(preBisectBoard, Date.now(), 6)
  assert.equal(nextPreds[0].kind, 'verify')
  assert.equal(nextPreds[0].action, 'Review')
  // boat-1 authored issue #1 in this batch and must NEVER be predicted to self-verify Linux on its own batch!
  const linuxPred = nextPreds.find((p) => p.kind === 'verify' && p.action === 'Verify Linux')
  assert.equal(linuxPred?.assignee, 'Next free Linux slot')
  assert.ok(nextPreds.some((p) => p.kind === 'build' && p.refLabel === '#4'))

  // humanWaitReason preserves concrete #issue and PR # numbers.
  assert.equal(humanWaitReason('dependency #42'), 'Waiting on #42')
  assert.equal(humanWaitReason('scope #14'), 'Overlaps files with #14')
  assert.equal(humanWaitReason('PR #5'), 'Linked PR #5 in progress')
  assert.equal(humanWaitReason('claimed', 'mac-1@uuid'), 'Being built by mac-1')
  assert.equal(humanWaitReason('confirm_worker_stopped', 'mac-1@uuid'), 'Lease expired · confirm mac-1 stopped')
  assert.equal(humanWaitReason('declare_scope'), 'Add file scope & bakery:ready to run in parallel')
  assert.equal(humanWaitReason('candidate ' + sha, 'candidate/' + cid1), 'In merge queue (verifying to land)')

  // Software Factory helpers: deterministic slotTone, 5-column buildLoopColumns, and unified factoryHealth.
  assert.equal(slotTone('macmini-1').bg, '#22c55e')
  assert.equal(slotTone('win-builder-2').bg, '#eab308')
  assert.equal(slotTone('boat-linux-1').bg, '#3b82f6')
  assert.equal(slotTone('macbook-air-1').bg, '#a855f7')
  assert.equal(slotTone('custom-node').bg, slotTone('custom-node').bg)

  const loopCols = buildLoopColumns(preBisectBoard, repo, Date.now())
  assert.ok(loopCols.planned.some((c) => c.refLabel === '#4'))
  assert.equal(loopCols.building.length, 1)
  assert.equal(loopCols.building[0].refLabel, '#3')
  assert.equal(loopCols.building[0].progress, undefined)
  assert.ok(!loopCols.building.some((c) => c.worker.startsWith('candidate/')))
  assert.equal(loopCols.proving.length, 1)
  assert.equal(loopCols.proving[0].gates?.length, 4)
  assert.ok(loopCols.needsYou.some((c) => c.title.includes('Review')))
  assert.equal(loopCols.merged.length, 1)
  assert.equal(loopCols.merged[0].refLabel, 'main')
  assert.equal(loopCols.merged[0].workerState, 'done')

  // Failing main tip fallback must be workerState 'warn' (never false-green 'done') and factoryHealth must warn.
  const failingMainBoard = {
    ...preBisectBoard,
    main: { ...preBisectBoard.main, state: 'failed' as const },
  }
  const failingMainCols = buildLoopColumns(failingMainBoard, repo, Date.now())
  assert.equal(failingMainCols.merged[0].workerState, 'warn')
  assert.equal(factoryHealth(failingMainBoard, repo, Date.now()).tone, 'warn')

  // Active PR workers appear in Proving (never silently dropped while counted in overview.running).
  const prWorkBoard = {
    ...preBisectBoard,
    team: {
      ...preBisectBoard.team,
      checks: [
        {
          number: 77,
          check: 'macos-host',
          head: sha,
          base: 'base',
          agent: 'mac-2@uuid',
          expires: Date.now() + 60000,
          outcome: 'active' as const,
        },
      ],
    },
  }
  const prCols = buildLoopColumns(prWorkBoard, repo, Date.now())
  assert.ok(prCols.proving.some((c) => c.refLabel === 'PR #77'))

  // >=12 waiting batch gates must NEVER starve Planned ready issues.
  const manyBatchesDirect = {
    ...direct,
    batches: Array.from({ length: 5 }, (_, i) => ({
      ...direct.batches[0],
      id: 'batch-' + i,
      missing: ['review', 'linux', 'macos', 'windows'] as ('review' | 'linux' | 'macos' | 'windows')[],
      checks: [],
    })),
  }
  const manyBatchesBoard = { ...preBisectBoard, direct: manyBatchesDirect }
  assert.ok(buildLoopColumns(manyBatchesBoard, repo, Date.now()).planned.some((c) => c.refLabel === '#4'))

  // Expired builders move out of Building and surface in Needs you (stop confirmation), never silently green.
  const expiredLoopCols = buildLoopColumns(preBisectBoard, repo, futureExpired)
  assert.equal(expiredLoopCols.building.length, 0)
  assert.ok(expiredLoopCols.needsYou.some((c) => c.title.includes('expired or stale lease')))

  // Blocked batches move out of Proving and surface in Needs you with all 4 gate cells intact.
  const blockedLoopCols = buildLoopColumns(blockedBatchBoard, repo, 100000)
  assert.equal(blockedLoopCols.proving.length, 0)
  const blockedCard = blockedLoopCols.needsYou.find((c) => c.key.startsWith('need-batch-'))
  assert.ok(blockedCard)
  assert.equal(blockedCard?.gates?.length, 4)

  // Structured session-interruption recovery state on board & swarm frame:
  // surfaces last confirmed main + primary blocker, active vs expired work (never force-reclaiming),
  // unlanded candidates, and explicit stop vs external approval separation.
  assert.equal(board.recovery.main.sha, 'base')
  assert.equal(board.recovery.main.primaryBlocker, null)
  assert.equal(board.recovery.work.activeVerifications.length, 2)
  assert.equal(board.recovery.work.expiredOrStopRequired.length, 0)
  assert.equal(board.recovery.candidates.batches.length, 1)
  assert.equal(board.recovery.waiting.status, 'active_work')
  assert.equal(preBisectBoard.recovery.work.activeReservations.length, 1)
  assert.equal(preBisectBoard.recovery.work.activeReservations[0].number, 3)

  // When main CI fails and a queue: repair PR exists, recovery.main.primaryBlocker exposes failing checks & repair PR.
  const repairPull = {
    number: 1653,
    title: 'fix(desktop): restore main CI',
    url: 'https://github.com/org/repo/pull/1653',
    author: 'author',
    draft: false,
    head: 'ad4908a194',
    base: 'aa61ba799',
    target: 'main',
    source: 'fix/main-ci',
    labels: ['queue: repair'],
    issues: [1652],
    ci: 'FAILURE',
    review: 'UNKNOWN',
    failedChecks: ['CI gate'],
    dependsOn: [],
    overlaps: [],
    waitingHours: 0,
    blocker: false,
    nextAction: 'Request independent queue approval',
  }
  const redMainDelivery = {
    branch: 'main',
    main: {
      sha: 'aa61ba799',
      state: 'failed',
      count: 1,
      problems: [
        { kind: 'check_run' as const, name: 'native_host_contract', result: 'failure', url: 'https://ci/job/1', id: 1 },
      ],
    },
    pulls: [repairPull],
    truncated: false,
  }
  const redDirect = {
    ...direct,
    batches: [{ ...direct.batches[0], checks: [] }],
  }
  const redBoard = dashboard(repo, authority, redMainDelivery, rowsFull, [], 4, [], emptyTeam, [], redDirect)
  assert.equal(redBoard.recovery.main.primaryBlocker?.sha, 'aa61ba799')
  assert.equal(redBoard.recovery.main.primaryBlocker?.failingChecks[0].url, 'https://ci/job/1')
  assert.equal(redBoard.recovery.main.primaryBlocker?.repairPulls[0].number, 1653)
  assert.equal(redBoard.recovery.waiting.status, 'main_ci_blocked')
  assert.equal(redBoard.recovery.waiting.externalApprovalCount, 1)
  assert.equal(redBoard.recovery.waiting.explicitStopCount, 0)
  assert.equal(redBoard.recovery.candidates.batches[0].staleToMain, true)
  assert.ok(redBoard.recovery.nextPermittedActions.some((a) => a.action === 'restore_main_ci'))

  // Expired leases surface as explicit_stop_required (distinct from external approval waits) and preserve in frame().
  t.mock.timers.tick(950000)
  const expiredBoard = dashboard(repo, authority, delivery, rowsFull, jobs.list(), 4, [], emptyTeam, [], buildDirect())
  assert.equal(expiredBoard.recovery.waiting.status, 'explicit_stop_required')
  assert.ok(expiredBoard.recovery.waiting.explicitStopCount > 0)
  assert.ok(expiredBoard.recovery.nextPermittedActions.some((a) => a.action === 'confirm_stop'))
  const framed = frame(expiredBoard, 4)
  assert.equal('recovery' in framed && framed.recovery.waiting.status, 'explicit_stop_required')

  // Observer host never reports 'complete' on empty issues; pending main reports 'main_ci_pending'.
  const zeroTeam = { ...emptyTeam, activeCandidateChecks: 0 }
  const emptyGreen = { branch: 'main', main: { sha: 'base', state: 'passed', count: 1, problems: [] }, pulls: [], truncated: false }
  assert.equal(dashboard(repo, 'recommendation-only', emptyGreen, [], [], 4).recovery.waiting.status, 'confirm_with_coordinator')
  assert.equal(dashboard(repo, authority, emptyGreen, [], [], 4, [], zeroTeam).recovery.waiting.status, 'complete')
  const emptyPending = { ...emptyGreen, main: { ...emptyGreen.main, state: 'pending' } }
  assert.equal(dashboard(repo, authority, emptyPending, [], [], 4, [], zeroTeam).recovery.waiting.status, 'main_ci_pending')

  // Truncated snapshot keeps healthy live reservations in activeReservations (does not emit confirm_stop on incomplete evidence).
  const liveClaim = jobs.claim(rowsFull, 4, 'builder-4@44444444-4444-4444-8444-444444444444', '44444444-4444-4444-8444-444444444444', 'r1', rowsFull[3].scope)
  const truncatedBoard = dashboard(repo, authority, { ...delivery, truncated: true }, rowsFull, [liveClaim], 4, [], emptyTeam)
  assert.equal(truncatedBoard.recovery.waiting.status, 'refresh_required')
  assert.equal(truncatedBoard.recovery.work.activeReservations.length, 1)
  assert.equal(truncatedBoard.recovery.work.expiredOrStopRequired.length, 0)
  assert.ok(!truncatedBoard.recovery.nextPermittedActions.some((a) => a.action === 'confirm_stop'))

  // Superseded team_check (head changed on PR) routes to expiredOrStopRequired with reconcile_changed_target.
  const supersededTeam = {
    ...emptyTeam,
    checks: [
      {
        number: 1653,
        check: 'macos-host',
        head: 'oldhead',
        base: 'aa61ba799',
        agent: 'mac-2@uuid',
        expires: Date.now() + 60000,
        outcome: 'active' as const,
      },
    ],
  }
  const supersededBoard = dashboard(repo, authority, redMainDelivery, [], [], 4, [], supersededTeam)
  assert.equal(supersededBoard.recovery.work.activeVerifications.length, 0)
  assert.equal(supersededBoard.recovery.work.expiredOrStopRequired[0].kind, 'team_check')
  assert.equal(supersededBoard.recovery.work.expiredOrStopRequired[0].reason, 'reconcile_changed_target')

  // Speculative batch chained on live batch #1 is NOT staleToMain, and verify_candidate is readOnly: false & skips active gates.
  const chainedDirect = {
    ...direct,
    batches: [
      { ...direct.batches[0], id: 'b1', parent: 'base', head: 'h1', missing: ['review', 'linux'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [
        { id: 'c1', head: 'h1', gate: 'review' as const, agent: 'rev-1', outcome: 'active' as const, expires: Date.now() + 60000, reconcile: false },
      ] },
      { ...direct.batches[0], id: 'b2', parent: 'h1', head: 'h2', missing: ['macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
    ],
  }
  const chainedBoard = dashboard(repo, authority, delivery, [], [], 4, [], emptyTeam, [], chainedDirect)
  assert.equal(chainedBoard.recovery.candidates.batches[0].staleToMain, false)
  assert.equal(chainedBoard.recovery.candidates.batches[1].staleToMain, false)
  const verifyAct = chainedBoard.recovery.nextPermittedActions.find((a) => a.action === 'verify_candidate')
  assert.ok(verifyAct)
  assert.equal(verifyAct?.readOnly, false)
  assert.ok(verifyAct?.reason.includes('linux'))
  assert.ok(!verifyAct?.reason.includes('review'))

  // Final remaining gate (or any batch gate on failed main) is held until main CI passes, never recommended as verify_candidate.
  const redBatchDirect = {
    ...direct,
    batches: [
      { ...direct.batches[0], id: 'b-final', parent: 'aa61ba799', head: 'h-final', missing: ['macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
    ],
  }
  const redFinalBoard = dashboard(repo, authority, redMainDelivery, [], [], 4, [], emptyTeam, [], redBatchDirect)
  assert.equal(redFinalBoard.recovery.candidates.batches[0].staleToMain, false)
  assert.equal(redFinalBoard.recovery.candidates.batches[0].heldForMainCi, true)
  assert.equal(redFinalBoard.recovery.candidates.batches[0].holdReason, 'main_ci_failed')
  assert.ok(!redFinalBoard.recovery.nextPermittedActions.some((a) => a.action === 'verify_candidate'))
  const holdAct = redFinalBoard.recovery.nextPermittedActions.find((a) => a.action === 'wait_main_ci_before_final_gate')
  assert.ok(holdAct && holdAct.readOnly === true && holdAct.reason.includes('macos'))

  // Pending main holds a batch with only 1 final remaining gate, while allowing preliminary gates when >=2 unclaimed remain.
  const pendingMainDelivery = {
    ...delivery,
    main: { sha: 'aa61ba799', state: 'pending', count: 1, problems: [] },
  }
  const pendingFinalBoard = dashboard(repo, authority, pendingMainDelivery, [], [], 4, [], emptyTeam, [], redBatchDirect)
  assert.equal(pendingFinalBoard.recovery.candidates.batches[0].heldForMainCi, true)
  assert.equal(pendingFinalBoard.recovery.candidates.batches[0].holdReason, 'final_gate_awaits_main_ci')
  assert.ok(!pendingFinalBoard.recovery.nextPermittedActions.some((a) => a.action === 'verify_candidate'))
  assert.ok(pendingFinalBoard.recovery.nextPermittedActions.some((a) => a.action === 'wait_main_ci_before_final_gate'))

  const pendingTwoGatesDirect = {
    ...direct,
    batches: [
      { ...direct.batches[0], id: 'b-prelim', parent: 'aa61ba799', head: 'h-prelim', missing: ['linux', 'macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
    ],
  }
  const pendingPrelimBoard = dashboard(repo, authority, pendingMainDelivery, [], [], 4, [], emptyTeam, [], pendingTwoGatesDirect)
  assert.equal(pendingPrelimBoard.recovery.candidates.batches[0].heldForMainCi, false)
  assert.ok(pendingPrelimBoard.recovery.nextPermittedActions.some((a) => a.action === 'verify_candidate' && a.readOnly === false))

  // Competing agents on pending main: once Worker 1 claims linux, only 1 unclaimed gate (macos) remains and is held.
  const pendingCompetingDirect = {
    ...direct,
    batches: [
      {
        ...direct.batches[0],
        id: 'b-comp',
        parent: 'aa61ba799',
        head: 'h-comp',
        missing: ['linux', 'macos'] as ('review' | 'linux' | 'macos' | 'windows')[],
        checks: [
          { id: 'c-lin', head: 'h-comp', gate: 'linux' as const, agent: 'boat-1', outcome: 'active' as const, expires: Date.now() + 60000, reconcile: false },
        ],
      },
    ],
  }
  const pendingCompetingBoard = dashboard(repo, authority, pendingMainDelivery, [], [], 4, [], emptyTeam, [], pendingCompetingDirect)
  assert.equal(pendingCompetingBoard.recovery.candidates.batches[0].heldForMainCi, true)
  assert.equal(pendingCompetingBoard.recovery.candidates.batches[0].holdReason, 'final_gate_awaits_main_ci')
  assert.ok(!pendingCompetingBoard.recovery.nextPermittedActions.some((a) => a.action === 'verify_candidate'))
  assert.ok(
    pendingCompetingBoard.recovery.nextPermittedActions.some(
      (a) => a.action === 'wait_main_ci_before_final_gate' && a.reason.includes('Final unclaimed gate (macos)'),
    ),
  )

  // Multi-batch pending main: Batch 1 held on macos, Batch 2 has [linux, macos] -> recommend ONLY linux on Batch 2
  // AND still emit wait_main_ci_before_final_gate for Batch 1 so a macos worker cannot accidentally claim Batch 1.
  const pendingMultiBatchDirect = {
    ...direct,
    batches: [
      { ...direct.batches[0], id: 'b-front', issues: [1634], parent: 'aa61ba799', head: 'h-front', missing: ['macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
      { ...direct.batches[0], id: 'b-next', issues: [1633], parent: 'h-front', head: 'h-next', missing: ['linux', 'macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
    ],
  }
  const pendingMultiBoard = dashboard(repo, authority, pendingMainDelivery, [], [], 4, [], emptyTeam, [], pendingMultiBatchDirect)
  const multiVerify = pendingMultiBoard.recovery.nextPermittedActions.find((a) => a.action === 'verify_candidate')
  const multiHold = pendingMultiBoard.recovery.nextPermittedActions.find((a) => a.action === 'wait_main_ci_before_final_gate')
  assert.ok(multiVerify && multiVerify.ref === '#1633' && multiVerify.reason.includes('linux') && !multiVerify.reason.includes('macos'))
  assert.ok(multiHold && multiHold.ref === '#1634' && multiHold.reason.includes('macos'))

  // Unknown main state does NOT mark 1-unclaimed batches as final_gate_awaits_main_ci.
  const unknownMainDelivery = {
    ...delivery,
    main: { sha: 'aa61ba799', state: 'unknown', count: 0, problems: [] },
  }
  const unknownMainBoard = dashboard(repo, authority, unknownMainDelivery, [], [], 4, [], emptyTeam, [], redBatchDirect)
  assert.equal(unknownMainBoard.recovery.candidates.batches[0].heldForMainCi, false)
  assert.equal(unknownMainBoard.recovery.candidates.batches[0].holdReason, undefined)

  // Direct Repair Lane on failed main:
  // 1) Ready repair issue emits claim_repair_work while normal work stays held.
  // 2) Active repair batch on failed main is NOT held and NOT masked by a held normal batch's macos gate.
  // 3) On pending main, claim_scoped_work IS emitted so builders stay saturated while main CI runs.
  const repairFailSha = 'aa61ba7990000000000000000000000000000000'
  const repairRow = ticket({
    number: 1660,
    title: 'Fix failing macOS Rust contract test',
    url: 'issue/1660',
    repository: { nameWithOwner: repo },
    state: 'OPEN',
    updatedAt: 'r1',
    labels: { nodes: [{ name: 'bakery:ready' }, { name: 'bakery:repair' }] },
    assignees: { nodes: [] },
    subIssues: { totalCount: 0 },
    body: `\`\`\`bakery\n{"paths":["crates/bake-host-gpui/tests/native_host_contract.rs"],"repair":{"failingSha":"${repairFailSha}","repro":"cargo test","verify":"CI"}}\n\`\`\``,
  })
  const redWithoutRepairPr = {
    ...redMainDelivery,
    main: { ...redMainDelivery.main, sha: repairFailSha },
    pulls: [],
  }
  const redWithRepairIssue = dashboard(repo, authority, redWithoutRepairPr, [repairRow, ...rowsFull], [], 4, [], emptyTeam, [], redBatchDirect)
  assert.ok(redWithRepairIssue.recovery.nextPermittedActions.some((a) => a.action === 'claim_repair_work' && a.ref === '#1660'))
  assert.ok(!redWithRepairIssue.recovery.nextPermittedActions.some((a) => a.action === 'claim_scoped_work'))
  // When an open repair PR already exists on redMainDelivery, duplicate claim_repair_work is suppressed.
  const redWithOpenRepairPr = dashboard(
    repo,
    authority,
    { ...redMainDelivery, main: { ...redMainDelivery.main, sha: repairFailSha } },
    [repairRow, ...rowsFull],
    [],
    4,
    [],
    emptyTeam,
    [],
    redBatchDirect,
  )
  assert.ok(!redWithOpenRepairPr.recovery.nextPermittedActions.some((a) => a.action === 'claim_repair_work'))

  const redWithRepairBatchDirect = {
    ...direct,
    batches: [
      { ...direct.batches[0], id: 'b-norm-held', issues: [1634], parent: repairFailSha, head: 'h-norm', missing: ['macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
      { ...direct.batches[0], id: 'b-repair', issues: [1652], core: true, repair: true as const, repairBase: repairFailSha, parent: repairFailSha, head: 'h-rep', missing: ['review', 'macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
    ],
  }
  const redWithRepairBatchBoard = dashboard(repo, authority, redWithoutRepairPr, [], [], 4, [], emptyTeam, [], redWithRepairBatchDirect)
  assert.equal(redWithRepairBatchBoard.recovery.candidates.batches[0].heldForMainCi, true)
  assert.equal(redWithRepairBatchBoard.recovery.candidates.batches[1].heldForMainCi, false)
  const repairVerifyAct = redWithRepairBatchBoard.recovery.nextPermittedActions.find((a) => a.action === 'verify_candidate')
  assert.ok(repairVerifyAct && repairVerifyAct.ref === '#1652' && repairVerifyAct.reason.includes('macos'))
  // When an open repair PR exists, direct repair batches are also held to preserve PR audit/approval.
  const redWithPrAndBatch = dashboard(
    repo,
    authority,
    { ...redMainDelivery, main: { ...redMainDelivery.main, sha: repairFailSha } },
    [],
    [],
    4,
    [],
    emptyTeam,
    [],
    redWithRepairBatchDirect,
  )
  assert.equal(redWithPrAndBatch.recovery.candidates.batches[1].heldForMainCi, true)

  const pendingWithReadyBoard = dashboard(repo, authority, pendingMainDelivery, rowsFull, [], 4, [], emptyTeam, [], pendingTwoGatesDirect)
  assert.ok(pendingWithReadyBoard.recovery.nextPermittedActions.some((a) => a.action === 'claim_scoped_work' && a.readOnly === false))

  // action_required on main fails closed (never falls through to passed).
  const actionReqMainDelivery = {
    ...delivery,
    main: {
      sha: 'aa61ba799',
      state: 'action_required',
      count: 1,
      problems: [{ kind: 'workflow' as const, name: '.github/workflows/macos.yml', result: 'action_required', url: '', id: 1 }],
    },
  }
  const actionReqBoard = dashboard(repo, authority, actionReqMainDelivery, rowsFull, [], 4, [], emptyTeam, [], redBatchDirect)
  assert.equal(actionReqBoard.recovery.waiting.status, 'main_ci_blocked')
  assert.equal(actionReqBoard.recovery.candidates.batches[0].heldForMainCi, true)
  assert.equal(actionReqBoard.recovery.candidates.batches[0].holdReason, 'main_ci_action_required')
  assert.ok(actionReqBoard.recovery.nextPermittedActions.some((a) => a.action === 'await_main_workflow_approval'))
  assert.ok(!actionReqBoard.recovery.nextPermittedActions.some((a) => a.action === 'verify_candidate'))

  // Runtime protocol version and atomic-upgrade stale-session detection (without leaking local paths).
  const { mkdtempSync, writeFileSync, renameSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { PROTOCOL_VERSION, computeBuildId, readFileStamp, runtimeStatus } = await import('../runtime.ts')
  assert.equal(redFinalBoard.runtime.protocolVersion, PROTOCOL_VERSION)
  assert.equal(frame(redFinalBoard, 4).runtime?.protocolVersion, PROTOCOL_VERSION)
  assert.ok(/^[0-9a-f]{12}$/.test(redFinalBoard.runtime.buildId))
  assert.equal(redFinalBoard.runtime.installedBuildId, redFinalBoard.runtime.buildId)
  const dir = mkdtempSync(join(tmpdir(), 'bakery-runtime-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'coordinator.ts')
  const sibling = join(dir, 'delivery.ts')
  const replacement = join(dir, 'coordinator.next.ts')
  writeFileSync(target, 'v1')
  writeFileSync(sibling, 'delivery-v1')
  const initialStamp = readFileStamp(target)
  const initialBuild = computeBuildId([target, sibling])!
  assert.equal(runtimeStatus(target, initialStamp, '0.1.4', { loadedBuildId: initialBuild, files: [target, sibling] }).staleSession, false)
  // Modifying a sibling module (delivery.ts) while coordinator.ts is unchanged STILL detects staleSession via buildId!
  writeFileSync(sibling, 'delivery-v2-workflow-guards')
  const afterSiblingEdit = runtimeStatus(target, initialStamp, '0.1.4', {
    loadedBuildId: initialBuild,
    files: [target, sibling],
  })
  assert.equal(afterSiblingEdit.staleSession, true)
  assert.equal(afterSiblingEdit.buildId, initialBuild)
  assert.notEqual(afterSiblingEdit.installedBuildId, initialBuild)
  assert.ok(afterSiblingEdit.reconnectHint?.includes(initialBuild))
  assert.ok(!JSON.stringify(afterSiblingEdit).includes(dir))
  // Atomic replacement of coordinator.ts also triggers staleSession without leaking local directory paths.
  writeFileSync(replacement, 'v2-upgraded')
  renameSync(replacement, target)
  const afterSwap = runtimeStatus(target, initialStamp, '0.1.4')
  assert.equal(afterSwap.staleSession, true)
  assert.ok(afterSwap.reconnectHint?.includes('Reconnect'))
  assert.ok(!JSON.stringify(afterSwap).includes(dir))

  // mainChecks exposes missingWorkflows, pendingWorkflows, and guardReasons when check-runs pass (count=10) while required push workflows are pending/missing.
  const { mainChecks } = await import('../delivery.ts')
  const tipSha = 'b'.repeat(40)
  const mainResult = await mainChecks(
    async (path: string) => {
      if (path.includes('/check-runs?'))
        return {
          total_count: 10,
          check_runs: Array.from({ length: 10 }, (_, idx) => ({
            id: idx + 1,
            name: 'fast-' + idx,
            conclusion: 'success',
            html_url: 'https://ci/' + idx,
          })),
        }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 1,
          workflow_runs: [
            {
              id: 501,
              path: '.github/workflows/ci.yml',
              event: 'push',
              head_branch: 'main',
              head_sha: tipSha,
              status: 'in_progress',
              conclusion: null,
              html_url: 'https://ci/run/501',
            },
          ],
        }
      throw Error('Unexpected path ' + path)
    },
    'repos/acme/widget',
    tipSha,
    'acme/widget',
    'main',
    { requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/macos.yml'] },
  )
  assert.equal(mainResult.state, 'pending')
  assert.deepEqual(mainResult.pendingWorkflows, ['.github/workflows/ci.yml'])
  assert.deepEqual(mainResult.missingWorkflows, ['.github/workflows/macos.yml'])
  assert.deepEqual(mainResult.guardReasons, [
    'pending_required_workflow:.github/workflows/ci.yml',
    'missing_required_workflow:.github/workflows/macos.yml',
  ])
  const guardedBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    { branch: 'main', main: mainResult, truncated: false, pulls: [] } as never,
    [],
    [],
    4,
  )
  assert.deepEqual(guardedBoard.recovery.guardReasons, [
    'pending_required_workflow:.github/workflows/ci.yml',
    'missing_required_workflow:.github/workflows/macos.yml',
  ])
  assert.deepEqual(guardedBoard.recovery.main.missingWorkflows, ['.github/workflows/macos.yml'])
  assert.deepEqual(guardedBoard.recovery.main.pendingWorkflows, ['.github/workflows/ci.yml'])

  // Stale MCP session fails closed across dashboard(), nextPermittedActions, saturation, and swarm.frame().
  const staleRuntime = {
    version: '0.1.4',
    protocolVersion: PROTOCOL_VERSION,
    buildId: 'aaaaaaaaaaaa',
    installedBuildId: 'bbbbbbbbbbbb',
    staleSession: true,
    reconnectHint:
      'Installed Bakery build (bbbbbbbbbbbb) differs from loaded MCP session (aaaaaaaaaaaa). Reconnect at a safe pause.',
  }
  const readyIssue = {
    number: 999,
    title: 'Independent task',
    url: 'https://github.com/acme/widget/issues/999',
    repo: 'acme/widget',
    group: 'Open' as const,
    stage: 'Todo',
    workflow: 'ready' as const,
    revision: 'r1',
    owners: [],
    labels: ['bakery:ready'],
    children: 0,
    parent: null,
    assign: null,
    priority: 'P1',
    scope: { paths: ['src/app.ts'], devices: [], dependsOn: [] },
  }
  const staleBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: tipSha, state: 'passed', problems: [], count: 10, incomplete: false, passed: ['unit'] },
      truncated: false,
      pulls: [],
    } as never,
    [readyIssue as never],
    [],
    4,
    [],
    null,
    [],
    null,
    { runtime: staleRuntime },
  )
  assert.equal(staleBoard.next, 'reconnect_stale_mcp_session')
  assert.equal(staleBoard.recovery.waiting.status, 'reconnect_stale_mcp_session')
  assert.equal(staleBoard.recovery.waiting.uncertain, true)
  assert.equal(staleBoard.recovery.saturation.shouldDispatch, false)
  assert.equal(staleBoard.recovery.saturation.reason, 'reconnect_stale_mcp_session')
  assert.ok(staleBoard.recovery.guardReasons?.includes('stale_mcp_session:loaded=aaaaaaaaaaaa:installed=bbbbbbbbbbbb'))
  assert.equal(staleBoard.recovery.nextPermittedActions[0]?.action, 'reconnect_stale_mcp_session')
  assert.equal(
    staleBoard.recovery.nextPermittedActions.some((a) =>
      ['claim_scoped_work', 'verify_candidate', 'edit_pull'].includes(a.action),
    ),
    false,
  )
  const staleWave = frame(staleBoard, 4)
  assert.equal(staleWave.next, 'reconnect_stale_mcp_session')
  assert.equal(staleWave.runtime?.staleSession, true)
  assert.deepEqual(staleWave.briefs, [])

  // Last-viewed screen normalization, per-account SQLite isolation, and iOS storage recovery.
  const { LAST_VIEW_KEY, normalizeLastView, sameLastView } = await import('../src/lastView.ts')
  const { Store } = await import('../sync.ts')
  const { readMobile } = await import('../src/mobileData.ts')
  assert.deepEqual(normalizeLastView({ repo: 'gronxb/bake-native', group: 'Queue', queueTab: 'Fleet' }), {
    repo: 'gronxb/bake-native',
    group: 'Queue',
    queueTab: 'Fleet',
  })
  assert.deepEqual(normalizeLastView({ repo: 'gronxb/bake-native', group: 'Queue', queueTab: 'Fleet' }, false), {
    repo: 'gronxb/bake-native',
    group: 'Open',
    queueTab: 'Fleet',
  })
  assert.equal(normalizeLastView({ repo: '../escape', group: 'Open', queueTab: 'Next' }), null)
  assert.equal(normalizeLastView({ repo: 'gronxb/..', group: 'Open', queueTab: 'Next' }), null)
  assert.deepEqual(normalizeLastView({ repo: 'gronxb/bakery', group: 'Search', queueTab: 'Bogus' }), {
    repo: 'gronxb/bakery',
    group: 'Open',
    queueTab: 'Next',
  })
  assert.equal(
    sameLastView(
      { repo: 'gronxb/bake-native', group: 'Queue', queueTab: 'Fleet' },
      { repo: 'gronxb/bake-native', group: 'Queue', queueTab: 'Fleet' },
    ),
    true,
  )
  const storeA = new Store(join(dir, 'acct-a.sqlite'))
  const storeB = new Store(join(dir, 'acct-b.sqlite'))
  storeA.remember(LAST_VIEW_KEY, Date.now(), { repo: 'gronxb/bake-native', group: 'Queue', queueTab: 'Fleet' })
  assert.deepEqual(normalizeLastView(storeA.cached(LAST_VIEW_KEY)?.data), {
    repo: 'gronxb/bake-native',
    group: 'Queue',
    queueTab: 'Fleet',
  })
  assert.equal(storeB.cached(LAST_VIEW_KEY), undefined)

  const mobileKv = new Map<string, string>()
  const mobileStorage = {
    read: async (k: string) => mobileKv.get(k) || '',
    write: async (k: string, v: string) => {
      mobileKv.set(k, v)
    },
  }
  await readMobile(mobileStorage, 'acct-a', async () => {
    throw Error('offline')
  }, 'last-view', { repo: 'gronxb/bake-native', group: 'Active', queueTab: 'Next' })
  const restoredA = await readMobile(mobileStorage, 'acct-a', async () => {
    throw Error('offline')
  }, 'last-view')
  const restoredB = await readMobile(mobileStorage, 'acct-b', async () => {
    throw Error('offline')
  }, 'last-view')
  assert.deepEqual(restoredA, { view: { repo: 'gronxb/bake-native', group: 'Active', queueTab: 'Next' }, initial: '' })
  assert.deepEqual(restoredB, { view: null, initial: '' })
  mobileKv.set('github:acct-a:' + LAST_VIEW_KEY, '{corrupt-json')
  assert.deepEqual(
    await readMobile(mobileStorage, 'acct-a', async () => {
      throw Error('offline')
    }, 'last-view'),
    { view: null, initial: '' },
  )

  // Live coordinator issue overlay: promotes actively building/verifying/blocked/landed open issues
  // and rolls active sub-issues up to open parents without double counting or overriding Closed/draft badges.
  const { applyLiveIssueState, issueTree, overlayFromLiveState } = await import('../src/issues.ts')
  const parentOpen = ticket({
    number: 1160,
    title: 'Parent tracker',
    url: 'https://github.com/org/repo/issues/1160',
    repository: { nameWithOwner: repo },
    state: 'OPEN',
    updatedAt: 'r1',
    labels: { nodes: [] },
    assignees: { nodes: [] },
    subIssues: { totalCount: 2 },
    body: '',
  })
  const childVerifying = ticket({
    number: 1634,
    title: 'Sub-issue in merge queue',
    url: 'https://github.com/org/repo/issues/1634',
    repository: { nameWithOwner: repo },
    state: 'OPEN',
    updatedAt: 'r1',
    labels: { nodes: [{ name: 'bakery:ready' }] },
    assignees: { nodes: [] },
    parent: { number: 1160, url: parentOpen.url, repository: { nameWithOwner: repo } },
    subIssues: { totalCount: 0 },
    body: '',
  })
  const standaloneBuilding = {
    ...issue(1631, 'src/build'),
    sync: 'pending',
  }
  const closedIssue = ticket({
    number: 99,
    title: 'Already closed on GitHub',
    url: 'https://github.com/org/repo/issues/99',
    repository: { nameWithOwner: repo },
    state: 'CLOSED',
    updatedAt: 'r1',
    labels: { nodes: [] },
    assignees: { nodes: [] },
    subIssues: { totalCount: 0 },
    body: '',
  })
  const liveMap = overlayFromLiveState(
    {
      reservations: [
        { number: 1631, owner: 'macmini-1@uuid', expires: 200000 },
        { number: 99, owner: 'stale@uuid', expires: 200000 },
      ],
      direct: {
        batches: [{ id: 'b1', issues: [1634], state: 'checking', checks: [{ outcome: 'active' }] }],
        candidates: [{ number: 1634, state: 'batched', batchId: 'b1' }],
      },
      team: { work: [] },
    },
    100000,
  )
  const projected = applyLiveIssueState([parentOpen, childVerifying, standaloneBuilding, closedIssue], liveMap)
  const projByNum = new Map(projected.map((r) => [r.number, r]))
  assert.equal(projByNum.get(1634)?.group, 'Active')
  assert.equal(projByNum.get(1634)?.stage, 'Review')
  assert.equal(projByNum.get(1634)?.sync, 'verifying')
  // Open parent rolls up its active child to Active without duplicating Open count.
  assert.equal(projByNum.get(1160)?.group, 'Active')
  assert.equal(projByNum.get(1160)?.stage, 'Review')
  assert.equal(projByNum.get(1160)?.sync, '1 active')
  // Local draft badge ('pending') is preserved while live stage updates to In Progress.
  assert.equal(projByNum.get(1631)?.group, 'Active')
  assert.equal(projByNum.get(1631)?.stage, 'In Progress')
  assert.equal(projByNum.get(1631)?.sync, 'pending')
  // Closed GitHub issue is never reopened by local coordinator state.
  assert.equal(projByNum.get(99)?.group, 'Closed')
  // Root counts partition cleanly: Open + Active + Closed === total roots (no double counting).
  const projTree = issueTree(projected)
  const openCount = projTree.roots.filter((r) => r.group === 'Open').length
  const activeCount = projTree.roots.filter((r) => r.group === 'Active').length
  const closedCount = projTree.roots.filter((r) => r.group === 'Closed').length
  assert.equal(openCount + activeCount + closedCount, projTree.roots.length)
  assert.equal(activeCount, 2)
  assert.equal(closedCount, 1)

  // Real SQLite liveIssueOverlay integration: reads candidates.claim.number, reservations, candidate_batches/checks,
  // and open reports (using report.issue, NOT PR report.number, and excluding landed issues).
  const { liveIssueOverlay } = await import('../coordinator.ts')
  const { team: createTeam } = await import('../team.ts')
  const liveDbPath = join(dir, 'coordination.sqlite')
  const liveDb = new DatabaseSync(liveDbPath)
  t.after(() => liveDb.close())
  const liveJobs = reservations(liveDb, repo)
  const liveQueue = candidates(liveDb, repo)
  createTeam(liveDb, repo)
  const liveRows = [issue(10, 'src/x'), issue(11, 'src/y'), issue(12, 'src/z')]
  const c10 = liveJobs.claim(liveRows, 10, 'mini-1@11111111-1111-4111-8111-111111111111', 'req-10', 'r1', liveRows[0].scope)
  const c11 = liveJobs.claim(liveRows, 11, 'mini-2@22222222-2222-4222-8222-222222222222', 'req-11', 'r1', liveRows[1].scope)
  const cid10 = liveQueue.submit(c10, 'c'.repeat(40), 'base')
  liveQueue.stageBatch({ candidateIds: [cid10], parent: 'base', head: 'c'.repeat(40), commits: { [cid10]: 'c'.repeat(40) }, core: false })
  liveDb.prepare('INSERT INTO reports(repo,fence,payload) VALUES(?,?,?)').run(
    repo,
    'rep-open',
    JSON.stringify({ issue: 12, number: 999, agent: 'mini-3', evidence: 'ok', at: 100000 }),
  )
  liveDb.prepare('INSERT INTO reports(repo,fence,payload) VALUES(?,?,?)').run(
    repo,
    'rep-landed',
    JSON.stringify({ issue: 13, number: 1000, agent: 'mini-3', evidence: 'ok', at: 100000 }),
  )
  liveDb.prepare('INSERT INTO landings(repo,issue,number,head,sha) VALUES(?,?,?,?,?)').run(repo, 13, 1000, 'd'.repeat(40), 'e'.repeat(40))
  const sqliteOverlay = liveIssueOverlay(repo, Date.now(), liveDbPath)
  assert.equal(sqliteOverlay[10]?.stage, 'Review')
  assert.equal(sqliteOverlay[10]?.sync, 'in queue')
  assert.equal(sqliteOverlay[11]?.stage, 'In Progress')
  assert.equal(sqliteOverlay[11]?.sync, 'building · mini-2')
  assert.equal(sqliteOverlay[12]?.stage, 'Review')
  assert.equal(sqliteOverlay[12]?.sync, 'in review')
  assert.equal(sqliteOverlay[999], undefined)
  assert.equal(sqliteOverlay[13], undefined)
  void c11

  // mainPushQueue detects concurrency-group queued slot (preventing jobs=0 eviction) and surfaces cancelled exact-SHA runs in recovery queue.
  const { mainPushQueue } = await import('../delivery.ts')
  const testPolicyRepo = 'acme/widget'
  const testWorkflows = ['.github/workflows/ci.yml', '.github/workflows/macos.yml']
  const shaRun = 'd'.repeat(40)
  const shaQueued = '9'.repeat(40)
  const shaNext = 'e'.repeat(40)
  const busyQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) return []
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 3,
          workflow_runs: [
            { id: 52714740001, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success', html_url: 'https://github.com/acme/widget/actions/runs/52714740001' },
            { id: 52714740004, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'queued', conclusion: null, html_url: 'https://github.com/acme/widget/actions/runs/52714740004' },
            { id: 52710920937, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'in_progress', conclusion: null, html_url: 'https://github.com/acme/widget/actions/runs/52710920937' },
          ],
        }
      }
      throw Error('unexpected ' + path)
    },
    'repos/' + testPolicyRepo,
    shaQueued,
    testPolicyRepo,
    'main',
    [],
    { requiredMainWorkflows: testWorkflows },
  )
  assert.equal(busyQueue.safeToAdvance, false)
  assert.equal(busyQueue.reason, 'target_ci_concurrency_queue')
  assert.equal(busyQueue.workflow, '.github/workflows/macos.yml')
  assert.equal(busyQueue.queuedRunId, 52714740004)
  assert.equal(busyQueue.queuedHead, shaQueued)

  // Once shaRun finishes and shaQueued moves to in_progress (0 queued runs), advancing into the pending slot is safe.
  const freeQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) return []
      if (path.includes('/contents/.github/workflows/')) {
        return {
          content: Buffer.from(
            `concurrency:\n  group: wf-\${{ github.ref }}\n  cancel-in-progress: false\n`,
            'utf8',
          ).toString('base64'),
          encoding: 'base64',
        }
      }
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 3,
          workflow_runs: [
            { id: 52714740001, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success', html_url: '' },
            { id: 52714740004, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'in_progress', conclusion: null, html_url: '' },
            { id: 52710920937, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'completed', conclusion: 'success', html_url: '' },
          ],
        }
      }
      throw Error('unexpected ' + path)
    },
    'repos/' + testPolicyRepo,
    shaQueued,
    testPolicyRepo,
    'main',
    [],
    { requiredMainWorkflows: testWorkflows },
  )
  assert.equal(freeQueue.safeToAdvance, true)

  // Evicted cancelled run (jobs=0) on a landed batch is exposed in recovery queue with exact runId and readOnly=true (no auto-rerun).
  const evictedQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) return []
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 3,
          workflow_runs: [
            { id: 52716071780, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaNext, status: 'in_progress', conclusion: null, html_url: 'https://github.com/acme/widget/actions/runs/52716071780' },
            { id: 52716071779, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: shaNext, status: 'completed', conclusion: 'success', html_url: '' },
            { id: 52714740004, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'cancelled', html_url: 'https://github.com/acme/widget/actions/runs/52714740004' },
          ],
        }
      }
      if (path.includes('/actions/runs/52714740004/jobs')) return { total_count: 0, jobs: [] }
      throw Error('unexpected ' + path)
    },
    'repos/' + testPolicyRepo,
    shaNext,
    testPolicyRepo,
    'main',
    [{ head: shaQueued, issues: [1633, 1632] }],
    { requiredMainWorkflows: testWorkflows },
  )
  assert.equal(evictedQueue.cancelledMainRuns.length, 1)
  assert.equal(evictedQueue.cancelledMainRuns[0].runId, 52714740004)
  assert.equal(evictedQueue.cancelledMainRuns[0].jobsCount, 0)
  assert.equal(evictedQueue.cancelledMainRuns[0].evicted, true)
  assert.equal(evictedQueue.cancelledMainRuns[0].requiresApproval, true)

  const evictedBoard = dashboard(
    testPolicyRepo,
    'local-coordinator-only',
    { ...delivery, main: { sha: shaNext, state: 'pending', count: 1, problems: [] } },
    rowsFull,
    [],
    4,
    [],
    emptyTeam,
    [],
    { ...direct, pushQueue: evictedQueue },
  )
  assert.equal(evictedBoard.recovery.main.cancelledMainRuns?.[0].runId, 52714740004)
  const recoverAction = evictedBoard.recovery.nextPermittedActions.find((a) => a.action === 'recover_cancelled_main_ci')
  assert.ok(recoverAction)
  assert.equal(recoverAction.readOnly, true)
  assert.ok(recoverAction.reason.includes('52714740004'))
  assert.ok(recoverAction.reason.includes('0 jobs'))

  // Fail-closed concurrency checks: truncated page, malformed null runs, unspawned tip run, and >1 running runs.
  const truncatedQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) return []
      return {
        total_count: 5,
        workflow_runs: [
          { id: 1, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success' },
        ],
      }
    },
    'repos/' + testPolicyRepo,
    shaQueued,
    testPolicyRepo,
    'main',
    [],
    { requiredMainWorkflows: testWorkflows },
  )
  assert.equal(truncatedQueue.safeToAdvance, false)
  assert.equal(truncatedQueue.reason, 'target_ci_concurrency_unknown')

  const malformedQueue = await mainPushQueue(
    async (path: string) => (path.includes('/rules/branches/') ? [] : { workflow_runs: null }),
    'repos/' + testPolicyRepo,
    shaQueued,
    testPolicyRepo,
    'main',
    [],
    { requiredMainWorkflows: testWorkflows },
  )
  assert.equal(malformedQueue.safeToAdvance, false)
  assert.equal(malformedQueue.reason, 'target_ci_concurrency_unknown')

  const unspawnedQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) return []
      return {
        total_count: 1,
        workflow_runs: [
          { id: 1, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success' },
        ],
      }
    },
    'repos/' + testPolicyRepo,
    shaQueued,
    testPolicyRepo,
    'main',
    [],
    { requiredMainWorkflows: testWorkflows },
  )
  assert.equal(unspawnedQueue.safeToAdvance, false)
  assert.equal(unspawnedQueue.reason, 'workflow_run_not_spawned')

  const multiRunningQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) return []
      return {
        total_count: 3,
        workflow_runs: [
          { id: 1, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success' },
          { id: 2, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'in_progress', conclusion: null },
          { id: 3, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'in_progress', conclusion: null },
        ],
      }
    },
    'repos/' + testPolicyRepo,
    shaQueued,
    testPolicyRepo,
    'main',
    [],
    { requiredMainWorkflows: testWorkflows },
  )
  assert.equal(multiRunningQueue.safeToAdvance, false)
  assert.equal(multiRunningQueue.reason, 'target_ci_concurrency_queue')

  // System-enforced zero-idle saturation: on pending main with ready issues, primaryBlocker is null,
  // waiting.status is 'ready' (NOT 'main_ci_pending'), saturation.shouldDispatch is true,
  // runnable work comes FIRST in nextPermittedActions, and direct-mode swarm frame does not block on inspect_main.
  const pendingSaturatedBoard = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    { ...delivery, main: { sha: shaNext, state: 'pending', count: 1, problems: [] } },
    rowsFull,
    [],
    4,
    [],
    emptyTeam,
    [],
    { ...direct, batches: [], candidates: [] },
  )
  assert.equal(pendingSaturatedBoard.next, 'claim_scoped_work')
  assert.equal(pendingSaturatedBoard.recovery.main.primaryBlocker, null)
  assert.equal(pendingSaturatedBoard.recovery.waiting.status, 'ready')
  assert.equal(pendingSaturatedBoard.recovery.saturation.shouldDispatch, true)
  assert.ok(pendingSaturatedBoard.recovery.saturation.runnableBuilds > 0)
  assert.equal(pendingSaturatedBoard.recovery.nextPermittedActions[0]?.action, 'claim_scoped_work')
  const directWave = frame(pendingSaturatedBoard, 4)
  assert.equal(directWave.stale, false)
  assert.equal(directWave.next, 'claim_scoped_work')
  assert.ok(!directWave.briefs.some((b) => b.kind === 'inspect_main'))
  assert.equal('saturation' in directWave && directWave.saturation?.shouldDispatch, true)

  // Empty direct board on pending main keeps next === 'inspect_main_ci' and waiting.status === 'main_ci_pending'.
  const emptyDirectPending = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    { ...delivery, main: { sha: shaNext, state: 'pending', count: 1, problems: [] } },
    [],
    [],
    4,
    [],
    zeroTeam,
    [],
    {
      ...direct,
      batches: [],
      candidates: [],
      staleChecks: [],
      metrics: { ...direct.metrics, queuedCandidates: 0, activeBatches: 0, blockedCandidates: 0 },
    },
  )
  assert.equal(emptyDirectPending.next, 'inspect_main_ci')
  assert.equal(emptyDirectPending.recovery.waiting.status, 'main_ci_pending')
  assert.equal(emptyDirectPending.recovery.saturation.shouldDispatch, false)

  // Saturation respects both zero idle slots (all_slots_busy) and operator maxActive ceiling (capacity_full).
  const oneSlot = direct.slots.filter((s) => !s.revoked).slice(0, 1)
  const activeClaimForBusy = {
    generation: 1,
    number: rowsFull[0].number,
    owner: oneSlot[0].slot,
    revision: rowsFull[0].revision,
    scope: rowsFull[0].scope,
    parentUrl: null,
    assignment: null,
    fence: 'f-busy',
    expires: Date.now() + 600000,
  }
  const allBusyBoard = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    { ...delivery, main: { sha: shaNext, state: 'pending', count: 1, problems: [] } },
    rowsFull,
    [activeClaimForBusy],
    4,
    [],
    emptyTeam,
    [],
    { ...direct, slots: oneSlot, batches: [], candidates: [] },
  )
  assert.equal(allBusyBoard.recovery.saturation.idleSlots, 0)
  assert.equal(allBusyBoard.recovery.saturation.shouldDispatch, false)
  assert.equal(allBusyBoard.recovery.saturation.reason, 'all_slots_busy')

  const cappedTeam = { ...emptyTeam, maxActive: 1 }
  const capacityFullBoard = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    { ...delivery, main: { sha: shaNext, state: 'pending', count: 1, problems: [] } },
    rowsFull,
    [activeClaimForBusy],
    4,
    [],
    cappedTeam,
    [],
    { ...direct, batches: [], candidates: [] },
  )
  assert.equal(capacityFullBoard.next, 'monitor_workers')
  assert.equal(capacityFullBoard.recovery.saturation.shouldDispatch, false)
  assert.equal(capacityFullBoard.recovery.saturation.reason, 'capacity_full')

  // Live PR-mode coordinator with empty DirectSnapshot still emits inspect_main on pending main.
  const prModeEmptyDirect = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    { ...delivery, main: { sha: shaNext, state: 'pending', count: 1, problems: [] } },
    rowsFull,
    [],
    4,
    [],
    emptyTeam,
    [],
    { ...direct, continuousLanding: undefined, slots: [], batches: [], candidates: [], staleChecks: [] },
  )
  assert.equal(prModeEmptyDirect.next, 'inspect_main_ci')
  assert.ok(frame(prModeEmptyDirect, 4).briefs.some((b) => b.kind === 'inspect_main'))

  // Per-SHA workflow concurrency detection: verified against exact tipSha YAML (fail-closed to serial otherwise).
  const { classifyWorkflowMainConcurrency } = await import('../delivery.ts')
  assert.equal(
    classifyWorkflowMainConcurrency(`concurrency:\n  group: macos-\${{ github.event_name }}-\${{ github.ref }}\n  cancel-in-progress: false\n`),
    'serial',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(`concurrency:\n  group: macos-\${{ github.event_name }}-\${{ github.ref }}-\${{ github.sha }}\n  cancel-in-progress: false\n`),
    'per-sha',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: >-\n    ci-\${{\n      github.event_name == 'schedule' && 'daily' ||\n      github.ref != 'refs/heads/main' && github.ref_name ||\n      format('main-{0}', github.sha)\n    }}\n  cancel-in-progress: \${{ github.event_name != 'schedule' && github.ref != 'refs/heads/main' }}\n`,
    ),
    'per-sha',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: >-\n    ci-\${{\n      github.ref != 'refs/heads/main' && github.sha ||\n      'main'\n    }}\n  cancel-in-progress: false\n`,
    ),
    'serial',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(`concurrency:\n  group: macos-\${{ github.sha }}\n  cancel-in-progress: true\n`),
    'serial',
  )
  // False-positive defenses: non-main github.sha branches, inline comments, uninterpolated literals,
  // expression/quoted cancel-in-progress, and job-level concurrency blocks must ALL fail closed to 'serial'.
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: \${{ github.ref != 'refs/heads/main' && github.sha || github.ref }}\n  cancel-in-progress: false\n`,
    ),
    'serial',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: \${{ github.ref == 'refs/heads/main' && 'main' || github.sha }}\n  cancel-in-progress: false\n`,
    ),
    'serial',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: macos-\${{ github.ref }} # TODO: add github.sha\n  cancel-in-progress: false\n`,
    ),
    'serial',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: macos-\${{ github.sha }}\n  cancel-in-progress: true # cancel old runs\n`,
    ),
    'serial',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: macos-github.sha\n  cancel-in-progress: false\n`,
    ),
    'serial',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: macos-\${{ github.sha }}\n  cancel-in-progress: \${{ github.ref == 'refs/heads/main' }}\n`,
    ),
    'serial',
  )
  assert.equal(
    classifyWorkflowMainConcurrency(
      `concurrency:\n  group: macos-\${{ github.sha }}\n  cancel-in-progress: false\njobs:\n  build:\n    concurrency:\n      group: serial-job\n`,
    ),
    'serial',
  )

  // Transient /contents error fails closed to 'serial' on attempt 1 WITHOUT poisoning cache,
  // and reconciles to 'per-sha' on retry once /contents succeeds.
  const transientTip = '1'.repeat(40)
  const perShaYaml = Buffer.from(
    `concurrency:\n  group: wf-\${{ github.event_name }}-\${{ github.ref }}-\${{ github.sha }}\n  cancel-in-progress: false\n`,
    'utf8',
  ).toString('base64')
  let failContents = true
  const transientGet = async (path: string) => {
    if (path.includes('/rules/branches/')) return []
    if (path.includes('/contents/.github/workflows/')) {
      if (failContents) throw Error('503 transient')
      return { content: perShaYaml, encoding: 'base64' }
    }
    if (path.includes('/actions/runs?')) {
      return {
        total_count: 3,
        workflow_runs: [
          { id: 701, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: transientTip, status: 'in_progress', conclusion: null },
          { id: 702, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: transientTip, status: 'queued', conclusion: null },
          { id: 700, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'in_progress', conclusion: null },
        ],
      }
    }
    throw Error('unexpected ' + path)
  }
  const firstTry = await mainPushQueue(transientGet, 'repos/' + testPolicyRepo, transientTip, testPolicyRepo, 'main', [], {
    requiredMainWorkflows: testWorkflows,
  })
  assert.equal(firstTry.safeToAdvance, false)
  assert.equal(firstTry.reason, 'target_ci_concurrency_queue')
  assert.equal(firstTry.workflows.every((w) => w.concurrencyMode === 'serial'), true)
  failContents = false
  const retryTry = await mainPushQueue(transientGet, 'repos/' + testPolicyRepo, transientTip, testPolicyRepo, 'main', [], {
    requiredMainWorkflows: testWorkflows,
  })
  assert.equal(retryTry.safeToAdvance, true)
  assert.equal(retryTry.workflows.every((w) => w.concurrencyMode === 'per-sha'), true)

  // With verified per-SHA YAML on tipSha, 1 running + 1 queued across distinct SHAs is safeToAdvance (no eviction),
  // while hitting maxConcurrentMainRuns fails closed with target_ci_inflight_cap (and NaN cap falls back safely to 8).
  const perShaTip = 'f'.repeat(40)
  const perShaGet = async (path: string) => {
    if (path.includes('/rules/branches/')) return []
    if (path.includes('/contents/.github/workflows/')) return { content: perShaYaml, encoding: 'base64' }
    if (path.includes('/actions/runs?')) {
      return {
        total_count: 3,
        workflow_runs: [
          { id: 701, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: perShaTip, status: 'in_progress', conclusion: null },
          { id: 702, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: perShaTip, status: 'queued', conclusion: null },
          { id: 700, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'in_progress', conclusion: null },
        ],
      }
    }
    throw Error('unexpected ' + path)
  }
  const perShaAllowed = await mainPushQueue(perShaGet, 'repos/' + testPolicyRepo, perShaTip, testPolicyRepo, 'main', [], {
    maxConcurrentMainRuns: 4,
    requiredMainWorkflows: testWorkflows,
  })
  assert.equal(perShaAllowed.safeToAdvance, true)
  assert.equal(perShaAllowed.workflows.every((w) => w.concurrencyMode === 'per-sha'), true)

  const perShaCapped = await mainPushQueue(perShaGet, 'repos/' + testPolicyRepo, perShaTip, testPolicyRepo, 'main', [], {
    maxConcurrentMainRuns: 2,
    requiredMainWorkflows: testWorkflows,
  })
  assert.equal(perShaCapped.safeToAdvance, false)
  assert.equal(perShaCapped.reason, 'target_ci_inflight_cap')

  const perShaNanFallback = await mainPushQueue(perShaGet, 'repos/' + testPolicyRepo, perShaTip, testPolicyRepo, 'main', [], {
    maxConcurrentMainRuns: Number.NaN,
    requiredMainWorkflows: testWorkflows,
  })
  assert.equal(perShaNanFallback.safeToAdvance, true)

  // Protection-rules-based unwatched required workflow guard, pinned serial deployment workflow protection,
  // serial cancel-in-progress=true protection, and full cancelled-SHA (jobs=0) recovery diagnostics.
  const { inspectWorkflowMainConcurrency } = await import('../delivery.ts')
  assert.deepEqual(
    inspectWorkflowMainConcurrency(`concurrency:\n  group: deploy-\${{ github.ref }}\n  cancel-in-progress: true\n`),
    { mode: 'serial', cancelInProgress: true },
  )
  assert.deepEqual(
    inspectWorkflowMainConcurrency(
      `concurrency:\n  group: scaffold-\${{ github.ref }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\n`,
    ),
    { mode: 'serial', cancelInProgress: false },
  )

  const covRepo = 'acme/protected-app'
  const covShaPrev = '2'.repeat(40)
  const covShaEvicted = '3'.repeat(40)
  const covShaTip = '4'.repeat(40)
  const serialNoCancelYaml = Buffer.from(
    `concurrency:\n  group: wf-\${{ github.ref }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\n`,
    'utf8',
  ).toString('base64')
  const serialCancelYaml = Buffer.from(
    `concurrency:\n  group: deploy-\${{ github.ref }}\n  cancel-in-progress: true\n`,
    'utf8',
  ).toString('base64')

  const covGet = async (path: string) => {
    if (path.includes('/rules/branches/main')) {
      return [
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'CI gate' },
              { context: 'Scaffold smoke' },
              { context: 'Support list' },
              { context: 'External App Check' },
            ],
          },
        },
      ]
    }
    if (path.includes(`/commits/${covShaTip}/check-runs`)) {
      // Tip just pushed: only CI gate check-run exists yet; other required checks map via covShaPrev.
      return {
        total_count: 1,
        check_runs: [
          { name: 'CI gate', check_suite: { id: 9001 }, html_url: 'https://github.com/acme/protected-app/actions/runs/9101/job/1' },
        ],
      }
    }
    if (path.includes(`/commits/${covShaPrev}/check-runs`)) {
      return {
        total_count: 4,
        check_runs: [
          { name: 'CI gate', check_suite: { id: 8001 }, html_url: 'https://github.com/acme/protected-app/actions/runs/8101/job/1' },
          { name: 'Scaffold smoke', check_suite: { id: 8002 }, html_url: 'https://github.com/acme/protected-app/actions/runs/8102/job/2' },
          { name: 'Support list', check_suite: { id: 8003 }, html_url: 'https://github.com/acme/protected-app/actions/runs/8103/job/3' },
          { name: 'External App Check', check_suite: { id: 8999 }, html_url: 'https://external.example/checks/42' },
        ],
      }
    }
    if (path.includes('/contents/.github/workflows/ci.yml') || path.includes('/contents/.github/workflows/macos.yml')) {
      return { content: perShaYaml, encoding: 'base64' }
    }
    if (
      path.includes('/contents/.github/workflows/scaffold.yml') ||
      path.includes('/contents/.github/workflows/support.yml')
    ) {
      return { content: serialNoCancelYaml, encoding: 'base64' }
    }
    if (path.includes('/contents/.github/workflows/release.yml')) {
      // Even if YAML mistakenly had perShaYaml, serialMainWorkflows pins it strictly serial.
      return { content: perShaYaml, encoding: 'base64' }
    }
    if (path.includes('/actions/runs?')) {
      return {
        total_count: 11,
        workflow_runs: [
          // Tip SHA: configured ci.yml & macos.yml are per-sha (in_progress), unwatched scaffold.yml is queued while prev is running!
          { id: 9101, check_suite_id: 9001, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: covShaTip, status: 'in_progress', conclusion: null, html_url: '' },
          { id: 9102, check_suite_id: 9002, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: covShaTip, status: 'in_progress', conclusion: null, html_url: '' },
          { id: 9103, check_suite_id: 9003, path: '.github/workflows/scaffold.yml', event: 'push', head_branch: 'main', head_sha: covShaTip, status: 'queued', conclusion: null, html_url: 'https://github.com/acme/protected-app/actions/runs/9103' },
          { id: 9104, check_suite_id: 9004, path: '.github/workflows/support.yml', event: 'push', head_branch: 'main', head_sha: covShaTip, status: 'completed', conclusion: 'success', html_url: '' },
          { id: 9105, check_suite_id: 9005, path: '.github/workflows/release.yml', event: 'push', head_branch: 'main', head_sha: covShaTip, status: 'completed', conclusion: 'success', html_url: '' },
          // Evicted earlier landed SHA: 3 unwatched workflows (2 required + 1 serial release) cancelled with 0 jobs!
          { id: 8601, check_suite_id: 8601, path: '.github/workflows/scaffold.yml', event: 'push', head_branch: 'main', head_sha: covShaEvicted, status: 'completed', conclusion: 'cancelled', html_url: 'https://github.com/acme/protected-app/actions/runs/8601' },
          { id: 8602, check_suite_id: 8602, path: '.github/workflows/support.yml', event: 'push', head_branch: 'main', head_sha: covShaEvicted, status: 'completed', conclusion: 'cancelled', html_url: 'https://github.com/acme/protected-app/actions/runs/8602' },
          { id: 8603, check_suite_id: 8603, path: '.github/workflows/release.yml', event: 'push', head_branch: 'main', head_sha: covShaEvicted, status: 'completed', conclusion: 'cancelled', html_url: 'https://github.com/acme/protected-app/actions/runs/8603' },
          // Previous completed SHA used for check-run mapping + active scaffold run
          { id: 8101, check_suite_id: 8001, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: covShaPrev, status: 'completed', conclusion: 'success', html_url: '' },
          { id: 8102, check_suite_id: 8002, path: '.github/workflows/scaffold.yml', event: 'push', head_branch: 'main', head_sha: covShaPrev, status: 'in_progress', conclusion: null, html_url: '' },
          { id: 8103, check_suite_id: 8003, path: '.github/workflows/support.yml', event: 'push', head_branch: 'main', head_sha: covShaPrev, status: 'completed', conclusion: 'success', html_url: '' },
        ],
      }
    }
    if (path.includes('/actions/runs/8601/jobs') || path.includes('/actions/runs/8602/jobs') || path.includes('/actions/runs/8603/jobs')) {
      return { total_count: 0, jobs: [] }
    }
    throw Error('unexpected ' + path)
  }

  const covQueue = await mainPushQueue(
    covGet,
    'repos/' + covRepo,
    covShaTip,
    covRepo,
    'main',
    [{ head: covShaEvicted, issues: [1645] }],
    {
      requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/macos.yml'],
      serialMainWorkflows: ['.github/workflows/release.yml'],
    },
  )
  // Configured ci/macos are per-sha, YET pushQueue STILL blocks because discovered required scaffold.yml has a queued serial run!
  assert.equal(covQueue.safeToAdvance, false)
  assert.equal(covQueue.reason, 'target_ci_concurrency_queue')
  assert.equal(covQueue.workflow, '.github/workflows/scaffold.yml')
  assert.equal(covQueue.queuedRunId, 9103)
  assert.equal(covQueue.workflowCoverage?.protectionSource, 'rulesets')
  assert.deepEqual(
    covQueue.workflowCoverage?.unwatchedRequiredWorkflows.map((w) => w.workflow),
    ['.github/workflows/scaffold.yml', '.github/workflows/support.yml'],
  )
  assert.deepEqual(covQueue.workflowCoverage?.externalRequiredChecks, ['External App Check'])
  assert.deepEqual(covQueue.workflowCoverage?.unmappedRequiredChecks, [])
  // Pinned serial deployment workflow stays serial even when YAML contains github.sha!
  const releaseState = covQueue.workflows.find((w) => w.workflow === '.github/workflows/release.yml')
  assert.equal(releaseState?.concurrencyMode, 'serial')
  assert.equal(releaseState?.pinnedSerial, true)
  assert.equal(releaseState?.role, 'observed_push')
  // All 3 unwatched jobs=0 cancelled runs on covShaEvicted are surfaced in cancelledMainRuns AND grouped in cancelledMainShas.
  assert.equal(covQueue.cancelledMainRuns.length, 3)
  assert.equal(covQueue.cancelledMainRuns.every((r) => r.evicted && r.requiresApproval), true)
  assert.equal(covQueue.cancelledMainShas?.length, 1)
  assert.equal(covQueue.cancelledMainShas?.[0].head, covShaEvicted)
  assert.deepEqual(covQueue.cancelledMainShas?.[0].issues, [1645])
  assert.equal(covQueue.cancelledMainShas?.[0].evictedCount, 3)
  assert.deepEqual(
    covQueue.cancelledMainShas?.[0].missingRequiredChecks.sort(),
    ['Scaffold smoke', 'Support list'],
  )
  assert.equal(covQueue.cancelledMainShas?.[0].verifiedBlocked, true)

  // Dashboard surfaces both read-only configure_required_main_workflows and recover_cancelled_main_ci actions + guardReasons.
  const covBoard = dashboard(
    covRepo,
    'local-coordinator-only',
    { ...delivery, main: { sha: covShaTip, state: 'pending', count: 1, problems: [] } },
    rowsFull,
    [],
    4,
    [],
    emptyTeam,
    [],
    { ...direct, pushQueue: covQueue },
  )
  const cfgAction = covBoard.recovery.nextPermittedActions.find((a) => a.action === 'configure_required_main_workflows')
  assert.ok(cfgAction)
  assert.equal(cfgAction.readOnly, true)
  assert.ok(cfgAction.reason.includes('.github/workflows/scaffold.yml'))
  assert.ok(covBoard.recovery.guardReasons?.includes('unwatched_required_workflow:.github/workflows/scaffold.yml'))
  assert.equal(covBoard.recovery.main.cancelledMainShas?.[0].evictedCount, 3)

  // Serial workflow with cancel-in-progress: true blocks on even a SINGLE in_progress run (active.length > 0).
  const cancelInProgressTip = '5'.repeat(40)
  const cancelInProgressRepo = 'acme/deploy-cancel'
  const cancelInProgressQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) return []
      if (path.includes('/contents/.github/workflows/ci.yml')) return { content: perShaYaml, encoding: 'base64' }
      if (path.includes('/contents/.github/workflows/deploy.yml')) return { content: serialCancelYaml, encoding: 'base64' }
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 2,
          workflow_runs: [
            { id: 9201, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: cancelInProgressTip, status: 'completed', conclusion: 'success' },
            { id: 9202, path: '.github/workflows/deploy.yml', event: 'push', head_branch: 'main', head_sha: cancelInProgressTip, status: 'in_progress', conclusion: null },
          ],
        }
      }
      throw Error('unexpected ' + path)
    },
    'repos/' + cancelInProgressRepo,
    cancelInProgressTip,
    cancelInProgressRepo,
    'main',
    [],
    { requiredMainWorkflows: ['.github/workflows/ci.yml'] },
  )
  assert.equal(cancelInProgressQueue.safeToAdvance, false)
  assert.equal(cancelInProgressQueue.reason, 'target_ci_concurrency_queue')
  assert.equal(cancelInProgressQueue.workflow, '.github/workflows/deploy.yml')

  // Ruleset transient 503 fails closed (target_ci_concurrency_unknown), while 404 degrades gracefully without crashing.
  const rulesetErrTip = '6'.repeat(40)
  const rulesetErrRepo = 'acme/ruleset-err'
  const rulesetErrQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) throw Object.assign(Error('503 Service Unavailable'), { status: 503 })
      if (path.includes('/actions/runs?')) return { total_count: 0, workflow_runs: [] }
      throw Error('unexpected ' + path)
    },
    'repos/' + rulesetErrRepo,
    rulesetErrTip,
    rulesetErrRepo,
    'main',
    [],
    { requiredMainWorkflows: ['.github/workflows/ci.yml'] },
  )
  assert.equal(rulesetErrQueue.safeToAdvance, false)
  assert.equal(rulesetErrQueue.reason, 'target_ci_concurrency_unknown')
  assert.equal(rulesetErrQueue.workflowCoverage?.protectionSource, 'error')

  const ruleset404Tip = '7'.repeat(40)
  const ruleset404Repo = 'acme/classic-only'
  const ruleset404Queue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/rules/branches/')) throw Object.assign(Error('404 Not Found'), { status: 404 })
      if (path.includes('/branches/main')) return { protected: false }
      if (path.includes('/contents/.github/workflows/ci.yml')) return { content: perShaYaml, encoding: 'base64' }
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 1,
          workflow_runs: [
            { id: 9301, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: ruleset404Tip, status: 'completed', conclusion: 'success' },
          ],
        }
      }
      throw Error('unexpected ' + path)
    },
    'repos/' + ruleset404Repo,
    ruleset404Tip,
    ruleset404Repo,
    'main',
    [],
    { requiredMainWorkflows: ['.github/workflows/ci.yml'] },
  )
  assert.equal(ruleset404Queue.safeToAdvance, true)
  assert.equal(ruleset404Queue.workflowCoverage?.protectionSource, 'unavailable')

  // Classic branch protection fallback transient 503 fails closed WITHOUT poisoning branchProtectionCache,
  // and recovers cleanly on the next call.
  const classicFallbackRepo = 'acme/classic-transient'
  const classicTip = '8'.repeat(40)
  let classicFails = true
  const classicGet = async (path: string) => {
    if (path.includes('/rules/branches/')) throw Object.assign(Error('404 Not Found'), { status: 404 })
    if (path.includes('/branches/main')) {
      if (classicFails) throw Object.assign(Error('503 Service Unavailable'), { status: 503 })
      return { protected: true, protection: { enabled: true, required_status_checks: { contexts: ['CI gate'] } } }
    }
    if (path.includes('/commits/' + classicTip + '/check-runs')) {
      return {
        total_count: 1,
        check_runs: [{ name: 'CI gate', check_suite: { id: 9401 }, html_url: 'https://github.com/acme/classic-transient/actions/runs/9401/job/1' }],
      }
    }
    if (path.includes('/contents/.github/workflows/ci.yml')) return { content: perShaYaml, encoding: 'base64' }
    if (path.includes('/actions/runs?')) {
      return {
        total_count: 1,
        workflow_runs: [
          { id: 9401, check_suite_id: 9401, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: classicTip, status: 'completed', conclusion: 'success' },
        ],
      }
    }
    throw Error('unexpected ' + path)
  }
  const classicErr = await mainPushQueue(classicGet, 'repos/' + classicFallbackRepo, classicTip, classicFallbackRepo, 'main', [], {
    requiredMainWorkflows: ['.github/workflows/ci.yml'],
  })
  assert.equal(classicErr.safeToAdvance, false)
  assert.equal(classicErr.reason, 'target_ci_concurrency_unknown')
  assert.equal(classicErr.workflowCoverage?.protectionSource, 'error')
  classicFails = false
  const classicOk = await mainPushQueue(classicGet, 'repos/' + classicFallbackRepo, classicTip, classicFallbackRepo, 'main', [], {
    requiredMainWorkflows: ['.github/workflows/ci.yml'],
  })
  assert.equal(classicOk.safeToAdvance, true)
  assert.equal(classicOk.workflowCoverage?.protectionSource, 'branch_protection')
  assert.deepEqual(classicOk.workflowCoverage?.requiredChecks, ['CI gate'])

  // Historical mapping walks past a partially evicted (jobs=0) intermediate SHA back to an earlier fully-green SHA,
  // and tipSha check-runs never poison completedCheckRunsCache. Also tests pinned serial spawn-lag hold.
  const walkRepo = 'acme/walk-past-eviction'
  const walkShaGreen = 'a1'.repeat(20)
  const walkShaEvicted = 'a2'.repeat(20)
  const walkShaTip = 'a3'.repeat(20)
  let tipCheckRunsCalls = 0
  const walkGet = async (path: string) => {
    if (path.includes('/rules/branches/main')) {
      return [
        {
          type: 'required_status_checks',
          parameters: { required_status_checks: [{ context: 'CI gate' }, { context: 'Scaffold smoke' }] },
        },
      ]
    }
    if (path.includes(`/commits/${walkShaTip}/check-runs`)) {
      tipCheckRunsCalls++
      return {
        total_count: 1,
        check_runs: [
          { name: 'CI gate', check_suite: { id: 9501 }, html_url: 'https://github.com/acme/walk-past-eviction/actions/runs/9501/job/1' },
        ],
      }
    }
    if (path.includes(`/commits/${walkShaEvicted}/check-runs`)) {
      // Intermediate SHA had scaffold.yml evicted (jobs=0 -> zero Scaffold smoke check-run!)
      return {
        total_count: 1,
        check_runs: [
          { name: 'CI gate', check_suite: { id: 9451 }, html_url: 'https://github.com/acme/walk-past-eviction/actions/runs/9451/job/1' },
        ],
      }
    }
    if (path.includes(`/commits/${walkShaGreen}/check-runs`)) {
      return {
        total_count: 2,
        check_runs: [
          { name: 'CI gate', check_suite: { id: 9401 }, html_url: 'https://github.com/acme/walk-past-eviction/actions/runs/9401/job/1' },
          { name: 'Scaffold smoke', check_suite: { id: 9402 }, html_url: 'https://github.com/acme/walk-past-eviction/actions/runs/9402/job/2' },
        ],
      }
    }
    if (path.includes('/contents/.github/workflows/ci.yml')) return { content: perShaYaml, encoding: 'base64' }
    if (path.includes('/contents/.github/workflows/scaffold.yml') || path.includes('/contents/.github/workflows/release.yml')) {
      return { content: serialNoCancelYaml, encoding: 'base64' }
    }
    if (path.includes('/actions/runs?')) {
      return {
        total_count: 6,
        workflow_runs: [
          // Tip: ci.yml completed fast, scaffold.yml NOT spawned yet, release.yml NOT spawned yet while older release.yml is running!
          { id: 9501, check_suite_id: 9501, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: walkShaTip, status: 'completed', conclusion: 'success' },
          // Intermediate evicted SHA (newest historical): ci.yml passed, scaffold.yml cancelled (jobs=0), release.yml still running!
          { id: 9451, check_suite_id: 9451, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: walkShaEvicted, status: 'completed', conclusion: 'success' },
          { id: 9452, check_suite_id: 9452, path: '.github/workflows/scaffold.yml', event: 'push', head_branch: 'main', head_sha: walkShaEvicted, status: 'completed', conclusion: 'cancelled' },
          { id: 9453, check_suite_id: 9453, path: '.github/workflows/release.yml', event: 'push', head_branch: 'main', head_sha: walkShaEvicted, status: 'in_progress', conclusion: null },
          // Earlier fully-green SHA: both ci.yml and scaffold.yml passed!
          { id: 9401, check_suite_id: 9401, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: walkShaGreen, status: 'completed', conclusion: 'success' },
          { id: 9402, check_suite_id: 9402, path: '.github/workflows/scaffold.yml', event: 'push', head_branch: 'main', head_sha: walkShaGreen, status: 'completed', conclusion: 'success' },
        ],
      }
    }
    if (path.includes('/actions/runs/9452/jobs')) return { total_count: 0, jobs: [] }
    throw Error('unexpected ' + path)
  }
  const walkQueue1 = await mainPushQueue(walkGet, 'repos/' + walkRepo, walkShaTip, walkRepo, 'main', [], {
    requiredMainWorkflows: ['.github/workflows/ci.yml'],
    serialMainWorkflows: ['.github/workflows/release.yml'],
  })
  // Discovered scaffold.yml from walkShaGreen past evicted walkShaEvicted AND blocked on workflow_run_not_spawned!
  assert.equal(walkQueue1.safeToAdvance, false)
  assert.equal(walkQueue1.reason, 'workflow_run_not_spawned')
  assert.equal(walkQueue1.workflow, '.github/workflows/scaffold.yml')
  assert.deepEqual(walkQueue1.workflowCoverage?.unwatchedRequiredWorkflows.map((w) => w.workflow), [
    '.github/workflows/scaffold.yml',
  ])
  // Pinned serial release.yml also holds spawn-lag window (active on walkShaEvicted, !tipRun on walkShaTip).
  const walkRelease = walkQueue1.workflows.find((w) => w.workflow === '.github/workflows/release.yml')
  assert.equal(walkRelease?.safeToAdvance, false)
  assert.equal(walkRelease?.reason, 'workflow_run_not_spawned')
  // Second call still queries tipSha check-runs (never cached for tipSha!).
  await mainPushQueue(walkGet, 'repos/' + walkRepo, walkShaTip, walkRepo, 'main', [], {
    requiredMainWorkflows: ['.github/workflows/ci.yml'],
    serialMainWorkflows: ['.github/workflows/release.yml'],
  })
  assert.equal(tipCheckRunsCalls, 2)

  // mainChecks fails closed when an unwatched push workflow is cancelled/queued on sha OR a requiredMainChecks context is missing.
  const { mainChecks: checkMainFn } = await import('../delivery.ts')
  const unwatchedCancelledMain = await checkMainFn(
    async (path: string) => {
      if (path.includes('/check-runs?'))
        return { total_count: 1, check_runs: [{ id: 1, name: 'CI gate', conclusion: 'success', html_url: '' }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 2,
          workflow_runs: [
            { id: 1, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: covShaEvicted, status: 'completed', conclusion: 'success', html_url: '' },
            { id: 2, path: '.github/workflows/scaffold.yml', event: 'push', head_branch: 'main', head_sha: covShaEvicted, status: 'completed', conclusion: 'cancelled', html_url: '' },
          ],
        }
      }
      throw Error('unexpected ' + path)
    },
    'repos/' + covRepo,
    covShaEvicted,
    covRepo,
    'main',
    {
      requiredMainWorkflows: ['.github/workflows/ci.yml'],
      requiredMainChecks: ['CI gate', 'Scaffold smoke'],
    },
  )
  assert.equal(unwatchedCancelledMain.state, 'cancelled')
  assert.deepEqual(unwatchedCancelledMain.missingRequiredChecks, ['Scaffold smoke'])
  assert.ok(unwatchedCancelledMain.guardReasons?.includes('cancelled_push_workflow:.github/workflows/scaffold.yml'))
  assert.ok(unwatchedCancelledMain.guardReasons?.includes('missing_required_main_check:Scaffold smoke'))
})

test('full-fleet multi-host saturation isolates one stale slot and fans out dispatchPlan across all 4 hosts', () => {
  const mainSha = 'a'.repeat(40)
  const batchHead = 'b'.repeat(40)
  const now = Date.now()
  const makeSlot = (slot: string, roles: ('build' | 'review' | 'linux' | 'macos' | 'windows')[]) => ({
    slot,
    roles,
    source: 'enrolled' as const,
    revoked: false,
    enrolledAt: now - 60000,
    active: { reservations: 0, candidateChecks: 0, slices: 0, inspections: 0 },
  })
  const fleet14 = [
    makeSlot('macmini-1@11111111-1111-4111-8111-111111111111', ['build', 'macos', 'review']),
    makeSlot('macmini-2@11111111-1111-4111-8111-111111111112', ['build', 'macos', 'review']),
    makeSlot('macmini-3@11111111-1111-4111-8111-111111111113', ['build', 'macos', 'review']),
    makeSlot('macmini-4@11111111-1111-4111-8111-111111111114', ['build', 'macos', 'review']),
    makeSlot('win-sgkang-1@22222222-2222-4222-8222-222222222221', ['build', 'windows', 'review']),
    makeSlot('win-sgkang-2@22222222-2222-4222-8222-222222222222', ['build', 'windows', 'review']),
    makeSlot('win-sgkang-3@22222222-2222-4222-8222-222222222223', ['build', 'windows', 'review']),
    makeSlot('win-sgkang-4@22222222-2222-4222-8222-222222222224', ['build', 'windows', 'review']),
    makeSlot('boat-linux-1@33333333-3333-4333-8333-333333333331', ['build', 'linux', 'review']),
    makeSlot('boat-linux-2@33333333-3333-4333-8333-333333333332', ['build', 'linux', 'review']),
    makeSlot('boat-linux-3@33333333-3333-4333-8333-333333333333', ['build', 'linux', 'review']),
    makeSlot('boat-linux-4@33333333-3333-4333-8333-333333333334', ['build', 'linux', 'review']),
    makeSlot('air-macbook-1@44444444-4444-4444-8444-444444444441', ['build', 'macos', 'review']),
    makeSlot('air-macbook-2@44444444-4444-4444-8444-444444444442', ['build', 'macos', 'review']),
  ]
  const readyIssues = Array.from({ length: 12 }, (_, idx) => ({
    repo: 'gronxb/bake-native',
    number: 1641 + idx,
    url: `https://github.com/gronxb/bake-native/issues/${1641 + idx}`,
    title: `Independent task ${idx + 1}`,
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    revision: `rev-${idx + 1}`,
    labels: ['bakery:ready'],
    owners: [] as string[],
    assign: null,
    priority: 'P1',
    parent: null,
    children: 0,
    scope: { paths: [`packages/mod-${idx + 1}/src/index.ts`], devices: [] as string[], dependsOn: [] as number[] },
  }))
  const delivery = {
    branch: 'main',
    truncated: false,
    main: { sha: mainSha, state: 'pending' as const, count: 1, problems: [] },
    pulls: [],
  }
  const direct = {
    continuousLanding: true,
    lastLandedHead: mainSha,
    batches: [
      {
        id: 'batch-1',
        candidateIds: ['cand-1'],
        authors: ['macmini-1'],
        issues: [1640],
        core: false,
        parent: mainSha,
        head: batchHead,
        ref: 'refs/heads/bakery/check/' + batchHead,
        state: 'checking' as const,
        missing: ['macos', 'linux'] as ('macos' | 'linux')[],
        checks: [],
      },
    ],
    staleChecks: [
      {
        id: 'old-batch',
        head: 'c'.repeat(40),
        gate: 'windows' as const,
        agent: 'win-sgkang-1@22222222-2222-4222-8222-222222222221',
        expires: now - 60000,
        outcome: 'active' as const,
        issues: [1639],
        reconcile: true as const,
      },
    ],
    candidates: [],
    pendingBisects: 0,
    metrics: {
      landedCandidates: 5,
      landedBatches: 3,
      avgBatchSize: 1.67,
      bisectedBatches: 0,
      supersededBatches: 0,
      activeBatches: 1,
      queuedCandidates: 0,
      blockedCandidates: 0,
      pendingBisects: 0,
      gates: {
        review: { waiting: 0, active: 0, slots: 14 },
        linux: { waiting: 1, active: 0, slots: 4 },
        macos: { waiting: 1, active: 0, slots: 6 },
        windows: { waiting: 0, active: 0, slots: 4 },
      },
      bottleneck: 'macos verification (1 batch waiting)',
    },
    slots: fleet14,
  }
  const teamSummary = {
    roster: [],
    work: [],
    checks: [],
    awaitingMain: [],
    activeCandidateChecks: 0,
    maxActive: null,
  }

  const board = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    delivery,
    readyIssues as never,
    [],
    14,
    [],
    teamSummary as never,
    [],
    direct as never,
  )

  // Stale win-sgkang-1 still surfaces explicit_stop_required & confirm_stop,
  // YET the 13 healthy idle slots across all 4 hosts remain fully dispatchable!
  assert.equal(board.recovery.waiting.status, 'explicit_stop_required')
  assert.ok(board.recovery.nextPermittedActions.some((a) => a.action === 'confirm_stop'))
  assert.equal(board.recovery.saturation.shouldDispatch, true)
  assert.equal(board.recovery.saturation.enrolledSlots, 14)
  assert.equal(board.recovery.saturation.staleSlots, 1)
  assert.equal(board.recovery.saturation.idleSlots, 13)

  const byHost = board.recovery.saturation.byHost ?? []
  assert.deepEqual(
    byHost.map((h) => [h.host, h.enrolled, h.stale, h.idle]),
    [
      ['macmini', 4, 0, 4],
      ['win-sgkang', 4, 1, 3],
      ['boat-linux', 4, 0, 4],
      ['air-macbook', 2, 0, 2],
    ],
  )

  const plan = board.recovery.saturation.dispatchPlan ?? []
  assert.equal(plan.length, 13, 'all 13 healthy idle slots receive a planned verify or build assignment')
  assert.ok(!plan.some((p) => p.slot === 'win-sgkang-1'), 'stale slot must be excluded from dispatchPlan')
  assert.ok(plan.some((p) => p.action === 'verify' && p.gate === 'macos' && p.slot !== 'macmini-1'), 'respects zero self-review')
  assert.ok(plan.some((p) => p.action === 'verify' && p.gate === 'linux' && p.host === 'boat-linux'))
  assert.deepEqual(
    new Set(plan.map((p) => p.host)),
    new Set(['macmini', 'win-sgkang', 'boat-linux', 'air-macbook']),
    'fan-out covers ALL 4 hosts simultaneously',
  )

  // If ALL enrolled slots are stale (0 healthy idle), shouldDispatch flips false with confirm_stop_before_dispatch.
  const onlyStaleBoard = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    delivery,
    readyIssues as never,
    [],
    14,
    [],
    teamSummary as never,
    [],
    { ...direct, slots: [fleet14[4]] } as never,
  )
  assert.equal(onlyStaleBoard.recovery.saturation.shouldDispatch, false)
  assert.equal(onlyStaleBoard.recovery.saturation.reason, 'confirm_stop_before_dispatch')

  // If only an idle macOS-only slot exists and only a windows gate is waiting (0 builds), report no_matching_idle_slot.
  const mismatchBoard = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    delivery,
    [],
    [],
    14,
    [],
    teamSummary as never,
    [],
    {
      ...direct,
      staleChecks: [],
      batches: [{ ...direct.batches[0], missing: ['windows'] }],
      slots: [makeSlot('air-macbook-1@44444444-4444-4444-8444-444444444441', ['macos'])],
    } as never,
  )
  assert.equal(mismatchBoard.recovery.saturation.shouldDispatch, false)
  assert.equal(mismatchBoard.recovery.saturation.reason, 'no_matching_idle_slot')

  // When an expired writable reservation on macmini-1 blocks overlapping #1642 while macmini-2 is idle
  // (0 runnable work), saturation.reason must report confirm_stop_before_dispatch (NEVER queue_clear).
  const sharedPath = 'packages/shared/src/core.ts'
  const overlappingIssues = [
    { ...readyIssues[0], number: 1641, scope: { paths: [sharedPath], devices: [], dependsOn: [] } },
    { ...readyIssues[1], number: 1642, scope: { paths: [sharedPath], devices: [], dependsOn: [] } },
  ]
  const expiredWritableClaim = {
    generation: 1,
    number: 1641,
    owner: fleet14[0].slot,
    revision: overlappingIssues[0].revision,
    scope: overlappingIssues[0].scope,
    parentUrl: null,
    assignment: null,
    fence: 'f-expired-write',
    expires: now - 60000,
  }
  const staleBlocksAllBoard = dashboard(
    'gronxb/bake-native',
    'local-coordinator-only',
    { ...delivery, main: { sha: mainSha, state: 'passed' as const, count: 1, problems: [] } },
    overlappingIssues as never,
    [expiredWritableClaim],
    14,
    [],
    teamSummary as never,
    [],
    { ...direct, batches: [], staleChecks: [], slots: [fleet14[0], fleet14[1]] } as never,
  )
  assert.equal(staleBlocksAllBoard.recovery.waiting.status, 'explicit_stop_required')
  assert.equal(staleBlocksAllBoard.recovery.saturation.idleSlots, 1)
  assert.equal(staleBlocksAllBoard.recovery.saturation.staleSlots, 1)
  assert.equal(staleBlocksAllBoard.recovery.saturation.shouldDispatch, false)
  assert.equal(staleBlocksAllBoard.recovery.saturation.reason, 'confirm_stop_before_dispatch')
})

test('per-repository policy defaults fail closed and supports dynamic custom verification gates', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { DatabaseSync } = await import('node:sqlite')
  const { clearRepoPolicyCache, deviceCode, repoPolicy } = await import('../repoPolicy.ts')
  const { candidates } = await import('../candidates.ts')
  const { reservations } = await import('../queue.ts')
  const { activeGatesOf, gateCells } = await import('../src/fleetView.ts')

  // Unconfigured repository fails closed with zero hardcoded target-repo rules.
  const emptyPolicy = repoPolicy('acme/unconfigured')
  assert.equal(Boolean(emptyPolicy.statusWrite), false)
  assert.equal(Boolean(emptyPolicy.priorityWrite), false)
  assert.equal(Boolean(emptyPolicy.trainPolicy), false)
  assert.equal(Boolean(emptyPolicy.workflowLifecycle), false)
  assert.equal(emptyPolicy.requiredMainWorkflows, undefined)
  assert.equal(deviceCode(['native/android/Main.kt', 'ios/App.swift', 'rust/core.rs']), 'none')

  // Explicit policy file loads per-repo rules cleanly and stays isolated to matching repo only.
  const dir = mkdtempSync(join(tmpdir(), 'bakery-policy-'))
  const policyPath = join(dir, 'policy.json')
  writeFileSync(
    policyPath,
    JSON.stringify({
      'acme/web-app': {
        gates: ['review', 'web'],
        statusWrite: true,
        priorityWrite: true,
        requiredMainWorkflows: ['.github/workflows/web.yml'],
        deviceRules: [{ name: 'browser', pattern: '^apps/web/' }],
      },
    }),
  )
  const prevPolicyEnv = process.env.BAKERY_REPO_POLICY_FILE
  process.env.BAKERY_REPO_POLICY_FILE = policyPath
  clearRepoPolicyCache()
  t.after(() => {
    if (prevPolicyEnv === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevPolicyEnv
    clearRepoPolicyCache()
    rmSync(dir, { recursive: true, force: true })
  })

  const webPolicy = repoPolicy('acme/web-app')
  assert.deepEqual(webPolicy.gates, ['review', 'web'])
  assert.equal(webPolicy.statusWrite, true)
  assert.equal(webPolicy.priorityWrite, true)
  assert.deepEqual(webPolicy.requiredMainWorkflows, ['.github/workflows/web.yml'])
  assert.equal(deviceCode(['apps/web/index.tsx'], webPolicy.deviceRules), 'browser')
  assert.equal(repoPolicy('acme/other').statusWrite, undefined)

  // Dynamic 2-gate queue (review + web) stages, prioritizes specialized gate before review,
  // lands without linux/macos/windows, and exposes only ['review', 'web'] in status, metrics & UI view.
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = candidates(db, 'acme/web-app', { gates: webPolicy.gates })
  const jobs = reservations(db, 'acme/web-app')
  const scope = { paths: ['apps/web/app.tsx'], devices: [], dependsOn: [] }
  const rowItem = {
    repo: 'acme/web-app',
    number: 1,
    url: 'https://github.com/acme/web-app/issues/1',
    title: 'Web button',
    group: 'Open' as const,
    stage: 'Todo' as const,
    workflow: 'ready' as const,
    revision: 'r1',
    labels: ['bakery:ready'],
    owners: [] as string[],
    assign: null,
    priority: 'P1',
    parent: null,
    children: 0,
    scope,
  }
  const claim = jobs.claim([rowItem as never], 1, 'web-1@11111111-1111-4111-8111-111111111111', 'req-web-build', 'r1', scope)
  const shaBase = '1'.repeat(40)
  const shaHead = '2'.repeat(40)
  const cid = queue.submit(claim, shaHead, shaBase)
  const batch = queue.stageBatch({
    candidateIds: [cid],
    parent: shaBase,
    head: shaHead,
    commits: { [cid]: shaHead },
    core: false,
  })
  assert.deepEqual(queue.missingFor(batch), ['review', 'web'])
  const firstTake = queue.take('web-2@22222222-2222-4222-8222-222222222222', 'req-v1', ['review', 'web'])!
  assert.equal(firstTake.gate, 'web', 'scarce non-review gate prioritized first')
  queue.report(firstTake.agent, firstTake.fence, shaHead, 'pass', 4, 'web suite ok')
  const secondTake = queue.take('web-2@22222222-2222-4222-8222-222222222222', 'req-v2', ['review', 'web'])!
  assert.equal(secondTake.gate, 'review')
  queue.report(secondTake.agent, secondTake.fence, shaHead, 'pass', 1, 'review ok')
  assert.deepEqual(queue.missingFor(batch), [])

  const st = queue.status()
  assert.deepEqual(st.gates, ['review', 'web'])
  const m = queue.metrics([['build', 'web', 'review']])
  assert.deepEqual(Object.keys(m.gates), ['review', 'web'])
  assert.deepEqual(activeGatesOf({ ...st, metrics: m, slots: [] } as never), ['review', 'web'])
  assert.deepEqual(
    gateCells(st.batches[0] as never, st.gates).map((c) => [c.gate, c.state]),
    [
      ['review', 'pass'],
      ['web', 'pass'],
    ],
  )
  const tel = queue.telemetry({ sinceHours: 24, limit: 10 })
  assert.deepEqual(Object.keys(tel.latenciesMs.gateDurationByGate), ['review', 'web'])

  // Malformed policy JSON fails closed instead of silently dropping guards; partial map errors stay isolated to the broken repo.
  writeFileSync(
    policyPath,
    JSON.stringify({
      'acme/web-app': { gates: ['review', 'web'], excludePullLabels: ['release'] },
      'acme/broken': { gates: ['build'] },
      'acme/redos': { deviceRules: [{ name: 'bad', pattern: '(a+)+$' }] },
      'acme/badregex': { deviceRules: [{ name: 'bad', pattern: '[unclosed' }] },
      'acme/.github': { statusWrite: true },
    }),
  )
  clearRepoPolicyCache()
  assert.deepEqual(repoPolicy('acme/web-app').gates, ['review', 'web'])
  assert.equal(repoPolicy('acme/.github').statusWrite, true)
  assert.throws(() => repoPolicy('acme/broken'), /Invalid repository policy/)
  assert.throws(() => repoPolicy('acme/redos'), /Invalid repository policy/)
  assert.throws(() => repoPolicy('acme/badregex'), /Invalid repository policy/)
  assert.equal(deviceCode(['a.ts'], [{ name: 'bad', pattern: '(a+)+$' }]), 'shared')

  writeFileSync(policyPath, '{ broken json')
  clearRepoPolicyCache()
  assert.throws(() => repoPolicy('acme/web-app'), /Invalid JSON/)

  // Restore valid policy and verify PR-mode team.ts excludes bakery:manual and configured excludePullLabels.
  writeFileSync(
    policyPath,
    JSON.stringify({
      'acme/web-app': { excludePullLabels: ['release'] },
    }),
  )
  clearRepoPolicyCache()
  const teamDb = new DatabaseSync(':memory:')
  t.after(() => teamDb.close())
  const tStore = (await import('../team.ts')).team(teamDb, 'acme/web-app')
  const tJobs = reservations(teamDb, 'acme/web-app')
  tStore.register({ agent: 'author', role: 'implement', capabilities: ['build'] })
  tStore.register({ agent: 'verifier', role: 'verify', capabilities: ['acceptance'] })
  const tClaim = tJobs.claim([rowItem as never], 1, 'author', 'req-team-1', 'r1', scope)
  const basePull = {
    number: 99,
    head: 'h'.repeat(40),
    base: 'b'.repeat(40),
    profile: { size: 'S', lines: 10, files: 1, risk: 'Low risk', evidence: 'ok', slices: ['acceptance'] },
    issues: [1],
    labels: [] as string[],
  }
  tStore.submit('author', 1, tClaim.fence, basePull, 'ready')
  const manualSummary = tStore.summary([{ ...basePull, labels: ['bakery:manual'] }])
  assert.equal(manualSummary.work[0]?.next, 'Parked')
  assert.equal(tStore.take('verifier', 'req-t-manual', [{ ...basePull, labels: ['bakery:manual'] }]), null)
  const releaseSummary = tStore.summary([{ ...basePull, labels: ['release'] }])
  assert.equal(releaseSummary.work[0]?.next, 'Parked')
  assert.equal(tStore.take('verifier', 'req-t-release', [{ ...basePull, labels: ['release'] }]), null)

  // auth.ts TS-side path traversal guards reject '..' before IPC dispatch.
  const authMod = await import('../auth.ts')
  assert.throws(() => authMod.createLabel('1', 'repos/acme/../labels', { name: 'x' }), /Invalid label path/)
  assert.throws(() => authMod.removePriority('1', 'repos/acme/../issues/1/labels', 'P1'), /Invalid priority/)
  assert.throws(() => authMod.patchStatus('1', 'repos/acme/../issues/1', 'Done'), /Invalid issue path/)
  assert.throws(() => authMod.removeStage('1', 'repos/acme/../issues/1/labels', 'bakery:ready'), /Invalid Bakery stage/)
})

test('PR overlap holds remain fail-closed while surfacing exact overlapping files, actual conflicts, owners, central-registry serial tags, and resolution order', async (t) => {
  const { clearRepoPolicyCache } = await import('../repoPolicy.ts')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'bakery-overlap-policy-'))
  const policyPath = join(dir, 'policy.json')
  const prevPolicyFile = process.env.BAKERY_REPO_POLICY_FILE
  t.after(() => {
    if (prevPolicyFile === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevPolicyFile
    clearRepoPolicyCache()
    rmSync(dir, { recursive: true, force: true })
  })

  const testRepo = 'acme/widget'
  writeFileSync(
    policyPath,
    JSON.stringify({
      repo: testRepo,
      serialRegistryPaths: ['registry/device-tests.json'],
    }),
  )
  process.env.BAKERY_REPO_POLICY_FILE = policyPath
  clearRepoPolicyCache()

  const issue1654 = {
    number: 1654,
    title: 'Android feature with central test registry entry',
    group: 'Open',
    stage: 'Todo',
    workflow: 'ready',
    revision: 'r1',
    repo: testRepo,
    priority: 'P1',
    owners: [],
    labels: ['bakery:ready'],
    children: 0,
    scope: { paths: ['registry/device-tests.json', 'native/android/feature.kt'], devices: [], dependsOn: [] },
  }
  const makePull = (num: number, opts: { files: string[]; mergeable: string; draft: boolean; author: string }) => ({
    number: num,
    title: `PR #${num}`,
    url: `https://example.com/${num}`,
    author: opts.author,
    draft: opts.draft,
    head: String(num).padStart(40, 'a'),
    base: 'b'.repeat(40),
    target: 'main',
    source: `branch-${num}`,
    labels: [],
    files: opts.files,
    issues: [],
    failedChecks: [],
    ci: 'SUCCESS',
    review: 'REVIEW_REQUIRED',
    mergeable: opts.mergeable,
    nextAction: opts.draft ? 'Finish draft' : 'Review changes',
    gate: 'review',
    waitingHours: 1,
    dependsOn: [],
    overlaps: [],
    blocker: false,
  })
  const delivery = {
    branch: 'main',
    main: { sha: 'b'.repeat(40), state: 'passed', problems: [], count: 1, incomplete: false, passed: ['CI'] },
    truncated: false,
    pulls: [
      makePull(1403, { files: ['native/android/feature.kt', 'native/android/root.kt'], mergeable: 'MERGEABLE', draft: true, author: 'alice' }),
      makePull(1426, { files: ['registry/device-tests.json'], mergeable: 'CONFLICTING', draft: true, author: 'bob' }),
      makePull(1448, { files: ['registry/device-tests.json'], mergeable: 'MERGEABLE', draft: true, author: 'carol' }),
      makePull(1498, { files: ['registry/device-tests.json'], mergeable: 'MERGEABLE', draft: false, author: 'dave' }),
      makePull(1565, { files: ['registry/device-tests.json'], mergeable: 'MERGEABLE', draft: true, author: 'erin' }),
    ],
  }
  const board = dashboard(testRepo, 'local-coordinator-only', delivery as never, [issue1654 as never], [], 8)
  // Fail-closed: #1654 stays held and is never dispatched in ready while overlapping PRs exist.
  assert.equal(board.ready.length, 0)
  assert.equal(board.held.length, 1)
  const held = board.held[0]
  assert.ok(held.reason.includes('Check overlap with PR #1403, #1426, #1448, #1498, #1565'))
  assert.ok(Array.isArray(held.overlaps) && held.overlaps.length === 5)

  // Resolution order: non-draft clean (#1498) first, then clean drafts (#1403, #1448, #1565), then conflicting draft (#1426).
  assert.deepEqual(
    held.overlaps.map((o) => [o.resolutionOrder, o.pull, o.conflicting, o.integrationMode, o.owner]),
    [
      [1, 1498, false, 'serial_registry', 'dave'],
      [2, 1403, false, 'standard_overlap', 'alice'],
      [3, 1448, false, 'serial_registry', 'carol'],
      [4, 1565, false, 'serial_registry', 'erin'],
      [5, 1426, true, 'resolve_conflict_first', 'bob'],
    ],
  )
  // Exact overlapping file matching (only overlapping files, never unrelated PR files like root.kt).
  const p1403 = held.overlaps.find((o) => o.pull === 1403)!
  assert.deepEqual(p1403.files, ['native/android/feature.kt'])
  assert.deepEqual(p1403.registryFiles, [])
  assert.equal(p1403.centralRegistryOnly, false)

  const p1426 = held.overlaps.find((o) => o.pull === 1426)!
  assert.deepEqual(p1426.files, ['registry/device-tests.json'])
  assert.deepEqual(p1426.registryFiles, ['registry/device-tests.json'])
  assert.equal(p1426.centralRegistryOnly, true)
  assert.equal(p1426.conflicting, true)

  // Without serialRegistryPaths opt-in, no central-registry classification is hardcoded.
  writeFileSync(policyPath, JSON.stringify({ repo: testRepo }))
  clearRepoPolicyCache()
  const boardNoPolicy = dashboard(testRepo, 'local-coordinator-only', delivery as never, [issue1654 as never], [], 8)
  const p1498NoPolicy = boardNoPolicy.held[0].overlaps!.find((o) => o.pull === 1498)!
  assert.deepEqual(p1498NoPolicy.registryFiles, [])
  assert.equal(p1498NoPolicy.centralRegistryOnly, false)
  assert.equal(p1498NoPolicy.integrationMode, 'standard_overlap')

  // Live openPulls() requests and preserves `mergeable` when serialRegistryPaths is configured (no deferredCheckPolicy needed).
  const seenOpenPullsQueries: string[] = []
  const livePulled = await openPulls(
    assert.fail,
    testRepo,
    async (fields) => {
      seenOpenPullsQueries.push(fields)
      return {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 1426,
              title: 'Draft with conflict',
              url: 'https://example.com/1426',
              author: { login: 'bob' },
              isDraft: true,
              headRefOid: 'a'.repeat(40),
              baseRefOid: 'b'.repeat(40),
              baseRefName: 'main',
              headRefName: 'draft-1426',
              isCrossRepository: false,
              labels: { nodes: [] },
              reviewDecision: 'REVIEW_REQUIRED',
              baseRef: { target: { oid: 'b'.repeat(40) } },
              mergeable: 'CONFLICTING',
              additions: 5,
              deletions: 1,
              updatedAt: '2026-12-30T10:00:00Z',
              changedFiles: 1,
              files: { nodes: [{ path: 'registry/device-tests.json' }], pageInfo: { hasNextPage: false, endCursor: null } },
              closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
              commits: { nodes: [{ commit: { oid: 'a'.repeat(40), committedDate: '2026-12-30T10:00:00Z', statusCheckRollup: { state: 'SUCCESS', contexts: { pageInfo: { hasPreviousPage: false }, nodes: [] } } } }] },
            },
          ],
        },
      }
    },
    { policy: { serialRegistryPaths: ['./registry/device-tests.json'] } },
  )
  assert.ok(seenOpenPullsQueries[0].includes('mergeable'))
  assert.equal(livePulled.rows[0].mergeable, 'CONFLICTING')

  // UI overlap formatter never reports "No git conflict" when mergeability is UNKNOWN.
  const { formatOverlapSummary } = await import('../src/fleetView.ts')
  const unknownBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    {
      ...delivery,
      pulls: [
        makePull(1448, { files: ['registry/device-tests.json'], mergeable: 'UNKNOWN', draft: true, author: 'carol' }),
        makePull(1498, { files: ['registry/device-tests.json'], mergeable: 'MERGEABLE', draft: false, author: 'dave' }),
      ],
    } as never,
    [issue1654 as never],
    [],
    8,
  )
  const unknownSummary = formatOverlapSummary(unknownBoard.held[0].overlaps!)
  assert.ok(unknownSummary.includes('Conflict status unknown (1/2)'), unknownSummary)
  assert.ok(!unknownSummary.includes('No git conflict'), unknownSummary)

  const conflictAndUnknownBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    {
      ...delivery,
      pulls: [
        makePull(1426, { files: ['registry/device-tests.json'], mergeable: 'CONFLICTING', draft: true, author: 'bob' }),
        makePull(1448, { files: ['registry/device-tests.json'], mergeable: 'UNKNOWN', draft: true, author: 'carol' }),
      ],
    } as never,
    [issue1654 as never],
    [],
    8,
  )
  const mixedSummary = formatOverlapSummary(conflictAndUnknownBoard.held[0].overlaps!)
  assert.ok(mixedSummary.includes('1 conflict (#1426)'), mixedSummary)
  assert.ok(mixedSummary.includes('1 unknown'), mixedSummary)

  const cleanSummary = formatOverlapSummary(
    dashboard(
      testRepo,
      'local-coordinator-only',
      {
        ...delivery,
        pulls: [makePull(1498, { files: ['registry/device-tests.json'], mergeable: 'MERGEABLE', draft: false, author: 'dave' })],
      } as never,
      [issue1654 as never],
      [],
      8,
    ).held[0].overlaps!,
  )
  assert.ok(cleanSummary.includes('No git conflict'), cleanSummary)
})

test('dashboard and swarm prioritize scoped PR edits for blocked/conflicting drafts and hold overlapping issues', async () => {
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { orderPulls } = await import('../delivery.ts')
  const { row } = await import('../src/mobileData.ts')

  const testRepo = 'acme/widget'
  const baseSha = 'a'.repeat(40)
  const head1 = '1'.repeat(40)
  const head2 = '2'.repeat(40)

  const draftConflictPr = {
    number: 1578,
    title: 'Fix markdown suite',
    url: 'https://github.com/acme/widget/pull/1578',
    author: 'alice',
    draft: true,
    head: head1,
    base: baseSha,
    target: 'main',
    source: 'fix/markdown',
    labels: [],
    files: ['packages/markdown/src/render.ts'],
    issues: [],
    failedChecks: ['unit'],
    ci: 'FAILURE',
    review: 'UNKNOWN',
    mergeable: 'MERGEABLE',
  }
  const cleanIssue = row({
    number: 1700,
    title: 'Update exception list',
    state: 'open',
    status: { name: 'Todo' },
    updated_at: 'r1',
    repository_url: 'https://api.github.com/repos/' + testRepo,
    labels: [{ name: 'bakery:ready' }],
    assignees: [],
    sub_issues_summary: { total: 0 },
    body: '```bakery\n{"paths":["tools/ci-exceptions.json"]}\n```',
  })
  const delivery = {
    branch: 'main',
    main: { sha: baseSha, state: 'passed', problems: [], count: 1, incomplete: false, passed: ['CI'] },
    truncated: false,
    pulls: orderPulls([draftConflictPr], 'main', baseSha),
  }

  // 1. Default to inspection: conflicting draft PR is surfaced as inspect_pull with editEligible=true + edit_pull in nextPermittedActions.
  const initialBoard = dashboard(testRepo, 'local-coordinator-only', delivery as never, [cleanIssue], [], 4)
  assert.ok(initialBoard.recovery.nextPermittedActions.some((a) => a.action === 'edit_pull' && a.ref === 'PR #1578'))
  const initialWave = frame(initialBoard, 4)
  const firstBrief = initialWave.briefs.find((b) => b.kind === 'inspect_pull' && b.number === 1578)
  assert.ok(firstBrief && firstBrief.kind === 'inspect_pull' && firstBrief.editEligible === true)
  assert.equal(firstBrief.sourceBranch, 'fix/markdown')

  // 2. Once inspection finishes blocked, swarm emits prioritized edit_pull brief ahead of new issue builds.
  const blockedRecord = {
    number: 1578,
    head: head1,
    base: baseSha,
    target: 'main',
    owner: 'reviewer-1',
    expires: Date.now() + 600_000,
    outcome: 'blocked' as const,
    evidence: 'Remove stale entry in tools/ci-exceptions.json',
  }
  const blockedBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    delivery as never,
    [cleanIssue],
    [],
    4,
    [blockedRecord],
  )
  const blockedWave = frame(blockedBoard, 4)
  assert.equal(blockedWave.briefs[0].kind, 'edit_pull')
  if (blockedWave.briefs[0].kind === 'edit_pull') {
    assert.equal(blockedWave.briefs[0].number, 1578)
    assert.equal(blockedWave.briefs[0].headRef, 'fix/markdown')
    assert.equal(blockedWave.briefs[0].author, 'alice')
    assert.equal(blockedWave.briefs[0].readOnly, false)
  }

  // 3. While PR edit is active on tools/ci-exceptions.json, overlapping issue #1700 is held with pr_edit #1578 and recovery shows activePullEdits.
  const activeEditRecord = {
    number: 1578,
    head: head1,
    base: baseSha,
    target: 'main',
    mode: 'edit' as const,
    headRef: 'fix/markdown',
    author: 'alice',
    paths: ['tools/ci-exceptions.json'],
    owner: 'editor-1@slot',
    expires: Date.now() + 600_000,
    outcome: 'active' as const,
  }
  const editingBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    delivery as never,
    [cleanIssue],
    [],
    4,
    [activeEditRecord],
  )
  assert.equal(editingBoard.ready.length, 0)
  assert.equal(editingBoard.held[0].reason, 'pr_edit #1578')
  assert.equal(editingBoard.pulls[0].nextAction, 'Editing PR')
  assert.equal(editingBoard.recovery.work.activePullEdits?.length, 1)
  assert.equal(editingBoard.recovery.waiting.status, 'active_work')

  // 4. After PR edit finishes with newHead=head2, board marks lastEditedBy and transitions PR back to fresh inspection.
  const updatedRecord = {
    ...activeEditRecord,
    outcome: 'updated' as const,
    newHead: head2,
    evidence: 'Removed stale exception',
  }
  const updatedDelivery = {
    ...delivery,
    pulls: orderPulls([{ ...draftConflictPr, head: head2, mergeable: 'MERGEABLE', ci: 'PENDING', failedChecks: [] }], 'main', baseSha),
  }
  const updatedBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    updatedDelivery as never,
    [cleanIssue],
    [],
    4,
    [updatedRecord],
  )
  assert.equal(updatedBoard.ready.length, 1)
  assert.equal(updatedBoard.pulls[0].inspection, null)
  assert.equal((updatedBoard.pulls[0] as { lastEditedBy?: string }).lastEditedBy, 'editor-1@slot')

  // 5. Authority & protected-branch consistency:
  // - directLanding (reservationOnly=true, canEditPull=true) emits edit_pull briefs.
  const directWave = frame(blockedBoard, 4, true, { canEditPull: true })
  assert.equal(directWave.briefs[0].kind, 'edit_pull')
  // - Strict read-only installation (canEditPull=false) omits edit_pull from both nextPermittedActions and swarm briefs.
  const readOnlyBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    delivery as never,
    [cleanIssue],
    [],
    4,
    [blockedRecord],
    null,
    [],
    null,
    { canEditPull: false },
  )
  assert.equal(
    readOnlyBoard.recovery.nextPermittedActions.some((a) => a.action === 'edit_pull'),
    false,
  )
  assert.equal(
    frame(readOnlyBoard, 4, true, { canEditPull: false }).briefs.some((b) => b.kind === 'edit_pull'),
    false,
  )
  // - Conflicting draft PR sets board.next='inspect_pull_gates' consistently with swarm.ts.
  assert.equal(initialBoard.next, 'inspect_pull_gates')
  // - Protected trainBranchPattern PR is excluded from editEligible, nextPermittedActions, and edit_pull briefs.
  const { clearRepoPolicyCache } = await import('../repoPolicy.ts')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const prevPolicyFile = process.env.BAKERY_REPO_POLICY_FILE
  const tmpPolicyDir = mkdtempSync(join(tmpdir(), 'bakery-pr-edit-policy-'))
  const tmpPolicyFile = join(tmpPolicyDir, 'policy.json')
  writeFileSync(tmpPolicyFile, JSON.stringify({ repo: testRepo, trainBranchPattern: '^release-train/[0-9]+$' }))
  process.env.BAKERY_REPO_POLICY_FILE = tmpPolicyFile
  clearRepoPolicyCache()
  try {
    const trainDelivery = {
      ...delivery,
      pulls: orderPulls([{ ...draftConflictPr, source: 'release-train/42' }], 'main', baseSha),
    }
    const trainBoard = dashboard(
      testRepo,
      'local-coordinator-only',
      trainDelivery as never,
      [cleanIssue],
      [],
      4,
      [blockedRecord],
    )
    assert.equal(trainBoard.pulls[0].editEligible, false)
    assert.equal(
      trainBoard.recovery.nextPermittedActions.some((a) => a.action === 'edit_pull'),
      false,
    )
    assert.equal(
      frame(trainBoard, 4).briefs.some((b) => b.kind === 'edit_pull'),
      false,
    )
  } finally {
    if (prevPolicyFile === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevPolicyFile
    clearRepoPolicyCache()
    rmSync(tmpPolicyDir, { recursive: true, force: true })
  }
  // - lastEditedBy survives a released inspection when updatedEditors is provided.
  const afterReleaseBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    updatedDelivery as never,
    [cleanIssue],
    [],
    4,
    [],
    null,
    [],
    null,
    { updatedEditors: [{ number: 1578, newHead: head2, owner: 'editor-1@slot' }] },
  )
  assert.equal((afterReleaseBoard.pulls[0] as { lastEditedBy?: string }).lastEditedBy, 'editor-1@slot')

  // - Long-lived conflicting PR (#617 analog — EVEN WHEN real GitHub advances prBaseSha === mainSha!),
  //   mergeable='UNKNOWN' PR, and >=300-file failing PR are NEVER recommended as edit_pull,
  //   while a healthy green >=300-file PR does NOT trigger plan_replacement_from_main,
  //   and a small non-conflicting failing PR stays incremental_edit.
  const mainSha = '1'.repeat(40)
  const staleConflictingPr = {
    number: 617,
    title: 'Long-lived stale conflicting PR',
    url: 'https://github.com/acme/widget/pull/617',
    head: head1,
    base: mainSha,
    prBaseSha: mainSha,
    target: 'main',
    source: 'feat/long-lived',
    author: 'acme',
    draft: false,
    mergeable: 'CONFLICTING',
    labels: [],
    files: ['src/a.ts', 'src/b.ts'],
    changedFiles: 12,
    issues: [],
    ci: 'FAILURE',
    failedChecks: ['Unit Tests'],
    review: 'REVIEW_REQUIRED',
    nextAction: 'Resolve conflicts',
    blocker: false,
    overlaps: [],
    dependsOn: [],
    waitingHours: 0,
  }
  const hugeFailingPr = {
    ...staleConflictingPr,
    number: 618,
    source: 'feat/huge-pr',
    mergeable: 'MERGEABLE',
    prBaseSha: mainSha,
    changedFiles: 794,
  }
  const hugeGreenPr = {
    ...hugeFailingPr,
    number: 619,
    source: 'feat/huge-green-pr',
    ci: 'SUCCESS',
    failedChecks: [],
    review: 'APPROVED',
    nextAction: 'Verify integration',
  }
  const unknownMergeablePr = {
    ...staleConflictingPr,
    number: 620,
    source: 'feat/computing-mergeable',
    mergeable: 'UNKNOWN',
    changedFiles: 2,
  }
  const smallIncrementalPr = {
    ...staleConflictingPr,
    number: 1578,
    source: 'fix/small-incremental',
    mergeable: 'MERGEABLE',
    prBaseSha: mainSha,
    changedFiles: 2,
  }
  const blocked617 = {
    number: 617,
    head: head1,
    base: mainSha,
    target: 'main',
    owner: 'insp-1',
    expires: Date.now() + 600_000,
    outcome: 'blocked' as const,
    evidence: '11 merge conflicts on stale base',
  }
  const staleOnlyBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: mainSha, state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [staleConflictingPr, hugeFailingPr, unknownMergeablePr],
    } as never,
    [cleanIssue],
    [],
    4,
    [blocked617],
  )
  assert.equal(staleOnlyBoard.pulls[0].editPath, 'replacement_from_main')
  assert.equal(staleOnlyBoard.pulls[0].editEligible, false)
  assert.equal(staleOnlyBoard.pulls[0].replaceFromMainEligible, true)
  assert.ok(staleOnlyBoard.pulls[0].editInfeasibleReason?.includes('300-file'))
  assert.equal(staleOnlyBoard.pulls[1].editPath, 'replacement_from_main')
  assert.equal(staleOnlyBoard.pulls[1].editEligible, false)
  assert.equal(staleOnlyBoard.pulls[1].replaceFromMainEligible, false)
  assert.ok(staleOnlyBoard.pulls[1].editInfeasibleReason?.includes('794'))
  assert.equal(staleOnlyBoard.pulls[2].editPath, 'ineligible')
  assert.equal(staleOnlyBoard.pulls[2].editEligible, false)
  assert.ok(staleOnlyBoard.pulls[2].editInfeasibleReason?.includes('UNKNOWN'))
  assert.equal(
    staleOnlyBoard.recovery.nextPermittedActions.some((a) => a.action === 'edit_pull'),
    false,
  )
  const replaceAction = staleOnlyBoard.recovery.nextPermittedActions.find(
    (a) => a.action === 'plan_replacement_from_main',
  )
  assert.ok(replaceAction)
  assert.equal(replaceAction.readOnly, true)
  assert.equal(replaceAction.ref, 'PR #617')
  const execReplaceAction = staleOnlyBoard.recovery.nextPermittedActions.find(
    (a) => a.action === 'replace_pull_from_main',
  )
  assert.ok(execReplaceAction)
  assert.equal(execReplaceAction.readOnly, false)
  assert.equal(execReplaceAction.ref, 'PR #617')
  // Swarm MUST NOT emit an unexecutable edit_pull brief for #617, #618, or #620,
  // and emits replace_pull_from_main ONLY for <300-file blocked #617 (never for 794-file #618)!
  const staleSwarmBriefs = frame(staleOnlyBoard, 4).briefs
  assert.equal(
    staleSwarmBriefs.some((b) => b.kind === 'edit_pull'),
    false,
  )
  const replaceBriefs = staleSwarmBriefs.filter(
    (b): b is Extract<(typeof staleSwarmBriefs)[number], { kind: 'replace_pull_from_main' }> =>
      b.kind === 'replace_pull_from_main',
  )
  assert.equal(replaceBriefs.length, 1)
  assert.equal(replaceBriefs[0].number, 617)

  // Non-default-branch stacked PR NEVER advertises replaceFromMainEligible or replace_pull_from_main!
  const stackedConflictingPr = {
    ...staleConflictingPr,
    number: 621,
    target: 'feat/parent-stack',
    source: 'feat/child-stack',
  }
  const stackedBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: mainSha, state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [stackedConflictingPr],
    } as never,
    [cleanIssue],
    [],
    4,
    [{ ...blocked617, number: 621, target: 'feat/parent-stack' }],
  )
  assert.equal(stackedBoard.pulls[0].replaceFromMainEligible, false)
  assert.equal(
    stackedBoard.recovery.nextPermittedActions.some((a) => a.action === 'replace_pull_from_main'),
    false,
  )
  assert.equal(
    frame(stackedBoard, 4).briefs.some((b) => b.kind === 'replace_pull_from_main'),
    false,
  )

  // Read-only gate() and mergeable='UNKNOWN' + >=300 divergence both keep replaceFromMainEligible=false!
  const { assessPullEditPath } = await import('../delivery.ts')
  const roFeas = assessPullEditPath(
    { number: 1552, source: 'feat/pr-1552', author: 'acme', target: 'main', base: mainSha, mergeable: 'CONFLICTING', labels: [], changedFiles: 34 },
    'main',
    {} as never,
    { canEditPull: false, targetDivergenceCommits: 73, targetDivergenceFiles: 300 },
  )
  assert.equal(roFeas.editPath, 'ineligible')
  assert.equal(roFeas.editEligible, false)
  assert.equal(roFeas.replaceFromMainEligible, undefined)
  const unknownDivFeas = assessPullEditPath(
    { number: 1552, source: 'feat/pr-1552', author: 'acme', target: 'main', base: mainSha, mergeable: 'UNKNOWN', labels: [], changedFiles: 34 },
    'main',
    {} as never,
    { canEditPull: true, targetDivergenceCommits: 73, targetDivergenceFiles: 300 },
  )
  assert.equal(unknownDivFeas.replaceFromMainEligible, false)

  // Healthy green mergeable >=300-file PR does NOT emit plan_replacement_from_main!
  const greenHugeBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: mainSha, state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [hugeGreenPr],
    } as never,
    [cleanIssue],
    [],
    4,
    [],
  )
  assert.equal(
    greenHugeBoard.recovery.nextPermittedActions.some((a) => a.action === 'plan_replacement_from_main'),
    false,
  )

  // Contrast: when a small non-conflicting PR (#1578) is alongside #617, ONLY #1578 is recommended for edit_pull!
  const mixedBoard = dashboard(
    testRepo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: mainSha, state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [staleConflictingPr, smallIncrementalPr],
    } as never,
    [cleanIssue],
    [],
    4,
    [blocked617, { ...blocked617, number: 1578, evidence: '1 exception file needs update' }],
  )
  const mixedEditAction = mixedBoard.recovery.nextPermittedActions.find((a) => a.action === 'edit_pull')
  assert.equal(mixedEditAction?.ref, 'PR #1578')
  const mixedEditBriefs = frame(mixedBoard, 4).briefs.filter((b) => b.kind === 'edit_pull')
  assert.equal(mixedEditBriefs.length, 1)
  assert.equal('number' in mixedEditBriefs[0] ? mixedEditBriefs[0].number : 0, 1578)

  // bakery_gate surfaces exact editFeasibility on conflicting PRs AND fails closed on mergeable=null / compare failure!
  const { gate: inspectGate } = await import('../delivery.ts')
  const gate617 = await inspectGate(
    async (path: string) => {
      if (path === 'repos/' + testRepo) return { default_branch: 'main' }
      if (path.endsWith('/branches/main')) return { commit: { sha: mainSha } }
      if (path.endsWith('/pulls/617')) {
        return {
          number: 617,
          state: 'open',
          draft: false,
          merged: false,
          mergeable: false,
          changed_files: 12,
          user: { login: 'acme' },
          labels: [],
          head: { sha: head1, ref: 'feat/long-lived', repo: { full_name: testRepo } },
          base: { ref: 'main', sha: mainSha },
        }
      }
      if (path.includes('/compare/' + head1 + '...' + mainSha)) {
        return {
          status: 'ahead',
          ahead_by: 231,
          files: Array.from({ length: 300 }, (_, i) => ({ filename: `src/f-${i}.ts` })),
        }
      }
      if (path.includes('/check-runs?')) return { total_count: 1, check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '' }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/reviews?')) return []
      throw Error('unexpected ' + path)
    },
    testRepo,
    617,
  )
  assert.equal(gate617.editFeasibility?.editPath, 'replacement_from_main')
  assert.equal(gate617.editFeasibility?.editEligible, false)
  assert.equal(gate617.editFeasibility?.targetDivergenceCommits, 231)
  assert.equal(gate617.editFeasibility?.targetDivergenceFiles, 300)
  assert.equal(gate617.editFeasibility?.maxCompareFiles, 300)

  const gateUnknown = await inspectGate(
    async (path: string) => {
      if (path === 'repos/' + testRepo) return { default_branch: 'main' }
      if (path.endsWith('/branches/main')) return { commit: { sha: mainSha } }
      if (path.endsWith('/pulls/620')) {
        return {
          number: 620,
          state: 'open',
          draft: false,
          merged: false,
          mergeable: null,
          changed_files: 2,
          user: { login: 'acme' },
          labels: [],
          head: { sha: head1, ref: 'feat/unknown', repo: { full_name: testRepo } },
          base: { ref: 'main', sha: mainSha },
        }
      }
      if (path.includes('/compare/')) throw Error('503 transient')
      if (path.includes('/check-runs?')) return { total_count: 1, check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '' }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/reviews?')) return []
      throw Error('unexpected ' + path)
    },
    testRepo,
    620,
  )
  assert.equal(gateUnknown.editFeasibility?.editPath, 'replacement_from_main')
  assert.equal(gateUnknown.editFeasibility?.editEligible, false)
  assert.ok(gateUnknown.editFeasibility?.reason?.includes('Unable to verify'))
  assert.equal(gateUnknown.editFeasibility?.targetDivergenceFiles, undefined)
})
