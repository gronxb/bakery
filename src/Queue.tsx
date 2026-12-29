import React, { useEffect, useState, useRef } from 'react'
import { useWindowDimensions, type ViewRef } from '@bake-native/react'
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
  const targets = useRef<ViewRef>(null)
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
    <view
      className="flex-1 min-h-0 min-w-0"
      onPointerMove={(e) => hit(e, false)}
      onPointerUp={(e) => hit(e, true)}
      onPointerCancel={() => {
        drag.current = null
        highlight(-1)
        choose(undefined)
      }}
    >
      <view className="flex-row items-center gap-2 bar">
        <Icon name="stack" />
        <text className="font-medium">Agent queue</text>
        <text className="flex-1 min-h-0 min-w-0 text-xs text-muted" numberOfLines={1}>
          {data && data.stale === false ? data.branch + ' · ' + data.main.sha.slice(0, 8) : repo}
        </text>
        {loading ? (
          <spinner size={16} />
        ) : (
          <Action
            icon="sync"
            on={() => {
              report('')
              refresh(version + 1)
            }}
          />
        )}
      </view>
      {editable && (
        <view className="flex-row items-center gap-2 priorityBar">
          {width >= 530 && (
            <text className="flex-1 min-h-0 min-w-0 text-xs text-muted" numberOfLines={1}>
              {selected
                ? '#' + selected.number + ' · ' + (selected.priority || 'None')
                : 'Drag or select a priority flag'}
            </text>
          )}
          <view ref={targets} className="flex-row">
            {choices.map((p, i) => (
              <pressable key={p} onPress={() => apply(selected, i)} accessibilityLabel={'Set priority ' + p}>
                <view className={'target ' + (hover === i ? 'bg-selected' : '')}>
                  <text className={selected ? 'font-medium' : 'text-xs text-muted'}>{p}</text>
                </view>
              </pressable>
            ))}
          </view>
        </view>
      )}
      {data && (
        <scroll-view className="flex-1 min-h-0 min-w-0">
          {data.stale === false && (
            <view className="flex-row items-center row">
              <Icon
                name={
                  data.main.state === 'passed'
                    ? 'Done'
                    : data.main.state === 'pending'
                      ? 'In Progress'
                      : 'Blocked'
                }
              />
              <text className="font-medium">{data.main.state}</text>
              <text className="flex-1 min-h-0 min-w-0">{data.next.replaceAll('_', ' ')}</text>
              {width >= 900 && <text className="text-xs text-muted">{data.authority}</text>}
            </view>
          )}
          {['ready', 'held'].map((key) => {
            const items = key === 'ready' ? data.ready : data.held
            return (
              <view key={key}>
                <view className="flex-row items-center gap-2 section">
                  <text className="font-medium">
                    {key === 'ready' ? 'Parallel candidates' : 'Needs attention'} · {items.length}
                  </text>
                </view>
                {items.map((item) => (
                  <view
                    key={item.number}
                    className={'flex-row items-center row ' + (item.number === selected?.number ? 'bg-selected' : '')}
                  >
                    <view
                      className="priorityFlag"
                      onPointerDown={() => {
                        if (!editable || loading) return
                        drag.current = item
                        choose(item)
                      }}
                    >
                      <text className={item.priority ? 'font-medium' : 'text-xs text-muted'}>
                        {item.priority?.includes(' / ')
                          ? '!'
                          : item.priority?.slice(-2).toUpperCase() || '···'}
                      </text>
                    </view>
                    <pressable className="flex-1 min-h-0 min-w-0" onPress={() => select(item)}>
                      <view className="flex-row items-center gap-2">
                        <text className="w-[52px] font-mono text-xs text-muted">#{item.number}</text>
                        <text className="flex-1 min-h-0 min-w-0 font-medium" numberOfLines={1}>
                          {item.title}
                        </text>
                        {width > 1060 && (
                          <text className="text-xs text-muted" numberOfLines={1}>
                            {item.assign || item.owners.join(', ')}
                          </text>
                        )}
                        {width > 720 && 'reason' in item && typeof item.reason === 'string' && (
                          <text className="text-xs text-muted">{item.reason.replaceAll('_', ' ')}</text>
                        )}
                      </view>
                    </pressable>
                  </view>
                ))}
              </view>
            )
          })}
          <view className="flex-row items-center gap-2 section">
            <text className="font-medium">
              Pull requests · {data.pulls.length}
              {data.truncated ? '+' : ''}
            </text>
          </view>
          {data.pulls.map((p) => (
            <pressable key={p.number} onPress={() => openLink(p.url)}>
              <view className="flex-row items-center row">
                <text className="w-[52px] font-mono text-xs text-muted">#{p.number}</text>
                <text className="flex-1 min-h-0 min-w-0 font-medium" numberOfLines={1}>
                  {p.title}
                </text>
                <text className="text-xs text-muted">{p.draft ? 'Draft' : p.head.slice(0, 8)}</text>
              </view>
            </pressable>
          ))}
        </scroll-view>
      )}
      <Alert message={error} dismiss={() => report('')} />
    </view>
  )
}
