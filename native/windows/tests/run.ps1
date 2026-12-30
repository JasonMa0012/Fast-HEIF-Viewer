param([string] $Landscape, [string] $Portrait, [string] $Raw)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..\..").Path
$out = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("FHV-WicTest-" + [guid]::NewGuid().ToString('N')))
$options = @()
if ($Landscape) { $options += @('-landscape', (Resolve-Path -LiteralPath $Landscape).Path) }
if ($Portrait) { $options += @('-portrait', (Resolve-Path -LiteralPath $Portrait).Path) }
if ($Raw) { $options += @('-raw', (Resolve-Path -LiteralPath $Raw).Path) }
$options += @('-shell', "$root\native\api.h")

$vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { $vs = & $vswhere -latest -products '*' -requires 'Microsoft.VisualStudio.Component.VC.*x86.x64*' -property installationPath }
if (!$vs) { throw 'MSVC x64 toolchain missing.' }
$tools = Get-ChildItem -Directory -LiteralPath "$vs\VC\Tools\MSVC" |
    Where-Object { Test-Path -LiteralPath "$($_.FullName)\bin\Hostx64\x64\cl.exe" } |
    Sort-Object { [Version]$_.Name } -Descending | Select-Object -First 1
$vc = $tools.FullName
$kits = Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots' -Name KitsRoot10 -ErrorAction SilentlyContinue
if (!$kits -or !(Test-Path -LiteralPath "$kits\Include")) {
    $kits = Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows Kits\Installed Roots' -Name KitsRoot10
}
$sdk = Get-ChildItem -Directory -LiteralPath "$kits\Include" |
    Where-Object { $_.Name -like '10.*' -and (Test-Path -LiteralPath "$($_.FullName)\um\wincodec.h") } |
    Sort-Object { [Version]$_.Name } -Descending | Select-Object -First 1
if (!$vc -or !$sdk) { throw 'MSVC x64 or Windows SDK missing.' }
$inc = $sdk.FullName
$lib = Join-Path "$kits\Lib" $sdk.Name
$saved = @($env:Path, $env:INCLUDE, $env:LIB)
Push-Location -LiteralPath $out.FullName
try {
    $env:Path = "$vc\bin\Hostx64\x64;$env:Path"
    $env:INCLUDE = "$vc\include;$inc\ucrt;$inc\shared;$inc\um;$inc\winrt"
    $env:LIB = "$vc\lib\x64;$lib\um\x64;$lib\ucrt\x64"
    & "$vc\bin\Hostx64\x64\cl.exe" /nologo /O2 /EHsc /W4 /WX /utf-8 /std:c++20 /Fe:WicTests.exe `
        "$PSScriptRoot\wic.test.cpp" "$PSScriptRoot\..\wic.cpp" "$PSScriptRoot\..\shell.cpp" windowscodecs.lib ole32.lib user32.lib dxgi.lib uuid.lib
    if ($LASTEXITCODE -ne 0) { throw "MSVC exited $LASTEXITCODE" }
    & .\WicTests.exe @options
    if ($LASTEXITCODE -ne 0) { throw "WIC tests failed ($LASTEXITCODE)" }
} finally {
    Pop-Location
    $env:Path, $env:INCLUDE, $env:LIB = $saved
    & "$root\tests\recycle.ps1" $out.FullName
}
