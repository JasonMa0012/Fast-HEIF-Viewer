// Explicitly opt in with: node scripts/benchmark.mjs <absolute album directory>
// The viewer gets a fresh profile and a private copy of the release package.
// No module import or test suite picks a real photo directory by default.
import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launch, recycleFixture } from './cdp.mjs'

const source = fileURLToPath(new URL('../../../out/FastHeifViewer/', import.meta.url))
const round = (n) => Math.round(n * 10) / 10
function distribution(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const p = (q) => round(sorted[Math.ceil(q * sorted.length) - 1])
  return { n: sorted.length, p50: p(0.5), p95: p(0.95), max: p(1) }
}

// Record file sizes and modification times, without reading original photo data
// into a second application or claiming to have flushed the OS / NAS cache.
async function snapshot(album) {
  const entries = await readdir(album, { withFileTypes: true })
  const files = entries
    .filter((f) => f.isFile())
    .map((f) => f.name)
    .sort()
  const versions = []
  for (let i = 0; i < files.length; i += 12) {
    versions.push(
      ...(await Promise.all(
        files.slice(i, i + 12).map(async (name) => {
          const s = await stat(path.join(album, name), { bigint: true })
          return [name, String(s.size), String(s.mtimeNs)]
        }),
      )),
    )
  }
  return JSON.stringify(versions)
}

// Runs inside this benchmark's WebView. All measurements use the frame clock,
// not the delay between CDP polls. There are no app commands or state writes.
function observe(started) {
  const find = (selector) => document.querySelector(selector)
  const all = (selector) => [...document.querySelectorAll(selector)]
  const visible = (el) => {
    const bounds = el.getBoundingClientRect()
    const grid = el.closest('.grid-scroll')?.getBoundingClientRect()
    const x = (bounds.left + bounds.right) / 2
    const y =
      (Math.max(bounds.top, grid?.top ?? 0) + Math.min(bounds.bottom, grid?.bottom ?? innerHeight)) / 2
    return (
      bounds.width > 1 &&
      bounds.height > 1 &&
      Math.min(bounds.bottom, grid?.bottom ?? innerHeight) - Math.max(bounds.top, grid?.top ?? 0) > 8 &&
      el.contains(document.elementFromPoint(x, y))
    )
  }
  const canvases = (ready = false) =>
    all(ready ? '.tile .picture[data-state=ready] canvas' : '.tile canvas').filter(visible)
  const elapsed = () => performance.timeOrigin + performance.now() - started
  const startup = { attached: elapsed(), alreadyPresent: canvases().length }
  const mark = () => {
    const current = canvases()
    if (current.length) startup.first ??= elapsed()
    if (current.length >= 6) startup.six ??= elapsed()
    if (canvases(true).length >= 6) startup.sixReady ??= elapsed()
    if (find('.app[data-root]') && find('.app[data-unread="0"]') && current.length)
      startup.indexed ??= elapsed()
    if (!startup.indexed || !startup.sixReady || !startup.six) requestAnimationFrame(mark)
  }
  mark()
  const safe = () => {
    if (!find('.app[data-pending="0"]') || find('.popup,.dialog,[data-action=failures]'))
      throw new Error('Viewer is not idle')
  }
  const allowClick = '.grid-scroll .tile, .filters button[data-filter="1"]'
  // Protect the original album even if the layout shifts during a mouse click.
  for (const event of ['pointerdown', 'pointerup', 'click', 'dblclick', 'keydown', 'keyup']) {
    document.addEventListener(
      event,
      (e) => {
        const ok =
          e instanceof KeyboardEvent
            ? ['Space', 'ArrowRight', 'ArrowLeft'].includes(e.code) && !e.altKey && !e.ctrlKey && !e.metaKey
            : event !== 'dblclick' && e.target.closest(allowClick)
        if (!ok) {
          e.preventDefault()
          e.stopImmediatePropagation()
        }
      },
      true,
    )
  }
  const position = (target) => {
    safe()
    const el =
      target === 'filter'
        ? find('.filters button[data-filter="1"]')
        : target === 'wheel'
          ? find('.grid-scroll')
          : all('.grid-scroll .tile').find(
              (tile) =>
                visible(tile) &&
                tile.querySelector('.picture[data-state=ready] canvas') &&
                tile.getBoundingClientRect().top >= find('.grid-scroll').getBoundingClientRect().top,
            )
    if (!el) throw new Error('No eligible target: ' + target)
    const box = el.getBoundingClientRect()
    const x = box.left + box.width / 2,
      y = box.top + box.height / 2
    const hit = document.elementFromPoint(x, y)
    if (!el.contains(hit) || (target !== 'wheel' && hit.closest(allowClick) !== el))
      throw new Error('Unexpected control at click position')
    return { x, y, height: box.height, top: find('.grid-scroll').scrollTop, id: Number(el.dataset.index) }
  }
  const signature = (canvas) => {
    if (!visible(canvas)) throw new Error('Image is outside the visible viewport')
    const copy = document.createElement('canvas')
    copy.width = 48
    copy.height = 32
    const ctx = copy.getContext('2d', { willReadFrequently: true })
    ctx.drawImage(canvas, 0, 0, 48, 32)
    const rgba = ctx.getImageData(0, 0, 48, 32).data
    let min = 255,
      max = 0,
      opaque = 0,
      fingerprint = 0
    for (let i = 0; i < rgba.length; i += 4) {
      const y = (rgba[i] + 2 * rgba[i + 1] + rgba[i + 2]) >> 2
      if (rgba[i + 3] > 240) opaque++
      min = Math.min(min, y)
      max = Math.max(max, y)
      fingerprint = (Math.imul(fingerprint, 31) + y) >>> 0
    }
    if (!opaque || max - min < 3) throw new Error('No photo contrast in visible canvas')
    return { min, max, fingerprint, ...canvas.dataset, actualEdge: Math.max(canvas.width, canvas.height) }
  }
  // Record input delivery to the first animation frame showing this photo,
  // and separately to the requested full preview, never the preceding frame.
  const watch = (action, id) => {
    safe()
    const times = {}
    const event = action === 'filter' ? 'click' : 'keydown'
    document.addEventListener(
      event,
      () => {
        const t = performance.now()
        const update = () => {
          const ms = performance.now() - t
          if (action === 'filter') {
            if (
              find('.filters button[aria-pressed=true][data-filter="1"]') &&
              all('.tile').length &&
              all('.tile').every((el) => el.querySelectorAll('.tile-rating svg').length === 1)
            ) {
              times.selected ??= ms
              if (canvases().length) times.first ??= ms
              if (canvases(true).length) times.ready ??= ms
            }
          } else {
            const picture = find('.loupe .picture[data-id="' + id + '"]')
            const canvas = picture?.querySelector('canvas')
            if (canvas && visible(canvas)) {
              times.first ??= ms
              if (picture.dataset.state === 'ready' && Number(canvas.dataset.edge) === 1620)
                times.ready ??= ms
            }
          }
          if (times.ready === undefined && ms < 15000) requestAnimationFrame(update)
        }
        requestAnimationFrame(update)
      },
      { capture: true, once: true },
    )
    window.bench.times = times
    return true
  }
  window.bench = { startup, safe, position, signature, watch, canvases }
}

