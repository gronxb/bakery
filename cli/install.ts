import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const bundled = import.meta.url.endsWith('/Resources/Companion/cli/install.ts')
const entry = fileURLToPath(new URL(bundled ? '../../../Helpers/bakery' : './main.ts', import.meta.url))

export function cliInstall(install: boolean, home = homedir(), windows = process.platform === 'win32') {
  const dir = join(home, '.local', 'bin')
  const target = join(dir, windows ? 'bakery.cmd' : 'bakery')
  const command =
    '@echo off\r\n"' +
    process.execPath.replaceAll('%', '%%') +
    '" "' +
    entry.replaceAll('%', '%%') +
    '" %*\r\n'
  const status = () => {
    const stat = lstatSync(target, { throwIfNoEntry: false })
    if (!stat) return 'available'
    if (windows) return stat.isFile() && readFileSync(target, 'utf8') === command ? 'installed' : 'conflict'
    if (!stat.isSymbolicLink()) return 'conflict'
    try {
      return realpathSync(target) === realpathSync(entry) ? 'installed' : 'conflict'
    } catch {
      return 'conflict'
    }
  }
  if (install && status() === 'available') {
    mkdirSync(dir, { recursive: true })
    try {
      if (windows) writeFileSync(target, command, { flag: 'wx' })
      else symlinkSync(entry, target)
    } catch (error) {
      if (error.code !== 'EEXIST') throw Error('Could not install Bakery in your local bin directory.')
    }
  }
  return { status: status(), directory: windows ? '%USERPROFILE%\\.local\\bin' : '~/.local/bin' }
}
