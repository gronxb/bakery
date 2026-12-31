import test from 'node:test'
import assert from 'node:assert/strict'
import { completeDelivery, advance, trainMembers, verifiedDelivery } from '../lifecycle.ts'
import { validClaim } from '../queue.ts'
import { row } from '../src/mobileData.ts'

const targetRepo = 'acme/widget'
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const main = 'c'.repeat(40)
const proof = { repo: targetRepo, number: 22, issue: 3, head, base, main, revision: 'r1' }

test('actual start and explicit handoff advance an open child while preserving scope and manual holds', async () => {
  const scope = { paths: ['src'], devices: [], dependsOn: [] }
  let current = {
    number: 3,
    repository_url: 'https://api.github.com/repos/' + targetRepo,
    html_url: 'issue/3',
    parent_issue_url: 'https://api.github.com/repos/' + targetRepo + '/issues/1',
    state: 'open',
    title: 'work',
    labels: [{ name: 'bakery:ready' }],
    status: { name: 'Todo' },
    updated_at: 'r1',
    assignees: [],
    sub_issues_summary: { total: 0 },
    body: '```bakery\n' + JSON.stringify(scope) + '\n```',
  }
  const claim = {
    number: 3,
    parentUrl: row(current).parent.url,
    assignment: null,
    scope,
    owner: 'a',
    generation: 1,
    fence: 'f',
    revision: 'r1',
    expires: Date.now() + 60000,
  }
  const writes = []
  const get = async () => current
  const patch = async (_, status) => {
    writes.push(status)
    current = { ...current, status: { name: status }, updated_at: 'r' + (writes.length + 1) }
  }
  const updated = await advance(targetRepo, claim, 'In progress', get, patch)
  current.labels = [{ name: 'bakery:running' }]
  const started = { ...claim, started: true, revision: updated.updated_at }
  assert.ok(validClaim([row(current)], started, [started], new Map()))
  await advance(targetRepo, started, 'In review', get, patch)
  current = { ...current, status: { name: 'Backlog' }, updated_at: 'r4' }
  await assert.rejects(advance(targetRepo, started, 'In review', get, patch))
  assert.deepEqual(writes, ['In progress', 'In review'])
})

test('closed train members need exact head, verified integration, configured required checks and current main', async () => {
  const manifest = '**#22** Fix behavior\nCommit: ' + head
  const required = ['CI gate', 'macOS Host Suite', 'Core Engine Suite']
  const deliveryOpts = {
    repo: targetRepo,
    branch: 'main',
    requiredMainChecks: required,
    trainBranchPattern: '^train/\\d+$',
  }
  let skipped = false,
    moved = false,
    message = manifest,
    reopened = false
  const get = async (path: string) => {
    if (path.includes('/check-runs'))
      return {
        total_count: 3,
        check_runs: required.map((name, i) => ({
          name,
          conclusion: i === 1 && skipped ? 'skipped' : 'success',
        })),
      }
    if (path.includes('/status?')) return { total_count: 0, statuses: [] }
    if (path.endsWith('/issues/3'))
      return {
        number: 3,
        state: 'closed',
        state_reason: 'completed',
        updated_at: 'r2',
        repository_url: 'https://api.github.com/repos/' + targetRepo,
        labels: [{ name: 'bakery:review' }],
        assignees: [],
        sub_issues_summary: { total: 0 },
        parent_issue_url: 'https://api.github.com/repos/' + targetRepo + '/issues/1',
      }
    if (path.includes('/timeline?')) return reopened ? [{ event: 'reopened' }] : []
    if (path.endsWith('/branches/main')) return { commit: { sha: moved ? 'new' : main } }
    if (path.endsWith('/pulls/22'))
      return { state: 'closed', head: { sha: head }, base: { ref: 'main' }, merged: false }
    if (path.includes('/pulls?'))
      return [
        {
          merged_at: 'today',
          merge_commit_sha: main,
          base: { ref: 'main' },
          head: { ref: 'train/9', repo: { full_name: targetRepo } },
          body: manifest,
        },
      ]
    return { sha: main, parents: [{ sha: base }], commit: { message } }
  }
  assert.deepEqual(trainMembers(manifest), [{ number: 22, head }])
  await verifiedDelivery(proof, get, deliveryOpts)
  // Without trainBranchPattern configured, a non-merged closed PR fails closed.
  await assert.rejects(
    verifiedDelivery(proof, get, { repo: targetRepo, branch: 'main', requiredMainChecks: required }),
    /cannot prove delivery/,
  )
  assert.equal(
    (await completeDelivery(proof, get, async () => assert.fail('duplicate PATCH'), deliveryOpts)).state,
    'closed',
  )
  skipped = true
  await assert.rejects(
    completeDelivery(proof, get, async () => assert.fail('duplicate PATCH'), deliveryOpts),
    /delivery evidence/,
  )
  await assert.rejects(verifiedDelivery(proof, get, deliveryOpts))
  skipped = false
  moved = true
  await assert.rejects(verifiedDelivery(proof, get, deliveryOpts))
  moved = false
  reopened = true
  await assert.rejects(verifiedDelivery(proof, get, deliveryOpts))
  reopened = false
  message = manifest.replace(head, base)
  await assert.rejects(verifiedDelivery(proof, get, deliveryOpts))
})
