import Papa from 'papaparse'
import gcoord from 'gcoord'

export type Tags = Record<string, string>
export type Position = { lat: number; lon: number; alt?: number }
type Point = Position & { time: number }
export type Track = Point[][]
export type Order = 'auto' | 'lat' | 'lon'

function decimal(s: string) {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s?.trim()) ? Number(s) : NaN
}
function point(lat: number, lon: number, alt?: number): Position {
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180) || (alt !== undefined && !Number.isFinite(alt)))
    throw Error('GPS')
  return { lat, lon, alt }
}
export function coordinate(input: string, order: Order) {
  const parts = input
    .trim()
    .replace(/^\((.*)\)$/, '$1')
    .split(/\s*[,，;；]\s*|\s+/)
  if (parts.length !== 2) throw Error('GPS')
  const [a, b] = parts.map(decimal)
  if (order === 'auto' && Math.abs(a) <= 90 && Math.abs(b) <= 90) throw Error('order')
  return order === 'lon' || (order === 'auto' && Math.abs(a) > 90) ? point(b, a) : point(a, b)
}
export function wgs84(p: Position, gcj: boolean): Position {
  if (!gcj) return p
  const [lon, lat] = gcoord.transform<[number, number]>([p.lon, p.lat], gcoord.GCJ02, gcoord.WGS84)
  return point(lat, lon, p.alt)
}
export function gpsTags(p: Position, sidecar: boolean) {
  const tags: Tags = { 'XMP-exif:GPSLatitude': p.lat.toFixed(7), 'XMP-exif:GPSLongitude': p.lon.toFixed(7) }
  if (!sidecar)
    Object.assign(tags, {
      'GPS:GPSLatitude': Math.abs(p.lat).toFixed(7),
      'GPS:GPSLatitudeRef': p.lat < 0 ? 'S' : 'N',
      'GPS:GPSLongitude': Math.abs(p.lon).toFixed(7),
      'GPS:GPSLongitudeRef': p.lon < 0 ? 'W' : 'E',
    })
  if (p.alt !== undefined) {
    for (const prefix of sidecar ? ['XMP-exif:'] : ['GPS:', 'XMP-exif:']) {
      tags[prefix + 'GPSAltitude'] = Math.abs(p.alt).toFixed(2)
      tags[prefix + 'GPSAltitudeRef'] = p.alt < 0 ? '1' : '0'
    }
  }
  return tags
}

