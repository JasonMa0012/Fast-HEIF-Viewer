# Portable updates · 便携版更新

## Using updates

Go to **Settings → Updates**. Startup checks run after a delay of five seconds, at most once every 24 hours. A manual check is always available. Download and restart requires confirmation. Finish pending metadata writes and file operations, and close other instances before updating. A writable local folder is required.

The updater uses the Windows regional format to select a route. For CN the order is `gh-proxy.com`, `ghproxy.vip`, `ghfast.top`, then GitHub. For other regions GitHub comes first. These independent third-party accelerators see the requested public release URL and the client's network address. No external IP lookup is required. Disable startup checks to avoid automatic requests. Corporate policies may restrict Windows PowerShell or network access.

The signed manifest is [latest.json](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases/latest/download/latest.json). Only the public verification key is embedded. The app checks the RSA-3072/SHA-256 signature over the decoded payload, the product, three-part version, size and SHA-256 of the ZIP. Download addresses use the fixed repository and tag. A failed route or invalid response triggers fallback. A mirror may temporarily serve a cached version. When in doubt consult the [official releases](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases).

Only the executable, bundled Canon plugin, Chinese quick reference, LICENSE and third-party notices are replaced. The updater checks the fingerprints of existing companion files and stops if they have been changed. It stages the new files on the same volume before exiting. It attempts to restore previously replaced files on a replacement error. If an update fails after exit, keep any remaining `.fhv-update-*` folder and extract the official ZIP to a new directory. A signed update manifest does not sign the Windows executable with Authenticode.

## 更新与恢复

「设置 → 更新」可手动检查，也可关闭自动检查。启动五秒后开始自动检查，24 小时内最多一次。完成文件操作和待确认写入，退出其他实例，再点击「下载并重启」。请放在本地有写入权限的目录下。

按 Windows 区域格式选择路线。中国大陆先尝试上方三条第三方加速线路，再直连 GitHub。其他地区先直连。加速服务能看到请求的公开文件网址和网络地址。程序不查询外部 IP 定位服务。线路超时、签名校验或摘要校验失败会换线。镜像可能有缓存，必要时请直接查看 GitHub 版本页。

更新只替换随包分发的五个文件。四个配套文件中如有被改动的文件，将停止更新并提示安装目录不可写。先验签并在同一卷暂存，再退出和替换。替换出错时会尝试回滚。如果退出后未能启动新版，保留残留的 `.fhv-update-*` 目录，从官方版本页重新下载并解压到新目录。更新清单签名不同于 Windows 可执行文件的 Authenticode 签名。

## Maintainers

1. Keep the versions in `package.json`, `package-lock.json`, `Cargo.toml`, `Cargo.lock` and `tauri.conf.json` in sync. Run the checks in [testing.md](testing.md) and review the generated third-party notices.
2. Use `node scripts/build.mjs --upgrade-fixture` in `apps/desktop` to build a disposable client with version 0.0.0. Copy its EXE and `plugins/Canon.dll` from `src-tauri/target/release` into `out/upgrade-fixture/` at the repository root, both directly in that folder. Then run `npm run tauri:build` again for the actual release.
3. From the root run `pwsh -NoProfile -File tools/sign-release.ps1 -Notes 'Release notes'`. This requires the original per-user Windows CNG key named `FastHeifViewer.Release.v1`. Keep a password-protected backup offline. Builds, tests and update verification require no private key. Never commit the key or upload it to a public workflow. Forks need their own repository URLs, signing identity and a new public key. The initialization switch refuses to overwrite an existing identity.
4. Draft a GitHub Release for the exact tested commit, tagged `vX.Y.Z`. Upload `out/FastHeifViewer.zip`, `out/latest.json` and `out/SHA256SUMS.txt` before publishing as latest. Never upload the entire output directory.
5. To test the live update, run `node scripts/verify-published.mjs` in `apps/desktop`. The test copies the older client to a temporary directory, downloads the public release through its normal UI, checks the relaunched process, compares all five files and checks that a generated picture is unchanged. The Windows release workflow also verifies the signed ZIP independently and runs desktop tests against the downloaded application on a fresh VM.
