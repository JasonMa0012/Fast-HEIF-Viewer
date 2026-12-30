import { useLayoutEffect, useRef, useState } from 'react'
import type { Crop } from './model'
import {
  anchored,
  detailRegion,
  fit,
  place,
  wheelPixels,
  wheelScale,
  type Bounds,
  type Pose,
  type WheelMode,
  type WheelStep,
} from './zoom'

type Controls = {
  toggle: () => void
  apply: (action: WheelMode, step: WheelStep) => void
}

// The fitted picture and the native-resolution patch share a compositor layer.
// Pointer motion never changes a React layout or starts a decoder job.
export function useZoom(
  identity: string,
  width: number,
  height: number,
  w: number,
  h: number,
  dpr: number,
  turn: number,
  mode: WheelMode | null,
  change: (step: number) => void,
) {
  const stage = useRef<HTMLDivElement>(null)
  const plane = useRef<HTMLDivElement>(null)
  const controls = useRef<Controls | null>(null)
  const [scale, setScale] = useState<number | null>(null)
  const [crop, setCrop] = useState<Crop>()
  const [prompt, ask] = useState<WheelStep>()
  const latest = useRef({ mode, change })
  useLayoutEffect(() => {
    latest.current = { mode, change }
  }, [mode, change])
  const previous = useRef<{ identity: string; bounds: Bounds; pose: Pose } | null>(null)

  useLayoutEffect(() => {
    if (!stage.current || !plane.current || !w || !h) return
    const host = stage.current,
      layer = plane.current
    // Clear the old transform on every file. Shell-only items still support paging.
    const measurable = width > 0 && height > 0
    const b = {
      width: width || Math.round(w * dpr),
      height: height || Math.round(h * dpr),
      w: Math.round(w * dpr),
      h: Math.round(h * dpr),
    }
    const fitted = fit(b)
    let current = fitted,
      goal = fitted
    const last = previous.current
    if (last?.identity === identity && last.pose.scale !== fit(last.bounds).scale) {
      // A change in window or toolbar size must not reset the point of interest.
      const { pose, bounds } = last
      const zoom = Math.max(Math.min(fitted.scale, 0.05), pose.scale)
      current = goal = place(
        b,
        zoom,
        b.w / 2 - ((bounds.w / 2 - pose.x) * zoom) / pose.scale,
        b.h / 2 - ((bounds.h / 2 - pose.y) * zoom) / pose.scale,
      )
    }
    let raf = 0,
      idle = 0
    let drag: { id: number; x: number; y: number; origin: Pose; moved: boolean } | undefined
    let wheelSum = 0,
      lastWheel = 0
    const render = (pose: Pose) => {
      current = pose
      layer.style.transform =
        'translate3d(' +
        pose.x / dpr +
        'px,' +
        pose.y / dpr +
        'px,0) scale(' +
        pose.scale / fitted.scale +
        ')'
    }
    function status() {
      const normal = goal.scale === fitted.scale
      setScale(normal ? null : goal.scale)
      host.style.cursor = !measurable ? 'default' : normal ? 'zoom-in' : 'grab'
    }
    function interrupt() {
      cancelAnimationFrame(raf)
      clearTimeout(idle)
      setCrop(undefined)
    }
    function settle() {
      if (current.scale === fitted.scale) return
      idle = window.setTimeout(() => setCrop(detailRegion(b, current, turn)), 95)
    }
    function animate(to: Pose) {
      interrupt()
      goal = to
      status()
      const from = current,
        start = performance.now()
      const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 155
      const tick = (time: number) => {
        // Wheel events can arrive just before the frame callback with a
        // timestamp newer than its frame. Advance even on continuous input.
        const progress = duration ? Math.max(0.055, (time - start) / duration) : 1
        if (progress >= 1) {
          render(to)
          settle()
          return
        }
        const f = 1 - (1 - progress) ** 3
        render({
          x: from.x + (to.x - from.x) * f,
          y: from.y + (to.y - from.y) * f,
          scale: from.scale + (to.scale - from.scale) * f,
        })
        raf = requestAnimationFrame(tick)
      }
      raf = requestAnimationFrame(tick)
    }
    function toggle(x = b.w / 2, y = b.h / 2) {
      animate(goal.scale !== fitted.scale ? fitted : anchored(b, fitted, fitted.scale === 1 ? 2 : 1, x, y))
    }
    function apply(action: WheelMode, step: WheelStep) {
      if (action === 'page') {
        const now = performance.now()
        if (now - lastWheel > 200 || Math.sign(wheelSum) !== Math.sign(step.delta)) wheelSum = 0
        lastWheel = now
        wheelSum += step.delta
        if (Math.abs(step.delta) >= 20 || Math.abs(wheelSum) >= 60) {
          latest.current.change(Math.sign(wheelSum))
          wheelSum = 0
        }
      } else if (measurable) {
        const scale = wheelScale(b, goal.scale, step.delta)
        if (scale !== goal.scale)
          animate(scale === fitted.scale ? fitted : anchored(b, goal, scale, step.x, step.y))
      }
    }
    function wheel(e: WheelEvent) {
      if (!e.deltaY) return
      e.preventDefault()
      if (drag || document.querySelector('dialog[open]')) return
      const rect = host.getBoundingClientRect()
      const step = {
        x: (e.clientX - rect.left) * dpr,
        y: (e.clientY - rect.top) * dpr,
        delta: wheelPixels(e.deltaY, e.deltaMode),
      }
      if (latest.current.mode) apply(latest.current.mode, step)
      else ask(step)
    }
    function down(e: PointerEvent) {
      if (!measurable || e.button !== 0 || drag || !e.isPrimary) return
      host.setPointerCapture(e.pointerId)
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, origin: current, moved: false }
    }
    function move(e: PointerEvent) {
      if (!drag || e.pointerId !== drag.id) return
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y
      if (!drag.moved) {
        if (Math.hypot(dx, dy) < 3) return
        drag.moved = true
        if (goal.scale === fitted.scale) return
        interrupt()
        // A drag can begin before the click zoom has finished.
        if (drag.origin.scale !== goal.scale) drag.origin = goal
        host.style.cursor = 'grabbing'
      }
      if (goal.scale === fitted.scale) return
      const p = drag.origin
      goal = place(b, p.scale, p.x + dx * dpr, p.y + dy * dpr)
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => render(goal))
    }
    function up(e: PointerEvent) {
      if (!drag || e.pointerId !== drag.id) return
      const click = !drag.moved && e.type === 'pointerup'
      const moved = drag.moved
      drag = undefined
      if (click) {
        const rect = host.getBoundingClientRect()
        toggle((e.clientX - rect.left) * dpr, (e.clientY - rect.top) * dpr)
      } else if (moved && goal.scale !== fitted.scale) {
        cancelAnimationFrame(raf)
        render(goal)
        status()
        settle()
      }
    }
    controls.current = { toggle, apply }
    layer.style.width = (b.width * fitted.scale) / dpr + 'px'
    layer.style.height = (b.height * fitted.scale) / dpr + 'px'
    render(current)
    status()
    setCrop(undefined)
    settle()
    host.addEventListener('pointerdown', down)
    host.addEventListener('pointermove', move)
    host.addEventListener('pointerup', up)
    host.addEventListener('pointercancel', up)
    host.addEventListener('lostpointercapture', up)
    host.addEventListener('wheel', wheel, { passive: false })
    return () => {
      previous.current = { identity, bounds: b, pose: goal }
      controls.current = null
      clearTimeout(idle)
      cancelAnimationFrame(raf)
      host.removeEventListener('pointerdown', down)
      host.removeEventListener('pointermove', move)
      host.removeEventListener('pointerup', up)
      host.removeEventListener('pointercancel', up)
      host.removeEventListener('lostpointercapture', up)
      host.removeEventListener('wheel', wheel)
    }
  }, [identity, width, height, w, h, dpr, turn])
  return {
    stage,
    plane,
    scale,
    crop,
    prompt,
    toggle: () => controls.current?.toggle(),
    choose: (mode?: WheelMode) => {
      if (prompt && mode === 'page') latest.current.change(Math.sign(prompt.delta))
      else if (prompt && mode) controls.current?.apply(mode, prompt)
      ask(undefined)
    },
  }
}
