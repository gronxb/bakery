import { profile } from './triage.ts'
import {
  checkFields,
  classifyCompareLineage,
  dedupeSupersededCheckRuns,
  isExcludedPull,
  isProtectedPullBranch,
  policyGateMessageKind,
  repoPolicy,
  trainAction,
  trainSignal,
  type DeferredCheckPolicy,
  type RepairAfterShaLineage,
  type RepoPolicy,
  type Signal,
} from './repoPolicy.ts'
type Get = (path: string) => Promise<any>
type Check = {
  name: string
  conclusion: string | null
  html_url: string
  details_url?: string
  id: number
  app?: { slug?: string }
  check_suite?: { id?: number }
}
type CheckItem = {
  kind: 'check_run' | 'status' | 'workflow'
  name: string
  result: string
  url: string
  detailsUrl?: string
  id: number
  app?: string
  checkSuiteId?: number
  workflowKey?: string
}
type SupersededCheckProblem = CheckItem & { supersededById: number }
type WorkflowRunAttribution = {
  id?: number
  check_suite_id?: number
  workflow_id?: number
  path?: string
  name?: string
  event?: string
  head_branch?: string
  head_sha?: string
  status?: string
  conclusion?: string | null
}

// Fail-closed deduplication of superseded REST check runs on the exact same commit SHA
// (e.g. a pre-title-edit failing check run from an earlier check_suite replaced by a newer
// passing check run from a later check_suite of the EXACT SAME trusted app + workflow + event + check name).
// Preserves: StatusContexts, configured policyCheckName (so fast + full policy gates both stay visible),
// unattributed runs (missing app, check_suite.id, or verified workflowKey), cross-workflow / cross-event
// check runs with the same job name, same-suite matrix siblings, and any failure not superseded by an
// explicit 'success' in the latest check_suite (never skipped/neutral/pending).
export function dedupeSupersededRestCheckRuns(
  items: readonly CheckItem[],
  policyCheckName?: string,
): { active: CheckItem[]; supersededProblems: SupersededCheckProblem[] } {
  const policyLc = policyCheckName?.trim().toLowerCase()
  const groups = new Map<string, CheckItem[]>()
  const ungrouped: CheckItem[] = []
  for (const item of items) {
    const isPolicyGate = Boolean(policyLc && item.name.trim().toLowerCase() === policyLc)
    if (
      item.kind !== 'check_run' ||
      isPolicyGate ||
      !item.app ||
      !item.workflowKey ||
      typeof item.checkSuiteId !== 'number' ||
      !Number.isSafeInteger(item.checkSuiteId) ||
      item.checkSuiteId <= 0
    ) {
      ungrouped.push(item)
      continue
    }
    const key = `${item.app.toLowerCase()}::${item.workflowKey.toLowerCase()}::${item.name.trim().toLowerCase()}`
    const list = groups.get(key)
    if (list) list.push(item)
    else groups.set(key, [item])
  }
  const active: CheckItem[] = [...ungrouped]
  const supersededProblems: SupersededCheckProblem[] = []
  for (const group of groups.values()) {
    const suiteIds = new Set(group.map((g) => g.checkSuiteId!))
    if (suiteIds.size <= 1) {
      active.push(...group)
      continue
    }
    const latestSuiteId = Math.max(...suiteIds)
    const latestRuns = group.filter((g) => g.checkSuiteId === latestSuiteId)
    const earlierRuns = group.filter((g) => g.checkSuiteId !== latestSuiteId)
    const latestAllSuccess = latestRuns.length > 0 && latestRuns.every((g) => g.result === 'success')
    if (!latestAllSuccess) {
      active.push(...group)
      continue
    }
    const supersededById = Math.max(...latestRuns.map((g) => g.id))
    active.push(...latestRuns)
    for (const old of earlierRuns) {
      if (!['success', 'skipped', 'neutral'].includes(old.result)) {
        supersededProblems.push({ ...old, supersededById })
      }
    }
  }
  return { active, supersededProblems }
}

function hasSupersededRestCandidate(items: readonly CheckItem[], policyCheckName?: string): boolean {
  const policyLc = policyCheckName?.trim().toLowerCase()
  const byAppName = new Map<string, CheckItem[]>()
  for (const item of items) {
    if (item.kind !== 'check_run' || !item.app || typeof item.checkSuiteId !== 'number' || item.checkSuiteId <= 0)
      continue
    if (policyLc && item.name.trim().toLowerCase() === policyLc) continue
    const key = `${item.app.toLowerCase()}::${item.name.trim().toLowerCase()}`
    const list = byAppName.get(key)
    if (list) list.push(item)
    else byAppName.set(key, [item])
  }
  for (const group of byAppName.values()) {
    const suites = new Set(group.map((g) => g.checkSuiteId!))
    if (suites.size < 2) continue
    const latestSuite = Math.max(...suites)
    const latestAllSuccess = group.filter((g) => g.checkSuiteId === latestSuite).every((g) => g.result === 'success')
    const hasEarlierProblem = group.some(
      (g) => g.checkSuiteId !== latestSuite && !['success', 'skipped', 'neutral'].includes(g.result),
    )
    if (latestAllSuccess && hasEarlierProblem) return true
  }
  return false
}

function workflowRunKey(run: WorkflowRunAttribution): string | undefined {
  const wfId =
    typeof run.workflow_id === 'number' && Number.isSafeInteger(run.workflow_id) && run.workflow_id > 0
      ? 'wf:' + run.workflow_id
      : run.path?.trim() || run.name?.trim()
  const event = run.event?.trim()
  if (!wfId || !event) return undefined
  return `${wfId}::${event}`
}

function attachWorkflowKeys(
  items: readonly CheckItem[],
  sha: string,
  workflowRuns: readonly WorkflowRunAttribution[],
): CheckItem[] {
  const bySuite = new Map<number, string>()
  const byRunId = new Map<number, string>()
  for (const run of workflowRuns) {
    if (run.head_sha && run.head_sha.toLowerCase() !== sha.toLowerCase()) continue
    const key = workflowRunKey(run)
    if (!key) continue
    if (typeof run.check_suite_id === 'number' && Number.isSafeInteger(run.check_suite_id) && run.check_suite_id > 0) {
      bySuite.set(run.check_suite_id, key)
    }
    if (typeof run.id === 'number' && Number.isSafeInteger(run.id) && run.id > 0) {
      byRunId.set(run.id, key)
    }
  }
  return items.map((item) => {
    if (item.kind !== 'check_run' || item.workflowKey) return item
    let key = typeof item.checkSuiteId === 'number' ? bySuite.get(item.checkSuiteId) : undefined
    if (!key) {
      const m = (item.url || item.detailsUrl || '').match(/\/actions\/runs\/([1-9][0-9]*)/)
      if (m) key = byRunId.get(Number(m[1]))
    }
    return key ? { ...item, workflowKey: key } : item
  })
}

function normalizeWorkflowRunPath(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/^\.\//, '')
  return trimmed || undefined
}

function canonicalWorkflowId(run: WorkflowRunAttribution): string | undefined {
  if (typeof run.workflow_id === 'number' && Number.isSafeInteger(run.workflow_id) && run.workflow_id > 0) {
    return 'wf:' + run.workflow_id
  }
  const path = normalizeWorkflowRunPath(run.path)
  return path ? 'path:' + path.toLowerCase() : undefined
}

function sameWorkflowAttribution(a: WorkflowRunAttribution, b: WorkflowRunAttribution): boolean {
  const hasIdA = typeof a.workflow_id === 'number' && Number.isSafeInteger(a.workflow_id) && a.workflow_id > 0
  const hasIdB = typeof b.workflow_id === 'number' && Number.isSafeInteger(b.workflow_id) && b.workflow_id > 0
  const pathA = normalizeWorkflowRunPath(a.path)?.toLowerCase()
  const pathB = normalizeWorkflowRunPath(b.path)?.toLowerCase()
  if (hasIdA && hasIdB) {
    if (a.workflow_id !== b.workflow_id) return false
    if (pathA && pathB && pathA !== pathB) return false
    return true
  }
  return Boolean(pathA && pathB && pathA === pathB)
}

function extractRepoPinnedRunId(item: CheckItem, repoLc: string): { matched: boolean; runId?: number; foreign?: boolean } {
  for (const candidate of [item.url, item.detailsUrl]) {
    if (!candidate) continue
    const m = candidate.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/([1-9][0-9]*)(?:\/|$|\?)/i)
    if (!m) continue
    if (m[1].toLowerCase() !== repoLc) return { matched: false, foreign: true }
    return { matched: true, runId: Number(m[2]) }
  }
  return { matched: false }
}

function matchWorkflowRunForCheckItem(
  item: CheckItem,
  repoLc: string,
  shaRuns: readonly WorkflowRunAttribution[],
): WorkflowRunAttribution | null {
  if (item.kind !== 'check_run' || item.app?.toLowerCase() !== 'github-actions') return null
  const urlAttr = extractRepoPinnedRunId(item, repoLc)
  if (urlAttr.foreign) return null
  if (urlAttr.matched && typeof urlAttr.runId === 'number') {
    const byId = shaRuns.find((r) => typeof r.id === 'number' && r.id === urlAttr.runId)
    if (!byId) return null
    if (
      typeof item.checkSuiteId === 'number' &&
      item.checkSuiteId > 0 &&
      typeof byId.check_suite_id === 'number' &&
      byId.check_suite_id > 0 &&
      byId.check_suite_id !== item.checkSuiteId
    ) {
      return null
    }
    return byId
  }
  if (typeof item.checkSuiteId !== 'number' || !Number.isSafeInteger(item.checkSuiteId) || item.checkSuiteId <= 0) {
    return null
  }
  const suiteMatches = shaRuns.filter((r) => r.check_suite_id === item.checkSuiteId)
  if (!suiteMatches.length) return null
  const distinctKeys = new Set(
    suiteMatches.map((r) => `${String(r.event ?? '')}::${canonicalWorkflowId(r) ?? ''}`),
  )
  const distinctIds = new Set(suiteMatches.map((r) => r.id))
  if (distinctKeys.size !== 1 || distinctIds.size !== 1 || !canonicalWorkflowId(suiteMatches[0])) {
    return null
  }
  return suiteMatches[0]
}

// Fail-closed default-branch supersession:
// When evaluating the default branch on commit `sha`:
// 1. If the LATEST `push` run of the exact same workflow W on `(branch, sha)` has a valid positive
//    numeric `id`, has completed with `conclusion === 'success'`, has at least one passing check run
//    in its own run, and has zero problems in its own run, then GitHub Actions check runs provably
//    attributed to a `workflow_dispatch` run of W are excluded from default-branch `active` items
//    (and any non-passing ones are recorded in `supersededProblems`).
// 2. If the LATEST `push` run of W on `(branch, sha)` has a valid positive numeric `id`, is actively
//    in flight (`status !== 'completed'` and `conclusion == null`), and has zero terminal non-pending
//    problems in its own run, then `workflow_dispatch` passing/skipped/neutral check runs of W are
//    excluded (never satisfying `requiredMainChecks`) and `workflow_dispatch` problem check runs of W
//    are demoted to `result: 'pending'` (staying fail-closed `pending`, never falsely `passed` and
//    never falsely `failed` / poisoning append-only post-merge failure audits while push CI runs).
// Missing/failed/cancelled push runs, different workflows, third-party apps, StatusContexts,
// ambiguous check_suite_id attributions, or truncated run lists always fail closed.
export function dedupeDefaultBranchWorkflowDispatchRuns(
  items: readonly CheckItem[],
  input: {
    repo: string
    branch: string
    sha: string
    workflowRuns: readonly WorkflowRunAttribution[]
  },
): { active: CheckItem[]; supersededProblems: SupersededCheckProblem[] } {
  const repoLc = input.repo.trim().toLowerCase()
  const shaLc = input.sha.trim().toLowerCase()
  const shaRuns = input.workflowRuns.filter(
    (r) => typeof r.head_sha === 'string' && r.head_sha.toLowerCase() === shaLc,
  )
  if (!shaRuns.length) return { active: [...items], supersededProblems: [] }

  // Map every GitHub Actions check_run to its unambiguously attributed workflow run on `sha`.
  const itemRun = new Map<CheckItem, WorkflowRunAttribution>()
  for (const item of items) {
    const matched = matchWorkflowRunForCheckItem(item, repoLc, shaRuns)
    if (matched) itemRun.set(item, matched)
  }

  // Group `push` runs on exact `(branch, sha)` by canonical workflow identity and pick the latest per workflow.
  const allBranchPushRuns = shaRuns.filter((r) => r.event === 'push' && r.head_branch === input.branch)
  const pushRunsByWorkflow = new Map<string, WorkflowRunAttribution[]>()
  for (const r of allBranchPushRuns) {
    const wfKey = canonicalWorkflowId(r)
    if (!wfKey) continue
    const list = pushRunsByWorkflow.get(wfKey)
    if (list) list.push(r)
    else pushRunsByWorkflow.set(wfKey, [r])
  }

  const winningPushRuns: { run: WorkflowRunAttribution; supersededById: number }[] = []
  const inFlightPushRuns: WorkflowRunAttribution[] = []
  for (const group of pushRunsByWorkflow.values()) {
    group.sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
    const latest = group[0]
    if (!latest || typeof latest.id !== 'number' || !Number.isSafeInteger(latest.id) || latest.id <= 0) {
      continue
    }
    // Guard against partial payloads where a newer push run matched by `path` bucketed under a different key.
    if (
      allBranchPushRuns.some(
        (r) =>
          r !== latest &&
          sameWorkflowAttribution(r, latest) &&
          typeof r.id === 'number' &&
          r.id > latest.id!,
      )
    ) {
      continue
    }
    const latestItems = items.filter((item) => {
      const attributed = itemRun.get(item)
      return Boolean(
        attributed &&
          typeof attributed.id === 'number' &&
          attributed.id === latest.id &&
          sameWorkflowAttribution(attributed, latest),
      )
    })
    if (latest.status === 'completed' && latest.conclusion === 'success') {
      const passingLatest = latestItems.filter((c) => c.result === 'success')
      const problemLatest = latestItems.some((c) => !['success', 'skipped', 'neutral'].includes(c.result))
      if (!passingLatest.length || problemLatest) continue
      winningPushRuns.push({
        run: latest,
        supersededById: Math.max(...passingLatest.map((c) => c.id)),
      })
    } else if (latest.status !== 'completed' && latest.conclusion == null) {
      const hasTerminalProblem = latestItems.some(
        (c) => !['success', 'skipped', 'neutral', 'pending'].includes(c.result),
      )
      if (!hasTerminalProblem) {
        inFlightPushRuns.push(latest)
      }
    }
  }

  if (!winningPushRuns.length && !inFlightPushRuns.length) {
    return { active: [...items], supersededProblems: [] }
  }

  const active: CheckItem[] = []
  const supersededProblems: SupersededCheckProblem[] = []
  for (const item of items) {
    const run = itemRun.get(item)
    if (run && run.event === 'workflow_dispatch') {
      const winner = winningPushRuns.find((w) => sameWorkflowAttribution(run, w.run))
      if (winner) {
        if (!['success', 'skipped', 'neutral'].includes(item.result)) {
          supersededProblems.push({ ...item, supersededById: winner.supersededById })
        }
        continue
      }
      const inFlight = inFlightPushRuns.find((p) => sameWorkflowAttribution(run, p))
      if (inFlight) {
        if (!['success', 'skipped', 'neutral'].includes(item.result)) {
          active.push({ ...item, result: 'pending' })
        }
        continue
      }
    }
    active.push(item)
  }
  return { active, supersededProblems }
}

function hasDefaultBranchDispatchCandidate(items: readonly CheckItem[]): boolean {
  const suites = new Set<number>()
  const runIds = new Set<string>()
  for (const item of items) {
    if (item.kind !== 'check_run' || item.app?.toLowerCase() !== 'github-actions') continue
    if (!['success', 'skipped', 'neutral'].includes(item.result)) return true
    if (typeof item.checkSuiteId === 'number' && Number.isSafeInteger(item.checkSuiteId) && item.checkSuiteId > 0) {
      suites.add(item.checkSuiteId)
      if (suites.size >= 2) return true
    } else {
      const m = (item.url || item.detailsUrl || '').match(/\/actions\/runs\/([1-9][0-9]*)(?:\/|$|\?)/i)
      if (m) {
        runIds.add(m[1])
        if (runIds.size >= 2) return true
      }
    }
  }
  return false
}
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

