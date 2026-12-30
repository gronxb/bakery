import React from 'react'
import { Icon } from './Icon'
import { openLink } from './mobile'
import type { Ticket } from './issues.ts'
import {
  buildLoopColumns,
  factoryHealth,
  fleetAlerts,
  formatSyncAge,
  gateOrder,
  groupSlotsByMachine,
  hasDirectActivity,
  humanBottleneck,
  humanGateLabel,
  queueOverview,
  type GateState,
  type KanbanCard,
  type LiveDashboard,
  type MachineGroup,
} from './fleetView'

function openIssueFallback(
  num: number,
  repo: string,
  select: (item: Ticket) => void,
  issue?: Ticket,
) {
  select(
    issue ??
      ({
        repo,
        number: num,
        url: 'https://github.com/' + repo + '/issues/' + num,
        title: 'Issue #' + num,
      } as Ticket),
  )
}

function GateBadge({ gate, state }: { gate: string; state: GateState }) {
  const label = humanGateLabel(gate as (typeof gateOrder)[number])
  const suffix =
    state === 'pass'
      ? ' ✓'
      : state === 'blocked'
        ? ' ✕'
        : state === 'reconcile'
          ? ' !'
          : state === 'active'
            ? ' •'
            : ''
  const pillCls =
    state === 'pass'
      ? 'pill pillPass'
      : state === 'active'
        ? 'pill pillActive'
        : state === 'blocked' || state === 'reconcile'
          ? 'pill pillBlocked'
          : 'pill'
  const textCls =
    state === 'pass'
      ? 'text-[10px] font-medium text-success'
      : state === 'active'
        ? 'text-[10px] font-medium text-pending'
        : state === 'blocked' || state === 'reconcile'
          ? 'text-[10px] font-medium text-danger'
          : 'text-[10px] text-muted'
  return (
    <view className={pillCls + ' shrink-0'}>
      <text className={textCls}>{label + suffix}</text>
    </view>
  )
}

function SlotDot({ busy, needsStop }: { busy: boolean; needsStop: boolean }) {
  return (
    <view
      className="statusDot shrink-0"
      style={{ backgroundColor: needsStop ? '#ac2825' : busy ? '#218968' : '#c8cad3' }}
    />
  )
}

function KanbanCardTile({
  card,
  needsYou = false,
  repo,
  select,
  switchTab,
}: {
  card: KanbanCard
  needsYou?: boolean
  repo: string
  select: (item: Ticket) => void
  switchTab: (tab: string) => void
}) {
  const isDone = card.workerState === 'done'
  const isWarn = needsYou || card.workerState === 'warn'
  const onPress = () => {
    if (card.issue) return select(card.issue)
    if (card.url) return openLink(card.url)
    if (card.tab) return switchTab(card.tab)
    const match = /#(\d+)/.exec(card.refLabel)
    if (match) return openIssueFallback(Number(match[1]), repo, select)
  }

  return (
    <pressable onPress={onPress}>
      <view className="factoryTask p-2.5 gap-1.5 shrink-0">
        <view className="flex-row items-center gap-1.5 min-w-0">
          <text className="font-mono text-[11px] text-muted flex-1 min-w-0" numberOfLines={1}>
            {card.refLabel}
          </text>
          {card.core && (
            <view className="pill pillActive shrink-0">
              <text className="text-[10px] font-medium text-pending">core</text>
            </view>
          )}
        </view>

        <text className="text-[12px] font-medium text-ink leading-[17px]" numberOfLines={2}>
          {card.title}
        </text>

        {card.gates && card.gates.length > 0 && (
          <view className="flex-row flex-wrap gap-1 pt-0.5">
            {card.gates.map((cell) => (
              <GateBadge key={cell.gate} gate={cell.gate} state={cell.state} />
            ))}
          </view>
        )}

        <view className="flex-row items-center gap-1.5 pt-0.5 min-w-0">
          <SlotDot busy={card.workerState === 'active' || isDone} needsStop={isWarn} />
          <text className="text-[11px] text-heading flex-1 min-w-0" numberOfLines={1}>
            {card.worker}
          </text>
        </view>

        <text
          className={
            'text-[11px] leading-[15px] ' +
            (isDone ? 'text-success' : isWarn ? 'text-pending' : 'text-muted')
          }
          numberOfLines={2}
        >
          {isDone ? '✓ ' + card.statusText : card.statusText}
        </text>

        {typeof card.progress === 'number' && !needsYou && !isDone && (
          <view className="factoryProgressTrack">
            <view
              style={{
                width: `${Math.round(Math.max(8, Math.min(100, card.progress * 100)))}%`,
                height: 3,
                borderRadius: 99,
                backgroundColor: '#218968',
              }}
            />
          </view>
        )}
      </view>
    </pressable>
  )
}

