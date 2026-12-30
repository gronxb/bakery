import { AppState } from '@bake-native/core'
import React, { useEffect, useState, useRef } from 'react'
import { type ViewRef } from '@bake-native/react'
import { desktopRequest, openLink } from './mobile'
import { Action, Alert } from './Workspace'
import { readTimeout } from './readTimeout'
import { Icon } from './Icon'
import { frame } from '../swarm'
import type { Dashboard } from '../coordinator.ts'
import {
  factoryHealth,
  formatSyncAge,
  hasDirectActivity,
  humanWaitReason,
  queueOverview,
} from './fleetView'
import { BotGlyph, BuildLoopView, FactoryMapView, FactoryStatusBar } from './Factory'
import type { Ticket } from './issues.ts'

function tabLabel(name: string) {
  if (name === 'Next') return 'Build loop'
  if (name === 'Fleet') return 'Factory map'
  return name
}

type QueueProps = {
  visible: boolean
  tab: string
  switchTab: (tab: string) => void
  repo: string
  account: { id?: string }
  select: (item: Ticket) => void
}

export function Queue({ repo, account, select, tab, switchTab, visible }: QueueProps) {
  const [slots, setSlots] = useState(4)
  const [width, measure] = useState(0)
  const narrow = width < 570
  const wide = width >= 780
  const [editable, enable] = useState(false)
  const [selected, choose] = useState<Ticket>()
  const [hover, highlight] = useState(-1)
  const drag = useRef<Ticket>(null)
  const targets = useRef<ViewRef>(null)
  const choices = ['P0', 'P1', 'P2', 'P3', 'P4', 'None']
  const [data, set] = useState<Dashboard & { cached?: boolean }>()
  const dataRef = useRef<(Dashboard & { cached?: boolean }) | undefined>(undefined)
  const scopeRef = useRef(repo + ':' + (account.id || 'public'))
  const syncGenRef = useRef(0)
  const lastLiveAttemptRef = useRef(0)
  const wave = React.useMemo(() => (data && tab === 'Plan' ? frame(data, slots) : null), [data, tab, slots])
  const [error, report] = useState('')
  const [version, refresh] = useState(0)
  const [syncing, setSyncing] = useState(true)
  const [clock, tick] = useState(() => Date.now())

  useEffect(() => {
    dataRef.current = data
  }, [data])

  // Instant SQLite + live coordination.sqlite preview first (<40ms), then non-blocking live GitHub sync.
  useEffect(() => {
    let closed = false
    let liveDone = false
    const scope = repo + ':' + (account.id || 'public')
    if (scopeRef.current !== scope) {
      scopeRef.current = scope
      set(undefined)
      dataRef.current = undefined
      enable(false)
    }
    const gen = ++syncGenRef.current
    lastLiveAttemptRef.current = Date.now()
    setSyncing(true)
    choose(undefined)
    drag.current = null
    highlight(-1)
    const baseQuery = 'next?repo=' + encodeURIComponent(repo) + '&account=' + (account.id || 'public')

    desktopRequest(baseQuery + '&mode=cache')
      .then((cached) => {
        if (!closed && !liveDone && scopeRef.current === scope && gen === syncGenRef.current && cached?.board) {
          set(cached.board)
          tick(Date.now())
        }
      })
      .catch(() => {
        // Cache miss or unavailable; live request below handles the full load.
      })

    readTimeout(desktopRequest(baseQuery))
      .then((result) => {
        liveDone = true
        if (!closed && scopeRef.current === scope) {
          syncGenRef.current++
          set(result.board)
          tick(Date.now())
          report('')
          if (result.board.stale) {
            switchTab('Issues')
            report(result.board.error)
          }
          enable(result.editable && !result.board.stale)
        }
      })
      .catch((e) => {
        liveDone = true
        if (!closed && scopeRef.current === scope) {
          syncGenRef.current++
          lastLiveAttemptRef.current = Date.now()
          enable(false)
          if (!dataRef.current) set(undefined)
          report(e.message)
        }
      })
      .finally(() => {
        if (!closed && scopeRef.current === scope) setSyncing(false)
      })
    return () => {
      closed = true
    }
  }, [repo, account.id, version])

  // Auto-fallback from Factory map when switching to a repo without coordinator/direct activity.
  useEffect(() => {
    if (
      tab === 'Fleet' &&
      data &&
      data.stale === false &&
      data.authority !== 'local-coordinator-only' &&
      !hasDirectActivity(data.direct)
    ) {
      switchTab('Next')
    }
  }, [tab, data, switchTab])

  // 5s real-time local coordination.sqlite refresh (0 GitHub API calls) + 60s full GitHub sync.
  useEffect(() => {
    if (!visible) return
    let closed = false
    const scope = repo + ':' + (account.id || 'public')
    const baseQuery = 'next?repo=' + encodeURIComponent(repo) + '&account=' + (account.id || 'public')
    const pollLocal = () => {
      tick(Date.now())
      const current = dataRef.current
      if (AppState.currentState === 'background' || !current || current.stale || syncing) return
      const lastFresh = Math.max(current.synced ?? 0, lastLiveAttemptRef.current)
      if (Date.now() - lastFresh >= 60000) {
        refresh((n) => n + 1)
        return
      }
      if (current.authority === 'local-coordinator-only' || hasDirectActivity(current.direct)) {
        const gen = syncGenRef.current
        desktopRequest(baseQuery + '&mode=cache')
          .then((cached) => {
            if (!closed && scopeRef.current === scope && gen === syncGenRef.current && cached?.board)
              set({ ...cached.board, cached: Boolean(dataRef.current?.cached) })
          })
          .catch(() => {})
      }
    }
    const timer = setInterval(pollLocal, 5000)
    let background = AppState.currentState === 'background'
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') background = true
      if (state === 'active' && background) {
        background = false
        pollLocal()
      }
    })
    return () => {
      closed = true
      clearInterval(timer)
      subscription.remove()
    }
  }, [visible, repo, account.id, syncing])

  async function apply(item: Ticket, index: number) {
    if (!item || !editable || syncing || index < 0 || index >= choices.length) return
    const priority = choices[index] === 'None' ? null : choices[index]
    choose(undefined)
    if (!item.priority?.includes(' / ') && priority === (item.priority?.slice(-2).toUpperCase() ?? null))
      return
    setSyncing(true)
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
      setSyncing(false)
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

  const syncAge = data ? formatSyncAge(data.synced, clock) : ''
  const boardWide = width >= 980
  const isFactoryMode = Boolean(!data || (data.stale === false && (tab === 'Next' || tab === 'Fleet')))
  const liveOverview = data && data.stale === false ? queueOverview(data, clock) : null
  const liveHealth = data && data.stale === false ? factoryHealth(data, repo, clock) : null
  const tabList =
    data && data.stale === false && (data.authority === 'local-coordinator-only' || hasDirectActivity(data.direct))
      ? ['Fleet', 'Next', 'Pull requests', 'Issues', 'Plan']
      : ['Next', 'Pull requests', 'Issues', 'Plan']

  return (
    <view
      className={'flex-1 min-h-0 min-w-0 ' + (isFactoryMode ? 'factoryShell' : '')}
      onLayout={(event) => measure(event.nativeEvent.layout.width)}
      onPointerMove={(e) => hit(e, false)}
      onPointerUp={(e) => hit(e, true)}
      onPointerCancel={() => {
        drag.current = null
        highlight(-1)
        choose(undefined)
      }}
    >
      {/* Top Header Bar: dark Software Factory chrome on Build loop / Factory map, clean light chrome on list tabs */}
      {isFactoryMode ? (
        <view className="shrink-0">
          <view className="factoryBar flex-row items-center gap-2.5 shrink-0">
            <BotGlyph name="coordinator" size={22} />
            <text className="text-[13px] font-semibold shrink-0" style={{ color: '#f4f5f9' }}>
              {tab === 'Fleet' ? 'Factory map' : 'Build loop'}
            </text>
            <text className="text-xs flex-1 min-w-0" style={{ color: '#7a8196' }} numberOfLines={1}>
              {liveOverview ? repo + ' · ' + liveOverview.activeSlots + ' slots' : repo}
            </text>

            {/* Inline mode tabs on wide screens */}
            {wide && data && data.stale === false && (
              <view className="flex-row items-center gap-1 shrink-0">
                {tabList.map((name) => {
                  const active = tab === name
                  return (
                    <pressable
                      key={name}
                      onPress={() => {
                        switchTab(name)
                        choose(undefined)
                      }}
                    >
                      <view className={active ? 'factoryTabActive shrink-0' : 'factoryTab shrink-0'}>
                        <text
                          className="text-[11px] font-medium"
                          style={{ color: active ? '#f4f5f9' : '#8d95ab' }}
                        >
                          {tabLabel(name)}
                        </text>
                      </view>
                    </pressable>
                  )
                })}
              </view>
            )}

            {/* Right live badges on wide boards + refresh */}
            {liveOverview && liveHealth && boardWide && (
              <view className="flex-row items-center gap-2 shrink-0">
                <view className="factoryPillGreen">
                  <text className="text-[11px] font-medium" style={{ color: '#4ade80' }}>
                    • {liveOverview.running.length} working
                  </text>
                </view>
                {liveHealth.attentionCount > 0 && (
                  <pressable onPress={() => switchTab('Next')}>
                    <view className="factoryPillAmber">
                      <text className="text-[11px] font-medium" style={{ color: '#f59e0b' }}>
                        {liveHealth.shortLabel}
                      </text>
                    </view>
                  </pressable>
                )}
              </view>
            )}
            {syncing && data ? (
              <spinner size={13} color="#8d95ab" />
            ) : (
              <pressable
                onPress={() => {
                  report('')
                  refresh(version + 1)
                }}
              >
                <view className="factoryTab shrink-0">
                  <text className="text-xs font-medium" style={{ color: '#9ca3b8' }}>
                    ↻
                  </text>
                </view>
              </pressable>
            )}
          </view>

          {/* Compact wrapping mode-tab strip below wide width so narrow/drawer views never clip */}
          {!wide && data && data.stale === false && (
            <view className="factorySubBar flex-row flex-wrap items-center gap-1 px-3 py-1.5 shrink-0">
              {tabList.map((name) => {
                const active = tab === name
                return (
                  <pressable
                    key={name}
                    onPress={() => {
                      switchTab(name)
                      choose(undefined)
                    }}
                  >
                    <view className={active ? 'factoryTabActive shrink-0' : 'factoryTab shrink-0'}>
                      <text
                        className="text-[11px] font-medium"
                        style={{ color: active ? '#f4f5f9' : '#8d95ab' }}
                      >
                        {tabLabel(name)}
                      </text>
                    </view>
                  </pressable>
                )
              })}
            </view>
          )}
        </view>
      ) : (
        <>
          <view className="flex-row items-center gap-2 bar shrink-0">
            <Icon name="stack" />
            <text className="font-semibold shrink-0">{tab === 'Pull requests' ? 'Pull requests' : 'Agent queue'}</text>
            <text className="flex-1 min-h-0 min-w-0 text-xs text-muted" numberOfLines={1}>
              {data && data.stale === false ? repo + ' · ' + data.branch : repo}
            </text>
            {syncing && data ? (
              <view className="flex-row items-center gap-1.5 shrink-0">
                <spinner size={13} />
                {!narrow && <text className="text-xs text-muted">Syncing…</text>}
              </view>
            ) : (
              <>
                {!!syncAge && !narrow && (
                  <text className="text-xs text-muted shrink-0" numberOfLines={1}>
                    Synced {syncAge}
                  </text>
                )}
                {!syncing && (
                  <Action
                    icon="sync"
                    on={() => {
                      report('')
                      refresh(version + 1)
                    }}
                  />
                )}
              </>
            )}
          </view>

          {data && !data.stale && (
            <view className="flex-row flex-wrap px-3 py-1.5 gap-1 items-center sectionDivider shrink-0 bg-white">
              {tabList.map((name) => (
                <Action
                  key={name}
                  active={tab === name}
                  on={() => {
                    switchTab(name)
                    choose(undefined)
                  }}
                >
                  {tabLabel(name)}
                </Action>
              ))}
            </view>
          )}
        </>
      )}

      {editable && tab === 'Issues' && (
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

      {/* Initial Loading / Error Empty State */}
      {!data && (
        <view className="flex-1 items-center justify-center gap-3 p-5 factoryShell">
          {syncing ? (
            <>
              <spinner size={24} color="#8d95ab" accessibilityLabel="Loading software factory" />
              <text className="text-sm font-medium" style={{ color: '#e6e8f0' }}>
                Loading Software Factory…
              </text>
              <text className="text-xs" style={{ color: '#7a8196' }}>
                Reading local coordination state and syncing GitHub
              </text>
            </>
          ) : (
            <>
              <Icon name="Blocked" />
              <text className="text-sm font-medium" style={{ color: '#e6e8f0' }}>
                Couldn’t load the factory
              </text>
              <pressable
                onPress={() => {
                  report('')
                  refresh((n) => n + 1)
                }}
              >
                <view className="factoryTabActive px-4 py-2">
                  <text className="text-xs font-medium" style={{ color: '#f4f5f9' }}>
                    ↻ Try again
                  </text>
                </view>
              </pressable>
            </>
          )}
        </view>
      )}

      {/* === BUILD LOOP (tab === 'Next') & FACTORY MAP (tab === 'Fleet') === */}
      {data && data.stale === false && tab === 'Next' && (
        <>
          {!syncing && data.cached && (
            <view className="factoryCacheBanner px-4 py-1.5 flex-row items-center gap-2 shrink-0">
              <text className="text-[11px] flex-1 min-w-0" style={{ color: '#f59e0b' }} numberOfLines={1}>
                Showing cached GitHub snapshot with live local fleet · Click ↻ to refresh GitHub
              </text>
            </view>
          )}
          <BuildLoopView
            data={data}
            repo={repo}
            clock={clock}
            wide={wide}
            boardWide={boardWide}
            select={select}
            switchTab={switchTab}
          />
          <FactoryStatusBar data={data} clock={clock} syncing={syncing} />
        </>
      )}

      {data && data.stale === false && tab === 'Fleet' && (
        <>
          {!syncing && data.cached && (
            <view className="factoryCacheBanner px-4 py-1.5 flex-row items-center gap-2 shrink-0">
              <text className="text-[11px] flex-1 min-w-0" style={{ color: '#f59e0b' }} numberOfLines={1}>
                Showing cached GitHub snapshot with live local fleet · Click ↻ to refresh GitHub
              </text>
            </view>
          )}
          <FactoryMapView
            data={data}
            repo={repo}
            clock={clock}
            wide={wide}
            select={select}
            switchTab={switchTab}
          />
          <FactoryStatusBar data={data} clock={clock} syncing={syncing} />
        </>
      )}

      {/* === LIST / PLAN TABS & OFFLINE FALLBACK === */}
      {data && (data.stale === true || (tab !== 'Next' && tab !== 'Fleet')) && (
        <scroll-view key={tab} className="flex-1 min-h-0 min-w-0">
          <view className="shrink-0">
            {data.stale === true && (
              <view className="flex-row items-center gap-2 section shrink-0">
                <Icon name="lock" />
                <text className="flex-1 min-w-0 text-xs text-pending" numberOfLines={1}>
                  Saved snapshot · Refresh before assigning work
                </text>
              </view>
            )}

            {/* === PLAN TAB === */}
            {wave && data.stale === false && (
              <view className="gap-3 py-4 px-4">
                <view className="flex-row items-center gap-2">
                  <text className="font-medium flex-1 min-w-0" numberOfLines={1}>Agent slots</text>
                  {[1, 2, 4, 8, 16].map((n) => (
                    <Action key={n} active={n === slots} on={() => setSlots(n)}>
                      {String(n)}
                    </Action>
                  ))}
                </view>
                <text className="text-xs text-muted leading-[18px]">
                  {data.progress.active} active · {wave.briefs.length} proposed · No agents started.{' '}
                  {data.authority !== 'local-coordinator-only'
                    ? 'Read-only. Writing requires a designated coordinator.'
                    : 'Reserve each issue before starting work.'}
                </text>
                {wave.briefs.map((b) => (
                  <pressable
                    key={b.kind + ('number' in b ? b.number : '') + ('check' in b ? b.check : '')}
                    onPress={() =>
                      openLink(
                        'url' in b ? b.url : 'https://github.com/' + repo + '/commit/' + b.base + '/checks',
                      )
                    }
                  >
                    <view className="gap-1 sectionDivider pt-3">
                      <text className="font-medium leading-[21px]">
                        {b.kind === 'inspect_main'
                          ? 'Check ' + b.branch + ' CI'
                          : b.kind === 'verify_pull'
                            ? 'PR #' + b.number + ' · Verify ' + b.check
                            : b.kind === 'inspect_pull'
                              ? 'PR #' + b.number + ' · ' + b.nextAction
                              : 'Issue #' +
                                b.number +
                                (b.kind === 'candidate' ? ' · Reserve work' : ' · Define scope')}
                      </text>
                      <text className="text-xs text-muted leading-[18px]" numberOfLines={2}>
                        {b.kind === 'inspect_pull' || b.kind === 'verify_pull'
                          ? data.pulls.find((p) => p.number === b.number)?.title
                          : b.kind === 'inspect_main'
                            ? b.done
                            : [...data.held, ...data.ready].find((i) => i.number === b.number)?.title}
                      </text>
                    </view>
                  </pressable>
                ))}
                <text className="text-xs text-muted leading-[18px]">
                  In a connected agent, ask “Plan a swarm for {repo} with {slots} slots.”
                </text>
              </view>
            )}

            {/* === PULL REQUESTS TAB === */}
            {tab === 'Pull requests' && data.stale === false && (
              <>
                <view className="flex-row items-center gap-2 section shrink-0">
                  <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                    Open pull requests · {data.pulls.length}
                  </text>
                </view>
                {data.pulls.map((p) => (
                  <pressable
                    className="shrink-0"
                    key={p.number}
                    onPress={() =>
                      openLink(
                        p.nextAction === 'Inspect checks' || p.nextAction === 'Track checks'
                          ? p.url + '/checks'
                          : p.url,
                      )
                    }
                  >
                    <view className="flex-row items-center queueIssue py-2.5 shrink-0">
                      <Icon name="pull" />
                      <view className="flex-1 min-w-0 gap-1">
                        <view className="flex-row gap-2 items-center">
                          <text className="font-mono text-xs text-muted shrink-0">#{p.number}</text>
                          <text className="flex-1 min-w-0 font-medium" numberOfLines={1}>
                            {p.title}
                          </text>
                        </view>
                        <text className="text-xs text-muted leading-[18px]" numberOfLines={narrow ? 2 : 1}>
                          {[
                            'handoff' in p && p.handoff && p.handoff.agent.split('@')[0],
                            ...data.approvals
                              .filter((a) => a.number === p.number)
                              .map((a) => 'Review wait · ' + a.minutes + 'm'),
                            p.waitingHours >= 12 && p.waitingHours + 'h since commit',
                            !!p.overlaps?.length && 'Overlaps #' + p.overlaps.join(', #'),
                            p.inspection && p.inspection.owner + ' · ' + p.inspection.outcome,
                            p.draft ? 'Draft' : 'Open',
                            p.blocker && 'Blocks a stack',
                            p.train?.previousFailure,
                            p.train?.deferred ? 'Fast checks ' + p.train.fast : 'CI ' + p.ci.toLowerCase(),
                            p.review !== 'UNKNOWN' && p.review.toLowerCase().replaceAll('_', ' '),
                            p.author && '@' + p.author,
                            ...p.issues.map((n) => '#' + n),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </text>
                        {p.inspection?.evidence && (
                          <text className="text-xs text-muted leading-[18px]" numberOfLines={2}>
                            {p.inspection.evidence}
                          </text>
                        )}
                        {narrow && <text className="text-xs font-medium">{p.nextAction} →</text>}
                      </view>
                      {!narrow && <text className="text-xs font-medium shrink-0">{p.nextAction} →</text>}
                    </view>
                  </pressable>
                ))}
                {!data.pulls.length && <text className="notice">No open pull requests</text>}
              </>
            )}

            {/* === ISSUES TAB (AND OFFLINE STALE FALLBACK) === */}
            {(tab === 'Issues' || data.stale) &&
              ['Parallel candidates', 'Finish existing work', 'Verification', 'Triage', 'On hold'].map((track) => {
                const items = [...data.ready, ...data.held].filter(
                  (i) => ('track' in i ? i.track : 'On hold') === track,
                )
                const candidates = track === 'Parallel candidates'
                if (!items.length && (!candidates || data.stale)) return null
                const trackTitle =
                  track === 'Parallel candidates'
                    ? 'Ready for parallel work'
                    : track === 'Finish existing work'
                      ? 'Active & linked work'
                      : track
                return (
                  <view key={track} className="shrink-0">
                    <view className="flex-row items-center gap-2 section shrink-0">
                      <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                        {trackTitle} · {items.length}
                      </text>
                    </view>
                    {!items.length && (
                      <text className="notice">
                        {data.stale === false && data.next === 'done'
                          ? 'No remaining open issues or pull requests'
                          : 'No independent issues ready right now'}
                      </text>
                    )}
                    {items.map((item) => {
                      const rawOwner = 'owner' in item && typeof item.owner === 'string' ? item.owner : undefined
                      const owner = rawOwner?.startsWith('candidate/') ? '' : rawOwner
                      const why =
                        'reason' in item && item.reason
                          ? humanWaitReason(item.reason, rawOwner)
                          : item.scope?.paths?.length
                            ? item.scope.paths.slice(0, 2).join(', ')
                            : 'Ready for agents'
                      const flag = item.priority?.includes(' / ')
                        ? '!'
                        : item.priority?.slice(-2).toUpperCase() || ''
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
                              if (tab !== 'Issues' || !editable || syncing) return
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
                                <text className="w-[52px] font-mono text-xs text-muted shrink-0">#{item.number}</text>
                                <text className="flex-1 min-w-0 font-medium" numberOfLines={1}>
                                  {item.title}
                                </text>
                                {!narrow && !!owner && !candidates && (
                                  <text className="max-w-[120px] text-xs text-heading shrink-0" numberOfLines={1}>
                                    {owner.split('@')[0]}
                                  </text>
                                )}
                              </view>
                              <text className="text-xs text-muted leading-[18px]" numberOfLines={1}>
                                {[
                                  why,
                                  item.parent && 'Under #' + item.parent.number,
                                  item.githubStatus || item.stage,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </text>
                            </view>
                          </pressable>
                        </view>
                      )
                    })}
                  </view>
                )
              })}
          </view>
        </scroll-view>
      )}
      <Alert message={error} dismiss={() => report('')} />
    </view>
  )
}
