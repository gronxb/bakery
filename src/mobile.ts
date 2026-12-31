import { NativeModuleRegistry, Platform } from '@bake-native/core'
import { Linking } from '@bake-native/react'
import {
  firstReachableHostUrl,
  normalizeHostSession,
  parsePairingUrl,
  VIEWER_HEADER,
  VIEWER_HEADER_VALUE,
  type HostSession,
} from './hostPairing.ts'
import { changeStatus } from './issueStatus.ts'
import { LAST_VIEW_KEY, normalizeLastView } from './lastView.ts'
import { readMobile } from './mobileData.ts'

export const ios = Platform.OS === 'ios'

export class HostUnauthorizedError extends Error {
  status: number
  constructor(message: string, status = 401) {
    super(message)
    this.name = 'HostUnauthorizedError'
    this.status = status
  }
}

export type BakeryStorageBridge = {
  open(url: string): Promise<void>
  auth(action: string): Promise<string>
  issueStatus(path: string, account: string, status: string): Promise<string>
  github(path: string, account: string): Promise<string>
  read(key: string): Promise<string>
  write(key: string, value: string): Promise<void>
  clearPrefix?(prefix: string): Promise<void>
  hostSessionRead?(): Promise<string>
  hostSessionWrite?(value: string): Promise<void>
  consumePendingPairUrl?(): Promise<string>
}

const storage = () => NativeModuleRegistry.get<BakeryStorageBridge>('BakeryStore')

export const copyText = (text: string) =>
  NativeModuleRegistry.get<{ writeText(text: string): Promise<void> }>('Clipboard').writeText(text)

export const openLink = (url: string) => (ios ? storage().open(url) : Linking.openURL(url))

async function get(path: string) {
  const res = await fetch('https://api.github.com/' + path, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Bakery-Preview' },
  })
  if (!res.ok) throw Error('GitHub ' + res.status + ' · Check public access or rate limits')
  return res.json()
}

export async function auth(action: string) {
  if (!ios) return desktopRequest('auth', { method: action })
  return JSON.parse(await storage().auth(action))
}

export function mobileRequest(path: string, body: any, account: string | undefined) {
  const db = storage()
  const read = account ? async (route: string) => JSON.parse(await db.github(route, account)) : get
  if (path === 'issue-status' && account)
    return changeStatus(body, read, (route, status) => db.issueStatus(route, account, status))
  return readMobile(db, account, read, path, body)
}

export async function desktopRequest(path: string, body?: object) {
  const response = await fetch('http://127.0.0.1:4387/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Bakery': 'preview', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await response.json()
  if (!response.ok) throw Error(data.error)
  return data
}

export async function readHostSession(db: BakeryStorageBridge = storage()): Promise<HostSession | null> {
  if (!ios && db === storage()) return null
  try {
    const raw = await db.hostSessionRead?.()
    if (!raw) return null
    return normalizeHostSession(JSON.parse(raw))
  } catch {
    return null
  }
}

export async function saveHostSession(
  session: HostSession | null,
  db: BakeryStorageBridge = storage(),
): Promise<void> {
  await db.hostSessionWrite?.(session ? JSON.stringify(session) : '')
}

export async function consumePendingPairUrl(db: BakeryStorageBridge = storage()): Promise<string> {
  if (!ios && db === storage()) return ''
  try {
    return (await db.consumePendingPairUrl?.())?.trim() || ''
  } catch {
    return ''
  }
}

export async function clearHostCache(
  session: Pick<HostSession, 'sessionId'> | null,
  db: BakeryStorageBridge = storage(),
): Promise<void> {
  if (!session?.sessionId) return
  try {
    await db.clearPrefix?.('host:' + session.sessionId + ':')
  } catch {
    // Cache cleanup failure never prevents switching or disconnecting sessions.
  }
}

export async function disconnectHostSession(
  session: HostSession | null,
  db: BakeryStorageBridge = storage(),
): Promise<void> {
  await saveHostSession(null, db)
  await clearHostCache(session, db)
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort()
      reject(Error('Timed out reaching Bakery host.'))
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      fetchFn(url, controller ? { ...init, signal: controller.signal } : init),
      timeoutPromise,
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function pairWithHost(
  rawPairingUrl: string,
  options?: {
    deviceName?: string
    fetchFn?: typeof fetch
    db?: BakeryStorageBridge
    probeTimeoutMs?: number
    pairTimeoutMs?: number
  },
): Promise<HostSession> {
  const payload = parsePairingUrl(rawPairingUrl)
  const fetchFn = options?.fetchFn ?? fetch
  const probeTimeoutMs = options?.probeTimeoutMs ?? 3500
  const pairTimeoutMs = options?.pairTimeoutMs ?? 8000

  const winningUrl = await firstReachableHostUrl(payload.urls, async (candidate) => {
    const res = await fetchWithTimeout(
      candidate + '/viewer/health',
      { method: 'GET', headers: { Accept: 'application/json' } },
      probeTimeoutMs,
      fetchFn,
    )
    if (!res.ok) throw Error('Health check failed: HTTP ' + res.status)
    const data = await res.json()
    if (!data || data.service !== 'bakery-host' || data.ok !== true) {
      throw Error('Not a Bakery host.')
    }
  })

  const response = await fetchWithTimeout(
    winningUrl + '/viewer/pair',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        [VIEWER_HEADER]: VIEWER_HEADER_VALUE,
      },
      body: JSON.stringify({
        code: payload.code,
        deviceName: options?.deviceName || 'iPhone',
      }),
    },
    pairTimeoutMs,
    fetchFn,
  )
  let data: any
  try {
    data = await response.json()
  } catch {
    data = {}
  }
  if (!response.ok) {
    throw Error(data?.error || 'Could not pair with Bakery host (HTTP ' + response.status + ').')
  }

  const orderedUrls = [winningUrl, ...payload.urls.filter((u) => u !== winningUrl)]
  const session = normalizeHostSession({
    sessionId: data.sessionId,
    token: data.token,
    url: winningUrl,
    urls: orderedUrls,
    hostName: data.hostName || payload.hostName || 'Bakery Host',
    repo: data.repo || payload.repo,
    account: data.account,
    pairedAt: Date.now(),
  })
  if (!session) throw Error('Host returned an invalid viewer session.')

  const db = options?.db ?? (ios ? storage() : undefined)
  if (db) await saveHostSession(session, db)
  return session
}

