import { payload, type Choice } from '../src/issueStatus.ts'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'

// A short-lived SQLite writer lock coordinates the desktop and separate MCP
// processes. The database never contains any credential.
export function windowsSession(clientId, vault, request = fetch, lockPath = ':memory:') {
  async function exclusive<T>(operation: () => Promise<T>) {
    const db = new DatabaseSync(lockPath)
    try {
      for (let i = 0; i < 350; i++) {
        try {
          db.exec('BEGIN IMMEDIATE')
        } catch (error) {
          if (error.errcode !== 5) throw error
          await sleep(100)
          continue
        }
        return await operation()
      }
      throw Error('GitHub session is busy. Try again.')
    } finally {
      db.close()
    }
  }
  let challenge
  const login = async () => clientId && JSON.parse(await vault.getPassword())
  const identity = ({ id, login }) => ({ id: String(id), login })

  class Unauthorized extends Error {}
  async function github(url, token, body = undefined, remove = false, patch = false) {
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'Bakery' }
    if (token) headers.Authorization = 'Bearer ' + token
    if (typeof body === 'string') headers['Content-Type'] = 'application/json'
    const result = await request(url, {
      headers, body, method: patch ? 'PATCH' : remove ? 'DELETE' : body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    })
    if (result.status === 401) throw new Unauthorized('Session expired. Sign out and sign in again.')
    if (result.status===403 || result.status===429) throw Error(result.headers.get('X-RateLimit-Remaining')==='0' || result.status===429 ? 'GitHub rate limit reached. Try again later.' : 'Check the repository access granted to Bakery on GitHub.')
    if (!result.ok) throw Error('GitHub ' + result.status + '. Check access or sign in again.')
    return result.json()
  }

  const oauth = (path, fields = {}) => github('https://github.com/login/' + path, null,
    new URLSearchParams({ client_id: clientId, ...fields }))

  const tokens = (grant) => ({
    token: grant.access_token,
    refresh: grant.refresh_token,
  })

  async function renew(previous) {
    return exclusive(async () => {
      const active = await login()
      if (active?.id !== previous.id) throw Error('Account changed. Reopen Bakery.')
      if (active.token !== previous.token) return active
      const grant = await oauth('oauth/access_token', {
        grant_type: 'refresh_token', refresh_token: active.refresh,
      })
      if (!grant.access_token || !grant.refresh_token)
        throw Error(grant.error === 'bad_refresh_token' ? 'Session expired. Sign out and sign in again.' : 'GitHub refresh unavailable. Try again.')
      if ((await login())?.token !== active.token) throw Error('Account changed. Reopen Bakery.')
      const renewed = { ...identity(active), ...tokens(grant) }
      await vault.setPassword(JSON.stringify(renewed))
      return renewed
    })
  }

  return async ({ action, account, path, query, label, removePriority, issueStatus, removeStage }: {removeStage?: string; issueStatus?: Choice; removePriority?: string; label?: string; action?: string; account?: string; path?: string; query?: string}) => {
    if (!clientId) {
      if (action === 'status') return { configured: false }
      throw Error('Configure a GitHub App first.')
    }
    if (action === 'cancel' || action === 'signOut') challenge = null
    if (action === 'signOut') await exclusive(() => vault.deleteCredential())
    if (action === 'start') {
      const code = await oauth('device/code')
      if (!code.device_code) throw Error('Check GitHub Device Flow settings.')
      const delay = Math.max(5, code.interval)
      challenge = { code: code.device_code, delay, expires: Date.now() + code.expires_in * 1000,
        next: Date.now() + delay * 1000 }
      return { code: code.user_code, delay }
    }
    if (action === 'poll') {
      const pending = challenge
      if (!pending || Date.now() >= pending.expires) return { error: 'Code expired. Try again.' }
      if (Date.now() < pending.next) return { delay: pending.delay }
      pending.next = Date.now() + pending.delay * 1000
      const grant = await oauth('oauth/access_token', {
        device_code: pending.code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      })
      if (grant.error === 'slow_down') pending.delay += 5
      if (['authorization_pending', 'slow_down'].includes(grant.error)) {
        pending.next = Date.now() + pending.delay * 1000
        return { delay: pending.delay }
      }
      if (!grant.access_token) return { error: 'GitHub did not approve the sign-in.' }
      const user = identity(await github('https://api.github.com/user', grant.access_token))
      await exclusive(async () => {
        if (await login() || challenge !== pending) throw Error('Sign-in cancelled.')
        challenge = null
        await vault.setPassword(JSON.stringify({ ...user, ...tokens(grant) }))
      })
      return user
    }
    const current = await login()
    if (action) return current ? identity(current) : { configured: true }
    if (!current || current.id !== account) throw Error('Account changed. Reopen Bakery.')
    if (removeStage) {
      if (query || label || removePriority || issueStatus || !/^repos\/[\w-]+\/[\w.-]+\/issues\/[1-9][0-9]*\/labels$/.test(path) || /\/\.{1,2}\//.test(path) ||
          !/^bakery:(ready|running|review|blocked|verify|train)$/.test(removeStage)) throw Error('Invalid Bakery stage')
      path += '/' + encodeURIComponent(removeStage)
    }
    if (issueStatus && (query || label || removePriority || !/^repos\/[\w-]+\/[\w.-]+\/issues\/[1-9][0-9]*$/.test(path) || /\/\.{1,2}\//.test(path))) throw Error('Invalid issue path')
    if (query && (path !== 'graphql' || !query.startsWith('query Bakery {'))) throw Error('Invalid query')
    if (label && (query || !/^repos\/[\w-]+\/[\w.-]+(?:\/issues\/[1-9][0-9]*)?\/labels$/.test(path) || /\/\.{1,2}\//.test(path))) throw Error('Invalid label path')
    if (removePriority) {
      if (query || label || !/^repos\/[\w-]+\/[\w.-]+\/issues\/[1-9][0-9]*\/labels$/.test(path) || /\/\.{1,2}\//.test(path) || !/^(priority[: -]+)?p[0-4]$/i.test(removePriority)) throw Error('Invalid priority')
      path += '/' + encodeURIComponent(removePriority)
    }
    const perform = (token: string) => github('https://api.github.com/' + path, token,
      issueStatus ? JSON.stringify(payload(issueStatus)) : query ? JSON.stringify({ query }) : label, !!removePriority || !!removeStage, !!issueStatus)
    const result = await perform(current.token).catch(async error => {
      if (!(error instanceof Unauthorized) || !current.refresh) throw error
      return perform((await renew(current)).token)
    })
    if ((await login())?.id !== account) throw Error('Account changed. Reopen Bakery.')
    return result
  }
}
