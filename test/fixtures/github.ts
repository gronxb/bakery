import { registerHooks } from 'node:module'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './auth.ts') return { url: import.meta.url, shortCircuit: true }
    return next(specifier, context)
  },
})

export const auth = async () => {
  const repairPrPath = join(process.env.HOME, 'repair-pr.json')
  if (existsSync(repairPrPath)) {
    const state = JSON.parse(readFileSync(repairPrPath, 'utf8'))
    if (state.authOverride) return state.authOverride
  }
  return { id: 'fixture' }
}
export function closeAuth() {}
const repo = process.env.BAKERY_COORDINATOR
const lifecycle = repo === 'acme/widget'
const file = join(process.env.HOME, 'issue')
const base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  main = 'c'.repeat(40)
function read() {
  return JSON.parse(readFileSync(file, 'utf8'))
}
function mutate(path: string, change: (item: any) => void) {
  if (!lifecycle || !['repos/' + repo + '/issues/1', 'repos/' + repo + '/issues/1/labels'].includes(path))
    throw Error('Unexpected mutation')
  const item = read()
  change(item)
  item.updated_at = String(Number(item.updated_at) + 1)
  writeFileSync(file, JSON.stringify(item))
}
export function createLabel(_, path, data) {
  mutate(path, (item) => item.labels.push({ name: data.labels[0] }))
}
export function removeStage(_, path, name) {
  if (existsSync(join(process.env.HOME, 'interrupt'))) throw Error('Interrupted label transition')
  mutate(path, (item) => (item.labels = item.labels.filter((l) => l.name !== name)))
}
export function patchStatus(_, path, status) {
  mutate(path, (item) => {
    if (status === 'Done') {
      item.state = 'closed'
      item.state_reason = 'completed'
    } else item.status = { name: status }
  })
}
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
if (lifecycle && !existsSync(file))
  writeFileSync(
    file,
    JSON.stringify({
      ...issue,
      updated_at: '1',
      status: { name: 'Todo' },
      parent_issue_url: 'https://api.github.com/repos/' + repo + '/issues/9',
      repository_url: 'https://api.github.com/repos/' + repo,
      labels: [{ name: 'bakery:ready' }, { name: 'area:docs' }],
    }),
  )
