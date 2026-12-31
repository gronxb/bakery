import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { dataDir } from '../paths.ts'

export type UpgradeOps = {
  appPath: string
  openGui: boolean
  drainPublishing: () => Promise<void>
  stage: () => Promise<string>
  isGuiRunning: () => Promise<boolean>
  stopGui: () => Promise<void>
  restartDaemons: () => Promise<void>
  startGui: () => Promise<void>
  verifyHealth: (input: { guiExpected: boolean }) => Promise<void>
  movePath?: (from: string, to: string) => void
  removePath?: (target: string) => void
}

export type UpgradeOutcome =
  | { status: 'upgraded'; appPath: string; guiReopened: boolean }
  | { status: 'rolled_back'; appPath: string; reason: string; rollbackHealthy: boolean }

export function hasPublishingBatch(dbPath = join(dataDir, 'coordination.sqlite')): boolean {
  if (!existsSync(dbPath)) return false
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=5000')
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='candidate_batches'")
      .get()
    if (!table) return false
    const row = db
      .prepare("SELECT count(*) AS n FROM candidate_batches WHERE json_extract(payload,'$.state')='publishing'")
      .get() as { n: number }
    return Number(row?.n ?? 0) > 0
  } finally {
    db.close()
  }
}

export async function waitForPublishDrain(options?: {
  dbPath?: string
  timeoutMs?: number
  pollMs?: number
  check?: () => boolean
}) {
  const timeoutMs = options?.timeoutMs ?? 30000
  const pollMs = options?.pollMs ?? 500
  const check = options?.check ?? (() => hasPublishingBatch(options?.dbPath))
  const deadline = Date.now() + timeoutMs
  while (check()) {
    if (Date.now() >= deadline)
      throw Error('An active main publication is still in progress. Retry after it finishes.')
    await delay(pollMs)
  }
}

// Atomic stage -> drain -> stop GUI -> swap -> restart -> healthcheck -> automatic rollback on failure.
export async function atomicUpgrade(ops: UpgradeOps): Promise<UpgradeOutcome> {
  const move = ops.movePath ?? ((from: string, to: string) => renameSync(from, to))
  const remove = ops.removePath ?? ((target: string) => rmSync(target, { recursive: true, force: true }))

  const staged = await ops.stage()
  try {
    await ops.drainPublishing()
  } catch (error) {
    remove(staged)
    throw error
  }

  const wasRunning = await ops.isGuiRunning()
  const guiExpected = wasRunning || ops.openGui
  const backupPath = ops.appPath + '.upgrade-backup.' + process.pid + '.' + Date.now()
  const failedPath = ops.appPath + '.upgrade-failed.' + process.pid + '.' + Date.now()

  try {
    if (wasRunning) await ops.stopGui()
  } catch (error) {
    remove(staged)
    throw error
  }

  let swapped = false
  try {
    move(ops.appPath, backupPath)
    try {
      move(staged, ops.appPath)
      swapped = true
    } catch (error) {
      move(backupPath, ops.appPath)
      throw error
    }

    await ops.restartDaemons()
    if (guiExpected) await ops.startGui()
    await ops.verifyHealth({ guiExpected })
    remove(backupPath)
    return { status: 'upgraded', appPath: ops.appPath, guiReopened: guiExpected }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (!swapped) {
      remove(staged)
      if (wasRunning) {
        try {
          await ops.startGui()
        } catch {
          // Best-effort restore of GUI if swap never happened.
        }
      }
      throw error
    }

    // Automatic rollback: stop broken version, restore previous app bundle, restart daemons & GUI, verify health.
    try {
      await ops.stopGui()
    } catch {
      // Ignore stop error on broken bundle.
    }
    try {
      move(ops.appPath, failedPath)
    } catch {
      // Ignore if new app path was already absent.
    }
    move(backupPath, ops.appPath)
    remove(failedPath)

    let rollbackHealthy = false
    try {
      await ops.restartDaemons()
      if (wasRunning) await ops.startGui()
      await ops.verifyHealth({ guiExpected: wasRunning })
      rollbackHealthy = true
    } catch {
      rollbackHealthy = false
    }
    return { status: 'rolled_back', appPath: ops.appPath, reason, rollbackHealthy }
  }
}

