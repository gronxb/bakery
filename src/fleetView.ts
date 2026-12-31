import type { Dashboard, DirectSnapshot } from '../coordinator.ts'
import type { PullOverlapDetail } from '../queue.ts'
import type { Ticket } from './issues.ts'

export const gateOrder = ['review', 'linux', 'macos', 'windows'] as const
export type GateName = string
export type GateState = 'pass' | 'active' | 'blocked' | 'reconcile' | 'waiting'

export function activeGatesOf(direct?: DirectSnapshot | null): string[] {
  const configured = (direct as { gates?: readonly string[] } | null | undefined)?.gates
  if (configured?.length) return [...configured]
  const metricKeys = Object.keys(direct?.metrics?.gates ?? {})
  if (metricKeys.length) return metricKeys
  return [...gateOrder]
}

export function humanGateLabel(gate: GateName) {
  if (gate === 'review') return 'Review'
  if (gate === 'linux') return 'Linux'
  if (gate === 'macos') return 'macOS'
  if (gate === 'windows') return 'Windows'
  if (gate === 'ios') return 'iOS'
  if (gate === 'web') return 'Web'
  if (gate === 'ci') return 'CI'
  return gate ? gate[0].toUpperCase() + gate.slice(1) : gate
}

export function hasDirectActivity(direct: DirectSnapshot | null | undefined) {
  if (!direct) return false
  return Boolean(
    direct.batches.length ||
      direct.staleChecks.length ||
      direct.candidates.length ||
      direct.slots.length ||
      direct.metrics.landedCandidates > 0 ||
      direct.metrics.bisectedBatches > 0,
  )
}

export function gateCells(
  batch: DirectSnapshot['batches'][number],
  configuredGates: readonly string[] = gateOrder,
) {
  const order = [...new Set([...configuredGates, ...batch.missing, ...batch.checks.map((c) => c.gate)])]
  return order.map((gate) => {
    const records = batch.checks.filter((c) => c.gate === gate)
    const active = records.find((c) => c.outcome === 'active')
    const blocked = records.find((c) => c.outcome === 'blocked')
    const passed = !batch.missing.includes(gate)
    // Never let a prior blocked receipt shadow an expired active check that still needs Confirm stop.
    const state: GateState = active?.reconcile
      ? 'reconcile'
      : blocked
        ? 'blocked'
        : passed
          ? 'pass'
          : active
            ? 'active'
            : 'waiting'
    const worker = (active ?? blocked ?? records.find((c) => c.outcome === 'pass'))?.agent?.split('@')[0]
    return { gate, state, worker }
  })
}

export function chainedBatchDepths(batches: readonly DirectSnapshot['batches'][number][], mainSha: string) {
  const depths = new Map<string, number>()
  const headDepth = new Map<string, number>([[mainSha, 0]])
  let grew = true
  while (grew) {
    grew = false
    for (const b of batches) {
      if (depths.has(b.id)) continue
      const parentDepth = headDepth.get(b.parent)
      if (parentDepth === undefined) continue
      const depth = parentDepth + 1
      depths.set(b.id, depth)
      headDepth.set(b.head, depth)
      grew = true
    }
  }
  return depths
}

export function chainedBatchIds(batches: readonly DirectSnapshot['batches'][number][], mainSha: string) {
  return new Set(chainedBatchDepths(batches, mainSha).keys())
}

function isNonDefectBatch(batch: DirectSnapshot['batches'][number]) {
  return (
    (batch.blockDiagnostic && batch.blockDiagnostic.failure.class !== 'defect') ||
    Boolean(batch.blockDiagnostics?.some((d) => d.failure.class !== 'defect'))
  )
}

export function batchPositionLabel(
  batch: DirectSnapshot['batches'][number],
  mainSha: string,
  index: number,
  allBatches: readonly DirectSnapshot['batches'][number][] = [batch],
) {
  if (batch.state === 'publishing') return 'Landing'
  const depths = chainedBatchDepths(allBatches, mainSha)
  const depth = depths.get(batch.id)
  if (depth === undefined) return 'Stale · restage'
  if (batch.blockReason) {
    const verifiedParents = new Set<string>([mainSha])
    let grew = true
    while (grew) {
      grew = false
      for (const b of allBatches) {
        if (
          (b.state === 'checking' || b.state === 'publishing') &&
          !b.blockReason &&
          !b.missing.length &&
          verifiedParents.has(b.parent) &&
          !verifiedParents.has(b.head)
        ) {
          verifiedParents.add(b.head)
          grew = true
        }
      }
    }
    return verifiedParents.has(batch.parent)
      ? batch.candidateIds.length > 1 && !isNonDefectBatch(batch)
        ? 'Bisecting'
        : isNonDefectBatch(batch)
          ? 'Paused · diagnosis'
          : 'Blocked'
      : 'Blocked · awaiting front'
  }
  if (batch.parent === mainSha && !batch.missing.length)
    return batch.bisectOf ? 'Bisect · Ready to land' : 'Ready to land'
  if (batch.bisectOf) return 'Bisect'
  if (batch.parent === mainSha) return 'Front'
  return 'Spec #' + (depth > 1 ? depth : index + 1)
}

export function humanBatchStatus(
  batch: DirectSnapshot['batches'][number],
  mainSha: string,
  index: number,
  allBatches: readonly DirectSnapshot['batches'][number][] = [batch],
  configuredGates: readonly string[] = gateOrder,
) {
  const label = batchPositionLabel(batch, mainSha, index, allBatches)
  if (label === 'Landing') return 'Landing directly to main now'
  if (label === 'Stale · restage') return 'Base moved · re-staging on latest main'
  if (label === 'Bisecting') return 'Failed check · splitting batch in parallel to isolate cause'
  if (label === 'Paused · diagnosis') return 'Paused on non-defect failure · auto-bisect and auto-rework held for diagnosis'
  if (label === 'Blocked') return 'Blocked — fix & resubmit or withdraw'
  if (label === 'Blocked · awaiting front') return 'Failed behind front batch · waiting for front to resolve'
  if (label === 'Ready to land' || label === 'Bisect · Ready to land')
    return 'All ' + configuredGates.length + ' gates passed · ready to land on main'
  if (label === 'Bisect') {
    const missing = batch.missing.map((g) => humanGateLabel(g as GateName))
    return missing.length ? 'Isolating failure · waiting on ' + missing.join(', ') : 'Isolating failure on main'
  }
  if (label === 'Front') {
    const missing = batch.missing.map((g) => humanGateLabel(g as GateName))
    return missing.length ? 'Next to land · waiting on ' + missing.join(', ') : 'Next to land on main'
  }
  const depths = chainedBatchDepths(allBatches, mainSha)
  const depth = depths.get(batch.id) ?? index + 1
  return 'Stacked behind front (speculative #' + depth + ')'
}