export async function checks(
  get: Get,
  root: string,
  sha: string,
  options?: {
    policyCheckName?: string
    workflowRuns?: readonly WorkflowRunAttribution[] | null
    defaultBranch?: { repo: string; branch: string }
  },
) {
  const path = root + '/commits/' + sha
  const [runs, statuses] = await Promise.all([
    get(path + '/check-runs?filter=latest&per_page=100'),
    get(path + '/status?per_page=100'),
  ])
  let rawItems: CheckItem[] = (runs.check_runs as Check[]).map((c) => ({
    kind: 'check_run',
    name: c.name,
    result: c.conclusion || 'pending',
    url: c.html_url,
    ...(c.details_url ? { detailsUrl: c.details_url } : {}),
    id: c.id,
    ...(c.app?.slug ? { app: c.app.slug } : {}),
    ...(typeof c.check_suite?.id === 'number' ? { checkSuiteId: c.check_suite.id } : {}),
  }))
  for (const s of statuses.statuses)
    rawItems.push({ kind: 'status', name: s.context, result: s.state, url: s.target_url, id: s.id })
  const incomplete =
    runs.total_count > runs.check_runs.length || statuses.total_count > statuses.statuses.length
  const needsRestDedupe = hasSupersededRestCandidate(rawItems, options?.policyCheckName)
  const needsDefaultBranchDispatch = Boolean(
    options?.defaultBranch && hasDefaultBranchDispatchCandidate(rawItems),
  )
  let wfRuns: readonly WorkflowRunAttribution[] | null =
    options?.workflowRuns !== undefined ? options.workflowRuns : null
  if ((needsRestDedupe || needsDefaultBranchDispatch) && options?.workflowRuns === undefined) {
    try {
      const res = await get(root + '/actions/runs?head_sha=' + encodeURIComponent(sha) + '&per_page=100')
      const list = Array.isArray(res?.workflow_runs) ? (res.workflow_runs as WorkflowRunAttribution[]) : null
      const total = typeof res?.total_count === 'number' ? res.total_count : list?.length ?? 0
      wfRuns = list && list.length < 100 && total <= list.length ? list : null
    } catch {
      wfRuns = null
    }
  }
  if (needsRestDedupe && wfRuns) {
    rawItems = attachWorkflowKeys(rawItems, sha, wfRuns)
  }
  const restDeduped = dedupeSupersededRestCheckRuns(rawItems, options?.policyCheckName)
  let items = restDeduped.active
  let supersededProblems = restDeduped.supersededProblems
  if (options?.defaultBranch && wfRuns) {
    const dispatchDeduped = dedupeDefaultBranchWorkflowDispatchRuns(items, {
      repo: options.defaultBranch.repo,
      branch: options.defaultBranch.branch,
      sha,
      workflowRuns: wfRuns,
    })
    items = dispatchDeduped.active
    if (dispatchDeduped.supersededProblems.length) {
      supersededProblems = [...supersededProblems, ...dispatchDeduped.supersededProblems]
    }
  }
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
  const skippedChecks = items
    .filter((c) => c.kind === 'check_run' && c.result === 'skipped')
    .map((c) => ({
      name: c.name,
      ...(c.app ? { app: c.app } : {}),
      ...(typeof c.checkSuiteId === 'number' ? { checkSuiteId: c.checkSuiteId } : {}),
      ...(c.detailsUrl ? { detailsUrl: c.detailsUrl } : {}),
      ...(c.url ? { url: c.url } : {}),
    }))
  const policyGateItems = options?.policyCheckName
    ? items
        .filter((c) => c.name === options.policyCheckName)
        .map((c) => ({
          kind: c.kind,
          result: c.result,
          ...(c.app ? { app: c.app } : {}),
        }))
    : undefined
  return {
    sha,
    state,
    problems,
    ...(supersededProblems.length ? { supersededProblems } : {}),
    count: items.length,
    incomplete,
    passed: items.filter((c) => c.result === 'success').map((c) => c.name),
    ...(skippedChecks.length ? { skippedChecks } : {}),
    ...(policyGateItems ? { policyGateItems } : {}),
  } as {
    sha: string
    state: string
    problems: typeof problems
    supersededProblems?: SupersededCheckProblem[]
    count: number
    incomplete?: boolean
    passed?: string[]
    skippedChecks?: { name: string; app?: string; checkSuiteId?: number; detailsUrl?: string; url?: string }[]
    policyGateItems?: { kind: 'check_run' | 'status'; result: string; app?: string }[]
  }
}

export type SkippedCheckItem = {
  name: string
  app?: string
  checkSuiteId?: number
  detailsUrl?: string
  url?: string
}

export type PushWorkflowRunSummary = {
  id?: number
  check_suite_id?: number
  path?: string
  event?: string
  head_branch?: string
  head_sha?: string
  status?: string
  conclusion?: string | null
}

// Single fail-closed source of truth shared by mainChecks, verifyDirect, and verifiedDelivery:
// A conditional required check completed with conclusion='skipped' is ONLY legitimately non-applicable
// (never missing) when ALL hold:
// 1. It is a GitHub Actions check_run (`app === 'github-actions'`), never a third-party app or status context.
// 2. Its parent push workflow run on this exact (repo, branch, sha) is the LATEST run for a non-empty workflow path
//    and completed with conclusion='success'.
// 3. Its checkSuiteId matches the winning run's check_suite_id (when both present) and has zero problems in that suite.
// 4. Any run-ID URL attribution strictly matches `https://github.com/<repo>/actions/runs/<id>` (preferring GitHub's html_url).
export function partitionRequiredMainChecks(input: {
  repo: string
  branch: string
  sha: string
  requiredChecks: readonly string[]
  passed: readonly string[]
  problems: readonly { name: string; checkSuiteId?: number }[]
  skippedChecks?: readonly SkippedCheckItem[]
  workflowRuns?: readonly PushWorkflowRunSummary[]
}): { missingRequiredChecks: string[]; legitimatelySkippedRequiredChecks: string[] } {
  const { repo, branch, sha, requiredChecks, passed, problems, skippedChecks, workflowRuns } = input
  const passedNames = new Set(passed)
  const problemNames = new Set(problems.map((p) => p.name))
  const problemSuiteIds = new Set(
    problems
      .map((p) => p.checkSuiteId)
      .filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0),
  )

  // Group push runs on exact (branch, sha) by non-empty workflow path and keep ONLY the latest run per path.
  const runsByPath = new Map<string, PushWorkflowRunSummary[]>()
  for (const r of workflowRuns ?? []) {
    const wfPath = r.path?.trim()
    if (!wfPath || r.event !== 'push' || r.head_branch !== branch || r.head_sha !== sha) continue
    const list = runsByPath.get(wfPath) ?? []
    list.push(r)
    runsByPath.set(wfPath, list)
  }

  const winningSucceededBySuite = new Map<number, PushWorkflowRunSummary>()
  const winningSucceededByRunId = new Map<number, PushWorkflowRunSummary>()
  for (const list of runsByPath.values()) {
    list.sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
    const latest = list[0]
    if (!latest) continue
    const succeeded = latest.status === 'completed' && latest.conclusion === 'success'
    if (succeeded) {
      if (typeof latest.check_suite_id === 'number' && Number.isSafeInteger(latest.check_suite_id) && latest.check_suite_id > 0) {
        winningSucceededBySuite.set(latest.check_suite_id, latest)
      }
      if (typeof latest.id === 'number' && Number.isSafeInteger(latest.id) && latest.id > 0) {
        winningSucceededByRunId.set(latest.id, latest)
      }
    } else {
      for (const r of list) {
        if (typeof r.check_suite_id === 'number' && Number.isSafeInteger(r.check_suite_id) && r.check_suite_id > 0) {
          problemSuiteIds.add(r.check_suite_id)
        }
      }
    }
  }

  const escapedRepo = repo.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const exactRunUrlRe = new RegExp(`^https://github\\.com/${escapedRepo}/actions/runs/([1-9][0-9]*)(?:/|$)`, 'i')
  const parseExactRunId = (url?: string): number | null => {
    if (!url) return null
    const m = url.trim().match(exactRunUrlRe)
    return m ? Number(m[1]) : null
  }

  const isLegitimatelySkipped = (name: string): boolean => {
    for (const sc of skippedChecks ?? []) {
      if (sc.name !== name) continue
      if (sc.app !== 'github-actions') continue
      if (typeof sc.checkSuiteId === 'number' && problemSuiteIds.has(sc.checkSuiteId)) continue
      if (typeof sc.checkSuiteId === 'number' && winningSucceededBySuite.has(sc.checkSuiteId)) {
        return true
      }
      // Prefer GitHub-generated html_url over app-controlled details_url, requiring exact repo path AND suite consistency.
      const runId = parseExactRunId(sc.url) ?? parseExactRunId(sc.detailsUrl)
      if (runId !== null) {
        const matched = winningSucceededByRunId.get(runId)
        if (!matched) continue
        if (
          typeof sc.checkSuiteId === 'number' &&
          typeof matched.check_suite_id === 'number' &&
          sc.checkSuiteId !== matched.check_suite_id
        ) {
          continue
        }
        if (typeof matched.check_suite_id === 'number' && problemSuiteIds.has(matched.check_suite_id)) continue
        return true
      }
    }
    return false
  }

  const missingRequiredChecks: string[] = []
  const legitimatelySkippedRequiredChecks: string[] = []
  for (const name of requiredChecks) {
    if (passedNames.has(name) || problemNames.has(name)) continue
    if (isLegitimatelySkipped(name)) legitimatelySkippedRequiredChecks.push(name)
    else missingRequiredChecks.push(name)
  }
  return { missingRequiredChecks, legitimatelySkippedRequiredChecks }
}

// Single source of truth for default-branch CI shared by the main board, PR gate, and single merge writer.
// When requiredMainWorkflows are configured for the repository, also verifies that every mandatory push workflow
// exists and succeeded so a fast unrelated check can never mask queued/unspawned push workflow jobs as passed.
export type MainChecksResult = Awaited<ReturnType<typeof checks>> & {
  requiredWorkflows?: string[]
  missingWorkflows?: string[]
  pendingWorkflows?: string[]
  missingRequiredChecks?: string[]
  legitimatelySkippedRequiredChecks?: string[]
  guardReasons?: string[]
}

export async function mainChecks(
  get: Get,
  root: string,
  sha: string,
  repo: string,
  branch: string,
  options?: {
    requiredMainWorkflows?: readonly string[]
    requiredMainChecks?: readonly string[]
    serialMainWorkflows?: readonly string[]
    inspectPushRuns?: boolean
  },
): Promise<MainChecksResult> {
  const policy = repoPolicy(repo)
  const requiredWorkflows = options?.requiredMainWorkflows ?? policy.requiredMainWorkflows ?? []
  const requiredChecks = options?.requiredMainChecks ?? policy.requiredMainChecks ?? []
  const serialWorkflows = options?.serialMainWorkflows ?? policy.serialMainWorkflows ?? []
  const expectedBranch = policy.branch ?? branch
  const base = await checks(
    get,
    root,
    sha,
    branch === expectedBranch ? { defaultBranch: { repo, branch } } : undefined,
  )
  const shouldInspectRuns = Boolean(
    requiredWorkflows.length ||
      requiredChecks.length ||
      serialWorkflows.length ||
      options?.inspectPushRuns ||
      policy.requireMainChecks ||
      policy.directVerify ||
      policy.workflowLifecycle,
  )
  if (!shouldInspectRuns || branch !== expectedBranch) {
    const baseGuards: string[] = []
    if (base.incomplete) baseGuards.push('incomplete_check_evidence')
    if (!base.count) baseGuards.push('no_check_runs')
    return baseGuards.length ? { ...base, guardReasons: baseGuards } : base
  }
  const runs = await get(
    root + '/actions/runs?event=push&branch=' + encodeURIComponent(branch) + '&head_sha=' + sha + '&per_page=100',
  )
  const workflowRuns: {
    id?: number
    run_number?: number
    check_suite_id?: number
    path?: string
    event?: string
    head_branch?: string
    head_sha?: string
    status?: string
    conclusion?: string | null
    html_url?: string
  }[] | null = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : null
  const totalCount = Number(runs?.total_count ?? workflowRuns?.length)
  const truncated =
    workflowRuns === null || !Number.isFinite(totalCount) || totalCount > workflowRuns.length
  const extraProblems: typeof base.problems = []
  const missingWorkflows: string[] = []
  const pendingWorkflows: string[] = []
  const guardReasons: string[] = []
  if (!base.count) guardReasons.push('no_check_runs')
  const requiredSet = new Set(requiredWorkflows)
  for (const wf of requiredWorkflows) {
    const matching = (workflowRuns ?? [])
      .filter((r) => r.path === wf && r.event === 'push' && r.head_branch === branch && r.head_sha === sha)
      .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
    const latest = matching[0]
    if (!latest) {
      missingWorkflows.push(wf)
      guardReasons.push('missing_required_workflow:' + wf)
      extraProblems.push({ kind: 'workflow', name: wf, result: 'pending', url: '', id: 0 })
      continue
    }
    const result = latest.status !== 'completed' ? 'pending' : latest.conclusion || 'pending'
    // Match direct.ts strictness: mandatory push workflows must finish with conclusion === 'success'.
    if (result !== 'success') {
      if (result === 'pending') {
        pendingWorkflows.push(wf)
        guardReasons.push('pending_required_workflow:' + wf)
      } else {
        guardReasons.push('failed_required_workflow:' + wf + ':' + result)
      }
      extraProblems.push({
        kind: 'workflow',
        name: wf,
        result,
        url: latest.html_url || '',
        id: Number(latest.id ?? 0),
      })
    }
  }
  // Also inspect any additional push workflows running on this exact SHA so unwatched required or
  // serial workflows that are still pending, cancelled (jobs=0), or failed never get masked as passed.
  const observedOtherPaths = new Set<string>()
  for (const r of workflowRuns ?? []) {
    if (r.path && !requiredSet.has(r.path) && r.event === 'push' && r.head_branch === branch && r.head_sha === sha) {
      observedOtherPaths.add(r.path)
    }
  }
  for (const wf of observedOtherPaths) {
    const matching = (workflowRuns ?? [])
      .filter((r) => r.path === wf && r.event === 'push' && r.head_branch === branch && r.head_sha === sha)
      .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
    const latest = matching[0]
    if (!latest) continue
    const result = latest.status !== 'completed' ? 'pending' : latest.conclusion || 'pending'
    if (result === 'success' || result === 'neutral' || result === 'skipped') continue
    if (result === 'pending') {
      pendingWorkflows.push(wf)
      guardReasons.push('pending_push_workflow:' + wf)
    } else if (result === 'cancelled') {
      guardReasons.push('cancelled_push_workflow:' + wf)
    } else {
      guardReasons.push('failed_push_workflow:' + wf + ':' + result)
    }
    extraProblems.push({
      kind: 'workflow',
      name: wf,
      result,
      url: latest.html_url || '',
      id: Number(latest.id ?? 0),
    })
  }
  const { missingRequiredChecks, legitimatelySkippedRequiredChecks } = partitionRequiredMainChecks({
    repo,
    branch,
    sha,
    requiredChecks,
    passed: base.passed ?? [],
    problems: base.problems,
    skippedChecks: base.skippedChecks,
    workflowRuns,
  })
  for (const name of missingRequiredChecks) {
    guardReasons.push('missing_required_main_check:' + name)
  }
  if (truncated || base.incomplete) guardReasons.push('incomplete_check_evidence')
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
              : missingRequiredChecks.length
                ? 'unknown'
                : base.state === 'passed'
                  ? 'passed'
                  : 'unknown'
  return {
    ...base,
    state,
    problems,
    ...(requiredWorkflows.length ? { requiredWorkflows: [...requiredWorkflows] } : {}),
    ...(missingWorkflows.length ? { missingWorkflows } : {}),
    ...(pendingWorkflows.length ? { pendingWorkflows } : {}),
    ...(missingRequiredChecks.length ? { missingRequiredChecks } : {}),
    ...(legitimatelySkippedRequiredChecks.length ? { legitimatelySkippedRequiredChecks } : {}),
    ...(guardReasons.length ? { guardReasons } : {}),
  } as MainChecksResult
}

export type CancelledMainRun = {
  runId: number
  workflow: string
  head: string
  issues: number[]
  conclusion: 'cancelled'
  jobsCount: number | null
  evicted: boolean
  url: string
  required?: boolean
  requiredChecks?: string[]
  concurrencyMode?: 'per-sha' | 'serial'
  requiresApproval: true
  nextAction: 'approve_ci_rerun_or_reverify'
}

export type CancelledMainShaSummary = {
  head: string
  issues: number[]
  cancelledCount: number
  evictedCount: number
  missingRequiredChecks: string[]
  workflows: string[]
  verifiedBlocked: true
  requiresApproval: true
  nextAction: 'approve_ci_rerun_or_reverify'
}

export type MainWorkflowQueueState = {
  workflow: string
  role?: 'required_configured' | 'required_discovered' | 'observed_push'
  requiredChecks?: string[]
  concurrencyMode: 'per-sha' | 'serial'
  cancelInProgress?: boolean
  pinnedSerial?: boolean
  activeCount: number
  safeToAdvance: boolean
  reason?: 'target_ci_concurrency_queue' | 'target_ci_inflight_cap' | 'workflow_run_not_spawned' | 'target_ci'
  tipRunId: number | null
  tipStatus: string | null
  tipConclusion: string | null
  runningRunId: number | null
  runningHead: string | null
  queuedRunId: number | null
  queuedHead: string | null
}

