import { profile } from './triage.ts'
import {
  bakeNative,
  checkFields,
  policyGateMessageKind,
  REQUIRED_MAIN_WORKFLOWS,
  REQUIRED_PR_CHECKS,
  trainAction,
  trainSignal,
  type Signal,
} from './bakeNative.ts'
type Get = (path: string) => Promise<any>
type Check = { name: string; conclusion: string | null; html_url: string; id: number; app?: { slug?: string } }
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
  const items: {
    kind: 'check_run' | 'status' | 'workflow'
    name: string
    result: string
    url: string
    id: number
    app?: string
  }[] = (runs.check_runs as Check[]).map((c) => ({
    kind: 'check_run',
    name: c.name,
    result: c.conclusion || 'pending',
    url: c.html_url,
    id: c.id,
    ...(c.app?.slug ? { app: c.app.slug } : {}),
  }))
  for (const s of statuses.statuses)
    items.push({ kind: 'status', name: s.context, result: s.state, url: s.target_url, id: s.id })
  const incomplete =
    runs.total_count > runs.check_runs.length || statuses.total_count > statuses.statuses.length
  const problems = items.filter((c) => !['success', 'skipped', 'neutral'].includes(c.result))
  const state =
    incomplete || !items.length
      ? 'unknown'
      : problems.some((c) => !['pending', 'cancelled', 'action_required'].includes(c.result))
        ? 'failed'
        : problems.some((c) => c.result === 'action_required')
          ? 'action_required'
          : problems.some((c) => c.result === 'cancelled')
            ? 'cancelled'
            : problems.length
              ? 'pending'
              : items.some((c) => c.result === 'success')
                ? 'passed'
                : 'unknown'
  return {
    sha,
    state,
    problems,
    count: items.length,
    incomplete,
    passed: items.filter((c) => c.result === 'success').map((c) => c.name),
  } as {
    sha: string
    state: string
    problems: typeof problems
    count: number
    incomplete?: boolean
    passed?: string[]
  }
}

// Single source of truth for default-branch CI shared by the main board, PR gate, and single merge writer.
// For BakeNative main, also verifies that both mandatory push workflows (parity.yml, macos.yml) exist and succeeded
// so a fast external check (e.g. docs preview) can never mask queued/unspawned push workflow jobs as passed.
export async function mainChecks(get: Get, root: string, sha: string, repo: string, branch: string) {
  const base = await checks(get, root, sha)
  if (repo.toLowerCase() !== bakeNative || branch !== 'main') return base
  const runs = await get(root + '/actions/runs?event=push&branch=main&head_sha=' + sha + '&per_page=100')
  const workflowRuns: {
    id?: number
    run_number?: number
    path?: string
    event?: string
    head_branch?: string
    head_sha?: string
    status?: string
    conclusion?: string | null
    html_url?: string
  }[] = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : []
  const truncated = Number(runs?.total_count ?? workflowRuns.length) > workflowRuns.length
  const extraProblems: typeof base.problems = []
  for (const wf of REQUIRED_MAIN_WORKFLOWS) {
    const matching = workflowRuns
      .filter((r) => r.path === wf && r.event === 'push' && r.head_branch === 'main' && r.head_sha === sha)
      .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
    const latest = matching[0]
    if (!latest) {
      extraProblems.push({ kind: 'workflow', name: wf, result: 'pending', url: '', id: 0 })
      continue
    }
    const result = latest.status !== 'completed' ? 'pending' : latest.conclusion || 'pending'
    // Match direct.ts strictness: mandatory push workflows must finish with conclusion === 'success'.
    if (result !== 'success') {
      extraProblems.push({
        kind: 'workflow',
        name: wf,
        result,
        url: latest.html_url || '',
        id: Number(latest.id ?? 0),
      })
    }
  }
  const problems = [...base.problems, ...extraProblems]
  const state =
    truncated || base.incomplete
      ? 'unknown'
      : problems.some((c) => !['pending', 'cancelled', 'action_required'].includes(c.result))
        ? 'failed'
        : problems.some((c) => c.result === 'action_required')
          ? 'action_required'
          : problems.some((c) => c.result === 'cancelled')
            ? 'cancelled'
            : problems.length
              ? 'pending'
              : base.state === 'passed'
                ? 'passed'
                : 'unknown'
  return { ...base, state, problems }
}

