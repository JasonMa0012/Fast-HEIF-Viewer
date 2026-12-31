// Generated test data only. No album discovery, external codecs, or camera files.
import { inflateSync } from 'node:zlib'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import patterns from './patterns.json' with { type: 'json' }

const b = (...values) => Buffer.from(values)
const u16 = (n) => b(n >> 8, n)
const u32 = (n) => b(n >>> 24, n >> 16, n >> 8, n)
const join = (...chunks) => Buffer.concat(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c)))
const box = (type, ...parts) => {
  const data = join(type, ...parts)
  return join(u32(data.length + 4), data)
}
const full = (type, ...parts) => box(type, u32(0), ...parts)

function picture(name, encoded = patterns[name], chroma = 1) {
  const [vps, sps, pps, ...slices] = encoded.map((x) => inflateSync(Buffer.from(x, 'base64')))
  const profile = Buffer.from(sps.toString('latin1').replaceAll('\0\0\x03', '\0\0'), 'latin1').subarray(3, 15)
  const codec = box(
    'hvcC',
    b(1),
    profile,
    b(0xf0, 0, 0xfc, 0xfc | chroma, 0xfa, 0xfa, 0, 0, 15, 3),
    ...[vps, sps, pps].map((nal) => join(b(128 | (nal[0] >> 1)), u16(1), u16(nal.length), nal)),
  )
  return {
    codec,
    data: join(...slices.map((nal) => join(u32(nal.length), nal))),
  }
}
const frames = Object.fromEntries(Object.keys(patterns).map((k) => [k, picture(k)]))

function exif(serial, camera) {
  // Default fixtures intentionally have no Canon identity. The optional
  // synthetic MakerNote has only a peak, no camera serial number or GPS.
  const { make = 'Canon', model, peak, tail = 0, little = false } = camera ?? {}
  const num = (n, size) => {
    const raw = size === 2 ? u16(n) : u32(n)
    return little ? raw.reverse() : raw
  }
  const short = (n) => num(n, 2)
  const long = (n) => num(n, 4)
  const note = join(short(1), short(0x404b), short(3), long(2), short(peak), short(tail), long(0))
  const ascii = (tag, s) => [tag, 2, s.length + 1, join(s, b(0))]
  const ratio = (tag, a, d) => [tag, 5, 1, join(long(a), long(d))]
  const date = '2024:01:02 11:00:' + String(serial).padStart(2, '0')
  const sub = [
    ratio(33434, 1, 250),
    ratio(33437, 28, 10),
    [34855, 3, 1, short(100)],
    ascii(36867, date),
    ratio(37386, 50, 1),
    ...(peak === undefined ? [] : [[37500, 7, note.length, note]]),
    ascii(42036, 'Test lens 50mm'),
  ]
  const root = [
    ascii(271, camera ? make : 'Synthetic'),
    ascii(272, model ?? 'Canon layout test'),
    [274, 3, 1, short(camera?.orientation ?? 1)],
    ascii(306, date),
    [34665, 4, 1, long(8 + 6 + 5 * 12)],
  ]
  let offset = 8 + 12 + (root.length + sub.length) * 12
  const extra = []
  const table = (fields) =>
    join(
      short(fields.length),
      ...fields.map(([tag, type, n, data]) => {
        let field = data
        if (data.length > 4) {
          field = long(offset)
          const block = join(data, Buffer.alloc(data.length % 2))
          extra.push(block)
          offset += block.length
        }
        return join(short(tag), short(type), long(n), field, Buffer.alloc(4 - field.length))
      }),
      long(0),
    )
  return join(u32(6), 'Exif\0\0', little ? 'II' : 'MM', short(42), long(8), table(root), table(sub), ...extra)
}

function xmp(stars, label = '', side = false) {
  const extension = side
    ? ' xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" photoshop:SidecarForExtension="HIF"'
    : ''
  return join(
    "<?xpacket begin='\ufeff' id='W5M0MpCehiHzreSzNTczkc9d'?>\n",
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/"',
    extension,
    '>',
    '<xmp:Rating>',
    String(stars),
    '</xmp:Rating>',
    label ? '<xmp:Label>' + label + '</xmp:Label>' : '',
    '</rdf:Description></rdf:RDF></x:xmpmeta>\n',
    ' '.repeat(1850),
    "\n<?xpacket end='w'?>",
  )
}

