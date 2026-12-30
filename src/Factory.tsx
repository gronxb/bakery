import React from 'react'
import { openLink } from './mobile'
import type { Ticket } from './issues.ts'
import {
  buildLoopColumns,
  factoryHealth,
  fleetAlerts,
  formatSyncAge,
  gateOrder,
  groupSlotsByMachine,
  humanBottleneck,
  humanGateLabel,
  queueOverview,
  slotTone,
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

/** Minimal geometric bot avatar with two eyes, color-coded by machine/role. */
export function BotGlyph({
  name,
  size = 20,
  color,
}: {
  name: string
  size?: number
  color?: string
}) {
  const tone = slotTone(name)
  const bg = color ?? tone.bg
  const eyeW = Math.max(2, Math.round(size * 0.14))
  const eyeH = Math.max(3, Math.round(size * 0.24))
  const radius = Math.max(4, Math.round(size * 0.3))
  return (
    <view
      className="items-center justify-center shrink-0"
      style={{ width: size, height: size, borderRadius: radius, backgroundColor: bg }}
    >
      <view className="flex-row items-center" style={{ gap: Math.max(2, Math.round(size * 0.14)) }}>
        <view style={{ width: eyeW, height: eyeH, borderRadius: 99, backgroundColor: '#ffffff' }} />
        <view style={{ width: eyeW, height: eyeH, borderRadius: 99, backgroundColor: '#ffffff' }} />
      </view>
    </view>
  )
}

function DarkGatePill({ gate, state }: { gate: string; state: GateState }) {
  const label = humanGateLabel(gate as (typeof gateOrder)[number])
  const suffix = state === 'pass' ? ' ✓' : state === 'blocked' ? ' ✕' : state === 'reconcile' ? ' !' : state === 'active' ? ' •' : ''
  const cls =
    state === 'pass'
      ? 'factoryPillGreen'
      : state === 'active'
        ? 'factoryPillAmber'
        : state === 'blocked' || state === 'reconcile'
          ? 'factoryPillRed'
          : 'factoryPill'
  const textColor =
    state === 'pass'
      ? '#4ade80'
      : state === 'active'
        ? '#fbbf24'
        : state === 'blocked' || state === 'reconcile'
          ? '#f87171'
          : '#8c92a6'
  return (
    <view className={cls + ' shrink-0'}>
      <text className="text-[10px] font-medium" style={{ color: textColor }}>
        {label + suffix}
      </text>
    </view>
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
  const tone = slotTone(card.worker)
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
      <view className={(needsYou ? 'factoryNeedsTask' : 'factoryTask') + ' p-2.5 gap-2 shrink-0'}>
        <view className="flex-row items-start gap-1.5">
          <text
            className="text-[12px] font-semibold flex-1 min-w-0 leading-[17px]"
            style={{ color: needsYou ? '#fde68a' : '#f1f3f9' }}
            numberOfLines={2}
          >
            {card.title}
          </text>
          {card.core && (
            <view className="factoryPillAmber shrink-0">
              <text className="text-[9px] font-semibold" style={{ color: '#fbbf24' }}>
                core
              </text>
            </view>
          )}
        </view>

        <view className="flex-row items-center gap-1.5">
          <BotGlyph name={card.worker} size={16} color={isWarn ? '#d97706' : undefined} />
          <text
            className="text-[11px] flex-1 min-w-0"
            style={{ color: isWarn ? '#f6ad55' : '#a0a6ba' }}
            numberOfLines={1}
          >
            {card.worker}
          </text>
          <text className="font-mono text-[11px] shrink-0" style={{ color: '#6b7285' }}>
            {card.refLabel}
          </text>
        </view>

        {card.gates && card.gates.length > 0 && (
          <view className="flex-row flex-wrap gap-1">
            {card.gates.map((cell) => (
              <DarkGatePill key={cell.gate} gate={cell.gate} state={cell.state} />
            ))}
          </view>
        )}

        <text
          className="text-[11px] leading-[15px]"
          style={{ color: isDone ? '#4ade80' : isWarn ? '#f59e0b' : '#7b8299' }}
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
                backgroundColor: tone.bar,
              }}
            />
          </view>
        )}
      </view>
    </pressable>
  )
}

