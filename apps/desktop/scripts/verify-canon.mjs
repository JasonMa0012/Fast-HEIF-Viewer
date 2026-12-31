// Exercise the packaged DLL and the live preview scheduler using an isolated profile.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { launch, recycleFixture, useChineseControls } from './cdp.mjs'
import { hif, bitmap } from '../../../tests/fixtures.mjs'
import padded from '../../../native/canon/tests/padded.json' with { type: 'json' }

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const root = await mkdtemp(path.join(tmpdir(), 'fhv-native-'))
const dir = path.join(root, 'album')
const model = 'Canon EOS R5 Mark II'
const digest = (b) => createHash('sha256').update(b).digest('hex')
async function manifest() {
  return Promise.all(
    (await readdir(dir)).sort().map(async (name) => [name, digest(await readFile(path.join(dir, name)))]),
  )
}
let view
try {
  await mkdir(dir)
  const other = hif(5, false, { make: 'Other', model: 'Test camera' })
  other[other.indexOf('CanonHEIF')] ^= 1
  const images = {
    '01.HIF': hif(
      1,
      false,
      { model: 'Canon EOS R5m2', peak: 721, little: true },
      { chroma: 2, units: padded.small, large: padded.large },
    ),
    '02.HIF': hif(2, true, { model, peak: 769, little: true }),
    '03.HIF': hif(3, false, { model: 'Canon EOS R5 C', peak: 633 }),
    '04.HIF': hif(4, false, { model: 'Canon EOS Unknown' }),
    '05.HEIC': other,
    '06.bmp': bitmap(),
  }
  for (const [name, file] of Object.entries(images)) await writeFile(path.join(dir, name), file)
  for (let i = 7; i <= 54; ++i)
    await writeFile(path.join(dir, String(i).padStart(2, '0') + '.HIF'), hif(i, false, { model, peak: 721 }))
  const original = await manifest()
  view = await launch(path.join(out, 'FastHeifViewer', 'FastHeifViewer.exe'), [dir])
  await useChineseControls(view)
  const { evaluate: e, command, until } = view
  const wait = (expr) => until(() => e(expr), 30000)
  await command('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1100,
    deviceScaleFactor: 1.25,
    mobile: false,
  })
  const key = async (code, key, n) => {
    const fields = { code, key, windowsVirtualKeyCode: n, nativeVirtualKeyCode: n }
    await command('Input.dispatchKeyEvent', { type: 'keyDown', ...fields })
    await command('Input.dispatchKeyEvent', { type: 'keyUp', ...fields })
  }
  const row = 'document.querySelector("[data-plugin=Canon]")'
  const header = row + '.querySelector("button[aria-expanded]")'
  const toggle = row + '.querySelector("[role=switch]")'
  async function settings(snapshot = false) {
    await wait('!!document.querySelector("[data-action=settings]")')
    await e('document.querySelector("[data-action=settings]").click()')
    await wait('document.querySelectorAll(".settings-tabs .tab").length===5')
    await e('document.querySelectorAll(".settings-tabs .tab")[2].click()')
    await wait('!!' + row)
    assert.equal(await e(header + '.ariaExpanded'), 'false')
    assert.equal(await e('!!document.querySelector("[data-setting=canon-screens]")'), false)
    if (snapshot) await view.screenshot(path.join(out, 'ui-tests', 'plugins-collapsed.png'))
    await e(header + '.click()')
    await wait('!!document.querySelector("[data-setting=canon-screens]")')
    assert.equal(await e(header + '.ariaExpanded'), 'true')
  }
  async function select(name, value) {
    const el = 'document.querySelector("[data-setting=canon-' + name + ']")'
    await wait('!!' + el)
    await e(
      '(()=>{const s=' +
        el +
        ';s.value=' +
        JSON.stringify(String(value)) +
        ';s.dispatchEvent(new Event("change",{bubbles:true}))})()',
    )
    await wait(el + '.value===' + JSON.stringify(String(value)))
  }
  const close = () => e('document.querySelector(".dialog-title button").click()')
  await wait('document.querySelectorAll(".tile canvas").length>=6')
  await settings(true)
  assert.equal(await e(toggle + '.checked'), true)
  assert.equal(await e('document.querySelector("[data-setting=canon-screens]").value'), 'sdr')
  if (await e('document.querySelector("[data-display]").dataset.display==="hdr"'))
    await select('screens', 'all')
  await close()
  await e('localStorage.setItem("fhv.quality", JSON.stringify("320"))')
  await command('Page.addScriptToEvaluateOnNewDocument', {
    source: `(()=>{
    window.calls=[]
    window.events=[]
    window.frames=()=>Object.fromEntries([...document.querySelectorAll('.tile canvas')].map(c=>[c.closest('.tile').title,{...c.dataset}]))
    const f=window.fetch
    window.fetch=(url,init)=>{
      const cmd=String(url).split('/').pop()
      if(cmd==='canon_preview'||cmd==='cancel_canon') calls.push({cmd,...JSON.parse(init.body),time:performance.now()})
      return f(url,init)
    }
    new MutationObserver(records=>{
      for(const record of records) for(const c of record.addedNodes) if(c.tagName==='CANVAS'){
        events.push({file:c.closest('.tile')?.title,assist:c.dataset.assist||'original',time:performance.now()})
      }
    }).observe(document,{subtree:true,childList:true})
  })()`,
  })
  await command('Page.reload')
  await wait(
    'window.frames instanceof Function && frames()["03.HIF"]?.assist==="optimized" && frames()["02.HIF"]?.assist && frames()["01.HIF"]?.assist',
  )
  await wait('document.querySelector("footer [data-canon-active]")?.textContent==="Type 3 · 721"')
  const assistTip = (scope) => e('document.querySelector("' + scope + ' [data-va=active]").title')
  const tip = await assistTip('footer')
  assert.match(tip, /Type 3 · 721 · 已优化 · (D3D11|CPU)/)
  assert.match(tip, /色调映射.*HDR PQ.*SDR.*机内 HDR 查看帮助/)
  assert.match(tip, /其他软件.*色彩可能不同/)
  assert.match(tip, /右键照片.*格式转换.*SDR.*固定/)
  assert.doesNotMatch(tip, /手动预览/)
  const frames = await e('frames()')
  for (const [name, type, peak] of [
    ['01.HIF', 3, 721],
    ['02.HIF', 1, 769],
    ['03.HIF', 1, 633],
  ]) {
    assert.equal(frames[name].type, String(type))
    assert.equal(frames[name].peak, String(peak))
    assert.equal(frames[name].assist, 'optimized')
    const events = await e('events.filter(x=>x.file===' + JSON.stringify(name) + ')')
    assert.equal(events[0].assist, 'original')
    assert.equal(events.at(-1).assist, 'optimized')
    assert.ok(events.at(-1).time - events[0].time >= 150)
  }
  assert.ok(await e('calls.some(x=>x.cmd==="canon_preview")'))
  console.log(
    'PASS first frame, progressive replacement and file selection',
    frames['01.HIF'],
    frames['02.HIF'],
    frames['03.HIF'],
  )
  const hashes = async () =>
    (
      await e(`['04.HIF','05.HEIC','06.bmp'].map(name=>{
    const c=document.querySelector('.tile[title="'+name+'"] canvas')
    if(c.dataset.assist)throw Error(name)
    return c.toDataURL()
  })`)
    ).map(digest)
  const baseline = await hashes()
  await e('window.unrelated=document.querySelector(\'.tile[title="05.HEIC"] canvas\')')
  await settings()
  await select('mode', 'camera')
  assert.equal(await e('document.querySelector("[data-setting=canon-camera]").value'), 'EOS R5 Mark II')
  await select('camera', 'EOS R5 C')
  await wait('frames()["01.HIF"]?.type==="1"')
  await select('mode', 'manual')
  assert.equal(
    await e('[...document.querySelector("[data-setting=canon-peak]").options].some(o=>o.value==="769")'),
    false,
  )
  await select('type', 2)
  await select('peak', 769)
  await select('optimized', 0)
  await select('lanes', 2)
  await wait(
    'frames()["01.HIF"]?.type==="2" && frames()["01.HIF"].peak==="769" && frames()["01.HIF"].assist==="accurate" && frames()["01.HIF"].device==="CPU × 2"',
  )
  assert.ok(await e('unrelated && unrelated===document.querySelector(\'.tile[title="05.HEIC"] canvas\')'))
  await view.screenshot(path.join(out, 'ui-tests', 'canon-settings.png'))
  assert.match(await assistTip('footer'), /导出使用自动优化.*手动预览/)
  await close()
  await command('Page.reload')
  await wait(
    'window.frames instanceof Function && frames()["03.HIF"]?.type==="2" && frames()["03.HIF"].peak==="769" && !!frames()["06.bmp"]',
  )
  assert.deepEqual(await hashes(), baseline)
  await settings()
  await wait('!' + toggle + '.disabled')
  await e(toggle + '.click()')
  await wait('!' + toggle + '.checked && !document.querySelector("canvas[data-assist], [data-canon-active]")')
  assert.equal(await e(header + '.ariaExpanded'), 'true')
  assert.equal(await e('document.querySelector(".canon-settings").disabled'), true)
  await command('Page.reload')
  await wait('window.frames instanceof Function && !!frames()["01.HIF"] && !!frames()["06.bmp"]')
  await settings()
  assert.equal(await e(toggle + '.checked'), false)
  assert.equal(await e('document.querySelector("[data-setting=canon-type]").value'), '2')
  assert.notEqual(await e('frames()["01.HIF"].backend'), '1')
  assert.equal(await e('calls.some(x=>x.cmd==="canon_preview")'), false)
  await e(toggle + '.click()')
  await wait('frames()["01.HIF"]?.type==="2" && !!frames()["06.bmp"]')
  await e(header + '.click()')
  await wait(header + '.ariaExpanded==="false"')
  assert.equal(await e(toggle + '.checked'), true)
  await e(header + '.click()')
  await select('screens', 'off')
  await wait('!document.querySelector("canvas[data-assist]")')
  await wait('document.querySelector("footer [data-va=idle]")?.title.endsWith("未应用")')
  assert.doesNotMatch(await e('document.querySelector("footer [data-va=idle]").title'), /格式转换/)
  await delay(400)
  assert.equal(await e('document.querySelectorAll("canvas[data-assist]").length'), 0)
  assert.deepEqual(await hashes(), baseline)
  await e('document.querySelector("[data-action=canon-reset]").click()')
  await wait('document.querySelector("[data-setting=canon-mode]")?.value==="file"')
  if (await e('document.querySelector("[data-display]").dataset.display==="hdr"'))
    await select('screens', 'all')
  await close()
  await wait('frames()["01.HIF"]?.type==="3" && frames()["01.HIF"].assist==="optimized"')
  console.log('PASS manual camera, manual curve, presets, persistence, disable/reset and mixed album pixels')
  // Move down by less than one row per tick. Newly painted rows must not
  // start converting during the uninterrupted movement, even when prefetched.
  const during = await e(`new Promise(resolve=>{
    const grid=document.querySelector('.grid-scroll')
    grid.addEventListener('scroll',()=>{calls.length=0},{once:true})
    grid.scrollTop+=115
    let count=0
    const timer=setInterval(()=>{
      grid.scrollTop+=115
      if(++count===18){
        clearInterval(timer)
        resolve({scroll:grid.scrollTop,requests:calls.filter(x=>x.cmd==='canon_preview').length})
      }
    },40)
  })`)
  assert.ok(during.scroll > 1000)
  assert.equal(during.requests, 0)
  await wait('calls.some(x=>x.cmd==="canon_preview") && document.querySelector("canvas[data-assist]")!==null')
  console.log('PASS scroll skips and resumes background conversion', during)
  await e('document.querySelector(".grid-scroll").scrollTop=0')
  await wait('frames()["01.HIF"]?.assist==="optimized"')
  await e('document.querySelector(\'.tile[title="01.HIF"]\').click()')
  await key('Space', ' ', 32)
  await wait('document.querySelector(".loupe canvas")?.dataset.type==="3"')
  await key('ArrowRight', 'ArrowRight', 39)
  await wait('document.querySelector(".loupe canvas")?.dataset.peak==="769"')
  await wait('document.querySelector(".loupe [data-canon-active]")?.textContent==="Type 1 · 769"')
  assert.match(await assistTip('.loupe'), /右键照片.*格式转换.*SDR.*固定/)
  const point = await e(
    '(()=>{const b=document.querySelector(".image-stage").getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()',
  )
  for (const type of ['mousePressed', 'mouseReleased'])
    await command('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  await wait('document.querySelector(".loupe canvas[data-edge=\\"0\\"]")?.dataset.peak==="769"')
  console.log('PASS fullscreen, next photo and oriented 1:1 conversion')
  await view.close()
  view = null
  assert.deepEqual(await manifest(), original)
  console.log('PASS unchanged source files')
} catch (error) {
  if (view)
    console.error(
      await view
        .evaluate(
          'JSON.stringify({frames:typeof frames==="function"?frames():null,calls:window.calls?.slice(-3),dialog:document.querySelector("dialog")?.innerText})',
        )
        .catch(() => null),
    )
  throw error
} finally {
  await view?.close()
  await recycleFixture(root)
}
