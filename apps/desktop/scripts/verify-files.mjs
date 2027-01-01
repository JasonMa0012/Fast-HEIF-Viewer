// A packaged WebView2, real Shell thumbnail providers and private copies only.
import { mkdtemp, mkdir, writeFile, copyFile, readFile, readdir, stat } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, recycleFixture, useChineseControls } from './cdp.mjs'
import { bitmap, hif as makeHif } from '../../../tests/fixtures.mjs'
const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const root = await mkdtemp(path.join(tmpdir(), 'fhv-files-'))
const album = path.join(root, '测试相册')
const dest = path.join(album, '成片')
const file = (name) => path.join(album, name)
const raw = process.env.FHV_TEST_CR3
const haveRaw = !!raw
const exe = path.join(out, 'FastHeifViewer', 'FastHeifViewer.exe')
let view
try {
  await mkdir(dest, { recursive: true })
  await writeFile(file('01.bmp'), bitmap())
  await writeFile(file('02.HIF'), makeHif(2, true))
  await writeFile(file('02b.HIF'), makeHif(3))
  if (haveRaw) await copyFile(raw, file('03.CR3'))
  await writeFile(file('04.txt'), 'plain')
  await writeFile(file('05.unknownfhv'), 'other')
  await writeFile(file('06'), 'no extension')
  await writeFile(file('07.XmP'), 'unassociated')
  await writeFile(path.join(dest, '04.txt'), 'original')
  view = await launch(exe, [], { TMP: root, TEMP: root })
  await useChineseControls(view)
  const { command, evaluate: e, until } = view
  await command('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  const wait = (expr) =>
    until(() => e(expr), 20000).catch((err) => {
      throw Error('Timed out: ' + expr, { cause: err })
    })
  const shot = async (n) => {
    await delay(200)
    await view.screenshot(path.join(out, 'ui-tests', n + '.png'))
  }
  const el = (s) => 'document.querySelector(' + JSON.stringify(s) + ')'
  const coords = async (s) => {
    const selector = el(s)
    await wait('!!' + selector)
    return e(`(()=>{
      const node=${selector}
      node.scrollIntoView({block:'nearest'})
      const {left,top,width,height}=node.getBoundingClientRect()
      const x=left+width/2,y=top+height/2
      if(!node.contains(document.elementFromPoint(x,y)))throw Error('Control obscured '+node.outerHTML.slice(0,140))
      return {x,y}
    })()`)
  }
  const mouse = (type, pos, button = 'left', ctrl = false) =>
    command('Input.dispatchMouseEvent', {
      type,
      ...pos,
      button,
      clickCount: 1,
      buttons: type === 'mouseReleased' ? 0 : button === 'left' ? 1 : 2,
      modifiers: ctrl ? 2 : 0,
    })
  async function click(s, button = 'left', ctrl = false) {
    const pt = await coords(s)
    await mouse('mousePressed', pt, button, ctrl)
    await mouse('mouseReleased', pt, button, ctrl)
  }
  const key = async (code, vk, ctrl = false) => {
    for (const type of ['keyDown', 'keyUp'])
      await command('Input.dispatchKeyEvent', {
        type,
        code,
        key: code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers: ctrl ? 2 : 0,
      })
  }
  const tile = (name) => '.tile[title="' + name + '"]'
  const picture = tile('01.bmp'),
    txt = tile('04.txt'),
    other = tile('05.unknownfhv')
  const ready =
    'document.querySelector("main").dataset.unread==="0" && [...document.querySelectorAll(".tile .picture")].every(p=>p.dataset.state==="ready")'
  const settled = async () => {
    await delay(290)
    await wait(
      'document.querySelector("main").dataset.pending==="0" && !document.querySelector("[data-action=failures]")',
    )
  }
  const refreshed = async (action) => {
    const old = await e(el('main') + '.dataset.album')
    await action()
    await wait(el('main') + '.dataset.album!==' + JSON.stringify(old) + '&&' + ready)
  }
  await wait('!!document.querySelector(".welcome")')
  await e('localStorage.setItem("fhv.last-path",JSON.stringify(' + JSON.stringify(album) + '))')
  await e(
    'localStorage.setItem("fhv.metadata-fields", JSON.stringify(["title","description","camera","lens","focal","date","exposure","aperture","iso","size","bytes","backend","color"]))',
  )
  await command('Page.reload')
  await wait('!!' + el(picture) + '&&' + ready + '&&document.querySelectorAll(".chart polyline").length===3')
  await wait('!!document.querySelector(".tree .nav-item.active")')
  assert.equal(await e('document.querySelectorAll(".tile").length'), haveRaw ? 7 : 6)
  assert.deepEqual(
    await e('[...document.querySelectorAll(".chart[data-mode=sdr] .hist-ticks span")].map(s=>s.textContent)'),
    ['0', '64', '128', '192', '255'],
  )
  assert.equal(await e('document.querySelector(".hist-ranges").textContent.includes("HDR")'), false)
  assert.equal(await e(el(other + ' canvas') + '.dataset.backend'), '4294967295')
  assert.equal(await e('document.querySelectorAll(".location,.nav-item.action,.recent").length'), 0)
  // CDP can dispatch a drag to the window edge but cannot hold down the OS
  // mouse button during OLE. The real Explorer handler is covered in shell.rs.
  await click(picture)
  await click(tile('02.HIF'), 'left', true)
  const pt = await coords(picture)
  await e(`(()=>{
    const old=window.fetch
    window.fetch=async (url,options)=>{
      const res=await old(url,options)
      if(String(url).endsWith('/drag_files')) {
        window.sentSelection=JSON.parse(options.body).ids
        window.fetch=old
      }
      return res
    }
  })()`)
  await mouse('mousePressed', pt)
  await mouse('mouseMoved', { x: pt.x - 10, y: pt.y })
  await mouse('mouseMoved', { x: 1, y: pt.y })
  await mouse('mouseReleased', { x: 1, y: pt.y })
  await wait('!!window.sentSelection')
  assert.deepEqual(await e('window.sentSelection'), [0, 1])
  console.log('PASS window edge dispatches the full selection to native drag_files')
  async function checkRunMenu(target, imageSelected) {
    await click(target, 'right')
    await click('.popup [title="运行"]')
    await wait('!!' + el('.submenu [data-action=explorer]'))
    const plugins =
      '.submenu [data-action=photoshop], .submenu [data-action=cameraRaw], .submenu [data-action=explorer]'
    assert.deepEqual(
      await e(
        `[...document.querySelectorAll(${JSON.stringify(plugins)})].map(b=>[b.dataset.action,b.title,b.disabled])`,
      ),
      [
        ['photoshop', '使用 PS 打开', !imageSelected],
        ['cameraRaw', '使用 PS Camera Raw 打开', !imageSelected],
        ['explorer', '使用资源管理器打开', false],
      ],
    )
  }
  // Stub native launches before interacting with the menu, even if the
  // confirmation dialog regresses. A failed fetch can trigger Tauri's IPC fallback.
  await e(`(()=>{
    const old=window.fetch
    window.runRequests=[]
    window.mapRequests=[]
    window.fetch=async (url,options)=>{
      const cmd=String(url).split('/').pop()
      if(cmd==='open_map'){
        window.mapRequests.push(JSON.parse(options.body))
        return Response.json(true,{headers:{'Tauri-Response':'ok'}})
      }
      if(!['open_photoshop','open_camera_raw','reveal_files','open_folder_in_explorer'].includes(cmd))return old(url,options)
      const { ids, path, convertHif } = JSON.parse(options.body)
      window.runRequests.push([cmd, ids ?? path, convertHif ?? null])
      return Response.json(true,{headers:{'Tauri-Response':'ok'}})
    }
  })()`)
  await checkRunMenu(txt, false)
  await key('Escape', 27)
  await wait('!document.querySelector(".popup")')
  const hif = tile('02.HIF')
  await click(hif)
  await click(tile('02b.HIF'), 'left', true)
  await checkRunMenu(hif, true)
  assert.deepEqual(
    await e(`[...document.querySelectorAll('.tile[aria-selected=true]')].map(t=>Number(t.dataset.index))`),
    [1, 2],
  )
  await shot('run-menu')
  await click('.submenu [data-action=cameraRaw]')
  await wait('document.querySelector("dialog[open]")?.innerText.includes("_ACR.jxl")')
  await key('Escape', 27)
  await wait('!document.querySelector("dialog[open]")')
  assert.deepEqual(await e('window.runRequests'), [])
  for (const plugin of ['photoshop', 'cameraRaw', 'explorer']) {
    await checkRunMenu(hif, true)
    await click('.submenu [data-action=' + plugin + ']')
    if (plugin === 'cameraRaw') await click('dialog .primary')
  }
  await wait('window.runRequests.length >= 3')
  assert.deepEqual(await e('window.runRequests'), [
    ['open_photoshop', [1, 2], null],
    ['open_camera_raw', [1, 2], true],
    ['reveal_files', [1, 2], null],
  ])
  console.log(
    'PASS Run menu plugin order, multi-selection dispatch, text eligibility and Camera Raw cancellation',
  )
  const folder = '.tree .tree-name[title=' + JSON.stringify(dest) + ']'
  const reveal = '.popup:not(.submenu) > [data-action=reveal][title="在资源管理器中查看"]'
  await click(hif, 'right')
  await click(reveal)
  await click(picture, 'right')
  await click(reveal)
  const gap = await e(`(()=>{
    const b=document.querySelector('.grid-scroll').getBoundingClientRect()
    return {x:b.left+3,y:b.top+3}
  })()`)
  await mouse('mousePressed', gap, 'right')
  await mouse('mouseReleased', gap, 'right')
  await click(reveal)
  await click(folder, 'right')
  await click(reveal)
  await click(folder, 'right')
  await click('.popup [title="添加到收藏夹"]')
  await wait('!!document.querySelector(".favorites .tree-name")')
  await click('.favorites .tree-name', 'right')
  await click(reveal)
  await wait('window.runRequests.length >= 8')
  assert.deepEqual(await e('window.runRequests.slice(3)'), [
    ['reveal_files', [1, 2], null],
    ['reveal_files', [0], null],
    ['open_folder_in_explorer', album, null],
    ['open_folder_in_explorer', dest, null],
    ['open_folder_in_explorer', dest, null],
  ])
  assert.equal(await e(el('.tree .nav-item.active') + '.dataset.folder'), album)
  console.log('PASS File Explorer from the grid selection, empty grid space, folder tree and favorites')
  // A real, multi-file metadata transaction and byte-for-byte undo.
  const second = tile('02b.HIF')
  const originals = await Promise.all(['02.HIF', '02b.HIF'].map((n) => readFile(file(n))))
  const both = async (action) => {
    await click(hif)
    await click(second, 'left', true)
    await click(hif, 'right')
    await click('.popup [data-action=' + action + ']')
    await wait('!!document.querySelector(".tag-editor footer")')
  }
  const undoBoth = async () => {
    await key('KeyZ', 90, true)
    await settled()
    for (const [i, n] of ['02.HIF', '02b.HIF'].entries())
      assert.deepEqual(await readFile(file(n)), originals[i])
  }
  const writeBoth = async () => {
    await click('.tag-editor .primary')
    await wait(`(()=>{
      const bar = document.querySelector('footer [data-action=writing] progress')
      if (!bar || bar.max !== 2 || !bar.getBoundingClientRect().width) return false
      const label = '写入中 ' + bar.value + ' / 2'
      return bar.getAttribute('aria-label') === label && bar.parentElement.textContent === label
        && bar.value + Number(document.querySelector('main').dataset.pending) === 2
    })()`)
    await settled()
    assert.equal(await e('!!document.querySelector("[data-action=writing]")'), false)
  }
  await both('metadata')
  await click('[data-tag="XMP-dc:Title"] textarea')
  await command('Input.insertText', { text: '批量测试' })
  await writeBoth()
  for (const n of ['02.HIF', '02b.HIF']) assert.ok((await readFile(file(n))).includes('批量测试'))
  await undoBoth()
  // Read back both the EXIF hemisphere flags and signed XMP coordinates from disk.
  async function checkGps(name, lat, lon) {
    const exiftool = fileURLToPath(
      new URL('../node_modules/exiftool-vendored.exe/bin/exiftool.exe', import.meta.url),
    )
    const [tags] = JSON.parse(
      execFileSync(
        exiftool,
        [
          '-config',
          '',
          '-j',
          '-n',
          '-G1',
          '-GPS:GPSLatitude',
          '-GPS:GPSLongitude',
          '-GPS:GPSLatitudeRef',
          '-GPS:GPSLongitudeRef',
          '-XMP-exif:GPSLatitude',
          '-XMP-exif:GPSLongitude',
          '-',
        ],
        {
          input: await readFile(file(name)),
          encoding: 'utf8',
          env: { ...process.env, LC_ALL: 'C' },
          windowsHide: true,
        },
      ),
    )
    assert.equal(tags['GPS:GPSLatitude'], Math.abs(lat))
    assert.equal(tags['GPS:GPSLongitude'], Math.abs(lon))
    assert.equal(tags['GPS:GPSLatitudeRef'], lat < 0 ? 'S' : 'N')
    assert.equal(tags['GPS:GPSLongitudeRef'], lon < 0 ? 'W' : 'E')
    assert.equal(tags['XMP-exif:GPSLatitude'], lat)
    assert.equal(tags['XMP-exif:GPSLongitude'], lon)
  }
  await both('gps')
  await click('[data-gps=pair]')
  await command('Input.insertText', { text: '-120.5, 34.125' })
  await wait('document.querySelectorAll(".geo-preview strong").length===2')
  await click('.tag-editor .primary')
  await settled()
  for (const n of ['02.HIF', '02b.HIF']) await checkGps(n, 34.125, -120.5)
  const gps = '.exif [data-field=date] + [data-field=gps] .gps-link'
  await wait(el(gps) + '?.textContent==="34.125000, -120.500000"')
  const pinned = '[...document.querySelectorAll(".exif [data-field]")].map(row=>row.dataset.field)'
  const fields = await e(pinned)
  assert.deepEqual(fields, [
    'camera',
    'lens',
    'focal',
    'date',
    'gps',
    'settings',
    'size',
    'bytes',
    'backend',
    'color',
  ])
  const emptyGps = '.exif [data-field=date] + [data-field=gps] dd'
  const exposure = '.exif [data-field=gps] + [data-field=settings] dd'
  assert.equal(await e(el(exposure) + '.textContent'), '1/250 s · f/2.8 · ISO 100')
  assert.equal(
    await e(
      '!!document.querySelector(".exif :is([data-field=exposure],[data-field=iso],[data-field=aperture])")',
    ),
    false,
  )
  assert.ok(
    await e(
      'getComputedStyle(' +
        el(exposure) +
        ').whiteSpace==="nowrap" && ' +
        el(exposure) +
        '.parentElement.scrollWidth<=' +
        el(exposure) +
        '.parentElement.clientWidth',
    ),
  )
  // Keep the desktop clipboard intact unless this is an explicit integration run.
  if (process.env.FHV_TEST_CLIPBOARD !== '1') {
    await e('navigator.clipboard.writeText=async text=>{window.copiedGps=text};true')
  }
  await click(gps)
  await wait('document.querySelector(".toast")?.textContent==="已复制坐标"')
  if (process.env.FHV_TEST_CLIPBOARD === '1') {
    execFileSync(
      'pwsh',
      ['-NoProfile', '-Command', 'if ((Get-Clipboard -Raw) -cne "34.125000, -120.500000") {exit 1}'],
      { windowsHide: true },
    )
  } else assert.equal(await e('window.copiedGps'), '34.125000, -120.500000')
  assert.deepEqual(await e('window.mapRequests'), [])
  await shot('gps-menu')
  await key('Escape', 27)
  await wait('!document.querySelector(".popup")')
  for (const provider of ['google', 'amap', 'baidu', 'osm']) {
    await click(gps)
    await click('.popup [data-action=map-' + provider + ']')
    await wait('window.mapRequests.at(-1)?.provider===' + JSON.stringify(provider))
    assert.deepEqual(await e('window.mapRequests.at(-1)'), { provider, lat: 34.125, lon: -120.5 })
  }
  assert.equal(await e('window.mapRequests.length'), 4)
  await e('navigator.clipboard.writeText=async()=>{throw Error("denied")};true')
  await click(gps)
  await wait('document.querySelector(".toast")?.textContent==="复制坐标失败"')
  assert.ok(await e('!!document.querySelector(".popup [data-action=map-amap]")'))
  await key('Escape', 27)
  await wait('!document.querySelector(".popup")')
  await e('delete navigator.clipboard.writeText')
  await undoBoth()
  await wait('!document.querySelector(".gps-link")')
  assert.equal(await e(el(emptyGps) + '?.textContent'), '无数据')
  assert.deepEqual(await e(pinned), fields)
  console.log('PASS migrated EXIF layout, GPS clipboard, map dispatch, exact undo')
  for (const [suffix, content] of [
    ['csv', 'time,longitude,latitude\n2024-01-02T11:00:01Z,120,30\n2024-01-02T11:00:05Z,124,34'],
    [
      'gpx',
      '<gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg><trkpt lat="30" lon="120"><time>2024-01-02T11:00:01Z</time></trkpt><trkpt lat="34" lon="124"><time>2024-01-02T11:00:05Z</time></trkpt></trkseg></trk></gpx>',
    ],
  ]) {
    await both('gps')
    await click('[data-gps=track]')
    await e(
      '(()=>{const s=document.querySelector("[data-gps=zone]");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(s,"0");s.dispatchEvent(new Event("input",{bubbles:true}))})()',
    )
    const track = path.join(root, 'route.' + suffix)
    await writeFile(track, content)
    const {
      root: { nodeId },
    } = await command('DOM.getDocument')
    const input = await command('DOM.querySelector', { nodeId, selector: '[data-gps=file]' })
    await command('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [track] })
    await wait('document.querySelectorAll(".geo-preview strong").length===2')
    assert.deepEqual(
      await e('[...document.querySelectorAll(".geo-preview strong")].map(s=>s.textContent).sort()'),
      ['31.0000000, 121.0000000', '32.0000000, 122.0000000'],
    )
    await shot('gps-' + suffix)
    await writeBoth()
    await checkGps('02.HIF', 31, 121)
    await checkGps('02b.HIF', 32, 122)
    await undoBoth()
  }
  console.log('PASS batch edit, manual GPS, CSV, GPX interpolation, exact undo')
  await click(picture)
  await click('[data-write=sidecar]')
  await wait('document.querySelector("[data-write=sidecar]").ariaPressed==="true"')
  await click(picture, 'right')
  await click('.popup [data-action=gps]')
  await click('[data-gps=pair]')
  await command('Input.insertText', { text: '-12.125, 123.25' })
  await wait('document.querySelectorAll(".geo-preview strong").length===1')
  await click('.tag-editor .primary')
  await settled()
  await wait('document.querySelector(".gps-link")?.textContent==="-12.125000, 123.250000"')
  await click(hif)
  await wait(el(exposure) + '?.textContent==="1/250 s · f/2.8 · ISO 100"')
  assert.equal(await e(el(emptyGps) + '?.textContent'), '无数据')
  assert.equal(await e('!!document.querySelector(".gps-link")'), false)
  assert.deepEqual(await e(pinned), fields)
  await shot('pinned-metadata')
  await click(picture)
  await wait('!!document.querySelector(".gps-link")')
  assert.equal(await e(el(exposure) + '?.textContent'), '无数据')
  assert.deepEqual(await e(pinned), fields)
  await key('KeyZ', 90, true)
  await settled()
  await wait('!document.querySelector(".gps-link")')
  assert.equal(await e(el(emptyGps) + '?.textContent'), '无数据')
  console.log('PASS pinned metadata keeps its order across files and empty GPS is plain text')
  if (haveRaw) {
    await click(tile('03.CR3'))
    await wait('document.querySelector(".exif").innerText.includes("尺寸")')
    assert.equal(await e(el(tile('03.CR3') + ' canvas') + '.dataset.backend'), '0')
    await shot('mixed-raw')
    await click('.colors [data-label=Green]')
    await settled()
    assert.match(await readFile(file('03.xmp'), 'utf8'), /Green/)
    assert.deepEqual(await readFile(file('03.CR3')), await readFile(raw))
    console.log('PASS CR3 WIC, EXIF, XMP label, original bytes unchanged')
  }
  await click(picture)
  await key('Digit3', 51)
  await settled()
  assert.match(await readFile(file('01.xmp'), 'utf8'), /Rating(?:>|=")3/)
  await key('KeyZ', 90, true)
  await settled()
  await click('.colors [data-label=Red]')
  await settled()
  await click('[data-group=label] [data-value=Red]')
  await wait('document.querySelectorAll(".tile").length===1')
  await click('[data-filter="-1"]')
  await click(picture, 'right')
  await click('.popup [title="旋转与翻转"]')
  await shot('file-menu')
  await click('.submenu [data-action=cw]')
  await settled()
  assert.equal(await e(el(picture) + '.clientHeight>' + el(picture) + '.clientWidth'), true)
  await shot('rotated')
  await key('KeyZ', 90, true)
  await settled()
  assert.equal(await e(el(picture) + '.clientHeight<' + el(picture) + '.clientWidth'), true)
  await click(picture, 'right')
  for (const title of ['全屏查看', '星级', '色标', '移到 _Rejected'])
    assert.equal(await e('!!' + el('.popup [title="' + title + '"]')), false)
  await click('.popup [data-action=metadata]')
  await click('[data-tag="XMP-dc:Title"] textarea')
  await command('Input.insertText', { text: '照片标题 & 说明' })
  await shot('metadata-editor')
  await click('.tag-editor .primary')
  await settled()
  assert.deepEqual(await e(pinned), fields)
  await click('.exif button[title="自定义元数据显示"]')
  assert.ok(await e('document.querySelectorAll(".metadata-groups details").length >= 12'))
  assert.ok(await e('document.querySelectorAll(".field-list label").length >= 180'))
  await shot('metadata-picker')
  await click('.metadata-controls input[type=checkbox]')
  assert.ok(await e('!!document.querySelector(".field-list input[value=title]")'))
  assert.equal(await e('!!document.querySelector(".field-list input[value=gps]")'), false)
  await click('.metadata-controls input[type=checkbox]')
  for (const id of ['title', 'description']) {
    const input = '.field-list input[value=' + id + ']'
    assert.equal(await e(el(input) + '.checked'), false)
    await click(input)
  }
  await click('dialog .primary')
  assert.deepEqual(await e(pinned), ['title', 'description', ...fields])
  assert.equal(await e(el('.exif [data-field=title] dd') + '.textContent'), '照片标题 & 说明')
  assert.equal(await e(el('.exif [data-field=description] dd') + '.textContent'), '无数据')
  await click('.exif button[title="自定义元数据显示"]')
  await click('dialog .actions button:not(.primary)')
  await click('dialog .primary')
  assert.deepEqual(await e(pinned), fields)
  assert.doesNotMatch(await e('document.querySelector(".exif").innerText'), /照片标题 & 说明/)
  assert.match(await readFile(file('01.xmp'), 'utf8'), /照片标题 &amp; 说明/)
  assert.deepEqual(await readFile(file('01.bmp')), bitmap())
  console.log(
    'PASS histogram, rating, label filter, rotation and undo, caption, custom fields, original bytes unchanged',
  )
  async function drop(multi = false) {
    await click(txt)
    if (multi) await click(other, 'left', true)
    const start = await coords(txt),
      end = await coords('.favorites .tree-name')
    await mouse('mousePressed', start)
    await mouse('mouseMoved', { x: start.x - 10, y: start.y })
    await mouse('mouseMoved', end)
    await mouse('mouseReleased', end)
    await wait(
      '!!document.querySelector("[data-transfer=copy]")&&!!document.querySelector("[data-transfer=move]")',
    )
    assert.equal(await e('document.querySelectorAll(".file-dialog input[name=conflict]").length'), 3)
  }
  await drop(true)
  await shot('transfer')
  assert.deepEqual(await readdir(dest), ['04.txt'])
  await click('[name=conflict][value=skip]')
  await refreshed(() => click('[data-transfer=copy]'))
  assert.equal(await readFile(path.join(dest, '04.txt'), 'utf8'), 'original')
  assert.equal(await readFile(path.join(dest, '05.unknownfhv'), 'utf8'), 'other')
  await drop()
  await refreshed(() => click('[data-transfer=copy]'))
  assert.equal(await readFile(path.join(dest, '04 (2).txt'), 'utf8'), 'plain')
  await drop()
  await click('[name=conflict][value=overwrite]')
  await refreshed(() => click('[data-transfer=move]'))
  assert.equal(await readFile(path.join(dest, '04.txt'), 'utf8'), 'plain')
  assert.equal(await stat(file('04.txt')).catch(() => null), null)
  console.log('PASS multi-file drag confirmation, skip, rename, overwrite, copy and move')
  await click(other)
  await key('F2', 113)
  await click('.file-dialog input')
  await key('KeyA', 65, true)
  await command('Input.insertText', { text: '改名.txt' })
  await refreshed(() => click('.file-dialog button[type=submit]'))
  await wait('!!' + el(tile('改名.txt')))
  await click(tile('改名.txt'))
  await key('Delete', 46)
  await wait('!!document.querySelector(".file-dialog")')
  await key('Escape', 27)
  await wait('!document.querySelector("dialog[open]")')
  assert.equal(await readFile(file('改名.txt'), 'utf8'), 'other')
  await key('Delete', 46)
  await refreshed(() => click('.file-dialog button[type=submit]'))
  assert.equal(await stat(file('改名.txt')).catch(() => null), null)
  await refreshed(() => click('.favorites .tree-name'))
  await command('Page.reload')
  await delay(380)
  await wait(el('main') + '?.dataset.root===' + JSON.stringify(dest) + '&&' + ready)
  await wait(el('.tree .nav-item.active') + '?.dataset.folder===' + JSON.stringify(dest))
  await click('.favorites .tree-name', 'right')
  await click('.popup [title="取消收藏"]')
  await wait('!document.querySelector(".favorites .tree-name")')
  console.log('PASS rename, cancelled deletion, recycle, favorites and reopen last directory')
  await click(txt, 'right')
  await click('.popup [title="复制到"]')
  await click('.submenu [title="新建子文件夹…"]')
  await click('.file-dialog input')
  await command('Input.insertText', { text: '备份' })
  await click('.file-dialog button[type=submit]')
  await refreshed(() => click('[data-transfer=copy]'))
  assert.equal(await readFile(path.join(dest, '备份', '04.txt'), 'utf8'), 'plain')
  await click(txt, 'right')
  await click('.popup [title="复制到"]')
  await click('.submenu [title="_Selected"]')
  await refreshed(() => click('[data-transfer=copy]'))
  assert.equal(await readFile(path.join(dest, '_Selected', '04.txt'), 'utf8'), 'plain')
  await click(txt, 'right')
  await click('.popup [title="移动到"]')
  await click('.submenu [title="_Rejected"]')
  await refreshed(() => click('[data-transfer=move]'))
  assert.equal(await readFile(path.join(dest, '_Rejected', '04.txt'), 'utf8'), 'plain')
  assert.equal(await stat(path.join(dest, '04.txt')).catch(() => null), null)
  console.log('PASS new subfolder, copy and _Rejected move through submenus')
} catch (error) {
  if (view) {
    console.error(
      await view
        .evaluate('[...document.querySelectorAll(".toast,.pixel-error")].map(p=>p.title||p.innerText)')
        .catch(() => null),
    )
    await view.screenshot(path.join(out, 'ui-tests', 'files-error.png')).catch(() => {})
  }
  throw error
} finally {
  await view?.close()
  await recycleFixture(root)
}
