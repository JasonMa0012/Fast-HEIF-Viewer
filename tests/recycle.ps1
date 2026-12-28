param([Parameter(Mandatory)][string]$Directory)
$path = [IO.Path]::GetFullPath($Directory)
if ([IO.Path]::GetDirectoryName($path) -ne [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($env:TEMP)) -or
    [IO.Path]::GetFileName($path) -notmatch '^FHV-(?:CanonTest|WicTest|Images)-[0-9a-f]{32}$') {
    throw "Unexpected fixture path: $path"
}
try {
    if ($env:GITHUB_ACTIONS -eq 'true') { return } # The hosted runner discards its temporary volume.
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($path)).DriveType -ne 'Fixed') { throw 'Non-local fixture' }
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($path, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')
} catch {
    Write-Warning "Could not recycle temporary fixture, retained: $path"
}
