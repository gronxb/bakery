import assert from 'node:assert/strict'
import test from 'node:test'
import {
  trainAction,
  trainSignal,
  type DeferredCheckPolicy,
  type DeviceRule,
  type RepoPolicy,
} from '../repoPolicy.ts'
import { planTrains, type Approval } from '../train.ts'
import type { PullSummary } from '../delivery.ts'

const testRepo = 'acme/widget'
const testDeferredPolicy: DeferredCheckPolicy = {
  checkName: 'CI gate',
  appSlug: 'github-actions',
  fastPattern:
    '^CI gate: fast checks only, the train runs the rest\\. The fast checks passed\\. Did not run: catalog-bundles, android, web-and-docs, unit-tests\\.$',
  fullPattern: '^CI gate: every Linux job passed, only a train merges\\.$',
  trainBranchPrefix: 'train/',
  trainStatusContext: 'merge-keeper/train',
}
const testDeviceRules: DeviceRule[] = [
  { name: 'android', pattern: '(^|/)android/|\\.(kt|kts|java)$' },
  { name: 'apple', pattern: '(^|/)(uikit|ios|macos)/|\\.(swift|m|mm)$' },
  { name: 'shared', pattern: '(^|/)(rust|jsi|runtime)/|\\.(rs|c|cc|cpp|cxx|h|hpp)$', shared: true },
]
const testRequiredWorkflows = ['.github/workflows/ci.yml', '.github/workflows/macos.yml']
const testRepoPolicy: RepoPolicy = {
  repo: testRepo,
  branch: 'main',
  trainPolicy: true,
  requiredMainWorkflows: testRequiredWorkflows,
  requiredPrChecks: [
    'Scaffold smoke',
    'Fail-closed, Conformance Manifest & Oracles',
    'CI gate',
    'Support list is up to date',
  ],
  deferredCheckPolicy: testDeferredPolicy,
  deviceRules: testDeviceRules,
}

const fast = { name: 'rules', conclusion: 'SUCCESS' }
const gate = { databaseId: 1, name: 'CI gate', conclusion: 'FAILURE', checkSuite: {app:{slug:'github-actions'}},
  annotations: {nodes:[{message:'CI gate: fast checks only, the train runs the rest. The fast checks passed. Did not run: catalog-bundles, android, web-and-docs, unit-tests.'}]} }
const base = {branch:'main', sha:'base', state:'passed'}
function pull(number: number, file = number + '.ts'): PullSummary {
  return {number, files:[file], head:'h'+number, base:'base', target:'main', source:'s'+number, author:'author',
    labels:['queue: approved'], mergeable:'MERGEABLE', review:'UNKNOWN', issues:[], draft:false, title:'work',
    url:'', ci:'FAILURE', failedChecks:['CI gate'], train:trainSignal([fast,gate],true,'feature',testDeferredPolicy) }
}
function approve(p: PullSummary, at = p.number): Approval {
  return {number:p.number,head:p.head,at,actor:'peer',authorized:true,action:'approve'}
}
function plan(rows: PullSummary[], events=rows.map(p=>approve(p)), state=base.state) {
  return planTrains(rows,{...base,state},events,[],{deviceRules:testDeviceRules}).trains.map(t=>t.map(r=>r.number))
}

