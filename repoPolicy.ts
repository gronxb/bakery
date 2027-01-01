import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { dataDir } from './paths.ts'
import {
  effectiveRepairMode,
  isProtectedPullBranch,
  isSafePolicyRegex,
  type RepairAfterShaLineage,
  type RepairMode,
  type SwarmPolicySnapshot,
} from './policyCore.ts'

export {
  effectiveRepairMode,
  isProtectedPullBranch,
  isSafePolicyRegex,
  type RepairAfterShaLineage,
  type RepairMode,
  type SwarmPolicySnapshot,
}

export const DEFAULT_GATES = ['review', 'linux', 'macos', 'windows'] as const

const repoSlugRe = /^[a-z0-9][a-z0-9._-]*\/(?![.]{1,2}$)[a-z0-9._-]+$/i
const safeRoleRe = /^[a-z][a-z0-9_-]{0,31}$/

const regexPatternSchema = (max: number) =>
  z.string().min(1).max(max).refine(isSafePolicyRegex, 'Invalid or unsafe regular expression in repository policy')

export const gateNameSchema = z
  .string()
  .regex(safeRoleRe, 'Gate names must match ^[a-z][a-z0-9_-]{0,31}$')
  .refine((g) => g !== 'build', 'Gate name cannot be "build"')

export const fleetRoleSchema = z.string().regex(safeRoleRe, 'Roles must match ^[a-z][a-z0-9_-]{0,31}$')
export type FleetRoleName = z.infer<typeof fleetRoleSchema>

export const deviceRuleSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  pattern: regexPatternSchema(256),
  shared: z.boolean().optional(),
})
export type DeviceRule = z.infer<typeof deviceRuleSchema>

export const deferredCheckPolicySchema = z.object({
  checkName: z.string().min(1).max(128),
  appSlug: z.string().min(1).max(64).optional(),
  fastPattern: regexPatternSchema(512).optional(),
  fullPattern: regexPatternSchema(512).optional(),
  trainBranchPrefix: z.string().min(1).max(64).optional(),
  trainStatusContext: z.string().min(1).max(128).optional(),
  fullCiTriggerLabel: z.string().trim().min(1).max(64).optional(),
  fullCiWorkflowName: z.string().trim().min(1).max(128).optional(),
  fullCiGuidance: z.string().trim().min(1).max(240).optional(),
})
export type DeferredCheckPolicy = z.infer<typeof deferredCheckPolicySchema>

const safeCompanionGlobRe = /^[a-z0-9._/*?$+-]+$/i
const safeSuggestedPathTemplateRe = /^[a-z0-9._/{}$-]+$/i
const companionGlobLiteralRe = /[a-z0-9._-]/i

function countRegexCapturingGroups(pattern: string): number {
  try {
    const match = new RegExp(pattern + '|').exec('')
    return match ? match.length - 1 : 0
  } catch {
    return 0
  }
}

function validateCompanionGlobPlaceholders(glob: string, maxGroups: number): boolean {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] !== '$') continue
    const next = glob[i + 1]
    if (!next || !/[1-9]/.test(next)) return false
    const idx = Number(next)
    if (idx < 1 || idx > maxGroups) return false
    // Disallow multi-digit ambiguous references like $10.
    if (i + 2 < glob.length && /[0-9]/.test(glob[i + 2])) return false
  }
  return true
}

export const scopeCompanionRuleSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
    whenPathMatches: regexPatternSchema(256),
    excludePathMatches: regexPatternSchema(256).optional(),
    requirePathMatches: regexPatternSchema(256).optional(),
    requirePathGlob: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine(
        (g) =>
          safeCompanionGlobRe.test(g) &&
          !g.includes('..') &&
          !g.startsWith('/') &&
          !g.includes('***') &&
          !g.includes('**/**') &&
          companionGlobLiteralRe.test(g.replace(/\$\d+/g, '')),
        'Invalid companion glob in repository policy',
      )
      .optional(),
    suggestedPathTemplate: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((t) => {
        if (!safeSuggestedPathTemplateRe.test(t) || t.includes('..') || t.startsWith('/') || t.endsWith('/') || t.includes('//'))
          return false
        const withoutNum = t.replace(/\{number\}/g, '1')
        if (withoutNum.includes('{') || withoutNum.includes('}')) return false
        const literal = withoutNum.replace(/\$\d+/g, 'x')
        return literal.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..') && companionGlobLiteralRe.test(literal)
      }, 'Invalid suggestedPathTemplate in repository policy')
      .optional(),
    hint: z.string().trim().min(1).max(240),
  })
  .refine(
    (r) => Boolean(r.requirePathMatches || r.requirePathGlob),
    'Scope companion rule must declare requirePathMatches or requirePathGlob.',
  )
  .refine(
    (r) =>
      !r.requirePathGlob ||
      validateCompanionGlobPlaceholders(r.requirePathGlob, countRegexCapturingGroups(r.whenPathMatches)),
    'Companion glob $N placeholder must reference a valid capturing group in whenPathMatches.',
  )
  .refine(
    (r) =>
      !r.suggestedPathTemplate ||
      validateCompanionGlobPlaceholders(
        r.suggestedPathTemplate.replace(/\{number\}/g, 'x'),
        countRegexCapturingGroups(r.whenPathMatches),
      ),
    'suggestedPathTemplate $N placeholder must reference a valid capturing group in whenPathMatches.',
  )
