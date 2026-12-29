import React, { useEffect, useState } from 'react'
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
    <view className={!ios && !account.login && account.configured ? 'gap-2 min-h-[122px]' : 'gap-2'}>
      {account.login ? (
        <view className="flex-row items-center gap-2">
          <text className="flex-1 min-w-0 font-medium text-sm leading-[22px] min-h-[22px]" numberOfLines={1}>@{account.login}</text>
          <Action outlined on={() => run('signOut')}>Sign out</Action>
        </view>
      ) : challenge ? (
        <>
          <pressable accessibilityLabel="Copy device code" onPress={() => copyCode()}>
            <view className="flex-row items-center gap-1.5 rounded-lg px-3 py-2.5 bg-[#f4f4f6]">
              <text className="flex-1 min-h-0 min-w-0 font-mono text-[19px] font-semibold">{challenge.code}</text>
              <Icon name={copied ? 'check' : 'copy'} />
              <text className="text-xs text-muted">{copied ? 'Copied' : 'Copy'}</text>
            </view>
          </pressable>
          <text className="text-xs text-muted">Enter this code on GitHub, then return to Bakery.</text>
          <view className="flex-row items-center gap-2">
            <Action icon="github" active on={() => copyCode(true)}>
              Copy code &amp; open GitHub
            </Action>
            <Action on={() => run('cancel')}>Cancel</Action>
          </view>
        </>
      ) : !ios && account.configured ? (
        <pressable accessibilityLabel="Sign in with GitHub" onPress={() => run('start')}>
          <view className="flex-row items-center gap-2 githubLogin">
            <Icon name="github" tone="#ffffff" />
            <text className="text-sm text-white font-semibold">{busy ? 'Connecting…' : 'Sign in with GitHub'}</text>
          </view>
        </pressable>
      ) : account.configured ? (
        <Action icon="github" active on={() => run('start')}>
          {busy ? 'Connecting…' : 'Sign in with GitHub'}
        </Action>
      ) : (
        <text className="text-xs text-muted">Public access · Configure a GitHub App to sign in.</text>
      )}
      {!!error && (
        <view className="accountError">
          <text className="flex-1 min-h-0 min-w-0 text-danger text-[13px]">{error}</text>
          <Action icon="close" label="Dismiss error" on={() => report('')} />
        </view>
      )}
    </view>
  )
}
