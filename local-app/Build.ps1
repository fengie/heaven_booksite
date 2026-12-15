[CmdletBinding(DefaultParameterSetName='Package')]
param(
  [Parameter(Mandatory, ParameterSetName='Package')][string]$Output,
  [Parameter(ParameterSetName='Package')][switch]$VerifyStartup,
  [Parameter(Mandatory, ParameterSetName='Check')][switch]$TestOnly
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
if ($PSCmdlet.ParameterSetName -eq 'Check' -and !$TestOnly) { throw 'Specify -TestOnly.' }
if (!$TestOnly) {
  $target = [IO.Path]::GetFullPath($Output).TrimEnd([char[]]'\/')
  if (Test-Path -LiteralPath $target) { throw 'Choose an unused output directory.' }
}
$project = Join-Path $PSScriptRoot 'BooksiteLocal.csproj'
$node = (Get-Command node.exe).Source
if ((& $node -p "Number(process.versions.node.split('.')[0]) >= 22 && process.arch === 'x64'") -ne 'true') { throw 'Use 64-bit Node 22 or newer.' }
$encoder = (Get-Command ffmpeg.exe -ErrorAction Stop).Source
# Keep the staged package on the destination volume for a single non-overwriting rename.
$tempRoot = if ($TestOnly) { (Get-Item -LiteralPath $env:TEMP).FullName }
            else { [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)).FullName }
