[CmdletBinding()]
param(
    [switch]$Portable,
    [string]$Landscape,
    [string]$Portrait,
    [string]$Raw
)
$ErrorActionPreference = 'Stop'
if ([bool]$Landscape -ne [bool]$Portrait) { throw 'Supply both -Landscape and -Portrait or neither.' }
if ($Portable -and ($Landscape -or $Raw)) { throw 'Use full mode for camera files.' }
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..").Path
$manifest = "$root\apps\desktop\src-tauri\Cargo.toml"
$dir = Join-Path $env:TEMP ("FHV-Images-" + [guid]::NewGuid().ToString('N'))
$saved = @($env:FHV_TEST_HIF, $env:FHV_TEST_PARENT)
& node "$PSScriptRoot\fixtures.mjs" $dir
if ($LASTEXITCODE) { throw 'Could not generate image fixtures.' }
try {
    $env:FHV_TEST_PARENT = $dir
    $horizontal = Join-Path $dir 'IMG_06.HIF'
    $vertical = Join-Path $dir 'IMG_20.HIF'
    foreach ($sample in $horizontal, $vertical) {
        $env:FHV_TEST_HIF = $sample
        & cargo test --manifest-path $manifest --locked metadata::tests::fixture_ -- --ignored
        if ($LASTEXITCODE) { throw 'Synthetic HEIF packet check failed.' }
        & cargo test --manifest-path $manifest --locked metadata::advanced::tests::gps_and_camera_on_grid -- --ignored --exact
        if ($LASTEXITCODE) { throw 'Synthetic HEIF camera and GPS edit failed.' }
    }
    if ($Landscape) {
        $horizontal = Join-Path $dir 'landscape.HIF'
        $vertical = Join-Path $dir 'portrait.HIF'
        [IO.File]::Copy((Resolve-Path -LiteralPath $Landscape).Path, $horizontal, $false)
        [IO.File]::Copy((Resolve-Path -LiteralPath $Portrait).Path, $vertical, $false)
    }
    $wic = @{}
    if (!$Portable) {
        $wic = @{ Landscape = $horizontal; Portrait = $vertical }
        if ($Raw) {
            $wic.Raw = Join-Path $dir ("raw" + [IO.Path]::GetExtension($Raw))
            [IO.File]::Copy((Resolve-Path -LiteralPath $Raw).Path, $wic.Raw, $false)
        }
    }
    & "$root\native\windows\tests\run.ps1" @wic
    & "$root\native\canon\tests\test.ps1" -Landscape $horizontal -Portrait $vertical -Portable:$Portable
    if (!$Portable) {
        foreach ($sample in $horizontal, $vertical) {
            $env:FHV_TEST_HIF = $sample
            & cargo test --manifest-path $manifest --locked metadata::tests::canon_ -- --ignored
            if ($LASTEXITCODE) { throw 'HIF rating round-trip failed.' }
        }
    }
} finally {
    $env:FHV_TEST_HIF, $env:FHV_TEST_PARENT = $saved
    & "$PSScriptRoot\recycle.ps1" $dir
}
