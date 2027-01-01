import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'

// Resolve Vite's extensionless imports in Node and avoid loading import.meta.glob.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './i18n')
      return { shortCircuit: true, url: 'data:text/javascript,export const t=String,errorText=String' }
    if (['./pixels', './loading', './model'].includes(specifier)) return next(specifier + '.ts', context)
    return next(specifier, context)
  },
})
const { Session } = await import('./session.ts')
hooks.deregister()

function fixture(summary) {
  const saved = new Map()
  const writes = []
  globalThis.localStorage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: (key) => saved.delete(key),
  }
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke(command, { edit }) {
        if (command === 'release_metadata_workers') return
        if (command === 'inspect') return [{ ...summary }]
        if (command !== 'save_metadata') throw new Error(command)
        writes.push(edit)
        return { ...summary }
      },
    },
  }
  async function open(mode) {
    const album = { root: 'test', id: 1, focus: 0, entries: [{ name: '1.HIF', image: true }] }
    const ready = Promise.withResolvers()
    const session = new Session(album, ready.resolve, ready.reject, mode)
    session.start(1)
    await ready.promise
    return session
  }
  return { writes, open, saved }
}

// Resolve native writes individually so ordering and limits don't depend on timers or disk speed.
function controlledWrites(names, medium = 'fixed') {
  const { saved } = fixture({})
  const entries = names.map((name) => ({ name, revision: 'initial', image: true, rating: 0 }))
  const s = new Session(
    { id: 1, root: 'test', medium, entries },
    () => {},
    () => {},
  )
  const started = Promise.withResolvers()
  const calls = []
  const releases = []
  window.__TAURI_INTERNALS__.invoke = (command, { id, edit, ids }) => {
    if (command === 'release_metadata_workers') return releases.push(s.pending)
    if (command === 'inspect') return [{ id: ids[0], revision: 'initial', rating: 0 }]
    assert.equal(command, 'save_metadata')
    const { promise, resolve, reject } = Promise.withResolvers()
    calls.push({ id, edit, resolve, reject })
    started.resolve()
    return promise
  }
  const finish = async (index, failed = false) => {
    const { id, edit, resolve, reject } = calls[index]
    if (failed) reject(new Error('denied'))
    else resolve({ id, revision: 'r' + index, rating: edit.rating ?? 0 })
    await setImmediate()
  }
  const journal = () => JSON.parse(saved.get('fhv.unfinished.test') ?? '[]')
  return { s, started: started.promise, calls, finish, journal, releases }
}

test('GPS runs in bounded parallel slots, refills out of order and waits for the last write', async () => {
  const names = Array.from({ length: 6 }, (_, id) => id + '.HIF')
  const { s, started, calls, finish, journal, releases } = controlledWrites(names)
  s.editTags(new Map(names.map((_, id) => [id, { 'GPS:GPSLatitude': String(id + 10) }])))
  assert.deepEqual(s.writeProgress, { done: 0, total: 6 })
  let settled = false
  const saved = s.whenSaved().then(() => {
    settled = true
  })
  await started
  assert.deepEqual(
    calls.map((c) => c.id),
    [0, 1, 2, 3],
  )
  await finish(2)
  assert.equal(calls[4].id, 4)
  assert.deepEqual(s.writeProgress, { done: 1, total: 6 })
  assert.deepEqual(
    journal()
      .map((x) => x.name)
      .sort(),
    names.filter((_, id) => id !== 2),
  )
  assert.doesNotMatch(JSON.stringify(journal()), /GPSLatitude/)
  await finish(4, true)
  assert.equal(calls[5].id, 5)
  for (const i of [1, 3, 5]) await finish(i)
  assert.equal(settled, false)
  assert.deepEqual(s.writeProgress, { done: 5, total: 6 })
  assert.deepEqual(releases, [])
  await finish(0)
  await saved
  assert.deepEqual(releases, [0])
  assert.equal(s.writeProgress, null)
  assert.deepEqual(
    journal().map((x) => x.name),
    ['4.HIF'],
  )
  assert.equal(s.failures[0].advanced, true)
})