function ComputersStrip({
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
        <text className="text-xs font-semibold" style={{ color: '#d6dae6' }}>
          Computers
        </text>
        <text className="text-xs" style={{ color: '#7a8196' }}>
          {machines.length} enrolled host{machines.length === 1 ? '' : 's'} · {totalSlots} active slot
          {totalSlots === 1 ? '' : 's'}
        </text>
      </view>
      <view className={wide ? 'flex-row gap-2.5' : 'gap-2.5'}>
        {machines.map((m) => {
          const tone = slotTone(m.machine)
          const activeSlots = m.slots.filter((s) => s.busy || s.needsStop)
          const primarySlot = activeSlots[0] ?? m.slots[0]
          return (
            <view key={m.machine} className={(wide ? 'flex-1 min-w-0 ' : '') + 'gap-1.5'}>
              <view className="factoryComputerFrame">
                <view className="factoryComputerScreen p-2.5 gap-2">
                  {/* Miniature window titlebar */}
                  <view className="flex-row items-center gap-1.5">
                    <view className="flex-row items-center gap-1 shrink-0">
                      <view style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: '#ef4444' }} />
                      <view style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: '#f59e0b' }} />
                      <view style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: '#22c55e' }} />
                    </view>
                    <text
                      className="font-mono text-[10px] flex-1 min-w-0 text-center"
                      style={{ color: '#8d95ab' }}
                      numberOfLines={1}
                    >
                      {m.machine}
                    </text>
                    <text
                      className="font-mono text-[10px] shrink-0"
                      style={{ color: m.busySlots ? '#4ade80' : '#656c80' }}
                    >
                      {m.busySlots}/{m.totalSlots}
                    </text>
                  </view>

                  {/* Live screen readout */}
                  <view className="gap-1 min-h-[54px] justify-center">
                    {activeSlots.length ? (
                      activeSlots.slice(0, 3).map((s) => (
                        <view key={s.slot} className="flex-row items-center gap-1.5">
                          <text
                            className="font-mono text-[10px] shrink-0"
                            style={{ color: s.needsStop ? '#f87171' : tone.text }}
                          >
                            {s.needsStop ? '!' : '•'}
                          </text>
                          <text
                            className="font-mono text-[10px] flex-1 min-w-0"
                            style={{ color: s.needsStop ? '#fca5a5' : '#cdd3e4' }}
                            numberOfLines={1}
                          >
                            {s.name}: {s.activity}
                          </text>
                        </view>
                      ))
                    ) : (
                      <view className="gap-1">
                        <text className="font-mono text-[10px]" style={{ color: '#6b7285' }} numberOfLines={1}>
                          idle · {m.idleSlots}/{m.totalSlots} slots
                        </text>
                        <text className="font-mono text-[10px]" style={{ color: '#9aa0b4' }} numberOfLines={1}>
                          {m.roleSummary}
                        </text>
                      </view>
                    )}
                  </view>
                </view>
              </view>

              {/* Caption under computer frame */}
              <view className="flex-row items-center gap-1.5 px-1">
                <BotGlyph name={m.machine} size={15} />
                <text className="text-[11px] font-medium shrink-0" style={{ color: '#d6dae6' }}>
                  {m.machine}
                </text>
                <text className="text-[11px] flex-1 min-w-0" style={{ color: '#7b8299' }} numberOfLines={1}>
                  {primarySlot?.busy ? primarySlot.activity : 'Idle · ' + m.roleSummary}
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
  const overview = queueOverview(data, clock)
  const { groups: machines } = groupSlotsByMachine(data, clock)
  const cols = buildLoopColumns(data, repo, clock)
  const allSlots = machines.flatMap((m) => m.slots)
  const isDirect = Boolean(data.direct)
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
    items: KanbanCard[]
    needsYou?: boolean
    merged?: boolean
    empty: string
  }[] = [
    { id: 'planned', title: 'Planned', items: cols.planned, empty: 'No queued issues' },
    { id: 'building', title: 'Building', items: cols.building, empty: 'No active builders' },
    { id: 'proving', title: 'Proving', items: cols.proving, empty: 'Merge queue idle' },
    { id: 'needs', title: 'Needs you', items: cols.needsYou, needsYou: true, empty: 'All clear' },
    { id: 'merged', title: 'Merged', items: cols.merged, merged: true, empty: 'No landed batches yet' },
  ]

  return (
    <view className={wide ? 'flex-row flex-1 min-h-0' : 'flex-1 min-h-0'}>
      {/* Left Rail: only in wide flex-row layout so medium widths never stack a narrow rail box */}
      {wide && (
        <scroll-view className="factoryRail w-[212px] shrink-0 min-h-0">
          <view className="p-3.5 gap-4 shrink-0">
            <view className="gap-1.5">
              <text className="text-[11px] font-medium" style={{ color: '#7a8196' }}>
                Goal
              </text>
              <text className="text-[13px] font-semibold leading-[19px]" style={{ color: '#f1f3f9' }}>
                {goalText}
              </text>
            </view>

            <view className="gap-1.5">
              <text className="text-[11px] font-medium" style={{ color: '#7a8196' }}>
                Policy
              </text>
              {policyRules.map((rule) => (
                <view key={rule} className="flex-row items-center gap-1.5">
                  <text className="text-[11px]" style={{ color: '#4ade80' }}>
                    ✓
                  </text>
                  <text className="text-[11px] flex-1 min-w-0" style={{ color: '#b4bacb' }} numberOfLines={1}>
                    {rule}
                  </text>
                </view>
              ))}
            </view>

            <view className="gap-2">
              <view className="flex-row items-center gap-1.5">
                <text className="text-[11px] font-medium flex-1 min-w-0" style={{ color: '#7a8196' }}>
                  Working here
                </text>
                <text className="font-mono text-[10px]" style={{ color: '#5f667a' }}>
                  {overview.activeSlots}
                </text>
              </view>

              {allSlots.length ? (
                <view className="gap-2">
                  {allSlots.map((s) => (
                    <pressable
                      key={s.slot}
                      onPress={() => (s.issue ? select(s.issue) : switchTab('Fleet'))}
                    >
                      <view className="flex-row items-center gap-2">
                        <BotGlyph name={s.name} size={20} color={s.needsStop ? '#dc2626' : undefined} />
                        <view className="flex-1 min-w-0">
                          <text
                            className="text-[12px] font-medium leading-[15px]"
                            style={{ color: s.busy ? '#f1f3f9' : '#9ca3b8' }}
                            numberOfLines={1}
                          >
                            {s.name}
                          </text>
                          <text
                            className="text-[10px] leading-[14px]"
                            style={{
                              color: s.needsStop ? '#f87171' : s.busy ? '#4ade80' : '#666d82',
                            }}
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
                <text className="text-[11px]" style={{ color: '#6b7285' }}>
                  No fleet slots enrolled yet.
                </text>
              )}
            </view>
          </view>
        </scroll-view>
      )}

      {/* Main Content: 5-Column Kanban Board + Computers Strip */}
      <scroll-view className="flex-1 min-h-0 min-w-0">
        <view className="p-3.5 gap-3.5 shrink-0">
          {/* 5-Column Kanban */}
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
                  className={
                    (boardWide ? 'flex-1 min-w-0 ' : '') +
                    (col.needsYou ? 'factoryNeedsCol ' : 'factoryCol ') +
                    'p-2.5 gap-2'
                  }
                >
                  <view className="flex-row items-center gap-1.5 px-0.5">
                    <text
                      className="text-[12px] font-semibold flex-1 min-w-0"
                      style={{ color: col.needsYou ? '#f59e0b' : col.merged ? '#4ade80' : '#d6dae6' }}
                      numberOfLines={1}
                    >
                      {col.title}
                    </text>
                    <text
                      className="font-mono text-[11px] shrink-0"
                      style={{ color: col.needsYou && count ? '#f59e0b' : '#6b7285' }}
                    >
                      {String(count)}
                    </text>
                  </view>

                  {col.items.length ? (
                    <view className="gap-2">
                      {col.items.slice(0, 6).map((card) => (
                        <KanbanCardTile
                          key={card.key}
                          card={card}
                          needsYou={col.needsYou}
                          repo={repo}
                          select={select}
                          switchTab={switchTab}
                        />
                      ))}
                      {col.items.length > 6 && (
                        <text className="text-[11px] px-1" style={{ color: '#6b7285' }}>
                          +{col.items.length - 6} more
                        </text>
                      )}
                    </view>
                  ) : (
                    <view className="py-4 items-center justify-center">
                      <text
                        className="text-[11px]"
                        style={{ color: col.needsYou ? '#8a6636' : '#555c70' }}
                      >
                        {col.empty}
                      </text>
                    </view>
                  )}
                </view>
              )
            })}
          </view>

          {/* Bottom Computers Strip */}
          <ComputersStrip machines={machines} wide={wide} />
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
  select,
  switchTab,
}: {
  data: LiveDashboard
  repo: string
  clock: number
  wide: boolean
  select: (item: Ticket) => void
  switchTab: (tab: string) => void
}) {
  const overview = queueOverview(data, clock)
  const alerts = fleetAlerts(data, repo, clock)
  const { groups: machines, hiddenRevoked } = groupSlotsByMachine(data, clock)
  const cols = buildLoopColumns(data, repo, clock)
  const health = factoryHealth(data, repo, clock)
  const direct = data.direct
  const shaShort = data.main.sha ? ' ' + data.main.sha.slice(0, 7) : ''
  const maxGateSlots = Math.max(
    1,
    ...gateOrder.map((g) => direct?.metrics.gates[g]?.slots ?? 0),
  )

  return (
    <scroll-view className="flex-1 min-h-0 min-w-0">
      <view className="p-4 gap-4 shrink-0">
        {/* Top Hero: Big Metrics + Coordinator Node + 4-Gate Bar Chart */}
        <view className={wide ? 'flex-row items-center gap-4' : 'gap-3'}>
          {/* Big Metrics */}
          <view className="flex-row items-center gap-5 shrink-0">
            <view className="gap-0.5">
              <text className="text-[28px] font-bold leading-8" style={{ color: '#f97316' }}>
                {overview.landed}
              </text>
              <text className="text-[11px]" style={{ color: '#7a8196' }}>
                Landed to {data.branch}
              </text>
            </view>
            <view className="gap-0.5">
              <text className="text-[28px] font-bold leading-8" style={{ color: '#f1f3f9' }}>
                {overview.batches}
              </text>
              <text className="text-[11px]" style={{ color: '#7a8196' }}>
                Active batches
              </text>
            </view>
            <view className="gap-0.5">
              <text className="text-[28px] font-bold leading-8" style={{ color: '#f1f3f9' }}>
                {overview.activeSlots}
              </text>
              <text className="text-[11px]" style={{ color: '#7a8196' }}>
                Fleet slots
              </text>
            </view>
          </view>

          {/* Center Coordinator Card */}
          <view className="flex-1 min-w-0 items-center">
            <pressable onPress={() => switchTab('Next')}>
              <view
                className={
                  (health.tone === 'ok' ? 'factoryCardGreen' : 'factoryCard') +
                  ' px-4 py-3 flex-row items-center gap-3'
                }
              >
                <BotGlyph name="coordinator" size={34} />
                <view className="gap-0.5">
                  <text className="text-[14px] font-semibold" style={{ color: '#f1f3f9' }}>
                    Bakery Coordinator
                  </text>
                  <text className="text-[11px]" style={{ color: '#8d95ab' }}>
                    {data.authority === 'local-coordinator-only' ? 'Single writer' : 'Read-only preview'} ·{' '}
                    {data.branch}
                    {shaShort}
                  </text>
                  <text
                    className="text-[11px] font-medium pt-0.5"
                    style={{
                      color:
                        health.tone === 'ok'
                          ? '#4ade80'
                          : health.tone === 'active'
                            ? '#60a5fa'
                            : '#f59e0b',
                    }}
                  >
                    {health.label}
                  </text>
                </view>
              </view>
            </pressable>
          </view>

          {/* Right 4-Gate Capacity / Queue Bars (only when direct merge queue is configured) */}
          {direct && (
            <view className="flex-row items-end gap-2.5 shrink-0 px-2">
              {gateOrder.map((gate) => {
                const stat = direct.metrics.gates[gate]
                const slots = stat?.slots ?? 0
                const waiting = stat?.waiting ?? 0
                const active = stat?.active ?? 0
                const barH = Math.max(10, Math.round((slots / maxGateSlots) * 44))
                const barColor =
                  slots === 0
                    ? '#ef4444'
                    : waiting > 0
                      ? '#f97316'
                      : active > 0
                        ? '#22c55e'
                        : '#475569'
                return (
                  <view key={gate} className="items-center gap-1 w-[46px]">
                    <text
                      className="font-mono text-[10px]"
                      style={{ color: waiting > 0 ? '#fb923c' : '#8d95ab' }}
                    >
                      {waiting > 0 ? waiting + 'w' : slots + 's'}
                    </text>
                    <view
                      style={{
                        width: 34,
                        height: barH,
                        borderRadius: 5,
                        backgroundColor: barColor,
                      }}
                    />
                    <text className="text-[10px]" style={{ color: '#7a8196' }}>
                      {humanGateLabel(gate).slice(0, 5)}
                    </text>
                  </view>
                )
              })}
            </view>
          )}
        </view>

        {/* Connector rail */}
        {wide && machines.length > 0 && (
          <view className="items-center">
            <view className="factoryConnectorV" />
            <view className="factoryConnectorH w-full" />
          </view>
        )}

        {/* Tier 1: Connected Machines (Computing Nodes) */}
        <view className={wide ? 'flex-row gap-3' : 'gap-3'}>
          {machines.map((m) => (
            <pressable
              key={m.machine}
              className={wide ? 'flex-1 min-w-0' : ''}
              onPress={() => switchTab('Next')}
            >
              <view className="factoryCardHover p-3.5 gap-2.5">
                <view className="flex-row items-center gap-2.5">
                  <BotGlyph name={m.machine} size={26} />
                  <view className="flex-1 min-w-0">
                    <text className="text-[13px] font-semibold" style={{ color: '#f1f3f9' }} numberOfLines={1}>
                      {m.machine}
                    </text>
                    <text className="text-[11px]" style={{ color: '#7a8196' }} numberOfLines={1}>
                      {m.roleSummary}
                    </text>
                  </view>
                </view>

                <view className="flex-row items-center gap-2">
                  <view className="flex-row items-center gap-1">
                    {m.slots.slice(0, 6).map((s) => (
                      <BotGlyph
                        key={s.slot}
                        name={s.name}
                        size={14}
                        color={s.needsStop ? '#dc2626' : s.busy ? undefined : '#33384a'}
                      />
                    ))}
                  </view>
                  <text className="text-[11px] flex-1 min-w-0" style={{ color: '#8d95ab' }}>
                    {m.totalSlots} slots
                  </text>
                  <text
                    className="font-mono text-[11px] shrink-0"
                    style={{ color: m.busySlots ? '#4ade80' : '#6b7285' }}
                  >
                    • {m.busySlots}
                  </text>
                </view>

                <text className="text-[11px]" style={{ color: '#9aa0b4' }} numberOfLines={1}>
                  {m.slots.find((s) => s.busy)?.activity ?? 'Idle · ready for next assignment'}
                </text>
              </view>
            </pressable>
          ))}
        </view>

        {/* Tier 2: Pipeline Loops (Drill-in Cards) */}
        <view className={wide ? 'flex-row gap-3' : 'gap-3'}>
          {/* Build loop */}
          <pressable className={wide ? 'flex-1 min-w-0' : ''} onPress={() => switchTab('Next')}>
            <view className="factoryCardGreen p-3.5 gap-2.5">
              <view className="flex-row items-center justify-between">
                <view className="gap-0.5">
                  <text className="text-[13px] font-semibold" style={{ color: '#f1f3f9' }}>
                    Build loop
                  </text>
                  <text className="text-[11px]" style={{ color: '#7a8196' }}>
                    Factory · {overview.activeSlots} slots
                  </text>
                </view>
                <text className="text-xs" style={{ color: '#4ade80' }}>
                  ↗
                </text>
              </view>
              <view className="flex-row flex-wrap gap-1">
                {machines.flatMap((m) =>
                  m.slots.map((s) => (
                    <BotGlyph
                      key={s.slot}
                      name={s.name}
                      size={15}
                      color={s.needsStop ? '#dc2626' : undefined}
                    />
                  )),
                )}
              </view>
              <view className="flex-row items-center gap-3">
                <text className="text-[11px] font-medium" style={{ color: '#4ade80' }}>
                  • {overview.running.length} working
                </text>
                {cols.needsYou.length > 0 && (
                  <text className="text-[11px] font-medium" style={{ color: '#f59e0b' }}>
                    • {cols.needsYou.length} need you
                  </text>
                )}
              </view>
              <text className="text-[11px] font-medium" style={{ color: '#d6dae6' }} numberOfLines={1}>
                {overview.landed} landed · {cols.proving.length} proving · {cols.planned.length} planned
              </text>
            </view>
          </pressable>

          {/* Merge Queue */}
          <pressable className={wide ? 'flex-1 min-w-0' : ''} onPress={() => switchTab('Next')}>
            <view className="factoryCardHover p-3.5 gap-2.5">
              <view className="flex-row items-center justify-between">
                <view className="gap-0.5">
                  <text className="text-[13px] font-semibold" style={{ color: '#f1f3f9' }}>
                    Merge queue → {data.branch}
                  </text>
                  <text className="text-[11px]" style={{ color: '#7a8196' }}>
                    Speculative pipeline · {direct?.batches.length ?? 0} active
                  </text>
                </view>
                <text className="text-xs" style={{ color: '#8d95ab' }}>
                  ↗
                </text>
              </view>
              <text className="text-[11px]" style={{ color: '#fb923c' }} numberOfLines={2}>
                Bottleneck: {direct ? humanBottleneck(direct) : 'Idle'}
              </text>
              <text className="text-[11px]" style={{ color: '#9aa0b4' }} numberOfLines={1}>
                {data.branch} CI: {data.main.state} · avg {direct?.metrics.avgBatchSize ?? 0}/batch
              </text>
            </view>
          </pressable>

          {/* Pull Requests & Issues */}
          <pressable className={wide ? 'flex-1 min-w-0' : ''} onPress={() => switchTab('Pull requests')}>
            <view className="factoryCardHover p-3.5 gap-2.5">
              <view className="flex-row items-center justify-between">
                <view className="gap-0.5">
                  <text className="text-[13px] font-semibold" style={{ color: '#f1f3f9' }}>
                    Pull requests & Triage
                  </text>
                  <text className="text-[11px]" style={{ color: '#7a8196' }}>
                    GitHub SSoT · {data.pulls.length} PRs · {data.ready.length + data.held.length} issues
                  </text>
                </view>
                <text className="text-xs" style={{ color: '#8d95ab' }}>
                  ↗
                </text>
              </view>
              <text className="text-[11px]" style={{ color: '#4ade80' }}>
                • {data.ready.length} ready to dispatch
              </text>
              <text className="text-[11px]" style={{ color: '#9aa0b4' }} numberOfLines={1}>
                {data.approvals.length
                  ? data.approvals.length + ' PRs awaiting independent review'
                  : 'All open PRs tracked'}
              </text>
            </view>
          </pressable>
        </view>

        {/* Active alerts strip if any */}
        {alerts.length > 0 && (
          <view className="factoryNeedsCol p-3 gap-2">
            <text className="text-xs font-semibold" style={{ color: '#f59e0b' }}>
              Needs your attention ({alerts.length})
            </text>
            {alerts.map((a) => (
              <pressable
                key={a.id}
                onPress={() => {
                  if (a.issue) select(a.issue)
                  else if (a.url) openLink(a.url)
                  else if (a.tab && a.tab !== 'Fleet') switchTab(a.tab)
                }}
              >
                <view className="factoryNeedsTask px-3 py-2 flex-row items-center gap-2">
                  <text className="text-xs font-medium flex-1 min-w-0" style={{ color: '#fde68a' }} numberOfLines={2}>
                    {a.title} — {a.detail}
                  </text>
                  {a.actionLabel && a.tab !== 'Fleet' && (
                    <text className="text-[11px] font-semibold shrink-0" style={{ color: '#fbbf24' }}>
                      {a.actionLabel}
                    </text>
                  )}
                </view>
              </pressable>
            ))}
          </view>
        )}

        {hiddenRevoked > 0 && (
          <text className="text-[11px]" style={{ color: '#5f667a' }}>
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
      <text className="font-mono text-[11px] flex-1 min-w-0" style={{ color: '#6b7285' }} numberOfLines={1}>
        {data.repo} · {data.branch}
        {shaShort} ({data.main.state})
        {syncing ? ' · syncing…' : syncAge ? ' · synced ' + syncAge : ''}
      </text>
      <text className="text-[11px] font-medium shrink-0" style={{ color: '#4ade80' }}>
        • {overview.running.length} working
      </text>
      <text
        className="text-[11px] font-medium shrink-0"
        style={{
          color:
            health.tone === 'ok' ? '#4ade80' : health.tone === 'active' ? '#60a5fa' : '#f59e0b',
        }}
      >
        {health.shortLabel}
      </text>
    </view>
  )
}