export function humanCandidateState(state: DirectSnapshot['candidates'][number]['state']) {
  if (state === 'queued') return 'Queued to batch'
  if (state === 'batched') return 'Verifying in batch'
  if (state === 'blocked') return 'Blocked'
  if (state === 'landed') return 'Landed · closing issue'
  return state
}

export function formatHeldMeta(reason?: string, owner?: string) {
  if (reason?.startsWith('candidate ')) {
    return {
      reason: 'Merge queue · ' + reason.slice(10, 18),
      owner: owner?.startsWith('candidate/') ? '' : owner || '',
    }
  }
  const cleanReason =
    reason === 'triage'
      ? 'Define work'
      : reason === 'declare_scope'
        ? 'Add scope'
        : reason
          ? reason.replaceAll('_', ' ')
          : ''
  const cleanOwner = owner?.startsWith('candidate/') ? 'Merge queue' : owner || ''
  return { reason: cleanReason, owner: cleanOwner }
}

export function humanWaitReason(reason?: string, owner?: string) {
  const who = owner?.split('@')[0]
  if (reason?.startsWith('candidate ')) return 'In merge queue (verifying to land)'
  if (reason === 'claimed') return who && !who.startsWith('candidate/') ? 'Being built by ' + who : 'Currently being built'
  if (reason === 'confirm_worker_stopped')
    return who ? 'Lease expired · confirm ' + who + ' stopped' : 'Lease expired · confirm worker stopped'
  if (reason === 'triage') return 'Needs triage before agents can start'
  if (reason === 'declare_scope') return 'Add file scope & bakery:ready to run in parallel'
  if (reason === 'capacity') return 'Ready · queued after current top slots'
  if (reason === 'check_status_or_owner') return 'Move to Todo and clear assignees to auto-dispatch'
  if (reason === 'conflicting_priorities') return 'Resolve conflicting priority labels on GitHub'
  if (reason === 'split_into_children') return 'Parent tracker · work on leaf sub-issues'
  if (reason === 'verify_pr_links') return 'Verify incomplete PR links before dispatching'
  if (reason?.startsWith('dependency ')) return 'Waiting on ' + reason.slice('dependency '.length)
  if (reason?.startsWith('scope ')) return 'Overlaps files with ' + reason.slice('scope '.length)
  if (reason?.startsWith('PR #')) return 'Linked ' + reason + ' in progress'
  if (reason?.includes('overlap')) return reason
  const { reason: fallback, owner: fallbackOwner } = formatHeldMeta(reason, owner)
  if (fallback && fallbackOwner) return fallback + ' · ' + fallbackOwner.split('@')[0]
  return fallback || (fallbackOwner ? fallbackOwner.split('@')[0] : 'Waiting')
}

export function humanBottleneck(direct: DirectSnapshot) {
  const blockers = direct.metrics.blockers ?? []
  const primaryRoot = blockers.filter((b) => !b.held && b.priority <= 5)
  if (primaryRoot.length) {
    return primaryRoot.map((b) => b.summary).join('; ')
  }
  const waitingGates = activeGatesOf(direct)
    .map((gate) => ({ gate, stat: direct.metrics.gates[gate] }))
    .filter(
      (x): x is { gate: string; stat: NonNullable<typeof x.stat> } =>
        Boolean(x.stat && (x.stat.runnableWaiting ?? x.stat.waiting) > 0),
    )
    .sort((a, b) => (b.stat.runnableWaiting ?? b.stat.waiting) - (a.stat.runnableWaiting ?? a.stat.waiting))
  if (waitingGates.length) {
    const top = waitingGates[0]
    const n = top.stat.runnableWaiting ?? top.stat.waiting
    const label = humanGateLabel(top.gate)
    if (top.stat.slots === 0) return label + ' verification blocked (0 slots enrolled)'
    return label + ' verification (' + n + (n === 1 ? ' batch' : ' batches') + ' waiting)'
  }
  const blockedBatches = direct.batches.filter((b) => b.blockReason).length
  if (blockedBatches || direct.metrics.blockedCandidates) {
    const n = blockedBatches || direct.metrics.blockedCandidates
    return 'Blocked ' + (blockedBatches ? (n === 1 ? 'batch' : 'batches') : 'candidates') + ' (' + n + ') awaiting fix/bisect'
  }
  if (direct.metrics.queuedCandidates > 0) {
    const n = direct.metrics.queuedCandidates
    return 'Integration staging (' + n + (n === 1 ? ' change' : ' changes') + ' queued)'
  }
  const heldTotal = direct.metrics.heldVerifications?.totalChecks ?? 0
  if (heldTotal > 0) {
    const heldGate = blockers.find((b) => b.code === 'held_verification')
    if (heldGate) return heldGate.summary
  }
  if (direct.batches.length > 0) return 'Active verification (' + direct.batches.length + (direct.batches.length === 1 ? ' batch' : ' batches') + ' running)'
  return 'Builders (merge queue has spare capacity)'
}

export function activeCheckForAgent(direct: DirectSnapshot | null | undefined, agent: string) {
  if (!direct) return null
  for (const batch of direct.batches) {
    const active = batch.checks.find((c) => c.agent === agent && c.outcome === 'active')
    if (active) return { gate: active.gate, issues: batch.issues, reconcile: active.reconcile }
  }
  const stale = direct.staleChecks.find((c) => c.agent === agent)
  if (stale) return { gate: stale.gate, issues: stale.issues, reconcile: true }
  return null
}

export function hasActiveSlotWork(slot: DirectSnapshot['slots'][number]) {
  return Boolean(
    slot.active.reservations || slot.active.candidateChecks || slot.active.slices || slot.active.inspections,
  )
}

export function slotActivityLabel(slot: DirectSnapshot['slots'][number], direct: DirectSnapshot) {
  const check = activeCheckForAgent(direct, slot.slot)
  if (slot.revoked) {
    if (check || hasActiveSlotWork(slot)) return 'Revoked · Confirm stop'
    return 'Revoked'
  }
  if (check) {
    const issues = check.issues.length ? ' · #' + check.issues.join(', #') : ''
    return (check.reconcile ? 'Confirm stop · ' : '') + check.gate + issues
  }
  if (slot.active.reservations) return 'Building (' + slot.active.reservations + ')'
  if (slot.active.candidateChecks) return 'Verifying (' + slot.active.candidateChecks + ')'
  if (slot.active.slices || slot.active.inspections) return 'PR check'
  return 'Idle'
}

