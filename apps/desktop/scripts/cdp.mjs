import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Elevated WebView2 hosts ignore WEBVIEW2_* environment overrides. Only the
// disposable GitHub-hosted VM needs this per-executable test policy.
// https://learn.microsoft.com/microsoft-edge/webview2/concepts/security
function hostedWebView(root, args, remove = false) {
  execFileSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      String.raw`
    $ErrorActionPreference='Stop'
    $options = @{ UserDataFolder=$env:FHV_WEB_PROFILE; AdditionalBrowserArguments=$env:FHV_WEB_ARGS }
    foreach ($entry in $options.GetEnumerator()) {
      $key = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SOFTWARE\Policies\Microsoft\Edge\WebView2\' + $entry.Key)
      try {
        $name = 'FastHeifViewer.exe'
        $value = $key.GetValue($name)
        if ($env:FHV_WEB_REMOVE -eq 'true') {
          if ($value -ceq $entry.Value) { $key.DeleteValue($name) }
        } else {
          if ($null -ne $value) { throw 'Existing WebView2 test override' }
          $key.SetValue($name, $entry.Value, 'String')
        }
      } finally { $key.Dispose() }
    }
  `,
    ],
    {
      windowsHide: true,
      env: {
        ...process.env,
        FHV_WEB_PROFILE: path.join(root, 'webview'),
        FHV_WEB_ARGS: args.join(' '),
        FHV_WEB_REMOVE: String(remove),
      },
    },
  )
}

async function unusedPort() {
  // Let the OS pick a free loopback port. Never attach to a shared debugging session.
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

function timed(promise, timeoutMs, label) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

// Native window checks must enumerate the same desktop as the tested copy.
export function windowProbe(view, script, env = {}) {
  const code = `
    $ErrorActionPreference='Stop'
    Add-Type -Path $env:FHV_WINDOW_SOURCE
    $desktop = [TestWindow]::new($env:FHV_TEST_DESKTOP)
    try {
      ${script}
    } finally { $desktop.Dispose() }
  `
  return execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', code], {
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...env,
      FHV_WINDOW_SOURCE: fileURLToPath(new URL('./TestWindow.cs', import.meta.url)),
      FHV_TEST_DESKTOP: view.desktop ?? '',
      FHV_TEST_PID: String(view.pid),
    },
  }).trim()
}

