import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { closeAuth } from './auth.ts'
import { execute } from './engine.ts'
import { changes } from './sync.ts'

const server = new McpServer({ name: 'bakery', version: '0.1.0' })
const repo = z.string().describe('GitHub owner/repo')
const issue = {
  repo,
  number: z.number().int().positive(),
  revision: z.string().optional(),
  refresh: z.boolean().optional(),
}
function tool(action, description, inputSchema) {
  server.registerTool(
    'bakery_' + action,
    { description, inputSchema, annotations: { readOnlyHint: !['update', 'set_priority'].includes(action) } },
    async (args) => {
      try {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(await execute(action, args, args.refresh ? 'refresh' : 'auto')),
            },
          ],
        }
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: e.message }] }
      }
    },
  )
}
tool(
  'search',
  'Root issues (all states by default). Supply a query to search children and closed issues too.',
  {
    repo,
    refresh: z.boolean().optional(),
    query: z.string().optional(),
    group: z.enum(['Open', 'Active', 'Closed']).optional(),
  },
)
tool('get', 'Issue, children, recent evidence, linked PRs and default branch checks', issue)
tool('get_priority', 'Read priority labels and revision', issue)
const edit = {
  repo,
  number: z.number().int().positive(),
  version: z.string().describe('Last returned version, or revision if no local edits'),
}
tool('update', 'Stage local edits in SQLite only. No GitHub publish.', { ...edit, patch: changes })
tool('set_priority', 'Stage local priority only. No GitHub publish.', {
  ...edit,
  patch: z.object({ priority: z.enum(['P0', 'P1', 'P2', 'P3', 'P4']).nullable() }),
})
process.stdin.on('end', closeAuth)
await server.connect(new StdioServerTransport())
