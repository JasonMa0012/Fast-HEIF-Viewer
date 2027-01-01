import { t, errorText, caption } from './i18n'
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
  useSyncExternalStore,
  type MouseEvent,
  type Ref,
} from 'react'
import { Star, Image as ImageIcon, X, Check, Scan, ScanSearch, SlidersHorizontal } from 'lucide-react'
import {
  layout,
  labels,
  colorNames,
  sizeOf,
  visibleRows,
  qualityEdge,
  type Album,
  type LoupeTone,
  type Quality,
  type Photo,
  type Row,
} from './model'
import { Picture, AssistStatus, type Applied, type Display } from './Picture'
import { pauseAssist, request } from './pixels'
import { WheelDialog } from './Panels'
import { useZoom } from './useZoom'
import { gridWheelHeight, wheelPixels, type WheelMode } from './zoom'
import { neighbors, queue, type Limits } from './loading'
import type { Session } from './session'

export function Stars({
  value = 0,
  rate,
  disabled = false,
}: {
  value?: number
  rate: (n: number) => void
  disabled?: boolean
}) {
  return (
    <div className="stars">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          disabled={disabled}
          data-rate={n}
          aria-label={t('{n} 星', { n })}
          title={t('设为 {n} 星', { n })}
          className={n <= value ? 'on' : ''}
          onClick={() => rate(n)}
        >
          <Star size={20} fill={n <= value ? 'currentColor' : 'none'} />
        </button>
      ))}
      <button
        disabled={disabled}
        data-rate="0"
        aria-label={t('清除星级')}
        title={t('清除星级 (反引号)')}
        onClick={() => rate(0)}
      >
        <X size={16} />
      </button>
    </div>
  )
}
export function ColorLabels({
  value,
  label,
  disabled,
}: {
  value?: string
  label: (name: string) => void
  disabled: boolean
}) {
  return (
    <div className="colors">
      {Object.entries(labels).map(([name, c]) => (
        <button
          key={name}
          disabled={disabled}
          data-label={name}
          aria-pressed={value === name}
          aria-label={caption(colorNames[name])}
          title={caption(colorNames[name])}
          onClick={() => label(name)}
        >
          <i style={{ background: c }}>{value === name && <Check />}</i>
        </button>
      ))}
      <button
        aria-label={t('清除色标')}
        title={t('清除色标')}
        data-label=""
        onClick={() => label('')}
        disabled={disabled}
      >
        <X />
      </button>
    </div>
  )
}

function useSize() {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const node = ref.current!
    const get = () => setSize({ w: node.clientWidth, h: node.clientHeight })
    get()
    const observer = new ResizeObserver(get)
    observer.observe(node)
    window.addEventListener('resize', get)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', get)
    }
  }, [])
  return { ref, ...size }
}
type Base = {
  album: Album
  order: number[]
  focus: number
  display: Display
  quality: Quality
  loading: Limits
}

function prefetch(album: number, hdr: boolean, plan: string) {
  const off = plan
    .split(',')
    .filter(Boolean)
    .map((item, i) => {
      const [id, edge] = item.split(':').map(Number)
      return request({ album, id, edge, hdr }, 5 + i / 32, () => {})
    })
  return () => off.forEach((fn) => fn())
}
type GridProps = Base & {
  rowsRef: Ref<Row[]>
  selected: number[]
  height: number
  setHeight: React.Dispatch<React.SetStateAction<number>>
  session: Session
  showNames: boolean
  hidden: boolean
  startDrag: (id: number, e: React.PointerEvent<HTMLDivElement>) => void
  choose: (id: number, e: MouseEvent) => void
  open: (id: number) => void
  menu: (id: number, e: MouseEvent) => void
  reset: () => void
  goTo: number
}

