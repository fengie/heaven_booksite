[CmdletBinding()]
param([Parameter(Mandatory)][string]$Destination,
      [Parameter(Mandatory)][string]$EncoderZip)
$ErrorActionPreference = 'Stop'
$sha = git rev-parse HEAD
if ($sha -cnotmatch '^[0-9a-f]{40}$' -or ($env:GITHUB_SHA -and $sha -cne $env:GITHUB_SHA)) { throw 'Wrong checkout' }
# The upstream daily build expired. Recover only the same encoder from the pinned
# Booksite release, never its launcher, application, Node or desktop runtime.
$hash = (Get-FileHash -LiteralPath $EncoderZip -Algorithm SHA256).Hash
$prior = $hash -eq 'ef135f23ac10e698d858d2351cd67e0b8ea2e0e55c593c52190650b8a40ffc50'
if (!$prior -and $hash -ne '8bf817dd094cb899615703aeee9a677483000679261118ad839eaf0a702bb187') { throw 'Encoder checksum mismatch' }
$dir = (New-Item -ItemType Directory -Path $Destination).FullName
$bundle = Join-Path $dir 'encoder'
$bin = (New-Item -ItemType Directory -Path "$bundle\bin" -Force).FullName
$archive = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $EncoderZip).Path)
try {
  $root = 'ffmpeg-n9.1-34-g0cad0744d7-win64-lgpl-shared-9.1'
  $prefix = if ($prior) { 'runtime' } else { "$root/bin" }
  $license = if ($prior) { 'runtime/FFmpeg-LICENSE.txt' } else { "$root/LICENSE.txt" }
  foreach ($name in 'ffmpeg.exe','avcodec-63.dll','avdevice-63.dll','avfilter-12.dll','avformat-63.dll','avutil-61.dll','swresample-7.dll','swscale-10.dll') {
    [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry("$prefix/$name"), "$bin\$name")
  }
  [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry($license), "$bundle\LICENSE.txt")
} finally { $archive.Dispose() }
$old = $env:PATH
Push-Location "$PSScriptRoot/../desktop"
try {
  $pin = (Get-Content global.json -Raw | ConvertFrom-Json).sdk.version
  if ((dotnet --version) -cne $pin) { throw "Expected desktop SDK $pin" }
  $env:PATH = "$bundle\bin;$old"
  & "$PSScriptRoot\Build.ps1" -TestOnly
  $app = Join-Path $dir 'app'
  & "$PSScriptRoot\Build.ps1" -Output $app -VerifyStartup
} finally { $env:PATH = $old; Pop-Location }
$runtime = Join-Path $app 'runtime'
Copy-Item "$bundle\bin\*.dll" $runtime
Copy-Item "$bundle\LICENSE.txt" "$runtime\FFmpeg-LICENSE.txt"
$version = & "$runtime\node.exe" -p 'process.version'
if ($version -cnotmatch '^v\d+\.\d+\.\d+$') { throw 'Invalid Node version' }
Invoke-WebRequest "https://raw.githubusercontent.com/nodejs/node/$version/LICENSE" -OutFile "$runtime\Node-LICENSE.txt"
foreach ($file in 'LICENSE.TXT','THIRD-PARTY-NOTICES.TXT') {
  Invoke-WebRequest "https://raw.githubusercontent.com/dotnet/runtime/v10.0.0/$file" -OutFile "$runtime\dotnet-$file"
}
$cache = (dotnet nuget locals global-packages --list --force-english-output).Split(' ',2)[1]
foreach ($file in 'LICENSE.txt','NOTICE.txt') {
  Copy-Item "$cache\microsoft.web.webview2\1.0.4258.31\$file" "$runtime\WebView2-$file"
}
@"
Booksite Local for Windows x64, source $sha
Extract the entire ZIP to a new folder. Close previous copies and open BooksiteLocal.exe.
Keep runtime beside it. The WebView2 Runtime is required. The Windows account owns the library.
Back up before changing versions. To roll back close the app and open the previous folder.
Program rollback does not revert your library.

Node.js $version https://github.com/nodejs/node/tree/$version
FFmpeg shared LGPL build, unmodified. You may replace its libraries.
Source https://github.com/FFmpeg/FFmpeg/tree/0cad0744d7b8346c4100412f72cf338f814862d9
Build https://github.com/FFmpeg-Builds/FFmpeg-Builds/tree/autobuild-2026-12-14-12-45
Run runtime\ffmpeg.exe -buildconf for configure options.
Sharp https://github.com/lovell/sharp/tree/v0.35.6
libvips https://github.com/libvips/libvips/tree/v8.18.8
See runtime and node_modules for licenses and notices.
"@ | Set-Content "$app\README.txt"
$zip = Join-Path $dir 'BooksiteLocal-win-x64.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($app,$zip)
$received = Join-Path $dir 'Extracted playtest'
[IO.Compression.ZipFile]::ExtractToDirectory($zip,$received)
& "$received\runtime\ffmpeg.exe" -hide_banner -version | Select-Object -First 1
if ($LASTEXITCODE) { throw 'Extracted encoder failed' }
$info = [Diagnostics.ProcessStartInfo]::new("$received\BooksiteLocal.exe", '--self-test')
$info.WorkingDirectory = $received
$info.UseShellExecute = $false
$info.WindowStyle = 'Hidden'
$info.RedirectStandardError = $true
$test = [Diagnostics.Process]::Start($info)
try {
  $diagnostics = $test.StandardError.ReadToEndAsync()
  if (!$test.WaitForExit(120000)) { throw 'ERROR Extracted Booksite Local timed out. Check for an active test before retrying.' }
  if ($test.ExitCode -ne 0) {
    $stage = 'no stage reported'
    if ($diagnostics.Wait(3000) -and $diagnostics.Result -cmatch '(?m)^BOOKSITE_TEST_ERROR ([a-z0-9-]+ 0x[A-F0-9]{8})\r?$') { $stage = $Matches[1] }
    throw "ERROR Extracted Booksite Local failed startup at $stage (exit $($test.ExitCode)). Check the extracted package."
  }
} finally { $test.Dispose() }
$hash = (Get-FileHash $zip).Hash.ToLowerInvariant()
"$hash  BooksiteLocal-win-x64.zip" | Set-Content "$dir\SHA256SUMS.txt" -Encoding ascii
Write-Output "Extracted playtest passed for $sha $hash"
