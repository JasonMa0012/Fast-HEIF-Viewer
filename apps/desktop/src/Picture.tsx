import { t, errorText, useLanguage } from './i18n'
import { useLayoutEffect, useRef, useState, memo } from 'react'
import { Aperture, ImageOff } from 'lucide-react'
import type { Assist } from './canon'
import { cached, paint, request, requestCanon, type Frame, type Spec } from './pixels'
import type { Crop } from './model'

export type Applied = {
  album: number
  id: number
  type: number
  peak: number
  device: string
  optimized: boolean
  automatic: boolean
}
export type Display = {
  hdr: boolean
  white: number
  assist?: Assist
  report: (status?: Applied) => void
}

export function AssistStatus({ active, recognized }: { active?: Applied; recognized?: boolean }) {
  if (!active && !recognized) return null
  const curve = active ? 'Type ' + active.type + ' · ' + active.peak : ''
  const status = [
    t('佳能 HDR 查看帮助'),
    ...(active ? [curve, t(active.optimized ? '已优化' : '准确'), active.device] : [t('未应用')]),
  ].join(' · ')
  const title = active
    ? [
        status,
        t('通过色调映射将 HDR PQ 转为 SDR 预览，使色彩匹配佳能机内 HDR 查看帮助。'),
        t('原片未改变，在其他软件中打开时色彩可能不同。'),
        t('右键照片，选择「格式转换…」并导出为 SDR，即可将预览色彩固定到副本中。'),
        ...(!active.automatic ? [t('导出使用自动优化，可能与手动预览设置不同。')] : []),
      ].join('\n')
    : status
  return (
    <span className="assist-status" data-va={active ? 'active' : 'idle'} title={title} aria-label={title}>
      <span className="va-badge">
        <Aperture />
        Canon V.A
      </span>
      {active && <span data-canon-active={active.type}>{curve}</span>}
    </span>
  )
}

async function frameCanvas(result: Frame, edge: number, white: number, assist?: Assist) {
  const canvas = document.createElement('canvas')
  await paint(canvas, result, white)
  canvas.dataset.backend = String(result.backend)
  canvas.dataset.mode = result.hdr ? 'hdr' : 'sdr'
  canvas.dataset.edge = String(edge)
  if (result.assist) {
    const { type, peak, lanes, device } = result.assist
    canvas.dataset.assist = assist?.options.optimized ? 'optimized' : 'accurate'
    canvas.dataset.type = String(type)
    canvas.dataset.peak = String(peak)
    canvas.dataset.device = device ? 'D3D11' : 'CPU × ' + lanes
  }
  return canvas
}

type DetailSource = { width: number; height: number; zoomed: boolean; crop?: Crop }

