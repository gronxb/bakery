import { changeStatus, type Choice } from './src/issueStatus.ts'
import { row } from './src/mobileData.ts'
import { matchesTask, type TaskIdentity, type Claim } from './queue.ts'
import { isDeepStrictEqual } from 'node:util'
import { checks, partitionRequiredMainChecks } from './delivery.ts'
import { normalizeRepoSlug, repoPolicy } from './repoPolicy.ts'

type Get = (path: string) => Promise<any>
type Patch = (path: string, status: Choice) => Promise<unknown>

export type DeliveryOptions = {
  repo: string
  branch?: string
  requiredMainChecks?: readonly string[]
  trainBranchPattern?: string
}

export function boundRead(repo: string, get: Get, task: TaskIdentity): Get {
  if (!task) throw Error('Missing task identity. Reconcile the handoff.')
  const targetRepo = normalizeRepoSlug(repo)
  const root = 'repos/' + targetRepo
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

export async function advance(
  repo: string,
  claim: Claim,
  status: 'In progress' | 'In review',
  get: Get,
  patch: Patch,
) {
  const targetRepo = normalizeRepoSlug(repo)
  const root = 'repos/' + targetRepo
  get = boundRead(targetRepo, get, claim)
  const issue = row(await get(root + '/issues/' + claim.number))
  if (!issue.parent) return null
  const prior = status === 'In progress' ? 'Todo' : 'In progress'
  if (issue.githubStatus === status && issue.group !== 'Closed') return null
  if (
    issue.repo.toLowerCase() !== targetRepo ||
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
      repo: targetRepo,
      number: claim.number,
      parent: issue.parent.url,
      revision: claim.revision,
      previous: prior,
      status,
    },
    get,
    patch,
    { allowedRepos: [targetRepo] },
  )
}

export function trainMembers(message: string) {
  return [...message.matchAll(/^\*\*#(\d+)\*\*[^\n]*\r?\nCommit: ([a-f0-9]{40})\r?$/gm)].map((m) => ({
    number: Number(m[1]),
    head: m[2],
  }))
}

export type DeliveryProof = {
  repo?: string
  issue: number
  number: number
  head: string
  base: string
  main: string
  revision: string
}

export async function verifiedDelivery(proof: DeliveryProof, get: Get, options?: DeliveryOptions) {
  const { main, head, number, issue, base } = proof
  const targetRepo = normalizeRepoSlug(options?.repo ?? proof.repo ?? '')
  const policy = repoPolicy(targetRepo)
  const branchName = options?.branch ?? policy.branch ?? 'main'
  const requiredChecks = options?.requiredMainChecks ?? policy.requiredMainChecks ?? []
  const trainPattern = options?.trainBranchPattern ?? policy.trainBranchPattern
  const root = 'repos/' + targetRepo
  const [pr, landing, branch, ci, events] = await Promise.all([
    get(root + '/pulls/' + number),
    get(root + '/commits/' + main),
    get(root + '/branches/' + encodeURIComponent(branchName)),
    checks(get, root, main, { defaultBranch: { repo: targetRepo, branch: branchName } }),
    get(root + '/issues/' + issue + '/timeline?per_page=100'),
  ])
  let unresolvedRequiredChecks = requiredChecks.filter((name) => !(ci.passed ?? []).includes(name))
  if (
    unresolvedRequiredChecks.length > 0 &&
    (ci.skippedChecks ?? []).some((sc) => unresolvedRequiredChecks.includes(sc.name))
  ) {
    try {
      const runs = await get(
        root +
          '/actions/runs?event=push&branch=' +
          encodeURIComponent(branchName) +
          '&head_sha=' +
          main +
          '&per_page=100',
      )
      const workflowRuns = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : []
      if (runs?.total_count === workflowRuns.length) {
        unresolvedRequiredChecks = partitionRequiredMainChecks({
          repo: targetRepo,
          branch: branchName,
          sha: main,
          requiredChecks,
          passed: ci.passed ?? [],
          problems: ci.problems,
          skippedChecks: ci.skippedChecks,
          workflowRuns,
        }).missingRequiredChecks
      }
    } catch {
      // Fail closed: keep unresolvedRequiredChecks intact on transient workflow-run lookup errors.
    }
  }
  if (
    pr.head.sha !== head ||
    pr.base.ref !== branchName ||
    pr.state !== 'closed' ||
    branch.commit.sha !== main ||
    landing.sha !== main ||
    landing.parents[0]?.sha !== base ||
    ci.state !== 'passed' ||
    unresolvedRequiredChecks.length > 0 ||
    events.length >= 100 ||
    events.some((e) => ['reopened', 'unassigned', 'assigned'].includes(e.event))
  )
    throw Error('Missing current base, required CI or delivery evidence.')
  if (pr.merged && pr.merge_commit_sha === main) return
  if (!trainPattern) throw Error('A closed PR alone cannot prove delivery.')
  let trainRe: RegExp
  try {
    trainRe = new RegExp(trainPattern)
  } catch {
    throw Error('Invalid train branch policy.')
  }
  const members = trainMembers(landing.commit.message)
  const trains = await get(root + '/commits/' + main + '/pulls?per_page=100')
  if (
    trains.length !== 1 ||
    !trains[0].merged_at ||
    trains[0].merge_commit_sha !== main ||
    trains[0].head.repo?.full_name?.toLowerCase() !== targetRepo ||
    !trainRe.test(trains[0].head.ref) ||
    trains[0].base.ref !== branchName ||
    !members.some((m) => m.number === number && m.head === head) ||
    !isDeepStrictEqual(members, trainMembers(trains[0].body ?? ''))
  )
    throw Error('A closed PR alone cannot prove delivery.')
}

export async function completeDelivery(proof: DeliveryProof, get: Get, patch: Patch, options?: DeliveryOptions) {
  const { issue, revision } = proof
  const targetRepo = normalizeRepoSlug(options?.repo ?? proof.repo ?? '')
  const root = 'repos/' + targetRepo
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
  await verifiedDelivery(proof, get, { ...options, repo: targetRepo })
  if (!current.parent) return raw
  return changeStatus(
    {
      repo: targetRepo,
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
    { allowedRepos: [targetRepo] },
  )
}
