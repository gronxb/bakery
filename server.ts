import { cliInstall } from './cli/install.ts'
import { changeStatus, choices } from './src/issueStatus.ts'
import { forViewer } from './markdown.ts'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { auth, closeAuth, api, patchStatus } from './auth.ts'
import { coordinate, liveIssueOverlay, previewLimit } from './coordinator.ts'
import { confirm, isPriorityWriteEnabled, publishPriority } from './priority.ts'
import { repoPolicy } from './repoPolicy.ts'
import { config } from './setup.ts'
import { client, mcpStatus, setupMcp, skillStatus, setupSkill } from './integrations.ts'
import { database, execute } from './engine.ts'
import { openCoordinationDb, tailscaleIPv4 } from './fleet.ts'
import {
  DEFAULT_MOBILE_PORT,
  defaultHostName,
  mobileViewers,
  startMobileViewerHost,
  type MobileViewerHost,
  type PairingTicket,
} from './mobileHost.ts'
import { LAST_VIEW_KEY, normalizeLastView } from './src/lastView.ts'

const windows = process.platform === 'win32'
const host = '127.0.0.1:4387'
const inflightNext = new Map<string, Promise<unknown>>()
let mobileHost: MobileViewerHost | null = null
let mobileDb: ReturnType<typeof openCoordinationDb> | null = null
let activePairing: PairingTicket | null = null

function coordinationDb() {
  if (!mobileDb) mobileDb = openCoordinationDb()
  return mobileDb
}

async function stopMobileHost() {
  activePairing = null
  const current = mobileHost
  mobileHost = null
  if (current) {
    try {
      await current.close()
    } catch {
      // Ignore shutdown races.
    }
  }
}

function closeAll() {
  void stopMobileHost()
  try {
    mobileDb?.close()
  } catch {
    // Ignore close errors on exit.
  }
  mobileDb = null
  closeAuth()
}

function mobileStatusPayload() {
  const db = coordinationDb()
  const viewers = mobileViewers(db)
  const sessions = viewers.listSessions()
  if (activePairing && !viewers.isPairingActive(activePairing.code)) {
    activePairing = null
  }
  return {
    running: Boolean(mobileHost),
    port: mobileHost?.port ?? DEFAULT_MOBILE_PORT,
    hostName: mobileHost?.hostName ?? defaultHostName(),
    urls: mobileHost?.urls ?? [],
    pairing: activePairing
      ? {
          pairingUrl: activePairing.pairingUrl,
          expiresAt: activePairing.expiresAt,
          hostName: activePairing.hostName,
          ...(activePairing.repo ? { repo: activePairing.repo } : {}),
        }
      : null,
    sessions,
  }
}

