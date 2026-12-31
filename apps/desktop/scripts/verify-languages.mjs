// Exercise the packaged viewer with a private WebView profile, never changing Windows settings.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, recycleFixture } from './cdp.mjs'
import { bitmap } from '../../../tests/fixtures.mjs'
import { languages, resolveLanguage } from '../src/locale.ts'

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const album = await mkdtemp(path.join(tmpdir(), 'fhv-files-'))
let view
try {
  const file = path.join(album, 'a.bmp')
  await writeFile(file, bitmap())
  await writeFile(path.join(album, 'b.bmp'), bitmap(true))
  view = await launch(path.join(out, 'FastHeifViewer', 'FastHeifViewer.exe'), [file])
  const { evaluate: e, command, until } = view
  const wait = (expr) =>
    until(() => e(expr)).catch((err) => {
      throw Error('Waiting for ' + expr, { cause: err })
    })
  const query = (s) => 'document.querySelector(' + JSON.stringify(s) + ')'
  const click = async (s) => {
    await wait('!!' + query(s))
    await e(query(s) + '.click()')
  }
  const ready =
    'document.querySelector("main")?.dataset.unread==="0" && !!document.querySelector(".tile canvas")'
  const setting = '[data-setting=language]'
  const settings = () => click('[data-action=settings]')
  const close = () => click('dialog .dialog-title button')
  const change = async (tag, expected = tag) => {
    await wait('!!' + query(setting))
    await e(
      `(()=>{const el=${query(setting)};el.value=${JSON.stringify(tag)};el.dispatchEvent(new Event('change',{bubbles:true}))})()`,
    )
    await wait(
      'document.documentElement.lang===' +
        JSON.stringify(expected) +
        ' && ' +
        query(setting) +
        '.value===' +
        JSON.stringify(tag),
    )
  }
  const screenshot = async (name) => {
    await delay(150)
    await view.screenshot(path.join(out, 'ui-tests', 'lang-' + name + '.png'))
  }
  const layout = async (scope) => {
    const clipped = await e(
      `[...document.querySelectorAll(${JSON.stringify(scope)})].filter(el=>el.clientWidth>0&&el.scrollWidth>el.clientWidth+2).map(el=>el.className+' '+el.textContent.slice(0,55))`,
    )
    assert.deepEqual(clipped, [], 'clipped UI in ' + (await e('document.documentElement.lang')))
  }
  await wait(ready)
  const tags = await e("window.__TAURI_INTERNALS__.invoke('system_languages')")
  assert.ok(tags.length > 0)
  const system = resolveLanguage(tags)
  assert.equal(await e('document.documentElement.lang'), system)
  console.log('PASS Windows UI languages', tags, '→', system)
  await click('[data-group=format] [data-value=BMP]')
  await wait('document.querySelectorAll(".tile").length>1')
  const selection =
    'JSON.stringify([document.querySelector("main").dataset.album,document.querySelector(".tile[aria-selected=true]").title,document.querySelector("[data-group=format] [data-value=BMP]").ariaPressed])'
  const before = await e(selection)
  for (const tag of Object.keys(languages)) {
    const strings =
      tag === 'zh-CN'
        ? {}
        : JSON.parse(await readFile(new URL('../src/locales/' + tag + '.json', import.meta.url), 'utf8'))
    const t = (k) => strings[k] ?? k
    await settings()
    await change(tag)
    assert.equal(await e('document.querySelector("dialog .tab").textContent'), t('通用'))
    assert.equal(await e('document.querySelector(".tone-options").ariaLabel'), t('全屏背景'))
    assert.deepEqual(
      await e('[...document.querySelectorAll(".tone-options button")].map(b=>b.ariaLabel)'),
      ['纯黑', '近黑', '深灰', '中灰', '浅灰'].map(t),
    )
    await layout('.dialog,.settings-tabs,.settings-row,.segmented')
    if (tag === 'en') await screenshot('settings')
    await click('.settings-tabs [data-action=updates]:last-child')
    assert.equal(await e(query('.settings-tabs .selected') + '.textContent'), t('关于'))
    assert.equal(await e(query('.project-row > span') + '.textContent'), t('项目地址'))
    assert.ok(
      await e(
        query('.project-license summary') + '.textContent.startsWith(' + JSON.stringify(t('许可')) + ')',
      ),
    )
    await close()
    for (const [selector, text] of [
      ['.tree', '文件夹'],
      ['.filters', '排序与筛选'],
      ['.exif', 'EXIF 元数据'],
      ['.hist', 'RGB 直方图'],
    ]) {
      assert.equal(await e(query(selector + ' .section-caption button span') + '.textContent'), t(text))
    }
    assert.equal(await e(query('.exif [data-field=gps] dd') + '.textContent'), t('无数据'))
    await click('[data-action=converter]')
    await wait('!!document.querySelector("[data-export=canon]")')
    assert.equal(
      await e('document.querySelector(".export-plugin label").textContent.trim()'),
      t('还原机内 HDR 查看帮助的颜色'),
    )
    assert.equal(await e('document.querySelector("[data-action=export]").textContent'), t('开始转换'))
    await layout('.dialog,.converter,.export-grid,.export-output,.export-plugin')
    await close()
    assert.equal(await e(selection), before)
    await layout('.section-caption,.section-caption button,.section-body,.hist-stats,.totals,.wide,footer')
    if (['en', 'ja', 'de'].includes(tag)) await screenshot(tag)
    await e(
      `document.querySelector('.tile[aria-selected=true]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:400,clientY:130}))`,
    )
    await click('.popup button[title=' + JSON.stringify(t('运行')) + ']')
    await wait('!!document.querySelector(".submenu [data-action=explorer]")')
    assert.equal(
      await e('document.querySelector(".submenu [data-action=cameraRaw]").title'),
      t('使用 PS Camera Raw 打开'),
    )
    await layout('.popup button .truncate')
    await e('window.dispatchEvent(new KeyboardEvent("keydown",{code:"Escape"}))')
    await wait('!document.querySelector(".popup")')
    console.log('PASS', tag, 'settings, filters, file selection and Run menu')
  }
  await settings()
  const override = system === 'en' ? 'fr' : 'en'
  await change(override)
  await command('Page.reload')
  await wait(ready)
  assert.equal(await e('document.documentElement.lang'), override)
  await settings()
  await change('system', system)
  await command('Page.reload')
  await wait(ready)
  assert.equal(await e('document.documentElement.lang'), system)
  console.log('PASS manual override and system preference after reload')
  // Emulate other Windows preference lists through the same IPC boundary.
  await e(`(()=>{
    const original=window.fetch
    window.fetch=(url,opts)=>String(url).endsWith('/system_languages')
      ? Promise.resolve(Response.json(window.testLanguages,{headers:{'Tauri-Response':'ok'}}))
      : original(url,opts)
  })()`)
  for (const [tags, tag] of [
    [['fr-CA'], 'fr'],
    [['zh-HK'], 'zh-TW'],
    [['nl-NL', 'ja-JP'], 'ja'],
    [['nl-NL'], 'en'],
  ]) {
    await e(
      'window.testLanguages=' + JSON.stringify(tags) + ';window.dispatchEvent(new Event("languagechange"))',
    )
    await wait('document.documentElement.lang===' + JSON.stringify(tag))
  }
  console.log('PASS emulated regional, secondary and fallback languages')
  await command('Emulation.setDeviceMetricsOverride', {
    width: 800,
    height: 600,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await wait('innerWidth===800')
  for (const tag of Object.keys(languages)) {
    await settings()
    await change(tag)
    await layout('.dialog,.settings-tabs,.settings-row,.segmented')
    await click('.settings-tabs [data-action=updates]:last-child')
    await layout('.dialog,.settings-tabs,.settings-row,.project-row button')
    await close()
    await layout('.section-caption,.section-caption button,.section-body,.hist-stats,.totals,.wide,footer')
  }
  console.log('PASS all languages at 800 × 600')
} finally {
  await view?.close()
  await recycleFixture(album)
}