export function Grid({
  rowsRef,
  album,
  order,
  focus,
  selected,
  height,
  setHeight,
  session,
  quality,
  loading,
  display,
  showNames,
  hidden,
  choose,
  startDrag,
  open,
  menu,
  reset,
  goTo,
}: GridProps) {
  const { ref, w, h } = useSize()
  const [scrollTop, setTop] = useState(0)
  const [anchor, setAnchor] = useState<{ id: number; fraction: number; offset: number }>()
  const direction = useRef(1)
  const tuning = useSyncExternalStore(queue.subscribe, queue.snapshot)
  const motion = useRef({ time: 0, y: 0, timer: 0 })
  useEffect(() => {
    const sample = motion.current
    return () => {
      clearTimeout(sample.timer)
      sample.time = 0
      queue.scroll(0)
    }
  }, [hidden, loading.auto])
  const current = new Set(selected)
  const model = useMemo(
    () => layout(order, album.entries, w - 16, height, 5),
    [order, album.entries, w, height],
  )
  useImperativeHandle(rowsRef, () => model.rows, [model])
  useLayoutEffect(() => {
    if (hidden) return
    const el = ref.current!
    function wheel(e: WheelEvent) {
      if (!e.ctrlKey || !e.deltaY) return
      e.preventDefault()
      if (document.querySelector('dialog[open]')) return
      const rect = el.querySelector('.grid-content')?.getBoundingClientRect()
      if (rect) {
        const x = e.clientX - rect.left
        const y = e.clientY - rect.top
        const row = visibleRows(model.rows, y, 1).find((r) => r.y + r.h >= y)
        if (row) {
          const tile = row.tiles.find((t) => t.x + t.w >= x) ?? row.tiles.at(-1)!
          setAnchor({ id: tile.id, fraction: (y - row.y) / row.h, offset: y - el.scrollTop })
        }
      }
      const delta = wheelPixels(e.deltaY, e.deltaMode)
      setHeight((current) => gridWheelHeight(current, delta))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [hidden, model, ref, setHeight])

  // Reflow can move the photo many screens away. Virtualize its new row before painting.
  const anchoredRow = anchor && model.rows.find((r) => r.tiles.some((t) => t.id === anchor.id))
  const top =
    anchor && anchoredRow ? anchoredRow.y + anchoredRow.h * anchor.fraction - anchor.offset : scrollTop
  useLayoutEffect(() => {
    if (!anchor) return
    const el = ref.current!
    el.scrollTop = top
    setTop(el.scrollTop)
    setAnchor(undefined)
  }, [anchor, ref, top])
  const rows = visibleRows(model.rows, top, h, 1)
  const inView = rows
    .filter((r) => r.y + r.h >= top && r.y < top + h)
    .flatMap((r) => r.tiles.map((t) => t.id))
  const visible = inView.join(',')
  function trackScroll(y: number) {
    if (!hidden) pauseAssist()
    if (hidden || !loading.auto || !tuning.grid || !h) return
    const sample = motion.current
    const now = performance.now()
    const elapsed = now - sample.time
    // Estimate photos per second from a short interval, rather than reacting
    // to each wheel event or treating a single scrollbar jump as steady motion.
    if (sample.time && elapsed >= 100 && elapsed < 350) {
      queue.scroll((Math.abs(y - sample.y) * inView.length * 1000) / (h * elapsed))
    }
    if (!sample.time || elapsed >= 100) {
      sample.y = y
      sample.time = now
    }
    clearTimeout(sample.timer)
    sample.timer = window.setTimeout(() => {
      sample.time = 0
      queue.scroll(0)
    }, 350)
  }
  const dpr = window.devicePixelRatio
  const gridEdge = (width: number, height: number) =>
    Math.min(qualityEdge(quality, Math.max(width, height) * dpr) || 1620, 1620)
  const first = inView[0],
    last = inView.at(-1)
  const forward = direction.current
  const plan = useMemo(() => {
    if (hidden || !tuning.grid || first === undefined || last === undefined) return []
    const start = order.indexOf(first)
    const ahead = neighbors(order, start, start + inView.length - 1, forward, tuning.grid)
    // Budget at most half the LRU for speculative frames. Start with cheap
    // thumbnails, then refine the nearest rows at their actual display size.
    const bytes = display.hdr ? 8 : 4
    const thumb = 320 * 320 * bytes
    let budget = (loading.memory * 1024 * 1024) / 2
    const ids = ahead.slice(0, Math.floor(budget / thumb))
    budget -= ids.length * thumb
    const edges = new Map<number, number>()
    for (const row of visibleRows(model.rows, top, h, ids.length)) {
      for (const tile of row.tiles) edges.set(tile.id, gridEdge(tile.w, row.h))
    }
    const items: string[] = []
    const upgrades: string[] = []
    for (const id of ids) {
      items.push(id + ':320')
      const edge = edges.get(id) ?? 320
      if (edge > 320 && edge * edge * bytes <= budget) {
        budget -= edge * edge * bytes
        upgrades.push(id + ':' + edge)
      }
    }
    items.splice(Math.max(8, inView.length, tuning.thumbnailsFirst), 0, ...upgrades)
    return items
  }, [
    first,
    last,
    forward,
    model,
    loading.memory,
    tuning.grid,
    tuning.thumbnailsFirst,
    hidden,
    order,
    quality,
    display.hdr,
    dpr,
  ])
  const windowKey = plan.join(',')
  useEffect(() => {
    if (!hidden && visible)
      session.prioritize([...visible.split(',').map(Number), ...plan.map((v) => parseInt(v))])
  }, [session, visible, hidden, windowKey])
  useEffect(() => prefetch(album.id, display.hdr, windowKey), [album.id, display.hdr, windowKey])
  const nav = useRef(goTo - 1)
  useLayoutEffect(() => {
    if (hidden || !w || nav.current === goTo) return
    const row = model.rows.find((r) => r.tiles.some((t) => t.id === focus))
    if (!row) return
    nav.current = goTo
    const el = ref.current!
    if (row.y < el.scrollTop) el.scrollTop = Math.max(0, row.y - 2)
    else if (row.y + row.h + 16 > el.scrollTop + h) el.scrollTop = row.y + row.h + 16 - h
  }, [goTo, focus, model, hidden, h, w, ref])
  return (
    <div
      className="grid-scroll"
      data-multiple={selected.length > 1}
      data-parallel={tuning.parallel}
      data-prefetch={tuning.grid}
      ref={ref}
      aria-label={t('照片网格')}
      onScroll={(e) => {
        const next = e.currentTarget.scrollTop
        if (next !== top) direction.current = Math.sign(next - top)
        trackScroll(next)
        setTop(next)
      }}
    >
      {order.length ? (
        <div className="grid-content" style={{ height: model.height }}>
          {!hidden &&
            rows.flatMap((row) =>
              row.tiles.map(({ id, x, w: width }) => {
                const photo = album.entries[id],
                  onView = row.y + row.h >= top && row.y < top + h
                // Original resolution is reserved for the viewer. A grid never requests
                // a source-sized 45 MP buffer per visible cell.
                const edge = gridEdge(width, row.h)
                return (
                  <div
                    key={id}
                    role="option"
                    aria-selected={current.has(id)}
                    data-index={id}
                    title={photo.name}
                    data-image={photo.image}
                    data-format={photo.raw ? 'RAW' : photo.backend}
                    className={'tile' + (id === focus ? ' focused' : '')}
                    style={{ width, height: row.h, left: x, top: row.y }}
                    onPointerDown={(e) => startDrag(id, e)}
                    onClick={(e) => choose(id, e)}
                    onDoubleClick={() => open(id)}
                    onContextMenu={(e) => menu(id, e)}
                  >
                    {(onView || plan.includes(id + ':320')) && (
                      <Picture
                        album={album.id}
                        id={id}
                        edge={onView || plan.includes(id + ':' + edge) ? edge : 320}
                        display={display}
                        priority={onView ? (id === focus ? 0 : 1) : 4}
                        transform={photo.transform}
                      />
                    )}
                    <div
                      className={
                        'overlay' +
                        (showNames || !photo.image || photo.raw || current.has(id) ? ' always' : '')
                      }
                    >
                      <span>{photo.name}</span>
                    </div>
                    {!!photo.rating && (
                      <div className="tile-rating">
                        {Array.from({ length: photo.rating }, (_, n) => (
                          <Star key={n} size={12} fill="currentColor" />
                        ))}
                      </div>
                    )}
                    {photo.label && (
                      <span
                        className="swatch"
                        title={photo.label}
                        style={{ background: labels[photo.label] ?? 'var(--pink)' }}
                      />
                    )}
                    {photo.problem && (
                      <span className="conflict" title={errorText(photo.problem)}>
                        !
                      </span>
                    )}
                  </div>
                )
              }),
            )}
        </div>
      ) : (
        <div className="empty centered">
          <ImageIcon size={34} />
          <h3>{album.entries.length ? t('没有符合条件的文件') : t('文件夹为空')}</h3>
          {album.entries.length > 0 && (
            <button className="button" onClick={reset}>
              <SlidersHorizontal />
              {t('清除筛选')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function WriteProgress({ done, total }: NonNullable<Session['writeProgress']>) {
  const label = t('写入中 {done} / {total}', { done, total })
  return (
    <span className="write-progress" data-action="writing">
      <progress aria-label={label} value={done} max={total} />
      {label}
    </span>
  )
}

type LoupeProps = Base & {
  tone: LoupeTone
  recognized: boolean
  wheel: WheelMode | null
  setWheel: (value: WheelMode) => void
  label: (name: string) => void
  editable: boolean
  active?: Applied
  progress: Session['writeProgress']
  failed: number
  errors: () => void
  change: (dir: number) => void
  exit: () => void
  rate: (n: number) => void
  photo: Photo
  showMenu: (e: MouseEvent) => void
}
export function Loupe({
  tone,
  active,
  recognized,
  wheel,
  setWheel,
  label,
  editable,
  progress,
  failed,
  errors,
  album,
  order,
  focus,
  display,
  quality,
  loading,
  change,
  exit,
  rate,
  photo,
  showMenu,
}: LoupeProps) {
  const { ref, w, h } = useSize()
  const size = sizeOf(photo)
  const turn = photo.transform ?? 0
  const dpr = window.devicePixelRatio
  const width = size.width ?? 0,
    height = size.height ?? 0
  const zoom = useZoom([album.id, focus, turn].join('/'), width, height, w, h, dpr, turn, wheel, change)
  const source = useMemo(
    () =>
      photo.width && photo.height
        ? {
            width: photo.width,
            height: photo.height,
            zoomed: zoom.scale !== null,
            crop: zoom.crop,
          }
        : undefined,
    [photo.width, photo.height, zoom.scale, zoom.crop],
  )
  const fitted = width && height ? Math.min(w / width, h / height) * Math.max(width, height) : Math.max(w, h)
  const edge = qualityEdge(quality, fitted * dpr, true)
  const idx = order.indexOf(focus)
  const lastIndex = useRef(idx)
  const direction = useRef(1)
  useLayoutEffect(() => {
    if (lastIndex.current !== idx) direction.current = Math.sign(idx - lastIndex.current)
    lastIndex.current = idx
  }, [idx])
  const nextEdge = edge > 0 && edge <= 1620 ? edge : 1620
  const perFrame = nextEdge * nextEdge * (display.hdr ? 8 : 4)
  const tuning = useSyncExternalStore(queue.subscribe, queue.snapshot)
  const depth = Math.min(tuning.loupe, Math.floor((loading.memory * 1024 * 1024) / 2 / perFrame))
  const plan = neighbors(order, idx, idx, Math.sign(idx - lastIndex.current) || direction.current, depth)
    .map((id) => id + ':' + nextEdge)
    .join(',')
  useEffect(() => prefetch(album.id, display.hdr, plan), [album.id, display.hdr, plan])
  return (
    <div className="loupe" data-loupe-tone={tone.id} data-zoom={zoom.scale !== null}>
      <div ref={ref} className="lightbox" onContextMenu={showMenu} onDoubleClick={exit}>
        <div ref={zoom.stage} className="image-stage">
          <div ref={zoom.plane} className="zoom-plane">
            {w > 0 && h > 0 && (
              <Picture
                key={focus}
                album={album.id}
                id={focus}
                edge={edge}
                source={source}
                transform={turn}
                display={display}
                priority={0}
              />
            )}
          </div>
        </div>
      </div>
      <div className="loupe-controls">
        <div className="loupe-file">
          <span className="filename" title={photo.name}>
            {photo.name}
          </span>
          <span>
            {idx + 1} / {order.length}
          </span>
        </div>
        <div className="loupe-marks">
          <Stars value={photo.rating} rate={rate} disabled={!editable} />
          <i className="divider" />
          <ColorLabels value={photo.label} label={label} disabled={!editable} />
        </div>
        <div className="loupe-status">
          {progress && <WriteProgress {...progress} />}
          {!!failed && (
            <button className="warning" onClick={errors}>
              {t('{n} 项待确认', { n: failed })}
            </button>
          )}
          <AssistStatus active={active} recognized={recognized} />
          <span>{display.hdr ? 'HDR' : 'SDR'}</span>
          <button
            className="button zoom-state"
            data-action="zoom"
            disabled={!source}
            title={zoom.scale === null ? '100%' : t('适合')}
            onClick={zoom.toggle}
          >
            {zoom.scale === null ? <Scan /> : <ScanSearch />}
            {zoom.scale === null ? t('适合') : Math.round(zoom.scale * 100) + '%'}
          </button>
          <button className="icon" aria-label={t('返回网格')} onClick={exit}>
            <X />
          </button>
        </div>
      </div>
      {zoom.prompt && (
        <WheelDialog
          close={(value) => {
            if (value) setWheel(value)
            zoom.choose(value)
          }}
        />
      )}
    </div>
  )
}
