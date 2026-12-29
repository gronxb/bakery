import test from 'node:test'
import assert from 'node:assert/strict'
import { offsetAt, textLines } from '../src/selection.mjs'

const measure = (text) => Array.from(text).length

test('drag offsets across soft wraps preserve spaces, explicit blank lines and complete emoji', () => {
  const text = 'first word\n\n🍞한글'
  const lines = textLines(text, 7, measure)
  assert.deepEqual(
    lines.map(([a, b]) => text.slice(a, b)),
    ['first ', 'word', '', '🍞한글'],
  )
  const end = lines[3][0] + offsetAt('🍞한글', 1.2, measure)
  assert.equal(text.slice(2, end), 'rst word\n\n🍞')
  assert.deepEqual(textLines('🍞🍞', 1, measure), [
    [0, 2],
    [2, 4],
  ])
})