function MachinesStrip({
  machines,
  wide,
}: {
  machines: readonly MachineGroup[]
  wide: boolean
}) {
  if (!machines.length) return null
  const totalSlots = machines.reduce((sum, m) => sum + m.totalSlots, 0)
  return (
    <view className="gap-2 pt-1 shrink-0">
      <view className="flex-row items-center gap-2">
        <text className="text-xs font-semibold text-heading">Hosts</text>
        <text className="text-xs text-muted">
          {machines.length} enrolled · {totalSlots} slots
        </text>
      </view>
      <view className={wide ? 'flex-row gap-2.5' : 'gap-2'}>
        {machines.map((m) => {
          const activeSlots = m.slots.filter((s) => s.busy || s.needsStop)
          const primarySlot = activeSlots[0] ?? m.slots[0]
          return (
            <view
              key={m.machine}
              className={(wide ? 'flex-1 min-w-0 ' : '') + 'factoryCard p-3 gap-1.5'}
            >
              <view className="flex-row items-center gap-2 min-w-0">
                <Icon name="terminal" />
                <text className="text-[12px] font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                  {m.machine}
                </text>
                <text
                  className={
                    'font-mono text-[11px] shrink-0 ' + (m.busySlots ? 'text-success' : 'text-muted')
                  }
                >
                  {m.busySlots}/{m.totalSlots}
                </text>
              </view>

              <text className="text-[11px] text-muted" numberOfLines={1}>
                {m.roleSummary}
              </text>

              <view className="flex-row items-center gap-1.5 pt-0.5 min-w-0">
                <SlotDot busy={m.busySlots > 0} needsStop={m.needsStop} />
                <text className="text-[11px] text-heading flex-1 min-w-0" numberOfLines={1}>
                  {primarySlot?.busy ? primarySlot.name + ' · ' + primarySlot.activity : 'Idle · ready'}
                </text>
              </view>
            </view>
          )
        })}
      </view>
    </view>
  )
}