export type ScopeCompanionRule = z.infer<typeof scopeCompanionRuleSchema>

const safeManifestSegmentRe = /^[a-z0-9._@+-]+$/i
const isSafeRelativeManifestPath = (p: string) =>
  !p.startsWith('/') &&
  !p.endsWith('/') &&
  !p.includes('//') &&
  p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && safeManifestSegmentRe.test(seg))

export const consumerVerificationIdRe = /^[a-z0-9][a-z0-9_.:/-]{0,63}$/i

export const consumerVerificationRuleSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
  whenPathMatches: regexPatternSchema(256),
  excludePathMatches: regexPatternSchema(256).optional(),
  requiredConsumers: z.array(z.string().trim().regex(consumerVerificationIdRe)).min(1).max(32),
  requiredTests: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(256)
        .refine(isSafeRelativeManifestPath, 'requiredTests entries must be safe repository-relative file paths'),
    )
    .min(1)
    .max(16)
    .optional(),
  gates: z.array(gateNameSchema).min(1).max(16).optional(),
  hint: z.string().trim().min(1).max(240),
})
export type ConsumerVerificationRule = z.infer<typeof consumerVerificationRuleSchema>

export const toolCacheRuleSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
  manifestPath: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine(isSafeRelativeManifestPath, 'manifestPath must be a safe repository-relative file path'),
  cacheKeyScope: z.enum(['head_manifest', 'lockfile', 'toolchain']).default('head_manifest'),
  whenPathMatches: regexPatternSchema(256).optional(),
  hint: z.string().trim().min(1).max(240),
})
export type ToolCacheRule = z.infer<typeof toolCacheRuleSchema>

export const trustedAutomatedPullRuleSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
  workflowPath: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine(isSafeRelativeManifestPath, 'workflowPath must be a safe repository-relative workflow file path'),
  targetBranch: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/)
    .optional(),
  headRefPattern: regexPatternSchema(256),
  actorLogin: z.string().trim().min(1).max(100),
  allowedPathPatterns: z.array(regexPatternSchema(256)).min(1).max(32),
  allowRepair: z.literal(false).optional(),
})
export type TrustedAutomatedPullRule = z.infer<typeof trustedAutomatedPullRuleSchema>

