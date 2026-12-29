import { issues, detail, publicGet } from './github.mjs'

import { api } from './auth.mjs'
import { installedRepos, pull } from './src/mobileData.mjs'
import { ticket } from './src/issues.mjs'
export { ticket, search } from './src/issues.mjs'

export function checkRevision(row, expected) {
  if (expected && expected !== row.revision) throw Error('Conflict. Reload the issue.')
}

export async function read(action, { repo, number, account }) {
  if (action === 'repos') return account ? installedRepos((path) => api(account, path)) : []
  if (action === 'search') return (await issues(repo, account)).map(ticket)
  if (action !== 'get') throw Error('Unknown operation')
  if (!account) return pull(repo, number, publicGet, false)
  let result
  try {
    result = await detail(repo, number, account)
  } catch (error) {
    // Issue-only installations may lack access to PR or commit fields.
    if (error.message !== 'Incomplete repository data') throw error
    return pull(repo, number, (path) => api(account, path), true)
  }
  const { issue, pulls, branch } = result
  return {
    ...ticket(issue),
    body: issue.body,
    comments: issue.comments.nodes,
    items: issue.children.nodes.map(ticket),
    pulls,
    pullCount: issue.closedByPullRequestsReferences.totalCount,
    branch,
  }
}