export function formatLeaseProgress(
  progress:
    | {
        heartbeatAt: number
        step?: string
        lastCompletedStep?: string
        completedSteps?: number
        totalSteps?: number
        activeChildren?: number
      }
    | undefined,
  now = Date.now(),
): string {
  if (!progress) return ''
  const parts: string[] = []
  if (progress.step) parts.push('step ' + progress.step)
  if (progress.lastCompletedStep) parts.push('done ' + progress.lastCompletedStep)
  if (typeof progress.completedSteps === 'number') {
    parts.push(
      typeof progress.totalSteps === 'number'
        ? `${progress.completedSteps}/${progress.totalSteps}`
        : `${progress.completedSteps} done`,
    )
  }
  if (typeof progress.activeChildren === 'number' && progress.activeChildren > 0) {
    parts.push(`${progress.activeChildren} child${progress.activeChildren === 1 ? '' : 'ren'}`)
  }
  const ageSec = Math.max(0, Math.round((now - progress.heartbeatAt) / 1000))
  const ageLabel = ageSec < 60 ? `${ageSec}s` : `${Math.round(ageSec / 60)}m`
  parts.push(`hb ${ageLabel} ago`)
  return parts.join(' · ')
}

export function formatOverlapSummary(overlaps: readonly PullOverlapDetail[]): string {
  if (!overlaps.length) return ''
  const conflicts = overlaps.filter((o) => o.conflicting)
  const unknown = overlaps.filter((o) => !o.conflicting && o.mergeable !== 'MERGEABLE')
  const serial = overlaps.filter((o) => o.integrationMode === 'serial_registry')
  const conflictLabel = conflicts.length
    ? `${conflicts.length} conflict (${conflicts.map((c) => '#' + c.pull).join(', ')})`
    : unknown.length
      ? `Conflict status unknown (${unknown.length}/${overlaps.length})`
      : 'No git conflict'
  const summary = [
    conflictLabel,
    conflicts.length && unknown.length ? `${unknown.length} unknown` : '',
    serial.length ? `${serial.length} central-registry serial` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const order = overlaps
    .slice(0, 3)
    .map((o) => {
      const tag = o.conflicting
        ? 'conflict'
        : o.mergeable !== 'MERGEABLE'
          ? o.draft
            ? 'draft·unknown'
            : 'unknown'
          : o.integrationMode === 'serial_registry'
            ? 'serial'
            : o.draft
              ? 'draft'
              : 'open'
      const fileHint = o.files[0] ? o.files[0].split('/').slice(-1)[0] : ''
      const who = o.owner ? o.owner.split('@')[0] : ''
      return `${o.resolutionOrder}.#${o.pull}(${tag}${who ? '·' + who : ''}${fileHint ? '·' + fileHint : ''})`
    })
    .join(' → ')
  const extra = overlaps.length > 3 ? ` +${overlaps.length - 3}` : ''
  return `${summary} · Order: ${order}${extra}`
}

export type LiveDashboard = Extract<Dashboard, { stale: false }>

export function issueByNumber(data: LiveDashboard) {
  const map = new Map<number, Ticket>()
  for (const item of [...data.ready, ...data.held]) map.set(item.number, item)
  return map
}

export function machineGroupNames(slots: readonly DirectSnapshot['slots'][number][]) {
  const bases = slots.map((s) => s.slot.split('@')[0])
  const stemCounts = new Map<string, number>()
  for (const base of bases) {
    const stem = base.replace(/[-_]\d+$/, '')
    if (stem && stem !== base) stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1)
  }
  const result = new Map<string, string>()
  for (const s of slots) {
    const base = s.slot.split('@')[0]
    const stem = base.replace(/[-_]\d+$/, '')
    result.set(s.slot, stem && stem !== base && (stemCounts.get(stem) ?? 0) >= 2 ? stem : base)
  }
  return result
}

export type ParallelWorkItem = {
  key: string
  kind: 'verify' | 'build' | 'pr'
  badge: string
  worker: string
  title: string
  refLabel: string
  detail: string
  needsStop: boolean
  issue?: Ticket
  url?: string
}

