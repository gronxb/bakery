import test from 'node:test'
import assert from 'node:assert/strict'
import { changeStatus, payload, type StatusChange } from '../src/issueStatus.ts'
import { windowsSession } from '../windows/auth.ts'

const targetRepo = 'acme/widget'
const input: StatusChange = {repo:targetRepo, number:8, parent:'https://github.com/'+targetRepo+'/issues/7',
  revision:'r1', previous:'Todo', status:'In progress'}
const issue = {number:8, repository_url:'https://api.github.com/repos/'+targetRepo,
  parent_issue_url:'https://api.github.com/repos/'+targetRepo+'/issues/7', updated_at:'r1',
  status:{name:'Todo'}, state:'open', sub_issues_summary:{total:0}}

test('a status write rechecks the parent and revision, confirms GitHub and is idempotent after response loss', async () => {
  let live=issue
  const read=async()=>live
  let writes=0
  const patch=async(path,status)=>{
    assert.equal(path,'repos/'+targetRepo+'/issues/8')
    assert.deepEqual(payload(status),{status:'In progress'})
    writes++
    live={...issue,updated_at:'r2',status:{name:status}}
  }
  await assert.rejects(changeStatus(input,read,patch,{allowedRepos:['other/repo']}),/Invalid sub-issue change/)
  await changeStatus(input,read,patch,{allowedRepos:[targetRepo]})
  await changeStatus(input,read,patch,{allowedRepos:[targetRepo]})
  assert.equal(writes,1)
  for(const delta of [{state:'closed'},{updated_at:'r3'},{parent_issue_url:'other'},{pull_request:{}},
      {status:{name:'Backlog'}},{sub_issues_summary:{total:1}}])
    await assert.rejects(changeStatus(input,async()=>({...issue,...delta}),patch,{allowedRepos:[targetRepo]}))
  assert.equal(writes,1)
  await assert.rejects(changeStatus(input,async()=>issue,async()=>{},{allowedRepos:[targetRepo]}),/not confirmed/)
})

test('Windows validates issue PATCH paths generically while blocking path traversal and sends only chosen fields',async()=>{
  const vault={getPassword:async()=>JSON.stringify({id:'1',token:'fixture'})}
  let writes=0
  const send=windowsSession('app',vault,async(url,options)=>{
    assert.equal(options.method,'PATCH')
    assert.deepEqual(JSON.parse(options.body),{state:'closed',state_reason:'completed'})
    writes++
    return Response.json({})
  })
  const request={account:'1',path:'repos/'+targetRepo+'/issues/8',issueStatus:'Done' as const}
  await send(request)
  await send({...request,path:'repos/team/other/issues/8'})
  await assert.rejects(send({...request,path:'repos/team/../other/issues/8'}),/Invalid issue path/)
  await assert.rejects(send({...request,path:'repos/team/other/pulls/8'}),/Invalid issue path/)
  assert.equal(writes,2)
})

test('competing edits cannot both pass the same preflight while GitHub is responding', async () => {
  const pending=Promise.withResolvers<void>()
  let current=issue
  const first=changeStatus(input,async()=>current,async()=>{
    await pending.promise
    current={...issue,status:{name:'In progress'},updated_at:'r2'}
  })
  await assert.rejects(changeStatus({...input,status:'Done'},async()=>current,assert.fail),/already being updated/)
  pending.resolve()
  await first
  await assert.rejects(changeStatus({...input,status:'Done'},async()=>current,assert.fail),/GitHub changed/)
})
