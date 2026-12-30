// Run the packaged viewer against a private album. Only the native folder
// picker is stubbed. All indexing, preview IPC and cache writes are real.
import assert from 'node:assert/strict'
import { copyFile, link, mkdir, mkdtemp, readdir, stat, writeFile, utimes } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch, recycleFixture, useChineseControls } from './cdp.mjs'
import { hif } from '../../../tests/fixtures.mjs'

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const root = await mkdtemp(path.join(tmpdir(), 'fhv-bench-'))
const dir = path.join(root, 'album')
const cache = path.join(root, 'FastHeifViewer', 'previews-v1')
let view
try {
  await mkdir(dir)
  const source = process.argv[2]
  const samples = source ? (await readdir(source)).filter((name) => /\.hif$/i.test(name)) : []
  if (source) assert.ok(samples.length, 'Expected HIF samples')
  for (let i = 0; i < 144; i++) {
    const file = path.join(dir, i + '.HIF')
    if (!source) await writeFile(file, hif(i + 1, i % 4 === 3))
    else if (i < samples.length) await copyFile(path.join(source, samples[i]), file)
    // Repeat small albums without linking anything to the source directory.
    else await link(path.join(dir, (i % samples.length) + '.HIF'), file)
  }
  view = await launch(path.join(out, 'FastHeifViewer', 'FastHeifViewer.exe'))
  await useChineseControls(view)
  const { evaluate: e, command, until } = view
  await command('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1.5,
    mobile: false,
  })
  const wait = (expr) => until(() => e(expr), 20000)
  const click = async (selector) => {
    const el = 'document.querySelector(' + JSON.stringify(selector) + ')'
    await wait('!!' + el)
    await e(el + '.click()')
  }
  await wait('!!document.querySelector(".welcome")')
  await click('[data-action=settings]')
  await click('[data-action=performance]')
  await wait('document.querySelector("[data-setting=auto]")?.checked')
  await view.screenshot(path.join(out, 'ui-tests', 'performance.png'))
  await click('[data-setting=auto]')
  await wait('!!document.querySelector("input[data-setting=parallel]")')
  await e(`(()=>{
    const f=window.fetch
    window.fetch=(url,init)=>decodeURIComponent(String(url)).endsWith('dialog|open')
      ?Promise.resolve(Response.json(${JSON.stringify(root)},{headers:{'Tauri-Response':'ok'}})):f(url,init)
  })()`)
  await click('[data-action=cache-folder]')
  await wait('document.querySelector(".cache-location span").title===' + JSON.stringify(cache))
  for (const [key, n] of Object.entries({ parallel: 3, maximum: 7, disk: 32, days: 2, grid: 48 })) {
    await e(`(()=>{
      const input=document.querySelector('[data-setting=${key}]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${n})
      input.dispatchEvent(new Event('input',{bubbles:true}))
    })()`)
  }
  await click('[data-setting=auto]')
  await click('.performance [type=submit]')
  await wait('!document.querySelector("dialog")')
  const saved = await e('JSON.parse(localStorage.getItem("fhv.loading"))')
  assert.equal(saved.location, root)
  assert.equal(saved.disk, 32)
  assert.equal(saved.days, 2)
  assert.equal(saved.auto, true)
  assert.equal(saved.parallel, 3)
  assert.equal(saved.grid, 48)
  assert.equal(saved.maximum, 7)
  await e('localStorage.setItem("fhv.last-path",JSON.stringify(' + JSON.stringify(dir) + '))')
  await command('Page.addScriptToEvaluateOnNewDocument', {
    source: `(()=>{
    const f=window.fetch
    window.stats={running:0,peak:0,ids:new Set(),parallel:new Set(),depth:new Set()}
    function recordPlan(){
      const grid=document.querySelector('.grid-scroll')
      if(!grid)return
      stats.parallel.add(Number(grid.dataset.parallel))
      stats.depth.add(Number(grid.dataset.prefetch))
    }
    new MutationObserver(recordPlan).observe(document,{subtree:true,attributes:true,attributeFilter:['data-parallel','data-prefetch']})
    window.fetch=async(url,options)=>{
      const command=String(url).split('/').pop()
      if(!['inspect','preview'].includes(command))return f(url,options)
      recordPlan()
      stats.peak=Math.max(stats.peak,++stats.running)
      try {
        const result=await f(url,options)
        if(command==='preview')stats.ids.add(JSON.parse(options.body).id)
        return result
      } finally {stats.running--}
    }
  })()`,
  })
  const old = path.join(cache, 'e'.repeat(64) + '.json')
  await writeFile(old, 'expired')
  await utimes(old, new Date(0), new Date(0))
  await command('Page.reload')
  await wait('document.querySelector("main")?.dataset.unread==="0" && stats.ids.size>28 && !stats.running')
  await delay(500)
  await wait('!stats.running')
  const peak = await e('stats.peak')
  assert.ok(peak > 1 && peak <= saved.maximum)
  const offscreen = await e('stats.ids.size-document.querySelectorAll(".tile").length')
  assert.ok(offscreen > 10)
  const files = await readdir(cache)
  assert.ok(files.some((f) => f.endsWith('.raw')))
  assert.ok(!files.includes(path.basename(old)))
  let size = 0
  for (const name of files) size += (await stat(path.join(cache, name))).size
  assert.ok(size <= saved.disk * 1024 * 1024)
  console.log('PASS limits, cache folder, expiry and offscreen prefetch after reload', {
    peak,
    offscreen,
    size,
  })
  const result = await e(`new Promise(resolve=>{
    const grid=document.querySelector('.grid-scroll')
    const {top,bottom}=grid.getBoundingClientRect()
    const seen=new Set()
    let blanks=0,ready=0,frames=0,start,initial=0
    function step(t){
      start??=t
      frames++
      for(const tile of document.querySelectorAll('.tile')){
        const b=tile.getBoundingClientRect()
        if(b.bottom<=top||b.top>=bottom||seen.has(tile.title))continue
        seen.add(tile.title)
        if(frames===1){initial++;continue}
        if(!tile.querySelector('canvas'))blanks++
        if(tile.querySelector('.picture[data-state=ready] canvas'))ready++
      }
      if(t-start>=4500)return resolve({frames,entered:seen.size-initial,blanks,ready})
      grid.scrollTop=Math.floor((t-start)*1.2)
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  })`)
  console.log('Grid at 1200 CSS pixels/s, 4.5 seconds', result)
  assert.ok(result.entered > 35 && result.blanks <= result.entered * 0.05)
  await delay(500)
  await wait('!stats.running')
  const parallel = await e('[...stats.parallel]')
  const depth = await e('[...stats.depth]')
  assert.ok(parallel.length && parallel.every((n) => n > 0 && n <= saved.maximum))
  assert.ok(depth.length && depth.every((n) => n > 0 && n <= saved.grid))
  assert.ok((await e('stats.peak')) <= saved.maximum)
  console.log('PASS automatic limits during scrolling', { parallel, depth })

  const grid = 'document.querySelector(".grid-scroll")'
  const slider = 'document.querySelector(".size input").valueAsNumber'
  const contentHeight = 'document.querySelector(".grid-content").offsetHeight'
  const initialHeight = await e(slider)
  const initialSize = await e(contentHeight)
  const initialTop = await e(grid + '.scrollTop')
  const ratio = await e('devicePixelRatio')
  const wheel = (point, deltaY, modifiers = 2) =>
    command('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY, modifiers })
  await wheel({ x: 640, y: 400 }, 100, 0)
  await wait(grid + '.scrollTop > ' + initialTop)
  assert.equal(await e(slider), initialHeight)
  const { id, x, y } = await e(`(()=>{
    const grid=${grid}.getBoundingClientRect()
    for (const tile of document.querySelectorAll('.tile')) {
      const b=tile.getBoundingClientRect()
      if (b.top>grid.top && b.bottom<grid.bottom)
        return {id:tile.dataset.index,x:b.left+b.width/2,y:b.top+b.height/2}
    }
  })()`)
  await wheel({ x, y }, -300)
  await wait(
    slider + ' > ' + initialHeight + ' && ' + slider + ' === Number(localStorage.getItem("fhv.row-height"))',
  )
  assert.ok((await e(contentHeight)) > initialSize)
  const center = await e(`(()=>{
    const b=document.querySelector('.tile[data-index="${id}"]').getBoundingClientRect()
    return b.top+b.height/2
  })()`)
  assert.ok(Math.abs(center - y) < 2, 'resizing lost the photo under the pointer')
  await wheel({ x, y }, 300)
  await wait(slider + ' === ' + initialHeight)
  assert.equal(await e(contentHeight), initialSize)
  assert.equal(await e('devicePixelRatio'), ratio)
  assert.equal(await e('JSON.parse(localStorage.getItem("fhv.loupe-wheel"))'), null)
  console.log('PASS plain wheel scrolls, Ctrl+wheel resizes the grid around the pointed photo')

  await click('[data-action=settings]')
  await click('[data-action=performance]')
  await click('[data-setting=auto]')
  assert.equal(await e('document.querySelector("input[data-setting=parallel]").valueAsNumber'), 3)
  await click('.performance [type=submit]')
  await wait(
    '!document.querySelector("dialog") && document.querySelector(".grid-scroll")?.dataset.parallel==="3" && document.querySelector(".grid-scroll").dataset.prefetch==="48"',
  )
  assert.equal(await e('JSON.parse(localStorage.getItem("fhv.loading")).auto'), false)
  console.log('PASS restore manual settings')
  await wait('!stats.running')
  await click('[data-action=settings]')
  await click('[data-action=performance]')
  await click('[data-action=clear-cache]')
  await until(async () => (await readdir(cache)).length === 0)
  console.log('PASS clear cache')
} finally {
  await view?.close()
  await recycleFixture(root)
}