export function parallelWorkItems(data: LiveDashboard, now = Date.now()): ParallelWorkItem[] {
  const issues = issueByNumber(data)
  const items: ParallelWorkItem[] = []
  const seen = new Set<string>()

  const formatIssuesTitle = (nums: readonly number[]) => {
    if (!nums.length) return 'Queued batch'
    const first = issues.get(nums[0])
    const base = first ? first.title : 'Issue #' + nums[0]
    return nums.length > 1 ? base + ' (+' + (nums.length - 1) + ' more)' : base
  }

  // 1. Active direct-to-main batch verifications & stale checks needing stop confirmation.
  if (data.direct) {
    for (const batch of data.direct.batches) {
      for (const check of batch.checks) {
        if (check.outcome !== 'active') continue
        const key = 'verify:' + batch.id + ':' + check.gate + ':' + check.agent
        if (seen.has(key)) continue
        seen.add(key)
        const gateName = humanGateLabel(check.gate as GateName)
        const primary = batch.issues[0] ? issues.get(batch.issues[0]) : undefined
        const needsStop = Boolean(check.reconcile) || check.expires <= now
        const checkProgress = formatLeaseProgress(check.progress, now)
        items.push({
          key,
          kind: 'verify',
          badge: check.gate === 'review' ? 'Reviewing' : 'Verifying ' + gateName,
          worker: check.agent.split('@')[0],
          title: formatIssuesTitle(batch.issues),
          refLabel: batch.issues.map((n) => '#' + n).join(', '),
          detail: needsStop
            ? 'Lease expired · confirm worker stopped' + (check.progress?.step ? ' (last: ' + check.progress.step + ')' : '')
            : checkProgress || 'Testing commit ' + batch.head.slice(0, 7),
          needsStop,
          issue: primary,
        })
      }
    }
    for (const stale of data.direct.staleChecks) {
      const key = 'stale:' + stale.id + ':' + stale.gate + ':' + stale.agent
      if (seen.has(key)) continue
      seen.add(key)
      const gateName = humanGateLabel(stale.gate as GateName)
      const primary = stale.issues[0] ? issues.get(stale.issues[0]) : undefined
      items.push({
        key,
        kind: 'verify',
        badge: 'Stop ' + gateName,
        worker: stale.agent.split('@')[0],
        title: formatIssuesTitle(stale.issues),
        refLabel: stale.issues.map((n) => '#' + n).join(', '),
        detail: 'Batch superseded · confirm worker stopped & release',
        needsStop: true,
        issue: primary,
      })
    }
  }

  // 2. Active issue builders (exclude synthetic candidate/<id> merge-queue scope locks!).
  for (const claim of data.reservations) {
    if (claim.candidate || claim.owner.startsWith('candidate/')) continue
    const key = 'build:' + claim.number + ':' + claim.owner
    if (seen.has(key)) continue
    seen.add(key)
    const ticket = issues.get(claim.number)
    const conflicted = Boolean('conflicted' in claim && claim.conflicted)
    const conflictReason = 'conflictReason' in claim ? claim.conflictReason : undefined
    const unverifiedConflict =
      conflicted && (conflictReason === 'board_truncated' || conflictReason === 'stale_mcp_session')
    const expired = claim.expires <= now
    const needsStop = expired || (conflicted && !unverifiedConflict)
    const paths = claim.scope?.paths?.slice(0, 2).join(', ')
    const claimProgress = formatLeaseProgress(claim.progress, now)
    items.push({
      key,
      kind: 'build',
      badge: 'Building',
      worker: claim.owner.split('@')[0],
      title: ticket?.title ?? 'Issue #' + claim.number,
      refLabel: '#' + claim.number,
      detail: expired
        ? 'Lease expired · confirm worker stopped' + (claim.progress?.step ? ' (last: ' + claim.progress.step + ')' : '')
        : conflictReason === 'stale_mcp_session'
          ? 'Stale MCP session · reconnect and resync full board'
          : conflictReason === 'board_truncated'
            ? 'Board snapshot incomplete · resync full board before reconciling'
            : conflicted
              ? 'Reservation conflicted · stop worker and reconcile'
              : claimProgress
                ? claimProgress
                : paths
                  ? 'Scope: ' + paths + (claim.scope.paths.length > 2 ? ' (+' + (claim.scope.paths.length - 2) + ')' : '')
                  : 'Implementing scoped change',
      needsStop,
      issue: ticket,
    })
  }

  // 3. Active PR verification slices & inspections.
  for (const check of data.team?.checks ?? []) {
    if (check.outcome !== 'active') continue
    const key = 'pr:' + check.number + ':' + check.check + ':' + check.agent
    if (seen.has(key)) continue
    seen.add(key)
    const pull = data.pulls.find((p) => p.number === check.number)
    const needsStop = check.expires <= now
    items.push({
      key,
      kind: 'pr',
      badge: 'PR ' + check.check,
      worker: check.agent.split('@')[0],
      title: pull?.title ?? 'Pull request #' + check.number,
      refLabel: 'PR #' + check.number,
      detail: needsStop ? 'Lease expired · confirm worker stopped' : 'Verifying PR head ' + check.head.slice(0, 7),
      needsStop,
      url: pull?.url,
    })
  }
  for (const pull of data.pulls) {
    if (!pull.inspection || pull.inspection.outcome !== 'active') continue
    const key = 'inspect:' + pull.number + ':' + pull.inspection.owner
    if (seen.has(key)) continue
    seen.add(key)
    const needsStop = pull.inspection.expires <= now
    items.push({
      key,
      kind: 'pr',
      badge: 'Inspecting PR',
      worker: pull.inspection.owner.split('@')[0],
      title: pull.title,
      refLabel: 'PR #' + pull.number,
      detail: needsStop ? 'Inspection expired · confirm stopped' : pull.nextAction,
      needsStop,
      url: pull.url,
    })
  }

  return items.sort((a, b) => Number(b.needsStop) - Number(a.needsStop) || a.kind.localeCompare(b.kind))
}

export function formatBlockDiagnostic(
  diag?: {
    gate: string
    slot: string
    batchHead: string
    parentSha: string
    failure: {
      class: 'defect' | 'environment' | 'upstream' | 'undetermined'
      test?: string
      location?: string
      predecessorSha?: string
      elapsedMs?: number
      timeoutMs?: number
      cpuCount?: number
      loadAvg?: [number, number, number]
    }
  },
): string | null {
  if (!diag) return null
  const f = diag.failure
  const label =
    f.class === 'environment'
      ? 'Environment block (auto-rework paused)'
      : f.class === 'upstream'
        ? 'Upstream failure (auto-rework paused)'
        : f.class === 'undetermined'
          ? 'Undetermined failure (auto-rework paused)'
          : 'Implementation defect'
  const parts: string[] = [label, diag.gate]
  if (f.test) parts.push(f.test)
  if (f.location) parts.push(f.location)
  if (f.elapsedMs !== undefined && f.timeoutMs !== undefined) parts.push(`${f.elapsedMs}/${f.timeoutMs}ms`)
  else if (f.elapsedMs !== undefined) parts.push(`${f.elapsedMs}ms`)
  if (f.loadAvg) {
    const load = f.loadAvg.map((n) => n.toFixed(2)).join('/')
    parts.push(`load ${load}${f.cpuCount ? ` (${f.cpuCount} CPU)` : ''}`)
  } else if (f.cpuCount) {
    parts.push(`${f.cpuCount} CPU`)
  }
  const refSha = f.predecessorSha ?? (f.class !== 'defect' ? diag.parentSha : undefined)
  if (refSha) parts.push(`predecessor ${refSha.slice(0, 7)}`)
  return parts.join(' · ')
}

export type FleetAlert = {
  id: string
  severity: 'danger' | 'warn'
  title: string
  detail: string
  actionLabel?: string
  tab?: string
  url?: string
  issue?: Ticket
}

