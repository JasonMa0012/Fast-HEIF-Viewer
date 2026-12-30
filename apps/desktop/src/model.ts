export type Photo = {
  name: string
  bytes: number
  image: boolean
  raw: boolean
  details?: Details
  title?: string
  description?: string
  transform?: number
  sidecar: boolean
  width?: number
  height?: number
  rating?: number
  revision?: string
  label?: string
  backend?: string
  pq?: boolean
  hasSidecar?: boolean
  problem?: string
  error?: string
  source?: string
}
export type Album = {
  id: number
  medium: import('./loading').Medium
  root: string
  parent?: string
  folders: string[]
  entries: Photo[]
  focus: number
}
export type Summary = Required<Omit<Photo, 'name' | 'bytes' | 'sidecar' | 'image' | 'raw'>> & { id: number }
export type Details = Record<'camera' | 'lens' | 'iso' | 'focal' | 'exposure' | 'aperture' | 'date', string>
export type Quality = 'auto' | '320' | '800' | '1620' | 'fit' | 'original'
export type Theme = 'system' | 'light' | 'dark'
export const loupeTones = [
  { id: 'black', name: '纯黑' },
  { id: 'near-black', name: '近黑' },
  { id: 'dark', name: '深灰' },
  { id: 'gray', name: '中灰' },
  { id: 'light', name: '浅灰' },
] as const
export type LoupeTone = (typeof loupeTones)[number]
export const defaultLoupeTone = loupeTones[1]
export function loupeTonePreference(value: unknown) {
  return loupeTones.find((tone) => tone.id === value) ?? defaultLoupeTone
}
export type Crop = { x: number; y: number; width: number; height: number }
export type Editor = { name: string; path: string }
export type Tile = { id: number; x: number; w: number }
export type Row = { y: number; h: number; tiles: Tile[] }
export const labels: Record<string, string> = {
  Red: '#e65b61',
  Yellow: '#e7b336',
  Green: '#44b57b',
  Blue: '#5499e4',
  Purple: '#ae78d8',
}
export const colorNames: Record<string, string> = {
  Red: '红色',
  Yellow: '黄色',
  Green: '绿色',
  Blue: '蓝色',
  Purple: '紫色',
}
export type Changes = { label?: string; title?: string; description?: string; transform?: number }
export type Rotation = 'cw' | 'ccw' | 'half' | 'flipX' | 'flipY' | 'reset'
export function rotated(n: number, how: Rotation) {
  if (how === 'reset') return 0
  const flips = how === 'flipX' || how === 'flipY'
  const r = flips ? (how === 'flipX' ? 0 : 2) - n : n + (how === 'cw' ? 1 : how === 'ccw' ? -1 : 2)
  return (r & 3) | ((n & 4) ^ (flips ? 4 : 0))
}
export function sizeOf(p: Photo) {
  const { width, height } = p
  return (p.transform ?? 0) & 1 ? { width: height, height: width } : { width, height }
}
// Map a point in the displayed, rotated photo back to the decoder's coordinates.
export function sourcePoint(n: number, x: number, y: number) {
  const [u, v] = [
    [x, y],
    [y, 1 - x],
    [1 - x, 1 - y],
    [1 - y, x],
  ][n & 3]
  return { x: n & 4 ? 1 - u : u, y: v }
}
export function extension(name: string) {
  return /\.([^.]+)$/.exec(name)?.[1].toUpperCase() || '无扩展名'
}
export const facets = {
  rating: '星级',
  label: '色标',
  format: '文件格式',
  direction: '画面方向',
  category: '文件类型',
  period: '拍摄时间范围',
  date: '拍摄日期',
  camera: '相机',
  lens: '镜头',
  iso: 'ISO',
  focal: '焦距',
  aperture: '光圈',
  exposure: '快门',
}
export type Facet = keyof typeof facets
export const facetKeys = Object.keys(facets) as Facet[]
export type Filter = {
  chosen: Partial<Record<Facet, string[]>>
  minimum: boolean
  sort: 'name' | 'date' | 'bytes' | 'rating' | 'format'
  reverse: boolean
  search: string
}
export const all: Filter = { chosen: {}, minimum: false, sort: 'name', reverse: false, search: '' }
export function canImport(p: Photo) {
  return !!(p.hasSidecar ?? p.sidecar) && /\.(hif|heif|heic|jpg|jpeg|jpe|jfif)$/i.test(p.name)
}
const periods = ['今天', '昨天', '近 7 天', '近 30 天', '今年', '往年', '无拍摄时间']
function timeRanges(p: Photo, now: Date) {
  if (!p.image || p.rating === undefined) return []
  const date = p.details?.date?.match(/^(\d{4})[-:](\d{2})[-:](\d{2})/)
  if (!date) return ['无拍摄时间']
  const year = Number(date[1])
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const elapsed = (today - Date.UTC(year, +date[2] - 1, +date[3])) / 86400000
  if (elapsed < 0) return ['未来']
  const result = [year === now.getFullYear() ? '今年' : '往年']
  if (elapsed < 30) result.push('近 30 天')
  if (elapsed < 7) result.push('近 7 天')
  if (elapsed < 2) result.push(elapsed === 0 ? '今天' : '昨天')
  return result
}
function facetValue(p: Photo, k: Exclude<Facet, 'period'>) {
  if (k === 'category')
    return p.raw ? 'RAW' : p.image ? '其他图像' : extension(p.name) === 'XMP' ? 'XMP' : '其他文件'
  if (k === 'format') return extension(p.name)
  if (p.image === false || p.rating === undefined) return undefined
  if (k === 'rating') return String(p.rating)
  if (k === 'label') return p.label || '无色标'
  if (k === 'direction') {
    const { width: w, height: h } = sizeOf(p)
    return w && h ? (w === h ? '方形' : w > h ? '横向' : '纵向') : '未知'
  }
  const v = p.details?.[k]?.trim()
  return (k === 'date' ? v?.split(/[ T]/)[0] : v) || '未知'
}
export function tally(items: Photo[], now = new Date()) {
  const counts = Object.fromEntries(facetKeys.map((k) => [k, new Map<string, number>()])) as Record<
    Facet,
    Map<string, number>
  >
  for (let i = 0; i < 6; i++) counts.rating.set(String(i), 0)
  for (const v of ['无色标', ...Object.keys(labels)]) counts.label.set(v, 0)
  for (const range of periods) counts.period.set(range, 0)
  let unread = 0
  for (const p of items) {
    if (p.rating === undefined) unread++
    for (const k of facetKeys) {
      if (k === 'period') {
        for (const label of timeRanges(p, now)) counts.period.set(label, (counts.period.get(label) ?? 0) + 1)
        continue
      }
      const v = facetValue(p, k)
      if (v !== undefined) counts[k].set(v, (counts[k].get(v) ?? 0) + 1)
    }
  }
  return { counts, unread }
}
export function toggleFacet(f: Filter, k: Facet, v: string) {
  const chosen = { ...f.chosen }
  const a = chosen[k] ?? []
  const next = a.includes(v) ? a.filter((q) => q !== v) : k === 'rating' && f.minimum ? [v] : [...a, v]
  if (next.length) chosen[k] = next
  else delete chosen[k]
  return { ...f, chosen }
}
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
export const compareNames = collator.compare
export function visibleIndices(items: Photo[], filter: Filter, now = new Date()) {
  const search = filter.search.trim().toLowerCase()
  const keys = Object.keys(filter.chosen) as Facet[]
  const out: number[] = []
  for (let n = 0; n < items.length; n++) {
    const p = items[n]
    if (search && !p.name.toLowerCase().includes(search)) continue
    if (
      keys.every((k) => {
        const a = filter.chosen[k]!
        if (k === 'period') return timeRanges(p, now).some((v) => a.includes(v))
        const v = facetValue(p, k)
        return (
          v !== undefined && (k === 'rating' && filter.minimum && +a[0] > 0 ? +v >= +a[0] : a.includes(v))
        )
      })
    )
      out.push(n)
  }
  const k = filter.sort
  if (k !== 'name') {
    const key = (p: Photo) =>
      k === 'date' ? (p.details?.date ?? '') : k === 'format' ? extension(p.name) : (p[k] ?? -1)
    out.sort((a, b) => {
      const x = key(items[a]),
        y = key(items[b])
      return typeof x === 'number' && typeof y === 'number' ? x - y : compareNames(String(x), String(y))
    })
  }
  if (filter.reverse) out.reverse()
  return out
}

