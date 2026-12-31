// Pure TypeScript ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1–12).
// Zero external dependencies; renders both SVG paths for BakeNative UI and UTF-8 half-blocks for CLI terminals.

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a] + LOG[b]]
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], EXP[i])
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen)
  const rem = new Uint8Array(ecLen)
  for (const byte of data) {
    const factor = byte ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor)
    }
  }
  return rem
}

type VersionSpec = {
  version: number
  size: number
  totalDataCodewords: number
  ecPerBlock: number
  blocks: [count: number, dataCodewords: number][]
  align: number[]
}

// ISO/IEC 18004 Table 9 for Error Correction Level M (15% recovery), Versions 1–12.
const VERSIONS_M: VersionSpec[] = [
  { version: 1, size: 21, totalDataCodewords: 16, ecPerBlock: 10, blocks: [[1, 16]], align: [] },
  { version: 2, size: 25, totalDataCodewords: 28, ecPerBlock: 16, blocks: [[1, 28]], align: [6, 18] },
  { version: 3, size: 29, totalDataCodewords: 44, ecPerBlock: 26, blocks: [[1, 44]], align: [6, 22] },
  { version: 4, size: 33, totalDataCodewords: 64, ecPerBlock: 18, blocks: [[2, 32]], align: [6, 26] },
  { version: 5, size: 37, totalDataCodewords: 86, ecPerBlock: 24, blocks: [[2, 43]], align: [6, 30] },
  { version: 6, size: 41, totalDataCodewords: 108, ecPerBlock: 16, blocks: [[4, 27]], align: [6, 34] },
  { version: 7, size: 45, totalDataCodewords: 124, ecPerBlock: 18, blocks: [[4, 31]], align: [6, 22, 38] },
  {
    version: 8,
    size: 49,
    totalDataCodewords: 154,
    ecPerBlock: 22,
    blocks: [
      [2, 38],
      [2, 39],
    ],
    align: [6, 24, 42],
  },
  {
    version: 9,
    size: 53,
    totalDataCodewords: 182,
    ecPerBlock: 22,
    blocks: [
      [3, 36],
      [2, 37],
    ],
    align: [6, 26, 46],
  },
  {
    version: 10,
    size: 57,
    totalDataCodewords: 216,
    ecPerBlock: 26,
    blocks: [
      [4, 43],
      [1, 44],
    ],
    align: [6, 28, 50],
  },
  {
    version: 11,
    size: 61,
    totalDataCodewords: 254,
    ecPerBlock: 30,
    blocks: [
      [1, 50],
      [4, 51],
    ],
    align: [6, 30, 54],
  },
  {
    version: 12,
    size: 65,
    totalDataCodewords: 290,
    ecPerBlock: 22,
    blocks: [
      [6, 36],
      [2, 37],
    ],
    align: [6, 32, 58],
  },
]

function selectVersion(byteLength: number): VersionSpec {
  for (const spec of VERSIONS_M) {
    const countBits = spec.version <= 9 ? 8 : 16
    const totalBits = 4 + countBits + byteLength * 8
    if (totalBits <= spec.totalDataCodewords * 8) return spec
  }
  throw Error('QR payload exceeds maximum supported length.')
}

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = []
  const pushBits = (val: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }
  // Byte mode indicator (0100) + character count
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)
  const capBits = spec.totalDataCodewords * 8
  pushBits(0, Math.min(4, capBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const data = new Uint8Array(spec.totalDataCodewords)
  for (let i = 0; i < bits.length / 8; i++) {
    let v = 0
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b]
    data[i] = v
  }
  const padBytes = [0xec, 0x11]
  for (let i = bits.length / 8, p = 0; i < data.length; i++, p = 1 - p) data[i] = padBytes[p]

  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (const [count, len] of spec.blocks) {
    for (let i = 0; i < count; i++) {
      const slice = data.subarray(offset, offset + len)
      offset += len
      dataBlocks.push(slice)
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock))
    }
  }
  const maxData = Math.max(...dataBlocks.map((b) => b.length))
  const out: number[] = []
  for (let i = 0; i < maxData; i++) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i])
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) out.push(block[i])
  }
  return Uint8Array.from(out)
}

function formatBits(mask: number): number {
  // Error correction level M = 00
  const data = (0b00 << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}

function versionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  return (version << 12) | rem
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function penaltyScore(grid: boolean[][]): number {
  const n = grid.length
  let score = 0
  // Rule 1: adjacent modules in row/column
  for (let r = 0; r < n; r++) {
    let run = 1
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) {
        run++
        if (run === 5) score += 3
        else if (run > 5) score += 1
      } else run = 1
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === grid[r - 1][c]) {
        run++
        if (run === 5) score += 3
        else if (run > 5) score += 1
      } else run = 1
    }
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c]
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3
    }
  }
  // Rule 3: finder-like patterns 10111010000 or 00001011101
  const matchFinder = (arr: boolean[]) => {
    let hits = 0
    for (let i = 0; i <= arr.length - 11; i++) {
      const a =
        arr[i] &&
        !arr[i + 1] &&
        arr[i + 2] &&
        arr[i + 3] &&
        arr[i + 4] &&
        !arr[i + 5] &&
        arr[i + 6] &&
        !arr[i + 7] &&
        !arr[i + 8] &&
        !arr[i + 9] &&
        !arr[i + 10]
      const b =
        !arr[i] &&
        !arr[i + 1] &&
        !arr[i + 2] &&
        !arr[i + 3] &&
        arr[i + 4] &&
        !arr[i + 5] &&
        arr[i + 6] &&
        arr[i + 7] &&
        arr[i + 8] &&
        !arr[i + 9] &&
        arr[i + 10]
      if (a || b) hits++
    }
    return hits * 40
  }
  for (let r = 0; r < n; r++) score += matchFinder(grid[r])
  for (let c = 0; c < n; c++) {
    const col: boolean[] = []
    for (let r = 0; r < n; r++) col.push(grid[r][c])
    score += matchFinder(col)
  }
  // Rule 4: dark/light balance
  let dark = 0
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (grid[r][c]) dark++
  const total = n * n
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total)
  score += k * 10
  return score
}