test('only a positive train annotation explains a red gate, without masking other jobs or past train failures', () => {
  const signal = (...extra) => trainSignal([fast,gate,...extra],true,'feature',testDeferredPolicy)
  assert.equal(signal().fast,'passed')
  assert.equal(signal({name:'test',conclusion:null}).fast,'running')
  assert.equal(signal({name:'test',conclusion:'FAILURE'}).fast,'failed')
  assert.equal(trainSignal([fast,gate],false,'feature',testDeferredPolicy).fast,'unknown')
  assert.notEqual(trainSignal([fast,gate],true,'train/5',testDeferredPolicy).fast,'passed')
  assert.notEqual(trainSignal([fast,{...gate,annotations:null}],true,'x',testDeferredPolicy).fast,'passed')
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
  const waiting=pull(2), repair={...pull(3),train:{...pull(3).train!,scope:'full' as const}}
  waiting.labels.push('queue: waiting')
  repair.labels.push('queue: repair')
  const rows=[child,pull(1),parent,waiting,repair]
  assert.deepEqual(plan(rows),[[5,1,4]])
  assert.deepEqual(plan(rows,undefined,'failed'),[[3]])
  // Draft PRs and fast-only repair PRs are excluded before planning.
  assert.deepEqual(plan([{...pull(1),draft:true}]),[])
  const fastOnlyRepair={...pull(6),labels:['queue: approved','queue: repair']}
  const fastOnlyPlanned=planTrains([fastOnlyRepair],{...base,state:'failed'},[approve(fastOnlyRepair)])
  assert.deepEqual(fastOnlyPlanned.trains,[])
  assert.deepEqual(fastOnlyPlanned.out,[{number:6,reason:'repair_full_ci_required'}])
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
      if(path.endsWith(testRepo))return {default_branch:'main'}
      if(path.includes('/branches/'))return {commit:{sha:'base'}}
      if(path.includes('/actions/runs?'))return {
        total_count:2,
        workflow_runs:testRequiredWorkflows.map((wf,idx)=>({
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
    const r=await inspect(get,testRepo,1,query,{policy:testRepoPolicy})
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
  const pulled = await openPulls(assert.fail, testRepo, async () => ({
    pullRequests: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          number: 617,
          title: 'old PR',
          url: 'https://github.com/acme/widget/pull/617',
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
    if (path.endsWith(testRepo)) return { default_branch: 'main' }
    if (path.includes('/branches/main')) return { commit: { sha: liveMainTip } }
    if (path.includes('/branches/feature')) return { commit: { sha: liveFeatureTip } }
    if (path.includes('/actions/runs?'))
      return {
        total_count: 2,
        workflow_runs: testRequiredWorkflows.map((wf, idx) => ({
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

  const g = await inspect(get, testRepo, 617, undefined, { policy: testRepoPolicy })
  assert.equal(g.stale, false)
  assert.equal(g.target.sha, mainTip)
  assert.equal(g.target.prBaseSha, stalePrBase)
  assert.equal(g.next, 'request_review')

  // 2. Claim & finish using the shared live target tip succeed on the old PR, and reject retarget/force-push/tip move.
  const db = new DatabaseSync(':memory:')
  const ledger = inspections(db, testRepo)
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
  const afterForcePush = await inspect(get, testRepo, 617, undefined, { policy: testRepoPolicy })
  assert.equal(afterForcePush.stale, true)
  assert.equal(afterForcePush.next, 'refresh')
  liveHead = headSha

  // 4. Retarget during gate -> stale=true, next='refresh'.
  mutateDuringCheck = () => {
    liveTargetRef = 'feature'
  }
  const afterRetarget = await inspect(get, testRepo, 617, undefined, { policy: testRepoPolicy })
  assert.equal(afterRetarget.stale, true)
  assert.equal(afterRetarget.next, 'refresh')

  // 5. Stacked PR whose target branch tip moves during gate -> stale=true, next='refresh'.
  liveTargetRef = 'feature'
  mutateDuringCheck = () => {
    liveFeatureTip = 'fe11111111000000000000000000000000000000'
  }
  const stackedMoved = await inspect(get, testRepo, 617, undefined, { policy: testRepoPolicy })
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
  const sig = trainSignal([...fullJobs, fastGate, fullGate], true, 'fix/1652-gpui-flex', testDeferredPolicy)
  assert.equal(sig.fast, 'passed')
  assert.equal(sig.deferred, true)
  assert.equal(sig.scope, 'full')
  assert.equal(sig.policyGateCount, 2)
  assert.equal(sig.policyGateRuns.length, 2)

  // Fail closed when a 2nd CI gate lacks a valid policy annotation or comes from another app.
  const unannotatedGate = { ...fullGate, databaseId: 103, annotations: { nodes: [{ message: 'Unexpected failure' }] } }
  assert.equal(trainSignal([...fullJobs, fastGate, unannotatedGate], true, 'fix/1652', testDeferredPolicy).fast, 'failed')
  assert.equal(trainSignal([...fullJobs, fastGate, fullGate, { name: 'unit-8', conclusion: 'CANCELLED' }], true, 'fix/1652', testDeferredPolicy).fast, 'failed')
  assert.equal(trainSignal([...fullJobs, fastGate, fullGate, { name: 'unit-8', conclusion: null }], true, 'fix/1652', testDeferredPolicy).fast, 'running')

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
      if (path.endsWith(testRepo)) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: 'aa61ba799' } }
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 2,
          workflow_runs: testRequiredWorkflows.map((wf, idx) => ({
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
    return inspect(get, testRepo, 1653, query, { policy: testRepoPolicy })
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
      if (path.endsWith(testRepo)) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: 'aa61ba799' } }
      if (path.includes('/actions/runs?')) {
        return {
          total_count: 2,
          workflow_runs: testRequiredWorkflows.map((wf, idx) => ({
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
    return inspect(get, testRepo, 1653, query, { policy: testRepoPolicy })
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
          { id: 10, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: '4878fd85', status: 'in_progress', conclusion: null, html_url: '' },
          { id: 11, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: '4878fd85', status: 'queued', conclusion: null, html_url: '' },
        ],
      }
    throw Error('unexpected ' + path)
  }
  const mainPending = await mainChecks(pendingWfGet, 'repos/' + testRepo, '4878fd85', testRepo, 'main', {
    requiredMainWorkflows: testRequiredWorkflows,
  })
  assert.equal(mainPending.state, 'pending')

  const missingWfGet = async (path: string) => {
    if (path.includes('/check-runs?'))
      return { total_count: 1, check_runs: [{ id: 1, name: 'Workers Builds: docs', conclusion: 'success', html_url: '' }] }
    if (path.includes('/status?')) return { total_count: 0, statuses: [] }
    if (path.includes('/actions/runs?')) return { total_count: 0, workflow_runs: [] }
    throw Error('unexpected ' + path)
  }
  const mainMissing = await mainChecks(missingWfGet, 'repos/' + testRepo, '4878fd85', testRepo, 'main', {
    requiredMainWorkflows: testRequiredWorkflows,
  })
  assert.equal(mainMissing.state, 'pending')

  // #479 scenario: 15 checks pass, but mandatory CI gate + Support list is up to date never ran -> missing_required_checks.
  const missingReqPr = await inspect(
    async (path: string) => {
      if (path.endsWith(testRepo)) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: '4878fd85' } }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 2,
          workflow_runs: testRequiredWorkflows.map((wf, idx) => ({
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
    testRepo,
    479,
    undefined,
    { policy: testRepoPolicy },
  )
  assert.equal(missingReqPr.checksClassification, 'missing_required_checks')
  assert.deepEqual(missingReqPr.missingRequiredChecks, ['CI gate', 'Support list is up to date'])
  assert.equal(missingReqPr.next, 'inspect_head_checks')

  // #1649 scenario: action_required workflow runs classify distinctly from pending/failed.
  const actionReqPr = await inspect(
    async (path: string) => {
      if (path.endsWith(testRepo)) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: '4878fd85' } }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 2,
          workflow_runs: testRequiredWorkflows.map((wf, idx) => ({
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
    testRepo,
    1649,
    undefined,
    { policy: testRepoPolicy },
  )
  assert.equal(actionReqPr.checksClassification, 'action_required')
  assert.equal(actionReqPr.next, 'inspect_head_checks')

  // Live GraphQL train.fast === 'passed' STILL returns inspect_head_checks when a required ruleset check is missing.
  const missingWithTrain = await inspect(
    async (path: string) => {
      if (path.endsWith(testRepo)) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: '4878fd85' } }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 2,
          workflow_runs: testRequiredWorkflows.map((wf, idx) => ({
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
    testRepo,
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
    { policy: testRepoPolicy },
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
    'repos/' + testRepo,
    '4878fd85',
    testRepo,
    'main',
    { requiredMainWorkflows: testRequiredWorkflows },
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
            { id: 1, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: '4878fd85', status: 'completed', conclusion: 'success', html_url: '' },
            { id: 2, path: '.github/workflows/macos.yml', event: 'push', head_branch: 'main', head_sha: '4878fd85', status: 'completed', conclusion: 'skipped', html_url: '' },
          ],
        }
      throw Error('unexpected ' + path)
    },
    'repos/' + testRepo,
    '4878fd85',
    testRepo,
    'main',
    { requiredMainWorkflows: testRequiredWorkflows },
  )
  assert.equal(skippedWfMain.state, 'failed')
})

test('bakery:manual and configured excludePullLabels park release PRs out of swarm, approvals, trains, and gate', async () => {
  const { orderPulls, gate: inspect } = await import('../delivery.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')

  const manualPr = { ...pull(1651), labels: ['bakery:manual'], draft: false }
  const releasePr = { ...pull(1652), labels: ['release'], draft: false }
  const normalPr = { ...pull(1653), labels: [], draft: false }
  const customPolicy: RepoPolicy = { ...testRepoPolicy, excludePullLabels: ['release'] }

  const ordered = orderPulls([manualPr, releasePr, normalPr], 'main', 'base', customPolicy)
  assert.equal(ordered.find((p) => p.number === 1651)?.nextAction, 'Parked')
  assert.equal(ordered.find((p) => p.number === 1652)?.nextAction, 'Parked')
  assert.equal(ordered.find((p) => p.number === 1653)?.nextAction, 'Request independent queue approval')

  const board = dashboard(
    testRepo,
    'local-coordinator-only',
    { branch: 'main', main: { ...base, count: 1, problems: [] }, truncated: false, pulls: ordered },
    [],
    [],
    8,
  )
  assert.deepEqual(board.approvals.map((a) => a.number), [1653])
  const framed = frame(board, 8)
  assert.deepEqual(
    framed.briefs.filter((b) => b.kind === 'inspect_pull').map((b) => b.number),
    [1653],
  )
  const planned = planTrains(
    [manualPr, releasePr, { ...normalPr, labels: ['queue: approved'] }],
    base,
    [approve(manualPr), approve(releasePr), approve(normalPr)],
    [],
    { deviceRules: testDeviceRules, excludePullLabels: ['release'] },
  )
  assert.deepEqual(planned.trains.map((t) => t.map((r) => r.number)), [[1653]])
  assert.deepEqual(
    planned.out.map((o) => [o.number, o.reason]),
    [
      [1651, 'parked'],
      [1652, 'parked'],
    ],
  )

  const gated = await inspect(
    async (path: string) => {
      if (path.endsWith(testRepo)) return { default_branch: 'main' }
      if (path.includes('/branches/main')) return { commit: { sha: 'base' } }
      if (path.includes('/actions/runs?'))
        return {
          total_count: 2,
          workflow_runs: testRequiredWorkflows.map((wf, idx) => ({
            id: idx + 1,
            path: wf,
            event: 'push',
            head_branch: 'main',
            head_sha: 'base',
            status: 'completed',
            conclusion: 'success',
            html_url: '',
          })),
        }
      if (path.includes('/reviews?')) return []
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/check-runs?'))
        return { total_count: 1, check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '' }] }
      return {
        number: 1651,
        state: 'open',
        draft: false,
        merged: false,
        head: { sha: 'h1651', ref: 'changeset-release/main' },
        base: { ref: 'main', sha: 'base' },
        mergeable: true,
        labels: [{ name: 'bakery:manual' }],
        user: { login: 'bot' },
      }
    },
    testRepo,
    1651,
    undefined,
    { policy: customPolicy },
  )
  assert.equal(gated.next, 'parked')
})

test('repair PR fast-only policy gate is separated from test failures and guides repo full-CI path once per exact head SHA', async () => {
  const { gate: inspect, orderPulls } = await import('../delivery.ts')
  const { dashboard } = await import('../coordinator.ts')
  const headSha = '1'.repeat(40)
  const headSha2 = '2'.repeat(40)
  const mainSha = 'f'.repeat(40)
  const repairPolicy: RepoPolicy = {
    repo: testRepo,
    deferredCheckPolicy: {
      checkName: 'CI gate',
      appSlug: 'github-actions',
      fastPattern: '^CI gate: fast checks passed \\(heavy=false\\)\\.$',
      fullPattern: '^CI gate: full checks passed\\.$',
      trainBranchPrefix: 'train/',
      fullCiTriggerLabel: 'ci: full',
      fullCiWorkflowName: 'CI',
      fullCiGuidance: 'Request full CI once on this head SHA',
    },
  }

  async function runRepairGate(opts: {
    head?: string
    baseRef?: string
    labels?: string[]
    sameRepo?: boolean
    draft?: boolean
    mergeable?: boolean
    realTestFail?: boolean
    pendingFullCheck?: boolean
    fullScope?: boolean
    omitQuery?: boolean
    truncatedRollup?: boolean
    workflowRuns?: { status?: string; conclusion?: string | null; event?: string; name?: string }[] | 'error' | 'truncated'
    policy?: RepoPolicy
  }) {
    const sha = opts.head ?? headSha
    const baseRef = opts.baseRef ?? 'main'
    const labels = (opts.labels ?? ['bakery:repair']).map((name) => ({ name }))
    const gateMessage = opts.fullScope
      ? 'CI gate: full checks passed.'
      : 'CI gate: fast checks passed (heavy=false).'
    const query = opts.omitQuery
      ? undefined
      : async () => ({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: sha,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasPreviousPage: Boolean(opts.truncatedRollup) },
                        nodes: [
                          { databaseId: 10, name: 'fast plan', conclusion: 'SUCCESS' },
                          {
                            databaseId: 11,
                            name: 'js-and-rules',
                            conclusion: opts.realTestFail ? 'FAILURE' : 'SUCCESS',
                          },
                          ...(opts.pendingFullCheck
                            ? [{ databaseId: 12, name: 'full-suite', conclusion: null }]
                            : []),
                          {
                            databaseId: 101,
                            name: 'CI gate',
                            conclusion: 'FAILURE',
                            checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 9001, workflow: { name: 'CI' } } },
                            annotations: { nodes: [{ message: gateMessage }] },
                          },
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
      if (path === 'repos/' + testRepo) return { default_branch: 'main' }
      if (path.includes('/branches/')) return { commit: { sha: mainSha } }
      if (path.includes('/reviews?')) return []
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      if (path.includes('/actions/runs?head_sha=')) {
        if (opts.workflowRuns === 'error') throw Error('GitHub API 500')
        if (opts.workflowRuns === 'truncated') {
          return {
            total_count: 150,
            workflow_runs: Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              name: 'CI',
              event: 'pull_request',
              status: 'completed',
              conclusion: 'failure',
            })),
          }
        }
        const runs = opts.workflowRuns ?? [
          { name: 'CI', event: 'pull_request', status: 'completed', conclusion: 'failure' },
        ]
        return { total_count: runs.length, workflow_runs: runs }
      }
      if (path.includes('/check-runs?')) {
        if (path.includes('/' + sha + '/')) {
          const check_runs = [
            { id: 10, name: 'fast plan', conclusion: 'success', html_url: '' },
            {
              id: 11,
              name: 'js-and-rules',
              conclusion: opts.realTestFail ? 'failure' : 'success',
              html_url: '',
            },
            ...(opts.pendingFullCheck
              ? [{ id: 12, name: 'full-suite', conclusion: null, html_url: '' }]
              : []),
            { id: 101, name: 'CI gate', conclusion: 'failure', app: { slug: 'github-actions' }, html_url: '' },
          ]
          return {
            total_count: check_runs.length,
            check_runs,
          }
        }
        return {
          total_count: 1,
          check_runs: [{ id: 1, name: 'main-tests', conclusion: 'failure', html_url: 'https://ci/main' }],
        }
      }
      return {
        number: 1673,
        state: 'open',
        draft: Boolean(opts.draft),
        merged: false,
        head: {
          sha,
          ref: 'fix/1668-starter-svg',
          repo: { full_name: opts.sameRepo === false ? 'external/fork' : testRepo },
        },
        base: { ref: baseRef, sha: mainSha },
        mergeable: opts.mergeable ?? true,
        labels,
        user: { login: 'author' },
      }
    }
    return inspect(get, testRepo, 1673, query, { policy: opts.policy ?? repairPolicy })
  }

  // 1. Same-repo repair PR with fast checks passed and only fast policy gate failed (no existing full run/label) -> ready once for exact SHA.
  const ready = await runRepairGate({})
  assert.equal(ready.checksClassification, 'checks_passed_awaiting_integration_policy')
  assert.equal(ready.repairFullCi?.status, 'ready_to_request_full_ci')
  assert.equal(ready.repairFullCi?.fastChecksPassed, true)
  assert.equal(ready.repairFullCi?.intentionalPolicyGateOnly, true)
  assert.equal(ready.repairFullCi?.verifiedRuns, true)
  assert.equal(ready.repairFullCi?.existingFullDispatchDetected, false)
  assert.equal(ready.repairFullCi?.triggerLabel, 'ci: full')
  assert.equal(ready.repairFullCi?.oncePerShaKey, `${testRepo}#1673@${headSha}`)
  assert.ok(ready.repairFullCi?.guidance.includes('ci: full'))
  assert.equal(ready.next, 'restore_main_ci')

  // 2. Same head SHA after trigger label applied -> full_ci_already_requested (never guides a second trigger on same SHA).
  const labeled = await runRepairGate({ labels: ['bakery:repair', 'ci: full'] })
  assert.equal(labeled.repairFullCi?.status, 'full_ci_already_requested')
  assert.equal(labeled.repairFullCi?.existingFullDispatchDetected, true)
  assert.ok(labeled.repairFullCi?.guidance.includes('do not trigger again'))

  // 3. Same head SHA with existing labeled/workflow_dispatch run even without label -> full_ci_already_requested.
  const dispatched = await runRepairGate({
    workflowRuns: [
      { name: 'CI', event: 'pull_request', status: 'completed', conclusion: 'failure' },
      { name: 'CI', event: 'workflow_dispatch', status: 'in_progress', conclusion: null },
    ],
  })
  assert.equal(dispatched.repairFullCi?.status, 'full_ci_already_requested')
  assert.equal(dispatched.repairFullCi?.existingFullDispatchDetected, true)

  // 4. New head SHA on same repair PR gets a fresh oncePerShaKey.
  const newHead = await runRepairGate({ head: headSha2 })
  assert.equal(newHead.repairFullCi?.status, 'ready_to_request_full_ci')
  assert.equal(newHead.repairFullCi?.oncePerShaKey, `${testRepo}#1673@${headSha2}`)

  // 5. Real test failure (js-and-rules failed) -> actual_test_failure (strictly separated from intentional policy gate!).
  const failedTest = await runRepairGate({ realTestFail: true })
  assert.equal(failedTest.repairFullCi?.status, 'actual_test_failure')
  assert.equal(failedTest.repairFullCi?.fastChecksPassed, false)
  assert.equal(failedTest.repairFullCi?.intentionalPolicyGateOnly, false)

  // 6. Cross-repository fork PR -> fork_not_eligible.
  const fork = await runRepairGate({ sameRepo: false })
  assert.equal(fork.repairFullCi?.status, 'fork_not_eligible')
  assert.equal(fork.repairFullCi?.sameRepo, false)

  // 7. Draft repair PR -> draft.
  const draft = await runRepairGate({ draft: true })
  assert.equal(draft.repairFullCi?.status, 'draft')

  // 8. Truncated or unreadable /actions/runs -> fail closed (runs_unverified).
  const runsErr = await runRepairGate({ workflowRuns: 'error' })
  assert.equal(runsErr.repairFullCi?.status, 'runs_unverified')
  const runsTrunc = await runRepairGate({ workflowRuns: 'truncated' })
  assert.equal(runsTrunc.repairFullCi?.status, 'runs_unverified')

  // 9. Policy without configured full-CI trigger path -> not_configured (still distinguishes intentional policy gate from test failure).
  const unconfigured = await runRepairGate({
    policy: {
      repo: testRepo,
      deferredCheckPolicy: {
        checkName: 'CI gate',
        appSlug: 'github-actions',
        fastPattern: '^CI gate: fast checks passed \\(heavy=false\\)\\.$',
      },
    },
  })
  assert.equal(unconfigured.repairFullCi?.status, 'not_configured')
  assert.equal(unconfigured.repairFullCi?.fastChecksPassed, true)
  assert.equal(unconfigured.repairFullCi?.intentionalPolicyGateOnly, true)

  // 10. Full scope already completed on this head -> full_ci_completed.
  const completed = await runRepairGate({ fullScope: true })
  assert.equal(completed.repairFullCi?.status, 'full_ci_completed')

  // 11. Unrelated pull_request_target / workflow_dispatch helper workflows do NOT suppress ready_to_request_full_ci.
  const withHelperWorkflows = await runRepairGate({
    workflowRuns: [
      { name: 'CI', event: 'pull_request', status: 'completed', conclusion: 'failure' },
      { name: 'PR Labeler', event: 'pull_request_target', status: 'completed', conclusion: 'success' },
      { name: 'Docs Preview', event: 'workflow_dispatch', status: 'completed', conclusion: 'success' },
    ],
  })
  assert.equal(withHelperWorkflows.repairFullCi?.status, 'ready_to_request_full_ci')
  assert.equal(withHelperWorkflows.repairFullCi?.existingFullDispatchDetected, false)

  // 12. Non-default target branch omits repairFullCi (aligns with orderPulls & requiredPrChecks).
  const nonDefaultTarget = await runRepairGate({ baseRef: 'release/v1' })
  assert.equal(nonDefaultTarget.repairFullCi, undefined)

  // 13. Unverified / REST-only / truncated rollup when only CI gate failed -> checks_unverified (NOT actual_test_failure).
  const restOnly = await runRepairGate({ omitQuery: true })
  assert.equal(restOnly.repairFullCi?.status, 'checks_unverified')
  const truncatedRollup = await runRepairGate({ truncatedRollup: true })
  assert.equal(truncatedRollup.repairFullCi?.status, 'checks_unverified')

  // 14. Merge conflicts block full-CI request until resolved.
  const conflicting = await runRepairGate({ mergeable: false })
  assert.equal(conflicting.repairFullCi?.status, 'merge_conflicts')

  // 15. Post-trigger in-progress full-CI check alongside earlier fast CI gate failure -> checks_pending (NOT actual_test_failure).
  const fullInProgress = await runRepairGate({ labels: ['bakery:repair', 'ci: full'], pendingFullCheck: true })
  assert.equal(fullInProgress.repairFullCi?.status, 'checks_pending')
  assert.equal(fullInProgress.repairFullCi?.fastChecksPassed, false)

  // 15. Board summary (orderPulls + dashboard primaryBlocker.repairPulls + recovery.nextPermittedActions)
  //     NEVER emits ready_to_request_full_ci before bakery_gate verifies runs/required checks; it emits verify_gate_before_full_ci.
  const ordered = orderPulls(
    [
      {
        number: 1673,
        title: 'fix: repair starter',
        url: 'https://github.com/acme/widget/pull/1673',
        updatedAt: new Date().toISOString(),
        author: 'author',
        draft: false,
        head: headSha,
        base: mainSha,
        target: 'main',
        source: 'fix/1668-starter-svg',
        labels: ['bakery:repair'],
        issues: [1668],
        ci: 'FAILURE',
        review: 'REVIEW_REQUIRED',
        failedChecks: ['CI gate'],
        train: {
          fast: 'passed',
          deferred: true,
          scope: 'fast',
          policyGateCount: 1,
          policyGateRuns: [{ kind: 'fast', checkRunId: 101, workflowRunId: 9001, workflow: 'CI' }],
          previousFailure: null,
        },
        mergeable: 'MERGEABLE',
      },
    ],
    'main',
    mainSha,
    repairPolicy,
    testRepo,
  )
  assert.equal(ordered[0].repairFullCi?.status, 'verify_gate_before_full_ci')
  assert.equal(ordered[0].repairFullCi?.fastChecksPassed, true)
  assert.equal(ordered[0].repairFullCi?.intentionalPolicyGateOnly, true)
  assert.equal(ordered[0].repairFullCi?.verifiedRuns, false)
  assert.ok(ordered[0].repairFullCi?.guidance.includes('bakery_gate'))
  const board = dashboard(
    testRepo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: mainSha, state: 'failed', count: 1, problems: [{ name: 'main-tests', result: 'failure', url: '' }] },
      truncated: false,
      pulls: ordered,
    } as never,
    [],
    [],
    4,
  )
  assert.equal(board.recovery.main.primaryBlocker?.repairPulls[0]?.repairFullCi?.status, 'verify_gate_before_full_ci')
  const restoreAction = board.recovery.nextPermittedActions.find((a) => a.action === 'restore_main_ci')!
  assert.ok(restoreAction.reason.includes('ci: full'))
  assert.ok(restoreAction.reason.includes(headSha))
})

test('superseded GraphQL check runs do not misclassify checks_failed and bakery:repair guides designated auditor handoff without bypassing queue: repair or approval', async () => {
  const { dedupeSupersededCheckRuns, trainSignal } = await import('../repoPolicy.ts')
  const { planTrains } = await import('../train.ts')
  const headSha = 'f'.repeat(40)
  const mainSha = 'b'.repeat(40)
  const policy = {
    checkName: 'CI gate',
    appSlug: 'github-actions',
    fastPattern: '^CI gate: fast checks only\\.$',
    fullPattern: '^CI gate: every Linux job passed, only a train merges\\.$',
    trainBranchPrefix: 'train/',
    trainStatusContext: 'merge-keeper/train',
  }

  // 1. Superseded older failed CheckRun ('conventional', same app + workflow, lower databaseId)
  //    is superseded by newer passing CheckRun on the exact same SHA; checks from a DIFFERENT workflow
  //    or policy.checkName or StatusContext are NEVER collapsed!
  const contexts = [
    {
      databaseId: 100,
      name: 'conventional',
      conclusion: 'FAILURE',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 500, workflow: { name: 'PR title' } } },
    },
    {
      databaseId: 200,
      name: 'conventional',
      conclusion: 'SUCCESS',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 501, workflow: { name: 'PR title' } } },
    },
    {
      databaseId: 300,
      name: 'unit-tests',
      conclusion: 'SUCCESS',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 600, workflow: { name: 'CI' } } },
    },
    {
      databaseId: 400,
      name: 'CI gate',
      conclusion: 'FAILURE',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 600, workflow: { name: 'CI' } } },
      annotations: { nodes: [{ message: 'CI gate: every Linux job passed, only a train merges.' }] },
    },
  ]
  const sig = trainSignal(contexts, true, 'fix/1668-starter', policy)
  assert.equal(sig.fast, 'passed')
  assert.equal(sig.deferred, true)
  assert.equal(sig.scope, 'full')

  // Same check name in a DIFFERENT workflow is NEVER deduplicated (fails closed!).
  const diffWorkflowContexts = [
    ...contexts,
    {
      databaseId: 50,
      name: 'conventional',
      conclusion: 'FAILURE',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 450, workflow: { name: 'Other WF' } } },
    },
  ]
  assert.equal(trainSignal(diffWorkflowContexts, true, 'fix/1668-starter', policy).fast, 'failed')

  // Two sibling matrix jobs sharing a name in the SAME workflow run (one FAILURE, one higher-id SUCCESS)
  // are NEVER deduplicated (fails closed!).
  const sameRunMatrixContexts = [
    ...contexts,
    {
      databaseId: 299,
      name: 'unit-tests',
      conclusion: 'FAILURE',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 600, workflow: { name: 'CI' } } },
    },
  ]
  assert.equal(trainSignal(sameRunMatrixContexts, true, 'fix/1668-starter', policy).fast, 'failed')

  // A later SKIPPED or NEUTRAL run on a newer workflowRun NEVER supersedes an earlier FAILURE (fails closed!).
  const laterSkippedContexts = [
    ...contexts,
    {
      databaseId: 250,
      name: 'lint',
      conclusion: 'FAILURE',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 500, workflow: { name: 'CI' } } },
    },
    {
      databaseId: 350,
      name: 'lint',
      conclusion: 'SKIPPED',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 501, workflow: { name: 'CI' } } },
    },
  ]
  assert.equal(trainSignal(laterSkippedContexts, true, 'fix/1668-starter', policy).fast, 'failed')

  // Unverified extra CI gate run is NEVER deduplicated (fails closed!).
  const unverifiedGateContexts = [
    ...contexts,
    {
      databaseId: 350,
      name: 'CI gate',
      conclusion: 'FAILURE',
      checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 599, workflow: { name: 'CI' } } },
      annotations: { nodes: [{ message: 'Unexpected CI gate crash' }] },
    },
  ]
  assert.equal(trainSignal(unverifiedGateContexts, true, 'fix/1668-starter', policy).deferred, false)
  assert.equal(trainSignal(unverifiedGateContexts, true, 'fix/1668-starter', policy).fast, 'failed')
  assert.equal(dedupeSupersededCheckRuns(unverifiedGateContexts, policy.checkName).filter((c) => c.name === 'CI gate').length, 2)

  // 2. bakery:repair PR on failing main:
  //    - Real call without approval -> independent_approval_required + repairAuditHandoffs guides designated auditor
  //    - Hypothetical ifApproved -> repair_audit_required (NOT checks_failed, NOT main_not_green, NEVER schedules unaudited PR!)
  //    - Once designated auditor applies queue: repair + independent approval -> enters solo failing-main repair train!
  const makePull = (labels: string[]) => ({
    number: 1673,
    title: 'fix: starter svg',
    url: 'https://github.com/acme/widget/pull/1673',
    updatedAt: new Date().toISOString(),
    author: 'worker',
    draft: false,
    head: headSha,
    base: mainSha,
    target: 'main',
    source: 'fix/1668-starter',
    labels,
    files: ['packages/starter/src/logo.tsx'],
    issues: [1668],
    ci: 'FAILURE',
    review: 'REVIEW_REQUIRED',
    failedChecks: ['CI gate'],
    train: sig,
    mergeable: 'MERGEABLE',
  })
  const redBase = { branch: 'main', sha: mainSha, state: 'failed' }
  const rawBakeryRepair = planTrains([makePull(['bakery:repair', 'ci: full'])], redBase, [], [])
  assert.deepEqual(rawBakeryRepair.trains, [])
  assert.deepEqual(rawBakeryRepair.out, [{ number: 1673, reason: 'independent_approval_required' }])
  assert.equal(rawBakeryRepair.repairAuditHandoffs?.[0]?.number, 1673)
  assert.equal(rawBakeryRepair.repairAuditHandoffs?.[0]?.checksPassed, true)
  assert.equal(rawBakeryRepair.repairAuditHandoffs?.[0]?.hasAuditRepairLabel, false)
  assert.ok(rawBakeryRepair.repairAuditHandoffs?.[0]?.nextStep.includes('queue: repair'))

  const hypoBakeryRepair = planTrains([makePull(['bakery:repair', 'ci: full'])], redBase, [], [1673])
  assert.deepEqual(hypoBakeryRepair.trains, [])
  assert.deepEqual(hypoBakeryRepair.out, [{ number: 1673, reason: 'repair_audit_required' }])

  // After designated auditor applies queue: repair AND independent approval -> solo failing-main repair train!
  const auditedAndApproved = planTrains(
    [makePull(['bakery:repair', 'queue: repair', 'queue: approved', 'ci: full'])],
    redBase,
    [{ number: 1673, head: headSha, at: 100, actor: 'auditor', authorized: true, action: 'approve' }],
  )
  assert.equal(auditedAndApproved.out.length, 0)
  assert.equal(auditedAndApproved.trains.length, 1)
  assert.deepEqual(auditedAndApproved.trains[0].map((r) => r.number), [1673])
  assert.equal(auditedAndApproved.repairAuditHandoffs?.[0]?.hasAuditRepairLabel, true)
  assert.equal(auditedAndApproved.repairAuditHandoffs?.[0]?.hasIndependentApproval, true)

  // On green main, both bakery:repair and queue: repair return reconcile_repair (never leak into normal train).
  const greenBakeryRepair = planTrains(
    [makePull(['bakery:repair', 'queue: approved'])],
    { branch: 'main', sha: mainSha, state: 'passed' },
    [{ number: 1673, head: headSha, at: 100, actor: 'auditor', authorized: true, action: 'approve' }],
  )
  assert.deepEqual(greenBakeryRepair.out, [{ number: 1673, reason: 'reconcile_repair' }])

  // Repair PR with conflicts/stale base does NOT emit contradictory ready-for-audit/train nextStep.
  const conflictingRepair = planTrains(
    [{ ...makePull(['bakery:repair', 'queue: repair', 'queue: approved']), mergeable: 'CONFLICTING' }],
    redBase,
    [{ number: 1673, head: headSha, at: 100, actor: 'auditor', authorized: true, action: 'approve' }],
  )
  assert.deepEqual(conflictingRepair.out, [{ number: 1673, reason: 'check_conflicts' }])
  assert.ok(conflictingRepair.repairAuditHandoffs?.[0]?.nextStep.includes('Resolve merge conflicts'))

  // 3. openPulls() reconciles REST policy gate runs for repair / full-CI-labeled PRs so manual/full
  //    dispatch CI gate (e.g. 163485198863) hidden by GraphQL deduplication is exposed on next/train,
  //    while failing closed if REST reveals an unverified gate or non-gate failure.
  const { openPulls } = await import('../delivery.ts')
  const makePullsQuery = () => async () => ({
    pullRequests: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          number: 1673,
          title: 'fix: starter svg',
          url: 'https://github.com/acme/widget/pull/1673',
          author: { login: 'worker' },
          isDraft: false,
          headRefOid: headSha,
          baseRefOid: mainSha,
          baseRefName: 'main',
          headRefName: 'fix/1668-starter',
          isCrossRepository: false,
          labels: { nodes: [{ name: 'bakery:repair' }, { name: 'ci: full' }] },
          reviewDecision: 'REVIEW_REQUIRED',
          baseRef: { target: { oid: mainSha } },
          mergeable: 'MERGEABLE',
          additions: 4,
          deletions: 2,
          updatedAt: new Date().toISOString(),
          changedFiles: 1,
          files: { nodes: [{ path: 'packages/starter/src/logo.tsx' }], pageInfo: { hasNextPage: false, endCursor: null } },
          closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  oid: headSha,
                  committedDate: new Date().toISOString(),
                  statusCheckRollup: {
                    state: 'FAILURE',
                    contexts: {
                      pageInfo: { hasPreviousPage: false },
                      nodes: [
                        {
                          databaseId: 100,
                          name: 'conventional',
                          conclusion: 'FAILURE',
                          checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 500, workflow: { name: 'PR title' } } },
                        },
                        {
                          databaseId: 200,
                          name: 'conventional',
                          conclusion: 'SUCCESS',
                          checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 501, workflow: { name: 'PR title' } } },
                        },
                        {
                          databaseId: 300,
                          name: 'unit-tests',
                          conclusion: 'SUCCESS',
                          checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 600, workflow: { name: 'CI' } } },
                        },
                        {
                          databaseId: 400,
                          name: 'CI gate',
                          conclusion: 'FAILURE',
                          checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 600, workflow: { name: 'CI' } } },
                          annotations: { nodes: [{ message: 'CI gate: fast checks only.' }] },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      ],
    },
  })
  const fullRestPulled = await openPulls(
    async (path: string) => {
      if (path.includes('/check-runs?'))
        return {
          total_count: 4,
          check_runs: [
            { id: 200, name: 'conventional', conclusion: 'success', html_url: '' },
            { id: 300, name: 'unit-tests', conclusion: 'success', html_url: '' },
            { id: 400, name: 'CI gate', conclusion: 'failure', app: { slug: 'github-actions' }, html_url: '' },
            { id: 401, name: 'CI gate', conclusion: 'failure', app: { slug: 'github-actions' }, html_url: '' },
          ],
        }
      if (path.includes('/check-runs/401/annotations'))
        return [{ message: 'CI gate: every Linux job passed, only a train merges.' }]
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      throw Error('unexpected ' + path)
    },
    testRepo,
    makePullsQuery(),
    { policy: { repo: testRepo, deferredCheckPolicy: { ...policy, fullCiTriggerLabel: 'ci: full' } } },
  )
  assert.equal(fullRestPulled.rows[0].train?.fast, 'passed')
  assert.equal(fullRestPulled.rows[0].train?.scope, 'full')
  assert.equal(fullRestPulled.rows[0].train?.policyGateCount, 2)
  assert.deepEqual(
    fullRestPulled.rows[0].train?.policyGateRuns?.map((r) => r.checkRunId).sort((a, b) => (a ?? 0) - (b ?? 0)),
    [400, 401],
  )
  assert.deepEqual(fullRestPulled.rows[0].failedChecks, ['CI gate'])

  // If REST reveals a real non-gate failure alongside the policy gates, openPulls fails closed to unknown!
  const restRealFailPulled = await openPulls(
    async (path: string) => {
      if (path.includes('/check-runs?'))
        return {
          total_count: 4,
          check_runs: [
            { id: 200, name: 'conventional', conclusion: 'success', html_url: '' },
            { id: 300, name: 'unit-tests', conclusion: 'failure', html_url: '' },
            { id: 400, name: 'CI gate', conclusion: 'failure', app: { slug: 'github-actions' }, html_url: '' },
            { id: 401, name: 'CI gate', conclusion: 'failure', app: { slug: 'github-actions' }, html_url: '' },
          ],
        }
      if (path.includes('/check-runs/401/annotations'))
        return [{ message: 'CI gate: every Linux job passed, only a train merges.' }]
      if (path.includes('/status?')) return { total_count: 0, statuses: [] }
      throw Error('unexpected ' + path)
    },
    testRepo,
    makePullsQuery(),
    { policy: { repo: testRepo, deferredCheckPolicy: { ...policy, fullCiTriggerLabel: 'ci: full' } } },
  )
  assert.equal(restRealFailPulled.rows[0].train?.fast, 'unknown')
  assert.equal(restRealFailPulled.rows[0].train?.scope, 'unknown')
})

