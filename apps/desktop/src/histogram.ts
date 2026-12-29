import type { Frame } from './pixels'

// WIC returns linear scRGB (1.0 = 80 nit). Keep the photo's histogram
// independent of the display mode and of the Windows SDR brightness slider.
export const referenceWhite = 203
const binsPerStop = 24
const stops = 6 // covers the PQ range up to 10,000 nit
const lastBin = referenceWhite + stops * binsPerStop

export function histogramAxis(hdr: boolean) {
  const ticks = hdr ? [0, 50, 100, 150, referenceWhite] : [0, 64, 128, 192, 255]
  if (hdr) for (let ev = 1; ev <= stops; ev++) ticks.push(referenceWhite + ev * binsPerStop)
  return { ticks, end: ticks.at(-1)! }
}

export function exposure(bin: number) {
  return (bin - referenceWhite) / binsPerStop
}

// Decode binary16 once for WebView2 versions without Float16Array.
// Negative out-of-gamut components and non-finite values map to zero.
let halfNits: Float32Array | undefined
function luminances() {
  const nits = new Float32Array(65536)
  for (let bits = 1; bits < 0x7c00; bits++) {
    const exponent = bits >> 10
    const fraction = bits & 1023
    const linear = exponent ? (1024 + fraction) * 2 ** (exponent - 25) : fraction * 2 ** -24
    nits[bits] = linear * 80
  }
  return nits
}

function hdrBin(nits: number) {
  if (nits <= referenceWhite) return Math.round(nits)
  const offset = Math.round(Math.log2(nits / referenceWhite) * binsPerStop)
  return Math.min(lastBin, referenceWhite + Math.max(1, offset))
}

export function distribution({ pixels, hdr }: Pick<Frame, 'pixels' | 'hdr'>) {
  const bins = Array.from({ length: 3 }, () => new Uint32Array((hdr ? lastBin : 255) + 1))
  const rgb = hdr ? new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 2) : pixels
  const nits = hdr ? (halfNits ??= luminances()) : undefined
  let under = 0,
    over = 0
  for (let i = 0; i < rgb.length; i += 4) {
    let peak = 0
    for (let channel = 0; channel < 3; channel++) {
      const raw = rgb[i + channel]
      const value = nits ? nits[raw] : raw
      bins[channel][hdr ? hdrBin(value) : value]++
      peak = Math.max(peak, value)
    }
    // Measure before binning so faint shadows aren't counted as black.
    if (peak === 0) under++
    if (hdr ? peak > referenceWhite : peak === 255) over++
  }
  const percent = (n: number) => (400 * n) / rgb.length
  return { hdr, bins, black: percent(under), white: percent(over) }
}
