#Requires -Version 7.0
# 可选实测，使用已启用开发人员模式的本机。只注册独立预览身份，不安装证书。
param([string]$Probe)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
if ($Probe) {
    # 将 WebView2 的专用测试目录放在外层脚本最终送入回收站的目录下。
    $env:TEMP = $env:TMP = $Probe
    try {
        node "$root/apps/desktop/scripts/verify-distribution.mjs" "$Probe/app/FastHeifViewer.exe" msix *> "$Probe/test.log"
        $result = $LASTEXITCODE
    } catch {
        $_ | Out-File -LiteralPath "$Probe/test.log" -Append
        $result = 1
    }
    [IO.File]::WriteAllText("$Probe/result", [string]$result)
    return
}
$identity = 'FastHeifViewer.LocalPreview'
if (Get-AppxPackage -Name $identity) { throw '已有同名预览包，停止测试' }
& "$PSScriptRoot/package-msix.ps1" -Preview
$preview = Join-Path $root 'out/msix/preview'
$manifest = [xml](Get-Content -Raw -LiteralPath "$preview/AppxManifest.xml")
$version = $manifest.Package.Identity.Version
$package = "$preview/FastHeifViewer_${version}_x64.msix"
$work = Join-Path $preview ('probe-' + [guid]::NewGuid().ToString('N'))
$layout = Join-Path $work 'app'
$sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\makeappx.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
& $sdk.FullName unpack /p $package /d $layout
if ($LASTEXITCODE) { throw 'MakeAppx 解包失败' }
try {
    Add-AppxPackage -Register "$layout/AppxManifest.xml"
    $app = Get-AppxPackage -Name $identity
    if (!$app -or $app.InstallLocation -ine $layout) { throw '预览包注册路径不符' }
    Invoke-CommandInDesktopPackage -PackageFamilyName $app.PackageFamilyName -AppId FastHeifViewer -PreventBreakaway `
        -Command "$PSHOME/pwsh.exe" -Args ('-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Probe "{1}"' -f $PSCommandPath,$work)
    $deadline = [datetime]::UtcNow.AddSeconds(100)
    while (!(Test-Path -LiteralPath "$work/result") -and [datetime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 500 }
    Get-Content -LiteralPath "$work/test.log"
    if ((Get-Content -Raw -LiteralPath "$work/result") -cne '0') { throw "预览包启动验证失败 $work" }
} finally {
    $owned = Get-AppxPackage -Name $identity | Where-Object InstallLocation -EQ $layout
    if ($owned) { Remove-AppxPackage -Package $owned.PackageFullName }
}
if (Get-AppxPackage -Name $identity) { throw '预览包仍已注册' }
Write-Host 'PASS preview registration removed'
try {
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($work)).DriveType -ne 'Fixed') { throw '非本地卷' }
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($work,'OnlyErrorDialogs','SendToRecycleBin','ThrowException')
} catch { Write-Warning "保留测试目录 $work" }
