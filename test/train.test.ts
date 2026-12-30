import assert from 'node:assert/strict'
import test from 'node:test'
import { trainAction, trainSignal } from '../bakeNative.ts'
import { planTrains, type Approval } from '../train.ts'
import type { PullSummary } from '../delivery.ts'

const fast = { name: 'rules', conclusion: 'SUCCESS' }
const gate = { name: 'CI gate', conclusion: 'FAILURE', checkSuite: {app:{slug:'github-actions'}},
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
      if(path.includes('/reviews?'))return []
      if(path.includes('/status?'))return {total_count:0,statuses:[]}
      if(path.includes('/check-runs')){
        const head=path.includes('/h/')
        const check_runs=head?[{name:'CI gate',conclusion:'failure'},...(result === 'missing' ? [] : [{name:'rules',conclusion:result}])]:[{name:'build',conclusion:'success'}]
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
