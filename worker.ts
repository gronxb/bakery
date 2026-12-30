import { lstatSync, readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { z } from 'zod'

export const slotPattern = /^[a-z0-9][a-z0-9_-]{0,31}@[a-f0-9-]{36}$/

const requestId = z.string().uuid()
const stopped = z.literal(true)
const fence = z.string().uuid()
const head = z.string().regex(/^[a-f0-9]{40}$/)
const number = z.number().int().positive()
const revision = z.string().min(1)

export const workerActions = {
  work: z.strictObject({ requestId }),
  take: z.strictObject({ requestId }),
  release: z.strictObject({ number, fence, stopped }),
  renew: z.strictObject({ number, revision, fence }),
  recover: z.strictObject({ requestId, kind: z.literal('issue'), stopped }),
  candidate_submit: z.strictObject({ number, revision, fence, base: head, head, stopped }),
  candidate_withdraw: z.strictObject({ candidate: requestId, stopped }),
  candidate_take: z.strictObject({ requestId }),
  candidate_recover: z.strictObject({ requestId, stopped }),
  candidate_report: z.strictObject({
    fence,
    head,
    verdict: z.enum(['pass', 'blocked', 'released']),
    count: z.number().int().nonnegative(),
    evidence: z.string().trim().min(1).max(4000),
    stopped,
  }),
} as const

export type WorkerAction = keyof typeof workerActions
export const workerActionList = Object.keys(workerActions) as [WorkerAction, ...WorkerAction[]]
export const builderActions = new Set<WorkerAction>([
  'take',
  'release',
  'renew',
  'recover',
  'candidate_submit',
  'candidate_withdraw',
])
export const verifierActions = new Set<WorkerAction>([
  'candidate_take',
  'candidate_recover',
  'candidate_report',
])

export function isTailscaleIPv4(ip: string) {
  if (!isIPv4(ip)) return false
  const parts = ip.split('.').map(Number)
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

export function isLoopbackHost(host: string) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

export function parseCoordinatorUrl(input: { url?: string; host?: string; port?: number }) {
  const raw = input.url ?? (input.host ? `http://${input.host}:${input.port ?? 4388}/worker` : '')
  if (!raw) throw Error('Provide --url (https, loopback, or Tailscale) or --host.')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw Error('Invalid coordinator URL.')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw Error('Coordinator URL must not include credentials, query or fragment.')
  if (parsed.pathname === '' || parsed.pathname === '/') parsed.pathname = '/worker'
  if (parsed.pathname !== '/worker') throw Error('Coordinator URL path must be /worker.')
  if (parsed.protocol === 'https:') return parsed.toString()
  if (parsed.protocol === 'http:') {
    if (isLoopbackHost(parsed.hostname) || isTailscaleIPv4(parsed.hostname)) return parsed.toString()
    throw Error('Plain HTTP is only allowed on loopback (127.0.0.1/[::1]) or Tailscale IPv4. Use https:// otherwise.')
  }
  throw Error('Coordinator URL must use https://, loopback http://, or Tailscale http://.')
}

export function readWorkerToken(tokenFile?: string, env: NodeJS.ProcessEnv = process.env) {
  if (tokenFile) {
    const info = lstatSync(tokenFile)
    if (!info.isFile()) throw Error('Token file must be a regular file.')
    const token = readFileSync(tokenFile, 'utf8').trim()
    if (!token) throw Error('Token file is empty.')
    return token
  }
  const fromEnv = env.BAKERY_WORKER_TOKEN?.trim()
  return fromEnv || undefined
}

export const workerActionDescriptions: Record<WorkerAction, string> = {
  work: 'Unified pull-loop step: assigns the highest-leverage verification check first (unblocking main), or an independent ready issue when verification is caught up. Reuse requestId UUID on retry.',
  take: 'Reserve one independent ready issue for this worker slot. Reuse the same requestId UUID on retry.',
  release: 'Release your active issue reservation only after stopping work (stopped: true).',
  renew: 'Renew an active issue reservation with its current fence and GitHub revision.',
  recover: 'Release a lost issue reservation by its original requestId after confirming the worker stopped.',
  candidate_submit: 'Hand off one linear, scoped commit built on an ancestor of target. No PR or merge.',
  candidate_withdraw: 'Withdraw your own unmerged candidate after all active checks stop.',
  candidate_take: 'Reserve one independent exact-commit verification check. Returns candidate ref, parent, head, issue number and scope.',
  candidate_recover: 'Release a lost candidate verification check by its original requestId after confirming stop.',
  candidate_report: 'Report verification evidence for the exact tested candidate SHA after stopping. Pass requires count > 0.',
}

// A remote worker never opens a local coordinator database, keyring or GitHub App key.
export async function worker(options: {
  url?: string
  host?: string
  port?: number
  slot?: string
  tokenFile?: string
  fetchImpl?: typeof fetch
}) {
  const endpoint = parseCoordinatorUrl(options)
  const slot = options.slot ?? process.env.BAKERY_WORKER_SLOT
  if (!slot || !slotPattern.test(slot)) throw Error('Provide a valid worker --slot or BAKERY_WORKER_SLOT.')
  const token = readWorkerToken(options.tokenFile)
  const send = options.fetchImpl ?? fetch
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
  const server = new McpServer(
    { name: 'bakery-worker', version: '0.1.2' },
    {
      instructions:
        'Remote Bakery worker connected to a designated coordinator. Reuse the same requestId UUID on retries. Pass stopped: true only after stopping work. Never attempt to merge or push the default branch.',
    },
  )
  for (const action of workerActionList) {
    server.registerTool(
      'bakery_' + action,
      {
        description: workerActionDescriptions[action],
        inputSchema: workerActions[action].shape,
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (token) headers.Authorization = 'Bearer ' + token
        const response = await send(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({ slot, action, args }),
          redirect: 'error',
          signal: AbortSignal.timeout(120000),
        })
        return { isError: !response.ok, content: [{ type: 'text' as const, text: await response.text() }] }
      },
    )
  }
  await server.connect(new StdioServerTransport())
}
