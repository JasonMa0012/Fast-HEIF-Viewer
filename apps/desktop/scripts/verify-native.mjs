// Run the packaged EXE alone. The fixture directory is never passed to the viewer.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch, recycleFixture } from './cdp.mjs'
import { writeAlbum } from '../../../tests/fixtures.mjs'

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const program = 'FastHeifViewer.exe'
const temp = path.resolve(tmpdir())
const root = await mkdtemp(path.join(temp, 'fhv-native-'))
const fixtures = await writeAlbum(path.join(root, 'fixtures'))
const files = ['IMG_06.HIF', 'IMG_20.HIF']
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fixtureHashes = () =>
  Promise.all(files.map(async (name) => sha(await readFile(path.join(fixtures, name)))))
const hashes = await fixtureHashes()
const app = path.join(root, 'app')
const album = path.join(root, '照片 副本')
const exe = path.join(app, program)
const screenshot = path.join(out, 'ui-tests', 'native-wic.png')

async function verify(view) {
  const { command, evaluate, until } = view
  const tile = '.tile[data-index="0"]'
  const first = `document.querySelector('${tile}')`
  const stars = `${first}.querySelectorAll('.tile-rating svg').length`
  const ready = '.picture[data-state="ready"] canvas[data-backend="0"]'
  await until(() => evaluate(`document.querySelectorAll('.tile ${ready}').length === 2`), 60_000)
  const items = await evaluate(`[...document.querySelectorAll('.tile')].map(el => {
    const canvas = el.querySelector('${ready}')
    return [el.title, canvas.width, canvas.height, canvas.dataset.mode]
  })`)
  assert.deepEqual(
    items.map(([name]) => name),
    files,
  )
  assert.ok(items[0][1] > items[0][2] && items[1][1] < items[1][2], 'WIC must orient both previews')
  await evaluate('document.querySelector("[data-action=converter]").click()')
  await until(() => evaluate('!!document.querySelector("[data-action=export]:enabled")'))
  assert.equal(await evaluate('!!document.querySelector(".export-plugin")'), false)
  await evaluate('document.querySelector(".dialog-title button").click()')
  await until(() => evaluate('!document.querySelector("dialog[open]")'))
  const point = await evaluate(`(() => {
    const rect = ${first}.getBoundingClientRect()
    return {x:rect.left+rect.width/2, y:rect.top+rect.height/2}
  })()`)
  for (const type of ['mousePressed', 'mouseReleased']) {
    await command('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  }
  await until(() => evaluate(`${first}.getAttribute('aria-selected') === 'true' && ${stars} === 0`))
  const firstPath = path.join(album, files[0])
  const secondPath = path.join(album, files[1])
  const initial = await readFile(firstPath)
  assert.equal(sha(initial), hashes[0], 'Opening a folder must not write metadata')
  assert.equal(sha(await readFile(secondPath)), hashes[1])
  // This exact test fixture has one unambiguous, one-digit embedded rating.
  const marker = '<xmp:Rating>0</xmp:Rating>'
  const at = initial.indexOf(marker)
  assert.ok(at > 0 && at === initial.lastIndexOf(marker), 'Expected an unrated fixture')
  const digit = at + '<xmp:Rating>'.length
  async function rate(code, key, keyCode, rating) {
    for (const type of ['keyDown', 'keyUp']) {
      await command('Input.dispatchKeyEvent', {
        type,
        code,
        key,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      })
    }
    await until(() =>
      evaluate(`${stars} === ${rating} &&
      !Object.keys(localStorage).some(k => k.startsWith('fhv.unfinished.'))`),
    )
    const written = await readFile(firstPath)
    assert.equal(written[digit], String(rating).charCodeAt(0), 'Embedded xmp:Rating did not match the UI')
    const expected = Buffer.from(initial)
    expected[digit] = String(rating).charCodeAt(0)
    assert.equal(sha(written), sha(expected), 'A byte outside the rating changed')
    assert.equal(sha(await readFile(secondPath)), hashes[1], 'An unselected image changed')
  }
  await rate('Digit3', '3', 51, 3)
  await view.screenshot(screenshot)
  await rate('Backquote', '`', 192, 0)
  assert.deepEqual((await readdir(album)).sort(), files, 'Unexpected sidecar or staging file')
  return items
}

let viewer
try {
  await mkdir(app)
  await mkdir(album)
  await copyFile(path.join(out, 'FastHeifViewer', program), exe)
  assert.deepEqual(await readdir(app), [program])
  for (const file of files) await copyFile(path.join(fixtures, file), path.join(album, file))
  viewer = await launch(exe, [album])
  const items = await verify(viewer)
  await viewer.close()
  assert.deepEqual(await fixtureHashes(), hashes)
  console.log(
    JSON.stringify({
      nativeOnly: true,
      items,
      keys: ['Digit3', 'Backquote'],
      hashesUnchanged: true,
      screenshot,
    }),
  )
} catch (error) {
  if (viewer) {
    const state = await viewer.evaluate('document.body.innerText.slice(-1500)').catch(() => '')
    console.error(state)
    await viewer.screenshot(path.join(out, 'ui-tests', 'native-error.png')).catch(() => {})
  }
  throw error
} finally {
  await viewer?.close()
  if (path.dirname(root) === temp && /^fhv-native-[a-z0-9]+$/i.test(path.basename(root))) {
    await recycleFixture(root)
  }
}