export function fleetAlerts(data: LiveDashboard, repo: string, now = Date.now()): FleetAlert[] {
  const alerts: FleetAlert[] = []
  const issues = issueByNumber(data)
  if (data.truncated) {
    alerts.push({
      id: 'truncated',
      severity: 'warn',
      title: 'Incomplete GitHub snapshot',
      detail: 'Refresh before assigning new work so overlapping PRs are not missed.',
    })
  }
  if (data.main.state === 'failed' || data.main.state === 'cancelled') {
    alerts.push({
      id: 'main-failed',
      severity: 'danger',
      title: data.branch + (data.main.state === 'cancelled' ? ' CI was cancelled' : ' CI is failing'),
      detail: 'Direct landings are paused until ' + data.branch + ' checks pass.',
      actionLabel: 'Open checks →',
      url: 'https://github.com/' + repo + '/commit/' + data.main.sha + '/checks',
    })
  }
  const running = parallelWorkItems(data, now)
  const expired = running.filter((item) => item.needsStop)
  if (expired.length) {
    const names = [...new Set(expired.map((item) => item.worker))].slice(0, 3).join(', ')
    alerts.push({
      id: 'confirm-stop',
      severity: 'danger',
      title: expired.length + ' expired or stale lease' + (expired.length === 1 ? '' : 's') + ' need stop confirmation',
      detail: 'Confirm stopped on ' + names + ', then run bakery slot release --stopped on the coordinator.',
      actionLabel: 'Fleet →',
      tab: 'Fleet',
    })
  }
  if (data.direct) {
    const activeSlots = data.direct.slots.filter((s) => !s.revoked)
    if (activeSlots.length > 0 || data.direct.batches.length > 0) {
      for (const gate of activeGatesOf(data.direct)) {
        const gateSlots = activeSlots.filter((s) => s.roles.includes(gate))
        const label = humanGateLabel(gate)
        if (gateSlots.length === 0) {
          alerts.push({
            id: 'missing-gate-' + gate,
            severity: 'danger',
            title: 'No ' + label + ' verifier slot enrolled',
            detail: 'Batches cannot land without ' + label + '. Enroll at least 2 ' + gate + ' slots.',
            actionLabel: 'Fleet →',
            tab: 'Fleet',
          })
        } else if (gateSlots.length === 1 && gateSlots[0].roles.includes('build')) {
          alerts.push({
            id: 'single-slot-deadlock-' + gate,
            severity: 'warn',
            title: label + ' has 1 shared build/verify slot (' + gateSlots[0].slot.split('@')[0] + ')',
            detail: 'A worker cannot verify its own commit. Enroll a 2nd ' + gate + ' slot to prevent self-review deadlocks.',
            actionLabel: 'Fleet →',
            tab: 'Fleet',
          })
        }
      }
    }
    const blockedBatches = data.direct.batches.filter((b) => Boolean(b.blockReason))
    if (blockedBatches.length) {
      const first = blockedBatches[0]
      const issue = first.issues[0] ? issues.get(first.issues[0]) : undefined
      const diagSummary = formatBlockDiagnostic(first.blockDiagnostic)
      alerts.push({
        id: 'blocked-batches',
        severity: 'danger',
        title:
          blockedBatches.length +
          ' verification batch' +
          (blockedBatches.length === 1 ? '' : 'es') +
          ' failed checks',
        detail:
          first.issues.map((n) => '#' + n).join(', ') +
          (diagSummary ? ' — ' + diagSummary : first.blockReason ? ' — ' + first.blockReason : '') +
          (first.candidateIds.length > 1 && !isNonDefectBatch(first) ? ' (integrator will bisect in parallel)' : ''),
        actionLabel: issue ? 'Inspect #' + first.issues[0] + ' →' : 'Fleet →',
        ...(issue ? { issue } : { tab: 'Fleet' }),
      })
    }
    const blockedCandidates = data.direct.candidates.filter((c) => c.state === 'blocked')
    if (blockedCandidates.length) {
      const first = blockedCandidates[0]
      const issue = issues.get(first.number)
      const diagSummary = formatBlockDiagnostic(first.blockDiagnostic)
      alerts.push({
        id: 'blocked-candidates',
        severity: 'danger',
        title: blockedCandidates.length + ' blocked change' + (blockedCandidates.length === 1 ? '' : 's') + ' in merge queue',
        detail:
          '#' +
          first.number +
          (issue ? ' ' + issue.title : '') +
          (diagSummary ? ' — ' + diagSummary : first.blockReason ? ' — ' + first.blockReason : ''),
        actionLabel: issue ? 'Inspect #' + first.number + ' →' : 'Fleet →',
        ...(issue ? { issue } : { tab: 'Fleet' }),
      })
    }
  }
  return alerts
}

export type MachineGroup = {
  machine: string
  totalSlots: number
  busySlots: number
  idleSlots: number
  revokedBusy: number
  roleSummary: string
  auth: string
  needsStop: boolean
  slots: {
    slot: string
    name: string
    busy: boolean
    needsStop: boolean
    revoked: boolean
    activity: string
    issue?: Ticket
    issueTitle?: string
  }[]
}

export function groupSlotsByMachine(data: LiveDashboard, now = Date.now()): { groups: MachineGroup[]; hiddenRevoked: number } {
  const direct = data.direct
  if (!direct) return { groups: [], hiddenRevoked: 0 }
  const issues = issueByNumber(data)
  const visibleSlots: DirectSnapshot['slots'][number][] = []
  let hiddenRevoked = 0

  for (const slot of direct.slots) {
    const busy = hasActiveSlotWork(slot) || Boolean(activeCheckForAgent(direct, slot.slot))
    if (slot.revoked && !busy) {
      hiddenRevoked++
      continue
    }
    visibleSlots.push(slot)
  }

  const names = machineGroupNames(visibleSlots)
  const byMachine = new Map<string, DirectSnapshot['slots'][number][]>()
  for (const slot of visibleSlots) {
    const machine = names.get(slot.slot) ?? slot.slot.split('@')[0]
    const list = byMachine.get(machine) ?? []
    list.push(slot)
    byMachine.set(machine, list)
  }

  const groups: MachineGroup[] = []
  for (const [machine, list] of byMachine) {
    const activeRaw = list.filter((s) => !s.revoked)
    const roleCounts = new Map<string, number>()
    for (const s of activeRaw) {
      for (const r of s.roles) roleCounts.set(r, (roleCounts.get(r) ?? 0) + 1)
    }
    const roleSummary = [...roleCounts.entries()]
      .map(([role, count]) => count + ' ' + (role === 'build' ? 'Build' : humanGateLabel(role as GateName)))
      .join(' · ')
    const auths = [...new Set(activeRaw.map((s) => s.auth))]
    const baseCounts = new Map<string, number>()
    for (const s of list) {
      const b = s.slot.split('@')[0]
      baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1)
    }
    const mapped = list.map((slot) => {
      const check = activeCheckForAgent(direct, slot.slot)
      const claim = data.reservations.find(
        (r) => !r.candidate && !r.owner.startsWith('candidate/') && r.owner === slot.slot,
      )
      const busy = hasActiveSlotWork(slot) || Boolean(check) || Boolean(claim)
      const claimConflictReason = claim && 'conflictReason' in claim ? claim.conflictReason : undefined
      const claimUnverifiedConflict =
        Boolean(claim && 'conflicted' in claim && claim.conflicted) &&
        (claimConflictReason === 'board_truncated' || claimConflictReason === 'stale_mcp_session')
      const claimExpired = Boolean(
        claim &&
          (claim.expires <= now ||
            ('conflicted' in claim && claim.conflicted && !claimUnverifiedConflict)),
      )
      const rawActivity = slotActivityLabel(slot, direct)
      const needsStop = rawActivity.includes('Confirm stop') || claimExpired
      const issueNum = check?.issues[0] ?? claim?.number
      const issue = issueNum ? issues.get(issueNum) : undefined
      let activity = rawActivity
      if (!slot.revoked && check) {
        const label = humanGateLabel(check.gate as GateName)
        const nums = check.issues.length ? ' · #' + check.issues.join(', #') : ''
        activity = (check.reconcile ? 'Confirm stop · ' : 'Verifying ') + label + nums
      } else if (!slot.revoked && claim) {
        activity =
          (claimExpired ? 'Confirm stop · ' : claimUnverifiedConflict ? 'Resync board · ' : '') +
          'Building #' +
          claim.number
      }
      const [baseName, suffix = ''] = slot.slot.split('@')
      const displayName =
        (baseCounts.get(baseName) ?? 0) > 1 && suffix ? baseName + ' · ' + suffix.slice(0, 4) : baseName
      return {
        slot: slot.slot,
        name: displayName,
        busy,
        needsStop,
        revoked: slot.revoked,
        activity,
        issue,
        issueTitle: issue?.title,
      }
    })
    const activeEntries = mapped.filter((s) => !s.revoked)
    const busySlots = activeEntries.filter((s) => s.busy).length
    const revokedBusy = mapped.filter((s) => s.revoked && s.busy).length
    groups.push({
      machine,
      totalSlots: activeEntries.length,
      busySlots,
      idleSlots: Math.max(0, activeEntries.length - busySlots),
      revokedBusy,
      roleSummary: roleSummary || 'Revoked',
      auth: auths.join(' / '),
      needsStop: mapped.some((s) => s.needsStop),
      slots: mapped,
    })
  }
  return { groups, hiddenRevoked }
}

