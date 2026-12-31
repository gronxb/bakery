import { normalizeRepoSlug } from './repoPolicy.ts'
import { row } from './src/mobileData.ts'
import { stages } from './src/workflow.ts'
import { matchesTask, type Claim } from './queue.ts'

type Stage = (typeof stages)[number]
export type StageIO = {
  get: (path: string) => Promise<any>
  guard: () => Promise<void>
  add: (path: string, label: string) => Promise<unknown>
  remove: (path: string, label: string) => Promise<unknown>
}

export async function moveStage(repo: string, number: number, from: Stage, to: Stage, io: StageIO, claim?: Claim) {
  const targetRepo = normalizeRepoSlug(repo)
  const path = 'repos/' + targetRepo + '/issues/' + number
  const previous = 'bakery:' + from
  const target = 'bakery:' + to
  async function inspect() {
    const raw = await io.get(path)
    const issue = row(raw)
    const names = issue.labels.map((l) => l.toLowerCase())
    const current = stages.map((s) => 'bakery:' + s).filter((s) => names.includes(s))
    if (
      raw.pull_request ||
      issue.repo.toLowerCase() !== targetRepo ||
      issue.number !== number ||
      !current.length ||
      current.some((s) => s !== previous && s !== target) ||
      names.some((n) => /^(status:\s*)?blocked$/.test(n)) ||
      issue.owners.length ||
      issue.children ||
      names.filter((n) => n.startsWith('bakery:assign:')).length > 1 ||
      (claim && (claim.number !== number || claim.expires <= Date.now() || !matchesTask(issue, claim))) ||
      (issue.group === 'Closed' && (to !== 'verified' || issue.stateReason !== 'COMPLETED')) ||
      (issue.parent &&
        (to === 'verified'
          ? issue.group !== 'Closed'
          : issue.githubStatus !== (to === 'running' ? 'In progress' : 'In review')))
    )
      throw Error('Issue changed. Reconcile the workflow on GitHub.')
    return { raw, current }
  }
  let state = await inspect()
  if (!state.current.includes(target)) {
    await io.guard()
    await io.add(path + '/labels', target)
    state = await inspect()
  }
  if (!state.current.includes(target)) throw Error('Workflow label was not confirmed.')
  if (state.current.includes(previous)) {
    await io.guard()
    await io.remove(path + '/labels', previous)
    state = await inspect()
  }
  if (state.current.length !== 1 || state.current[0] !== target)
    throw Error('Refresh the workflow before continuing.')
  return state.raw
}
