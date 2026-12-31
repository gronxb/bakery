import { z } from 'zod'
import { readFileSync, existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { dataDir } from './paths.ts'
import { repoPolicy } from './repoPolicy.ts'
import { repository } from './github.ts'
import { api, auth, createLabel, removePriority } from './auth.ts'
import { inventory } from './labels.ts'

const localConfig = join(dataDir, 'priority-repo')
export function isPriorityWriteEnabled(repo: string): boolean {
  const normalized = repo.trim().toLowerCase()
  if (!normalized) return false
  if (repoPolicy(normalized).priorityWrite) return true
  if (existsSync(localConfig)) {
    const allowed = readFileSync(localConfig, 'utf8')
      .split(/[\r\n,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    if (allowed.includes(normalized)) return true
  }
  return false
}
const priority = /^P[0-4]$/
const input = z
  .object({
    account: z.string().min(1),
    repo: z.string().toLowerCase(),
    number: z.number().int().positive(),
    revision: z.string().min(1),
    previous: z
      .string()
      .regex(/^(priority[: -]+)?p[0-4]( \/ (priority[: -]+)?p[0-4])?$/i)
      .nullable(),
    priority: z.string().regex(priority).nullable(),
  })
  .strict()
type Issue = {
  state: string
  updated_at: string
  pull_request?: object
  repository_url: string
  number: number
  labels: { name: string }[]
}
type Client = {
  get: (path: string) => Promise<Issue>
  names: () => Promise<Set<string>>
  add: (path: string, body: object) => Promise<unknown>
  remove: (path: string, name: string) => Promise<unknown>
  confirm: (message: string) => Promise<boolean>
}
export async function confirm(message: string) {
  const run = promisify(execFile)
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/bin/osascript', [
      '-e',
      'on run argv',
      '-e',
      'display dialog (item 1 of argv) with title "Bakery" buttons {"Cancel", "Update GitHub"} default button 1',
      '-e',
      'end run',
      message,
    ])
    return stdout.trim() === 'button returned:Update GitHub'
  }
  if (process.platform !== 'win32') return false
  const { stdout } = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      'Add-Type -AssemblyName PresentationFramework; [Windows.MessageBox]::Show($env:BAKERY_MESSAGE,"Bakery","YesNo","Question","No")',
    ],
    { env: { ...process.env, BAKERY_MESSAGE: message } },
  )
  return stdout.trim() === 'Yes'
}
export async function publishPriority(raw: unknown) {
  const { account, repo } = input.parse(raw)
  if (!account || (await auth('status')).id !== account) throw Error('Sign in again.')
  const get = (path: string) => api(account, path)
  return updatePriority(raw, isPriorityWriteEnabled(repo) ? repo : '', {
    get,
    confirm,
    names: () => inventory(repo, get),
    add: (path, body) => createLabel(account, path, body),
    remove: (path, name) => removePriority(account, path, name),
  })
}
const busy = new Set<string>()
export async function updatePriority(raw: unknown, allowed: string, client: Client) {
  const { repo, number, revision, previous, priority } = input.parse(raw)
  repository(repo)
  if (repo !== allowed) throw Error('Priority editing is disabled for this repository.')
  const path = 'repos/' + repo + '/issues/' + number
  if (busy.has(path)) throw Error('This issue is already being updated.')
  busy.add(path)
  try {
    const read = async () => {
      const issue = await client.get(path)
      if (
        issue.pull_request ||
        issue.number !== number ||
        issue.state !== 'open' ||
        issue.repository_url.toLowerCase() !== 'https://api.github.com/repos/' + repo
      )
        throw Error('Refresh the open issue.')
      const labels = issue.labels.map((l) => l.name).filter((n) => /^(priority[: -]+)?p[0-4]$/i.test(n))
      return { revision: issue.updated_at, labels }
    }
    if (
      !(await client.confirm(
        `Update GitHub priority for ${repo} #${number}?\n${previous || 'None'} → ${priority || 'None'}`,
      ))
    )
      return { cancelled: true }
    const names = priority ? await client.names() : new Set<string>()
    const current = await read()
    if (current.labels.length <= 1 && (current.labels[0]?.slice(-2).toUpperCase() ?? null) === priority)
      return { changed: false }
    const expected = previous?.split(' / ') ?? []
    if (
      current.revision !== revision ||
      expected.length !== current.labels.length ||
      !current.labels.every((label) => expected.includes(label))
    )
      throw Error('Priority changed. Refresh the queue.')
    const pathLabels = path + '/labels'
    const recovering = current.labels.length === 2
    const keep = current.labels.find((name) => name.slice(-2).toUpperCase() === priority)
    if (recovering && !keep) throw Error('Choose one of the two existing priorities to resolve the conflict.')
    const remove = recovering ? current.labels.find((name) => name !== keep) : previous
    if (priority && !recovering) {
      if (!names.has(priority.toLowerCase()))
        await client.add('repos/' + repo + '/labels', {
          name: priority,
          color: ['CF424A', 'E87732', 'D4A72C', '5285CD', '9397A0'][Number(priority[1])],
        })
      await client.add(pathLabels, { labels: [priority] })
    }
    if (remove) {
      const { labels } = await read()
      if (
        !labels.includes(remove) ||
        labels.length !== (priority ? 2 : 1) ||
        (priority && !labels.some((n) => n === keep || n.toUpperCase() === priority))
      )
        throw Error('Priority changed. Review the labels on GitHub.')
      await client.remove(pathLabels, remove)
    }
    const { labels } = await read()
    if (labels.length !== (priority ? 1 : 0) || (priority && labels[0].slice(-2).toUpperCase() !== priority))
      throw Error('Check priority labels on GitHub.')
    return { changed: true }
  } finally {
    busy.delete(path)
  }
}