export const repoPolicyFields = {
  branch: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/)
    .optional(),
  gates: z.array(gateNameSchema).min(1).max(16).optional(),
  corePaths: z.array(z.string().min(1)).optional(),
  serialRegistryPaths: z.array(z.string().min(1).max(256)).max(64).optional(),
  scopeCompanionRules: z.array(scopeCompanionRuleSchema).max(32).optional(),
  consumerVerificationRules: z.array(consumerVerificationRuleSchema).max(32).optional(),
  toolCacheRules: z.array(toolCacheRuleSchema).max(32).optional(),
  requiredMainWorkflows: z.array(z.string().min(1)).max(32).optional(),
  serialMainWorkflows: z.array(z.string().min(1)).max(32).optional(),
  requiredMainChecks: z.array(z.string().min(1)).max(64).optional(),
  requiredPrChecks: z.array(z.string().min(1)).max(64).optional(),
  excludePullLabels: z.array(z.string().min(1).max(64)).max(32).optional(),
  allowedPullEditAuthors: z.array(z.string().trim().min(1).max(100)).max(64).optional(),
  deferredCheckPolicy: deferredCheckPolicySchema.optional(),
  trainPolicy: z.boolean().optional(),
  trainExecution: z.boolean().optional(),
  trainApprovalMode: z.enum(['github_labels', 'independent_subagent']).optional(),
  trainReviewerSlots: z.array(z.string().trim().min(1).max(100)).max(64).optional(),
  repairAuditorSlots: z.array(z.string().trim().min(1).max(100)).max(64).optional(),
  trustedAutomatedPullRules: z.array(trustedAutomatedPullRuleSchema).max(16).optional(),
  trainWriterAuth: z.enum(['installation', 'local_gh']).optional(),
  trainWriterAccount: z.string().trim().min(1).max(100).optional(),
  trainBranchPattern: regexPatternSchema(128).optional(),
  trainAuthorizedActors: z.array(z.string().trim().min(1).max(100)).max(64).optional(),
  repairAuditors: z.array(z.string().trim().min(1).max(100)).max(64).optional(),
  trainMergeMethod: z.enum(['merge', 'squash', 'rebase']).optional(),
  trainMaxSize: z.number().int().min(1).max(16).optional(),
  trainPipelineDepth: z.number().int().min(1).max(12).optional(),
  trainContinuousLanding: z.boolean().optional(),
  trainBisectOnFailure: z.boolean().optional(),
  trainMaxConsecutiveBeforeDirect: z.number().int().min(1).max(20).optional(),
  deviceRules: z.array(deviceRuleSchema).max(32).optional(),
  workflowLifecycle: z.boolean().optional(),
  statusWrite: z.boolean().optional(),
  priorityWrite: z.boolean().optional(),
  directVerify: z.boolean().optional(),
  requireMainChecks: z.boolean().optional(),
  repairMode: z.enum(['pull_request', 'direct']).optional(),
  directRepairAfterSha: z.string().regex(/^[a-f0-9]{40}$/i).optional(),
}

export const repoPolicySchema = z.object({
  repo: z.string().regex(repoSlugRe).optional(),
  ...repoPolicyFields,
})
export type RepoPolicy = z.infer<typeof repoPolicySchema>

const sha40Re = /^[a-f0-9]{40}$/i

