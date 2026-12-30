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
  queueOverview,
  type FleetAlert,
  type GateState,
  type LiveDashboard,
} from './fleetView'

import type { Ticket } from './issues.ts'

// Consistent semantic palette across the entire Agent Queue:
// green (pillPass) = passed / ready / healthy
// amber (pillActive) = running / in-progress / warning
// red (pillBlocked) = blocked / expired / 0-slot deadlock
// grey (pill) = idle / waiting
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
  if (state === 'active') return worker ? ' • ' + worker : ' •'
  return ''
}

function GatePills({ cells, wrap = false }: { cells: ReturnType<typeof gateCells>; wrap?: boolean }) {
  return (
    <view className={'flex-row items-center gap-1 shrink-0 ' + (wrap ? 'flex-wrap pl-6' : '')}>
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

function BatchRow({
  batch,
  allBatches,
  mainSha,
  index,
  narrow,
  issues,
  repo,
  select,
}: {
  batch: DirectSnapshot['batches'][number]
  allBatches: readonly DirectSnapshot['batches'][number][]
  mainSha: string
  index: number
  narrow: boolean
  issues: Map<number, Ticket>
  repo: string
  select: (item: Ticket) => void
}) {
  const cells = gateCells(batch)
  const label = batchPositionLabel(batch, mainSha, index, allBatches)
  const summary = humanBatchStatus(batch, mainSha, index, allBatches)
  const posCls = positionPillClasses(label)
  const expired = cells.filter((c) => c.state === 'reconcile')
  const icon =
    batch.state === 'publishing'
      ? 'Done'
      : batch.blockReason || expired.length || label === 'Stale · restage'
        ? 'Blocked'
        : !batch.missing.length && batch.parent === mainSha
          ? 'Done'
          : 'In Progress'

  const openIssue = (num: number) => {
    const existing = issues.get(num)
    select(
      existing ??
        ({
          repo,
          number: num,
          url: 'https://github.com/' + repo + '/issues/' + num,
          title: 'Issue #' + num,
        } as Ticket),
    )
  }

  return (
    <view className="queueIssue py-2.5 gap-1.5 shrink-0">
      <view className="flex-row items-center gap-2">
        <Icon name={icon} />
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
        {!narrow && <GatePills cells={cells} />}
      </view>
      <view className="pl-6 gap-1">
        {batch.issues.map((num) => {
          const ticket = issues.get(num)
          return (
            <pressable key={num} onPress={() => openIssue(num)}>
              <view className="flex-row items-center gap-2">
                <text className="font-mono text-xs text-muted shrink-0">#{num}</text>
                <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                  {ticket?.title ?? 'Issue #' + num}
                </text>
              </view>
            </pressable>
          )
        })}
      </view>
      {narrow && <GatePills cells={cells} wrap />}
      {!!expired.length && (
        <text className="text-xs text-danger pl-6" numberOfLines={2}>
          Needs stop confirmation ·{' '}
          {expired.map((c) => humanGateLabel(c.gate) + (c.worker ? ' (' + c.worker + ')' : '')).join(', ')}
        </text>
      )}
      {batch.blockReason && (
        <text className="text-xs text-danger pl-6" numberOfLines={2}>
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
    <view className="px-4 pt-3 pb-1 gap-1.5 shrink-0">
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
              'rounded-lg border px-3 py-2 gap-0.5 ' +
              (danger ? 'border-[#efc4c2] bg-[#fdf4f4]' : 'border-[#ecd7b4] bg-[#fdf8ef]')
            }
          >
            <view className="flex-row items-center gap-2">
              <Icon name={danger ? 'Blocked' : 'In Progress'} />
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
            <text className="text-xs text-heading pl-6" numberOfLines={2}>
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

function OverviewCards({
  data,
  repo,
  narrow,
  clock,
  switchTab,
}: {
  data: LiveDashboard
  repo: string
  narrow: boolean
  clock: number
  switchTab: (tab: string) => void
}) {
  const summary = queueOverview(data, clock)
  const directActive = hasDirectActivity(data.direct)
  const mainLabel =
    data.main.state === 'passed'
      ? 'Healthy'
      : data.main.state === 'pending'
        ? 'Running CI'
        : data.main.state === 'failed'
          ? 'Failing CI'
          : data.main.state === 'cancelled'
            ? 'Cancelled CI'
            : 'Unknown CI'
  const mainTone =
    data.main.state === 'passed'
      ? 'text-success'
      : data.main.state === 'pending'
        ? 'text-pending'
        : data.main.state === 'failed' || data.main.state === 'cancelled'
          ? 'text-danger'
          : 'text-heading'

  const queueBlocked = summary.blockedBatches || summary.blockedCandidates
  const queueHeadline = queueBlocked
    ? queueBlocked + ' blocked'
    : summary.readyToLand
      ? summary.readyToLand + ' ready to land'
      : summary.batches
        ? summary.batches + ' verifying'
        : summary.queuedCandidates
          ? summary.queuedCandidates + ' queued'
          : directActive
            ? summary.landed + ' landed'
            : data.pulls.length + ' open PRs'
  const queueTone = queueBlocked
    ? 'text-danger'
    : summary.readyToLand
      ? 'text-success'
      : 'text-ink'
  const queueSub =
    directActive && data.direct
      ? humanBottleneck(data.direct)
      : data.pulls.length
        ? data.pulls.length + ' open pull requests'
        : 'No open pull requests'

  return (
    <view className="px-4 py-3 gap-2 sectionDivider shrink-0">
      <view className={'flex-row flex-wrap gap-2' + (narrow ? '' : '')}>
        <pressable
          className="flex-1 min-w-[120px]"
          onPress={() => switchTab(directActive ? 'Fleet' : 'Next')}
        >
          <view className="flex-1 rounded-lg border border-divider bg-card px-3 py-2 gap-0.5">
            <text className="text-[11px] text-muted">Running in parallel</text>
            <text className={'text-sm font-semibold ' + (summary.needsStop ? 'text-danger' : 'text-ink')}>
              {summary.running.length
                ? summary.running.length + ' active'
                : summary.needsStop
                  ? 'Confirm stop'
                  : 'Idle'}
            </text>
            <text className="text-[11px] text-muted" numberOfLines={1}>
              {summary.running.length
                ? [
                    summary.building && summary.building + ' building',
                    summary.verifying && summary.verifying + ' verifying',
                    summary.needsStop && summary.needsStop + ' expired',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : summary.needsStop
                  ? summary.needsStop + ' expired lease' + (summary.needsStop === 1 ? '' : 's')
                  : summary.activeSlots + ' slots ready'}
            </text>
          </view>
        </pressable>
        <pressable
          className="flex-1 min-w-[120px]"
          onPress={() => switchTab(directActive ? 'Fleet' : 'Pull requests')}
        >
          <view className="flex-1 rounded-lg border border-divider bg-card px-3 py-2 gap-0.5">
            <text className="text-[11px] text-muted">Merge queue</text>
            <text className={'text-sm font-semibold ' + queueTone}>{queueHeadline}</text>
            <text className="text-[11px] text-muted" numberOfLines={1}>
              {queueSub}
            </text>
          </view>
        </pressable>
        <pressable className="flex-1 min-w-[120px]" onPress={() => switchTab('Issues')}>
          <view className="flex-1 rounded-lg border border-divider bg-card px-3 py-2 gap-0.5">
            <text className="text-[11px] text-muted">Up next</text>
            <text className="text-sm font-semibold text-ink">{summary.readyNext} ready</text>
            <text className="text-[11px] text-muted" numberOfLines={1}>
              {summary.readyNext
                ? 'Can start in parallel'
                : summary.waiting
                  ? summary.waiting + ' waiting / triage'
                  : data.next === 'complete'
                    ? 'All work verified'
                    : 'Queue clear'}
            </text>
          </view>
        </pressable>
        <pressable
          className="flex-1 min-w-[120px]"
          onPress={() => openLink('https://github.com/' + repo + '/commit/' + data.main.sha + '/checks')}
        >
          <view className="flex-1 rounded-lg border border-divider bg-card px-3 py-2 gap-0.5">
            <text className="text-[11px] text-muted">{data.branch} branch</text>
            <text className={'text-sm font-semibold ' + mainTone}>{mainLabel}</text>
            <text className="text-[11px] text-muted" numberOfLines={1}>
              {data.authority === 'local-coordinator-only'
                ? 'Coordinator · ' + summary.activeSlots + ' slots'
                : 'Read-only preview'}
            </text>
          </view>
        </pressable>
      </view>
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
  const [editable, enable] = useState(false)
  const [selected, choose] = useState<Ticket>()
  const [hover, highlight] = useState(-1)
  const drag = useRef<Ticket>(null)
  const targets = useRef<ViewRef>(null)
  const choices = ['P0', 'P1', 'P2', 'P3', 'P4', 'None']
  const [data, set] = useState<Dashboard>()
  const wave = React.useMemo(() => (data && tab === 'Plan' ? frame(data, slots) : null), [data, tab, slots])
  const [error, report] = useState('')
  const [version, refresh] = useState(0)
  const [loading, busy] = useState(true)
  const [clock, tick] = useState(() => Date.now())

  useEffect(() => {
    let closed = false
    busy(true)
    choose(undefined)
    drag.current = null
    highlight(-1)
    readTimeout(
      desktopRequest('next?repo=' + encodeURIComponent(repo) + '&account=' + (account.id || 'public')),
    )
      .then((result) => {
        if (!closed) {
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

  // Faster foreground cadence (15s) when a direct-to-main fleet is active; 60s otherwise.
  useEffect(() => {
    if (!visible || loading) return
    const cadence = data && !data.stale && hasDirectActivity(data.direct) ? 15000 : 60000
    const check = () => {
      tick(Date.now())
      if (AppState.currentState !== 'background' && Date.now() - (data?.synced ?? 0) >= cadence)
        refresh((n) => n + 1)
    }
    const timer = setInterval(check, Math.min(cadence, 15000))
    let background = AppState.currentState === 'background'
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') background = true
      if (state === 'active' && background) {
        background = false
        check()
      }
    })
    return () => {
      clearInterval(timer)
      subscription.remove()
    }
  }, [visible, loading, data])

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

  const syncAge = data ? formatSyncAge(data.synced, clock) : ''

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
        <text className="font-medium shrink-0">{tab === 'Pull requests' ? 'Pull requests' : 'Agent queue'}</text>
        <text className="flex-1 min-h-0 min-w-0 text-xs text-muted" numberOfLines={1}>
          {data && data.stale === false ? data.branch + ' · ' + data.main.sha.slice(0, 8) : repo}
        </text>
        {!!syncAge && !narrow && (
          <text className="text-xs text-muted shrink-0" numberOfLines={1}>
            Synced {syncAge}
          </text>
        )}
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
      {data && !data.stale && (
        <view className="flex-row flex-wrap px-2 py-1 items-center sectionDivider shrink-0">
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
              {name}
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
            {data.stale === false && tab === 'Next' && (() => {
              const directActive = hasDirectActivity(data.direct)
              const overview = queueOverview(data, clock)
              const alerts = fleetAlerts(data, repo, clock)
              const issues = issueByNumber(data)
              const approvalPull = data.approvals.length
                ? data.pulls.find((p) => p.number === data.approvals[0].number)
                : undefined
              const showMergeQueue =
                directActive &&
                data.direct &&
                (data.direct.batches.length > 0 ||
                  data.direct.metrics.queuedCandidates > 0 ||
                  data.direct.metrics.blockedCandidates > 0)
              // When Merge queue is shown, avoid duplicating batch verifier rows inside Active builders & PR work.
              const activeRows = showMergeQueue ? overview.buildersAndPr : overview.allActive
              const activeNumbers = new Set<number>([
                ...data.reservations.filter((r) => !r.candidate && !r.owner.startsWith('candidate/')).map((r) => r.number),
                ...(data.direct?.candidates
                  .filter((c) => c.state !== 'withdrawn' && c.state !== 'complete')
                  .map((c) => c.number) ?? []),
              ])
              const waitingOthers = data.held.filter((item) => !activeNumbers.has(item.number))
              const blockedCands = data.direct?.candidates.filter((c) => c.state === 'blocked') ?? []
              const queuedCands = data.direct?.candidates.filter((c) => c.state === 'queued') ?? []

              return (
                <>
                  <ActionBanner alerts={alerts} switchTab={switchTab} select={select} />
                  <OverviewCards data={data} repo={repo} narrow={narrow} clock={clock} switchTab={switchTab} />

                  {approvalPull?.url && (
                    <pressable onPress={() => openLink(approvalPull.url)}>
                      <view className="flex-row items-center row shrink-0">
                        <Icon name="pull" />
                        <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                          Waiting for human review · {data.approvals.length} PR{data.approvals.length === 1 ? '' : 's'}
                        </text>
                        <text className="text-xs text-muted shrink-0">
                          #{data.approvals[0].number} · {data.approvals[0].minutes}m waiting
                        </text>
                      </view>
                    </pressable>
                  )}

                  {showMergeQueue && data.direct && (
                    <view className="shrink-0">
                      <view className="flex-row items-center gap-2 section shrink-0">
                        <Icon name="stack" />
                        <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                          Merge queue → {data.branch} · {data.direct.batches.length} verifying
                          {queuedCands.length ? ' · ' + queuedCands.length + ' queued' : ''}
                          {' · ' + data.direct.metrics.landedCandidates + ' landed'}
                        </text>
                        <Action on={() => switchTab('Fleet')}>Fleet</Action>
                      </view>
                      {data.direct.batches.slice(0, 4).map((batch, index) => (
                        <BatchRow
                          key={batch.id}
                          batch={batch}
                          allBatches={data.direct.batches}
                          mainSha={data.main.sha}
                          index={index}
                          narrow={narrow}
                          issues={issues}
                          repo={repo}
                          select={select}
                        />
                      ))}
                      {data.direct.batches.length > 4 && (
                        <pressable onPress={() => switchTab('Fleet')}>
                          <view className="flex-row items-center row shrink-0">
                            <text className="text-xs font-medium text-heading">
                              +{data.direct.batches.length - 4} more batches in Fleet →
                            </text>
                          </view>
                        </pressable>
                      )}
                      {queuedCands.slice(0, 3).map((c) => {
                        const ticket = issues.get(c.number)
                        return (
                          <pressable
                            key={c.id}
                            onPress={() =>
                              select(
                                ticket ??
                                  ({
                                    repo,
                                    number: c.number,
                                    url: 'https://github.com/' + repo + '/issues/' + c.number,
                                    title: 'Issue #' + c.number,
                                  } as Ticket),
                              )
                            }
                          >
                            <view className="flex-row items-center row shrink-0">
                              <Icon name="Todo" />
                              <view className="pill shrink-0">
                                <text className="text-[11px] text-heading">Queued</text>
                              </view>
                              <text className="font-mono text-xs text-muted shrink-0">#{c.number}</text>
                              <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                                {ticket?.title ?? 'Issue #' + c.number}
                              </text>
                              <text className="text-xs text-muted shrink-0">Next batch</text>
                            </view>
                          </pressable>
                        )
                      })}
                      {blockedCands.slice(0, 3).map((c) => {
                        const ticket = issues.get(c.number)
                        return (
                          <pressable
                            key={c.id}
                            onPress={() =>
                              select(
                                ticket ??
                                  ({
                                    repo,
                                    number: c.number,
                                    url: 'https://github.com/' + repo + '/issues/' + c.number,
                                    title: 'Issue #' + c.number,
                                  } as Ticket),
                              )
                            }
                          >
                            <view className="queueIssue py-2 gap-1 shrink-0">
                              <view className="flex-row items-center gap-2">
                                <Icon name="Blocked" />
                                <view className="pill pillBlocked shrink-0">
                                  <text className="text-[11px] font-medium text-danger">Blocked</text>
                                </view>
                                <text className="font-mono text-xs text-muted shrink-0">#{c.number}</text>
                                <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                                  {ticket?.title ?? 'Issue #' + c.number}
                                </text>
                              </view>
                              <text className="text-xs text-danger pl-6" numberOfLines={2}>
                                {c.blockReason || 'Blocked in merge queue'}
                              </text>
                            </view>
                          </pressable>
                        )
                      })}
                      {blockedCands.length > 3 && (
                        <pressable onPress={() => switchTab('Fleet')}>
                          <view className="flex-row items-center row shrink-0">
                            <text className="text-xs font-medium text-danger">
                              +{blockedCands.length - 3} more blocked in Fleet →
                            </text>
                          </view>
                        </pressable>
                      )}
                    </view>
                  )}

                  <view className="shrink-0">
                    <view className="flex-row items-center gap-2 section shrink-0">
                      <Icon name="person" />
                      <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                        {showMergeQueue
                          ? 'Active builders & PR work · ' + activeRows.length
                          : 'Running in parallel · ' + activeRows.length}
                      </text>
                      {directActive && (
                        <Action on={() => switchTab('Fleet')}>
                          Machines ({overview.activeSlots} slots)
                        </Action>
                      )}
                    </view>
                    {activeRows.length ? (
                      activeRows.map((item) => {
                        const content = (
                          <view className="queueIssue py-2.5 gap-1 shrink-0">
                            <view className="flex-row items-center gap-2">
                              <Icon name={item.needsStop ? 'Blocked' : 'In Progress'} />
                              <view className={item.needsStop ? 'pill pillBlocked shrink-0' : 'pill pillActive shrink-0'}>
                                <text
                                  className={
                                    item.needsStop
                                      ? 'text-[11px] font-medium text-danger'
                                      : 'text-[11px] font-medium text-pending'
                                  }
                                >
                                  {item.badge}
                                </text>
                              </view>
                              <text className="font-mono text-xs text-muted shrink-0">{item.refLabel}</text>
                              <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                                {item.title}
                              </text>
                              {!narrow && (
                                <text className="text-xs font-medium text-heading shrink-0" numberOfLines={1}>
                                  {item.worker}
                                </text>
                              )}
                            </view>
                            <text className={'text-xs pl-6 ' + (item.needsStop ? 'text-danger' : 'text-muted')} numberOfLines={1}>
                              {(narrow ? item.worker + ' · ' : '') + item.detail}
                            </text>
                          </view>
                        )
                        if (item.issue)
                          return (
                            <pressable key={item.key} onPress={() => select(item.issue!)}>
                              {content}
                            </pressable>
                          )
                        if (item.url)
                          return (
                            <pressable key={item.key} onPress={() => openLink(item.url!)}>
                              {content}
                            </pressable>
                          )
                        return <view key={item.key}>{content}</view>
                      })
                    ) : (
                      <text className="notice">
                        {showMergeQueue
                          ? 'No active builders right now — verification batches are running above.'
                          : overview.activeSlots
                            ? 'No agents are running right now. ' + overview.activeSlots + ' compute slots are idle and ready.'
                            : 'No agents are running right now. Enroll worker slots or open Plan to start work.'}
                      </text>
                    )}
                  </view>

                  <view className="shrink-0">
                    <view className="flex-row items-center gap-2 section shrink-0">
                      <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                        Up next · ready to run in parallel · {overview.readyNext}
                      </text>
                      {data.ready.length > 5 && <Action on={() => switchTab('Issues')}>View all</Action>}
                    </view>
                    {data.ready.length ? (
                      data.ready.slice(0, 5).map((item) => {
                        const flag = item.priority?.includes(' / ')
                          ? '!'
                          : item.priority?.slice(-2).toUpperCase()
                        const scopeText = item.scope?.paths?.length
                          ? 'Scope: ' +
                            item.scope.paths.slice(0, 2).join(', ') +
                            (item.scope.paths.length > 2 ? ' (+' + (item.scope.paths.length - 2) + ')' : '')
                          : 'Ready for next free slot'
                        return (
                          <pressable key={item.number} onPress={() => select(item)}>
                            <view className="flex-row items-center queueIssue shrink-0">
                              <view className="priorityFlag">
                                {flag ? <text className="font-medium">{flag}</text> : <Icon name="bars" />}
                              </view>
                              <view className="flex-1 min-w-0 gap-1 py-2.5">
                                <view className="flex-row items-center gap-2">
                                  <text className="w-[52px] font-mono text-xs text-muted shrink-0">#{item.number}</text>
                                  <text className="flex-1 min-w-0 font-medium" numberOfLines={1}>
                                    {item.title}
                                  </text>
                                </view>
                                <text className="text-xs text-muted leading-[18px]" numberOfLines={1}>
                                  {[scopeText, item.parent && 'Under #' + item.parent.number].filter(Boolean).join(' · ')}
                                </text>
                              </view>
                            </view>
                          </pressable>
                        )
                      })
                    ) : (
                      <text className="notice">
                        {data.held.some((h) => h.reason === 'triage' || h.reason === 'declare_scope')
                          ? 'No scoped issues ready yet — run bakery-triage or add file scopes + bakery:ready on GitHub.'
                          : 'No queued issues waiting to start.'}
                      </text>
                    )}
                  </view>

                  {waitingOthers.length > 0 && (
                    <view className="shrink-0">
                      <view className="flex-row items-center gap-2 section shrink-0">
                        <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                          Waiting & needs triage · {waitingOthers.length}
                        </text>
                        <Action on={() => switchTab('Issues')}>All issues</Action>
                      </view>
                      {waitingOthers.slice(0, 4).map((item) => {
                        const rawReason = 'reason' in item && typeof item.reason === 'string' ? item.reason : undefined
                        const rawOwner =
                          ('owner' in item && typeof item.owner === 'string' && item.owner) ||
                          item.assign ||
                          item.owners.join(', ')
                        return (
                          <pressable key={item.number} onPress={() => select(item)}>
                            <view className="queueIssue py-2 gap-0.5 shrink-0">
                              <view className="flex-row items-center gap-2">
                                <text className="w-[52px] font-mono text-xs text-muted shrink-0">#{item.number}</text>
                                <text className="flex-1 min-w-0 font-medium" numberOfLines={1}>
                                  {item.title}
                                </text>
                              </view>
                              <text className="text-xs text-muted pl-[60px]" numberOfLines={1}>
                                {humanWaitReason(rawReason, rawOwner)}
                              </text>
                            </view>
                          </pressable>
                        )
                      })}
                      {waitingOthers.length > 4 && (
                        <pressable onPress={() => switchTab('Issues')}>
                          <view className="flex-row items-center row shrink-0">
                            <text className="text-xs font-medium text-heading">
                              +{waitingOthers.length - 4} more waiting in Issues →
                            </text>
                          </view>
                        </pressable>
                      )}
                    </view>
                  )}
                </>
              )
            })()}

            {data.stale === false && tab === 'Fleet' && (
              <view className="shrink-0">
                {!data.direct ? (
                  <text className="notice">
                    Connect to the designated coordinator to inspect the direct merge queue and enrolled compute slots.
                  </text>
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
                        <view className="flex-row items-center gap-2 section shrink-0">
                          <Icon name="stack" />
                          <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                            Direct-to-main pipeline
                          </text>
                          <text className="text-xs text-muted shrink-0">
                            {direct.metrics.landedCandidates} landed · {direct.metrics.landedBatches} batches
                          </text>
                        </view>
                        <view className="px-4 py-3 gap-2.5 sectionDivider shrink-0">
                          <view className="flex-row items-center gap-2">
                            <text className="text-xs font-medium text-heading shrink-0">Bottleneck</text>
                            <text className="flex-1 min-w-0 text-xs text-muted" numberOfLines={1}>
                              {humanBottleneck(direct)}
                            </text>
                          </view>
                          <view className="flex-row flex-wrap items-center gap-2">
                            <view className="pill shrink-0">
                              <text className="text-[11px] text-heading">
                                Avg batch {direct.metrics.avgBatchSize || 0}
                              </text>
                            </view>
                            <view className="pill shrink-0">
                              <text className="text-[11px] text-heading">
                                Queued {direct.metrics.queuedCandidates}
                              </text>
                            </view>
                            <view className={direct.metrics.blockedCandidates ? 'pill pillBlocked shrink-0' : 'pill shrink-0'}>
                              <text
                                className={
                                  direct.metrics.blockedCandidates ? 'text-[11px] text-danger' : 'text-[11px] text-heading'
                                }
                              >
                                Blocked {direct.metrics.blockedCandidates}
                              </text>
                            </view>
                            <view className="pill shrink-0">
                              <text className="text-[11px] text-heading">
                                Bisected {direct.metrics.bisectedBatches}
                              </text>
                            </view>
                          </view>
                          <view className="flex-row flex-wrap items-center gap-1.5">
                            {gateOrder.map((g) => {
                              const stat = direct.metrics.gates[g]
                              const zeroDeadlock = stat.slots === 0
                              const tone = zeroDeadlock
                                ? 'pill pillBlocked'
                                : stat.waiting > 0 || stat.active > 0
                                  ? 'pill pillActive'
                                  : 'pill'
                              return (
                                <view key={g} className={tone + ' flex-1 min-w-[115px]'}>
                                  <text
                                    className={
                                      'text-[11px] font-medium ' + (zeroDeadlock ? 'text-danger' : 'text-heading')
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

                        <view className="flex-row items-center gap-2 section shrink-0">
                          <Icon name="branch" />
                          <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                            Verification & merge batches · {direct.batches.length}
                          </text>
                          {direct.pendingBisects > 0 && (
                            <text className="text-xs text-pending shrink-0">
                              {direct.pendingBisects} split pending
                            </text>
                          )}
                        </view>
                        {direct.batches.length ? (
                          direct.batches.map((batch, index) => (
                            <BatchRow
                              key={batch.id}
                              batch={batch}
                              allBatches={direct.batches}
                              mainSha={data.main.sha}
                              index={index}
                              narrow={narrow}
                              issues={issues}
                              repo={repo}
                              select={select}
                            />
                          ))
                        ) : (
                          <text className="notice">No active verification batches. Submit scoped commits to start batching.</text>
                        )}

                        {!!direct.staleChecks.length && (
                          <>
                            <view className="flex-row items-center gap-2 section shrink-0">
                              <Icon name="Blocked" />
                              <text className="font-medium text-danger flex-1 min-w-0" numberOfLines={1}>
                                Stale checks needing stop confirmation · {direct.staleChecks.length}
                              </text>
                            </view>
                            {direct.staleChecks.map((stale) => (
                              <view key={stale.id + ':' + stale.gate + ':' + stale.agent} className="queueIssue py-2 gap-0.5 shrink-0">
                                <view className="flex-row items-center gap-2">
                                  <Icon name="Blocked" />
                                  <text className="font-mono text-xs text-danger shrink-0">
                                    {stale.agent.split('@')[0]}
                                  </text>
                                  <text className="text-xs text-danger flex-1 min-w-0" numberOfLines={1}>
                                    {humanGateLabel(stale.gate as (typeof gateOrder)[number])}
                                    {stale.issues.length ? ' · #' + stale.issues.join(', #') : ''}
                                  </text>
                                </view>
                                <text className="text-xs text-muted pl-6" numberOfLines={1}>
                                  Confirm worker stopped, then release via coordinator
                                </text>
                              </view>
                            ))}
                          </>
                        )}

                        {!!sortedCandidates.length && (
                          <>
                            <view className="flex-row items-center gap-2 section shrink-0">
                              <Icon name="check" />
                              <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                                Submitted changes · {sortedCandidates.length}
                              </text>
                            </view>
                            {sortedCandidates.map((c) => {
                              const linkedIssue =
                                issues.get(c.number) ??
                                ({
                                  repo,
                                  number: c.number,
                                  url: 'https://github.com/' + repo + '/issues/' + c.number,
                                  title: 'Issue #' + c.number,
                                } as Ticket)
                              const icon =
                                c.state === 'landed'
                                  ? 'Done'
                                  : c.state === 'blocked'
                                    ? 'Blocked'
                                    : c.state === 'batched'
                                      ? 'In Progress'
                                      : 'Todo'
                              return (
                                <pressable key={c.id} onPress={() => select(linkedIssue)}>
                                  <view className="queueIssue py-2 gap-1 shrink-0">
                                    <view className="flex-row items-center gap-2">
                                      <Icon name={icon} />
                                      <text className="font-mono text-xs text-muted shrink-0">#{c.number}</text>
                                      <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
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
                                      <text className="text-xs text-danger pl-6" numberOfLines={2}>
                                        {c.blockReason}
                                      </text>
                                    )}
                                  </view>
                                </pressable>
                              )
                            })}
                          </>
                        )}

                        <view className="flex-row items-center gap-2 section shrink-0">
                          <Icon name="person" />
                          <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                            Machines & parallel slots · {direct.slots.filter((s) => !s.revoked).length} active
                          </text>
                        </view>
                        {groups.length ? (
                          groups.map((group) => {
                            const onlyRevoked = group.totalSlots === 0 && group.needsStop
                            return (
                              <view key={group.machine} className="queueIssue py-2.5 gap-1.5 shrink-0">
                                <view className="flex-row items-center gap-2">
                                  <Icon
                                    name={group.needsStop ? 'Blocked' : group.busySlots ? 'In Progress' : 'Todo'}
                                  />
                                  <text className="font-medium shrink-0" numberOfLines={1}>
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
                                    <text className="text-xs text-muted shrink-0" numberOfLines={1}>
                                      {group.idleSlots} idle
                                    </text>
                                  )}
                                </view>
                                {group.slots
                                  .filter((s) => s.busy || s.needsStop)
                                  .map((s) => {
                                    const rowView = (
                                      <view className="flex-row items-center gap-2 pl-6">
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
                          })
                        ) : (
                          <text className="notice">
                            No fleet slots enrolled yet. Run bakery slot enroll --count N on the coordinator to add machines.
                          </text>
                        )}
                        {hiddenRevoked > 0 && (
                          <text className="px-4 py-2 text-xs text-muted">
                            {hiddenRevoked} revoked historical slot{hiddenRevoked === 1 ? '' : 's'} hidden
                          </text>
                        )}
                      </>
                    )
                  })()
                )}
              </view>
            )}

            {data.stale === false && tab === 'Next' && !hasDirectActivity(data.direct) && !!data.team?.roster.length && (
              <view className="shrink-0">
                <view className="flex-row section items-center gap-2">
                  <Icon name="person" />
                  <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                    Team · {data.team.roster.length}
                  </text>
                </view>
                {data.team.roster.map((member) => {
                  const claim = data.reservations.find((c) => !c.candidate && c.owner === member.agent)
                  const check = data.team.checks.find((c) => c.agent === member.agent && c.outcome === 'active')
                  const directCheck = activeCheckForAgent(data.direct, member.agent)
                  const active = claim ?? check
                  return (
                    <view key={member.agent} className="flex-row items-center row">
                      <Icon name={active || directCheck ? 'In Progress' : 'Todo'} />
                      <text className="font-medium shrink-0" numberOfLines={1}>
                        {member.agent.split('@')[0]}
                      </text>
                      <text className="text-xs text-muted flex-1 min-w-0" numberOfLines={1}>
                        {member.role} · {member.capabilities.join(', ')}
                      </text>
                      <text className="text-xs text-heading shrink-0">
                        {active?.expires <= clock || directCheck?.reconcile
                          ? 'Confirm stop'
                          : claim
                            ? 'Issue #' + claim.number
                            : directCheck
                              ? humanGateLabel(directCheck.gate as (typeof gateOrder)[number]) +
                                ' · #' +
                                directCheck.issues.join(', #')
                              : check
                                ? check.check + ' · PR #' + check.number
                                : 'Idle'}
                      </text>
                    </view>
                  )
                })}
                {data.team.awaitingMain.map((item) => (
                  <view key={item.issue} className="flex-row items-center row">
                    <text className="text-xs shrink-0">PR #{item.number} · #{item.issue}</text>
                    <text className="text-xs text-muted flex-1 min-w-0" numberOfLines={1}>{item.next}</text>
                  </view>
                ))}
              </view>
            )}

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

            {(tab === 'Pull requests' || (tab === 'Next' && (!hasDirectActivity(data.direct) || data.pulls.length > 0))) &&
              data.stale === false && (
                <>
                  <view className="flex-row items-center gap-2 section shrink-0">
                    <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                      Open pull requests · {data.pulls.length}
                    </text>
                    {tab === 'Next' && data.pulls.length > 3 && (
                      <Action on={() => switchTab('Pull requests')}>View all</Action>
                    )}
                  </view>
                  {data.pulls.slice(0, tab === 'Next' ? 3 : undefined).map((p) => (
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
                              if (tab !== 'Issues' || !editable || loading) return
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
