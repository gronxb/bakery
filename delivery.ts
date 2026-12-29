type Get = (path: string) => Promise<any>
type Check = { name: string; conclusion: string | null; html_url: string; id: number }
type Pull = {
  number: number
  title: string
  draft: boolean
  user: { login: string }
  html_url: string
  merged: boolean
  state: string
  head: { sha: string; ref: string; repo?: { full_name: string } }
  base: { ref: string; sha: string }
  merge_commit_sha: string
  labels: { name: string }[]
  mergeable: boolean | null
}

export async function checks(get: Get, root: string, sha: string) {
  const path = root + '/commits/' + sha
  const [runs, statuses] = await Promise.all([
    get(path + '/check-runs?filter=latest&per_page=100'),
    get(path + '/status?per_page=100'),
  ])
  const items = (runs.check_runs as Check[]).map((c) => ({
    name: c.name,
    result: c.conclusion || 'pending',
    url: c.html_url,
    id: c.id,
  }))
  for (const s of statuses.statuses)
    items.push({ name: s.context, result: s.state, url: s.target_url, id: s.id })
  const incomplete =
    runs.total_count > runs.check_runs.length || statuses.total_count > statuses.statuses.length
  const problems = items.filter((c) => !['success', 'skipped', 'neutral'].includes(c.result))
  const state =
    incomplete || !items.length
      ? 'unknown'
      : problems.some((c) => !['pending', 'cancelled'].includes(c.result))
        ? 'failed'
        : problems.some((c) => c.result === 'cancelled')
          ? 'cancelled'
          : problems.length
            ? 'pending'
            : items.some((c) => c.result === 'success')
              ? 'passed'
              : 'unknown'
  return { sha, state, problems, count: items.length }
}

type PullSummary = {
  number: number
  title: string
  url: string
  author: string
  draft: boolean
  head: string
  base: string
  target: string
  source: string | null
  labels: string[]
  files?: string[]
  issues: number[]
  ci: string
  review: string
  failedChecks: string[]
}

export function orderPulls(pulls: PullSummary[], branch: string) {
  const parents = new Set(pulls.map((p) => p.target).filter((b) => b !== branch))
  const ranked = pulls.map((p) => {
    const dependsOn =
      p.target === branch
        ? []
        : pulls.filter((q) => q.source === p.target && q.number !== p.number).map((q) => q.number)
    const blocker = parents.has(p.source)
    const failed = ['FAILURE', 'ERROR'].includes(p.ci)
    const changes = p.review === 'CHANGES_REQUESTED'
    const nextAction = failed
      ? 'Inspect checks'
      : changes
        ? 'Address feedback'
        : p.draft
          ? 'Finish draft'
          : dependsOn.length
            ? 'Check parent #' + dependsOn.join(', #')
            : p.target !== branch
              ? 'Verify target'
              : p.ci === 'PENDING' || p.ci === 'EXPECTED'
                ? 'Track checks'
                : p.ci !== 'SUCCESS'
                  ? 'Check CI evidence'
                  : p.review === 'APPROVED'
                    ? 'Verify integration'
                    : 'Review changes'
    return {
      ...p,
      dependsOn,
      blocker,
      nextAction,
      rank: blocker ? 0 : p.draft || dependsOn.length ? 3 : failed || changes ? 1 : 2,
    }
  })
  return ranked.sort((a, b) => a.rank - b.rank || b.number - a.number).map(({ rank, ...p }) => p)
}

