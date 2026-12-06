[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$project = Join-Path $PSScriptRoot 'HeavenBooksite.Desktop.csproj'
$root = Split-Path $PSScriptRoot -Parent
$source = & git -C $root rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $source -cnotmatch '^[a-f0-9]{40}$') { throw 'Source revision unavailable.' }
$sdk = & dotnet --version
if ($LASTEXITCODE -ne 0 -or $sdk -ne '10.0.401') { throw 'Expected .NET SDK 10.0.401.' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'Use a new, empty output directory.' }
New-Item -ItemType Directory -Path $output | Out-Null
& dotnet publish $project -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o $output
if ($LASTEXITCODE -ne 0) { throw 'Windows publish failed.' }
$exe = Join-Path $output 'HeavenBooksite.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Expected EXE missing.' }
$test = Start-Process -FilePath $exe -ArgumentList '--self-test' -Wait -PassThru
if ($test.ExitCode -ne 0) { throw 'Packaged desktop policy tests failed.' }
$files = @(Get-ChildItem -LiteralPath $output -File -Recurse | Sort-Object FullName | ForEach-Object {
    [ordered]@{ path = [IO.Path]::GetRelativePath($output, $_.FullName).Replace('\','/'); bytes = $_.Length;
        sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
})
$manifest = [ordered]@{ schema = 'heaven-desktop-candidate/v1'; product = 'HeavenBooksite';
    version = '0.1.0'; source = $source; architecture = 'win-x64'; packaged_policy_tests = 'passed';
    publication = 'candidate-only'; files = $files }
$manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $output 'candidate-manifest.json') -Encoding utf8
Write-Host 'Packaged EXE policy self-test passed; candidate only.'
