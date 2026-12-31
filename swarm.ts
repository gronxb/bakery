import type { Dashboard } from './coordinator.ts'
import { effectiveRepairMode, isProtectedPullBranch, type SwarmPolicySnapshot } from './policyCore.ts'
import {
  buildPullToolPreflight,
  isDirectFleet,
  type PullToolPreflight,
  type ScopeCompanionWarning,
} from './triage.ts'

import type { Ticket } from './src/issues.ts'

type Live = Extract<Dashboard, { stale: false }>
type Issue = Pick<Ticket, 'number' | 'url' | 'revision'>
type Brief = { base: string; done: string } & (
  | {
      kind: 'verify_pull'
      readOnly: true
      number: number
      url: string
      head: string
      check: string
      toolPreflight: PullToolPreflight
      claimRequired: true
    }
  | {
      kind: 'inspect_main'
      readOnly: true
      branch: string
      checks: Live['main']['problems']
      effectiveRepairMode?: 'direct' | 'pull_request'
      suspectLandings?: { number: number; candidateId: string; landedSha: string }[]
      repairContractTemplate?: {
        label: 'bakery:repair'
        failingSha: string
        delivery: 'direct' | 'pull_request'
        requiredFields: readonly string[]
      }
    }
  | {
      kind: 'inspect_pull'
      claimRequired: boolean
      readOnly: true
      number: number
      url: string
      head: string
      target: string
      sourceBranch: string | null
      author?: string
      mergeable?: string
      editEligible: boolean
      replaceFromMainEligible?: boolean
      editPath: 'incremental_edit' | 'replacement_from_main' | 'ineligible'
      editInfeasibleReason?: string
      overlaps: number[]
      waitingHours: number | null
      dependsOn: number[]
      issues: number[]
      nextAction: string
      slices: { key: string; check: string }[]
      profile?: Live['pulls'][number]['profile']
      train?: Live['pulls'][number]['train']
      failedChecks: string[]
      staleBaseDiff?: Live['pulls'][number]['staleBaseDiff']
      toolPreflight: PullToolPreflight
      repairPriority?: boolean
      nonMutatingDuringMainHold?: boolean
    }
  | {
      kind: 'edit_pull'
      claimRequired: true
      readOnly: false
      number: number
      url: string
      head: string
      target: string
      headRef: string
      author: string
      draft: boolean
      mergeable?: string
      overlaps: number[]
      failedChecks: string[]
      blocker?: string
      toolPreflight: PullToolPreflight
    }
  | {
      kind: 'replace_pull_from_main'
      claimRequired: true
      readOnly: false
      number: number
      url: string
      head: string
      target: string
      headRef: string
      author: string
      draft: boolean
      mergeable?: string
      overlaps: number[]
      failedChecks: string[]
      blocker?: string
      staleBaseDiff?: Live['pulls'][number]['staleBaseDiff']
      toolPreflight: PullToolPreflight
    }
  | (Issue & {
      kind: 'triage'
      readOnly: true
      track?: string
      scopeWarnings?: ScopeCompanionWarning[]
      nonMutatingDuringMainHold?: boolean
    })
  | (Issue & {
      kind: 'candidate'
      branch: string
      capability: string | null
      track?: string
      scope: Ticket['scope']
      scopeWarnings?: ScopeCompanionWarning[]
      requiredConsumers?: string[]
      claimRequired: true
    })
  | (Issue & {
      kind: 'repair_pr' | 'repair'
      branch: string
      capability: string | null
      track?: string
      scope: Ticket['scope']
      scopeWarnings?: ScopeCompanionWarning[]
      requiredConsumers?: string[]
      delivery: 'pull_request' | 'direct'
      claimRequired: true
    })
)

