import React, { useEffect, useState } from 'react'
import { View as V, Text as T, Pressable } from '@bake-native/react'
import { auth, openLink, ios, copyText } from './mobile'
import { Icon } from './Icon'
import { Action } from './Workspace'

type Props = {
  account: { id?: string; login?: string; configured?: boolean }
  change: (account: Props['account']) => void
}
export function Account({ account, change }: Props) {
  const [challenge, setChallenge] = useState<{ code: string; delay: number }>(null)
  const [copied, mark] = useState(false)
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
  async function copyCode(open = false) {
    report('')
    try {
      await copyText(challenge.code)
      mark(true)
    } catch {
      report('Copy unavailable. Enter the code manually.')
    }
    if (open) {
      try {
        await (ios ? openLink('https://github.com/login/device') : auth('open'))
      } catch {
        report('Open github.com/login/device to enter the code.')
      }
    }
  }
  async function run(action) {
    mark(false)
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
    <V className={!ios && !account.login && account.configured ? 'editor loginForm' : 'editor'}>
      {account.login ? (
        <V className="line">
          <T className="grow">@{account.login}</T>
          <Action on={() => run('signOut')}>Sign out</Action>
        </V>
      ) : challenge ? (
        <>
          <Pressable accessibilityLabel="Copy device code" onPress={() => copyCode()}>
            <V className="line codeBox">
              <T className="grow deviceCode">{challenge.code}</T>
              <Icon name={copied ? 'check' : 'copy'} />
              <T className="muted">{copied ? 'Copied' : 'Copy'}</T>
            </V>
          </Pressable>
          <T className="muted">Enter this code on GitHub, then return to Bakery.</T>
          <V className="line">
            <Action icon="github" active on={() => copyCode(true)}>
              Copy code &amp; open GitHub
            </Action>
            <Action on={() => run('cancel')}>Cancel</Action>
          </V>
        </>
      ) : !ios && account.configured ? (
        <Pressable accessibilityLabel="Sign in with GitHub" onPress={() => run('start')}>
          <V className="line githubLogin">
            <Icon name="github" tone="#ffffff" />
            <T className="loginText">{busy ? 'Connecting…' : 'Sign in with GitHub'}</T>
          </V>
        </Pressable>
      ) : account.configured ? (
        <Action icon="github" active on={() => run('start')}>
          {busy ? 'Connecting…' : 'Sign in with GitHub'}
        </Action>
      ) : (
        <T className="muted">Public access · Configure a GitHub App to sign in.</T>
      )}
      {!!error && (
        <V className="accountError">
          <T className="grow errorText">{error}</T>
          <Action icon="close" label="Dismiss error" on={() => report('')} />
        </V>
      )}
    </V>
  )
}
