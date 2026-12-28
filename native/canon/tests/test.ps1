[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Landscape,
    [Parameter(Mandatory)][string]$Portrait,
    [string]$SdkVersion,
    [switch]$Portable
)
$ErrorActionPreference = 'Stop'
$landscapePath = (Resolve-Path -LiteralPath $Landscape).Path
$portraitPath = (Resolve-Path -LiteralPath $Portrait).Path
$native = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$vc = Get-ChildItem -Directory -LiteralPath "$vs\VC\Tools\MSVC" |
    Where-Object {Test-Path -LiteralPath "$($_.FullName)\bin\Hostx64\x64\cl.exe"} |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
$kit = Get-ItemPropertyValue 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots' -Name KitsRoot10
$version = Get-ChildItem -Directory -LiteralPath "$kit\Include" |
    Where-Object { !$SdkVersion -or $_.Name -eq $SdkVersion } |
    Where-Object {Test-Path -LiteralPath "$($_.FullName)\um\wincodec.h"} |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 -ExpandProperty Name
if (!$vc -or !$version) { throw 'Missing MSVC x64 compiler or Windows SDK.' }
Write-Host "Windows SDK $version"
$ki = "$kit\Include\$version"
$kl = "$kit\Lib\$version"
$oldInclude = $env:INCLUDE
$oldLib = $env:LIB
$oldPath = $env:PATH
$dir = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("FHV-CanonTest-" + [guid]::NewGuid().ToString('N')))).FullName
Push-Location -LiteralPath $dir
try {
    $env:INCLUDE = "$vc\include;$ki\ucrt;$ki\um;$ki\shared;$ki\winrt"
    $env:LIB = "$vc\lib\x64;$kl\um\x64;$kl\ucrt\x64"
    $env:PATH = "$vc\bin\Hostx64\x64;$oldPath"
    $cl = "$vc\bin\Hostx64\x64\cl.exe"
    $opts = '/nologo','/EHsc','/O2','/MT','/std:c++20','/utf-8'
    & $cl @opts /LD /W4 "$native\canon\canon.cpp" ole32.lib
    if ($LASTEXITCODE) { throw "Canon build failed ($LASTEXITCODE)" }
    & $cl @opts "$PSScriptRoot\test.cpp" "$native\windows\wic.cpp" windowscodecs.lib ole32.lib user32.lib dxgi.lib uuid.lib
    if ($LASTEXITCODE) { throw "WIC test build failed ($LASTEXITCODE)" }
    $options = @()
    if ($Portable) { $options += '-portable' }
    & "$dir\test.exe" "$dir\canon.dll" $landscapePath $portraitPath @options
    if ($LASTEXITCODE) { throw "Canon test failed ($LASTEXITCODE)" }
} finally {
    Pop-Location
    $env:INCLUDE = $oldInclude
    $env:LIB = $oldLib
    $env:PATH = $oldPath
    & "$native\..\tests\recycle.ps1" $dir
}
