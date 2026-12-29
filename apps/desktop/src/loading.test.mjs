import test from 'node:test'
import assert from 'node:assert/strict'
import { LoadQueue, PreviewTuner, limits, neighbors } from './loading.ts'
import { setImmediate } from 'node:timers/promises'

test('prefetch follows filtered order, turns around and stops at the configured depth', () => {
  const order = [70, 1, 13, 25, 3, 4, 0, 18, 42, 9]
  assert.deepEqual(neighbors(order, 4, 5, 1, 4), [0, 25, 18, 42])
  assert.deepEqual(neighbors(order, 4, 5, -1, 4), [25, 0, 13, 1])
  assert.deepEqual(neighbors(order, 0, 2, -1, 3), [25, 3, 4])
  assert.deepEqual(neighbors(order, 6, 9, 1, 0), [])
  assert.deepEqual(neighbors(order, 6, 9, 1, 20), [4, 3, 25, 13, 1, 70])
})

test('clamp invalid stored preferences and honor zero for expiry and prefetch', () => {
  const v = limits({
    parallel: 12,
    maximum: 5,
    days: 0,
    grid: 0,
    loupe: -1,
    memory: Infinity,
    location: true,
  })
  assert.equal(v.parallel, 5)
  assert.equal(v.days, 0)
  assert.equal(v.grid, 0)
  assert.equal(v.loupe, 0)
  assert.equal(v.memory, limits().memory)
  assert.equal(v.location, '')
})

function batch(tuner, ms, edge = 320) {
  for (let i = 0; i < 6; i++) tuner.sample(edge, ms, tuner.plan.parallel)
}

test('automatic mode adjusts background concurrency, reserves a visible slot and respects drive limits', () => {
  assert.equal(limits().auto, true)
  const fast = new PreviewTuner(limits(), 'fixed')
  batch(fast, 5)
  batch(fast, 5, 640)
  assert.equal(fast.plan.parallel, 2)
  assert.equal(fast.foreground, 3)
  const initial = fast.plan.grid
  fast.scroll(32)
  assert.ok(fast.plan.grid > initial)
  fast.scroll(0)
  assert.equal(fast.plan.grid, initial)
  const slow = new PreviewTuner(limits({ network: 6, grid: 44, loupe: 5 }), 'network')
  batch(slow, 150)
  assert.equal(slow.plan.parallel, 5)
  batch(slow, 240, 640)
  assert.equal(slow.plan.parallel, 6)
  assert.equal(slow.foreground, 6)
  slow.scroll(120)
  assert.equal(slow.plan.grid, 44)
  assert.equal(slow.plan.loupe, 5)
  const single = new PreviewTuner(limits({ removable: 1, grid: 0, loupe: 0 }), 'removable')
  batch(single, 350)
  single.scroll(60)
  assert.equal(single.foreground, 1)
  assert.equal(single.plan.grid, 0)
  assert.equal(single.plan.loupe, 0)
})

test('back off when simultaneous reads stop improving throughput and ignore stale or full-size timings', () => {
  const tuner = new PreviewTuner(limits(), 'fixed')
  batch(tuner, 100)
  assert.equal(tuner.plan.parallel, 5)
  const previous = tuner.plan
  batch(tuner, 2000, 0)
  batch(tuner, 2000, 3200)
  for (let i = 0; i < 6; i++) tuner.sample(320, 2000, 4)
  assert.equal(tuner.plan, previous)
  batch(tuner, 160)
  assert.equal(tuner.plan.parallel, 4)
  for (let i = 0; i < 4; i++) batch(tuner, 100)
  assert.equal(tuner.plan.parallel, 4)
  batch(tuner, 100)
  assert.equal(tuner.plan.parallel, 5)
})

test('manual settings stay fixed across changes of speed and load times', () => {
  const tuner = new PreviewTuner(limits({ auto: false, parallel: 3, grid: 15, loupe: 1 }), 'fixed')
  tuner.scroll(50)
  batch(tuner, 150)
  assert.deepEqual(tuner.plan, { parallel: 3, grid: 15, loupe: 1, thumbnailsFirst: 0 })
  assert.equal(tuner.foreground, 8)
})

test('scheduler reserves burst capacity for visible work, prioritizes it, and clamps on slow media', async () => {
  const queue = new LoadQueue()
  const settings = limits({ auto: false, parallel: 2, maximum: 4, network: 3, removable: 1 })
  queue.configure(settings, 'network')
  const tasks = []
  const add = (name, priority, large = false) => {
    const done = Promise.withResolvers()
    const task = {
      priority,
      large,
      run: () => {
        tasks.push(name)
        return done.promise
      },
    }
    queue.add(task)
    return { task, finish: done.resolve }
  }
  const a = add('a', 5),
    b = add('b', 6)
  const skipped = add('obsolete', 4)
  queue.cancel(skipped.task)
  const c = add('c', 7)
  await setImmediate()
  assert.deepEqual(tasks, ['a', 'b'])
  const d = add('large', 1, true),
    e = add('large2', 0, true)
  const f = add('small', 2)
  await setImmediate()
  assert.deepEqual(tasks, ['a', 'b', 'large2'])
  queue.configure(settings, 'fixed')
  await setImmediate()
  assert.equal(tasks.at(-1), 'small')
  queue.configure(settings, 'removable')
  a.finish()
  b.finish()
  e.finish()
  await setImmediate()
  assert.equal(tasks.length, 4)
  f.finish()
  await setImmediate()
  assert.equal(tasks.at(-1), 'large')
  d.finish()
  await setImmediate()
  assert.equal(tasks.at(-1), 'c')
  c.finish()
})
