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
  head: { sha: string }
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

export async function overview(get: Get, repo: string) {
  const root = 'repos/' + repo
  const { default_branch: branch } = await get(root)
  const [base, pulls] = await Promise.all([
    get(root + '/branches/' + encodeURIComponent(branch)),
    get(root + '/pulls?state=open&base=' + encodeURIComponent(branch) + '&per_page=100'),
  ])
  const main = await checks(get, root, base.commit.sha)
  return {
    branch,
    main,
    truncated: pulls.length === 100,
    pulls: (pulls as Pull[]).map((p) => ({
      number: p.number,
      title: p.title,
      url: p.html_url,
      author: p.user.login,
      draft: p.draft,
      head: p.head.sha,
      labels: p.labels.map((l) => l.name),
    })),
  }
}

export async function gate(get: Get, repo: string, number: number) {
  const root = 'repos/' + repo
  const path = root + '/pulls/' + number
  const [meta, pr]: [{ default_branch: string }, Pull] = await Promise.all([get(root), get(path)])
  const ref = root + '/branches/' + encodeURIComponent(meta.default_branch)
  const base = (await get(ref)).commit.sha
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
