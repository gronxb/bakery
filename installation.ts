import { createAppAuth } from '@octokit/auth-app'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export class GitHubRateLimitError extends Error {
  readonly retryAfterSec?: number
  constructor(message: string, retryAfterSec?: number) {
    super(message)
    this.name = 'GitHubRateLimitError'
    if (typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      this.retryAfterSec = Math.min(120, Math.max(1, Math.ceil(retryAfterSec)))
    }
  }
}

export class GitHubTransientError extends Error {
  readonly code = 'github_http_transient'
  readonly retryableSameRequest = true
  readonly retryAfterSec: number
  constructor(message: string, retryAfterSec = 2) {
    super(message)
    this.name = 'GitHubTransientError'
    this.retryAfterSec = Math.min(30, Math.max(1, Math.ceil(retryAfterSec)))
  }
}

const nonTransientHttpCodeRe =
  /^(ERR_TLS|ERR_SSL|ERR_OSSL|CERT_|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER_CERT|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH|ERR_INVALID|EPROTO)/i
const transientHttpCodes = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])
const transientHttpStatuses = new Set([502, 503, 504])

export function isTransientHttpFetchError(error: unknown): boolean {
  const frames: Record<string, unknown>[] = []
  const seen = new Set<unknown>()
  let cur: unknown = error
  for (let depth = 0; depth < 5 && cur && typeof cur === 'object' && !seen.has(cur); depth++) {
    seen.add(cur)
    frames.push(cur as Record<string, unknown>)
    cur = (cur as { cause?: unknown }).cause
  }
  if (!frames.length) return false

  // Pass 1 (fail-closed): any TLS/SSL/cert/redirect/4xx signal anywhere in the cause chain is never transient.
  for (const frame of frames) {
    const code = typeof frame.code === 'string' ? frame.code : undefined
    if (code && nonTransientHttpCodeRe.test(code)) return false
    const message = typeof frame.message === 'string' ? frame.message : undefined
    if (message && /redirect|certificate|tls|ssl/i.test(message)) return false
    const status = typeof frame.status === 'number' ? frame.status : undefined
    if (status !== undefined && status >= 400 && status < 500) return false
  }

  // Pass 2 (transient allowlist): 502/503/504, AbortError/TimeoutError, network errno, or bare fetch TypeError.
  for (const frame of frames) {
    const status = typeof frame.status === 'number' ? frame.status : undefined
    if (status !== undefined && transientHttpStatuses.has(status)) return true
    const name = typeof frame.name === 'string' ? frame.name : undefined
    if (name === 'TimeoutError' || name === 'AbortError') return true
    const code = typeof frame.code === 'string' ? frame.code : undefined
    if (code && transientHttpCodes.has(code)) return true
    if (frame instanceof TypeError && /fetch failed|network|socket|connect/i.test(frame.message)) return true
  }
  return false
}

const defaultReadRetryDelaysMs = [250, 750] as const
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function parseRetryAfterSeconds(headers?: { get?: (name: string) => string | null }): number | undefined {
  const retryAfterRaw = headers?.get?.('retry-after')
  if (retryAfterRaw) {
    const asInt = Number(retryAfterRaw.trim())
    if (Number.isFinite(asInt) && asInt > 0) return Math.min(120, Math.max(1, Math.ceil(asInt)))
    const asDate = Date.parse(retryAfterRaw)
    if (Number.isFinite(asDate)) {
      const delta = Math.ceil((asDate - Date.now()) / 1000)
      if (delta > 0) return Math.min(120, delta)
    }
  }
  if (headers?.get?.('x-ratelimit-remaining') === '0') {
    const resetRaw = Number(headers?.get?.('x-ratelimit-reset'))
    if (Number.isFinite(resetRaw) && resetRaw > 0) {
      const delta = Math.ceil(resetRaw - Date.now() / 1000)
      if (delta > 0) return Math.min(120, delta)
    }
  }
  return undefined
}

type Settings = {
  appId: number
  installationId: number
  repositoryId: number
  repo: string
  directLanding?: boolean
  trainExecution?: boolean
  independentReview?: boolean
  repairAudit?: boolean
}
type Request = {
  action?: string
  repo?: string
  account?: string
  path?: string
  query?: string
}

