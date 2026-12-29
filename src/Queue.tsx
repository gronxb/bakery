import React, { useEffect, useState, useRef } from 'react'
import { type ViewRef } from '@bake-native/react'
import { desktopRequest, openLink } from './mobile'
import { Action, Alert } from './Workspace'
import { Icon } from './Icon'
import type { Dashboard } from '../coordinator.ts'

import type { Ticket } from './issues.ts'

type QueueProps = { repo: string; account: { id?: string }; select: (item: Ticket) => void }

export function Queue({ repo, account, select }: QueueProps) {
  const [width, measure] = useState(0)
  const narrow = width < 570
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
    drag.current = null
    highlight(-1)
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
          set(undefined)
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
      onLayout={(event) => measure(event.nativeEvent.layout.width)}
      onPointerMove={(e) => hit(e, false)}
      onPointerUp={(e) => hit(e, true)}
      onPointerCancel={() => {
        drag.current = null
        highlight(-1)
        choose(undefined)
      }}
    >
      <view className="flex-row items-center gap-2 bar shrink-0">
        <Icon name="stack" />
        <text className="font-medium">Agent queue</text>
        <text className="flex-1 min-h-0 min-w-0 text-xs text-muted" numberOfLines={1}>
          {data && data.stale === false ? data.branch + ' · ' + data.main.sha.slice(0, 8) : repo}
        </text>
        {loading ? (
          data ? (
            <spinner size={16} />
          ) : null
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
        <view className="flex-row items-center gap-2 priorityBar shrink-0">
          {(width >= 485 || (selected && width >= 372)) && (
            <text className="flex-1 min-h-0 min-w-0 text-xs text-muted" numberOfLines={1}>
              {selected
                ? '#' + selected.number + ' · ' + (selected.priority || 'None')
                : 'Drag a priority flag here to change it'}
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
      {!data && (
        <view className="flex-1 items-center justify-center gap-3 p-5">
          {loading ? (
            <>
              <spinner size={24} color="#747582" accessibilityLabel="Loading agent queue" />
              <text className="text-sm font-medium">Loading agent queue…</text>
              <text className="text-xs text-muted">Checking issues, pull requests and CI</text>
            </>
          ) : (
            <>
              <Icon name="Blocked" />
              <text className="text-sm font-medium">Couldn’t load the queue</text>
              <Action
                outlined
                icon="sync"
                on={() => {
                  report('')
                  refresh((n) => n + 1)
                }}
              >
                Try again
              </Action>
            </>
          )}
        </view>
      )}
      {data && (
        <scroll-view className="flex-1 min-h-0 min-w-0">
          <view className="shrink-0">
            {data.stale === true ? (
              <view className="flex-row items-center gap-2 section shrink-0">
                <Icon name="lock" />
                <text className="text-xs text-pending" numberOfLines={1}>
                  Saved snapshot · Refresh before assigning work
                </text>
              </view>
            ) : (
              <view className="flex-row items-center row shrink-0">
                <Icon
                  name={
                    data.main.state === 'passed'
                      ? 'Done'
                      : data.main.state === 'pending'
                        ? 'In Progress'
                        : 'Blocked'
                  }
                />
                <text className="font-medium">CI · {data.main.state}</text>
                <text className="flex-1 min-w-0 text-xs text-muted" numberOfLines={1}>
                  {data.next.replaceAll('_', ' ')}
                </text>
                {width >= 650 && (
                  <text className="text-xs text-muted">
                    {data.authority === 'local-coordinator-only' ? 'Coordinator' : 'Recommendations only'}
                  </text>
                )}
              </view>
            )}
            {['ready', 'held'].map((key) => {
              const items = key === 'ready' ? data.ready : data.held
              return (
                <view key={key} className="shrink-0">
                  <view className="flex-row items-center gap-2 section shrink-0">
                    <text className="font-medium">
                      {key === 'ready' ? 'Parallel candidates' : 'Needs attention'} · {items.length}
                    </text>
                  </view>
                  {items.map((item) => {
                    const reason =
                      'reason' in item && typeof item.reason === 'string'
                        ? item.reason.replaceAll('_', ' ')
                        : ''
                    const owner =
                      ('owner' in item && typeof item.owner === 'string' && item.owner) ||
                      item.assign ||
                      item.owners.join(', ')
                    const flag = item.priority?.includes(' / ') ? '!' : item.priority?.slice(-2).toUpperCase()
                    return (
                      <view
                        key={item.number}
                        className={
                          'flex-row items-center queueIssue shrink-0 ' +
                          (item.number === selected?.number ? 'bg-selected' : '')
                        }
                      >
                        <view
                          className="priorityFlag"
                          onPointerDown={() => {
                            if (!editable || loading) return
                            drag.current = item
                            choose(item)
                          }}
                        >
                          {flag ? <text className="font-medium">{flag}</text> : <Icon name="bars" />}
                        </view>
                        <pressable
                          className="flex-1 min-w-0"
                          onPress={() => {
                            drag.current = null
                            choose(undefined)
                            select(item)
                          }}
                        >
                          <view className="gap-1 py-2.5">
                            <view className="flex-row items-center gap-2">
                              <text className="w-[52px] font-mono text-xs text-muted">#{item.number}</text>
                              <text className="flex-1 min-w-0 font-medium" numberOfLines={1}>
                                {item.title}
                              </text>
                              {!narrow && !!owner && (
                                <text className="max-w-[120px] text-xs text-muted" numberOfLines={1}>
                                  {owner}
                                </text>
                              )}
                              {!narrow && !!reason && (
                                <text className="max-w-[150px] text-xs text-muted" numberOfLines={1}>
                                  {reason}
                                </text>
                              )}
                            </view>
                            {narrow && !!(reason || owner) && (
                              <text className="text-xs text-muted" numberOfLines={1}>
                                {[reason, owner].filter(Boolean).join(' · ')}
                              </text>
                            )}
                          </view>
                        </pressable>
                      </view>
                    )
                  })}
                </view>
              )
            })}
            <view className="flex-row items-center gap-2 section shrink-0">
              <text className="font-medium">
                Pull requests · {data.pulls.length}
                {data.truncated ? '+' : ''}
              </text>
            </view>
            {data.pulls.map((p) => (
              <pressable className="shrink-0" key={p.number} onPress={() => openLink(p.url)}>
                <view className="flex-row items-center row shrink-0">
                  <Icon name="pull" />
                  <text className="w-[52px] font-mono text-xs text-muted">#{p.number}</text>
                  <text className="flex-1 min-h-0 min-w-0 font-medium" numberOfLines={1}>
                    {p.title}
                  </text>
                  <text className="text-xs text-muted">{p.draft ? 'Draft' : p.head.slice(0, 8)}</text>
                </view>
              </pressable>
            ))}
          </view>
        </scroll-view>
      )}
      <Alert message={error} dismiss={() => report('')} />
    </view>
  )
}
