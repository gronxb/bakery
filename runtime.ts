import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const PROTOCOL_VERSION = 2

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

const FALLBACK_VERSION = '0.1.4'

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

const ENTRY_PATH = fileURLToPath(
  new URL(import.meta.url.endsWith('.js') ? './coordinator.js' : './coordinator.ts', import.meta.url),
)
const LOADED_VERSION = readPackageVersion()
const LOADED_STAMP = readFileStamp(ENTRY_PATH)

export type RuntimeInfo = {
  version: string
  protocolVersion: number
  staleSession: boolean
  reconnectHint?: string
}

export function runtimeStatus(
  entryPath: string = ENTRY_PATH,
  loadedStamp: FileStamp | null = LOADED_STAMP,
  version: string = LOADED_VERSION,
): RuntimeInfo {
  const current = readFileStamp(entryPath)
  const staleSession = Boolean(
    loadedStamp &&
      (!current ||
        current.ino !== loadedStamp.ino ||
        current.mtimeMs !== loadedStamp.mtimeMs ||
        current.size !== loadedStamp.size),
  )
  return {
    version,
    protocolVersion: PROTOCOL_VERSION,
    staleSession,
    ...(staleSession
      ? {
          reconnectHint:
            'Installed Bakery was upgraded after this session started. Reconnect the MCP session at a safe pause (0 active reservations or after confirming workers stopped) to load the latest protocol.',
        }
      : {}),
  }
}