function loadInstallation(file: string) {
  const dir = dirname(file)
  const key = join(dir, 'app.pem')
  for (const path of [dir, file, key]) {
    const info = lstatSync(path)
    if (
      !process.getuid ||
      info.uid !== process.getuid() ||
      (info.mode & 0o077) ||
      !(path === dir ? info.isDirectory() : info.isFile())
    )
      throw Error('Require an owner-only installation directory and files.')
  }
  const config: Settings = JSON.parse(readFileSync(file, 'utf8'))
  const { appId, installationId, repositoryId, repo } = config
  if (
    ![appId, installationId, repositoryId].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !/^[a-z0-9-]+\/[a-z0-9_][a-z0-9_.-]*$/i.test(repo)
  )
    throw Error('Invalid installation configuration.')
  return { config: { ...config, repo: repo.toLowerCase() }, privateKey: readFileSync(key, 'utf8') }
}

export function installation(file: string) {
  const { config, privateKey } = loadInstallation(file)
  const { appId, installationId, repositoryId } = config
  const grant = createAppAuth({ appId, privateKey })
  return installationReader(config, async (refresh) => {
    const { token } = await grant({
      type: 'installation',
      installationId,
      repositoryIds: [repositoryId],
      refresh,
      permissions: {
        issues: 'read',
        metadata: 'read',
        contents: 'read',
        pull_requests: 'read',
        checks: 'read',
        statuses: 'read',
      },
    })
    return token
  })
}

// Mints a short-lived, single-repository contents:read token for candidate inspection on private HTTPS repos.
export async function installationReaderGitEnv(file: string, repo: string): Promise<Record<string, string>> {
  const { config, privateKey } = loadInstallation(file)
  if (!config.directLanding || config.repo !== repo.toLowerCase())
    throw Error('Direct-landing installation not authorized for this repository.')
  const grant = createAppAuth({ appId: config.appId, privateKey })
  let token: string
  try {
    ;({ token } = await grant({
      type: 'installation',
      installationId: config.installationId,
      repositoryIds: [config.repositoryId],
      permissions: { contents: 'read', metadata: 'read' },
    }))
  } catch (error) {
    if (isTransientHttpFetchError(error)) {
      throw new GitHubTransientError('GitHub App token endpoint temporarily unavailable. Safe to retry.')
    }
    throw error
  }
  const basic = Buffer.from('x-access-token:' + token, 'utf8').toString('base64')
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + basic,
  }
}

// Mints a short-lived, single-repository contents:write token solely for the designated direct-landing writer.
export async function installationWriterGitEnv(file: string, repo: string): Promise<Record<string, string>> {
  const { config, privateKey } = loadInstallation(file)
  if (!config.directLanding || config.repo !== repo.toLowerCase())
    throw Error('Direct-landing writer installation not authorized for this repository.')
  const grant = createAppAuth({ appId: config.appId, privateKey })
  const { token } = await grant({
    type: 'installation',
    installationId: config.installationId,
    repositoryIds: [config.repositoryId],
    permissions: { contents: 'write', metadata: 'read' },
  })
  const basic = Buffer.from('x-access-token:' + token, 'utf8').toString('base64')
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + basic,
  }
}

export type TrainPullWriter = {
  gitEnv: () => Promise<Record<string, string>>
  createPull: (input: { title: string; body: string; head: string; base: string }) => Promise<{ number: number; html_url: string }>
  closePull: (number: number) => Promise<void>
  mergePull: (
    number: number,
    sha: string,
    mergeMethod: 'merge' | 'squash' | 'rebase',
    commitTitle?: string,
  ) => Promise<{ merged: boolean; sha: string }>
}

export type InstallationPermissionLevel = 'read' | 'write' | 'admin'

export type InstallationPermissionsReport = {
  configured: boolean
  verified: boolean
  repoMatch: boolean
  appSlug?: string
  botLogin?: string
  suspended?: boolean
  repositorySelection?: string
  permissions?: Record<string, InstallationPermissionLevel>
  optedIn: {
    directLanding: boolean
    trainExecution: boolean
    independentReview: boolean
    repairAudit: boolean
  }
  capabilities: {
    directLanding: boolean
    trainExecution: boolean
    independentReview: boolean
    repairAudit: boolean
  }
  missingPermissions: string[]
  missingForTrainExecution: string[]
  missingForDirectLanding: string[]
  missingForReviewerAttestation: string[]
  error?: string
}

const allowedPermLevels = new Set<InstallationPermissionLevel>(['read', 'write', 'admin'])
const safePermKeyRe = /^[a-z][a-z0-9_]{0,47}$/

