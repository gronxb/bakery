import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dataDir } from './paths.ts'

const cli = fileURLToPath(
  new URL(
    import.meta.url.endsWith('/Resources/Companion/setup.ts') ? '../../Helpers/bakery' : './dist/bakery',
    import.meta.url,
  ),
)
export const config = {
  mcpServers: {
    bakery:
      process.platform !== 'win32' && existsSync(cli)
        ? { command: cli, args: ['mcp'] }
        : { command: process.execPath, args: [fileURLToPath(new URL('./cli/main.ts', import.meta.url)), 'mcp'] },
  },
}
const marker = join(dataDir, 'coordinator-id')
export function coordinatorLabel() {
  if (!existsSync(marker)) return null
  const id = readFileSync(marker, 'utf8').trim()
  return /^[a-f0-9]{24}$/.test(id) ? 'bakery:coordinator:' + id : null
}
if (import.meta.main) {
  if (process.argv[2] === '--coordinator') {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    if (!existsSync(marker))
      writeFileSync(marker, randomUUID().replaceAll('-', '').slice(0, 24), { flag: 'wx', mode: 0o600 })
    console.log(coordinatorLabel())
  } else console.log(JSON.stringify(config, null, 2))
}

export function configuredFor(repo: string, account?: string) {
  if(!account) return false
  const setting=process.env.BAKERY_COORDINATOR
  if(setting!==undefined)return setting.toLowerCase()===repo
  const path=join(dataDir,'coordinator-repo')
  return existsSync(path) && readFileSync(path,'utf8').trim()===account+':'+repo
}
