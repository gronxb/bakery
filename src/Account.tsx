import React, { useEffect, useState } from 'react'
import { View as V, Text as T } from '@bake-native/react'
import { auth, openLink, ios } from './mobile'
import { Action } from './Workspace'

export function Account({ account, change }) {
  const [challenge, setChallenge] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, report] = useState('')
  useEffect(() => {
    if (!challenge) return
    let stopped = false
    let timer
    async function poll() {
      try {
        const result = await auth('poll')
        if (stopped) return
        if (result.id) return change(result)
        if (result.delay) timer = setTimeout(poll, result.delay * 1000)
        else {
          report(result.error || 'Sign-in cancelled')
          setChallenge(null)
        }
      } catch {
        if (!stopped) {
          report('Could not finish sign-in. Try again.')
          setChallenge(null)
        }
      }
    }
    timer = setTimeout(poll, challenge.delay * 1000)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [challenge])
  async function run(action) {
    if (busy) return
    setBusy(true)
    report('')
    try {
      const result = await auth(action)
      if (action === 'start' && result.code) setChallenge(result)
      else {
        setChallenge(null)
        change(result)
      }
    } catch {
      report('GitHub sign-in failed. Check connectivity and Device Flow settings.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <V className="editor">
      {account.login ? (
        <V className="line">
          <T className="grow">@{account.login}</T>
          <Action on={() => run('signOut')}>Sign out</Action>
        </V>
      ) : challenge ? (
        <>
          <T className="title">{challenge.code}</T>
          <T className="muted">Enter this code on GitHub, then return to Bakery.</T>
          <V className="line">
            <Action icon="github" active on={() => (ios ? openLink('https://github.com/login/device') : auth('open'))}>
              Open GitHub
            </Action>
            <Action on={() => run('cancel')}>Cancel</Action>
          </V>
        </>
      ) : account.configured ? (
        <Action icon="github" active on={() => run('start')}>
          {busy ? 'Connecting…' : 'Sign in with GitHub'}
        </Action>
      ) : (
        <T className="muted">Public access · Configure a GitHub App to sign in.</T>
      )}
      {!!error && <T className="pending">{error}</T>}
    </V>
  )
}
