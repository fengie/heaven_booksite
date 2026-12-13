#requires -Version 7.3
[CmdletBinding()]
param([switch]$Rollback)

$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Booksite Local requires Windows.' }
. "$PSScriptRoot\Playtest.ps1"
$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Heaven\BooksiteLocalApp'
$programs = [Environment]::GetFolderPath('Programs')
foreach ($folder in @((Split-Path $root),$root,$programs)) {
  if ([IO.Directory]::CreateDirectory($folder).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Redirected installation folder.'
  }
}
$lockPath = "$root\playtest.lock"
if ((Get-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue).LinkType) { throw 'Linked install lock.' }
$lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
try {
  if (!$Rollback) {
    $candidate = 'trial-' + [guid]::NewGuid().ToString('N')
    & "$PSScriptRoot\Build.ps1" -Output "$root\$candidate" | Out-Host
    $exe = "$root\$candidate\BooksiteLocal.exe"
    $probe = Start-Process -FilePath $exe -WorkingDirectory "$root\$candidate" -ArgumentList '--self-test' -PassThru -WindowStyle Hidden
    try {
      if (!$probe.WaitForExit(120000) -or $probe.ExitCode -ne 0) {
        throw 'Playtest did not confirm startup. Current shortcuts are unchanged.'
      }
    } finally { $probe.Dispose() }
  }
  $running = foreach ($process in Get-CimInstance Win32_Process) {
    if ($process.ExecutablePath -and $process.ExecutablePath.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) {
      $process.ExecutablePath.Substring($root.Length + 1).Split('\')[0]
    } elseif ($process.Name -eq 'BooksiteLocal.exe' -and !$process.ExecutablePath) {
      throw 'Cannot identify a running playtest. Preserving installed builds.'
    }
  }
  Set-Playtest -Root $root -Programs $programs -Candidate $candidate -Rollback:$Rollback -Running @($running)
} finally { $lock.Dispose() }
