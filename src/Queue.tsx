import { AppState } from '@bake-native/core'
import React, { useEffect, useState, useRef } from 'react'
import { type ViewRef } from '@bake-native/react'
import { desktopRequest, openLink } from './mobile'
import { Action, Alert } from './Workspace'
import { readTimeout } from './readTimeout'
import { Icon } from './Icon'
import { frame } from '../swarm'
import type { Dashboard, DirectSnapshot } from '../coordinator.ts'
import {
  activeCheckForAgent,
  batchPositionLabel,
  fleetAlerts,
  formatHeldMeta,
  formatSyncAge,
  gateCells,
  gateOrder,
  groupSlotsByMachine,
  hasDirectActivity,
  humanBatchStatus,
  humanBottleneck,
  humanCandidateState,
  humanGateLabel,
  humanWaitReason,
  issueByNumber,
  predictedNextAssignments,
  queueOverview,
  type FleetAlert,
  type GateState,
  type LiveDashboard,
} from './fleetView'

import type { Ticket } from './issues.ts'

// Consistent semantic palette across Dashboard & Fleet:
// green = passed / ready / healthy
// amber = running / active / warning
// red   = blocked / expired / 0-slot deadlock / failed CI
// slate = idle / waiting
function pillClasses(state: GateState) {
  if (state === 'pass') return { box: 'pill pillPass shrink-0', text: 'text-[11px] font-medium text-success' }
  if (state === 'active') return { box: 'pill pillActive shrink-0', text: 'text-[11px] font-medium text-pending' }
  if (state === 'blocked' || state === 'reconcile')
    return { box: 'pill pillBlocked shrink-0', text: 'text-[11px] font-medium text-danger' }
  return { box: 'pill shrink-0', text: 'text-[11px] text-muted' }
}

function gateSuffix(state: GateState, worker?: string) {
  if (state === 'pass') return ' ✓'
  if (state === 'blocked') return ' ✕'
  if (state === 'reconcile') return ' !'
  if (state === 'active') return worker ? ' · ' + worker : ' •'
  return ''
}

function GatePills({ cells, wrap = false }: { cells: ReturnType<typeof gateCells>; wrap?: boolean }) {
  return (
    <view className={'flex-row items-center gap-1.5 shrink-0 ' + (wrap ? 'flex-wrap' : '')}>
      {cells.map((cell) => {
        const cls = pillClasses(cell.state)
        return (
          <view key={cell.gate} className={cls.box}>
            <text className={cls.text}>
              {humanGateLabel(cell.gate) + gateSuffix(cell.state, cell.state === 'active' ? cell.worker : undefined)}
            </text>
          </view>
        )
      })}
    </view>
  )
}

function positionPillClasses(label: string) {
  if (label === 'Landing' || label === 'Ready to land' || label === 'Bisect · Ready to land')
    return { box: 'pill pillPass shrink-0', text: 'text-[11px] font-medium text-success' }
  if (label.startsWith('Blocked') || label === 'Bisecting' || label === 'Stale · restage')
    return { box: 'pill pillBlocked shrink-0', text: 'text-[11px] font-medium text-danger' }
  if (label === 'Front' || label === 'Bisect')
    return { box: 'pill pillActive shrink-0', text: 'text-[11px] font-medium text-pending' }
  return { box: 'pill shrink-0', text: 'text-[11px] text-muted' }
}

function tabLabel(name: string) {
  return name === 'Next' ? 'Dashboard' : name
}

function openIssueFallback(
  num: number,
  issues: Map<number, Ticket>,
  repo: string,
  select: (item: Ticket) => void,
) {
  select(
    issues.get(num) ??
      ({
        repo,
        number: num,
        url: 'https://github.com/' + repo + '/issues/' + num,
        title: 'Issue #' + num,
      } as Ticket),
  )
}

function BatchCard({
  batch,
  allBatches,
  mainSha,
  index,
  issues,
  repo,
  select,
}: {
  batch: DirectSnapshot['batches'][number]
  allBatches: readonly DirectSnapshot['batches'][number][]
  mainSha: string
  index: number
  issues: Map<number, Ticket>
  repo: string
  select: (item: Ticket) => void
}) {
  const cells = gateCells(batch)
  const label = batchPositionLabel(batch, mainSha, index, allBatches)
  const summary = humanBatchStatus(batch, mainSha, index, allBatches)
  const posCls = positionPillClasses(label)
  const expired = cells.filter((c) => c.state === 'reconcile')

  return (
    <view className="dashTile p-3 gap-2 shrink-0">
      <view className="flex-row items-center gap-2">
        <view className={posCls.box}>
          <text className={posCls.text}>{label}</text>
        </view>
        {batch.core && (
          <view className="pill shrink-0">
            <text className="text-[11px] font-medium text-heading">core</text>
          </view>
        )}
        <text className="text-xs text-muted flex-1 min-w-0" numberOfLines={1}>
          {summary}
        </text>
      </view>
      <view className="gap-1">
        {batch.issues.map((num) => {
          const ticket = issues.get(num)
          return (
            <pressable key={num} onPress={() => openIssueFallback(num, issues, repo, select)}>
              <view className="flex-row items-center gap-2">
                <text className="font-mono text-xs text-muted shrink-0">#{num}</text>
                <text className="font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                  {ticket?.title ?? 'Issue #' + num}
                </text>
              </view>
            </pressable>
          )
        })}
      </view>
      <GatePills cells={cells} wrap />
      {!!expired.length && (
        <text className="text-xs text-danger" numberOfLines={2}>
          Confirm stop ·{' '}
          {expired.map((c) => humanGateLabel(c.gate) + (c.worker ? ' (' + c.worker + ')' : '')).join(', ')}
        </text>
      )}
      {batch.blockReason && (
        <text className="text-xs text-danger" numberOfLines={2}>
          {batch.blockReason}
        </text>
      )}
    </view>
  )
}

