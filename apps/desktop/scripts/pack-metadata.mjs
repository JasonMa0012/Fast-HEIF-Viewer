// 构建期从锁定版本生成写入白名单。运行时不接受自由格式的命令行。
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const bin = fileURLToPath(new URL('../node_modules/exiftool-vendored.exe/bin/', import.meta.url))
const output = process.argv[2]
const xml = execFileSync(join(bin, 'exiftool.exe'), ['-config', '', '-listx', '-s', '-f'], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, LC_ALL: 'C' },
  windowsHide: true,
})
const attr = (s, k) => s.match(new RegExp(' ' + k + "='([^']*)'"))?.[1]
const tags = new Map()
for (const [table] of xml.matchAll(/<table [^>]*g0='(?:EXIF|IPTC|XMP)'[\s\S]*?<\/table>/g)) {
  const header = table.split('\n', 1)[0]
  for (const [tag] of table.matchAll(/<tag [^>]+writable='true'[^>]*>/g)) {
    const group = attr(tag, 'g1') || attr(header, 'g1')
    const name = attr(tag, 'name')
    const flags = attr(tag, 'flags') || ''
    const type = attr(tag, 'type')
    if (!/^(IFD0|ExifIFD|GPS|IPTC|XMP-[\w-]+)$/.test(group) || !/^[A-Za-z][\w-]+$/.test(name)) continue
    if (
      /Protected|Permanent|Binary|Unsafe|SubDirectory|Struct/.test(flags) ||
      (/^(binary|struct|undef|data|unknown|\?)$/.test(type) && name !== 'UserComment')
    )
      continue
    if (
      /^(SidecarForExtension|XMPToolkit|HasExtendedXMP|ImageWidth|ImageHeight|ExifImageWidth|ExifImageHeight|ColorSpace|ICCProfile|Compression|BitsPerSample|SamplesPerPixel|PhotometricInterpretation|YCbCrSubSampling|PlanarConfiguration|StripOffsets|StripByteCounts|ThumbnailImage|PreviewImage|MakerNote.*|.*Offset|.*ByteCount|.*Digest|.*Padding|.*Data|.*LengthInBytes)$/i.test(
        name,
      )
    )
      continue
    const id = group + ':' + name
    tags.set(id, flags.includes('List') ? 'list' : type)
  }
}
for (const name of [
  'XMP-dc:Title',
  'XMP-exif:GPSLatitude',
  'GPS:GPSLongitudeRef',
  'ExifIFD:DateTimeOriginal',
  'IFD0:Make',
  'IPTC:Keywords',
]) {
  if (!tags.has(name)) throw Error('Missing field ' + name)
}
writeFileSync(join(output, 'tags.json'), JSON.stringify(Object.fromEntries([...tags].sort())))
const parts = []
function pack(folder) {
  for (const entry of readdirSync(join(bin, folder), { withFileTypes: true })) {
    const name = folder + entry.name
    if (entry.isDirectory()) {
      pack(name + '/')
      continue
    }
    if (!entry.isFile() || !/^[\w./+ -]+$/.test(name)) throw Error(name)
    const bytes = readFileSync(join(bin, name))
    const sizes = Buffer.alloc(8)
    sizes.writeUInt32LE(name.length)
    sizes.writeUInt32LE(bytes.length, 4)
    parts.push(sizes, Buffer.from(name), bytes)
  }
}
pack('')
writeFileSync(join(output, 'metadata.deflate'), deflateRawSync(Buffer.concat(parts)))
