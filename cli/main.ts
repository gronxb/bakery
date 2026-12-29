#!/usr/bin/env node
import { argument, command, constant, option } from '@optique/core/primitives'
import { object, or } from '@optique/core/constructs'
import { multiple, withDefault, optional } from '@optique/core/modifiers'
import { integer, string } from '@optique/core/valueparser'
import { message } from '@optique/core/message'
import { agentId } from '../agentId.ts'
import { fileURLToPath } from 'node:url'
import { run } from '@optique/run'

const repo = argument(string({ metavar: 'OWNER/REPO' }))
const number = integer({ min: 1, metavar: 'PR' })
const limit = withDefault(option('-l', '--limit', integer({ min: 1, max: 64 })), 8)
const parser = or(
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
if (args.action === 'agent') {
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
    const result = await coordinate(args.action, args)
    console.log(JSON.stringify(result, null, 2))
    if (result && typeof result === 'object' && 'stale' in result && result.stale) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not read the repository.')
    process.exitCode = 1
  } finally {
    closeAuth()
  }
}