export function formatSyncAge(synced: number | undefined, now = Date.now()) {
  if (!synced) return ''
  const seconds = Math.max(0, Math.floor((now - synced) / 1000))
  if (seconds < 5) return 'Just now'
  if (seconds < 60) return seconds + 's ago'
  const minutes = Math.floor(seconds / 60)
  return minutes + 'm ago'
}

export type PredictedAssignment = {
  key: string
  kind: 'verify' | 'build'
  assignee: string
  assigneeState: 'idle_slot' | 'awaiting_slot'
  action: string
  refLabel: string
  title: string
  detail: string
  issue?: Ticket
}

// Read-only finish-first projection answering "who will pick up what next" (never reserves work).
export function predictedNextAssignments(
  data: LiveDashboard,
  now = Date.now(),
  limit = 8,
): PredictedAssignment[] {
  const issues = issueByNumber(data)
  const direct = data.direct
  const activeBuilderOwners = new Set(
    data.reservations
      .filter((r) => !r.candidate && !r.owner.startsWith('candidate/'))
      .map((r) => r.owner),
  )

  const idleSlots = direct
    ? direct.slots
        .filter(
          (s) =>
            !s.revoked &&
            !hasActiveSlotWork(s) &&
            !activeCheckForAgent(direct, s.slot) &&
            !activeBuilderOwners.has(s.slot),
        )
        .map((s) => ({ slot: s.slot, name: s.slot.split('@')[0], roles: s.roles }))
    : []

  const available = [...idleSlots]
  const takeIdle = (role: string, excludeLabels?: ReadonlySet<string>) => {
    const idx = available.findIndex(
      (s) =>
        s.roles.includes(role as DirectSnapshot['slots'][number]['roles'][number]) &&
        !excludeLabels?.has(s.name),
    )
    if (idx < 0) return null
    return available.splice(idx, 1)[0]
  }

  const out: PredictedAssignment[] = []

  // Priority 1: Waiting verification gates on active batches (closest to landing first).
  if (direct) {
    const ranked = direct.batches
      .map((batch, index) => ({ batch, index }))
      .filter(({ batch }) => batch.state === 'checking' && !batch.blockReason)
      .sort((a, b) => a.batch.missing.length - b.batch.missing.length || a.index - b.index)

    for (const { batch, index } of ranked) {
      const authorLabels = new Set((batch.authors ?? []).map((a) => a.split('@')[0]))
      for (const gate of batch.missing) {
        if (out.length >= limit) return out
        const alreadyActive = batch.checks.some((c) => c.gate === gate && c.outcome === 'active')
        if (alreadyActive) continue
        const gateLabel = humanGateLabel(gate as GateName)
        const matched = takeIdle(gate, authorLabels)
        const firstNum = batch.issues[0]
        const firstIssue = firstNum ? issues.get(firstNum) : undefined
        const title = firstIssue
          ? firstIssue.title + (batch.issues.length > 1 ? ' (+' + (batch.issues.length - 1) + ' more)' : '')
          : batch.issues.map((n) => 'Issue #' + n).join(', ')
        out.push({
          key: 'pred:verify:' + batch.id + ':' + gate,
          kind: 'verify',
          assignee: matched ? matched.name : 'Next free ' + gateLabel + ' slot',
          assigneeState: matched ? 'idle_slot' : 'awaiting_slot',
          action: gate === 'review' ? 'Review' : 'Verify ' + gateLabel,
          refLabel: batch.issues.map((n) => '#' + n).join(', '),
          title,
          detail: humanBatchStatus(batch, data.main.sha, index, direct.batches, activeGatesOf(direct)),
          issue: firstIssue,
        })
      }
    }
  }

  // Priority 2: Ready independent issues for available build slots.
  void now
  for (const item of data.ready) {
    if (out.length >= limit) break
    const matched = takeIdle('build')
    const scopeText = item.scope?.paths?.length
      ? item.scope.paths.slice(0, 2).join(', ') +
        (item.scope.paths.length > 2 ? ' (+' + (item.scope.paths.length - 2) + ')' : '')
      : 'Scoped ready issue'
    out.push({
      key: 'pred:build:' + item.number,
      kind: 'build',
      assignee: matched ? matched.name : 'Next free builder',
      assigneeState: matched ? 'idle_slot' : 'awaiting_slot',
      action: 'Build',
      refLabel: '#' + item.number,
      title: item.title,
      detail: scopeText,
      issue: item,
    })
  }

  return out
}

