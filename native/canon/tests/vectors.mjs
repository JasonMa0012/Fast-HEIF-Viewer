import { writeFileSync, openSync, writeSync, closeSync } from 'node:fs'
import { hif } from '../../../tests/fixtures.mjs'
import '../canon.js'
import color from './color.json' with { type: 'json' }
import padded from './padded.json' with { type: 'json' }

// Independent reference. Test both the limited-range normalization and the
// integral RGB10 result, before BGRA8 display packing or WIC resampling.
const n = 131072
const packed = new Uint32Array(n)
let state = 0x3579abcd
for (let i = 0; i < n; ++i) {
  state ^= state << 13
  state ^= state >>> 17
  state ^= state << 5
  if (i < 1024) packed[i] = i | (512 << 10) | (512 << 20)
  else if (i < 32768)
    packed[i] = (state & 255) | ((480 + ((state >>> 10) & 63)) << 10) | ((480 + ((state >>> 20) & 63)) << 20)
  else packed[i] = state & 0x3fffffff
}
const fd = openSync('vectors.bin', 'wx')
const write = (a) => {
  const data = Buffer.from(a.buffer)
  for (let i = 0; i < data.length;) i += writeSync(fd, data, i, data.length - i)
}
write(new Uint32Array([n]))
write(packed)
const q = (x) => Math.max(0, Math.min(1023, Math.round(x)))
for (const full of [false, true]) {
  const chroma = (x) => (full ? x : q(((x - 512) * 1023) / 896 + 512))
  const y = packed.map((x) => (full ? x & 1023 : q((((x & 1023) - 64) * 1023) / 876)))
  const u = packed.map((x) => chroma((x >> 10) & 1023))
  const v = packed.map((x) => chroma(x >> 20))
  const output = new Uint16Array(n * 3)
  for (const type of [1, 2, 3])
    for (const peak of Canon.peaks(type))
      for (const optimized of [false, true]) {
        Canon.create(type, peak, 10, optimized)(y, u, v, output, 0)
        write(packed.map((_, i) => output[i * 3] | (output[i * 3 + 1] << 10) | (output[i * 3 + 2] << 20)))
      }
}
closeSync(fd)
const model = 'Canon EOS R5 Mark II'
const samples = {
  landscape: { model, peak: 721 },
  portrait: { model, peak: 769, little: true },
  missing: { model: 'EOS R5 C' },
  badNote: { model, peak: 633, tail: 1 },
  unsupported: { model: 'Canon EOS R50', peak: 852 },
  mark3: { model: 'Canon EOS R6m3', peak: 721 },
  nearMatch: { model: 'Canon EOS R5m20' },
  retained: { model, peak: 721, retainedPQ: true },
  unknown: { model: 'Canon EOS R50 extra' },
  other: { model, make: 'Other' },
}
for (const [name, camera] of Object.entries(samples))
  writeFileSync(name + '.hif', hif(1, name === 'portrait', camera))

// The bitstreams cover 320×320 and 1664×1088. Their ispe boxes specify
// 320×214 and 1620×1080, with the extra samples at the bottom/right.
writeFileSync(
  'padded.hif',
  hif(
    1,
    false,
    { model: 'Canon EOS R5m2', peak: 721, little: true },
    { chroma: 2, units: padded.small, large: padded.large },
  ),
)

// Lossless full-range Y210 and Y410 fixtures with distinct Cb and Cr.
// At 320×256 each half is uniform. See MD/开发与验证.md for the input codes.
for (const [name, chroma] of [
  ['color422', 2],
  ['color444', 3],
])
  writeFileSync(name + '.hif', hif(1, false, samples.landscape, { chroma, units: color[name] }))

for (const [name, tag, offset, byte] of [
  ['uuid', 'CanonHEIF', 1, 0],
  ['sdr', 'nclx', 7, 1],
  ['matrix', 'nclx', 9, 1],
  ['depth', 'pixi', 9, 8],
  ['chroma', 'hvcC', 21, 0xfc],
  ['truncated', 'Exif\0\0MM', 11, 200],
]) {
  const file = hif(1, false, samples.landscape)
  const index = file.indexOf(tag)
  if (index < 0) throw Error('fixture tag missing')
  file[index + offset] = byte
  writeFileSync(name + '.hif', file)
}
