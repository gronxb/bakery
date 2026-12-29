import React, { useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, Text as T, View as V, Pressable } from '@bake-native/react'
import { desktopRequest, openLink } from './mobile'
import { Action } from './Workspace'
import { Icon } from './Icon'
import type { Dashboard } from '../coordinator.ts'

import type { Ticket } from './issues.ts'

type QueueProps = { repo: string; account: { id?: string }; select: (item: Ticket) => void }

export function Queue({ repo, account, select }: QueueProps) {
  const [data, set] = useState<Dashboard>()
  const [error, report] = useState('')
  const [version, refresh] = useState(0)
  const [loading, busy] = useState(true)
  useEffect(() => {
    let closed = false
    busy(true)
    report('')
    desktopRequest('next?repo=' + encodeURIComponent(repo) + '&account=' + (account.id || 'public'))
      .then((result) => {
        if (!closed) set(result)
      })
      .catch((e) => {
        if (!closed) report(e.message)
      })
      .finally(() => {
        if (!closed) busy(false)
      })
    return () => {
      closed = true
    }
  }, [repo, account.id, version])
  return (
    <V className="grow">
      <V className="line bar">
        <Icon name="stack" />
        <T className="subject">Agent queue</T>
        <T className="grow muted">
          {data && data.stale === false ? data.branch + ' · ' + data.main.sha.slice(0, 8) : repo}
        </T>
        {loading ? <ActivityIndicator size={16} /> : <Action icon="sync" on={() => refresh(version + 1)} />}
      </V>
      {!!error && <T className="notice">Refresh required · {error}</T>}
      {data?.stale && <T className="notice">Offline snapshot · Refresh required before claiming work</T>}
      {data && (
        <ScrollView className="grow">
          {data.stale === false && (
            <V className="line row">
              <Icon
                name={
                  data.main.state === 'passed'
                    ? 'Done'
                    : data.main.state === 'pending'
                      ? 'In Progress'
                      : 'Blocked'
                }
              />
              <T className="subject">{data.main.state}</T>
              <T className="grow">{data.next.replaceAll('_', ' ')}</T>
              <T className="muted">{data.authority}</T>
            </V>
          )}
          {['ready', 'held'].map((key) => {
            const items = key === 'ready' ? data.ready : data.held
            return (
              <V key={key}>
                <V className="line section">
                  <T className="subject">
                    {key === 'ready' ? 'Parallel candidates' : 'Needs attention'} · {items.length}
                  </T>
                </V>
                {items.map((item) => (
                  <Pressable key={item.number} onPress={() => select(item)}>
                    <V className="line row">
                      <T className="id">#{item.number}</T>
                      <T className="grow subject" numberOfLines={1}>
                        {item.title}
                      </T>
                      <T className="muted">{item.assign || item.owners.join(', ')}</T>
                      {'reason' in item && typeof item.reason === 'string' && (
                        <T className="muted">{item.reason.replaceAll('_', ' ')}</T>
                      )}
                    </V>
                  </Pressable>
                ))}
              </V>
            )
          })}
          <V className="line section">
            <T className="subject">
              Pull requests · {data.pulls.length}
              {data.truncated ? '+' : ''}
            </T>
          </V>
          {data.pulls.map((p) => (
            <Pressable key={p.number} onPress={() => openLink(p.url)}>
              <V className="line row">
                <T className="id">#{p.number}</T>
                <T className="grow subject" numberOfLines={1}>
                  {p.title}
                </T>
                <T className="muted">{p.draft ? 'Draft' : p.head.slice(0, 8)}</T>
              </V>
            </Pressable>
          ))}
        </ScrollView>
      )}
    </V>
  )
}
