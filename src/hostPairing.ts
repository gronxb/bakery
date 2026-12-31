// Shared pairing URL parsing, transport validation, and concurrent host reachability probing.
// Safe for Node, Hermes (iOS/Android), and Desktop bundles (no Node built-ins).

export const PAIRING_SCHEME = 'bakery://pair'
export const VIEWER_HEADER = 'X-Bakery-Viewer'
export const VIEWER_HEADER_VALUE = '1'
const REPO_PATTERN = /^[\w-]+\/[\w.-]+$/
const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

export type PairingPayload = {
  code: string
  urls: string[]
  repo?: string
  hostName?: string
}

export type HostSession = {
  sessionId: string
  token: string
  url: string
  urls: string[]
  hostName: string
  repo?: string
  account?: { id?: string; login?: string }
  pairedAt: number
}

export function isTailscaleIPv4Host(host: string): boolean {
  const parts = host.split('.').map(Number)
  return (
    parts.length === 4 &&
    parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    parts[0] === 100 &&
    parts[1] >= 64 &&
    parts[1] <= 127
  )
}

export function isPrivateLanIPv4Host(host: string): boolean {
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || !parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false
  if (parts[0] === 10) return true
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
  if (parts[0] === 192 && parts[1] === 168) return true
  return false
}

export function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]'
}

export function normalizeHostUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw Error('Invalid host URL.')
  }
  if (parsed.username || parsed.password) throw Error('Host URL cannot contain credentials.')
  if (parsed.search || parsed.hash) throw Error('Host URL cannot contain query parameters or fragments.')
  const pathname = parsed.pathname.replace(/\/+$/, '')
  if (pathname && pathname !== '') throw Error('Host URL must point to the host root.')
  const host = parsed.hostname.toLowerCase()
  if (parsed.protocol === 'https:') {
    return `${parsed.protocol}//${parsed.host}`
  }
  if (parsed.protocol === 'http:') {
    if (isLoopbackHost(host) || isTailscaleIPv4Host(host) || isPrivateLanIPv4Host(host)) {
      return `${parsed.protocol}//${parsed.host}`
    }
    throw Error('Plain HTTP is only allowed for loopback, Tailscale, or private LAN hosts. Use HTTPS for public hosts.')
  }
  throw Error('Host URL must use https:// or local http://.')
}

export function dedupeHostUrls(urls: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of urls) {
    const normalized = normalizeHostUrl(raw)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

export function buildPairingUrl(input: PairingPayload): string {
  const urls = dedupeHostUrls(input.urls)
  if (!urls.length) throw Error('At least one reachable host URL is required.')
  if (!PAIRING_CODE_PATTERN.test(input.code)) throw Error('Invalid pairing code.')
  if (input.repo && (!REPO_PATTERN.test(input.repo) || /\/\.{1,2}$/.test(input.repo))) {
    throw Error('Invalid repository slug.')
  }
  const params: string[] = []
  for (const u of urls) params.push('u=' + encodeURIComponent(u))
  params.push('c=' + encodeURIComponent(input.code))
  if (input.repo) params.push('r=' + encodeURIComponent(input.repo))
  if (input.hostName?.trim()) params.push('h=' + encodeURIComponent(input.hostName.trim().slice(0, 64)))
  return PAIRING_SCHEME + '?' + params.join('&')
}

export function parsePairingUrl(raw: string): PairingPayload {
  const trimmed = raw.trim()
  if (!trimmed.toLowerCase().startsWith(PAIRING_SCHEME + '?')) {
    throw Error('This is not a Bakery host pairing QR code.')
  }
  const query = trimmed.slice(PAIRING_SCHEME.length + 1)
  const urls: string[] = []
  let code = ''
  let repo: string | undefined
  let hostName: string | undefined
  for (const part of query.split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq)
    let value: string
    try {
      value = decodeURIComponent(part.slice(eq + 1))
    } catch {
      throw Error('Malformed Bakery pairing link.')
    }
    if (key === 'u') urls.push(value)
    else if (key === 'c') code = value
    else if (key === 'r' && value) repo = value
    else if (key === 'h' && value) hostName = value.slice(0, 64)
  }
  if (!code || !PAIRING_CODE_PATTERN.test(code)) throw Error('Missing or invalid pairing code.')
  if (!urls.length) throw Error('Pairing QR has no host address.')
  const validUrls: string[] = []
  for (const candidate of urls) {
    try {
      const normalized = normalizeHostUrl(candidate)
      if (!validUrls.includes(normalized)) validUrls.push(normalized)
    } catch {
      // Skip unsupported individual candidates only if another valid candidate exists.
    }
  }
  if (!validUrls.length) {
    throw Error('Pairing QR has no allowed host address (use HTTPS, Tailscale, or local network).')
  }
  if (repo && (!REPO_PATTERN.test(repo) || /\/\.{1,2}$/.test(repo))) {
    throw Error('Pairing QR contains an invalid repository name.')
  }
  return { code, urls: validUrls, ...(repo ? { repo } : {}), ...(hostName ? { hostName } : {}) }
}

