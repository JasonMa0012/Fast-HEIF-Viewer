import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  all,
  loupeTones,
  loupeTonePreference,
  tally,
  toggleFacet,
  ancestors,
  rotated,
  sourcePoint,
  layout,
  visibleRows,
  visibleIndices,
  selection,
  gridSelection,
  qualityEdge,
  cropAt,
  ratingKey,
} from './model.ts'

test('full-screen palette defaults to near black and only accepts saved preset IDs', () => {
  for (const tone of loupeTones) assert.equal(loupeTonePreference(tone.id), tone)
  for (const invalid of [undefined, null, 0, '#fff', 'system', 'constructor', { id: 'light' }])
    assert.equal(loupeTonePreference(invalid).id, 'near-black')
})

test('Mixed portraits keep the complete frame, exact aspect and compact rows through resizes', () => {
  const items = Array.from({ length: 3061 }, (_, n) =>
    n % 3 ? { width: 8192, height: 5464 } : { width: 5464, height: 8192 },
  )
  for (const w of [320, 777, 1218, 3024]) {
    const { rows, height } = layout(
      items.map((_, i) => i),
      items,
      w,
      246,
    )
    assert.equal(rows.flatMap((r) => r.tiles).length, items.length)
    for (const row of rows) {
      for (const t of row.tiles)
        assert.ok(Math.abs(t.w / row.h - items[t.id].width / items[t.id].height) < 1e-6)
      const last = row.tiles.at(-1)
      if (row !== rows.at(-1)) assert.ok(Math.abs(last.x + last.w - w) < 0.01)
      assert.ok(last.x + last.w <= w + 0.01)
    }
    assert.ok(visibleRows(rows, height / 2, 850).length < 15)
  }
})
test('Rating and exact/minimum filtering never confuse unknown and unrated', () => {
  const items = [{}, { rating: 0 }, { rating: 1 }, { rating: 4 }]
  assert.deepEqual(visibleIndices(items, { ...all, chosen: { rating: ['0'] }, minimum: true }), [1])
  assert.deepEqual(visibleIndices(items, toggleFacet(all, 'rating', '1')), [2])
  assert.deepEqual(visibleIndices(items, { ...toggleFacet(all, 'rating', '1'), minimum: true }), [2, 3])
  assert.equal(ratingKey('Backquote'), 0)
  assert.equal(ratingKey('Digit5'), 5)
  assert.equal(ratingKey('Digit6'), null)
})
test('Windows range and additive selection use filtered order', () => {
  const order = [1, 4, 7, 9]
  assert.deepEqual(selection(order, [4], 4, 9, true, false).picked, [4, 7, 9])
  assert.deepEqual(selection(order, [1, 4], 4, 7, true, true).picked, [1, 4, 7])
  assert.deepEqual(selection(order, [4, 7], 4, 4, false, true).picked, [7])
})
test('Shift navigation extends, shrinks and crosses the fixed anchor in filtered order', () => {
  const order = [35, 21, 13, 5, 2]
  let state = selection(order, [], -1, 13, false, false)
  const move = (key, shift = true, ctrl = false) => {
    state = gridSelection(order, [], state, key, shift, ctrl)
    return state.picked
  }
  assert.deepEqual(move('ArrowRight'), [13, 5])
  assert.deepEqual(move('ArrowRight'), [13, 5, 2])
  assert.deepEqual(move('ArrowRight'), [13, 5, 2])
  assert.deepEqual(move('ArrowLeft'), [13, 5])
  assert.deepEqual(move('ArrowLeft'), [13])
  assert.deepEqual(move('ArrowLeft'), [21, 13])
  assert.deepEqual(move('Home'), [35, 21, 13])
  assert.deepEqual(move('End'), [13, 5, 2])
  assert.equal(state.anchor, 13)
  assert.deepEqual(move('ArrowLeft', false), [5])
  assert.equal(state.anchor, 5)
  state = selection(order, state.picked, state.anchor, 35, false, true)
  assert.deepEqual(move('ArrowRight', true, true), [5, 35, 21])
  assert.deepEqual(move('ArrowRight'), [35, 21, 13])
})
test('Vertical Shift navigation preserves the column through uneven and virtualized rows', () => {
  const order = [9, 7, 6, 5, 3, 0]
  const items = []
  order.forEach((id, i) => (items[id] = { width: [50, 50, 100, 200, 70, 130][i], height: 100 }))
  const { rows } = layout(order, items, 200, 100, 0)
  assert.deepEqual(
    rows.map((row) => row.tiles.length),
    [3, 1, 2],
  )
  const start = selection(order, [], -1, 9, false, false)
  const move = (state, key) => gridSelection(order, rows, state, key, true, false)
  const middle = move(start, 'ArrowDown')
  assert.deepEqual(middle.picked, [9, 7, 6, 5])
  const last = move(middle, 'ArrowDown')
  assert.equal(last.focus, 3)
  assert.equal(move(last, 'ArrowDown'), last)
  const back = move(move(last, 'ArrowUp'), 'ArrowUp')
  assert.deepEqual(back.picked, [9])
  assert.equal(back.focus, 9)
  assert.equal(move(back, 'ArrowUp'), back)
  const alone = gridSelection(order, rows, middle, 'ArrowDown', false, false)
  assert.deepEqual(alone.picked, [3])
  assert.equal(alone.anchor, 3)
})
test('Quality and 1:1 coordinates handle portrait edges and large screens', () => {
  assert.equal(qualityEdge('auto', 500), 800)
  assert.equal(qualityEdge('auto', 2600, true), 1620)
  assert.equal(qualityEdge('fit', 2599.7), 2600)
  assert.equal(qualityEdge('original', 150), 0)
  assert.deepEqual(cropAt(5464, 8192, 2400, 1800, 1, 0), { x: 3064, y: 0, width: 2400, height: 1800 })
})
test('Mixed files support OR within a group and AND across groups. Non-images do not count as unrated.', () => {
  const items = [
    { name: 'A.CR3', image: true, rating: 2, label: 'Red', width: 4, height: 3, details: { camera: 'R5' } },
    { name: 'A.xmp', image: false, rating: 0 },
    { name: 'test.jpg', image: true, rating: 0, width: 3, height: 4, transform: 1 },
    { name: 'B.HIF', image: true, rating: 2, label: 'Blue', width: 4, height: 3, details: { camera: 'R6' } },
    { name: 'file', image: false },
  ]
  const { counts, unread } = tally(items)
  assert.equal(unread, 1)
  assert.equal(counts.rating.get('0'), 1)
  assert.equal(counts.direction.get('横向'), 3)
  assert.equal(counts.format.get('无扩展名'), 1)
  let f = toggleFacet(toggleFacet(all, 'format', 'CR3'), 'format', 'HIF')
  assert.deepEqual(visibleIndices(items, f), [0, 3])
  f = toggleFacet(f, 'label', 'Red')
  assert.deepEqual(visibleIndices(items, f), [0])
  assert.deepEqual(visibleIndices(items, toggleFacet(f, 'camera', 'R6')), [])
  assert.deepEqual(visibleIndices(items, { ...all, search: 'TEST' }), [2])
})
test('Windows tree keeps drive roots and UNC shares intact', () => {
  assert.deepEqual(ancestors('X:\\Photo\\2026'), ['X:\\', 'X:\\Photo', 'X:\\Photo\\2026'])
  assert.deepEqual(ancestors('\\\\nas\\photos\\2026'), ['\\\\nas\\photos\\', '\\\\nas\\photos\\2026'])
})
test('Quarter turns, reflection and crop inverse agree in all eight orientations', () => {
  for (let t = 0; t < 8; t++) {
    assert.equal(rotated(rotated(t, 'cw'), 'ccw'), t)
    assert.equal(rotated(rotated(t, 'flipY'), 'flipY'), t)
    assert.equal(rotated(rotated(t, 'flipX'), 'flipY'), rotated(t, 'half'))
    const x = 0.25,
      y = 0.5
    assert.deepEqual(sourcePoint(rotated(t, 'cw'), 1 - y, x), sourcePoint(t, x, y))
    assert.deepEqual(sourcePoint(rotated(t, 'flipX'), 1 - x, y), sourcePoint(t, x, y))
  }
})
test('EXIF date ranges include overlapping days and isolate missing timestamps from unread photos', () => {
  const now = new Date(2026, 0, 2)
  const photos = ['2026-01-02 10:30:00', '2026-01-01', '2025-12-31', ''].map((date) => ({
    name: 'A.HIF',
    image: true,
    rating: 0,
    details: { date },
  }))
  const { counts } = tally(photos, now)
  assert.equal(counts.period.get('今年'), 2)
  assert.equal(counts.period.get('昨天'), 1)
  assert.equal(counts.period.get('近 7 天'), 3)
  assert.deepEqual(visibleIndices(photos, toggleFacet(all, 'period', '往年'), now), [2])
  assert.deepEqual(visibleIndices(photos, toggleFacet(all, 'period', '无拍摄时间'), now), [3])
})
