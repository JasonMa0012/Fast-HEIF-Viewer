import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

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
