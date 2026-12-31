import { isSafePolicyRegex } from './policyCore.ts'
import type { ConsumerVerificationRule, ScopeCompanionRule, ToolCacheRule } from './repoPolicy.ts'
import type { Ticket } from './src/issues.ts'

export function isDirectFleet(
  direct?: {
    continuousLanding?: boolean
    slots: readonly unknown[]
    batches: readonly unknown[]
    candidates: readonly unknown[]
    staleChecks: readonly unknown[]
  } | null,
) {
  return Boolean(
    direct &&
      (direct.continuousLanding ||
        direct.slots.length ||
        direct.batches.length ||
        direct.candidates.length ||
        direct.staleChecks.length),
  )
}

export type PullToolPreflight = {
  targetHead: string
  cacheKeyDimension: string
  divergedFromTarget: boolean
  verifyBeforeRun: true
  recomputeShardsFromHead: true
  rebuildPolicy: 'isolated_worktree_only'
  noGlobalEnvMutation: true
  noCheckWeakening: true
  requiredChecks?: {
    name: string
    manifestPath: string
    cacheKeyScope: 'head_manifest' | 'lockfile' | 'toolchain'
    hint: string
  }[]
  guidance: string
}

export type ConsumerVerificationRequirement = {
  rule: string
  matchedPaths: string[]
  requiredConsumers: string[]
  requiredTests?: string[]
  gates?: string[]
  hint: string
}

export type ScopeCompanionOverlap = {
  pull: number
  draft: boolean
  conflicting: boolean
  mergeable: string
  owner: string | null
  files: string[]
}

export type ScopeCompanionWarning = {
  rule: string
  matchedPaths: string[]
  requiredPattern: string
  requiredGlob?: string
  suggestedPath?: string
  suggestedPathConflictFree?: boolean
  hint: string
  autoExpanded: false
  potentialPullOverlaps: ScopeCompanionOverlap[]
}

function normalizeRelativePath(raw: string): string {
  return raw.normalize().replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '')
}

const safeCaptureSegmentRe = /^[a-z0-9._-]+$/i
const globLiteralCharRe = /[a-z0-9._-]/i

// Linear-time single-segment glob matcher (* and ?) with zero regex backtracking.
function matchGlobSegment(pattern: string, text: string): boolean {
  let pi = 0
  let ti = 0
  let starPi = -1
  let starTi = 0
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      pi++
      ti++
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starPi = pi++
      starTi = ti
    } else if (starPi !== -1) {
      pi = starPi + 1
      ti = ++starTi
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++
  return pi === pattern.length
}

// Bounded polynomial-time path glob matcher supporting ** (zero or more path segments), *, and ?.
export function matchCompanionGlob(pattern: string, candidate: string): boolean {
  const normPat = normalizeRelativePath(pattern).toLowerCase()
  const normTxt = normalizeRelativePath(candidate).toLowerCase()
  if (!normPat || !normTxt) return false
  const pSegs = normPat.split('/')
  const tSegs = normTxt.split('/')
  const P = pSegs.length
  const T = tSegs.length
  let dp = new Array<boolean>(T + 1).fill(false)
  dp[0] = true
  for (let i = 1; i <= P; i++) {
    const seg = pSegs[i - 1]
    const next = new Array<boolean>(T + 1).fill(false)
    if (seg === '**') {
      let seen = false
      for (let j = 0; j <= T; j++) {
        if (dp[j]) seen = true
        next[j] = seen
      }
    } else {
      const collapsed = seg.replace(/\*+/g, '*')
      for (let j = 1; j <= T; j++) {
        if (dp[j - 1] && matchGlobSegment(collapsed, tSegs[j - 1])) next[j] = true
      }
    }
    dp = next
  }
  return dp[T]
}

function expandCompanionGlob(template: string, match: RegExpExecArray): string | null {
  let valid = true
  const expanded = template.replace(/\$(\d*)/g, (_, idxStr) => {
    if (!idxStr || !/^[1-9]$/.test(idxStr)) {
      valid = false
      return ''
    }
    const seg = match[Number(idxStr)]
    if (!seg || !safeCaptureSegmentRe.test(seg) || seg === '.' || seg === '..') {
      valid = false
      return ''
    }
    return seg
  })
  if (!valid || expanded.includes('..') || expanded.startsWith('/') || !globLiteralCharRe.test(expanded)) return null
  return normalizeRelativePath(expanded)
}

