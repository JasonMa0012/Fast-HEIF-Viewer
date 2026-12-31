import assert from 'node:assert/strict'
import test from 'node:test'
import { coordinate, wgs84, capture, timestamp, sample, csvTrack, gpsTags } from './gps.ts'

test('GPS order, range, coordinate reference systems and signed hemispheres', () => {
  const example = coordinate('31.2， 121.5', 'auto')
  assert.deepEqual(coordinate('121.5 31.2', 'auto'), example)
  assert.throws(() => coordinate('30, 50', 'auto'))
  assert.equal(coordinate('30, 50', 'lon').lat, 50)
  assert.equal(coordinate('30, 50', 'lat').lat, 30)
  for (const bad of ['-192, 32', '30,', '32,33,45', 'NaN,0', '-90.1,103'])
    assert.throws(() => coordinate(bad, 'lat'))
  assert.equal(wgs84(example, false), example)
  assert.ok(Math.abs(wgs84(example, true).lon - 121.4955) < 0.001)
  const tags = gpsTags({ lat: -5, lon: -4, alt: -1 }, false)
  assert.equal(tags['GPS:GPSLatitudeRef'], 'S')
  assert.equal(tags['GPS:GPSLongitudeRef'], 'W')
  assert.equal(tags['GPS:GPSAltitudeRef'], '1')
  assert.equal(tags['XMP-exif:GPSLatitude'], '-5.0000000')
  assert.ok(Object.keys(gpsTags(example, true)).every((k) => k.startsWith('XMP-')))
})

test('capture subsecond and offset take precedence over unzoned fallback', () => {
  assert.equal(capture({ 'IFD0:ModifyDate': '2026:05:03 12:00:00' }), '')
  const s = capture({
    'ExifIFD:DateTimeOriginal': '2024:01:01 00:00:02',
    'ExifIFD:OffsetTimeOriginal': '+05:30',
    'ExifIFD:SubSecTimeOriginal': '025',
  })
  assert.equal(timestamp(s, 8), Date.parse('2023-12-31T18:30:02.025Z'))
  assert.equal(timestamp('2023:12:31 23:30:00', -3.5), Date.parse('2024-01-01T03:00:00Z'))
  for (const bad of ['', '2024-02-30T00:00:00Z', '2024:01:01 00:60:00', '2024:01:01 00:00:00+15:00'])
    assert.ok(Number.isNaN(timestamp(bad, 8)))
})
test('CSV aliases, sorted points, gaps, time limits, antimeridian and interpolation', () => {
  const data = csvTrack('\uFEFF时间,经度,纬度,海拔\n1700000004,-179,35,15\n1700000000,179,31,5', 'auto', 8)
  const t = 1700000000000
  assert.deepEqual(sample(data, t + 2000), { lat: 33, lon: -180, alt: 10 })
  assert.equal(sample(data, t + 4000).lat, 35)
  for (const time of [t - 1, t + 4001, NaN]) assert.equal(sample(data, time), undefined)
  assert.equal(
    sample(
      data[0].map((p) => [p]),
      t + 2000,
    ),
    undefined,
  )
  assert.equal(sample([...data, ...data], t + 2000), undefined)
  assert.equal(csvTrack('1700000000,45,78', 'lon', 0)[0][0].lat, 78)
  assert.equal(
    csvTrack('time;lng;lat\n"2024-01-01 00:00:00";2;1', 'auto', 8)[0][0].time,
    Date.UTC(2023, 11, 31, 16),
  )
  for (const bad of [
    'time,lat,lon\nbad,1,2',
    'time,lat,lon\n1700000000,1,2\n1700000000,3,4',
    'time,lat,lon\n1700000000,,44',
  ])
    assert.throws(() => csvTrack(bad, 'auto', 0))
})
