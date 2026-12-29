import { homedir } from 'node:os'
import { join } from 'node:path'

const base = process.platform === 'win32'
  ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  : join(homedir(), 'Library', 'Application Support')
export const dataDir = join(base, 'Bakery Preview')
