// Optional maintenance tool: only the tiny HEVC primitives are pre-encoded.
// Run with: node tests/encode-patterns.mjs <ffmpeg.exe> [libx265|hevc_nvenc]
// There are no input media files. Each picture is generated from two constant
// Y values and neutral chroma in 10-bit PQ. Encoder versions can change bytes.
import { execFileSync } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import { writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'

const [, , ffmpeg, codec = 'libx265'] = process.argv
assert.ok(ffmpeg && ['libx265', 'hevc_nvenc'].includes(codec))
const word = (n) => Buffer.from([n & 255, n >> 8])
function encode(w, h, left, right) {
  const row = Buffer.concat([Buffer.alloc(w, word(left)), Buffer.alloc(w, word(right))])
  const input = Buffer.concat([Buffer.alloc(w * h * 2, row), Buffer.alloc(w * h, word(512))])
  const annexB = execFileSync(
    ffmpeg,
    [
      '-loglevel',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'yuv420p10le',
      '-s',
      w + 'x' + h,
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-c:v',
      codec,
      '-profile:v',
      'main10',
      '-bf',
      '0',
      '-color_primaries',
      'bt2020',
      '-color_trc',
      'smpte2084',
      '-colorspace',
      'bt2020nc',
      '-color_range',
      'tv',
      '-f',
      'hevc',
      'pipe:1',
    ],
    { input, windowsHide: true },
  )
  const units = annexB
    .toString('latin1')
    .split(/\x00\x00\x00?\x01/)
    .slice(1)
    .map((s) => Buffer.from(s, 'latin1'))
    .filter((b) => b[0] >> 1 <= 34)
  assert.deepEqual(
    units.slice(0, 3).map((b) => b[0] >> 1),
    [32, 33, 34],
  )
  assert.ok(units.length > 3)
  // Drop SEI (encoder identification etc.). The data is just VPS/SPS/PPS + IDR.
  return units.map((b) => deflateSync(b, { level: 9 }).toString('base64'))
}

const dark = 235,
  bright = 703
const frames = {
  dark: encode(2048, 960, dark, dark),
  bright: encode(2048, 960, bright, bright),
  small: encode(320, 214, dark, bright),
  large: encode(1620, 1080, dark, bright),
}
await writeFile(new URL('patterns.json', import.meta.url), JSON.stringify(frames, null, 2) + '\n')
