import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs'

const source = fileURLToPath(new URL('./skills/bakery-swarm', import.meta.url))
const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
export function skillInstalled(home = codexHome) {
  return existsSync(join(home, 'skills', 'bakery-swarm', 'SKILL.md'))
}
export function installSkill(home = codexHome) {
  const skills = join(home, 'skills')
  const target = join(skills, 'bakery-swarm')
  mkdirSync(skills, { recursive: true })
  try {
    symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (realpathSync(target) !== realpathSync(source))
      throw Error('A different bakery-swarm skill already exists. Nothing was replaced.')
  }
  return { installed: true }
}
