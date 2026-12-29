import { t, errorText, useLanguage } from './i18n'
import { useLayoutEffect, useRef, useState, memo } from 'react'
import { ImageOff } from 'lucide-react'
import { cached, paint, request, type Frame, type Spec } from './pixels'
import type { Crop } from './model'

export type Display = { hdr: boolean; white: number }
type PictureProps = {
  album: number
  id: number
  edge: number
  display: Display
  crop?: Crop
  priority?: number
  transform?: number
}
export const Picture = memo(function Picture({
  album,
  id,
  edge,
  display,
  crop,
  priority = 1,
  transform = 0,
}: PictureProps) {
  useLanguage()
  const box = useRef<HTMLDivElement>(null)
  const painted = useRef('')
  const [error, setError] = useState('')
  const [fallback, setFallback] = useState(false)
  const [busy, setBusy] = useState(true)
  const { hdr, white } = display
  const x = crop?.x,
    y = crop?.y,
    cw = crop?.width,
    ch = crop?.height
  useLayoutEffect(() => {
    const target = box.current!
    // Crossing the viewport raises a tile's priority. Retain an already
    // painted preview instead of briefly resetting it to the loading state.
    const signature = [album, id, hdr, white, edge, x, y, cw, ch].join('/')
    if (painted.current === signature) return
    painted.current = ''
    let current = true,
      version = 0
    const clean: (() => void)[] = []
    let shown = false,
      finalStarted = false
    setError('')
    setBusy(true)
    setFallback(false)
    const roi = cw && ch ? { x: x!, y: y!, width: cw, height: ch } : undefined
    const full: Spec = { album, id, edge, hdr, crop: roi }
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
      const canvas = document.createElement('canvas')
      try {
        await paint(canvas, result, white)
        if (!current || version !== stamp) return
        canvas.dataset.backend = String(result.backend)
        canvas.dataset.mode = result.hdr ? 'hdr' : 'sdr'
        canvas.dataset.edge = String(spec.edge)
        target.replaceChildren(canvas)
        shown = true
        setFallback(hdr && !result.hdr && result.backend < 0xfffffffe)
        if (isFinal) {
          painted.current = signature
          setBusy(false)
        }
      } catch (e) {
        if (!current || version !== stamp) return
        if (spec.hdr) {
          const s = { ...spec, hdr: false }
          clean.push(request(s, priority, (r) => void receive(r, isFinal, s)))
        } else {
          setError(String(e))
          setBusy(false)
        }
      }
    }
    function load(spec: Spec, prio: number, final: boolean) {
      clean.push(request(spec, prio, (r) => void receive(r, final, spec)))
    }
    const known = cached(full)
    if (!known && edge !== 320 && !roi && !shown) {
      if ((edge === 0 || edge > 1620) && cached(mid)) load(mid, priority, false)
      else load(thumb, priority, false)
    }
    if (!known && !roi && (edge === 0 || edge > 1620) && !cached(mid)) load(mid, priority + 1, false)
    const wait = known || edge === 320 ? 0 : roi ? 30 : edge === 0 || edge > 1620 ? 300 : 70
    const timer = wait ? window.setTimeout(() => load(full, priority + 1, true), wait) : 0
    if (!wait) load(full, priority, true)
    return () => {
      current = false
      clearTimeout(timer)
      clean.forEach((fn) => fn())
    }
  }, [album, id, hdr, white, edge, x, y, cw, ch, priority])
  return (
    <div className="picture" data-id={id} data-state={error ? 'error' : busy ? 'loading' : 'ready'}>
      <div
        className="raster"
        ref={box}
        style={
          transform
            ? {
                transform:
                  'rotate(' + (transform % 4) * 90 + 'deg) scaleX(' + (transform >= 4 ? -1 : 1) + ')',
                ...(transform % 2 ? { width: '100cqh', height: '100cqw', inset: 'auto' } : {}),
              }
            : undefined
        }
      />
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
