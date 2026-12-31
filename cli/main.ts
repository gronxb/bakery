#!/usr/bin/env node
import { argument, command, constant, option } from '@optique/core/primitives'
import { object, or } from '@optique/core/constructs'
import { multiple, withDefault, optional } from '@optique/core/modifiers'
import { choice, integer, string } from '@optique/core/valueparser'
import { message } from '@optique/core/message'
import { agentId } from '../agentId.ts'
import { fileURLToPath } from 'node:url'
import { run } from '@optique/run'

const repo = argument(string({ metavar: 'OWNER/REPO' }))
const number = integer({ min: 1, metavar: 'PR' })
const limit = withDefault(option('-l', '--limit', integer({ min: 1, max: 64 })), 8)
const port = withDefault(option('--port', integer({ min: 1024, max: 65535 })), 4388)
const bind = withDefault(option('--bind', choice(['auto', 'both', 'tailscale', 'loopback'] as const)), 'auto' as const)
const cap = string({ metavar: 'ROLE' })

const slotCommand = command(
  'slot',
  or(
    command(
      'enroll',
      object({
        action: constant('slot_enroll' as const),
        repo,
        name: argument(string({ metavar: 'NAME' })),
        caps: multiple(option('--cap', cap), { min: 1, max: 16 }),
        device: optional(option('--device', string({ metavar: 'TAILSCALE_ID' }))),
        noToken: option('--no-token'),
        count: withDefault(option('--count', integer({ min: 1, max: 16 })), 1),
      }),
      {
        brief: message`Enroll one or more worker slots on this coordinator (use --count N to output a machine --slot-pool JSON).`,
      },
    ),
    command(
      'revoke',
      object({
        action: constant('slot_revoke' as const),
        repo,
        slot: argument(string({ metavar: 'SLOT' })),
        releaseStopped: option('--release-stopped'),
      }),
      { brief: message`Revoke a worker slot immediately and optionally release its stopped work.` },
    ),
    command(
      'release',
      object({
        action: constant('slot_release' as const),
        repo,
        slot: argument(string({ metavar: 'SLOT' })),
        stopped: option('--stopped'),
      }),
      { brief: message`Release active reservations and checks after confirming the worker stopped.` },
    ),
    command(
      'list',
      object({
        action: constant('slot_list' as const),
        repo,
      }),
      { brief: message`List enrolled and configured worker slots without printing secrets.` },
    ),
  ),
  { brief: message`Manage worker slots on the coordinator host.` },
)

const candidateCommand = command(
  'candidate',
  or(
    command(
      'withdraw',
      object({
        action: constant('candidate_operator_withdraw' as const),
        repo,
        candidate: argument(string({ metavar: 'CANDIDATE_ID' })),
        stopped: option('--stopped'),
      }),
      { brief: message`Withdraw a blocked or unmerged candidate on the coordinator after all checks stop.` },
    ),
  ),
  { brief: message`Manage direct candidates on the coordinator host.` },
)

const mobileCommand = command(
  'mobile',
  or(
    command(
      'pair',
      object({
        action: constant('mobile_pair' as const),
        repo: optional(repo),
        port: optional(option('--port', integer({ min: 1024, max: 65535 }))),
        publicHost: optional(option('--public-host', string({ metavar: 'HOSTNAME' }))),
        url: optional(option('--url', string({ metavar: 'URL' }))),
        lan: option('--lan'),
        json: option('--json'),
      }),
      {
        brief: message`Create a 5-minute one-time pairing QR code for the Bakery iOS/mobile app.`,
      },
    ),
    command(
      'list',
      object({
        action: constant('mobile_list' as const),
      }),
      { brief: message`List paired mobile viewer devices without printing secrets.` },
    ),
    command(
      'revoke',
      object({
        action: constant('mobile_revoke' as const),
        sessionId: argument(string({ metavar: 'SESSION_ID' })),
      }),
      { brief: message`Immediately disconnect a paired mobile viewer device.` },
    ),
  ),
  { brief: message`Pair and manage mobile viewer devices for this Bakery host.` },
)

