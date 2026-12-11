#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$RepoRoot,
    [Parameter(Mandatory = $true)][string]$ExpectedSourceSha
)

$ErrorActionPreference = 'Stop'
if (!$PSBoundParameters.ContainsKey('RepoRoot')) { $RepoRoot = Join-Path $PSScriptRoot '..' }
$raw = & (Join-Path $PSScriptRoot 'Apply-BooksiteH1.ps1') -RepoRoot $RepoRoot -ExpectedSourceSha $ExpectedSourceSha -Mode verify
$proof = ($raw -join [Environment]::NewLine) | ConvertFrom-Json -ErrorAction Stop
if ($proof.repository -cne 'fengie/heaven_booksite' -or $proof.revision -cne $ExpectedSourceSha -or
    $proof.origin -cne 'https://localhost:14443' -or $proof.health -cne 'ok' -or $proof.anonymousStudio -cne 'denied') {
    throw 'BOOKSITE_H1_READBACK_INVALID'
}
[ordered]@{ host = 'HEAVEN'; status = 'verified'; source_sha = $ExpectedSourceSha; installed_sha = $proof.revision } | ConvertTo-Json -Compress
