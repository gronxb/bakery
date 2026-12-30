import { createHash } from 'node:crypto'
import { bakeNative, REQUIRED_MAIN_WORKFLOWS } from './bakeNative.ts'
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
    const workflowRuns: {
      id?: number
      path?: string
      event?: string
      head_branch?: string
      head_sha?: string
      status?: string
      conclusion?: string | null
    }[] = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : []
    if (ci.state !== 'passed' || runs.total_count !== workflowRuns.length)
      throw Error('Successful main push CI required for the exact batch.')
    const winningRuns: typeof workflowRuns = []
    for (const path of REQUIRED_MAIN_WORKFLOWS) {
      const wfRuns = workflowRuns
        .filter((r) => r.path === path && r.event === 'push' && r.head_branch === 'main' && r.head_sha === head)
        .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
      const latest = wfRuns[0]
      if (!latest) throw Error(`Missing main push CI workflow ${path} for ${head.slice(0, 7)}.`)
      if (latest.status === 'completed' && latest.conclusion === 'cancelled') {
        throw Error(
          `Main push CI workflow ${path} run ${latest.id ?? 'unknown'} was cancelled for ${head.slice(0, 7)}; never mark verified without an approved rerun.`,
        )
      }
      if (latest.status !== 'completed' || latest.conclusion !== 'success') {
        throw Error('Successful main push CI required for the exact batch.')
      }
      winningRuns.push(latest)
    }
    const otherOk = workflowRuns.every((r) => {
      if (r.event !== 'push' || r.head_branch !== 'main' || r.head_sha !== head) return false
      if (r.status === 'completed' && r.conclusion === 'success') return true
      // Allow a superseded older cancelled attempt ONLY when a newer run for the exact same mandatory workflow succeeded.
      if (
        r.status === 'completed' &&
        r.conclusion === 'cancelled' &&
        REQUIRED_MAIN_WORKFLOWS.includes(r.path as (typeof REQUIRED_MAIN_WORKFLOWS)[number]) &&
        winningRuns.some((w) => w.path === r.path && Number(w.id ?? 0) > Number(r.id ?? 0))
      ) {
        return true
      }
      return false
    })
    if (!otherOk) throw Error('Successful main push CI required for the exact batch.')
    for (const latest of winningRuns) {
      if (!(typeof latest.id === 'number' && latest.id > 0)) {
        throw Error(
          `Missing numeric run ID for main push CI workflow ${latest.path} on ${head.slice(0, 7)}; cannot verify jobs > 0.`,
        )
      }
      const jobs = await io.get(root + '/actions/runs/' + latest.id + '/jobs?per_page=1')
      const totalJobs = Number(jobs?.total_count ?? (Array.isArray(jobs?.jobs) ? jobs.jobs.length : 0))
      if (!(totalJobs > 0)) {
        throw Error(
          `Main push CI workflow ${latest.path} run ${latest.id} had 0 jobs for ${head.slice(0, 7)}; cannot mark verified.`,
        )
      }
    }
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
