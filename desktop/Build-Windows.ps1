[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$ProjectPath = (Join-Path $PSScriptRoot 'HeavenBooksite.Desktop.csproj'),
    [string]$ExpectedBackendSourceSha = $env:BOOKSITE_WINDOWS_BACKEND_SHA,
    [string]$DefaultOrigin = $env:BOOKSITE_WINDOWS_ORIGIN,
    [switch]$RequireDefaultOrigin
)
$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath $ProjectPath).Path
[xml]$metadata = Get-Content -LiteralPath $project -Raw
$assembly = [string]$metadata.Project.PropertyGroup.AssemblyName
$version = [string]$metadata.Project.PropertyGroup.Version
$projectOrigin = [string]$metadata.Project.PropertyGroup.BooksiteDefaultOrigin
if ($assembly -cnotmatch '^[A-Za-z][A-Za-z0-9.-]{0,79}$' -or $version -cnotmatch '^\d+\.\d+\.\d+$') { throw 'Project release identity unavailable.' }
if ($DefaultOrigin -and $projectOrigin -and $DefaultOrigin -cne $projectOrigin) {
    throw 'The build address conflicts with the project address.'
}
if (-not $DefaultOrigin) { $DefaultOrigin = $projectOrigin }
if ($DefaultOrigin) {
    $originUri = $null
    if ($DefaultOrigin -cnotmatch '\Ahttps://(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:.]+\])(?::[0-9]{1,5})?/?\z' -or
        -not [uri]::TryCreate($DefaultOrigin, [UriKind]::Absolute, [ref]$originUri) -or $originUri.Port -lt 1) {
        throw 'Enter a plain HTTPS origin for the build address.'
    }
}
if ($RequireDefaultOrigin -and -not $defaultOrigin) {
    throw 'A Windows release requires a configured Booksite default address.'
}
if ($defaultOrigin -and $ExpectedBackendSourceSha -cnotmatch '^[a-f0-9]{40}$') {
    throw 'A configured default address requires the exact verified Booksite backend source revision.'
}
$root = Split-Path $PSScriptRoot -Parent
$source = & git -C $root rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $source -cnotmatch '^[a-f0-9]{40}$') { throw 'Source revision unavailable.' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
$projectDir = Split-Path -Parent $project
$sdkPin = (Get-Content -LiteralPath (Join-Path $projectDir 'global.json') -Raw | ConvertFrom-Json).sdk
if ($sdkPin.version -cnotmatch '^\d+\.\d+\.\d+$' -or $sdkPin.rollForward -cne 'disable') { throw 'Exact project SDK pin required.' }
$scratch = $null
Push-Location -LiteralPath $projectDir
try {
    $sdk = & dotnet --version
    if ($LASTEXITCODE -ne 0 -or $sdk -cne $sdkPin.version) { throw "Expected .NET SDK $($sdkPin.version); selected $sdk." }
    Write-Host "Selected pinned SDK $sdk."
    if (Test-Path -LiteralPath $output) { throw 'Use a new, empty output directory.' }
    New-Item -ItemType Directory -Path $output | Out-Null
    $scratch = [IO.Directory]::CreateTempSubdirectory('booksite-windows-build-')
    $originProperty = @()
    if ($DefaultOrigin) { $originProperty += "-p:BooksiteDefaultOrigin=$DefaultOrigin" }
    & dotnet publish $project -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true --artifacts-path $scratch.FullName -o $output @originProperty
    if ($LASTEXITCODE -ne 0) { throw 'Windows publish failed.' }
} finally {
    Pop-Location
    if ($null -ne $scratch) {
        $root = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
        $actual = Get-Item -LiteralPath $scratch.FullName -Force
        if (!$actual.PSIsContainer -or $actual.Parent.FullName -ine $root -or
            $actual.Name -cnotlike 'booksite-windows-build-*' -or
            ($actual.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unexpected temporary build directory identity.'
        }
        Remove-Item -LiteralPath $actual.FullName -Recurse -Force
    }
}
$exe = Join-Path $output ($assembly + '.exe')
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Expected EXE missing.' }
$test = Start-Process -FilePath $exe -ArgumentList '--self-test' -WindowStyle Hidden -PassThru
if (-not $test.WaitForExit(60000)) { $test.Kill(); throw 'Packaged desktop self-test timed out.' }
if ($test.ExitCode -ne 0) { throw 'Packaged desktop policy tests failed.' }
if ($defaultOrigin) {
    $probe = Start-Process -FilePath $exe -ArgumentList @('--verify-default-origin', $ExpectedBackendSourceSha) -WindowStyle Hidden -PassThru
    if (-not $probe.WaitForExit(20000)) { $probe.Kill(); throw 'Packaged default address verification timed out.' }
    if ($probe.ExitCode -ne 0) { throw "Packaged default address verification failed (exit $($probe.ExitCode))." }
    Write-Host 'The packaged default address passed HTTPS and exact backend revision verification.'
}
$files = @(Get-ChildItem -LiteralPath $output -File -Recurse | Sort-Object FullName | ForEach-Object {
    [ordered]@{ path = [IO.Path]::GetRelativePath($output, $_.FullName).Replace('\','/'); bytes = $_.Length;
        sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
})
$manifest = [ordered]@{ schema = 'heaven-desktop-candidate/v1'; product = $assembly;
    version = $version; source = $source; architecture = 'win-x64'; packaged_policy_tests = 'passed';
    publication = 'candidate-only'; files = $files }
$manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $output 'candidate-manifest.json') -Encoding utf8
Write-Host 'Packaged EXE policy self-test passed; candidate only.'
