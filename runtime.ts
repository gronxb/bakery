import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PROTOCOL_VERSION = 3

export type FileStamp = {
  ino: number
  mtimeMs: number
  size: number
}

export function readFileStamp(filePath: string): FileStamp | null {
  try {
    const stat = statSync(filePath)
    return { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return null
  }
}

const FALLBACK_VERSION = '0.1.5'
const EXT = import.meta.url.endsWith('.js') ? '.js' : '.ts'
const CORE_MODULES = [
  'coordinator',
  'delivery',
  'candidates',
  'direct',
  'landing',
  'queue',
  'lifecycle',
  'repoPolicy',
  'runtime',
  'swarm',
  'fleet',
  'train',
  'trainWriter',
  'mcp',
] as const

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    if (typeof pkg.version === 'string' && pkg.version) return pkg.version
  } catch {
    // Companion/package.json only contains {"type":"module"}; fall back to bundle Info.plist.
  }
  try {
    const plist = readFileSync(new URL('../../Info.plist', import.meta.url), 'utf8')
    const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)
    if (match?.[1]) return match[1].trim()
  } catch {
    // Fall back to embedded release version.
  }
  return FALLBACK_VERSION
}

export function computeBuildId(files: readonly string[]): string | null {
  const hash = createHash('sha256')
  let found = 0
  for (const file of files) {
    try {
      const content = readFileSync(file)
      hash.update(String(found) + ':' + content.length + ':')
      hash.update(content)
      found++
    } catch {
      return null
    }
  }
  return found > 0 ? hash.digest('hex').slice(0, 12) : null
}

const ENTRY_PATH = fileURLToPath(new URL('./coordinator' + EXT, import.meta.url))
const COMPANION_DIR = dirname(ENTRY_PATH)
const CORE_PATHS = CORE_MODULES.map((m) => join(COMPANION_DIR, m + EXT))
export const LOADED_VERSION = readPackageVersion()
const LOADED_STAMP = readFileStamp(ENTRY_PATH)
export const LOADED_BUILD_ID = computeBuildId(CORE_PATHS) ?? 'unknown'

export type RuntimeInfo = {
  version: string
  protocolVersion: number
  buildId: string
  installedBuildId: string | null
  staleSession: boolean
  reconnectHint?: string
}

export function runtimeStatus(
  entryPath: string = ENTRY_PATH,
  loadedStamp: FileStamp | null = LOADED_STAMP,
  version: string = LOADED_VERSION,
  options?: { loadedBuildId?: string; files?: readonly string[] },
): RuntimeInfo {
  const current = readFileStamp(entryPath)
  const files = options?.files ?? (entryPath === ENTRY_PATH ? CORE_PATHS : [entryPath])
  const installedBuildId = computeBuildId(files)
  const buildId =
    options?.loadedBuildId ??
    (entryPath === ENTRY_PATH
      ? LOADED_BUILD_ID
      : loadedStamp
        ? createHash('sha256')
            .update(`${loadedStamp.ino}:${loadedStamp.mtimeMs}:${loadedStamp.size}`)
            .digest('hex')
            .slice(0, 12)
        : 'unknown')
  const stampChanged = Boolean(
    loadedStamp &&
      (!current ||
        current.ino !== loadedStamp.ino ||
        current.mtimeMs !== loadedStamp.mtimeMs ||
        current.size !== loadedStamp.size),
  )
  const buildChanged = Boolean(
    (entryPath === ENTRY_PATH || options?.loadedBuildId) &&
      buildId !== 'unknown' &&
      (!installedBuildId || installedBuildId !== buildId),
  )
  const staleSession = stampChanged || buildChanged
  return {
    version,
    protocolVersion: PROTOCOL_VERSION,
    buildId,
    installedBuildId,
    staleSession,
    ...(staleSession
      ? {
          reconnectHint:
            `Installed Bakery build (${installedBuildId ?? 'missing'}) differs from loaded MCP session (${buildId}). Reconnect the MCP session at a safe pause (0 active reservations or after confirming workers stopped) before trusting check verdicts.`,
        }
      : {}),
  }
}