const pull = {
  number: 2,
  headRefOid: lifecycle ? head : 'head',
  baseRef: { target: { oid: lifecycle ? base : 'base' } },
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
    nodes: [{ number: 1, repository: { nameWithOwner: repo } }],
  },
}
export async function api(_, path: string, query = '') {
  const merged = existsSync(join(process.env.HOME, 'merged'))
  if (lifecycle) {
    if (path.includes('/issues?')) return read().state === 'open' ? [read()] : []
    if (path.endsWith('/issues/1')) return read()
    if (path === 'repos/' + repo) {
      if (
        existsSync(join(process.env.HOME, 'change-before-return')) &&
        read().labels.some((l) => l.name === 'bakery:running')
      )
        mutate('repos/' + repo + '/issues/1', (item) => (item.assignees = [{ login: 'other' }]))
      return { default_branch: 'main' }
    }
    if (path.endsWith('/branches/main')) return { commit: { sha: merged ? main : base } }
    if (path.endsWith('/commits/' + main)) return { sha: main, parents: [{ sha: base }] }
    if (path.endsWith('/pulls/2'))
      return {
        state: 'closed',
        head: { sha: head },
        base: { ref: 'main' },
        merged: true,
        merge_commit_sha: main,
      }
    if (path.includes('/actions/runs?'))
      return {
        total_count: 2,
        workflow_runs: ['.github/workflows/ci.yml', '.github/workflows/macos.yml'].map((wf, idx) => ({
          id: idx + 1,
          path: wf,
          event: 'push',
          head_branch: 'main',
          head_sha: merged ? main : base,
          status: 'completed',
          conclusion: 'success',
          html_url: 'https://ci/' + (idx + 1),
        })),
      }
    if (path.includes('/actions/runs/') && path.includes('/jobs'))
      return { total_count: 2, jobs: [{ id: 1 }] }
    if (path.includes('/check-runs?'))
      return {
        total_count: 3,
        check_runs: ['CI gate', 'macOS Host Suite', 'Core Engine Suite'].map((name) => ({
          name,
          conclusion: 'success',
        })),
      }
    if (query.includes('closedByPullRequestsReferences'))
      return {
        data: {
          repository: {
            issue: {
              closedByPullRequestsReferences: {
                totalCount: 1,
                nodes: [{ number: 2, headRefOid: head, repository: { nameWithOwner: repo } }],
              },
            },
            pullRequest: {
              headRefOid: head,
              files: { nodes: pull.files.nodes, pageInfo: { hasNextPage: false } },
            },
          },
        },
      }
    if (query.includes('defaultBranchRef'))
      return {
        data: {
          repository: {
            issues: { totalCount: 0 },
            pullRequests: { totalCount: 0 },
            defaultBranchRef: { target: { oid: main } },
          },
        },
      }
  }
  if (existsSync(join(process.env.HOME, 'offline'))) throw Error('Offline')
  const repairPrPath = join(process.env.HOME, 'repair-pr.json')
  if (existsSync(repairPrPath)) {
    const state = JSON.parse(readFileSync(repairPrPath, 'utf8'))
    const mutateToctouFile = join(process.env.HOME, 'repair-toctou-armed')
    if (path === 'repos/' + repo) return { default_branch: 'main' }
    if (path.endsWith('/branches/main')) {
      if (state.toctouMovedMain && existsSync(mutateToctouFile)) {
        return { commit: { sha: state.toctouMovedMain } }
      }
      return { commit: { sha: state.mainSha } }
    }
    if (path.includes('/actions/runs/') && path.includes('/jobs'))
      return { total_count: 2, jobs: [{ id: 1 }] }
    if (path.includes('/check-runs?')) {
      const mc = state.mainConclusion ?? 'failure'
      return {
        total_count: 1,
        check_runs: [
          mc === 'pending'
            ? { name: 'CI gate', status: 'in_progress', conclusion: null, html_url: 'https://ci/1' }
            : { name: 'CI gate', status: 'completed', conclusion: mc, html_url: 'https://ci/1' },
        ],
      }
    }
    if (path.includes('/status?')) return { total_count: 0, statuses: [] }
    if (path.includes('/actions/runs?')) return { total_count: 0, workflow_runs: [] }
    if (path.includes('/rules/branches/')) return []
    if (path.includes('/pulls?state=open')) return state.openPulls ?? []
    const prFilesMatch = path.match(/\/pulls\/(\d+)\/files/)
    if (prFilesMatch) {
      if (state.toctouAfterFiles) writeFileSync(mutateToctouFile, '1')
      const num = Number(prFilesMatch[1])
      if (state.pullFiles?.[num]) return state.pullFiles[num]
      return []
    }
    const prDetailMatch = path.match(/\/pulls\/(\d+)$/)
    if (prDetailMatch) {
      const num = Number(prDetailMatch[1])
      if (state.failPullDetail?.[num]) {
        throw Error(String(state.failPullDetail[num]))
      }
      if (state.toctouPrAfter && existsSync(mutateToctouFile)) {
        return state.toctouPrAfter
      }
      const found = state.pullDetails?.[num] ?? (state.openPulls ?? []).find((p: any) => p.number === num)
      if (found) return found
    }
    if (path.startsWith('repos/' + repo + '/compare/')) {
      const rawRange = path.slice(('repos/' + repo + '/compare/').length).split('?')[0]
      const range = decodeURIComponent(rawRange)
      if (state.compares?.[range]) return state.compares[range]
    }
    if (path === 'graphql') {
      if (query.includes('pullRequest(number:')) {
        return {
          data: {
            repository: {
              pullRequest: {
                closingIssuesReferences: {
                  nodes: state.gqlLinkedIssues ?? [],
                },
              },
            },
          },
        }
      }
      return {
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false },
              nodes: (state.openPulls ?? []).map((p: any) => {
                const filePaths: string[] = Array.isArray(p.filePaths) ? p.filePaths : []
                const labelNodes = Array.isArray(p.labels)
                  ? p.labels.map((l: any) => ({ name: typeof l === 'string' ? l : String(l?.name ?? '') }))
                  : []
                return {
                  number: p.number,
                  title: p.title ?? `PR #${p.number}`,
                  url: p.html_url ?? `https://github.com/${repo}/pull/${p.number}`,
                  author: { login: p.user?.login ?? 'org' },
                  isDraft: Boolean(p.draft),
                  headRefOid: p.head?.sha ?? 'd'.repeat(40),
                  baseRefOid: p.base?.sha ?? state.mainSha,
                  baseRefName: p.base?.ref ?? 'main',
                  headRefName: p.head?.ref ?? `feat/pr-${p.number}`,
                  isCrossRepository: false,
                  labels: { nodes: labelNodes },
                  reviewDecision: 'REVIEW_REQUIRED',
                  baseRef: { target: { oid: state.mainSha } },
                  mergeable: p.mergeable === false ? 'CONFLICTING' : 'MERGEABLE',
                  additions: 10,
                  deletions: 2,
                  updatedAt: '2026-12-31T00:00:00Z',
                  changedFiles: filePaths.length,
                  files: {
                    nodes: filePaths.map((fp) => ({ path: fp })),
                    pageInfo: { hasNextPage: false },
                  },
                  closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: p.head?.sha ?? 'd'.repeat(40),
                          committedDate: '2026-12-31T00:00:00Z',
                          statusCheckRollup: { state: 'SUCCESS', contexts: { pageInfo: { hasPreviousPage: false }, nodes: [] } },
                        },
                      },
                    ],
                  },
                }
              }),
            },
          },
        },
      }
    }
    if (path.includes('/labels?')) return [{ name: 'bakery:coordinator:' + 'a'.repeat(24) }]
    if (path.includes('/timeline?') || path.includes('/blocked_by?')) return []
    if (path.includes('/issues?')) return state.issues ?? []
    const m = path.match(/\/issues\/(\d+)$/)
    if (m) {
      const found = (state.issues ?? []).find((i: any) => i.number === Number(m[1]))
      if (found) return found
    }
  }
  const pullEditPath = join(process.env.HOME, 'pull-edit.json')
  if (existsSync(pullEditPath)) {
    const state = JSON.parse(readFileSync(pullEditPath, 'utf8'))
    if (path.startsWith('repos/' + repo + '/pulls/') && path.includes('/reviews')) {
      return state.reviews ?? []
    }
    if (path.startsWith('repos/' + repo + '/pulls/') && path.includes('/files')) {
      const m = path.match(/\/pulls\/(\d+)\/files/)
      const num = m ? Number(m[1]) : NaN
      if (state.mutateHeadAfterFiles && state.pulls?.[num]) {
        state.pulls[num] = {
          ...state.pulls[num],
          head: { ...state.pulls[num].head, sha: state.mutateHeadAfterFiles },
        }
        writeFileSync(pullEditPath, JSON.stringify(state))
      }
      if (state.pullFiles?.[num]) {
        const pageM = path.match(/[?&]page=(\d+)/)
        const page = pageM ? Number(pageM[1]) : 1
        const all = state.pullFiles[num]
        return all.slice((page - 1) * 100, page * 100)
      }
      return []
    }
    if (path.startsWith('repos/' + repo + '/pulls/')) {
      const num = Number(path.split('/').pop())
      if (state.pulls?.[num]) return state.pulls[num]
    }
    if (path.startsWith('repos/' + repo + '/compare/')) {
      const range = decodeURIComponent(path.slice(('repos/' + repo + '/compare/').length).split('?')[0])
      if (state.compares?.[range]) {
        const res = state.compares[range]
        if (state.mutateMainAfterCompare && range === state.mutateMainAfterCompare.range) {
          state.mainSha = state.mutateMainAfterCompare.newMainSha
          delete state.mutateMainAfterCompare
          writeFileSync(pullEditPath, JSON.stringify(state))
        }
        if (state.mutateHeadAfterCompare && range === state.mutateHeadAfterCompare.range) {
          const num = state.mutateHeadAfterCompare.number
          if (state.pulls?.[num]) {
            state.pulls[num] = {
              ...state.pulls[num],
              head: { ...state.pulls[num].head, sha: state.mutateHeadAfterCompare.newHead },
            }
          }
          delete state.mutateHeadAfterCompare
          writeFileSync(pullEditPath, JSON.stringify(state))
        }
        return res
      }
    }
    if (path.includes('/check-runs?') && state.checksBySha) {
      const m = path.match(/\/commits\/([^/]+)\/check-runs/)
      const sha = m ? decodeURIComponent(m[1]) : ''
      if (sha && state.checksBySha[sha]) {
        const list = state.checksBySha[sha]
        return { total_count: list.length, check_runs: list }
      }
    }
    if (path.includes('/actions/runs?')) {
      return { total_count: 0, workflow_runs: [] }
    }
    if (path.endsWith('/branches/main') && state.mainSha) return { commit: { sha: state.mainSha } }
  }
  if (path === 'graphql') {
    const nodes = !merged && existsSync(join(process.env.HOME, 'linked')) ? [pull] : []
    return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } } }
  }
  if (path.includes('/labels?')) return [{ name: 'bakery:coordinator:' + 'a'.repeat(24) }]
  if (existsSync(join(process.env.HOME, 'parallel'))) {
    const issues = [1, 2, 3, 4].map((number) => ({
      ...issue,
      number,
      body: issue.body.replace('docs', 'docs/' + number),
    }))
    if (path.includes('/issues?')) return issues
    const item = issues.find((item) => path.endsWith('/issues/' + item.number))
    if (item) return item
  }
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
