import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'

test('three isolated MCP clients hand off one issue, split checks and stop safely offline', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'bakery-stdio-'))
  const data = join(
    home,
    ...(process.platform === 'win32' ? [] : ['Library', 'Application Support']),
    'Bakery Preview',
  )
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'coordinator-id'), 'a'.repeat(24))
  const repo = 'org/repo'
  const clients: Client[] = []
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()))
    rmSync(home, { recursive: true, force: true })
  })
  async function connect(name: string, role: string) {
    const client = new Client({ name, version: '1' })
    clients.push(client)
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          '--import',
          new URL('./fixtures/github.ts', import.meta.url).href,
          fileURLToPath(new URL('../cli/main.ts', import.meta.url)),
          'mcp',
          '--agent',
          name + '@' + randomUUID(),
        ],
        env: { HOME: home, LOCALAPPDATA: home, BAKERY_COORDINATOR: repo },
      }),
    )
    const call = async (action: string, args = {}) => {
      const result = await client.callTool({ name: 'bakery_' + action, arguments: { repo, ...args } })
      const text = (result.content[0] as { text: string }).text
      if (result.isError) throw Error(text)
      return JSON.parse(text)
    }
    await call('register', { role, capabilities: ['acceptance', 'regression'] })
    return call
  }
  const writer = await connect('builder', 'implement')
  const readers = await Promise.all(['one', 'two'].map((name) => connect(name, 'verify')))
  const requestId = randomUUID()
  const { claim } = await writer('take', { requestId })
  assert.equal((await writer('take', { requestId })).claim.fence, claim.fence)
  await writer('start', { number: 1, fence: claim.fence })
  writeFileSync(join(home, 'linked'), '')
  await writer('submit', {
    number: 1,
    pull: 2,
    head: 'head',
    base: 'base',
    fence: claim.fence,
    stopped: true,
    evidence: 'docs built',
  })
  const ids = readers.map(() => randomUUID())
  const jobs = await Promise.all(readers.map((call, i) => call('take', { requestId: ids[i] })))
  assert.deepEqual(jobs.map((j) => j.check.check).sort(), ['acceptance', 'regression'])
  assert.equal((await writer('team')).progress.active, 2)
  const { cursor } = await writer('team')
  const full = await writer('swarm', { limit: 2 })
  assert.equal(full.capacity.available, 0)
  assert.deepEqual(full.briefs, [])
  writeFileSync(join(home, 'offline'), '')
  const wake = writer('wait', { cursor, seconds: 3 })
  await assert.rejects(writer('take', { requestId: randomUUID() }), /Offline/)
  await Promise.all(
    readers.map((call, i) => call('recover', { kind: 'check', requestId: ids[i], stopped: true })),
  )
  assert.equal((await wake).changed, true)
  assert.equal((await writer('wait', { cursor, seconds: 1 })).changed, true)
  rmSync(join(home, 'offline'))
  const team = await writer('team')
  assert.equal((await writer('wait', { cursor: team.cursor, seconds: 1 })).changed, false)
  assert.equal(team.progress.active, 0)
  assert.equal(team.work[0].missing.length, 2)
  const check = await readers[0]('take', { requestId: randomUUID() })
  const refill = await writer('swarm', { limit: 2 })
  assert.deepEqual(refill.capacity, { total: 2, active: 1, available: 1 })
  assert.equal(refill.briefs.length, 1)
  assert.equal(refill.briefs[0].kind, 'verify_pull')
  assert.notEqual(refill.briefs[0].check, check.check.check)
})
