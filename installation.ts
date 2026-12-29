import { createAppAuth } from '@octokit/auth-app'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

type Settings = { appId: number; installationId: number; repositoryId: number; repo: string }
type Request = {
  action?: string
  repo?: string
  account?: string
  path?: string
  query?: string
}

export function installation(file: string) {
  const dir = dirname(file)
  const key = join(dir, 'app.pem')
  for (const path of [dir, file, key]) {
    const info = lstatSync(path)
    if (!process.getuid || info.uid !== process.getuid() || (info.mode & 0o077) ||
        !(path === dir ? info.isDirectory() : info.isFile()))
      throw Error('Require an owner-only installation directory and files.')
  }
  const config: Settings = JSON.parse(readFileSync(file, 'utf8'))
  const { appId, installationId, repositoryId, repo } = config
  if (![appId, installationId, repositoryId].every(n => Number.isSafeInteger(n) && n > 0) ||
      !/^[a-z0-9-]+\/[a-z0-9_][a-z0-9_.-]*$/.test(repo))
    throw Error('Invalid installation configuration.')
  const grant = createAppAuth({ appId, privateKey: readFileSync(key, 'utf8') })
  return installationReader(config, async (refresh) => {
    const { token } = await grant({
      type: 'installation', installationId, repositoryIds: [repositoryId], refresh,
      permissions: { issues: 'read', metadata: 'read', contents: 'read', pull_requests: 'read', checks: 'read', statuses: 'read' },
    })
    return token
  })
}

export function installationReader(config: Settings, token: (refresh: boolean) => Promise<string>, send = fetch) {
  const { repo, installationId, repositoryId } = config
  const id = 'app-' + installationId + '-' + repositoryId
  const root = '/repos/' + repo
  const [owner, name] = repo.split('/')
  const prefix = 'query Bakery {repository(owner:"' + owner + '",name:"' + name + '"){'
  return async (request: Request) => {
    if (request.repo && request.repo.toLowerCase() !== repo) throw Error('Outside the installation repository.')
    if (request.action === 'status') return { id, login: 'GitHub App', readOnly: true }
    const { account, path, query, ...other } = request
    if (account !== id || !path || Object.keys(other).length) throw Error('Read-only installation.')
    const url = new URL('https://api.github.com/' + path)
    if (path === 'graphql' ? !query?.startsWith(prefix) :
        query !== undefined || !(url.pathname === root || url.pathname.startsWith(root + '/')))
      throw Error('Outside the installation repository.')
    async function read(refresh: boolean) {
      const bearer = await token(refresh).catch(() => { throw Error('Could not authorize GitHub App installation.') })
      return send(url, {
        headers: { authorization: 'Bearer ' + bearer, 'User-Agent': 'Bakery', 'Content-Type': 'application/json' },
        method: query ? 'POST' : 'GET', body: query ? JSON.stringify({ query }) : undefined,
        redirect: 'error', signal: AbortSignal.timeout(30000),
      })
    }
    let result = await read(false)
    if (result.status === 401) result = await read(true)
    if (!result.ok) throw Error('GitHub App request failed (' + result.status + ').')
    return result.json()
  }
}
