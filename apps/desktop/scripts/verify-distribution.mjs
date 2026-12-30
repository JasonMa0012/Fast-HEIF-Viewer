import assert from 'node:assert/strict'
import { launch } from './cdp.mjs'

const [, , exe, channel] = process.argv
assert.ok(['nsis', 'msix'].includes(channel))
const managed = channel === 'msix'
const view = await launch(exe)
try {
  const { evaluate, until } = view
  await until(() => evaluate('!!document.querySelector("[data-action=settings]")'))
  const boot = await evaluate('window.__TAURI_INTERNALS__.invoke("startup")')
  assert.equal(boot.storeManaged, managed)
  assert.ok(boot.canon && boot.plugins[boot.canon - 1])
  await evaluate('document.querySelector("[data-action=settings]").click()')
  await until(() => evaluate('!!document.querySelector("[data-action=updates]")'))
  await evaluate('document.querySelector("[data-action=updates]").click()')
  await until(() =>
    evaluate('/\\d+\\.\\d+\\.\\d+/.test(document.querySelector(".update-current")?.innerText)'),
  )
  assert.equal(await evaluate('!!document.querySelector("[data-action=check-update]")'), !managed)
  assert.equal(await evaluate('!!document.querySelector("[data-setting=auto-update]")'), !managed)
  if (managed) {
    assert.match(await evaluate('document.querySelector(".updates").innerText'), /Microsoft Store/)
    for (const action of ['check_update', 'install_update', 'open_releases']) {
      assert.equal(await evaluate(`window.__TAURI_INTERNALS__.invoke("${action}").catch(String)`), 'managed')
    }
  }
  console.log('PASS', channel, 'startup, Canon plugin and native update policy')
} finally {
  await view.close()
}
