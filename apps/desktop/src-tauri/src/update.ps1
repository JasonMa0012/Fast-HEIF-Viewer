# Embedded in the viewer. Run with Windows PowerShell 5.1 and the user's system proxy.
# All network data is untrusted until the signature and archive digest have been verified.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repository = 'https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases'
$files = @('plugins/Canon.dll','LICENSE','THIRD_PARTY_NOTICES.txt','使用说明.md','FastHeifViewer.exe')
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FastHeifViewer'

function Get-FhvRoutes([bool]$mainland) {
    if (!$mainland) { 'github.com' }
    'gh-proxy.com'
    'ghproxy.vip'
    'ghfast.top'
    if ($mainland) { 'github.com' }
}

function Get-FhvBytes([string]$route, [string]$asset, [int]$limit, [int]$seconds) {
    $url = $repository + '/' + $asset
    if ($route -ne 'github.com') { $url = 'https://' + $route + '/' + $url }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    for ($i=0; $i -lt 6; $i++) {
        $uri = [uri]$url
        if ($uri.Scheme -ne 'https' -or $uri.UserInfo -or !$uri.IsDefaultPort) { throw 'invalid' }
        $req = [Net.HttpWebRequest]::CreateHttp($uri)
        $req.AllowAutoRedirect = $false
        $req.Timeout = [Math]::Max(1,[int]($seconds*1000 - $timer.ElapsedMilliseconds))
        $req.ReadWriteTimeout = [Math]::Min(12000,$req.Timeout)
        $req.UserAgent = 'FastHeifViewer-Updater'
        $req.Headers['Cache-Control'] = 'no-cache'
        $response = $req.GetResponse()
        try {
            if ([int]$response.StatusCode -in 301,302,303,307,308) {
                $url = [uri]::new($uri,$response.Headers['Location']).AbsoluteUri
                continue
            }
            if ([int]$response.StatusCode -ne 200 -or $response.ContentLength -gt $limit) { throw 'invalid' }
            $stream = $response.GetResponseStream()
            $buf = [byte[]]::new(65536)
            $result = [IO.MemoryStream]::new()
            try {
                while (($count = $stream.Read($buf,0,$buf.Length)) -gt 0) {
                    if ($result.Length + $count -gt $limit) { throw 'invalid' }
                    if ($timer.Elapsed.TotalSeconds -gt $seconds) { throw 'network' }
                    $result.Write($buf,0,$count)
                }
                return ,$result.ToArray()
            } finally { $result.Dispose() }
        } finally { $response.Dispose() }
    }
    throw 'network'
}

function Read-FhvManifest([string]$text, [string]$publicKey) {
    try {
        $envelope = ConvertFrom-Json -InputObject $text
        $data = [Convert]::FromBase64String($envelope.payload)
        $sig = [Convert]::FromBase64String($envelope.signature)
        $rsa = [Security.Cryptography.RSA]::Create()
        try {
            $rsa.FromXmlString($publicKey)
            if (!$rsa.VerifyData($data,$sig,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)) {
                throw 'invalid'
            }
        } finally { $rsa.Dispose() }
        $info = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($data))
        if ($info.product -cne 'FastHeifViewer-win-x64' -or $info.version -cnotmatch '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}\z' -or
            $info.sha256 -cnotmatch '^[0-9a-f]{64}\z' -or $info.size -lt 1 -or $info.size -gt 64MB -or
            $info.notes -isnot [string] -or $info.notes.Length -gt 1500) { throw 'invalid' }
        return $info
    } catch { throw 'invalid' }
}

