// BakeNative deliberately fails the required check on individual PRs. Never
// infer this from the check name alone or erase a separate train failure.
export const bakeNative = 'gronxb/bake-native'
export const REQUIRED_MAIN_WORKFLOWS = [
  '.github/workflows/parity.yml',
  '.github/workflows/macos.yml',
] as const
export const REQUIRED_PR_CHECKS = [
  'Scaffold smoke',
  'Fail-closed, Conformance Manifest & Oracles',
  'CI gate',
  'Support list is up to date',
] as const
export const checkFields =
  'databaseId checkSuite{app{slug} workflowRun{databaseId workflow{name}}} annotations(first:8){nodes{message}}'

const fastGateRe =
  /^CI gate: fast checks only, the train runs the rest\. The fast checks passed\. Did not run: catalog-bundles, android, web-and-docs, unit-tests\.$/
const fullGateRe = /^CI gate: every Linux job passed, only a train merges\.$/

type Context = {
  databaseId?: number
  name?: string
  conclusion?: string
  context?: string
  state?: string
  description?: string
  checkSuite?: {
    app?: { slug?: string }
    workflowRun?: { databaseId?: number; workflow?: { name?: string } }
  }
  annotations?: { nodes: { message: string }[] }
}

export type PolicyGateRun = {
  kind: 'fast' | 'full'
  checkRunId: number | null
  workflowRunId: number | null
  workflow: string | null
}

export function policyGateMessageKind(messages: readonly string[]): 'fast' | 'full' | null {
  if (!messages.length) return null
  const hasFull = messages.some((m) => fullGateRe.test(m))
  const hasFast = messages.some((m) => fastGateRe.test(m))
  if (!hasFull && !hasFast) return null
  return hasFull ? 'full' : 'fast'
}

function policyGateKind(c: Context): 'fast' | 'full' | null {
  if (c.name !== 'CI gate' || c.conclusion !== 'FAILURE' || c.checkSuite?.app?.slug !== 'github-actions')
    return null
  return policyGateMessageKind(c.annotations?.nodes?.map((a) => a.message) ?? [])
}

export function trainSignal(contexts: Context[], complete: boolean, source: string | null) {
  const ok = (c: Context) => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(c.conclusion ?? c.state)
  const gateContexts = contexts.filter((c) => c.name === 'CI gate')
  const verifiedGates = gateContexts
    .map((ctx) => ({ ctx, kind: policyGateKind(ctx) }))
    .filter((g): g is { ctx: Context; kind: 'fast' | 'full' } => g.kind !== null)
  // Every CI gate check run on this head must be a verified GitHub Actions policy gate.
  // Any unannotated, pending, cancelled, or foreign CI gate fails closed.
  const deferred =
    complete &&
    !source?.startsWith('train/') &&
    gateContexts.length >= 1 &&
    verifiedGates.length === gateContexts.length
  const verifiedSet = new Set(deferred ? verifiedGates.map((g) => g.ctx) : [])
  const failedTrain = contexts.find((c) => c.context === 'merge-keeper/train' && !ok(c))
  const rest = contexts.filter((c) => !verifiedSet.has(c) && c !== failedTrain)
  const pending = rest.some((c) => !c.conclusion && (!c.context || c.state === 'PENDING'))
  const errors = rest.filter((c) => !ok(c) && (c.conclusion || (c.context && c.state !== 'PENDING')))
  const fast = !complete
    ? 'unknown'
    : errors.length
      ? 'failed'
      : pending
        ? 'running'
        : deferred && rest.some((c) => c.conclusion === 'SUCCESS')
          ? 'passed'
          : 'unknown'
  const scope: 'full' | 'fast' | 'unknown' =
    fast === 'passed'
      ? verifiedGates.some((g) => g.kind === 'full')
        ? 'full'
        : 'fast'
      : 'unknown'
  const policyGateRuns: PolicyGateRun[] = deferred
    ? verifiedGates.map((g) => ({
        kind: g.kind,
        checkRunId: typeof g.ctx.databaseId === 'number' ? g.ctx.databaseId : null,
        workflowRunId:
          typeof g.ctx.checkSuite?.workflowRun?.databaseId === 'number'
            ? g.ctx.checkSuite.workflowRun.databaseId
            : null,
        workflow: g.ctx.checkSuite?.workflowRun?.workflow?.name ?? null,
      }))
    : []
  return {
    fast,
    deferred: !!deferred,
    scope,
    policyGateCount: deferred ? verifiedGates.length : 0,
    policyGateRuns,
    previousFailure: failedTrain?.description || (failedTrain ? 'Check train history' : null),
  }
}

export type Signal = ReturnType<typeof trainSignal>
export function trainAction(signal: Signal, labels: string[], mergeable: string, review: string) {
  if (labels.includes('queue: waiting')) return 'Parked'
  if (mergeable === 'CONFLICTING') return 'Resolve conflicts'
  if (review === 'CHANGES_REQUESTED') return 'Address feedback'
  if (signal.fast === 'failed') return 'Inspect checks'
  if (signal.fast === 'running') return 'Track checks'
  if (signal.previousFailure) return 'Verify full CI after train failure'
  if (signal.fast !== 'passed') return 'Check CI evidence'
  if (mergeable !== 'MERGEABLE') return 'Check conflicts'
  return labels.includes('queue: approved') ? 'Verify approval on head' : 'Request independent queue approval'
}

export function deviceCode(files: string[]) {
  const android = files.some((f) => /(^|\/)android\/|\.(kt|kts|java)$/i.test(f))
  const apple = files.some((f) => /(^|\/)(uikit|ios|macos)\/|\.(swift|m|mm)$/i.test(f))
  const shared = files.some((f) => /(^|\/)(rust|jsi|hermes)\/|\.(rs|c|cc|cpp|cxx|h|hpp)$/i.test(f))
  return shared || (android && apple) ? 'shared' : android ? 'android' : apple ? 'apple' : 'none'
}
