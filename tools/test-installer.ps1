#Requires -Version 7.0
# 本地使用独立产品名和应用 ID。仅在一次性托管虚拟机上运行原名安装器。
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$desktop = Join-Path $root 'apps/desktop'
$version = (Get-Content -Raw -LiteralPath "$desktop/package.json" | ConvertFrom-Json).version
. ([scriptblock]::Create([IO.File]::ReadAllText("$desktop/src-tauri/src/update.ps1")))
$product = 'FastHeifViewer'
$setup = Get-Item -LiteralPath "$root/out/${product}_${version}_x64-setup.exe"
if ($setup.VersionInfo.ProductVersion -cne $version -or $setup.VersionInfo.ProductName -cne $product) {
    throw '安装器产品或版本不符'
}
$id = [guid]::NewGuid().ToString('N')
$hosted = $env:GITHUB_ACTIONS -eq 'true' -and $env:FHV_HOSTED_WEBVIEW2 -eq 'github-hosted'
if (!$hosted) {
    $product = "FastHeifViewerTest$($id.Substring(0,10))"
    $uninstallKey = Join-Path (Split-Path $uninstallKey) $product
    $config = Get-Content -Raw -LiteralPath "$desktop/src-tauri/tauri.nsis.conf.json" | ConvertFrom-Json -AsHashtable
    $config.productName = $product
    $config.identifier = "com.fastheifviewer.test$id"
    $config.bundle.windows = @{ nsis = @{ startMenuFolder = $product } }
    Push-Location $desktop
    try {
        node node_modules/@tauri-apps/cli/tauri.js bundle --bundles nsis --no-binary-patching --config ($config | ConvertTo-Json -Depth 8 -Compress)
        if ($LASTEXITCODE) { throw '测试安装器生成失败' }
        $setup = Get-Item -LiteralPath "$desktop/src-tauri/target/release/bundle/nsis/${product}_${version}_x64-setup.exe"
    } finally { Pop-Location }
}
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) "$product\$product.lnk"
$shortcut = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) "$product.lnk"
$location = "HKCU:\Software\JasonMa0012\$product"
$publisherKey = Split-Path $location
$hadPublisher = Test-Path -LiteralPath $publisherKey
foreach ($path in $location,$uninstallKey,$menu,$shortcut) {
    if (Test-Path -LiteralPath $path) { throw "已存在，停止测试 $path" }
}
$fixture = Join-Path ([IO.Path]::GetTempPath()) "fhv-installer-$id"
$app = Join-Path $fixture '安装 测试'
$uninstaller = Join-Path $app 'uninstall.exe'
$extra = Join-Path $app 'plugins/extra.txt'
function Invoke-Setup([string]$exe, [string]$options) {
    $process = Start-Process -WindowStyle Hidden -FilePath $exe -ArgumentList $options -Wait -PassThru
    if ($process.ExitCode) { throw "$exe 安装或卸载失败 $($process.ExitCode)" }
}
function Assert-Payload {
    $entry = Get-ItemProperty -LiteralPath $uninstallKey
    if (!(Get-ItemPropertyValue -LiteralPath $location -Name 'Installer Language')) { throw '未保存卸载界面语言' }
    if ($entry.DisplayVersion -cne $version -or $entry.InstallLocation -ine ('"' + $app + '"') -or
        $entry.UninstallString -ine ('"' + $uninstaller + '"')) { throw '卸载信息不符' }
    if (!(Test-Path -LiteralPath $menu) -or (Test-Path -LiteralPath $shortcut)) { throw '快捷方式不符' }
    # 通过资源管理器读取 Unicode 路径，按实际文件校验，兼容 8.3 短路径。
    $shell = New-Object -ComObject Shell.Application
    $item = $shell.NameSpace((Split-Path $menu)).ParseName((Split-Path $menu -Leaf))
    $target = $item.GetLink.Path
    $expected = Join-Path $app 'FastHeifViewer.exe'
    if (!$target -or !(Test-Path -LiteralPath $target -PathType Leaf)) { throw "快捷方式目标不存在 [$target]" }
    node -e "const real = require('node:fs').realpathSync.native; require('node:assert/strict').equal(real(process.argv[1]), real(process.argv[2]))" $target $expected
    if ($LASTEXITCODE) { throw "快捷方式指向 [$target]，预期 [$expected]" }
    foreach ($name in $files) {
        if ((Get-FileHash -LiteralPath "$app/$name").Hash -cne (Get-FileHash -LiteralPath "$root/out/FastHeifViewer/$name").Hash) {
            throw "安装与便携文件不符 $name"
        }
    }
}
try {
    [void][IO.Directory]::CreateDirectory($fixture)
    [IO.File]::WriteAllText("$fixture/uninstall.exe", 'unrelated')
    $blocked = Start-Process -WindowStyle Hidden -FilePath $setup.FullName -ArgumentList "/S /D=$fixture" -Wait -PassThru
    if (!$blocked.ExitCode -or (Test-Path -LiteralPath $uninstallKey) -or
        [IO.File]::ReadAllText("$fixture/uninstall.exe") -cne 'unrelated') { throw '安装器覆盖了已有文件' }
    Write-Host 'PASS setup refuses to overwrite an unrelated uninstaller'
    Invoke-Setup $setup.FullName "/S /D=$app"
    Assert-Payload
    if (@(Get-ChildItem -LiteralPath $app -Recurse -File -Force).Count -ne $files.Count + 1) { throw '安装内容不符' }
    Write-Host 'PASS NSIS install, shortcuts, registration and all five portable payload hashes'
    node "$desktop/scripts/verify-distribution.mjs" "$app/FastHeifViewer.exe" nsis
    if ($LASTEXITCODE) { throw '安装版启动检查失败' }
    [IO.File]::WriteAllText($extra, 'preserve')
    Sync-FhvInstalledVersion $fixture '0.0.0'
    Assert-Payload
    Sync-FhvInstalledVersion $app '0.0.0'
    if ((Get-ItemProperty -LiteralPath $uninstallKey).DisplayVersion -ne '0.0.0') { throw '安装版本同步失败' }
    Invoke-Setup $setup.FullName "/S /UPDATE /D=$app"
    Assert-Payload
    Write-Host 'PASS separate portable copy, registered version sync and NSIS reinstall'
} finally {
    if ((Test-Path -LiteralPath $uninstaller) -and (Test-Path -LiteralPath $uninstallKey) -and
        (Get-ItemProperty -LiteralPath $uninstallKey).InstallLocation -ieq ('"' + $app + '"')) {
        Invoke-Setup $uninstaller '/S'
    }
    if ((Test-Path -LiteralPath $location) -and (Get-Item -LiteralPath $location).GetValue('') -ieq $app) {
        Remove-Item -LiteralPath $location
    }
    if (!$hadPublisher -and (Test-Path -LiteralPath $publisherKey)) {
        $publisher = Get-Item -LiteralPath $publisherKey
        if (!$publisher.SubKeyCount -and !$publisher.ValueCount) { Remove-Item -LiteralPath $publisherKey }
    }
}
foreach ($path in @($menu,$shortcut,$uninstallKey,$uninstaller) + @($files | ForEach-Object { Join-Path $app $_ })) {
    if (Test-Path -LiteralPath $path) { throw "卸载残留 $path" }
}
if ([IO.File]::ReadAllText($extra) -cne 'preserve') { throw '卸载误删其他文件' }
Write-Host 'PASS uninstall preserves extra files and removes program files, shortcuts and uninstall entry'
if (!$hosted) {
    try {
        if ([IO.DriveInfo]::new($setup.Directory.Root.Name).DriveType -ne 'Fixed') { throw '非本地卷' }
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($setup.FullName,'OnlyErrorDialogs','SendToRecycleBin','ThrowException')
    } catch { Write-Warning "保留测试安装器 $($setup.FullName)" }
    try {
        if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($fixture)).DriveType -ne 'Fixed') { throw '非本地卷' }
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($fixture,'OnlyErrorDialogs','SendToRecycleBin','ThrowException')
    } catch { Write-Warning "保留测试目录 $fixture" }
}