function sanitizePermissionsMap(raw: unknown): Record<string, InstallationPermissionLevel> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, InstallationPermissionLevel> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!safePermKeyRe.test(k)) continue
    if (typeof v === 'string' && allowedPermLevels.has(v as InstallationPermissionLevel)) {
      out[k] = v as InstallationPermissionLevel
    }
  }
  return out
}

const hasRead = (perms: Record<string, InstallationPermissionLevel>, key: string) =>
  perms[key] === 'read' || perms[key] === 'write' || perms[key] === 'admin'
const hasWrite = (perms: Record<string, InstallationPermissionLevel>, key: string) =>
  perms[key] === 'write' || perms[key] === 'admin'

// Strictly read-only live inspection of a GitHub App's actual installation permissions via App JWT.
// Never returns tokens, private keys, or filesystem paths. Fails closed on network/auth/mismatch errors.
export async function inspectInstallationPermissions(
  file: string | undefined,
  repo: string,
  send = fetch,
  options?: { appJwt?: () => Promise<string> },
): Promise<InstallationPermissionsReport> {
  const emptyOptedIn = {
    directLanding: false,
    trainExecution: false,
    independentReview: false,
    repairAudit: false,
  }
  const emptyCaps = { ...emptyOptedIn }
  if (!file) {
    return {
      configured: false,
      verified: false,
      repoMatch: false,
      optedIn: emptyOptedIn,
      capabilities: emptyCaps,
      missingPermissions: [],
      missingForTrainExecution: ['installation_file_not_configured'],
      missingForDirectLanding: ['installation_file_not_configured'],
      missingForReviewerAttestation: ['installation_file_not_configured'],
      error: 'installation_file_not_configured',
    }
  }
  let config: Settings
  let privateKey: string
  try {
    ;({ config, privateKey } = loadInstallation(file))
  } catch {
    return {
      configured: true,
      verified: false,
      repoMatch: false,
      optedIn: emptyOptedIn,
      capabilities: emptyCaps,
      missingPermissions: [],
      missingForTrainExecution: ['invalid_installation_config'],
      missingForDirectLanding: ['invalid_installation_config'],
      missingForReviewerAttestation: ['invalid_installation_config'],
      error: 'invalid_installation_config',
    }
  }
  const optedIn = {
    directLanding: Boolean(config.directLanding),
    trainExecution: Boolean(config.trainExecution),
    independentReview: Boolean(config.independentReview),
    repairAudit: Boolean(config.repairAudit),
  }
  const normalized = repo.toLowerCase()
  if (config.repo !== normalized) {
    return {
      configured: true,
      verified: false,
      repoMatch: false,
      optedIn,
      capabilities: emptyCaps,
      missingPermissions: [],
      missingForTrainExecution: ['installation_repo_mismatch'],
      missingForDirectLanding: ['installation_repo_mismatch'],
      missingForReviewerAttestation: ['installation_repo_mismatch'],
      error: 'installation_repo_mismatch',
    }
  }
  try {
    const jwt = options?.appJwt
      ? await options.appJwt()
      : (await createAppAuth({ appId: config.appId, privateKey })({ type: 'app' })).token
    const headers = {
      authorization: 'Bearer ' + jwt,
      'User-Agent': 'Bakery',
      Accept: 'application/vnd.github+json',
    }
    const [appRes, instRes] = await Promise.all([
      send(new URL('https://api.github.com/app'), {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      }),
      send(new URL('https://api.github.com/app/installations/' + config.installationId), {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      }),
    ])
    if (!appRes.ok || !instRes.ok) {
      return {
        configured: true,
        verified: false,
        repoMatch: true,
        optedIn,
        capabilities: emptyCaps,
        missingPermissions: [],
        missingForTrainExecution: ['installation_permissions_unverifiable'],
        missingForDirectLanding: ['installation_permissions_unverifiable'],
        missingForReviewerAttestation: ['installation_permissions_unverifiable'],
        error: `github_app_api_status_${!appRes.ok ? appRes.status : instRes.status}`,
      }
    }
    const appData = (await appRes.json()) as { slug?: unknown }
    const instData = (await instRes.json()) as {
      permissions?: unknown
      suspended_at?: unknown
      repository_selection?: unknown
    }
    const rawSlug = typeof appData.slug === 'string' ? appData.slug.trim() : ''
    const appSlug = /^[a-z0-9][a-z0-9-]{0,63}$/i.test(rawSlug) ? rawSlug : undefined
    const botLogin = appSlug ? `${appSlug}[bot]` : undefined
    const suspended = Boolean(instData.suspended_at)
    const permissions = sanitizePermissionsMap(instData.permissions)
    const repositorySelection =
      instData.repository_selection === 'selected' || instData.repository_selection === 'all'
        ? instData.repository_selection
        : 'unknown'

    const missingForDirectLanding: string[] = []
    if (!hasWrite(permissions, 'contents')) missingForDirectLanding.push('contents:write')
    if (!hasRead(permissions, 'metadata')) missingForDirectLanding.push('metadata:read')

    const missingForTrainExecution: string[] = []
    if (!hasWrite(permissions, 'contents')) missingForTrainExecution.push('contents:write')
    if (!hasWrite(permissions, 'pull_requests')) missingForTrainExecution.push('pull_requests:write')
    if (!hasRead(permissions, 'metadata')) missingForTrainExecution.push('metadata:read')

    const missingForReviewerAttestation: string[] = []
    if (!hasWrite(permissions, 'issues')) missingForReviewerAttestation.push('issues:write')
    if (!hasRead(permissions, 'pull_requests')) missingForReviewerAttestation.push('pull_requests:read')
    if (!hasRead(permissions, 'metadata')) missingForReviewerAttestation.push('metadata:read')

    const missingSet = new Set<string>()
    if (optedIn.directLanding) for (const p of missingForDirectLanding) missingSet.add(p)
    if (optedIn.trainExecution) for (const p of missingForTrainExecution) missingSet.add(p)
    if (optedIn.independentReview || optedIn.repairAudit) {
      for (const p of missingForReviewerAttestation) missingSet.add(p)
    }

    const capabilities = {
      directLanding: Boolean(optedIn.directLanding && !suspended && missingForDirectLanding.length === 0),
      trainExecution: Boolean(optedIn.trainExecution && !suspended && missingForTrainExecution.length === 0),
      independentReview: Boolean(
        optedIn.independentReview && !suspended && Boolean(botLogin) && missingForReviewerAttestation.length === 0,
      ),
      repairAudit: Boolean(
        optedIn.repairAudit && !suspended && Boolean(botLogin) && missingForReviewerAttestation.length === 0,
      ),
    }

    return {
      configured: true,
      verified: true,
      repoMatch: true,
      ...(appSlug ? { appSlug } : {}),
      ...(botLogin ? { botLogin } : {}),
      suspended,
      repositorySelection,
      permissions,
      optedIn,
      capabilities,
      missingPermissions: [...missingSet],
      missingForTrainExecution,
      missingForDirectLanding,
      missingForReviewerAttestation,
    }
  } catch {
    return {
      configured: true,
      verified: false,
      repoMatch: true,
      optedIn,
      capabilities: emptyCaps,
      missingPermissions: [],
      missingForTrainExecution: ['installation_permissions_unverifiable'],
      missingForDirectLanding: ['installation_permissions_unverifiable'],
      missingForReviewerAttestation: ['installation_permissions_unverifiable'],
      error: 'installation_permissions_unverifiable',
    }
  }
}