function Find-FhvUpdate($routes, [version]$current, [string]$publicKey) {
    $failure = 'network'
    $currentMirror = $false
    foreach ($route in $routes) {
        if ($currentMirror -and $route -ne 'github.com') { continue }
        try {
            $raw = Get-FhvBytes $route 'latest/download/latest.json' 16384 7
            $text = [Text.Encoding]::UTF8.GetString($raw).Trim()
            $info = Read-FhvManifest $text $publicKey
            if ([version]$info.version -lt $current) { continue }
            if ([version]$info.version -eq $current) {
                if ($route -eq 'github.com') { return 'null' }
                # A mirror may have cached the previous release.
                $currentMirror = $true
                continue
            }
            return (@{ version=$info.version; notes=$info.notes; source=$route; manifest=$text } | ConvertTo-Json -Compress)
        } catch { if ($_.Exception.Message -eq 'invalid') { $failure = 'invalid' } }
    }
    if ($currentMirror) { return 'null' }
    throw $failure
}

function Get-FhvArchive($routes, $info) {
    $failure = 'network'
    foreach ($route in $routes) {
        try {
            $data = Get-FhvBytes $route ('download/v' + $info.version + '/FastHeifViewer.zip') $info.size 55
            $sha = [Security.Cryptography.SHA256]::Create()
            try { $hash = [BitConverter]::ToString($sha.ComputeHash($data)).Replace('-','') }
            finally { $sha.Dispose() }
            if ($data.Length -ne $info.size -or $hash -ne $info.sha256) { throw 'invalid' }
            return ,$data
        } catch { if ($_.Exception.Message -eq 'invalid') { $failure = 'invalid' } }
    }
    throw $failure
}

function Expand-FhvArchive([byte[]]$bytes, [string]$stage) {
    Add-Type -AssemblyName System.IO.Compression
    $zip = [IO.Compression.ZipArchive]::new([IO.MemoryStream]::new($bytes,$false))
    try {
        if ($zip.Entries.Count -ne $files.Count) { throw 'invalid' }
        foreach ($name in $files) {
            $entry = $zip.GetEntry('FastHeifViewer/' + $name)
            if (!$entry -or $entry.Length -gt 96MB -or !$entry.Length) { throw 'invalid' }
            $path = [IO.Path]::Combine($stage,[IO.Path]::GetFileName($name))
            $file = [IO.File]::Open($path,'CreateNew','Write','None')
            try { $stream = $entry.Open(); try { $stream.CopyTo($file) } finally { $stream.Dispose() } }
            finally { $file.Dispose() }
        }
    } finally { $zip.Dispose() }
}

function Assert-FhvTarget([string]$root) {
    $expected = $env:FHV_BUNDLED -split ','
    foreach ($name in @('plugins') + $files) {
        $path = [IO.Path]::Combine($root,$name)
        if ([IO.File]::Exists($path) -or [IO.Directory]::Exists($path)) {
            $attributes = [IO.File]::GetAttributes($path)
            if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
                ($name -ne 'plugins' -and ($attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReadOnly)))) {
                throw 'readonly'
            }
            if ($name -notin 'plugins','FastHeifViewer.exe') {
                if ($expected.Count -ne 4 -or [IO.FileInfo]::new($path).Length -gt 96MB) { throw 'readonly' }
                $sha = [Security.Cryptography.SHA256]::Create()
                try { $hash = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($path))).Replace('-','') }
                finally { $sha.Dispose() }
                if ($hash -ne $expected[[array]::IndexOf($files,$name)]) { throw 'readonly' }
            }
        }
    }
}

function Install-FhvFiles([string]$root, [string]$stage) {
    Assert-FhvTarget $root
    [void][IO.Directory]::CreateDirectory([IO.Path]::Combine($root,'plugins'))
    $changes = [Collections.Stack]::new()
    try {
        foreach ($name in $files) {
            $new = [IO.Path]::Combine($stage,[IO.Path]::GetFileName($name))
            $dest = [IO.Path]::Combine($root,$name)
            $backup = $new + '.previous'
            if ([IO.File]::Exists($dest)) { [IO.File]::Replace($new,$dest,$backup) }
            else { [IO.File]::Move($new,$dest) }
            $changes.Push(@{dest=$dest; backup=$backup; new=$new})
        }
    } catch {
        while ($changes.Count) {
            $change = $changes.Pop()
            if ([IO.File]::Exists($change.backup)) { [IO.File]::Replace($change.backup,$change.dest,$change.new) }
            else { [IO.File]::Move($change.dest,$change.new) }
        }
        throw 'install'
    }
}

