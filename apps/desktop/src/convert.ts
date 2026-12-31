export type Input = { name: string; canon: boolean }
export type Target = { format: number; bits: number; chroma: number; space: number; quality: number }
export const defaultTarget: Target = { format: 0, bits: 8, chroma: 444, space: 0, quality: 94 }
export const extensions = ['jpg', 'png', 'heic']

// Capability bits come from actual 512px HEVC encodes, in sampling order.
export function choices(format: number, space: number, mask: number) {
  if (format === 0) return [{ bits: 8, sampling: [444, 422, 420] }]
  if (format === 1) return [8, 16].map((bits) => ({ bits, sampling: [0] }))
  return (space === 2 ? [10] : [10, 8])
    .map((bits) => {
      const start = space === 2 ? 6 : bits === 10 ? 3 : 0
      const sampling = [420, 422, 444].filter((_, i) => mask & (1 << (start + i)))
      return { bits, sampling }
    })
    .filter((x) => x.sampling.length)
}
export function normalized(value: Target, mask: number) {
  const list = choices(value.format, value.space, mask)
  const match = list.find((x) => x.bits === value.bits) ?? list[0]
  if (!match) return null
  const chroma = match.sampling.includes(value.chroma) ? value.chroma : match.sampling[0]
  return { ...value, bits: match.bits, chroma }
}
export function changeFormat(value: Target, format: number): Target {
  return {
    ...defaultTarget,
    format,
    space: value.space === 2 && format !== 2 ? 0 : value.space,
    bits: format === 2 ? 10 : 8,
    chroma: format === 2 ? 420 : format === 1 ? 0 : 444,
    quality: format === 2 ? 1 : 94,
  }
}
export function sampleName(template: string, input: string, format: number) {
  const dot = input.lastIndexOf('.')
  const tokens: Record<string, string> = {
    name: dot > 0 ? input.slice(0, dot) : input,
    ext: dot > 0 ? input.slice(dot + 1) : '',
    n: '0001',
  }
  if (/[{}]/.test(template.replace(/\{(name|ext|n)\}/g, ''))) return ''
  const stem = template.replace(/\{(name|ext|n)\}/g, (_, key) => tokens[key])
  if (
    !stem ||
    Array.from(stem).some((c) => c < ' ') ||
    /[<>:"/\\|?*]|[. ]$|^\.fhv-|^(con|aux|prn|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(stem)
  )
    return ''
  const result = stem + '.' + extensions[format]
  return result.length <= 255 ? result : ''
}