export async function branchTip(get: Get, root: string, branch: string): Promise<string> {
  const ref = await get(root + '/branches/' + encodeURIComponent(branch))
  const sha = ref?.commit?.sha
  if (!sha) throw Error('Target branch missing. Refresh before continuing.')
  return sha
}

export type PullSummary = {
  profile?: ReturnType<typeof profile>
  updatedAt?: string
  headAt?: string
  train?: Signal
  mergeable?: string
  number: number
  title: string
  url: string
  author: string
  draft: boolean
  head: string
  base: string
  prBaseSha?: string
  target: string
  source: string | null
  labels: string[]
  files?: string[]
  issues: number[]
  ci: string
  review: string
  failedChecks: string[]
}

export function orderPulls(pulls: PullSummary[], branch: string, main?: string) {
  const touched = new Map<string, number[]>()
  for (const p of pulls) {
    if (p.labels.includes('queue: waiting')) continue
    for (const file of p.files ?? []) {
      const others = touched.get(file) ?? []
      others.push(p.number)
      touched.set(file, others)
    }
  }
  const parents = new Set(pulls.map((p) => p.target).filter((b) => b !== branch))
  const ranked = pulls.map((p) => {
    const dependsOn =
      p.target === branch
        ? []
        : pulls.filter((q) => q.source === p.target && q.number !== p.number).map((q) => q.number)
    const blocker = parents.has(p.source)
    const failed = ['FAILURE', 'ERROR'].includes(p.ci)
    const changes = p.review === 'CHANGES_REQUESTED'
    const advice = p.train && trainAction(p.train, p.labels, p.mergeable, p.review)
    const action = p.labels.includes('queue: waiting') ? 'Parked' : advice
      ? p.target !== branch && (advice === 'Request independent queue approval' || advice === 'Verify approval on head')
        ? dependsOn.length ? 'Check parent #' + dependsOn.join(', #') : 'Verify target'
        : advice
      : failed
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
    const overlaps = [...new Set((p.files ?? []).flatMap(file => touched.get(file) ?? []))].filter(n => n !== p.number)
    const moved = !!main && p.target === branch && p.base !== main
    const nextAction = action === 'Parked' ? action : moved ? 'Refresh target' : action === 'Request independent queue approval' && p.profile?.risk === 'Sensitive'
      ? 'Verify impact before approval' : action
    const age = Date.parse(p.headAt ?? p.updatedAt)
    const waitingHours = Number.isFinite(age) ? Math.max(0, Math.floor((Date.now()-age)/3600000)) : null
    const rank = !p.train ? (blocker ? 0 : p.draft || dependsOn.length ? 3 : failed || changes ? 1 : 2)
      : action === 'Parked' ? 9 : moved || blocker || (overlaps.length && p.mergeable === 'CONFLICTING') ? 0 : action === 'Verify approval on head' ? 1
      : action === 'Request independent queue approval' ? 2 : action === 'Track checks' ? 5 : 3
    return {
      ...p,
      dependsOn,
      overlaps,
      waitingHours,
      blocker,
      nextAction,
      rank,
      weight: !p.train ? 0 : waitingHours >= 12 ? -1 :
        p.profile?.size === 'S' && p.profile.risk === 'Low risk' ? 0 : 1,
    }
  })
  return ranked.sort((a, b) => a.rank - b.rank || a.weight - b.weight || (a.train && b.train && a.weight === -1 ? b.waitingHours - a.waitingHours : 0) ||
    (a.train && b.train ? a.number - b.number : b.number - a.number)).map(({ rank, weight, ...p }) => p)
}

