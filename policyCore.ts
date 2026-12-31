// Pure, Hermes-safe repository policy helpers (zero Node.js built-ins, zero zod, zero process globals)
// so desktop/mobile UI bundles importing `swarm.ts` and `triage.ts` never pull server-side modules.

export type RepairMode = 'pull_request' | 'direct'
export type RepairAfterShaLineage = 'descendant' | 'same' | 'ancestor' | 'diverged' | 'unknown'

export type SwarmToolCacheRule = {
  name: string
  manifestPath: string
  cacheKeyScope: 'head_manifest' | 'lockfile' | 'toolchain'
  hint: string
}

export type SwarmPolicySnapshot = {
  branch?: string
  repairMode?: RepairMode
  directRepairAfterSha?: string
  trainBranchPattern?: string
  deferredCheckPolicy?: { trainBranchPrefix?: string }
  toolCacheRules?: SwarmToolCacheRule[]
}

export function isSafePolicyRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 512) return false
  // Reject backreferences and obvious nested-quantifier ReDoS patterns before compiling.
  if (/\\(?:[1-9]|k<)/.test(pattern)) return false
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) return false
  if (/\((?:[^()\\]|\\.)*\{\d+,\d*\}(?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) return false
  try {
    new RegExp(pattern)
    return true
  } catch {
    return false
  }
}

export function effectiveRepairMode(
  policy: Pick<SwarmPolicySnapshot, 'repairMode' | 'directRepairAfterSha'>,
  directLanding: boolean,
  options?: {
    failingSha?: string
    hasOpenRepairPull?: boolean
    directRepairAfterShaLineage?: RepairAfterShaLineage
  },
): RepairMode {
  // Always preserve an already-open repair PR's independent review/audit/approval flow without duplicating via direct repair.
  if (options?.hasOpenRepairPull) return 'pull_request'
  const baseMode: RepairMode = policy.repairMode ?? (directLanding ? 'direct' : 'pull_request')
  // Future-only transition guard (fail-closed): whenever the resolved base mode is 'direct' and
  // `directRepairAfterSha` is configured, stay on PR repair unless `failingSha` is verified to be a
  // strict descendant of `directRepairAfterSha` (`directRepairAfterShaLineage === 'descendant'` AND
  // `failingSha !== directRepairAfterSha`). Same SHA, rollback to an older ancestor ('ancestor'),
  // rewritten/unrelated history ('diverged'), or missing/unverifiable lineage ('unknown' / omitted)
  // all stay fail-closed on 'pull_request'.
  if (
    baseMode === 'direct' &&
    policy.directRepairAfterSha &&
    (!options?.failingSha ||
      options.failingSha.toLowerCase() === policy.directRepairAfterSha.toLowerCase() ||
      options.directRepairAfterShaLineage !== 'descendant')
  ) {
    return 'pull_request'
  }
  return baseMode
}

export function isProtectedPullBranch(
  headRef: string | null | undefined,
  defaultBranch: string,
  policy?: Pick<SwarmPolicySnapshot, 'branch' | 'deferredCheckPolicy' | 'trainBranchPattern'> | null,
): boolean {
  const ref = headRef?.trim() ?? ''
  if (!ref) return true
  if (ref === defaultBranch) return true
  if (policy?.branch && ref === policy.branch) return true
  const trainPrefix = policy?.deferredCheckPolicy?.trainBranchPrefix ?? 'train/'
  if (ref.startsWith(trainPrefix)) return true
  if (ref.startsWith('bakery/check/')) return true
  if (policy?.trainBranchPattern) {
    if (!isSafePolicyRegex(policy.trainBranchPattern)) return true
    try {
      if (new RegExp(policy.trainBranchPattern).test(ref)) return true
    } catch {
      return true
    }
  }
  return false
}
