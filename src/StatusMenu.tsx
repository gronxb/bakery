import React, { createContext, useContext, useEffect, useRef, useState } from 'react'
import { useWindowDimensions, type ViewRef } from '@bake-native/react'
import { choices, statusRepo, type Choice } from './issueStatus.ts'
import type { Ticket } from './issues.ts'
import { Icon } from './Icon'

type Menu = { item: Ticket; x: number; y: number; height: number }
const Open = createContext<((menu: Menu) => void) | null>(null)

export function statusName(item: Ticket) {
  return item.group === 'Closed' ? item.stage : item.githubStatus || item.stage
}

export function StatusButton({ item }: { item: Ticket }) {
  const open = useContext(Open)
  const anchor = useRef<ViewRef>(null)
  const editable = open && item.parent?.url && item.repo?.toLowerCase() === statusRepo &&
    item.group !== 'Closed' && !item.children && item.githubStatus && !item.sync
  if (!editable) return <text className="text-xs text-muted">{statusName(item)}</text>
  return (
    <pressable accessibilityLabel={'Change status of #' + item.number} onPress={() =>
      anchor.current?.measureInWindow((x, y, w, height) => open({ item, x: x + w, y, height }))}>
      <view ref={anchor} className="h-8 flex-row items-center gap-1 px-1 rounded-md repoRow">
        <text className="text-xs text-heading">{statusName(item)}</text>
        <Icon name="down" />
      </view>
    </pressable>
  )
}

export function StatusLayer({ children, enabled, save }: {
  children: React.ReactNode
  enabled: boolean
  save: (item: Ticket, status: Choice) => Promise<void>
}) {
  const [menu, open] = useState<Menu>()
  const [busy, setBusy] = useState(false)
  const {width, height} = useWindowDimensions()
  useEffect(() => open(undefined), [width, height])
  const size = 242
  return (
    <Open.Provider value={enabled && !busy ? open : null}>
      {children}
      {busy && <view className="absolute right-4 bottom-4"><spinner size={16} color="#777985" accessibilityLabel="Updating GitHub" /></view>}
      {menu && (
        <view className="absolute inset-0">
          <pressable className="absolute inset-0" accessibilityLabel="Close status menu" onPress={() => open(undefined)} />
          <view className="surface bg-white w-[202px] p-1.5" style={{
            position: 'absolute', left: Math.max(6, Math.min(width - 208, menu.x - 202)),
            top: Math.max(6, menu.y + menu.height + size < height ? menu.y + menu.height : menu.y - size),
          }}>
            <text className="text-xs text-muted px-2 py-1.5">GitHub status · #{menu.item.number}</text>
            {choices.map(choice => (
              <pressable key={choice} onPress={async () => {
                open(undefined)
                if (choice === menu.item.githubStatus) return
                setBusy(true)
                try { await save(menu.item, choice) } finally { setBusy(false) }
              }}>
                <view className={'flex-row items-center gap-2 action ' + (choice === 'Done' ? 'sectionDivider' : '')}>
                  <Icon name={choice === 'In progress' ? 'In Progress' : choice === 'In review' ? 'Review' : choice} />
                  <text className="flex-1">{choice === 'Done' ? 'Done · Close issue' : choice}</text>
                  {choice === menu.item.githubStatus && <Icon name="check" />}
                </view>
              </pressable>
            ))}
          </view>
        </view>
      )}
    </Open.Provider>
  )
}
