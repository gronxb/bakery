import React, { useState } from 'react'
import { View as V, Text as T, Pressable, ScrollView, ActivityIndicator } from '@bake-native/react'
import { ios, desktopRequest, copyText } from './mobile'
import { Icon } from './Icon'

export function Action({ icon, children, on, label, active = false }: { icon?: string; children?: React.ReactNode; on: () => void; label?: string; active?: boolean }) {
  return (
    <Pressable accessibilityLabel={label || (!children ? icon : undefined)} onPress={on}>
      <V className={'line action ' + (active ? 'chosen' : '')}>
        {icon && <Icon name={icon} />}
        {children && <T>{children}</T>}
      </V>
    </Pressable>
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
    <V className={ios ? 'mobilePicker' : 'picker'}>
      <V className="line">
        <Icon name="repo" />
        <T className="grow title">Open repository</T>
        {cancel && <Action icon="close" on={cancel} />}
      </V>
      {!ios && <V className="line setupActions">
        <Action on={configure}>{setup}</Action>
        <Action on={install}>{skill}</Action>
      </V>}
      {skill==='Skill installed' && <T className="muted">Start a new Codex session to use bakery-swarm.</T>}
      {login}
      <V className="line field">
        <Icon name="search" />
        <input
          className="input grow"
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
      </V>
      <T className="muted">
        {account.id
          ? 'GitHub App repositories'
          : ios
            ? 'Public repositories · Recent'
            : 'Enter a public repository to get started'}
      </T>
      <ScrollView className="grow">
        {matches.map((r) => (
          <Pressable key={r} onPress={() => open(r)}>
            <V className="line repoRow">
              <Icon name="repo" />
              <T className="muted">{r.split('/')[0]} /</T>
              <T className="subject">{r.split('/')[1]}</T>
            </V>
          </Pressable>
        ))}
      </ScrollView>
      <Alert message={failure} dismiss={()=>explain('')}/>
    </V>
  )
}

export function Sidebar({ repo, pick, group, change, rows, sync }) {
  return (
    <V className="side">
      <Pressable onPress={pick}>
        <V className="line workspace">
          <Icon name="repo" />
          <T className="grow subject" numberOfLines={1}>
            {repo.split('/')[1] || 'Bakery'}
          </T>
          <Icon name="down" />
        </V>
      </Pressable>
      <T className="account">{repo.split('/')[0]}</T>
      {!!repo && (
        <>
          <T className="caption">Workspace</T>
          <Action icon="stack" active={group === 'Queue'} on={() => change('Queue')}>Agent queue</Action>
          <T className="caption">Issues</T>
          {['Open', 'Active', 'Closed'].map((g, index) => (
            <Pressable key={g} onPress={() => change(g)}>
              <V className={'line action ' + (group === g ? 'chosen' : '')}>
                <Icon name={['Todo', 'In Progress', 'Done'][index]} />
                <T className="grow">{g}</T>
                {group !== 'Search' && <T className="muted">{rows.filter((r) => r.group === g).length}</T>}
              </V>
            </Pressable>
          ))}
        </>
      )}
      <V className="grow" />
      <V className="line footer">
        {sync ? <ActivityIndicator size={16} color="#70727d" accessibilityLabel="Syncing" /> : <Icon name="lock" />}
        <T className="muted">Local drafts</T>
      </V>
    </V>
  )
}

export function Alert({message,dismiss}:{message:string;dismiss:()=>void}) {
  if (!message) return null
  return <V className="line errorToast">
    <T className="grow errorText">{message}</T>
    <Action icon="close" label="Dismiss error" on={dismiss}/>
  </V>
}
