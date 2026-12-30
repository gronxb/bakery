import assert from 'node:assert/strict'
import test from 'node:test'
import { trainAction, trainSignal } from '../bakeNative.ts'
import { planTrains, type Approval } from '../train.ts'
import type { PullSummary } from '../delivery.ts'

const fast = { name: 'rules', conclusion: 'SUCCESS' }
const gate = { databaseId: 1, name: 'CI gate', conclusion: 'FAILURE', checkSuite: {app:{slug:'github-actions'}},
  annotations: {nodes:[{message:'CI gate: fast checks only, the train runs the rest. The fast checks passed. Did not run: catalog-bundles, android, web-and-docs, unit-tests.'}]} }
const base = {branch:'main', sha:'base', state:'passed'}
function pull(number: number, file = number + '.ts'): PullSummary {
  return {number, files:[file], head:'h'+number, base:'base', target:'main', source:'s'+number, author:'author',
    labels:['queue: approved'], mergeable:'MERGEABLE', review:'UNKNOWN', issues:[], draft:true, title:'work',
    url:'', ci:'FAILURE', failedChecks:['CI gate'], train:trainSignal([fast,gate],true,'feature') }
}
function approve(p: PullSummary, at = p.number): Approval {
  return {number:p.number,head:p.head,at,actor:'peer',authorized:true,action:'approve'}
}
function plan(rows: PullSummary[], events=rows.map(p=>approve(p)), state=base.state) {
  return planTrains(rows,{...base,state},events).trains.map(t=>t.map(r=>r.number))
}

test('only a positive train annotation explains a red gate, without masking other jobs or past train failures', () => {
  const signal = (...extra) => trainSignal([fast,gate,...extra],true,'feature')
  assert.equal(signal().fast,'passed')
  assert.equal(signal({name:'test',conclusion:null}).fast,'running')
  assert.equal(signal({name:'test',conclusion:'FAILURE'}).fast,'failed')
  assert.equal(trainSignal([fast,gate],false,'feature').fast,'unknown')
  assert.notEqual(trainSignal([fast,gate],true,'train/5').fast,'passed')
  assert.notEqual(trainSignal([fast,{...gate,annotations:null}],true,'x').fast,'passed')
  const train=signal({context:'merge-keeper/train',state:'FAILURE',description:'failed alone in train #12'})
  assert.equal(trainAction(train,[], 'MERGEABLE','UNKNOWN'),'Verify full CI after train failure')
  assert.deepEqual(plan([{...pull(1),train}]),[])
})

test('authority is bound to independent identity, exact head and unambiguous latest decision', () => {
  const p=pull(1)
  const event=approve(p)
  for (const patch of [{actor:'Author'},{actor:''},{authorized:false},{head:'old'},{at:0}])
    assert.deepEqual(plan([p],[{...event,...patch}]),[])
  for (const at of [1,2]) assert.deepEqual(plan([p],[{...event,at,action:'withdraw'},event]),[])
  assert.deepEqual(plan([{...p,labels:[]}],[event]),[])
  assert.deepEqual(plan([{...p,base:'moved'}]),[])
  assert.deepEqual(plan([p]),[[1]])
})

test('stack blockers precede approval order, waiting and repair cannot leak into a normal train', () => {
  const parent=pull(5), child={...pull(4),target:parent.source,base:parent.head}
  const waiting=pull(2), repair=pull(3)
  waiting.labels.push('queue: waiting')
  repair.labels.push('queue: repair')
  const rows=[child,pull(1),parent,waiting,repair]
  assert.deepEqual(plan(rows),[[5,1,4]])
  assert.deepEqual(plan(rows,undefined,'failed'),[[3]])
  assert.deepEqual(plan(rows,undefined,'unknown'),[])
  assert.deepEqual(plan([child]),[])
  assert.deepEqual(plan([parent,pull(1)],[approve(parent,1),approve(pull(1),2)]),[[5,1]])
})

test('device limits, shared code, file ownership, alone and train size restrict parallelism independently', () => {
  const rows=Array.from({length:10},(_,i)=>pull(i+1))
  assert.deepEqual(plan(rows),[[1,2,3,4,5,6,7,8],[9,10]])
  const mobile=rows.slice(0,8).map(p=>pull(p.number,p.number+(p.number<5?'.kt':'.swift')))
  assert.deepEqual(plan(mobile),[[1,2,3,5,6,7],[4,8]])
  const alone=pull(6)
  alone.labels.push('queue: alone')
  assert.deepEqual(plan([pull(1,'a.rs'),pull(2,'a.kt'),pull(3,'a.swift'),pull(4,'x.ts'),pull(5,'x.ts'),alone]),
    [[1,4],[2,3,5],[6]])
})