function runSync(cmd: string, args: string[], cwd?: string) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function parseFlags(argv: string[]) {
  const out: {
    appPath: string
    identity?: string
    keychain: string
    openGui: boolean
    skipBuild: boolean
  } = {
    appPath: join(homedir(), 'Applications', 'Bakery App.app'),
    identity: process.env.BAKERY_SIGN_IDENTITY,
    keychain: join(homedir(), 'Library', 'Keychains', 'login.keychain-db'),
    openGui: false,
    skipBuild: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--app' && argv[i + 1]) out.appPath = resolve(argv[++i])
    else if (arg === '--identity' && argv[i + 1]) out.identity = argv[++i]
    else if (arg === '--keychain' && argv[i + 1]) out.keychain = resolve(argv[++i])
    else if (arg === '--open') out.openGui = true
    else if (arg === '--skip-build') out.skipBuild = true
    else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node macos/upgrade.ts [--app PATH] [--identity SHA_OR_NAME] [--keychain PATH] [--open] [--skip-build]',
          'Safely drains active main publications, builds & signs Bakery App.app, swaps atomically, restarts Bakery LaunchAgents, verifies health, and auto-rolls back on failure.',
        ].join('\n'),
      )
      process.exit(0)
    } else {
      throw Error('Unknown option: ' + arg)
    }
  }
  return out
}

function resolveSigningIdentity(explicit: string | undefined, keychain: string, existingApp: string) {
  if (explicit) return explicit
  const listed = runSync('security', ['find-identity', '-v', '-p', 'codesigning', keychain])
  const info = spawnSync('codesign', ['-dvv', existingApp], { encoding: 'utf8' })
  const authority = /^Authority=(.+)$/m.exec((info.stderr ?? '') + '\n' + (info.stdout ?? ''))?.[1]?.trim()
  if (authority && authority !== 'adhoc') {
    for (const line of listed.split('\n')) {
      const m = /^\s*\d+\)\s+([A-F0-9]{40})\s+"(.+)"$/.exec(line)
      if (m && m[2] === authority) return m[1]
    }
  }
  const devId = /^\s*\d+\)\s+([A-F0-9]{40})\s+"Developer ID Application:/m.exec(listed)
  if (devId) return devId[1]
  const appleDev = /^\s*\d+\)\s+([A-F0-9]{40})\s+"Apple Development:/m.exec(listed)
  if (appleDev) return appleDev[1]
  throw Error('No valid codesigning identity found in ' + keychain + '. Pass --identity.')
}

function loadedLaunchAgents() {
  try {
    const out = runSync('launchctl', ['list'])
    return ['com.gronxb.bakery-host', 'com.gronxb.bakery-integrate'].filter((label) =>
      out.split('\n').some((line) => line.endsWith('\t' + label)),
    )
  } catch {
    return [] as string[]
  }
}

async function pollHttp(url: string, init: RequestInit, ok: (status: number) => boolean, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'no response'
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(2000) })
      if (ok(res.status)) return res.status
      lastError = 'HTTP ' + res.status
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await delay(250)
  }
  throw Error(`Healthcheck failed for ${url}: ${lastError}`)
}

function findMachOBinaries(root: string): string[] {
  if (!existsSync(root)) return []
  const found: string[] = []
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && (entry.name.endsWith('.node') || entry.name.endsWith('.dylib'))) found.push(full)
    }
  }
  return found
}

function listGuiPids(appPath: string) {
  const binary = join(appPath, 'Contents/MacOS/Bakery')
  const launcher = join(appPath, 'Contents/MacOS/BakeryLauncher')
  try {
    const out = runSync('ps', ['-axo', 'pid=,command='])
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => {
        const space = line.search(/\s/)
        if (space < 0) return false
        const cmd = line.slice(space).trim()
        return cmd === binary || cmd.startsWith(binary + ' ') || cmd === launcher || cmd.startsWith(launcher + ' ')
      })
      .map((line) => Number(line.split(/\s+/)[0]))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
  } catch {
    return []
  }
}

export type OfficialPoolSummary = {
  poolFile: string
  slotCount: number
  activeSlots: number
  slotLabels: string[]
}

export type WorkerConnectionAudit = {
  pid: number
  mode: 'pool' | 'standalone'
  poolFile?: string
  slot?: string
  outdatedBinary: boolean
  revokedOrUnregistered: boolean
  standaloneMatchesPool?: string
  stalePoolFile: boolean
  recommendation: string
}

export type WorkerConnectionsReport = {
  runningWorkers: WorkerConnectionAudit[]
  staleOrStandaloneWorkers: WorkerConnectionAudit[]
  officialPools: OfficialPoolSummary[]
}

