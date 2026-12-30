import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import { createHelperClient } from '../auth.ts'
import { liveIssues } from '../coordinator.ts'

const run = promisify(execFile)

test('Apple clients share a refresh and reject a competing late sign-in', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bakery-apple-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const client = join(dir, 'client')
  const probe = join(dir, 'probe')
  writeFileSync(client, 'dev-fixture')
  await run('swiftc', ['shared/GitHubSession.swift', 'test/fixtures/SessionTest.swift', '-o', probe])
  const { stdout } = await run(probe, [client], {
    env: { ...process.env, CFFIXED_USER_HOME: dir, HOME: dir },
    timeout: 25000,
  })
  assert.match(stdout, /PASS: shared rotation and late login rejection/)
})

function makeFakeHelper() {
  const emitter = new EventEmitter()
  const stdout = new PassThrough()
  const written: any[] = []
  let ended = false
  let killed = false
  const stdin = new EventEmitter() as any
  stdin.write = (chunk: string) => {
    if (ended) throw Error('write after end')
    written.push(JSON.parse(chunk))
    return true
  }
  stdin.end = () => {
    ended = true
  }
  return {
    child: {
      stdin,
      stdout,
      kill: () => {
        killed = true
      },
      once: (ev: string, fn: (...args: any[]) => void) => emitter.once(ev, fn),
    },
    written,
    stdout,
    emitClose: () => emitter.emit('close'),
    isEnded: () => ended,
    isKilled: () => killed,
  }
}

test('auth helper client matches out-of-order ids, fails closed on malformed frames, and detaches on closeAuth', async () => {
  const spawned: ReturnType<typeof makeFakeHelper>[] = []
  const client = createHelperClient(() => {
    const h = makeFakeHelper()
    spawned.push(h)
    return h.child
  })

  // Out-of-order response matching + correlation id cannot be overwritten by request fields.
  const slow = client.send({ path: 'repos/a/b/issues', id: 999 })
  const fast = client.send({ action: 'status' })
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].written[0].id, 1)
  assert.equal(spawned[0].written[1].id, 2)
  spawned[0].stdout.write(JSON.stringify({ id: 2, result: JSON.stringify({ id: '42' }) }) + '\n')
  assert.deepEqual(await fast, { id: '42' })
  spawned[0].stdout.write(JSON.stringify({ id: 1, result: JSON.stringify([1, 2]) }) + '\n')
  assert.deepEqual(await slow, [1, 2])

  // closeAuth() detaches helper so in-flight drains on old helper while a new send spawns a fresh helper.
  const draining = client.send({ action: 'status' })
  client.close()
  assert.equal(spawned[0].isEnded(), true)
  const fresh = client.send({ action: 'status' })
  assert.equal(spawned.length, 2)
  spawned[0].stdout.write(JSON.stringify({ id: 3, result: JSON.stringify({ ok: 'old' }) }) + '\n')
  spawned[1].stdout.write(JSON.stringify({ id: 1, result: JSON.stringify({ ok: 'new' }) }) + '\n')
  assert.deepEqual(await draining, { ok: 'old' })
  assert.deepEqual(await fresh, { ok: 'new' })

  // Missing id with >1 pending fails closed and kills the helper instead of misrouting/hanging.
  const a = client.send({ action: 'status' })
  const b = client.send({ action: 'status' })
  spawned[1].stdout.write(JSON.stringify({ result: JSON.stringify({ wrong: true }) }) + '\n')
  await assert.rejects(a, /Unmatched response/)
  await assert.rejects(b, /Unmatched response/)
  assert.equal(spawned[1].isKilled(), true)

  // Malformed JSON rejects all pending and kills the helper cleanly.
  const c = client.send({ action: 'status' })
  assert.equal(spawned.length, 3)
  spawned[2].stdout.write('not-json\n')
  await assert.rejects(c, /Malformed response/)
  assert.equal(spawned[2].isKilled(), true)
})

test('liveIssues fetches missing dependencies with bounded concurrency and preserves deterministic order', async () => {
  let inflight = 0
  let maxInflight = 0
  const held = Array.from({ length: 12 }, (_, i) => 100 + i)
  const get = async (path: string) => {
    if (path.includes('?state=open')) {
      return [
        {
          number: 1,
          title: 'Root',
          state: 'open',
          labels: [],
          assignees: [],
          user: { login: 'u' },
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          html_url: 'https://github.com/o/r/issues/1',
          repository_url: 'https://api.github.com/repos/o/r',
          body: '',
        },
      ]
    }
    const n = Number(path.split('/').pop())
    inflight++
    maxInflight = Math.max(maxInflight, inflight)
    await new Promise((r) => setTimeout(r, (120 - n) * 2))
    inflight--
    return {
      number: n,
      title: 'Dep ' + n,
      state: 'closed',
      labels: [],
      assignees: [],
      user: { login: 'u' },
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      html_url: 'https://github.com/o/r/issues/' + n,
      repository_url: 'https://api.github.com/repos/o/r',
      body: '',
    }
  }
  const rows = await liveIssues('repos/o/r', get, held)
  assert.ok(maxInflight <= 8 && maxInflight >= 2, 'expected bounded concurrency 2..8, got ' + maxInflight)
  assert.deepEqual(
    rows.map((r) => r.number),
    [1, ...held],
  )
})
