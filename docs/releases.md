# Windows 安装、更新与发布

| 渠道 | 产物与更新方式 |
| --- | --- |
| 当前用户安装 | `FastHeifViewer_X.Y.Z_x64-setup.exe` 默认安装到 `%LOCALAPPDATA%\FastHeifViewer`。应用内更新使用签名清单验证 ZIP，保留卸载器及快捷方式，成功替换后同步对应的卸载项版本 |
| 便携 | `FastHeifViewer.zip` 解压到单独的可写目录。应用内更新只替换本目录的分发文件 |
| Microsoft Store 预留 | 单独生成 MSIX。有包身份时禁用 GitHub 启动检查、手动检查、下载替换和发布页入口。安装与升级交给 Windows 和商店 |

## Using updates

For setup and portable copies, go to **Settings → About** or select **About** at the bottom of the main menu. Startup checks run after a delay of five seconds, at most once every 24 hours. A manual check is always available. Download and restart requires confirmation. Finish pending metadata writes and file operations, and close other instances before updating. A writable local folder is required.

The updater uses the Windows regional format to select a route. For CN the order is `gh-proxy.com`, `ghproxy.vip`, `ghfast.top`, then GitHub. For other regions GitHub comes first. These independent third-party accelerators see the requested public release URL and the client's network address. No external IP lookup is required. Disable startup checks to avoid automatic requests. Corporate policies may restrict Windows PowerShell or network access.

The signed manifest is [latest.json](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases/latest/download/latest.json). Only the public verification key is embedded. The app checks the RSA-3072/SHA-256 signature over the decoded payload, the product, three-part version, size and SHA-256 of the ZIP. Download addresses use the fixed repository and tag. A failed route or invalid response triggers fallback. A mirror may temporarily serve a cached version. When in doubt consult the [official releases](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases).

Only the executable, bundled Canon plugin, Chinese quick reference, LICENSE and third-party notices are replaced. The updater checks the fingerprints of existing companion files and stops if they have been changed. It stages the new files on the same volume before exiting. It attempts to restore previously replaced files on a replacement error. If an update fails after exit, keep any remaining `.fhv-update-*` folder. Rerun setup for an installed copy or extract the official ZIP to a new directory for portable use. Authenticode signing is a separate step.

## 更新与恢复

从主菜单末尾选择「关于」，或打开「设置 → 关于」，可手动检查更新，也可关闭自动检查。启动五秒后开始自动检查，24 小时内最多一次。完成文件操作和待确认写入，退出其他实例，再点击「下载并重启」。请放在本地有写入权限的目录下。

按 Windows 区域格式选择路线。中国大陆先尝试上方三条第三方加速线路，再直连 GitHub。其他地区先直连。加速服务能看到请求的公开文件网址和网络地址。程序不查询外部 IP 定位服务。线路超时、签名校验或摘要校验失败会换线。镜像可能有缓存，必要时请直接查看 GitHub 版本页。

更新只替换随包分发的五个文件。四个配套文件中如有被改动的文件，将停止更新并提示安装目录不可写。先验签并在同一卷暂存，再退出和替换。替换出错时会尝试回滚。如果退出后未能启动新版，保留残留的 `.fhv-update-*` 目录，从官方版本页重新下载安装器修复，或将便携 ZIP 解压到新目录。Windows 可执行文件的 Authenticode 签名需单独配置。

## 本地构建与商店准备

从 `apps/desktop` 运行。根目录的 `_Release.bat` 等同于常规双包构建，不签名或上传。NSIS 按系统语言选择界面，桌面快捷方式默认不选，完成页默认启动。手工安装或修复前请先关闭其他实例。新安装路径若与分发文件或卸载器重名，请选择其他目录。

```powershell
npm.cmd run tauri:build
npm.cmd run test:installer
npm.cmd run package:msix -- -Preview
```

MSIX 只需要已构建的五个文件。可用 `npm.cmd run tauri:portable` 单独准备。预览包使用独立身份 `FastHeifViewer.LocalPreview`，位于 `out/msix/preview/`，仅供开发验证。在 Windows 已开启开发人员模式的情况下，可运行 `pwsh -NoProfile -File ../../tools/test-msix.ps1`，脚本会临时注册解包后的预览版、用包身份启动并撤销注册。

正式准备商店包时，从 [Partner Center 产品标识](https://learn.microsoft.com/en-us/windows/apps/publish/store-readiness-checklist) 取得包名、发布者、发布者显示名和已保留的应用显示名。以下变量对应这四项，需在调用前赋值。

```powershell
npm.cmd run package:msix -- -IdentityName $name -Publisher $publisher -PublisherDisplayName $publisherName -DisplayName $appName
```

脚本使用 [Windows SDK MakeAppx](https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-manual-conversion) 生成 `out/msix/store/` 下的未签名 x64 包。依据[商店包版本规则](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements)，主版本加一，末段固定为零。应用 0.5.0 映射到包 1.5.0.0，应用 1.0.0 映射到 2.0.0.0。应用内部仍显示三段版本。

当前清单针对 Windows 11 桌面，使用 `packagedClassicApp`、`mediumIL` 和 `runFullTrust`。提交前需核对名称、身份、商店素材和权限说明，在干净系统复验 WebView2、插件、外部程序联动、真实签名包安装与升级，完成商店认证。预览包、测试身份与本地证书均不上传。

## Maintainers

1. Keep the versions in `package.json`, `package-lock.json`, `Cargo.toml`, `Cargo.lock` and `tauri.conf.json` in sync. Run the checks in [testing.md](testing.md) and review the generated third-party notices.
2. Use `node scripts/build.mjs --upgrade-fixture` in `apps/desktop` to build a disposable client with version 0.0.0. Copy its EXE and `plugins/Canon.dll` from `src-tauri/target/release` into `out/upgrade-fixture/` at the repository root, both directly in that folder. Then run `npm run tauri:build` again for the actual release.
3. From the root run `pwsh -NoProfile -File tools/sign-release.ps1 -Notes 'Release notes'`. This requires the original per-user Windows CNG key named `FastHeifViewer.Release.v1`. Keep a password-protected backup offline. Builds, tests and update verification require no private key. Never commit the key or upload it to a public workflow. Forks need their own repository URLs, signing identity and a new public key. The initialization switch refuses to overwrite an existing identity.
4. Draft a GitHub Release for the exact tested commit, tagged `vX.Y.Z`. Upload `out/FastHeifViewer_X.Y.Z_x64-setup.exe`, `out/FastHeifViewer.zip`, `out/latest.json` and `out/SHA256SUMS.txt` before publishing as latest. The signed payload binds both files. The ZIP fields remain compatible with older clients. Any rebuild invalidates the previous release checksums. Never upload the entire output directory.
5. To test the live update, run `node scripts/verify-published.mjs` in `apps/desktop`. The test copies the older client to a temporary directory, downloads the public release through its normal UI, checks the relaunched process, compares all five files and checks that a generated picture is unchanged. Windows release CI verifies the ZIP and setup against the signed manifest before testing both on a fresh VM.