function Sync-FhvInstalledVersion([string]$root, [string]$version) {
    # A portable copy must never change the installed copy's entry in Windows Settings.
    if (![IO.File]::Exists([IO.Path]::Combine($root,'uninstall.exe'))) { return }
    try {
        $entry = Get-ItemProperty -LiteralPath $uninstallKey
        if ($entry.Publisher -ceq 'JasonMa0012' -and $entry.MainBinaryName -ieq 'FastHeifViewer.exe' -and
            $entry.InstallLocation -ieq ('"' + $root + '"') -and
            $entry.UninstallString -ieq ('"' + [IO.Path]::Combine($root,'uninstall.exe') + '"')) {
            Set-ItemProperty -LiteralPath $uninstallKey -Name DisplayVersion -Value $version
        }
    } catch {
        # Registration is optional. Never prevent the updated executable from restarting.
    }
}

function Invoke-FhvUpdate {
    $routes = Get-FhvRoutes ([Globalization.RegionInfo]::CurrentRegion.TwoLetterISORegionName -eq 'CN')
    $current = [version]$env:FHV_CURRENT
    if ($env:FHV_ACTION -eq 'check') {
        [Console]::WriteLine((Find-FhvUpdate $routes $current $env:FHV_PUBLIC))
        return
    }
    $parent = [Diagnostics.Process]::GetProcessById([int]$env:FHV_PARENT)
    $exe = $parent.MainModule.FileName
    if ([IO.Path]::GetFileName($exe) -ine 'FastHeifViewer.exe') { throw 'readonly' }
    $root = [IO.Path]::GetDirectoryName($exe)
    $info = Read-FhvManifest $env:FHV_MANIFEST $env:FHV_PUBLIC
    if ([version]$info.version -le $current) { throw 'invalid' }
    Assert-FhvTarget $root
    $stage = [IO.Path]::Combine($root,'.fhv-update-' + [guid]::NewGuid().ToString('N'))
    try { [void][IO.Directory]::CreateDirectory($stage) } catch { throw 'readonly' }
    $keep = $false
    try {
        $bytes = Get-FhvArchive $routes $info
        Expand-FhvArchive $bytes $stage
        [Console]::WriteLine('ready')
        if ([Console]::ReadLine() -cne 'install' -or !$parent.WaitForExit(30000)) { return }
        $keep = $true
        try {
            Install-FhvFiles $root $stage
            Sync-FhvInstalledVersion $root $info.version
        } catch {
            if ($_.Exception.Message -ne 'install') { throw }
            [IO.File]::WriteAllText([IO.Path]::Combine($stage,'update-error.log'),'Update failed. Previous files restored. Close other instances and retry.')
        }
        'FHV_CURRENT','FHV_ACTION','FHV_PARENT','FHV_PUBLIC','FHV_MANIFEST','FHV_BUNDLED' | ForEach-Object { [Environment]::SetEnvironmentVariable($_,$null) }
        $started = [Diagnostics.Process]::Start([Diagnostics.ProcessStartInfo]@{FileName=$exe; WorkingDirectory=$root; UseShellExecute=$false})
        if ($started -and !$started.WaitForExit(2500) -and ![IO.File]::Exists([IO.Path]::Combine($stage,'update-error.log'))) {
            $keep = $false
        }
    } finally {
        if (!$keep) {
            foreach ($name in $files) {
                $path = [IO.Path]::Combine($stage,[IO.Path]::GetFileName($name))
                [IO.File]::Delete($path)
                [IO.File]::Delete($path + '.previous')
            }
            [IO.Directory]::Delete($stage)
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    try { Invoke-FhvUpdate }
    catch {
        $message = $_.Exception.Message
        if ($message -notin 'invalid','network','readonly') { $message = 'install' }
        [Console]::WriteLine($message)
        exit 1
    }
}
