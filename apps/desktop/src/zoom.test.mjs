import { test } from 'node:test'
import assert from 'node:assert/strict'
import { anchored, fit, place, detailRegion, gridWheelHeight, wheelPixels, wheelScale } from './zoom.ts'

const b = { width: 8192, height: 5464, w: 2880, h: 1706 }
test('cursor anchoring and 1:1 physical pixel alignment on high DPI displays', () => {
  const from = fit(b)
  for (const [x, y] of [
    [1440, 853],
    [1100, 510],
    [2180, 930],
  ]) {
    const detail = anchored(b, from, 1, x, y)
    for (const k of ['x', 'y']) {
      const at = k === 'x' ? x : y
      assert.ok(Number.isInteger(detail[k]))
      assert.ok(Math.abs((at - from[k]) / from.scale - (at - detail[k])) <= 0.5)
    }
  }
  assert.deepEqual(place(b, 1, 1e5, -1e5), { x: 0, y: -3758, scale: 1 })
  const tiny = { ...b, width: 480, height: 320 }
  assert.deepEqual(anchored(tiny, fit(tiny), 1, 120, 90), { x: 1200, y: 693, scale: 1 })
})
test('wheel responds to small deltas, stops at Fit, 1:1 and upper limit', () => {
  const min = fit(b).scale
  assert.ok(wheelScale(b, min, 120) < min)
  assert.equal(wheelScale(b, min * 0.9, -100), min)
  assert.equal(wheelScale(b, 0.05, 120), 0.05)
  assert.ok(wheelScale(b, min, -2) > min)
  assert.equal(wheelScale(b, 0.95, -100), 1)
  assert.equal(wheelScale(b, 1.02, 80), 1)
  assert.equal(wheelScale(b, 8, -120), 8)
  assert.equal(wheelPixels(3, 1), 96)
  assert.equal(wheelPixels(-4, 2), -100)
  const tiny = { ...b, width: 480, height: 320 }
  assert.equal(wheelScale(tiny, 5, -120), fit(tiny).scale)
})
test('grid wheel adjusts the slider in both directions and stays within its limits', () => {
  const larger = gridWheelHeight(234, -100)
  assert.ok(larger > 234)
  assert.equal(gridWheelHeight(larger, 100), 234)
  assert.equal(gridWheelHeight(234, wheelPixels(-1, 2)), larger)
  assert.ok(gridWheelHeight(234, wheelPixels(1, 1)) < 234)
  assert.equal(gridWheelHeight(234, 0), 234)
  assert.equal(gridWheelHeight(234, -0.5), 235)
  assert.equal(gridWheelHeight(102, 120), 100)
  assert.equal(gridWheelHeight(545, -120), 550)
  assert.equal(gridWheelHeight(550, -120), 550)
})
test('detail patches follow the image through all rotations, reflections and boundary clamping', () => {
  const v = { w: 250, h: 120, width: 1000, height: 500 }
  const pose = place(v, 1, -20, -100)
  const points = [
    [20, 100],
    [100, 730],
    [730, 280],
    [280, 20],
    [730, 100],
    [280, 730],
    [20, 280],
    [100, 20],
  ]
  for (const [turn, [x, y]] of points.entries()) {
    assert.deepEqual(detailRegion(v, pose, turn, 0), {
      x,
      y,
      width: turn % 2 ? 120 : 250,
      height: turn % 2 ? 250 : 120,
    })
  }
  assert.deepEqual(detailRegion(v, pose, 0), { x: 0, y: 0, width: 398, height: 348 })
  assert.equal(detailRegion(b, fit(b), 0), undefined)
  assert.deepEqual(detailRegion(b, place(b, 1, -2656, -1879), 0), {
    x: 2528,
    y: 1751,
    width: 3136,
    height: 1962,
  })
})
