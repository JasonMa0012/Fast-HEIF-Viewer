import { mkdir, copyFile, readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const release = path.join(desktop, 'src-tauri/target/release')
const out = path.resolve(desktop, '../../out/FastHeifViewer')
const nsis = path.join(desktop, 'src-tauri/tauri.nsis.conf.json')
const { bundle } = JSON.parse(await readFile(nsis, 'utf8'))
const files = ['FastHeifViewer.exe', ...Object.values(bundle.resources)]
execFileSync(process.execPath, [path.join(desktop, 'scripts/notices.mjs'), '--check'], { stdio: 'inherit' })
await mkdir(path.join(out, 'plugins'), { recursive: true })
for (const item of ['FastHeifViewer.exe', 'plugins/Canon.dll']) {
  const src = path.join(release, item)
  await copyFile(src, path.join(out, item))
  console.log(item, (await stat(src)).size, 'bytes')
}
await copyFile(path.resolve(desktop, '../../docs/使用说明.md'), path.join(out, '使用说明.md'))
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
  await copyFile(path.resolve(desktop, '../..', name), path.join(out, name))
}
// Archive explicit release files only. Other plugins and photos stay local.
execFileSync(
  'pwsh',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `
  $ErrorActionPreference='Stop'
  $stream=[IO.File]::Create((Join-Path (Get-Location) 'FastHeifViewer.zip'))
  try {
    $archive=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Create)
    try {
      foreach ($name in $env:FHV_PACKAGE_FILES.Split('|')){
        $entry='FastHeifViewer/'+$name
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,(Join-Path (Get-Location) $entry),$entry)
      }
    } finally { $archive.Dispose() }
  } finally { $stream.Dispose() }
`,
  ],
  { cwd: path.dirname(out), windowsHide: true, env: { ...process.env, FHV_PACKAGE_FILES: files.join('|') } },
)
console.log('FastHeifViewer.zip')

if (!process.argv.includes('--portable-only')) {
  // Keep the installed binary byte-identical to the portable copy.
  const { version } = JSON.parse(await readFile(path.join(desktop, 'package.json'), 'utf8'))
  execFileSync(
    process.execPath,
    [
      path.join(desktop, 'node_modules/@tauri-apps/cli/tauri.js'),
      'bundle',
      '--bundles',
      'nsis',
      '--no-binary-patching',
      '--config',
      nsis,
    ],
    { cwd: desktop, stdio: 'inherit' },
  )
  const installer = `FastHeifViewer_${version}_x64-setup.exe`
  await copyFile(path.join(release, 'bundle/nsis', installer), path.join(out, '..', installer))
  console.log(installer)
}
