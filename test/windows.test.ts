import test from 'node:test'
import assert from 'node:assert/strict'
import { windowsSession } from '../windows/auth.ts'

test('Windows device login respects backoff, keeps tokens in the vault and rejects stale account reads', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  let stored = null
  const vault = {
    getPassword: async () => stored,
    setPassword: async (value) => { stored = value },
    deleteCredential: async () => { stored = null },
  }
  const replies = [
    { device_code: 'private', user_code: 'shown', interval: 5, expires_in: 90 },
    { error: 'slow_down' },
    { access_token: 'fixture' },
    { login: 'baker', id: 42 },
  ]
  const send = windowsSession('client', vault, async (url, options) => {
    if (url.startsWith('https://api.github.com/')) {
      assert.equal(options.headers.Authorization, 'Bearer fixture')
      if (url.endsWith('/issues')) {
        await send({ action: 'signOut' })
        return Response.json([])
      }
    } else {
      assert.equal(options.body.get('client_id'), 'client')
      assert.equal(options.headers.Authorization, undefined)
    }
    return Response.json(replies.shift())
  })
  const poll = () => send({ action: 'poll' })
  assert.deepEqual(await send({ action: 'start' }), { code: 'shown', delay: 5 })
  assert.deepEqual(await poll(), { delay: 5 })
  t.mock.timers.tick(5000)
  assert.deepEqual(await poll(), { delay: 10 })
  t.mock.timers.tick(10000)
  assert.deepEqual(await poll(), { id: '42', login: 'baker' })
  assert.deepEqual(await send({ action: 'status' }), { id: '42', login: 'baker' })
  await assert.rejects(send({ account: '42', path: 'graphql', query: 'mutation { }' }), /Invalid query/)
  await assert.rejects(send({ account: '42', path: 'repos/example/project/issues' }), /Account changed/)
  assert.equal(stored, null)
  assert.deepEqual(await send({ action: 'status' }), { configured: true })
})

test('the native stage removal is confined to BakeNative issue stages',async()=>{
  const vault={getPassword:async()=>JSON.stringify({id:'42',login:'worker',token:'fixture'})}
  const calls=[]
  const send=windowsSession('client',vault,async(url,options)=>{
    calls.push([url,options.method])
    return Response.json([])
  })
  const path='repos/gronxb/bake-native/issues/17/labels'
  const update={path,account:'42',removeStage:'bakery:running'}
  await assert.rejects(send({...update,path:path.replace('bake-native','other')}),/Invalid Bakery stage/)
  await assert.rejects(send({...update,removeStage:'area:docs'}),/Invalid Bakery stage/)
  await send(update)
  assert.deepEqual(calls,[['https://api.github.com/'+path+'/bakery%3Arunning','DELETE']])
})