function scopeEntrySatisfiesGlob(normScopePath: string, expandedGlob: string): boolean {
  const entry = normScopePath.toLowerCase()
  const target = expandedGlob.toLowerCase()
  if (!entry || !globLiteralCharRe.test(entry)) return false
  if (entry === target) return true
  const hasWildcard = /[*?]/.test(entry)
  if (!hasWildcard) {
    return matchCompanionGlob(target, entry) || target.startsWith(entry + '/')
  }
  // If a caller supplies a wildcard entry directly, require matching two distinct probes of different
  // characters, lengths, and depths so narrower/unrelated globs cannot falsely satisfy the target.
  const probe1 = target.replace(/\*\*/g, 'a/b').replace(/\*/g, 'x').replace(/\?/g, 'x')
  const probe2 = target.replace(/\*\*/g, 'p/q/r').replace(/\*/g, 'yyy').replace(/\?/g, 'z')
  return matchCompanionGlob(entry, probe1) && matchCompanionGlob(entry, probe2)
}

function pathsOverlapRelative(aRaw: string, bRaw: string): boolean {
  const a = normalizeRelativePath(aRaw).toLowerCase()
  const b = normalizeRelativePath(bRaw).toLowerCase()
  if (!a || !b) return false
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}

function appendVariantSuffix(pathStr: string, suffix: string): string {
  const slash = pathStr.lastIndexOf('/')
  const dir = slash >= 0 ? pathStr.slice(0, slash + 1) : ''
  const base = slash >= 0 ? pathStr.slice(slash + 1) : pathStr
  const dot = base.lastIndexOf('.')
  if (dot > 0) return `${dir}${base.slice(0, dot)}${suffix}${base.slice(dot)}`
  return `${dir}${base}${suffix}`
}

const safeSuggestedExpandedRe = /^[a-z0-9._/-]+$/i

function suggestCompanionPath(
  template: string | undefined,
  match: RegExpExecArray | undefined,
  input: {
    issueNumber?: number
    ownNormPaths: readonly string[]
    occupiedPaths: readonly string[]
    reqRe: RegExp | null
    targetGlob?: string
    truncated?: boolean
  },
): { suggestedPath?: string; suggestedPathConflictFree?: boolean } {
  if (!template) return {}
  let work = template.trim()
  if (!work || work.includes('*') || work.includes('?')) return {}
  if (work.includes('{number}')) {
    if (!Number.isSafeInteger(input.issueNumber) || (input.issueNumber ?? 0) <= 0) return {}
    work = work.replace(/\{number\}/g, String(input.issueNumber))
  }
  if (work.includes('{') || work.includes('}')) return {}
  const expanded = match ? expandCompanionGlob(work, match) : work.includes('$') ? null : normalizeRelativePath(work)
  if (!expanded || !safeSuggestedExpandedRe.test(expanded)) return {}
  const segs = expanded.split('/')
  if (segs.some((s) => !s || s === '.' || s === '..')) return {}

  const satisfies = (cand: string) => {
    if (input.targetGlob && !scopeEntrySatisfiesGlob(cand, input.targetGlob)) return false
    if (input.reqRe && !input.reqRe.test(cand)) return false
    return true
  }
  const conflicts = (cand: string) =>
    input.ownNormPaths.some((p) => pathsOverlapRelative(p, cand)) ||
    input.occupiedPaths.some((p) => pathsOverlapRelative(p, cand))

  let anySatisfied = false
  for (let attempt = 1; attempt <= 16; attempt++) {
    const candidate = attempt === 1 ? expanded : appendVariantSuffix(expanded, `-${attempt}`)
    if (!satisfies(candidate)) continue
    anySatisfied = true
    if (!conflicts(candidate)) {
      return { suggestedPath: candidate, suggestedPathConflictFree: !input.truncated }
    }
  }
  return anySatisfied ? { suggestedPathConflictFree: false } : {}
}

