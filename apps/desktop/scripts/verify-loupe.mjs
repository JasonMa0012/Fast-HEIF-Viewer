// Exercise the packaged viewer in a disposable album. Never write a user photo.
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { launch, recycleFixture, useChineseControls } from './cdp.mjs'
import { hif, bitmap } from '../../../tests/fixtures.mjs'

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const album = await mkdtemp(path.join(tmpdir(), 'fhv-native-'))
const file = path.join(album, '01.HIF')
const other = path.join(album, '02.bmp')
const bmp = bitmap()
let view
try {
  await writeFile(file, hif(1, false, { model: 'Canon EOS R5m2', peak: 721 }))
  await writeFile(other, bmp)
  view = await launch(path.join(out, 'FastHeifViewer/FastHeifViewer.exe'), [file])
  await useChineseControls(view)
  const { command, evaluate: e, until } = view
  const q = (s) => 'document.querySelector(' + JSON.stringify(s) + ')'
  const wait = (s) =>
    until(() => e(s), 30000).catch((error) => {
      throw Error(s, { cause: error })
    })
  const click = async (s) => {
    await wait('!!' + q(s))
    await e(q(s) + '.click()')
  }
  const key = async (code, key, n) => {
    for (const type of ['keyDown', 'keyUp'])
      await command('Input.dispatchKeyEvent', {
        type,
        code,
        key,
        windowsVirtualKeyCode: n,
        nativeVirtualKeyCode: n,
      })
  }
  const space = () => key('Space', ' ', 32)
  const name = q('.loupe .filename')
  const zoom = q('.zoom-state')
  const base = q('.loupe .base canvas')
  const patch = q('.loupe .detail canvas')
  const ready =
    'document.querySelector("main")?.dataset.unread==="0" && !!document.querySelector(".tile canvas")'
  const wheel = (deltaY, modifiers = 0) =>
    command('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 400, y: 250, deltaX: 0, deltaY, modifiers })
  const pointer = (type, x, y) =>
    command('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: type === 'mouseMoved' ? 'none' : 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    })
  await wait(ready)
  await space()
  await wait(name + '?.textContent==="01.HIF" && ' + zoom + '?.textContent==="适合" && !!' + base)
  assert.equal(await e('!!document.querySelector(".loupe .float")'), false)
  await wait(q('.loupe .va-badge') + '?.textContent==="Canon V.A"')
  const hdr = await e('document.querySelector("[data-display]").dataset.display==="hdr"')
  if (!hdr) await wait(base + '?.dataset.assist==="optimized"')
  await wheel(-100)
  await wait('!!' + q('[data-action=confirm-wheel]'))
  assert.equal(await e(q('[data-wheel=zoom]') + '.ariaPressed'), 'true')
  await view.screenshot(path.join(out, 'ui-tests/loupe-wheel.png'))
  await click('[data-action=confirm-wheel]')
  await wait(zoom + '.textContent.includes("%") && !document.querySelector("dialog[open]")')
  assert.equal(await e(name + '.textContent'), '01.HIF')
  await wait('localStorage.getItem("fhv.loupe-wheel")===JSON.stringify("zoom")')
  await click('.zoom-state')
  await wait(zoom + '.textContent==="适合"')
  await delay(210)
  await e(
    'window.baseFrame=' +
      base +
      ';window.calls=[];const realFetch=window.fetch;window.fetch=(url,opts)=>{if(/\\/(preview|canon_preview)$/.test(String(url)))window.calls.push(JSON.parse(opts.body).req);return realFetch(url,opts)}',
  )
  // Zoom from the center so the left edge cannot stop the 120 px drag on wide displays.
  const startX = await e('innerWidth / 2')
  await pointer('mousePressed', startX, 250)
  await pointer('mouseReleased', startX, 250)
  await wait(zoom + '.textContent==="100%"')
  await wait('!!' + patch)
  if (!hdr) assert.equal(await e(patch + '.dataset.assist'), 'optimized')
  await wait('window.baseFrame===' + base)
  await e('window.initialPatch=' + patch + ';window.calls=[]')
  const x = () => e('window.baseFrame.getBoundingClientRect().x')
  const original = await x()
  await pointer('mousePressed', startX, 250)
  for (let i = 1; i <= 12; i++) {
    await pointer('mouseMoved', startX + 10 * i, 250 + i)
    await delay(26)
  }
  await delay(150)
  assert.ok(Math.abs((await x()) - original - 120) < 2)
  assert.equal(await e('calls.filter(r=>r.width>0).length'), 0)
  assert.ok(await e('initialPatch===' + patch + ' && baseFrame===' + base))
  await pointer('mouseReleased', startX + 120, 262)
  await wait('!!' + patch + ' && initialPatch!==' + patch)
  assert.ok(Math.abs((await x()) - original - 120) < 2)
  assert.equal(await e('calls.filter(r=>r.width>0).length'), 1)
  assert.ok(await e('baseFrame===' + base))
  console.log(
    'PASS first wheel prompt, fitted/100% state, image moves during drag, one native patch after release',
  )
  await e(`new MutationObserver((_, observer) => {
    const bar = document.querySelector('.loupe-status [data-action=writing] progress')
    if (!bar) return
    window.loupeWriteProgress = [bar.value, bar.max, bar.getBoundingClientRect().width > 0]
    observer.disconnect()
  }).observe(document.querySelector('.loupe-status'), {childList:true, subtree:true})`)
  await click('.loupe [data-label=Green]')
  await wait(
    q('.loupe [data-label=Green]') +
      '.ariaPressed==="true" && document.querySelector("main").dataset.pending==="0"',
  )
  assert.deepEqual(await e('window.loupeWriteProgress'), [0, 1, true])
  assert.equal(await e('!!document.querySelector(".loupe-status progress")'), false)
  await view.screenshot(path.join(out, 'ui-tests/loupe-controls.png'))
  await space()
  await wait(ready + ' && !document.querySelector(".loupe")')
  await command('Page.reload')
  await wait(ready)
  await space()
  await wait(q('.loupe [data-label=Green]') + '?.ariaPressed==="true"')
  await click('.loupe [data-label=""]')
  await wait(
    q('.loupe [data-label=Green]') +
      '.ariaPressed==="false" && document.querySelector("main").dataset.pending==="0"',
  )
  const gridHeight = await e(q('.size input') + '.valueAsNumber')
  await wheel(-100, 2)
  await wait(zoom + '.textContent.includes("%")')
  assert.equal(await e(q('.size input') + '.valueAsNumber'), gridHeight)
  assert.equal(await e('!!document.querySelector("dialog[open]")'), false)
  await space()
  await click('[data-action=settings]')
  await click('[data-wheel=page]')
  await click('.dialog-title button')
  await space()
  await wait(name + '?.textContent==="01.HIF" && !!' + base)
  await wheel(120)
  await wait(name + '?.textContent==="02.bmp" && !!' + base)
  assert.equal(await e(zoom + '.textContent'), '适合')
  assert.equal(await e('!!document.querySelector(".loupe .va-badge")'), false)
  await wheel(-120)
  await wait(name + '?.textContent==="01.HIF"')
  await wait('localStorage.getItem("fhv.loupe-wheel")===JSON.stringify("page")')
  await e('localStorage.removeItem("fhv.loupe-wheel")')
  await command('Page.reload')
  await wait(ready)
  await space()
  await wait(name + '?.textContent==="01.HIF" && !!' + base)
  await wheel(120)
  await click('[data-wheel=page]')
  await click('[data-action=confirm-wheel]')
  await wait(name + '?.textContent==="02.bmp" && !document.querySelector("dialog[open]")')
  await wait('localStorage.getItem("fhv.loupe-wheel")===JSON.stringify("page")')
  assert.deepEqual(await readFile(other), bmp)
  console.log(
    'PASS full-screen label edit, persistence, clear, wheel preference switch, next/previous and non-Canon badge isolation',
  )
} finally {
  await view?.close()
  await recycleFixture(album)
}
