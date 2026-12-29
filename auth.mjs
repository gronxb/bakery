import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const local = (path) => fileURLToPath(new URL(path, import.meta.url))
let helper
const queue = []
function start() {
  helper = spawn(local('./dist/BakeryAuth'), [local('./ios/App/GitHubClientID.txt')], {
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
  if (!helper) start()
  return new Promise((resolve, reject) => {
    queue.push({ resolve, reject })
    helper.stdin.write(JSON.stringify(request) + '\n')
  })
}
export const auth = (action) => send({ action })
export const api = (account, path, query) => send({ account, path, query })
export function closeAuth() {
  helper?.stdin.end()
}
