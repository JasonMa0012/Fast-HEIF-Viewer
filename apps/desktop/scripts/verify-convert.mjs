import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { launch, recycleFixture, useChineseControls } from './cdp.mjs'
import { hif, bitmap } from '../../../tests/fixtures.mjs'

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const root = await mkdtemp(path.join(tmpdir(), 'fhv-native-'))
const dir = path.join(root, 'album')
const files = {
  '01.HIF': hif(1, true, {
    model: 'Canon EOS R5m2',
    peak: 721,
    little: true,
    orientation: 8,
    rating: 4,
    label: 'Purple',
  }),
  '02.bmp': bitmap(),
  '03.HIF': hif(3, false, { model: 'Canon EOS R5 C', peak: 633 }),
  '04.HIF': hif(4, false, { make: 'Other', model: 'Canon EOS R5' }),
  '05.HIF': hif(5, false, { model: 'Canon EOS Unknown' }),
  '06.xmp': Buffer.from('test sidecar'),
}
let view
try {
  await mkdir(dir)
  await mkdir(path.join(dir, 'nested'))
  await writeFile(path.join(dir, 'nested', 'copy.HIF'), files['01.HIF'])
  for (const [name, data] of Object.entries(files)) await writeFile(path.join(dir, name), data)
  view = await launch(path.join(out, 'FastHeifViewer', 'FastHeifViewer.exe'), [dir], {
    TMP: root,
    TEMP: root,
  })
  await useChineseControls(view)
  const { evaluate: e, until, command } = view
  const wait = (expr) => until(() => e(expr), 45000)
  const q = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')'
  async function click(selector) {
    await wait(q(selector) + ' && !' + q(selector) + '.disabled')
    await e(q(selector) + '.click()')
  }
  async function context(selector) {
    await wait('!!' + q(selector))
    await e(
      q(selector) + '.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:160,clientY:110}))',
    )
  }
  async function set(key, v) {
    const el = q('[data-export=' + key + ']')
    await e(
      '(()=>{const s=' +
        el +
        ';s.value=' +
        JSON.stringify(String(v)) +
        ';s.dispatchEvent(new Event("change",{bubbles:true}))})()',
    )
    await wait(el + '.value===' + JSON.stringify(String(v)))
  }
  async function type(key, value) {
    const el = q('[data-export=' + key + ']')
    await e(
      '(()=>{const s=' +
        el +
        '; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(s,' +
        JSON.stringify(value) +
        '); s.dispatchEvent(new Event("input",{bubbles:true}))})()',
    )
    await wait(el + '.value===' + JSON.stringify(value))
  }
  const count = (n) => wait('!!' + q('[data-canon-count="' + n + '"]'))
  const close = async () => {
    await click('.dialog-title button')
    await wait('!' + q('.converter'))
  }
  await command('Emulation.setDeviceMetricsOverride', {
    width: 1360,
    height: 930,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await wait('document.querySelectorAll(".tile").length===5')
  await context('.nav-item.active .tree-name')
  await click('[data-action=convert-folder]')
  await count(2)
  assert.match(await e(q('.export-source') + '.innerText'), /5 个文件/)
  assert.equal(await e(q('[data-export=canon]') + '.checked'), true)
  await click('[data-export=canon]')
  await count(0)
  await click('[data-export=canon]')
  await set('range', 'hdr')
  await count(0)
  assert.equal(await e(q('[data-export=metadata]') + '.checked'), true)
  await click('[data-export=metadata]')
  assert.equal(await e(q('[data-export=metadata]') + '.checked'), false)
  assert.equal(await e(q('[data-export=canon]') + '.disabled'), true)
  await set('format', 0)
  assert.equal(await e(q('[data-export=metadata]') + '.checked'), false)
  await count(2)
  await close()
  await click('.brand')
  await click('[data-action=convert-folder]')
  await count(2)
  await close()
  await click('.tile[title="01.HIF"]')
  await e(q('.tile[title="02.bmp"]') + '.dispatchEvent(new MouseEvent("click",{bubbles:true,ctrlKey:true}))')
  await context('.tile[title="01.HIF"]')
  await click('[data-action=convert]')
  await count(1)
  assert.match(await e(q('.export-source') + '.innerText'), /2 个文件/)
  await set('format', 1)
  await set('bits', 16)
  await mkdir(path.join(out, 'ui-tests'), { recursive: true })
  await view.screenshot(path.join(out, 'ui-tests', 'converter.png'))
  await click('[data-action=export]')
  await wait('!!' + q('[data-finished=true]'))
  assert.equal(await e('!!' + q('.export-errors')), false)
  await count(0)
  const png = await readFile(path.join(dir, '01_0001.png'))
  assert.equal(png.readUInt32BE(16), 5464)
  assert.equal(png.readUInt32BE(20), 8192)
  assert.equal(png[24], 16)
  assert.ok(png.includes('Canon EOS R5m2') && png.includes('Purple') && png.includes('eXIf'))
  const ordinary = await readFile(path.join(dir, '02_0002.png'))
  await close()
  await wait('document.querySelectorAll(".tile").length===7')
  await click('.tile[title="02.bmp"]')
  await click('[data-action=converter]')
  await count(0)
  await click('[data-export=canon]')
  await set('location', 1)
  await type('folder', path.join(dir, 'nested'))
  await type('template', '{name}-副本-{ext}-{n}')
  await set('format', 1)
  await set('bits', 16)
  await click('[data-action=export]')
  await wait('!!' + q('[data-finished=true]'))
  assert.deepEqual(await readFile(path.join(dir, 'nested', '02-副本-bmp-0001.png')), ordinary)
  await close()
  await wait(
    'document.querySelectorAll(".tile").length===7 && !document.querySelector("[data-action=converter]").disabled',
  )
  await click('.tile[title="01.HIF"]')
  await click('[data-action=converter]')
  await count(1)
  await click('[data-action=export]')
  await click('.converter .actions button')
  await wait('!!' + q('[data-finished=true]'))
  assert.match(await e(q('.export-progress') + '.innerText'), /已取消/)
  assert.ok(!(await readdir(dir)).some((f) => f.startsWith('.fhv-') || f.endsWith('.jpg')))
  await close()
  for (const keep of [true, false]) {
    await click('.tile[title="01.HIF"]')
    await click('[data-action=converter]')
    await count(1)
    await set('format', 0)
    await set('location', 1)
    await type('folder', path.join(dir, 'nested'))
    const prefix = keep ? 'retained' : 'stripped'
    await type('template', prefix + '_{name}')
    assert.equal(await e(q('[data-export=metadata]') + '.checked'), true)
    if (!keep) await click('[data-export=metadata]')
    await click('[data-action=export]')
    await wait('!!' + q('[data-finished=true]'))
    assert.equal(await e('!!' + q('.export-errors')), false)
    const jpeg = await readFile(path.join(dir, 'nested', prefix + '_01.jpg'))
    assert.equal(jpeg.readUInt16BE(0), 0xffd8)
    for (const value of ['Canon EOS R5m2', 'Test lens 50mm', 'Purple'])
      assert.equal(jpeg.includes(value), keep, value)
    await close()
    await wait('!' + q('[data-action=converter]') + '.disabled')
  }
  console.log('PASS JPEG camera, lens and label retention on/off')
  for (const [name, hdr, keep] of [
    ['PQ', true, true],
    ['SDR', false, true],
    ['private', false, false],
  ]) {
    await click('.tile[title="01.HIF"]')
    await click('[data-action=converter]')
    await count(1)
    if (hdr) await set('range', 'hdr')
    else await set('format', 2)
    await count(hdr ? 0 : 1)
    await wait('!!' + q('[data-export=bits] option') + ' || !!' + q('.converter .warning'))
    if (await e(q('[data-action=export]') + '.disabled')) {
      console.log('SKIP no compatible HEVC encoder', hdr ? 'HDR' : 'SDR')
      await close()
      continue
    }
    await set('location', 1)
    await type('folder', path.join(dir, 'nested'))
    assert.equal(await e(q('[data-export=metadata]') + '.checked'), true)
    if (!keep) await click('[data-export=metadata]')
    await type('template', name + '_{name}')
    await click('[data-action=export]')
    await until(() => e('!!' + q('[data-finished=true]')), 120000)
    assert.equal(await e('!!' + q('.export-errors')), false)
    const data = await readFile(path.join(dir, 'nested', name + '_01.heic'))
    const nclx = data.indexOf('nclx') + 4
    assert.deepEqual(
      [...data.subarray(nclx, nclx + 7)],
      hdr ? [0, 9, 0, 16, 0, 9, 128] : [0, 1, 0, 13, 0, 1, 128],
    )
    const ispe = data.indexOf('ispe') + 8
    assert.equal(data.readUInt32BE(ispe), 5464)
    assert.equal(data.readUInt32BE(ispe + 4), 8192)
    assert.equal(data.includes('thmb'), false)
    assert.equal(data.includes('CNCVCanonHEIF'), false)
    assert.equal(data.includes('Test lens 50mm'), keep)
    assert.equal(data.includes('Canon EOS R5m2'), keep)
    assert.equal(data.includes('<xmp:Rating>4</xmp:Rating>'), keep)
    assert.equal(data.includes('<xmp:Label>Purple</xmp:Label>'), keep)
    const tiff = data.indexOf('Exif\0\0II')
    assert.equal(tiff >= 0, keep)
    if (keep) {
      const entry = tiff + 6 + 8 + 2 + 2 * 12
      assert.equal(data.readUInt16LE(entry), 274)
      assert.equal(data.readUInt16LE(entry + 8), 1)
    }
    console.log('PASS HEIF', name, data.length, 'bytes')
    await close()
    await wait('!' + q('[data-action=converter]') + '.disabled')
  }
  for (const [name, data] of Object.entries(files))
    assert.deepEqual(await readFile(path.join(dir, name)), data)
  if ((await readdir(path.join(dir, 'nested'))).includes('SDR_01.heic')) {
    await view.close()
    view = await launch(
      path.join(out, 'FastHeifViewer', 'FastHeifViewer.exe'),
      [path.join(dir, 'nested', 'SDR_01.heic')],
      { TMP: root, TEMP: root },
    )
    await useChineseControls(view)
    const selected = '.tile[title="SDR_01.heic"][aria-selected=true]'
    await view.until(() => view.evaluate('!!' + q(selected + ' canvas[data-mode=sdr]')), 45000)
    await view.until(() => view.evaluate(q('.exif') + '?.innerText.includes("Test lens 50mm")'))
    assert.ok(await view.evaluate(q('.exif') + '.innerText.includes("Canon EOS R5m2")'))
    assert.equal(await view.evaluate(q('.meta-source') + '.innerText'), '内嵌 XMP')
    assert.equal(await view.evaluate(q(selected + ' .tile-rating') + '.childElementCount'), 4)
    assert.equal(await view.evaluate(q(selected + ' .swatch') + '.title'), 'Purple')
    assert.equal(await view.evaluate('!!' + q(selected + ' canvas[data-assist]')), false)
    console.log('PASS reopened SDR output with camera, lens, 4 stars and Purple label')
    const empty = path.join(dir, 'nested', 'private_01.heic')
    if ((await readdir(path.dirname(empty))).includes('private_01.heic')) {
      const tile = q('.tile[title="private_01.heic"]')
      const event = async (selector, action) => {
        await view.until(() => view.evaluate('!!' + selector), 15000)
        await view.evaluate(selector + action)
      }
      await event(tile, '.click()')
      await event(
        tile,
        '.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:160,clientY:110}))',
      )
      await event(q('.popup [data-action=gps]'), '.click()')
      await event(q('[data-gps=pair]'), '.focus()')
      await view.command('Input.insertText', { text: '30.5, 121.5' })
      await view.until(() => view.evaluate('!!' + q('.tag-editor .primary:enabled')))
      await event(q('.tag-editor .primary'), '.click()')
      await view.until(async () => (await readFile(empty)).includes('121,30.0E'), 20000)
      await view.until(() =>
        view.evaluate(q('main') + '.dataset.pending==="0" && !' + q('[data-action=failures]')),
      )
      console.log('PASS add GPS to metadata-free SDR HEIF')
    }
  }
  console.log(
    'PASS folder and selection, plugin count, HDR exclusion, full-size 16-bit portrait, unchanged non-Canon, cancellation and originals',
  )
} catch (error) {
  if (view)
    console.error(
      await view
        .evaluate('document.querySelector("dialog")?.innerText??document.querySelector(".popup")?.innerText')
        .catch(() => null),
    )
  throw error
} finally {
  await view?.close()
  await recycleFixture(root)
}