// 4 × 6 Main10 HEVC tiles, a clipped bottom row, two separately coded
// thumbnails, primary-image EXIF and an independently replaceable XMP packet.
export function hif(serial = 1, portrait = false, camera, packed) {
  const small = packed ? picture('small', packed.units, packed.chroma) : frames.small
  const large = packed?.large ? picture('large', packed.large, packed.chroma) : frames.large
  const grid = join(b(0, 0, 5, 3), u16(8192), u16(5464))
  const ispe = (w, h) => full('ispe', u32(w), u32(h))
  const props = [
    full('pixi', b(3, 10, 10, 10)),
    box('colr', 'nclx', u16(9), u16(16), u16(9), b(packed ? 128 : 0)),
    box('irot', b(portrait ? 1 : 0)),
    ispe(8192, 5464),
    ispe(2048, 960),
    frames.dark.codec,
    frames.bright.codec,
    ispe(320, packed && !packed.large ? 256 : 214),
    small.codec,
    ispe(1620, 1080),
    large.codec,
  ]
  const items = Array.from({ length: 24 }, (_, n) => {
    const bright = n % 4 >= 2
    return ['hvc1', (bright ? frames.bright : frames.dark).data, [5, 1, 2, 128 | (bright ? 7 : 6)]]
  })
  items.push(
    ['grid', grid, [4, 1, 2, 131]],
    ['hvc1', small.data, [8, 1, 2, 137, 131]],
    ['hvc1', large.data, [10, 1, 2, 139, 131]],
    ['Exif', exif(serial, camera), []],
    ['mime', xmp(camera?.rating ?? 0, camera?.label), []],
  )
  // Container routing test only. The stub decoder never decodes these NALs.
  if (camera?.retainedPQ) {
    props.push(box('colr', 'nclx', u16(1), u16(13), u16(1), b(128)))
    for (const [, , links] of items.slice(0, 25)) links[2] = props.length
  }
  const ftyp = box('ftyp', 'heix', u32(0), 'mif1heix')
  const ref = (type, from, ...ids) => box(type, u16(from), u16(ids.length), ...ids.map(u16))
  function meta(offset) {
    return full(
      'meta',
      full('hdlr', u32(0), 'pict', Buffer.alloc(13)),
      full('pitm', u16(25)),
      box('uuid', Buffer.from('85c0b687820f11e08111f4ce462b6a48', 'hex'), box('CNCV', 'CanonHEIF test\0')),
      full(
        'iinf',
        u16(items.length),
        ...items.map(([kind], n) =>
          box(
            'infe',
            b(2, 0, 0, n < 24 ? 1 : 0),
            u16(n + 1),
            u16(0),
            kind,
            b(0),
            kind === 'mime' ? 'application/rdf+xml\0\0' : '',
          ),
        ),
      ),
      box(
        'iloc',
        u32(0x01000000),
        u16(0x4400),
        u16(items.length),
        ...items.map(([type, data], n) => {
          const internal = type === 'grid'
          const record = join(
            u16(n + 1),
            u16(internal ? 1 : 0),
            u16(0),
            u16(1),
            u32(internal ? 0 : offset),
            u32(data.length),
          )
          if (!internal) offset += data.length
          return record
        }),
      ),
      full(
        'iref',
        ref('dimg', 25, ...Array.from({ length: 24 }, (_, n) => n + 1)),
        ref('thmb', 26, 25),
        ref('thmb', 27, 25),
        ref('cdsc', 28, 25),
        ref('cdsc', 29, 25),
      ),
      box(
        'iprp',
        box('ipco', ...props),
        full(
          'ipma',
          u32(27),
          ...items.slice(0, 27).map(([, , ids], n) => join(u16(n + 1), b(ids.length, ...ids))),
        ),
      ),
      box('idat', grid),
    )
  }
  return join(
    ftyp,
    meta(ftyp.length + meta(0).length + 8),
    box('mdat', ...items.filter(([type]) => type !== 'grid').map(([, data]) => data)),
  )
}

// A WIC-native, codec-independent image for UI and metadata tests.
export function bitmap(portrait = false) {
  const [w, h] = portrait ? [320, 480] : [480, 320]
  const buffer = Buffer.alloc(54 + w * h * 3)
  buffer.write('BM')
  for (const [at, n] of [
    [2, buffer.length],
    [10, 54],
    [14, 40],
    [18, w],
    [22, h],
    [34, w * h * 3],
  ])
    buffer.writeUInt32LE(n, at)
  buffer.writeUInt16LE(1, 26)
  buffer.writeUInt16LE(24, 28)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = 54 + (w * y + x) * 3
      buffer[i] = (255 * x) / w
      buffer[i + 1] = (255 * y) / h
      buffer[i + 2] = x + y < w * 0.7 ? 112 : 212
    }
  }
  return buffer
}

export const names = Array.from({ length: 20 }, (_, i) => 'IMG_' + String(i + 1).padStart(2, '0') + '.HIF')
export async function writeAlbum(folder) {
  await mkdir(folder)
  for (const [i, name] of names.entries()) {
    await writeFile(path.join(folder, name), hif(i + 1, i >= 12), {
      flag: 'wx',
    })
    const rated = [0, 3, 4, 8, 10, 12, 14, 16].includes(i)
    if (rated || i === 7 || i === 9)
      await writeFile(
        path.join(folder, name.replace('.HIF', '.xmp')),
        xmp(+rated, i === 7 ? 'Purple' : '', true),
        { flag: 'wx' },
      )
  }
  return folder
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Specify a new, non-existing output directory')
  console.log(await writeAlbum(path.resolve(process.argv[2])))
}
