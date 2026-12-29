import { changeStatus, statusRepo, type Choice } from './src/issueStatus.ts'
import { row } from './src/mobileData.ts'
import { matchesTask, type TaskIdentity, type Claim } from './queue.ts'
import { isDeepStrictEqual } from 'node:util'
import { checks } from './delivery.ts'

type Get = (path: string) => Promise<any>
type Patch = (path: string, status: Choice) => Promise<unknown>
const root = 'repos/' + statusRepo

export function boundRead(get: Get, task: TaskIdentity): Get {
  if (!task) throw Error('Missing task identity. Reconcile the handoff.')
  return async (path) => {
    const raw = await get(path)
    if (
      path === root + '/issues/' + task.number &&
      (raw.pull_request ||
        raw.repository_url?.toLowerCase() !== 'https://api.github.com/' + root ||
        !matchesTask(row(raw), task))
    )
      throw Error('Issue scope, parent or assignment changed. Reconcile the handoff.')
    return raw
  }
}
export async function advance(claim: Claim, status: 'In progress' | 'In review', get: Get, patch: Patch) {
  get = boundRead(get, claim)
  const issue = row(await get(root + '/issues/' + claim.number))
  if (!issue.parent) return null
  const prior = status === 'In progress' ? 'Todo' : 'In progress'
  if (issue.githubStatus === status && issue.group !== 'Closed') return null
  if (
    issue.repo.toLowerCase() !== statusRepo ||
    claim.expires <= Date.now() ||
    !isDeepStrictEqual(claim.scope, issue.scope) ||
    issue.workflow !== (status === 'In progress' ? 'ready' : 'running') ||
    issue.owners.length ||
    issue.stage === 'Blocked' ||
    issue.group === 'Closed' ||
    issue.children ||
    (issue.githubStatus !== status && (issue.githubStatus !== prior || claim.revision !== issue.revision))
  )
    throw Error('Reconcile the issue before updating GitHub.')
  return changeStatus(
    {
      repo: statusRepo,
      number: claim.number,
      parent: issue.parent.url,
      revision: claim.revision,
      previous: prior,
      status,
    },
    get,
    patch,
  )
}

export function trainMembers(message: string) {
  return [...message.matchAll(/^\*\*#(\d+)\*\*[^\n]*\r?\nCommit: ([a-f0-9]{40})\r?$/gm)].map((m) => ({
    number: Number(m[1]),
    head: m[2],
  }))
}

export type DeliveryProof = {
  issue: number
  number: number
  head: string
  base: string
  main: string
  revision: string
}
export async function verifiedDelivery(proof: DeliveryProof, get: Get) {
  const { main, head, number, issue, base } = proof
  const [pr, landing, branch, ci, events] = await Promise.all([
    get(root + '/pulls/' + number),
    get(root + '/commits/' + main),
    get(root + '/branches/main'),
    checks(get, root, main),
    get(root + '/issues/' + issue + '/timeline?per_page=100'),
  ])
  if (
    pr.head.sha !== head ||
    pr.base.ref !== 'main' ||
    pr.state !== 'closed' ||
    branch.commit.sha !== main ||
    landing.sha !== main ||
    landing.parents[0]?.sha !== base ||
    ci.state !== 'passed' ||
    !ci.passed.includes('CI gate') ||
    !ci.passed.includes('Apple Host & iOS Simulator (macOS)') ||
    !ci.passed.includes('Signal Engine, Hermes Conformance & Rust Workspace (macOS)') ||
    events.length >= 100 ||
    events.some((e) => ['reopened', 'unassigned', 'assigned'].includes(e.event))
  )
    throw Error('Missing current base, Mac or delivery evidence.')
  if (pr.merged && pr.merge_commit_sha === main) return
  const members = trainMembers(landing.commit.message)
  const trains = await get(root + '/commits/' + main + '/pulls?per_page=100')
  if (
    trains.length !== 1 ||
    !trains[0].merged_at ||
    trains[0].merge_commit_sha !== main ||
    trains[0].head.repo?.full_name !== statusRepo ||
    !/^train\/\d+$/.test(trains[0].head.ref) ||
    trains[0].base.ref !== 'main' ||
    !members.some((m) => m.number === number && m.head === head) ||
    !isDeepStrictEqual(members, trainMembers(trains[0].body ?? ''))
  )
    throw Error('A closed PR alone cannot prove delivery.')
}

export async function completeDelivery(proof: DeliveryProof, get: Get, patch: Patch) {
  const { issue, revision } = proof
  const raw = await get(root + '/issues/' + issue)
  const current = row(raw)
  const closed = current.group === 'Closed' && current.stateReason === 'COMPLETED' && current.stage === 'Done'
  if (
    current.children ||
    (!['review', 'verified'].includes(current.workflow) &&
      !(current.labels.includes('bakery:verified') && current.labels.includes('bakery:review'))) ||
    current.owners.length ||
    (!closed &&
      (current.group === 'Closed' ||
        (current.parent && current.githubStatus !== 'In review') ||
        current.revision !== revision ||
        current.stage === 'Blocked'))
  )
    throw Error('Manual issue change. Reconcile before completion.')
  await verifiedDelivery(proof, get)
  if (!current.parent) return raw
  return changeStatus(
    {
      repo: statusRepo,
      number: issue,
      parent: current.parent.url,
      previous: 'In review',
      revision,
      status: 'Done',
    },
    get,
    closed
      ? async () => {
          throw Error('Issue reopened.')
        }
      : patch,
  )
}
