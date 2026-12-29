import test from 'node:test'
import assert from 'node:assert/strict'
import { readTimeout } from '../src/readTimeout.ts'

test('a stalled read stops waiting and its late response cannot replace a successful retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = Promise.withResolvers<string>()
  const results: string[] = []
  const first = readTimeout(stalled.promise).then((value) => results.push(value))
  t.mock.timers.tick(60000)
  await assert.rejects(first, /Refresh/)
  results.push(await readTimeout(Promise.resolve('fresh')))
  stalled.resolve('late')
  await stalled.promise
  assert.deepEqual(results, ['fresh'])
})