// Read-only pre-publication companion path check driven strictly by per-repository policy rules.
// Surfaces missing companion paths (e.g. changelogs, API inventories, central test registries),
// optionally proposes 1 non-overlapping companion path for human/triage review, and previews open PR
// overlaps on those companion paths without ever auto-expanding scope.paths.
export function checkScopeCompanions(
  paths: readonly string[] | undefined,
  rules: readonly ScopeCompanionRule[] | undefined,
  openPulls: readonly {
    number: number
    files?: string[]
    draft?: boolean
    mergeable?: string
    author?: string
    inspection?: { outcome?: string; owner?: string } | null
  }[] = [],
  options?: {
    issueNumber?: number
    occupiedPaths?: readonly string[]
    truncated?: boolean
  },
): ScopeCompanionWarning[] {
  if (!paths?.length || !rules?.length) return []
  const normalized = paths.map((p) => ({ raw: p, norm: normalizeRelativePath(p) }))
  const ownNormPaths = normalized.map((p) => p.norm)
  const occupiedPaths: string[] = [
    ...(options?.occupiedPaths ?? []),
    ...openPulls.flatMap((pr) => pr.files ?? []),
  ]
  const warnings: ScopeCompanionWarning[] = []
  const collectOverlaps = (matchFile: (normFile: string) => boolean): ScopeCompanionOverlap[] => {
    const potentialPullOverlaps: ScopeCompanionOverlap[] = []
    for (const pr of openPulls) {
      const files = (pr.files ?? []).filter((f) => matchFile(normalizeRelativePath(f)))
      if (!files.length) continue
      const mergeable = pr.mergeable ?? 'UNKNOWN'
      potentialPullOverlaps.push({
        pull: pr.number,
        draft: Boolean(pr.draft),
        conflicting: mergeable === 'CONFLICTING',
        mergeable,
        owner: pr.inspection?.outcome === 'active' && pr.inspection.owner ? pr.inspection.owner : pr.author || null,
        files,
      })
    }
    potentialPullOverlaps.sort(
      (a, b) => Number(a.draft) - Number(b.draft) || Number(a.conflicting) - Number(b.conflicting) || a.pull - b.pull,
    )
    return potentialPullOverlaps
  }

  for (const rule of rules) {
    if (!isSafePolicyRegex(rule.whenPathMatches)) continue
    if (rule.excludePathMatches && !isSafePolicyRegex(rule.excludePathMatches)) continue
    if (rule.requirePathMatches && !isSafePolicyRegex(rule.requirePathMatches)) continue
    let whenRe: RegExp
    let excludeRe: RegExp | null = null
    let reqRe: RegExp | null = null
    try {
      whenRe = new RegExp(rule.whenPathMatches, 'i')
      excludeRe = rule.excludePathMatches ? new RegExp(rule.excludePathMatches, 'i') : null
      reqRe = rule.requirePathMatches ? new RegExp(rule.requirePathMatches, 'i') : null
    } catch {
      continue
    }
    const matchedEntries: { raw: string; norm: string; match: RegExpExecArray }[] = []
    for (const entry of normalized) {
      if (excludeRe && excludeRe.test(entry.norm)) continue
      const m = whenRe.exec(entry.norm)
      if (m) matchedEntries.push({ ...entry, match: m })
    }
    if (!matchedEntries.length) continue

    if (rule.requirePathGlob) {
      const byTarget = new Map<string, { paths: string[]; firstMatch: RegExpExecArray }>()
      const unexpandablePaths: string[] = []
      for (const entry of matchedEntries) {
        const target = expandCompanionGlob(rule.requirePathGlob, entry.match)
        if (!target) {
          unexpandablePaths.push(entry.raw)
          continue
        }
        const bucket = byTarget.get(target)
        if (bucket) bucket.paths.push(entry.raw)
        else byTarget.set(target, { paths: [entry.raw], firstMatch: entry.match })
      }
      for (const [targetGlob, bucket] of byTarget.entries()) {
        if (normalized.some((p) => scopeEntrySatisfiesGlob(p.norm, targetGlob))) continue
        const suggestion = suggestCompanionPath(rule.suggestedPathTemplate, bucket.firstMatch, {
          issueNumber: options?.issueNumber,
          ownNormPaths,
          occupiedPaths,
          reqRe,
          targetGlob,
          truncated: options?.truncated,
        })
        warnings.push({
          rule: rule.name,
          matchedPaths: bucket.paths,
          requiredPattern: rule.requirePathMatches ?? targetGlob,
          requiredGlob: targetGlob,
          ...suggestion,
          hint: rule.hint,
          autoExpanded: false,
          potentialPullOverlaps: collectOverlaps((normFile) => matchCompanionGlob(targetGlob, normFile)),
        })
      }
      if (unexpandablePaths.length) {
        // Fail closed when a capture placeholder cannot expand safely: fall back to requirePathMatches
        // if configured, otherwise emit an advisory warning with the unexpanded template.
        if (!reqRe || !normalized.some((p) => reqRe.test(p.norm))) {
          warnings.push({
            rule: rule.name,
            matchedPaths: unexpandablePaths,
            requiredPattern: rule.requirePathMatches ?? rule.requirePathGlob,
            requiredGlob: rule.requirePathGlob,
            hint: rule.hint,
            autoExpanded: false,
            potentialPullOverlaps: reqRe ? collectOverlaps((normFile) => reqRe.test(normFile)) : [],
          })
        }
      }
      continue
    }

    if (!reqRe) continue
    if (normalized.some((p) => reqRe.test(p.norm))) continue
    const suggestion = suggestCompanionPath(rule.suggestedPathTemplate, matchedEntries[0]?.match, {
      issueNumber: options?.issueNumber,
      ownNormPaths,
      occupiedPaths,
      reqRe,
      truncated: options?.truncated,
    })
    warnings.push({
      rule: rule.name,
      matchedPaths: matchedEntries.map((p) => p.raw),
      requiredPattern: rule.requirePathMatches!,
      ...suggestion,
      hint: rule.hint,
      autoExpanded: false,
      potentialPullOverlaps: collectOverlaps((normFile) => reqRe.test(normFile)),
    })
  }
  return warnings
}

