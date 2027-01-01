// Check the packaged viewer in an isolated WebView profile, using WIC-native BMPs.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bitmap } from '../../../tests/fixtures.mjs'
import { launch, recycleFixture, useChineseControls } from './cdp.mjs'

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const root = await mkdtemp(path.join(tmpdir(), 'fhv-files-'))
const album = path.join(root, 'Album')
let view
try {
  await mkdir(album)
  await writeFile(path.join(album, '01-black.bmp'), bitmap().fill(8, 54))
  await writeFile(path.join(album, '02-white.bmp'), bitmap().fill(246, 54))
  await writeFile(path.join(album, '03-color.bmp'), bitmap())
  // Start at native 1:1. Emulation alone can still blend the one-pixel
  // selection keyline at fractional Windows scaling. Test zoom separately below.
  view = await launch(
    path.join(out, 'FastHeifViewer', 'FastHeifViewer.exe'),
    [album],
    { FHV_DATA_DIR: '', TEMP: root, TMP: root },
    ['--force-device-scale-factor=1'],
  )
  await useChineseControls(view)
  const { command, evaluate: e, until } = view
  const wait = (expr) =>
    until(() => e(expr)).catch((cause) => {
      throw new Error('Waiting for ' + expr, { cause })
    })
  const select = 'select[data-setting=text-scale]'
  // Fractional Windows DPI can leave a small rounding error in CDP's emulated ratio.
  const ratio = (target) => `Math.abs(devicePixelRatio-${target}) < 0.0001`
  const interfaceScale = 'select[data-setting=ui-scale]'
  const query = (s) => 'document.querySelector(' + JSON.stringify(s) + ')'
  const setScale = async (selector, percent) =>
    e(
      `(()=>{const el=${query(selector)};el.value='${percent}';el.dispatchEvent(new Event('change',{bubbles:true}))})()`,
    )
  const click = async (s) => {
    await wait('!!' + query(s))
    await e(query(s) + '.click()')
  }
  const key = async (code, name, vk, modifiers = 2) => {
    for (const type of ['keyDown', 'keyUp'])
      await command('Input.dispatchKeyEvent', {
        type,
        code,
        key: name,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
        isKeypad: code.startsWith('Numpad'),
      })
  }
  const size = (width, height) =>
    command('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    })
  const saved = (n) => wait('Number(localStorage.getItem("fhv.text-scale"))===' + n)
  const shot = async (name) => {
    const file = path.join(out, 'ui-tests', 'appearance-' + name + '.png')
    await e('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    await view.screenshot(file)
    return file
  }
  const checkWidth = async (selectors) => {
    const clipped = await e(`[...document.querySelectorAll(${JSON.stringify(selectors)})]
      .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+2)
      .map(el=>el.className+' '+el.textContent.slice(0,50))`)
    assert.deepEqual(clipped, [], 'Large text overflows controls')
  }
  const ready =
    'document.querySelector("main")?.dataset.unread==="0" && document.querySelectorAll(".tile .picture[data-state=ready] canvas").length===3'
  await size(1440, 900)
  await wait(ready)
  const cache = path.join(root, 'FastHeifViewer')
  const files = await readdir(path.join(cache, 'previews-v1'))
  assert.ok(files.some((f) => f.endsWith('.raw')) && files.some((f) => f.endsWith('.json')))
  console.log('PASS default preview and index caches in the system temporary directory')
  console.log(
    'WebView2 temporary caches',
    await readdir(path.join(cache, 'WebView2', 'Default')).catch(() => []),
  )
  await click('[data-action=settings]')
  await click('[data-theme-choice=light]')
  await wait('document.documentElement.dataset.theme==="light"')
  assert.equal(
    await e('document.querySelector(".tone-options [aria-pressed=true]").dataset.loupeTone'),
    'near-black',
  )
  await shot('tones')
  assert.equal(await e(query(select) + '.value'), '100')
  assert.equal(await e(query(interfaceScale) + '.value'), '100')
  await click('.dialog-title button')
  await e(
    'document.querySelectorAll(".tile")[1].dispatchEvent(new MouseEvent("click",{bubbles:true,ctrlKey:true}))',
  )
  await wait('document.querySelectorAll(".tile[aria-selected=true]").length===2')
  // Sample the actual selected edge, including the tile outside keyboard focus.
  // A computed CSS shadow alone would still pass if the canvas covered it.
  const png = await readFile(await shot('selection'), 'base64')
  const edges = await e(`(async()=>{
    const image=new Image()
    image.src='data:image/png;base64,${png}'
    await image.decode()
    const canvas=document.createElement('canvas')
    canvas.width=image.width; canvas.height=image.height
    const ctx=canvas.getContext('2d')
    ctx.drawImage(image,0,0)
    return [...document.querySelectorAll('.tile')].map(tile=>{
      const rect=tile.getBoundingClientRect()
      const x=Math.round(rect.left*image.width/innerWidth)
      const y=Math.round((rect.top+rect.height/2)*image.height/innerHeight)
      const row=ctx.getImageData(x-1,y,12,1).data
      return Array.from({length:12},(_,i)=>Array.from(row.slice(4*i,4*i+3)))
    })
  })()`)
  // Subpixel grid positions can blend the innermost pink pixel into the keyline.
  const pink = ([r, g, b]) => r >= 155 && r - g > 105 && b - g > 30 && b < r
  for (const pixels of edges.slice(0, 2)) {
    const start = pixels.findIndex(pink)
    assert.ok(
      start >= 0 &&
        pixels.slice(start, start + 4).every(pink) &&
        pixels.filter((pixel) => pink(pixel) && pixel[0] > 200).length >= 3,
      'Expected a brighter, wider selection edge: ' + JSON.stringify(pixels),
    )
  }
  const white = edges[1]
  assert.ok(Math.max(...white[white.findLastIndex(pink) + 1]) < 140, 'Expected a dark inner edge on white')
  assert.ok(!edges[2].some(pink))
  console.log('PASS bright light-theme selection on both dark and light photos')

  const fonts = () =>
    e(`['.tile .overlay','.section-caption button span','.exif dd','footer']
    .map(s=>parseFloat(getComputedStyle(document.querySelector(s)).fontSize))`)
  const initial = await fonts()
  await key('Equal', '+', 187, 10)
  await saved(110)
  assert.ok((await fonts()).every((v, i) => v > initial[i]))
  await key('Minus', '-', 189)
  await saved(100)
  assert.deepEqual(await fonts(), initial)
  await key('NumpadAdd', '+', 107)
  await saved(110)
  await key('NumpadSubtract', '-', 109)
  await saved(100)
  await key('Equal', '=', 187)
  await saved(110)
  await click('[data-action=settings]')
  await wait(query(select) + '.value==="110"')
  await setScale(select, 150)
  await saved(150)
  await command('Page.reload')
  await wait(ready)
  assert.ok((await fonts()).every((v, i) => v > initial[i]))
  await size(800, 600)
  await wait('innerWidth===800 && innerHeight===600')
  await shot('large')
  await checkWidth('.titlebar,footer,.section-caption,.section-body,.write-mode,.totals,.hist-stats')
  assert.ok(await e('document.querySelector(".filter-tools input").clientWidth>90'))
  await click('[data-action=settings]')
  await wait(query(select) + '.value==="150"')
  await shot('settings')
  await checkWidth('.dialog,.settings-tabs,.settings-row,.segmented')
  await setScale(interfaceScale, 150)
  await wait(ratio(1.5) + ' && innerWidth<535 && localStorage.getItem("fhv.ui-scale")==="150"')
  assert.equal(await e(query(select) + '.value'), '150')
  await shot('scaled-settings')
  await checkWidth('.dialog,.settings-tabs,.settings-row,.segmented')
  await click('.dialog-title button')
  await shot('scaled-grid')
  await checkWidth('.titlebar,footer,.section-caption,.section-body,.write-mode,.totals,.hist-stats')
  assert.ok(await e('document.querySelector(".grid-scroll").clientWidth>150'))
  await key('Digit0', '0', 48)
  await saved(100)
  assert.ok(await e(ratio(1.5)))
  await click('[data-action=settings]')
  await setScale(interfaceScale, 75)
  await wait(ratio(0.75) + ' && innerWidth>1060')
  await setScale(interfaceScale, 125)
  await wait(ratio(1.25) + ' && localStorage.getItem("fhv.ui-scale")==="125"')
  await command('Page.reload')
  await wait(ready)
  await wait(ratio(1.25))
  await click('[data-action=settings]')
  await wait(query(interfaceScale) + '.value==="125"')
  assert.equal(await e(query(select) + '.value'), '100')
  await click('.dialog-title button')
  console.log('PASS text shortcuts, keypad, settings persistence and 800 × 600 at maximum text size')
  console.log('PASS independent interface and text scaling, including reset and reload')

  // Use non-integer display scaling so page zoom cannot masquerade as text sizing.
  await command('Emulation.setDeviceMetricsOverride', {
    width: 1200,
    height: 800,
    deviceScaleFactor: 1.5,
    mobile: false,
  })
  await wait(ratio(1.875))
  // The temporary BMP fixture stores its test rating in an XMP sidecar.
  await click('[data-write=sidecar]')
  await wait('document.querySelector("[data-write=sidecar]").ariaPressed==="true"')
  await key('Space', ' ', 32, 0)
  await click('.loupe-controls .button')
  await wait('!!' + query('.loupe[data-zoom=true] .picture[data-state=ready] canvas[data-edge="0"]'))
  const dimensions = () =>
    e(`(()=>{
    const c=document.querySelector('.loupe .detail canvas'), r=c.getBoundingClientRect()
    return [c.width,c.height,Math.round(r.width*devicePixelRatio),Math.round(r.height*devicePixelRatio)]
  })()`)
  const expected = [480, 320, 480, 320]
  assert.deepEqual(await dimensions(), expected)
  await key('Equal', '+', 187, 10)
  await saved(110)
  assert.deepEqual(await dimensions(), expected)
  console.log('PASS 1:1 image pixels at 150% display scale, 125% interface scale and two text sizes')

  // Change tones from the open viewer. The application theme must not recolor the photo surround.
  const tones = ['black', 'near-black', 'dark', 'gray', 'light']
  const palettes = new Map()
  const rgb = (css) => css.match(/\d+/g).map(Number)
  function luminance(css) {
    const [r, g, b] = rgb(css)
      .map((v) => v / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  function contrast(a, b) {
    const x = luminance(a),
      y = luminance(b)
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
  }
  await click('.loupe [data-rate="3"]')
  await wait(
    'document.querySelectorAll(".loupe .stars .on").length===3 && document.querySelector("main").dataset.pending==="0"',
  )
  await e('window.originalCanvas=document.querySelector(".loupe .base canvas");true')
  for (const theme of ['light', 'dark']) {
    for (const tone of tones) {
      await key('Comma', ',', 188)
      await click('[data-theme-choice=' + theme + ']')
      await click('button[data-loupe-tone="' + tone + '"]')
      await wait(
        `document.documentElement.dataset.theme==="${theme}" && document.querySelector(".loupe").dataset.loupeTone==="${tone}" && JSON.parse(localStorage.getItem("fhv.loupe-tone"))==="${tone}"`,
      )
      await click('.dialog-title button')
      await wait('!document.querySelector("dialog[open]")')
      const colors = await e(`(()=>{
        const css = s => getComputedStyle(document.querySelector(s))
        const bar = css('.loupe-controls')
        const zoom = css('.loupe .zoom-state')
        return {
          mat:css('.loupe').backgroundColor, bar:bar.backgroundColor,
          name:css('.loupe .filename').color, status:bar.color, icon:css('.loupe .icon').color,
          zoom:zoom.color, button:zoom.backgroundColor, star:css('.loupe .stars .on').color,
          emptyStar:css('.loupe .stars button:not(.on)').color
        }
      })()`)
      assert.equal(new Set(rgb(colors.mat)).size, 1)
      assert.ok(Math.abs(rgb(colors.mat)[0] - rgb(colors.bar)[0]) <= 24)
      for (const key of ['name', 'status', 'icon', 'star', 'emptyStar'])
        assert.ok(contrast(colors[key], colors.bar) >= 4.5, tone + ' ' + key)
      assert.ok(contrast(colors.zoom, colors.button) >= 4.5)
      if (theme === 'light') {
        palettes.set(tone, colors)
        await shot('loupe-' + tone)
      } else assert.deepEqual(colors, palettes.get(tone))
      assert.ok(await e('originalCanvas===document.querySelector(".loupe .base canvas")'))
      assert.deepEqual(await dimensions(), expected)
    }
  }
  for (const prop of ['mat', 'bar', 'name'])
    assert.equal(new Set([...palettes.values()].map((p) => p[prop])).size, tones.length)
  await key('Escape', 'Escape', 27, 0)
  await wait('!document.querySelector(".loupe")')
  await command('Page.reload')
  await wait(ready)
  await key('Space', ' ', 32, 0)
  await wait('!!document.querySelector(".loupe[data-loupe-tone=light]")')
  console.log('PASS five full-screen palettes, contrast, theme independence, unchanged 1:1 canvas and reload')
} finally {
  await view?.close()
  await recycleFixture(root)
}