export type QrMatrix = {
  version: number
  size: number
  modules: boolean[][]
}

export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length)
  const n = spec.size
  const modules: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false))
  const isFn: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false))

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return
    modules[r][c] = dark
    isFn[r][c] = true
  }

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        setFn(top + dr, left + dc, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, n - 7)
  drawFinder(n - 7, 0)

  // Timing patterns
  for (let i = 0; i < n; i++) {
    if (!isFn[6][i]) setFn(6, i, i % 2 === 0)
    if (!isFn[i][6]) setFn(i, 6, i % 2 === 0)
  }

  // Alignment patterns (skip only the 3 corners overlapping finder patterns, never timing-line centers)
  const centers = spec.align
  const last = centers.length - 1
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue
      const cr = centers[i]
      const cc = centers[j]
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Reserve format info & dark module
  const drawFormat = (grid: boolean[][], markFn: boolean, mask: number) => {
    const bits = formatBits(mask)
    const write = (r: number, c: number, v: boolean) => {
      grid[r][c] = v
      if (markFn) isFn[r][c] = true
    }
    for (let i = 0; i <= 5; i++) write(8, i, Boolean((bits >>> (14 - i)) & 1))
    write(8, 7, Boolean((bits >>> 8) & 1))
    write(8, 8, Boolean((bits >>> 7) & 1))
    write(7, 8, Boolean((bits >>> 6) & 1))
    for (let i = 9; i < 15; i++) write(14 - i, 8, Boolean((bits >>> (14 - i)) & 1))

    for (let i = 0; i < 8; i++) write(8, n - 1 - i, Boolean((bits >>> i) & 1))
    for (let i = 8; i < 15; i++) write(n - 15 + i, 8, Boolean((bits >>> i) & 1))
    write(n - 8, 8, true)
  }
  drawFormat(modules, true, 0)

  // Version info for Version >= 7
  if (spec.version >= 7) {
    const bits = versionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((bits >>> i) & 1)
      const a = n - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, bit)
      setFn(b, a, bit)
    }
  }

  // Place data & EC codewords in zigzag columns
  const codewords = buildCodewords(bytes, spec)
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j
        const upward = ((right + 1) & 2) === 0
        const r = upward ? n - 1 - vert : vert
        if (!isFn[r][c]) {
          let dark = false
          if (bitIndex < totalBits) {
            dark = Boolean((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1)
            bitIndex++
          }
          modules[r][c] = dark
        }
      }
    }
  }

  // Evaluate all 8 masks and select lowest penalty
  let bestMask = 0
  let bestScore = Infinity
  let bestGrid: boolean[][] = modules
  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFn[r][c] ? val : val !== maskCondition(mask, r, c))),
    )
    drawFormat(candidate, false, mask)
    const score = penaltyScore(candidate)
    if (score < bestScore) {
      bestScore = score
      bestMask = mask
      bestGrid = candidate
    }
  }
  void bestMask
  return { version: spec.version, size: n, modules: bestGrid }
}

export function qrSvgPath(text: string, quietZone = 3): { size: number; viewBox: string; path: string } {
  const { size, modules } = encodeQr(text)
  const total = size + quietZone * 2
  const parts: string[] = []
  for (let r = 0; r < size; r++) {
    let c = 0
    while (c < size) {
      if (!modules[r][c]) {
        c++
        continue
      }
      const start = c
      while (c < size && modules[r][c]) c++
      const width = c - start
      parts.push(`M${start + quietZone} ${r + quietZone}h${width}v1h-${width}Z`)
    }
  }
  return {
    size: total,
    viewBox: `0 0 ${total} ${total}`,
    path: parts.join(''),
  }
}

export function qrTerminal(text: string, quietZone = 2): string {
  const { size, modules } = encodeQr(text)
  const total = size + quietZone * 2
  const at = (r: number, c: number) => {
    const mr = r - quietZone
    const mc = c - quietZone
    return mr >= 0 && mr < size && mc >= 0 && mc < size ? modules[mr][mc] : false
  }
  const lines: string[] = []
  // Invert for dark terminals? Use explicit quiet-zone light background using dark/light half-blocks:
  // On both light and dark terminals, printing inverted blocks (dark module = space on white, or standard
  // unicode half-blocks with white background) works best; here dark module = '██' / half-block with quiet border.
  for (let r = 0; r < total; r += 2) {
    let line = ''
    for (let c = 0; c < total; c++) {
      const top = at(r, c)
      const bottom = r + 1 < total ? at(r + 1, c) : false
      // Light background (█), dark module (space) so white quiet-zone renders cleanly on dark terminals too.
      if (top && bottom) line += ' '
      else if (top && !bottom) line += '▄'
      else if (!top && bottom) line += '▀'
      else line += '█'
    }
    lines.push(line)
  }
  return lines.join('\n')
}