// 无时区的拍摄时间和 CSV 使用用户指定的 UTC 偏移。禁止 Date.parse 自动纠正无效日期。
export function timestamp(value: string, zone: number): number {
  const raw = value.trim()
  if (/^\d{10}(?:\.\d+)?$/.test(raw)) return Number(raw) * 1000
  if (/^\d{13}$/.test(raw)) return Number(raw)
  const m =
    /^(\d{4})[-:/](\d\d)[-:/](\d\d)[T ](\d\d):(\d\d):(\d\d)(?:\.(\d+))?\s*(?:Z|([+-])(\d\d):?(\d\d))?$/i.exec(
      raw,
    )
  if (!m) return NaN
  const [, y, mo, d, h, min, s, f = '', sign, hours, minutes] = m
  const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +min, +s, +f.slice(0, 3).padEnd(3, '0')))
  if (
    date.getUTCFullYear() !== +y ||
    date.getUTCMonth() !== +mo - 1 ||
    date.getUTCDate() !== +d ||
    +h > 23 ||
    +min > 59 ||
    +s > 59 ||
    +minutes > 59
  )
    return NaN
  const offset = sign ? (sign === '-' ? -1 : 1) * (+hours * 60 + +minutes) : /z$/i.test(raw) ? 0 : zone * 60
  return Math.abs(offset) <= 14 * 60 ? date.getTime() - offset * 60000 : NaN
}
export function capture(tags: Tags) {
  for (const [key, sub] of [
    ['DateTimeOriginal', 'Original'],
    ['CreateDate', 'Digitized'],
  ]) {
    const value = tags['ExifIFD:' + key]
    if (value) {
      const f = tags['ExifIFD:SubSecTime' + sub]?.trim()
      return (
        value.trim() +
        (f && !value.includes('.') ? '.' + f : '') +
        (tags['ExifIFD:OffsetTime' + sub]?.trim() || '')
      )
    }
    const xmp = tags['XMP-exif:' + key] || tags['XMP-xmp:' + key]
    if (xmp) return xmp
  }
  return ''
}
function segment(points: Point[]) {
  points.sort((a, b) => a.time - b.time)
  const clean: Point[] = []
  for (const p of points) {
    if (!Number.isFinite(p.time)) throw Error('time')
    const prev = clean.at(-1)
    if (prev?.time !== p.time) clean.push(p)
    else if (prev.lat !== p.lat || prev.lon !== p.lon || prev.alt !== p.alt) throw Error('time')
  }
  return clean
}
export function csvTrack(text: string, order: Order, zone: number): Track {
  const { data, errors } = Papa.parse<string[]>(text.replace(/^\uFEFF/, ''), {
    skipEmptyLines: 'greedy',
    delimitersToGuess: [',', ';', '\t'],
  })
  if (errors.length || !data.length) throw Error('CSV')
  const head = data[0].map((s) => s.trim().toLowerCase().replace(/[ _-]/g, ''))
  const index = (keys: string) => head.findIndex((s) => keys.split('|').includes(s))
  const lat = index('lat|latitude|纬度'),
    lon = index('lon|lng|long|longitude|经度')
  const time = index('timestamp|datetime|time|utc|时间|日期时间|拍摄时间|时间戳'),
    date = index('date|日期')
  const alt = index('alt|altitude|elevation|ele|海拔|高度')
  const header = lat >= 0 || lon >= 0 || time >= 0 || date >= 0
  if (header && (lat < 0 || lon < 0 || Math.max(time, date) < 0)) throw Error('CSV')
  if (header) data.shift()
  if (!data.length) throw Error('CSV')
  return [
    segment(
      data.map((row) => {
        const stamp = header
          ? date >= 0 && time >= 0
            ? row[date] + ' ' + row[time]
            : row[Math.max(time, date)]
          : row[0]
        const ele = row[header ? alt : 3]?.trim()
        const pair = header
          ? point(decimal(row[lat]), decimal(row[lon]))
          : coordinate(row[1] + ',' + row[2], order)
        return { ...point(pair.lat, pair.lon, ele ? decimal(ele) : undefined), time: timestamp(stamp, zone) }
      }),
    ),
  ]
}
export function gpxTrack(text: string): Track {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw Error('GPX')
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  if (doc.documentElement.localName !== 'gpx' || doc.querySelector('parsererror')) throw Error('GPX')
  const children = (el: Element, name: string) => Array.from(el.children).filter((n) => n.localName === name)
  const lines = Array.from(doc.getElementsByTagNameNS('*', 'trkseg'))
  const track = lines
    .map((line) =>
      segment(
        children(line, 'trkpt').map((el) => {
          const val = (key: string) => children(el, key)[0]?.textContent?.trim()
          const alt = val('ele')
          return {
            ...point(
              decimal(el.getAttribute('lat') ?? ''),
              decimal(el.getAttribute('lon') ?? ''),
              alt ? decimal(alt) : undefined,
            ),
            time: timestamp(val('time') || '', 0),
          }
        }),
      ),
    )
    .filter((line) => line.length)
  if (!track.length) throw Error('GPX')
  return track
}
export function sample(track: Track, time: number): Position | undefined {
  if (!Number.isFinite(time)) return
  let result: Position | undefined
  for (const line of track) {
    if (!line.length || time < line[0].time || time > line[line.length - 1].time) continue
    if (result) return // 重叠航段有歧义
    let lo = 0,
      hi = line.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (line[mid].time < time) lo = mid + 1
      else hi = mid
    }
    const b = line[lo],
      a = line[lo - 1]
    if (b.time === time) {
      result = b
      continue
    }
    const u = (time - a.time) / (b.time - a.time)
    const lon = a.lon + (((b.lon - a.lon + 540) % 360) - 180) * u
    result = point(
      a.lat + (b.lat - a.lat) * u,
      ((lon + 540) % 360) - 180,
      a.alt !== undefined && b.alt !== undefined ? a.alt + (b.alt - a.alt) * u : undefined,
    )
  }
  return result
}
