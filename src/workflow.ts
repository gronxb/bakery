export const stages = ['ready', 'running', 'blocked', 'review', 'train', 'verify', 'verified'] as const
export type Stage = (typeof stages)[number] | 'unplanned' | 'conflict'

export function workflow(labels: string[]): Stage {
  const names = labels.map((name) => name.toLowerCase())
  const found = stages.filter((s) => names.includes('bakery:' + s))
  return found.length > 1 ? 'conflict' : (found[0] ?? 'unplanned')
}

export type Scope = { paths: string[]; devices: string[]; dependsOn: number[] }

export function scope(body = ''): Scope | undefined {
  const matches = [...(body || '').matchAll(/^```bakery[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)]
  if (matches.length !== 1) return
  try {
    const { paths, devices = [], dependsOn = [] } = JSON.parse(matches[0][1])
    if (!Array.isArray(paths) || !paths.length || !Array.isArray(devices) || !Array.isArray(dependsOn)) return
    if (![...paths, ...devices].every((v) => typeof v === 'string' && v.trim() === v && v.length > 0)) return
    if (paths.some((p) => /[\\*?\[\]]/.test(p) || p.split('/').some((s) => !s || s === '.' || s === '..')))
      return
    if (!dependsOn.every((n) => Number.isSafeInteger(n) && n > 0)) return
    return { paths, devices, dependsOn }
  } catch {
    return
  }
}
