import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './paths.ts'

export function agentId(name: string, dir = dataDir) {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw Error('Use a short lowercase agent name.')
  const folder = join(dir, 'agents')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = join(folder, name)
  try {
    writeFileSync(file, randomUUID(), { mode: 0o600, flag: 'wx' })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
  const id = readFileSync(file, 'utf8').trim()
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Check the saved agent identity.')
  return name + '@' + id
}
