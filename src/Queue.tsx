import React, { useEffect, useState, useRef } from 'react'
import {
  ActivityIndicator,
  ScrollView,
  Text as T,
  View as V,
  Pressable,
  useWindowDimensions,
} from '@bake-native/react'
import { desktopRequest, openLink } from './mobile'
import { Action, Alert } from './Workspace'
import { Icon } from './Icon'
import type { Dashboard } from '../coordinator.ts'

import type { Ticket } from './issues.ts'

type QueueProps = { repo: string; account: { id?: string }; select: (item: Ticket) => void }

export function Queue({ repo, account, select }: QueueProps) {
  const { width } = useWindowDimensions()
  const [editable, enable] = useState(false)
  const [selected, choose] = useState<Ticket>()
  const [hover, highlight] = useState(-1)
  const drag = useRef<Ticket>(null)
  const targets = useRef<React.ComponentRef<typeof V>>(null)
  const choices = ['P0', 'P1', 'P2', 'P3', 'P4', 'None']
  const [data, set] = useState<Dashboard>()
  const [error, report] = useState('')
  const [version, refresh] = useState(0)
  const [loading, busy] = useState(true)
  useEffect(() => {
    let closed = false
    busy(true)
    choose(undefined)
    desktopRequest('next?repo=' + encodeURIComponent(repo) + '&account=' + (account.id || 'public'))
      .then((result) => {
        if (!closed) {
          set(result.board)
          if (result.board.stale) report(result.board.error)
          enable(result.editable && !result.board.stale)
        }
      })
      .catch((e) => {
        if (!closed) {
          enable(false)
          report(e.message)
        }
      })
      .finally(() => {
        if (!closed) busy(false)
      })
    return () => {
      closed = true
    }
  }, [repo, account.id, version])
  async function apply(item: Ticket, index: number) {
    if (!item || !editable || loading || index < 0 || index >= choices.length) return
    const priority = choices[index] === 'None' ? null : choices[index]
    choose(undefined)
    if (!item.priority?.includes(' / ') && priority === (item.priority?.slice(-2).toUpperCase() ?? null))
      return
    busy(true)
    report('')
    try {
      const result = await desktopRequest('queue-priority', {
        account: account.id,
        repo,
        number: item.number,
        revision: item.revision,
        previous: item.priority,
        priority,
      })
      if (!result.cancelled) refresh((n) => n + 1)
    } catch (e) {
      report(e.message)
      refresh((n) => n + 1)
    } finally {
      busy(false)
    }
  }
  function hit(e: { clientX: number; clientY: number }, drop: boolean) {
    const item = drag.current
    if (!item) return
    if (drop) drag.current = null
    targets.current?.measureInWindow((x, y, w, h) => {
      const i =
        e.clientX >= x && e.clientX < x + w && e.clientY >= y && e.clientY < y + h
          ? Math.floor(((e.clientX - x) * choices.length) / w)
          : -1
      highlight(drop ? -1 : i)
      if (drop && i >= 0) apply(item, i)
    })
  }
  return (
    <V
      className="grow"
      onPointerMove={(e) => hit(e, false)}
      onPointerUp={(e) => hit(e, true)}
      onPointerCancel={() => {
        drag.current = null
        highlight(-1)
        choose(undefined)
      }}
    >
      <V className="line bar">
        <Icon name="stack" />
        <T className="subject">Agent queue</T>
        <T className="grow muted" numberOfLines={1}>
          {data && data.stale === false ? data.branch + ' · ' + data.main.sha.slice(0, 8) : repo}
        </T>
        {loading ? (
          <ActivityIndicator size={16} />
        ) : (
          <Action
            icon="sync"
            on={() => {
              report('')
              refresh(version + 1)
            }}
          />
        )}
      </V>
      {editable && (
        <V className="line priorityBar">
          {width >= 530 && (
            <T className="grow muted" numberOfLines={1}>
              {selected
                ? '#' + selected.number + ' · ' + (selected.priority || 'None')
                : 'Drag or select a priority flag'}
            </T>
          )}
          <V ref={targets} className="priorityTargets">
            {choices.map((p, i) => (
              <Pressable key={p} onPress={() => apply(selected, i)} accessibilityLabel={'Set priority ' + p}>
                <V className={'target ' + (hover === i ? 'selected' : '')}>
                  <T className={selected ? 'subject' : 'muted'}>{p}</T>
                </V>
              </Pressable>
            ))}
          </V>
        </V>
      )}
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
              {width >= 900 && <T className="muted">{data.authority}</T>}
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
                  <V
                    key={item.number}
                    className={'line row ' + (item.number === selected?.number ? 'selected' : '')}
                  >
                    <V
                      className="priorityFlag"
                      onPointerDown={() => {
                        if (!editable || loading) return
                        drag.current = item
                        choose(item)
                      }}
                    >
                      <T className={item.priority ? 'subject' : 'muted'}>
                        {item.priority?.includes(' / ')
                          ? '!'
                          : item.priority?.slice(-2).toUpperCase() || '···'}
                      </T>
                    </V>
                    <Pressable className="grow" onPress={() => select(item)}>
                      <V className="line">
                        <T className="id">#{item.number}</T>
                        <T className="grow subject" numberOfLines={1}>
                          {item.title}
                        </T>
                        {width > 1060 && (
                          <T className="muted" numberOfLines={1}>
                            {item.assign || item.owners.join(', ')}
                          </T>
                        )}
                        {width > 720 && 'reason' in item && typeof item.reason === 'string' && (
                          <T className="muted">{item.reason.replaceAll('_', ' ')}</T>
                        )}
                      </V>
                    </Pressable>
                  </V>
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
      <Alert message={error} dismiss={() => report('')} />
    </V>
  )
}
