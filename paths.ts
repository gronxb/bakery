import { homedir } from 'node:os'
import { join } from 'node:path'

const base = process.platform === 'win32'
  ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  : process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support')
    : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
export const dataDir = join(base, 'Bakery Preview')