// Classify GitHub GET /repos/{owner}/{repo}/compare/{afterSha}...{targetSha} strictly fail-closed:
// `targetSha` is a verified strict descendant ONLY when status === "ahead", ahead_by > 0, behind_by === 0,
// and merge_base_commit.sha === afterSha. Rollbacks to older commits ("behind" -> "ancestor"),
// force-pushed/rewritten histories ("diverged"), identical SHAs ("same"), or missing/malformed responses ("unknown")
// never qualify as a descendant.
export function classifyCompareLineage(
  afterSha: string,
  targetSha: string,
  comparison: unknown,
): RepairAfterShaLineage {
  const afterLc = afterSha.trim().toLowerCase()
  const targetLc = targetSha.trim().toLowerCase()
  if (!sha40Re.test(afterLc) || !sha40Re.test(targetLc)) return 'unknown'
  if (afterLc === targetLc) return 'same'
  if (!comparison || typeof comparison !== 'object' || Array.isArray(comparison)) return 'unknown'
  const obj = comparison as {
    status?: unknown
    ahead_by?: unknown
    behind_by?: unknown
    merge_base_commit?: { sha?: unknown } | null
  }
  const status = typeof obj.status === 'string' ? obj.status : ''
  const aheadBy = typeof obj.ahead_by === 'number' ? obj.ahead_by : NaN
  const behindBy = typeof obj.behind_by === 'number' ? obj.behind_by : NaN
  const mergeBaseSha =
    typeof obj.merge_base_commit?.sha === 'string' ? obj.merge_base_commit.sha.trim().toLowerCase() : ''
  if (
    status === 'ahead' &&
    Number.isSafeInteger(aheadBy) &&
    aheadBy > 0 &&
    behindBy === 0 &&
    mergeBaseSha === afterLc
  ) {
    return 'descendant'
  }
  if (
    status === 'identical' &&
    aheadBy === 0 &&
    behindBy === 0 &&
    (!mergeBaseSha || mergeBaseSha === afterLc)
  ) {
    return 'same'
  }
  if (
    status === 'behind' &&
    aheadBy === 0 &&
    Number.isSafeInteger(behindBy) &&
    behindBy > 0 &&
    (!mergeBaseSha || mergeBaseSha === targetLc)
  ) {
    return 'ancestor'
  }
  if (status === 'diverged') {
    return 'diverged'
  }
  return 'unknown'
}

export const checkFields =
  'databaseId checkSuite{app{slug} workflowRun{databaseId workflow{name}}} annotations(first:8){nodes{message}}'

const fileCache = new Map<string, { mtimeMs: number; size: number; data: unknown }>()

function readCachedJsonStrict(path: string, label: string): unknown | null {
  if (!existsSync(path)) {
    fileCache.delete(path)
    return null
  }
  const stat = statSync(path)
  const cached = fileCache.get(path)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.data
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    fileCache.delete(path)
    throw Error(`Invalid JSON in ${label}. Fix the repository policy before continuing.`)
  }
  fileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, data })
  return data
}

export function normalizeRepoSlug(repo: string): string {
  const normalized = repo.trim().toLowerCase()
  if (!repoSlugRe.test(normalized) || normalized.includes('..')) throw Error('Invalid repository slug.')
  return normalized
}

export function isValidRepoSlug(repo: string): boolean {
  const normalized = repo.trim().toLowerCase()
  return repoSlugRe.test(normalized) && !normalized.includes('..')
}

function parseRepoListEnv(raw: string | undefined): Set<string> {
  if (!raw) return new Set()
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => isValidRepoSlug(s)),
  )
}

function parseStrictPolicy(raw: unknown, label: string): RepoPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw Error(`Invalid repository policy in ${label}: expected JSON object.`)
  const parsed = repoPolicySchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path?.length ? issue.path.join('.') + ': ' : ''
    throw Error(`Invalid repository policy in ${label} (${where}${issue?.message ?? 'schema error'}).`)
  }
  return parsed.data
}

function mergePolicies(base: RepoPolicy, override: RepoPolicy): RepoPolicy {
  const merged: RepoPolicy = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) (merged as Record<string, unknown>)[key] = value
  }
  return merged
}

export function resolveGates(gates?: readonly string[]): string[] {
  if (!gates?.length) return [...DEFAULT_GATES]
  const unique: string[] = []
  for (const g of gates) {
    const parsed = gateNameSchema.parse(g)
    if (!unique.includes(parsed)) unique.push(parsed)
  }
  return unique
}