export function queueOverview(data: LiveDashboard, now = Date.now()) {
  const allActive = parallelWorkItems(data, now)
  const running = allActive.filter((item) => !item.needsStop)
  const buildersAndPr = allActive.filter((item) => item.kind !== 'verify' || item.needsStop)
  const building = running.filter((item) => item.kind === 'build').length
  const verifying = running.filter((item) => item.kind === 'verify' || item.kind === 'pr').length
  const needsStop = allActive.filter((item) => item.needsStop).length
  const activeSlots = data.direct ? data.direct.slots.filter((s) => !s.revoked).length : data.team?.roster.length ?? 0
  const batches = data.direct?.batches.length ?? 0
  const blockedBatches = data.direct?.batches.filter((b) => Boolean(b.blockReason)).length ?? 0
  const blockedCandidates = data.direct?.metrics.blockedCandidates ?? 0
  const queuedCandidates = data.direct?.metrics.queuedCandidates ?? 0
  const readyToLand =
    data.direct?.batches.filter((b) => b.parent === data.main.sha && !b.missing.length && !b.blockReason).length ?? 0
  const landed = data.direct?.metrics.landedCandidates ?? 0
  const readyNext = data.progress.ready
  const waiting = data.held.length
  return {
    allActive,
    running,
    buildersAndPr,
    building,
    verifying,
    needsStop,
    activeSlots,
    batches,
    blockedBatches,
    blockedCandidates,
    queuedCandidates,
    readyToLand,
    landed,
    readyNext,
    waiting,
  }
}

export type BotTone = {
  bg: string
  soft: string
  text: string
  bar: string
}

const TONE_PALETTE: readonly BotTone[] = [
  { bg: '#22c55e', soft: '#11291d', text: '#4ade80', bar: '#22c55e' }, // emerald (macmini)
  { bg: '#eab308', soft: '#2a220e', text: '#facc15', bar: '#eab308' }, // amber/gold (windows)
  { bg: '#3b82f6', soft: '#11203a', text: '#60a5fa', bar: '#3b82f6' }, // sky blue (boat/linux)
  { bg: '#a855f7', soft: '#231438', text: '#c084fc', bar: '#a855f7' }, // violet (macbook air)
  { bg: '#f43f5e', soft: '#2e121b', text: '#fb7185', bar: '#f43f5e' }, // rose
  { bg: '#14b8a6', soft: '#0f2826', text: '#2dd4bf', bar: '#14b8a6' }, // teal
]

export function slotTone(name: string): BotTone {
  const lower = name.toLowerCase()
  if (lower.includes('macmini') || lower.includes('mini') || lower.includes('lead') || lower.includes('coord'))
    return TONE_PALETTE[0]
  if (lower.includes('win')) return TONE_PALETTE[1]
  if (lower.includes('boat') || lower.includes('linux')) return TONE_PALETTE[2]
  if (lower.includes('air') || lower.includes('macbook')) return TONE_PALETTE[3]
  let hash = 0
  for (let i = 0; i < lower.length; i++) hash = (hash * 31 + lower.charCodeAt(i)) >>> 0
  return TONE_PALETTE[hash % TONE_PALETTE.length]
}

export type KanbanCard = {
  key: string
  title: string
  refLabel: string
  worker: string
  workerState?: 'active' | 'predicted' | 'done' | 'warn'
  statusText: string
  progress?: number // 0..1
  core?: boolean
  repair?: boolean
  positionLabel?: string
  gates?: ReturnType<typeof gateCells>
  issue?: Ticket
  url?: string
  tab?: string
}

