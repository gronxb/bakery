import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { auth, closeAuth } from '../auth.mjs'
import { issues } from '../github.mjs'
import { plan, repo } from './bake-native.mjs'

if (process.argv.length !== 3) throw Error('Usage: npm run dry-run -- <ledger.json>')
const { rows } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const dir = join(homedir(), 'Library', 'Application Support', 'Bakery Preview')
const file = join(dir, 'bake-native-plan.json')
const old = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
let report
try {
  const { id } = await auth('status')
  report = plan(rows, await issues(repo, id), old?.mapping)
} finally {
  closeAuth()
}
const output = JSON.stringify(report, null, 2) + '\n'
if (JSON.stringify(report) !== JSON.stringify(old)) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = file + '.' + process.pid
  writeFileSync(temp, output, { flag: 'wx', mode: 0o600 })
  renameSync(temp, file)
}
console.log(output)
