import { invoke } from '@tauri-apps/api/core'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, MapPin, Search } from 'lucide-react'
import { t, errorText, caption, useLanguage } from './i18n'
import { metadataGroups } from './metadataFields'
import { Dialog } from './Panels'
import type { Session, WriteMode } from './session'
import {
  capture,
  coordinate,
  csvTrack,
  gpsTags,
  gpxTrack,
  sample,
  timestamp,
  wgs84,
  type Tags,
  type Order,
} from './gps'
import './tags.css'

type Props = { session: Session; ids: number[]; mode: WriteMode; gps: boolean; close: () => void }
type EditorProps = Props & { rows: Tags[]; save: (changes: Map<number, Tags>) => void }

export function TagDialog(props: Props) {
  const { session, ids, mode, gps, close } = props
  const unsupported =
    mode === 'original' &&
    ids.some((id) => !/\.(?:heic|heif|hif|jpg|jpeg|jpe|jfif|png)$/i.test(session.album.entries[id].name))
  const [rows, setRows] = useState<Tags[]>()
  const [names, setNames] = useState<Tags>({})
  const [failure, setFailure] = useState('')
  const [read, setRead] = useState(0)
  useEffect(() => {
    let stop = false
    if (unsupported) {
      setFailure(t('无法安全写入源文件的此项元数据，请切换到写入同名 XMP'))
      return
    }
    const load = async () => {
      const results: Tags[] = []
      if (!gps) setNames(await invoke<Tags>('tag_names'))
      for (let i = 0; i < ids.length && !stop; i += 32) {
        const batch = ids.slice(i, i + 32)
        results.push(
          ...(await invoke<Tags[]>('tag_values', { album: session.album.id, ids: batch, mode, gps })),
        )
        if (stop) return
        setRead(results.length)
      }
      if (!stop) setRows(results)
    }
    void load().catch((e) => {
      if (!stop) setFailure(errorText(e))
    })
    return () => {
      stop = true
    }
  }, [session, ids, mode, gps, unsupported])
  const save = (changes: Map<number, Tags>) => {
    if (session.editTags(changes)) close()
    else setFailure(t('正在处理照片，请稍后再试'))
  }
  return (
    <Dialog title={gps ? t('导入 GPS 数据…') : t('编辑元数据…')} close={close}>
      <div className="tag-editor">
        <div className="tag-bar">
          <strong>{t('{n} 张已选', { n: ids.length })}</strong>
          <span className="truncate">{session.album.entries[ids[0]].name}</span>
          <b>{mode === 'sidecar' ? t('写入同名 XMP') : t('写入源文件')}</b>
        </div>
        {failure && <div role="alert">{failure}</div>}
        {!rows ? (
          !failure && (
            <div>
              {t('正在读取')} {read} / {ids.length}
            </div>
          )
        ) : gps ? (
          <Geo {...props} rows={rows} save={save} />
        ) : (
          <Fields {...props} rows={rows} names={names} save={save} />
        )}
      </div>
    </Dialog>
  )
}