test('stacked work stays parked or waits for its parent even when the single-PR gate is red', async()=>{
  const {orderPulls}=await import('../delivery.ts')
  const parent=pull(8),child={...pull(9),target:parent.source,base:parent.head}
  const action=()=>orderPulls([parent,child],'main').find(p=>p.number===9).nextAction
  assert.equal(action(),'Check parent #8')
  child.labels.push('queue: waiting')
  assert.equal(action(),'Parked')
  delete child.train
  assert.equal(action(),'Parked')
  const {dashboard}=await import('../coordinator.ts')
  const {frame}=await import('../swarm.ts')
  const board=dashboard('o/r','recommendation-only',{branch:'main',main:{...base,count:1,problems:[]},
    truncated:false,pulls:orderPulls([parent,child],'main')},[],[],8)
  assert.equal(frame(board,8).briefs.some(b=>'number' in b && b.number===child.number),false)
})

test('a deferred annotation cannot conceal a failing, missing or pending REST check', async()=>{
  const {gate:inspect}=await import('../delivery.ts')
  const query=async()=>({pullRequest:{commits:{nodes:[{commit:{oid:'h',statusCheckRollup:{
    contexts:{nodes:[fast,gate],pageInfo:{hasPreviousPage:false}}}}}]}}})
  for(const result of ['failure',null,'missing','success']){
    const get=async(path:string)=>{
      if(path.endsWith('bake-native'))return {default_branch:'main'}
      if(path.includes('/branches/'))return {commit:{sha:'base'}}
      if(path.includes('/actions/runs?'))return {
        total_count:2,
        workflow_runs:['.github/workflows/parity.yml','.github/workflows/macos.yml'].map((wf,idx)=>({
          id:idx+1,path:wf,event:'push',head_branch:'main',head_sha:'base',status:'completed',conclusion:'success',html_url:'',
        })),
      }
      if(path.includes('/reviews?'))return []
      if(path.includes('/status?'))return {total_count:0,statuses:[]}
      if(path.includes('/check-runs')){
        const head=path.includes('/h/')
        const check_runs=head?[{id:1,name:'CI gate',conclusion:'failure'},{id:10,name:'Scaffold smoke',conclusion:'success'},{id:11,name:'Fail-closed, Conformance Manifest & Oracles',conclusion:'success'},{id:12,name:'Support list is up to date',conclusion:'success'},...(result === 'missing' ? [] : [{id:2,name:'rules',conclusion:result}])]:[{id:3,name:'build',conclusion:'success'}]
        return {total_count:check_runs.length,check_runs}
      }
      return {state:'open',head:{sha:'h',ref:'work'},base:{sha:'base',ref:'main'},mergeable:true,labels:[],user:{login:'a'}}
    }
    const r=await inspect(get,'gronxb/bake-native',1,query)
    assert.equal(r.next,result==='success'?'request_independent_queue_approval':'check_ci_evidence')
  }
})

test('intentional deferred CI cannot request approval before independent verification',async()=>{
  const {dashboard}=await import('../coordinator.ts')
  const {orderPulls}=await import('../delivery.ts')
  const p={...pull(5),labels:[],draft:false}
  const delivery={branch:'main',main:{...base,count:1,problems:[]},truncated:false,pulls:orderPulls([p],'main')}
  assert.equal(delivery.pulls[0].nextAction,'Request independent queue approval')
  const handoff={number:5,agent:'worker',issue:3,evidence:'built',at:1,base:p.base,head:p.head,
    next:'Return to owner',missing:['acceptance']}
  const roster={activeCandidateChecks:0,maxActive:null,roster:[],checks:[],work:[handoff],awaitingMain:[],canMerge:false,canApprove:false}
  const next=()=>dashboard('o/r','local-coordinator-only',delivery,[],[],8,[],roster).pulls[0].nextAction
  assert.equal(next(),'Return to owner')
  handoff.next='Verify changes'
  assert.equal(next(),'Verify changes')
  handoff.missing=[]
  handoff.next='Check independent approval'
  assert.equal(next(),'Request independent queue approval')
})

test('observed approval wait orders peers and resets after head, target or gate changes',async t=>{
  const {dashboard}=await import('../coordinator.ts')
  const {orderPulls}=await import('../delivery.ts')
  t.mock.timers.enable({apis:['Date'],now:10000})
  const first={...pull(1),labels:[]}
  const second={...pull(2),labels:[]}
  const snapshot=(items:PullSummary[],previous=[],sha='base')=>dashboard('o/r','local-coordinator-only',
    {branch:'main',main:{...base,sha,count:1,problems:[]},truncated:false,pulls:orderPulls(items,'main',sha)},
    [],[],8,[],null,previous)
  const prior=snapshot([second])
  t.mock.timers.tick(11*60000)
  const live=snapshot([first,second],prior.approvals)
  assert.deepEqual(live.pulls.map(p=>p.number),[2,1])
  assert.deepEqual(live.approvals.map(p=>p.minutes),[11,0])
  assert.equal(snapshot([{...second,head:'new'}],live.approvals).approvals[0].minutes,0)
  assert.equal(snapshot([{...second,base:'next'}],live.approvals,'next').approvals[0].minutes,0)
  const held=snapshot([{...second,labels:['queue: waiting']}],live.approvals)
  assert.deepEqual(held.approvals,[])
  assert.equal(snapshot([second],held.approvals).approvals[0].minutes,0)
})

