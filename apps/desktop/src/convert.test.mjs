import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultTarget, choices, changeFormat, normalized, sampleName } from './convert.ts'

test('only encoder-tested HEIF depth, sampling and range combinations are offered', () => {
  const heif = changeFormat(defaultTarget, 2)
  assert.equal(normalized(heif, 0), null)
  assert.deepEqual(choices(2, 0, 0b100010101), [
    { bits: 10, sampling: [422] },
    { bits: 8, sampling: [420, 444] },
  ])
  assert.deepEqual(choices(2, 2, 0b100010101), [{ bits: 10, sampling: [444] }])
  assert.equal(normalized(heif, 1).bits, 8)
  assert.equal(normalized({ ...heif, space: 2 }, 63), null)
  const png = changeFormat({ ...heif, space: 2 }, 1)
  assert.equal(png.space, 0)
  assert.deepEqual(
    choices(1, 0, 0).map((v) => v.bits),
    [8, 16],
  )
  assert.deepEqual(changeFormat(png, 0), defaultTarget)
})
test('template preview does not expand tokens inside filenames', () => {
  assert.equal(sampleName('{name}_{ext}_{n}', '原片.{n}.HIF', 2), '原片.{n}_HIF_0001.heic')
  for (const bad of [
    '',
    '../a',
    'line\nbreak',
    '{path}',
    '{name}}',
    'aux',
    'LPT1.x',
    '.fhv-hidden',
    'a:stream',
    'a '.repeat(250),
  ])
    assert.equal(sampleName(bad, 'a.bmp', 0), '')
})
