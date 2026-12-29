import React, { useState } from 'react'
import { ios, desktopRequest, copyText } from './mobile'
import { Icon } from './Icon'

export function Action({ icon, children, on, label, active = false }: { icon?: string; children?: React.ReactNode; on: () => void; label?: string; active?: boolean }) {
  return (
    <pressable accessibilityLabel={label || (!children ? icon : undefined)} onPress={on}>
      <view className={'flex-row items-center gap-2 action ' + (active ? 'bg-chosen' : '')}>
        {icon && <Icon name={icon} />}
        {children && <text>{children}</text>}
      </view>
    </pressable>
  )
}

export function Picker({ repos, input, type, open, cancel, account, login }) {
  const [setup, setSetup] = useState('Copy MCP config')
  const [skill, skillStatus] = useState('Install Codex skill')
  const [failure, explain] = useState('')
  async function install() {
    try {
      await desktopRequest('install-skill',{})
      skillStatus('Skill installed')
    } catch(error) { explain(error.message) }
  }
  async function configure() {
    try {
      await copyText(JSON.stringify(await desktopRequest('mcp-config'), null, 2))
      setSetup('MCP config copied')
    } catch {
      setSetup('Retry MCP config')
    }
  }
  const matches = repos.filter((r) => r.toLowerCase().includes(input.trim().toLowerCase()))
  return (
    <view className={ios ? 'flex-1 min-h-0 gap-3.5 p-4' : 'picker'}>
      <view className="flex-row items-center gap-2">
        <Icon name="repo" />
        <text className="flex-1 min-h-0 min-w-0 text-[16px] font-semibold">Open repository</text>
        {cancel && <Action icon="close" on={cancel} />}
      </view>
      {!ios && <view className="flex-row items-center gap-2 flex-wrap">
        <Action on={configure}>{setup}</Action>
        <Action on={install}>{skill}</Action>
      </view>}
      {skill==='Skill installed' && <text className="text-xs text-muted">Start a new Codex session to use bakery-swarm.</text>}
      {login}
      <view className="flex-row items-center gap-2 field">
        <Icon name="search" />
        <input
          className="input flex-1 min-h-0 min-w-0"
          placeholder={!account.id ? 'Public owner/repo' : 'Search or paste owner/repo'}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && input.includes('/')) open(input.trim())
          }}
          value={input}
          onChange={(e) => type(e.target.value)}
        />
        {input.includes('/') && (
          <Action active on={() => open(input.trim())}>
            Open
          </Action>
        )}
      </view>
      <text className="text-xs text-muted">
        {account.id
          ? 'GitHub App repositories'
          : ios
            ? 'Public repositories · Recent'
            : 'Enter a public repository to get started'}
      </text>
      <scroll-view className="flex-1 min-h-0 min-w-0">
        {matches.map((r) => (
          <pressable key={r} onPress={() => open(r)}>
            <view className="flex-row items-center gap-2 repoRow">
              <Icon name="repo" />
              <text className="text-xs text-muted">{r.split('/')[0]} /</text>
              <text className="font-medium">{r.split('/')[1]}</text>
            </view>
          </pressable>
        ))}
      </scroll-view>
      <Alert message={failure} dismiss={()=>explain('')}/>
    </view>
  )
}

export function Sidebar({ repo, pick, group, change, rows, sync }) {
  return (
    <view className="side">
      <pressable onPress={pick}>
        <view className="flex-row items-center gap-2 pt-1.5 px-2">
          <Icon name="repo" />
          <text className="flex-1 min-h-0 min-w-0 font-medium" numberOfLines={1}>
            {repo.split('/')[1] || 'Bakery'}
          </text>
          <Icon name="down" />
        </view>
      </pressable>
      <text className="text-[#858791] text-xs pl-8">{repo.split('/')[0]}</text>
      {!!repo && (
        <>
          <text className="caption">Workspace</text>
          <Action icon="stack" active={group === 'Queue'} on={() => change('Queue')}>Agent queue</Action>
          <text className="caption">Issues</text>
          {['Open', 'Active', 'Closed'].map((g, index) => (
            <pressable key={g} onPress={() => change(g)}>
              <view className={'flex-row items-center gap-2 action ' + (group === g ? 'bg-chosen' : '')}>
                <Icon name={['Todo', 'In Progress', 'Done'][index]} />
                <text className="flex-1 min-h-0 min-w-0">{g}</text>
                {group !== 'Search' && <text className="text-xs text-muted">{rows.filter((r) => r.group === g).length}</text>}
              </view>
            </pressable>
          ))}
        </>
      )}
      <view className="flex-1 min-h-0 min-w-0" />
      <view className="flex-row items-center gap-2 footer">
        {sync ? <spinner size={16} color="#70727d" accessibilityLabel="Syncing" /> : <Icon name="lock" />}
        <text className="text-xs text-muted">Local drafts</text>
      </view>
    </view>
  )
}

export function Alert({message,dismiss}:{message:string;dismiss:()=>void}) {
  if (!message) return null
  return <view className="flex-row items-center gap-2 errorToast">
    <text className="flex-1 min-h-0 min-w-0 text-danger text-[13px]">{message}</text>
    <Action icon="close" label="Dismiss error" on={dismiss}/>
  </view>
}