export type MainWorkflowCoverage = {
  protectionSource: 'rulesets' | 'branch_protection' | 'policy_only' | 'unavailable' | 'error'
  requiredChecks: string[]
  configuredWorkflows: string[]
  discoveredRequiredWorkflows: {
    workflow: string
    checks: string[]
    concurrencyMode: 'per-sha' | 'serial'
    configured: boolean
  }[]
  unwatchedRequiredWorkflows: {
    workflow: string
    checks: string[]
    concurrencyMode: 'per-sha' | 'serial'
  }[]
  externalRequiredChecks: string[]
  unmappedRequiredChecks: string[]
  serialWorkflows: {
    workflow: string
    required: boolean
    pinnedSerial: boolean
    checks: string[]
    cancelInProgress: boolean
  }[]
  error?: string
}

export type MainPushQueueStatus = {
  safeToAdvance: boolean
  reason?:
    | 'target_ci_concurrency_queue'
    | 'target_ci_inflight_cap'
    | 'workflow_run_not_spawned'
    | 'target_ci_concurrency_unknown'
    | 'target_ci'
  workflow?: string
  queuedRunId?: number | null
  queuedHead?: string | null
  runningRunId?: number | null
  runningHead?: string | null
  workflows: MainWorkflowQueueState[]
  workflowCoverage?: MainWorkflowCoverage
  cancelledMainRuns: CancelledMainRun[]
  cancelledMainShas?: CancelledMainShaSummary[]
}

type WorkflowConcurrencyInfo = {
  mode: 'per-sha' | 'serial'
  cancelInProgress: boolean
}

const workflowConcurrencyCache = new Map<string, WorkflowConcurrencyInfo>()
const BRANCH_PROTECTION_CACHE_TTL_MS = 60_000
const branchProtectionCache = new Map<
  string,
  { rawSource: 'rulesets' | 'branch_protection' | 'unavailable'; checks: string[]; cachedAt: number }
>()
const completedCheckRunsCache = new Map<
  string,
  { name: string; checkSuiteId: number | null; runId: number | null; isActions: boolean }[]
>()
const completedCancelledJobsCache = new Map<string, number>()

function stripYamlComment(line: string): string {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && line[i + 1] === "'") i++
        else if (quote === '"' && line[i - 1] === '\\') continue
        else quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}

type GhaVal = string | boolean
type GhaToken =
  | { kind: 'str'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'id'; value: string }
  | { kind: 'op'; value: '==' | '!=' | '&&' | '||' | '(' | ')' | ',' | '!' }

function tokenizeGha(expr: string): GhaToken[] | null {
  const out: GhaToken[] = []
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === "'") {
      let s = ''
      i++
      let closed = false
      while (i < expr.length) {
        if (expr[i] === "'") {
          if (expr[i + 1] === "'") {
            s += "'"
            i += 2
            continue
          }
          i++
          closed = true
          break
        }
        s += expr[i++]
      }
      if (!closed) return null
      out.push({ kind: 'str', value: s })
      continue
    }
    const two = expr.slice(i, i + 2)
    if (two === '==' || two === '!=' || two === '&&' || two === '||') {
      out.push({ kind: 'op', value: two })
      i += 2
      continue
    }
    if (ch === '(' || ch === ')' || ch === ',' || ch === '!') {
      out.push({ kind: 'op', value: ch })
      i++
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let id = ''
      while (i < expr.length && /[A-Za-z0-9_.-]/.test(expr[i])) id += expr[i++]
      if (id === 'true') out.push({ kind: 'bool', value: true })
      else if (id === 'false') out.push({ kind: 'bool', value: false })
      else out.push({ kind: 'id', value: id })
      continue
    }
    return null
  }
  return out
}

function evalGhaExpr(expr: string, ctx: Record<string, string>): GhaVal | undefined {
  const tokens = tokenizeGha(expr)
  if (!tokens || !tokens.length) return undefined
  let pos = 0
  const peek = () => tokens[pos]
  const next = () => tokens[pos++]
  const truthy = (v: GhaVal) => (typeof v === 'boolean' ? v : v.length > 0)

  function parseOr(): GhaVal | undefined {
    let left = parseAnd()
    if (left === undefined) return undefined
    while (peek()?.kind === 'op' && peek()?.value === '||') {
      next()
      const right = parseAnd()
      if (right === undefined) return undefined
      left = truthy(left) ? left : right
    }
    return left
  }

  function parseAnd(): GhaVal | undefined {
    let left = parseEq()
    if (left === undefined) return undefined
    while (peek()?.kind === 'op' && peek()?.value === '&&') {
      next()
      const right = parseEq()
      if (right === undefined) return undefined
      left = truthy(left) ? right : left
    }
    return left
  }

  function parseEq(): GhaVal | undefined {
    let left = parseUnary()
    if (left === undefined) return undefined
    while (peek()?.kind === 'op' && (peek()?.value === '==' || peek()?.value === '!=')) {
      const op = next().value
      const right = parseUnary()
      if (right === undefined) return undefined
      left = op === '==' ? left === right : left !== right
    }
    return left
  }

  function parseUnary(): GhaVal | undefined {
    if (peek()?.kind === 'op' && peek()?.value === '!') {
      next()
      const v = parseUnary()
      if (v === undefined) return undefined
      return !truthy(v)
    }
    return parsePrimary()
  }

  function parsePrimary(): GhaVal | undefined {
    const tok = next()
    if (!tok) return undefined
    if (tok.kind === 'str' || tok.kind === 'bool') return tok.value
    if (tok.kind === 'op' && tok.value === '(') {
      const inner = parseOr()
      const close = next()
      if (inner === undefined || close?.kind !== 'op' || close.value !== ')') return undefined
      return inner
    }
    if (tok.kind === 'id') {
      if (tok.value === 'format' && peek()?.kind === 'op' && peek()?.value === '(') {
        next()
        const args: GhaVal[] = []
        if (!(peek()?.kind === 'op' && peek()?.value === ')')) {
          while (true) {
            const arg = parseOr()
            if (arg === undefined) return undefined
            args.push(arg)
            if (peek()?.kind === 'op' && peek()?.value === ',') {
              next()
              continue
            }
            break
          }
        }
        const close = next()
        if (close?.kind !== 'op' || close.value !== ')' || !args.length || typeof args[0] !== 'string')
          return undefined
        return args[0].replace(/\{(\d+)\}/g, (_m, idxStr) => {
          const idx = Number(idxStr) + 1
          return idx < args.length ? String(args[idx]) : ''
        })
      }
      if (Object.hasOwn(ctx, tok.value)) return ctx[tok.value]
      return undefined
    }
    return undefined
  }

  const val = parseOr()
  if (val === undefined || pos !== tokens.length) return undefined
  return val
}

function evalGhaTemplate(raw: string, ctx: Record<string, string>): string | undefined {
  let out = ''
  let i = 0
  while (i < raw.length) {
    const open = raw.indexOf('${{', i)
    if (open < 0) {
      out += raw.slice(i)
      break
    }
    out += raw.slice(i, open)
    const close = raw.indexOf('}}', open + 3)
    if (close < 0) return undefined
    const val = evalGhaExpr(raw.slice(open + 3, close), ctx)
    if (val === undefined) return undefined
    out += String(val)
    i = close + 2
  }
  return out
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replaceAll("''", "'")
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1)
  return s
}

// Fail-closed inspection of a workflow YAML at an exact commit SHA:
// Returns mode 'per-sha' ONLY when:
//  1. No indented job-level `concurrency:` block exists anywhere in the file,
//  2. Top-level `concurrency.group` evaluates strictly differently for two distinct `github.sha` values
//     under `push` to `refs/heads/<branch>`, AND
//  3. `cancel-in-progress` is absent, literal `false`, or evaluates strictly to `false` under `push` to `refs/heads/<branch>`.
// Also reports `cancelInProgress: true` when a serial workflow explicitly enables (or fails to prove false)
// `cancel-in-progress` under `push` to `refs/heads/<branch>`, so even a single active run is protected from cancellation.
export function inspectWorkflowMainConcurrency(
  yaml: string,
  options?: { repo?: string; branch?: string },
): WorkflowConcurrencyInfo {
  const repoSlug = options?.repo ?? 'owner/repo'
  const targetBranch = options?.branch ?? 'main'
  const lines = yaml.replaceAll('\r\n', '\n').split('\n')
  const makeCtx = (sha: string) => ({
    'github.event_name': 'push',
    'github.ref': 'refs/heads/' + targetBranch,
    'github.ref_name': targetBranch,
    'github.repository': repoSlug,
    'github.head_ref': '',
    'github.event.pull_request.head.repo.full_name': '',
    'github.sha': sha,
  })
  const ctxA = makeCtx('a'.repeat(40))
  const ctxB = makeCtx('b'.repeat(40))

  const evalCancelInProgress = (cancelRaw: string | null): boolean => {
    if (cancelRaw === null) return false
    const trimmed = cancelRaw.trim()
    if (trimmed === 'false') return false
    if (trimmed === 'true') return true
    if (trimmed.startsWith('${{') && trimmed.endsWith('}}')) {
      const inner = trimmed.slice(3, -2)
      const cA = evalGhaExpr(inner, ctxA)
      const cB = evalGhaExpr(inner, ctxB)
      return cA !== false || cB !== false
    }
    return true
  }

  // Fail closed if any job-level indented concurrency block exists (outside comments).
  let hasJobLevelConcurrency = false
  let jobCancelInProgress = false
  for (let i = 0; i < lines.length; i++) {
    const stripped = stripYamlComment(lines[i])
    const m = /^(\s+)concurrency\s*:/.exec(stripped)
    if (m) {
      hasJobLevelConcurrency = true
      const baseIndent = m[1].length
      for (let j = i + 1; j < lines.length; j++) {
        const inner = stripYamlComment(lines[j])
        if (inner.trim() === '') continue
        const indent = (inner.match(/^\s*/) ?? [''])[0].length
        if (indent <= baseIndent) break
        const cm = /^\s*cancel-in-progress\s*:\s*(.*)$/.exec(inner)
        if (cm && evalCancelInProgress(unquoteYamlScalar(cm[1].trim()))) {
          jobCancelInProgress = true
        }
      }
    }
  }
  const start = lines.findIndex((line) => /^concurrency\s*:/.test(stripYamlComment(line)))
  if (start < 0) return { mode: 'serial', cancelInProgress: jobCancelInProgress }
  const block: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    const stripped = stripYamlComment(lines[i])
    if (stripped.trim() === '') continue
    if (!/^\s+/.test(stripped)) break
    block.push(stripped)
  }
  if (!block.length) return { mode: 'serial', cancelInProgress: jobCancelInProgress }
  let groupRaw = ''
  let cancelRaw: string | null = null
  for (let i = 0; i < block.length; i++) {
    const line = block[i]
    const indent = (line.match(/^\s*/) ?? [''])[0].length
    const groupMatch = /^\s*group\s*:\s*(.*)$/.exec(line)
    if (groupMatch) {
      let rest = groupMatch[1].trim()
      if (/^[>|][+-]?$/.test(rest)) {
        const parts: string[] = []
        for (let j = i + 1; j < block.length; j++) {
          const nextIndent = (block[j].match(/^\s*/) ?? [''])[0].length
          if (nextIndent <= indent) break
          parts.push(block[j].trim())
          i = j
        }
        rest = parts.join(' ')
      } else {
        rest = unquoteYamlScalar(rest)
      }
      groupRaw = rest
      continue
    }
    const cancelMatch = /^\s*cancel-in-progress\s*:\s*(.*)$/.exec(line)
    if (cancelMatch) {
      cancelRaw = unquoteYamlScalar(cancelMatch[1].trim())
    }
  }
  const topCancelInProgress = evalCancelInProgress(cancelRaw)
  const cancelInProgress = topCancelInProgress || jobCancelInProgress
  if (hasJobLevelConcurrency || !groupRaw) return { mode: 'serial', cancelInProgress }
  const groupA = evalGhaTemplate(groupRaw, ctxA)
  const groupB = evalGhaTemplate(groupRaw, ctxB)
  if (!groupA || !groupB || groupA === groupB) return { mode: 'serial', cancelInProgress }
  if (topCancelInProgress) return { mode: 'serial', cancelInProgress: true }
  return { mode: 'per-sha', cancelInProgress: false }
}

export function classifyWorkflowMainConcurrency(
  yaml: string,
  options?: { repo?: string; branch?: string },
): 'per-sha' | 'serial' {
  return inspectWorkflowMainConcurrency(yaml, options).mode
}

async function resolveWorkflowConcurrency(
  get: Get,
  root: string,
  tipSha: string,
  wf: string,
  repo: string,
  branch: string,
  pinnedSerial: boolean,
): Promise<WorkflowConcurrencyInfo & { pinnedSerial: boolean }> {
  const key = `${root}@${tipSha}:${branch}:${wf}`
  const cached = workflowConcurrencyCache.get(key)
  if (cached) {
    return pinnedSerial
      ? { mode: 'serial', cancelInProgress: cached.cancelInProgress, pinnedSerial: true }
      : { ...cached, pinnedSerial: false }
  }
  try {
    const file = await get(root + '/contents/' + wf + '?ref=' + encodeURIComponent(tipSha))
    if (
      !file ||
      typeof file.content !== 'string' ||
      (file.encoding && file.encoding !== 'base64') ||
      !file.content.trim().length
    ) {
      // Never poison the cache on unreadable/malformed payloads; fail closed to serial + cancelInProgress.
      return { mode: 'serial', cancelInProgress: true, pinnedSerial }
    }
    const yaml = Buffer.from(file.content.replaceAll('\n', ''), 'base64').toString('utf8')
    const info = inspectWorkflowMainConcurrency(yaml, { repo, branch })
    if (workflowConcurrencyCache.size >= 64) {
      const oldest = workflowConcurrencyCache.keys().next().value
      if (oldest) workflowConcurrencyCache.delete(oldest)
    }
    workflowConcurrencyCache.set(key, info)
    return pinnedSerial
      ? { mode: 'serial', cancelInProgress: info.cancelInProgress, pinnedSerial: true }
      : { ...info, pinnedSerial: false }
  } catch (error) {
    // Never poison the cache on transient network/API failures; fail closed to serial (and cancelInProgress: true
    // on non-403/404 transient errors so a cancel-in-progress: true workflow cannot be evicted while unreadable).
    return {
      mode: 'serial',
      cancelInProgress: !isHttpPermissionOrNotFound(error),
      pinnedSerial,
    }
  }
}

function isHttpPermissionOrNotFound(error: unknown): boolean {
  const status = Number((error as { status?: unknown })?.status)
  if (status === 403 || status === 404) return true
  const msg = String((error as { message?: unknown })?.message ?? error ?? '')
  return /\b(?:403|404)\b/.test(msg) || /Not Found|Forbidden|Resource not accessible/i.test(msg)
}

async function discoverRequiredBranchChecks(
  get: Get,
  root: string,
  branch: string,
  policyChecks: readonly string[],
): Promise<{
  source: 'rulesets' | 'branch_protection' | 'policy_only' | 'unavailable' | 'error'
  requiredChecks: string[]
  error?: string
}> {
  const mergeChecks = (discovered: readonly string[]) => {
    const out: string[] = []
    for (const c of [...discovered, ...policyChecks]) {
      const trimmed = c.trim()
      if (trimmed && !out.includes(trimmed)) out.push(trimmed)
    }
    return out
  }
  const resolveSource = (
    rawSource: 'rulesets' | 'branch_protection' | 'unavailable',
    discovered: readonly string[],
  ): 'rulesets' | 'branch_protection' | 'policy_only' | 'unavailable' => {
    if (discovered.length > 0) return rawSource
    if (policyChecks.length > 0) return 'policy_only'
    return rawSource
  }
  const cacheKey = `${root}:${branch}`
  const cached = branchProtectionCache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < BRANCH_PROTECTION_CACHE_TTL_MS) {
    return {
      source: resolveSource(cached.rawSource, cached.checks),
      requiredChecks: mergeChecks(cached.checks),
    }
  }
  const storeCache = (
    rawSource: 'rulesets' | 'branch_protection' | 'unavailable',
    checksList: string[],
  ) => {
    if (branchProtectionCache.size >= 32) {
      const oldest = branchProtectionCache.keys().next().value
      if (oldest) branchProtectionCache.delete(oldest)
    }
    branchProtectionCache.set(cacheKey, { rawSource, checks: checksList, cachedAt: Date.now() })
  }

  let rulesRaw: unknown
  try {
    rulesRaw = await get(root + '/rules/branches/' + encodeURIComponent(branch))
  } catch (error) {
    if (!isHttpPermissionOrNotFound(error)) {
      return {
        source: 'error',
        requiredChecks: mergeChecks([]),
        error: String((error as { message?: unknown })?.message ?? error),
      }
    }
    // Rulesets endpoint unavailable (403/404); attempt classic branch protection fallback once.
    try {
      const br = await get(root + '/branches/' + encodeURIComponent(branch))
      const rsc = br?.protection?.enabled ? br?.protection?.required_status_checks : null
      const classic: string[] = []
      if (Array.isArray(rsc?.contexts)) {
        for (const ctx of rsc.contexts) if (typeof ctx === 'string' && ctx.trim()) classic.push(ctx.trim())
      }
      if (Array.isArray(rsc?.checks)) {
        for (const ch of rsc.checks)
          if (typeof ch?.context === 'string' && ch.context.trim()) classic.push(ch.context.trim())
      }
      const rawSource = classic.length ? 'branch_protection' : 'unavailable'
      storeCache(rawSource, classic)
      return { source: resolveSource(rawSource, classic), requiredChecks: mergeChecks(classic) }
    } catch (fallbackError) {
      if (!isHttpPermissionOrNotFound(fallbackError)) {
        // Never cache transient errors on classic branch protection fallback; fail closed.
        return {
          source: 'error',
          requiredChecks: mergeChecks([]),
          error: String((fallbackError as { message?: unknown })?.message ?? fallbackError),
        }
      }
      storeCache('unavailable', [])
      return { source: resolveSource('unavailable', []), requiredChecks: mergeChecks([]) }
    }
  }

  if (!Array.isArray(rulesRaw)) {
    return {
      source: 'error',
      requiredChecks: mergeChecks([]),
      error: 'Malformed branch ruleset payload (expected array).',
    }
  }
  const rulesetChecks: string[] = []
  for (const rule of rulesRaw as {
    type?: unknown
    parameters?: { required_status_checks?: { context?: unknown }[] }
  }[]) {
    if (rule?.type !== 'required_status_checks') continue
    const list = rule.parameters?.required_status_checks
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item?.context === 'string' && item.context.trim()) {
        rulesetChecks.push(item.context.trim())
      }
    }
  }
  storeCache('rulesets', rulesetChecks)
  return { source: resolveSource('rulesets', rulesetChecks), requiredChecks: mergeChecks(rulesetChecks) }
}

