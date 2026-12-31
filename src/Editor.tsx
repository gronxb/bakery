import React, { useState } from 'react'
import { Action } from './Workspace'

export function Editor({ item, save, readOnly = false }: { item: any; save: any; readOnly?: boolean }) {
  const [editing, toggle] = useState(false)
  const [title, change] = useState(item.title)
  const [priority, set] = useState(item.priority)
  const [base, start] = useState(item)
  if (editing)
    return (
      <view className="gap-2">
        <view className="flex-row items-center gap-2 field">
          <input className="input flex-1 min-h-0 min-w-0" value={title} onChange={(e) => change(e.target.value)} />
        </view>
        {(!title.trim() || title.trim().length > 256) && <text className="text-[11px] text-pending">Enter 1–256 characters</text>}
        <view className="flex-row items-center gap-2">
          {[null, 'P0', 'P1', 'P2', 'P3', 'P4'].map((p) => (
            <Action key={p || 'none'} active={priority === p} on={() => set(p)}>
              {p || 'None'}
            </Action>
          ))}
        </view>
        <view className="flex-row items-center gap-2">
          <text className="flex-1 min-h-0 min-w-0 text-xs text-muted">GitHub publishing paused</text>
          <Action on={() => toggle(false)}>Cancel</Action>
          <Action
            active
            on={() => {
              const patch: { title?: string; priority?: string | null } = {}
              if (title.trim() !== base.title) patch.title = title.trim()
              if (priority !== base.priority) patch.priority = priority
              if (!title.trim() || title.trim().length > 256) return
              if (Object.keys(patch).length) save(base, patch)
              toggle(false)
            }}
          >
            Save locally
          </Action>
        </view>
      </view>
    )
  return (
    <view className="gap-2">
      <text className="text-[16px] font-semibold">{item.title}</text>
      <view className="flex-row items-center gap-2 min-h-[30px]">
        <text className="flex-1 min-h-0 min-w-0 text-xs text-muted">
          {item.owners.join(', ') || 'Unassigned'}　·　{item.priority || 'No priority'}
        </text>
        {!readOnly && !!item.items && item.sync !== 'conflict' && (
          <Action
            on={() => {
              start(item)
              change(item.title)
              set(item.priority)
              toggle(true)
            }}
          >
            Edit
          </Action>
        )}
      </view>
      {!!item.sync && (
        <view className="gap-[5px] rounded-md bg-card p-2">
          <text>
            {item.sync === 'conflict'
              ? 'Conflict · GitHub changed'
              : readOnly
                ? 'Pending · Local draft on host'
                : 'Pending · Saved on this device'}
          </text>
          <text className="text-xs text-muted">
            GitHub · {item.remoteTitle} · {item.remotePriority || 'No priority'}
          </text>
          {!readOnly && !!item.items && <Action on={() => save(item, null)}>Discard local changes</Action>}
        </view>
      )}
    </view>
  )
}
