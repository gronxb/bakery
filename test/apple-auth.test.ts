import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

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
    timeout: 20000,
  })
  assert.match(stdout, /PASS: shared rotation and late login rejection/)
})