async function fetchCheckRunWorkflowRefs(
  get: Get,
  root: string,
  sha: string,
  cacheKeySuffix: string | null,
): Promise<{ name: string; checkSuiteId: number | null; runId: number | null; isActions: boolean }[] | null> {
  const cacheKey = cacheKeySuffix ? `${root}@${sha}:${cacheKeySuffix}` : null
  if (cacheKey) {
    const cached = completedCheckRunsCache.get(cacheKey)
    if (cached) return cached
  }
  const data = await get(root + '/commits/' + sha + '/check-runs?filter=latest&per_page=100')
  if (!Array.isArray(data?.check_runs)) return null
  const totalCount = Number(data?.total_count ?? data.check_runs.length)
  if (!Number.isFinite(totalCount) || totalCount > data.check_runs.length) return null
  const mapped = (
    data.check_runs as {
      name?: unknown
      check_suite?: { id?: unknown }
      html_url?: unknown
      details_url?: unknown
    }[]
  )
    .filter((cr) => typeof cr?.name === 'string' && cr.name.trim().length > 0)
    .map((cr) => {
      const url = String(cr.html_url || cr.details_url || '')
      const runMatch = /\/actions\/runs\/(\d+)/.exec(url)
      const suiteId = typeof cr.check_suite?.id === 'number' ? cr.check_suite.id : null
      const runId = runMatch ? Number(runMatch[1]) : null
      return {
        name: String(cr.name).trim(),
        checkSuiteId: suiteId,
        runId,
        isActions: runId !== null,
      }
    })
  if (cacheKey) {
    if (completedCheckRunsCache.size >= 32) {
      const oldest = completedCheckRunsCache.keys().next().value
      if (oldest) completedCheckRunsCache.delete(oldest)
    }
    completedCheckRunsCache.set(cacheKey, mapped)
  }
  return mapped
}

// Inspect active GitHub Actions push runs on the target branch across all SHAs so continuousLanding never pushes
// while a serial workflow's concurrency group already has an active/queued run that would be evicted (jobs=0).
// Discovers required status checks from branch rulesets/protection + policy.requiredMainChecks, maps them to
// their owning push workflows (catching unwatched required workflows), keeps serial deployment workflows serial,
// and surfaces every unrecovered cancelled push run across recently landed/push SHAs for read-only recovery.
export async function mainPushQueue(
  get: Get,
  root: string,
  tipSha: string,
  repo: string,
  branch: string,
  landedBatches: readonly { head: string; issues: readonly number[] }[] = [],
  options?: {
    maxConcurrentMainRuns?: number
    requiredMainWorkflows?: readonly string[]
    requiredMainChecks?: readonly string[]
    serialMainWorkflows?: readonly string[]
    discoverProtection?: boolean
    allowFailedTip?: boolean
  },
): Promise<MainPushQueueStatus> {
  const policy = repoPolicy(repo)
  const requiredWorkflows = [...(options?.requiredMainWorkflows ?? policy.requiredMainWorkflows ?? [])]
  const policyRequiredChecks = [...(options?.requiredMainChecks ?? policy.requiredMainChecks ?? [])]
  const serialSet = new Set(options?.serialMainWorkflows ?? policy.serialMainWorkflows ?? [])
  const discoverProtection = options?.discoverProtection !== false
  const expectedBranch = policy.branch ?? branch
  if (branch !== expectedBranch || (!requiredWorkflows.length && !policyRequiredChecks.length && !discoverProtection)) {
    return { safeToAdvance: true, workflows: [], cancelledMainRuns: [] }
  }
  const rawCap = options?.maxConcurrentMainRuns
  const maxInFlight = Number.isFinite(rawCap) ? Math.max(1, Math.min(20, Math.floor(rawCap!))) : 8
  const [runs, protection] = await Promise.all([
    get(root + '/actions/runs?event=push&branch=' + encodeURIComponent(branch) + '&per_page=100'),
    discoverProtection
      ? discoverRequiredBranchChecks(get, root, branch, policyRequiredChecks)
      : Promise.resolve({
          source: 'policy_only' as const,
          requiredChecks: [...policyRequiredChecks],
        }),
  ])
  if (protection.source === 'error') {
    return {
      safeToAdvance: false,
      reason: 'target_ci_concurrency_unknown',
      workflows: [],
      workflowCoverage: {
        protectionSource: 'error',
        requiredChecks: protection.requiredChecks,
        configuredWorkflows: requiredWorkflows,
        discoveredRequiredWorkflows: [],
        unwatchedRequiredWorkflows: [],
        externalRequiredChecks: [],
        unmappedRequiredChecks: [...protection.requiredChecks],
        serialWorkflows: [],
        ...(protection.error ? { error: protection.error } : {}),
      },
      cancelledMainRuns: [],
    }
  }
  const workflowRuns: {
    id?: number
    run_attempt?: number
    path?: string
    check_suite_id?: number
    event?: string
    head_branch?: string
    head_sha?: string
    status?: string
    conclusion?: string | null
    html_url?: string
  }[] | null = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : null
  if (!workflowRuns) {
    return {
      safeToAdvance: false,
      reason: 'target_ci_concurrency_unknown',
      workflows: [],
      cancelledMainRuns: [],
    }
  }
  const totalCount = Number(runs?.total_count ?? workflowRuns.length)
  const oldestOnPage = workflowRuns[workflowRuns.length - 1]
  if (
    !Number.isFinite(totalCount) ||
    (workflowRuns.length < 100 && totalCount > workflowRuns.length) ||
    (workflowRuns.length >= 100 &&
      totalCount > workflowRuns.length &&
      (!oldestOnPage || oldestOnPage.status !== 'completed'))
  ) {
    return {
      safeToAdvance: false,
      reason: 'target_ci_concurrency_unknown',
      workflows: [],
      cancelledMainRuns: [],
    }
  }

  const branchPushRuns = workflowRuns.filter((r) => r.event === 'push' && r.head_branch === branch)
  const runIdToPath = new Map<number, string>()
  const suiteIdToPath = new Map<number, string>()
  for (const r of branchPushRuns) {
    if (!r.path) continue
    if (typeof r.id === 'number') runIdToPath.set(r.id, r.path)
    if (typeof r.check_suite_id === 'number') suiteIdToPath.set(r.check_suite_id, r.path)
  }

  // Map branch-protection + policy required checks to owning push workflows via check-runs.
  const workflowToChecks = new Map<string, string[]>()
  const checkToWorkflow = new Map<string, string>()
  const externalRequiredChecks: string[] = []
  const unmappedRequiredChecks: string[] = []
  const effectiveRequiredChecks = protection.requiredChecks
  if (effectiveRequiredChecks.length > 0 && branchPushRuns.length > 0) {
    const candidateShas: { sha: string; cacheKeySuffix: string | null }[] = []
    const tipPushRuns = branchPushRuns.filter((r) => r.head_sha === tipSha)
    if (tipPushRuns.length > 0) {
      // Never cache tipSha check-runs; slow or unwatched workflows may still be spawning or rerunning.
      candidateShas.push({ sha: tipSha, cacheKeySuffix: null })
    }
    const otherShas = new Set<string>()
    for (const r of branchPushRuns) {
      if (r.head_sha && r.head_sha !== tipSha && r.status === 'completed') otherShas.add(r.head_sha)
    }
    // Walk up to 5 recent SHAs with passing runs, prioritizing those with the most completed successes so a
    // partially evicted intermediate SHA (jobs=0 on unwatched workflows) never blinds check-to-workflow mapping.
    const historicalCandidates: { sha: string; successCount: number; maxId: number; cacheKeySuffix: string | null }[] =
      []
    for (const sha of otherShas) {
      const shaRuns = branchPushRuns.filter((r) => r.head_sha === sha)
      const successCount = shaRuns.filter((r) => r.status === 'completed' && r.conclusion === 'success').length
      if (!successCount) continue
      const maxId = shaRuns.reduce((m, r) => Math.max(m, Number(r.id ?? 0)), 0)
      const allCompleted = shaRuns.every((r) => r.status === 'completed')
      const fingerprint = allCompleted
        ? shaRuns
            .map((r) => `${r.id ?? 0}:${r.status ?? ''}:${r.conclusion ?? ''}:${r.run_attempt ?? 1}`)
            .sort()
            .join(',')
        : null
      historicalCandidates.push({ sha, successCount, maxId, cacheKeySuffix: fingerprint })
    }
    historicalCandidates
      .sort((a, b) => b.successCount - a.successCount || b.maxId - a.maxId)
      .slice(0, 5)
      .forEach((c) => candidateShas.push({ sha: c.sha, cacheKeySuffix: c.cacheKeySuffix }))

    const seenExternal = new Set<string>()
    let checkRunsError: string | undefined
    for (const target of candidateShas) {
      const remaining = effectiveRequiredChecks.filter((c) => !checkToWorkflow.has(c))
      if (!remaining.length) break
      let refs: Awaited<ReturnType<typeof fetchCheckRunWorkflowRefs>>
      try {
        refs = await fetchCheckRunWorkflowRefs(get, root, target.sha, target.cacheKeySuffix)
      } catch (error) {
        if (!isHttpPermissionOrNotFound(error)) {
          checkRunsError = String((error as { message?: unknown })?.message ?? error)
          break
        }
        continue
      }
      if (!refs) {
        checkRunsError = 'Incomplete or malformed check-runs payload while mapping required checks.'
        break
      }
      for (const name of remaining) {
        const matches = refs.filter((ref) => ref.name === name)
        if (!matches.length) continue
        let resolvedPath: string | undefined
        for (const match of matches) {
          if (match.runId !== null && runIdToPath.has(match.runId)) {
            resolvedPath = runIdToPath.get(match.runId)
            break
          }
          if (match.checkSuiteId !== null && suiteIdToPath.has(match.checkSuiteId)) {
            resolvedPath = suiteIdToPath.get(match.checkSuiteId)
            break
          }
        }
        if (resolvedPath) {
          checkToWorkflow.set(name, resolvedPath)
          const list = workflowToChecks.get(resolvedPath) ?? []
          if (!list.includes(name)) list.push(name)
          workflowToChecks.set(resolvedPath, list)
        } else if (matches.every((m) => !m.isActions)) {
          seenExternal.add(name)
        }
      }
    }
    if (checkRunsError) {
      return {
        safeToAdvance: false,
        reason: 'target_ci_concurrency_unknown',
        workflows: [],
        workflowCoverage: {
          protectionSource: protection.source,
          requiredChecks: effectiveRequiredChecks,
          configuredWorkflows: requiredWorkflows,
          discoveredRequiredWorkflows: [],
          unwatchedRequiredWorkflows: [],
          externalRequiredChecks: [],
          unmappedRequiredChecks: [...effectiveRequiredChecks],
          serialWorkflows: [],
          error: checkRunsError,
        },
        cancelledMainRuns: [],
      }
    }
    for (const name of effectiveRequiredChecks) {
      if (checkToWorkflow.has(name)) continue
      if (seenExternal.has(name)) externalRequiredChecks.push(name)
      else unmappedRequiredChecks.push(name)
    }
  } else if (effectiveRequiredChecks.length > 0) {
    unmappedRequiredChecks.push(...effectiveRequiredChecks)
  }

  const configuredSet = new Set(requiredWorkflows)
  const discoveredRequiredSet = new Set(workflowToChecks.keys())
  const observedPushSet = new Set<string>()
  for (const r of branchPushRuns) {
    if (!r.path || configuredSet.has(r.path) || discoveredRequiredSet.has(r.path)) continue
    if (r.status !== 'completed' || r.head_sha === tipSha) {
      observedPushSet.add(r.path)
    }
  }
  const allWatched: {
    workflow: string
    role: 'required_configured' | 'required_discovered' | 'observed_push'
  }[] = [
    ...requiredWorkflows.map((workflow) => ({ workflow, role: 'required_configured' as const })),
    ...[...discoveredRequiredSet]
      .filter((workflow) => !configuredSet.has(workflow))
      .map((workflow) => ({ workflow, role: 'required_discovered' as const })),
    ...[...observedPushSet].map((workflow) => ({ workflow, role: 'observed_push' as const })),
  ]

  const concurrencyInfos = await Promise.all(
    allWatched.map(({ workflow }) =>
      resolveWorkflowConcurrency(get, root, tipSha, workflow, repo, branch, serialSet.has(workflow)),
    ),
  )

  const workflows: MainWorkflowQueueState[] = []
  const concurrencyByWorkflow = new Map<string, WorkflowConcurrencyInfo & { pinnedSerial: boolean }>()
  let blocker:
    | {
        reason: 'target_ci_concurrency_queue' | 'target_ci_inflight_cap' | 'workflow_run_not_spawned' | 'target_ci'
        workflow: string
        queuedRunId: number | null
        queuedHead: string | null
        runningRunId: number | null
        runningHead: string | null
      }
    | undefined

  for (let idx = 0; idx < allWatched.length; idx++) {
    const { workflow: wf, role } = allWatched[idx]
    const info = concurrencyInfos[idx]
    concurrencyByWorkflow.set(wf, info)
    const concurrencyMode = info.mode
    const requiredChecksForWf = workflowToChecks.get(wf) ?? []
    const wfRuns = branchPushRuns
      .filter((r) => r.path === wf)
      .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
    const tipRun = wfRuns.find((r) => r.head_sha === tipSha)
    const active = wfRuns.filter((r) => r.status !== 'completed')
    const running = active.filter((r) => r.status === 'in_progress')
    const queued = active.filter((r) => r.status !== 'in_progress')
    const tipActiveCount = active.filter((r) => r.head_sha === tipSha).length

    let safe = true
    let reason: MainWorkflowQueueState['reason']
    const tipAlreadyHasCompletedFailure = branchPushRuns.some(
      (r) =>
        r.head_sha === tipSha &&
        r.status === 'completed' &&
        Boolean(r.conclusion) &&
        !['success', 'neutral', 'skipped'].includes(String(r.conclusion)),
    )
    if (role !== 'observed_push') {
      if (!tipRun) {
        // When a direct repair is healing a broken tip where another workflow already finished failing
        // and no runs are active in this workflow, do not permanently deadlock on workflow_run_not_spawned
        // (e.g., if the broken commit itself prevented this workflow from spawning). Still enforce all
        // concurrency-queue checks below.
        if (!(options?.allowFailedTip && active.length === 0 && tipAlreadyHasCompletedFailure)) {
          safe = false
          reason = 'workflow_run_not_spawned'
        }
      } else if (!options?.allowFailedTip && tipRun.status === 'completed' && tipRun.conclusion !== 'success') {
        safe = false
        reason = 'target_ci'
      }
    } else if (info.pinnedSerial && active.length > 0 && !tipRun) {
      // Hold spawn-lag window on pinned serial workflows (e.g. deployment/release) while an earlier run is active
      // so a subsequent push cannot evict the spawning run for tipSha.
      safe = false
      reason = 'workflow_run_not_spawned'
    }
    if (safe) {
      if (concurrencyMode === 'per-sha') {
        if (tipActiveCount > 1) {
          safe = false
          reason = 'target_ci_concurrency_queue'
        } else if (active.length >= maxInFlight) {
          safe = false
          reason = 'target_ci_inflight_cap'
        }
      } else if (info.cancelInProgress ? active.length > 0 : queued.length > 0 || running.length > 1) {
        safe = false
        reason = 'target_ci_concurrency_queue'
      }
    }
    const wfState: MainWorkflowQueueState = {
      workflow: wf,
      role,
      ...(requiredChecksForWf.length ? { requiredChecks: requiredChecksForWf } : {}),
      concurrencyMode,
      ...(info.cancelInProgress ? { cancelInProgress: true } : {}),
      ...(info.pinnedSerial ? { pinnedSerial: true } : {}),
      activeCount: active.length,
      safeToAdvance: safe,
      ...(reason ? { reason } : {}),
      tipRunId: tipRun?.id ? Number(tipRun.id) : null,
      tipStatus: tipRun?.status ?? null,
      tipConclusion: tipRun?.conclusion ?? null,
      runningRunId: running[0]?.id ? Number(running[0].id) : null,
      runningHead: running[0]?.head_sha ?? null,
      queuedRunId: queued[0]?.id ? Number(queued[0].id) : null,
      queuedHead: queued[0]?.head_sha ?? null,
    }
    workflows.push(wfState)
    if (!safe && !blocker && reason) {
      blocker = {
        reason,
        workflow: wf,
        queuedRunId: wfState.queuedRunId,
        queuedHead: wfState.queuedHead,
        runningRunId: wfState.runningRunId,
        runningHead: wfState.runningHead,
      }
    }
  }

  // Scan ALL push workflows (not just configured requiredMainWorkflows) across recently landed SHAs
  // plus any recent push SHAs on the target branch that have unrecovered cancelled runs.
  const cancelledMainRuns: CancelledMainRun[] = []
  const shaTargets: { head: string; issues: number[] }[] = []
  const seenHeads = new Set<string>()
  for (const b of landedBatches) {
    if (!b.head || seenHeads.has(b.head)) continue
    seenHeads.add(b.head)
    shaTargets.push({ head: b.head, issues: [...b.issues] })
    if (shaTargets.length >= 10) break
  }
  for (const r of branchPushRuns) {
    if (shaTargets.length >= 10) break
    if (
      r.head_sha &&
      !seenHeads.has(r.head_sha) &&
      r.status === 'completed' &&
      r.conclusion === 'cancelled'
    ) {
      seenHeads.add(r.head_sha)
      shaTargets.push({ head: r.head_sha, issues: [] })
    }
  }

  let jobsFetches = 0
  for (const target of shaTargets) {
    const shaWorkflows = new Set<string>()
    for (const r of branchPushRuns) {
      if (r.head_sha === target.head && r.path) shaWorkflows.add(r.path)
    }
    for (const wf of shaWorkflows) {
      const matching = branchPushRuns
        .filter((r) => r.path === wf && r.head_sha === target.head)
        .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
      if (!matching.length) continue
      const hasSuccess = matching.some((r) => r.status === 'completed' && r.conclusion === 'success')
      const hasActive = matching.some((r) => r.status !== 'completed')
      const latest = matching[0]
      if (!hasSuccess && !hasActive && latest.status === 'completed' && latest.conclusion === 'cancelled' && latest.id) {
        const runId = Number(latest.id)
        const jobsCacheKey = `${runId}:${latest.run_attempt ?? 1}`
        let jobsCount: number | null = completedCancelledJobsCache.has(jobsCacheKey)
          ? completedCancelledJobsCache.get(jobsCacheKey)!
          : null
        if (jobsCount === null && jobsFetches < 20) {
          jobsFetches++
          try {
            const jobs = await get(root + '/actions/runs/' + runId + '/jobs?per_page=1')
            const count = Number(jobs?.total_count ?? (Array.isArray(jobs?.jobs) ? jobs.jobs.length : 0))
            if (Number.isFinite(count)) {
              jobsCount = count
              if (completedCancelledJobsCache.size >= 128) {
                const oldest = completedCancelledJobsCache.keys().next().value
                if (oldest !== undefined) completedCancelledJobsCache.delete(oldest)
              }
              completedCancelledJobsCache.set(jobsCacheKey, count)
            }
          } catch {
            jobsCount = null
          }
        }
        const wfChecks = workflowToChecks.get(wf) ?? []
        const isRequired = configuredSet.has(wf) || discoveredRequiredSet.has(wf)
        const info = concurrencyByWorkflow.get(wf)
        cancelledMainRuns.push({
          runId,
          workflow: wf,
          head: target.head,
          issues: [...target.issues],
          conclusion: 'cancelled',
          jobsCount,
          evicted: jobsCount === 0,
          url: latest.html_url || '',
          required: isRequired,
          ...(wfChecks.length ? { requiredChecks: wfChecks } : {}),
          ...(info ? { concurrencyMode: info.mode } : {}),
          requiresApproval: true,
          nextAction: 'approve_ci_rerun_or_reverify',
        })
      }
    }
  }

  const cancelledShaMap = new Map<string, CancelledMainShaSummary>()
  for (const run of cancelledMainRuns) {
    const existing = cancelledShaMap.get(run.head)
    if (!existing) {
      cancelledShaMap.set(run.head, {
        head: run.head,
        issues: [...run.issues],
        cancelledCount: 1,
        evictedCount: run.evicted ? 1 : 0,
        missingRequiredChecks: [...(run.requiredChecks ?? [])],
        workflows: [run.workflow],
        verifiedBlocked: true,
        requiresApproval: true,
        nextAction: 'approve_ci_rerun_or_reverify',
      })
    } else {
      existing.cancelledCount++
      if (run.evicted) existing.evictedCount++
      if (!existing.workflows.includes(run.workflow)) existing.workflows.push(run.workflow)
      for (const ch of run.requiredChecks ?? []) {
        if (!existing.missingRequiredChecks.includes(ch)) existing.missingRequiredChecks.push(ch)
      }
    }
  }
  const cancelledMainShas = [...cancelledShaMap.values()]

  const discoveredRequiredWorkflows = [...discoveredRequiredSet].map((workflow) => ({
    workflow,
    checks: workflowToChecks.get(workflow) ?? [],
    concurrencyMode: concurrencyByWorkflow.get(workflow)?.mode ?? ('serial' as const),
    configured: configuredSet.has(workflow),
  }))
  const unwatchedRequiredWorkflows = discoveredRequiredWorkflows
    .filter((w) => !w.configured)
    .map(({ workflow, checks: wfChecks, concurrencyMode }) => ({
      workflow,
      checks: wfChecks,
      concurrencyMode,
    }))
  const serialWorkflows = workflows
    .filter((w) => w.concurrencyMode === 'serial')
    .map((w) => ({
      workflow: w.workflow,
      required: w.role !== 'observed_push',
      pinnedSerial: Boolean(w.pinnedSerial),
      checks: w.requiredChecks ?? [],
      cancelInProgress: Boolean(w.cancelInProgress),
    }))
  const workflowCoverage: MainWorkflowCoverage = {
    protectionSource: protection.source,
    requiredChecks: effectiveRequiredChecks,
    configuredWorkflows: requiredWorkflows,
    discoveredRequiredWorkflows,
    unwatchedRequiredWorkflows,
    externalRequiredChecks,
    unmappedRequiredChecks,
    serialWorkflows,
  }

  return {
    safeToAdvance: !blocker,
    ...(blocker ?? {}),
    workflows,
    workflowCoverage,
    cancelledMainRuns,
    ...(cancelledMainShas.length ? { cancelledMainShas } : {}),
  }
}

