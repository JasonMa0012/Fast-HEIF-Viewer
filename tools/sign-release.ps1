# PowerShell 7. The Windows user key is never written into this checkout.
[CmdletBinding(DefaultParameterSetName='Sign')]
param(
  [Parameter(Mandatory,ParameterSetName='Init')][switch]$Initialize,
  [Parameter(Mandatory,ParameterSetName='Sign')][ValidateLength(1,1500)][string]$Notes,
  [string]$KeyName = 'FastHeifViewer.Release.v1'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$desktop = Join-Path $root 'apps/desktop'
$publicFile = Join-Path $desktop 'src-tauri/src/update-public.xml'
if ($Initialize) {
  if ((Test-Path -LiteralPath $publicFile) -or [Security.Cryptography.CngKey]::Exists($KeyName)) {
    throw 'Signing identity already exists. Refusing to overwrite it.'
  }
  $options = [Security.Cryptography.CngKeyCreationParameters]::new()
  $options.ExportPolicy = [Security.Cryptography.CngExportPolicies]::AllowExport
  $options.KeyUsage = [Security.Cryptography.CngKeyUsages]::Signing
  $options.Parameters.Add([Security.Cryptography.CngProperty]::new('Length',[BitConverter]::GetBytes(3072),0))
  $key = [Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::Rsa,$KeyName,$options)
} else {
  $key = [Security.Cryptography.CngKey]::Open($KeyName)
}
$rsa = [Security.Cryptography.RSACng]::new($key)
try {
  $public = $rsa.ToXmlString($false)
  if ($Initialize) {
    Set-Content -LiteralPath $publicFile -Value $public -Encoding utf8NoBOM
    Write-Host 'Created the user-scoped signing key and public verification key.'
    return
  }
  if ((Get-Content -Raw -LiteralPath $publicFile).Trim() -cne $public) { throw 'Signing key mismatch' }
  $version = (Get-Content -Raw "$desktop/package.json" | ConvertFrom-Json).version
  if ($version -notmatch '^\d+\.\d+\.\d+$' -or (Get-Content -Raw "$desktop/src-tauri/tauri.conf.json" | ConvertFrom-Json).version -ne $version) {
    throw 'Expected matching stable release versions'
  }
  $zip = Get-Item "$root/out/FastHeifViewer.zip"
  $setup = Get-Item "$root/out/FastHeifViewer_${version}_x64-setup.exe"
  if ($setup.VersionInfo.ProductVersion -cne $version -or $setup.VersionInfo.ProductName -cne 'FastHeifViewer') {
    throw 'Installer version or product mismatch'
  }
  $setupHash = (Get-FileHash -LiteralPath $setup.FullName).Hash.ToLowerInvariant()
  if ((Get-Item "$root/out/FastHeifViewer/FastHeifViewer.exe").VersionInfo.ProductVersion -cne $version) {
    throw 'Executable version mismatch'
  }
  $archive = [IO.Compression.ZipFile]::OpenRead($zip.FullName)
  try {
    $names = 'FastHeifViewer.exe','plugins/Canon.dll','LICENSE','THIRD_PARTY_NOTICES.txt','使用说明.md'
    if ($archive.Entries.Count -ne $names.Count) { throw 'Unexpected archive content' }
    foreach ($name in $names) {
      $entry = $archive.GetEntry("FastHeifViewer/$name")
      $stream = $entry.Open()
      try {
        if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) -cne (Get-FileHash -LiteralPath "$root/out/FastHeifViewer/$name").Hash) {
          throw "Stale archive entry: $name"
        }
      } finally { $stream.Dispose() }
    }
  } finally { $archive.Dispose() }
  $hash = (Get-FileHash -LiteralPath $zip.FullName).Hash.ToLowerInvariant()
  $payload = [ordered]@{
    product='FastHeifViewer-win-x64'; version=$version; notes=$Notes; sha256=$hash; size=$zip.Length
    setupSha256=$setupHash; setupSize=$setup.Length
  }
  $data = [Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress))
  $signature = $rsa.SignData($data,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $envelope = [ordered]@{ payload=[Convert]::ToBase64String($data); signature=[Convert]::ToBase64String($signature) }
  $envelope | ConvertTo-Json -Compress | Set-Content -LiteralPath "$root/out/latest.json" -Encoding utf8NoBOM
  "$hash  FastHeifViewer.zip", "$setupHash  $($setup.Name)" | Set-Content -LiteralPath "$root/out/SHA256SUMS.txt" -Encoding ascii
  Write-Host "Signed FastHeifViewer v$version ($hash)"
} finally {
  $rsa.Dispose()
  $key.Dispose()
}