function readNonFleetRepoPolicy(
  repo: string,
  options?: { dataDirOverride?: string; policyFile?: string },
): RepoPolicy | null {
  const baseDir = options?.dataDirOverride ?? dataDir
  let merged: RepoPolicy | null = null

  const perRepoPath = join(baseDir, 'policies', repo.replace('/', '__') + '.json')
  const perRepoRaw = readCachedJsonStrict(perRepoPath, 'per-repo policy file')
  if (perRepoRaw !== null) {
    const parsed = parseStrictPolicy(perRepoRaw, 'per-repo policy file')
    if (parsed.repo && parsed.repo.toLowerCase() !== repo)
      throw Error('Per-repo policy file repository mismatch.')
    merged = mergePolicies(merged ?? {}, parsed)
  }

  const policyFile = options?.policyFile !== undefined ? options.policyFile : process.env.BAKERY_REPO_POLICY_FILE
  if (policyFile) {
    const raw = readCachedJsonStrict(policyFile, 'BAKERY_REPO_POLICY_FILE')
    if (raw !== null) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw Error('Invalid repository policy in BAKERY_REPO_POLICY_FILE: expected JSON object.')
      const obj = raw as Record<string, unknown>
      if (typeof obj.repo === 'string') {
        if (obj.repo.toLowerCase() === repo)
          merged = mergePolicies(merged ?? {}, parseStrictPolicy(obj, 'BAKERY_REPO_POLICY_FILE'))
      } else {
        // Validate only the entry matching `repo` so an unrelated repo typo cannot wipe out other repos.
        for (const [slug, entry] of Object.entries(obj)) {
          if (slug.toLowerCase() === repo) {
            merged = mergePolicies(
              merged ?? {},
              parseStrictPolicy(entry, `BAKERY_REPO_POLICY_FILE[${slug}]`),
            )
          }
        }
      }
    }
  }

  return merged
}

// Resolve explicit per-repository policy without hardcoding any target repository slug.
// Missing policy files return `{}` (fail-closed defaults). Present policy files with malformed JSON
// or invalid schema for the matching repository throw fail-closed instead of silently dropping guards.
// Precedence (lowest to highest):
// 1. dataDir/policies/<owner>__<repo>.json (per-account local policy file)
// 2. BAKERY_REPO_POLICY_FILE (either single { repo, ... } or { "owner/repo": { ... } } map)
// 3. BAKERY_FLEET_FILE (if matching repo) or explicit override passed by caller
// 4. BAKERY_STATUS_REPOS / BAKERY_PRIORITY_REPOS env opt-ins
export function repoPolicy(repository: string, override?: RepoPolicy | null): RepoPolicy {
  if (!isValidRepoSlug(repository)) return {}
  const repo = repository.toLowerCase()
  let merged: RepoPolicy = readNonFleetRepoPolicy(repo) ?? {}

  const fleetFile = process.env.BAKERY_FLEET_FILE
  if (fleetFile) {
    const raw = readCachedJsonStrict(fleetFile, 'BAKERY_FLEET_FILE')
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>
      if (typeof obj.repo === 'string' && obj.repo.toLowerCase() === repo) {
        merged = mergePolicies(merged, parseStrictPolicy(obj, 'BAKERY_FLEET_FILE'))
      }
    }
  }

  if (override) {
    merged = mergePolicies(merged, parseStrictPolicy(override, 'policy override'))
  }

  if (parseRepoListEnv(process.env.BAKERY_STATUS_REPOS).has(repo)) {
    merged.statusWrite = true
  }
  if (parseRepoListEnv(process.env.BAKERY_PRIORITY_REPOS).has(repo)) {
    merged.priorityWrite = true
  }

  return merged
}

export function clearRepoPolicyCache() {
  fileCache.clear()
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}'
  }
  return JSON.stringify(value)
}

function summarizePolicyValue(value: unknown): string {
  if (Array.isArray(value)) {
    const names = value
      .map((item) =>
        item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
          ? (item as { name: string }).name
          : null,
      )
      .filter((n): n is string => n !== null)
    if (names.length === value.length && names.length > 0) {
      return `${value.length} item(s): ${names.join(', ')}`
    }
    return `${value.length} item(s)`
  }
  if (value && typeof value === 'object') {
    return `object(${Object.keys(value as Record<string, unknown>).sort().join(', ')})`
  }
  return String(value)
}

export type PolicySourceDriftDetail = {
  key: string
  perRepoSummary: string
  fleetSummary: string
}

export type PolicySourceDriftDiagnosis = {
  hasDrift: boolean
  fleetSource: 'override' | 'env' | 'default_data_dir' | 'none'
  driftedKeys: string[]
  details: PolicySourceDriftDetail[]
  fleetParseError?: boolean
}

