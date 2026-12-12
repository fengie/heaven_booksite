param([Parameter(Mandatory)][string]$Output)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
$dest = [IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $dest) { throw 'Choose an unused output directory.' }
$build = Join-Path $env:TEMP ('BooksiteBuild-' + [guid]::NewGuid())
$project = Join-Path $PSScriptRoot 'BooksiteLocal.csproj'
$node = (Get-Command node.exe).Source
if ((& $node -p "Number(process.versions.node.split('.')[0]) >= 22 && process.arch === 'x64'") -ne 'true') { throw 'Use 64-bit Node 22 or newer.' }
dotnet publish $project -c Release --artifacts-path $build --output $dest -p:NuGetAudit=false
if ($LASTEXITCODE) { throw 'Desktop build failed.' }
$runtime = Join-Path $dest 'runtime'
New-Item -ItemType Directory -Path "$runtime\local-app","$runtime\node_modules" | Out-Null
Copy-Item -LiteralPath $node -Destination "$runtime\node.exe"
$encoder = (Get-Command ffmpeg.exe -ErrorAction Stop).Source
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
Write-Output (Join-Path $dest 'BooksiteLocal.exe')