export type ReviewerAttestationLabel = 'queue: approved' | 'queue: repair'
const allowedReviewerLabels = new Set<string>(['queue: approved', 'queue: repair'])

export type ReviewerAttestor = {
  inspect: () => Promise<InstallationPermissionsReport>
  applyLabels: (number: number, labels: readonly ReviewerAttestationLabel[]) => Promise<{ labels: ReviewerAttestationLabel[] }>
}

// Strictly opt-in independent reviewer/auditor GitHub App client for applying ONLY `queue: approved`
// and/or `queue: repair` on a single repository after independent verification evidence is proven.
export function installationReviewerAttestor(
  file: string,
  repo: string,
  send = fetch,
  options?: { appJwt?: () => Promise<string>; installationToken?: () => Promise<string> },
): ReviewerAttestor {
  const { config, privateKey } = loadInstallation(file)
  const normalized = repo.toLowerCase()
  if (config.repo !== normalized || (!config.independentReview && !config.repairAudit)) {
    throw Error('Independent reviewer/auditor installation is not opted in for this repository.')
  }
  const grant = createAppAuth({ appId: config.appId, privateKey })
  const root = '/repos/' + normalized

  return {
    inspect: () => inspectInstallationPermissions(file, normalized, send, { appJwt: options?.appJwt }),
    async applyLabels(number, labels) {
      if (!Number.isSafeInteger(number) || number <= 0) throw Error('Invalid pull request number.')
      const unique = [...new Set(labels)]
      if (!unique.length) throw Error('At least one attestation label is required.')
      for (const label of unique) {
        if (!allowedReviewerLabels.has(label)) throw Error('Disallowed attestation label: ' + label)
        if (label === 'queue: approved' && !config.independentReview)
          throw Error('Reviewer installation is not opted in for independentReview (queue: approved).')
        if (label === 'queue: repair' && !config.repairAudit)
          throw Error('Reviewer installation is not opted in for repairAudit (queue: repair).')
      }
      const token = options?.installationToken
        ? await options.installationToken()
        : (
            await grant({
              type: 'installation',
              installationId: config.installationId,
              repositoryIds: [config.repositoryId],
              permissions: { issues: 'write', metadata: 'read' },
            })
          ).token
      const relPath = `/issues/${number}/labels`
      if (!/^\/issues\/[1-9][0-9]*\/labels$/.test(relPath)) throw Error('Disallowed attestation API path.')
      const res = await send(new URL('https://api.github.com' + root + relPath), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'User-Agent': 'Bakery',
          'Content-Type': 'application/json',
          Accept: 'application/vnd.github+json',
        },
        body: JSON.stringify({ labels: unique }),
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      })
      if (!res.ok) {
        let detail = ''
        try {
          const payload = (await res.json()) as { message?: string }
          if (payload?.message) detail = ': ' + payload.message
        } catch {
          // Ignore unreadable body.
        }
        throw Error(`GitHub reviewer attestation failed (${res.status})${detail}`)
      }
      return { labels: unique }
    },
  }
}

