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
    body: '```bakery\n{"paths":["crates/bake-host-gpui/tests/native_host_contract.rs"]}\n```',
  })
  const redWithRepairIssue = dashboard(repo, authority, redMainDelivery, [repairRow, ...rowsFull], [], 4, [], emptyTeam, [], redBatchDirect)
  assert.ok(redWithRepairIssue.recovery.nextPermittedActions.some((a) => a.action === 'claim_repair_work' && a.ref === '#1660'))
  assert.ok(!redWithRepairIssue.recovery.nextPermittedActions.some((a) => a.action === 'claim_scoped_work'))

  const redWithRepairBatchDirect = {
    ...direct,
    batches: [
      { ...direct.batches[0], id: 'b-norm-held', issues: [1634], parent: 'aa61ba799', head: 'h-norm', missing: ['macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
      { ...direct.batches[0], id: 'b-repair', issues: [1652], core: true, repair: true as const, repairBase: 'aa61ba799', parent: 'aa61ba799', head: 'h-rep', missing: ['review', 'macos'] as ('review' | 'linux' | 'macos' | 'windows')[], checks: [] },
    ],
  }
  const redWithRepairBatchBoard = dashboard(repo, authority, redMainDelivery, [], [], 4, [], emptyTeam, [], redWithRepairBatchDirect)
  assert.equal(redWithRepairBatchBoard.recovery.candidates.batches[0].heldForMainCi, true)
  assert.equal(redWithRepairBatchBoard.recovery.candidates.batches[1].heldForMainCi, false)
  const repairVerifyAct = redWithRepairBatchBoard.recovery.nextPermittedActions.find((a) => a.action === 'verify_candidate')
  assert.ok(repairVerifyAct && repairVerifyAct.ref === '#1652' && repairVerifyAct.reason.includes('macos'))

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
  const { PROTOCOL_VERSION, readFileStamp, runtimeStatus } = await import('../runtime.ts')
  assert.equal(redFinalBoard.runtime.protocolVersion, PROTOCOL_VERSION)
  assert.equal(frame(redFinalBoard, 4).runtime?.protocolVersion, PROTOCOL_VERSION)
  const dir = mkdtempSync(join(tmpdir(), 'bakery-runtime-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'coordinator.ts')
  const replacement = join(dir, 'coordinator.next.ts')
  writeFileSync(target, 'v1')
  const initialStamp = readFileStamp(target)
  assert.equal(runtimeStatus(target, initialStamp, '0.1.3').staleSession, false)
  writeFileSync(replacement, 'v2-upgraded')
  renameSync(replacement, target)
  const afterSwap = runtimeStatus(target, initialStamp, '0.1.3')
  assert.equal(afterSwap.staleSession, true)
  assert.ok(afterSwap.reconnectHint?.includes('Reconnect'))
  assert.ok(!JSON.stringify(afterSwap).includes(dir))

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
  const shaRun = 'd'.repeat(40)
  const shaQueued = '9'.repeat(40)
  const shaNext = 'e'.repeat(40)
  const busyQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 3,
          workflow_runs: [
            { id: 52714740001, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success', html_url: 'https://github.com/gronxb/bake-native/actions/runs/52714740001' },
            { id: 52714740004, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'queued', conclusion: null, html_url: 'https://github.com/gronxb/bake-native/actions/runs/52714740004' },
            { id: 52710920937, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'in_progress', conclusion: null, html_url: 'https://github.com/gronxb/bake-native/actions/runs/52710920937' },
          ],
        }
      }
      throw Error('unexpected ' + path)
    },
    'repos/gronxb/bake-native',
    shaQueued,
    'gronxb/bake-native',
    'main',
  )
  assert.equal(busyQueue.safeToAdvance, false)
  assert.equal(busyQueue.reason, 'target_ci_concurrency_queue')
  assert.equal(busyQueue.workflow, '.github/workflows/macos.yml')
  assert.equal(busyQueue.queuedRunId, 52714740004)
  assert.equal(busyQueue.queuedHead, shaQueued)

  // Once shaRun finishes and shaQueued moves to in_progress (0 queued runs), advancing into the pending slot is safe.
  const freeQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 3,
          workflow_runs: [
            { id: 52714740001, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success', html_url: '' },
            { id: 52714740004, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'in_progress', conclusion: null, html_url: '' },
            { id: 52710920937, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'completed', conclusion: 'success', html_url: '' },
          ],
        }
      }
      throw Error('unexpected ' + path)
    },
    'repos/gronxb/bake-native',
    shaQueued,
    'gronxb/bake-native',
    'main',
  )
  assert.equal(freeQueue.safeToAdvance, true)

  // Evicted cancelled run (jobs=0) on a landed batch is exposed in recovery queue with exact runId and readOnly=true (no auto-rerun).
  const evictedQueue = await mainPushQueue(
    async (path: string) => {
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 3,
          workflow_runs: [
            { id: 52716071780, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaNext, status: 'in_progress', conclusion: null, html_url: 'https://github.com/gronxb/bake-native/actions/runs/52716071780' },
            { id: 52716071779, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: shaNext, status: 'completed', conclusion: 'success', html_url: '' },
            { id: 52714740004, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'cancelled', html_url: 'https://github.com/gronxb/bake-native/actions/runs/52714740004' },
          ],
        }
      }
      if (path.includes('/actions/runs/52714740004/jobs')) return { total_count: 0, jobs: [] }
      throw Error('unexpected ' + path)
    },
    'repos/gronxb/bake-native',
    shaNext,
    'gronxb/bake-native',
    'main',
    [{ head: shaQueued, issues: [1633, 1632] }],
  )
  assert.equal(evictedQueue.cancelledMainRuns.length, 1)
  assert.equal(evictedQueue.cancelledMainRuns[0].runId, 52714740004)
  assert.equal(evictedQueue.cancelledMainRuns[0].jobsCount, 0)
  assert.equal(evictedQueue.cancelledMainRuns[0].evicted, true)
  assert.equal(evictedQueue.cancelledMainRuns[0].requiresApproval, true)

  const evictedBoard = dashboard(
    'gronxb/bake-native',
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
    async () => ({
      total_count: 5,
      workflow_runs: [
        { id: 1, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success' },
      ],
    }),
    'repos/gronxb/bake-native',
    shaQueued,
    'gronxb/bake-native',
    'main',
  )
  assert.equal(truncatedQueue.safeToAdvance, false)
  assert.equal(truncatedQueue.reason, 'target_ci_concurrency_unknown')

  const malformedQueue = await mainPushQueue(
    async () => ({ workflow_runs: null }),
    'repos/gronxb/bake-native',
    shaQueued,
    'gronxb/bake-native',
    'main',
  )
  assert.equal(malformedQueue.safeToAdvance, false)
  assert.equal(malformedQueue.reason, 'target_ci_concurrency_unknown')

  const unspawnedQueue = await mainPushQueue(
    async () => ({
      total_count: 1,
      workflow_runs: [
        { id: 1, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success' },
      ],
    }),
    'repos/gronxb/bake-native',
    shaQueued,
    'gronxb/bake-native',
    'main',
  )
  assert.equal(unspawnedQueue.safeToAdvance, false)
  assert.equal(unspawnedQueue.reason, 'workflow_run_not_spawned')

  const multiRunningQueue = await mainPushQueue(
    async () => ({
      total_count: 3,
      workflow_runs: [
        { id: 1, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'completed', conclusion: 'success' },
        { id: 2, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaQueued, status: 'in_progress', conclusion: null },
        { id: 3, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'in_progress', conclusion: null },
      ],
    }),
    'repos/gronxb/bake-native',
    shaQueued,
    'gronxb/bake-native',
    'main',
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
    if (path.includes('/contents/.github/workflows/')) {
      if (failContents) throw Error('503 transient')
      return { content: perShaYaml, encoding: 'base64' }
    }
    if (path.includes('/actions/runs?')) {
      return {
        total_count: 3,
        workflow_runs: [
          { id: 701, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: transientTip, status: 'in_progress', conclusion: null },
          { id: 702, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: transientTip, status: 'queued', conclusion: null },
          { id: 700, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'in_progress', conclusion: null },
        ],
      }
    }
    throw Error('unexpected ' + path)
  }
  const firstTry = await mainPushQueue(transientGet, 'repos/gronxb/bake-native', transientTip, 'gronxb/bake-native', 'main')
  assert.equal(firstTry.safeToAdvance, false)
  assert.equal(firstTry.reason, 'target_ci_concurrency_queue')
  assert.equal(firstTry.workflows.every((w) => w.concurrencyMode === 'serial'), true)
  failContents = false
  const retryTry = await mainPushQueue(transientGet, 'repos/gronxb/bake-native', transientTip, 'gronxb/bake-native', 'main')
  assert.equal(retryTry.safeToAdvance, true)
  assert.equal(retryTry.workflows.every((w) => w.concurrencyMode === 'per-sha'), true)

  // With verified per-SHA YAML on tipSha, 1 running + 1 queued across distinct SHAs is safeToAdvance (no eviction),
  // while hitting maxConcurrentMainRuns fails closed with target_ci_inflight_cap (and NaN cap falls back safely to 8).
  const perShaTip = 'f'.repeat(40)
  const perShaGet = async (path: string) => {
    if (path.includes('/contents/.github/workflows/')) return { content: perShaYaml, encoding: 'base64' }
    if (path.includes('/actions/runs?')) {
      return {
        total_count: 3,
        workflow_runs: [
          { id: 701, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: perShaTip, status: 'in_progress', conclusion: null },
          { id: 702, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: perShaTip, status: 'queued', conclusion: null },
          { id: 700, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: shaRun, status: 'in_progress', conclusion: null },
        ],
      }
    }
    throw Error('unexpected ' + path)
  }
  const perShaAllowed = await mainPushQueue(perShaGet, 'repos/gronxb/bake-native', perShaTip, 'gronxb/bake-native', 'main', [], { maxConcurrentMainRuns: 4 })
  assert.equal(perShaAllowed.safeToAdvance, true)
  assert.equal(perShaAllowed.workflows.every((w) => w.concurrencyMode === 'per-sha'), true)

  const perShaCapped = await mainPushQueue(perShaGet, 'repos/gronxb/bake-native', perShaTip, 'gronxb/bake-native', 'main', [], { maxConcurrentMainRuns: 2 })
  assert.equal(perShaCapped.safeToAdvance, false)
  assert.equal(perShaCapped.reason, 'target_ci_inflight_cap')

  const perShaNanFallback = await mainPushQueue(perShaGet, 'repos/gronxb/bake-native', perShaTip, 'gronxb/bake-native', 'main', [], { maxConcurrentMainRuns: Number.NaN })
  assert.equal(perShaNanFallback.safeToAdvance, true)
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
