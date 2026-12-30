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
  formatHeldMeta,
  gateCells,
  gateOrder,
  hasActiveSlotWork,
  hasDirectActivity,
  slotActivityLabel,
  type GateState,
} from './fleetView'

import type { Ticket } from './issues.ts'

function pillClasses(state: GateState) {
  if (state === 'pass') return { box: 'pill pillPass', text: 'text-[11px] font-medium text-success' }
  if (state === 'active') return { box: 'pill pillActive', text: 'text-[11px] font-medium text-pending' }
  if (state === 'blocked' || state === 'reconcile')
    return { box: 'pill pillBlocked', text: 'text-[11px] font-medium text-danger' }
  return { box: 'pill', text: 'text-[11px] text-muted' }
}

function gateSuffix(state: GateState) {
  if (state === 'pass') return ' ✓'
  if (state === 'blocked') return ' ✕'
  if (state === 'reconcile') return ' !'
  if (state === 'active') return ' •'
  return ''
}

function GatePills({ cells, wrap = false }: { cells: ReturnType<typeof gateCells>; wrap?: boolean }) {
  return (
    <view className={'flex-row items-center gap-1 ' + (wrap ? 'flex-wrap pl-6' : '')}>
      {cells.map((cell) => {
        const cls = pillClasses(cell.state)
        return (
          <view key={cell.gate} className={cls.box}>
            <text className={cls.text}>{cell.gate + gateSuffix(cell.state)}</text>
          </view>
        )
      })}
    </view>
  )
}