test('readTrainAuthority verifies independent approval and repair-audit timelines fail-closed and diagnoseTrainExecutor reports missing writer', async () => {
  const { diagnoseTrainExecutor, planTrains, readTrainAuthority } = await import('../train.ts')
  const failingMain = 'a'.repeat(40)
  const prHead = 'b'.repeat(40)
  const olderHead = 'c'.repeat(40)

  const makeRepairPull = (number: number, labels: string[]): PullSummary => ({
    number,
    title: 'Fix failing main check',
    url: `https://example.com/pr/${number}`,
    author: 'builder-bot',
    draft: false,
    head: prHead,
    base: failingMain,
    target: 'main',
    source: `fix/repair-${number}`,
    labels,
    files: ['src/app.tsx'],
    issues: [1668],
    ci: 'FAILURE',
    failedChecks: ['CI gate'],
    review: 'APPROVED',
    mergeable: 'MERGEABLE',
    train: {
      fast: 'passed',
      deferred: true,
      scope: 'full',
      policyGateCount: 2,
      policyGateRuns: [],
      previousFailure: null,
    },
  })

  // 1. Authorized independent approver + authorized independent repair auditor AFTER latest commit succeeds.
  const validPr = makeRepairPull(1673, ['bakery:repair', 'queue: repair', 'queue: approved'])
  const validAuth = await readTrainAuthority(
    async (path: string) => {
      if (path.includes('/issues/1673/timeline')) {
        return [
          { event: 'committed', sha: prHead, created_at: '2026-12-30T10:00:00Z' },
          {
            event: 'labeled',
            label: { name: 'queue: repair' },
            actor: { login: 'auditor-1' },
            created_at: '2026-12-30T10:05:00Z',
          },
          {
            event: 'labeled',
            label: { name: 'queue: approved' },
            actor: { login: 'maintainer-1' },
            created_at: '2026-12-30T10:06:00Z',
          },
        ]
      }
      throw Error('unexpected ' + path)
    },
    'repos/acme/widget',
    [validPr],
    { trainAuthorizedActors: ['maintainer-1'], repairAuditors: ['auditor-1'] },
  )
  const plannedValid = planTrains(
    [validPr],
    { branch: 'main', sha: failingMain, state: 'failed' },
    validAuth.approvals,
    [],
    { repairAudits: validAuth.repairAudits },
  )
  assert.deepEqual(plannedValid.trains.map((t) => t.map((r) => r.number)), [[1673]])
  assert.equal(plannedValid.verifiedApprovals.length, 1)
  assert.equal(plannedValid.verifiedRepairAudits.length, 1)
  assert.equal(plannedValid.repairAuditHandoffs?.[0].hasVerifiedRepairAudit, true)

  // 2. Self-audit (PR author applied queue: repair) is rejected fail-closed even with independent queue: approved.
  const selfAuditAuth = await readTrainAuthority(
    async (path: string) => {
      if (path.includes('/issues/1673/timeline')) {
        return [
          { event: 'committed', sha: prHead, created_at: '2026-12-30T10:00:00Z' },
          {
            event: 'labeled',
            label: { name: 'queue: repair' },
            actor: { login: 'builder-bot' },
            created_at: '2026-12-30T10:05:00Z',
          },
          {
            event: 'labeled',
            label: { name: 'queue: approved' },
            actor: { login: 'maintainer-1' },
            created_at: '2026-12-30T10:06:00Z',
          },
        ]
      }
      throw Error('unexpected ' + path)
    },
    'repos/acme/widget',
    [validPr],
    { trainAuthorizedActors: ['maintainer-1', 'builder-bot'], repairAuditors: ['builder-bot'] },
  )
  const plannedSelfAudit = planTrains(
    [validPr],
    { branch: 'main', sha: failingMain, state: 'failed' },
    selfAuditAuth.approvals,
    [],
    { repairAudits: selfAuditAuth.repairAudits },
  )
  assert.deepEqual(plannedSelfAudit.trains, [])
  assert.deepEqual(plannedSelfAudit.out, [{ number: 1673, reason: 'repair_audit_required' }])
  assert.equal(plannedSelfAudit.repairAuditHandoffs?.[0].hasVerifiedRepairAudit, false)

  // 3. Commit / force-push AFTER labeling invalidates BOTH approval and repair audit fail-closed.
  const postPushAuth = await readTrainAuthority(
    async (path: string) => {
      if (path.includes('/issues/1673/timeline')) {
        return [
          { event: 'committed', sha: olderHead, created_at: '2026-12-30T10:00:00Z' },
          {
            event: 'labeled',
            label: { name: 'queue: repair' },
            actor: { login: 'auditor-1' },
            created_at: '2026-12-30T10:05:00Z',
          },
          {
            event: 'labeled',
            label: { name: 'queue: approved' },
            actor: { login: 'maintainer-1' },
            created_at: '2026-12-30T10:06:00Z',
          },
          { event: 'head_ref_force_pushed', after_commit: { sha: prHead }, created_at: '2026-12-30T10:07:00Z' },
        ]
      }
      throw Error('unexpected ' + path)
    },
    'repos/acme/widget',
    [validPr],
    { trainAuthorizedActors: ['maintainer-1'], repairAuditors: ['auditor-1'] },
  )
  const plannedPostPush = planTrains(
    [validPr],
    { branch: 'main', sha: failingMain, state: 'failed' },
    postPushAuth.approvals,
    [],
    { repairAudits: postPushAuth.repairAudits },
  )
  assert.deepEqual(plannedPostPush.trains, [])
  assert.deepEqual(plannedPostPush.out, [{ number: 1673, reason: 'independent_approval_required' }])

  // 4. Unverifiable collaborator permission (e.g. 403 on read-only App token without explicit allowlist) fails closed
  //    and surfaces actionable guidance in diagnoseTrainExecutor.
  const unverifiableAuth = await readTrainAuthority(
    async (path: string) => {
      if (path.includes('/issues/1673/timeline')) {
        return [
          { event: 'committed', sha: prHead, created_at: '2026-12-30T10:00:00Z' },
          {
            event: 'labeled',
            label: { name: 'queue: approved' },
            actor: { login: 'maintainer-1' },
            created_at: '2026-12-30T10:06:00Z',
          },
        ]
      }
      if (path.includes('/collaborators/maintainer-1/permission')) throw Error('403 Forbidden')
      throw Error('unexpected ' + path)
    },
    'repos/acme/widget',
    [makeRepairPull(1673, ['queue: approved'])],
    {},
  )
  assert.deepEqual(unverifiableAuth.unverifiableActors, ['maintainer-1'])

  const liveWriterHeartbeat = {
    observable: true,
    liveness: 'live' as const,
    ageMs: 2500,
    staleAfterMs: 120_000,
    heartbeat: {
      repo: 'acme/widget',
      state: 'running' as const,
      lastSeenAt: Date.now() - 2500,
      buildId: 'a0511e32b037',
      version: '0.1.4',
      protocolVersion: 3,
      watch: true,
      directLanding: true,
      trainPolicy: true,
      trainExecution: true,
      installationTrainEnabled: true,
      trainCapable: true,
      lastOutcome: 'idle',
    },
  }

  const diagOff = diagnoseTrainExecutor({
    policy: {
      trainPolicy: true,
      trainBranchPattern: '^train/[0-9]+$',
      deferredCheckPolicy: testDeferredPolicy,
    },
    writerConfiguredHere: false,
    writerHeartbeat: {
      ...liveWriterHeartbeat,
      heartbeat: {
        ...liveWriterHeartbeat.heartbeat,
        trainExecution: false,
        installationTrainEnabled: false,
        trainCapable: false,
      },
    },
    installationTrainEnabled: false,
    unverifiableActors: unverifiableAuth.unverifiableActors,
  })
  assert.equal(diagOff.configured, false)
  assert.equal(diagOff.active, false)
  assert.equal(diagOff.mode, 'single_writer_disabled')
  // Separate stdio process without local writer config still observes the live integrate --watch heartbeat!
  assert.equal(diagOff.writerConfiguredHere, false)
  assert.equal(diagOff.writerLiveness, 'live')
  assert.equal(diagOff.writerConnected, true)
  assert.equal(diagOff.writerHeartbeat?.buildId, 'a0511e32b037')
  assert.equal(diagOff.writerHeartbeat?.trainCapable, false)
  assert.ok(!diagOff.missingPrerequisites.includes('single_writer_liveness_unknown'))
  assert.ok(!diagOff.missingPrerequisites.includes('single_writer_stopped'))
  assert.ok(diagOff.missingPrerequisites.includes('trainExecution_not_opted_in'))
  assert.ok(
    diagOff.missingPrerequisites.includes(
      'installation_trainExecution_not_opted_in_requires_contents_and_pull_requests_write',
    ),
  )
  assert.ok(diagOff.missingPrerequisites.includes('trainAuthorizedActors_not_configured'))
  assert.ok(
    diagOff.missingPrerequisites.includes(
      'actor_authorization_unverifiable_configure_trainAuthorizedActors_and_repairAuditors',
    ),
  )

  // Config-only false positive guard: local writerConfiguredHere=true with stopped/stale/unknown heartbeat MUST NOT report connected or active.
  for (const [liveness, expectedConnected, expectedMissing] of [
    ['stopped', false, 'single_writer_stopped'],
    ['stale', false, 'single_writer_heartbeat_stale'],
    ['unknown', 'unknown', 'single_writer_liveness_unknown'],
  ] as const) {
    const diagDead = diagnoseTrainExecutor({
      policy: {
        trainPolicy: true,
        trainExecution: true,
        trainBranchPattern: '^train/[0-9]+$',
        deferredCheckPolicy: testDeferredPolicy,
        trainAuthorizedActors: ['maintainer-1'],
        repairAuditors: ['auditor-1'],
        trainMergeMethod: 'squash',
      },
      writerConfiguredHere: true,
      writerHeartbeat:
        liveness === 'unknown'
          ? { observable: false, liveness: 'unknown', staleAfterMs: 120_000 }
          : {
              observable: true,
              liveness,
              ageMs: liveness === 'stale' ? 180_000 : 1000,
              staleAfterMs: 120_000,
              heartbeat: {
                ...liveWriterHeartbeat.heartbeat,
                state: liveness === 'stopped' ? 'stopped' : 'running',
              },
            },
      installationTrainEnabled: true,
      allowedMergeMethods: ['squash'],
    })
    assert.equal(diagDead.writerConfiguredHere, true)
    assert.equal(diagDead.writerLiveness, liveness)
    assert.equal(diagDead.writerConnected, expectedConnected)
    assert.equal(diagDead.active, false)
    assert.ok(diagDead.missingPrerequisites.includes(expectedMissing))
  }

  // Live writer running with trainExecution=false while policy has trainExecution=true fails closed.
  const diagWriterNotTrainEnabled = diagnoseTrainExecutor({
    policy: {
      trainPolicy: true,
      trainExecution: true,
      trainBranchPattern: '^train/[0-9]+$',
      deferredCheckPolicy: testDeferredPolicy,
      trainAuthorizedActors: ['maintainer-1'],
      repairAuditors: ['auditor-1'],
      trainMergeMethod: 'squash',
    },
    writerConfiguredHere: false,
    writerHeartbeat: {
      ...liveWriterHeartbeat,
      heartbeat: {
        ...liveWriterHeartbeat.heartbeat,
        trainExecution: false,
        installationTrainEnabled: true,
        trainCapable: false,
      },
    },
    allowedMergeMethods: ['squash'],
  })
  assert.equal(diagWriterNotTrainEnabled.writerConnected, true)
  assert.equal(diagWriterNotTrainEnabled.active, false)
  assert.ok(diagWriterNotTrainEnabled.missingPrerequisites.includes('live_writer_trainExecution_not_enabled'))

  // Disallowed merge method (e.g. default 'merge' on squash-only repo) is diagnosed explicitly.
  const diagWrongMerge = diagnoseTrainExecutor({
    policy: {
      trainPolicy: true,
      trainExecution: true,
      trainBranchPattern: '^train/[0-9]+$',
      deferredCheckPolicy: testDeferredPolicy,
      trainAuthorizedActors: ['maintainer-1'],
      repairAuditors: ['auditor-1'],
    },
    writerConfiguredHere: true,
    writerHeartbeat: liveWriterHeartbeat,
    installationTrainEnabled: true,
    allowedMergeMethods: ['squash'],
  })
  assert.equal(diagWrongMerge.active, false)
  assert.equal(diagWrongMerge.configuredMergeMethod, 'merge')
  assert.deepEqual(diagWrongMerge.allowedMergeMethods, ['squash'])
  assert.ok(
    diagWrongMerge.missingPrerequisites.some((m) => m.startsWith('configured_merge_method_not_allowed_by_repo:merge')),
  )

  // Separate stdio process (writerConfiguredHere=false, no local installation env) observing a live train-capable writer sees active=true (preview still canExecuteNow=false).
  const diagOn = diagnoseTrainExecutor({
    policy: {
      trainPolicy: true,
      trainExecution: true,
      trainBranchPattern: '^train/[0-9]+$',
      deferredCheckPolicy: testDeferredPolicy,
      trainAuthorizedActors: ['maintainer-1'],
      repairAuditors: ['auditor-1'],
      trainMergeMethod: 'squash',
    },
    writerConfiguredHere: false,
    writerHeartbeat: liveWriterHeartbeat,
    installationTrainEnabled: false,
    allowedMergeMethods: ['squash'],
    repairPullAuthors: [{ number: 1673, author: 'builder-1' }],
  })
  assert.equal(diagOn.configured, true)
  assert.equal(diagOn.active, true)
  assert.equal(diagOn.mode, 'single_writer_enabled')
  assert.equal(diagOn.writerConfiguredHere, false)
  assert.equal(diagOn.writerLiveness, 'live')
  assert.equal(diagOn.writerConnected, true)
  assert.equal(diagOn.hasEligibleNonAuthorApprover, true)
  assert.equal(diagOn.hasEligibleNonAuthorRepairAuditor, true)
  assert.equal(diagOn.configuredMergeMethod, 'squash')
  assert.equal(diagOn.canExecuteNow, false)
  assert.deepEqual(diagOn.missingPrerequisites, [])

  // Sole configured actor is the repair PR author -> no eligible non-author approver/auditor (self-approval never allowed).
  const diagSelfOnly = diagnoseTrainExecutor({
    policy: {
      trainPolicy: true,
      trainExecution: true,
      trainBranchPattern: '^train/[0-9]+$',
      deferredCheckPolicy: testDeferredPolicy,
      trainAuthorizedActors: ['builder-1'],
      repairAuditors: ['builder-1'],
      trainMergeMethod: 'squash',
    },
    writerConfiguredHere: false,
    writerHeartbeat: liveWriterHeartbeat,
    allowedMergeMethods: ['squash'],
    repairPullAuthors: [{ number: 1673, author: 'builder-1' }],
  })
  assert.equal(diagSelfOnly.hasEligibleNonAuthorApprover, false)
  assert.equal(diagSelfOnly.hasEligibleNonAuthorRepairAuditor, false)
  assert.ok(diagSelfOnly.missingPrerequisites.includes('no_eligible_non_author_approver_for_repair_pr'))
  assert.ok(diagSelfOnly.missingPrerequisites.includes('no_eligible_non_author_repair_auditor_for_repair_pr'))

  // 5. Fail-closed exact-head edge cases:
  // (a) Missing committed event (null lastCommittedSha) must NOT approve fail-open.
  const noCommitAuth = await readTrainAuthority(
    async () => [
      {
        event: 'labeled',
        label: { name: 'queue: approved' },
        actor: { login: 'maintainer-1' },
        created_at: '2026-12-30T10:06:00Z',
      },
    ],
    'repos/acme/widget',
    [validPr],
    { trainAuthorizedActors: ['maintainer-1'], repairAuditors: ['auditor-1'] },
  )
  assert.deepEqual(
    planTrains([validPr], { branch: 'main', sha: failingMain, state: 'failed' }, noCommitAuth.approvals, [], {
      repairAudits: noCommitAuth.repairAudits,
    }).trains,
    [],
  )

  // (b) Delayed push with backdated committer.date (headPushedAt AFTER labeled.created_at) must NOT inherit label!
  const delayedPushPr: PullSummary = {
    ...validPr,
    headAt: '2026-12-30T10:04:00Z',
    headPushedAt: '2026-12-30T10:07:00Z',
  }
  const delayedPushAuth = await readTrainAuthority(
    async () => [
      { event: 'committed', sha: prHead, created_at: '2026-12-30T10:04:00Z' },
      {
        event: 'labeled',
        label: { name: 'queue: repair' },
        actor: { login: 'auditor-1' },
        created_at: '2026-12-30T10:05:00Z',
      },
      {
        event: 'labeled',
        label: { name: 'queue: approved' },
        actor: { login: 'maintainer-1' },
        created_at: '2026-12-30T10:06:00Z',
      },
    ],
    'repos/acme/widget',
    [delayedPushPr],
    { trainAuthorizedActors: ['maintainer-1'], repairAuditors: ['auditor-1'] },
  )
  assert.deepEqual(
    planTrains([delayedPushPr], { branch: 'main', sha: failingMain, state: 'failed' }, delayedPushAuth.approvals, [], {
      repairAudits: delayedPushAuth.repairAudits,
    }).trains,
    [],
  )

  // (c) base_ref_changed after labeling invalidates authority, and malformed created_at fails closed into truncatedPulls.
  const retargetedAuth = await readTrainAuthority(
    async () => [
      { event: 'committed', sha: prHead, created_at: '2026-12-30T10:00:00Z' },
      {
        event: 'labeled',
        label: { name: 'queue: approved' },
        actor: { login: 'maintainer-1' },
        created_at: '2026-12-30T10:06:00Z',
      },
      { event: 'base_ref_changed', created_at: '2026-12-30T10:07:00Z' },
    ],
    'repos/acme/widget',
    [validPr],
    { trainAuthorizedActors: ['maintainer-1'], repairAuditors: ['auditor-1'] },
  )
  assert.equal(retargetedAuth.approvals[0]?.head, 'superseded_by_push')

  const badTsAuth = await readTrainAuthority(
    async () => [
      { event: 'committed', sha: prHead, created_at: '2026-12-30T10:00:00Z' },
      {
        event: 'labeled',
        label: { name: 'queue: approved' },
        actor: { login: 'maintainer-1' },
        created_at: '2026-12-30T10:06:00Z',
      },
      {
        event: 'unlabeled',
        label: { name: 'queue: approved' },
        actor: { login: 'maintainer-1' },
        created_at: 'not-a-timestamp',
      },
    ],
    'repos/acme/widget',
    [validPr],
    { trainAuthorizedActors: ['maintainer-1'], repairAuditors: ['auditor-1'] },
  )
  assert.deepEqual(badTsAuth.truncatedPulls, [1673])
  assert.deepEqual(badTsAuth.approvals, [])
})

