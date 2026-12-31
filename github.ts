import { api } from './auth.ts'
import {
  GitHubRateLimitError,
  GitHubTransientError,
  isTransientHttpFetchError,
  parseRetryAfterSeconds,
} from './installation.ts'
import { publicIssues } from './src/mobileData.ts'
export { GitHubRateLimitError, GitHubTransientError } from './installation.ts'
let retryAt = 0
export async function publicGet(path:string) {
  if(Date.now()<retryAt)
    throw new GitHubRateLimitError(
      'GitHub rate limit reached. Sign in to continue.',
      Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)),
    )
  let res: Response
  try {
    res = await fetch('https://api.github.com/' + path, {
      headers: { 'User-Agent': 'Bakery' },
      signal: AbortSignal.timeout(30000),
    })
  } catch (error) {
    if (isTransientHttpFetchError(error)) {
      throw new GitHubTransientError('GitHub API connection interrupted. Safe to retry.')
    }
    throw error
  }
  if (res.status===429 || res.status===403 && res.headers.get('X-RateLimit-Remaining')==='0') {
    const retrySec = parseRetryAfterSeconds(res.headers)
    retryAt = Math.max(Date.now()+60000, Number(res.headers.get('X-RateLimit-Reset'))*1000)
    throw new GitHubRateLimitError('GitHub rate limit reached. Sign in to continue.', retrySec)
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    throw new GitHubTransientError(
      'GitHub API temporarily unavailable (' + res.status + '). Safe to retry.',
      parseRetryAfterSeconds(res.headers) ?? 2,
    )
  }
  if (res.status===403) throw Error('Check repository access on GitHub.')
  if (!res.ok) throw Error('GitHub ' + res.status + ' · Check public access or rate limits')
  try {
    return await res.json()
  } catch (error) {
    if (isTransientHttpFetchError(error)) {
      throw new GitHubTransientError('GitHub API response interrupted. Safe to retry.')
    }
    throw error
  }
}

export function repository(repo: string, account?: string) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo)) throw Error('Expected owner/repo')
  const [owner, name] = repo.split('/')
  return async (fields: string, cursor?: string) => {
    const query =
      'query Bakery {repository(owner:' +
      JSON.stringify(owner) +
      ',name:' +
      JSON.stringify(name) +
      '){' +
      fields.replace('$cursor', JSON.stringify(cursor)) +
      '}}'
    const data = await api(account, 'graphql', query)
    if (Array.isArray(data.errors) && data.errors.length) {
      const rateLimited = data.errors.find(
        (e: { type?: string; message?: string }) =>
          e?.type === 'RATE_LIMITED' || (typeof e?.message === 'string' && /rate limit/i.test(e.message)),
      )
      if (rateLimited) throw new GitHubRateLimitError('GitHub GraphQL rate limit reached. Retry shortly.')
    }
    if (!data.data?.repository || data.errors) throw Error('Incomplete repository data')
    return data.data.repository
  }
}

export function issueNumber(n) {
  if (!Number.isSafeInteger(n) || n < 1) throw Error('Expected issue number')
  return n
}

const summary = `id number title url state stateReason status{name} updatedAt repository{nameWithOwner}
  parent{number url repository{nameWithOwner}} subIssues{totalCount}
  labels(first:100){nodes{name}} assignees(first:10){nodes{login}}`
export async function issues(repo, account, since?: string) {
  if (!account) return publicIssues(repo, publicGet)
  const query = repository(repo, account)
  const rows = []
  let cursor, count
  do {
    const filter = since ? 'filterBy:{states:[OPEN,CLOSED],since:' + JSON.stringify(since) + '}' : 'states:[OPEN,CLOSED]'
    const page = (
      await query(
        `issues(first:100,${filter}${cursor ? ',after:$cursor' : ''}){
      totalCount pageInfo{hasNextPage endCursor} nodes{${summary}}}`,
        cursor,
      )
    ).issues
    count ??= page.totalCount
    rows.push(...page.nodes)
    cursor = page.pageInfo.hasNextPage && page.pageInfo.endCursor
  } while (cursor)
  if (rows.length !== count || new Set(rows.map((r) => r.id)).size !== count)
    throw Error('Issues changed during sync. Refresh.')
  return rows
}

export async function parentSummaries(repo:string, account:string, numbers:number[]) {
  const query = repository(repo,account)
  const result = []
  for (let start=0;start<numbers.length;start+=40) {
    const parents = await query(numbers.slice(start,start+40).map(n=>`p${issueNumber(n)}:issue(number:${n}){${summary}}`).join(' '))
    result.push(...Object.values(parents).filter(Boolean))
  }
  return result
}

export async function detail(repo, number, account) {
  const data = await repository(
    repo,
    account,
  )(`
    defaultBranchRef{name target{...on Commit{oid statusCheckRollup{state}}}}
    issue(number:${issueNumber(number)}){
      ${summary} body comments(last:5){nodes{body url}}
      children:subIssues(first:100){nodes{${summary}}}
      closedByPullRequestsReferences(first:20,includeClosedPrs:true){
        totalCount nodes{number url state isDraft headRefOid baseRefOid mergeStateStatus reviewDecision mergeQueueEntry{position}
          baseRefName repository{nameWithOwner} mergeCommit{oid}
          commits(last:1){nodes{commit{statusCheckRollup{state}}}}}
      }
    }`)
  const i = data.issue
  if (!i) throw Error('Issue not found')
  const branch = data.defaultBranchRef
  const pulls = await Promise.all(
    i.closedByPullRequestsReferences.nodes.map(async (p) => {
      let included = null
      if (branch && p.mergeCommit && p.repository.nameWithOwner === i.repository.nameWithOwner) {
        try {
          const comparison = await api(
            account,
            `repos/${i.repository.nameWithOwner}/compare/${p.mergeCommit.oid}...${branch.target.oid}?per_page=1`,
          )
          included = ['ahead', 'identical'].includes(comparison.status)
        } catch {
          /* Inaccessible history stays unknown. */
        }
      }
      return {
        number: p.number,
        url: p.url,
        state: p.isDraft ? 'DRAFT' : p.state,
        headSha: p.headRefOid,
        baseSha: p.baseRefOid,
        mergeState: p.mergeStateStatus,
        base: p.baseRefName,
        review: p.reviewDecision,
        queue: p.mergeQueueEntry?.position,
        included,
        ci: p.commits.nodes[0]?.commit.statusCheckRollup?.state,
      }
    }),
  )
  return { issue: i, pulls, branch }
}
