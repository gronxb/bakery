import type { Ticket } from './src/issues.ts'

export function issueTrack(item: Pick<Ticket,'assign' | 'workflow' | 'scope'>, reason?: string) {
  if (reason === 'triage' || reason === 'declare_scope' || reason === 'split_into_children') return 'Triage'
  if (reason?.startsWith('PR #') || ['running','train','review'].includes(item.workflow)) return 'Finish existing work'
  if (reason && reason !== 'verify') return 'On hold'
  if (item.workflow === 'verify' || item.assign === 'verification' || item.scope?.devices.length)
    return 'Verification'
  return 'Parallel candidates'
}

export function profile(files: string[], lines: number) {
  const size = files.length <= 3 && lines <= 100 ? 'S' : files.length <= 10 && lines <= 400 ? 'M'
    : files.length <= 25 && lines <= 1000 ? 'L' : 'XL'
  const sensitive = files.find(path =>
    /(^|[./_-])(native|abi|auth|oauth|access|permissions?|security|secrets?|storage|database|migrations?|deploy|release|render\w*|input|events?|performance|bench\w*|snapshots?|workflows|ios|android|uikit|hermes|jsi|rust|public-api)([./_-]|$)|\.(swift|m|mm|rs|kt|cpp|sql|snap)$|(^|\/)(package\.json|[^/]*lock\.[^/]+)$/i.test(path))
  const docs = files.length > 0 && files.every(path => /\.(md|txt)$/i.test(path))
  const risk = sensitive ? 'Sensitive' : docs ? 'Low risk' : 'Review scope'
  return {size, lines, files:files.length, risk, evidence:sensitive ?? null, slices:verificationSlices(files)}
}

export function verificationSlices(files: string[]) {
  const slices = ['acceptance', 'regression']
  if (files.some(f => /(^|\/)(uikit|ios|macos)\/|\.(swift|mm|m)$/i.test(f))) slices.push('apple')
  if (files.some(f => /(^|\/)android\/|\.(kt|kts)$/i.test(f))) slices.push('android')
  if (files.some(f => /(^|\/)(rust|hermes|jsi|desktop)\/|\.(rs|cpp|h)$/i.test(f)))
    slices.push('cross-platform')
  return slices
}