export async function branchTip(get: Get, root: string, branch: string): Promise<string> {
  const ref = await get(root + '/branches/' + encodeURIComponent(branch))
  const sha = ref?.commit?.sha
  if (!sha) throw Error('Target branch missing. Refresh before continuing.')
  return sha
}

export const PR_EDIT_MAX_COMPARE_FILES = 300

const FULL_SHA_RE = /^[0-9a-f]{40}$/i

export type StaleBaseDiff = {
  prBaseSha: string
  mergeBaseSha: string
  targetSha: string
  reportedChangedFiles: number
  actualChangedFiles: number
  status: 'ahead' | 'diverged'
  behindBy: number
  mainSinceMergeBaseVerified: boolean
  mainSinceMergeBaseFiles?: number
  mainChangedOverlappingFiles?: string[]
}

export type StaleBaseCompareResolution =
  | {
      applied: true
      files: string[]
      fileEntryCount: number
      diff: StaleBaseDiff
    }
  | {
      applied: false
      reason: string
    }

function extractValidCompareFiles(
  rawFiles: unknown,
  maxFiles = PR_EDIT_MAX_COMPARE_FILES,
): { ok: true; files: string[]; entryCount: number } | { ok: false; reason: string } {
  if (!Array.isArray(rawFiles)) return { ok: false, reason: 'compare_files_missing' }
  if (rawFiles.length === 0) return { ok: false, reason: 'compare_files_empty' }
  if (rawFiles.length >= maxFiles)
    return { ok: false, reason: `compare_files_at_or_above_limit (${rawFiles.length} >= ${maxFiles})` }
  const out: string[] = []
  for (const f of rawFiles as { filename?: unknown; previous_filename?: unknown }[]) {
    if (typeof f?.filename !== 'string' || !f.filename.trim())
      return { ok: false, reason: 'compare_filename_invalid' }
    out.push(f.filename)
    if (f.previous_filename != null) {
      if (typeof f.previous_filename !== 'string' || !f.previous_filename.trim())
        return { ok: false, reason: 'compare_previous_filename_invalid' }
      out.push(f.previous_filename)
    }
  }
  return { ok: true, files: [...new Set(out)], entryCount: rawFiles.length }
}

// Fail-closed stale PR base.sha resolver: when GitHub's stored pr.base.sha lags behind the live
// default branch tip and inflates reported changed_files >= 300, prove the exact untruncated
// merge-base(target, head)..head diff (< 300 files) via three-dot compare and verify ancestry.
export async function resolveStaleBaseCompare(
  get: Get,
  root: string,
  input: {
    prNumber: number
    headSha: string
    prBaseSha: string
    targetSha: string
    targetRef: string
    defaultBranch: string
    reportedChangedFiles: number
    requireDivergedMainCheck?: boolean
  },
): Promise<StaleBaseCompareResolution> {
  if (input.targetRef !== input.defaultBranch)
    return { applied: false, reason: 'non_default_branch_target' }
  if (!Number.isFinite(input.reportedChangedFiles) || input.reportedChangedFiles < PR_EDIT_MAX_COMPARE_FILES)
    return { applied: false, reason: 'below_compare_limit' }
  if (
    !FULL_SHA_RE.test(input.headSha) ||
    !FULL_SHA_RE.test(input.prBaseSha) ||
    !FULL_SHA_RE.test(input.targetSha)
  ) {
    return { applied: false, reason: 'invalid_sha' }
  }
  if (input.prBaseSha.toLowerCase() === input.targetSha.toLowerCase())
    return { applied: false, reason: 'pr_base_already_matches_target' }

  let cmp: any
  try {
    cmp = await get(
      root +
        '/compare/' +
        encodeURIComponent(input.targetSha) +
        '...' +
        encodeURIComponent(input.headSha),
    )
  } catch {
    return { applied: false, reason: 'compare_unavailable' }
  }
  const status = cmp?.status
  if (status !== 'ahead' && status !== 'diverged')
    return { applied: false, reason: `compare_status_${String(status ?? 'unknown')}` }
  const mergeBaseSha = typeof cmp?.merge_base_commit?.sha === 'string' ? cmp.merge_base_commit.sha : ''
  if (!FULL_SHA_RE.test(mergeBaseSha)) return { applied: false, reason: 'merge_base_missing' }
  if (mergeBaseSha.toLowerCase() === input.prBaseSha.toLowerCase())
    return { applied: false, reason: 'merge_base_equals_pr_base_no_stale_inflation' }
  if (status === 'ahead' && mergeBaseSha.toLowerCase() !== input.targetSha.toLowerCase())
    return { applied: false, reason: 'ahead_merge_base_mismatch' }

  const extracted = extractValidCompareFiles(cmp?.files, PR_EDIT_MAX_COMPARE_FILES)
  if (!extracted.ok) return { applied: false, reason: 'reason' in extracted ? extracted.reason : 'compare_files_invalid' }

  const behindBy = typeof cmp?.behind_by === 'number' && cmp.behind_by >= 0 ? cmp.behind_by : 0
  if (status === 'ahead' && behindBy !== 0)
    return { applied: false, reason: `ahead_nonzero_behind_by (${behindBy})` }
  let mainSinceMergeBaseVerified = status === 'ahead' && behindBy === 0
  let mainSinceMergeBaseFiles: number | undefined
  let mainChangedOverlappingFiles: string[] | undefined
  let divergedMainCheckReason: string | undefined

  if (status === 'diverged' || mergeBaseSha.toLowerCase() !== input.targetSha.toLowerCase()) {
    let mainCmp: any
    try {
      mainCmp = await get(
        root +
          '/compare/' +
          encodeURIComponent(mergeBaseSha) +
          '...' +
          encodeURIComponent(input.targetSha),
      )
    } catch {
      return { applied: false, reason: 'merge_base_to_target_compare_unavailable' }
    }
    if (mainCmp?.status !== 'ahead')
      return { applied: false, reason: `merge_base_not_ancestor_of_target (${String(mainCmp?.status ?? 'unknown')})` }
    if (Array.isArray(mainCmp?.files) && mainCmp.files.length < PR_EDIT_MAX_COMPARE_FILES) {
      let validMainEntries = true
      const mainPaths: string[] = []
      for (const f of mainCmp.files as { filename?: unknown; previous_filename?: unknown }[]) {
        if (typeof f?.filename !== 'string' || !f.filename.trim()) {
          validMainEntries = false
          break
        }
        mainPaths.push(f.filename)
        if (f.previous_filename != null) {
          if (typeof f.previous_filename !== 'string' || !f.previous_filename.trim()) {
            validMainEntries = false
            break
          }
          mainPaths.push(f.previous_filename)
        }
      }
      if (validMainEntries) {
        mainSinceMergeBaseVerified = true
        mainSinceMergeBaseFiles = mainCmp.files.length
        const normPath = (p: string) => p.replace(/\\/g, '/').replace(/^\/+/, '')
        const prPathSet = new Set(extracted.files.map(normPath))
        const overlaps = [...new Set(mainPaths.filter((mp) => prPathSet.has(normPath(mp))))].sort()
        if (overlaps.length) mainChangedOverlappingFiles = overlaps
      } else {
        divergedMainCheckReason = 'diverged_main_diff_invalid_entry'
      }
    } else {
      divergedMainCheckReason =
        'diverged_main_diff_unverifiable_or_above_limit (' +
        String(Array.isArray(mainCmp?.files) ? mainCmp.files.length : 'unavailable') +
        ')'
    }
  }

  if (input.requireDivergedMainCheck && !mainSinceMergeBaseVerified) {
    return {
      applied: false,
      reason: divergedMainCheckReason ?? 'diverged_main_diff_unverifiable',
    }
  }

  return {
    applied: true,
    files: extracted.files,
    fileEntryCount: extracted.entryCount,
    diff: {
      prBaseSha: input.prBaseSha,
      mergeBaseSha,
      targetSha: input.targetSha,
      reportedChangedFiles: input.reportedChangedFiles,
      actualChangedFiles: extracted.entryCount,
      status,
      behindBy,
      mainSinceMergeBaseVerified,
      ...(mainSinceMergeBaseFiles !== undefined ? { mainSinceMergeBaseFiles } : {}),
      ...(mainChangedOverlappingFiles?.length ? { mainChangedOverlappingFiles } : {}),
    },
  }
}

export type PullEditPath = 'incremental_edit' | 'replacement_from_main' | 'ineligible'

export type PullEditFeasibility = {
  editPath: PullEditPath
  editEligible: boolean
  replaceFromMainEligible?: boolean
  prChangedFiles?: number
  targetDivergenceCommits?: number
  targetDivergenceFiles?: number
  maxCompareFiles: number
  staleBaseDiff?: StaleBaseDiff
  reason?: string
}

