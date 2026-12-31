import assert from 'node:assert/strict'
import test from 'node:test'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {planTrains} from '../train.ts'
import type {PullSummary} from '../delivery.ts'

// This is a local Git model. GitHub does not expose this transaction across
// refs, approvals and checks. Never use the rehearsal as a remote merge permit.
test('a pinned train survives withdrawal, a moved ref, two writers and a lost acknowledgement',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'bakery-train-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const env={...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
    GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'}
  const git=(args:string[],input='')=>execFileSync('git',args,{cwd,env,input,encoding:'utf8',stdio:'pipe'}).trim()
  git(['init','--bare','--initial-branch=main'])
  const commit=(name:string,content:string,parent?:string)=>{
    const blob=git(['hash-object','-w','--stdin'],content)
    const tree=git(['mktree'],'100644 blob '+blob+'\t'+name+'\n')
    return git(['commit-tree',tree,...(parent?['-p',parent]:[]),'-m',content])
  }
  const base=commit('base','root')
  const head=commit('change','first',base)
  const other=commit('change','conflicting',base)
  assert.throws(()=>git(['merge-tree','--write-tree',head,other]))
  const put=(name:string,value:string)=>git(['update-ref','refs/'+name,value])
  put('heads/main',base)
  put('pull/1',head)
  const p:PullSummary={number:1,author:'author',head,base,source:'topic',target:'main',title:'Change',url:'',draft:false,
    files:['change'],labels:['queue: approved'],issues:[7],ci:'FAILURE',failedChecks:['CI gate'],review:'UNKNOWN',
    train:{fast:'passed',deferred:true,scope:'fast',policyGateCount:1,policyGateRuns:[],previousFailure:null},mergeable:'MERGEABLE'}
  const decision={number:1,actor:'reviewer',authorized:true,action:'approve' as const,head,at:1}
  const plan=planTrains([p],{branch:'main',sha:base,state:'passed'},[decision])
  assert.equal(plan.trains[0].length,1)
  const tree=git(['merge-tree','--write-tree',base,head])
  const train=git(['commit-tree',tree,'-p',base,'-p',head,'-m',JSON.stringify(plan.trains[0])])
  const approval=git(['hash-object','-w','--stdin'],JSON.stringify(decision))
  put('approval/1',approval)
  put('train/1',train)
  const receipt='refs/landed/1'
  const commands=['start','verify refs/quiet','verify refs/train/1 '+train,
    'verify refs/pull/1 '+head,'verify refs/approval/1 '+approval,'verify refs/ci/pass '+train,
    'update refs/heads/main '+train+' '+base,'create '+receipt+' '+train,'prepare','commit',''].join('\n')
  const land=()=>git(['update-ref','--stdin'],commands)
  assert.throws(land)
  put('ci/pass',other)
  assert.throws(land)
  put('ci/pass',train)
  for(const [ref,changed,original] of [['approval/1',other,approval],['pull/1',other,head],['heads/main',other,base],['quiet',base,null]]){
    put(ref,changed)
    assert.throws(land)
    assert.equal(git(['rev-parse','main']),ref==='heads/main'?changed:base)
    if(original) put(ref,original)
    else git(['update-ref','-d','refs/'+ref])
  }
  const start=()=>spawn('git',['update-ref','--stdin'],{cwd,env,stdio:'pipe'})
  const interrupted=start()
  interrupted.stdin.write(commands.slice(0,-7))
  while (!String((await once(interrupted.stdout,'data'))[0]).includes('prepare: ok')) {}
  const exited=once(interrupted,'exit')
  interrupted.kill('SIGKILL')
  await exited
  assert.equal(git(['rev-parse','main']),base)
  // A killed git process leaves lock files. Recover only this private fixture
  // after the process has exited, never remove locks from a user's checkout.
  for(const ref of ['heads/main','approval/1','train/1','pull/1','ci/pass','quiet','landed/1'])
    rmSync(join(cwd,'refs',ref+'.lock'),{force:true})
  rmSync(join(cwd,'HEAD.lock'),{force:true})
  const race=async()=>{
    const proc=start()
    const result=once(proc,'exit')
    proc.stdin.end(commands)
    return (await result)[0]
  }
  const codes=await Promise.all([race(),race()])
  assert.equal(codes.filter(c=>c===0).length,1)
  assert.throws(land)
  assert.equal(git(['rev-parse',receipt]),git(['rev-parse','main']))
  assert.equal(JSON.parse(git(['log','-1','--format=%B',receipt]))[0].head,head)
  assert.equal(git(['rev-list','--first-parent','--count',base+'..main']),'1')
})