export function BuildLoopView({
  data,
  repo,
  clock,
  wide,
  boardWide,
  select,
  switchTab,
}: {
  data: LiveDashboard
  repo: string
  clock: number
  wide: boolean
  boardWide: boolean
  select: (item: Ticket) => void
  switchTab: (tab: string) => void
}) {
  const [expandedCols, setExpandedCols] = React.useState<Record<string, boolean>>({})
  const overview = queueOverview(data, clock)
  const { groups: machines } = groupSlotsByMachine(data, clock)
  const cols = buildLoopColumns(data, repo, clock)
  const allSlots = machines.flatMap((m) => m.slots)
  const isDirect = hasDirectActivity(data.direct)
  const goalText = isDirect
    ? 'Every commit passes 4 gates before ' + data.branch + '.'
    : 'Scoped parallel work into ' + data.branch + '.'
  const policyRules = isDirect
    ? ['Max 3 normal, Core alone', 'Review · Linux · macOS · Win', 'Zero self-review · 1 writer']
    : [
        'GitHub Issues own shared state',
        'Independent review before merge',
        data.authority === 'local-coordinator-only' ? 'Local coordinator authority' : 'Read-only preview',
      ]

  const columnDefs: {
    id: string
    title: string
    icon: string
    items: KanbanCard[]
    needsYou?: boolean
    merged?: boolean
    empty: string
  }[] = [
    { id: 'planned', title: 'Planned', icon: 'Todo', items: cols.planned, empty: 'No queued issues' },
    { id: 'building', title: 'Building', icon: 'In Progress', items: cols.building, empty: 'No active builders' },
    { id: 'proving', title: 'Proving', icon: 'Review', items: cols.proving, empty: 'Merge queue idle' },
    { id: 'needs', title: 'Needs you', icon: 'Blocked', items: cols.needsYou, needsYou: true, empty: 'All clear' },
    { id: 'merged', title: 'Merged', icon: 'Done', items: cols.merged, merged: true, empty: 'No landed batches yet' },
  ]

  return (
    <view className={wide ? 'flex-row flex-1 min-h-0 min-w-0' : 'flex-1 min-h-0 min-w-0'}>
      {/* Left Rail: matches native Bakery .side surface & width (206px), fixed non-growing wrapper */}
      {wide && (
        <view className="factoryRail min-h-0">
          <scroll-view className="flex-1 min-h-0 min-w-0">
            <view className="p-3 gap-4 shrink-0">
              <view className="gap-1">
                <text className="text-xs text-muted">Goal</text>
                <text className="text-[12px] font-medium text-ink leading-[17px]">{goalText}</text>
              </view>

              <view className="gap-1">
                <text className="text-xs text-muted">Policy</text>
                {policyRules.map((rule) => (
                  <view key={rule} className="flex-row items-center gap-1.5">
                    <text className="text-[11px] text-success">✓</text>
                    <text className="text-[11px] text-heading flex-1 min-w-0" numberOfLines={1}>
                      {rule}
                    </text>
                  </view>
                ))}
              </view>

              <view className="gap-1.5">
                <view className="flex-row items-center gap-1.5">
                  <text className="text-xs text-muted flex-1 min-w-0">Workers</text>
                  <text className="font-mono text-[11px] text-muted">{overview.activeSlots}</text>
                </view>

                {allSlots.length ? (
                  <view className="gap-1">
                    {allSlots.map((s) => (
                      <pressable
                        key={s.slot}
                        onPress={() => (s.issue ? select(s.issue) : switchTab('Fleet'))}
                      >
                        <view className="flex-row items-center gap-2 py-1 px-1.5 rounded-md repoRow">
                          <SlotDot busy={s.busy} needsStop={s.needsStop} />
                          <view className="flex-1 min-w-0">
                            <text
                              className={
                                'text-[12px] leading-[15px] ' +
                                (s.busy ? 'font-medium text-ink' : 'text-heading')
                              }
                              numberOfLines={1}
                            >
                              {s.name}
                            </text>
                            <text
                              className={
                                'text-[10px] leading-[14px] ' +
                                (s.needsStop ? 'text-danger' : s.busy ? 'text-success' : 'text-muted')
                              }
                              numberOfLines={1}
                            >
                              {s.activity}
                            </text>
                          </view>
                        </view>
                      </pressable>
                    ))}
                  </view>
                ) : (
                  <text className="text-xs text-muted">No fleet slots enrolled yet.</text>
                )}
              </view>
            </view>
          </scroll-view>
        </view>
      )}

      {/* Main Content: Flat 5-Column Board + Hosts Strip */}
      <scroll-view className="flex-1 min-h-0 min-w-0 bg-white">
        <view className="p-3.5 gap-3.5 shrink-0">
          {/* 5-Column Board */}
          <view className={boardWide ? 'flex-row items-stretch gap-2.5' : 'gap-2.5'}>
            {columnDefs.map((col) => {
              const count =
                col.id === 'merged'
                  ? isDirect
                    ? overview.landed
                    : col.items.filter((c) => !c.key.startsWith('merged-tip-')).length
                  : col.items.length
              return (
                <view
                  key={col.id}
                  className={(boardWide ? 'flex-1 min-w-0 ' : '') + 'factoryCol p-2 gap-2'}
                >
                  <view className="flex-row items-center gap-1.5 px-1 py-0.5">
                    <Icon name={col.icon} />
                    <text
                      className="text-[12px] font-medium text-ink flex-1 min-w-0"
                      numberOfLines={1}
                    >
                      {col.title}
                    </text>
                    <text
                      className={
                        'font-mono text-[11px] shrink-0 ' +
                        (col.needsYou && count ? 'text-pending font-medium' : 'text-muted')
                      }
                    >
                      {String(count)}
                    </text>
                  </view>

                  {col.items.length ? (
                    <view className="gap-2">
                      {(expandedCols[col.id] ? col.items : col.items.slice(0, 4)).map((card) => (
                        <KanbanCardTile
                          key={card.key}
                          card={card}
                          needsYou={col.needsYou}
                          repo={repo}
                          select={select}
                          switchTab={switchTab}
                        />
                      ))}
                      {col.items.length > 4 && (
                        <pressable
                          onPress={() =>
                            setExpandedCols((prev) => ({ ...prev, [col.id]: !prev[col.id] }))
                          }
                        >
                          <text className="text-[11px] text-muted px-1 py-0.5">
                            {expandedCols[col.id]
                              ? 'Show less'
                              : '+' + (col.items.length - 4) + ' more'}
                          </text>
                        </pressable>
                      )}
                    </view>
                  ) : (
                    <view className="py-5 items-center justify-center">
                      <text className="text-[11px] text-muted">{col.empty}</text>
                    </view>
                  )}
                </view>
              )
            })}
          </view>

          {/* Bottom Enrolled Hosts Strip */}
          <MachinesStrip machines={machines} wide={wide} />
        </view>
      </scroll-view>
    </view>
  )
}