async function ensureMobileHost() {
  const db = coordinationDb()
  if (!mobileHost) {
    const tsIp = await tailscaleIPv4()
    mobileHost = await startMobileViewerHost({
      db,
      port: Number(process.env.BAKERY_MOBILE_PORT) || DEFAULT_MOBILE_PORT,
      publicHost: process.env.BAKERY_PUBLIC_HOST,
      tailscaleIp: tsIp,
    })
  }
  return { db, host: mobileHost }
}
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json')
  if (req.headers.host !== host || req.headers.origin || req.headers['x-bakery'] !== 'preview') {
    return res.writeHead(403).end('{}')
  }
  try {
    const url = new URL(req.url, 'http://' + host)
    const action = url.pathname.slice(1)
    if (req.method === 'GET' && action === 'cli-status') return res.end(JSON.stringify(cliInstall(false)))
    if (req.method === 'GET' && action === 'skill-markdown')
      return res.end(
        JSON.stringify(await readFile(new URL('./skills/bakery-swarm/SKILL.md', import.meta.url), 'utf8')),
      )
    if (req.method === 'GET' && action === 'skill-status')
      return res.end(JSON.stringify(skillStatus(client(url.searchParams.get('client')))))
    if (req.method === 'GET' && action === 'mcp-status')
      return res.end(JSON.stringify({ status: await mcpStatus(client(url.searchParams.get('client'))) }))
    if (req.method === 'GET' && action === 'mcp-config') return res.end(JSON.stringify(config))
    if (req.method === 'GET' && action === 'mobile-host-status') {
      return res.end(JSON.stringify(mobileStatusPayload()))
    }
    if (req.method === 'GET' && action === 'last-view') {
      const requested = url.searchParams.get('account')
      const { id } = await auth('status')
      if (requested !== null && requested !== (id || 'public')) throw Error('Account changed. Reopen Bakery.')
      let saved: ReturnType<ReturnType<typeof database>['cached']>
      try {
        saved = database(id).cached(LAST_VIEW_KEY)
      } catch {
        saved = undefined
      }
      return res.end(
        JSON.stringify({
          view: normalizeLastView(saved?.data, true),
          initial: process.argv[2] || process.env.BAKERY_INITIAL_REPO || '',
        }),
      )
    }
    if (
      req.method === 'POST' &&
      [
        'update',
        'discard',
        'auth',
        'setup-mcp',
        'install-cli',
        'install-skill',
        'queue-priority',
        'issue-status',
        'last-view',
        'mobile-host-start',
        'mobile-host-pair',
        'mobile-host-revoke',
        'mobile-host-stop',
      ].includes(action) &&
      req.headers['content-type'] === 'application/json'
    ) {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (body.length > 4096) throw Error('Request too large')
      }
      if (action === 'last-view') {
        const input = JSON.parse(body)
        const { id } = await auth('status')
        if (input.account !== undefined && input.account !== (id || 'public'))
          throw Error('Account changed. Reopen Bakery.')
        const view = normalizeLastView(input, true)
        if (!view) throw Error('Invalid view.')
        database(id).remember(LAST_VIEW_KEY, Date.now(), view)
        return res.end(JSON.stringify({ view }))
      }
      if (action === 'install-cli') return res.end(JSON.stringify(cliInstall(true)))
      if (action === 'mobile-host-start') {
        await ensureMobileHost()
        return res.end(JSON.stringify(mobileStatusPayload()))
      }
      if (action === 'mobile-host-pair') {
        const input = body ? JSON.parse(body) : {}
        const repo = typeof input.repo === 'string' && input.repo.trim() ? input.repo.trim() : undefined
        const { db, host: activeHost } = await ensureMobileHost()
        activePairing = mobileViewers(db).createPairing({
          urls: activeHost.urls,
          hostName: activeHost.hostName,
          repo,
        })
        return res.end(JSON.stringify(mobileStatusPayload()))
      }
      if (action === 'mobile-host-revoke') {
        const input = JSON.parse(body)
        if (typeof input.sessionId !== 'string' || !input.sessionId.trim()) throw Error('Session ID required.')
        mobileViewers(coordinationDb()).revokeSession(input.sessionId)
        return res.end(JSON.stringify(mobileStatusPayload()))
      }
      if (action === 'mobile-host-stop') {
        await stopMobileHost()
        return res.end(JSON.stringify(mobileStatusPayload()))
      }
      if (action === 'issue-status') {
        const input = JSON.parse(body)
        const { account, repo, number, status } = input
        const normalized = typeof repo === 'string' ? repo.trim().toLowerCase() : ''
        if (
          !account ||
          (await auth('status')).id !== account ||
          !normalized ||
          !repoPolicy(normalized).statusWrite ||
          !Number.isSafeInteger(number) ||
          !choices.includes(status)
        )
          throw Error('Invalid status request.')
        if (!await confirm(status === 'Done' ? `Close GitHub sub-issue ${normalized} #${number} as completed?` : `Change GitHub sub-issue ${normalized} #${number} to ${status}?`)) throw Error('Change cancelled.')
        const issue = await changeStatus(
          { ...input, repo: normalized },
          (path) => api(account, path),
          (path, value) => patchStatus(account, path, value),
          { allowedRepos: [normalized] },
        )
        return res.end(JSON.stringify(issue))
      }
      if (action === 'queue-priority') return res.end(JSON.stringify(await publishPriority(JSON.parse(body))))
      if (action === 'setup-mcp')
        return res.end(JSON.stringify({ status: await setupMcp(client(JSON.parse(body).client)) }))
      if (action === 'install-skill')
        return res.end(JSON.stringify(setupSkill(client(JSON.parse(body).client))))
      if (action === 'auth') {
        const { method } = JSON.parse(body)
        if (method === 'open') {
          const url = 'https://github.com/login/device'
          if (windows) spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore' })
          else spawn('/usr/bin/open', [url], { stdio: 'ignore' })
          return res.end('{}')
        }
        if (!['status', 'start', 'poll', 'cancel', 'signOut'].includes(method)) throw Error('Invalid action')
        return res.end(JSON.stringify(await auth(method)))
      }
      return res.end(JSON.stringify(forViewer(await execute(action, JSON.parse(body)))))
    }
    if (req.method === 'GET' && action === 'next') {
      const repo = url.searchParams.get('repo')
      const account = url.searchParams.get('account')
      const mode = url.searchParams.get('mode') === 'cache' ? ('cache' as const) : undefined
      if (!repo || !account) throw Error('Missing repository or account')
      if (mode === 'cache') {
        const board = await coordinate('next', { repo, account, limit: previewLimit, mode: 'cache' })
        return res.end(JSON.stringify({ board, editable: false, cached: true }))
      }
      const key = account + ':' + repo.toLowerCase()
      let pending = inflightNext.get(key)
      if (!pending) {
        pending = coordinate('next', { repo, account, limit: previewLimit }).finally(() => {
          if (inflightNext.get(key) === pending) inflightNext.delete(key)
        })
        inflightNext.set(key, pending)
      }
      const board = await pending
      return res.end(
        JSON.stringify({ board, editable: account !== 'public' && isPriorityWriteEnabled(repo) }),
      )
    }
    if (req.method !== 'GET' || !['repos', 'search', 'get'].includes(action))
      throw Error('Unsupported operation')
    const params = Object.fromEntries(url.searchParams)
    const args = { ...params, number: Number(params.number), mode: params.mode }
    const raw = forViewer(await execute(action, args, args.mode))
    const result =
      raw && action === 'search' && Array.isArray(raw.data) && params.repo
        ? {
            ...raw,
            liveOverlay: liveIssueOverlay(params.repo),
            statusWrite: Boolean(repoPolicy(params.repo).statusWrite),
          }
        : raw
    res.end(
      JSON.stringify(
        result && action === 'repos' ? { ...result, initial: process.argv[2] || process.env.BAKERY_INITIAL_REPO } : result,
      ),
    )
  } catch (e) {
    res.writeHead(400).end(JSON.stringify({ error: e.message }))
  }
})
const bundled = import.meta.url.endsWith('/Resources/Companion/server.ts')
if (bundled) {
  process.stdout.on('error', () => {})
  server.on('error', () => {
    closeAll()
    process.exit(1)
  })
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent || parent === 1) {
      closeAll()
      server.close()
      process.exit(0)
    }
  }, 500)
  server.listen(4387, '127.0.0.1', () => process.stdout.write('R'))
} else {
  server.listen(4387, '127.0.0.1', () => {
    console.log('Bakery Preview listening on ' + host)
    const executable = windows ? 'windows/Bakery.exe' : 'Bakery.app/Contents/MacOS/Bakery'
    const app = spawn('dist/standalone/' + executable, [], { stdio: 'inherit' })
    app.on('exit', (code) => {
      closeAll()
      server.close()
      process.exitCode = code
    })
  })
}