export function assessPullEditPath(
  p: {
    number: number
    source: string | null
    author?: string
    target: string
    base: string
    prBaseSha?: string
    mergeable?: string
    labels: readonly string[]
    files?: readonly string[]
    changedFiles?: number
    staleBaseDiff?: StaleBaseDiff
    nextAction?: string
  },
  defaultBranch: string,
  policy: RepoPolicy,
  options?: {
    canEditPull?: boolean
    targetDivergenceCommits?: number
    targetDivergenceFiles?: number
    targetDivergenceUnavailable?: boolean
    targetDivergenceOutsidePaths?: readonly string[]
  },
): PullEditFeasibility {
  const changedCount = p.staleBaseDiff ? p.staleBaseDiff.actualChangedFiles : (p.changedFiles ?? p.files?.length)
  const baseInfo = {
    ...(typeof changedCount === 'number' ? { prChangedFiles: changedCount } : {}),
    ...(typeof options?.targetDivergenceCommits === 'number'
      ? { targetDivergenceCommits: options.targetDivergenceCommits }
      : {}),
    ...(typeof options?.targetDivergenceFiles === 'number'
      ? { targetDivergenceFiles: options.targetDivergenceFiles }
      : {}),
    ...(p.staleBaseDiff ? { staleBaseDiff: p.staleBaseDiff } : {}),
    maxCompareFiles: PR_EDIT_MAX_COMPARE_FILES,
  }
  if (
    options?.canEditPull === false ||
    p.source === null ||
    !p.author ||
    p.nextAction === 'Parked' ||
    isExcludedPull(p.labels, policy) ||
    isProtectedPullBranch(p.source, defaultBranch, policy)
  ) {
    return { editPath: 'ineligible', editEligible: false, ...baseInfo }
  }
  const canReplaceOwnScope =
    p.target === defaultBranch &&
    (p.mergeable === 'MERGEABLE' || p.mergeable === 'CONFLICTING') &&
    typeof changedCount === 'number' &&
    changedCount > 0 &&
    changedCount < PR_EDIT_MAX_COMPARE_FILES &&
    (!p.staleBaseDiff || p.staleBaseDiff.mainSinceMergeBaseVerified)
  if (p.staleBaseDiff) {
    return {
      editPath: 'replacement_from_main',
      editEligible: false,
      replaceFromMainEligible: canReplaceOwnScope,
      ...baseInfo,
      reason:
        `PR #${p.number} has stale GitHub base.sha (${p.staleBaseDiff.prBaseSha.slice(0, 7)}, reporting ${p.staleBaseDiff.reportedChangedFiles} files) ` +
        `while live ${p.target}...head (${p.staleBaseDiff.status}) touches ${p.staleBaseDiff.actualChangedFiles} file(s); ` +
        (canReplaceOwnScope
          ? `use linear claim_pull(mode="replace_from_main") onto current ${p.target} to restore the PR base without merge commits.`
          : `fail closed until PR mergeability and ${p.target} divergence are verifiable.`),
    }
  }
  if (typeof changedCount === 'number' && changedCount >= PR_EDIT_MAX_COMPARE_FILES) {
    return {
      editPath: 'replacement_from_main',
      editEligible: false,
      replaceFromMainEligible: false,
      ...baseInfo,
      reason:
        `PR #${p.number} touches ${changedCount} files (>= ${PR_EDIT_MAX_COMPARE_FILES} finish_pull compare limit); ` +
        `keep the limit intact and route to a scoped replacement handoff based on current ${p.target} instead of in-place edit_pull.`,
    }
  }
  if (options?.targetDivergenceUnavailable) {
    return {
      editPath: 'replacement_from_main',
      editEligible: false,
      replaceFromMainEligible: canReplaceOwnScope,
      ...baseInfo,
      reason:
        `Unable to verify ${p.target} divergence for PR #${p.number} via live compare; ` +
        `fail closed against in-place edit_pull and refresh or route to a current-${p.target} replacement handoff` +
        (canReplaceOwnScope ? ' via claim_pull(mode="replace_from_main").' : '.'),
    }
  }
  if (
    typeof options?.targetDivergenceFiles === 'number' &&
    options.targetDivergenceFiles >= PR_EDIT_MAX_COMPARE_FILES
  ) {
    return {
      editPath: 'replacement_from_main',
      editEligible: false,
      replaceFromMainEligible: canReplaceOwnScope,
      ...baseInfo,
      reason:
        `PR #${p.number} is ${options.targetDivergenceCommits ?? 'many'} commits behind ${p.target} ` +
        `(>= ${options.targetDivergenceFiles} target-branch files changed, >= ${PR_EDIT_MAX_COMPARE_FILES} finish_pull compare limit); ` +
        `merging ${p.target} into the existing branch cannot pass scoped verification. Use a current-${p.target} replacement handoff` +
        (canReplaceOwnScope ? ' via claim_pull(mode="replace_from_main") instead of edit_pull.' : ' instead of edit_pull.'),
    }
  }
  if (options?.targetDivergenceOutsidePaths?.length) {
    return {
      editPath: 'replacement_from_main',
      editEligible: false,
      replaceFromMainEligible: canReplaceOwnScope,
      ...baseInfo,
      reason:
        `Merging ${p.target} into conflicting PR #${p.number} would include ${options.targetDivergenceOutsidePaths.length} target-branch file(s) outside reserved edit paths (` +
        `${options.targetDivergenceOutsidePaths.slice(0, 6).join(', ')}); use a current-${p.target} replacement handoff` +
        (canReplaceOwnScope ? ' via claim_pull(mode="replace_from_main") instead of edit_pull.' : ' instead of edit_pull.'),
    }
  }
  if (options?.targetDivergenceFiles === undefined && p.mergeable === 'CONFLICTING') {
    return {
      editPath: 'replacement_from_main',
      editEligible: false,
      replaceFromMainEligible: canReplaceOwnScope,
      ...baseInfo,
      reason:
        `PR #${p.number} has merge conflicts against ${p.target} (${p.base.slice(0, 7)}); ` +
        `fast-forward conflict merge pulls diverged ${p.target} files into finish_pull's ${PR_EDIT_MAX_COMPARE_FILES}-file/scoped-paths guard. ` +
        `Check exact divergence via bakery_gate or route to a current-${p.target} replacement handoff` +
        (canReplaceOwnScope ? ' via claim_pull(mode="replace_from_main") instead of edit_pull.' : ' instead of edit_pull.'),
    }
  }
  if (p.mergeable === 'UNKNOWN') {
    return {
      editPath: 'ineligible',
      editEligible: false,
      ...baseInfo,
      reason: `PR #${p.number} mergeability is still computing on GitHub (UNKNOWN); inspect via bakery_gate before claiming edit_pull.`,
    }
  }
  return { editPath: 'incremental_edit', editEligible: true, ...baseInfo }
}

export type PullSummary = {
  profile?: ReturnType<typeof profile>
  updatedAt?: string
  headAt?: string
  headPushedAt?: string
  changedFiles?: number
  staleBaseDiff?: StaleBaseDiff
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
  actionRequired?: boolean
}

export type RepairPullFullCiStatus =
  | 'ready_to_request_full_ci'
  | 'verify_gate_before_full_ci'
  | 'full_ci_already_requested'
  | 'full_ci_completed'
  | 'actual_test_failure'
  | 'missing_required_checks'
  | 'checks_pending'
  | 'runs_unverified'
  | 'checks_unverified'
  | 'merge_conflicts'
  | 'fork_not_eligible'
  | 'draft'
  | 'not_configured'

export type RepairPullFullCiAssessment = {
  status: RepairPullFullCiStatus
  headSha: string
  oncePerShaKey: string
  fastChecksPassed: boolean
  intentionalPolicyGateOnly: boolean
  sameRepo: boolean
  verifiedRuns: boolean
  existingFullDispatchDetected: boolean
  existingFullDispatchRunIds?: number[]
  triggerLabel?: string
  workflowName?: string
  guidance: string
}

const ACTIVE_WORKFLOW_RUN_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested'])
const FULL_CI_DISPATCH_EVENTS = new Set(['workflow_dispatch', 'labeled'])

function isRepairPullLabels(labels: readonly string[]): boolean {
  return labels.some((l) => /^(?:bakery:repair|queue:\s*repair)$/i.test(l.trim()))
}

// Distinguish intentional fast-only policy-gate failure (e.g. fast-only scope) from actual test failures
// on an isolated repair PR, and guide the repository's configured full-CI trigger path at most once
// per exact head SHA on same-repository PRs without auto-applying labels or dispatching workflows.
export function assessRepairPullFullCi(input: {
  repo: string
  number: number
  headSha: string
  sameRepo: boolean
  draft: boolean
  conflicting?: boolean
  labels: readonly string[]
  checksClassification: string
  hasNonPolicyGateFailure?: boolean
  train?: Signal
  deferredPolicy?: DeferredCheckPolicy
  workflowRuns?: readonly {
    id?: number
    status?: string
    conclusion?: string | null
    event?: string
    name?: string
  }[] | null
}): RepairPullFullCiAssessment {
  const {
    repo,
    number,
    headSha,
    sameRepo,
    draft,
    conflicting,
    labels,
    checksClassification,
    hasNonPolicyGateFailure,
    train,
    deferredPolicy,
    workflowRuns,
  } = input
  const shortSha = headSha.slice(0, 7)
  const oncePerShaKey = `${repo.toLowerCase()}#${number}@${headSha}`
  const triggerLabel = deferredPolicy?.fullCiTriggerLabel?.trim() || undefined
  const workflowName = deferredPolicy?.fullCiWorkflowName?.trim() || undefined
  const customGuidance = deferredPolicy?.fullCiGuidance?.trim() || undefined
  const verifiedRuns = Array.isArray(workflowRuns)
  const hasTriggerLabel = Boolean(
    triggerLabel && labels.some((l) => l.trim().toLowerCase() === triggerLabel.toLowerCase()),
  )
  const fastWorkflowNames = new Set(
    (train?.policyGateRuns ?? [])
      .filter((r) => r.kind === 'fast')
      .map((r) => r.workflow?.trim().toLowerCase())
      .filter((w): w is string => Boolean(w)),
  )
  const configuredWorkflow = workflowName?.toLowerCase()
  const matchingFullRuns = Array.isArray(workflowRuns)
    ? workflowRuns.filter((run) => {
        const status = String(run.status ?? '').toLowerCase()
        const conclusion = String(run.conclusion ?? '').toLowerCase()
        const event = String(run.event ?? '').toLowerCase()
        const name = String(run.name ?? '').trim().toLowerCase()
        if (status === 'completed' && conclusion === 'cancelled') return false
        if (FULL_CI_DISPATCH_EVENTS.has(event)) {
          return configuredWorkflow ? !name || name === configuredWorkflow : true
        }
        if (event === 'pull_request_target') {
          return configuredWorkflow ? name === configuredWorkflow : fastWorkflowNames.has(name)
        }
        if (
          configuredWorkflow &&
          name === configuredWorkflow &&
          ((fastWorkflowNames.size > 0 && !fastWorkflowNames.has(configuredWorkflow)) ||
            (train?.fast === 'passed' && ACTIVE_WORKFLOW_RUN_STATUSES.has(status)))
        ) {
          return true
        }
        if (train?.fast === 'passed' && ACTIVE_WORKFLOW_RUN_STATUSES.has(status) && fastWorkflowNames.has(name))
          return true
        return false
      })
    : []
  const existingFullDispatchRunIds = matchingFullRuns
    .map((r) => r.id)
    .filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
  const hasFullRunOnHead = matchingFullRuns.length > 0
  const hasVerifiedFullGate = Boolean(train?.policyGateRuns?.some((r) => r.kind === 'full'))
  const existingFullDispatchDetected = hasTriggerLabel || hasFullRunOnHead || hasVerifiedFullGate
  const base = {
    headSha,
    oncePerShaKey,
    sameRepo,
    verifiedRuns,
    ...(existingFullDispatchRunIds.length ? { existingFullDispatchRunIds } : {}),
    ...(triggerLabel ? { triggerLabel } : {}),
    ...(workflowName ? { workflowName } : {}),
  }

  if (checksClassification === 'missing_required_checks') {
    return {
      ...base,
      status: 'missing_required_checks',
      fastChecksPassed: false,
      intentionalPolicyGateOnly: false,
      existingFullDispatchDetected,
      guidance: `Required PR checks are missing on head ${shortSha}; inspect head checks before requesting full CI.`,
    }
  }
  if (
    train?.fast === 'failed' ||
    Boolean(train?.previousFailure) ||
    checksClassification === 'action_required' ||
    (checksClassification === 'failed' && hasNonPolicyGateFailure === true)
  ) {
    return {
      ...base,
      status: 'actual_test_failure',
      fastChecksPassed: false,
      intentionalPolicyGateOnly: false,
      existingFullDispatchDetected,
      guidance: existingFullDispatchDetected
        ? `Actual test or check failure on head ${shortSha} (existing full-CI dispatch already detected for ${oncePerShaKey}); inspect and fix failing checks instead of triggering duplicate full CI.`
        : `Actual test or check failure on head ${shortSha}; inspect and fix failing checks instead of requesting full CI.`,
    }
  }
  if (train?.fast === 'running' || checksClassification === 'pending') {
    return {
      ...base,
      status: 'checks_pending',
      fastChecksPassed: false,
      intentionalPolicyGateOnly: false,
      existingFullDispatchDetected,
      guidance: `Checks are still running on head ${shortSha}; wait for completion before requesting full CI.`,
    }
  }
  if ((!train && checksClassification === 'passed') || (train?.fast === 'passed' && train.scope === 'full')) {
    return {
      ...base,
      status: 'full_ci_completed',
      fastChecksPassed: true,
      intentionalPolicyGateOnly: Boolean(train?.deferred && train?.scope === 'full'),
      existingFullDispatchDetected: true,
      guidance: `Full CI already completed on head ${shortSha} (${oncePerShaKey}); do not trigger full CI again for this SHA.`,
    }
  }
  if (
    (checksClassification === 'checks_passed_awaiting_integration_policy' || checksClassification === 'passed') &&
    train?.fast === 'passed' &&
    train.scope === 'fast'
  ) {
    const intentionalGate = Boolean(train.deferred)
    const gateNote = intentionalGate ? ' (intentional policy gate only)' : ' (full CI not yet verified)'
    if (!sameRepo) {
      return {
        ...base,
        status: 'fork_not_eligible',
        fastChecksPassed: true,
        intentionalPolicyGateOnly: intentionalGate,
        existingFullDispatchDetected,
        guidance: `Fast checks passed on head ${shortSha}${gateNote}, but cross-repository repair PRs are not eligible for repository full-CI triggers; maintainer audit required.`,
      }
    }
    if (draft) {
      return {
        ...base,
        status: 'draft',
        fastChecksPassed: true,
        intentionalPolicyGateOnly: intentionalGate,
        existingFullDispatchDetected,
        guidance: `Fast checks passed on head ${shortSha}${gateNote}; mark the repair PR ready before requesting full CI.`,
      }
    }
    if (conflicting) {
      return {
        ...base,
        status: 'merge_conflicts',
        fastChecksPassed: true,
        intentionalPolicyGateOnly: intentionalGate,
        existingFullDispatchDetected,
        guidance: `Fast checks passed on head ${shortSha}${gateNote}, but the repair PR has merge conflicts; resolve conflicts before requesting full CI.`,
      }
    }
    if (hasTriggerLabel || hasFullRunOnHead) {
      return {
        ...base,
        status: 'full_ci_already_requested',
        fastChecksPassed: true,
        intentionalPolicyGateOnly: intentionalGate,
        existingFullDispatchDetected: true,
        guidance: `Full CI was already requested or is running on head ${shortSha} (${oncePerShaKey}); do not trigger again for this exact SHA.`,
      }
    }
    if (workflowRuns === null) {
      return {
        ...base,
        status: 'runs_unverified',
        fastChecksPassed: true,
        intentionalPolicyGateOnly: intentionalGate,
        existingFullDispatchDetected,
        guidance: `Fast checks passed on head ${shortSha}${gateNote}, but existing workflow runs could not be verified; inspect runs before requesting full CI.`,
      }
    }
    if (!triggerLabel && !workflowName && !customGuidance) {
      return {
        ...base,
        status: 'not_configured',
        fastChecksPassed: true,
        intentionalPolicyGateOnly: intentionalGate,
        existingFullDispatchDetected,
        guidance: intentionalGate
          ? `Fast checks passed on head ${shortSha} and only the intentional fast policy gate failed (not a test failure). Configure deferredCheckPolicy.fullCiTriggerLabel or fullCiGuidance in the repository policy to specify the approved full-CI path.`
          : `Fast checks passed on head ${shortSha}, but full CI has not been verified yet. Configure deferredCheckPolicy.fullCiTriggerLabel or fullCiGuidance in the repository policy to specify the approved full-CI path.`,
      }
    }
    const triggerDetail = [
      triggerLabel ? `apply label "${triggerLabel}"` : null,
      workflowName ? `workflow "${workflowName}"` : null,
      customGuidance ?? null,
    ]
      .filter(Boolean)
      .join(' · ')
    if (!verifiedRuns) {
      return {
        ...base,
        status: 'verify_gate_before_full_ci',
        fastChecksPassed: true,
        intentionalPolicyGateOnly: intentionalGate,
        existingFullDispatchDetected,
        guidance: intentionalGate
          ? `Fast checks passed on head ${shortSha}; only the intentional fast policy gate failed (not a test failure). Confirm via bakery_gate (required checks and no duplicate full run on this head) before requesting the approved full-CI path once for this exact SHA (${oncePerShaKey}): ${triggerDetail}.`
          : `Fast checks passed on head ${shortSha}, but full CI has not been verified yet. Confirm via bakery_gate (required checks and no duplicate full run on this head) before requesting the approved full-CI path once for this exact SHA (${oncePerShaKey}): ${triggerDetail}.`,
      }
    }
    return {
      ...base,
      status: 'ready_to_request_full_ci',
      fastChecksPassed: true,
      intentionalPolicyGateOnly: intentionalGate,
      existingFullDispatchDetected: false,
      guidance: intentionalGate
        ? `Fast checks passed on head ${shortSha}; only the intentional fast policy gate failed (not a test failure). Request the approved full-CI path once for this exact SHA (${oncePerShaKey}): ${triggerDetail}.`
        : `Fast checks passed on head ${shortSha}, but full CI has not been verified yet. Request the approved full-CI path once for this exact SHA (${oncePerShaKey}): ${triggerDetail}.`,
    }
  }
  return {
    ...base,
    status: 'checks_unverified',
    fastChecksPassed: false,
    intentionalPolicyGateOnly: false,
    existingFullDispatchDetected,
    guidance: `Check evidence on head ${shortSha} is incomplete or unverified; inspect head checks before requesting full CI.`,
  }
}