test('pending main does not hide independent review or reset its age, but cannot authorize a train', async t => {
  const { dashboard } = await import('../coordinator.ts')
  const { orderPulls } = await import('../delivery.ts')
  const { frame } = await import('../swarm.ts')
  t.mock.timers.enable({ apis: ['Date'], now: 10000 })
  const candidate = { ...pull(10), labels: [] }
  const parent = { ...pull(20), labels: [] }
  const child = { ...pull(21), target: parent.source, base: parent.head }
  const conflict = { ...pull(1), labels: [], mergeable: 'CONFLICTING' }
  const rows = [conflict, candidate, parent, child]
  const delivery = { branch: 'main', main: { ...base, state: 'pending', count: 1, problems: [] },
    truncated: false, pulls: orderPulls(rows, 'main', base.sha) }
  const board = dashboard('o/r', 'local-coordinator-only', delivery, [], [], 4)
  assert.deepEqual(board.approvals.map(p => p.number), [20, 10])
  const wave = frame(board, 3)
  assert.deepEqual(wave.briefs.map(b => b.kind === 'inspect_pull' ? b.number : b.kind), ['inspect_main', 20, 10])
  assert.equal(wave.canMerge, false)
  assert.deepEqual(plan([pull(30)]), [[30]])
  assert.deepEqual(plan([pull(30)], undefined, 'pending'), [])
  t.mock.timers.tick(120000)
  const green = dashboard('o/r', 'local-coordinator-only',
    { ...delivery, main: { ...delivery.main, state: 'passed' } }, [], [], 4, [], null, board.approvals)
  assert.deepEqual(green.approvals.map(p => p.minutes), [2, 2])
  assert.deepEqual(dashboard('o/r', 'local-coordinator-only',
    { ...delivery, truncated: true }, [], [], 4).approvals, [])
})

test('limited inspection slots preserve overlapping conflict and approved head checks ahead of new reviews', async () => {
  const { dashboard } = await import('../coordinator.ts')
  const { orderPulls } = await import('../delivery.ts')
  const { frame } = await import('../swarm.ts')
  const rows = [
    { ...pull(1, 'shared.ts'), labels: [] },
    { ...pull(2, 'shared.ts'), labels: [], mergeable: 'CONFLICTING' },
    pull(3),
  ]
  const delivery = { branch: 'main', main: { ...base, count: 1, problems: [] },
    truncated: false, pulls: orderPulls(rows, 'main', base.sha) }
  const board = dashboard('o/r', 'local-coordinator-only', delivery, [], [], 2)
  assert.deepEqual(board.approvals.map(p => p.number), [1])
  assert.deepEqual(frame(board, 2).briefs.map(b => b.kind === 'inspect_pull' && b.number), [2, 3])
})