export function buildLoopColumns(data: LiveDashboard, repo: string, now = Date.now()) {
  const issues = issueByNumber(data)
  const direct = data.direct
  const gateList = activeGatesOf(direct)
  const verifySlotsNeeded = (direct?.batches.length ?? 0) * gateList.length
  const predictions = predictedNextAssignments(data, now, Math.max(12, verifySlotsNeeded + data.ready.length))
  const alerts = fleetAlerts(data, repo, now)
  const activeItems = parallelWorkItems(data, now)

  // 1. Planned: queued candidates waiting to batch + ready independent issues (with predicted builder).
  const planned: KanbanCard[] = []
  const seenPlanned = new Set<number>()
  if (direct) {
    for (const cand of direct.candidates) {
      if (cand.state !== 'queued') continue
      seenPlanned.add(cand.number)
      const ticket = issues.get(cand.number)
      planned.push({
        key: 'plan-cand-' + cand.id,
        title: ticket?.title ?? 'Issue #' + cand.number,
        refLabel: '#' + cand.number,
        worker: 'Merge queue',
        workerState: 'predicted',
        statusText: 'Queued for merge batch · ' + cand.source.slice(0, 7),
        core: cand.core,
        repair: Boolean(cand.repair),
        issue: ticket,
      })
    }
  }
  for (const pred of predictions) {
    if (pred.kind !== 'build') continue
    const num = pred.issue?.number
    if (num && seenPlanned.has(num)) continue
    if (num) seenPlanned.add(num)
    planned.push({
      key: pred.key,
      title: pred.title,
      refLabel: pred.refLabel,
      worker: pred.assignee,
      workerState: 'predicted',
      statusText: pred.assigneeState === 'idle_slot' ? 'Next up · ' + pred.detail : 'Waiting for slot · ' + pred.detail,
      issue: pred.issue,
    })
  }

  // 2. Building: active non-expired issue builders (no fabricated progress percentage).
  const building: KanbanCard[] = activeItems
    .filter((item) => item.kind === 'build' && !item.needsStop)
    .map((item) => ({
      key: item.key,
      title: item.title,
      refLabel: item.refLabel,
      worker: item.worker,
      workerState: 'active',
      statusText: item.detail,
      issue: item.issue,
      url: item.url,
    }))

  // 3. Proving: active non-blocked merge queue batches + active PR check/inspection workers.
  const proving: KanbanCard[] = []
  const blockedBatches: DirectSnapshot['batches'][number][] = []
  if (direct) {
    direct.batches.forEach((batch, index) => {
      if (batch.blockReason) {
        blockedBatches.push(batch)
        return
      }
      const cells = gateCells(batch, gateList)
      const passedCount = cells.filter((c) => c.state === 'pass').length
      const activeGate = cells.find((c) => c.state === 'active')
      const nextPred = predictions.find((p) => p.kind === 'verify' && p.key.startsWith('pred:verify:' + batch.id + ':'))
      const firstNum = batch.issues[0]
      const firstIssue = firstNum ? issues.get(firstNum) : undefined
      const title = firstIssue
        ? firstIssue.title + (batch.issues.length > 1 ? ' (+' + (batch.issues.length - 1) + ' more)' : '')
        : batch.issues.map((n) => 'Issue #' + n).join(', ')
      proving.push({
        key: 'prove-' + batch.id,
        title,
        refLabel: batch.issues.map((n) => '#' + n).join(', '),
        worker: activeGate?.worker ?? nextPred?.assignee ?? 'Merge queue',
        workerState: activeGate ? 'active' : 'predicted',
        statusText: humanBatchStatus(batch, data.main.sha, index, direct.batches, gateList),
        progress: Math.max(0.12, passedCount / Math.max(1, cells.length)),
        core: batch.core,
        repair: Boolean(batch.repair),
        positionLabel: batchPositionLabel(batch, data.main.sha, index, direct.batches),
        gates: cells,
        issue: firstIssue,
      })
    })
  }
  for (const item of activeItems) {
    if (item.kind !== 'pr' || item.needsStop) continue
    proving.push({
      key: item.key,
      title: item.title,
      refLabel: item.refLabel,
      worker: item.worker,
      workerState: 'active',
      statusText: item.detail,
      issue: item.issue,
      url: item.url,
    })
  }

  // 4. Needs you: blocked batches (with per-gate breakdown), alerts, or PRs waiting on human approval.
  const needsYou: KanbanCard[] = []
  for (const batch of blockedBatches) {
    const firstNum = batch.issues[0]
    const firstIssue = firstNum ? issues.get(firstNum) : undefined
    const title = firstIssue
      ? firstIssue.title + (batch.issues.length > 1 ? ' (+' + (batch.issues.length - 1) + ' more)' : '')
      : batch.issues.map((n) => 'Issue #' + n).join(', ')
    const diagSummary = formatBlockDiagnostic(batch.blockDiagnostic)
    needsYou.push({
      key: 'need-batch-' + batch.id,
      title,
      refLabel: batch.issues.map((n) => '#' + n).join(', '),
      worker: 'Merge queue',
      workerState: 'warn',
      statusText:
        (diagSummary || batch.blockReason || 'Verification failed') +
        (batch.candidateIds.length > 1 && !isNonDefectBatch(batch) ? ' · bisecting' : ''),
      core: batch.core,
      repair: Boolean(batch.repair),
      gates: gateCells(batch, gateList),
      issue: firstIssue,
    })
  }
  for (const alert of alerts) {
    if (alert.id === 'blocked-batches' && blockedBatches.length > 0) continue
    needsYou.push({
      key: 'need-alert-' + alert.id,
      title: alert.title,
      refLabel: alert.severity === 'danger' ? 'Action' : 'Check',
      worker: 'Gatekeeper',
      workerState: 'warn',
      statusText: alert.detail,
      issue: alert.issue,
      url: alert.url,
      tab: alert.tab,
    })
  }
  for (const pull of data.pulls) {
    if (needsYou.length >= 8) break
    if (
      pull.nextAction === 'Request independent queue approval' ||
      pull.nextAction === 'Verify approval on head' ||
      pull.nextAction === 'Verify impact before approval'
    ) {
      needsYou.push({
        key: 'need-pr-' + pull.number,
        title: pull.title,
        refLabel: 'PR #' + pull.number,
        worker: pull.author || 'PR',
        workerState: 'warn',
        statusText: pull.nextAction,
        url: pull.url,
      })
    }
  }

  // 5. Merged: landed candidates on main (most recent first).
  const merged: KanbanCard[] = []
  if (direct) {
    const landedCands = direct.candidates
      .filter((c) => c.state === 'landed' || c.state === 'complete')
      .slice(-12)
      .reverse()
    for (const cand of landedCands) {
      const ticket = issues.get(cand.number)
      merged.push({
        key: 'merged-' + cand.id,
        title: ticket?.title ?? 'Issue #' + cand.number,
        refLabel: '#' + cand.number,
        worker: 'Bakery',
        workerState: 'done',
        statusText:
          'Landed ' +
          (cand.landedSha ? cand.landedSha.slice(0, 7) : cand.source.slice(0, 7)) +
          ' on ' +
          data.branch +
          ', ' +
          gateList.length +
          '-gate verified',
        issue: ticket,
      })
    }
  }
  if (!merged.length && data.main.sha) {
    merged.push({
      key: 'merged-tip-' + data.main.sha,
      title: data.branch + ' tip · ' + data.main.sha.slice(0, 7),
      refLabel: data.branch,
      worker: 'Bakery',
      workerState: data.main.state === 'passed' ? 'done' : 'warn',
      statusText:
        data.main.state === 'passed'
          ? 'CI passed on ' + data.branch
          : data.main.state === 'pending'
            ? 'CI running on ' + data.branch
            : 'CI ' + data.main.state + ' on ' + data.branch,
      url: 'https://github.com/' + repo + '/commit/' + data.main.sha + '/checks',
    })
  }

  return { planned, building, proving, needsYou, merged }
}

export type FactoryHealth = {
  tone: 'ok' | 'active' | 'warn'
  attentionCount: number
  label: string
  shortLabel: string
}

export function factoryHealth(data: LiveDashboard, repo: string, now = Date.now()): FactoryHealth {
  const overview = queueOverview(data, now)
  const cols = buildLoopColumns(data, repo, now)
  const attentionCount = cols.needsYou.length
  if (attentionCount > 0) {
    return {
      tone: 'warn',
      attentionCount,
      label: '• ' + attentionCount + ' need your attention',
      shortLabel: '• ' + attentionCount + ' need you',
    }
  }
  if (overview.batches > 0) {
    return {
      tone: 'active',
      attentionCount: 0,
      label: '• Proving ' + overview.batches + (overview.batches === 1 ? ' batch' : ' batches'),
      shortLabel: '• ' + overview.batches + ' proving',
    }
  }
  if (data.main.state === 'pending') {
    return {
      tone: 'active',
      attentionCount: 0,
      label: '• ' + data.branch + ' CI running',
      shortLabel: '• ' + data.branch + ' pending',
    }
  }
  if (data.main.state !== 'passed') {
    return {
      tone: 'warn',
      attentionCount: 0,
      label: '• ' + data.branch + ' CI ' + data.main.state,
      shortLabel: '• ' + data.branch + ' ' + data.main.state,
    }
  }
  return {
    tone: 'ok',
    attentionCount: 0,
    label: '✓ Everything verified & clear',
    shortLabel: '✓ All clear',
  }
}