function BatchRow({
  batch,
  allBatches,
  mainSha,
  index,
  narrow,
}: {
  batch: DirectSnapshot['batches'][number]
  allBatches: readonly DirectSnapshot['batches'][number][]
  mainSha: string
  index: number
  narrow: boolean
}) {
  const cells = gateCells(batch)
  const label = batchPositionLabel(batch, mainSha, index, allBatches)
  const expired = cells.filter((c) => c.state === 'reconcile')
  const icon =
    batch.state === 'publishing'
      ? 'Done'
      : batch.blockReason || expired.length || label === 'Stale · restage'
        ? 'Blocked'
        : !batch.missing.length && batch.parent === mainSha
          ? 'Done'
          : 'In Progress'
  return (
    <view className="queueIssue py-2.5 gap-1.5 shrink-0">
      <view className="flex-row items-center gap-2">
        <Icon name={icon} />
        <text className="font-mono text-xs font-medium" numberOfLines={1}>
          {batch.issues.map((n) => '#' + n).join(', ')}
        </text>
        {batch.core && (
          <view className="pill">
            <text className="text-[11px] font-medium text-heading">core</text>
          </view>
        )}
        <text className="text-xs text-muted flex-1 min-w-0" numberOfLines={1}>
          {label} · {batch.head.slice(0, 8)} → {batch.parent.slice(0, 8)}
        </text>
        {!narrow && <GatePills cells={cells} />}
      </view>
      {narrow && <GatePills cells={cells} wrap />}
      {!!expired.length && (
        <text className="text-xs text-danger pl-6" numberOfLines={1}>
          Confirm stop · {expired.map((c) => c.gate + (c.worker ? ' (' + c.worker + ')' : '')).join(', ')}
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
  useEffect(() => {
    if (!visible || loading) return
    const check = () => {
      if (AppState.currentState !== 'background' && Date.now() - (data?.synced ?? 0) >= 60000)
        refresh((n) => n + 1)
    }
    const timer = setInterval(check, 60000)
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
        <text className="font-medium">{tab === 'Pull requests' ? 'Pull requests' : 'Agent queue'}</text>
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
                <text className="font-medium">
                  {data.branch} CI · {data.main.state}
                </text>
                <text className="flex-1 min-w-0 text-xs text-muted" numberOfLines={1}>
                  {data.truncated ? 'Incomplete snapshot · Refresh' :
                    data.main.state !== 'passed' ? 'Hold merges until checks pass' :
                    data.next === 'complete' ? 'All work verified · 0 issues · 0 PRs' :
                    data.next === 'confirm_with_coordinator' ? 'Check reservations on the coordinator' :
                    data.progress.issues + ' issues · ' + data.progress.pulls + ' PRs · ' +
                    data.progress.ready + ' ready · ' + data.progress.active + ' assigned'}
                </text>
                {width >= 650 && (
                  <text className="text-xs text-muted">
                    {data.authority === 'local-coordinator-only' ? 'Coordinator' : 'Recommendations only'}
                  </text>
                )}
              </view>
            )}
            {data.stale === false && tab === 'Next' && data.approvals.length > 0 && (
              <pressable onPress={()=>openLink(data.pulls.find(p=>p.number===data.approvals[0].number).url)}>
                <view className="flex-row items-center row">
                  <Icon name="pull" />
                  <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                    Independent review · {data.approvals.length} waiting
                  </text>
                  <text className="text-xs text-muted">#{data.approvals[0].number} · {data.approvals[0].minutes}m observed</text>
                </view>
              </pressable>
            )}
            {data.stale === false && tab === 'Next' && hasDirectActivity(data.direct) && data.direct && (
              <view className="shrink-0">
                <view className="flex-row items-center gap-2 section shrink-0">
                  <Icon name="stack" />
                  <text className="font-medium flex-1 min-w-0" numberOfLines={1}>
                    Direct merge queue · {data.direct.batches.length} active · {data.direct.metrics.landedCandidates} landed
                  </text>
                  <Action on={() => switchTab('Fleet')}>Fleet</Action>
                </view>
                <view className="flex-row items-center row shrink-0">
                  <Icon name={data.direct.metrics.blockedCandidates ? 'Blocked' : 'Done'} />
                  <text className="text-xs font-medium text-heading">Bottleneck</text>
                  <text className="flex-1 min-w-0 text-xs text-muted" numberOfLines={1}>
                    {data.direct.metrics.bottleneck}
                    {data.direct.metrics.avgBatchSize > 0 ? ' · avg ' + data.direct.metrics.avgBatchSize + '/batch' : ''}
                    {data.direct.metrics.bisectedBatches > 0 ? ' · ' + data.direct.metrics.bisectedBatches + ' bisected' : ''}
                  </text>
                  {!narrow && (
                    <text className="text-xs text-muted">
                      {data.direct.slots.filter((s) => !s.revoked).length} slots
                    </text>
                  )}
                </view>
                {data.direct.batches.slice(0, 3).map((batch, index) => (
                  <BatchRow
                    key={batch.id}
                    batch={batch}
                    allBatches={data.direct.batches}
                    mainSha={data.main.sha}
                    index={index}
                    narrow={narrow}
                  />
                ))}
                {data.direct.candidates
                  .filter((c) => c.state === 'blocked')
                  .slice(0, 2)
                  .map((c) => (
                    <view key={c.id} className="flex-row items-center row shrink-0">
                      <Icon name="Blocked" />
                      <text className="font-mono text-xs text-danger">#{c.number}</text>
                      <text className="flex-1 min-w-0 text-xs text-danger" numberOfLines={1}>
                        {c.blockReason || 'Blocked candidate'}
                      </text>
                    </view>
                  ))}
              </view>
            )}
            {data.stale === false && tab === 'Fleet' && (
              <view className="shrink-0">
                {!data.direct ? (
                  <text className="notice">
                    Connect to the designated coordinator to inspect the direct merge queue and enrolled compute slots.
                  </text>
                ) : (
                  <>
                    <view className="flex-row items-center gap-2 section shrink-0">
                      <Icon name="stack" />
                      <text className="font-medium flex-1">Direct-to-main throughput</text>
                      <text className="text-xs text-muted">
                        {data.direct.metrics.landedCandidates} landed · {data.direct.metrics.landedBatches} batches
                      </text>
                    </view>
                    <view className="px-4 py-3 gap-2.5 sectionDivider shrink-0">
                      <view className="flex-row items-center gap-2">
                        <text className="text-xs font-medium text-heading">Current bottleneck</text>
                        <text className="flex-1 min-w-0 text-xs text-muted" numberOfLines={1}>
                          {data.direct.metrics.bottleneck}
                        </text>
                      </view>
                      <view className="flex-row flex-wrap items-center gap-2">
                        <view className="pill">
                          <text className="text-[11px] text-heading">
                            Avg batch {data.direct.metrics.avgBatchSize || 0}
                          </text>
                        </view>
                        <view className="pill">
                          <text className="text-[11px] text-heading">
                            Queued {data.direct.metrics.queuedCandidates}
                          </text>
                        </view>
                        <view className={data.direct.metrics.blockedCandidates ? 'pill pillBlocked' : 'pill'}>
                          <text className={data.direct.metrics.blockedCandidates ? 'text-[11px] text-danger' : 'text-[11px] text-heading'}>
                            Blocked {data.direct.metrics.blockedCandidates}
                          </text>
                        </view>
                        <view className="pill">
                          <text className="text-[11px] text-heading">
                            Bisected {data.direct.metrics.bisectedBatches}
                          </text>
                        </view>
                      </view>
                      <view className="flex-row items-center gap-1.5">
                        {gateOrder.map((g) => {
                          const stat = data.direct.metrics.gates[g]
                          const tone = stat.waiting > 0 ? 'pill pillActive' : stat.active > 0 ? 'pill pillPass' : 'pill'
                          return (
                            <view key={g} className={tone + ' flex-1 min-w-0'}>
                              <text className="text-[11px] font-medium text-heading" numberOfLines={1}>
                                {g}
                              </text>
                              <text className="text-[11px] text-muted" numberOfLines={1}>
                                {stat.waiting}w · {stat.active}a{stat.slots !== undefined ? ' · ' + stat.slots + 's' : ''}
                              </text>
                            </view>
                          )
                        })}
                      </view>
                    </view>

                    <view className="flex-row items-center gap-2 section shrink-0">
                      <Icon name="branch" />
                      <text className="font-medium flex-1">
                        Speculative batches · {data.direct.batches.length}
                      </text>
                      {data.direct.pendingBisects > 0 && (
                        <text className="text-xs text-pending">
                          {data.direct.pendingBisects} bisect pending
                        </text>
                      )}
                    </view>
                    {data.direct.batches.length ? (
                      data.direct.batches.map((batch, index) => (
                        <BatchRow
                          key={batch.id}
                          batch={batch}
                          allBatches={data.direct.batches}
                          mainSha={data.main.sha}
                          index={index}
                          narrow={narrow}
                        />
                      ))
                    ) : (
                      <text className="notice">No active verification batches. Submit scoped commits to start batching.</text>
                    )}

                    {!!data.direct.candidates.length && (
                      <>
                        <view className="flex-row items-center gap-2 section shrink-0">
                          <Icon name="check" />
                          <text className="font-medium flex-1">
                            Direct candidates · {data.direct.candidates.length}
                          </text>
                        </view>
                        {data.direct.candidates.map((c) => {
                          const linkedIssue =
                            [...data.ready, ...data.held].find((i) => i.number === c.number) ??
                            ({ repo, number: c.number, url: 'https://github.com/' + repo + '/issues/' + c.number } as Ticket)
                          const icon =
                            c.state === 'landed'
                              ? 'Done'
                              : c.state === 'blocked'
                                ? 'Blocked'
                                : c.state === 'batched'
                                  ? 'In Progress'
                                  : 'Todo'
                          return (
                            <pressable
                              key={c.id}
                              onPress={() => select(linkedIssue)}
                            >
                              <view className="flex-row items-center row shrink-0">
                                <Icon name={icon} />
                                <text className="font-mono text-xs text-muted">#{c.number}</text>
                                <text className="font-mono text-xs">{(c.landedSha || c.source).slice(0, 8)}</text>
                                {c.core && (
                                  <view className="pill">
                                    <text className="text-[11px] text-heading">core</text>
                                  </view>
                                )}
                                <text
                                  className={'flex-1 min-w-0 text-xs ' + (c.state === 'blocked' ? 'text-danger' : 'text-muted')}
                                  numberOfLines={1}
                                >
                                  {c.blockReason || c.state}
                                </text>
                              </view>
                            </pressable>
                          )
                        })}
                      </>
                    )}

                    <view className="flex-row items-center gap-2 section shrink-0">
                      <Icon name="person" />
                      <text className="font-medium flex-1">
                        Compute fleet slots · {data.direct.slots.filter((s) => !s.revoked).length} active
                      </text>
                    </view>
                    {data.direct.slots.length ? (
                      data.direct.slots.map((slot) => {
                        const busySlot = hasActiveSlotWork(slot) || Boolean(activeCheckForAgent(data.direct, slot.slot))
                        const activity = slotActivityLabel(slot, data.direct)
                        const needsStop = activity.includes('Confirm stop')
                        return (
                          <view key={slot.slot} className="flex-row items-center row shrink-0">
                            <Icon
                              name={
                                needsStop
                                  ? 'Blocked'
                                  : slot.revoked
                                    ? 'Not planned'
                                    : busySlot
                                      ? 'In Progress'
                                      : 'Todo'
                              }
                            />
                            <text className={slot.revoked ? 'text-xs text-muted' : 'font-medium'} numberOfLines={1}>
                              {slot.slot.split('@')[0]}
                            </text>
                            <text className="text-xs text-muted flex-1 min-w-0" numberOfLines={1}>
                              {slot.roles.join(' · ')} · {slot.auth}
                            </text>
                            <text
                              className={
                                needsStop
                                  ? 'text-xs text-danger font-medium'
                                  : slot.revoked
                                    ? 'text-xs text-muted'
                                    : 'text-xs text-heading'
                              }
                              numberOfLines={1}
                            >
                              {activity}
                            </text>
                          </view>
                        )
                      })
                    ) : (
                      <text className="notice">
                        No fleet slots enrolled yet. Run bakery slot enroll on the coordinator to add machines or cloud VMs.
                      </text>
                    )}
                  </>
                )}
              </view>
            )}
            {data.stale === false && tab === 'Next' && !!data.team?.roster.length && (
              <view className="shrink-0">
                <view className="flex-row section items-center gap-2">
                  <Icon name="person" />
                  <text className="font-medium">Team · {data.team.roster.length}</text>
                </view>
                {data.team.roster.map(member => {
                  const claim = data.reservations.find(c=>c.owner===member.agent)
                  const check = data.team.checks.find(c=>c.agent===member.agent && c.outcome==='active')
                  const directCheck = activeCheckForAgent(data.direct, member.agent)
                  const active = claim ?? check
                  return (
                    <view key={member.agent} className="flex-row items-center row">
                      <Icon name={active || directCheck ? 'In Progress' : 'Todo'} />
                      <text className="font-medium" numberOfLines={1}>{member.agent.split('@')[0]}</text>
                      <text className="text-xs text-muted flex-1 min-w-0" numberOfLines={1}>
                        {member.role} · {member.capabilities.join(', ')}
                      </text>
                      <text className="text-xs text-heading">{active?.expires <= Date.now() || directCheck?.reconcile ? 'Confirm stop' :
                        claim ? 'Issue #' + claim.number : directCheck ? directCheck.gate + ' · #' + directCheck.issues.join(', #') : check ? check.check + ' · PR #' + check.number : 'No assignment'}</text>
                    </view>
                  )
                })}
                {data.team.awaitingMain.map(item => (
                  <view key={item.issue} className="flex-row items-center row">
                    <text className="text-xs">PR #{item.number} · #{item.issue}</text>
                    <text className="text-xs text-muted">{item.next}</text>
                  </view>
                ))}
              </view>
            )}
            {wave && data.stale === false && (
              <view className="gap-3 py-4 px-4">
                <view className="flex-row items-center gap-2">
                  <text className="font-medium flex-1">Agent slots</text>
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
                          : b.kind === 'verify_pull' ? 'PR #' + b.number + ' · Verify ' + b.check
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
            {(tab === 'Next' || tab === 'Pull requests') && data.stale === false && (
              <>
                <view className="flex-row items-center gap-2 section shrink-0">
                  <text className="font-medium flex-1">Open pull requests · {data.pulls.length}</text>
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
                          <text className="font-mono text-xs text-muted">#{p.number}</text>
                          <text className="flex-1 min-w-0 font-medium" numberOfLines={1}>
                            {p.title}
                          </text>
                        </view>
                        <text className="text-xs text-muted leading-[18px]" numberOfLines={narrow ? 2 : 1}>
                          {[
                            'handoff' in p && p.handoff && p.handoff.agent.split('@')[0],
                            ...data.approvals.filter(a=>a.number===p.number).map(a=>'Approval wait · '+a.minutes+'m observed'),
                            p.waitingHours >= 12 && p.waitingHours + 'h since commit',
                            !!p.overlaps?.length && 'Shared files with #' + p.overlaps.join(', #'),
                            'handoff' in p && p.handoff && p.handoff.next !== p.nextAction && p.handoff.next,
                            p.inspection && p.inspection.owner + ' · ' + p.inspection.outcome,
                            p.profile && p.profile.size + ' · ' + p.profile.risk,
                            p.draft ? 'Draft' : 'Open',
                            ...p.labels.filter((l) => l.startsWith('bakery:')),
                            p.blocker && 'Blocks a stack',
                            p.train?.previousFailure,
                            p.train?.deferred && 'Train gate deferred',
                            p.failedChecks?.filter(name => !p.train?.deferred || name !== 'CI gate').join(', '),
                            p.train?.deferred ? 'Fast checks ' + p.train.fast : 'CI ' + p.ci.toLowerCase(),
                            p.review !== 'UNKNOWN' && p.review.toLowerCase().replaceAll('_', ' '),
                            p.head.slice(0, 8) + ' → ' + p.target,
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
                      {!narrow && <text className="text-xs font-medium">{p.nextAction} →</text>}
                    </view>
                  </pressable>
                ))}
                {!data.pulls.length && <text className="notice">No open pull requests</text>}
              </>
            )}
            {(tab === 'Next' || tab === 'Issues' || data.stale) &&
              ['Finish existing work', 'Verification', 'Parallel candidates', 'Triage', 'On hold'].map((track) => {
                const items = [...data.ready, ...data.held].filter(i => ('track' in i ? i.track : 'On hold') === track)
                const candidates = track === 'Parallel candidates'
                if (!items.length && (!candidates || data.stale)) return null
                return (
                  <view key={track} className="shrink-0">
                    <view className="flex-row items-center gap-2 section shrink-0">
                      <text className="font-medium">
                        {track} · {items.length}
                      </text>
                      <view className="flex-1" />
                      {tab === 'Next' && items.length > 3 && (
                        <Action on={() => switchTab('Issues')}>View all</Action>
                      )}
                    </view>
                    {candidates && !data.stale && (
                      <view className="px-4 py-3 gap-1">
                        <text className="text-xs text-muted leading-[18px]">
                          {data.truncated
                            ? 'Sign in or verify incomplete PR links before assigning work.'
                            : items.length
                              ? data.authority === 'local-coordinator-only'
                                ? 'Open Plan to preview a wave. Reserve each issue before writing.'
                                : 'Open Plan for read-only work. A designated coordinator must reserve issues for writing.'
                              : data.held.some((h) => h.reason === 'triage' || h.reason === 'declare_scope')
                                ? 'Use Plan to see which issues need scoping. Add a scope and bakery:ready on GitHub when ready.'
                                : 'No work ready. Check open PRs and blockers first.'}
                        </text>
                      </view>
                    )}
                    {items.slice(0, tab === 'Next' ? 3 : undefined).map((item) => {
                      const rawReason = 'reason' in item && typeof item.reason === 'string' ? item.reason : undefined
                      const rawOwner =
                        ('owner' in item && typeof item.owner === 'string' && item.owner) ||
                        item.assign ||
                        item.owners.join(', ')
                      const { reason, owner } = formatHeldMeta(rawReason, rawOwner)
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
                              {(item.parent || item.labels.some((l) => l.startsWith('bakery:'))) && (
                                <text className="text-xs text-muted leading-[18px]" numberOfLines={1}>
                                  {[
                                    item.parent && 'Parent #' + item.parent.number,
                                    item.githubStatus || item.stage,
                                    ...item.labels.filter((l) => l.startsWith('bakery:')),
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </text>
                              )}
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
          </view>
        </scroll-view>
      )}
      <Alert message={error} dismiss={() => report('')} />
    </view>
  )
}
