import { t, errorText } from './i18n'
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
import {
  Star,
  Image as ImageIcon,
  X,
  ChevronLeft,
  ChevronRight,
  Scan,
  ScanSearch,
  SlidersHorizontal,
} from 'lucide-react'
import {
  layout,
  labels,
  sourcePoint,
  sizeOf,
  visibleRows,
  qualityEdge,
  cropAt,
  type Album,
  type Quality,
  type Photo,
  type Row,
} from './model'
import { Picture, type Display } from './Picture'
import { request } from './pixels'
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
function useSize() {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const node = ref.current!
    const get = () => setSize({ w: node.clientWidth, h: node.clientHeight })
    get()
    const observer = new ResizeObserver(get)
    observer.observe(node)
    return () => observer.disconnect()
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
  const [top, setTop] = useState(0)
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
  const rows = visibleRows(model.rows, top, h, 1)
  const inView = rows
    .filter((r) => r.y + r.h >= top && r.y < top + h)
    .flatMap((r) => r.tiles.map((t) => t.id))
  const visible = inView.join(',')
  function trackScroll(y: number) {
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

type LoupeProps = Base & {
  pending: number
  failed: number
  errors: () => void
  change: (dir: number) => void
  exit: () => void
  rate: (n: number) => void
  photo: Photo
  showMenu: (e: MouseEvent) => void
}
export function Loupe({
  pending,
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
  const [zoom, setZoom] = useState(false)
  const [center, move] = useState({ fx: 0.5, fy: 0.5 })
  const size = sizeOf(photo)
  const width = size.width || 3,
    height = size.height || 2
  const turn = photo.transform ?? 0
  const scale = Math.min(w / width, h / height)
  const dpr = window.devicePixelRatio
  const region =
    zoom && photo.width ? cropAt(width, height, w * dpr, h * dpr, center.fx, center.fy) : undefined
  const point = sourcePoint(turn, center.fx, center.fy)
  const crop = region
    ? cropAt(
        photo.width!,
        photo.height!,
        turn % 2 ? region.height : region.width,
        turn % 2 ? region.width : region.height,
        point.x,
        point.y,
      )
    : undefined
  const edge = crop ? 0 : qualityEdge(quality, Math.max(width, height) * scale * dpr, true)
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
  const drag = useRef<{ x: number; y: number; fx: number; fy: number; moved: boolean } | null>(null)
  return (
    <div className="loupe" data-zoom={!!crop}>
      <div
        ref={ref}
        className="lightbox"
        onContextMenu={showMenu}
        onDoubleClick={(e) => {
          if (!(e.target as Element).closest('button')) exit()
        }}
        onWheel={(e) => {
          if (Math.abs(e.deltaY) >= 20) change(Math.sign(e.deltaY))
        }}
      >
        {w > 0 && h > 0 && (
          <div
            className="image-stage"
            style={{
              width: region ? region.width / dpr : width * scale,
              height: region ? region.height / dpr : height * scale,
              cursor: crop ? 'grab' : 'zoom-in',
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return
              e.currentTarget.setPointerCapture(e.pointerId)
              drag.current = {
                x: e.clientX,
                y: e.clientY,
                fx: region ? (region.x + region.width / 2) / width : center.fx,
                fy: region ? (region.y + region.height / 2) / height : center.fy,
                moved: false,
              }
            }}
            onPointerMove={(e) => {
              const p = drag.current
              if (!p || !crop) return
              if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 3) p.moved = true
              if (p.moved)
                move({
                  fx: p.fx - ((e.clientX - p.x) * dpr) / width,
                  fy: p.fy - ((e.clientY - p.y) * dpr) / height,
                })
            }}
            onPointerUp={(e) => {
              const p = drag.current
              drag.current = null
              if (!p || p.moved) return
              if (!crop) {
                const b = e.currentTarget.getBoundingClientRect()
                move({ fx: (e.clientX - b.left) / b.width, fy: (e.clientY - b.top) / b.height })
              }
              setZoom(!zoom)
            }}
            onPointerCancel={() => {
              drag.current = null
            }}
          >
            <Picture
              key={focus}
              album={album.id}
              id={focus}
              edge={edge}
              crop={crop}
              transform={turn}
              display={display}
              priority={0}
            />
          </div>
        )}
        <button
          className="float back"
          aria-label={t('上一张')}
          onClick={() => change(-1)}
          disabled={idx <= 0}
        >
          <ChevronLeft />
        </button>
        <button
          className="float next"
          aria-label={t('下一张')}
          onClick={() => change(1)}
          disabled={idx === order.length - 1}
        >
          <ChevronRight />
        </button>
      </div>
      <div className="loupe-controls">
        <span className="filename">{photo.name}</span>
        <span>
          {idx + 1} / {order.length}
        </span>
        <span className="spacer" />
        <Stars value={photo.rating} rate={rate} disabled={!photo.image} />
        <span className="spacer" />
        {!!pending && <span>{t('写入中 {n}', { n: pending })}</span>}
        {!!failed && (
          <button className="warning" onClick={errors}>
            {t('{n} 项待确认', { n: failed })}
          </button>
        )}
        <span>{display.hdr ? 'HDR' : 'SDR'}</span>
        <button
          className="button"
          disabled={!photo.width}
          onClick={() => {
            move({ fx: 0.5, fy: 0.5 })
            setZoom(!zoom)
          }}
        >
          {zoom ? <Scan /> : <ScanSearch />}
          {zoom ? t('适屏') : '100%'}
        </button>
        <button className="icon" aria-label={t('返回网格')} onClick={exit}>
          <X />
        </button>
      </div>
    </div>
  )
}
