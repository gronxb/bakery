export const stages = ['ready', 'running', 'blocked', 'review', 'train', 'verify', 'verified'] as const
export type Stage = (typeof stages)[number] | 'unplanned' | 'conflict'

export function workflow(labels: string[]): Stage {
  const names = labels.map((name) => name.toLowerCase())
  const found = stages.filter((s) => names.includes('bakery:' + s))
  return found.length > 1 ? 'conflict' : (found[0] ?? 'unplanned')
}

export type RepairContract = {
  failingSha: string
  repro: string
  verify: string
}

export type Scope = { paths: string[]; devices: string[]; dependsOn: number[]; repair?: RepairContract }

const sha40 = /^[0-9a-f]{40}$/
const unsafeControlChars = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

function parseRepairContract(raw: unknown): RepairContract | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const keys = Object.keys(raw as Record<string, unknown>)
  if (keys.some((k) => !['failingSha', 'repro', 'verify'].includes(k))) return undefined
  const { failingSha, repro, verify } = raw as Record<string, unknown>
  if (typeof failingSha !== 'string' || !sha40.test(failingSha)) return undefined
  if (typeof repro !== 'string' || typeof verify !== 'string') return undefined
  const cleanRepro = repro.trim()
  const cleanVerify = verify.trim()
  if (
    !cleanRepro ||
    cleanRepro.length > 500 ||
    unsafeControlChars.test(cleanRepro) ||
    !cleanVerify ||
    cleanVerify.length > 500 ||
    unsafeControlChars.test(cleanVerify)
  )
    return undefined
  return { failingSha, repro: cleanRepro, verify: cleanVerify }
}

export function scope(body = ''): Scope | undefined {
  const matches = [...(body || '').matchAll(/^```bakery[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)]
  if (matches.length !== 1) return
  try {
    const parsed = JSON.parse(matches[0][1])
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const { paths, devices = [], dependsOn = [], repair } = parsed as Record<string, unknown>
    if (!Array.isArray(paths) || !paths.length || !Array.isArray(devices) || !Array.isArray(dependsOn)) return
    if (![...paths, ...devices].every((v) => typeof v === 'string' && v.trim() === v && v.length > 0)) return
    if (paths.some((p) => /[\\*?\[\]]/.test(p) || p.split('/').some((s) => !s || s === '.' || s === '..')))
      return
    if (!dependsOn.every((n) => Number.isSafeInteger(n) && n > 0)) return
    if (repair !== undefined) {
      const cleanRepair = parseRepairContract(repair)
      if (!cleanRepair) return
      return { paths, devices, dependsOn, repair: cleanRepair }
    }
    return { paths, devices, dependsOn }
  } catch {
    return
  }
}
