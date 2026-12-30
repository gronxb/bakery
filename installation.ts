import { createAppAuth } from '@octokit/auth-app'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

type Settings = {
  appId: number
  installationId: number
  repositoryId: number
  repo: string
  directLanding?: boolean
}
type Request = {
  action?: string
  repo?: string
  account?: string
  path?: string
  query?: string
}

function loadInstallation(file: string) {
  const dir = dirname(file)
  const key = join(dir, 'app.pem')
  for (const path of [dir, file, key]) {
    const info = lstatSync(path)
    if (
      !process.getuid ||
      info.uid !== process.getuid() ||
      (info.mode & 0o077) ||
      !(path === dir ? info.isDirectory() : info.isFile())
    )
      throw Error('Require an owner-only installation directory and files.')
  }
  const config: Settings = JSON.parse(readFileSync(file, 'utf8'))
  const { appId, installationId, repositoryId, repo } = config
  if (
    ![appId, installationId, repositoryId].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !/^[a-z0-9-]+\/[a-z0-9_][a-z0-9_.-]*$/i.test(repo)
  )
    throw Error('Invalid installation configuration.')
  return { config: { ...config, repo: repo.toLowerCase() }, privateKey: readFileSync(key, 'utf8') }
}

export function installation(file: string) {
  const { config, privateKey } = loadInstallation(file)
  const { appId, installationId, repositoryId } = config
  const grant = createAppAuth({ appId, privateKey })
  return installationReader(config, async (refresh) => {
    const { token } = await grant({
      type: 'installation',
      installationId,
      repositoryIds: [repositoryId],
      refresh,
      permissions: {
        issues: 'read',
        metadata: 'read',
        contents: 'read',
        pull_requests: 'read',
        checks: 'read',
        statuses: 'read',
      },
    })
    return token
  })
}

// Mints a short-lived, single-repository contents:read token for candidate inspection on private HTTPS repos.
export async function installationReaderGitEnv(file: string, repo: string): Promise<Record<string, string>> {
  const { config, privateKey } = loadInstallation(file)
  if (!config.directLanding || config.repo !== repo.toLowerCase())
    throw Error('Direct-landing installation not authorized for this repository.')
  const grant = createAppAuth({ appId: config.appId, privateKey })
  const { token } = await grant({
    type: 'installation',
    installationId: config.installationId,
    repositoryIds: [config.repositoryId],
    permissions: { contents: 'read', metadata: 'read' },
  })
  const basic = Buffer.from('x-access-token:' + token, 'utf8').toString('base64')
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + basic,
  }
}

// Mints a short-lived, single-repository contents:write token solely for the designated direct-landing writer.
export async function installationWriterGitEnv(file: string, repo: string): Promise<Record<string, string>> {
  const { config, privateKey } = loadInstallation(file)
  if (!config.directLanding || config.repo !== repo.toLowerCase())
    throw Error('Direct-landing writer installation not authorized for this repository.')
  const grant = createAppAuth({ appId: config.appId, privateKey })
  const { token } = await grant({
    type: 'installation',
    installationId: config.installationId,
    repositoryIds: [config.repositoryId],
    permissions: { contents: 'write', metadata: 'read' },
  })
  const basic = Buffer.from('x-access-token:' + token, 'utf8').toString('base64')
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + basic,
  }
}

export function installationReader(config: Settings, token: (refresh: boolean) => Promise<string>, send = fetch) {
  const { repo, installationId, repositoryId, directLanding } = config
  const id = 'app-' + installationId + '-' + repositoryId
  const root = '/repos/' + repo
  const [owner, name] = repo.split('/')
  const prefix = 'query Bakery {repository(owner:"' + owner + '",name:"' + name + '"){'
  return async (request: Request) => {
    if (request.repo && request.repo.toLowerCase() !== repo) throw Error('Outside the installation repository.')
    if (request.action === 'status')
      return { id, login: 'GitHub App', readOnly: true, ...(directLanding ? { directLanding: true } : {}) }
    const { account, path, query, ...other } = request
    if (account !== id || !path || Object.keys(other).length) throw Error('Read-only installation.')
    const url = new URL('https://api.github.com/' + path)
    if (
      path === 'graphql'
        ? !query?.startsWith(prefix)
        : query !== undefined || !(url.pathname === root || url.pathname.startsWith(root + '/'))
    )
      throw Error('Outside the installation repository.')
    async function read(refresh: boolean) {
      const bearer = await token(refresh).catch(() => {
        throw Error('Could not authorize GitHub App installation.')
      })
      return send(url, {
        headers: { authorization: 'Bearer ' + bearer, 'User-Agent': 'Bakery', 'Content-Type': 'application/json' },
        method: query ? 'POST' : 'GET',
        body: query ? JSON.stringify({ query }) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      })
    }
    let result = await read(false)
    if (result.status === 401) result = await read(true)
    if (!result.ok) throw Error('GitHub App request failed (' + result.status + ').')
    return result.json()
  }
}
