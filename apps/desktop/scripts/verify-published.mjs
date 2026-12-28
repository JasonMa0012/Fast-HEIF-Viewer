// Opt in after publishing. Never replace the build in out/FastHeifViewer.
// Start a disposable 0.0.0 client and exercise real Windows downloads and relaunch.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch, recycleFixture } from './cdp.mjs'
import { bitmap } from '../../../tests/fixtures.mjs'

const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url))).version
const root = await mkdtemp(path.join(tmpdir(), 'fhv-ui-'))
const exe = path.join(root, 'FastHeifViewer.exe')
const photo = path.join(root, 'untouched.bmp')
const original = bitmap()
let client
try {
  await writeFile(photo, original)
  await copyFile(path.join(out, 'upgrade-fixture/FastHeifViewer.exe'), exe)
  await mkdir(path.join(root, 'plugins'))
  await copyFile(path.join(out, 'upgrade-fixture/Canon.dll'), path.join(root, 'plugins/Canon.dll'))
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.txt', '使用说明.md']) {
    await copyFile(path.resolve(out, '..', name.endsWith('.md') ? 'docs' : '.', name), path.join(root, name))
  }
  client = await launch(exe, [photo])
  const { evaluate: e, until } = client
  const click = async (action) => {
    const el = 'document.querySelector("[data-action=' + action + ']")'
    await until(() => e('!!' + el))
    await e(el + '.click()')
  }
  await until(() => e('!!document.querySelector(".tile canvas")'))
  await click('settings')
  await click('updates')
  await until(() => e('document.querySelector(".update-current")?.innerText.includes("0.0.0")'))
  assert.equal(await e('window.__TAURI_INTERNALS__.invoke("install_update").catch(String)'), 'invalid')
  await click('check-update')
  const result = await until(
    () => e('document.querySelector(".update-available, .update-error, .updates .good")?.innerText'),
    90_000,
  )
  console.log(result)
  assert.ok(result.includes(version))
  await click('install-update')
  let timer
  try {
    await Promise.race([
      client.stopped,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Timed out waiting for installer')), 270_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  // Only close the relaunched copy in this unique folder, never another viewer.
  const probe = [
    "$ErrorActionPreference = 'Stop'",
    '$end = (Get-Date).AddSeconds(50)',
    'do {',
    '  Start-Sleep -Milliseconds 400',
    '  $p = Get-Process -Name FastHeifViewer -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:FHV_TEST_EXE -and $_.Id -ne $env:FHV_OLD_PID } | Select-Object -First 1',
    '  if ($p -and $p.MainWindowHandle -and $p.Responding) {',
    '    Start-Sleep -Seconds 3',
    '    $version = $p.MainModule.FileVersionInfo.ProductVersion',
    '    if (!$p.CloseMainWindow() -or !$p.WaitForExit(10000)) { throw "Test copy did not close" }',
    '    Write-Output $version',
    '    exit 0',
    '  }',
    '} while ((Get-Date) -lt $end)',
    'throw "No healthy replacement process"',
  ].join('\n')
  const restarted = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', probe], {
    windowsHide: true,
    encoding: 'utf8',
    env: { ...process.env, FHV_TEST_EXE: exe, FHV_OLD_PID: String(client.pid) },
  }).trim()
  assert.equal(restarted, version)
  assert.ok(!(await readdir(root)).some((file) => file.startsWith('.fhv-update-')))
  assert.deepEqual(await readFile(photo), original)
  for (const name of [
    'FastHeifViewer.exe',
    'plugins/Canon.dll',
    'LICENSE',
    'THIRD_PARTY_NOTICES.txt',
    '使用说明.md',
  ]) {
    const actual = await readFile(path.join(root, name))
    const expected = await readFile(path.join(out, 'FastHeifViewer', name))
    assert.ok(actual.equals(expected), 'Published bytes differ for ' + name)
  }
  console.log('PASS real upgrade 0.0.0 ->', version, 'including restart, shipped files and untouched photo')
} finally {
  await client?.close()
  await recycleFixture(root)
}
