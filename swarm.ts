import type { Dashboard } from './coordinator.ts'

import type { Ticket } from './src/issues.ts'

type Live = Extract<Dashboard, { stale: false }>
type Issue = Pick<Ticket, 'number' | 'url' | 'revision'>
type Brief = { base: string; done: string } & (
  | { kind: 'inspect_main'; readOnly: true; branch: string; checks: Live['main']['problems'] }
  | { kind: 'inspect_pull'; readOnly: true; number: number; url: string; head: string }
  | (Issue & { kind: 'triage'; readOnly: true })
  | (Issue & {
      kind: 'candidate'
      branch: string
      capability: string | null
      scope: Ticket['scope']
      claimRequired: true
    })
)

export function frame(board: Dashboard, limit: number) {
  const common = {
    repo: board.repo,
    next: board.next,
    authority: board.authority,
    dispatched: false,
    canMerge: false,
  }
  const briefs: Brief[] = []
  if (board.stale === true) return { ...common, stale: true, truncated: false, reason: board.error, briefs }
  const { main, branch, pulls, ready, held } = board
  if (main.state !== 'passed')
    briefs.push({
      kind: 'inspect_main',
      readOnly: true,
      base: main.sha,
      branch,
      checks: main.problems,
      done: 'Identify the blocking check, owner and next action. No reruns.',
    })
  if (board.authority === 'local-coordinator-only') {
    for (const r of ready)
      briefs.push({
        kind: 'candidate',
        number: r.number,
        url: r.url,
        revision: r.revision,
        capability: r.assign,
        scope: r.scope,
        base: main.sha,
        branch,
        claimRequired: true,
        done: 'Claim before any work. Verify the issue acceptance criteria and report evidence for the exact commit.',
      })
  }
  for (const p of pulls.filter((p) => !p.draft))
    briefs.push({
      kind: 'inspect_pull',
      readOnly: true,
      number: p.number,
      url: p.url,
      head: p.head,
      base: main.sha,
      done: 'Call bakery_gate for this PR. Confirm both SHAs and report blockers. No approval or merge.',
    })
  if (board.authority !== 'local-coordinator-only' || !ready.length) {
    for (const r of [
      ...ready,
      ...held.filter((h) => h.reason === 'triage' || h.reason === 'declare_scope'),
    ]) {
      briefs.push({
        kind: 'triage',
        readOnly: true,
        number: r.number,
        url: r.url,
        revision: r.revision,
        base: main.sha,
        done: 'Inspect the GitHub issue and propose independent scope, dependencies and acceptance evidence. Do not edit.',
      })
    }
  }
  return {
    ...common,
    stale: false,
    branch,
    main,
    truncated: board.truncated || briefs.length > limit,
    briefs: briefs.slice(0, limit),
    held: held.map(({ number, reason, owner }) => ({ number, reason, owner })),
  }
}
