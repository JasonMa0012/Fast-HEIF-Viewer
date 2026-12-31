import assert from 'node:assert/strict'
import test from 'node:test'
import {
  captureSummary,
  defaultFields,
  exposureText,
  gpsText,
  metadataGroups,
  metadataValues,
  needsDetails,
  photoGps,
  upgradeFields,
} from './metadataFields.ts'

const groups = (ids = []) => metadataGroups(ids, true, (key) => key)

test('HEIF metadata without a WIC summary presents the same capture time and exposure', () => {
  const raw = {
    'EXIF.36867': '2024:01:02 11:00:02',
    'EXIF.33434': '0.004',
    'EXIF.33437': '2.8',
    'EXIF.34855': '100',
  }
  const capture = captureSummary(undefined, raw)
  assert.equal(capture.date, '2024-01-02 11:00:02')
  assert.equal(exposureText(capture), '1/250 s · f/2.8 · ISO 100')
  assert.equal(exposureText(captureSummary({ ...capture, iso: '400' }, raw)), '1/250 s · f/2.8 · ISO 400')
  assert.equal(exposureText(captureSummary(undefined, { 'EXIF.33434': '1.5' })), '1.5 s')
  assert.equal(exposureText(captureSummary(undefined, { 'EXIF.33434': '—' })), '')
})

test('metadata choices are unique and available even before opening a file', () => {
  const catalog = groups()
  const ids = catalog.flatMap(({ items }) => items.map(({ id }) => id))
  assert.ok(ids.length >= 180)
  assert.equal(ids.length, new Set(ids).size)
  assert.equal(catalog.find(({ group }) => group === 'GPS').items.length, 32)
  assert.deepEqual(
    catalog[0].items.map(({ id }) => id),
    ['title', 'description', ...defaultFields, 'exposure', 'aperture', 'iso'],
  )
  assert.deepEqual(defaultFields.filter(needsDetails), ['gps'])
  assert.ok(needsDetails('EXIF.42033'))
  assert.ok(needsDetails('modified'))
})

test('both previous defaults migrate without pinning title or description', () => {
  const old = [
    'title',
    'description',
    'camera',
    'lens',
    'focal',
    'date',
    'exposure',
    'aperture',
    'iso',
    'size',
    'bytes',
    'backend',
    'color',
  ]
  assert.deepEqual(defaultFields, [
    'camera',
    'lens',
    'focal',
    'date',
    'gps',
    'settings',
    'size',
    'bytes',
    'backend',
    'color',
  ])
  const previous = ['title', 'description', ...defaultFields]
  assert.deepEqual(upgradeFields(old), defaultFields)
  assert.deepEqual(upgradeFields(previous), defaultFields)
  for (const saved of [
    [],
    old.slice(1),
    [...old, 'GPS.2'],
    ['date', 'iso'],
    defaultFields,
    ['title', ...defaultFields],
    [...defaultFields, 'title', 'description'],
    [...previous, 'EXIF.42033'],
  ]) {
    assert.deepEqual(upgradeFields(saved), saved)
  }
})

test('exposure combines available values only', () => {
  assert.equal(
    exposureText({ exposure: '1/100 s', aperture: 'f/1.8', iso: '800' }),
    '1/100 s · f/1.8 · ISO 800',
  )
  assert.equal(exposureText({ exposure: '', aperture: 'f/4', iso: '200' }), 'f/4 · ISO 200')
  assert.equal(exposureText({ exposure: '', aperture: '', iso: '' }), '')
  assert.equal(exposureText(undefined), '')
})

test('GPS reads DMS with references, XMP and sidecar pairs independently, including zero', () => {
  const exif = { 'GPS.1': 'S', 'GPS.2': '34, 7, 30', 'GPS.3': 'W', 'GPS.4': '120, 30, 0' }
  const xmp = { 'XMP.exif:GPSLatitude': '20,15.75N', 'XMP.exif:GPSLongitude': '110,30,0E' }
  assert.equal(gpsText(photoGps({ ...exif, ...xmp })), '-34.125000, -120.500000')
  assert.equal(gpsText(photoGps(xmp)), '20.262500, 110.500000')
  assert.equal(gpsText(photoGps(exif, ['0', '0'])), '0.000000, 0.000000')
  assert.equal(gpsText(photoGps({}, ['-90', '180'])), '-90.000000, 180.000000')
  assert.deepEqual(photoGps(exif, ['90,1N', '0']), photoGps(exif))
  assert.deepEqual(photoGps({ ...exif, 'GPS.1': 'E', ...xmp }), photoGps(xmp))
  assert.equal(photoGps({ 'GPS.1': 'N', 'GPS.2': '30,0,0', 'XMP.exif:GPSLongitude': '123' }), undefined)
  for (const bad of ['', '34,', '90,0,0.1', '-1, 0, 0', '0,60,0', '0,0,60', '0,0,—', 'NaN,0,0']) {
    assert.equal(photoGps({ ...exif, 'GPS.2': bad }), undefined)
  }
  for (const pair of [
    ['', '0'],
    ['-91', '30'],
    ['45', '181'],
    ['30W', '45E'],
    ['1', '2,3'],
    ['NaN', '0'],
    ['14,60N', '1W'],
  ]) {
    assert.equal(photoGps({}, pair), undefined)
  }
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
