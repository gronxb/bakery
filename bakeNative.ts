// BakeNative deliberately fails the required check on individual PRs. Never
// infer this from the check name alone or erase a separate train failure.
export const bakeNative = 'gronxb/bake-native'
export const checkFields = 'checkSuite{app{slug}} annotations(first:8){nodes{message}}'
type Context = {
  name?: string
  conclusion?: string
  context?: string
  state?: string
  description?: string
  checkSuite?: { app?: { slug: string } }
  annotations?: { nodes: { message: string }[] }
}

export function trainSignal(contexts: Context[], complete: boolean, source: string | null) {
  const ok = (c: Context) => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(c.conclusion ?? c.state)
  const gate = contexts.filter(c => c.name === 'CI gate')
  const deferred = complete && !source?.startsWith('train/') && gate.length === 1 &&
    gate[0].conclusion === 'FAILURE' && gate[0].checkSuite?.app?.slug === 'github-actions' &&
    gate[0].annotations?.nodes.some(a =>
      /^CI gate: (fast checks only, the train runs the rest\. The fast checks passed\. Did not run: catalog-bundles, android, web-and-docs, unit-tests|every Linux job passed, only a train merges)\.$/.test(a.message))
  const failedTrain = contexts.find(c => c.context === 'merge-keeper/train' && !ok(c))
  const rest = contexts.filter(c => !(deferred && c === gate[0]) && c !== failedTrain)
  const pending = rest.some(c => !c.conclusion && (!c.context || c.state === 'PENDING'))
  const errors = rest.filter(c => !ok(c) && (c.conclusion || (c.context && c.state !== 'PENDING')))
  const fast = !complete ? 'unknown' : errors.length ? 'failed' : pending ? 'running' :
    deferred && rest.some(c => c.conclusion === 'SUCCESS') ? 'passed' : 'unknown'
  return { fast, deferred: !!deferred, previousFailure: failedTrain?.description || (failedTrain ? 'Check train history' : null) }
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
  const android = files.some(f => /(^|\/)android\/|\.(kt|kts|java)$/i.test(f))
  const apple = files.some(f => /(^|\/)(uikit|ios|macos)\/|\.(swift|m|mm)$/i.test(f))
  const shared = files.some(f => /(^|\/)(rust|jsi|hermes)\/|\.(rs|c|cc|cpp|cxx|h|hpp)$/i.test(f))
  return shared || (android && apple) ? 'shared' : android ? 'android' : apple ? 'apple' : 'none'
}
