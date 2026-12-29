import { forViewer } from './markdown.ts'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { auth, closeAuth } from './auth.ts'
import { coordinate } from './coordinator.ts'
import { publishPriority, priorityRepo } from './priority.ts'
import { installSkill, skillInstalled } from './skill.ts'
import { config } from './setup.ts'
import { execute } from './engine.ts'

const windows = process.platform === 'win32'
const host = '127.0.0.1:4387'
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json')
  if (req.headers.host !== host || req.headers.origin || req.headers['x-bakery'] !== 'preview') {
    return res.writeHead(403).end('{}')
  }
  try {
    const url = new URL(req.url, 'http://' + host)
    const action = url.pathname.slice(1)
    if (req.method === 'GET' && action === 'skill-status') return res.end(JSON.stringify({installed: skillInstalled()}))
    if (req.method === 'GET' && action === 'mcp-config') return res.end(JSON.stringify(config))
    if (
      req.method === 'POST' &&
      ['update', 'discard', 'auth', 'install-skill', 'queue-priority'].includes(action) &&
      req.headers['content-type'] === 'application/json'
    ) {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (body.length > 4096) throw Error('Request too large')
      }
      if (action === 'queue-priority') return res.end(JSON.stringify(await publishPriority(JSON.parse(body))))
      if (action === 'install-skill') return res.end(JSON.stringify(installSkill()))
      if (action === 'auth') {
        const { method } = JSON.parse(body)
        if (method === 'open') {
          const url = 'https://github.com/login/device'
          if (windows) spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore' })
          else spawn('/usr/bin/open', [url], { stdio: 'ignore' })
          return res.end('{}')
        }
        if (!['status', 'start', 'poll', 'cancel', 'signOut'].includes(method)) throw Error('Invalid action')
        return res.end(JSON.stringify(await auth(method)))
      }
      return res.end(JSON.stringify(forViewer(await execute(action, JSON.parse(body)))))
    }
    if (req.method === 'GET' && action === 'next') {
      const repo = url.searchParams.get('repo')
      const account = url.searchParams.get('account')
      if (!repo || !account) throw Error('Missing repository or account')
      const board = await coordinate('next', { repo, account })
      return res.end(
        JSON.stringify({ board, editable: account !== 'public' && repo.toLowerCase() === priorityRepo }),
      )
    }
    if (req.method !== 'GET' || !['repos', 'search', 'get'].includes(action))
      throw Error('Unsupported operation')
    const params = Object.fromEntries(url.searchParams)
    const args = { ...params, number: Number(params.number), mode: params.mode }
    const result = forViewer(await execute(action, args, args.mode))
    res.end(JSON.stringify(result && action === 'repos' ? { ...result, initial: process.argv[2] } : result))
  } catch (e) {
    res.writeHead(400).end(JSON.stringify({ error: e.message }))
  }
})
server.listen(4387, '127.0.0.1', () => {
  console.log('Bakery Preview listening on ' + host)
  const executable = windows ? 'windows/Bakery.exe' : 'Bakery.app/Contents/MacOS/Bakery'
  const app = spawn('dist/standalone/' + executable, [], { stdio: 'inherit' })
  app.on('exit', (code) => {
    closeAuth()
    server.close()
    process.exitCode = code
  })
})