const parser = or(
  command(
    'host',
    object({
      action: constant('host' as const),
      repo,
      port,
      bind,
      lan: option('--lan'),
      qr: option('--qr'),
      publicHost: optional(option('--public-host', string({ metavar: 'HOSTNAME' }))),
    }),
    {
      brief: message`Serve registered worker slots and paired mobile viewers on loopback, Tailscale, or LAN.`,
    },
  ),
  command(
    'worker',
    object({
      action: constant('worker' as const),
      url: optional(option('--url', string({ metavar: 'URL' }))),
      host: optional(option('--host', string({ metavar: 'HOST' }))),
      slot: optional(option('--slot', string({ metavar: 'SLOT' }))),
      slotPool: optional(option('--slot-pool', string({ metavar: 'PATH' }))),
      tokenFile: optional(option('--token-file', string({ metavar: 'PATH' }))),
      port,
    }),
    {
      brief: message`Connect a worker slot (or auto-leased --slot-pool) to its coordinator and serve stdio MCP.`,
    },
  ),
  slotCommand,
  candidateCommand,
  mobileCommand,
  command(
    'agent',
    object({
      action: constant('agent' as const),
      name: argument(string({ metavar: 'NAME' })),
      via: optional(option('--via', string({ metavar: 'HOST' }))),
    }),
    { brief: message`Create a local worker identity and print its stdio configuration.` },
  ),
  command('mcp', object({ action: constant('mcp' as const), agent: optional(option('--agent', string())) }), {
    brief: message`Serve Bakery over stdio.`,
  }),
  command('integrate', object({ action: constant('integrate' as const), repo, watch: option('--watch') }), {
    brief: message`Advance one direct queue step on the designated writer.`,
  }),
  command('status', object({ action: constant('fleet_status' as const), repo }), {
    brief: message`Inspect direct-to-main queue batches, throughput metrics and verification bottlenecks.`,
  }),
  command(
    'metrics',
    object({
      action: constant('fleet_metrics' as const),
      repo,
      hours: withDefault(option('--hours', integer({ min: 0, max: 720 })), 24),
      limit: withDefault(option('--limit', integer({ min: 0, max: 100 })), 20),
    }),
    {
      brief: message`Read real-world latency, CI hold, superseding waste, and bottleneck logs for retrospectives.`,
    },
  ),
  command('next', object({ action: constant('next' as const), repo, limit }), {
    brief: message`Show live checks, PRs and work candidates.`,
  }),
  command('swarm', object({ action: constant('swarm' as const), repo, limit }), {
    brief: message`Plan parallel work without dispatching agents.`,
  }),
  command('gate', object({ action: constant('gate' as const), repo, number: argument(number) }), {
    brief: message`Inspect one PR against the current base.`,
  }),
  or(
    command(
      'train',
      object({
        action: constant('train' as const),
        repo,
        ifApproved: multiple(option('--if-approved', number), { max: 100 }),
      }),
      { brief: message`Preview train order. Repeat --if-approved for each hypothetical PR.` },
    ),
    command(
      'preflight',
      object({
        action: constant('preflight' as const),
        repo,
      }),
      {
        brief: message`Read-only onboarding and automation readiness check (App or local_gh permissions, non-author approvers/auditors, merge methods, writer heartbeat).`,
      },
    ),
    command(
      'events',
      object({
        action: constant('events' as const),
        repo,
        after: withDefault(option('--after', integer({ min: 0 })), 0),
        wait: withDefault(option('--wait', integer({ min: 0, max: 25 })), 0),
        limit: withDefault(option('--limit', integer({ min: 1, max: 100 })), 50),
        consumer: optional(option('--consumer', string({ metavar: 'CONSUMER_ID' }))),
      }),
      {
        brief: message`Read or event-wait for local coordination wake events (main_recovered, slot_released, approval_arrived, repair_audit_arrived, batch_landed).`,
      },
    ),
  ),
  command(
    'permit',
    or(
      command(
        'status',
        object({
          action: constant('permit_status' as const),
          resource: argument(string()),
          max: optional(option('--max', integer({ min: 1, max: 16 }))),
          dir: optional(option('--dir', string())),
        }),
        { brief: message`Inspect live local per-host holders for a heavy-step resource.` },
      ),
      command(
        'acquire',
        object({
          action: constant('permit_acquire' as const),
          resource: argument(string()),
          max: optional(option('--max', integer({ min: 1, max: 16 }))),
          waitSeconds: withDefault(option('--wait-seconds', integer({ min: 0, max: 60 })), 0),
          owner: optional(option('--owner', string())),
          waiterId: optional(option('--waiter-id', string())),
          pid: optional(option('--pid', integer({ min: 2 }))),
          dir: optional(option('--dir', string())),
        }),
        { brief: message`Try or wait-acquire a local per-host FIFO heavy-step permit (pass --pid $$ in shell subshells/pipelines; agents should prefer bakery_host_permit MCP tool).` },
      ),
      command(
        'cancel',
        object({
          action: constant('permit_cancel' as const),
          resource: argument(string()),
          waiterId: optional(option('--waiter-id', string())),
          owner: optional(option('--owner', string())),
          pid: optional(option('--pid', integer({ min: 2 }))),
          dir: optional(option('--dir', string())),
        }),
        { brief: message`Leave a local host permit FIFO wait queue early by waiterId or owner/pid.` },
      ),
      command(
        'renew',
        object({
          action: constant('permit_renew' as const),
          resource: argument(string()),
          id: option('--id', string()),
          pid: optional(option('--pid', integer({ min: 2 }))),
          dir: optional(option('--dir', string())),
        }),
        { brief: message`Extend an active local host permit lease.` },
      ),
      command(
        'release',
        object({
          action: constant('permit_release' as const),
          resource: argument(string()),
          id: option('--id', string()),
          pid: optional(option('--pid', integer({ min: 2 }))),
          dir: optional(option('--dir', string())),
        }),
        { brief: message`Release a local host permit by its permitId.` },
      ),
    ),
    { brief: message`Zero-daemon per-host heavy-step semaphore (keeps slot caps unchanged while preventing CPU/IO overload).` },
  ),
)
const args = run(parser, { programName: 'bakery', help: 'both', completion: 'command' })
if (args.action === 'worker') {
  const { worker } = await import('../worker.ts')
  await worker({
    url: args.url,
    host: args.host,
    port: args.port,
    slot: args.slot,
    slotPool: args.slotPool,
    tokenFile: args.tokenFile,
  })
} else if (args.action === 'host') {
  const { host, openCoordinationDb } = await import('../fleet.ts')
  const started = await host(args.repo, {
    port: args.port,
    bind: args.bind,
    lan: args.lan,
    publicHost: args.publicHost,
  })
  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    try {
      await started.close()
    } finally {
      process.exit(0)
    }
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  console.log('Bakery coordinator listening on ' + started.addresses.join(', '))
  if (args.qr) {
    const { mobileViewers } = await import('../mobileHost.ts')
    const { qrTerminal } = await import('../src/qr.ts')
    const db = openCoordinationDb()
    try {
      const ticket = mobileViewers(db).createPairing({
        urls: started.viewerUrls,
        repo: args.repo,
      })
      console.log('\nScan this QR code in Bakery Mobile (expires in 5m):\n')
      console.log(qrTerminal(ticket.pairingUrl))
      console.log('\nPairing link: ' + ticket.pairingUrl)
    } finally {
      db.close()
    }
  }
} else if (args.action === 'mobile_pair' || args.action === 'mobile_list' || args.action === 'mobile_revoke') {
  const { openCoordinationDb, tailscaleIPv4 } = await import('../fleet.ts')
  const { discoverHostUrls, discoverLanIPv4s, mobileViewers } = await import('../mobileHost.ts')
  const db = openCoordinationDb()
  try {
    const viewers = mobileViewers(db)
    if (args.action === 'mobile_list') {
      console.log(JSON.stringify(viewers.listSessions(), null, 2))
    } else if (args.action === 'mobile_revoke') {
      console.log(JSON.stringify(viewers.revokeSession(args.sessionId), null, 2))
    } else {
      const probeLocal = async (p: number) => {
        try {
          const res = await fetch(`http://127.0.0.1:${p}/viewer/health`, {
            signal: AbortSignal.timeout(1000),
          })
          if (!res.ok) return false
          const data = (await res.json()) as { ok?: boolean; service?: string }
          return data.ok === true && data.service === 'bakery-host'
        } catch {
          return false
        }
      }
      let targetPort = args.port ?? 4388
      let listenerLive = false
      if (!args.url) {
        if (await probeLocal(targetPort)) {
          listenerLive = true
        } else if (args.port === undefined && (await probeLocal(4389))) {
          targetPort = 4389
          listenerLive = true
        }
      }
      const tsIp = await tailscaleIPv4()
      const urls = args.url
        ? [args.url]
        : discoverHostUrls(targetPort, {
            publicHost: args.publicHost,
            tailscaleIp: tsIp,
            lanIps: args.lan || targetPort === 4389 ? discoverLanIPv4s() : [],
          })
      const ticket = viewers.createPairing({
        urls,
        repo: args.repo,
      })
      if (args.json) {
        console.log(JSON.stringify({ ...ticket, listenerLive }, null, 2))
      } else {
        if (!args.url && !listenerLive) {
          console.error(
            `Warning: No Bakery host listener detected on 127.0.0.1:${targetPort}. Start \`bakery host ${args.repo || 'OWNER/REPO'} --port ${targetPort}\` (or enable Mobile companion in Bakery Desktop Settings) before scanning.`,
          )
        }
        const { qrTerminal } = await import('../src/qr.ts')
        console.log('Scan this QR code in Bakery Mobile (expires in 5m):\n')
        console.log(qrTerminal(ticket.pairingUrl))
        console.log('\nHost URLs: ' + ticket.urls.join(', '))
        console.log('Pairing link: ' + ticket.pairingUrl)
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Mobile pairing command failed.')
    process.exitCode = 1
  } finally {
    db.close()
  }
} else if (
  args.action === 'slot_enroll' ||
  args.action === 'slot_revoke' ||
  args.action === 'slot_release' ||
  args.action === 'slot_list' ||
  args.action === 'candidate_operator_withdraw' ||
  args.action === 'fleet_status' ||
  args.action === 'fleet_metrics'
) {
  const { repository } = await import('../github.ts')
  const { fleetSlots, openCoordinationDb } = await import('../fleet.ts')
  const repoSlug = args.repo.toLowerCase()
  let db
  try {
    repository(repoSlug)
    db = openCoordinationDb()
    if (args.action === 'candidate_operator_withdraw') {
      if (!args.stopped) throw Error('Pass --stopped only after confirming all checks on this candidate stopped.')
      const { candidates } = await import('../candidates.ts')
      console.log(JSON.stringify(candidates(db, repoSlug).operatorWithdraw(args.candidate), null, 2))
    } else if (args.action === 'fleet_metrics') {
      const {
        collectGithubPushCiTelemetry,
        diagnoseThroughputBottleneck,
        summarizeTelemetry,
        unavailableGithubPushCi,
      } = await import('../telemetry.ts')
      const { readObservedBoardContext } = await import('../fleet.ts')
      const { runtimeStatus } = await import('../runtime.ts')
      const { repoPolicy } = await import('../repoPolicy.ts')
      const policy = repoPolicy(repoSlug)
      const now = Date.now()
      const observedBoard = readObservedBoardContext(db, repoSlug, { now })
      const localSummary = summarizeTelemetry(db, repoSlug, {
        sinceHours: args.hours,
        limit: args.limit,
        gates: policy.gates,
        now,
      })
      let githubPushCi =
        process.env.BAKERY_OFFLINE === '1'
          ? unavailableGithubPushCi(args.hours, 'offline', policy.branch)
          : unavailableGithubPushCi(args.hours, 'unauthenticated', policy.branch)
      if (process.env.BAKERY_OFFLINE !== '1') {
        let closeAuthFn: (() => void) | null = null
        try {
          const { api, auth, closeAuth } = await import('../auth.ts')
          closeAuthFn = closeAuth
          const status = await auth('status', repoSlug)
          if (status?.id) {
            const root = 'repos/' + repoSlug
            githubPushCi = await collectGithubPushCiTelemetry({
              get: (path: string) => api(status.id, path),
              root,
              repo: repoSlug,
              branch: policy.branch,
              mainSha: observedBoard.stale ? undefined : observedBoard.context?.mainSha,
              mainShaObservedAt: observedBoard.stale ? undefined : observedBoard.context?.observedAt,
              windowHours: args.hours,
              now,
              db,
              requiredWorkflows: policy.requiredMainWorkflows,
            })
          }
        } catch {
          githubPushCi = unavailableGithubPushCi(args.hours, 'github_unavailable', policy.branch)
        } finally {
          closeAuthFn?.()
        }
      }
      const throughputDiagnosis = diagnoseThroughputBottleneck({
        rolling60m: localSummary.rolling60m,
        githubPushCi,
        observedBoard,
        now,
      })
      console.log(
        JSON.stringify(
          {
            ...localSummary,
            githubPushCi,
            throughputDiagnosis,
            runtime: runtimeStatus(),
          },
          null,
          2,
        ),
      )
    } else if (args.action === 'fleet_status') {
      const { buildQueueMetricsContext, candidates } = await import('../candidates.ts')
      const { observedRepairAfterShaLineage, readObservedBoardContext, readWriterHeartbeat } = await import('../fleet.ts')
      const { effectiveRepairMode, repoPolicy, resolveGates } = await import('../repoPolicy.ts')
      const { reservations } = await import('../queue.ts')
      const { listHostPermits } = await import('../hostSemaphore.ts')
      let liveHostPermits: ReturnType<typeof listHostPermits> = []
      try {
        liveHostPermits = listHostPermits()
      } catch {
        // Best-effort read-only local permit inspection.
      }
      const { summarizeHostContention } = await import('../telemetry.ts')
      let config
      if (process.env.BAKERY_FLEET_FILE) {
        try {
          const { fleetConfig } = await import('../landing.ts')
          config = fleetConfig(repoSlug)
        } catch {
          // Never block status for another repository when BAKERY_FLEET_FILE points elsewhere.
        }
      }
      const effectivePolicy = repoPolicy(repoSlug, config)
      const listed = fleetSlots(db, repoSlug).list(config)
      const queue = candidates(db, repoSlug, {
        gates: effectivePolicy.gates,
        consumerRules: effectivePolicy.consumerVerificationRules,
      })
      const activeCaps = listed.filter((s) => !s.revoked).map((s) => s.roles)
      const hostContention = summarizeHostContention(
        listed,
        reservations(db, repoSlug).list(),
        queue.receipts(),
        queue.batches(),
        queue.list(),
        effectivePolicy.deviceRules,
        liveHostPermits,
      )
      const writer = readWriterHeartbeat(db, repoSlug)
      const observedBoard = readObservedBoardContext(db, repoSlug)
      const { activeTrainRun, isOfficialTrainMergedSha } = await import('../trainWriter.ts')
      const status = queue.status()
      const metricsCtx = buildQueueMetricsContext({
        batches: queue.batches(),
        records: queue.receipts(),
        gates: resolveGates(effectivePolicy.gates),
        policy: effectivePolicy,
        repairMode: effectiveRepairMode(effectivePolicy, true, {
          failingSha: observedBoard.context?.mainSha,
          hasOpenRepairPull: Boolean(observedBoard.context?.repairPulls?.length),
          directRepairAfterShaLineage: observedRepairAfterShaLineage(
            observedBoard,
            effectivePolicy,
            observedBoard.context?.mainSha,
          ),
        }),
        main: observedBoard.context
          ? {
              branch: observedBoard.context.branch,
              sha: observedBoard.context.mainSha,
              state: observedBoard.context.mainState,
            }
          : undefined,
        repairPulls: observedBoard.context?.repairPulls,
        writer,
        lastLandedHead: status.lastLandedHead,
        lastLandedRepairHead: status.lastLandedRepairHead,
        officialTrainTip: Boolean(
          observedBoard.context?.mainSha && isOfficialTrainMergedSha(db, repoSlug, observedBoard.context.mainSha),
        ),
        predecessorFailureActive: Boolean(
          observedBoard.context &&
            !observedBoard.stale &&
            observedBoard.context.predecessorFailure?.affectedDescendants?.includes(
              observedBoard.context.mainSha.toLowerCase(),
            ),
        ),
        activeTrainInFlight: Boolean(
          effectivePolicy.trainPolicy &&
            effectivePolicy.trainExecution === true &&
            activeTrainRun(db, repoSlug),
        ),
        continuousLanding: config?.continuousLanding,
        contextSource: observedBoard.context ? 'cached_board' : 'local_queue_only',
        contextStale: observedBoard.context ? observedBoard.stale : undefined,
        contextSyncedAt: observedBoard.context?.observedAt,
      })
      console.log(
        JSON.stringify(
          {
            repo: repoSlug,
            ...status,
            metrics: queue.metrics(activeCaps, metricsCtx),
            telemetry: queue.telemetry({ sinceHours: 24, limit: 0 }),
            hostContention,
            writer,
            slots: listed,
          },
          null,
          2,
        ),
      )
    } else {
      const slots = fleetSlots(db, repoSlug)
      if (args.action === 'slot_enroll') {
        const result =
          args.count > 1
            ? slots.enrollMany({
                name: args.name,
                count: args.count,
                roles: args.caps,
                device: args.device,
                withToken: !args.noToken,
              })
            : slots.enroll({
                name: args.name,
                roles: args.caps,
                device: args.device,
                withToken: !args.noToken,
              })
        console.log(JSON.stringify(result, null, 2))
      } else if (args.action === 'slot_revoke') {
        console.log(JSON.stringify(slots.revoke(args.slot, args.releaseStopped), null, 2))
      } else if (args.action === 'slot_release') {
        if (!args.stopped) throw Error('Pass --stopped only after confirming the worker process or VM stopped.')
        console.log(JSON.stringify(slots.releaseStopped(args.slot), null, 2))
      } else {
        let config
        if (process.env.BAKERY_FLEET_FILE) {
          try {
            const { fleetConfig } = await import('../landing.ts')
            config = fleetConfig(repoSlug)
          } catch {
            // Never block slot list for another repository when BAKERY_FLEET_FILE points elsewhere.
          }
        }
        console.log(JSON.stringify(slots.list(config), null, 2))
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Coordinator command failed.')
    process.exitCode = 1
  } finally {
    db?.close()
  }
} else if (
  args.action === 'permit_status' ||
  args.action === 'permit_acquire' ||
  args.action === 'permit_cancel' ||
  args.action === 'permit_renew' ||
  args.action === 'permit_release'
) {
  const { acquirePermit, cancelPermitWait, permitStatus, releasePermit, renewPermit } = await import('../hostSemaphore.ts')
  try {
    const resolveCliPid = (explicit?: number) => {
      const target = explicit ?? process.ppid
      if (!Number.isInteger(target) || target <= 1)
        throw Error('Pass explicit --pid <ownerPid> (e.g. --pid $$) when parent PID is unavailable.')
      return target
    }
    if (args.action === 'permit_status') {
      console.log(JSON.stringify(permitStatus({ resource: args.resource, max: args.max, dir: args.dir }), null, 2))
    } else if (args.action === 'permit_acquire') {
      const ownerPid = resolveCliPid(args.pid)
      const owner = args.owner?.trim() || `cli-${ownerPid}`
      const ac = new AbortController()
      const onSig = () => ac.abort()
      process.once('SIGINT', onSig)
      process.once('SIGTERM', onSig)
      try {
        const res = await acquirePermit({
          resource: args.resource,
          owner,
          max: args.max,
          waitSeconds: args.waitSeconds,
          waiterId: args.waiterId,
          pid: ownerPid,
          dir: args.dir,
          signal: ac.signal,
        })
        console.log(JSON.stringify(res, null, 2))
        if (!res.acquired) process.exitCode = 2
      } finally {
        process.off('SIGINT', onSig)
        process.off('SIGTERM', onSig)
      }
    } else if (args.action === 'permit_cancel') {
      const ownerPid = resolveCliPid(args.pid)
      const owner = args.owner?.trim() || `cli-${ownerPid}`
      console.log(
        JSON.stringify(
          cancelPermitWait({
            resource: args.resource,
            waiterId: args.waiterId,
            owner,
            pid: ownerPid,
            dir: args.dir,
          }),
          null,
          2,
        ),
      )
    } else if (args.action === 'permit_renew') {
      console.log(
        JSON.stringify(
          renewPermit({ resource: args.resource, permitId: args.id, pid: resolveCliPid(args.pid), dir: args.dir }),
          null,
          2,
        ),
      )
    } else {
      console.log(
        JSON.stringify(
          releasePermit({ resource: args.resource, permitId: args.id, pid: resolveCliPid(args.pid), dir: args.dir }),
          null,
          2,
        ),
      )
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Host permit command failed.')
    process.exitCode = 1
  }
} else if (args.action === 'events') {
  const { existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { DatabaseSync } = await import('node:sqlite')
  const { dataDir } = await import('../paths.ts')
  const { normalizeRepoSlug } = await import('../repoPolicy.ts')
  const {
    isValidConsumerId,
    readOrchestratorConsumerHeartbeat,
    readWakeEvents,
    readWakeToken,
    recordOrchestratorConsumerHeartbeat,
    waitForWake,
    WAKE_CONSUMER_STALE_MS,
  } = await import('../telemetry.ts')
  const { openCoordinationDb } = await import('../fleet.ts')
  let db: InstanceType<typeof DatabaseSync> | null = null
  try {
    const repoSlug = normalizeRepoSlug(args.repo)
    const consumerId = args.consumer?.trim()
    if (consumerId && !isValidConsumerId(consumerId)) {
      throw Error('Invalid --consumer ID; use 1-64 alphanumeric, dot, dash, or underscore characters.')
    }
    const dbPath = join(dataDir, 'coordination.sqlite')
    if (consumerId) {
      db = openCoordinationDb()
    } else if (existsSync(dbPath)) {
      db = new DatabaseSync(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout=5000')
    }
    if (!db) {
      console.log(
        JSON.stringify(
          {
            repo: repoSlug,
            observable: false,
            changed: false,
            lastEventId: 0,
            events: [],
            triggers: [],
            consumer: {
              observable: false,
              connected: false,
              liveness: 'unknown',
              staleAfterMs: WAKE_CONSUMER_STALE_MS,
            },
          },
          null,
          2,
        ),
      )
    } else {
      const stop = new AbortController()
      const requestStop = () => stop.abort()
      process.once('SIGTERM', requestStop)
      process.once('SIGINT', requestStop)
      try {
        let snap = readWakeEvents(db, repoSlug, { afterId: args.after, limit: args.limit })
        if (consumerId) {
          recordOrchestratorConsumerHeartbeat(db, repoSlug, consumerId, {
            state: 'active',
            lastEventId: snap.lastEventId,
          })
        }
        if (args.wait > 0 && snap.events.length === 0 && !stop.signal.aborted) {
          const deadline = performance.now() + args.wait * 1000
          let tokenBefore = readWakeToken()
          while (snap.events.length === 0 && performance.now() < deadline && !stop.signal.aborted) {
            const remaining = Math.max(0, deadline - performance.now())
            if (remaining <= 0) break
            await waitForWake(Math.min(500, remaining), stop.signal, undefined, tokenBefore)
            tokenBefore = readWakeToken()
            snap = readWakeEvents(db, repoSlug, { afterId: args.after, limit: args.limit })
          }
          if (consumerId && !stop.signal.aborted) {
            recordOrchestratorConsumerHeartbeat(db, repoSlug, consumerId, {
              state: 'active',
              lastEventId: snap.lastEventId,
            })
          }
        }
        const consumer = readOrchestratorConsumerHeartbeat(db, repoSlug)
        console.log(
          JSON.stringify(
            {
              repo: repoSlug,
              observable: true,
              changed: snap.events.length > 0,
              lastEventId: snap.lastEventId,
              ...(snap.hasMore ? { hasMore: true } : {}),
              events: snap.events,
              triggers: [...new Set(snap.events.map((e) => e.kind))],
              consumer,
              ...(stop.signal.aborted
                ? { callCancelled: true, workersAffected: false, autoResume: false }
                : {}),
            },
            null,
            2,
          ),
        )
      } finally {
        process.off('SIGTERM', requestStop)
        process.off('SIGINT', requestStop)
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Events command failed.')
    process.exitCode = 1
  } finally {
    db?.close()
  }
} else if (args.action === 'agent') {
  if (args.via && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(args.via)) throw Error('Use an SSH host alias.')
  const agent = agentId(args.name)
  const command = args.via ? 'ssh' : process.execPath
  const prefix = args.via
    ? ['-T', '-o', 'BatchMode=yes', args.via, 'bakery']
    : [fileURLToPath(import.meta.url)]
  console.log(
    JSON.stringify(
      { mcpServers: { bakery: { command, args: [...prefix, 'mcp', '--agent', agent] } } },
      null,
      2,
    ),
  )
} else if (args.action === 'mcp') {
  if (args.agent) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}@[0-9a-f-]{36}$/.test(args.agent)) throw Error('Use bakery agent NAME.')
    process.env.BAKERY_AGENT = args.agent
  }
  await import('../mcp.ts')
} else {
  const { coordinate } = await import('../coordinator.ts')
  const { closeAuth } = await import('../auth.ts')
  try {
    if (args.action === 'integrate' && args.watch) {
      const { randomUUID } = await import('node:crypto')
      const { markWriterStopped, openCoordinationDb } = await import('../fleet.ts')
      const { readWakeToken, waitForWake } = await import('../telemetry.ts')
      const writerInstanceId = randomUUID()
      const stop = new AbortController()
      const requestStop = () => stop.abort()
      process.once('SIGTERM', requestStop)
      process.once('SIGINT', requestStop)
      try {
        while (!stop.signal.aborted) {
          const tokenBefore = readWakeToken()
          try {
            const result = (await coordinate('integrate', { ...args, writerInstanceId })) as {
              next: string
              reason?: string
            }
            console.log(JSON.stringify(result))
            if (stop.signal.aborted) break
            if (result.next === 'wait') {
              const waitMs = result.reason === 'workflow_run_not_spawned' ? 5000 : 15000
              await waitForWake(waitMs, stop.signal, undefined, tokenBefore)
            } else if (result.next === 'idle') await waitForWake(30000, stop.signal, undefined, tokenBefore)
          } catch (error) {
            if (stop.signal.aborted) break
            console.error(error instanceof Error ? error.message : 'Reconcile before retrying.')
            await waitForWake(30000, stop.signal, undefined, tokenBefore)
          }
        }
      } finally {
        let stopDb
        try {
          stopDb = openCoordinationDb()
          markWriterStopped(stopDb, args.repo, writerInstanceId, 'stopped')
        } catch {
          // Best-effort clean shutdown heartbeat marker.
        } finally {
          stopDb?.close()
        }
      }
    } else {
      const result = await coordinate(args.action, args)
      console.log(JSON.stringify(result, null, 2))
      if (result && typeof result === 'object' && 'stale' in result && result.stale) process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not read the repository.')
    process.exitCode = 1
  } finally {
    closeAuth()
  }
}
