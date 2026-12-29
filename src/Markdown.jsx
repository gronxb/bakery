import React, { memo, useState, useEffect } from 'react'
import { View as V, Text as T, Pressable } from '@bake-native/react'
import { openLink, copyText } from './mobile'
import { Action } from './Workspace'

export function Copy({ source }) {
  const [result, set] = useState('')
  useEffect(() => {
    if (!result) return
    const timer = setTimeout(() => set(''), 1500)
    return () => clearTimeout(timer)
  }, [result])
  if (!source) return null
  return (
    <Action
      label="Copy Markdown"
      icon={result || 'copy'}
      on={async () => {
        try {
          await copyText(source)
          set('check')
        } catch {
          set('close')
        }
      }}
    />
  )
}

function Runs({ runs, heading }) {
  return (
    <T className={heading ? 'mdHeading' : 'prose'}>
      {runs.map((r, i) =>
        r.style ? (
          <T key={i} className={'md-' + r.style}>
            {r.text}
          </T>
        ) : (
          r.text
        ),
      )}
    </T>
  )
}
function Block({ block: b }) {
  if (b.kind === 'rule') return <V className="rule" />
  const links = (b.runs || b.cells?.flat() || []).filter((r) => r.href)
  return (
    <V className={'mdBlock ' + (b.quote ? 'quote' : '') + (b.depth > 1 ? ' nested' : '')}>
      {!!b.bullet && <T className="bullet">{b.bullet}</T>}
      <V className="grow">
        {b.kind === 'code' ? (
          <V className="codeBox">
            {!!b.lang && <T className="muted">{b.lang}</T>}
            <T className="md-code">{b.text}</T>
          </V>
        ) : b.cells ? (
          <V className={'mdBlock ' + (b.header ? 'tableHead' : '')}>
            {b.cells.map((runs, i) => (
              <V key={i} className="grow cell">
                <Runs runs={runs} heading={b.header} />
              </V>
            ))}
          </V>
        ) : (
          <Runs runs={b.runs} heading={b.kind === 'heading'} />
        )}
        {links.map((l, i) => (
          <Pressable key={i} onPress={() => openLink(l.href)}>
            <T className="md-link" numberOfLines={1}>
              ↗ {l.href}
            </T>
          </Pressable>
        ))}
      </V>
    </V>
  )
}
export const Markdown = memo(function Markdown({ blocks }) {
  const [count, more] = useState(60)
  return (
    <V className="markdown">
      {blocks.slice(0, count).map((b, i) => (
        <Block key={i} block={b} />
      ))}
      {blocks.length > count && <Action on={() => more(count + 60)}>Show more</Action>}
    </V>
  )
})
