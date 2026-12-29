import React, { memo, useState, useRef, useEffect } from 'react'
import { type ViewRef } from '@bake-native/react'
import { measureText } from '@bake-native/core'
import { openLink, copyText, ios } from './mobile'
import { Action } from './Workspace'
import { textLines, offsetAt } from './selection.ts'

type Run = { text: string; style?: string; href?: string }
type MarkdownBlock = { kind: string; quote?: boolean; depth?: number; bullet?: string; runs?: Run[]; cells?: Run[][]; text?: string; lang?: string; header?: boolean }
type Entry = { ref: React.RefObject<ViewRef>; text: string; kind: string }

function Selectable({ selection, text, kind, children }) {
  const ref = useRef(null)
  useEffect(() => {
    if (ios) return
    const entry = { ref, text, kind }
    selection.current.add(entry)
    return () => selection.current.delete(entry)
  }, [selection, text, kind])
  return (
    <view ref={ref} className="relative cursor-text">
      {children}
      {ios && <input multiline readOnly value={text} className={'touchSelection ' + kind} />}
    </view>
  )
}

function useSelection(blocks) {
  const entries = useRef(new Set<Entry>())
  const root = useRef(null)
  const drag = useRef(null)
  const [marks, highlight] = useState([])

  useEffect(clear, [blocks])

  function start(e) {
    highlight([])
    const parts = []
    root.current.measureInWindow((x, y) => {
      for (const entry of entries.current) {
        entry.ref.current?.measureInWindow((left, top, width, height) => {
          if (height && entry.text) parts.push({ ...entry, left, top, width, height })
        })
      }
      parts.sort((a, b) => a.top - b.top || a.left - b.left)
      drag.current = { x, y, parts, source: '', anchor: position(parts, e) }
    })
  }

  function position(parts, e) {
    let index = -1,
      distance = Infinity
    parts.forEach(({ left, top, width, height }, i) => {
      const dx = Math.max(0, left - e.clientX, e.clientX - left - width)
      const dy = Math.max(0, top - e.clientY, e.clientY - top - height)
      if (dx + dy < distance) {
        distance = dx + dy
        index = i
      }
    })
    if (index < 0) return null
    const part = parts[index]
    const { text, kind, width, height, left, top } = part
    const font =
      kind === 'md-code' ? '12px Geist Mono' : kind === 'mdHeading' ? '600 14px Geist' : '14px Geist'
    const measure = (value) => measureText(value, font)
    part.measure = measure
    part.lines ??= textLines(text, width, measure)
    const line = Math.max(
      0,
      Math.min(part.lines.length - 1, Math.floor(((e.clientY - top) * part.lines.length) / height)),
    )
    const [from, to] = part.lines[line]
    return { index, offset: from + offsetAt(text.slice(from, to), e.clientX - left, measure) }
  }

  function move(e) {
    const current = drag.current
    if (!current?.anchor || !e.buttons) return
    const { x, y, parts, anchor } = current
    const end = position(parts, e)
    const reverse = end.index < anchor.index || (end.index === anchor.index && end.offset < anchor.offset)
    const [a, b] = reverse ? [end, anchor] : [anchor, end]
    const boxes = [],
      selected = []
    for (let i = a.index; i <= b.index; i++) {
      const { text, lines, left, top, width, height, measure } = parts[i]
      const from = i === a.index ? a.offset : 0
      const to = i === b.index ? b.offset : text.length
      selected.push(text.slice(from, to))
      if (i !== a.index && i !== b.index) {
        boxes.push({ left: left - x, top: top - y, width, height })
        continue
      }
      const h = height / lines.length
      lines.forEach(([start, stop], j) => {
        if (stop <= from || start >= to) return
        const dx = measure(text.slice(start, Math.max(start, from)))
        boxes.push({
          left: left - x + dx,
          top: top - y + j * h,
          height: h,
          width: measure(text.slice(start, Math.min(stop, to))) - dx,
        })
      })
    }
    current.source = selected.join('\n')
    highlight(boxes)
  }

  function clear() {
    drag.current = null
    highlight((old) => (old.length ? [] : old))
  }
  function key(e) {
    if (e.key === 'Escape') clear()
    if ((e.metaKey || e.ctrlKey) && e.key?.toLowerCase() === 'c' && drag.current?.source) {
      e.preventDefault()
      copyText(drag.current.source)
    }
  }
  const events = ios
    ? {}
    : { ref: root, tabIndex: 0, onPointerDown: start, onPointerMove: move, onBlur: clear, onKeyDown: key }
  return { entries, events, marks }
}

function Runs({ runs, heading, selection }) {
  return (
    <Selectable
      selection={selection}
      kind={heading ? 'mdHeading' : 'prose'}
      text={runs.map((r) => r.text).join('')}
    >
      <text className={heading ? 'mdHeading' : 'prose'}>
        {runs.map((r, i) =>
          r.style ? (
            <text key={i} className={'md-' + r.style}>
              {r.text}
            </text>
          ) : (
            r.text
          ),
        )}
      </text>
    </Selectable>
  )
}
const Block = memo(function Block({ block: b, selection }: {block: MarkdownBlock; selection: React.RefObject<Set<Entry>>}) {
  if (b.kind === 'rule') return <view className="rule" />
  const links = (b.runs || b.cells?.flat() || []).filter((r) => r.href)
  return (
    <view className={'flex-row items-start ' + (b.quote ? 'quote ' : '') + (b.depth > 1 ? 'pl-5' : b.quote ? 'pl-2.5' : '')}>
      {!!b.bullet && <text className="w-6 text-[#656875]">{b.bullet}</text>}
      <view className="flex-1 min-h-0 min-w-0">
        {b.kind === 'code' ? (
          <view className="codeBox">
            {!!b.lang && <text className="text-xs text-muted">{b.lang}</text>}
            <Selectable selection={selection} kind="md-code" text={b.text}>
              <text className="md-code">{b.text}</text>
            </Selectable>
          </view>
        ) : b.cells ? (
          <view className={'flex-row items-start ' + (b.header ? 'tableHead' : '')}>
            {b.cells.map((runs, i) => (
              <view key={i} className="flex-1 min-h-0 min-w-0 cell">
                <Runs selection={selection} runs={runs} heading={b.header} />
              </view>
            ))}
          </view>
        ) : (
          <Runs selection={selection} runs={b.runs} heading={b.kind === 'heading'} />
        )}
        {links.map((l, i) => (
          <pressable key={i} onPress={() => openLink(l.href)}>
            <text className="md-link" numberOfLines={1}>
              ↗ {l.href}
            </text>
          </pressable>
        ))}
      </view>
    </view>
  )
})
export const Markdown = memo(function Markdown({ blocks }: {blocks: MarkdownBlock[]}) {
  const { entries, events, marks } = useSelection(blocks)
  const [count, more] = useState(60)
  return (
    <view className="relative gap-[7px]" {...events}>
      {blocks.slice(0, count).map((b, i) => (
        <Block key={i} block={b} selection={entries} />
      ))}
      {marks.map((style, i) => (
        <view key={'mark' + i} className="highlight" style={style} />
      ))}
      {blocks.length > count && <Action on={() => more(count + 60)}>Show more</Action>}
    </view>
  )
})
