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
let helper
const queue = []
function start() {
  helper = spawn(authHelper, [config], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  createInterface({ input: helper.stdout }).on('line', (line) => {
    const { resolve, reject } = queue.shift()
    try {
      const { result, failure } = JSON.parse(line)
      if (failure) throw Error(failure)
      resolve(JSON.parse(result))
    } catch (error) {
      reject(error)
    }
  })
  helper.once('error', () => {})
  helper.once('close', () => {
    helper = null
    for (const { reject } of queue.splice(0))
      reject(Error('Build the macOS login helper with pnpm run build.'))
  })
}
function send(request) {
  if (machine) return machine(request)
  if (windows) return windows(request)
  if (!helper) start()
  return new Promise((resolve, reject) => {
    queue.push({ resolve, reject })
    helper.stdin.write(JSON.stringify(request) + '\n')
  })
}
export const auth = (action, repo?: string) => send(repo ? { action, repo } : { action })
export const api = (account: string, path: string, query?: string) => send({ account, path, query })
export function createLabel(account: string, path: string, label: object) {
  if (!/^repos\/[\w-]+\/[\w.-]+(?:\/issues\/[1-9][0-9]*)?\/labels$/.test(path)) throw Error('Invalid label path')
  return send({account, path, label: JSON.stringify(label)})
}
export function closeAuth() {
  helper?.stdin.end()
}

export function removePriority(account:string,path:string,name:string) {
  if(!/^repos\/[\w-]+\/[\w.-]+\/issues\/[1-9][0-9]*\/labels$/.test(path) || !/^(priority[: -]+)?p[0-4]$/i.test(name)) throw Error('Invalid priority')
  return send({account,path,removePriority:name})
}

export function patchStatus(account: string, path: string, issueStatus: string) {
  return send({ account, path, issueStatus })
}

export function removeStage(account:string,path:string,name:string) {
  if(!/^repos\/gronxb\/bake-native\/issues\/[1-9][0-9]*\/labels$/.test(path) ||
    !/^bakery:(ready|running|review|blocked|verify|train)$/.test(name)) throw Error('Invalid Bakery stage')
  return send({account,path,removeStage:name})
}