// Keep the last successful patch in source coordinates. During a gesture it
// follows the fitted image, which remains visible beyond the patch boundaries.
function Detail({
  album,
  id,
  source,
  display,
  converted,
}: {
  album: number
  id: number
  source: DetailSource
  display: Display
  converted: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { width, height, crop } = source
  const { white, hdr } = display
  const assist = converted ? display.assist : undefined
  useLayoutEffect(() => {
    if (!crop) return
    const target = ref.current!
    let live = true
    const spec = { album, id, edge: 0, hdr: hdr && !assist, crop }
    let retry: (() => void) | undefined
    async function accept(frame: Frame | Error) {
      if (
        !live ||
        frame instanceof Error ||
        frame.width !== spec.crop.width ||
        frame.height !== spec.crop.height
      )
        return
      try {
        const canvas = await frameCanvas(frame, 0, white, assist)
        if (!live) return
        const region = spec.crop
        canvas.style.left = (100 * region.x) / width + '%'
        canvas.style.top = (100 * region.y) / height + '%'
        canvas.style.width = (100 * region.width) / width + '%'
        canvas.style.height = (100 * region.height) / height + '%'
        target.replaceChildren(canvas)
      } catch {
        if (live && frame.hdr) retry = request({ ...spec, hdr: false }, 0, accept)
      }
    }
    const cancel = assist ? requestCanon(spec, assist, 0, accept) : request(spec, 0, accept)
    return () => {
      live = false
      cancel()
      retry?.()
    }
  }, [album, id, width, height, crop, white, hdr, assist])
  return <div className="detail" ref={ref} />
}

type PictureProps = {
  album: number
  id: number
  edge: number
  display: Display
  source?: DetailSource
  priority?: number
  transform?: number
}
export const Picture = memo(function Picture({
  album,
  id,
  edge,
  display,
  source,
  priority = 1,
  transform = 0,
}: PictureProps) {
  useLanguage()
  const box = useRef<HTMLDivElement>(null)
  const painted = useRef('')
  const [error, setError] = useState('')
  const [fallback, setFallback] = useState(false)
  const [busy, setBusy] = useState(true)
  const [active, setActive] = useState<Applied>()
  const { hdr, white, report } = display
  // The selected tile can change without a new paint. Report only the
  // conversion actually visible, including on cache hits and in the loupe.
  useLayoutEffect(() => {
    if (priority !== 0 || !active) return
    report(active)
    return () => report()
  }, [active, priority, report])
  const assist = priority < 3 ? display.assist : undefined
  const [checking, setChecking] = useState(false)
  const loupe = !!source
  useLayoutEffect(() => {
    const target = box.current!
    if (loupe) setChecking(false)
    // Crossing the viewport raises a tile's priority. Retain an already
    // painted preview instead of briefly resetting it to the loading state.
    const base = [album, id, hdr, white, edge].join('/')
    const signature = display.assist ? base + '/' + JSON.stringify(display.assist) : base
    if (painted.current === signature) return
    // Reuse the existing canvas on viewport/setting changes. WIC and other
    // plug-ins never need repainting just because Canon options changed.
    const reuse = painted.current === base
    if (reuse && (!assist || target.querySelector('canvas')?.dataset.backend !== String(assist.backend)))
      return
    if (!reuse) painted.current = ''
    let current = true,
      version = 0
    const clean: (() => void)[] = []
    let shown = false,
      finalStarted = false
    setError('')
    if (!reuse) {
      setBusy(true)
      setFallback(false)
    }
    const full: Spec = { album, id, edge, hdr }
    const thumb: Spec = { album, id, edge: 320, hdr }
    const mid: Spec = { album, id, edge: 1620, hdr }
    const receive = async (result: Frame | Error, isFinal: boolean, spec: Spec) => {
      if (!current || (!isFinal && finalStarted)) return
      if (result instanceof Error) {
        if (isFinal) {
          setError(result.message)
          setBusy(false)
        }
        return
      }
      if (isFinal) finalStarted = true
      const stamp = ++version
      try {
        const canvas = await frameCanvas(result, spec.edge, white, assist)
        if (!current || version !== stamp) return
        target.replaceChildren(canvas)
        setActive(
          result.assist
            ? {
                album,
                id,
                type: result.assist.type,
                peak: result.assist.peak,
                device: canvas.dataset.device!,
                optimized: !!assist?.options.optimized,
                automatic: !!assist?.options.optimized && !assist.options.camera && !assist.options.type,
              }
            : undefined,
        )
        shown = true
        setFallback(!result.assist && hdr && !result.hdr && result.backend < 0xfffffffe)
        if (isFinal) {
          setBusy(false)
          painted.current = result.assist ? signature : base
          if (assist && !result.assist && result.backend === assist.backend) enhance(spec, assist, stamp)
        }
      } catch (e) {
        if (!current || version !== stamp || result.assist) return
        if (spec.hdr) {
          const s = { ...spec, hdr: false }
          clean.push(request(s, priority, (r) => void receive(r, isFinal, s)))
        } else {
          setError(String(e))
          setBusy(false)
        }
      }
    }
    function enhance(spec: Spec, policy: Assist, stamp: number) {
      if (loupe) setChecking(true)
      clean.push(
        requestCanon(
          spec,
          policy,
          priority,
          (frame) => {
            if (current && version === stamp) void receive(frame, true, { ...spec, hdr: false })
          },
          () => {
            if (loupe && current) setChecking(false)
          },
        ),
      )
    }
    function load(spec: Spec, prio: number, final: boolean) {
      clean.push(request(spec, prio, (r) => void receive(r, final, spec)))
    }
    if (reuse && assist) {
      enhance(full, assist, version)
      return () => {
        current = false
        clean.forEach((fn) => fn())
      }
    }
    const known = cached(full)
    if (!known && edge !== 320 && !shown) {
      if ((edge === 0 || edge > 1620) && cached(mid)) load(mid, priority, false)
      else load(thumb, priority, false)
    }
    if (!known && (edge === 0 || edge > 1620) && !cached(mid)) load(mid, priority + 1, false)
    const wait = known || edge === 320 ? 0 : edge === 0 || edge > 1620 ? 300 : 70
    const timer = wait ? window.setTimeout(() => load(full, priority + 1, true), wait) : 0
    if (!wait) load(full, priority, true)
    return () => {
      current = false
      clearTimeout(timer)
      clean.forEach((fn) => fn())
    }
  }, [album, id, hdr, white, edge, loupe, priority, assist, display.assist])
  return (
    <div className="picture" data-id={id} data-state={error ? 'error' : busy ? 'loading' : 'ready'}>
      <div
        className="raster"
        style={
          transform
            ? {
                transform:
                  'rotate(' + (transform % 4) * 90 + 'deg) scaleX(' + (transform >= 4 ? -1 : 1) + ')',
                ...(transform % 2 ? { width: '100cqh', height: '100cqw', inset: 'auto' } : {}),
              }
            : undefined
        }
      >
        <div className="base" ref={box} />
        {source?.zoomed && edge !== 0 && !busy && !checking && (
          <Detail
            key={[album, id, hdr, white, !!active].join('/')}
            album={album}
            id={id}
            source={source}
            display={display}
            converted={!!active}
          />
        )}
      </div>
      {error ? (
        <span className="pixel-error" title={errorText(error)}>
          <ImageOff size={18} />
          {t('预览失败')}
        </span>
      ) : busy ? (
        <span className="busy-dot" />
      ) : null}
      {fallback && (
        <span className="sdr-fallback" title={t('该图或显示环境未提供 HDR 输出')}>
          SDR
        </span>
      )}
    </div>
  )
})