test('gate separates superseded REST check runs, exposes both fast and full policy gates, and diagnoses existing full dispatch even alongside real test failures', async () => {
  const { assessRepairPullFullCi, dedupeSupersededRestCheckRuns, gate: checkGate } = await import('../delivery.ts')
  const baseSha = 'a'.repeat(40)
  const headSha = 'f'.repeat(40)

  // 1. Unit fail-closed checks on dedupeSupersededRestCheckRuns:
  //    - Cross-workflow same-job-name collision (android.yml 'test' fail vs web.yml 'test' pass) is NOT deduped!
  //    - Cross-event same-workflow collision (workflow_dispatch fail vs pull_request pass) is NOT deduped!
  //    - Missing workflowKey is NOT deduped (fail closed).
  //    - Same-suite matrix failure is NOT deduped against sibling success.
  //    - Skipped newer suite does NOT supersede earlier failure.
  //    - Configured policyCheckName ('CI gate') is NEVER deduped across fast + full suites.
  const failClosedPreserved = dedupeSupersededRestCheckRuns(
    [
      { kind: 'check_run', name: 'test', result: 'failure', url: '', id: 1, app: 'github-actions', checkSuiteId: 500, workflowKey: 'wf:10::pull_request' },
      { kind: 'check_run', name: 'test', result: 'success', url: '', id: 2, app: 'github-actions', checkSuiteId: 501, workflowKey: 'wf:20::pull_request' },
      { kind: 'check_run', name: 'e2e', result: 'failure', url: '', id: 3, app: 'github-actions', checkSuiteId: 502, workflowKey: 'wf:30::workflow_dispatch' },
      { kind: 'check_run', name: 'e2e', result: 'success', url: '', id: 4, app: 'github-actions', checkSuiteId: 503, workflowKey: 'wf:30::pull_request' },
      { kind: 'check_run', name: 'no-wf', result: 'failure', url: '', id: 5, app: 'github-actions', checkSuiteId: 504 },
      { kind: 'check_run', name: 'no-wf', result: 'success', url: '', id: 6, app: 'github-actions', checkSuiteId: 505 },
      { kind: 'check_run', name: 'lint', result: 'failure', url: '', id: 10, app: 'github-actions', checkSuiteId: 100, workflowKey: 'wf:1::pull_request' },
      { kind: 'check_run', name: 'lint', result: 'success', url: '', id: 11, app: 'github-actions', checkSuiteId: 100, workflowKey: 'wf:1::pull_request' },
      { kind: 'check_run', name: 'build', result: 'failure', url: '', id: 12, app: 'github-actions', checkSuiteId: 101, workflowKey: 'wf:2::pull_request' },
      { kind: 'check_run', name: 'build', result: 'skipped', url: '', id: 13, app: 'github-actions', checkSuiteId: 102, workflowKey: 'wf:2::pull_request' },
      { kind: 'check_run', name: 'CI gate', result: 'failure', url: '', id: 16, app: 'github-actions', checkSuiteId: 104, workflowKey: 'wf:3::pull_request' },
      { kind: 'check_run', name: 'CI gate', result: 'failure', url: '', id: 17, app: 'github-actions', checkSuiteId: 105, workflowKey: 'wf:3::workflow_dispatch' },
    ],
    'CI gate',
  )
  assert.equal(failClosedPreserved.supersededProblems.length, 0)
  assert.equal(failClosedPreserved.active.filter((c) => c.name === 'CI gate').length, 2)
  assert.ok(failClosedPreserved.active.some((c) => c.id === 1))
  assert.ok(failClosedPreserved.active.some((c) => c.id === 3))
  assert.ok(failClosedPreserved.active.some((c) => c.id === 5))
  assert.ok(failClosedPreserved.active.some((c) => c.id === 10))
  assert.ok(failClosedPreserved.active.some((c) => c.id === 12))

  // 2. End-to-end gate() regression matching real coexistence:
  //    - pre-title-edit conventional failure (163473330045, suite 500, workflow PR title pull_request_target)
  //      + post-edit success (163473574105, suite 501, same workflow PR title pull_request_target)
  //    - fast CI gate (163474958776) + full dispatch CI gate (163485198863)
  //    - BOTH normal pull_request run (52811261965) AND workflow_dispatch run (52812282150) named 'CI' in /actions/runs
  const repairPolicy: RepoPolicy = {
    ...testRepoPolicy,
    requiredPrChecks: ['Scaffold smoke', 'CI gate'],
    deferredCheckPolicy: {
      ...testDeferredPolicy,
      fullCiTriggerLabel: 'ci: full',
      fullCiWorkflowName: 'CI',
    },
  }
  const makeRestChecks = (extraRealFailure: boolean) => [
    {
      id: 163473330045,
      name: 'conventional',
      conclusion: 'failure',
      html_url: 'https://ci/actions/runs/52811261788/job/163473330045',
      app: { slug: 'github-actions' },
      check_suite: { id: 500 },
    },
    {
      id: 163473574105,
      name: 'conventional',
      conclusion: 'success',
      html_url: 'https://ci/actions/runs/52811331447/job/163473574105',
      app: { slug: 'github-actions' },
      check_suite: { id: 501 },
    },
    {
      id: 2001,
      name: 'Scaffold smoke',
      conclusion: 'success',
      html_url: 'https://ci/scaffold',
      app: { slug: 'github-actions' },
      check_suite: { id: 502 },
    },
    {
      id: 163474958776,
      name: 'CI gate',
      conclusion: 'failure',
      html_url: 'https://ci/fast-gate',
      app: { slug: 'github-actions' },
      check_suite: { id: 502 },
    },
    {
      id: 163485198863,
      name: 'CI gate',
      conclusion: 'failure',
      html_url: 'https://ci/full-gate',
      app: { slug: 'github-actions' },
      check_suite: { id: 503 },
    },
    ...(extraRealFailure
      ? [
          {
            id: 2099,
            name: 'unit-tests',
            conclusion: 'failure',
            html_url: 'https://ci/real-unit-fail',
            app: { slug: 'github-actions' },
            check_suite: { id: 503 },
          },
        ]
      : []),
  ]
  const runGateCase = (extraRealFailure: boolean, includeFullDispatch = true) =>
    checkGate(
      async (path: string) => {
        if (path === 'repos/' + testRepo) return { default_branch: 'main' }
        if (path.endsWith('/branches/main')) return { commit: { sha: baseSha } }
        if (path === `repos/${testRepo}/pulls/1673`) {
          return {
            number: 1673,
            title: 'fix: repair starter',
            draft: false,
            user: { login: 'builder' },
            html_url: 'https://example.com/pr/1673',
            merged: false,
            state: 'open',
            head: { sha: headSha, ref: 'fix/1673', repo: { full_name: testRepo } },
            base: { ref: 'main', sha: baseSha },
            merge_commit_sha: '',
            labels: includeFullDispatch ? [{ name: 'bakery:repair' }, { name: 'ci: full' }] : [{ name: 'bakery:repair' }],
            mergeable: true,
          }
        }
        if (path.includes('/reviews?')) return []
        if (path.includes(`/commits/${baseSha}/check-runs`)) {
          return {
            total_count: 1,
            check_runs: [{ id: 1, name: 'Scaffold smoke', conclusion: 'failure', html_url: '' }],
          }
        }
        if (path.includes(`/commits/${headSha}/check-runs`)) {
          const list = makeRestChecks(extraRealFailure).filter(
            (c) => includeFullDispatch || c.id !== 163485198863,
          )
          return { total_count: list.length, check_runs: list }
        }
        if (path.includes('/check-runs/163485198863/annotations')) {
          return [{ message: 'CI gate: every Linux job passed, only a train merges.' }]
        }
        if (path.includes('/status?')) return { total_count: 0, statuses: [] }
        if (path.includes('/actions/runs?head_sha=' + headSha)) {
          const wfRuns = [
            { id: 52811261788, check_suite_id: 500, workflow_id: 901, name: 'PR title', event: 'pull_request_target', status: 'completed', conclusion: 'failure', head_sha: headSha },
            { id: 52811331447, check_suite_id: 501, workflow_id: 901, name: 'PR title', event: 'pull_request_target', status: 'completed', conclusion: 'success', head_sha: headSha },
            { id: 52811261965, check_suite_id: 502, workflow_id: 902, name: 'CI', event: 'pull_request', status: 'completed', conclusion: 'failure', head_sha: headSha },
            ...(includeFullDispatch
              ? [{ id: 52812282150, check_suite_id: 503, workflow_id: 902, name: 'CI', event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', head_sha: headSha }]
              : []),
          ]
          return { total_count: wfRuns.length, workflow_runs: wfRuns }
        }
        if (path.includes('/actions/runs?')) return { total_count: 0, workflow_runs: [] }
        throw Error('unexpected ' + path)
      },
      testRepo,
      1673,
      async () => ({
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: headSha,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasPreviousPage: false },
                      nodes: [
                        {
                          databaseId: 163473330045,
                          name: 'conventional',
                          conclusion: 'FAILURE',
                          checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 52811261788, workflow: { name: 'PR title' } } },
                          annotations: { nodes: [] },
                        },
                        {
                          databaseId: 163473574105,
                          name: 'conventional',
                          conclusion: 'SUCCESS',
                          checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 52811331447, workflow: { name: 'PR title' } } },
                          annotations: { nodes: [] },
                        },
                        {
                          databaseId: 2001,
                          name: 'Scaffold smoke',
                          conclusion: 'SUCCESS',
                          checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 52811261965, workflow: { name: 'Scaffold' } } },
                          annotations: { nodes: [] },
                        },
                        {
                          databaseId: 163474958776,
                          name: 'CI gate',
                          conclusion: 'FAILURE',
                          checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 52811261965, workflow: { name: 'CI' } } },
                          annotations: {
                            nodes: [
                              {
                                message:
                                  'CI gate: fast checks only, the train runs the rest. The fast checks passed. Did not run: catalog-bundles, android, web-and-docs, unit-tests.',
                              },
                            ],
                          },
                        },
                        ...(extraRealFailure
                          ? [
                              {
                                databaseId: 2099,
                                name: 'unit-tests',
                                conclusion: 'FAILURE',
                                checkSuite: { app: { slug: 'github-actions' }, workflowRun: { databaseId: 52812282150, workflow: { name: 'CI' } } },
                                annotations: { nodes: [] },
                              },
                            ]
                          : []),
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      }),
      { policy: repairPolicy },
    )

  // Case A: Pre-title-edit conventional failure is separated into supersededProblems; both fast + full policy gates
  //         are exposed; repairFullCi reports full_ci_completed + verifiedRuns:true + existingFullDispatchDetected:true
  //         and existingFullDispatchRunIds contains ONLY workflow_dispatch 52812282150 (NOT fast pull_request 52811261965)!
  const cleanGate = await runGateCase(false, true)
  assert.equal(cleanGate.checksClassification, 'checks_passed_awaiting_integration_policy')
  assert.equal(cleanGate.head.supersededProblems?.length, 1)
  assert.equal(cleanGate.head.supersededProblems?.[0].id, 163473330045)
  assert.equal(cleanGate.head.supersededProblems?.[0].supersededById, 163473574105)
  assert.deepEqual(
    cleanGate.head.problems.map((p) => p.id).sort((a, b) => a - b),
    [163474958776, 163485198863],
  )
  assert.equal(cleanGate.train?.fast, 'passed')
  assert.equal(cleanGate.train?.scope, 'full')
  assert.equal(cleanGate.train?.policyGateCount, 2)
  assert.deepEqual(
    cleanGate.train?.policyGateRuns.map((r) => ({ id: r.checkRunId, kind: r.kind })).sort((a, b) => (a.id ?? 0) - (b.id ?? 0)),
    [
      { id: 163474958776, kind: 'fast' },
      { id: 163485198863, kind: 'full' },
    ],
  )
  assert.equal(cleanGate.repairFullCi?.status, 'full_ci_completed')
  assert.equal(cleanGate.repairFullCi?.verifiedRuns, true)
  assert.equal(cleanGate.repairFullCi?.existingFullDispatchDetected, true)
  assert.deepEqual(cleanGate.repairFullCi?.existingFullDispatchRunIds, [52812282150])
  assert.equal(cleanGate.canMerge, false)

  // Case B: When a REAL non-superseded failure ('unit-tests') coexists with workflow_dispatch 52812282150:
  //         actual_test_failure is preserved (NEVER ignored!) AND verifiedRuns:true + existingFullDispatchDetected:true
  //         reports ONLY workflow_dispatch 52812282150!
  const realFailGate = await runGateCase(true, true)
  assert.equal(realFailGate.checksClassification, 'failed')
  assert.equal(realFailGate.head.supersededProblems?.[0].id, 163473330045)
  assert.ok(realFailGate.head.problems.some((p) => p.name === 'unit-tests' && p.id === 2099))
  assert.equal(realFailGate.repairFullCi?.status, 'actual_test_failure')
  assert.equal(realFailGate.repairFullCi?.verifiedRuns, true)
  assert.equal(realFailGate.repairFullCi?.existingFullDispatchDetected, true)
  assert.deepEqual(realFailGate.repairFullCi?.existingFullDispatchRunIds, [52812282150])
  assert.equal(realFailGate.canMerge, false)

  // Case C: Real fast failure with ONLY a normal pull_request 'CI' run (no workflow_dispatch, no ci: full label)
  //         must NOT falsely flag existingFullDispatchDetected!
  const fastOnlyRealFailGate = await runGateCase(true, false)
  assert.equal(fastOnlyRealFailGate.repairFullCi?.status, 'actual_test_failure')
  assert.equal(fastOnlyRealFailGate.repairFullCi?.verifiedRuns, true)
  assert.equal(fastOnlyRealFailGate.repairFullCi?.existingFullDispatchDetected, false)
  assert.equal(fastOnlyRealFailGate.repairFullCi?.existingFullDispatchRunIds, undefined)

  // Case D: checks_unverified with an existing workflow_dispatch run consistently reports existingFullDispatchDetected:true.
  const unverifiedWithDispatch = assessRepairPullFullCi({
    repo: testRepo,
    number: 1673,
    headSha,
    sameRepo: true,
    draft: false,
    labels: ['bakery:repair'],
    checksClassification: 'unknown',
    deferredPolicy: repairPolicy.deferredCheckPolicy,
    workflowRuns: [{ id: 52812282150, name: 'CI', event: 'workflow_dispatch', status: 'in_progress', conclusion: null }],
  })
  assert.equal(unverifiedWithDispatch.status, 'checks_unverified')
  assert.equal(unverifiedWithDispatch.verifiedRuns, true)
  assert.equal(unverifiedWithDispatch.existingFullDispatchDetected, true)
  assert.deepEqual(unverifiedWithDispatch.existingFullDispatchRunIds, [52812282150])
})