// Detect policy keys duplicated across `policies/<owner>__<repo>.json` and the matching fleet config
// (`BAKERY_FLEET_FILE` or default `dataDir/fleet/fleet.json`) with diverging values.
// Never exposes private filesystem paths, tokens, or unrelated repositories.
export function diagnosePolicySourceDrift(
  repository: string,
  options?: { fleetFile?: string; fleetOverride?: RepoPolicy | null; dataDirOverride?: string; policyFile?: string },
): PolicySourceDriftDiagnosis {
  if (!isValidRepoSlug(repository)) {
    return { hasDrift: false, fleetSource: 'none', driftedKeys: [], details: [] }
  }
  const repo = repository.toLowerCase()
  const baseDir = options?.dataDirOverride ?? dataDir
  const perRepoPolicy = readNonFleetRepoPolicy(repo, {
    dataDirOverride: baseDir,
    ...(options?.policyFile !== undefined ? { policyFile: options.policyFile } : {}),
  })

  let fleetSource: PolicySourceDriftDiagnosis['fleetSource'] = 'none'
  let fleetPolicy: RepoPolicy | null = null
  let fleetParseError = false

  if (options?.fleetOverride) {
    fleetSource = 'override'
    fleetPolicy = parseStrictPolicy(options.fleetOverride, 'fleet override')
  } else {
    const explicitPath = options?.fleetFile ?? process.env.BAKERY_FLEET_FILE
    const candidatePath = explicitPath || join(baseDir, 'fleet', 'fleet.json')
    const candidateSource: PolicySourceDriftDiagnosis['fleetSource'] = explicitPath
      ? 'env'
      : 'default_data_dir'
    if (existsSync(candidatePath)) {
      let matchedRepo = false
      try {
        const raw = readCachedJsonStrict(candidatePath, 'fleet policy file')
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const obj = raw as Record<string, unknown>
          if (typeof obj.repo === 'string' && obj.repo.toLowerCase() === repo) {
            matchedRepo = true
            fleetPolicy = parseStrictPolicy(obj, 'fleet policy file')
            fleetSource = candidateSource
          }
        }
      } catch {
        if (explicitPath || matchedRepo) {
          fleetSource = candidateSource
          fleetParseError = true
        }
      }
    }
  }

  if (!perRepoPolicy || !fleetPolicy) {
    return {
      hasDrift: false,
      fleetSource,
      driftedKeys: [],
      details: [],
      ...(fleetParseError ? { fleetParseError: true } : {}),
    }
  }

  const driftedKeys: string[] = []
  const details: PolicySourceDriftDetail[] = []
  for (const key of Object.keys(repoPolicyFields).sort()) {
    const perRepoVal = (perRepoPolicy as Record<string, unknown>)[key]
    const fleetVal = (fleetPolicy as Record<string, unknown>)[key]
    if (perRepoVal === undefined || fleetVal === undefined) continue
    if (canonicalJson(perRepoVal) !== canonicalJson(fleetVal)) {
      driftedKeys.push(key)
      details.push({
        key,
        perRepoSummary: summarizePolicyValue(perRepoVal),
        fleetSummary: summarizePolicyValue(fleetVal),
      })
    }
  }

  return {
    hasDrift: driftedKeys.length > 0,
    fleetSource,
    driftedKeys,
    details,
    ...(fleetParseError ? { fleetParseError: true } : {}),
  }
}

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

function safeRegex(pattern: string | undefined): RegExp | null {
  if (!pattern || !isSafePolicyRegex(pattern)) return null
  try {
    return new RegExp(pattern)
  } catch {
    return null
  }
}

export function policyGateMessageKind(
  messages: readonly string[],
  policy: DeferredCheckPolicy,
): 'fast' | 'full' | null {
  if (!messages.length) return null
  const fullRe = safeRegex(policy.fullPattern)
  const fastRe = safeRegex(policy.fastPattern)
  const hasFull = Boolean(fullRe && messages.some((m) => fullRe.test(m)))
  const hasFast = Boolean(fastRe && messages.some((m) => fastRe.test(m)))
  if (!hasFull && !hasFast) return null
  return hasFull ? 'full' : 'fast'
}

