#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$RepoRoot,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$ExpectedSourceSha,
    [ValidateSet('apply', 'verify')][string]$Mode = 'apply'
)

$ErrorActionPreference = 'Stop'
if ([Environment]::MachineName -ine 'HEAVEN') { throw 'BOOKSITE_HEAVEN1_REQUIRED' }
$checkout = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (!$PSBoundParameters.ContainsKey('RepoRoot')) { $RepoRoot = $checkout }
$root = (Resolve-Path -LiteralPath $RepoRoot).Path
if ($root -ine $checkout) { throw 'BOOKSITE_WRONG_CHECKOUT' }
$head = & git.exe --no-replace-objects -C $root rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $head -cne $ExpectedSourceSha) { throw 'BOOKSITE_CHECKOUT_SOURCE_MISMATCH' }
$changes = & git.exe --no-replace-objects -C $root status --porcelain --untracked-files=no
if ($LASTEXITCODE -ne 0 -or $changes) { throw 'BOOKSITE_CHECKOUT_DIRTY' }

& wsl.exe --distribution Ubuntu --cd $root --exec /usr/bin/env -u BASH_ENV /bin/bash scripts/h1-runtime.sh $Mode $ExpectedSourceSha
if ($LASTEXITCODE -ne 0) { throw 'BOOKSITE_H1_RUNTIME_UNVERIFIED' }
