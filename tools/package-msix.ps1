#Requires -Version 7.0
# 使用明确的文件映射生成未签名包，绝不递归收集便携目录中的照片或本机插件。
[CmdletBinding(DefaultParameterSetName='Store')]
param(
    [Parameter(Mandatory,ParameterSetName='Preview')][switch]$Preview,
    [Parameter(Mandatory,ParameterSetName='Store')][string]$IdentityName,
    [Parameter(Mandatory,ParameterSetName='Store')][string]$Publisher,
    [Parameter(Mandatory,ParameterSetName='Store')][string]$PublisherDisplayName,
    [Parameter(Mandatory,ParameterSetName='Store')][string]$DisplayName
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$desktop = Join-Path $root 'apps/desktop'
$app = Join-Path $root 'out/FastHeifViewer'
$sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\makeappx.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
if (!$sdk) { throw '需要安装 Windows SDK 的 x64 MakeAppx.exe' }
$version = (Get-Content -Raw -LiteralPath "$desktop/package.json" | ConvertFrom-Json).version
if ($version -cnotmatch '^\d+\.\d+\.\d+$' -or
    (Get-Item -LiteralPath "$app/FastHeifViewer.exe").VersionInfo.ProductVersion -cne $version) {
    throw '请先构建版本一致的便携版'
}
# 商店首段不能为零，末段保留给商店。主版本固定加一，跨越 1.0 时仍能升序更新。
$v = [version]$version
if ($v.Major -ge 65535 -or $v.Minor -gt 65535 -or $v.Build -gt 65535) { throw '版本号超出 MSIX 范围' }
$packageVersion = "$($v.Major + 1).$($v.Minor).$($v.Build).0"
$channel = 'store'
if ($Preview) {
    $channel = 'preview'
    $IdentityName = 'FastHeifViewer.LocalPreview'
    $Publisher = 'CN=FastHeifViewer Local Preview'
    $PublisherDisplayName = 'FastHeifViewer Local Preview'
    $DisplayName = 'Fast HEIF Viewer (Preview)'
}
$dir = Join-Path $root "out/msix/$channel"
[void][IO.Directory]::CreateDirectory("$dir/Assets")
[xml]$xml = Get-Content -Raw -LiteralPath "$desktop/src-tauri/AppxManifest.xml"
$xml.Package.Identity.Name = $IdentityName
$xml.Package.Identity.Publisher = $Publisher
$xml.Package.Identity.Version = $packageVersion
$xml.Package.Properties.DisplayName = $DisplayName
$xml.Package.Properties.PublisherDisplayName = $PublisherDisplayName
$xml.Package.Applications.Application.VisualElements.DisplayName = $DisplayName
$xml.Save("$dir/AppxManifest.xml")

Add-Type -AssemblyName System.Drawing
$logos = @{ StoreLogo=50; Square44x44Logo=44; Square150x150Logo=150 }
$icon = [Drawing.Image]::FromFile("$desktop/src-tauri/icons/icon.png")
try {
    foreach ($logo in $logos.GetEnumerator()) {
        $bitmap = [Drawing.Bitmap]::new($icon, $logo.Value, $logo.Value)
        try { $bitmap.Save("$dir/Assets/$($logo.Key).png", [Drawing.Imaging.ImageFormat]::Png) }
        finally { $bitmap.Dispose() }
    }
} finally { $icon.Dispose() }

$files = [ordered]@{ 'AppxManifest.xml' = "$dir\AppxManifest.xml" }
foreach ($logo in $logos.Keys) { $files["Assets\$logo.png"] = "$dir\Assets\$logo.png" }
foreach ($name in 'FastHeifViewer.exe','plugins\Canon.dll','使用说明.md','LICENSE','THIRD_PARTY_NOTICES.txt') {
    $files[$name] = (Get-Item -LiteralPath (Join-Path $app $name)).FullName
}
$mapping = Join-Path $dir 'files.txt'
@('[Files]') + @($files.GetEnumerator() | ForEach-Object { '"{0}" "{1}"' -f $_.Value, $_.Key }) |
    Set-Content -LiteralPath $mapping -Encoding unicode
$output = Join-Path $dir "FastHeifViewer_${packageVersion}_x64.msix"
& $sdk.FullName pack /o /f $mapping /p $output
if ($LASTEXITCODE) { throw 'MakeAppx 打包或验证失败' }

# 逐项核对打包结果，包括中文文件名和插件子目录。
$archive = [IO.Compression.ZipFile]::OpenRead($output)
try {
    foreach ($entry in $archive.Entries) {
        $name = [Uri]::UnescapeDataString($entry.FullName).Replace('/','\')
        if ($name -in '[Content_Types].xml','AppxBlockMap.xml') { continue }
        if (!$files.Contains($name)) { throw "MSIX 含意外文件 $name" }
        $stream = $entry.Open()
        try {
            if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) -cne
                (Get-FileHash -LiteralPath $files[$name]).Hash) { throw "MSIX 内容不符 $name" }
        } finally { $stream.Dispose() }
        $files.Remove($name)
    }
    if ($files.Count) { throw "MSIX 缺少文件 $($files.Keys)" }
} finally { $archive.Dispose() }
Write-Host "已验证未签名的 $channel 包 $output"