export function FactoryMapView({
  data,
  repo,
  clock,
  wide,
  boardWide,
  select,
  switchTab,
}: {
  data: LiveDashboard
  repo: string
  clock: number
  wide: boolean
  boardWide: boolean
  select: (item: Ticket) => void
  switchTab: (tab: string) => void
}) {
  const overview = queueOverview(data, clock)
  const alerts = fleetAlerts(data, repo, clock)
  const { groups: machines, hiddenRevoked } = groupSlotsByMachine(data, clock)
  const cols = buildLoopColumns(data, repo, clock)
  const health = factoryHealth(data, repo, clock)
  const direct = data.direct
  const directActive = hasDirectActivity(direct)
  const shaShort = data.main.sha ? ' ' + data.main.sha.slice(0, 7) : ''
  const maxGateSlots = Math.max(1, ...gateOrder.map((g) => direct?.metrics.gates[g]?.slots ?? 0))

  return (
    <scroll-view className="flex-1 min-h-0 min-w-0 bg-white">
      <view className="p-4 gap-4 shrink-0">
        {/* Top Overview Surface: quiet metrics + coordinator state + 4-gate capacity */}
        <view className={boardWide ? 'flex-row items-stretch gap-3' : 'gap-3'}>
          <view className="factoryCard p-3.5 flex-row items-center gap-6 shrink-0">
            <view className="gap-0.5">
              <text className="text-[20px] font-semibold text-ink leading-6">{overview.landed}</text>
              <text className="text-[11px] text-muted">Landed to {data.branch}</text>
            </view>
            <view className="gap-0.5">
              <text className="text-[20px] font-semibold text-ink leading-6">{overview.batches}</text>
              <text className="text-[11px] text-muted">Active batches</text>
            </view>
            <view className="gap-0.5">
              <text className="text-[20px] font-semibold text-ink leading-6">{overview.activeSlots}</text>
              <text className="text-[11px] text-muted">Fleet slots</text>
            </view>
          </view>

          <pressable
            className={boardWide ? 'flex-1 min-w-0' : ''}
            onPress={() => switchTab('Next')}
          >
            <view className="factoryCardHover p-3.5 flex-row items-center gap-3 min-w-0 h-full">
              <view className="settingIcon">
                <Icon name="stack" />
              </view>
              <view className="gap-0.5 flex-1 min-w-0">
                <text className="text-[13px] font-medium text-ink" numberOfLines={1}>
                  Coordinator ·{' '}
                  {data.authority === 'local-coordinator-only' ? 'Single writer' : 'Read-only preview'}
                </text>
                <text className="text-[11px] text-muted" numberOfLines={1}>
                  {data.branch}
                  {shaShort} ({data.main.state})
                </text>
                <text
                  className={
                    'text-[11px] font-medium ' +
                    (health.tone === 'ok'
                      ? 'text-success'
                      : health.tone === 'active'
                        ? 'text-heading'
                        : 'text-pending')
                  }
                  numberOfLines={1}
                >
                  {health.label}
                </text>
              </view>
              <Icon name="arrow" />
            </view>
          </pressable>

          {direct && directActive && (
            <view className="factoryCard p-3.5 gap-1.5 shrink-0 min-w-[210px]">
              <text className="text-[11px] font-medium text-muted">Verification gates</text>
              {gateOrder.map((gate) => {
                const stat = direct.metrics.gates[gate]
                const slots = stat?.slots ?? 0
                const waiting = stat?.waiting ?? 0
                const active = stat?.active ?? 0
                const pct = Math.round(Math.max(slots ? 10 : 0, (slots / maxGateSlots) * 100))
                const fillColor =
                  slots === 0
                    ? '#ac2825'
                    : waiting > 0
                      ? '#a96212'
                      : active > 0
                        ? '#218968'
                        : '#8e919e'
                return (
                  <view key={gate} className="flex-row items-center gap-2">
                    <text className="text-[11px] text-heading w-[44px] shrink-0">
                      {gate === 'windows' ? 'Win' : humanGateLabel(gate)}
                    </text>
                    <view className="factoryProgressTrack flex-1 min-w-0">
                      <view
                        style={{
                          width: `${pct}%`,
                          height: 3,
                          borderRadius: 99,
                          backgroundColor: fillColor,
                        }}
                      />
                    </view>
                    <text
                      className={
                        'font-mono text-[10px] w-[54px] text-right shrink-0 ' +
                        (waiting > 0 ? 'text-pending' : 'text-muted')
                      }
                    >
                      {waiting > 0 ? waiting + ' wait' : slots + ' slots'}
                    </text>
                  </view>
                )
              })}
            </view>
          )}
        </view>

        {/* Active alerts surface if any */}
        {alerts.length > 0 && (
          <view className="gap-2">
            <text className="text-xs font-semibold text-heading">
              Attention · {alerts.length}
            </text>
            <view className="surface">
              {alerts.map((a, idx) => (
                <pressable
                  key={a.id}
                  onPress={() => {
                    if (a.issue) select(a.issue)
                    else if (a.url) openLink(a.url)
                    else if (a.tab && a.tab !== 'Fleet') switchTab(a.tab)
                  }}
                >
                  <view
                    className={
                      'flex-row items-center gap-2.5 px-3.5 py-2.5 repoRow ' +
                      (idx ? 'sectionDivider' : '')
                    }
                  >
                    <Icon name={a.severity === 'danger' ? 'Blocked' : 'In Progress'} />
                    <view className="flex-1 min-w-0 gap-0.5">
                      <text className="text-[12px] font-medium text-ink" numberOfLines={1}>
                        {a.title}
                      </text>
                      <text className="text-[11px] text-muted" numberOfLines={2}>
                        {a.detail}
                      </text>
                    </view>
                    {a.actionLabel && a.tab !== 'Fleet' && (
                      <text className="text-xs font-medium text-heading shrink-0">
                        {a.actionLabel}
                      </text>
                    )}
                  </view>
                </pressable>
              ))}
            </view>
          </view>
        )}

        {/* Enrolled Hosts */}
        {machines.length > 0 && (
          <view className="gap-2">
            <text className="text-xs font-semibold text-heading">
              Enrolled hosts · {machines.length}
            </text>
            <view className={wide ? 'flex-row gap-3' : 'gap-2.5'}>
              {machines.map((m) => (
                <pressable
                  key={m.machine}
                  className={wide ? 'flex-1 min-w-0' : ''}
                  onPress={() => switchTab('Next')}
                >
                  <view className="factoryCardHover p-3 gap-2">
                    <view className="flex-row items-center gap-2 min-w-0">
                      <Icon name="terminal" />
                      <text className="text-[13px] font-medium text-ink flex-1 min-w-0" numberOfLines={1}>
                        {m.machine}
                      </text>
                      <text
                        className={
                          'font-mono text-[11px] shrink-0 ' +
                          (m.busySlots ? 'text-success' : 'text-muted')
                        }
                      >
                        {m.busySlots}/{m.totalSlots}
                      </text>
                    </view>

                    <text className="text-[11px] text-muted" numberOfLines={1}>
                      {m.roleSummary}
                    </text>

                    <view className="flex-row items-center gap-1.5">
                      {m.slots.slice(0, 8).map((s) => (
                        <SlotDot key={s.slot} busy={s.busy} needsStop={s.needsStop} />
                      ))}
                      <text className="text-[11px] text-muted pl-1">
                        {m.totalSlots} slot{m.totalSlots === 1 ? '' : 's'}
                      </text>
                    </view>

                    <text className="text-[11px] text-heading" numberOfLines={1}>
                      {m.slots.find((s) => s.busy)?.activity ?? 'Idle · ready for next assignment'}
                    </text>
                  </view>
                </pressable>
              ))}
            </view>
          </view>
        )}

        {/* Pipeline Summary Row */}
        <view className="gap-2">
          <text className="text-xs font-semibold text-heading">Pipeline</text>
          <view className={wide ? 'flex-row gap-3' : 'gap-2.5'}>
            <pressable className={wide ? 'flex-1 min-w-0' : ''} onPress={() => switchTab('Next')}>
              <view className="factoryCardHover p-3.5 gap-1.5">
                <view className="flex-row items-center justify-between gap-2">
                  <view className="gap-0.5 flex-1 min-w-0">
                    <text className="text-[13px] font-medium text-ink" numberOfLines={1}>
                      Build loop
                    </text>
                    <text className="text-[11px] text-muted" numberOfLines={1}>
                      {overview.activeSlots} slots · {overview.running.length} working
                    </text>
                  </view>
                  <Icon name="arrow" />
                </view>
                <text className="text-[11px] text-heading" numberOfLines={1}>
                  {overview.landed} landed · {cols.proving.length} proving · {cols.planned.length} planned
                </text>
              </view>
            </pressable>

            <pressable className={wide ? 'flex-1 min-w-0' : ''} onPress={() => switchTab('Next')}>
              <view className="factoryCardHover p-3.5 gap-1.5">
                <view className="flex-row items-center justify-between gap-2">
                  <view className="gap-0.5 flex-1 min-w-0">
                    <text className="text-[13px] font-medium text-ink" numberOfLines={1}>
                      Merge queue → {data.branch}
                    </text>
                    <text className="text-[11px] text-muted" numberOfLines={1}>
                      {direct?.batches.length ?? 0} active · avg {direct?.metrics.avgBatchSize ?? 0}/batch
                    </text>
                  </view>
                  <Icon name="arrow" />
                </view>
                <text className="text-[11px] text-pending" numberOfLines={2}>
                  Bottleneck: {direct ? humanBottleneck(direct) : 'Idle'}
                </text>
              </view>
            </pressable>

            <pressable
              className={wide ? 'flex-1 min-w-0' : ''}
              onPress={() => switchTab('Pull requests')}
            >
              <view className="factoryCardHover p-3.5 gap-1.5">
                <view className="flex-row items-center justify-between gap-2">
                  <view className="gap-0.5 flex-1 min-w-0">
                    <text className="text-[13px] font-medium text-ink" numberOfLines={1}>
                      Pull requests & Triage
                    </text>
                    <text className="text-[11px] text-muted" numberOfLines={1}>
                      {data.pulls.length} PRs · {data.ready.length + data.held.length} issues
                    </text>
                  </view>
                  <Icon name="arrow" />
                </view>
                <text className="text-[11px] text-heading" numberOfLines={1}>
                  {data.ready.length} ready to dispatch
                  {data.approvals.length ? ' · ' + data.approvals.length + ' awaiting review' : ''}
                </text>
              </view>
            </pressable>
          </view>
        </view>

        {hiddenRevoked > 0 && (
          <text className="text-[11px] text-muted">
            {hiddenRevoked} revoked historical slot{hiddenRevoked === 1 ? '' : 's'} hidden
          </text>
        )}
      </view>
    </scroll-view>
  )
}

export function FactoryStatusBar({
  data,
  clock,
  syncing,
}: {
  data: LiveDashboard
  clock: number
  syncing: boolean
}) {
  const overview = queueOverview(data, clock)
  const health = factoryHealth(data, data.repo, clock)
  const syncAge = formatSyncAge(data.synced, clock)
  const shaShort = data.main.sha ? ' ' + data.main.sha.slice(0, 7) : ''
  return (
    <view className="factoryStatusBar flex-row items-center gap-3 shrink-0">
      <text className="font-mono text-[11px] text-muted flex-1 min-w-0" numberOfLines={1}>
        {data.repo} · {data.branch}
        {shaShort} ({data.main.state})
        {syncing ? ' · syncing…' : syncAge ? ' · synced ' + syncAge : ''}
      </text>
      <text className="text-[11px] text-heading shrink-0">
        {overview.running.length} working
      </text>
      <text
        className={
          'text-[11px] font-medium shrink-0 ' +
          (health.tone === 'ok'
            ? 'text-success'
            : health.tone === 'active'
              ? 'text-heading'
              : 'text-pending')
        }
      >
        {health.shortLabel}
      </text>
    </view>
  )
}
