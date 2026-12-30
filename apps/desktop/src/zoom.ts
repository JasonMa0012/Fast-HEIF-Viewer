import { cropAt, sourcePoint, type Crop } from './model.ts'

export type WheelMode = 'zoom' | 'page'
export type WheelStep = { x: number; y: number; delta: number }
export type Bounds = { w: number; h: number; width: number; height: number }
export type Pose = { x: number; y: number; scale: number }

// All geometry uses physical display pixels. UI zoom is included in devicePixelRatio.
export function fitScale(b: Bounds) {
  return Math.min(b.w / b.width, b.h / b.height)
}

export function place(b: Bounds, scale: number, x: number, y: number): Pose {
  const clamp = (p: number, room: number) => {
    const value = room >= 0 ? room / 2 : Math.min(0, Math.max(room, p))
    return scale === 1 ? Math.round(value) : value
  }
  return { scale, x: clamp(x, b.w - b.width * scale), y: clamp(y, b.h - b.height * scale) }
}

export function fit(b: Bounds) {
  return place(b, fitScale(b), 0, 0)
}

// Keep the source pixel beneath the cursor until a photo edge reaches the viewport.
export function anchored(b: Bounds, from: Pose, scale: number, x: number, y: number) {
  const ratio = scale / from.scale
  return place(b, scale, x - (x - from.x) * ratio, y - (y - from.y) * ratio)
}

export function wheelScale(b: Bounds, current: number, delta: number) {
  const fit = fitScale(b)
  const next = current * 1.25 ** Math.max(-3, Math.min(3, -delta / 100))
  const stops = [Math.min(1, fit), Math.max(1, fit)]
  if (delta > 0) stops.reverse()
  for (const stop of stops)
    if ((current < stop && next >= stop) || (current > stop && next <= stop)) return stop
  return Math.min(Math.max(8, fit), Math.max(Math.min(0.05, fit), next))
}

// Convert the visible display rectangle to unrotated source coordinates.
// Keep a small border for panning and bound the cost of intermediate zoom levels.
export function detailRegion(b: Bounds, p: Pose, turn: number, margin = 128): Crop | undefined {
  const x = Math.max(0, Math.floor(-p.x / p.scale) - margin)
  const y = Math.max(0, Math.floor(-p.y / p.scale) - margin)
  const w = Math.min(b.width, Math.ceil((b.w - p.x) / p.scale) + margin) - x
  const h = Math.min(b.height, Math.ceil((b.h - p.y) / p.scale) + margin) - y
  if (w * h > Math.min(64_000_000, Math.max(12_000_000, b.w * b.h * 1.5))) return
  const point = sourcePoint(turn, (x + w / 2) / b.width, (y + h / 2) / b.height)
  return turn & 1
    ? cropAt(b.height, b.width, h, w, point.x, point.y)
    : cropAt(b.width, b.height, w, h, point.x, point.y)
}

export function wheelPixels(delta: number, mode: number) {
  return mode === 1 ? delta * 32 : mode === 2 ? Math.sign(delta) * 100 : delta
}

export const gridHeightRange = { min: 100, max: 550 }

export function gridWheelHeight(current: number, delta: number) {
  // About 40 px per notch. Keep fine wheel movements and cap coalesced events.
  const step = Math.min(120, Math.max(1, Math.round(Math.abs(delta) * 0.4)))
  return Math.max(gridHeightRange.min, Math.min(gridHeightRange.max, current - Math.sign(delta) * step))
}
