#!/usr/bin/env node
import { argument, command, constant, option } from '@optique/core/primitives'
import { object, or } from '@optique/core/constructs'
import { multiple, withDefault } from '@optique/core/modifiers'
import { integer, string } from '@optique/core/valueparser'
import { message } from '@optique/core/message'
import { run } from '@optique/run'

const repo = argument(string({metavar:'OWNER/REPO'}))
const number = integer({min:1, metavar:'PR'})
const limit = withDefault(option('-l','--limit',integer({min:1,max:64})), 8)
const parser = or(
  command('mcp', constant({action:'mcp'} as const), {brief:message`Serve Bakery over stdio.`}),
  command('next', object({action:constant('next' as const),repo,limit}), {brief:message`Show live checks, PRs and work candidates.`}),
  command('swarm', object({action:constant('swarm' as const),repo,limit}), {brief:message`Plan parallel work without dispatching agents.`}),
  command('gate', object({action:constant('gate' as const),repo,number:argument(number)}), {brief:message`Inspect one PR against the current base.`}),
  command('train', object({action:constant('train' as const),repo,ifApproved:multiple(option('--if-approved',number),{max:100})}),
    {brief:message`Preview train order. Repeat --if-approved for each hypothetical PR.`}),
)
const args = run(parser,{programName:'bakery',help:'both',completion:'command'})
if (args.action === 'mcp') {
  await import('../mcp.ts')
} else {
  const { coordinate } = await import('../coordinator.ts')
  const { closeAuth } = await import('../auth.ts')
  try {
    const result = await coordinate(args.action, args)
    console.log(JSON.stringify(result,null,2))
    if (result && typeof result === 'object' && 'stale' in result && result.stale) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not read the repository.')
    process.exitCode = 1
  } finally {
    closeAuth()
  }
}
