// Only the two ends of a drag need character measurements. Interior blocks are selected whole.
export function textLines(text, width, measure) {
  const lines = []
  let start = 0
  for (const paragraph of text.split('\n')) {
    const end = start + paragraph.length
    do {
      let stop = start
      let step = 16
      while (step || (stop === start && start < end)) {
        const next = Math.min(stop + step, end)
        if (measure(text.slice(start, next)) <= width) {
          stop = next
          if (stop === end) break
          step *= 2
        } else {
          if (step === 1 && stop === start) {
            stop++
            break
          }
          step = Math.floor(step / 2)
        }
      }
      if (stop < end) {
        const space = text.lastIndexOf(' ', stop)
        if (space > start) stop = space + 1
        else if (/[\uDC00-\uDFFF]/.test(text[stop])) stop += stop === start + 1 ? 1 : -1
      }
      lines.push([start, stop])
      start = stop
    } while (start < end)
    start++
  }
  return lines
}

export function offsetAt(text, x, measure) {
  let previous = 0,
    offset = 0
  for (const character of text) {
    const next = offset + character.length
    const width = measure(text.slice(0, next))
    if (x < (previous + width) / 2) break
    previous = width
    offset = next
  }
  return offset
}
