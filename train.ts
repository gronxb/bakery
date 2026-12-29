import type { PullSummary } from './delivery.ts'
import { deviceCode } from './bakeNative.ts'

export type Approval = {
  number: number
  head: string
  at: number
  actor: string
  authorized: boolean
  action: 'approve' | 'withdraw'
}

// Only a trusted event reader may supply decisions. The MCP preview accepts
// numbers for a hypothetical run, never approval events or caller identities.
export function approval(p: PullSummary, events: Approval[]) {
  const history = events.filter(e => e.number === p.number).sort((a,b) => b.at - a.at)
  const last = history[0]
  if (!last || last.action !== 'approve' || !Number.isSafeInteger(last.at) || last.at <= 0 ||
    last.at === history[1]?.at || !last.actor || !p.author || !last.authorized ||
    last.actor.toLowerCase() === p.author.toLowerCase() || last.head !== p.head ||
    !p.labels.includes('queue: approved')) return null
  return last
}

type Base = { branch: string; sha: string; state: string }
export function planTrains(pulls: PullSummary[], base: Base, events: Approval[], hypothetical: readonly number[] = []) {
  const out: {number: number; reason: string}[] = []
  const pending = pulls.map(p => {
    const parents = p.target === base.branch ? [] : pulls.filter(q => q.source === p.target)
    const decision = approval(p, events)
    const time = decision?.at ?? (hypothetical.includes(p.number) ? Number.MAX_SAFE_INTEGER : 0)
    const reason = p.labels.includes('queue: waiting') ? 'parked'
      : p.train?.previousFailure ? 'verify_full_ci_after_train_failure'
      : !time ? 'independent_approval_required'
      : p.review === 'CHANGES_REQUESTED' ? 'changes_requested'
      : p.mergeable !== 'MERGEABLE' ? 'check_conflicts'
      : p.train?.fast !== 'passed' ? 'checks_' + (p.train?.fast ?? 'unknown')
      : !p.files?.length || !p.head || !p.base ? 'missing_evidence'
      : p.target === base.branch ? (p.base !== base.sha ? 'base_changed' : '')
      : parents.length !== 1 || parents[0].head !== p.base ? 'verify_parent' : ''
    const repair = p.labels.includes('queue: repair')
    const blocked = reason || (base.state === 'passed' ? (repair ? 'reconcile_repair' : '') :
      base.state === 'failed' && repair ? '' : 'main_not_green')
    if (blocked) out.push({ number: p.number, reason: blocked })
    return { p, time, parent: parents[0]?.number, blocked, device: deviceCode(p.files ?? []),
      alone: repair || p.labels.includes('queue: alone') }
  }).filter(x => !x.blocked)
  const parents = new Set(pending.map(x => x.parent))
  pending.sort((a,b) => Number(parents.has(b.p.number)) - Number(parents.has(a.p.number)) ||
    a.time - b.time || a.p.number - b.p.number)
  const trains: {number: number; head: string; device: string}[][] = []
  const selected = new Set<number>()
  const deferred: {number: number; train: number; reason: string}[] = []
  while (pending.length) {
    const riders: typeof pending = []
    const files = new Set<string>()
    for (const item of pending) {
      const {p, parent, device, alone} = item
      const reason = parent && !selected.has(parent) ? 'parent_first'
        : riders.length >= 8 ? 'capacity'
        : riders.length && (alone || riders[0].alone) ? 'alone'
        : p.files.some(f => files.has(f)) ? 'same_file'
        : device !== 'none' && riders.some(r => r.device !== 'none' &&
          (r.device === 'shared' || device === 'shared')) ? 'shared_device'
        : device !== 'none' && riders.filter(r => r.device === device).length >= 3 ? 'device_capacity' : ''
      if (reason) {
        deferred.push({number:p.number, train:trains.length + 1, reason})
        continue
      }
      riders.push(item)
      selected.add(p.number)
      for (const file of p.files) files.add(file)
    }
    if (!riders.length) {
      for (const {p} of pending) out.push({number:p.number, reason:'parent_not_scheduled'})
      break
    }
    trains.push(riders.map(({p,device}) => ({number:p.number, head:p.head, device})))
    for (const rider of riders) pending.splice(pending.indexOf(rider), 1)
  }
  return { base, trains, out, deferred, hypothetical, canMerge: false, canApprove: false }
}