// Match per-repository downstream consumer verification requirements (e.g. starters, host contracts,
// downstream packages) strictly from explicit repoPolicy.consumerVerificationRules.
export function matchConsumerVerificationRules(
  paths: readonly string[] | undefined,
  rules: readonly ConsumerVerificationRule[] | undefined,
  gate?: string,
): ConsumerVerificationRequirement[] {
  if (!paths?.length || !rules?.length) return []
  const normalized = paths.map((p) => ({ raw: p, norm: normalizeRelativePath(p) }))
  const matched: ConsumerVerificationRequirement[] = []
  for (const rule of rules) {
    if (gate && rule.gates?.length && !rule.gates.includes(gate)) continue
    if (!isSafePolicyRegex(rule.whenPathMatches)) continue
    if (rule.excludePathMatches && !isSafePolicyRegex(rule.excludePathMatches)) continue
    let whenRe: RegExp
    let excludeRe: RegExp | null = null
    try {
      whenRe = new RegExp(rule.whenPathMatches, 'i')
      excludeRe = rule.excludePathMatches ? new RegExp(rule.excludePathMatches, 'i') : null
    } catch {
      continue
    }
    const matchedPaths = normalized
      .filter((entry) => !(excludeRe && excludeRe.test(entry.norm)) && whenRe.test(entry.norm))
      .map((entry) => entry.raw)
    if (!matchedPaths.length) continue
    matched.push({
      rule: rule.name,
      matchedPaths,
      requiredConsumers: [...new Set(rule.requiredConsumers.map((c) => c.trim()).filter(Boolean))],
      ...(rule.requiredTests?.length
        ? { requiredTests: [...new Set(rule.requiredTests.map((t) => normalizeRelativePath(t)).filter(Boolean))] }
        : {}),
      ...(rule.gates?.length ? { gates: [...rule.gates] } : {}),
      hint: rule.hint,
    })
  }
  return matched
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Verify that concrete evidence text(s) cite every required consumer test path (either the full normalized
// path or its exact standalone filename delimited by non-path/identifier characters, case-insensitive).
// Normalizes Windows backslashes to forward slashes and blocks cross-directory basename spoofing
// (e.g. `other/dir/foo.test.ts` never matches `packages/cli/test/foo.test.ts`).
export function missingRequiredTestCitations(
  evidenceTexts: readonly string[],
  requiredTests: readonly string[] | undefined,
): string[] {
  if (!requiredTests?.length) return []
  const corpus = evidenceTexts.filter(Boolean).join('\n').replace(/\\/g, '/')
  if (!corpus.trim()) return [...requiredTests]
  const missing: string[] = []
  for (const raw of requiredTests) {
    const norm = normalizeRelativePath(raw.replace(/\\/g, '/'))
    if (!norm) continue
    const base = norm.split('/').pop() ?? norm
    const fullRe = new RegExp(`(?:^|[^a-z0-9_./@+-])${escapeRegexLiteral(norm)}(?:$|[^a-z0-9_./@+-])`, 'i')
    const baseRe = new RegExp(`(?:^|[^a-z0-9_./@+-])${escapeRegexLiteral(base)}(?:$|[^a-z0-9_./@+-])`, 'i')
    if (!fullRe.test(corpus) && !baseRe.test(corpus)) missing.push(norm)
  }
  return missing
}

export function requiredConsumersFor(
  paths: readonly string[] | undefined,
  rules: readonly ConsumerVerificationRule[] | undefined,
  gate?: string,
): { consumers: string[]; requiredTests: string[]; requirements: ConsumerVerificationRequirement[] } {
  const requirements = matchConsumerVerificationRules(paths, rules, gate)
  const seen = new Set<string>()
  const consumers: string[] = []
  const seenTests = new Set<string>()
  const requiredTests: string[] = []
  for (const req of requirements) {
    for (const c of req.requiredConsumers) {
      const key = c.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      consumers.push(c)
    }
    for (const t of req.requiredTests ?? []) {
      const key = t.toLowerCase()
      if (seenTests.has(key)) continue
      seenTests.add(key)
      requiredTests.push(t)
    }
  }
  return { consumers, requiredTests, requirements }
}

// Build a structured, repo-agnostic tool-version vs worker-cache preflight contract for existing PR
// work (inspect_pull, edit_pull, verify_pull, claim_pull). Never mutates global caches/PATH or weakens
// checks: instructs workers to verify cached tool versions against the checked-out PR head and rebuild
// strictly inside the isolated per-slot worktree on any mismatch.
export function buildPullToolPreflight(
  targetHead: string,
  rules: readonly ToolCacheRule[] | undefined,
  options?: { paths?: readonly string[]; prBaseSha?: string; targetSha?: string },
): PullToolPreflight {
  const head = targetHead.trim()
  const shortHead = head ? head.slice(0, 7) : 'unknown'
  const cacheKeyDimension = 'head:' + (head || 'unknown')
  const divergedFromTarget = Boolean(
    options?.prBaseSha && options?.targetSha && options.prBaseSha !== options.targetSha,
  )
  const normPaths = options?.paths?.length ? options.paths.map((p) => normalizeRelativePath(p)) : null
  const requiredChecks: NonNullable<PullToolPreflight['requiredChecks']> = []
  for (const rule of rules ?? []) {
    if (rule.whenPathMatches) {
      if (!isSafePolicyRegex(rule.whenPathMatches)) continue
      if (normPaths) {
        let re: RegExp
        try {
          re = new RegExp(rule.whenPathMatches, 'i')
        } catch {
          continue
        }
        if (!normPaths.some((p) => re.test(p))) continue
      }
    }
    requiredChecks.push({
      name: rule.name,
      manifestPath: rule.manifestPath,
      cacheKeyScope: rule.cacheKeyScope ?? 'head_manifest',
      hint: rule.hint,
    })
  }
  const divergenceNote = divergedFromTarget
    ? ' This PR head diverged from the current target branch tip, so prebuilt target-branch caches are likely mismatched.'
    : ''
  const ruleNote = requiredChecks.length
    ? ` Check configured manifests (${requiredChecks.map((c) => `${c.name}@${c.manifestPath}`).join(', ')}).`
    : ''
  return {
    targetHead: head,
    cacheKeyDimension,
    divergedFromTarget,
    verifyBeforeRun: true,
    recomputeShardsFromHead: true,
    rebuildPolicy: 'isolated_worktree_only',
    noGlobalEnvMutation: true,
    noCheckWeakening: true,
    ...(requiredChecks.length ? { requiredChecks } : {}),
    guidance:
      `Preflight tool/binary versions against checked-out PR head ${shortHead} (${cacheKeyDimension}) before running checks.` +
      divergenceNote +
      ruleNote +
      ` Recompute any test/shard assignments against checked-out PR head ${shortHead} instead of reusing shard indices from historical train or target-branch CI runs.` +
      ' On any version mismatch with prebuilt worker caches, rebuild ONLY inside this slot’s isolated worktree/output directory without modifying global caches/PATH/environment or weakening checks.',
  }
}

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