export function orderPulls(
  pulls: PullSummary[],
  branch: string,
  main?: string,
  policy?: RepoPolicy | null,
  repo?: string,
) {
  const touched = new Map<string, number[]>()
  for (const p of pulls) {
    if (isExcludedPull(p.labels, policy)) continue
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
    const parked = isExcludedPull(p.labels, policy)
    const advice = p.train && trainAction(p.train, p.labels, p.mergeable, p.review, policy)
    const action = parked ? 'Parked' : advice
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
    const rank = action === 'Parked' ? 9
      : !p.train ? (blocker ? 0 : p.draft || dependsOn.length ? 3 : failed || changes ? 1 : 2)
      : moved || blocker || (overlaps.length && p.mergeable === 'CONFLICTING') ? 0 : action === 'Verify approval on head' ? 1
      : action === 'Request independent queue approval' ? 2 : action === 'Track checks' ? 5 : 3
    const repairFullCi =
      !parked && policy?.deferredCheckPolicy && p.target === branch && isRepairPullLabels(p.labels)
        ? assessRepairPullFullCi({
            repo: repo ?? 'repository',
            number: p.number,
            headSha: p.head,
            sameRepo: p.source !== null,
            draft: Boolean(p.draft),
            conflicting: p.mergeable === 'CONFLICTING',
            labels: p.labels,
            checksClassification:
              p.train?.fast === 'passed' && !p.train.previousFailure
                ? p.train.deferred
                  ? 'checks_passed_awaiting_integration_policy'
                  : 'passed'
                : p.train?.fast === 'failed' || Boolean(p.train?.previousFailure) || failed
                  ? 'failed'
                  : p.train?.fast === 'running' || p.ci === 'PENDING' || p.ci === 'EXPECTED'
                    ? 'pending'
                    : p.ci === 'SUCCESS'
                      ? 'passed'
                      : 'unknown',
            hasNonPolicyGateFailure: p.failedChecks.some((name) => name !== policy.deferredCheckPolicy!.checkName),
            train: p.train,
            deferredPolicy: policy.deferredCheckPolicy,
          })
        : undefined
    return {
      ...p,
      dependsOn,
      overlaps,
      waitingHours,
      blocker,
      nextAction,
      ...(repairFullCi ? { repairFullCi } : {}),
      rank,
      weight: !p.train ? 0 : waitingHours >= 12 ? -1 :
        p.profile?.size === 'S' && p.profile.risk === 'Low risk' ? 0 : 1,
    }
  })
  return ranked.sort((a, b) => a.rank - b.rank || a.weight - b.weight || (a.train && b.train && a.weight === -1 ? b.waitingHours - a.waitingHours : 0) ||
    (a.train && b.train ? a.number - b.number : b.number - a.number)).map(({ rank, weight, ...p }) => p)
}

async function fetchExtraPullFiles(
  nodes: {
    number: number
    headRefOid: string
    baseRefOid: string
    files?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string } }
  }[],
  query: (fields: string, cursor?: string) => Promise<any>,
) {
  const extraFiles = new Map<number, string[]>()
  await Promise.all(
    nodes
      .filter((p) => p.files?.pageInfo?.hasNextPage)
      .map(async (p) => {
        const more: string[] = []
        let page = p.files!.pageInfo!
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
          more.push(...pr.files.nodes.map((f: { path: string }) => f.path))
          page = pr.files.pageInfo
        }
        extraFiles.set(p.number, more)
      }),
  )
  return extraFiles
}

async function resolveStaleBaseNodesForGraphQL(
  get: Get,
  repo: string,
  nodes: {
    number: number
    headRefOid: string
    baseRefOid: string
    baseRefName: string
    baseRef?: { target?: { oid?: string } }
    changedFiles?: number
  }[],
  query: (fields: string, cursor?: string) => Promise<any>,
  options?: { defaultBranch?: string; requireDivergedMainCheck?: boolean },
): Promise<Map<number, Extract<StaleBaseCompareResolution, { applied: true }>>> {
  const resolved = new Map<number, Extract<StaleBaseCompareResolution, { applied: true }>>()
  const candidates = nodes.filter(
    (p) =>
      typeof p.changedFiles === 'number' &&
      p.changedFiles >= PR_EDIT_MAX_COMPARE_FILES &&
      typeof p.baseRefOid === 'string' &&
      typeof p.baseRef?.target?.oid === 'string' &&
      p.baseRefOid.toLowerCase() !== p.baseRef.target.oid.toLowerCase(),
  )
  if (!candidates.length) return resolved
  let defaultBranch = options?.defaultBranch
  if (!defaultBranch) {
    try {
      const meta = await get('repos/' + repo)
      if (typeof meta?.default_branch === 'string' && meta.default_branch.trim()) {
        defaultBranch = meta.default_branch.trim()
      }
    } catch {
      return resolved
    }
  }
  if (!defaultBranch) return resolved
  const root = 'repos/' + repo
  await Promise.all(
    candidates
      .filter((p) => p.baseRefName === defaultBranch)
      .map(async (p) => {
        const targetSha = p.baseRef!.target!.oid!
        const res = await resolveStaleBaseCompare(get, root, {
          prNumber: p.number,
          headSha: p.headRefOid,
          prBaseSha: p.baseRefOid,
          targetSha,
          targetRef: p.baseRefName,
          defaultBranch: defaultBranch!,
          reportedChangedFiles: p.changedFiles!,
          requireDivergedMainCheck: options?.requireDivergedMainCheck,
        })
        if (!res.applied) return
        // Post-compare TOCTOU recheck via GraphQL: ensure PR head, base.sha, target ref, and tip did not shift.
        const verify = await query(
          `pullRequest(number:${p.number}){state headRefOid baseRefOid baseRefName baseRef{target{oid}}}`,
        )
        const prNow = verify?.pullRequest
        if (
          !prNow ||
          prNow.state !== 'OPEN' ||
          prNow.headRefOid !== p.headRefOid ||
          prNow.baseRefOid !== p.baseRefOid ||
          prNow.baseRefName !== p.baseRefName ||
          prNow.baseRef?.target?.oid !== targetSha
        ) {
          throw Error('Pull request changed. Refresh before assigning work.')
        }
        resolved.set(p.number, res)
      }),
  )
  return resolved
}

// Lightweight open-PR link/file inventory for claim, renew, and build scheduling paths.
// Omits expensive GraphQL fields (`mergeable`, `statusCheckRollup.contexts`, `labels`) that trigger
// GitHub's secondary GraphQL rate limit under concurrent multi-slot worker fleets, while preserving
// full fail-closed file-count, pagination, and closing-issue truncation checks.
export async function openPullLinks(
  get: Get,
  repo: string,
  query?: (fields: string, cursor?: string) => Promise<any>,
  options?: { defaultBranch?: string },
) {
  const pulls = new Map<
    number,
    {
      number: number
      head: string
      base: string
      prBaseSha: string
      target: string
      files: string[]
      issues: number[]
      staleBaseDiff?: StaleBaseDiff
    }
  >()
  let cursor: string | undefined
  let truncated = false
  for (let page = 1; ; page++) {
    if (!query) {
      const batch: Pull[] = await get('repos/' + repo + '/pulls?state=open&per_page=100&page=' + page)
      if (batch.length) truncated = true
      for (const p of batch)
        pulls.set(p.number, {
          number: p.number,
          head: p.head.sha,
          base: p.base.sha,
          prBaseSha: p.base.sha,
          target: p.base.ref,
          files: [],
          issues: [],
        })
      if (batch.length < 100) break
      continue
    }
    const { pullRequests } = await query(
      `pullRequests(first:25,states:OPEN${cursor ? ',after:$cursor' : ''}){
      pageInfo{hasNextPage endCursor} nodes{
        number headRefOid baseRefOid baseRefName baseRef{target{oid}}
        changedFiles files(first:100){nodes{path} pageInfo{hasNextPage endCursor}}
        closingIssuesReferences(first:50){pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}
      }}`,
      cursor,
    )
    const staleResolved = await resolveStaleBaseNodesForGraphQL(get, repo, pullRequests.nodes, query, {
      defaultBranch: options?.defaultBranch,
      requireDivergedMainCheck: false,
    })
    const extraFiles = await fetchExtraPullFiles(
      pullRequests.nodes.filter((p: { number: number }) => !staleResolved.has(p.number)),
      query,
    )
    for (const p of pullRequests.nodes) {
      const staleFix = staleResolved.get(p.number)
      const files: string[] = staleFix
        ? staleFix.files
        : [...(p.files?.nodes ?? []).map((f: { path: string }) => f.path), ...(extraFiles.get(p.number) ?? [])]
      if (
        !staleFix &&
        typeof p.changedFiles === 'number' &&
        (files.length !== p.changedFiles || new Set(files).size !== files.length)
      )
        truncated = true
      if (p.closingIssuesReferences?.pageInfo?.hasNextPage) truncated = true
      pulls.set(p.number, {
        number: p.number,
        head: p.headRefOid,
        base: p.baseRef?.target?.oid ?? p.baseRefOid,
        prBaseSha: p.baseRefOid,
        target: p.baseRefName,
        files,
        ...(staleFix ? { staleBaseDiff: staleFix.diff } : {}),
        issues: (p.closingIssuesReferences?.nodes ?? [])
          .filter((i: { repository: { nameWithOwner: string } }) => i.repository.nameWithOwner.toLowerCase() === repo.toLowerCase())
          .map((i: { number: number }) => i.number),
      })
    }
    if (!pullRequests.pageInfo.hasNextPage) break
    if (!pullRequests.pageInfo.endCursor || cursor === pullRequests.pageInfo.endCursor)
      throw Error('Refresh pull requests.')
    cursor = pullRequests.pageInfo.endCursor
  }
  return { rows: [...pulls.values()], truncated }
}