test('passing configured policy gate yields train.fast=passed & checksClassification=passed while failing closed on foreign/missing/skipped gates', async () => {
  const { assessRepairPullFullCi, gate: checkGate } = await import('../delivery.ts')
  const { repoPolicySchema } = await import('../repoPolicy.ts')
  const testRepo = 'acme/widget'
  const headSha = 'd710ab4a9b506825148ee4f34d2a2331b1b69ba8'
  const baseSha = '2eb08e888c092bf171a5f8dda2205b5c3aa0b6c3'
  const policyWithFull = repoPolicySchema.parse({
    branch: 'main',
    trainPolicy: true,
    deferredCheckPolicy: {
      checkName: 'CI gate',
      appSlug: 'github-actions',
      fastPattern: 'deferred to merge train',
      fullPattern: 'full CI passed; deferred to merge train',
      trainBranchPrefix: 'train/',
      trainStatusContext: 'merge-keeper/train',
    },
  })
  const policyWithoutFull = repoPolicySchema.parse({
    branch: 'main',
    trainPolicy: true,
    deferredCheckPolicy: {
      checkName: 'CI gate',
      appSlug: 'github-actions',
      fastPattern: 'deferred to merge train',
      trainBranchPrefix: 'train/',
    },
  })

  const makeCheck = (name: string, conclusion: string | null = 'SUCCESS', appSlug = 'github-actions') => ({
    name,
    conclusion,
    checkSuite: { app: { slug: appSlug }, workflowRun: { databaseId: 9001, workflow: { name: 'CI' } } },
  })
  const passingJobs = Array.from({ length: 21 }, (_, i) => makeCheck(`check-${i + 1}`, 'SUCCESS'))
  const passingGateCtx = makeCheck('CI gate', 'SUCCESS', 'github-actions')

  // 1. All 22/22 checks including CI gate pass directly from configured app -> fast='passed', deferred=false.
  const sigWithFull = trainSignal(
    [...passingJobs, passingGateCtx],
    true,
    'changeset-release/main',
    policyWithFull.deferredCheckPolicy!,
  )
  assert.equal(sigWithFull.fast, 'passed')
  assert.equal(sigWithFull.deferred, false)
  assert.equal(sigWithFull.scope, 'fast', 'when fullPattern is configured, passing gate alone stays scope=fast for repair safety')
  assert.equal(sigWithFull.policyGateCount, 0)

  const sigWithoutFull = trainSignal(
    [...passingJobs, passingGateCtx],
    true,
    'changeset-release/main',
    policyWithoutFull.deferredCheckPolicy!,
  )
  assert.equal(sigWithoutFull.fast, 'passed')
  assert.equal(sigWithoutFull.deferred, false)
  assert.equal(sigWithoutFull.scope, 'full')

  // 2. Negative controls in trainSignal: missing gate, foreign app, skipped/neutral gate, non-gate failure.
  assert.equal(
    trainSignal(passingJobs, true, 'changeset-release/main', policyWithFull.deferredCheckPolicy!).fast,
    'unknown',
    'missing CI gate must fail closed to unknown',
  )
  assert.equal(
    trainSignal(
      [...passingJobs, makeCheck('CI gate', 'SUCCESS', 'evil-foreign-app')],
      true,
      'changeset-release/main',
      policyWithFull.deferredCheckPolicy!,
    ).fast,
    'unknown',
    'foreign-app CI gate must fail closed to unknown',
  )
  assert.equal(
    trainSignal(
      [...passingJobs, makeCheck('CI gate', 'SKIPPED', 'github-actions')],
      true,
      'changeset-release/main',
      policyWithFull.deferredCheckPolicy!,
    ).fast,
    'unknown',
    'skipped CI gate must fail closed to unknown',
  )
  assert.equal(
    trainSignal(
      [...passingJobs, makeCheck('unit-tests', 'FAILURE'), passingGateCtx],
      true,
      'changeset-release/main',
      policyWithFull.deferredCheckPolicy!,
    ).fast,
    'failed',
    'non-gate failure must never be masked by passing CI gate',
  )

  // 3. Repair PR fail-closed & orderPulls/gate() parity: assessRepairPullFullCi must NOT claim full_ci_completed
  //    on scope=fast passedGate when fullPattern is configured, AND must report consistent actionable full-CI status
  //    (with intentionalPolicyGateOnly=false) across both overview/orderPulls and bakery_gate!
  const policyWithFullTrigger = repoPolicySchema.parse({
    ...policyWithFull,
    deferredCheckPolicy: {
      ...policyWithFull.deferredCheckPolicy!,
      fullCiTriggerLabel: 'ci: full',
      fullCiWorkflowName: 'CI',
    },
  })
  const repairFastGate = assessRepairPullFullCi({
    repo: testRepo,
    number: 1705,
    headSha,
    sameRepo: true,
    draft: false,
    labels: ['bakery:repair'],
    checksClassification: 'passed',
    train: sigWithFull,
    deferredPolicy: policyWithFullTrigger.deferredCheckPolicy,
    workflowRuns: [],
  })
  assert.equal(repairFastGate.status, 'ready_to_request_full_ci')
  assert.equal(repairFastGate.fastChecksPassed, true)
  assert.equal(repairFastGate.intentionalPolicyGateOnly, false)
  assert.doesNotMatch(repairFastGate.guidance, /only the intentional fast policy gate failed/)

  const repairFastOverview = assessRepairPullFullCi({
    repo: testRepo,
    number: 1705,
    headSha,
    sameRepo: true,
    draft: false,
    labels: ['bakery:repair'],
    checksClassification: 'passed',
    train: sigWithFull,
    deferredPolicy: policyWithFullTrigger.deferredCheckPolicy,
  })
  assert.equal(repairFastOverview.status, 'verify_gate_before_full_ci')
  assert.equal(repairFastOverview.fastChecksPassed, true)
  assert.equal(repairFastOverview.intentionalPolicyGateOnly, false)
  assert.doesNotMatch(repairFastOverview.guidance, /only the intentional fast policy gate failed/)

  // 4. End-to-end gate() reconciliation: GraphQL + REST 22/22 passing checks -> checksClassification='passed' AND train.fast='passed'.
  const runGate = async (restGateApp: string) => {
    const get = async (path: string): Promise<any> => {
      if (path === `repos/${testRepo}`) return { default_branch: 'main' }
      if (path === `repos/${testRepo}/branches/main`) return { commit: { sha: baseSha } }
      if (path === `repos/${testRepo}/pulls/1649`) {
        return {
          number: 1649,
          title: 'chore: release packages',
          draft: false,
          user: { login: 'github-actions[bot]' },
          html_url: `https://github.com/${testRepo}/pull/1649`,
          merged: false,
          state: 'open',
          head: { sha: headSha, ref: 'changeset-release/main', repo: { full_name: testRepo } },
          base: { ref: 'main', sha: baseSha },
          merge_commit_sha: null,
          labels: [],
          mergeable: true,
          mergeable_state: 'clean',
          changed_files: 70,
        }
      }
      if (path === `repos/${testRepo}/pulls/1649/reviews?per_page=100`) return []
      if (path === `repos/${testRepo}/commits/${baseSha}/check-runs?filter=latest&per_page=100`) {
        return {
          total_count: 1,
          check_runs: [{ id: 1, name: 'CI', conclusion: 'success', html_url: '', app: { slug: 'github-actions' } }],
        }
      }
      if (path === `repos/${testRepo}/commits/${baseSha}/status?per_page=100`) return { total_count: 0, statuses: [] }
      if (path === `repos/${testRepo}/commits/${headSha}/check-runs?filter=latest&per_page=100`) {
        return {
          total_count: 22,
          check_runs: [
            ...Array.from({ length: 21 }, (_, i) => ({
              id: 100 + i,
              name: `check-${i + 1}`,
              conclusion: 'success',
              html_url: '',
              app: { slug: 'github-actions' },
            })),
            {
              id: 200,
              name: 'CI gate',
              conclusion: 'success',
              html_url: '',
              app: { slug: restGateApp },
            },
          ],
        }
      }
      if (path === `repos/${testRepo}/commits/${headSha}/status?per_page=100`) return { total_count: 0, statuses: [] }
      throw Error(`unexpected REST path: ${path}`)
    }
    const query = async () => ({
      pullRequest: {
        commits: {
          nodes: [
            {
              commit: {
                oid: headSha,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasPreviousPage: false },
                    nodes: [...passingJobs, passingGateCtx],
                  },
                },
              },
            },
          ],
        },
      },
    })
    return checkGate(get, testRepo, 1649, query, { policy: policyWithFull })
  }

  const goodGate = await runGate('github-actions')
  assert.equal(goodGate.checksClassification, 'passed')
  assert.equal(goodGate.train?.fast, 'passed')
  assert.equal(goodGate.train?.deferred, false)
  assert.equal(goodGate.train?.scope, 'fast')

  // REST foreign app on CI gate must fail closed even if GraphQL reported github-actions.
  const spoofedRestGate = await runGate('spoofed-app')
  assert.equal(spoofedRestGate.train?.fast, 'unknown')
  assert.equal(spoofedRestGate.train?.scope, 'unknown')
})