export function isPreferredHostUrl(raw: string): boolean {
  const parsed = new URL(raw)
  if (parsed.protocol === 'https:') return true
  const host = parsed.hostname.toLowerCase()
  return isLoopbackHost(host) || isTailscaleIPv4Host(host)
}

// Probe without redeeming the one-time pairing code: only the winning reachable address receives POST /viewer/pair.
// Encrypted / trusted transports (HTTPS, Tailscale, loopback) are tried first so plaintext LAN Wi-Fi
// never beats an encrypted tunnel when both are reachable.
export async function firstReachableHostUrl(
  urls: readonly string[],
  probe: (url: string) => Promise<void>,
): Promise<string> {
  if (!urls.length) throw Error('No host URLs to probe.')
  const race = (group: readonly string[]) =>
    Promise.any(
      group.map(async (url) => {
        await probe(url)
        return url
      }),
    )
  const preferred: string[] = []
  const lanFallback: string[] = []
  for (const url of urls) {
    if (isPreferredHostUrl(url)) preferred.push(url)
    else lanFallback.push(url)
  }
  try {
    if (preferred.length) {
      try {
        return await race(preferred)
      } catch {
        if (lanFallback.length) return await race(lanFallback)
        throw Error('unreachable')
      }
    }
    return await race(lanFallback)
  } catch {
    throw Error('Could not reach the Bakery host. Check Wi-Fi, Tailscale, or HTTPS connectivity.')
  }
}

export function normalizeHostSession(value: unknown): HostSession | null {
  if (!value || typeof value !== 'object') return null
  const input = value as Record<string, unknown>
  if (
    typeof input.sessionId !== 'string' ||
    !input.sessionId.trim() ||
    typeof input.token !== 'string' ||
    !input.token.startsWith('bkv_') ||
    typeof input.url !== 'string' ||
    typeof input.hostName !== 'string'
  ) {
    return null
  }
  let url: string
  try {
    url = normalizeHostUrl(input.url)
  } catch {
    return null
  }
  const rawUrls = Array.isArray(input.urls) ? input.urls.filter((u): u is string => typeof u === 'string') : [url]
  const urls: string[] = [url]
  for (const candidate of rawUrls) {
    try {
      const normalized = normalizeHostUrl(candidate)
      if (!urls.includes(normalized)) urls.push(normalized)
    } catch {
      // Ignore invalid stale candidates.
    }
  }
  const repo =
    typeof input.repo === 'string' && REPO_PATTERN.test(input.repo) && !/\/\.{1,2}$/.test(input.repo)
      ? input.repo
      : undefined
  const accountObj =
    input.account && typeof input.account === 'object'
      ? (input.account as { id?: unknown; login?: unknown })
      : undefined
  const account =
    accountObj && (typeof accountObj.id === 'string' || typeof accountObj.login === 'string')
      ? {
          ...(typeof accountObj.id === 'string' ? { id: accountObj.id } : {}),
          ...(typeof accountObj.login === 'string' ? { login: accountObj.login } : {}),
        }
      : undefined
  return {
    sessionId: input.sessionId,
    token: input.token,
    url,
    urls,
    hostName: input.hostName.trim() || 'Bakery host',
    ...(repo ? { repo } : {}),
    ...(account ? { account } : {}),
    pairedAt: typeof input.pairedAt === 'number' && Number.isFinite(input.pairedAt) ? input.pairedAt : Date.now(),
  }
}
