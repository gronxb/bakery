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

test('stage removal allows any valid repository issue path while blocking non-stage labels and path traversal',async()=>{
  const vault={getPassword:async()=>JSON.stringify({id:'42',login:'worker',token:'fixture'})}
  const calls=[]
  const send=windowsSession('client',vault,async(url,options)=>{
    calls.push([url,options.method])
    return Response.json([])
  })
  const path='repos/acme/widget/issues/17/labels'
  const update={path,account:'42',removeStage:'bakery:running'}
  await assert.rejects(send({...update,path:'repos/acme/../other/issues/17/labels'}),/Invalid Bakery stage/)
  await assert.rejects(send({...update,path:'repos/acme/widget/pulls/17/labels'}),/Invalid Bakery stage/)
  await assert.rejects(send({...update,removeStage:'area:docs'}),/Invalid Bakery stage/)
  await send(update)
  assert.deepEqual(calls,[['https://api.github.com/'+path+'/bakery%3Arunning','DELETE']])
})

test('concurrent desktop and MCP 401s share a rotation and replay the exact request once', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'bakery-vault-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lock = join(dir, 'session.sqlite')
  let stored = JSON.stringify({ id: '42', login: 'demo', token: 'old', refresh: 'first', expiresAt: Date.now() + 60000 })
  const vault = { getPassword: async () => stored, setPassword: async value => { stored = value } }
  let rotations = 0
  let writes = 0
  let rejected = 0
  const request = async (url, options) => {
    if (url === 'https://github.com/login/oauth/access_token') {
      rotations++
      assert.deepEqual(Object.fromEntries(options.body), {
        client_id: 'app', grant_type: 'refresh_token', refresh_token: 'first',
      })
      await new Promise(resolve => setTimeout(resolve, 25))
      return Response.json({ access_token: 'new', refresh_token: 'second', expires_in: 28800 })
    }
    if (options.headers.Authorization === 'Bearer old') {
      rejected++
      return new Response(null, { status: 401 })
    }
    assert.equal(options.headers.Authorization, 'Bearer new')
    if (options.method === 'POST') {
      assert.equal(options.body, '{}')
      writes++
    }
    return Response.json([])
  }
  const desktop = windowsSession('app', vault, request, lock)
  const worker = windowsSession('app', vault, request, lock)
  await Promise.all([
    desktop({ account: '42', path: 'repos/org/project/issues' }),
    worker({ account: '42', path: 'repos/org/project/issues/1/labels', label: '{}' }),
  ])
  assert.equal(rejected, 2)
  assert.equal(rotations, 1)
  assert.equal(writes, 1)
  assert.equal(JSON.parse(stored).refresh, 'second')
  assert.deepEqual(await worker({ action: 'status' }), { id: '42', login: 'demo' })
})

test('a failed refresh preserves the grant and never retries the failed write', async () => {
  const old = JSON.stringify({ id: '42', token: 'old', refresh: 'expired', expiresAt: 1 })
  const vault = { getPassword: async () => old, setPassword: async () => assert.fail('lost grant') }
  let attempts = 0
  const send = windowsSession('app', vault, async (url) => {
    if (url.startsWith('https://api.github.com/')) {
      attempts++
      return new Response(null, { status: 401 })
    }
    assert.equal(url, 'https://github.com/login/oauth/access_token')
    return Response.json({ error: 'bad_refresh_token' })
  })
  await assert.rejects(send({ account: '42', path: 'repos/org/project/issues/1/labels', label: '{}' }), /Session expired/)
  assert.equal(attempts, 1)
})

test('a late device grant cannot replace another signed-in account', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  let stored = null
  const vault = { getPassword: async () => stored, setPassword: async () => assert.fail('account overwritten') }
  const send = windowsSession('app', vault, async (url) => {
    if (url.endsWith('/device/code')) return Response.json({ device_code: 'test', interval: 5, expires_in: 90 })
    if (url.endsWith('/access_token')) return Response.json({ access_token: 'late' })
    stored = JSON.stringify({ id: '12', login: 'current', token: 'current' })
    return Response.json({ id: 42, login: 'late' })
  })
  await send({ action: 'start' })
  t.mock.timers.tick(5000)
  await assert.rejects(send({ action: 'poll' }), /cancelled/)
  assert.deepEqual(await send({ action: 'status' }), { id: '12', login: 'current' })
})

test('only a definitive 401 rotates credentials and even a second 401 stops after one retry', async () => {
  for (const status of [200, 401, 403, 429, 503, 0]) {
    let stored = JSON.stringify({ id: '42', token: 'old', refresh: 'available', expiresAt: 1 })
    const vault = { getPassword: async () => stored, setPassword: async v => { stored = v } }
    let refreshes = 0, attempts = 0
    const send = windowsSession('app', vault, async url => {
      if (url.startsWith('https://github.com/')) {
        refreshes++
        return Response.json({ access_token: 'new', refresh_token: 'rotated' })
      }
      attempts++
      if (!status) throw Error('Connection lost')
      return Response.json({}, { status })
    })
    const write = send({ account: '42', path: 'repos/org/demo/issues/7/labels', label: '{}' })
    if (status === 200) await write
    else await assert.rejects(write)
    assert.equal(refreshes, status === 401 ? 1 : 0)
    assert.equal(attempts, status === 401 ? 2 : 1)
  }
})