async function reconcileRestPolicyGateRuns(
  get: Get,
  root: string,
  head: Awaited<ReturnType<typeof checks>>,
  train: Signal,
  deferredPolicy: DeferredCheckPolicy,
  options?: { confirmed?: boolean; reviewUnknown?: boolean },
): Promise<Signal> {
  const expectedApp = deferredPolicy.appSlug ?? 'github-actions'
  const gates = head.problems.filter(
    (c) => c.kind === 'check_run' && c.name === deferredPolicy.checkName && c.result === 'failure',
  )
  const verifiedGates = new Map<number, 'fast' | 'full'>()
  const verifiedRuns = [...(train.policyGateRuns ?? [])]
  for (const run of verifiedRuns) {
    if (typeof run.checkRunId === 'number') verifiedGates.set(run.checkRunId, run.kind)
  }
  // GitHub GraphQL statusCheckRollup deduplicates same-named check runs across workflow suites
  // (e.g. fast PR run + full CI run on the same head). Verify every additional REST policy-gate
  // check run directly via its configured app slug and /check-runs/{id}/annotations.
  const extraGates = gates.filter((g) => typeof g.id === 'number' && !verifiedGates.has(g.id))
  if (extraGates.length) {
    await Promise.all(
      extraGates.map(async (g) => {
        if (g.app !== expectedApp) return
        try {
          const notes = await get(root + '/check-runs/' + g.id + '/annotations?per_page=50')
          if (!Array.isArray(notes) || notes.length >= 50) return
          const kind = policyGateMessageKind(
            notes.map((n: { message?: unknown }) => (typeof n?.message === 'string' ? n.message : '')),
            deferredPolicy,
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
    (c) =>
      !gates.includes(c) &&
      !(deferredPolicy.trainStatusContext && c.name === deferredPolicy.trainStatusContext && train.previousFailure),
  )
  const confirmed = options?.confirmed ?? true
  const reviewUnknown = options?.reviewUnknown ?? false
  if (!confirmed || head.state !== 'failed' || !idsMatch || reviewUnknown || nonGateProblem) {
    return { ...train, fast: 'unknown', scope: 'unknown' }
  }
  const hasFull = gates.some((g) => verifiedGates.get(g.id) === 'full')
  return {
    ...train,
    scope: hasFull ? 'full' : 'fast',
    policyGateCount: gates.length,
    policyGateRuns: verifiedRuns.filter((r) => typeof r.checkRunId === 'number' && restGateIds.has(r.checkRunId)),
  }
}

export async function openPulls(
  get: Get,
  repo: string,
  query?: (fields: string, cursor?: string) => Promise<any>,
  options?: { policy?: RepoPolicy; defaultBranch?: string },
) {
  const policy = options?.policy ?? repoPolicy(repo)
  const deferredPolicy = policy.deferredCheckPolicy
  const trainEnabled = Boolean(policy.trainPolicy || deferredPolicy)
  const trainPrefix = deferredPolicy?.trainBranchPrefix ?? 'train/'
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
      `pullRequests(first:25,states:OPEN${cursor ? ',after:$cursor' : ''}){
      pageInfo{hasNextPage endCursor} nodes{
        number title url author{login} isDraft headRefOid baseRefOid baseRefName headRefName isCrossRepository
        labels(first:100){nodes{name}} reviewDecision baseRef{target{oid}} mergeable
        additions deletions updatedAt changedFiles files(first:100){nodes{path} pageInfo{hasNextPage endCursor}}
        closingIssuesReferences(first:50){pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}
        commits(last:1){nodes{commit{oid committedDate pushedDate statusCheckRollup{state contexts(last:100){
          pageInfo{hasPreviousPage}
          nodes{... on CheckRun{name conclusion ${trainEnabled ? checkFields : ''}} ... on StatusContext{context state ${trainEnabled ? 'description' : ''}}}
        }}}}}
      }}`,
      cursor,
    )
    const staleResolved = await resolveStaleBaseNodesForGraphQL(get, repo, pullRequests.nodes, query, {
      defaultBranch: options?.defaultBranch,
      requireDivergedMainCheck: false,
    })
    const extraFiles = await fetchExtraPullFiles(
      pullRequests.nodes.filter((p: { number: number }) => !staleResolved.has(p.number)),
      query,
    )
    for (const p of pullRequests.nodes) {
      const staleFix = staleResolved.get(p.number)
      const files: string[] = staleFix
        ? staleFix.files
        : [...(p.files?.nodes ?? []).map((f) => f.path), ...(extraFiles.get(p.number) ?? [])]
      if (
        !staleFix &&
        typeof p.changedFiles === 'number' &&
        (files.length !== p.changedFiles || new Set(files).size !== files.length)
      )
        truncated = true
      const commit = p.commits.nodes[0]?.commit
      const contexts = commit?.statusCheckRollup?.contexts
      const prLabels = p.labels.nodes.map((l) => l.name)
      let train =
        deferredPolicy && commit?.oid === p.headRefOid && contexts && !p.headRefName.startsWith(trainPrefix)
          ? trainSignal(contexts.nodes, !contexts.pageInfo.hasPreviousPage, p.headRefName, deferredPolicy)
          : undefined
      // GraphQL statusCheckRollup collapses same-named CI gate check runs across fast + full suites on
      // the same head. For repair PRs or PRs carrying the configured full-CI trigger label, reconcile
      // against REST /check-runs + annotations so manual/full-dispatch gate runs are visible on next/train.
      const triggerLabel = deferredPolicy?.fullCiTriggerLabel?.trim().toLowerCase()
      const checkRestFullGate = Boolean(
        deferredPolicy?.fullPattern &&
          train &&
          train.deferred &&
          train.fast === 'passed' &&
          train.scope === 'fast' &&
          (isRepairPullLabels(prLabels) ||
            (triggerLabel && prLabels.some((l) => l.trim().toLowerCase() === triggerLabel))),
      )
      if (checkRestFullGate && deferredPolicy && train) {
        try {
          const restHead = await checks(get, 'repos/' + repo, p.headRefOid, {
            policyCheckName: deferredPolicy.checkName,
          })
          const passedNames = contexts
            ? dedupeSupersededCheckRuns(contexts.nodes, deferredPolicy.checkName)
                .filter((c) => c.name && c.conclusion === 'SUCCESS')
                .map((c) => c.name!)
            : []
          const confirmed = passedNames.length > 0 && passedNames.every((name) => restHead.passed.includes(name))
          train = await reconcileRestPolicyGateRuns(get, 'repos/' + repo, restHead, train, deferredPolicy, {
            confirmed,
          })
        } catch {
          // Keep GraphQL fast signal without claiming full scope if REST reconciliation is unavailable.
        }
      }
      if (p.closingIssuesReferences.pageInfo.hasNextPage) truncated = true
      const dedupedRollupContexts =
        commit?.oid === p.headRefOid
          ? dedupeSupersededCheckRuns(
              commit?.statusCheckRollup?.contexts.nodes ?? [],
              deferredPolicy?.checkName,
            )
          : []
      const hasActionRequired = dedupedRollupContexts.some(
        (c) => (c.conclusion ?? c.state) === 'ACTION_REQUIRED',
      )
      pulls.set(p.number, {
        number: p.number,
        title: p.title,
        url: p.url,
        updatedAt: p.updatedAt,
        headAt: commit?.committedDate,
        ...(commit?.pushedDate ? { headPushedAt: commit.pushedDate } : {}),
        profile:
          !staleFix && files.length === p.changedFiles && Number.isSafeInteger(p.additions + p.deletions)
            ? profile(files, p.additions + p.deletions)
            : undefined,
        ...(train ? { train } : {}),
        ...(p.mergeable ? { mergeable: p.mergeable } : {}),
        author: p.author?.login,
        draft: p.isDraft,
        files,
        ...(staleFix
          ? { changedFiles: staleFix.fileEntryCount, staleBaseDiff: staleFix.diff }
          : typeof p.changedFiles === 'number'
            ? { changedFiles: p.changedFiles }
            : {}),
        head: p.headRefOid,
        base: p.baseRef?.target?.oid ?? p.baseRefOid,
        prBaseSha: p.baseRefOid,
        target: p.baseRefName,
        source: p.isCrossRepository ? null : p.headRefName,
        labels: prLabels,
        issues: p.closingIssuesReferences.nodes
          .filter((i) => i.repository.nameWithOwner.toLowerCase() === repo.toLowerCase())
          .map((i) => i.number),
        ci: commit?.oid === p.headRefOid ? (commit?.statusCheckRollup?.state ?? 'UNKNOWN') : 'UNKNOWN',
        failedChecks: dedupedRollupContexts
          .filter((c) =>
            ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(
              c.conclusion ?? c.state,
            ),
          )
          .map((c) => c.name ?? c.context),
        ...(hasActionRequired ? { actionRequired: true } : {}),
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

export async function overview(
  get: Get,
  repo: string,
  query?: Parameters<typeof openPulls>[2],
  options?: { policy?: RepoPolicy; linksOnly?: boolean },
) {
  const root = 'repos/' + repo
  const policy = options?.policy ?? repoPolicy(repo)
  const trainEnabled = Boolean(policy.trainPolicy || policy.deferredCheckPolicy)
  const { default_branch: branch } = await get(root)
  const [baseSha, pulls] = await Promise.all([
    branchTip(get, root, branch),
    options?.linksOnly
      ? openPullLinks(get, repo, query, { defaultBranch: branch })
      : openPulls(get, repo, query, { policy, defaultBranch: branch }),
  ])
  const main = await mainChecks(get, root, baseSha, repo, branch, {
    requiredMainWorkflows: policy.requiredMainWorkflows,
    requiredMainChecks: policy.requiredMainChecks,
  })
  if (query && trainEnabled && !options?.linksOnly) {
    const currentSha = await branchTip(get, root, branch)
    if (currentSha !== main.sha) throw Error('Default branch moved during sync. Refresh before assigning work.')
  }
  const summaries: PullSummary[] = options?.linksOnly
    ? pulls.rows.map((p) => ({
        number: p.number,
        title: '',
        url: '',
        author: '',
        draft: false,
        head: p.head,
        base: p.base,
        prBaseSha: p.prBaseSha,
        target: p.target,
        source: null,
        labels: [],
        files: p.files,
        issues: p.issues,
        failedChecks: [],
        ci: 'UNKNOWN',
        review: 'UNKNOWN',
      }))
    : (pulls.rows as PullSummary[])
  return {
    branch,
    main,
    truncated: pulls.truncated,
    ...(options?.linksOnly ? { linksOnly: true as const } : {}),
    pulls: orderPulls(summaries, branch, trainEnabled ? main.sha : undefined, policy, repo),
  }
}

export async function gate(
  get: Get,
  repo: string,
  number: number,
  query?: Parameters<typeof openPulls>[2],
  options?: { policy?: RepoPolicy; canEditPull?: boolean },
) {
  const root = 'repos/' + repo
  const path = root + '/pulls/' + number
  const policy = options?.policy ?? repoPolicy(repo)
  const deferredPolicy = policy.deferredCheckPolicy
  const trainPrefix = deferredPolicy?.trainBranchPrefix ?? 'train/'
  const requiredPrChecks = policy.requiredPrChecks ?? []
  const [meta, pr]: [{ default_branch: string }, Pull] = await Promise.all([get(root), get(path)])
  const base = await branchTip(get, root, meta.default_branch)
  const targetSha =
    pr.base.ref === meta.default_branch ? base : await branchTip(get, root, pr.base.ref)
  const target = { branch: pr.base.ref, sha: targetSha, prBaseSha: pr.base.sha }
  const [main, head, reviews] = await Promise.all([
    mainChecks(get, root, base, repo, meta.default_branch, {
      requiredMainWorkflows: policy.requiredMainWorkflows,
      requiredMainChecks: policy.requiredMainChecks,
    }),
    checks(get, root, pr.head.sha, { policyCheckName: deferredPolicy?.checkName }),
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
  if (deferredPolicy && query && pr.state === 'open' && !pr.head.ref.startsWith(trainPrefix)) {
    const { pullRequest } = await query(`pullRequest(number:${number}){commits(last:1){nodes{commit{oid
      statusCheckRollup{contexts(last:100){pageInfo{hasPreviousPage} nodes{
        ... on CheckRun{name conclusion ${checkFields}} ... on StatusContext{context state description}
      }}}}}}}`)
    const commit = pullRequest?.commits.nodes[0]?.commit
    const contexts = commit?.statusCheckRollup?.contexts
    if (commit?.oid === head.sha && contexts) {
      train = trainSignal(contexts.nodes, !contexts.pageInfo.hasPreviousPage, pr.head.ref, deferredPolicy)
      const passed = dedupeSupersededCheckRuns(contexts.nodes, deferredPolicy.checkName).filter(
        (c) => c.name && c.conclusion === 'SUCCESS',
      )
      confirmed = passed.length > 0 && passed.every((c) => head.passed.includes(c.name))
    }
  }
  if (deferredPolicy && train && train.fast === 'passed') {
    if (train.deferred) {
      train = await reconcileRestPolicyGateRuns(get, root, head, train, deferredPolicy, {
        confirmed,
        reviewUnknown: review === 'unknown',
      })
    } else {
      const expectedApp = deferredPolicy.appSlug ?? 'github-actions'
      const restGates = head.policyGateItems ?? []
      const restPassingGateOk =
        confirmed &&
        head.state === 'passed' &&
        review !== 'unknown' &&
        restGates.length >= 1 &&
        restGates.every((g) => g.kind === 'check_run' && g.result === 'success' && g.app === expectedApp)
      if (!restPassingGateOk) {
        train = { ...train, fast: 'unknown', scope: 'unknown' }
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
    requiredPrChecks.length && pr.state === 'open' && target.branch === meta.default_branch
      ? requiredPrChecks.filter(
          (name) =>
            !(head.passed ?? []).includes(name) &&
            !head.problems.some((p) => p.name === name) &&
            !(deferredPolicy && name === deferredPolicy.checkName && train?.fast === 'passed'),
        )
      : []
  const checksClassification =
    train?.fast === 'passed' && !train.previousFailure
      ? missingRequiredChecks.length
        ? 'missing_required_checks'
        : train.deferred
          ? 'checks_passed_awaiting_integration_policy'
          : 'passed'
      : head.state === 'passed' && missingRequiredChecks.length
        ? 'missing_required_checks'
        : head.state
  const effectiveNext =
    !stale && checksClassification === 'missing_required_checks' ? 'inspect_head_checks' : next
  let editFeasibility: PullEditFeasibility | undefined
  if (!stale && now.state === 'open') {
    const sameRepo = String(now.head?.repo?.full_name ?? '').toLowerCase() === repo.toLowerCase()
    const prChangedFiles = typeof now.changed_files === 'number' ? now.changed_files : undefined
    let staleBaseDiff: StaleBaseDiff | undefined
    let effectiveChangedFiles = prChangedFiles
    if (
      sameRepo &&
      now.base.ref === meta.default_branch &&
      typeof prChangedFiles === 'number' &&
      prChangedFiles >= PR_EDIT_MAX_COMPARE_FILES &&
      typeof now.base.sha === 'string' &&
      now.base.sha.toLowerCase() !== targetNow.toLowerCase() &&
      now.mergeable != null &&
      now.mergeable_state !== 'unknown'
    ) {
      const staleRes = await resolveStaleBaseCompare(get, root, {
        prNumber: number,
        headSha: now.head.sha,
        prBaseSha: now.base.sha,
        targetSha: targetNow,
        targetRef: now.base.ref,
        defaultBranch: meta.default_branch,
        reportedChangedFiles: prChangedFiles,
        requireDivergedMainCheck: false,
      })
      if (staleRes.applied) {
        const [prGateAfter, targetGateAfter] = await Promise.all([
          get(path),
          branchTip(get, root, now.base.ref),
        ])
        if (
          prGateAfter.state === 'open' &&
          prGateAfter.head.sha === now.head.sha &&
          prGateAfter.head.ref === now.head.ref &&
          prGateAfter.base.ref === now.base.ref &&
          prGateAfter.base.sha === now.base.sha &&
          Number(prGateAfter.changed_files ?? 0) === prChangedFiles &&
          prGateAfter.mergeable === now.mergeable &&
          prGateAfter.mergeable_state === now.mergeable_state &&
          targetGateAfter === targetNow
        ) {
          staleBaseDiff = staleRes.diff
          effectiveChangedFiles = staleRes.fileEntryCount
        }
      }
    }
    let targetDivergenceCommits: number | undefined
    let targetDivergenceFiles: number | undefined
    let targetDivergenceUnavailable = false
    if (
      sameRepo &&
      !staleBaseDiff &&
      (now.mergeable !== true || now.mergeable_state === 'dirty' || now.mergeable_state === 'unknown') &&
      (effectiveChangedFiles === undefined || effectiveChangedFiles < PR_EDIT_MAX_COMPARE_FILES)
    ) {
      try {
        const behindCmp = await get(
          root +
            '/compare/' +
            encodeURIComponent(now.head.sha) +
            '...' +
            encodeURIComponent(targetNow) +
            '?per_page=1',
        )
        if (typeof behindCmp?.ahead_by === 'number') targetDivergenceCommits = behindCmp.ahead_by
        if (Array.isArray(behindCmp?.files)) {
          targetDivergenceFiles = behindCmp.files.length
        } else {
          targetDivergenceUnavailable = true
        }
      } catch {
        targetDivergenceUnavailable = true
      }
    }
    editFeasibility = assessPullEditPath(
      {
        number,
        source: sameRepo ? String(now.head?.ref ?? '') || null : null,
        author: now.user?.login,
        target: now.base.ref,
        base: targetNow,
        prBaseSha: now.base.sha,
        mergeable: now.mergeable === true ? 'MERGEABLE' : now.mergeable === false ? 'CONFLICTING' : 'UNKNOWN',
        labels,
        changedFiles: effectiveChangedFiles,
        ...(staleBaseDiff ? { staleBaseDiff } : {}),
      },
      meta.default_branch,
      policy,
      {
        ...(options?.canEditPull !== undefined ? { canEditPull: options.canEditPull } : {}),
        ...(targetDivergenceCommits !== undefined ? { targetDivergenceCommits } : {}),
        ...(targetDivergenceFiles !== undefined ? { targetDivergenceFiles } : {}),
        ...(targetDivergenceUnavailable ? { targetDivergenceUnavailable: true } : {}),
      },
    )
  }
  const repairAuditOnly = isRepairPullLabels(labels)
  let repairFullCi: RepairPullFullCiAssessment | undefined
  if (
    !stale &&
    now.state === 'open' &&
    now.base.ref === meta.default_branch &&
    !isExcludedPull(labels, policy) &&
    repairAuditOnly &&
    deferredPolicy
  ) {
    const sameRepo = String(now.head?.repo?.full_name ?? '').toLowerCase() === repo.toLowerCase()
    const hasConfiguredFullCi = Boolean(
      deferredPolicy.fullCiTriggerLabel || deferredPolicy.fullCiWorkflowName || deferredPolicy.fullCiGuidance,
    )
    let headWorkflowRuns:
      | { id?: number; status?: string; conclusion?: string | null; event?: string; name?: string; head_sha?: string }[]
      | null
      | undefined
    if (sameRepo && hasConfiguredFullCi) {
      try {
        const runsRes = await get(root + '/actions/runs?head_sha=' + encodeURIComponent(now.head.sha) + '&per_page=100')
        const runs = Array.isArray(runsRes?.workflow_runs)
          ? (runsRes.workflow_runs as {
              id?: number
              status?: string
              conclusion?: string | null
              event?: string
              name?: string
              head_sha?: string
            }[])
          : null
        const total = typeof runsRes?.total_count === 'number' ? runsRes.total_count : runs?.length ?? 0
        headWorkflowRuns =
          runs && runs.length < 100 && total <= runs.length
            ? runs.filter((r) => !r.head_sha || r.head_sha.toLowerCase() === now.head.sha.toLowerCase())
            : null
      } catch {
        headWorkflowRuns = null
      }
    }
    repairFullCi = assessRepairPullFullCi({
      repo,
      number,
      headSha: now.head.sha,
      sameRepo,
      draft: Boolean(now.draft),
      conflicting: now.mergeable === false,
      labels,
      checksClassification,
      hasNonPolicyGateFailure: head.problems.some(
        (p) => p.name !== deferredPolicy.checkName && p.result !== 'pending',
      ),
      train,
      deferredPolicy,
      workflowRuns: headWorkflowRuns,
    })
  }
  return {
    number,
    defaultBranch: meta.default_branch,
    target,
    main,
    head,
    review,
    checksClassification,
    ...(missingRequiredChecks.length ? { missingRequiredChecks } : {}),
    ...(editFeasibility ? { editFeasibility } : {}),
    ...(repairFullCi ? { repairFullCi } : {}),
    repairAuditOnly,
    next: !stale && now.state === 'open' && isExcludedPull(labels, policy)
      ? 'parked'
      : !stale && checksClassification === 'missing_required_checks'
        ? 'inspect_head_checks'
        : train && !stale && main.state === 'passed' && target.branch === meta.default_branch
          ? trainAction(train, labels, now.mergeable === true ? 'MERGEABLE' :
            now.mergeable === false ? 'CONFLICTING' : 'UNKNOWN', review.toUpperCase(), policy).toLowerCase().replaceAll(' ', '_')
          : effectiveNext,
    train,
    stale,
    integration: 'unverified',
    included,
    canApprove: false,
    canMerge: false,
  }
}

const repairLineageCache = new WeakMap<Get, Map<string, RepairAfterShaLineage>>()

// Verify whether `targetSha` is a strict descendant of `policy.directRepairAfterSha` via GitHub's
// compare API. Caches only immutable definitive outcomes (descendant | ancestor | diverged) per `get`
// client instance, never caches errors/unknown, and returns `undefined` (0 API calls) when
// `directRepairAfterSha` is not active on `repairMode: "direct"`.
export async function verifyDirectRepairAfterShaLineage(
  get: Get,
  root: string,
  policy: Pick<RepoPolicy, 'repairMode' | 'directRepairAfterSha'>,
  targetSha: string | undefined,
): Promise<RepairAfterShaLineage | undefined> {
  if (policy.repairMode === 'pull_request' || !policy.directRepairAfterSha) return undefined
  const afterLc = policy.directRepairAfterSha.trim().toLowerCase()
  const targetLc = targetSha?.trim().toLowerCase() ?? ''
  if (!/^[a-f0-9]{40}$/.test(afterLc) || !/^[a-f0-9]{40}$/.test(targetLc)) return 'unknown'
  if (afterLc === targetLc) return 'same'
  let cache = repairLineageCache.get(get)
  const key = `${root.toLowerCase()}\0${afterLc}\0${targetLc}`
  const cached = cache?.get(key)
  if (cached) return cached
  try {
    const data = await get(
      `${root}/compare/${encodeURIComponent(afterLc)}...${encodeURIComponent(targetLc)}?per_page=1`,
    )
    const lineage = classifyCompareLineage(afterLc, targetLc, data)
    if (lineage === 'descendant' || lineage === 'ancestor' || lineage === 'diverged') {
      if (!cache) {
        cache = new Map()
        repairLineageCache.set(get, cache)
      }
      if (cache.size >= 128) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(key, lineage)
    }
    return lineage
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error ?? '')
    if (/no common ancestor/i.test(msg)) return 'diverged'
    return 'unknown'
  }
}