test('board, gate, claim_pull and finish_pull share live target branch tip across old PRs, stacks, force-push and retarget', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { gate: inspect, openPulls } = await import('../delivery.ts')
  const { inspections } = await import('../inspection.ts')

  const mainTip = 'aa61ba799dfe9fce2b1184b9d3f7eceb1b3e3e1b'
  const stalePrBase = '5db3ba9c0b000000000000000000000000000000'
  const headSha = '5aecdd7289000000000000000000000000000000'

  // 1. Old PR (#617 scenario): REST pr.base.sha is 231 commits behind live main tip.
  //    openPulls and gate both report target.sha === live mainTip and stale === false, while preserving prBaseSha.
  const pulled = await openPulls(assert.fail, 'gronxb/bake-native', async () => ({
    pullRequests: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          number: 617,
          title: 'old PR',
          url: 'https://github.com/gronxb/bake-native/pull/617',
          author: { login: 'author' },
          isDraft: false,
          headRefOid: headSha,
          baseRefOid: stalePrBase,
          baseRefName: 'main',
          headRefName: 'fix/old-pr',
          isCrossRepository: false,
          labels: { nodes: [] },
          reviewDecision: null,
          mergeable: 'MERGEABLE',
          baseRef: { target: { oid: mainTip } },
          additions: 10,
          deletions: 2,
          updatedAt: new Date().toISOString(),
          changedFiles: 1,
          files: { nodes: [{ path: 'src/a.ts' }], pageInfo: { hasNextPage: false, endCursor: null } },
          closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  oid: headSha,
                  committedDate: new Date().toISOString(),
                  statusCheckRollup: { state: 'SUCCESS', contexts: { pageInfo: { hasPreviousPage: false }, nodes: [] } },
                },
              },
            ],
          },
        },
      ],
    },
  }))
  assert.equal(pulled.rows[0].base, mainTip)
  assert.equal(pulled.rows[0].prBaseSha, stalePrBase)

  let liveHead = headSha
  let liveTargetRef = 'main'
  let liveMainTip = mainTip
  let liveFeatureTip = 'fe00000000000000000000000000000000000000'
  let mutateDuringCheck: null | (() => void) = null

  const get = async (path: string) => {
    if (path.endsWith('gronxb/bake-native')) return { default_branch: 'main' }
    if (path.includes('/branches/main')) return { commit: { sha: liveMainTip } }
    if (path.includes('/branches/feature')) return { commit: { sha: liveFeatureTip } }
    if (path.includes('/actions/runs?'))
      return {
        total_count: 2,
        workflow_runs: ['.github/workflows/parity.yml', '.github/workflows/macos.yml'].map((wf, idx) => ({
          id: idx + 1,
          path: wf,
          event: 'push',
          head_branch: 'main',
          head_sha: liveMainTip,
          status: 'completed',
          conclusion: 'success',
          html_url: '',
        })),
      }
    if (path.includes('/reviews?')) return []
    if (path.includes('/status?')) return { total_count: 0, statuses: [] }
    if (path.includes('/check-runs')) {
      if (mutateDuringCheck) {
        const fn = mutateDuringCheck
        mutateDuringCheck = null
        fn()
      }
      return {
        total_count: 4,
        check_runs: [
          'Scaffold smoke',
          'Fail-closed, Conformance Manifest & Oracles',
          'CI gate',
          'Support list is up to date',
        ].map((name, idx) => ({ id: idx + 1, name, conclusion: 'success', html_url: '' })),
      }
    }
    return {
      number: 617,
      state: 'open',
      draft: false,
      merged: false,
      head: { sha: liveHead, ref: 'fix/old-pr' },
      base: { ref: liveTargetRef, sha: stalePrBase },
      mergeable: true,
      labels: [],
      user: { login: 'author' },
    }
  }

  const g = await inspect(get, 'gronxb/bake-native', 617)
  assert.equal(g.stale, false)
  assert.equal(g.target.sha, mainTip)
  assert.equal(g.target.prBaseSha, stalePrBase)
  assert.equal(g.next, 'request_review')

  // 2. Claim & finish using the shared live target tip succeed on the old PR, and reject retarget/force-push/tip move.
  const db = new DatabaseSync(':memory:')
  const ledger = inspections(db, 'gronxb/bake-native')
  const claimed = ledger.claim(
    { number: 617, head: headSha, base: mainTip, owner: 'reviewer-1', requestId: '11111111-1111-4111-8111-111111111111' },
    { number: 617, head: headSha, base: mainTip, target: 'main' },
  )
  assert.equal(claimed.base, mainTip)
  assert.equal(claimed.target, 'main')
  // Retarget to another branch even with identical tip SHA must fail closed on finish.
  assert.throws(
    () =>
      ledger.finish(
        { number: 617, fence: claimed.fence, stopped: true, outcome: 'inspected', evidence: 'checked' },
        { number: 617, head: headSha, base: mainTip, target: 'feature' },
      ),
    /Fresh PR revision/,
  )
  // Force-push (head change) must fail closed.
  assert.throws(
    () =>
      ledger.finish(
        { number: 617, fence: claimed.fence, stopped: true, outcome: 'inspected', evidence: 'checked' },
        { number: 617, head: 'newhead', base: mainTip, target: 'main' },
      ),
    /Fresh PR revision/,
  )
  // Target tip move must fail closed.
  assert.throws(
    () =>
      ledger.finish(
        { number: 617, fence: claimed.fence, stopped: true, outcome: 'inspected', evidence: 'checked' },
        { number: 617, head: headSha, base: 'movedtip', target: 'main' },
      ),
    /Fresh PR revision/,
  )
  // Matching live target tip finishes cleanly.
  const finished = ledger.finish(
    { number: 617, fence: claimed.fence, stopped: true, outcome: 'inspected', evidence: 'verified on live main tip' },
    { number: 617, head: headSha, base: mainTip, target: 'main' },
  )
  assert.equal(finished.outcome, 'inspected')
  db.close()

  // 3. Force-push during gate -> stale=true, next='refresh'.
  mutateDuringCheck = () => {
    liveHead = '9999999999000000000000000000000000000000'
  }
  const afterForcePush = await inspect(get, 'gronxb/bake-native', 617)
  assert.equal(afterForcePush.stale, true)
  assert.equal(afterForcePush.next, 'refresh')
  liveHead = headSha

  // 4. Retarget during gate -> stale=true, next='refresh'.
  mutateDuringCheck = () => {
    liveTargetRef = 'feature'
  }
  const afterRetarget = await inspect(get, 'gronxb/bake-native', 617)
  assert.equal(afterRetarget.stale, true)
  assert.equal(afterRetarget.next, 'refresh')

  // 5. Stacked PR whose target branch tip moves during gate -> stale=true, next='refresh'.
  liveTargetRef = 'feature'
  mutateDuringCheck = () => {
    liveFeatureTip = 'fe11111111000000000000000000000000000000'
  }
  const stackedMoved = await inspect(get, 'gronxb/bake-native', 617)
  assert.equal(stackedMoved.stale, true)
  assert.equal(stackedMoved.next, 'refresh')
})