export async function openPulls(
  get: Get,
  repo: string,
  query?: (fields: string, cursor?: string) => Promise<any>,
) {
  const native = repo.toLowerCase() === bakeNative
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
        labels(first:100){nodes{name}} reviewDecision baseRef{target{oid}} ${native ? 'mergeable' : ''}
        additions deletions updatedAt changedFiles files(first:100){nodes{path} pageInfo{hasNextPage endCursor}}
        closingIssuesReferences(first:50){pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}
        commits(last:1){nodes{commit{oid committedDate statusCheckRollup{state contexts(last:100){
          pageInfo{hasPreviousPage}
          nodes{... on CheckRun{name conclusion ${native ? checkFields : ''}} ... on StatusContext{context state ${native ? 'description' : ''}}}
        }}}}}
      }}`,
      cursor,
    )
    const extraFiles = new Map<number, string[]>()
    await Promise.all(
      pullRequests.nodes
        .filter((p) => p.files?.pageInfo?.hasNextPage)
        .map(async (p) => {
          const more: string[] = []
          let page = p.files.pageInfo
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
            more.push(...pr.files.nodes.map((f) => f.path))
            page = pr.files.pageInfo
          }
          extraFiles.set(p.number, more)
        }),
    )
    for (const p of pullRequests.nodes) {
      const files: string[] = [...(p.files?.nodes ?? []).map((f) => f.path), ...(extraFiles.get(p.number) ?? [])]
      if (
        typeof p.changedFiles === 'number' &&
        (files.length !== p.changedFiles || new Set(files).size !== files.length)
      )
        truncated = true
      const commit = p.commits.nodes[0]?.commit
      const contexts = commit?.statusCheckRollup?.contexts
      const train = native && commit?.oid === p.headRefOid && contexts && !p.headRefName.startsWith('train/')
        ? trainSignal(contexts.nodes, !contexts.pageInfo.hasPreviousPage, p.headRefName) : undefined
      if (p.closingIssuesReferences.pageInfo.hasNextPage) truncated = true
      pulls.set(p.number, {
        number: p.number,
        title: p.title,
        url: p.url,
        updatedAt: p.updatedAt,
        headAt: commit?.committedDate,
        profile: files.length === p.changedFiles && Number.isSafeInteger(p.additions + p.deletions)
          ? profile(files, p.additions + p.deletions) : undefined,
        ...(train ? { train, mergeable: p.mergeable } : {}),
        author: p.author?.login,
        draft: p.isDraft,
        files,
        head: p.headRefOid,
        base: p.baseRef?.target?.oid ?? p.baseRefOid,
        prBaseSha: p.baseRefOid,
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
  const [baseSha, pulls] = await Promise.all([
    branchTip(get, root, branch),
    openPulls(get, repo, query),
  ])
  const main = await mainChecks(get, root, baseSha, repo, branch)
  if (query && repo.toLowerCase() === bakeNative) {
    const currentSha = await branchTip(get, root, branch)
    if (currentSha !== main.sha) throw Error('Default branch moved during sync. Refresh before assigning work.')
  }
  return { branch, main, truncated: pulls.truncated, pulls: orderPulls(pulls.rows, branch, repo.toLowerCase() === bakeNative ? main.sha : undefined) }
}

export async function gate(get: Get, repo: string, number: number, query?: Parameters<typeof openPulls>[2]) {
  const root = 'repos/' + repo
  const path = root + '/pulls/' + number
  const [meta, pr]: [{ default_branch: string }, Pull] = await Promise.all([get(root), get(path)])
  const base = await branchTip(get, root, meta.default_branch)
  const targetSha =
    pr.base.ref === meta.default_branch ? base : await branchTip(get, root, pr.base.ref)
  const target = { branch: pr.base.ref, sha: targetSha, prBaseSha: pr.base.sha }
  const [main, head, reviews] = await Promise.all([
    mainChecks(get, root, base, repo, meta.default_branch),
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
  let train: Signal | undefined
  let confirmed = false
  if (repo === bakeNative && query && pr.state === 'open' && !pr.head.ref.startsWith('train/')) {
    const { pullRequest } = await query(`pullRequest(number:${number}){commits(last:1){nodes{commit{oid
      statusCheckRollup{contexts(last:100){pageInfo{hasPreviousPage} nodes{
        ... on CheckRun{name conclusion ${checkFields}} ... on StatusContext{context state description}
      }}}}}}}`)
    const commit = pullRequest?.commits.nodes[0]?.commit
    const contexts = commit?.statusCheckRollup?.contexts
    if (commit?.oid === head.sha && contexts) {
      train = trainSignal(contexts.nodes, !contexts.pageInfo.hasPreviousPage, pr.head.ref)
      const passed = contexts.nodes.filter(c => c.name && c.conclusion === 'SUCCESS')
      confirmed = passed.length > 0 && passed.every(c => head.passed.includes(c.name))
    }
  }
  if (train && train.fast === 'passed') {
    const gates = head.problems.filter(
      (c) => c.kind === 'check_run' && c.name === 'CI gate' && c.result === 'failure',
    )
    const verifiedGates = new Map<number, 'fast' | 'full'>()
    const verifiedRuns = [...(train.policyGateRuns ?? [])]
    for (const run of verifiedRuns) {
      if (typeof run.checkRunId === 'number') verifiedGates.set(run.checkRunId, run.kind)
    }
    // GitHub GraphQL statusCheckRollup deduplicates same-named check runs across workflow suites
    // (e.g. fast PR run + full CI run on the same head). Verify every additional REST CI gate
    // check run directly via its GitHub Actions app slug and /check-runs/{id}/annotations.
    const extraGates = gates.filter((g) => typeof g.id === 'number' && !verifiedGates.has(g.id))
    if (extraGates.length) {
      await Promise.all(
        extraGates.map(async (g) => {
          if (g.app !== 'github-actions') return
          try {
            const notes = await get(root + '/check-runs/' + g.id + '/annotations?per_page=50')
            if (!Array.isArray(notes) || notes.length >= 50) return
            const kind = policyGateMessageKind(
              notes.map((n: { message?: unknown }) => (typeof n?.message === 'string' ? n.message : '')),
            )
            if (kind) {
              verifiedGates.set(g.id, kind)
              verifiedRuns.push({ kind, checkRunId: g.id, workflowRunId: null, workflow: null })
            }
          } catch {
            // Fail closed if annotations cannot be read.
          }
        }),
      )
    }
    const restGateIds = new Set(gates.map((g) => g.id).filter((id): id is number => typeof id === 'number'))
    const idsMatch =
      gates.length >= 1 &&
      restGateIds.size === gates.length &&
      gates.every((g) => typeof g.id === 'number' && verifiedGates.has(g.id))
    const nonGateProblem = head.problems.some(
      (c) => !gates.includes(c) && !(c.name === 'merge-keeper/train' && train.previousFailure),
    )
    if (!confirmed || head.state !== 'failed' || !idsMatch || review === 'unknown' || nonGateProblem) {
      train = { ...train, fast: 'unknown', scope: 'unknown' }
    } else {
      const hasFull = gates.some((g) => verifiedGates.get(g.id) === 'full')
      train = {
        ...train,
        scope: hasFull ? 'full' : 'fast',
        policyGateCount: gates.length,
        policyGateRuns: verifiedRuns.filter((r) => typeof r.checkRunId === 'number' && restGateIds.has(r.checkRunId)),
      }
    }
  }
  const [now, branchNow] = await Promise.all([get(path), branchTip(get, root, meta.default_branch)])
  const targetNow =
    now.base.ref === meta.default_branch ? branchNow : await branchTip(get, root, now.base.ref)
  const stale =
    now.head.sha !== head.sha ||
    branchNow !== base ||
    now.base.ref !== pr.base.ref ||
    targetNow !== target.sha ||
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
  const labels = (now.labels ?? []).map((l: { name: string }) => l.name)
  const missingRequiredChecks =
    repo.toLowerCase() === bakeNative && pr.state === 'open' && target.branch === meta.default_branch
      ? REQUIRED_PR_CHECKS.filter(
          (name) =>
            !(head.passed ?? []).includes(name) &&
            !head.problems.some((p) => p.name === name) &&
            !(name === 'CI gate' && train?.fast === 'passed'),
        )
      : []
  const checksClassification =
    train?.fast === 'passed' && !train.previousFailure
      ? missingRequiredChecks.length
        ? 'missing_required_checks'
        : 'checks_passed_awaiting_integration_policy'
      : head.state === 'passed' && missingRequiredChecks.length
        ? 'missing_required_checks'
        : head.state
  const effectiveNext =
    !stale && checksClassification === 'missing_required_checks' ? 'inspect_head_checks' : next
  return {
    number,
    target,
    main,
    head,
    review,
    checksClassification,
    ...(missingRequiredChecks.length ? { missingRequiredChecks } : {}),
    repairAuditOnly: labels.includes('queue: repair'),
    next: !stale && now.state === 'open' && labels.includes('queue: waiting')
      ? 'parked'
      : !stale && checksClassification === 'missing_required_checks'
        ? 'inspect_head_checks'
        : train && !stale && main.state === 'passed' && target.branch === meta.default_branch
          ? trainAction(train, labels, now.mergeable === true ? 'MERGEABLE' :
            now.mergeable === false ? 'CONFLICTING' : 'UNKNOWN', review.toUpperCase()).toLowerCase().replaceAll(' ', '_')
          : effectiveNext,
    train,
    stale,
    integration: 'unverified',
    included,
    canApprove: false,
    canMerge: false,
  }
}
