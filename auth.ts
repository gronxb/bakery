import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const bundled = import.meta.url.endsWith('/Resources/Companion/auth.ts')
const authHelper = local(bundled ? '../../Helpers/BakeryAuth' : './dist/BakeryAuth')
const config = process.env.BAKERY_CLIENT_ID_FILE || local('./ios/App/GitHubClientID.txt')
const file = process.env.BAKERY_INSTALLATION_FILE
const machine = file === undefined ? null : (await import('./installation.ts')).installation(file)
let windows
if (!machine && process.platform === 'win32') {
  const { dataDir } = await import('./paths.ts')
  const { join } = await import('node:path')
  const { readFileSync, existsSync, mkdirSync } = await import('node:fs')
  const { windowsSession } = await import('./windows/auth.ts')
  const { AsyncEntry } = await import('@napi-rs/keyring')
  const id = existsSync(config) ? readFileSync(config, 'utf8').trim() : ''
  mkdirSync(dataDir, { recursive: true })
  windows = windowsSession(id, id && new AsyncEntry('dev.bakery.preview', id), fetch, join(dataDir, 'github.lock.sqlite'))
}
type HelperProcess = {
  stdin: { write: (chunk: string) => unknown; end: () => unknown; on: (event: string, listener: (...args: any[]) => void) => unknown }
  stdout: NodeJS.ReadableStream
  kill?: () => unknown
  once: (event: string, listener: (...args: any[]) => void) => unknown
}

export function createHelperClient(spawnHelper: () => HelperProcess) {
  let active: {
    child: HelperProcess
    pending: Map<number, { resolve: (value: any) => void; reject: (error: unknown) => void }>
    nextId: number
  } | null = null

  function rejectAll(
    conn: NonNullable<typeof active>,
    error: Error,
  ) {
    if (active === conn) active = null
    const entries = [...conn.pending.values()]
    conn.pending.clear()
    for (const { reject } of entries) reject(error)
  }

  function start() {
    const child = spawnHelper()
    const conn = {
      child,
      pending: new Map<number, { resolve: (value: any) => void; reject: (error: unknown) => void }>(),
      nextId: 1,
    }
    active = conn
    child.stdin.on('error', () => {
      rejectAll(conn, Error('GitHub helper connection closed.'))
    })
    createInterface({ input: child.stdout }).on('line', (line) => {
      let parsed: { id?: unknown; result?: unknown; failure?: unknown }
      try {
        const raw = JSON.parse(line)
        if (!raw || typeof raw !== 'object') throw Error('Non-object frame')
        parsed = raw
      } catch {
        rejectAll(conn, Error('Malformed response from GitHub helper.'))
        child.kill?.()
        return
      }
      const key =
        typeof parsed.id === 'number'
          ? parsed.id
          : conn.pending.size === 1
            ? conn.pending.keys().next().value
            : undefined
      if (key === undefined) {
        rejectAll(conn, Error('Unmatched response from GitHub helper.'))
        child.kill?.()
        return
      }
      const entry = conn.pending.get(key)
      if (!entry) return
      conn.pending.delete(key)
      try {
        if (typeof parsed.failure === 'string' && parsed.failure) throw Error(parsed.failure)
        if (typeof parsed.result !== 'string') throw Error('Invalid response from GitHub helper.')
        entry.resolve(JSON.parse(parsed.result))
      } catch (error) {
        entry.reject(error)
      }
    })
    child.once('error', () => {})
    child.once('close', () => {
      rejectAll(conn, Error('Build the macOS login helper with pnpm run build.'))
    })
    return conn
  }

  return {
    send(request: Record<string, unknown>) {
      const conn = active ?? start()
      const id = conn.nextId++
      return new Promise((resolve, reject) => {
        conn.pending.set(id, { resolve, reject })
        try {
          conn.child.stdin.write(JSON.stringify({ ...request, id }) + '\n')
        } catch (error) {
          conn.pending.delete(id)
          reject(error)
        }
      })
    },
    close() {
      const current = active
      active = null
      current?.child.stdin.end()
    },
  }
}

const helperClient = createHelperClient(() =>
  spawn(authHelper, [config], {
    stdio: ['pipe', 'pipe', 'inherit'],
  }),
)
function send(request) {
  if (machine) return machine(request)
  if (windows) return windows(request)
  return helperClient.send(request)
}
export const auth = (action, repo?: string) => send(repo ? { action, repo } : { action })
export const api = (account: string, path: string, query?: string) => send({ account, path, query })
export function createLabel(account: string, path: string, label: object) {
  if (!/^repos\/[\w-]+\/[\w.-]+(?:\/issues\/[1-9][0-9]*)?\/labels$/.test(path) || /\/\.{1,2}\//.test(path))
    throw Error('Invalid label path')
  return send({account, path, label: JSON.stringify(label)})
}
export function closeAuth() {
  helperClient.close()
}

export function removePriority(account:string,path:string,name:string) {
  if(!/^repos\/[\w-]+\/[\w.-]+\/issues\/[1-9][0-9]*\/labels$/.test(path) || /\/\.{1,2}\//.test(path) || !/^(priority[: -]+)?p[0-4]$/i.test(name)) throw Error('Invalid priority')
  return send({account,path,removePriority:name})
}

export function patchStatus(account: string, path: string, issueStatus: string) {
  if (!/^repos\/[\w-]+\/[\w.-]+\/issues\/[1-9][0-9]*$/.test(path) || /\/\.{1,2}\//.test(path))
    throw Error('Invalid issue path')
  return send({ account, path, issueStatus })
}

export function removeStage(account:string,path:string,name:string) {
  if(!/^repos\/[\w-]+\/[\w.-]+\/issues\/[1-9][0-9]*\/labels$/.test(path) || /\/\.{1,2}\//.test(path) ||
    !/^bakery:(ready|running|review|blocked|verify|train)$/.test(name)) throw Error('Invalid Bakery stage')
  return send({account,path,removeStage:name})
}