test('multi-run policy CI gate on the same head classifies checks passed without bypassing failures, cancellations or approval', async () => {
  const { gate: inspect } = await import('../delivery.ts')
  const fastGate = {
    databaseId: 101,
    name: 'CI gate',
    conclusion: 'FAILURE',
    checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 52697001001, workflow: { name: 'CI' } } },
    annotations: {
      nodes: [
        {
          message:
            'CI gate: fast checks only, the train runs the rest. The fast checks passed. Did not run: catalog-bundles, android, web-and-docs, unit-tests.',
        },
      ],
    },
  }
  const fullGate = {
    databaseId: 102,
    name: 'CI gate',
    conclusion: 'FAILURE',
    checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 52697001926, workflow: { name: 'CI' } } },
    annotations: {
      nodes: [{ message: 'CI gate: every Linux job passed, only a train merges.' }],
    },
  }
  const requiredJobNames = [
    'Scaffold smoke',
    'Fail-closed, Conformance Manifest & Oracles',
    'Support list is up to date',
  ]
  const fullJobs = Array.from({ length: 16 }, (_, i) => ({
    databaseId: 200 + i,
    name: requiredJobNames[i] ?? 'job-' + (i + 1),
    conclusion: 'SUCCESS',
  }))

  // PR #1653 scenario: 2 verified policy CI gate runs (fast + full) and 16 passing jobs on the same head.
  const sig = trainSignal([...fullJobs, fastGate, fullGate], true, 'fix/1652-gpui-flex')
  assert.equal(sig.fast, 'passed')
  assert.equal(sig.deferred, true)
  assert.equal(sig.scope, 'full')
  assert.equal(sig.policyGateCount, 2)
  assert.equal(sig.policyGateRuns.length, 2)

  // Fail closed when a 2nd CI gate lacks a valid policy annotation or comes from another app.
  const unannotatedGate = { ...fullGate, databaseId: 103, annotations: { nodes: [{ message: 'Unexpected failure' }] } }
  assert.equal(trainSignal([...fullJobs, fastGate, unannotatedGate], true, 'fix/1652').fast, 'failed')
  assert.equal(trainSignal([...fullJobs, fastGate, fullGate, { name: 'unit-8', conclusion: 'CANCELLED' }], true, 'fix/1652').fast, 'failed')
  assert.equal(trainSignal([...fullJobs, fastGate, fullGate, { name: 'unit-8', conclusion: null }], true, 'fix/1652').fast, 'running')

  // Full gate() check with repair PR #1653 on red main AND on green main.
  const runGate = async (opts: {
    mainConclusion: string
    extraRestRun?: { id: number; name: string; conclusion: string | null }
    swapGateId?: boolean
    omitGraphqlIds?: boolean
    statusGateSpoof?: boolean
    trainFailure?: boolean
  }) => {
    const gFast = opts.omitGraphqlIds ? { ...fastGate, databaseId: undefined } : fastGate
    const gFull = opts.omitGraphqlIds ? { ...fullGate, databaseId: undefined } : fullGate
    const query = async () => ({
      pullRequest: {
        commits: {
          nodes: [
            {
              commit: {
                oid: 'ad4908a194',
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasPreviousPage: false },
                    nodes: [
                      ...fullJobs,
                      gFast,
                      gFull,
                      ...(opts.trainFailure
                        ? [{ context: 'merge-keeper/train', state: 'FAILURE', description: 'failed in prior train' }]
                        : []),
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    })
    const get = async (path: string) => {
      if (path.endsWith('bake-native')) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: 'aa61ba799' } }
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 2,
          workflow_runs: ['.github/workflows/parity.yml', '.github/workflows/macos.yml'].map((wf, idx) => ({
            id: idx + 1,
            path: wf,
            event: 'push',
            head_branch: 'main',
            head_sha: 'aa61ba799',
            status: 'completed',
            conclusion: opts.mainConclusion,
            html_url: 'https://ci/wf/' + (idx + 1),
          })),
        }
      }
      if (path.includes('/reviews?')) return []
      if (path.includes('/status?')) {
        if (path.includes('/ad4908a194/') && opts.statusGateSpoof) {
          return {
            total_count: 1,
            statuses: [{ id: 102, context: 'CI gate', state: 'failure', target_url: '' }],
          }
        }
        if (path.includes('/ad4908a194/') && opts.trainFailure) {
          return {
            total_count: 1,
            statuses: [{ id: 700, context: 'merge-keeper/train', state: 'failure', target_url: '' }],
          }
        }
        return { total_count: 0, statuses: [] }
      }
      if (path.includes('/check-runs')) {
        if (path.includes('/ad4908a194/')) {
          const check_runs = [
            ...fullJobs.map((j) => ({ id: j.databaseId, name: j.name, conclusion: 'success', html_url: '' })),
            { id: 101, name: 'CI gate', conclusion: 'failure', html_url: '' },
            ...(opts.statusGateSpoof
              ? []
              : [{ id: opts.swapGateId ? 999 : 102, name: 'CI gate', conclusion: 'failure', html_url: '' }]),
            ...(opts.extraRestRun ? [{ ...opts.extraRestRun, html_url: '' }] : []),
          ]
          return { total_count: check_runs.length, check_runs }
        }
        return {
          total_count: 1,
          check_runs: [{ id: 1, name: 'rust-tests', conclusion: opts.mainConclusion, html_url: 'https://ci/main' }],
        }
      }
      return {
        number: 1653,
        state: 'open',
        draft: false,
        merged: false,
        head: { sha: 'ad4908a194', ref: 'fix/1652-gpui-flex' },
        base: { ref: 'main', sha: 'aa61ba799' },
        mergeable: true,
        labels: [{ name: 'queue: repair' }],
        user: { login: 'author' },
      }
    }
    return inspect(get, 'gronxb/bake-native', 1653, query)
  }

  // On failing main: checks classified as awaiting integration policy, repair is audit-only, never auto-approves, keeps restore_main_ci.
  const onRedMain = await runGate({ mainConclusion: 'failure' })
  assert.equal(onRedMain.stale, false)
  assert.equal(onRedMain.train?.fast, 'passed')
  assert.equal(onRedMain.train?.scope, 'full')
  assert.equal(onRedMain.checksClassification, 'checks_passed_awaiting_integration_policy')
  assert.equal(onRedMain.repairAuditOnly, true)
  assert.equal(onRedMain.canApprove, false)
  assert.equal(onRedMain.canMerge, false)
  assert.equal(onRedMain.next, 'restore_main_ci')

  // On green main: requires independent approval (never auto-approves).
  const onGreenMain = await runGate({ mainConclusion: 'success' })
  assert.equal(onGreenMain.train?.fast, 'passed')
  assert.equal(onGreenMain.checksClassification, 'checks_passed_awaiting_integration_policy')
  assert.equal(onGreenMain.next, 'request_independent_queue_approval')

  // Any extra cancelled/failing REST check, mismatched/missing CI gate ID, StatusContext spoof, or prior train failure fails closed.
  const withCancelled = await runGate({
    mainConclusion: 'success',
    extraRestRun: { id: 500, name: 'unit-tests', conclusion: 'cancelled' },
  })
  assert.equal(withCancelled.train?.fast, 'unknown')
  assert.equal(withCancelled.next, 'check_ci_evidence')

  const withMismatchedId = await runGate({ mainConclusion: 'success', swapGateId: true })
  assert.equal(withMismatchedId.train?.fast, 'unknown')
  assert.equal(withMismatchedId.next, 'check_ci_evidence')

  const withMissingIds = await runGate({ mainConclusion: 'success', omitGraphqlIds: true })
  assert.equal(withMissingIds.train?.fast, 'unknown')
  assert.equal(withMissingIds.next, 'check_ci_evidence')

  const withStatusSpoof = await runGate({ mainConclusion: 'success', statusGateSpoof: true })
  assert.equal(withStatusSpoof.train?.fast, 'unknown')
  assert.equal(withStatusSpoof.next, 'check_ci_evidence')

  const withPriorTrainFailure = await runGate({ mainConclusion: 'success', trainFailure: true })
  assert.equal(withPriorTrainFailure.checksClassification, 'failed')
  assert.equal(withPriorTrainFailure.next, 'verify_full_ci_after_train_failure')

  // Real GitHub behavior (#1653 live): GraphQL statusCheckRollup deduplicates same-named CI gate to 1 node (fast),
  // while REST /check-runs?filter=latest returns BOTH fast (101) and full (102). REST annotations verify 102 cleanly,
  // and fail closed if app !== github-actions or annotation is missing/unmatched.
  const runDeduplicatedGate = async (opts: { appSlug: string; annotation: string | null }) => {
    const query = async () => ({
      pullRequest: {
        commits: {
          nodes: [
            {
              commit: {
                oid: 'ad4908a194',
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasPreviousPage: false },
                    nodes: [...fullJobs, fastGate],
                  },
                },
              },
            },
          ],
        },
      },
    })
    const get = async (path: string) => {
      if (path.endsWith('bake-native')) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: 'aa61ba799' } }
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 2,
          workflow_runs: ['.github/workflows/parity.yml', '.github/workflows/macos.yml'].map((wf, idx) => ({
            id: idx + 1,
            path: wf,
            event: 'push',
            head_branch: 'main',
            head_sha: 'aa61ba799',
            status: 'completed',
            conclusion: 'success',
            html_url: 'https://ci/wf/' + (idx + 1),
          })),
        }
      }
      if (path.includes('/reviews?')) return []
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/check-runs/102/annotations')) {
        return opts.annotation ? [{ message: opts.annotation }] : []
      }
      if (path.includes('/check-runs')) {
        if (path.includes('/ad4908a194/')) {
          const check_runs = [
            ...fullJobs.map((j) => ({ id: j.databaseId, name: j.name, conclusion: 'success', html_url: '' })),
            { id: 101, name: 'CI gate', conclusion: 'failure', app: { slug: 'github-actions' }, html_url: '' },
            { id: 102, name: 'CI gate', conclusion: 'failure', app: { slug: opts.appSlug }, html_url: '' },
          ]
          return { total_count: check_runs.length, check_runs }
        }
        return { total_count: 1, check_runs: [{ id: 1, name: 'rust', conclusion: 'success', html_url: '' }] }
      }
      return {
        number: 1653,
        state: 'open',
        draft: false,
        merged: false,
        head: { sha: 'ad4908a194', ref: 'fix/1652-gpui-flex' },
        base: { ref: 'main', sha: 'aa61ba799' },
        mergeable: true,
        labels: [{ name: 'queue: repair' }],
        user: { login: 'author' },
      }
    }
    return inspect(get, 'gronxb/bake-native', 1653, query)
  }

  const verifiedDedup = await runDeduplicatedGate({
    appSlug: 'github-actions',
    annotation: 'CI gate: every Linux job passed, only a train merges.',
  })
  assert.equal(verifiedDedup.train?.fast, 'passed')
  assert.equal(verifiedDedup.train?.scope, 'full')
  assert.equal(verifiedDedup.train?.policyGateCount, 2)
  assert.equal(verifiedDedup.checksClassification, 'checks_passed_awaiting_integration_policy')
  assert.equal(verifiedDedup.next, 'request_independent_queue_approval')

  const badAppDedup = await runDeduplicatedGate({
    appSlug: 'other-bot',
    annotation: 'CI gate: every Linux job passed, only a train merges.',
  })
  assert.equal(badAppDedup.train?.fast, 'unknown')
  assert.equal(badAppDedup.next, 'check_ci_evidence')

  const missingNoteDedup = await runDeduplicatedGate({
    appSlug: 'github-actions',
    annotation: null,
  })
  assert.equal(missingNoteDedup.train?.fast, 'unknown')
  assert.equal(missingNoteDedup.next, 'check_ci_evidence')

  // Exact push workflow verification on mainChecks + action_required & missing mandatory PR ruleset contexts in gate().
  const { mainChecks } = await import('../delivery.ts')
  const pendingWfGet = async (path: string) => {
    if (path.includes('/check-runs?'))
      return { total_count: 1, check_runs: [{ id: 1, name: 'Workers Builds: docs', conclusion: 'success', html_url: '' }] }
    if (path.includes('/status?')) return { total_count: 0, statuses: [] }
    if (path.includes('/actions/runs?'))
      return {
        total_count: 2,
        workflow_runs: [
          { id: 10, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: '4878fd85', status: 'in_progress', conclusion: null, html_url: '' },
          { id: 11, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: '4878fd85', status: 'queued', conclusion: null, html_url: '' },
        ],
      }
    throw Error('unexpected ' + path)
  }
  const mainPending = await mainChecks(pendingWfGet, 'repos/gronxb/bake-native', '4878fd85', 'gronxb/bake-native', 'main')
  assert.equal(mainPending.state, 'pending')

  const missingWfGet = async (path: string) => {
    if (path.includes('/check-runs?'))
      return { total_count: 1, check_runs: [{ id: 1, name: 'Workers Builds: docs', conclusion: 'success', html_url: '' }] }
    if (path.includes('/status?')) return { total_count: 0, statuses: [] }
    if (path.includes('/actions/runs?')) return { total_count: 0, workflow_runs: [] }
    throw Error('unexpected ' + path)
  }
  const mainMissing = await mainChecks(missingWfGet, 'repos/gronxb/bake-native', '4878fd85', 'gronxb/bake-native', 'main')
  assert.equal(mainMissing.state, 'pending')

  // #479 scenario: 15 checks pass, but mandatory CI gate + Support list is up to date never ran -> missing_required_checks.
  const missingReqPr = await inspect(
    async (path: string) => {
      if (path.endsWith('bake-native')) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: '4878fd85' } }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 2,
          workflow_runs: ['.github/workflows/parity.yml', '.github/workflows/macos.yml'].map((wf, idx) => ({
            id: idx + 1,
            path: wf,
            event: 'push',
            head_branch: 'main',
            head_sha: '4878fd85',
            status: 'completed',
            conclusion: 'success',
            html_url: '',
          })),
        }
      if (path.includes('/reviews?')) return [{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: 'dcf35c40d0' }]
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/check-runs?')) {
        if (path.includes('/dcf35c40d0/')) {
          return {
            total_count: 2,
            check_runs: [
              { id: 1, name: 'Scaffold smoke', conclusion: 'success', html_url: '' },
              { id: 2, name: 'Fail-closed, Conformance Manifest & Oracles', conclusion: 'success', html_url: '' },
            ],
          }
        }
        return { total_count: 1, check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '' }] }
      }
      return {
        number: 479,
        state: 'open',
        draft: false,
        merged: false,
        head: { sha: 'dcf35c40d0', ref: 'feat/old' },
        base: { ref: 'main', sha: '4878fd85' },
        mergeable: true,
        labels: [],
        user: { login: 'author' },
      }
    },
    'gronxb/bake-native',
    479,
  )
  assert.equal(missingReqPr.checksClassification, 'missing_required_checks')
  assert.deepEqual(missingReqPr.missingRequiredChecks, ['CI gate', 'Support list is up to date'])
  assert.equal(missingReqPr.next, 'inspect_head_checks')

  // #1649 scenario: action_required workflow runs classify distinctly from pending/failed.
  const actionReqPr = await inspect(
    async (path: string) => {
      if (path.endsWith('bake-native')) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: '4878fd85' } }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 2,
          workflow_runs: ['.github/workflows/parity.yml', '.github/workflows/macos.yml'].map((wf, idx) => ({
            id: idx + 1,
            path: wf,
            event: 'push',
            head_branch: 'main',
            head_sha: '4878fd85',
            status: 'completed',
            conclusion: 'success',
            html_url: '',
          })),
        }
      if (path.includes('/reviews?')) return []
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/check-runs?')) {
        if (path.includes('/e5318c145e/')) {
          return {
            total_count: 1,
            check_runs: [{ id: 5, name: 'CI', conclusion: 'action_required', html_url: '' }],
          }
        }
        return { total_count: 1, check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '' }] }
      }
      return {
        number: 1649,
        state: 'open',
        draft: false,
        merged: false,
        head: { sha: 'e5318c145e', ref: 'fork-pr' },
        base: { ref: 'main', sha: '4878fd85' },
        mergeable: true,
        labels: [],
        user: { login: 'contributor' },
      }
    },
    'gronxb/bake-native',
    1649,
  )
  assert.equal(actionReqPr.checksClassification, 'action_required')
  assert.equal(actionReqPr.next, 'inspect_head_checks')

  // Live GraphQL train.fast === 'passed' STILL returns inspect_head_checks when a required ruleset check is missing.
  const missingWithTrain = await inspect(
    async (path: string) => {
      if (path.endsWith('bake-native')) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: '4878fd85' } }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 2,
          workflow_runs: ['.github/workflows/parity.yml', '.github/workflows/macos.yml'].map((wf, idx) => ({
            id: idx + 1,
            path: wf,
            event: 'push',
            head_branch: 'main',
            head_sha: '4878fd85',
            status: 'completed',
            conclusion: 'success',
            html_url: '',
          })),
        }
      if (path.includes('/reviews?')) return []
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/check-runs?')) {
        if (path.includes('/ad4908a194/')) {
          return {
            total_count: 3,
            check_runs: [
              { id: 200, name: 'Scaffold smoke', conclusion: 'success', html_url: '' },
              { id: 201, name: 'Fail-closed, Conformance Manifest & Oracles', conclusion: 'success', html_url: '' },
              { id: 102, name: 'CI gate', conclusion: 'failure', html_url: '' },
            ],
          }
        }
        return { total_count: 1, check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '' }] }
      }
      return {
        number: 480,
        state: 'open',
        draft: false,
        merged: false,
        head: { sha: 'ad4908a194', ref: 'feat/missing-support-list' },
        base: { ref: 'main', sha: '4878fd85' },
        mergeable: true,
        labels: [],
        user: { login: 'author' },
      }
    },
    'gronxb/bake-native',
    480,
    async () => ({
      pullRequest: {
        commits: {
          nodes: [
            {
              commit: {
                oid: 'ad4908a194',
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasPreviousPage: false },
                    nodes: [
                      { databaseId: 200, name: 'Scaffold smoke', conclusion: 'SUCCESS' },
                      { databaseId: 201, name: 'Fail-closed, Conformance Manifest & Oracles', conclusion: 'SUCCESS' },
                      fullGate,
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    }),
  )
  assert.equal(missingWithTrain.checksClassification, 'missing_required_checks')
  assert.deepEqual(missingWithTrain.missingRequiredChecks, ['Support list is up to date'])
  assert.equal(missingWithTrain.next, 'inspect_head_checks')

  // mainChecks stays 'unknown' when check-runs pagination is truncated, and rejects skipped mandatory push workflows.
  const truncatedMain = await mainChecks(
    async (path: string) => {
      if (path.includes('/check-runs?'))
        return { total_count: 150, check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '' }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/actions/runs?')) return { total_count: 0, workflow_runs: [] }
      throw Error('unexpected ' + path)
    },
    'repos/gronxb/bake-native',
    '4878fd85',
    'gronxb/bake-native',
    'main',
  )
  assert.equal(truncatedMain.state, 'unknown')

  const skippedWfMain = await mainChecks(
    async (path: string) => {
      if (path.includes('/check-runs?'))
        return { total_count: 1, check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '' }] }
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 2,
          workflow_runs: [
            { id: 1, path: '.github/workflows/parity.yml', event: 'push', head_branch: 'main', head_sha: '4878fd85', status: 'completed', conclusion: 'success', html_url: '' },
            { id: 2, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: '4878fd85', status: 'completed', conclusion: 'skipped', html_url: '' },
          ],
        }
      throw Error('unexpected ' + path)
    },
    'repos/gronxb/bake-native',
    '4878fd85',
    'gronxb/bake-native',
    'main',
  )
  assert.equal(skippedWfMain.state, 'failed')
})