const common = () => ({
  'XMP-dc:Title': t('标题'),
  'XMP-dc:Description': t('说明'),
  'XMP-xmp:Rating': t('星级'),
  'XMP-xmp:Label': t('色标'),
  'XMP-dc:Creator': t('作者'),
  'XMP-dc:Subject': t('关键词'),
  'XMP-dc:Rights': t('版权'),
  'ExifIFD:DateTimeOriginal': t('拍摄时间'),
  'IFD0:Model': t('相机'),
  'ExifIFD:LensModel': t('镜头'),
  'ExifIFD:FocalLength': t('焦距'),
  'ExifIFD:FNumber': t('光圈'),
  'ExifIFD:ExposureTime': t('快门'),
  'ExifIFD:ISO': 'ISO',
  'IFD0:Artist': t('作者'),
  'IFD0:Copyright': t('版权'),
  'XMP-exif:DateTimeOriginal': t('拍摄时间'),
  'XMP-tiff:Model': t('相机'),
  'XMP-aux:Lens': t('镜头'),
})
function Fields({ ids, mode, rows, names, save, close }: EditorProps & { names: Tags }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [edits, setEdits] = useState<Tags>({})
  const [page, setPage] = useState(0)
  const { locale } = useLanguage()
  const labels = useMemo(() => {
    const titles: Tags = common()
    if (locale === 'zh-CN') {
      for (const { items } of metadataGroups([], true, caption)) {
        for (const { id, label, name } of items) {
          const group = ({ IFD: 'IFD0', EXIF: 'ExifIFD', GPS: 'GPS' } as Tags)[id.split('.')[0]]
          if (group) titles[group + ':' + name] ??= label
          if (id.startsWith('XMP.')) titles['XMP-' + name.replace(/:./, (s) => s.toUpperCase())] ??= label
        }
      }
    }
    return titles
  }, [locale])
  const fields = useMemo(() => {
    const present = new Set(rows.flatMap(Object.keys))
    const keys = new Set([...Object.keys(common()), ...present, ...Object.keys(names)])
    const data = new Map<string, { value: string; mixed: boolean }>()
    for (const key of keys) {
      if (!names[key] || (mode === 'sidecar' && !key.startsWith('XMP-'))) continue
      const value = rows[0][key] ?? ''
      data.set(key, { value, mixed: present.has(key) && rows.some((r) => (r[key] ?? '') !== value) })
    }
    return data
  }, [rows, names, mode])
  const keys = [...fields.keys()].filter((key) => {
    const { value, mixed } = fields.get(key)!
    if (filter === 'set' && !value && !mixed) return false
    if (filter === 'edit' && !(key in edits)) return false
    if (filter === 'EXIF' && /^(XMP-|IPTC:)/.test(key)) return false
    if (['XMP', 'IPTC'].includes(filter) && !key.startsWith(filter)) return false
    return (key + ' ' + (labels[key] ?? '') + ' ' + value).toLowerCase().includes(query.toLowerCase().trim())
  })
  const size = 32
  const current = Math.min(page, Math.max(0, Math.ceil(keys.length / size) - 1))
  const count = Object.keys(edits).length
  const set = (key: string, value: string) => setEdits((prev) => ({ ...prev, [key]: value }))
  const unset = (key: string) =>
    setEdits((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  return (
    <>
      <div className="tag-bar">
        <Search size={16} />
        <input
          data-initial-focus
          type="search"
          placeholder={t('搜索元数据')}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setPage(0)
          }}
        />
        <select
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value)
            setPage(0)
          }}
        >
          <option value="">{t('全部')}</option>
          <option value="set">{t('已有字段')}</option>
          <option value="edit">
            {t('已修改')} ({count})
          </option>
          {(mode === 'original' ? ['EXIF', 'XMP', 'IPTC'] : ['XMP']).map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
        <button className="icon" title={t('上一页')} disabled={!current} onClick={() => setPage(current - 1)}>
          <ChevronLeft />
        </button>
        <small>
          {keys.length ? current * size + 1 : 0}–{Math.min(keys.length, (current + 1) * size)} / {keys.length}
        </small>
        <button
          className="icon"
          title={t('下一页')}
          disabled={(current + 1) * size >= keys.length}
          onClick={() => setPage(current + 1)}
        >
          <ChevronRight />
        </button>
      </div>
      <small>{t('仅写入勾选的字段，留空可删除。列表每行一项。')}</small>
      <div className="tag-scroll" key={query + filter + current}>
        {!keys.length && t('没有匹配的字段')}
        {keys.slice(current * size, (current + 1) * size).map((key) => {
          const { value, mixed } = fields.get(key)!
          const checked = key in edits
          const input = checked ? edits[key] : mixed ? '' : value
          const hint = mixed && !checked ? t('多个值') : checked && !input ? t('删除字段') : names[key]
          const label = labels[key] || key.split(':')[1]
          return (
            <div className="tag-row" key={key} data-tag={key} data-checked={checked}>
              <label>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && mixed}
                  onChange={() => (checked ? unset(key) : set(key, value))}
                />
                <span title={key}>
                  {label}
                  <small>{key}</small>
                </span>
              </label>
              <textarea
                aria-label={key}
                rows={key === 'XMP-dc:Description' || input.includes('\n') ? 2 : 1}
                value={input}
                placeholder={hint}
                onChange={(e) => set(key, e.target.value)}
              />
              <button type="button" title={t('删除字段')} onClick={() => set(key, '')}>
                ×
              </button>
            </div>
          )
        })}
      </div>
      <footer>
        <button onClick={close}>{t('取消')}</button>
        <button
          className="primary"
          disabled={!count}
          onClick={() => save(new Map(ids.map((id) => [id, edits])))}
        >
          {t('写入所选元数据')} ({count})
        </button>
      </footer>
    </>
  )
}