export type PhotoSelection = { picked: number[]; focus: number; anchor: number; column?: number }

export function selection(
  order: number[],
  picked: number[],
  anchor: number,
  id: number,
  extend: boolean,
  toggle: boolean,
) {
  const start = order.indexOf(anchor)
  if (extend && start >= 0) {
    const end = order.indexOf(id)
    const range = order.slice(Math.min(start, end), Math.max(start, end) + 1)
    return { picked: toggle ? [...new Set([...picked, ...range])] : range, anchor, focus: id }
  }
  if (toggle) {
    const next = picked.includes(id) ? picked.filter((n) => n !== id) : [...picked, id]
    return { picked: next, anchor: id, focus: next.includes(id) ? id : (next.at(-1) ?? id) }
  }
  return { picked: [id], anchor: id, focus: id }
}

export function gridSelection(
  order: number[],
  rows: Row[],
  current: PhotoSelection,
  key: string,
  extend: boolean,
  additive: boolean,
): PhotoSelection {
  const { focus, picked, anchor } = current
  let target: number | undefined
  let column: number | undefined
  switch (key) {
    case 'Home':
      target = order[0]
      break
    case 'End':
      target = order.at(-1)
      break
    case 'ArrowLeft':
    case 'ArrowRight': {
      const index = order.indexOf(focus) + (key === 'ArrowLeft' ? -1 : 1)
      target = order[Math.max(0, Math.min(order.length - 1, index))]
      break
    }
    case 'ArrowUp':
    case 'ArrowDown': {
      // Use the complete layout, including rows outside the virtualized viewport.
      // Keep the original column so reversing across a wider tile returns to the anchor.
      const index = rows.findIndex((row) => row.tiles.some((tile) => tile.id === focus))
      const next = rows[index + (key === 'ArrowUp' ? -1 : 1)]
      if (index < 0 || !next) return current
      const center = (tile: Tile) => tile.x + tile.w / 2
      const x = current.column ?? center(rows[index].tiles.find((tile) => tile.id === focus)!)
      column = x
      const distance = (tile: Tile) => Math.abs(center(tile) - x)
      target = next.tiles.reduce((a, b) => (distance(a) <= distance(b) ? a : b)).id
      break
    }
  }
  if (target === undefined) return current
  const start = order.includes(anchor) ? anchor : focus
  const next = selection(order, picked, start, target, extend, additive && extend)
  return column === undefined ? next : { ...next, column }
}