async function measure(viewer, album, start) {
  const { command, evaluate, until } = viewer
  // Some WebView2 versions expose the initial blank document briefly.
  const source = '(' + observe.toString() + ')(' + start + ')'
  await command('Page.addScriptToEvaluateOnNewDocument', { source })
  await evaluate('if (!window.bench) ' + source)
  const folder = await until(() => evaluate("document.querySelector('.app[data-root]')?.dataset.root"))
  assert.equal(path.normalize(folder).toLowerCase(), album.toLowerCase())
  const summary = await until(
    () =>
      evaluate(`(() => {
    const s = window.bench.startup
    if (!s.indexed || !s.six || !s.sixReady) return false
    window.bench.safe()
    const counts = [+document.querySelector('[data-total]').textContent, ...[...document.querySelectorAll('.filters button[data-filter] small')].map(el => Number(el.textContent))]
    const pixels = window.bench.canvases(true).slice(0,6).map(window.bench.signature)
    return {startup:s, counts, pixels, viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio}}
  })()`),
    180_000,
  )
  const [total, ...ratings] = summary.counts
  assert.equal(ratings.length, 6)
  assert.ok(ratings.reduce((a, b) => a + b, 0) <= total)
  assert.ok(ratings[1] > 0, 'This benchmark needs a directory with one-star photographs')
  assert.equal(summary.pixels.length, 6)
  assert.ok(
    summary.pixels.some((c) => +c.backend > 0),
    'Expected the packaged Canon plugin',
  )
  const click = async (target) => {
    const { x, y, id } = await evaluate(`window.bench.position('${target}')`)
    for (const type of ['mousePressed', 'mouseReleased'])
      await command('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    return id
  }
  const key = async (code) => {
    const [key, vk] = { Space: [' ', 32], ArrowRight: ['ArrowRight', 39], ArrowLeft: ['ArrowLeft', 37] }[code]
    for (const type of ['keyDown', 'keyUp'])
      await command('Input.dispatchKeyEvent', {
        type,
        code,
        key,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
      })
  }
  const screens = []
  for (let i = 0; i < 3; i++) {
    const { x, y, height, top } = await evaluate("window.bench.position('wheel')")
    await command('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: 0,
      deltaY: Math.round(height),
    })
    await until(() => evaluate(`document.querySelector('.grid-scroll').scrollTop > ${top + height / 2}`))
    await delay(180)
    screens.push(
      await until(() =>
        evaluate(`(() => {
      const visible = window.bench.canvases(true)
      return visible.length >= 6 && {top:document.querySelector('.grid-scroll').scrollTop, ready:visible.length}
    })()`),
      ),
    )
  }
  let focus = await click('photo')
  await until(() => evaluate(`!!document.querySelector('.tile[data-index="${focus}"][aria-selected=true]')`))
  assert.ok(focus + 20 < total)
  const photo = async (code) => {
    await evaluate(`window.bench.watch('photo',${focus})`)
    await key(code)
    return until(
      () =>
        evaluate(`(() => {
      if (window.bench.times.ready === undefined) return false
      const pixel = window.bench.signature(document.querySelector('.loupe .picture[data-id="${focus}"] canvas'))
      return {...window.bench.times, pixel}
    })()`),
      20_000,
    )
  }
  const open = await photo('Space')
  const samples = []
  for (let i = 0; i < 20; i++) {
    await delay(350) // Leave time for normal neighbor prefetch.
    focus++
    samples.push(await photo('ArrowRight'))
  }
  assert.ok(
    new Set(samples.map((s) => s.pixel.fingerprint)).size >= 2,
    'Single-view content stayed unchanged',
  )
  await key('Space')
  await until(() => evaluate(`!document.querySelector('.loupe') && window.bench.canvases(true).length > 0`))
  await evaluate("window.bench.watch('filter')")
  await click('filter')
  const filter = await until(() =>
    evaluate(`(() => {
    if (window.bench.times.ready === undefined) return false
    window.bench.safe()
    const counter = document.querySelector('footer .status-name + span')
    return {...window.bench.times, matches:Number(counter.textContent.replace(/[^0-9]/g,'')),
      pixel:window.bench.signature(window.bench.canvases(true)[0])}
  })()`),
  )
  assert.equal(filter.matches, ratings[1])
  return {
    ...summary,
    screens,
    open,
    oneStar: filter,
    next: {
      dwell: 350,
      first: distribution(samples.map((s) => s.first)),
      ready: distribution(samples.map((s) => s.ready)),
      samples,
    },
  }
}