// Read-only pre/post-upgrade audit of running Bakery worker processes against enrolled SQLite slots
// and official pool files. Never logs tokens or full private home paths; never kills active workers.
export function inspectWorkerConnections(options: {
  psOutput: string
  appPath: string
  dbPath?: string
  poolsDir?: string
}): WorkerConnectionsReport {
  const dbPath = options.dbPath ?? join(dataDir, 'coordination.sqlite')
  const poolsDir = options.poolsDir ?? join(dataDir, 'fleet', 'pools')
  const activeSlots = new Set<string>()
  const revokedSlots = new Set<string>()
  let hasSlotTable = false
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout=5000')
      const tbl = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fleet_slots'")
        .get()
      if (tbl) {
        hasSlotTable = true
        const rows = db.prepare('SELECT slot, revoked FROM fleet_slots').all() as {
          slot: string
          revoked: number
        }[]
        for (const r of rows) {
          if (Number(r.revoked)) revokedSlots.add(r.slot)
          else activeSlots.add(r.slot)
        }
      }
    } finally {
      db.close()
    }
  }

  const readPoolSlotIds = (filePath: string): string[] | null => {
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'))
      const list: { slot?: unknown }[] = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray(raw.slots)
          ? raw.slots
          : raw && typeof raw === 'object' && typeof raw.slot === 'string'
            ? [raw]
            : []
      const slotIds = list
        .map((item) => (typeof item?.slot === 'string' ? item.slot.trim() : ''))
        .filter(Boolean)
      return slotIds.length ? slotIds : null
    } catch {
      return null
    }
  }

  const officialPools: OfficialPoolSummary[] = []
  const slotToPoolFile = new Map<string, string>()
  if (existsSync(poolsDir)) {
    for (const entry of readdirSync(poolsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const slotIds = readPoolSlotIds(join(poolsDir, entry.name))
      if (!slotIds) continue
      const activeCount = hasSlotTable ? slotIds.filter((s) => activeSlots.has(s)).length : slotIds.length
      const labels = [...new Set(slotIds.map((s) => s.split('@', 1)[0]))]
      officialPools.push({
        poolFile: entry.name,
        slotCount: slotIds.length,
        activeSlots: activeCount,
        slotLabels: labels,
      })
      for (const s of slotIds) {
        if (!hasSlotTable || activeSlots.has(s)) slotToPoolFile.set(s, entry.name)
      }
    }
  }

  const runningWorkers: WorkerConnectionAudit[] = []
  const installedHelperPrefix = join(options.appPath, 'Contents/Helpers/bakery')
  const installedCompanionPrefix = join(options.appPath, 'Contents/Resources/Companion/cli/main.ts')
  for (const rawLine of options.psOutput.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const space = line.search(/\s/)
    if (space < 0) continue
    const pid = Number(line.slice(0, space))
    if (!Number.isInteger(pid) || pid <= 0) continue
    const cmd = line.slice(space).trim()
    if (!/(?:^|\/)(?:bakery|cli\/main\.ts)\s+worker(?:\s|$)/.test(cmd)) continue

    // ps strips shell quotes, so unquoted macOS paths like `.../Application Support/Bakery Preview/...` contain spaces.
    const poolMatch = /--slot-pool(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+--|$))/.exec(cmd)
    const slotMatch = /--slot(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd)
    const rawPool = poolMatch ? (poolMatch[1] ?? poolMatch[2] ?? poolMatch[3] ?? '').trim() : ''
    const rawSlot = slotMatch ? (slotMatch[1] ?? slotMatch[2] ?? slotMatch[3] ?? '').trim() : ''
    const mode: 'pool' | 'standalone' = rawPool ? 'pool' : 'standalone'
    const poolFile = rawPool ? basename(rawPool) : undefined
    const outdatedBinary =
      !cmd.includes(installedHelperPrefix) &&
      !cmd.includes(installedCompanionPrefix) &&
      !cmd.includes('/.local/bin/bakery ')
    const revokedOrUnregistered =
      mode === 'standalone' &&
      Boolean(rawSlot) &&
      hasSlotTable &&
      (revokedSlots.has(rawSlot) || !activeSlots.has(rawSlot))
    const standaloneMatchesPool =
      mode === 'standalone' && rawSlot
        ? slotToPoolFile.get(rawSlot) ??
          officialPools.find((p) => p.activeSlots > 0 && p.slotLabels.includes(rawSlot.split('@', 1)[0]))?.poolFile
        : undefined
    let stalePoolFile = false
    if (mode === 'pool' && rawPool) {
      if (!existsSync(rawPool)) {
        stalePoolFile = true
      } else if (hasSlotTable) {
        const poolSlotIds = readPoolSlotIds(rawPool)
        if (!poolSlotIds || poolSlotIds.filter((s) => activeSlots.has(s)).length === 0) {
          stalePoolFile = true
        }
      }
    }

    let recommendation =
      mode === 'pool'
        ? `Reconnect after draining active work to load the upgraded binary via --slot-pool ${poolFile}.`
        : 'Reconnect after draining active work.'
    if (revokedOrUnregistered) {
      recommendation = standaloneMatchesPool
        ? `Standalone --slot is unauthorized/revoked (HTTP 403 risk); reconnect using the official pool --slot-pool ${standaloneMatchesPool}.`
        : 'Standalone --slot is revoked or not enrolled in fleet_slots (HTTP 403 risk); enroll or switch to an official --slot-pool file.'
    } else if (standaloneMatchesPool) {
      recommendation = `Standalone --slot matches official pool ${standaloneMatchesPool}; prefer --slot-pool ${standaloneMatchesPool} to avoid token/UUID drift.`
    } else if (stalePoolFile) {
      recommendation = `Pool file ${poolFile} is missing or has 0 active enrolled slots; refresh the official --slot-pool file.`
    } else if (outdatedBinary) {
      recommendation = `Worker runs a non-installed binary path; reconnect via the installed bakery CLI${poolFile ? ' --slot-pool ' + poolFile : ''}.`
    }

    runningWorkers.push({
      pid,
      mode,
      ...(poolFile ? { poolFile } : {}),
      ...(rawSlot ? { slot: rawSlot.split('@', 1)[0] } : {}),
      outdatedBinary,
      revokedOrUnregistered,
      ...(standaloneMatchesPool ? { standaloneMatchesPool } : {}),
      stalePoolFile,
      recommendation,
    })
  }

  const staleOrStandaloneWorkers = runningWorkers.filter(
    (w) => w.revokedOrUnregistered || Boolean(w.standaloneMatchesPool) || w.stalePoolFile || w.outdatedBinary,
  )
  return { runningWorkers, staleOrStandaloneWorkers, officialPools }
}

