// The packaged viewer, a private WebView profile and one disposable photo.
// Simulate the updater at the same Tauri IPC boundary used by verify-files.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { bitmap } from '../../../tests/fixtures.mjs'
import { launch, recycleFixture } from './cdp.mjs'

function mockUpdates() {
  const original = window.fetch
  const mock = (window.mockUpdates = { checks: 0, installs: 0, links: 0, projects: 0, result: 'network' })
  // A rejected fetch would cause Tauri to fall back to native postMessage.
  // Represent every simulated failure as a successful transport response.
  const reply = (data, failed = false) =>
    Response.json(data, { headers: { 'Tauri-Response': failed ? 'error' : 'ok' } })
  window.fetch = async (url, ...args) => {
    switch (String(url).split('/').pop()) {
      case 'system_languages':
        mock.intercepted = true
        return reply(['zh-CN', 'mock-updater'])
      case 'startup': {
        const res = await original(url, ...args)
        if (!mock.intercepted || res.headers.get('Tauri-Response') !== 'ok') return res
        const startup = await res.json()
        mock.privateProfile = startup.skipAutoUpdate
        mock.nativeStoreManaged = startup.storeManaged
        return reply({ ...startup, skipAutoUpdate: false, storeManaged: sessionStorage.mockStore === '1' })
      }
      case 'check_update':
        mock.checks++
        return reply(mock.result, typeof mock.result === 'string')
      case 'open_releases':
        mock.links++
        return reply(null)
      case 'open_project':
        mock.projects++
        return reply(null)
      case 'install_update':
        mock.installs++
        return new Promise((resolve) => {
          mock.finishInstall = (error) => resolve(reply(error || null, !!error))
        })
      case 'save_metadata':
        return new Promise((resolve) => {
          mock.failWrite = () => resolve(reply('fixture write failed', true))
        })
      default:
        return original(url, ...args)
    }
  }
}

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const dir = await mkdtemp(path.join(tmpdir(), 'fhv-files-'))
const original = bitmap()
const file = path.join(dir, 'update.bmp')
let view
try {
  await writeFile(file, original, { flag: 'wx' })
  view = await launch(path.join(out, 'FastHeifViewer/FastHeifViewer.exe'), [file])
  const { command, evaluate: e, until } = view
  const el = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const wait = (expr) =>
    until(() => e(expr)).catch((cause) => {
      throw Error('Timeout waiting for ' + expr, { cause })
    })
  const click = async (selector) => {
    await wait('!!' + el(selector))
    // Fail closed if this WebView stopped using intercepted fetch-based IPC.
    const tags = await e('window.__TAURI_INTERNALS__.invoke("system_languages")')
    assert.equal(tags[1], 'mock-updater')
    await e(el(selector) + '.click()')
  }
  const settings = async () => {
    await click('[data-action=settings]')
    await click('[data-action=updates]')
    await wait('!!' + el('.updates'))
  }
  const close = () => click('.dialog-title button')
  const reload = async () => {
    await command('Page.reload')
    await delay(300)
    await wait(
      'window.mockUpdates?.privateProfile && document.querySelector("main")?.dataset.unread==="0" && !!document.querySelector(".tile canvas")',
    )
  }
  const check = '[data-action=check-update]'
  const install = '[data-action=install-update]'
  const automatic = '[data-setting=auto-update]'
  // WebView2 can first report a complete about:blank document. Reload only
  // after the viewer itself has opened the generated BMP.
  await wait('!!document.querySelector(".tile canvas")')
  await command('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockUpdates.toString() + ')()' })
  await reload()
  assert.equal(await e('mockUpdates.nativeStoreManaged'), false)
  await wait('mockUpdates.checks===1')
  await click('.brand.menu-trigger')
  const about = '.popup button[data-action=about]:last-child'
  await wait('!!' + el(about))
  assert.equal(await e(el(about) + '.title'), '关于')
  await view.screenshot(path.join(out, 'ui-tests/about-menu.png'))
  await click(about)
  await wait('!!' + el('.updates'))
  assert.equal(await e(el('.settings-tabs .selected:last-child') + '.textContent'), '关于')
  assert.equal(
    await e(el('[data-action=open-project]') + '.textContent'),
    'https://github.com/JasonMa0012/Fast-HEIF-Viewer',
  )
  await view.screenshot(path.join(out, 'ui-tests/about.png'))
  await click('[data-action=open-project]')
  await wait('mockUpdates.projects===1')
  await click('.project-license summary')
  const license = await readFile(new URL('../../../LICENSE', import.meta.url), 'utf8')
  assert.equal(await e(el('.project-license[open] pre') + '.textContent'), license.replaceAll('\r\n', '\n'))
  await click('[data-action=performance]')
  await wait('!!' + el('.performance'))
  await close()
  console.log('PASS main menu opens final About tab, project link, full license and performance tab')
  await settings()
  assert.equal(await e(el(automatic) + '.checked'), true)
  assert.match(await e(el('.update-current') + '.innerText'), /\d+\.\d+\.\d+/)
  assert.equal(await e('!!document.querySelector(".update-notice,.toast,.update-error")'), false)
  await click(check)
  await wait('!!' + el('.update-error'))
  assert.match(await e(el('.update-error') + '.innerText'), /无法连接更新服务/)
  await click('[data-action=open-releases]')
  assert.equal(await e('mockUpdates.links'), 1)
  await e('mockUpdates.result=null')
  await click(check)
  await wait('!!' + el('.updates .good'))
  assert.equal(await e('mockUpdates.checks'), 3)
  assert.equal(await e('!!' + el(install)), false)
  console.log('PASS silent automatic failure, explicit manual error, releases link and up-to-date result')

  await click(automatic)
  await wait('localStorage.getItem("fhv.auto-update")==="false"')
  await close()
  await e('localStorage.removeItem("fhv.last-update-check")')
  await reload()
  await settings()
  assert.equal(await e(el(automatic) + '.checked'), false)
  await delay(5200)
  assert.equal(await e('mockUpdates.checks'), 0)
  const release = { version: '99.8.7', source: 'fixture', notes: '修复预览\n<b>New</b> & improved' }
  await e('mockUpdates.result=' + JSON.stringify(release))
  await click(check)
  await wait('!!' + el(install))
  assert.equal(await e(el('.update-notes') + '.textContent'), release.notes)
  assert.equal(await e(el('.update-notes') + '.childElementCount'), 0)
  assert.match(await e(el('.update-available') + '.innerText'), /99\.8\.7/)
  await view.screenshot(path.join(out, 'ui-tests/update-available.png'))
  await close()
  await click('[data-action=show-update]')
  await wait('!!' + el(install))
  await close()
  await click('[data-action=dismiss-update]')
  await wait('!document.querySelector(".update-notice")')
  console.log('PASS persistent opt-out, manual check while disabled, plain-text notes and dismissible notice')

  await click('.rate-body [data-rate="4"]')
  await wait('!!mockUpdates.failWrite && document.querySelector("main").dataset.pending!=="0"')
  await settings()
  await wait(el(install) + '?.disabled')
  await click(install)
  await e('mockUpdates.failWrite()')
  await wait(
    'document.querySelector("main").dataset.pending==="0" && !!document.querySelector("[data-action=failures]")',
  )
  assert.equal(await e(el(install) + '.disabled'), true)
  await click(install)
  assert.equal(await e('mockUpdates.installs'), 0)
  await close()
  await click('[data-action=failures]')
  await click('.dialog .settings-row .button:not(.primary)')
  await wait('!document.querySelector("[data-action=failures]")')
  await settings()
  await wait(el(install) + '?.disabled===false')
  assert.deepEqual(await readFile(file), original)
  console.log('PASS pending and unconfirmed metadata both block updates, fixture bytes unchanged')

  await click(install)
  await wait('!!' + el('.update-progress'))
  assert.equal(await e(el('.dialog-title button') + '.disabled'), true)
  await e('document.querySelector("dialog").dispatchEvent(new Event("cancel",{cancelable:true}))')
  assert.equal(await e('!!' + el('dialog[open] .update-progress')), true)
  await e('mockUpdates.finishInstall("invalid")')
  await wait('!!' + el('.update-error'))
  assert.match(await e(el('.update-error') + '.innerText'), /签名无效/)
  assert.equal(await e(el('.dialog-title button') + '.disabled'), false)
  await click(install)
  await wait('mockUpdates.installs===2')
  await e('mockUpdates.finishInstall()')
  await wait('document.querySelector(".update-progress")?.innerText.includes("正在重启")')
  assert.equal(await e(el('.dialog-title button') + '.disabled'), true)
  console.log('PASS install lock, signature rejection, retry and simulated restart handoff')

  await e(`sessionStorage.mockStore='1'
    localStorage.removeItem('fhv.last-update-check')
    localStorage.removeItem('fhv.auto-update')`)
  await reload()
  await settings()
  await wait('document.querySelector(".updates")?.innerText.includes("Microsoft Store")')
  assert.ok(
    await e('!!document.querySelector(".project-license") && !!document.querySelector(".project-row")'),
  )
  assert.match(await e(el('.update-current') + '.innerText'), /\d+\.\d+\.\d+/)
  assert.equal(await e('!!document.querySelector("' + [check, install, automatic].join(',') + '")'), false)
  await delay(5200)
  assert.equal(await e('mockUpdates.checks + mockUpdates.installs + mockUpdates.links'), 0)
  console.log('PASS simulated Store mode has no direct update controls or automatic checks')
} catch (error) {
  await view?.screenshot(path.join(out, 'ui-tests/update-error.png')).catch(() => {})
  throw error
} finally {
  try {
    await view?.close()
  } finally {
    await recycleFixture(dir)
  }
}
