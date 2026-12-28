// Avoid embedding local checkout paths and usernames in panic locations in the release executable.
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = fileURLToPath(new URL('../', import.meta.url))
// Only direct invocations of this script may request a disposable older client.
const fixture = process.argv[2] === '--upgrade-fixture' ? ['--config', '{"version":"0.0.0"}'] : []
const previous = process.env.CARGO_ENCODED_RUSTFLAGS ?? process.env.RUSTFLAGS?.split(/\s+/).join('\x1f')
const flags = [
  previous,
  '--remap-path-prefix=' + resolve(homedir()) + '=/user',
  '--remap-path-prefix=' + resolve(process.env.CARGO_HOME || resolve(homedir(), '.cargo')) + '=/cargo',
  '--remap-path-prefix=' + resolve(desktop, '../..') + '=/FastHeifViewer',
].filter(Boolean)
execFileSync(
  process.execPath,
  [
    resolve(desktop, 'node_modules/@tauri-apps/cli/tauri.js'),
    'build',
    '--no-bundle',
    ...fixture,
    '--',
    '--locked',
  ],
  { cwd: desktop, stdio: 'inherit', env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') } },
)