function listLegacyMcpPids(appPath: string) {
  try {
    const out = runSync('ps', ['-axo', 'pid=,command='])
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes(appPath) && (line.includes('mcp.ts') || line.includes('Helpers/bakery mcp')))
      .map((line) => Number(line.split(/\s+/)[0]))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
  } catch {
    return []
  }
}

async function runCli() {
  if (process.platform !== 'darwin') throw Error('macOS upgrade helper runs on macOS only.')
  const opts = parseFlags(process.argv.slice(2))
  if (!existsSync(opts.appPath)) throw Error('Installed app not found at ' + opts.appPath)
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  const version: string = manifest.version
  const identity = resolveSigningIdentity(opts.identity, opts.keychain, opts.appPath)
  const agents = loadedLaunchAgents()
  const uid = process.getuid?.()
  const stageParent = dirname(opts.appPath)

  const outcome = await atomicUpgrade({
    appPath: opts.appPath,
    openGui: opts.openGui,
    drainPublishing: () => waitForPublishDrain({ timeoutMs: 30000 }),
    stage: async () => {
      if (!opts.skipBuild) execFileSync('pnpm', ['run', 'build'], { stdio: 'inherit' })
      // Stage inside the same filesystem as appPath so renameSync is atomic.
      const work = mkdtempSync(join(stageParent, '.bakery-upgrade-stage-'))
      const stagedApp = join(work, 'Bakery App.app')
      const launcherBin = join(work, 'BakeryLauncher')
      const entitlements = join(work, 'entitlements.plist')
      try {
        execFileSync(
          'clang',
          ['-fobjc-arc', '-O2', '-mmacosx-version-min=14.0', '-framework', 'Cocoa', 'macos/Launcher.m', '-o', launcherBin],
          { stdio: 'inherit' },
        )
        writeFileSync(
          entitlements,
          `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
`,
        )
        execFileSync('ditto', [opts.appPath, stagedApp], { stdio: 'inherit' })
        copyFileSync(launcherBin, join(stagedApp, 'Contents/MacOS/BakeryLauncher'))
        chmodSync(join(stagedApp, 'Contents/MacOS/BakeryLauncher'), 0o755)
        if (!opts.skipBuild) {
          copyFileSync('dist/standalone/Bakery.app/Contents/MacOS/Bakery', join(stagedApp, 'Contents/MacOS/Bakery'))
          chmodSync(join(stagedApp, 'Contents/MacOS/Bakery'), 0o755)
          const builtRes = 'dist/standalone/Bakery.app/Contents/Resources'
          const stagedRes = join(stagedApp, 'Contents/Resources')
          rmSync(join(stagedRes, 'Bundle'), { recursive: true, force: true })
          execFileSync('ditto', [join(builtRes, 'Bundle'), join(stagedRes, 'Bundle')], { stdio: 'inherit' })
          for (const asset of ['BakeNativePackage.json', 'Shell.json', 'AppIcon.icns']) {
            if (existsSync(join(builtRes, asset))) copyFileSync(join(builtRes, asset), join(stagedRes, asset))
          }
        }
        copyFileSync('dist/BakeryAuth', join(stagedApp, 'Contents/Helpers/BakeryAuth'))
        chmodSync(join(stagedApp, 'Contents/Helpers/BakeryAuth'), 0o755)

        const comp = join(stagedApp, 'Contents/Resources/Companion')
        for (const entry of readdirSync('.')) {
          if (entry.endsWith('.ts')) copyFileSync(entry, join(comp, entry))
        }
        mkdirSync(join(comp, 'cli'), { recursive: true })
        for (const entry of readdirSync('cli')) {
          if (entry.endsWith('.ts') || entry === 'README.md') copyFileSync(join('cli', entry), join(comp, 'cli', entry))
        }
        chmodSync(join(comp, 'cli/main.ts'), 0o755)
        mkdirSync(join(comp, 'src'), { recursive: true })
        for (const entry of readdirSync('src')) {
          if (entry.endsWith('.ts') || entry.endsWith('.tsx') || entry.endsWith('.css'))
            copyFileSync(join('src', entry), join(comp, 'src', entry))
        }
        rmSync(join(comp, 'skills/bakery-swarm'), { recursive: true, force: true })
        rmSync(join(comp, 'skills/bakery-triage'), { recursive: true, force: true })
        execFileSync('ditto', ['skills/bakery-swarm', join(comp, 'skills/bakery-swarm')])
        execFileSync('ditto', ['skills/bakery-triage', join(comp, 'skills/bakery-triage')])
        execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :CFBundleShortVersionString ${version}`, join(stagedApp, 'Contents/Info.plist')])
        execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :CFBundleVersion ${version}`, join(stagedApp, 'Contents/Info.plist')])
        execFileSync('xattr', ['-cr', stagedApp])

        const sign = (target: string, withEntitlements: boolean) => {
          const signArgs = [
            '--force',
            '--sign',
            identity,
            '--keychain',
            opts.keychain,
            '--options',
            'runtime',
            '--timestamp',
          ]
          if (withEntitlements) signArgs.push('--entitlements', entitlements)
          signArgs.push(target)
          execFileSync('codesign', signArgs, { stdio: 'inherit' })
        }

        for (const nativeBin of findMachOBinaries(join(comp, 'node_modules'))) sign(nativeBin, false)
        sign(join(stagedApp, 'Contents/Helpers/node'), true)
        sign(join(stagedApp, 'Contents/Helpers/BakeryAuth'), false)
        sign(join(stagedApp, 'Contents/MacOS/Bakery'), true)
        sign(join(stagedApp, 'Contents/MacOS/BakeryLauncher'), true)
        sign(stagedApp, true)
        execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', stagedApp], { stdio: 'inherit' })

        // Move staged app out of the temp work dir so cleanup removes only helper files.
        const finalStage = join(stageParent, '.bakery-upgrade-ready-' + process.pid + '-' + Date.now() + '.app')
        renameSync(stagedApp, finalStage)
        rmSync(work, { recursive: true, force: true })
        return finalStage
      } catch (error) {
        rmSync(work, { recursive: true, force: true })
        throw error
      }
    },
    isGuiRunning: async () => listGuiPids(opts.appPath).length > 0,
    stopGui: async () => {
      for (const pid of listGuiPids(opts.appPath)) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          // Process already exited.
        }
      }
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const stillRunning = listGuiPids(opts.appPath).length > 0
        let portBusy = false
        try {
          await fetch('http://127.0.0.1:4387/cli-status', {
            headers: { 'x-bakery': 'preview' },
            signal: AbortSignal.timeout(300),
          })
          portBusy = true
        } catch {
          portBusy = false
        }
        if (!stillRunning && !portBusy) return
        await delay(200)
      }
      throw Error('Existing Bakery GUI or port 4387 did not stop within 5s. Close it and retry.')
    },
    restartDaemons: async () => {
      if (uid === undefined) return
      for (const label of agents) {
        execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], { stdio: 'inherit' })
      }
    },
    startGui: async () => {
      const child = spawn('/usr/bin/open', ['-a', opts.appPath], { stdio: 'ignore', detached: true })
      child.unref()
    },
    verifyHealth: async ({ guiExpected }) => {
      execFileSync('codesign', ['--verify', '--deep', '--strict', opts.appPath], { stdio: 'pipe' })
      if (agents.includes('com.gronxb.bakery-host')) {
        await pollHttp(
          'http://127.0.0.1:4388/worker',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
          (status) => status === 400 || status === 403,
          12000,
        )
      }
      if (agents.includes('com.gronxb.bakery-integrate')) {
        const readPid = () => {
          const list = runSync('launchctl', ['list'])
          const line = list.split('\n').find((l) => l.endsWith('\tcom.gronxb.bakery-integrate'))
          const m = line ? /^(\d+)\t/.exec(line.trim()) : null
          return m ? Number(m[1]) : null
        }
        const deadline = Date.now() + 8000
        let pid: number | null = null
        while (Date.now() < deadline) {
          pid = readPid()
          if (pid) break
          await delay(250)
        }
        if (!pid) throw Error('com.gronxb.bakery-integrate failed to start after upgrade.')
        await delay(1000)
        if (readPid() !== pid) throw Error('com.gronxb.bakery-integrate crashed immediately after upgrade.')
      }
      if (guiExpected) {
        await pollHttp(
          'http://127.0.0.1:4387/cli-status',
          { headers: { 'x-bakery': 'preview' } },
          (status) => status === 200,
          12000,
        )
        await pollHttp(
          'http://127.0.0.1:4387/auth',
          {
            method: 'POST',
            headers: { 'x-bakery': 'preview', 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'status' }),
          },
          (status) => status === 200,
          8000,
        )
      }
    },
  })

  const legacyMcpPids = listLegacyMcpPids(opts.appPath)
  let workerAudit: WorkerConnectionsReport = {
    runningWorkers: [],
    staleOrStandaloneWorkers: [],
    officialPools: [],
  }
  try {
    workerAudit = inspectWorkerConnections({
      psOutput: runSync('ps', ['-axo', 'pid=,command=']),
      appPath: opts.appPath,
    })
  } catch {
    // Best-effort read-only worker connection audit.
  }
  console.log(
    JSON.stringify(
      {
        ...outcome,
        version,
        restartedAgents: agents,
        ...(workerAudit.officialPools.length ? { officialPools: workerAudit.officialPools } : {}),
        ...(workerAudit.runningWorkers.length ? { runningWorkers: workerAudit.runningWorkers } : {}),
        ...(workerAudit.staleOrStandaloneWorkers.length
          ? { staleOrStandaloneWorkers: workerAudit.staleOrStandaloneWorkers }
          : {}),
        ...(legacyMcpPids.length || workerAudit.runningWorkers.length
          ? {
              note:
                [
                  legacyMcpPids.length
                    ? 'Existing stdio MCP sessions (' +
                      legacyMcpPids.join(', ') +
                      ') keep running undisturbed; new sessions automatically use the upgraded app.'
                    : '',
                  workerAudit.staleOrStandaloneWorkers.length
                    ? 'Detected ' +
                      workerAudit.staleOrStandaloneWorkers.length +
                      ' stale/standalone worker connection(s); reconnect using the official --slot-pool file after draining active work.'
                    : workerAudit.runningWorkers.length
                      ? 'Existing worker sessions (' +
                        workerAudit.runningWorkers.map((w) => w.pid).join(', ') +
                        ') keep running undisturbed; reconnect after draining to pick up the upgraded worker tools.'
                      : '',
                ]
                  .filter(Boolean)
                  .join(' '),
            }
          : {}),
      },
      null,
      2,
    ),
  )
  if (outcome.status !== 'upgraded') process.exitCode = 1
}

if (import.meta.main) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
