# Optional persistent fixtures for manual exploration. Automated tests use private copies.
param([string]$Destination)
$ErrorActionPreference = 'Stop'
if (!$Destination) {
    $out = [IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot '..\out'))
    $Destination = Join-Path $out.FullName ("generated-" + [guid]::NewGuid().ToString('N'))
}
& node "$PSScriptRoot\fixtures.mjs" $Destination
if ($LASTEXITCODE) { throw 'Could not generate a new sample folder.' }