function ActionBanner({
  alerts,
  switchTab,
  select,
}: {
  alerts: FleetAlert[]
  switchTab: (tab: string) => void
  select: (item: Ticket) => void
}) {
  if (!alerts.length) return null
  return (
    <view className="gap-2 shrink-0">
      {alerts.map((alert) => {
        const danger = alert.severity === 'danger'
        const onPress = alert.issue
          ? () => select(alert.issue!)
          : alert.url
            ? () => openLink(alert.url!)
            : alert.tab
              ? () => switchTab(alert.tab!)
              : undefined
        const card = (
          <view
            className={
              'rounded-xl border px-3.5 py-2.5 gap-1 ' +
              (danger ? 'border-[#efc4c2] bg-[#fff5f5]' : 'border-[#ecd7b4] bg-[#fffaf0]')
            }
          >
            <view className="flex-row items-center gap-2">
              <view
                className="statusDot shrink-0"
                style={{ backgroundColor: danger ? '#c02d2a' : '#b86a12' }}
              />
              <text
                className={'text-xs font-semibold flex-1 min-w-0 ' + (danger ? 'text-danger' : 'text-pending')}
                numberOfLines={1}
              >
                {alert.title}
              </text>
              {alert.actionLabel && (
                <text className={'text-xs font-medium shrink-0 ' + (danger ? 'text-danger' : 'text-pending')}>
                  {alert.actionLabel}
                </text>
              )}
            </view>
            <text className="text-xs text-heading pl-[15px]" numberOfLines={2}>
              {alert.detail}
            </text>
          </view>
        )
        return onPress ? (
          <pressable key={alert.id} onPress={onPress}>
            {card}
          </pressable>
        ) : (
          <view key={alert.id}>{card}</view>
        )
      })}
    </view>
  )
}

function Meter({ ratio, color }: { ratio: number; color: string }) {
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)))
  return (
    <view className="meterTrack flex-row">
      {pct > 0 && (
        <view
          style={{
            flex: pct,
            height: 5,
            borderRadius: 999,
            backgroundColor: color,
          }}
        />
      )}
      {pct < 100 && <view style={{ flex: 100 - pct }} />}
    </view>
  )
}

