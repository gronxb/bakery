import { isDirectFleet, type Dashboard } from './coordinator.ts'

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
      claimRequired: true
    }
  | { kind: 'inspect_main'; readOnly: true; branch: string; checks: Live['main']['problems'] }
  | {
      kind: 'inspect_pull'
      claimRequired: boolean
      readOnly: true
      number: number
      url: string
      head: string
      target: string
      overlaps: number[]
      waitingHours: number | null
      dependsOn: number[]
      issues: number[]
      nextAction: string
      slices: { key: string; check: string }[]
      profile?: Live['pulls'][number]['profile']
      train?: Live['pulls'][number]['train']
      failedChecks: string[]
    }
  | (Issue & { kind: 'triage'; readOnly: true; track?: string })
  | (Issue & {
      kind: 'candidate'
      branch: string
      capability: string | null
      track?: string
      scope: Ticket['scope']
      claimRequired: true
    })
)

export function frame(board: Dashboard, limit: number, reservationOnly = false) {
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
  if (board.stale === true) return { ...common, stale: true, truncated: false, reason: board.error, briefs }
  const { main, branch, pulls, ready, held } = board
  const mainBlocksSwarm = isDirectFleet(board.direct)
    ? main.state !== 'passed' && main.state !== 'pending'
    : main.state !== 'passed'
  if (mainBlocksSwarm)
    briefs.push({
      kind: 'inspect_main',
      readOnly: true,
      base: main.sha,
      branch,
      checks: main.problems,
      done: 'Identify the blocking check, owner and next action. No reruns.',
    })
  limit = Math.min(limit, board.team?.maxActive ?? limit)
  const available = Math.max(0, limit - board.progress.active)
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
          done: 'Reserve via bakery_take as an independent verifier. Use only the returned assignment. Report evidence with bakery_report_check.',
        })
      }
    }
  const inspections: Brief[] = []
  for (const p of pulls.filter(
    (p) =>
      !('handoff' in p && p.handoff) &&
      !p.inspection &&
      p.nextAction !== 'Parked' &&
      (!p.draft || p.blocker || p.review === 'CHANGES_REQUESTED' || ['FAILURE', 'ERROR'].includes(p.ci)),
  ))
    inspections.push({
      kind: 'inspect_pull',
      claimRequired: board.authority === 'local-coordinator-only',
      readOnly: true,
      number: p.number,
      url: p.url,
      head: p.head,
      base: p.base,
      target: p.target,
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
      done: 'Call bakery_gate for this PR. Check the target branch and confirm both SHAs and report blockers. No approval or merge.',
    })
  const work: Brief[] = []
  if (board.authority === 'local-coordinator-only') {
    for (const r of ready)
      work.push({
        kind: 'candidate',
        number: r.number,
        url: r.url,
        revision: r.revision,
        capability: r.assign,
        track: r.track,
        scope: r.scope,
        base: main.sha,
        branch,
        claimRequired: true,
        done: reservationOnly ? 'Reserve only. Do not start implementation.' : 'Claim before any work. Verify the issue acceptance criteria and report evidence for the exact commit.',
      })
  }
  if (board.authority !== 'local-coordinator-only' || !ready.length) {
    for (const r of [
      ...ready,
      ...held.filter((h) => h.reason === 'triage' || h.reason === 'declare_scope'),
    ]) {
      work.push({
        kind: 'triage',
        track: r.track,
        readOnly: true,
        number: r.number,
        url: r.url,
        revision: r.revision,
        base: main.sha,
        done: 'Inspect the GitHub issue and propose independent scope, dependencies and acceptance evidence. Do not edit.',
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
    approvals:board.approvals,
    awaitingMain: board.team?.awaitingMain ?? [],
    handoffs: pulls.flatMap((p) =>
      'handoff' in p && p.handoff ? [{ ...p.handoff, gate: p.nextAction }] : [],
    ),
    capacity: { total: limit, active: board.progress.active, available },
    truncated: board.truncated || briefs.length > available,
    briefs: briefs.slice(0, available),
    held: held.map(({ number, reason, owner }) => ({ number, reason, owner })),
  }
}
