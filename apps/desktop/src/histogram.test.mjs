import assert from 'node:assert/strict'
import test from 'node:test'
import { distribution, exposure, histogramAxis } from './histogram.ts'

function hdrDistribution(...samples) {
  // Match preview IPC, including the 16-byte header before the pixel data.
  const buffer = new ArrayBuffer(16 + 8 * samples.length)
  new Float16Array(buffer, 16).set(samples.flatMap(([r, g, b]) => [r, g, b, 1]))
  return distribution({ hdr: true, pixels: new Uint8ClampedArray(buffer, 16) })
}

test('SDR preserves 8-bit RGB counts and has no HDR range', () => {
  const pixels = new Uint8ClampedArray([0, 0, 0, 255, 64, 128, 255, 255])
  const { bins, black, white } = distribution({ pixels, hdr: false })
  assert.deepEqual(histogramAxis(false), { ticks: [0, 64, 128, 192, 255], end: 255 })
  assert.deepEqual(
    bins.map((channel) => channel.length),
    [256, 256, 256],
  )
  assert.equal(bins[0][64], 1)
  assert.equal(bins[1][128], 1)
  assert.equal(bins[2][255], 1)
  assert.equal(black, 50)
  assert.equal(white, 50)
})

test('scRGB uses linear nit values up to reference white and equal steps per doubling above it', () => {
  const { bins, black, white } = hdrDistribution([0.5, 1, 2], [4, 8, 16])
  const { ticks, end } = histogramAxis(true)
  assert.deepEqual(ticks.slice(0, 5), [0, 50, 100, 150, 203])
  assert.deepEqual(ticks.slice(5).map(exposure), [1, 2, 3, 4, 5, 6])
  assert.equal(bins[0].length, end + 1)
  assert.equal(bins[0][40], 1)
  assert.equal(bins[1][80], 1)
  assert.equal(bins[2][160], 1)
  const peaks = bins.map((b) => b.lastIndexOf(1))
  assert.ok(Math.abs(exposure(peaks[0]) - Math.log2(320 / 203)) < 0.025)
  assert.equal(peaks[1] - peaks[0], ticks[5] - ticks[4])
  assert.equal(peaks[2] - peaks[1], ticks[5] - ticks[4])
  assert.equal(black, 0)
  assert.equal(white, 50)
})

test('FP16 limits, dark shadows and values straddling white do not distort clipping percentages', () => {
  const { bins, black, white } = hdrDistribution(
    [-1, 0, 0],
    [2 ** -24, 0, 0],
    [2.537109375, 0, 0],
    [2.5390625, 65504, 0],
  )
  assert.equal(bins[0][203], 1)
  assert.equal(bins[0][204], 1)
  assert.equal(bins[1].at(-1), 1)
  assert.equal(black, 25)
  assert.equal(white, 25)
})