export function frame(
  board: Dashboard,
  limit: number,
  reservationOnly = false,
  options?: { canEditPull?: boolean; policy?: SwarmPolicySnapshot },
) {
  const common = {
    repo: board.repo,
    reservationOnly,
    next: board.next,
    authority: board.authority,
    dispatched: false,
    canMerge: false,
    ...(board.runtime ? { runtime: board.runtime } : {}),
  }
  const briefs: Brief[] = []
  if (board.stale === true)
    return {
      ...common,
      stale: true,
      truncated: false,
      boardTruncated: false,
      briefsTruncated: false,
      totalBriefs: 0,
      reason: board.error,
      briefs,
    }
  const { main, branch, pulls, ready, held } = board
  limit = Math.min(limit, board.team?.maxActive ?? limit)
  const available = Math.max(0, limit - board.progress.active)
  if (
    board.runtime?.staleSession ||
    board.recovery?.diagnostics?.pause.state === 'orchestrator_paused' ||
    board.recovery?.diagnostics?.pause.state === 'orchestrator_goal_cleared'
  ) {
    return {
      ...common,
      stale: false,
      branch,
      main,
      progress: board.progress,
      recovery: board.recovery,
      saturation: board.recovery.saturation,
      laneScopes: board.recovery.saturation.laneScopes,
      approvals: board.approvals,
      ...(board.inheritedFailureWaitlist?.length
        ? { inheritedFailureWaitlist: board.inheritedFailureWaitlist }
        : {}),
      ...('trainExecutor' in board && board.trainExecutor ? { trainExecutor: board.trainExecutor } : {}),
      ...('activeTrain' in board && board.activeTrain ? { activeTrain: board.activeTrain } : {}),
      awaitingMain: board.team?.awaitingMain ?? [],
      handoffs: pulls.flatMap((p) =>
        'handoff' in p && p.handoff ? [{ ...p.handoff, gate: p.nextAction }] : [],
      ),
      capacity: { total: limit, active: board.progress.active, available },
      truncated: board.truncated,
      boardTruncated: board.truncated,
      briefsTruncated: false,
      totalBriefs: 0,
      briefs: [],
      held: held.map(({ number, reason, owner, scopeWarnings, dependencyPostMerge }) => ({
        number,
        reason,
        owner,
        ...(scopeWarnings?.length ? { scopeWarnings } : {}),
        ...(dependencyPostMerge ? { dependencyPostMerge } : {}),
      })),
    }
  }
  const primaryBlocker = board.recovery?.main?.primaryBlocker
  const predecessorBlocked = primaryBlocker?.kind === 'predecessor_main_ci'
  const mainBlocksSwarm = isDirectFleet(board.direct)
    ? (main.state !== 'passed' && main.state !== 'pending') || predecessorBlocked
    : main.state !== 'passed'
  if (mainBlocksSwarm) {
    const primary = primaryBlocker
    briefs.push({
      kind: 'inspect_main',
      readOnly: true,
      base: primary?.sha ?? main.sha,
      branch,
      checks: main.problems.length
        ? main.problems
        : (primary?.failingChecks ?? []).map((c) => ({ kind: 'check_run', id: 0, ...c })),
      ...(primary?.effectiveRepairMode ? { effectiveRepairMode: primary.effectiveRepairMode } : {}),
      ...(primary?.suspectLandings?.length ? { suspectLandings: primary.suspectLandings } : {}),
      ...(primary?.repairContractTemplate ? { repairContractTemplate: primary.repairContractTemplate } : {}),
      done: 'Identify the blocking check, owner and next action. No reruns.',
    })
  }
  const policy: SwarmPolicySnapshot =
    options?.policy ?? ('swarmPolicy' in board && board.swarmPolicy ? board.swarmPolicy : {})
  if (!board.truncated)
    for (const handoff of board.team?.work ?? []) {
      if (handoff.next !== 'Verify changes') continue
      const p = pulls.find((p) => p.number === handoff.number)
      if (!p?.head || !p.base) continue
      for (const check of handoff.missing ?? []) {
        if (
          board.team.checks.some((c) => c.number === p.number && c.outcome === 'active' && c.check === check)
        )
          continue
        briefs.push({
          kind: 'verify_pull',
          readOnly: true,
          claimRequired: true,
          number: p.number,
          url: p.url,
          head: p.head,
          base: p.base,
          check,
          toolPreflight: buildPullToolPreflight(p.head, policy.toolCacheRules, {
            prBaseSha: p.prBaseSha,
            targetSha: p.base,
          }),
          done: 'Reserve via bakery_take as an independent verifier. Verify tool versions and recompute test/shard assignments against target PR head (isolated rebuild on mismatch; no global env mutation). Use only the returned assignment and report evidence with bakery_report_check.',
        })
      }
    }
  const canEditPull = options?.canEditPull ?? !reservationOnly
  const isEditEligiblePull = (p: Live['pulls'][number]) =>
    canEditPull &&
    p.source !== null &&
    Boolean(p.author) &&
    p.nextAction !== 'Parked' &&
    p.editEligible !== false &&
    p.editPath !== 'replacement_from_main' &&
    p.editPath !== 'ineligible' &&
    !isProtectedPullBranch(p.source, branch, policy)
  const isReplaceFromMainEligiblePull = (p: Live['pulls'][number]) =>
    canEditPull &&
    p.source !== null &&
    Boolean(p.author) &&
    p.target === branch &&
    p.nextAction !== 'Parked' &&
    p.editPath === 'replacement_from_main' &&
    Boolean((p as { replaceFromMainEligible?: boolean }).replaceFromMainEligible) &&
    !isProtectedPullBranch(p.source, branch, policy)
  const isRepairLabelList = (labels: readonly string[]) =>
    labels.some((l) => /^(?:bakery:repair|queue:\s*repair)$/i.test(l.trim()))
  const mainFailing = main.state === 'failed' || main.state === 'cancelled'
  const inspections: Brief[] = []
  const inspectCandidates = pulls
    .filter(
      (p) =>
        !('handoff' in p && p.handoff) &&
        !p.inspection &&
        p.nextAction !== 'Parked' &&
        (isRepairLabelList(p.labels) ||
          !p.draft ||
          p.blocker ||
          p.mergeable === 'CONFLICTING' ||
          p.review === 'CHANGES_REQUESTED' ||
          ['FAILURE', 'ERROR'].includes(p.ci)),
    )
    .sort((a, b) => Number(isRepairLabelList(b.labels)) - Number(isRepairLabelList(a.labels)))
  for (const p of inspectCandidates) {
    const isRepairPr = isRepairLabelList(p.labels)
    inspections.push({
      kind: 'inspect_pull',
      claimRequired: board.authority === 'local-coordinator-only',
      readOnly: true,
      number: p.number,
      url: p.url,
      head: p.head,
      base: p.base,
      target: p.target,
      sourceBranch: p.source,
      ...(p.author ? { author: p.author } : {}),
      ...(p.mergeable ? { mergeable: p.mergeable } : {}),
      editEligible: isEditEligiblePull(p),
      ...(isReplaceFromMainEligiblePull(p) ? { replaceFromMainEligible: true } : {}),
      editPath:
        p.editPath === 'replacement_from_main'
          ? 'replacement_from_main'
          : isEditEligiblePull(p)
            ? 'incremental_edit'
            : 'ineligible',
      ...(p.editInfeasibleReason ? { editInfeasibleReason: p.editInfeasibleReason } : {}),
      overlaps: p.overlaps,
      waitingHours: p.waitingHours,
      dependsOn: p.dependsOn,
      issues: p.issues,
      nextAction: p.nextAction,
      slices: (p.profile?.slices ?? ['inspect']).map((check) => ({
        key: [board.repo, p.number, p.head, p.base, check].join(':'),
        check,
      })),
      profile: p.profile,
      train: p.train,
      failedChecks: p.failedChecks,
      ...(p.staleBaseDiff ? { staleBaseDiff: p.staleBaseDiff } : {}),
      toolPreflight: buildPullToolPreflight(p.head, policy.toolCacheRules, {
        prBaseSha: p.prBaseSha,
        targetSha: p.base,
      }),
      ...(mainFailing && isRepairPr ? { repairPriority: true } : {}),
      ...(mainBlocksSwarm ? { nonMutatingDuringMainHold: true } : {}),
      done:
        mainFailing && isRepairPr
          ? 'Priority existing repair PR (do not duplicate): verify exact head/base/full CI via bakery_gate, record independent non-author review evidence, and follow authorized independent audit/approval without bypassing checks or self-approving.'
          : 'Call bakery_gate for this PR. Verify tool/cache versions and recompute test/shard assignments against target PR head (isolated rebuild only on mismatch; no global env mutation), check target branch/SHAs, and report blockers. No approval or merge.',
    })
  }
  const pullEdits: Brief[] = []
  if (board.authority === 'local-coordinator-only' && canEditPull && !mainBlocksSwarm) {
    for (const p of pulls.filter(
      (p) =>
        !('handoff' in p && p.handoff) &&
        p.inspection?.outcome === 'blocked' &&
        !('inheritedFailure' in p && p.inheritedFailure?.doNotDuplicateFixOnPull) &&
        (isEditEligiblePull(p) || isReplaceFromMainEligiblePull(p)),
    )) {
      const replaceMode = !isEditEligiblePull(p) && isReplaceFromMainEligiblePull(p)
      pullEdits.push({
        kind: replaceMode ? 'replace_pull_from_main' : 'edit_pull',
        claimRequired: true,
        readOnly: false,
        number: p.number,
        url: p.url,
        head: p.head,
        base: p.base,
        target: p.target,
        headRef: p.source!,
        author: p.author!,
        draft: p.draft,
        ...(p.mergeable ? { mergeable: p.mergeable } : {}),
        overlaps: p.overlaps,
        failedChecks: p.failedChecks,
        ...(p.inspection?.evidence ? { blocker: p.inspection.evidence } : {}),
        ...(replaceMode && p.staleBaseDiff ? { staleBaseDiff: p.staleBaseDiff } : {}),
        toolPreflight: buildPullToolPreflight(p.head, policy.toolCacheRules, {
          prBaseSha: p.prBaseSha,
          targetSha: p.base,
        }),
        done: replaceMode
          ? 'Reserve via bakery_claim_pull(mode="replace_from_main", author, paths covering all PR files) on the existing PR head/base. Replay/rebase this PR’s scoped changes as strictly linear single-parent commit(s) onto current target base (no merge commits, no new PR, no approval/train bypass), preflight tool/cache versions in this isolated worktree, use bounded bakery_renew_pull before expiry if needed, push ONLY to the existing PR branch with git push --force-with-lease=<headRef>:<reservedHead>, then call bakery_finish_pull(outcome="updated", newHead) for strict base-to-newHead verification.'
          : 'Reserve via bakery_claim_pull(mode="edit", author, paths) on the existing PR head/base. Preflight tool/cache versions and recompute test/shard assignments against target PR head (rebuild ONLY in this isolated worktree on mismatch; no global env mutation or check weakening), use bounded bakery_renew_pull with sanitized progress before expiry if needed (immediately rotating fence), push a single fast-forward fix within paths (no new PR, no approval/train bypass), then call bakery_finish_pull(outcome="updated", newHead).',
      })
    }
  }
  const work: Brief[] = [...pullEdits]
  const hasOpenRepairPr = pulls.some((p) => isRepairLabelList(p.labels))
  const swarmRepairMode = effectiveRepairMode(policy, isDirectFleet(board.direct), {
    failingSha: main.sha,
    hasOpenRepairPull: hasOpenRepairPr,
    directRepairAfterShaLineage: board.recovery?.main?.directRepairAfterShaLineage,
  })
  if (board.authority === 'local-coordinator-only' && mainFailing && !board.truncated) {
    const hasActiveRepair =
      hasOpenRepairPr ||
      board.reservations.some((r) => !r.candidate && r.repairBase === main.sha) ||
      Boolean(
        board.direct?.candidates.some(
          (c) => c.repair && c.repairBase === main.sha && (c.state === 'queued' || c.state === 'batched'),
        ),
      )
    if (!hasActiveRepair) {
      const repairCandidate = [...ready, ...held.filter((h) => h.reason === 'capacity')].find((r) => {
        if (!isRepairLabelList(r.labels) || !r.scope?.paths.length) return false
        const contract = r.scope.repair
        return Boolean(
          contract &&
            contract.failingSha.toLowerCase() === main.sha.toLowerCase() &&
            contract.repro?.trim() &&
            contract.verify?.trim(),
        )
      })
      if (repairCandidate) {
        work.push({
          kind: swarmRepairMode === 'pull_request' ? 'repair_pr' : 'repair',
          number: repairCandidate.number,
          url: repairCandidate.url,
          revision: repairCandidate.revision,
          capability: repairCandidate.assign,
          track: repairCandidate.track,
          scope: repairCandidate.scope,
          ...(repairCandidate.scopeWarnings?.length ? { scopeWarnings: repairCandidate.scopeWarnings } : {}),
          ...(repairCandidate.requiredConsumers?.length
            ? { requiredConsumers: repairCandidate.requiredConsumers }
            : {}),
          base: main.sha,
          branch,
          delivery: swarmRepairMode,
          claimRequired: true,
          done:
            swarmRepairMode === 'pull_request'
              ? 'Reserve single isolated repair PR bound to failing ' +
                main.sha.slice(0, 7) +
                '. Open a PR labeled bakery:repair referencing Fixes #' +
                repairCandidate.number +
                ' (never apply audit-only labels such as queue: repair) within scope paths, stop work, and call bakery_submit to idempotently hand off the PR and release the claim; do not call candidate_submit or bypass independent PR review, CI, or approval.'
              : 'Claim single scoped repair issue for failing ' + main.sha.slice(0, 7) + ' before work.',
        })
      }
    }
  } else if (board.authority === 'local-coordinator-only' && !mainBlocksSwarm) {
    for (const r of ready)
      work.push({
        kind: 'candidate',
        number: r.number,
        url: r.url,
        revision: r.revision,
        capability: r.assign,
        track: r.track,
        scope: r.scope,
        ...(r.scopeWarnings?.length ? { scopeWarnings: r.scopeWarnings } : {}),
        ...(r.requiredConsumers?.length ? { requiredConsumers: r.requiredConsumers } : {}),
        base: main.sha,
        branch,
        claimRequired: true,
        done: reservationOnly ? 'Reserve only. Do not start implementation.' : 'Claim before any work. Verify the issue acceptance criteria and report evidence for the exact commit.',
      })
  }
  const blockedCandidateRevs = new Map<number, string>()
  for (const c of board.direct?.candidates ?? []) {
    if (c.state === 'blocked' && c.number != null && c.revision) {
      blockedCandidateRevs.set(c.number, c.revision)
    }
  }
  if (board.authority !== 'local-coordinator-only' || (!mainBlocksSwarm && !ready.length)) {
    for (const r of [
      ...ready,
      ...held.filter(
        (h) =>
          (h.reason === 'triage' || h.reason === 'declare_scope') &&
          blockedCandidateRevs.get(h.number) !== h.revision,
      ),
    ]) {
      work.push({
        kind: 'triage',
        track: r.track,
        ...(r.scopeWarnings?.length ? { scopeWarnings: r.scopeWarnings } : {}),
        readOnly: true,
        number: r.number,
        url: r.url,
        revision: r.revision,
        base: main.sha,
        done: 'Inspect the GitHub issue and propose independent scope, dependencies and acceptance evidence. Do not edit.',
      })
    }
  } else if (mainBlocksSwarm) {
    // While main is failing, write candidates remain blocked; allow non-conflicting read-only triage/scope prep.
    for (const r of held.filter(
      (h) =>
        (h.reason === 'triage' || h.reason === 'declare_scope') &&
        blockedCandidateRevs.get(h.number) !== h.revision,
    )) {
      work.push({
        kind: 'triage',
        track: r.track,
        ...(r.scopeWarnings?.length ? { scopeWarnings: r.scopeWarnings } : {}),
        readOnly: true,
        nonMutatingDuringMainHold: true,
        number: r.number,
        url: r.url,
        revision: r.revision,
        base: main.sha,
        done: 'Read-only non-conflicting triage during failing-main hold: inspect issue scope, companion paths, and dependencies. Do not claim or edit.',
      })
    }
  }
  for (let i = 0; i < Math.max(inspections.length, work.length); i++) {
    if (inspections[i]) briefs.push(inspections[i])
    if (work[i]) briefs.push(work[i])
  }
  return {
    ...common,
    stale: false,
    branch,
    main,
    progress: board.progress,
    recovery: board.recovery,
    saturation: board.recovery.saturation,
    laneScopes: board.recovery.saturation.laneScopes,
    approvals: board.approvals,
    ...(board.inheritedFailureWaitlist?.length
      ? { inheritedFailureWaitlist: board.inheritedFailureWaitlist }
      : {}),
    ...('trainExecutor' in board && board.trainExecutor ? { trainExecutor: board.trainExecutor } : {}),
    ...('activeTrain' in board && board.activeTrain ? { activeTrain: board.activeTrain } : {}),
    awaitingMain: board.team?.awaitingMain ?? [],
    handoffs: pulls.flatMap((p) =>
      'handoff' in p && p.handoff ? [{ ...p.handoff, gate: p.nextAction }] : [],
    ),
    capacity: { total: limit, active: board.progress.active, available },
    truncated: board.truncated,
    boardTruncated: board.truncated,
    briefsTruncated: briefs.length > available,
    totalBriefs: briefs.length,
    briefs: briefs.slice(0, available),
    held: held.map(({ number, reason, owner, scopeWarnings, dependencyPostMerge }) => ({
      number,
      reason,
      owner,
      ...(scopeWarnings?.length ? { scopeWarnings } : {}),
      ...(dependencyPostMerge ? { dependencyPostMerge } : {}),
    })),
  }
}
