// Generate distribution notices from installed, locked dependencies without
// uploading source, querying a license service or requiring a global CLI.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = fileURLToPath(new URL('../', import.meta.url))
const root = path.resolve(desktop, '../..')
const output = path.join(root, 'THIRD_PARTY_NOTICES.txt')
const read = (file) =>
  readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .replaceAll('\r\n', '\n')
const supplemental = (name) => read(path.join(root, 'THIRD_PARTY', name))
const target = 'x86_64-pc-windows-msvc'
const cargo = (...args) =>
  execFileSync(
    'cargo',
    [...args, '--color', 'never', '--locked', '--offline', '--features', 'tauri/custom-protocol'],
    {
      cwd: path.join(desktop, 'src-tauri'),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    },
  )

// cargo metadata alone includes build dependencies, dev tools and macros.
const graph = cargo('tree', '--target', target, '--edges', 'normal,no-proc-macro', '--prefix', 'none')
const runtime = new Set(
  graph
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => s.split(' ').slice(0, 2).join(' ')),
)
const { packages, resolve } = JSON.parse(
  cargo('metadata', '--filter-platform', target, '--format-version', '1'),
)
const crates = packages.filter((p) => runtime.has(p.name + ' v' + p.version) && p.id !== resolve.root)
if (crates.length !== runtime.size - 1)
  throw Error('Ambiguous Cargo package list. Review the dependency graph.')
const crate = (name) => crates.find((p) => p.name === name)
const dir = (pkg) => path.dirname(pkg.manifest_path)
const groups = new Map()
function register(name, version, license, texts) {
  if (!license || !texts.length || texts.some((t) => !t.trim())) throw Error('Missing license for ' + name)
  const text = texts.map((t) => t.trimEnd().replace(/[ \t]+$/gm, '')).join('\n\n')
  if (!groups.has(text)) groups.set(text, [])
  groups.get(text).push(name + ' ' + version + '  [' + license + ']')
}

function notices(folder, license) {
  const files = readdirSync(folder)
    .filter((file) => /^(licen[sc]e|copyright|notice|copying)/i.test(file))
    .sort()
  // For packages offering a choice of MIT or Apache, use their MIT copy.
  const hasMIT = !license?.includes('AND') && files.some((f) => /licen[sc]e[_.-]mit\b/i.test(f))
  return files.filter((f) => !hasMIT || !/apache/i.test(f)).map((file) => read(path.join(folder, file)))
}

for (const pkg of crates) {
  const { name, version, license } = pkg
  const texts = notices(dir(pkg), license)
  // These published crates omit the workspace root license.
  if (name === 'alloc-stdlib' && !texts.length && pkg.repository === crate('alloc-no-stdlib').repository) {
    texts.push(read(path.join(dir(crate('alloc-no-stdlib')), 'LICENSE')))
  }
  if (name === 'webview2-com' || name === 'webview2-com-sys') {
    texts.push(supplemental('webview2-rs-' + version + '.txt'))
  }
  if (license?.includes('MPL-2.0')) {
    texts.push(
      'Unmodified source under the Mozilla Public License 2.0 is available at\n' +
        'https://static.crates.io/crates/' +
        name +
        '/' +
        name +
        '-' +
        version +
        '.crate',
    )
  }
  register(name, version, license, texts)
}

const lock = JSON.parse(read(path.join(desktop, 'package-lock.json')))
for (const [location, item] of Object.entries(lock.packages)) {
  if (!location || item.dev) continue
  const folder = path.join(desktop, location)
  const { name, version, license } = JSON.parse(read(path.join(folder, 'package.json')))
  if (version !== item.version) throw Error('Run npm ci to restore ' + name)
  if (name.startsWith('@types/') || name === 'csstype') continue
  const texts = notices(folder, license)
  if (name === 'exiftool-vendored.exe') {
    const runtime = path.join(folder, 'bin', 'exiftool_files')
    texts.push(
      read(path.join(runtime, 'readme_windows.txt')),
      read(path.join(runtime, 'LICENSE')),
      'ExifTool by Phil Harvey (same terms as Perl). Source and bundled Perl notices including Licenses_Strawberry_Perl.zip are in the unmodified distribution at https://registry.npmjs.org/exiftool-vendored.exe/-/exiftool-vendored.exe-' +
        version +
        '.tgz',
    )
  }
  // Tauri's npm dialog archive carries an SPDX record. Its same-version
  // Rust package provides the MIT text for the same plugins workspace.
  if (name === '@tauri-apps/plugin-dialog') {
    const plugin = crate('tauri-plugin-dialog')
    if (version !== plugin.version) throw Error('Review mismatched Tauri dialog releases')
    texts.push(read(path.join(dir(plugin), 'LICENSE_MIT')))
  }
  register(name, version, license, texts)
}

// webview2-com-sys links the Microsoft SDK's loader into an MSVC executable.
// Match its exact bytes against the x64 static library in the NuGet package.
const loader = path.join(dir(crate('webview2-com-sys')), 'x64', 'WebView2LoaderStatic.lib')
const sha = createHash('sha256').update(readFileSync(loader)).digest('hex')
if (sha !== '89c6b872783b8f6c3cedbff618adb42082d455c615453ae10cfc753f1e8f25d8') {
  throw Error('WebView2 loader changed. Verify the SDK version and refresh its LICENSE and NOTICE.')
}

const header = [
  'FastHeifViewer | Third-party notices for Windows x64',
  '',
  'The Windows build uses the components listed below. License identifiers',
  'are those declared by their publishers. Identical notices are grouped.',
  'The application license does not supersede these third-party terms.',
  'Lucide includes icons derived from Feather. Both notices are included.',
  '',
  'System codecs, the WebView2 Runtime and external photo editors are supplied separately.',
  '',
  'Windows setup only | NSIS 3.11 (zlib compression)',
  'https://nsis.sourceforge.io/License',
  supplemental('NSIS-3.11-zlib.txt').trimEnd(),
  '',
  'HIF Assist for Canon v0.1.3 | Canon preview and export transform, HEVC decoder and encoder',
  'https://github.com/JasonMa0012/HIF-Assist-for-Canon/tree/1c382987feda322471528d99527fc64b67d4d369',
  supplemental('HIF-Assist-0.1.3.txt').trimEnd(),
  '',
  supplemental('rust-std.txt').trimEnd(),
  '',
  'Microsoft C++ Standard Library',
  'Copyright (c) Microsoft Corporation.',
  'https://github.com/microsoft/STL/blob/vs-2022-17.14/LICENSE.txt',
  supplemental('msvc-stl-17.14.txt').trimEnd(),
  '',
  'Microsoft.Web.WebView2 SDK 1.0.3800.47 | x64 static loader',
  'https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47',
  supplemental('WebView2-1.0.3800.47.txt').trimEnd(),
].join('\n')
const sections = [...groups].map(([text, packages]) => packages.sort().join('\n') + '\n\n' + text).sort()
const content = [header, ...sections].join('\n\n' + '='.repeat(76) + '\n\n') + '\n'
if (process.argv.includes('--check')) {
  if (read(output) !== content)
    throw Error('Stale third-party notices. Run npm run notices and review the changes.')
} else {
  writeFileSync(output, content)
}
console.log('THIRD_PARTY_NOTICES.txt verified for', [...groups.values()].flat().length, 'packages')
