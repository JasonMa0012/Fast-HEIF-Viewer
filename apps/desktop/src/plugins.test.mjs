import test from 'node:test'
import assert from 'node:assert/strict'
import { pluginSettings, pluginEnabled, togglePlugin } from './plugins.ts'

test('old master setting, per-DLL overrides and reinstall preserve independent choices', () => {
  for (const enabled of [true, false]) {
    const old = pluginSettings(enabled)
    const saved = togglePlugin(old, 'Canon')
    const next = pluginSettings(JSON.parse(JSON.stringify(saved)))
    assert.equal(pluginEnabled(old, 'Canon'), enabled)
    assert.equal(pluginEnabled(next, 'CANON'), !enabled)
    assert.equal(pluginEnabled(next, 'Other'), enabled)
    const both = togglePlugin(next, 'Other')
    assert.equal(pluginEnabled(both, 'Canon'), !enabled)
    assert.equal(pluginEnabled(both, 'other'), !enabled)
    assert.deepEqual(togglePlugin(next, 'canon'), old)
  }
})

test('malformed plugin preferences are sanitized', () => {
  assert.deepEqual(pluginSettings(null), pluginSettings(true))
  assert.deepEqual(pluginSettings({ exceptions: ['Canon', 'CANON', 4, null, ''] }).exceptions, ['canon'])
  assert.deepEqual(pluginSettings({ defaultEnabled: false, exceptions: {} }), pluginSettings(false))
})