$probeRunning = $false
$leaf = 'BooksiteBuild-' + [guid]::NewGuid()
$build = (New-Item -ItemType Directory -Path (Join-Path $tempRoot $leaf)).FullName
try {
  $dest = Join-Path $build 'trial'
  dotnet publish $project -c Release --artifacts-path $build --output $dest -p:NuGetAudit=false
  if ($LASTEXITCODE) { throw 'Desktop build failed.' }
  $runtime = Join-Path $dest 'runtime'
  New-Item -ItemType Directory -Path "$runtime\local-app","$runtime\node_modules" | Out-Null
  Copy-Item -LiteralPath $node -Destination "$runtime\node.exe"
  Copy-Item -LiteralPath $encoder -Destination "$runtime\ffmpeg.exe"
  foreach ($module in 'local.mjs','drive.mjs','video.mjs') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $module) -Destination "$runtime\local-app"
  }
  foreach ($name in 'server.mjs','store.mjs','profile.mjs','community.mjs','sign-in-limit.mjs','view.mjs','cover-design.mjs','chapter-design.mjs','chapter-differences.mjs','manuscript-import.mjs','design-variants.mjs','site.css','site.js','app.webmanifest','app-icon-180.png','app-icon-192.png','app-icon-512.png','newsreader-16pt-regular.woff2','Newsreader-OFL.txt','document-sources') {
    Copy-Item -LiteralPath (Join-Path $repo $name) -Destination $runtime -Recurse
  }
  foreach ($name in 'sharp','@img','detect-libc','semver','@emnapi','tslib') {
    $path = Join-Path $repo "node_modules\$name"
    if (Test-Path -LiteralPath $path) { Copy-Item -LiteralPath $path -Destination "$runtime\node_modules" -Recurse }
  }
  Push-Location $runtime
  try {
    & "$runtime\node.exe" --input-type=module -e "import 'sharp'; import './local-app/local.mjs'"
    if ($LASTEXITCODE) { throw 'Runtime validation failed. Install locked dependencies first.' }
  } finally { Pop-Location }
  $exe = Join-Path $dest 'BooksiteLocal.exe'
  if ($TestOnly -or $VerifyStartup) {
    # Keep the test WebView profile and library in this invocation's scratch space.
    $info = [Diagnostics.ProcessStartInfo]::new($exe, '--self-test')
    $info.UseShellExecute = $false
    $info.RedirectStandardError = $true
    $info.WorkingDirectory = $dest
    $info.WindowStyle = 'Hidden'
    $info.EnvironmentVariables['TEMP'] = $build
    $info.EnvironmentVariables['TMP'] = $build
    # A standalone self-test must clean only its own library, even beside an older check.
    $neighbor = New-Item -ItemType Directory -Path (Join-Path $build 'booksite-check-sentinel')
    $marker = Join-Path $neighbor.FullName 'keep.txt'
    [IO.File]::WriteAllText($marker, $leaf)
    $check = [Diagnostics.Process]::Start($info)
    try {
      $diagnostics = $check.StandardError.ReadToEndAsync()
      if (!$check.WaitForExit(120000)) {
        $probeRunning = $true
        throw "Startup check timed out. Existing installation unchanged. Retained active staging folder $build."
      }
      if ($check.ExitCode -ne 0) {
        $stage = 'no stage reported'
        if ($diagnostics.Wait(3000) -and $diagnostics.Result -cmatch '(?m)^BOOKSITE_TEST_ERROR ([a-z0-9-]+ 0x[A-F0-9]{8})\r?$') { $stage = $Matches[1] }
        throw "Packaged self-test failed. ERROR $stage (exit $($check.ExitCode)). Check this step before retrying."
      }
    } finally { $check.Dispose() }
    if ([IO.File]::ReadAllText($marker) -ne $leaf) { throw 'Self-test changed an unrelated directory.' }
    $left = @(Get-ChildItem -LiteralPath $build -Directory -Force -Filter 'booksite-check-*')
    if ($left.Count -ne 1 -or $left[0].FullName -ne $neighbor.FullName) {
      throw 'Self-test left a temporary library or browser profile behind.'
    }
  }
  if (!$TestOnly) {
    [IO.Directory]::Move($dest, $target)
    Write-Output (Join-Path $target 'BooksiteLocal.exe')
    return
  }

  # Exercise the packaged server and native transfer code together without
  # adding test entry points or files to the distributable app.
  $suite = Join-Path $runtime 'test'
  dotnet build "$repo\test\restore\RestoreProbe.csproj" -c Release --artifacts-path "$build\probe" -o $suite -p:NuGetAudit=false
  if ($LASTEXITCODE) { throw 'Restore probe build failed.' }
  Copy-Item -LiteralPath "$repo\test\local-library.test.mjs" -Destination $suite
  $runner = [Diagnostics.ProcessStartInfo]::new("$runtime\node.exe", '--test test/local-library.test.mjs')
  $runner.WorkingDirectory = $runtime
  $runner.UseShellExecute = $false
  $runner.WindowStyle = 'Hidden'
  $runner.EnvironmentVariables['TEMP'] = $build
  $runner.EnvironmentVariables['TMP'] = $build
  $runner.EnvironmentVariables['BOOKSITE_TEST_RESTORE'] = '1'
  $runner.EnvironmentVariables.Remove('BOOKSITE_TEST_INK')
  $cycle = [Diagnostics.Process]::Start($runner)
  try {
    $cycle.WaitForExit()
    if ($cycle.ExitCode -ne 0 -or !(Test-Path -LiteralPath (Join-Path $suite 'restore.ok') -PathType Leaf)) { throw 'Packaged restore cycle failed.' }
  } finally { $cycle.Dispose() }
  Write-Output 'Booksite Local self-test passed.'
} finally {
  # Never remove a caller's output, a previous build or a redirected directory.
  if ($build -ne (Join-Path $tempRoot $leaf)) { throw 'Unexpected scratch path.' }
  for ($attempt = 0; !$probeRunning -and $attempt -lt 10; $attempt++) {
    if (!(Test-Path -LiteralPath $build)) { break }
    if ((Get-Item -LiteralPath $build -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw 'Redirected scratch directory.'
    }
    try {
      [IO.Directory]::Delete($build, $true)
      break
    } catch [IO.IOException] {
      if ($attempt -eq 9) { throw }
      Start-Sleep -Milliseconds 300
    }
  }
}
