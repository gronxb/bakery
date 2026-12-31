export const choices = ['Draft', 'Backlog', 'Todo', 'In progress', 'In review', 'Done'] as const
export type Choice = typeof choices[number]
export type StatusChange = {
  repo: string
  number: number
  parent: string
  revision: string
  previous: string
  status: Choice
}
const repoSlugRe = /^[\w-]+\/[\w.-]+$/
export function payload(status: Choice) {
  if (!choices.includes(status)) throw Error('Unsupported status')
  return status === 'Done' ? { state: 'closed', state_reason: 'completed' } : { status }
}

const pending = new Set<string>()
export async function changeStatus(
  change: StatusChange,
  read: (path: string) => Promise<any>,
  patch: (path: string, status: Choice) => Promise<unknown>,
  options?: { allowedRepos?: readonly string[] | boolean },
) {
  const { number, parent, revision, previous, status } = change
  const repo = change.repo?.trim().toLowerCase()
  const allowed = options?.allowedRepos
  const isAllowed =
    allowed === undefined || allowed === true
      ? true
      : Array.isArray(allowed)
        ? allowed.some((r) => r.trim().toLowerCase() === repo)
        : false
  if (
    !repo ||
    !repoSlugRe.test(repo) ||
    repo.includes('..') ||
    !isAllowed ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !revision ||
    !parent ||
    !choices.includes(status)
  )
    throw Error('Invalid sub-issue change.')
  const path = 'repos/' + repo + '/issues/' + number
  if (pending.has(path)) throw Error('This sub-issue is already being updated.')
  pending.add(path)
  try {
    const current = await read(path)
    const expected = 'https://api.github.com/repos/' + repo
    if (
      current.number !== number ||
      current.repository_url?.toLowerCase() !== expected ||
      current.pull_request ||
      current.parent_issue_url !== parent.replace('https://github.com/', 'https://api.github.com/repos/') ||
      current.sub_issues_summary?.total !== 0
    )
      throw Error('Refresh the sub-issue and check its parent.')
    const matches = (i) =>
      status === 'Done'
        ? i.state === 'closed' && i.state_reason === 'completed'
        : i.state === 'open' && i.status?.name === status
    if (matches(current)) return current
    if (current.state !== 'open' || current.updated_at !== revision || current.status?.name !== previous)
      throw Error('GitHub changed. Refresh the sub-issue before trying again.')
    await patch(path, status)
    const updated = await read(path)
    if (!matches(updated) || updated.parent_issue_url !== current.parent_issue_url)
      throw Error('Status not confirmed. Refresh before retrying.')
    return updated
  } finally {
    pending.delete(path)
  }
}
