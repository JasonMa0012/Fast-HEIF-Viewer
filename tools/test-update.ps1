# Run the same code the application embeds, with synthetic keys and network responses.
$ErrorActionPreference = 'Stop'
$src = Join-Path (Split-Path $PSScriptRoot) 'apps/desktop/src-tauri/src'
. ([scriptblock]::Create([IO.File]::ReadAllText("$src/update.ps1")))
function Assert-True($value, $label) { if (!$value) { throw "Assertion failed: $label" } }
function Assert-Rejected([scriptblock]$action,[string]$errorCode) {
    try { & $action | Out-Null } catch {
        if ($_.Exception.Message -eq $errorCode) { return }
        throw
    }
    throw "Accepted invalid input ($errorCode)"
}
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('fhv-update-' + [guid]::NewGuid().ToString('N'))
$stage = Join-Path $fixture 'stage'
$root = Join-Path $fixture 'app'
$plugins = Join-Path $root 'plugins'
[void][IO.Directory]::CreateDirectory($stage)
[void][IO.Directory]::CreateDirectory($plugins)
$rsaTest = [Security.Cryptography.RSA]::Create()
try {
    $pub = $rsaTest.ToXmlString($false)
    $mainland = @(Get-FhvRoutes $true)
    $other = @(Get-FhvRoutes $false)
    Assert-True ($mainland[-1] -eq 'github.com' -and $mainland[0] -ne 'github.com' -and $other[0] -eq 'github.com') 'routing'
    Add-Type -AssemblyName System.IO.Compression
    $ms = [IO.MemoryStream]::new()
    $archive = [IO.Compression.ZipArchive]::new($ms,'Create',$true)
    foreach ($name in $files) {
        $part = $archive.CreateEntry('FastHeifViewer/' + $name)
        $output = [IO.StreamWriter]::new($part.Open())
        $output.Write('new')
        $output.Dispose()
        [IO.File]::WriteAllText((Join-Path $root $name),'original')
    }
    $archive.Dispose()
    $blob = $ms.ToArray()
    $ms.Dispose()
    $sha = [Security.Cryptography.SHA256]::Create()
    $original = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes('original'))).Replace('-','')
    $env:FHV_BUNDLED = (@($original) * 4) -join ','
    [IO.File]::WriteAllText((Join-Path $root 'LICENSE'),'unrelated')
    Assert-Rejected { Assert-FhvTarget $root } 'readonly'
    [IO.File]::WriteAllText((Join-Path $root 'LICENSE'),'original')
    $digest = [BitConverter]::ToString($sha.ComputeHash($blob)).Replace('-','').ToLowerInvariant()
    $sha.Dispose()
    $release = @{product='FastHeifViewer-win-x64';version='0.10.1';sha256=$digest;size=$blob.Length;notes='Test'}
    function New-Envelope($release) {
        $payload = [Text.Encoding]::UTF8.GetBytes(($release | ConvertTo-Json -Compress))
        $sig = $rsaTest.SignData($payload,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
        return (@{payload=[Convert]::ToBase64String($payload);signature=[Convert]::ToBase64String($sig)} | ConvertTo-Json -Compress)
    }
    $signed = New-Envelope $release
    Assert-Rejected { Read-FhvManifest $signed ([IO.File]::ReadAllText("$src/update-public.xml")) } 'invalid'
    $bad = $signed | ConvertFrom-Json
    $bad.payload = [Convert]::ToBase64String([byte[]]@(1,2,3))
    Assert-Rejected { Read-FhvManifest ($bad | ConvertTo-Json) $pub } 'invalid'
    $release.version = '../../path'
    Assert-Rejected { Read-FhvManifest (New-Envelope $release) $pub } 'invalid'
    function Get-FhvBytes($route, $asset, $limit, $seconds) {
        if ($route -eq 'gh-proxy.com') { throw 'network' }
        if ($route -ne 'github.com') { return ,([byte[]]@(1,2,3)) }
        if ($asset -eq 'latest/download/latest.json') { return ,([Text.Encoding]::UTF8.GetBytes($signed)) }
        if ($asset -ne 'download/v0.10.1/FastHeifViewer.zip' -or $limit -ne $blob.Length) { throw 'network' }
        return ,$blob
    }
    $candidate = Find-FhvUpdate $mainland '0.9.9' $pub | ConvertFrom-Json
    Assert-True ($candidate.source -eq 'github.com' -and $candidate.version -eq '0.10.1') 'fallback'
    Assert-True ((Find-FhvUpdate $other '0.10.1' $pub) -eq 'null') 'up-to-date'
    Assert-Rejected { Find-FhvUpdate @('github.com') '1.0.0' $pub } 'network'
    $info = Read-FhvManifest $candidate.manifest $pub
    Assert-Rejected { Get-FhvArchive @('ghfast.top') $info } 'invalid'
    Expand-FhvArchive (Get-FhvArchive $mainland $info) $stage
    $custom = Join-Path $plugins 'other.dll'
    [IO.File]::WriteAllText($custom,'preserve')
    $lock = [IO.File]::Open((Join-Path $root 'FastHeifViewer.exe'),'Open','Read','None')
    try { Assert-Rejected { Install-FhvFiles $root $stage } 'install' } finally { $lock.Dispose() }
    foreach ($name in $files) { Assert-True ([IO.File]::ReadAllText((Join-Path $root $name)) -eq 'original') 'rollback' }
    Install-FhvFiles $root $stage
    foreach ($name in $files) { Assert-True ([IO.File]::ReadAllText((Join-Path $root $name)) -eq 'new') 'replace' }
    Assert-True ([IO.File]::ReadAllText($custom) -eq 'preserve') 'third-party plugin'
    Write-Host 'PASS route order, fallback, signature, version, digest, rollback, portable replacement and custom plugins'
} finally {
    $rsaTest.Dispose()
    if ((Split-Path $fixture -Leaf) -match '^fhv-update-[0-9a-f]{32}$' -and [IO.DriveInfo]::new([IO.Path]::GetPathRoot($fixture)).DriveType -eq 'Fixed') {
        try {
            Add-Type -AssemblyName Microsoft.VisualBasic
            [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($fixture,'OnlyErrorDialogs','SendToRecycleBin','ThrowException')
        } catch { Write-Warning "Retained fixture: $fixture" }
    }
}