// Inspect whether an owner-only installation file opts into trainExecution without minting tokens or leaking secrets.
export function installationSupportsTrainExecution(file: string | undefined, repo: string): boolean {
  if (!file) return false
  try {
    const { config } = loadInstallation(file)
    return Boolean(config.trainExecution && config.repo === repo.toLowerCase())
  } catch {
    return false
  }
}

// Strictly opt-in single-repository train writer client requiring explicit `trainExecution: true` in the
// owner-only installation file. Mints short-lived tokens scoped solely to this repository's contents + PRs.
export function installationTrainWriter(file: string, repo: string, send = fetch): TrainPullWriter {
  const { config, privateKey } = loadInstallation(file)
  const normalized = repo.toLowerCase()
  if (!config.trainExecution || config.repo !== normalized)
    throw Error('Train execution installation is not opted in for this repository.')
  const grant = createAppAuth({ appId: config.appId, privateKey })
  const root = '/repos/' + normalized

  async function mintToken() {
    const { token } = await grant({
      type: 'installation',
      installationId: config.installationId,
      repositoryIds: [config.repositoryId],
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    })
    return token
  }

  async function mutate(method: 'POST' | 'PATCH' | 'PUT', relPath: string, body: Record<string, unknown>) {
    if (!/^\/pulls(?:\/[1-9][0-9]*(?:\/merge)?)?$/.test(relPath))
      throw Error('Disallowed train writer API path.')
    const token = await mintToken()
    const url = new URL('https://api.github.com' + root + relPath)
    const res = await send(url, {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        'User-Agent': 'Bakery',
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    })
    if (!res.ok) {
      let detail = ''
      try {
        const payload = (await res.json()) as { message?: string }
        if (payload?.message) detail = ': ' + payload.message
      } catch {
        // Ignore unreadable error body.
      }
      throw Error(`GitHub train writer request failed (${res.status})${detail}`)
    }
    return (await res.json()) as Record<string, unknown>
  }

  return {
    async gitEnv() {
      const token = await mintToken()
      const basic = Buffer.from('x-access-token:' + token, 'utf8').toString('base64')
      return {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
        GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + basic,
      }
    },
    async createPull({ title, body, head, base }) {
      const data = await mutate('POST', '/pulls', { title, body, head, base, draft: false })
      const number = Number(data.number)
      if (!Number.isSafeInteger(number) || number <= 0) throw Error('GitHub did not return a valid train PR number.')
      return { number, html_url: String(data.html_url ?? '') }
    },
    async closePull(number) {
      if (!Number.isSafeInteger(number) || number <= 0) throw Error('Invalid pull request number.')
      await mutate('PATCH', '/pulls/' + number, { state: 'closed' })
    },
    async mergePull(number, sha, mergeMethod, commitTitle) {
      if (!Number.isSafeInteger(number) || number <= 0) throw Error('Invalid pull request number.')
      if (!/^[0-9a-f]{40}$/i.test(sha)) throw Error('Invalid train head SHA.')
      const payload: Record<string, unknown> = { sha, merge_method: mergeMethod }
      if (mergeMethod === 'squash' && commitTitle?.trim()) payload.commit_title = commitTitle.trim()
      const data = await mutate('PUT', '/pulls/' + number + '/merge', payload)
      return { merged: Boolean(data.merged), sha: String(data.sha ?? '') }
    },
  }
}

