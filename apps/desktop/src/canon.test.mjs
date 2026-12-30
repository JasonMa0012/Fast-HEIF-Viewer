import assert from 'node:assert/strict'
import test from 'node:test'
import { canonOptions, canonSettings, defaultCanon, models, peaks } from './canon.ts'
import { LoadQueue } from './loading.ts'
import { setImmediate } from 'node:timers/promises'

test('View Assist detects files on SDR and preserves native HDR unless specified', () => {
  assert.equal(models.length, 18)
  assert.equal(defaultCanon.camera, 'EOS R5 Mark II')
  assert.equal(peaks.flat().length, 20)
  assert.deepEqual(canonSettings(null), defaultCanon)
  assert.deepEqual(
    canonSettings({ mode: 12, screens: 'fake', camera: 'R5', lanes: 17, type: 8, peak: 769 }),
    defaultCanon,
  )
  assert.equal(canonOptions(defaultCanon, false, null), undefined)
  assert.equal(canonOptions(defaultCanon, true, 1), undefined)
  assert.equal(canonOptions({ ...defaultCanon, screens: 'off' }, false, 1), undefined)
  assert.deepEqual(canonOptions(defaultCanon, false, 2), {
    backend: 2,
    options: { camera: 0, type: 0, peak: 721, optimized: 1, lanes: 0 },
  })
  const camera = canonSettings({ screens: 'all', mode: 'camera', camera: 'EOS R5 C', peak: 633 })
  assert.equal(canonOptions(camera, true, 2).options.camera, models.indexOf('EOS R5 C') + 1)
  assert.equal(canonOptions(camera, true, 2).options.peak, 721)
  const direct = canonSettings({ mode: 'manual', type: 2, peak: 769, optimized: false, lanes: 16 })
  assert.deepEqual(canonOptions(direct, false, 1).options, {
    camera: 0,
    type: 2,
    peak: 769,
    optimized: 0,
    lanes: 16,
  })
  assert.equal(canonSettings({ ...direct, type: 3 }).peak, 721)
  assert.equal(canonSettings({ ...direct, lanes: 1.5 }).lanes, 0)
})

test('one background conversion at a time without blocking the visible queue', async () => {
  const queue = new LoadQueue()
  const started = []
  function add(name, priority, assist) {
    const done = Promise.withResolvers()
    const task = {
      priority,
      assist,
      run: () => {
        started.push(name)
        return done.promise
      },
    }
    queue.add(task)
    return { task, finish: done.resolve }
  }
  const idle = add('grid', 3.5, true)
  const focus = add('focus', 3, true)
  const stale = add('stale', 3, true)
  const first = add('first', 1, false)
  await setImmediate()
  assert.deepEqual(started, ['first', 'focus'])
  queue.cancel(stale.task)
  const second = add('second', 0, false)
  await setImmediate()
  assert.deepEqual(started, ['first', 'focus', 'second'])
  focus.finish()
  await setImmediate()
  assert.deepEqual(started, ['first', 'focus', 'second', 'grid'])
  first.finish()
  second.finish()
  idle.finish()
})