function hostCacheKey(session: HostSession, action: string, query: string): string {
  const params = new URLSearchParams(query)
  params.delete('mode')
  params.delete('account')
  const sorted = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  return `host:${session.sessionId}:${action}${sorted ? '?' + sorted : ''}`
}

async function fetchHostJson(
  session: HostSession,
  route: string,
  options?: {
    fetchFn?: typeof fetch
    timeoutMs?: number
    onSessionUpdate?: (next: HostSession) => void
    db?: BakeryStorageBridge
  },
) {
  const fetchFn = options?.fetchFn ?? fetch
  const timeoutMs = options?.timeoutMs ?? 12000
  const call = async (baseUrl: string) => {
    const response = await fetchWithTimeout(
      baseUrl + '/viewer/' + route,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer ' + session.token,
          [VIEWER_HEADER]: VIEWER_HEADER_VALUE,
        },
      },
      timeoutMs,
      fetchFn,
    )
    let data: any
    try {
      data = await response.json()
    } catch {
      data = {}
    }
    if (response.status === 401) {
      throw new HostUnauthorizedError(
        data?.error || 'Host session unauthorized. Scan a new QR code to reconnect.',
        response.status,
      )
    }
    if (!response.ok) {
      throw Error(data?.error || 'Host returned HTTP ' + response.status)
    }
    return data
  }

  try {
    return await call(session.url)
  } catch (error) {
    if (error instanceof HostUnauthorizedError) throw error
    const alternatives = session.urls.filter((u) => u !== session.url)
    if (!alternatives.length) throw error
    const reachable = await firstReachableHostUrl(alternatives, async (candidate) => {
      const res = await fetchWithTimeout(
        candidate + '/viewer/health',
        { method: 'GET', headers: { Accept: 'application/json' } },
        3000,
        fetchFn,
      )
      if (!res.ok) throw Error('Unreachable')
    })
    const result = await call(reachable)
    const updated: HostSession = {
      ...session,
      url: reachable,
      urls: [reachable, ...session.urls.filter((u) => u !== reachable)],
    }
    const db = options?.db ?? (ios ? storage() : undefined)
    if (db) await saveHostSession(updated, db).catch(() => {})
    options?.onSessionUpdate?.(updated)
    return result
  }
}

export async function hostRequest(
  session: HostSession,
  path: string,
  body?: object,
  options?: {
    db?: BakeryStorageBridge
    fetchFn?: typeof fetch
    onSessionUpdate?: (next: HostSession) => void
  },
) {
  const db = options?.db ?? storage()
  const [action, rawQuery = ''] = path.split('?')
  const params = new URLSearchParams(rawQuery)
  const prefix = `host:${session.sessionId}:`

  if (action === 'last-view') {
    if (body) {
      const view = normalizeLastView(body, true)
      if (!view) throw Error('Invalid view.')
      await db.write(prefix + LAST_VIEW_KEY, JSON.stringify(view))
      return { view }
    }
    try {
      const saved = await db.read(prefix + LAST_VIEW_KEY)
      return {
        view: saved ? normalizeLastView(JSON.parse(saved), true) : null,
        initial: session.repo || '',
      }
    } catch {
      return { view: null, initial: session.repo || '' }
    }
  }

  if (body) {
    throw Error('Connected as a read-only mobile viewer. Make changes on the Bakery host.')
  }

  const cacheKey = hostCacheKey(session, action, rawQuery)
  const mode = params.get('mode')

  // For standard workspace lists/details (`repos`, `search`, `get`), `mode=cache` serves local SQLite
  // instantly while `mode=refresh` syncs from the host and updates the local offline cache.
  if (action !== 'next' && mode === 'cache') {
    const cached = await db.read(cacheKey)
    return cached ? JSON.parse(cached) : null
  }

  // For `next`, `mode=local` reads local SQLite instantly (offline/first paint), while `mode=cache`
  // hits the host's live local coordination.sqlite (0 GitHub API calls) and falls back to local SQLite offline.
  if (action === 'next' && mode === 'local') {
    const cached = await db.read(cacheKey)
    return cached ? JSON.parse(cached) : null
  }

  params.delete('account')
  const route = action + (params.toString() ? '?' + params.toString() : '')
  const timeoutMs = action === 'next' && mode === 'cache' ? 4000 : 12000
  try {
    const fresh = await fetchHostJson(session, route, { ...options, timeoutMs })
    if (fresh) {
      await db.write(cacheKey, JSON.stringify(fresh)).catch(() => {})
    }
    return fresh
  } catch (error) {
    if (error instanceof HostUnauthorizedError) throw error
    if (action === 'next' && mode === 'cache') {
      const cached = await db.read(cacheKey)
      if (cached) {
        const parsed = JSON.parse(cached)
        if (parsed?.board) return { ...parsed, board: { ...parsed.board, cached: true }, offline: true }
        return parsed
      }
    }
    throw error
  }
}
