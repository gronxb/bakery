import React, { useEffect, useState } from 'react'
import { useWindowDimensions } from '@bake-native/react'
import { Account } from './Account'
import { Action, Alert } from './Workspace'
import { Icon } from './Icon'
import { copyText, desktopRequest, ios } from './mobile'

type Props = React.ComponentProps<typeof Account> & { close: () => void }

export function Settings({ account, change, close }: Props) {
  const [skill, setSkill] = useState<'checking' | 'available' | 'installing' | 'installed' | 'new'>(
    'checking',
  )
  const [copied, mark] = useState(false)
  const [error, report] = useState('')
  const narrow = useWindowDimensions().width < 560
  useEffect(() => {
    if (ios) return
    desktopRequest('skill-status')
      .then((r) => setSkill(r.installed ? 'installed' : 'available'))
      .catch(() => setSkill('available'))
  }, [])
  useEffect(() => {
    if (!copied) return
    const id = setTimeout(() => mark(false), 2500)
    return () => clearTimeout(id)
  }, [copied])
  async function install() {
    if (skill !== 'available') return
    setSkill('installing')
    report('')
    try {
      await desktopRequest('install-skill', {})
      setSkill('new')
    } catch (e) {
      setSkill('available')
      report(e.message)
    }
  }
  async function configure() {
    report('')
    try {
      await copyText(JSON.stringify(await desktopRequest('mcp-config'), null, 2))
      mark(true)
    } catch {
      report('Could not copy the MCP configuration. Try again.')
    }
  }
  const installed = skill === 'installed' || skill === 'new'
  return (
    <view className="flex-1 min-h-0 bg-white">
      <view className="bar flex-row items-center gap-2 shrink-0">
        <Icon name="settings" />
        <text className="font-medium flex-1">Settings</text>
        <Action icon="close" label="Close settings" on={close} />
      </view>
      <scroll-view className="flex-1 min-h-0">
        <view className="w-full max-w-[660px] self-center px-5 py-8 gap-7">
          <view className="gap-3">
            <text className="text-[16px] font-semibold">GitHub account</text>
            <view className="surface p-4 flex-row items-center gap-3">
              <view className="settingIcon">
                <Icon name="github" />
              </view>
              <view className="flex-1 min-w-0">
                <Account account={account} change={change} />
              </view>
            </view>
          </view>
          {!ios && (
            <view className="gap-3">
              <text className="text-[16px] font-semibold">Agent integrations</text>
              <view className="surface">
                {['MCP server', 'Codex skill'].map((title, i) => (
                  <view
                    key={title}
                    className={
                      'gap-3 p-4 ' +
                      (i ? 'sectionDivider ' : '') +
                      (narrow ? 'items-start' : 'flex-row items-center')
                    }
                  >
                    <view className={'flex-row gap-3 ' + (narrow ? 'w-full' : 'flex-1 min-w-0')}>
                      <view className="settingIcon">
                        <Icon name={i ? 'terminal' : 'plug'} />
                      </view>
                      <view className="gap-1 flex-1 min-w-0">
                        <text className="font-medium text-sm">{title}</text>
                        <text className="text-xs text-muted leading-[18px]">
                          {!i
                            ? 'Connect your MCP client to Bakery’s local server.'
                            : skill === 'new'
                              ? 'Start a new Codex session to use bakery-swarm.'
                              : 'Plan parallel GitHub work with bakery-swarm.'}
                        </text>
                      </view>
                    </view>
                    {!i ? (
                      <Action icon={copied ? 'check' : 'copy'} on={configure} outlined>
                        {copied ? 'Copied' : 'Copy MCP config'}
                      </Action>
                    ) : installed ? (
                      <view className="flex-row gap-1.5 items-center px-2">
                        <Icon name="Done" />
                        <text className="text-xs font-medium text-success">Installed</text>
                      </view>
                    ) : skill === 'available' ? (
                      <Action on={install} outlined>
                        Install Codex skill
                      </Action>
                    ) : (
                      <spinner size={16} />
                    )}
                  </view>
                ))}
              </view>
            </view>
          )}
        </view>
      </scroll-view>
      <Alert message={error} dismiss={() => report('')} />
    </view>
  )
}
