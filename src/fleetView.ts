import type { DirectSnapshot } from '../coordinator.ts'

export const gateOrder = ['review', 'linux', 'macos', 'windows'] as const
export type GateState = 'pass' | 'active' | 'blocked' | 'reconcile' | 'waiting'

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

export function gateCells(batch: DirectSnapshot['batches'][number]) {
  return gateOrder.map((gate) => {
    const records = batch.checks.filter((c) => c.gate === gate)
    const blocked = records.find((c) => c.outcome === 'blocked')
    const passed = !batch.missing.includes(gate)
    const active = records.find((c) => c.outcome === 'active')
    const state: GateState = blocked
      ? 'blocked'
      : passed
        ? 'pass'
        : active
          ? active.reconcile
            ? 'reconcile'
            : 'active'
          : 'waiting'
    const worker = (active ?? blocked ?? records.find((c) => c.outcome === 'pass'))?.agent?.split('@')[0]
    return { gate, state, worker }
  })
}

export function chainedBatchIds(batches: readonly DirectSnapshot['batches'][number][], mainSha: string) {
  const valid = new Set<string>()
  const heads = new Set<string>([mainSha])
  let grew = true
  while (grew) {
    grew = false
    for (const b of batches) {
      if (valid.has(b.id) || !heads.has(b.parent)) continue
      valid.add(b.id)
      heads.add(b.head)
      grew = true
    }
  }
  return valid
}

export function batchPositionLabel(
  batch: DirectSnapshot['batches'][number],
  mainSha: string,
  index: number,
  allBatches: readonly DirectSnapshot['batches'][number][] = [batch],
) {
  if (batch.state === 'publishing') return 'Landing'
  const chained = chainedBatchIds(allBatches, mainSha)
  if (!chained.has(batch.id)) return 'Stale · restage'
  if (batch.blockReason)
    return batch.parent === mainSha
      ? batch.candidateIds.length > 1
        ? 'Bisecting'
        : 'Blocked'
      : 'Blocked · awaiting front'
  if (batch.parent === mainSha && !batch.missing.length)
    return batch.bisectOf ? 'Bisect · Ready to land' : 'Ready to land'
  if (batch.bisectOf) return 'Bisect'
  if (batch.parent === mainSha) return 'Front'
  return 'Spec #' + (index + 1)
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