// Row height is determined by the sum of the actual aspect ratios. Keep the
// better of the last two breaks, and never blow a short last row up to fill.
export function layout(order: number[], items: Photo[], width: number, requested: number, gap = 4) {
  const rows: Row[] = []
  let y = 0
  if (width < 1) return { rows, height: 0 }
  const target = Math.min(requested, width * 0.92)
  const ratio = (n: number) => {
    const p = sizeOf(items[order[n]])
    return p.width && p.height ? p.width / p.height : 1.5
  }
  for (let i = 0; i < order.length;) {
    let total = 0,
      j = i
    while (j < order.length) {
      const next = ratio(j)
      const nextHeight = (width - (j - i) * gap) / (total + next)
      const currentHeight = (width - (j - i - 1) * gap) / total
      if (j > i && nextHeight < target && Math.abs(currentHeight - target) < Math.abs(nextHeight - target))
        break
      total += next
      j++
      if (nextHeight <= target) break
    }
    const available = width - (j - i - 1) * gap
    const ideal = available / total
    const h = j === order.length && ideal > target * 1.25 ? target : ideal
    let x = 0
    const tiles: Tile[] = []
    for (let k = i; k < j; k++) {
      const w = h * ratio(k)
      tiles.push({ id: order[k], x, w })
      x += w + gap
    }
    rows.push({ y, h, tiles })
    y += h + gap
    i = j
  }
  return { rows, height: Math.max(0, y - gap) }
}

export function visibleRows(rows: Row[], top: number, height: number, overscan = 1) {
  let lo = 0,
    hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid].y + rows[mid].h < top) lo = mid + 1
    else hi = mid
  }
  let end = lo
  while (end < rows.length && rows[end].y < top + height) end++
  return rows.slice(Math.max(0, lo - overscan), end + overscan)
}

export function qualityEdge(quality: Quality, long: number, single = false) {
  if (quality === 'original') return 0
  if (quality === 'fit') return Math.max(320, Math.min(8192, Math.ceil(long)))
  if (quality !== 'auto') return Number(quality)
  return single ? 1620 : long <= 320 ? 320 : long <= 800 ? 800 : 1620
}

export function cropAt(
  width: number,
  height: number,
  viewW: number,
  viewH: number,
  fx: number,
  fy: number,
): Crop {
  const w = Math.min(width, Math.max(1, Math.round(viewW)))
  const h = Math.min(height, Math.max(1, Math.round(viewH)))
  const center = (f: number, total: number, part: number) =>
    Math.max(0, Math.min(total - part, Math.round(f * total - part / 2)))
  return { x: center(fx, width, w), y: center(fy, height, h), width: w, height: h }
}

export function ratingKey(code: string) {
  if (code === 'Backquote' || code === 'Digit0' || code === 'Numpad0') return 0
  return /^(Digit|Numpad)[1-5]$/.test(code) ? Number(code.at(-1)) : null
}

export const pathKey = (p: string) => p.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
export function ancestors(path: string) {
  if (!path) return []
  const unc = path.startsWith('\\\\')
  const parts = path.split(/[\\/]+/).filter(Boolean)
  const head = unc ? '\\\\' + parts.splice(0, 2).join('\\') + '\\' : parts.shift() + '\\'
  const result = [head]
  for (const part of parts) result.push(result.at(-1)!.replace(/\\$/, '') + '\\' + part)
  return result
}