function Geo({ session, ids, mode, rows, save, close }: EditorProps) {
  const [track, setTrack] = useState(false)
  const [text, setText] = useState('')
  const [file, setFile] = useState<{ name: string; content: string }>()
  const [bad, setBad] = useState(false)
  const selection = useRef(0)
  const [order, setOrder] = useState<Order>('auto')
  const [gcj, setGcj] = useState(false)
  const [zone, setZone] = useState(String(-new Date().getTimezoneOffset() / 60))
  const [shift, setShift] = useState('0')
  const route = useMemo(() => {
    if (!file || !track) return
    try {
      return file.name.toLowerCase().endsWith('.gpx')
        ? gpxTrack(file.content)
        : csvTrack(file.content, order, +zone)
    } catch (e) {
      return e instanceof Error ? e : Error('GPS')
    }
  }, [file, order, zone, track])
  const result = useMemo(() => {
    const changes = new Map<number, Tags>()
    const preview: string[][] = []
    let issue = ''
    try {
      if (track ? !file : !text.trim()) return { changes, preview, issue }
      if (
        track &&
        (!zone.trim() ||
          Math.abs(+zone) > 14 ||
          !Number.isFinite(+zone) ||
          !shift.trim() ||
          !Number.isFinite(+shift))
      )
        throw Error('time')
      const manual = track ? undefined : coordinate(text, order)
      if (route instanceof Error) throw route
      const points = route ?? []
      ids.forEach((id, i) => {
        const photo = session.album.entries[id]
        const date = capture(rows[i])
        const pos = manual ?? sample(points, timestamp(date, +zone) + Number(shift) * 1000)
        const p = pos && wgs84(pos, gcj)
        if (p) changes.set(id, gpsTags(p, mode === 'sidecar'))
        preview.push([
          photo.name,
          date || t('无拍摄时间'),
          p
            ? p.lat.toFixed(7) +
              ', ' +
              p.lon.toFixed(7) +
              (p.alt === undefined ? '' : ' · ' + p.alt.toFixed(1) + ' m')
            : t('跳过'),
        ])
      })
    } catch (e) {
      changes.clear()
      issue = String(e).endsWith('order') ? t('请选择坐标顺序') : t('坐标或轨迹数据无效')
    }
    return { changes, preview, issue }
  }, [track, text, file, order, gcj, zone, shift, session, ids, mode, rows, route])
  const { changes, preview, issue } = result
  return (
    <>
      <div className="tag-bar">
        <MapPin size={17} />
        <button
          className={'tab ' + (!track ? 'active' : '')}
          aria-pressed={!track}
          onClick={() => {
            selection.current++
            setFile(undefined)
            setBad(false)
            setTrack(false)
          }}
        >
          {t('手动输入')}
        </button>
        <button
          className={'tab ' + (track ? 'active' : '')}
          data-gps="track"
          aria-pressed={track}
          onClick={() => setTrack(true)}
        >
          CSV / GPX
        </button>
      </div>
      {track ? (
        <>
          <input
            type="file"
            accept=".csv,.gpx"
            data-gps="file"
            onChange={async (e) => {
              const f = e.target.files?.[0]
              const token = ++selection.current
              setBad(false)
              setFile(undefined)
              if (!f) return
              try {
                if (!f.size || f.size > 32 * 1024 * 1024) throw Error()
                const content = await f.text()
                if (token === selection.current) setFile({ name: f.name, content })
              } catch {
                if (token === selection.current) setBad(true)
              }
            }}
          />
          <small>CSV · time, latitude, longitude [, altitude]　/　GPX · trkpt + time　≤ 32 MiB</small>
          <div className="tag-bar">
            <label>
              {t('无时区时间的 UTC 偏移（小时）')}{' '}
              <input
                type="number"
                step="0.25"
                min="-14"
                max="14"
                data-gps="zone"
                value={zone}
                onChange={(e) => setZone(e.target.value)}
              />
            </label>
            <label>
              {t('拍摄时间校正（秒）')}{' '}
              <input
                type="number"
                step="any"
                data-gps="shift"
                value={shift}
                onChange={(e) => setShift(e.target.value)}
              />
            </label>
          </div>
        </>
      ) : (
        <input
          type="text"
          data-gps="pair"
          placeholder="31.2304, 121.4737　/　121.4737, 31.2304"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      )}
      <div className="tag-bar">
        <select
          aria-label={t('请选择坐标顺序')}
          data-gps="order"
          value={order}
          onChange={(e) => setOrder(e.target.value as Order)}
          disabled={track && !!file?.name.toLowerCase().endsWith('.gpx')}
        >
          <option value="auto">
            {t('坐标顺序')} · {t('自动')}
          </option>
          <option value="lat">{t('纬度，经度')} · Google</option>
          <option value="lon">
            {t('经度，纬度')} · {t('高德')}
          </option>
        </select>
        <select
          aria-label="CRS"
          value={gcj ? 'gcj' : 'wgs'}
          onChange={(e) => setGcj(e.target.value === 'gcj')}
        >
          <option value="wgs">{t('输入坐标系')} · WGS-84</option>
          <option value="gcj">{t('高德')} · GCJ-02 → WGS-84</option>
        </select>
      </div>
      {(issue || (track && bad)) && <div role="alert">{issue || t('坐标或轨迹数据无效')}</div>}
      <div className="tag-bar">
        <strong>
          {t('预览')} · WGS-84 ({t('纬度，经度')})
        </strong>
        <span>
          {changes.size} / {ids.length}
        </span>
        {preview.length > 0 && (
          <b>
            {t('跳过')} {ids.length - changes.size}
          </b>
        )}
      </div>
      <div className="tag-scroll geo-preview">
        {preview.map(([name, time, pos]) => (
          <div key={name}>
            <span className="truncate" title={name}>
              {name}
            </span>
            <small>{time}</small>
            <strong>{pos}</strong>
          </div>
        ))}
      </div>
      <footer>
        <button onClick={close}>{t('取消')}</button>
        <button className="primary" disabled={!changes.size} onClick={() => save(changes)}>
          {t('写入所选元数据')} ({changes.size})
        </button>
      </footer>
    </>
  )
}