export async function openPulls(
  get: Get,
  repo: string,
  query?: (fields: string, cursor?: string) => Promise<any>,
) {
  const pulls = new Map<number, PullSummary>()
  let cursor: string | undefined
  let truncated = false
  for (let page = 1; ; page++) {
    if (!query) {
      const batch: Pull[] = await get('repos/' + repo + '/pulls?state=open&per_page=100&page=' + page)
      if (batch.length) truncated = true
      for (const p of batch)
        pulls.set(p.number, {
          number: p.number,
          title: p.title,
          url: p.html_url,
          author: p.user?.login,
          draft: p.draft,
          head: p.head.sha,
          base: p.base.sha,
          target: p.base.ref,
          source: p.head.repo?.full_name.toLowerCase() === repo.toLowerCase() ? p.head.ref : null,
          labels: p.labels.map((l) => l.name),
          issues: [],
          failedChecks: [],
          ci: 'UNKNOWN',
          review: 'UNKNOWN',
        })
      if (batch.length < 100) break
      continue
    }
    const { pullRequests } = await query(
      `pullRequests(first:50,states:OPEN${cursor ? ',after:$cursor' : ''}){
      pageInfo{hasNextPage endCursor} nodes{
        number title url author{login} isDraft headRefOid baseRefOid baseRefName headRefName isCrossRepository
        labels(first:100){nodes{name}} reviewDecision
        changedFiles files(first:100){nodes{path} pageInfo{hasNextPage endCursor}}
        closingIssuesReferences(first:50){pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}
        commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(last:30){
          nodes{... on CheckRun{name conclusion} ... on StatusContext{context state}}
        }}}}}
      }}`,
      cursor,
    )
    for (const p of pullRequests.nodes) {
      const files: string[] = (p.files?.nodes ?? []).map((f) => f.path)
      let page = p.files?.pageInfo
      while (page?.hasNextPage) {
        const next = await query(
          `pullRequest(number:${p.number}){headRefOid baseRefOid files(first:100,after:$cursor){nodes{path} pageInfo{hasNextPage endCursor}}}`,
          page.endCursor,
        )
        const pr = next.pullRequest
        if (
          !pr?.files ||
          pr.headRefOid !== p.headRefOid ||
          pr.baseRefOid !== p.baseRefOid ||
          pr.files.pageInfo.endCursor === page.endCursor
        )
          throw Error('Pull request changed. Refresh before assigning work.')
        files.push(...pr.files.nodes.map((f) => f.path))
        page = pr.files.pageInfo
      }
      if (
        typeof p.changedFiles === 'number' &&
        (files.length !== p.changedFiles || new Set(files).size !== files.length)
      )
        truncated = true
      const commit = p.commits.nodes[0]?.commit
      if (p.closingIssuesReferences.pageInfo.hasNextPage) truncated = true
      pulls.set(p.number, {
        number: p.number,
        title: p.title,
        url: p.url,
        author: p.author?.login,
        draft: p.isDraft,
        files,
        head: p.headRefOid,
        base: p.baseRefOid,
        target: p.baseRefName,
        source: p.isCrossRepository ? null : p.headRefName,
        labels: p.labels.nodes.map((l) => l.name),
        issues: p.closingIssuesReferences.nodes
          .filter((i) => i.repository.nameWithOwner.toLowerCase() === repo.toLowerCase())
          .map((i) => i.number),
        ci: commit?.oid === p.headRefOid ? (commit?.statusCheckRollup?.state ?? 'UNKNOWN') : 'UNKNOWN',
        failedChecks:
          commit?.oid === p.headRefOid
            ? (commit?.statusCheckRollup?.contexts.nodes
                .filter((c) =>
                  ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(
                    c.conclusion ?? c.state,
                  ),
                )
                .map((c) => c.name ?? c.context) ?? [])
            : [],
        review: p.reviewDecision ?? 'UNKNOWN',
      })
    }
    if (!pullRequests.pageInfo.hasNextPage) break
    if (!pullRequests.pageInfo.endCursor || cursor === pullRequests.pageInfo.endCursor)
      throw Error('Refresh pull requests.')
    cursor = pullRequests.pageInfo.endCursor
  }
  return { rows: [...pulls.values()], truncated }
}

export async function overview(get: Get, repo: string, query?: Parameters<typeof openPulls>[2]) {
  const root = 'repos/' + repo
  const { default_branch: branch } = await get(root)
  const [base, pulls] = await Promise.all([
    get(root + '/branches/' + encodeURIComponent(branch)),
    openPulls(get, repo, query),
  ])
  const main = await checks(get, root, base.commit.sha)
  return { branch, main, truncated: pulls.truncated, pulls: orderPulls(pulls.rows, branch) }
}

export async function gate(get: Get, repo: string, number: number) {
  const root = 'repos/' + repo
  const path = root + '/pulls/' + number
  const [meta, pr]: [{ default_branch: string }, Pull] = await Promise.all([get(root), get(path)])
  const ref = root + '/branches/' + encodeURIComponent(meta.default_branch)
  const base = (await get(ref)).commit.sha
  const target = { branch: pr.base.ref, sha: pr.base.sha }
  const [main, head, reviews] = await Promise.all([
    checks(get, root, base),
    checks(get, root, pr.head.sha),
    get(path + '/reviews?per_page=100'),
  ])
  const latest = new Map<string, { state: string; commit_id: string }>()
  for (const r of reviews) {
    if (
      !r.user ||
      r.user.login === pr.user.login ||
      !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)
    )
      continue
    latest.set(r.user.login, r)
  }
  const decisions = [...latest.values()]
  const review =
    reviews.length === 100
      ? 'unknown'
      : decisions.some((r) => r.state === 'CHANGES_REQUESTED')
        ? 'changes_requested'
        : decisions.some((r) => r.state === 'APPROVED' && r.commit_id === pr.head.sha)
          ? 'approved_head'
          : 'needs_review'
  let included = false
  if (pr.merged && pr.merge_commit_sha) {
    const comparison = await get(root + '/compare/' + pr.merge_commit_sha + '...' + base + '?per_page=1')
    included = ['ahead', 'identical'].includes(comparison.status)
  }
  const [now, branch] = await Promise.all([get(path), get(ref)])
  const stale =
    now.head.sha !== head.sha ||
    branch.commit.sha !== base ||
    now.base.ref !== pr.base.ref ||
    now.base.sha !== target.sha ||
    (target.branch === meta.default_branch && !!target.sha && target.sha !== base) ||
    now.state !== pr.state ||
    now.draft !== pr.draft ||
    now.merged !== pr.merged
  const next = stale
    ? 'refresh'
    : pr.base.ref !== meta.default_branch
      ? 'check_target'
      : pr.merged
        ? !included
          ? 'verify_ancestry'
          : main.state === 'passed'
            ? 'verify_post_merge'
            : 'restore_main_ci'
        : pr.state !== 'open'
          ? 'closed'
          : main.state !== 'passed'
            ? main.state === 'pending' || main.state === 'unknown'
              ? 'inspect_main_ci'
              : 'restore_main_ci'
            : pr.draft
              ? 'finish_draft'
              : pr.mergeable !== true
                ? 'check_conflicts'
                : head.state !== 'passed'
                  ? 'inspect_head_checks'
                  : review !== 'approved_head'
                    ? 'request_review'
                    : 'verify_integration_on_current_base'
  return {
    number,
    target,
    main,
    head,
    review,
    next,
    stale,
    integration: 'unverified',
    included,
    canApprove: false,
    canMerge: false,
  }
}
