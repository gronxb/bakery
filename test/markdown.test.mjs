import test from 'node:test'
import assert from 'node:assert/strict'
import { markdown } from '../markdown.mjs'

test('GitHub tasks stay on their content line and preserve nested checks, code, and table cells', () => {
  const blocks = markdown(
    '- [x] **Ready**\n  - [ ] verify\n\n```js\nconst x = 1\n```\n\n|OS|CI|\n|---|---|\n|Mac|OK|',
  )
  assert.deepEqual(
    blocks.slice(0, 2).map((b) => [b.bullet, b.depth, b.runs[0].text]),
    [
      ['☑', 1, 'Ready'],
      ['☐', 2, 'verify'],
    ],
  )
  assert.equal(blocks[0].runs[0].style, 'strong')
  assert.equal(blocks[2].text, 'const x = 1')
  assert.equal(blocks[4].cells[1][0].text, 'OK')
})

test('raw HTML is inert and only explicit web links reach the native opener', () => {
  const blocks = markdown(
    '[a](file:///etc/passwd) [b](javascript:alert) [c](https://example.org/page)\n\n<img src="https://example.org/track">',
  )
  assert.deepEqual(
    blocks
      .flatMap((b) => b.runs ?? [])
      .filter((r) => r.href)
      .map((r) => r.href),
    ['https://example.org/page'],
  )
})
