import React from 'react'
import { Icon } from './Icon'

export function Action({
  icon,
  children,
  on,
  label,
  outlined = false,
  active = false,
}: {
  icon?: string
  children?: React.ReactNode
  on: () => void
  label?: string
  outlined?: boolean
  active?: boolean
}) {
  return (
    <pressable accessibilityLabel={label || (!children ? icon : undefined)} onPress={on}>
      <view
        className={
          'flex-row items-center gap-2 action ' +
          (outlined ? 'outlineAction ' : '') +
          (active ? 'bg-chosen' : '')
        }
      >
        {icon && <Icon name={icon} />}
        {children && <text>{children}</text>}
      </view>
    </pressable>
  )
}

export function Picker({ repos, input, type, open, cancel, account, current, settings, loading }) {
  const matches = repos.filter((r) => r.toLowerCase().includes(input.trim().toLowerCase()))
  return (
    <view className="picker">
      <view className="flex-row items-center gap-3">
        <text className="flex-1 min-w-0 text-[21px] font-semibold">Open repository</text>
        {settings && <Action icon="settings" label="Open settings" on={settings} />}
        {cancel && <Action icon="close" label="Close repository picker" on={cancel} />}
      </view>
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
      <view className="flex-row items-center gap-2 mt-1">
        <Icon name="github" />
        <text className="font-medium">{account.id ? 'GitHub repositories' : 'Public repositories'}</text>
        <text className="text-xs text-muted">{matches.length}</text>
        {loading && <spinner size={14} />}
      </view>
      <scroll-view className="flex-1 min-h-0 min-w-0">
        {!!matches.length && (
          <view className="surface">
            {matches.map((r, index) => (
              <pressable key={r} onPress={() => open(r)}>
                <view
                  className={
                    'flex-row items-center gap-3 px-3 py-3 repoRow ' + (index ? 'sectionDivider' : '')
                  }
                >
                  <view className="settingIcon">
                    <Icon name="repo" />
                  </view>
                  <view className="flex-1 min-w-0 gap-1">
                    <text className="font-medium text-sm" numberOfLines={1}>
                      {r.split('/')[1]}
                    </text>
                    <text className="text-xs text-muted" numberOfLines={1}>
                      {r.split('/')[0]}
                    </text>
                  </view>
                  {current.toLowerCase() === r.toLowerCase() ? <Icon name="Done" /> : <Icon name="arrow" />}
                </view>
              </pressable>
            ))}
          </view>
        )}
        {!loading && !matches.length && (
          <text className="text-xs text-muted mt-2">
            {input
              ? 'No matches. Enter owner/repo to open it directly.'
              : 'Enter owner/repo to open a repository.'}
          </text>
        )}
      </scroll-view>
    </view>
  )
}

export function Sidebar({ repo, pick, group, change, rows, sync, settings, openSettings }) {
  return (
    <view className="side">
      <pressable onPress={pick}>
        <view className="flex-row items-center gap-2 pt-1.5 px-2">
          <Icon name="repo" />
          <text className="flex-1 min-h-0 min-w-0 font-medium" numberOfLines={1}>
            {repo.split('/')[1] || 'Open repository'}
          </text>
          <Icon name="down" />
        </view>
      </pressable>
      {!!repo && <text className="text-[#858791] text-xs pl-8">{repo.split('/')[0]}</text>}
      {!!repo && (
        <>
          <text className="caption">Workspace</text>
          <Action icon="stack" active={group === 'Queue'} on={() => change('Queue')}>
            Agent queue
          </Action>
          <Action icon="pull" active={group === 'Pull requests'} on={() => change('Pull requests')}>
            Pull requests
          </Action>
          <text className="caption">Issues</text>
          {['Open', 'Active', 'Closed'].map((g, index) => (
            <pressable key={g} onPress={() => change(g)}>
              <view className={'flex-row items-center gap-2 action ' + (group === g ? 'bg-chosen' : '')}>
                <Icon name={['Todo', 'In Progress', 'Done'][index]} />
                <text className="flex-1 min-h-0 min-w-0">{g}</text>
                {group !== 'Search' && (
                  <text className="text-xs text-muted">{rows.filter((r) => r.group === g).length}</text>
                )}
              </view>
            </pressable>
          ))}
        </>
      )}
      <view className="flex-1 min-h-0 min-w-0" />
      <view className="h-7 pl-2 justify-center shrink-0">
        {sync && <spinner size={15} color="#70727d" accessibilityLabel="Syncing" />}
      </view>
      <pressable accessibilityLabel="Settings" onPress={openSettings}>
        <view className={'flex-row items-center gap-2 action ' + (settings ? 'bg-chosen' : '')}>
          <Icon name="settings" />
          <text className="flex-1 font-medium">Settings</text>
        </view>
      </pressable>
    </view>
  )
}

export function Alert({ message, dismiss }: { message: string; dismiss: () => void }) {
  if (!message) return null
  return (
    <view className="flex-row items-center gap-2 errorToast">
      <text className="flex-1 min-h-0 min-w-0 text-danger text-[13px]">{message}</text>
      <Action icon="close" label="Dismiss error" on={dismiss} />
    </view>
  )
}
