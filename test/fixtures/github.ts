import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './auth.ts') return { url: import.meta.url, shortCircuit: true }
    return next(specifier, context)
  },
})

export const auth = async () => ({ id: 'fixture' })
export function closeAuth() {}
export function createLabel() {
  throw Error('Unexpected mutation')
}
export const patchStatus = createLabel
const issue = {
  number: 1,
  title: 'Add docs',
  state: 'open',
  updated_at: 'r1',
  repository_url: 'https://api.github.com/repos/org/repo',
  labels: [{ name: 'bakery:ready' }],
  assignees: [],
  sub_issues_summary: { total: 0 },
  body: '```bakery\n{"paths":["docs"]}\n```',
}
const pull = {
  number: 2,
  headRefOid: 'head',
  baseRefOid: 'base',
  headRefName: 'docs',
  baseRefName: 'main',
  commits: { nodes: [] },
  labels: { nodes: [] },
  additions: 2,
  deletions: 0,
  changedFiles: 1,
  files: { nodes: [{ path: 'docs/a.md' }] },
  closingIssuesReferences: {
    pageInfo: { hasNextPage: false },
    nodes: [{ number: 1, repository: { nameWithOwner: 'org/repo' } }],
  },
}
export async function api(_, path: string) {
  if (existsSync(join(process.env.HOME, 'offline'))) throw Error('Offline')
  if (path === 'graphql') {
    const nodes = existsSync(join(process.env.HOME, 'linked')) ? [pull] : []
    return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } } }
  }
  if (path.includes('/labels?')) return [{ name: 'bakery:coordinator:' + 'a'.repeat(24) }]
  if (path.includes('/issues?')) return [issue]
  if (path.endsWith('/issues/1')) return issue
  if (path.includes('/timeline?') || path.includes('/blocked_by?')) return []
  if (path === 'repos/org/repo') return { default_branch: 'main' }
  if (path.endsWith('/branches/main')) return { commit: { sha: 'base' } }
  if (path.includes('/check-runs?'))
    return { total_count: 1, check_runs: [{ name: 'unit', conclusion: 'success' }] }
  if (path.includes('/status?')) return { total_count: 0, statuses: [] }
  throw Error('Unexpected read ' + path)
}
