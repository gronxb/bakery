import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'
import { installSkill, skillInstalled } from './skill.ts'
import { config } from './setup.ts'

const bakery = config.mcpServers.bakery
const run = promisify(execFile)
const home = homedir()
const path = [
  process.env.PATH,
  dirname(process.execPath),
  join(home, '.local/bin'),
  join(home, '.local/share/mise/shims'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]
  .filter(Boolean)
  .join(delimiter)

const clients = {
  codex: { cli: 'codex', home: process.env.CODEX_HOME || join(home, '.codex') },
  claude: { cli: 'claude', home: process.env.CLAUDE_CONFIG_DIR || join(home, '.claude') },
  antigravity: { cli: 'agy', home: join(home, '.gemini/config') },
}
type Client = keyof typeof clients

export function client(value: unknown): Client {
  if (typeof value !== 'string' || !Object.hasOwn(clients, value)) throw Error('Choose a supported client.')
  return value as Client
}

export function skillStatus(id: Client) {
  return { installed: skillInstalled(clients[id].home) }
}

export function setupSkill(id: Client) {
  return installSkill(clients[id].home)
}

function cli(id: Client, ...args: string[]) {
  return run(clients[id].cli, ['mcp', ...args], {
    cwd: home,
    timeout: 8000,
    env: { ...process.env, PATH: path },
  })
}

function check(entry: { disabled?: boolean; command: string; args: string[] }) {
  return !entry.disabled &&
    entry.command === bakery.command &&
    Array.isArray(entry.args) && entry.args.length === bakery.args.length &&
    bakery.args.every((arg, i) => entry.args[i] === arg)
    ? 'configured'
    : 'conflict'
}

export async function mcpStatus(id: Client) {
  try {
    if (id === 'codex') {
      const { stdout } = await cli(id, 'get', 'bakery', '--json')
      const { enabled, transport } = JSON.parse(stdout)
      return enabled && transport?.type === 'stdio' ? check(transport) : 'conflict'
    }
    const file =
      id === 'antigravity'
        ? join(clients[id].home, 'mcp_config.json')
        : join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json')
    const raw = readFileSync(file, 'utf8').trim()
    const entries = raw && JSON.parse(raw).mcpServers
    return entries && Object.hasOwn(entries, 'bakery') ? check(entries.bakery) : 'available'
  } catch (e) {
    if (e.code === 'ENOENT') return id === 'codex' ? 'unavailable' : 'available'
    if (e.stderr?.trim().endsWith("Error: No MCP server named 'bakery' found.")) return 'available'
    throw Error('Could not check the MCP configuration. Check your client settings.')
  }
}

const installing = new Map<Client, Promise<string>>()
async function register(id: Client) {
  const status = await mcpStatus(id)
  if (status !== 'available') return status
  try {
    const args =
      id === 'claude' ? ['--scope', 'user', 'bakery', '--'] : id === 'codex' ? ['bakery', '--'] : ['bakery']
    await cli(id, 'add', ...args, bakery.command, ...bakery.args)
  } catch (e) {
    if (e.code === 'ENOENT') return 'unavailable'
    throw Error('Could not register Bakery. Check your MCP client settings.')
  }
  return mcpStatus(id)
}

export function setupMcp(id: Client) {
  if (!installing.has(id))
    installing.set(
      id,
      register(id).finally(() => installing.delete(id)),
    )
  return installing.get(id)
}