test('Quick edits serialize overlapping XMP names and take the revision at dispatch', async () => {
  const { s, started, calls, finish } = controlledWrites(['A.JPG', 'a.raw', 'a.jpg.png', 'b.HIF'], 'network')
  s.rate([0, 1, 2, 3], 3)
  await started
  assert.deepEqual(
    calls.map((c) => c.id),
    [0, 3],
  )
  s.change([0], { label: 'Blue' })
  await finish(1)
  assert.equal(calls.length, 2)
  await finish(0)
  assert.deepEqual(
    calls.map((c) => c.id),
    [0, 3, 1, 2],
  )
  assert.equal(s.album.entries[0].label, 'Blue')
  await finish(2)
  assert.equal(calls.length, 4)
  await finish(3)
  assert.equal(calls[4].edit.revision, 'r0')
  assert.deepEqual(calls[4].edit.changes, { label: 'Blue' })
  await finish(4)
  await s.whenSaved()
  assert.equal(s.pending, 0)
})

test('Undo during a batch cancels queued items and only restores successful writes', async () => {
  const { s, started, calls, finish, journal } = controlledWrites(['a.jpg', 'b.jpg', 'c.jpg'], 'removable')
  s.editTags(new Map([0, 1, 2].map((id) => [id, { 'XMP-dc:Title': 'private' }])))
  await started
  assert.equal(calls.length, 2)
  s.undo()
  assert.deepEqual(s.writeProgress, { done: 0, total: 4 })
  assert.doesNotMatch(JSON.stringify(journal()), /private|c\.jpg/)
  await finish(1)
  assert.equal(calls[2].id, 1)
  assert.equal(calls[2].edit.undo, calls[1].edit.sequence)
  assert.equal(calls[2].edit.revision, 'r1')
  await finish(0, true)
  assert.deepEqual(s.writeProgress, { done: 2, total: 3 })
  await finish(2)
  assert.equal(calls.length, 3)
  assert.deepEqual(
    journal().map((x) => x.name),
    ['a.jpg'],
  )
  assert.equal(s.pending, 0)
})

test('Switching targets, existing values and canceled rapid ratings cause no writes', async () => {
  const { open, writes } = fixture({
    id: 0,
    revision: 'a',
    rating: 3,
    originalRating: 3,
    label: 'Blue',
    title: 'Camera',
    sidecarValues: { rating: 0, label: '', title: null },
  })
  const s = await open('original')
  s.rate([0], 3)
  s.change([0], { label: 'Blue', title: 'Camera' })
  s.change([0], 'reset')
  assert.equal(s.pending, 0)
  s.setWriteMode('sidecar')
  assert.equal(s.album.entries[0].rating, 0)
  assert.equal(s.album.entries[0].label, '')
  assert.equal(s.album.entries[0].title, 'Camera')
  s.rate([0], 5)
  s.rate([0], 0)
  assert.equal(s.pending, 0)
  s.setWriteMode('original')
  assert.equal(s.album.entries[0].rating, 3)
  s.setWriteMode('sidecar')
  s.change([0], { label: 'Red', title: 'Camera' })
  await s.whenSaved()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].mode, 'sidecar')
  assert.deepEqual(writes[0].changes, { label: 'Red' })
})

test('Explicit zero overrides legacy sidecar stars only for the same versions in original mode', async () => {
  const summary = { id: 0, revision: 'a', rating: 4, originalRating: 0, sidecarValues: { rating: 4 } }
  const { open, writes } = fixture(summary)
  const s = await open('original')
  assert.equal(s.album.entries[0].rating, 4)
  s.rate([0], 0)
  await s.whenSaved()
  assert.equal(writes[0].mode, 'original')
  assert.equal(s.album.entries[0].rating, 0)
  assert.equal((await open('original')).album.entries[0].rating, 0)
  assert.equal((await open('sidecar')).album.entries[0].rating, 4)
  s.undo()
  await s.whenSaved()
  assert.equal(writes[1].undo, writes[0].sequence)
  assert.equal(s.album.entries[0].rating, 4)
  s.rate([0], 0)
  await s.whenSaved()
  summary.revision = 'external'
  assert.equal((await open('original')).album.entries[0].rating, 4)
})