function policyGateKind(c: Context, policy: DeferredCheckPolicy): 'fast' | 'full' | null {
  const expectedApp = policy.appSlug ?? 'github-actions'
  if (c.name !== policy.checkName || c.conclusion !== 'FAILURE' || c.checkSuite?.app?.slug !== expectedApp)
    return null
  return policyGateMessageKind(c.annotations?.nodes?.map((a) => a.message) ?? [], policy)
}

// Deduplicate superseded older GitHub CheckRun entries in GraphQL statusCheckRollup.contexts
// (e.g. an older failed PR-title workflow run superseded by a newer passing workflow run on the same SHA).
// Strictly fail-closed:
// - Requires numeric databaseId, numeric workflowRun.databaseId, app.slug, and workflow.name.
// - Only substantive runs (not SKIPPED/NEUTRAL) advance latestSubstantiveWorkflowRunId so a later skipped
//   run can never mask an earlier failure.
// - Drops an entry ONLY when workflowRun.databaseId < latestSubstantiveWorkflowRunId (strictly older run),
//   so duplicate/matrix sibling jobs inside the SAME workflow run are ALL retained.
// - Never drops policy.checkName, StatusContexts, unattributed runs, or checks from different workflows/apps.
export function dedupeSupersededCheckRuns<T extends Context>(
  contexts: readonly T[],
  excludedCheckName?: string,
): T[] {
  const latestRunByKey = new Map<string, number>()
  for (const c of contexts) {
    if (!c.name || c.name === excludedCheckName) continue
    const id = c.databaseId
    const runId = c.checkSuite?.workflowRun?.databaseId
    const app = c.checkSuite?.app?.slug
    const workflow = c.checkSuite?.workflowRun?.workflow?.name
    if (
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      typeof runId !== 'number' ||
      !Number.isSafeInteger(runId) ||
      !app ||
      !workflow
    )
      continue
    if (c.conclusion === 'SKIPPED' || c.conclusion === 'NEUTRAL') continue
    const key = `${app}\0${workflow}\0${c.name}`
    const prev = latestRunByKey.get(key)
    if (prev === undefined || runId > prev) latestRunByKey.set(key, runId)
  }
  return contexts.filter((c) => {
    if (!c.name || c.name === excludedCheckName) return true
    const id = c.databaseId
    const runId = c.checkSuite?.workflowRun?.databaseId
    const app = c.checkSuite?.app?.slug
    const workflow = c.checkSuite?.workflowRun?.workflow?.name
    if (
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      typeof runId !== 'number' ||
      !Number.isSafeInteger(runId) ||
      !app ||
      !workflow
    )
      return true
    const key = `${app}\0${workflow}\0${c.name}`
    const latestRun = latestRunByKey.get(key)
    if (latestRun === undefined) return true
    return runId >= latestRun
  })
}

