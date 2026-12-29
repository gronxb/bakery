import test from 'node:test'
import assert from 'node:assert/strict'
import { issueTrack, profile } from '../triage.ts'
import { frame } from '../swarm.ts'
import { dashboard } from '../coordinator.ts'
import { orderPulls } from '../delivery.ts'

test('risk is independent from patch size and shared-device checks belong to the same inspection',()=>{
  assert.equal(profile(['.github/workflows/release.yml'],1).risk,'Sensitive')
  assert.equal(profile(['docs/guide.md'],1300).risk,'Low risk')
  const files=['native/uikit/Host.swift','native/rust/src/render.rs']
  const pull={number:8,title:'test',author:'owner',url:'pr',head:'head',base:'base',target:'main',source:'f',labels:[],files,
    profile:profile(files,22),draft:false,ci:'SUCCESS',review:'UNKNOWN',failedChecks:[],issues:[]}
  const board=(head:string)=>dashboard('o/r','local-coordinator-only',{
    branch:'main',main:{sha:'base',state:'passed',count:1,problems:[]},truncated:false,
    pulls:orderPulls([{...pull,head}],'main'),
  },[],[],4)
  const first=frame(board('a'),4)
  assert.equal(first.briefs.length,1)
  const brief=first.briefs[0]
  assert.ok(brief.kind==='inspect_pull')
  assert.deepEqual(brief.slices.map(s=>s.check),['acceptance','regression','apple','cross-platform'])
  const changed=frame(board('b'),4).briefs[0]
  assert.ok(changed.kind==='inspect_pull')
  assert.notEqual(brief.slices[0].key,changed.slices[0].key)
})
test('triage does not dispatch unknown work or put overlapping work in the parallel lane',()=>{
  const issue={workflow:'ready' as const,assign:null,scope:{paths:['src'],devices:[],dependsOn:[]}}
  assert.equal(issueTrack(issue,'declare_scope'),'Triage')
  assert.equal(issueTrack(issue,'PR #1'),'Finish existing work')
  assert.equal(issueTrack(issue,'scope #1'),'On hold')
  assert.equal(issueTrack({...issue,assign:'verification'}),'Verification')
  assert.equal(issueTrack(issue),'Parallel candidates')
})