async function main() {
  assert.equal(process.argv.length, 3, 'Usage: node scripts/benchmark.mjs <absolute album directory>')
  assert.ok(path.isAbsolute(process.argv[2]), 'Supply an absolute album directory')
  const album = path.resolve(process.argv[2])
  assert.ok((await stat(album)).isDirectory())
  const before = await snapshot(album)
  const temp = path.resolve(tmpdir())
  const root = await mkdtemp(path.join(temp, 'fhv-bench-'))
  let viewer
  try {
    const app = path.join(root, 'package')
    await cp(source, app, { recursive: true, errorOnExist: true, force: false })
    const start = Date.now()
    viewer = await launch(path.join(app, 'FastHeifViewer.exe'), [album])
    const result = await measure(viewer, album, start)
    await viewer.close()
    assert.ok((await snapshot(album)) === before, 'Album file names, sizes or modification times changed')
    console.log(
      JSON.stringify(
        { milliseconds: true, freshProfile: true, albumStatsUnchanged: true, ...result },
        (k, v) => (typeof v === 'number' && k !== 'dpr' ? round(v) : v),
        2,
      ),
    )
  } finally {
    await viewer?.close()
    if (path.dirname(root) === temp && /^fhv-bench-[a-z0-9]+$/i.test(path.basename(root)))
      await recycleFixture(root)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