test('Upgrade preserves a cleared rating only for the first matching content sample', async () => {
  const old = 'a'.repeat(64)
  const summary = { id: 0, revision: old, rating: 4, originalRating: 0, sidecarValues: { rating: 4 } }
  const { open, writes } = fixture(summary)
  const session = await open('original')
  session.rate([0], 0)
  await session.whenSaved()
  summary.revision = old + '.' + 'b'.repeat(64)
  assert.equal((await open('original')).album.entries[0].rating, 0)
  summary.revision = old + '.' + 'c'.repeat(64)
  assert.equal((await open('original')).album.entries[0].rating, 4)
  assert.equal(writes.length, 1)
})

test('A failed sidecar edit cannot be retried against the original after restart', async () => {
  const { open, writes } = fixture({ id: 0, revision: 'a', rating: 1, originalRating: 1 })
  const s = await open('sidecar')
  const api = window.__TAURI_INTERNALS__
  const invoke = api.invoke
  api.invoke = (command, args) => {
    if (command === 'save_metadata') throw new Error('access denied')
    return invoke(command, args)
  }
  s.rate([0], 5)
  await s.whenSaved()
  assert.equal(s.failures[0].mode, 'sidecar')
  api.invoke = invoke
  const reopened = await open('original')
  reopened.retry()
  assert.equal(reopened.pending, 0)
  assert.equal(reopened.failures.length, 1)
  reopened.setWriteMode('sidecar')
  reopened.retry()
  await reopened.whenSaved()
  assert.deepEqual(
    writes.map((edit) => edit.mode),
    ['sidecar'],
  )
  assert.equal(reopened.failures.length, 0)
})

test('Batch metadata values stay out of recovery storage and undo addresses the exact write', async () => {
  const { open, writes, saved } = fixture({ id: 0, revision: 'a', rating: 1, originalRating: 1 })
  const s = await open('sidecar')
  const tags = { 'XMP-exif:GPSLatitude': '-21.1234567', 'XMP-dc:Title': 'private title' }
  const changes = new Map([[0, tags]])
  assert.equal(s.editTags(changes), true)
  assert.doesNotMatch([...saved.values()].join(''), /21\.1234567|private title/)
  s.undo()
  await s.whenSaved()
  assert.equal(writes.length, 0)
  assert.equal(s.editTags(changes), true)
  await s.whenSaved()
  assert.deepEqual(writes[0].tags, tags)
  assert.equal(writes[0].mode, 'sidecar')
  s.undo()
  await s.whenSaved()
  assert.equal(writes[1].undo, writes[0].sequence)
  assert.equal(writes[1].tags, undefined)
})

test('Restart cannot replay a failed advanced write as a sidecar import', async () => {
  const { open, writes, saved } = fixture({
    id: 0,
    revision: 'a',
    rating: 1,
    originalRating: 1,
    hasSidecar: true,
  })
  const s = await open('original')
  const api = window.__TAURI_INTERNALS__
  const invoke = api.invoke
  api.invoke = (command, args) => {
    if (command === 'save_metadata') throw new Error('access denied')
    return invoke(command, args)
  }
  assert.equal(s.editTags(new Map([[0, { 'XMP-exif:GPSLongitude': '101.1234567' }]])), true)
  await s.whenSaved()
  assert.doesNotMatch([...saved.values()].join(''), /101\.1234567/)
  api.invoke = invoke
  const reopened = await open('original')
  assert.equal(reopened.failures[0].advanced, true)
  reopened.retry()
  await reopened.whenSaved()
  assert.equal(writes.length, 0)
  assert.equal(reopened.failures.length, 1)
})
