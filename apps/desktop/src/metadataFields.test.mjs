import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultFields, metadataGroups, metadataValues, needsDetails } from './metadataFields.ts'

const groups = (ids = []) => metadataGroups(ids, true, (key) => key)

test('metadata choices are unique and available even before opening a file', () => {
  const catalog = groups()
  const ids = catalog.flatMap(({ items }) => items.map(({ id }) => id))
  assert.ok(ids.length >= 180)
  assert.equal(ids.length, new Set(ids).size)
  assert.equal(catalog.find(({ group }) => group === 'GPS').items.length, 32)
  assert.deepEqual(
    catalog[0].items.map(({ id }) => id),
    defaultFields,
  )
  assert.equal(defaultFields.length, 13)
  assert.ok(!defaultFields.some(needsDetails))
  assert.ok(needsDetails('EXIF.42033'))
  assert.ok(needsDetails('modified'))
})

test('WIC HEIF and JPEG fields have stable, directory-specific identifiers', () => {
  const fields = {
    '/ifd/{ushort=271}': 'Canon',
    '/ifd/{ushort=34665}/{ushort=42036}': 'RF50mm',
    '/ifd/{ushort=34665}/{ushort=40965}/{ushort=1}': 'R98',
    '/ifd/{ushort=34853}/{ushort=1}': 'N',
    '/ifd/{ushort=34853}/{ushort=2}': '34, 21, 58.4',
    '/xmp/xmp:Rating': '0',
  }
  const jpeg = Object.fromEntries(Object.entries(fields).map(([key, value]) => ['/app1' + key, value]))
  const expected = {
    'IFD.271': 'Canon',
    'EXIF.42036': 'RF50mm',
    'INTEROP.1': 'R98',
    'GPS.1': 'N',
    'GPS.2': '34, 21, 58.4',
    'XMP.xmp:Rating': '0',
  }
  assert.deepEqual(metadataValues(fields), expected)
  assert.deepEqual(metadataValues(jpeg), expected)
})

test('JPEG APP1 paths, default XMP language, keywords and localized alternatives', () => {
  assert.deepEqual(
    metadataValues({
      '/app1/{ushort=0}/{ushort=274}': '6',
      '/app1/{ushort=0}/{ushort=34665}/{ushort=33437}': '1.4',
      '/xmp/dc:title/x-default': 'Title',
      '/xmp/dc:title/zh-CN': '标题',
      '/xmp/dc:subject/{ulong=10}': 'dogs',
      '/xmp/dc:subject/{ulong=2}': 'cats',
    }),
    {
      'IFD.274': '6',
      'EXIF.33437': '1.4',
      'XMP.dc:title': 'Title',
      'XMP.dc:title/zh-CN': '标题',
      'XMP.dc:subject': 'cats, dogs',
    },
  )
})

test('dynamic tags supplement the catalog and selected unknown tags remain removable', () => {
  const fields = metadataValues({
    '/xmp/ns:Custom': 'example',
    '/ifd/exif/{ushort=42036}': 'RF50mm',
    '/ifd/exif/{ushort=65000}': '123',
  })
  const saved = ['EXIF.65000', '/other/CodecField']
  const choices = groups([...saved, ...Object.keys(fields)])
  const byId = (id) =>
    choices.filter(({ items }) => items.some((item) => item.id === id)).map(({ group }) => group)
  assert.deepEqual(byId('EXIF.42036'), ['镜头'])
  assert.deepEqual(byId('EXIF.65000'), ['其他元数据'])
  assert.deepEqual(byId('XMP.ns:Custom'), ['内嵌 XMP'])
  assert.deepEqual(byId('/other/CodecField'), ['其他元数据'])
})
