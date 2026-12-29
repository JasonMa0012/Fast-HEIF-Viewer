import test from 'node:test'
import assert from 'node:assert/strict'
import { textScalePreference, textScaleShortcut, textScales } from './textScale.ts'

test('keyboard steps match the settings options and consume shortcuts even at the limits', () => {
  for (const [index, value] of textScales.entries()) {
    assert.equal(textScalePreference(value), value)
    for (const code of ['Equal', 'NumpadAdd']) {
      assert.equal(textScaleShortcut({ ctrlKey: true, code }, value), textScales[index + 1] ?? 150)
    }
    for (const code of ['Minus', 'NumpadSubtract']) {
      assert.equal(textScaleShortcut({ ctrlKey: true, code }, value), textScales[index - 1] ?? 80)
    }
    for (const code of ['Digit0', 'Numpad0']) {
      assert.equal(textScaleShortcut({ ctrlKey: true, code }, value), 100)
    }
  }
  for (const invalid of [0, 77, 350, null, '100', Infinity]) assert.equal(textScalePreference(invalid), 100)
})

test('respect typed signs on international layouts and leave unrelated shortcuts alone', () => {
  for (const key of ['=', '+']) {
    assert.equal(textScaleShortcut({ ctrlKey: true, key, code: 'Minus' }, 100), 110)
  }
  assert.equal(textScaleShortcut({ ctrlKey: true, key: '-', code: 'Digit6' }, 100), 90)
  assert.equal(textScaleShortcut({ ctrlKey: true, key: '0' }, 120), 100)
  assert.equal(textScaleShortcut({ key: '+' }, 100), undefined)
  assert.equal(textScaleShortcut({ ctrlKey: true, key: 'Insert', code: 'Numpad0' }, 120), undefined)
  assert.equal(textScaleShortcut({ ctrlKey: true, altKey: true, key: '+' }, 100), undefined)
  assert.equal(textScaleShortcut({ ctrlKey: true, metaKey: true, key: '-' }, 100), undefined)
  assert.equal(textScaleShortcut({ ctrlKey: true, key: 'f', code: 'KeyF' }, 100), undefined)
})
