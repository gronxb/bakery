import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs'

export const bundledSkills = ['bakery-swarm', 'bakery-triage'] as const
const sources = Object.fromEntries(
  bundledSkills.map((name) => [name, fileURLToPath(new URL('./skills/' + name, import.meta.url))]),
) as Record<(typeof bundledSkills)[number], string>
const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')

export function skillInstalled(home = codexHome) {
  return bundledSkills.every((name) => existsSync(join(home, 'skills', name, 'SKILL.md')))
}

export function installSkill(home = codexHome) {
  const skills = join(home, 'skills')
  mkdirSync(skills, { recursive: true })
  // Preflight every skill before writing so a conflict never leaves a partial install.
  for (const name of bundledSkills) {
    const target = join(skills, name)
    if (existsSync(target) && realpathSync(target) !== realpathSync(sources[name]))
      throw Error(`A different ${name} skill already exists. Nothing was replaced.`)
  }
  for (const name of bundledSkills) {
    const target = join(skills, name)
    try {
      symlinkSync(sources[name], target, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (realpathSync(target) !== realpathSync(sources[name]))
        throw Error(`A different ${name} skill already exists. Nothing was replaced.`)
    }
  }
  return { installed: true, skills: [...bundledSkills] }
}
