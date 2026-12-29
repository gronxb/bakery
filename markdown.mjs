import { marked } from 'marked'

function inline(tokens, style = '') {
  return tokens.flatMap((t) => {
    if (t.type === 'html') return /^<br\s*\/?>$/i.test(t.raw) ? [{ text: '\n' }] : []
    if (t.type === 'checkbox') return []
    if (t.type === 'br') return [{ text: '\n' }]
    if (t.type === 'link' || t.type === 'image') {
      const text = t.text || t.href
      if (/^https?:\/\//i.test(t.href) && URL.canParse(t.href))
        return [{ text, style: 'link', href: new URL(t.href).href }]
      return [{ text }]
    }
    if (t.tokens) return inline(t.tokens, t.type === 'text' ? style : t.type)
    return [{ text: t.text ?? t.raw, style: t.type === 'codespan' ? 'code' : style }]
  })
}

function blocks(tokens, depth = 0) {
  return tokens.flatMap((t) => {
    switch (t.type) {
      case 'checkbox':
      case 'space':
      case 'def':
        return []
      case 'hr':
        return [{ kind: 'rule' }]
      case 'code':
        return [{ kind: 'code', text: t.text, lang: t.lang }]
      case 'blockquote':
        return blocks(t.tokens, depth).map((b) => ({ ...b, quote: true }))
      case 'html': {
        const text = t.text
          .replace(/<!--[\s\S]*?-->/g, '')
          .replace(/<[^>]+>/g, '')
          .trim()
        return text ? [{ kind: 'paragraph', runs: [{ text }] }] : []
      }
      case 'list':
        return t.items.flatMap((item, index) => {
          const children = blocks(item.tokens, depth + 1)
          const bullet = item.task ? (item.checked ? '☑' : '☐') : t.ordered ? t.start + index + '.' : '•'
          if (children.length) children[0].bullet = bullet
          return children
        })
      case 'table':
        return [t.header, ...t.rows].map((cells, index) => ({
          kind: 'table',
          header: index === 0,
          cells: cells.map((cell) => inline(cell.tokens)),
        }))
      default:
        return [{ kind: t.type, depth, runs: inline(t.tokens ?? [t]) }]
    }
  })
}

export function markdown(source) {
  try {
    return blocks(marked.lexer(source, { gfm: true }))
  } catch {
    return [{ kind: 'paragraph', runs: [{ text: source }] }]
  }
}

export function forViewer(result) {
  if (!result?.data?.comments) return result
  const issue = result.data
  return {
    ...result,
    data: {
      ...issue,
      source: issue.body || '',
      body: markdown(issue.body || ''),
      comments: issue.comments.map((c) => ({ ...c, source: c.body || '', body: markdown(c.body || '') })),
    },
  }
}
