// Test a real packaged WebView2 and native handlers against disposable file copies.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, copyFile, readFile, writeFile, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launch, recycleFixture, useChineseControls, windowProbe } from './cdp.mjs'
import { writeAlbum } from '../../../tests/fixtures.mjs'

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const exe = path.join(out, 'FastHeifViewer', 'FastHeifViewer.exe')
const shots = path.join(out, 'ui-tests')
const root = await mkdtemp(path.join(tmpdir(), 'fhv-accept-'))
const samples = await writeAlbum(path.join(root, 'fixtures'))
const dir = path.join(root, '测试 相册')
const hash = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
const tempFile = (name) => path.join(dir, name)
const xmp = async (name) =>
  (await readFile(tempFile(name), 'latin1')).match(/xmp:Rating(?:>|=")(-?\d)(?:<\/xmp:Rating>|")/)?.[1]
const helpers = path.join(root, 'record args.exe')
const record = path.join(root, 'arguments.txt')
const fixture = await readdir(samples)
const original = Object.fromEntries(
  await Promise.all(fixture.map(async (n) => [n, await hash(path.join(samples, n))])),
)
const times = {}
const report = (s, value) => {
  console.log(s, value ?? 'PASS')
  if (value) times[s] = value
}
let view
try {
  await mkdir(dir)
  for (const name of fixture) await copyFile(path.join(samples, name), tempFile(name))
  const replaced = tempFile('IMG_03.HIF')
  const stamp = new Date('2024-01-02T03:04:05Z')
  await utimes(replaced, stamp, stamp)
  const beforeReplacement = await stat(replaced)
  // This instrumented external editor receives the same Windows argv as HIFtoACR.
  // No photo conversion or Photoshop automation takes place in the regression test.
  const source = path.join(root, 'capture.cs')
  await writeFile(
    source,
    'using System;using System.IO;class Capture{static void Main(string[] args){File.WriteAllLines(Environment.GetEnvironmentVariable("FHV_ARGV"),args);}}',
  )
  execFileSync(
    path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/target:winexe', '/out:' + helpers, source],
    { windowsHide: true },
  )
  view = await launch(exe, [dir], { FHV_ARGV: record, HIFTOACR_PATH: helpers })
  await useChineseControls(view)
  const { evaluate: e, command: c, until: u } = view
  const wait = (expr, ms = 15000) =>
    u(() => e(expr), ms).catch((error) => {
      throw new Error('Condition failed: ' + expr, { cause: error })
    })
  const click = async (selector, { ctrl = false, shift = false, button = 'left', clicks = 1 } = {}) => {
    const pt = await e(
      '(()=>{const el=document.querySelector(' +
        JSON.stringify(selector) +
        ');if(!el)throw Error("missing control");el.scrollIntoView({block:"nearest"});const b=el.getBoundingClientRect();const x=b.x+b.width/2,y=b.y+b.height/2;if(!el.contains(document.elementFromPoint(x,y)))throw Error("control out of view: "+el.outerHTML.slice(0,160));return {x,y}})()',
    )
    for (let clickCount = 1; clickCount <= clicks; ++clickCount) {
      if (clickCount > 1) await delay(90)
      for (const type of ['mousePressed', 'mouseReleased'])
        await c('Input.dispatchMouseEvent', {
          type,
          ...pt,
          button,
          clickCount,
          modifiers: (ctrl ? 2 : 0) + (shift ? 8 : 0),
        })
    }
  }
  const key = async (code, key, vk, modifiers = 0, presses = 1) => {
    for (let i = 0; i <= presses; i++)
      await c('Input.dispatchKeyEvent', {
        type: i === presses ? 'keyUp' : 'keyDown',
        autoRepeat: i > 0 && i < presses,
        code,
        key,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      })
  }
  const settled = () =>
    wait(
      'Number(document.querySelector("main").dataset.pending)===0 && !Object.keys(localStorage).some(k=>k.startsWith("fhv.unfinished."))',
    )
  const names = fixture.filter((n) => /\.hif$/i.test(n))
  const tile = (i) => '.tile[title="' + names[i] + '"]'
  const shot = async (name) => {
    await delay(165)
    await view.screenshot(path.join(shots, name + '.png'))
  }
  const assertUnmodified = async () => {
    for (const [name, digest] of Object.entries(original))
      assert.equal(await hash(tempFile(name)), digest, 'changed on read: ' + name)
  }
  const allReady =
    '[...document.querySelectorAll(".tile .picture")].every(el=>el.dataset.state==="ready")&&document.querySelectorAll(".tile canvas").length>1'
  await wait('!!document.querySelector(".tile canvas")')
  report('launch to first canvas, ms', Date.now() - view.launchedAt)
  await wait('document.querySelector("main").dataset.unread==="0" && ' + allReady)
  assert.equal(await e('document.querySelector(".titlebar").offsetHeight'), 34)
  assert.equal(await e('document.querySelectorAll(".titlebar .button, .split-button").length'), 0)
  // With high display scaling even the initial window can fill the screen.
  // Leave room to test actual maximizing/restoring, without changing the system DPI.
  const fit = await e(`innerWidth >= screen.availWidth - 10
    ? [Math.floor(screen.availWidth * devicePixelRatio * .94), Math.floor(screen.availHeight * devicePixelRatio * .94)]
    : null`)
  windowProbe(
    view,
    `
    $window = $desktop.Find($env:FHV_TEST_PID)
    if ($window -eq [IntPtr]::Zero) { throw 'Viewer missing from test desktop' }
    if ($env:FHV_TEST_DESKTOP -and [TestWindow]::new('').Find($env:FHV_TEST_PID) -ne [IntPtr]::Zero) {
      throw 'Viewer appeared on the interactive desktop'
    }
    if ($env:FHV_FIT_WIDTH) { [TestWindow]::Resize($window, $env:FHV_FIT_WIDTH, $env:FHV_FIT_HEIGHT) }
  `,
    { FHV_FIT_WIDTH: fit?.[0], FHV_FIT_HEIGHT: fit?.[1] },
  )
  if (fit) await wait('innerWidth < screen.availWidth - 10 && ' + allReady)
  const [width, height] = await e('[innerWidth,innerHeight]')
  await click('.titlebar .drag', { clicks: 2 })
  await wait('!!document.querySelector(".system-buttons [title=还原]") && innerWidth>' + width)
  await delay(450) // Let the OS finish its maximize transition before a second double-click.
  await click('.titlebar .drag', { clicks: 2 })
  await wait(
    '!!document.querySelector(".system-buttons [title=最大化]") && innerWidth===' +
      width +
      ' && innerHeight===' +
      height,
  )
  await wait(allReady)
  assert.equal(await e('document.querySelector("main").dataset.view'), 'grid')
  for (const facet of ['rating', 'label']) {
    const rows =
      await e(`[...document.querySelectorAll('[data-group="${facet}"] .facet-values button')].map(b=>{
      const rect=b.getBoundingClientRect()
      return [rect.top,rect.height,b.querySelector('small').getBoundingClientRect().right]
    })`)
    assert.ok(rows.length >= 6)
    assert.ok(
      rows.every(
        ([top, h, right], i) =>
          h > 0 && h <= 20 && Math.abs(right - rows[0][2]) < 0.1 && (!i || top > rows[i - 1][0]),
      ),
    )
  }
  await shot('compact-browser')
  report('Title bar double-click maximizes and restores, single-column rating and label counts align')
  assert.deepEqual(
    await e('[...document.querySelectorAll("[data-group=rating] small")].map(s=>+s.textContent)'),
    [12, 8, 0, 0, 0, 0],
  )
  assert.equal(await e('+document.querySelector("[data-total]").textContent'), names.length)
  const checkHistogram = async (mode) => {
    const hdr = mode === 'hdr'
    await wait(`document.querySelectorAll(".chart[data-mode=${mode}] polyline").length===3`)
    assert.deepEqual(
      await e('[...document.querySelectorAll(".hist-ticks span")].map(s=>s.textContent)'),
      hdr ? ['0', '50', '100', '150', '203', '+2', '+4', '+6'] : ['0', '64', '128', '192', '255'],
    )
    assert.deepEqual(
      await e('[...document.querySelectorAll(".hist-ranges span")].map(s=>s.textContent)'),
      hdr ? ['SDR · nit', 'HDR · EV'] : ['SDR · 8 bit'],
    )
    assert.equal(
      await e('document.querySelector(".hist-stats span:last-child").title'),
      hdr ? '任一通道超过 203 nit 的像素比例' : '任一通道达到 255 的像素比例',
    )
  }
  await checkHistogram(await e('document.querySelector(".mode").dataset.display'))
  await click('[data-write=sidecar]')
  await click('[data-write=original]')
  await click('[data-group=format] [data-value=HIF]')
  await wait(allReady)
  assert.equal(
    await e('[...document.querySelectorAll(".tile canvas")].every(c=>c.dataset.backend==="1")'),
    true,
  )
  await assertUnmodified()
  report('Fast preview plugin, sidecar totals and byte-exact read-only open')
  for (const value of ['light', 'dark']) {
    await c('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] })
    await wait('document.documentElement.dataset.theme==="' + value + '"')
  }
  await c('Emulation.setEmulatedMedia', { features: [] })
  report('Follows light and dark system appearance events')
  for (const mode of ['light', 'dark']) {
    await click('[data-action=settings]')
    await click('[data-theme-choice=' + mode + ']')
    await wait('document.documentElement.dataset.theme==="' + mode + '"')
    if (mode === 'dark') await shot('settings')
    await key('Escape', 'Escape', 27)
    assert.equal(await e('JSON.parse(localStorage.getItem("fhv.theme"))'), mode)
    await shot(mode)
  }
  await click('[data-filter="1"]')
  await wait('document.querySelectorAll(".tile").length===8 && ' + allReady)
  const layout = await e(
    '(()=>{const tiles=[...document.querySelectorAll(".tile")];return tiles.map(t=>{const r=t.getBoundingClientRect(),c=t.querySelector("canvas");return [r.x,r.y,r.width,r.height,c.width,c.height]})})()',
  )
  assert.ok(layout.some((t) => t[2] < t[3]) && layout.some((t) => t[2] > t[3]))
  for (const [, , w, h, cw, ch] of layout)
    assert.ok(Math.abs(w / h - cw / ch) < 0.012, 'incorrect frame aspect')
  for (let i = 1; i < layout.length; i++)
    if (layout[i][1] === layout[i - 1][1])
      assert.ok(Math.abs(layout[i][0] - layout[i - 1][0] - layout[i - 1][2] - 5) < 1)
  await shot('rated')
  const selectionIds = () =>
    e('[...document.querySelectorAll(".tile[aria-selected=true]")].map(t=>Number(t.dataset.index))')
  const filtered = await e('[...document.querySelectorAll(".tile")].map(t=>Number(t.dataset.index))')
  await click(tile(filtered[1]))
  await key('ArrowRight', 'ArrowRight', 39, 8, 2)
  assert.deepEqual(await selectionIds(), filtered.slice(1, 4))
  await key('ArrowLeft', 'ArrowLeft', 37, 8, 3)
  assert.deepEqual(await selectionIds(), filtered.slice(0, 2))
  await key('ArrowRight', 'ArrowRight', 39, 8)
  assert.deepEqual(await selectionIds(), [filtered[1]])
  await click(tile(filtered[3]), { ctrl: true })
  await key('ArrowRight', 'ArrowRight', 39, 10)
  assert.deepEqual(await selectionIds(), [filtered[1], filtered[3], filtered[4]])
  await key('Home', 'Home', 36)
  assert.deepEqual(await selectionIds(), [filtered[0]])
  report('Shift+arrows respect filtered order, auto-repeat, reversal and additive selection')
  await click('[data-filter="1"]')
  await wait('!!document.querySelector(".tile[data-index=\\"0\\"]")')
  await click(tile(0))
  await key('ArrowDown', 'ArrowDown', 40, 8)
  const below = await e('Number(document.querySelector(".tile.focused").dataset.index)')
  assert.ok(below > 0)
  assert.deepEqual(
    await selectionIds(),
    Array.from({ length: below + 1 }, (_, i) => i),
  )
  await key('ArrowUp', 'ArrowUp', 38, 8)
  assert.deepEqual(await selectionIds(), [0])
  await key('End', 'End', 35, 8)
  await wait('document.querySelector(".tile.focused")?.dataset.index==="' + (names.length - 1) + '"')
  assert.ok(await e('document.querySelector("footer").innerText.includes("' + names.length + ' 张已选")'))
  await key('Home', 'Home', 36, 8)
  await wait('document.querySelector(".tile.focused")?.dataset.index==="0"')
  assert.deepEqual(await selectionIds(), [0])
  report('Vertical Shift selection and Shift+End/Home span virtualized grid rows')
  await click(tile(2), { shift: true })
  assert.equal(await e('document.querySelectorAll(".tile[aria-selected=true]").length'), 3)
  await click(tile(1), { ctrl: true })
  await key('KeyR', 'r', 82)
  await u(async () => !!(await stat(record).catch(() => null)))
  assert.deepEqual((await readFile(record, 'utf8')).trim().split(/\r?\n/), [
    tempFile('IMG_01.HIF'),
    tempFile('IMG_03.HIF'),
  ])
  report('Range / additive selection and exact external program paths')
  await key('Space', ' ', 32)
  await wait('!!document.querySelector(".loupe .filename") && Math.abs(innerWidth-screen.width)<2')
  assert.equal(await e('document.querySelector("footer").innerText.includes("1 张已选")'), true)
  await key('Space', ' ', 32)
  await wait('!document.querySelector(".loupe") && innerWidth<screen.width-10 && ' + allReady)
  report('Fullscreen restricts a grid multi-selection to the current image')
  await click(tile(0), { clicks: 2 })
  await wait('!!document.querySelector(".image-stage") && Math.abs(innerWidth-screen.width)<2')
  await delay(350)
  await click('.image-stage', { clicks: 2 })
  await wait('!document.querySelector(".loupe") && innerWidth===' + width + ' && ' + allReady)
  report('Double-click enters and leaves full-screen photo view')
  await click(tile(5))
  for (const edge of [320, 1620]) {
    await e(
      '(()=>{const q=document.querySelector(".quality select");q.value="' +
        edge +
        '";q.dispatchEvent(new Event("change",{bubbles:true}))})()',
    )
    await wait('document.querySelector(".tile[title=\\"IMG_06.HIF\\"] canvas")?.width===' + edge)
  }
  await key('Space', ' ', 32)
  await wait('document.querySelector(".loupe canvas")?.width===1620')
  await wait('Math.abs(innerWidth-screen.width)<2 && Math.abs(innerHeight-screen.height)<2')
  await key('ArrowRight', 'ArrowRight', 39)
  await wait('document.querySelector(".loupe .filename")?.textContent==="IMG_07.HIF"')
  await key('ArrowLeft', 'ArrowLeft', 37)
  await wait('document.querySelector(".loupe .filename")?.textContent==="IMG_06.HIF"')
  await click('.image-stage')
  await wait('document.querySelector(".loupe[data-zoom=true] .detail canvas")?.dataset.edge==="0"', 30000)
  assert.ok(
    await e(
      `(()=>{
        const c=document.querySelector(".loupe .detail canvas"), r=c.getBoundingClientRect()
        const viewport=document.querySelector(".image-stage").getBoundingClientRect()
        return Math.abs(c.width-r.width*devicePixelRatio)<2 && Math.abs(c.height-r.height*devicePixelRatio)<2
          && r.left<=viewport.left+1 && r.right>=viewport.right-1 && r.top<=viewport.top+1 && r.bottom>=viewport.bottom-1
      })()`,
    ),
  )
  await click('.image-stage')
  await e(
    '(()=>{const q=document.querySelector(".quality select");q.value="original";q.dispatchEvent(new Event("change",{bubbles:true}))})()',
  )
  await wait(
    'document.querySelector(".loupe[data-zoom=false] .picture[data-state=ready] canvas")?.width===8192 && document.querySelector(".loupe canvas").height===5464',
    30000,
  )
  report('Full 8192 × 5464 source displayed at original quality')
  await key('Space', ' ', 32)
  await wait('!document.querySelector(".loupe") && !!document.querySelector(".tile canvas")')
  await wait('innerWidth<screen.width-10')
  report('Preview sizes, fullscreen navigation and 1:1 region')
  await e(
    '(()=>{const q=document.querySelector(".quality select");q.value="320";q.dispatchEvent(new Event("change",{bubbles:true}))})()',
  )
  await wait(allReady)
  // Emulate only the DXGI mode event. Decode, IPC and WebGPU use the production path.
  await e('(' + installHdrProbe.toString() + ')()')
  for (const mode of ['sdr', 'hdr', 'sdr']) {
    await e('window.__displayInfo=' + (mode === 'hdr' ? '[true,203]' : '[false,80]'))
    await wait(
      `document.querySelector(".mode").dataset.display==="${mode}" && document.querySelectorAll(".tile canvas[data-mode=${mode}]").length>=3`,
      20000,
    )
    await checkHistogram(mode)
    if (mode === 'hdr') await wait('window.__peak>1', 20000)
  }
  report('Histogram follows SDR, HDR and SDR again on the same PQ photo')
  report('WebGPU extended canvas peak on simulated HDR output', await e('window.__peak'))
  await e('window.fetch=window.__fetch;true')
  await assertUnmodified()
  report('No writes during filtering, layout, external launch or display changes')
  await key('KeyA', 'a', 65, 2)
  await key('Digit5', '5', 53)
  await key('KeyZ', 'z', 90, 2)
  await settled()
  await assertUnmodified()
  await click(tile(0))
  await key('Digit4', '4', 52)
  await delay(230)
  await settled()
  assert.equal(await xmp('IMG_01.HIF'), '4')
  await key('KeyZ', 'z', 90, 2)
  await delay(230)
  await settled()
  await assertUnmodified()
  report('Immediate batch cancellation and restoration of different embedded and sidecar ratings')
  await click(tile(7))
  await click(tile(8), { ctrl: true })
  await click(tile(7), { button: 'right' })
  await click('[data-action=import]')
  await delay(200)
  await settled()
  assert.equal(await xmp('IMG_09.HIF'), '1')
  const embedded = await readFile(tempFile('IMG_08.HIF'), 'latin1')
  assert.match(embedded, /xmp:Label[^<]{0,8}Purple/)
  assert.equal(await hash(tempFile('IMG_08.xmp')), original['IMG_08.xmp'])
  assert.equal(await xmp('IMG_10.HIF'), '0')
  report('Menu writes selected XMP rating / label only')
  await click(tile(8))
  await key('Digit4', '4', 52)
  await delay(200)
  await settled()
  assert.equal(await xmp('IMG_09.HIF'), '4')
  assert.equal(await hash(tempFile('IMG_09.xmp')), original['IMG_09.xmp'])
  await key('Backquote', String.fromCharCode(96), 192)
  await delay(200)
  await settled()
  assert.equal(await xmp('IMG_09.HIF'), '0')
  assert.equal(await hash(tempFile('IMG_09.xmp')), original['IMG_09.xmp'])
  await key('KeyZ', 'z', 90, 2)
  await delay(200)
  await settled()
  assert.equal(await xmp('IMG_09.HIF'), '4')
  const afterEdit = await stat(tempFile('IMG_09.HIF'))
  await key('Digit4', '4', 52)
  await delay(250)
  assert.equal((await stat(tempFile('IMG_09.HIF'))).mtimeMs, afterEdit.mtimeMs)
  await click('[data-write=sidecar]')
  await key('Digit3', '3', 51)
  await delay(250)
  await settled()
  assert.equal(await xmp('IMG_09.xmp'), '3')
  assert.equal(await xmp('IMG_09.HIF'), '4')
  assert.equal((await stat(tempFile('IMG_09.HIF'))).mtimeMs, afterEdit.mtimeMs)
  await click('[data-write=original]')
  report('Independent write targets, switching without writes and no-op edits')
  await click(tile(5))
  await key('Digit2', '2', 50)
  await key('Digit5', '5', 53)
  await delay(200)
  await settled()
  assert.equal(await xmp('IMG_06.HIF'), '5')
  assert.equal(await stat(tempFile('IMG_06.xmp')).catch(() => null), null)
  for (const name of fixture)
    if (!['IMG_06.HIF', 'IMG_08.HIF', 'IMG_09.HIF', 'IMG_09.xmp'].includes(name))
      assert.equal(await hash(tempFile(name)), original[name])
  report('Automatic rating, Backquote, Ctrl+Z and coalesced updates')
  const refresh = async () => {
    const old = await e('document.querySelector("main").dataset.album')
    await key('F5', 'F5', 116)
    await wait(
      'document.querySelector("main").dataset.album!=="' +
        old +
        '" && document.querySelector("main").dataset.unread==="0"',
    )
  }
  await refresh()
  await wait(
    'document.querySelector("main").dataset.unread==="0" && document.querySelectorAll(".tile[title=\\"IMG_06.HIF\\"] .tile-rating svg").length===5',
  )
  await click('.minimum')
  await wait('document.querySelector(".minimum").classList.contains("on")')
  await click('[data-filter="4"]')
  await wait('document.querySelectorAll(".tile").length===2')
  assert.equal(await e('!!document.querySelector("[data-action=failures]")'), false)
  report('Reopen, rating persistence and threshold filter')
  await click('[data-filter="4"]')
  await wait(allReady)
  await click(tile(1))
  await wait('document.querySelector(".status-name")?.textContent==="IMG_02.HIF"')
  const readonly = tempFile('IMG_02.HIF')
  const attrib = path.join(process.env.WINDIR, 'System32/attrib.exe')
  execFileSync(attrib, ['+R', readonly], { windowsHide: true })
  try {
    await key('Digit3', '3', 51)
    await wait('!!document.querySelector("[data-action=failures]")')
    assert.equal(await hash(readonly), original['IMG_02.HIF'])
    assert.equal(
      await e('document.querySelectorAll(".tile[title=\\"IMG_02.HIF\\"] .tile-rating svg").length'),
      0,
    )
  } finally {
    execFileSync(attrib, ['-R', readonly], { windowsHide: true })
  }
  await c('Page.reload')
  await delay(500)
  await wait(
    'document.documentElement.dataset.theme==="dark" && !!document.querySelector("[data-action=failures]") && document.querySelector("main").dataset.unread==="0"',
  )
  await delay(300)
  assert.equal(await hash(readonly), original['IMG_02.HIF'])
  await click('[data-action=failures]')
  await click('[role=dialog] .primary')
  await delay(200)
  await settled()
  assert.equal(await xmp('IMG_02.HIF'), '3')
  report('Read-only denial, no automatic retry on restart, explicit retry and theme persistence')
  await click(tile(2))
  await wait('document.querySelector(".status-name").textContent==="IMG_03.HIF"')
  execFileSync(attrib, ['+R', replaced], { windowsHide: true })
  try {
    await key('Digit2', '2', 50)
    await wait('!!document.querySelector("[data-action=failures]")')
  } finally {
    execFileSync(attrib, ['-R', replaced], { windowsHide: true })
  }
  // Simulate a replacement that retains the file identity, size, timestamps and XMP.
  await writeFile(replaced, await readFile(path.join(samples, 'IMG_04.HIF')))
  await utimes(replaced, stamp, stamp)
  const afterReplacement = await stat(replaced)
  for (const key of ['size', 'mtimeMs', 'birthtimeMs']) {
    assert.equal(afterReplacement[key], beforeReplacement[key])
  }
  await refresh()
  await click('[data-action=failures]')
  await click('[role=dialog] .primary')
  // On a busy drive a retry can still be reading the replacement after 350 ms.
  // Check the bytes and the failure once that operation is actually complete.
  await wait(
    'document.querySelector("main").dataset.pending==="0" && !!document.querySelector("[data-action=failures]")',
  )
  assert.equal(await hash(replaced), original['IMG_04.HIF'])
  assert.equal(await e('!!document.querySelector("[data-action=failures]")'), true)
  report('Unresolved write cannot be retried against a replacement with the same name')
  await writeFile(path.join(shots, 'report.json'), JSON.stringify(times, null, 2))
} catch (err) {
  if (view) {
    console.error(await view.evaluate('document.body.innerText.slice(-1300)').catch(() => ''))
    await view.screenshot(path.join(shots, 'error.png')).catch(() => {})
  }
  throw err
} finally {
  await view?.close()
  if (path.dirname(root) === path.resolve(tmpdir()) && /^fhv-accept-[\da-z]+$/i.test(path.basename(root)))
    await recycleFixture(root)
}

function installHdrProbe() {
  window.__fetch = window.fetch
  window.__displayInfo = [false, 80]
  window.fetch = async (url, ...args) => {
    const res = await window.__fetch(url, ...args)
    if (!String(url).endsWith('/display_info')) return res
    return new Response(JSON.stringify(window.__displayInfo), { headers: res.headers })
  }
  const config = GPUCanvasContext.prototype.configure
  const get = GPUCanvasContext.prototype.getCurrentTexture
  const submit = GPUQueue.prototype.submit
  let frame, device
  GPUCanvasContext.prototype.configure = function (opts) {
    device = opts.device
    config.call(this, { ...opts, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
  }
  GPUCanvasContext.prototype.getCurrentTexture = function () {
    frame = get.call(this)
    return frame
  }
  GPUQueue.prototype.submit = function (commands) {
    submit.call(this, commands)
    if (!frame || !device || window.__peak > 1) return
    const source = frame
    frame = null
    const row = Math.ceil((source.width * 8) / 256) * 256
    const buffer = device.createBuffer({
      size: source.height * row,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })
    const copy = device.createCommandEncoder()
    copy.copyTextureToBuffer({ texture: source }, { buffer, bytesPerRow: row }, [source.width, source.height])
    submit.call(this, [copy.finish()])
    buffer.mapAsync(GPUMapMode.READ).then(() => {
      const raw = new Uint16Array(buffer.getMappedRange())
      let peak = 0
      for (let i = 0; i < raw.length; i++) if (raw[i] < 0x7c00 && raw[i] > peak) peak = raw[i]
      const value = 2 ** ((peak >> 10) - 15) * (1 + (peak & 1023) / 1024)
      window.__peak = Math.max(value, window.__peak || 0)
      buffer.unmap()
      buffer.destroy()
    })
  }
}
