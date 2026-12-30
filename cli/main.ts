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
const cap = choice(['build', 'review', 'linux', 'macos', 'windows'] as const)

const slotCommand = command(
  'slot',
  or(
    command(
      'enroll',
      object({
        action: constant('slot_enroll' as const),
        repo,
        name: argument(string({ metavar: 'NAME' })),
        caps: multiple(option('--cap', cap), { min: 1, max: 5 }),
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

const parser = or(
  command(
    'host',
    object({
      action: constant('host' as const),
      repo,
      port,
      bind,
      publicHost: optional(option('--public-host', string({ metavar: 'HOSTNAME' }))),
    }),
    {
      brief: message`Serve registered worker slots on loopback, Tailscale, or both.`,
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
  command(
    'train',
    object({
      action: constant('train' as const),
      repo,
      ifApproved: multiple(option('--if-approved', number), { max: 100 }),
    }),
    { brief: message`Preview train order. Repeat --if-approved for each hypothetical PR.` },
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
  const { host } = await import('../fleet.ts')
  const started = await host(args.repo, {
    port: args.port,
    bind: args.bind,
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
      const { summarizeTelemetry } = await import('../telemetry.ts')
      const { runtimeStatus } = await import('../runtime.ts')
      console.log(
        JSON.stringify(
          {
            ...summarizeTelemetry(db, repoSlug, { sinceHours: args.hours, limit: args.limit }),
            runtime: runtimeStatus(),
          },
          null,
          2,
        ),
      )
    } else if (args.action === 'fleet_status') {
      const { candidates } = await import('../candidates.ts')
      let config
      if (process.env.BAKERY_FLEET_FILE) {
        const { fleetConfig } = await import('../landing.ts')
        config = fleetConfig(repoSlug)
      }
      const listed = fleetSlots(db, repoSlug).list(config)
      const queue = candidates(db, repoSlug)
      const activeCaps = listed.filter((s) => !s.revoked).map((s) => s.roles)
      console.log(
        JSON.stringify(
          {
            repo: repoSlug,
            ...queue.status(),
            metrics: queue.metrics(activeCaps),
            telemetry: queue.telemetry({ sinceHours: 24, limit: 0 }),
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
          const { fleetConfig } = await import('../landing.ts')
          config = fleetConfig(repoSlug)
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
      const { readWakeToken, waitForWake } = await import('../telemetry.ts')
      const stop = new AbortController()
      const requestStop = () => stop.abort()
      process.once('SIGTERM', requestStop)
      process.once('SIGINT', requestStop)
      while (!stop.signal.aborted) {
        const tokenBefore = readWakeToken()
        try {
          const result = (await coordinate('integrate', args)) as { next: string }
          console.log(JSON.stringify(result))
          if (stop.signal.aborted) break
          if (result.next === 'wait') await waitForWake(15000, stop.signal, undefined, tokenBefore)
          else if (result.next === 'idle') await waitForWake(30000, stop.signal, undefined, tokenBefore)
        } catch (error) {
          if (stop.signal.aborted) break
          console.error(error instanceof Error ? error.message : 'Reconcile before retrying.')
          await waitForWake(30000, stop.signal, undefined, tokenBefore)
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