export async function launch(exe, args = [], extraEnv = {}, extraBrowserArgs = []) {
  if (!path.isAbsolute(exe)) throw new Error('The test executable must have an absolute path')
  const port = await unusedPort()
  const endpoint = `http://127.0.0.1:${port}/json/list`
  const temp = path.resolve(tmpdir())
  const root = await mkdtemp(path.join(temp, 'fhv-ui-'))
  const hosted = process.env.GITHUB_ACTIONS === 'true'
  const elevatedVM = hosted && process.env.FHV_HOSTED_WEBVIEW2 === 'github-hosted'
  const isolated = process.platform === 'win32' && !elevatedVM && process.env.FHV_TEST_VISIBLE !== '1'
  const browserLog = path.join(root, 'webview.log')
  const browserArgs = [
    '--remote-debugging-port=' + port,
    '--remote-debugging-address=127.0.0.1',
    ...extraBrowserArgs,
    ...(hosted ? ['--disable-gpu'] : []),
    ...(isolated || hosted
      ? ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
      : []),
    // Keep local desktop switches out of the hosted WebView2 registry policy.
    ...(isolated ? ['--disable-background-timer-throttling'] : []),
    ...(hosted ? ['--enable-logging', '--log-file="' + browserLog + '"'] : []),
  ]
  let lastProbe = 'waiting for WebView2'
  const pending = new Map()
  let app,
    socket,
    stopped,
    ended,
    closing,
    nextId = 0,
    output = ''

  function fail(error) {
    ended ??= error
    for (const { reject } of pending.values()) reject(ended)
    pending.clear()
  }

  async function until(check, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (ended) throw ended
      const value = await timed(Promise.resolve().then(check), deadline - Date.now(), 'WebView2 check')
      if (value) return value
      await delay(65)
    }
    throw new Error(
      `WebView2 condition timed out after ${timeoutMs}ms: ${String(check).slice(0, 250)}\n${output}`,
    )
  }

  function command(method, params = {}) {
    if (ended) return Promise.reject(ended)
    const id = ++nextId
    const request = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
    return timed(request, 30_000, method).finally(() => pending.delete(id))
  }

  async function evaluate(expression) {
    const { result, exceptionDetails } = await command('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }

  async function screenshot(absolutePath) {
    if (!path.isAbsolute(absolutePath)) throw new Error('Expected an absolute screenshot path')
    await mkdir(path.dirname(absolutePath), { recursive: true })
    const { data } = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    await writeFile(absolutePath, Buffer.from(data, 'base64'))
  }

  async function cleanup() {
    fail(new Error('Test session closed'))
    socket?.close()
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
      if (isolated) app.stdin.end()
      else app.kill() // only the specific child handle created below
      await timed(stopped, 5_000, 'Viewer shutdown')
    }
    if (elevatedVM) hostedWebView(root, browserArgs, true)
    // The test may supply an existing FHV_DATA_DIR for a restart test. Only our
    // generated temporary profile is owned here, never a supplied data folder.
    if (path.dirname(root) === temp && /^fhv-ui-[a-z0-9]+$/i.test(path.basename(root))) {
      await recycleFixture(root)
    }
  }
  function close() {
    return (closing ??= cleanup())
  }

  try {
    if (elevatedVM) hostedWebView(root, browserArgs)
    const launcher = path.join(root, 'TestDesktop.exe')
    if (isolated) {
      execFileSync(
        path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
        ['/nologo', '/out:' + launcher, fileURLToPath(new URL('./TestDesktop.cs', import.meta.url))],
        { windowsHide: true },
      )
    }
    const launchedAt = Date.now()
    app = spawn(isolated ? launcher : exe, isolated ? [exe, ...args] : args, {
      cwd: path.dirname(exe),
      env: {
        ...process.env,
        FHV_DATA_DIR: path.join(root, 'app'),
        ...extraEnv,
        WEBVIEW2_USER_DATA_FOLDER: elevatedVM ? undefined : path.join(root, 'webview'),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: elevatedVM ? undefined : browserArgs.join(' '),
      },
      windowsHide: true,
      // Keep the launcher out of Node's kill-on-exit job so it can handle EOF
      // and stop the viewer even if the runner exits without calling close().
      detached: isolated,
      stdio: [isolated ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    for (const stream of [app.stdout, app.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk) => {
        output = (output + chunk).slice(-8000)
      })
    }
    stopped = new Promise((resolve) => {
      app.once('error', (error) => {
        fail(error)
        resolve()
      })
      app.once('exit', (code, signal) => {
        fail(new Error(`Viewer exited (${code ?? signal}).\n${output}`))
        resolve()
      })
    })

    const target = await until(async () => {
      let entries
      try {
        const response = await fetch(endpoint, { signal: AbortSignal.timeout(1000), redirect: 'error' })
        lastProbe = 'HTTP ' + response.status
        if (!response.ok) return false
        entries = await response.json()
        lastProbe = JSON.stringify(entries.map(({ type, url }) => [type, url]))
      } catch (e) {
        lastProbe = String(e.cause || e)
        return false
      } // WebView2 is starting.
      return entries.find((entry) => {
        if (entry.type !== 'page' || !entry.webSocketDebuggerUrl) return false
        const address = new URL(entry.webSocketDebuggerUrl)
        if (address.protocol !== 'ws:' || address.hostname !== '127.0.0.1' || Number(address.port) !== port)
          return false
        return /^(?:https?:\/\/tauri\.localhost|http:\/\/127\.0\.0\.1:1432)\//.test(entry.url)
      })
    }, 45_000)
    socket = new WebSocket(target.webSocketDebuggerUrl)
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data)
      const request = pending.get(message.id)
      if (!request) return
      if (message.error) request.reject(new Error(message.error.message))
      else request.resolve(message.result)
    })
    socket.addEventListener('close', () => fail(new Error(`WebView2 disconnected.\n${output}`)))
    await timed(
      new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true })
        socket.addEventListener('error', () => {
          fail(new Error(`Failed to connect to the test WebView2.\n${output}`))
          reject(ended)
        })
      }),
      5_000,
      'WebView2 connection',
    )
    await command('Page.enable')
    await command('Runtime.enable')
    await until(() => evaluate('document.readyState === "complete"'))
    const identity = isolated ? /^(\d+) (FHV-Test-[a-f0-9]{32}) (\d+)/m.exec(output) : null
    if (isolated && !identity) throw Error('Missing test desktop identity')
    return {
      evaluate,
      command,
      until,
      screenshot,
      close,
      stopped,
      pid: identity ? +identity[1] : app.pid,
      desktop: identity?.[2],
      launchedAt: identity ? +identity[3] : launchedAt,
    }
  } catch (error) {
    if (hosted) {
      console.error('WebView2 launch diagnostics:', lastProbe)
      const log = await readFile(browserLog, 'utf8').catch(() => '')
      if (log) console.error(log.slice(-2400))
      try {
        execFileSync(
          'pwsh',
          [
            '-NoProfile',
            '-Command',
            'Get-Process -Name FastHeifViewer,msedgewebview2 -ErrorAction SilentlyContinue | Select-Object Id,Name,MainWindowTitle,Responding,SessionId | Format-Table',
          ],
          { windowsHide: true, stdio: 'inherit' },
        )
      } catch {
        /* Only diagnostics. */
      }
    }
    await close()
    throw error
  }
}

// Older functional tests use Chinese titles as locators. Restrict the override
// to their disposable WebView profiles and leave language tests on the OS default.
export async function useChineseControls(view) {
  const { until, evaluate, command } = view
  const tag = await until(() => evaluate('document.documentElement?.lang'))
  if (tag === 'zh-CN') return
  await evaluate('localStorage.setItem("fhv.language", JSON.stringify("zh-CN"))')
  await command('Page.reload')
  await until(() => evaluate('document.documentElement?.lang==="zh-CN" && !!document.querySelector("main")'))
}

export async function recycleFixture(dir) {
  if (
    path.dirname(dir) !== path.resolve(tmpdir()) ||
    !/^fhv-(?:ui|accept|native|files|bench)-[a-z0-9]+$/i.test(path.basename(dir))
  )
    throw Error('Unexpected fixture path: ' + dir)
  if (process.env.GITHUB_ACTIONS === 'true') return // Hosted runner discards the temporary volume.
  // WebView2 child processes can keep their profile locked briefly after shutdown.
  await delay(550)
  try {
    execFileSync(
      'pwsh',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
      $ErrorActionPreference='Stop'
      if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($env:FHV_FIXTURE)).DriveType -ne 'Fixed') {throw 'Non-local fixture'}
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:FHV_FIXTURE,'OnlyErrorDialogs','SendToRecycleBin','ThrowException')
    `,
      ],
      { windowsHide: true, env: { ...process.env, FHV_FIXTURE: dir } },
    )
  } catch {
    console.warn('Could not recycle test directory, retained: ' + dir)
  }
}
