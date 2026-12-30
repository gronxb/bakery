import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseCoordinatorUrl, postWorkerAction } from '../worker.ts'

const branchPattern = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/

export type WorkerUpgradeOps = {
  directory: string
  checkClean: () => Promise<boolean>
  currentSha: () => Promise<string>
  fetchAndFastForward: () => Promise<{ newSha: string; lockfileChanged: boolean }>
  installDeps: () => Promise<void>
  verifyHealth: () => Promise<void>
  resetToSha: (sha: string) => Promise<void>
}

export type WorkerUpgradeOutcome =
  | { status: 'up_to_date'; sha: string }
  | { status: 'upgraded'; previousSha: string; sha: string; reinstalledDeps: boolean }
  | { status: 'rolled_back'; previousSha: string; reason: string; rollbackHealthy: boolean }

// Safe git fast-forward upgrade for Windows/Linux worker checkouts with automatic rollback on failure.
export async function atomicWorkerUpgrade(ops: WorkerUpgradeOps): Promise<WorkerUpgradeOutcome> {
  if (!(await ops.checkClean()))
    throw Error('Refusing to upgrade a dirty worker checkout. Commit or stash local changes first.')

  const previousSha = await ops.currentSha()
  const { newSha, lockfileChanged } = await ops.fetchAndFastForward()
  if (newSha === previousSha) {
    await ops.verifyHealth()
    return { status: 'up_to_date', sha: previousSha }
  }

  try {
    if (lockfileChanged) await ops.installDeps()
    await ops.verifyHealth()
    return { status: 'upgraded', previousSha, sha: newSha, reinstalledDeps: lockfileChanged }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    let rollbackHealthy = false
    try {
      await ops.resetToSha(previousSha)
      if (lockfileChanged) await ops.installDeps()
      await ops.verifyHealth()
      rollbackHealthy = true
    } catch {
      rollbackHealthy = false
    }
    return { status: 'rolled_back', previousSha, reason, rollbackHealthy }
  }
}

function parseFlags(argv: string[]) {
  const out: { directory: string; branch: string; pool?: string; url?: string } = {
    directory: process.cwd(),
    branch: 'main',
    pool: process.env.BAKERY_WORKER_POOL,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--dir' && argv[i + 1]) out.directory = resolve(argv[++i])
    else if (arg === '--branch' && argv[i + 1]) out.branch = argv[++i]
    else if (arg === '--pool' && argv[i + 1]) out.pool = resolve(argv[++i])
    else if (arg === '--url' && argv[i + 1]) out.url = argv[++i]
    else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node windows/upgrade.ts [--dir PATH] [--branch main] [--pool PATH] [--url URL]',
          'Fast-forwards a Windows/Linux Bakery worker checkout, updates frozen dependencies if needed, verifies CLI/pool/coordinator health, and automatically rolls back to the prior commit on failure.',
        ].join('\n'),
      )
      process.exit(0)
    } else {
      throw Error('Unknown option: ' + arg)
    }
  }
  return out
}

async function runCli() {
  const opts = parseFlags(process.argv.slice(2))
  if (!branchPattern.test(opts.branch) || opts.branch.includes('..'))
    throw Error('Invalid branch name: ' + opts.branch)
  if (!existsSync(opts.directory)) throw Error('Worker directory not found: ' + opts.directory)
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: opts.directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim()
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const endpoint = opts.url ? parseCoordinatorUrl({ url: opts.url }) : undefined

  const outcome = await atomicWorkerUpgrade({
    directory: opts.directory,
    checkClean: async () => git('status', '--porcelain') === '',
    currentSha: async () => git('rev-parse', 'HEAD'),
    fetchAndFastForward: async () => {
      const before = git('rev-parse', 'HEAD')
      git('fetch', 'origin', opts.branch)
      const target = git('rev-parse', 'origin/' + opts.branch)
      if (target === before) return { newSha: before, lockfileChanged: false }
      const changed = git('diff', '--name-only', before, target).split(/\r?\n/)
      git('merge', '--ff-only', target)
      return { newSha: git('rev-parse', 'HEAD'), lockfileChanged: changed.includes('pnpm-lock.yaml') }
    },
    installDeps: async () => {
      execFileSync(pnpmCmd, ['install', '--frozen-lockfile'], {
        cwd: opts.directory,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      })
    },
    verifyHealth: async () => {
      execFileSync(process.execPath, ['cli/main.ts', '--help'], {
        cwd: opts.directory,
        stdio: 'pipe',
        timeout: 15000,
      })
      // Always validate the newly upgraded worker.ts on disk in a fresh child process (never pre-upgrade module cache).
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import { loadSlotPool, parseCoordinatorUrl, postWorkerAction } from './worker.ts';" +
            "if (typeof postWorkerAction !== 'function' || typeof parseCoordinatorUrl !== 'function') throw Error('Broken worker exports');" +
            'if (process.env.BAKERY_VERIFY_POOL) loadSlotPool(process.env.BAKERY_VERIFY_POOL);',
        ],
        {
          cwd: opts.directory,
          stdio: 'pipe',
          timeout: 15000,
          env: { ...process.env, ...(opts.pool ? { BAKERY_VERIFY_POOL: opts.pool } : {}) },
        },
      )
      if (endpoint) {
        const res = await postWorkerAction(fetch, endpoint, { 'Content-Type': 'application/json' }, '{}', {
          retryDelaysMs: [400, 800, 1600, 3000],
          timeoutMs: 12000,
        })
        if (res.status !== 400 && res.status !== 403)
          throw Error(`Unexpected coordinator health status HTTP ${res.status}`)
      }
    },
    resetToSha: async (sha: string) => {
      git('reset', '--hard', sha)
    },
  })

  console.log(JSON.stringify(outcome, null, 2))
  if (outcome.status === 'rolled_back') process.exitCode = 1
}

if (import.meta.main) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
