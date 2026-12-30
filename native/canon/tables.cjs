// Build only. No photo, vendor runtime or external LUT is needed.
const fs = require('node:fs')
const path = require('node:path')
require('./canon.js')
const catalog = path.join(__dirname, '../../apps/desktop/src/canon-models.json')
const types = [1, 2, 3]
const metadata = {
  models: Canon.models.map((m) => m.name),
  peaks: types.map((t) => Canon.peaks(t)),
}
if (process.argv[2] === '--catalog') fs.writeFileSync(catalog, JSON.stringify(metadata, null, 2) + '\n')
else {
  // Formatting the front-end sources must not invalidate a matching catalog.
  const saved = JSON.parse(fs.readFileSync(catalog, 'utf8'))
  if (!require('node:util').isDeepStrictEqual(saved, metadata))
    throw Error('Run node native/canon/tables.cjs --catalog and review the model list.')
  const data = new Map()
  const declarations = []
  function array(a) {
    const f = a instanceof Float32Array
    if (!f && !(a instanceof Uint16Array)) throw Error('Unexpected LUT')
    const key = a.constructor.name + Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64')
    if (data.has(key)) return data.get(key)
    const name = 'lut' + data.size
    data.set(key, name)
    const values = Array.from(a, (x) => (!f ? x : Math.fround(x).toExponential(9) + 'f'))
    const rows = Array.from({ length: Math.ceil(values.length / 32) }, (_, i) =>
      values.slice(i * 32, i * 32 + 32).join(','),
    )
    declarations.push(
      'static constexpr ' + (f ? 'float' : 'uint16_t') + ' ' + name + '[] = {\n' + rows.join(',\n') + '\n};',
    )
    return name
  }
  const curves = []
  for (const type of types)
    for (const peak of Canon.peaks(type)) {
      const a = Canon.parameters(type, peak)
      if (a.map((t) => t.length).join() !== '4096,16384,5,9,9') throw Error('Unexpected table dimensions')
      curves.push('{' + [type, peak, Canon.shadowPower(type, peak), ...a.map(array)].join(',') + '}')
    }
  const models = Canon.models.map(
    (m) => '{"' + m.name.toUpperCase().replace(/[ -]/g, '') + '",' + m.type + '}',
  )
  declarations.push(
    'static constexpr Curve curves[] = {\n' + curves.join(',\n') + '\n};',
    'static constexpr Camera cameras[] = {\n' + models.join(',\n') + '\n};',
  )
  const shader = fs.readFileSync(path.join(__dirname, 'mapping.hlsl'), 'utf8')
  fs.writeFileSync(path.join(path.dirname(process.argv[2]), 'canon_shader.inc'), 'R"FHV(' + shader + ')FHV"')
  fs.writeFileSync(process.argv[2], declarations.join('\n') + '\n')
}
