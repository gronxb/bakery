import { createHash } from 'node:crypto'
import { bakeNative } from './bakeNative.ts'
import { gates, slotLabel, type candidates } from './candidates.ts'
import { checks } from './delivery.ts'
import { matchesTask } from './queue.ts'
import { row } from './src/mobileData.ts'
import { moveStage, type StageIO } from './stage.ts'

type Queue = ReturnType<typeof candidates>
type Landing = { number: number; landed: string; head: string }
type Acceptance = Landing & { count: number; evidence: string; issueDigest: string; revalidate?: boolean }
const root = 'repos/' + bakeNative

function proof(queue: Queue, input: Landing, agent: string) {
  const { number, landed, head } = input
  const items = queue.list().filter(c => c.claim.number === number && c.state === 'complete')
  const item = items[0]
  if (items.length !== 1 || item.landedSha !== landed || ![landed, head].every(s => /^[a-f0-9]{40}$/.test(s)))
    throw Error('Missing or ambiguous direct landing.')
  const batch = queue.batches().find(b => b.state === 'landed' && b.head === head &&
    b.candidateIds.includes(item.id) && b.commits[item.id] === landed)
  if (!batch || !batch.landedAt || batch.landedAt !== item.landedAt || batch.blockReason)
    throw Error('Missing exact landed batch.')
  const authors = new Set([...batch.authors, item.claim.owner].map(slotLabel))
  const passed = queue.receipts().filter(r => r.id === batch.id && r.head === head &&
    r.outcome === 'pass' && (r.count ?? 0) > 0 && r.evidence?.trim() && !authors.has(slotLabel(r.agent)))
  if (gates.some(g => !passed.some(r => r.gate === g)) || !passed.some(r => r.agent === agent))
    throw Error('Require all four gates and a participating independent verifier.')
  return item
}

function issueKey(raw: any, item: ReturnType<typeof proof>) {
  const ticket = row(raw)
  if (raw.pull_request || ticket.repo.toLowerCase() !== bakeNative || ticket.group !== 'Closed' ||
      ticket.stateReason !== 'COMPLETED' || ticket.stage !== 'Done' || !matchesTask(ticket, item.claim) ||
      !(Date.parse(raw.closed_at) >= item.landedAt! - 1000))
    throw Error('Closed issue does not match the delivered work.')
  return createHash('sha256').update(JSON.stringify([raw.title, raw.body, raw.closed_at])).digest('hex')
}

export async function acceptDirect(queue: Queue, input: Acceptance, agent: string, get: StageIO['get']) {
  const { number, landed, head, count, evidence } = input
  if (!Number.isSafeInteger(count) || count < 1 || !evidence.trim()) throw Error('Empty acceptance.')
  const raw = await get(root + '/issues/' + number)
  const item = proof(queue, input, agent)
  const issue = issueKey(raw, item)
  if (issue !== input.issueDigest) throw Error('Recheck the current acceptance criteria.')
  queue.recordAcceptance(item.id, { agent, count, evidence, issue, head, landed }, input.revalidate)
  return { number, landed, head, accepted: true }
}

async function ancestor(get: StageIO['get'], from: string, to: string) {
  if (from === to) return
  const result = await get(root + '/compare/' + from + '...' + to + '?per_page=1')
  if (result.status !== 'ahead' || result.merge_base_commit?.sha !== from)
    throw Error('Direct commit is outside the tested history.')
}

export async function verifyDirect(queue: Queue, input: Landing, io: StageIO) {
  const { number, landed, head } = input
  const receipt = queue.list().find(c => c.claim.number === number && c.landedSha === landed)?.acceptance
  if (!receipt || receipt.head !== head || receipt.landed !== landed || !receipt.evidence.trim() || !(receipt.count > 0))
    throw Error('Independent post-landing acceptance required.')
  const item = proof(queue, input, receipt.agent)
  const tip = async () => (await io.get(root + '/branches/main')).commit.sha
  const main = await tip()
  await Promise.all([ancestor(io.get, landed, head), ancestor(io.get, head, main)])
  async function confirmCI() {
    const [ci, runs] = await Promise.all([
      checks(io.get, root, head),
      io.get(root + '/actions/runs?event=push&branch=main&head_sha=' + head + '&per_page=100'),
    ])
    const required = ['.github/workflows/parity.yml', '.github/workflows/macos.yml']
    if (ci.state !== 'passed' || runs.total_count !== runs.workflow_runs.length ||
        !required.every(path => runs.workflow_runs.some(r => r.path === path)) ||
        !runs.workflow_runs.every(r => r.event === 'push' && r.head_branch === 'main' &&
          r.head_sha === head && r.status === 'completed' && r.conclusion === 'success'))
      throw Error('Successful main push CI required for the exact batch.')
  }
  await confirmCI()
  await moveStage(number, 'ready', 'verified', {
    ...io,
    async get(path) {
      const raw = await io.get(path)
      if (issueKey(raw, item) !== receipt.issue) throw Error('Accepted issue changed.')
      return raw
    },
    async guard() {
      await io.guard()
      await confirmCI()
      if (issueKey(await io.get(root + '/issues/' + number), item) !== receipt.issue)
        throw Error('Accepted issue changed.')
      if (await tip() !== main) throw Error('Refresh after main moved.')
      proof(queue, input, receipt.agent)
    },
  })
  return { number, landed, head, main, workflow: 'verified' }
}