export function trainSignal(
  contexts: Context[],
  complete: boolean,
  source: string | null,
  policy: DeferredCheckPolicy,
) {
  const deduped = dedupeSupersededCheckRuns(contexts, policy.checkName)
  const ok = (c: Context) => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(c.conclusion ?? c.state)
  const expectedApp = policy.appSlug ?? 'github-actions'
  const gateContexts = deduped.filter((c) => c.name === policy.checkName)
  const verifiedGates = gateContexts
    .map((ctx) => ({ ctx, kind: policyGateKind(ctx, policy) }))
    .filter((g): g is { ctx: Context; kind: 'fast' | 'full' } => g.kind !== null)
  const passedGates = gateContexts.filter(
    (ctx) => ctx.conclusion === 'SUCCESS' && ctx.checkSuite?.app?.slug === expectedApp,
  )
  const trainPrefix = policy.trainBranchPrefix ?? 'train/'
  // Every policy gate check run on this head must be either:
  // - a verified deferred policy gate failure from the configured app (`deferred`), or
  // - a verified passing policy gate (`SUCCESS`) from the configured app (`passedGate`), e.g. when the
  //   workflow completed its gate check directly without deferring.
  // Any unannotated failure, pending, cancelled, skipped/neutral gate, missing gate, or foreign app fails closed.
  const deferred =
    complete &&
    !source?.startsWith(trainPrefix) &&
    gateContexts.length >= 1 &&
    verifiedGates.length === gateContexts.length
  const passedGate =
    !deferred &&
    complete &&
    !source?.startsWith(trainPrefix) &&
    gateContexts.length >= 1 &&
    passedGates.length === gateContexts.length
  const verifiedSet = new Set(deferred ? verifiedGates.map((g) => g.ctx) : [])
  const failedTrain = policy.trainStatusContext
    ? deduped.find((c) => c.context === policy.trainStatusContext && !ok(c))
    : undefined
  const rest = deduped.filter((c) => !verifiedSet.has(c) && c !== failedTrain)
  const pending = rest.some((c) => !c.conclusion && (!c.context || c.state === 'PENDING'))
  const errors = rest.filter((c) => !ok(c) && (c.conclusion || (c.context && c.state !== 'PENDING')))
  const fast = !complete
    ? 'unknown'
    : errors.length
      ? 'failed'
      : pending
        ? 'running'
        : (deferred || passedGate) && rest.some((c) => c.conclusion === 'SUCCESS')
          ? 'passed'
          : 'unknown'
  const scope: 'full' | 'fast' | 'unknown' =
    fast === 'passed'
      ? deferred
        ? verifiedGates.some((g) => g.kind === 'full')
          ? 'full'
          : 'fast'
        : policy.fullPattern
          ? 'fast'
          : 'full'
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

export const DEFAULT_PARKED_PULL_LABELS = [
  'queue: waiting',
  'bakery:manual',
  'bakery:skip',
  'bakery:ignore',
] as const

export function isExcludedPull(labels: readonly string[], policy?: RepoPolicy | null): boolean {
  const excluded = new Set<string>([
    ...DEFAULT_PARKED_PULL_LABELS,
    ...(policy?.excludePullLabels ?? []).map((l) => l.trim().toLowerCase()),
  ])
  return labels.some((l) => excluded.has(l.trim().toLowerCase()))
}

export function trainAction(
  signal: Signal,
  labels: string[],
  mergeable: string,
  review: string,
  policy?: RepoPolicy | null,
) {
  if (isExcludedPull(labels, policy)) return 'Parked'
  if (mergeable === 'CONFLICTING') return 'Resolve conflicts'
  if (review === 'CHANGES_REQUESTED') return 'Address feedback'
  if (signal.fast === 'failed') return 'Inspect checks'
  if (signal.fast === 'running') return 'Track checks'
  if (signal.previousFailure) return 'Verify full CI after train failure'
  if (signal.fast !== 'passed') return 'Check CI evidence'
  if (mergeable !== 'MERGEABLE') return 'Check conflicts'
  return labels.includes('queue: approved') ? 'Verify approval on head' : 'Request independent queue approval'
}

// Classify touched files strictly from explicit per-repository deviceRules (never hardcoded paths).
export function deviceCode(files: readonly string[], rules: readonly DeviceRule[] = []): string {
  if (!rules.length || !files.length) return 'none'
  const matched = new Set<string>()
  let shared = false
  for (const rule of rules) {
    if (!isSafePolicyRegex(rule.pattern)) {
      // Fail closed to shared-device serialization if an unvalidated unsafe rule reaches deviceCode().
      return 'shared'
    }
    const re = new RegExp(rule.pattern, 'i')
    if (files.some((f) => re.test(f))) {
      if (rule.shared || rule.name === 'shared') shared = true
      else matched.add(rule.name)
    }
  }
  if (shared || matched.size > 1) return 'shared'
  return matched.size === 1 ? [...matched][0] : 'none'
}