function PipelineFlowHero({
  data,
  repo,
  clock,
  wide,
  switchTab,
}: {
  data: LiveDashboard
  repo: string
  clock: number
  wide: boolean
  switchTab: (tab: string) => void
}) {
  const summary = queueOverview(data, clock)
  const direct = data.direct
  const directActive = hasDirectActivity(direct)
  const mainLabel =
    data.main.state === 'passed'
      ? 'Healthy'
      : data.main.state === 'pending'
        ? 'Checking'
        : data.main.state === 'failed'
          ? 'Failing'
          : data.main.state === 'cancelled'
            ? 'Cancelled'
            : 'Unknown'
  const mainDot =
    data.main.state === 'passed'
      ? '#218968'
      : data.main.state === 'pending'
        ? '#b86a12'
        : data.main.state === 'failed' || data.main.state === 'cancelled'
          ? '#c02d2a'
          : '#8c909c'
  const mainTone =
    data.main.state === 'passed'
      ? 'text-success'
      : data.main.state === 'pending'
        ? 'text-pending'
        : data.main.state === 'failed' || data.main.state === 'cancelled'
          ? 'text-danger'
          : 'text-heading'

  const queueBlocked = summary.blockedBatches || summary.blockedCandidates
  const waitingGates = direct
    ? gateOrder.reduce((sum, g) => sum + direct.metrics.gates[g].waiting, 0)
    : 0
  const activeGates = direct
    ? gateOrder.reduce((sum, g) => sum + direct.metrics.gates[g].active, 0)
    : 0
  const bisecting = Boolean(
    direct && (direct.pendingBisects > 0 || direct.batches.some((b) => Boolean(b.bisectOf))),
  )

  const stages = [
    {
      step: '1',
      label: 'Up Next',
      value: String(summary.readyNext),
      sub: summary.readyNext ? 'ready · ' + summary.waiting + ' held' : summary.waiting + ' waiting',
      dot: summary.readyNext ? '#5652ac' : '#9ca3af',
      tone: 'text-ink',
      onPress: () => switchTab('Issues'),
    },
    {
      step: '2',
      label: 'Building',
      value: summary.needsStop && !summary.building ? 'Stop' : String(summary.building),
      sub: summary.activeSlots + ' slots · isolated worktrees',
      dot: summary.needsStop ? '#c02d2a' : summary.building ? '#b86a12' : '#9ca3af',
      tone: summary.needsStop ? 'text-danger' : 'text-ink',
      onPress: () => switchTab(directActive ? 'Fleet' : 'Next'),
    },
    {
      step: '3',
      label: 'Merge Queue',
      value: queueBlocked
        ? queueBlocked + ' blk'
        : directActive
          ? String(summary.batches)
          : String(data.pulls.length),
      sub: queueBlocked
        ? 'isolating failure'
        : directActive
          ? '≤3/batch · core alone' + (summary.queuedCandidates ? ' · ' + summary.queuedCandidates + 'q' : '')
          : 'open PRs',
      dot: queueBlocked ? '#c02d2a' : summary.batches ? '#5652ac' : '#218968',
      tone: queueBlocked ? 'text-danger' : 'text-ink',
      onPress: () => switchTab(directActive ? 'Fleet' : 'Pull requests'),
    },
    {
      step: '4',
      label: '4-Gate Verify',
      value: String(activeGates || summary.verifying),
      sub: waitingGates
        ? waitingGates + ' waiting · 4 OS/review'
        : summary.readyToLand
          ? summary.readyToLand + ' ready to land'
          : 'Review·Lin·Mac·Win',
      dot: waitingGates ? '#b86a12' : activeGates ? '#5652ac' : '#218968',
      tone: 'text-ink',
      onPress: () => switchTab(directActive ? 'Fleet' : 'Pull requests'),
    },
    {
      step: '5',
      label: data.branch + ' (Linear)',
      value: directActive ? String(summary.landed) : mainLabel,
      sub: directActive ? 'landed · CI ' + mainLabel : data.main.sha.slice(0, 7) + ' · View checks',
      dot: mainDot,
      tone: directActive ? 'text-ink' : mainTone,
      onPress: () => openLink('https://github.com/' + repo + '/commit/' + data.main.sha + '/checks'),
    },
  ]

  return (
    <view className="dashCard p-3.5 gap-2.5 shrink-0">
      <view className="flex-row items-center gap-2">
        <text className="text-xs font-semibold text-heading flex-1 min-w-0" numberOfLines={1}>
          Direct-to-main flow · Up Next → Build → Merge Queue → 4-Gate Verify → {data.branch}
        </text>
        <view className="flex-row items-center gap-1.5 shrink-0">
          <view className="statusDot shrink-0" style={{ backgroundColor: mainDot }} />
          <text className={'text-xs font-medium ' + mainTone}>{data.branch} CI: {mainLabel}</text>
        </view>
      </view>
      <view className={'flex-row items-stretch gap-1.5 ' + (wide ? '' : 'flex-wrap')}>
        {stages.map((s, idx) => (
          <React.Fragment key={s.step}>
            <pressable className="flex-1 min-w-[125px]" onPress={s.onPress}>
              <view className="flex-1 dashTile px-3 py-2.5 gap-1">
                <view className="flex-row items-center gap-1.5">
                  <view className="statusDot shrink-0" style={{ backgroundColor: s.dot }} />
                  <text className="text-[11px] font-medium text-muted flex-1 min-w-0" numberOfLines={1}>
                    {s.step} · {s.label}
                  </text>
                </view>
                <text className={'text-[20px] font-semibold leading-6 ' + s.tone} numberOfLines={1}>
                  {s.value}
                </text>
                <text className="text-[11px] text-muted" numberOfLines={1}>
                  {s.sub}
                </text>
              </view>
            </pressable>
            {wide && idx < stages.length - 1 && (
              <view className="items-center justify-center shrink-0">
                <text className="text-xs text-muted">→</text>
              </view>
            )}
          </React.Fragment>
        ))}
      </view>
      {(bisecting || queueBlocked > 0) && (
        <view className="flex-row items-center gap-2 pt-0.5">
          <view className="pill pillBlocked shrink-0">
            <text className="text-[11px] font-medium text-danger">
              {bisecting ? 'Parallel bisect active' : 'Failure isolation'}
            </text>
          </view>
          <text className="text-xs text-heading flex-1 min-w-0" numberOfLines={1}>
            Failed batches split in half directly on {data.branch} so clean siblings land without waiting.
          </text>
        </view>
      )}
    </view>
  )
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

  // Instant SQLite + live coordination.sqlite preview first (<20ms), then non-blocking live GitHub sync.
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

  // Auto-fallback from Fleet tab when switching to a repo without coordinator/direct activity.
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

  // 5s real-time local coordination.sqlite refresh (0ms lag, 0 GitHub API calls) + 60s full GitHub sync.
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
  const isDashboardCanvas = data && data.stale === false && (tab === 'Next' || tab === 'Fleet')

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
          {(data.authority === 'local-coordinator-only' || hasDirectActivity(data.direct)
            ? ['Next', 'Fleet', 'Pull requests', 'Issues', 'Plan']
            : ['Next', 'Pull requests', 'Issues', 'Plan']
          ).map((name) => (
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

      {!data && (
        <view className="flex-1 items-center justify-center gap-3 p-5 dashCanvas">
          {syncing ? (
            <>
              <spinner size={24} color="#747582" accessibilityLabel="Loading agent queue" />
              <text className="text-sm font-medium">Loading dashboard…</text>
              <text className="text-xs text-muted">Fetching issues, pull requests and CI for the first time</text>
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
        <scroll-view key={tab} className={'flex-1 min-h-0 min-w-0 ' + (isDashboardCanvas ? 'dashCanvas' : '')}>
          <view className="shrink-0">
            {data.stale === true && (
              <view className="flex-row items-center gap-2 section shrink-0">
                <Icon name="lock" />
                <text className="flex-1 min-w-0 text-xs text-pending" numberOfLines={1}>
                  Saved snapshot · Refresh before assigning work
                </text>
              </view>
            )}
            {data.stale === false && !syncing && data.cached && (
              <view className="flex-row items-center gap-2 section shrink-0">
                <Icon name="lock" />
                <text className="flex-1 min-w-0 text-xs text-pending" numberOfLines={1}>
                  Showing cached GitHub snapshot with live local fleet · Refresh to sync GitHub
                </text>
              </view>
            )}

            {/* === DASHBOARD VIEW (tab === 'Next') === */}
            {data.stale === false && tab === 'Next' && (() => {
              const directActive = hasDirectActivity(data.direct)
              const overview = queueOverview(data, clock)
              const alerts = fleetAlerts(data, repo, clock)
              const issues = issueByNumber(data)
              const { groups: machines } = groupSlotsByMachine(data, clock)
              const nextUp = predictedNextAssignments(data, clock, 7)
              const direct = data.direct
              const showPipeline = directActive && direct
              const activeNumbers = new Set<number>([
                ...data.reservations
                  .filter((r) => !r.candidate && !r.owner.startsWith('candidate/'))
                  .map((r) => r.number),
                ...(direct?.candidates
                  .filter((c) => c.state !== 'withdrawn' && c.state !== 'complete')
                  .map((c) => c.number) ?? []),
              ])
              const waitingCount = data.held.filter((item) => !activeNumbers.has(item.number)).length
              const queuedCands = direct?.candidates.filter((c) => c.state === 'queued') ?? []
              const blockedCands = direct?.candidates.filter((c) => c.state === 'blocked') ?? []

              return (
                <view className="p-4 gap-3.5 shrink-0">
                  <ActionBanner alerts={alerts} switchTab={switchTab} select={select} />
                  <PipelineFlowHero data={data} repo={repo} clock={clock} wide={wide} switchTab={switchTab} />

                  {/* Row 2: Who Is Working Now (Every Slot) + Next Up (Who Takes What Next) */}
                  <view className={wide ? 'flex-row items-start gap-3.5' : 'gap-3.5'}>
                    {/* Left: All Slots & Live Assignments */}
                    <view className={(wide ? 'flex-[1.2] min-w-0 ' : '') + 'dashCard p-4 gap-3'}>
                      <view className="flex-row items-center gap-2">
                        <text className="text-sm font-semibold text-ink flex-1 min-w-0" numberOfLines={1}>
                          Slots & live work
                        </text>
                        <view className={overview.running.length ? 'pill pillActive shrink-0' : 'pill shrink-0'}>
                          <text
                            className={
                              overview.running.length
                                ? 'text-[11px] font-medium text-pending'
                                : 'text-[11px] text-muted'
                            }
                          >
                            {overview.running.length}/{overview.activeSlots} busy
                          </text>
                        </view>
                        {showPipeline && <Action on={() => switchTab('Fleet')}>Fleet →</Action>}
                      </view>

                      {machines.length ? (
                        <view className="gap-2.5">
                          {machines.map((m) => {
                            const ratio = m.totalSlots > 0 ? m.busySlots / m.totalSlots : 0
                            const barColor = m.needsStop ? '#c02d2a' : m.busySlots > 0 ? '#5652ac' : '#cbd0dc'
                            const busySlots = m.slots.filter((s) => s.busy || s.needsStop)
                            const idleSlots = m.slots.filter((s) => !s.busy && !s.needsStop && !s.revoked)
                            return (
                              <view key={m.machine} className="dashTile p-3 gap-2">
                                <view className="flex-row items-center gap-2">
                                  <text className="text-xs font-semibold text-ink shrink-0" numberOfLines={1}>
                                    {m.machine}
                                  </text>
                                  <text className="text-[11px] text-muted flex-1 min-w-0" numberOfLines={1}>
                                    {m.roleSummary}
                                  </text>
                                  <text
                                    className={
                                      'font-mono text-xs font-medium shrink-0 ' +
                                      (m.needsStop ? 'text-danger' : m.busySlots ? 'text-ink' : 'text-muted')
                                    }
                                  >
                                    {m.totalSlots === 0 && m.needsStop ? 'Stop' : m.busySlots + '/' + m.totalSlots}
                                  </text>
                                </view>
                                <Meter ratio={m.needsStop ? 1 : ratio} color={barColor} />
                                {busySlots.length > 0 && (
                                  <view className="gap-1.5 pt-0.5">
                                    {busySlots.map((s) => {
                                      const row = (
                                        <view className="flex-row items-center gap-2">
                                          <view
                                            className="statusDot shrink-0"
                                            style={{ backgroundColor: s.needsStop ? '#c02d2a' : '#b86a12' }}
                                          />
                                          <text className="font-mono text-[11px] font-medium text-ink shrink-0">
                                            {s.name}
                                          </text>
                                          <text
                                            className={
                                              'text-xs flex-1 min-w-0 ' +
                                              (s.needsStop ? 'text-danger font-medium' : 'text-heading')
                                            }
                                            numberOfLines={1}
                                          >
                                            {s.activity}
                                            {s.issueTitle ? ' — ' + s.issueTitle : ''}
                                          </text>
                                        </view>
                                      )
                                      return s.issue ? (
                                        <pressable key={s.slot} onPress={() => select(s.issue!)}>
                                          {row}
                                        </pressable>
                                      ) : (
                                        <view key={s.slot}>{row}</view>
                                      )
                                    })}
                                  </view>
                                )}
                                {idleSlots.length > 0 && (
                                  <view className="flex-row flex-wrap items-center gap-1 pt-0.5">
                                    {idleSlots.map((s) => (
                                      <view key={s.slot} className="pill shrink-0">
                                        <text className="font-mono text-[10px] text-muted">{s.name} · idle</text>
                                      </view>
                                    ))}
                                  </view>
                                )}
                              </view>
                            )
                          })}
                        </view>
                      ) : overview.allActive.length ? (
                        <view className="gap-2">
                          {overview.allActive.map((item) => (
                            <view key={item.key} className="dashTile px-3 py-2 gap-1">
                              <view className="flex-row items-center gap-2">
                                <text className="font-mono text-xs font-medium text-ink shrink-0">{item.worker}</text>
                                <view className={item.needsStop ? 'pill pillBlocked shrink-0' : 'pill pillActive shrink-0'}>
                                  <text className={item.needsStop ? 'text-[11px] text-danger' : 'text-[11px] text-pending'}>
                                    {item.badge}
                                  </text>
                                </view>
                                <text className="text-xs text-ink flex-1 min-w-0" numberOfLines={1}>
                                  {item.refLabel} {item.title}
                                </text>
                              </view>
                            </view>
                          ))}
                        </view>
                      ) : (
                        <view className="dashTile p-3.5 gap-1">
                          <text className="text-xs font-medium text-heading">No compute slots enrolled</text>
                          <text className="text-xs text-muted">
                            Run bakery slot enroll --count N on the coordinator to connect Mac, Windows, or cloud Linux workers.
                          </text>
                        </view>
                      )}
                    </view>

                    {/* Right: Next Up — Who Will Take What Next */}
                    <view className={(wide ? 'flex-1 min-w-0 ' : '') + 'dashCard p-4 gap-3'}>
                      <view className="flex-row items-center gap-2">
                        <text className="text-sm font-semibold text-ink flex-1 min-w-0" numberOfLines={1}>
                          Next up · who takes what
                        </text>
                        <Action on={() => switchTab('Issues')}>Queue ({overview.readyNext}) →</Action>
                      </view>
                      {nextUp.length ? (
                        <view className="gap-2">
                          {nextUp.map((pred) => {
                            const tile = (
                              <view className="dashTile px-3 py-2.5 gap-1">
                                <view className="flex-row items-center gap-2">
                                  <view
                                    className={
                                      pred.assigneeState === 'idle_slot'
                                        ? 'pill pillPass shrink-0'
                                        : 'pill pillActive shrink-0'
                                    }
                                  >
                                    <text
                                      className={
                                        'font-mono text-[11px] font-medium ' +
                                        (pred.assigneeState === 'idle_slot' ? 'text-success' : 'text-pending')
                                      }
                                    >
                                      {pred.assignee}
                                    </text>
                                  </view>
                                  <text className="text-xs text-muted shrink-0">→</text>
                                  <view className="pill shrink-0">
                                    <text className="text-[11px] font-medium text-heading">{pred.action}</text>
                                  </view>
                                  <text className="font-mono text-xs text-muted shrink-0">{pred.refLabel}</text>
                                </view>
                                <text className="text-xs font-medium text-ink" numberOfLines={1}>
                                  {pred.title}
                                </text>
                                <text className="text-[11px] text-muted" numberOfLines={1}>
                                  {pred.detail}
                                </text>
                              </view>
                            )
                            return pred.issue ? (
                              <pressable key={pred.key} onPress={() => select(pred.issue!)}>
                                {tile}
                              </pressable>
                            ) : (
                              <view key={pred.key}>{tile}</view>
                            )
                          })}
                          <text className="text-[11px] text-muted pt-0.5">
                            Finish-first preview · actual lock happens when a worker calls bakery_work
                          </text>
                        </view>
                      ) : (
                        <view className="dashTile p-3.5 gap-1">
                          <text className="text-xs font-medium text-heading">Nothing waiting for assignment</text>
                          <text className="text-xs text-muted">
                            Run bakery-triage or add file scopes + bakery:ready to feed the next wave.
                          </text>
                        </view>
                      )}
                    </view>
                  </view>

                  {/* Row 3: Bakery Merge Queue (direct-to-main) + Verification Gate Bottleneck */}
                  {showPipeline && direct && (
                    <view className={wide ? 'flex-row items-start gap-3.5' : 'gap-3.5'}>
                      {/* Left: Bakery Merge Queue */}
                      <view className={(wide ? 'flex-[1.45] min-w-0 ' : '') + 'dashCard p-4 gap-3'}>
                        <view className="flex-row items-center gap-2">
                          <text className="text-sm font-semibold text-ink flex-1 min-w-0" numberOfLines={1}>
                            Bakery merge queue → {data.branch}
                          </text>
                          <view className="pill shrink-0">
                            <text className="text-[11px] font-medium text-heading">
                              {direct.batches.length} verifying · {direct.metrics.landedCandidates} landed
                            </text>
                          </view>
                          <Action on={() => switchTab('Fleet')}>Details →</Action>
                        </view>

                        {direct.batches.length ? (
                          <view className="gap-2.5">
                            {direct.batches.slice(0, 4).map((batch, index) => (
                              <BatchCard
                                key={batch.id}
                                batch={batch}
                                allBatches={direct.batches}
                                mainSha={data.main.sha}
                                index={index}
                                issues={issues}
                                repo={repo}
                                select={select}
                              />
                            ))}
                            {direct.batches.length > 4 && (
                              <pressable onPress={() => switchTab('Fleet')}>
                                <view className="py-1">
                                  <text className="text-xs font-medium text-heading">
                                    +{direct.batches.length - 4} more batches in Fleet →
                                  </text>
                                </view>
                              </pressable>
                            )}
                          </view>
                        ) : (
                          <view className="dashTile p-4 gap-1">
                            <text className="text-xs font-medium text-heading">Merge queue is clear</text>
                            <text className="text-xs text-muted">
                              {queuedCands.length
                                ? queuedCands.length + ' submitted change(s) queued for the next linear batch.'
                                : 'Completed commits batch (≤3 normal · core alone), verify on 4 gates, and land directly on main.'}
                            </text>
                          </view>
                        )}

                        {blockedCands.length > 0 && (
                          <view className="gap-1.5 pt-1">
                            {blockedCands.slice(0, 2).map((c) => {
                              const ticket = issues.get(c.number)
                              return (
                                <pressable
                                  key={c.id}
                                  onPress={() => openIssueFallback(c.number, issues, repo, select)}
                                >
                                  <view className="rounded-lg border border-[#efc4c2] bg-[#fff5f5] px-3 py-2 gap-0.5">
                                    <view className="flex-row items-center gap-2">
                                      <text className="font-mono text-xs text-danger shrink-0">#{c.number}</text>
                                      <text className="text-xs font-medium text-danger flex-1 min-w-0" numberOfLines={1}>
                                        {ticket?.title ?? 'Blocked change'}
                                      </text>
                                    </view>
                                    {c.blockReason && (
                                      <text className="text-xs text-heading" numberOfLines={1}>
                                        {c.blockReason}
                                      </text>
                                    )}
                                  </view>
                                </pressable>
                              )
                            })}
                          </view>
                        )}
                      </view>

                      {/* Right: Verification Gates & Bottleneck */}
                      <view className={(wide ? 'flex-1 min-w-0 ' : '') + 'dashCard p-4 gap-3'}>
                        <view className="flex-row items-center gap-2">
                          <text className="text-sm font-semibold text-ink flex-1 min-w-0" numberOfLines={1}>
                            Verification gates
                          </text>
                          <text className="text-xs text-muted shrink-0">4 required to land</text>
                        </view>
                        <view className="rounded-lg bg-[#f6f7f9] px-3 py-2 flex-row items-center gap-2">
                          <view
                            className={
                              direct.metrics.blockedCandidates ||
                              gateOrder.some((g) => direct.metrics.gates[g].slots === 0)
                                ? 'pill pillBlocked shrink-0'
                                : gateOrder.some((g) => direct.metrics.gates[g].waiting > 0)
                                  ? 'pill pillActive shrink-0'
                                  : 'pill pillPass shrink-0'
                            }
                          >
                            <text
                              className={
                                direct.metrics.blockedCandidates ||
                                gateOrder.some((g) => direct.metrics.gates[g].slots === 0)
                                  ? 'text-[11px] font-medium text-danger'
                                  : gateOrder.some((g) => direct.metrics.gates[g].waiting > 0)
                                    ? 'text-[11px] font-medium text-pending'
                                    : 'text-[11px] font-medium text-success'
                              }
                            >
                              Bottleneck
                            </text>
                          </view>
                          <text className="text-xs font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                            {humanBottleneck(direct)}
                          </text>
                        </view>

                        <view className="gap-2.5">
                          {gateOrder.map((g) => {
                            const stat = direct.metrics.gates[g]
                            const slotCount = stat.slots ?? 0
                            const zero = stat.slots === 0
                            const ratio = slotCount > 0 ? Math.min(1, stat.active / slotCount) : 0
                            const dotColor = zero
                              ? '#c02d2a'
                              : stat.waiting > 0
                                ? '#b86a12'
                                : stat.active > 0
                                  ? '#5652ac'
                                  : '#218968'
                            return (
                              <view key={g} className="gap-1">
                                <view className="flex-row items-center gap-2">
                                  <view className="statusDot shrink-0" style={{ backgroundColor: dotColor }} />
                                  <text className="text-xs font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                                    {humanGateLabel(g)}
                                  </text>
                                  <text className={'text-xs shrink-0 ' + (zero ? 'text-danger font-medium' : 'text-muted')}>
                                    {zero
                                      ? '0 slots'
                                      : [
                                          stat.active && stat.active + ' running',
                                          stat.waiting && stat.waiting + ' waiting',
                                          !stat.active && !stat.waiting && 'clear',
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                  </text>
                                  {!zero && (
                                    <text className="font-mono text-[11px] text-muted w-12 text-right shrink-0">
                                      {slotCount} slots
                                    </text>
                                  )}
                                </view>
                                <Meter
                                  ratio={zero ? 1 : ratio}
                                  color={zero ? '#e0524f' : stat.waiting > 0 ? '#d98218' : '#5652ac'}
                                />
                              </view>
                            )
                          })}
                        </view>
                      </view>
                    </view>
                  )}

                  {/* Row 4: Clean Footer Navigation Strip */}
                  <view className="flex-row flex-wrap gap-2.5 shrink-0">
                    {(data.pulls.length > 0 || !directActive) && (
                      <pressable className="flex-1 min-w-[180px]" onPress={() => switchTab('Pull requests')}>
                        <view className="dashFooterLink flex-row items-center gap-2">
                          <Icon name="pull" />
                          <text className="text-xs font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                            {data.pulls.length} open pull request{data.pulls.length === 1 ? '' : 's'}
                            {data.approvals.length ? ' · ' + data.approvals.length + ' waiting review' : ''}
                          </text>
                          <text className="text-xs text-muted shrink-0">Open →</text>
                        </view>
                      </pressable>
                    )}
                    {waitingCount > 0 && (
                      <pressable className="flex-1 min-w-[180px]" onPress={() => switchTab('Issues')}>
                        <view className="dashFooterLink flex-row items-center gap-2">
                          <Icon name="bars" />
                          <text className="text-xs font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                            {waitingCount} waiting or needs triage
                          </text>
                          <text className="text-xs text-muted shrink-0">Inspect →</text>
                        </view>
                      </pressable>
                    )}
                    <pressable className="flex-1 min-w-[180px]" onPress={() => switchTab('Plan')}>
                      <view className="dashFooterLink flex-row items-center gap-2">
                        <Icon name="stack" />
                        <text className="text-xs font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                          Preview parallel swarm wave
                        </text>
                        <text className="text-xs text-muted shrink-0">Plan →</text>
                      </view>
                    </pressable>
                  </view>
                </view>
              )
            })()}

            {/* === FLEET DEEP-DIVE TAB === */}
            {data.stale === false && tab === 'Fleet' && (
              <view className="p-4 gap-3.5 shrink-0">
                {!data.direct ? (
                  <view className="dashCard p-4">
                    <text className="text-xs text-muted">
                      Connect to the designated coordinator to inspect the direct merge queue and enrolled compute slots.
                    </text>
                  </view>
                ) : (
                  (() => {
                    const direct = data.direct
                    const issues = issueByNumber(data)
                    const alerts = fleetAlerts(data, repo, clock)
                    const { groups, hiddenRevoked } = groupSlotsByMachine(data, clock)
                    const sortedCandidates = [...direct.candidates].sort((a, b) => {
                      const rank = { blocked: 0, queued: 1, batched: 2, landed: 3, withdrawn: 4, complete: 5 }
                      return (rank[a.state] ?? 9) - (rank[b.state] ?? 9)
                    })
                    return (
                      <>
                        <ActionBanner alerts={alerts} switchTab={switchTab} select={select} />

                        <view className="dashCard p-4 gap-3">
                          <view className="flex-row items-center gap-2">
                            <text className="text-sm font-semibold text-ink flex-1 min-w-0" numberOfLines={1}>
                              Direct-to-main pipeline
                            </text>
                            <text className="text-xs text-muted shrink-0">
                              {direct.metrics.landedCandidates} landed · {direct.metrics.landedBatches} batches · avg{' '}
                              {direct.metrics.avgBatchSize || 0}
                            </text>
                          </view>
                          <view className="flex-row flex-wrap gap-2">
                            {gateOrder.map((g) => {
                              const stat = direct.metrics.gates[g]
                              const zeroDeadlock = stat.slots === 0
                              const tone = zeroDeadlock
                                ? 'pill pillBlocked'
                                : stat.waiting > 0 || stat.active > 0
                                  ? 'pill pillActive'
                                  : 'pill'
                              return (
                                <view key={g} className={tone + ' flex-1 min-w-[125px] py-1.5 px-2.5'}>
                                  <text
                                    className={
                                      'text-xs font-medium ' + (zeroDeadlock ? 'text-danger' : 'text-ink')
                                    }
                                    numberOfLines={1}
                                  >
                                    {humanGateLabel(g)}
                                  </text>
                                  <text
                                    className={'text-[11px] ' + (zeroDeadlock ? 'text-danger' : 'text-muted')}
                                    numberOfLines={1}
                                  >
                                    {zeroDeadlock
                                      ? '0 slots · enroll needed'
                                      : stat.waiting +
                                        ' waiting · ' +
                                        stat.active +
                                        ' running' +
                                        (stat.slots !== undefined ? ' · ' + stat.slots + ' slots' : '')}
                                  </text>
                                </view>
                              )
                            })}
                          </view>
                        </view>

                        <view className="dashCard p-4 gap-2.5">
                          <view className="flex-row items-center gap-2">
                            <text className="text-sm font-semibold text-ink flex-1 min-w-0" numberOfLines={1}>
                              All verification batches · {direct.batches.length}
                            </text>
                            {direct.pendingBisects > 0 && (
                              <text className="text-xs text-pending shrink-0">
                                {direct.pendingBisects} split pending
                              </text>
                            )}
                          </view>
                          {direct.batches.length ? (
                            <view className="gap-2">
                              {direct.batches.map((batch, index) => (
                                <BatchCard
                                  key={batch.id}
                                  batch={batch}
                                  allBatches={direct.batches}
                                  mainSha={data.main.sha}
                                  index={index}
                                  issues={issues}
                                  repo={repo}
                                  select={select}
                                />
                              ))}
                            </view>
                          ) : (
                            <text className="text-xs text-muted">No active verification batches.</text>
                          )}
                        </view>

                        {!!direct.staleChecks.length && (
                          <view className="dashCard p-4 gap-2">
                            <text className="text-sm font-semibold text-danger">
                              Stale checks needing stop confirmation · {direct.staleChecks.length}
                            </text>
                            {direct.staleChecks.map((stale) => (
                              <view
                                key={stale.id + ':' + stale.gate + ':' + stale.agent}
                                className="rounded-lg border border-[#efc4c2] bg-[#fff5f5] px-3 py-2 gap-0.5"
                              >
                                <view className="flex-row items-center gap-2">
                                  <text className="font-mono text-xs text-danger shrink-0">
                                    {stale.agent.split('@')[0]}
                                  </text>
                                  <text className="text-xs text-danger flex-1 min-w-0" numberOfLines={1}>
                                    {humanGateLabel(stale.gate as (typeof gateOrder)[number])}
                                    {stale.issues.length ? ' · #' + stale.issues.join(', #') : ''}
                                  </text>
                                </view>
                                <text className="text-xs text-heading">
                                  Confirm worker stopped, then run bakery slot release --stopped
                                </text>
                              </view>
                            ))}
                          </view>
                        )}

                        {!!sortedCandidates.length && (
                          <view className="dashCard p-4 gap-2">
                            <text className="text-sm font-semibold text-ink">
                              Submitted changes · {sortedCandidates.length}
                            </text>
                            <view className="gap-1.5">
                              {sortedCandidates.map((c) => {
                                const linkedIssue =
                                  issues.get(c.number) ??
                                  ({
                                    repo,
                                    number: c.number,
                                    url: 'https://github.com/' + repo + '/issues/' + c.number,
                                    title: 'Issue #' + c.number,
                                  } as Ticket)
                                return (
                                  <pressable key={c.id} onPress={() => select(linkedIssue)}>
                                    <view className="dashTile px-3 py-2 gap-1">
                                      <view className="flex-row items-center gap-2">
                                        <text className="font-mono text-xs text-muted shrink-0">#{c.number}</text>
                                        <text className="text-xs font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                                          {linkedIssue.title}
                                        </text>
                                        {c.core && (
                                          <view className="pill shrink-0">
                                            <text className="text-[11px] text-heading">core</text>
                                          </view>
                                        )}
                                        <view
                                          className={
                                            c.state === 'blocked'
                                              ? 'pill pillBlocked shrink-0'
                                              : c.state === 'landed'
                                                ? 'pill pillPass shrink-0'
                                                : c.state === 'batched'
                                                  ? 'pill pillActive shrink-0'
                                                  : 'pill shrink-0'
                                          }
                                        >
                                          <text
                                            className={
                                              c.state === 'blocked'
                                                ? 'text-[11px] font-medium text-danger'
                                                : c.state === 'landed'
                                                  ? 'text-[11px] font-medium text-success'
                                                  : c.state === 'batched'
                                                    ? 'text-[11px] font-medium text-pending'
                                                    : 'text-[11px] text-muted'
                                            }
                                          >
                                            {humanCandidateState(c.state)}
                                          </text>
                                        </view>
                                      </view>
                                      {c.blockReason && (
                                        <text className="text-xs text-danger" numberOfLines={2}>
                                          {c.blockReason}
                                        </text>
                                      )}
                                    </view>
                                  </pressable>
                                )
                              })}
                            </view>
                          </view>
                        )}

                        <view className="dashCard p-4 gap-2.5">
                          <view className="flex-row items-center gap-2">
                            <text className="text-sm font-semibold text-ink flex-1 min-w-0" numberOfLines={1}>
                              Machines & parallel slots · {direct.slots.filter((s) => !s.revoked).length} active
                            </text>
                          </view>
                          {groups.length ? (
                            <view className="gap-2">
                              {groups.map((group) => {
                                const onlyRevoked = group.totalSlots === 0 && group.needsStop
                                const ratio = group.totalSlots > 0 ? group.busySlots / group.totalSlots : 0
                                return (
                                  <view key={group.machine} className="dashTile p-3 gap-2">
                                    <view className="flex-row items-center gap-2">
                                      <text className="text-xs font-semibold text-ink shrink-0" numberOfLines={1}>
                                        {group.machine}
                                      </text>
                                      <view
                                        className={
                                          onlyRevoked || group.needsStop
                                            ? 'pill pillBlocked shrink-0'
                                            : group.busySlots
                                              ? 'pill pillActive shrink-0'
                                              : 'pill shrink-0'
                                        }
                                      >
                                        <text
                                          className={
                                            onlyRevoked || group.needsStop
                                              ? 'text-[11px] font-medium text-danger'
                                              : group.busySlots
                                                ? 'text-[11px] font-medium text-pending'
                                                : 'text-[11px] text-muted'
                                          }
                                        >
                                          {onlyRevoked
                                            ? 'Confirm stop'
                                            : group.busySlots + '/' + group.totalSlots + ' busy'}
                                        </text>
                                      </view>
                                      {group.revokedBusy > 0 && !onlyRevoked && (
                                        <view className="pill pillBlocked shrink-0">
                                          <text className="text-[11px] font-medium text-danger">
                                            +{group.revokedBusy} stopping
                                          </text>
                                        </view>
                                      )}
                                      <text className="text-xs text-muted flex-1 min-w-0" numberOfLines={1}>
                                        {group.roleSummary}
                                      </text>
                                      {!narrow && group.totalSlots > 0 && (
                                        <text className="text-xs text-muted shrink-0">
                                          {group.idleSlots} idle
                                        </text>
                                      )}
                                    </view>
                                    <Meter
                                      ratio={group.needsStop ? 1 : ratio}
                                      color={group.needsStop ? '#c02d2a' : group.busySlots ? '#5652ac' : '#cbd0dc'}
                                    />
                                    {group.slots
                                      .filter((s) => s.busy || s.needsStop)
                                      .map((s) => {
                                        const rowView = (
                                          <view className="flex-row items-center gap-2 pt-0.5">
                                            <text className="font-mono text-xs text-heading shrink-0">{s.name}</text>
                                            <text
                                              className={
                                                'text-xs flex-1 min-w-0 ' +
                                                (s.needsStop ? 'text-danger font-medium' : 'text-muted')
                                              }
                                              numberOfLines={1}
                                            >
                                              {s.activity}
                                              {s.issueTitle ? ' — ' + s.issueTitle : ''}
                                            </text>
                                          </view>
                                        )
                                        return s.issue ? (
                                          <pressable key={s.slot} onPress={() => select(s.issue!)}>
                                            {rowView}
                                          </pressable>
                                        ) : (
                                          <view key={s.slot}>{rowView}</view>
                                        )
                                      })}
                                  </view>
                                )
                              })}
                            </view>
                          ) : (
                            <text className="text-xs text-muted">
                              No fleet slots enrolled yet. Run bakery slot enroll --count N on the coordinator.
                            </text>
                          )}
                          {hiddenRevoked > 0 && (
                            <text className="text-xs text-muted">
                              {hiddenRevoked} revoked historical slot{hiddenRevoked === 1 ? '' : 's'} hidden
                            </text>
                          )}
                        </view>
                      </>
                    )
                  })()
                )}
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
                    ? 'Ready to run in parallel'
                    : track === 'Finish existing work'
                      ? 'Already in progress'
                      : track === 'Verification'
                        ? 'Needs verification'
                        : track === 'Triage'
                          ? 'Needs scope or triage'
                          : 'Waiting on dependencies or conflicts'
                return (
                  <view key={track} className="shrink-0">
                    <view className="flex-row items-center gap-2 section shrink-0">
                      <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                        {trackTitle} · {items.length}
                      </text>
                    </view>
                    {candidates && !data.stale && !items.length && (
                      <view className="px-4 py-3 gap-1">
                        <text className="text-xs text-muted leading-[18px]">
                          {data.truncated
                            ? 'Sign in or verify incomplete PR links before assigning work.'
                            : data.held.some((h) => h.reason === 'triage' || h.reason === 'declare_scope')
                              ? 'Add a bakery file scope and bakery:ready label (or run bakery-triage) to unlock parallel work.'
                              : 'No queued issues ready right now.'}
                        </text>
                      </view>
                    )}
                    {items.map((item) => {
                      const rawReason = 'reason' in item && typeof item.reason === 'string' ? item.reason : undefined
                      const rawOwner =
                        ('owner' in item && typeof item.owner === 'string' && item.owner) ||
                        item.assign ||
                        item.owners.join(', ')
                      const why = candidates
                        ? item.scope?.paths?.length
                          ? 'Scope: ' +
                            item.scope.paths.slice(0, 2).join(', ') +
                            (item.scope.paths.length > 2 ? ' (+' + (item.scope.paths.length - 2) + ')' : '')
                          : 'Ready for next free slot'
                        : humanWaitReason(rawReason, rawOwner)
                      const { owner } = formatHeldMeta(rawReason, rawOwner)
                      const flag = item.priority?.includes(' / ')
                        ? '!'
                        : item.priority?.slice(-2).toUpperCase()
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