test('default-branch mainChecks, verifyDirect confirmCI, and verifiedDelivery supersede workflow_dispatch failures only when the same workflow push run succeeded on (branch, sha)', async () => {
  const { checks, mainChecks } = await import('../delivery.ts')
  const { verifiedDelivery } = await import('../lifecycle.ts')
  const { acceptDirect, verifyDirect } = await import('../direct.ts')
  const { DatabaseSync } = await import('node:sqlite')
  const { candidates } = await import('../candidates.ts')

  const testRepo = 'acme/widget'
  const root = `repos/${testRepo}`
  const baseSha = '1000000000000000000000000000000000000000'
  const sha = '2000000000000000000000000000000000000001'
  const dispatchRunId = 5001
  const pushCiRunId = 5002
  const pushMacRunId = 5003
  const otherDispatchRunId = 5004

  const makeCheckRun = (
    id: number,
    name: string,
    conclusion: string | null,
    suiteId: number,
    runId: number,
    appSlug = 'github-actions',
  ) => ({
    id,
    name,
    conclusion,
    html_url: `https://github.com/${testRepo}/runs/${id}`,
    details_url: `https://github.com/${testRepo}/actions/runs/${runId}/job/${id}`,
    app: { slug: appSlug },
    check_suite: { id: suiteId },
  })

  const makeRun = (overrides: Record<string, unknown>) => ({
    id: pushCiRunId,
    workflow_id: 101,
    path: '.github/workflows/ci.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    check_suite_id: 8002,
    html_url: `https://github.com/${testRepo}/actions/runs/${pushCiRunId}`,
    ...overrides,
  })

  const baseDispatchRuns = [
    makeRun({
      id: dispatchRunId,
      workflow_id: 101,
      path: '.github/workflows/ci.yml',
      event: 'workflow_dispatch',
      head_branch: 'feat/precheck',
      status: 'completed',
      conclusion: 'failure',
      check_suite_id: 8001,
      html_url: `https://github.com/${testRepo}/actions/runs/${dispatchRunId}`,
    }),
  ]
  const greenPushRuns = [
    makeRun({ id: pushCiRunId, workflow_id: 101, path: '.github/workflows/ci.yml', check_suite_id: 8002 }),
    makeRun({
      id: pushMacRunId,
      workflow_id: 102,
      path: '.github/workflows/macos.yml',
      check_suite_id: 8002, // Realistic GitHub behavior: multiple push workflows share one check_suite_id!
      html_url: `https://github.com/${testRepo}/actions/runs/${pushMacRunId}`,
    }),
  ]
  const baseCheckRuns = [
    makeCheckRun(901, 'CI gate', 'failure', 8001, dispatchRunId),
    makeCheckRun(902, 'dispatch-only-check', 'success', 8001, dispatchRunId),
    makeCheckRun(903, 'CI gate', 'success', 8002, pushCiRunId),
    makeCheckRun(904, 'unit-tests', 'success', 8002, pushCiRunId),
    makeCheckRun(905, 'macOS build', 'success', 8002, pushMacRunId),
  ]

  const issue10 = {
    number: 10,
    title: 'Fix issue 10',
    state: 'closed',
    state_reason: 'completed',
    updated_at: 'r1',
    closed_at: '2026-12-31T20:00:00Z',
    repository_url: `https://api.github.com/${root}`,
    html_url: `https://github.com/${testRepo}/issues/10`,
    labels: [{ name: 'bakery:ready' }],
    assignees: [],
    body: '```bakery\n{"paths":["src/a.ts"],"devices":[],"dependsOn":[]}\n```',
  }

  const makeGet = (cfg: {
    checkRuns?: any[]
    statuses?: any[]
    allRuns?: any[]
    allRunsTotal?: number
    pushRuns?: any[]
  }) => {
    return async (path: string): Promise<any> => {
      if (path === `${root}/commits/${sha}/check-runs?filter=latest&per_page=100`) {
        const list = cfg.checkRuns ?? baseCheckRuns
        return { total_count: list.length, check_runs: list }
      }
      if (path === `${root}/commits/${sha}/status?per_page=100`) {
        const list = cfg.statuses ?? []
        return { total_count: list.length, statuses: list }
      }
      if (path === `${root}/actions/runs?head_sha=${sha}&per_page=100`) {
        const list = cfg.allRuns ?? [...baseDispatchRuns, ...greenPushRuns]
        return { total_count: cfg.allRunsTotal ?? list.length, workflow_runs: list }
      }
      if (path === `${root}/actions/runs?event=push&branch=main&head_sha=${sha}&per_page=100`) {
        const list = cfg.pushRuns ?? greenPushRuns
        return { total_count: list.length, workflow_runs: list }
      }
      if (path === `${root}/actions/runs/${pushCiRunId}/jobs?per_page=1` || path === `${root}/actions/runs/${pushMacRunId}/jobs?per_page=1`) {
        return { total_count: 2, jobs: [{ id: 1 }] }
      }
      if (path === `${root}/branches/main`) return { commit: { sha } }
      if (path === `${root}/commits/${sha}`) return { sha, parents: [{ sha: baseSha }], commit: { message: 'fix: sample' } }
      if (path.startsWith(`${root}/compare/`)) return { status: 'identical' }
      if (path === `${root}/pulls/42`) {
        return {
          number: 42,
          state: 'closed',
          merged: true,
          merge_commit_sha: sha,
          head: { sha },
          base: { ref: 'main', sha: baseSha },
        }
      }
      if (path === `${root}/issues/10/timeline?per_page=100`) return []
      if (path === `${root}/issues/10`) return issue10
      throw Error(`unexpected REST path: ${path}`)
    }
  }

  // 1. Happy path: workflow_dispatch CI gate failure on `sha` is superseded by succeeding push run of same workflow on (main, sha).
  const happyGet = makeGet({})
  const mainOk = await mainChecks(happyGet, root, sha, testRepo, 'main', {
    requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/macos.yml'],
    requiredMainChecks: ['CI gate', 'macOS build'],
  })
  assert.equal(mainOk.state, 'passed')
  assert.deepEqual(mainOk.problems, [])
  assert.equal(mainOk.supersededProblems?.length, 1)
  assert.equal(mainOk.supersededProblems?.[0].id, 901)
  assert.equal(mainOk.supersededProblems?.[0].supersededById, 904)
  // Superseded workflow_dispatch passing jobs must ALSO be excluded from `passed` so they cannot satisfy requiredMainChecks!
  assert.ok(!(mainOk.passed ?? []).includes('dispatch-only-check'))
  const missingDispatchOnly = await mainChecks(happyGet, root, sha, testRepo, 'main', {
    requiredMainWorkflows: ['.github/workflows/ci.yml'],
    requiredMainChecks: ['dispatch-only-check'],
  })
  assert.equal(missingDispatchOnly.state, 'unknown')
  assert.deepEqual(missingDispatchOnly.missingRequiredChecks, ['dispatch-only-check'])

  // 2. End-to-end verifiedDelivery() & verifyDirect() (confirmCI) both accept `sha` when push succeeded!
  await verifiedDelivery(
    { repo: testRepo, main: sha, head: sha, number: 42, issue: 10, base: baseSha, revision: 'r1' },
    happyGet,
    { repo: testRepo, branch: 'main', requiredMainChecks: ['CI gate', 'macOS build'] },
  )

  const db = new DatabaseSync(':memory:')
  try {
    const q = candidates(db, testRepo, { gates: ['review', 'linux', 'macos', 'windows'] })
    const scope = { paths: ['src/a.ts'], devices: [], dependsOn: [] }
    const claim = { number: 10, owner: 'mini-1@u1', scope, assignment: null, parentUrl: null }
    db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(
      testRepo,
      'cand-10',
      JSON.stringify({ id: 'cand-10', claim, state: 'complete', landedSha: sha, landedAt: 1 }),
    )
    db.prepare('INSERT INTO candidate_batches VALUES(?,?,?)').run(
      testRepo,
      'batch-10',
      JSON.stringify({
        id: 'batch-10',
        candidateIds: ['cand-10'],
        issues: [10],
        authors: ['mini-1@u1'],
        commits: { 'cand-10': sha },
        state: 'landed',
        head: sha,
        landedAt: 1,
      }),
    )
    for (const [slot, gate] of [
      ['win-1@u2', 'review'],
      ['lin-1@u3', 'linux'],
      ['air-1@u4', 'macos'],
      ['win-2@u5', 'windows'],
    ] as const) {
      db.prepare('INSERT INTO candidate_checks(repo,request,payload) VALUES(?,?,?)').run(
        testRepo,
        gate,
        JSON.stringify({ id: 'batch-10', head: sha, gate, agent: slot, outcome: 'pass', count: 1, evidence: 'checked' }),
      )
    }
    const { createHash } = await import('node:crypto')
    const issueDigest = createHash('sha256')
      .update(
        JSON.stringify([
          'Fix issue 10',
          '```bakery\n{"paths":["src/a.ts"],"devices":[],"dependsOn":[]}\n```',
          '2026-12-31T20:00:00Z',
        ]),
      )
      .digest('hex')
    const addedLabels: string[] = []
    await acceptDirect(
      q,
      { number: 10, landed: sha, head: sha, count: 1, issueDigest, evidence: 'verified on main' },
      'win-1@u2',
      happyGet,
    )
    // While the default-branch push run of the same workflow is still in_progress, verifyDirect MUST reject
    // as pending WITHOUT recording an append-only originalShaFailure in postMergeAudit!
    const inProgressGet = makeGet({
      allRuns: [
        ...baseDispatchRuns,
        makeRun({ id: pushCiRunId, status: 'in_progress', conclusion: null }),
        greenPushRuns[1],
      ],
      pushRuns: [
        makeRun({ id: pushCiRunId, status: 'in_progress', conclusion: null }),
        greenPushRuns[1],
      ],
      checkRuns: [
        makeCheckRun(901, 'CI gate', 'failure', 8001, dispatchRunId),
        makeCheckRun(902, 'dispatch-only-check', 'success', 8001, dispatchRunId),
        makeCheckRun(903, 'CI gate', null, 8002, pushCiRunId),
        makeCheckRun(905, 'macOS build', 'success', 8002, pushMacRunId),
      ],
    })
    await assert.rejects(
      verifyDirect(
        q,
        { number: 10, landed: sha, head: sha },
        {
          get: inProgressGet,
          guard: async () => {},
          add: async (_n, name) => {
            addedLabels.push(name)
            issue10.labels.push({ name })
          },
          remove: async (_n, name) => {
            issue10.labels = issue10.labels.filter((l) => l.name !== name)
          },
        },
        {
          repo: testRepo,
          branch: 'main',
          requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/macos.yml'],
          requiredMainChecks: ['CI gate', 'macOS build'],
        },
      ),
    )
    const candAfterInProgress = q.list().find((c) => c.id === 'cand-10')
    assert.equal(
      candAfterInProgress?.postMergeAudit?.originalState,
      undefined,
      'in-progress push CI must never poison append-only postMergeAudit with a false failure',
    )

    // Once push CI completes green, verifyDirect succeeds cleanly on the exact same candidate!
    const directRes = await verifyDirect(
      q,
      { number: 10, landed: sha, head: sha },
      {
        get: happyGet,
        guard: async () => {},
        add: async (_n, name) => {
          addedLabels.push(name)
          issue10.labels.push({ name })
        },
        remove: async (_n, name) => {
          issue10.labels = issue10.labels.filter((l) => l.name !== name)
        },
      },
      {
        repo: testRepo,
        branch: 'main',
        requiredMainWorkflows: ['.github/workflows/ci.yml', '.github/workflows/macos.yml'],
        requiredMainChecks: ['CI gate', 'macOS build'],
      },
    )
    assert.equal(directRes.head, sha)
    assert.ok(addedLabels.includes('bakery:verified'))
  } finally {
    db.close()
  }

  // 3. PR head checks() WITHOUT defaultBranch option MUST NEVER suppress workflow_dispatch failures!
  const prHeadRes = await checks(happyGet, root, sha)
  assert.equal(prHeadRes.state, 'failed')
  assert.ok(prHeadRes.problems.some((p) => p.id === 901))

  // 3b. All-green workflow_dispatch (zero failures!) with `dispatch-only-check: success` alongside a passing
  //     push run that did NOT run `dispatch-only-check` must STILL strip `dispatch-only-check` from `passed`!
  const allGreenDispatchGet = makeGet({
    allRuns: [
      makeRun({
        id: dispatchRunId,
        workflow_id: 101,
        path: '.github/workflows/ci.yml',
        event: 'workflow_dispatch',
        head_branch: 'feat/precheck',
        status: 'completed',
        conclusion: 'success',
        check_suite_id: 8001,
      }),
      ...greenPushRuns,
    ],
    checkRuns: [
      makeCheckRun(901, 'CI gate', 'success', 8001, dispatchRunId),
      makeCheckRun(902, 'dispatch-only-check', 'success', 8001, dispatchRunId),
      makeCheckRun(903, 'CI gate', 'success', 8002, pushCiRunId),
      makeCheckRun(904, 'unit-tests', 'success', 8002, pushCiRunId),
      makeCheckRun(905, 'macOS build', 'success', 8002, pushMacRunId),
    ],
  })
  const allGreenMissing = await mainChecks(allGreenDispatchGet, root, sha, testRepo, 'main', {
    requiredMainWorkflows: ['.github/workflows/ci.yml'],
    requiredMainChecks: ['dispatch-only-check'],
  })
  assert.equal(allGreenMissing.state, 'unknown')
  assert.deepEqual(allGreenMissing.missingRequiredChecks, ['dispatch-only-check'])

  // 3c. In-progress push run on (main, sha) with zero terminal push failures -> state='pending' (never false 'failed' or 'passed')!
  const pendingPushRes = await mainChecks(
    makeGet({
      allRuns: [
        ...baseDispatchRuns,
        makeRun({ id: pushCiRunId, status: 'in_progress', conclusion: null }),
      ],
      pushRuns: [makeRun({ id: pushCiRunId, status: 'in_progress', conclusion: null })],
      checkRuns: [
        makeCheckRun(901, 'CI gate', 'failure', 8001, dispatchRunId),
        makeCheckRun(902, 'dispatch-only-check', 'success', 8001, dispatchRunId),
      ],
    }),
    root,
    sha,
    testRepo,
    'main',
    { requiredMainWorkflows: ['.github/workflows/ci.yml'] },
  )
  assert.equal(pendingPushRes.state, 'pending', 'in-progress push run demotes same-workflow dispatch failure to pending')
  assert.ok(!(pendingPushRes.passed ?? []).includes('dispatch-only-check'))

  // 3d. In-progress push run that ALREADY has a real failing job in its own run MUST stay state='failed'!
  const failingInProgressPushRes = await mainChecks(
    makeGet({
      allRuns: [
        ...baseDispatchRuns,
        makeRun({ id: pushCiRunId, status: 'in_progress', conclusion: null }),
      ],
      pushRuns: [makeRun({ id: pushCiRunId, status: 'in_progress', conclusion: null })],
      checkRuns: [
        makeCheckRun(901, 'CI gate', 'failure', 8001, dispatchRunId),
        makeCheckRun(904, 'unit-tests', 'failure', 8002, pushCiRunId),
      ],
    }),
    root,
    sha,
    testRepo,
    'main',
    { requiredMainWorkflows: ['.github/workflows/ci.yml'] },
  )
  assert.equal(failingInProgressPushRes.state, 'failed')

  // 4. Negative controls — every one must FAIL CLOSED (keep workflow_dispatch failure in problems):
  const failCases: { label: string; cfg: Parameters<typeof makeGet>[0] }[] = [
    {
      label: 'no push run yet',
      cfg: { allRuns: baseDispatchRuns, pushRuns: [], checkRuns: baseCheckRuns.slice(0, 2) },
    },
    {
      label: 'push run failed',
      cfg: {
        allRuns: [
          ...baseDispatchRuns,
          makeRun({ id: pushCiRunId, status: 'completed', conclusion: 'failure' }),
        ],
        pushRuns: [makeRun({ id: pushCiRunId, status: 'completed', conclusion: 'failure' })],
      },
    },
    {
      label: 'older push succeeded, newer push failed',
      cfg: {
        allRuns: [
          ...baseDispatchRuns,
          makeRun({ id: pushCiRunId, status: 'completed', conclusion: 'success' }),
          makeRun({ id: pushCiRunId + 10, status: 'completed', conclusion: 'failure', check_suite_id: 8009 }),
        ],
        pushRuns: [
          makeRun({ id: pushCiRunId, status: 'completed', conclusion: 'success' }),
          makeRun({ id: pushCiRunId + 10, status: 'completed', conclusion: 'failure', check_suite_id: 8009 }),
        ],
      },
    },
    {
      label: 'different workflow failed in workflow_dispatch',
      cfg: {
        allRuns: [
          ...baseDispatchRuns,
          makeRun({
            id: otherDispatchRunId,
            workflow_id: 202,
            path: '.github/workflows/e2e.yml',
            event: 'workflow_dispatch',
            head_branch: 'feat/precheck',
            status: 'completed',
            conclusion: 'failure',
            check_suite_id: 8004,
          }),
          ...greenPushRuns,
        ],
        checkRuns: [
          ...baseCheckRuns,
          makeCheckRun(906, 'e2e-suite', 'failure', 8004, otherDispatchRunId),
        ],
      },
    },
    {
      label: 'push run succeeded on a different branch (not main)',
      cfg: {
        allRuns: [
          ...baseDispatchRuns,
          makeRun({ id: pushCiRunId, head_branch: 'release/v1', status: 'completed', conclusion: 'success' }),
        ],
        pushRuns: [],
      },
    },
    {
      label: '0-job empty push run (no passing check runs in push suite)',
      cfg: {
        checkRuns: [makeCheckRun(901, 'CI gate', 'failure', 8001, dispatchRunId)],
      },
    },
    {
      label: 'third-party app failure on sha',
      cfg: {
        checkRuns: [
          ...baseCheckRuns,
          makeCheckRun(907, 'third-party-gate', 'failure', 8001, dispatchRunId, 'external-ci'),
        ],
      },
    },
    {
      label: 'StatusContext failure on sha',
      cfg: {
        statuses: [{ context: 'external/status', state: 'failure', target_url: '', id: 77 }],
      },
    },
    {
      label: 'truncated actions/runs list (total_count > length)',
      cfg: {
        allRunsTotal: 150,
      },
    },
  ]

  for (const fc of failCases) {
    const res = await mainChecks(makeGet(fc.cfg), root, sha, testRepo, 'main', {
      requiredMainWorkflows: ['.github/workflows/ci.yml'],
    })
    assert.equal(res.state, 'failed', `expected fail-closed state=failed for: ${fc.label}`)
  }
})
