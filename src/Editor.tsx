import React, { useState } from 'react'
import { View as V, Text as T } from '@bake-native/react'
import { Action } from './Workspace'

export function Editor({ item, save }) {
  const [editing, toggle] = useState(false)
  const [title, change] = useState(item.title)
  const [priority, set] = useState(item.priority)
  const [base, start] = useState(item)
  if (editing)
    return (
      <V className="editor">
        <V className="line field">
          <input className="input grow" value={title} onChange={(e) => change(e.target.value)} />
        </V>
        {(!title.trim() || title.trim().length > 256) && <T className="pending">Enter 1–256 characters</T>}
        <V className="line">
          {[null, 'P0', 'P1', 'P2', 'P3', 'P4'].map((p) => (
            <Action key={p || 'none'} active={priority === p} on={() => set(p)}>
              {p || 'None'}
            </Action>
          ))}
        </V>
        <V className="line">
          <T className="grow muted">GitHub publishing paused</T>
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
        </V>
      </V>
    )
  return (
    <V className="editor">
      <T className="title">{item.title}</T>
      <V className="line metadata">
        <T className="grow muted">
          {item.owners.join(', ') || 'Unassigned'}　·　{item.priority || 'No priority'}
        </T>
        {!!item.items && item.sync !== 'conflict' && (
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
      </V>
      {!!item.sync && (
        <V className="card">
          <T>{item.sync === 'conflict' ? 'Conflict · GitHub changed' : 'Pending · Saved on this device'}</T>
          <T className="muted">
            GitHub · {item.remoteTitle} · {item.remotePriority || 'No priority'}
          </T>
          {!!item.items && <Action on={() => save(item, null)}>Discard local changes</Action>}
        </V>
      )}
    </V>
  )
}