export function installationReader(
  config: Settings,
  token: (refresh: boolean) => Promise<string>,
  send = fetch,
  options?: { retryDelaysMs?: readonly number[] },
) {
  const { repo, installationId, repositoryId, directLanding, trainExecution } = config
  const id = 'app-' + installationId + '-' + repositoryId
  const root = '/repos/' + repo
  const [owner, name] = repo.split('/')
  const prefix = 'query Bakery {repository(owner:"' + owner + '",name:"' + name + '"){'
  const retryDelays = options?.retryDelaysMs ?? defaultReadRetryDelaysMs
  return async (request: Request) => {
    if (request.repo && request.repo.toLowerCase() !== repo) throw Error('Outside the installation repository.')
    if (request.action === 'status')
      return {
        id,
        login: 'GitHub App',
        readOnly: true,
        ...(directLanding ? { directLanding: true } : {}),
        ...(trainExecution ? { trainExecution: true } : {}),
      }
    const { account, path, query, ...other } = request
    if (account !== id || !path || Object.keys(other).length) throw Error('Read-only installation.')
    const url = new URL('https://api.github.com/' + path)
    if (
      path === 'graphql'
        ? !query?.startsWith(prefix)
        : query !== undefined || !(url.pathname === root || url.pathname.startsWith(root + '/'))
    )
      throw Error('Outside the installation repository.')
    async function read(refresh: boolean) {
      let bearer: string
      try {
        bearer = await token(refresh)
      } catch (error) {
        if (isTransientHttpFetchError(error)) {
          throw new GitHubTransientError('GitHub App token endpoint temporarily unavailable. Safe to retry.')
        }
        throw Error('Could not authorize GitHub App installation.')
      }
      try {
        return await send(url, {
          headers: { authorization: 'Bearer ' + bearer, 'User-Agent': 'Bakery', 'Content-Type': 'application/json' },
          method: query ? 'POST' : 'GET',
          body: query ? JSON.stringify({ query }) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(30000),
        })
      } catch (error) {
        if (isTransientHttpFetchError(error)) {
          throw new GitHubTransientError('GitHub API connection interrupted. Safe to retry.')
        }
        throw error
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        let result = await read(false)
        if (result.status === 401) result = await read(true)
        if (transientHttpStatuses.has(result.status)) {
          const retryAfter = parseRetryAfterSeconds(result.headers) ?? 2
          await result.body?.cancel().catch(() => {})
          if (attempt < retryDelays.length) {
            await sleep(retryDelays[attempt])
            continue
          }
          throw new GitHubTransientError(
            'GitHub API temporarily unavailable (' + result.status + '). Safe to retry.',
            retryAfter,
          )
        }
        if (!result.ok) {
          if (result.status === 429 || result.status === 403) {
            const retryAfter = parseRetryAfterSeconds(result.headers)
            const remaining = result.headers?.get?.('x-ratelimit-remaining')
            let bodyText = ''
            try {
              if (typeof result.text === 'function') bodyText = await result.text()
            } catch {
              // Ignore unreadable response body.
            }
            if (
              result.status === 429 ||
              remaining === '0' ||
              retryAfter !== undefined ||
              /rate limit/i.test(bodyText)
            ) {
              throw new GitHubRateLimitError('GitHub API rate limit reached. Retry shortly.', retryAfter)
            }
          }
          throw Error('GitHub App request failed (' + result.status + ').')
        }
        try {
          return await result.json()
        } catch (error) {
          if (isTransientHttpFetchError(error)) {
            throw new GitHubTransientError('GitHub API response interrupted. Safe to retry.')
          }
          throw error
        }
      } catch (error) {
        if (error instanceof GitHubTransientError && attempt < retryDelays.length) {
          await sleep(retryDelays[attempt])
          continue
        }
        throw error
      }
    }
  }
}
