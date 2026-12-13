import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('Windows playtests rotate both links, protect modified and running builds and roll back', {
  skip: process.platform !== 'win32'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-rotation-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const run = spawnSync('pwsh.exe', ['-NoProfile', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    . $env:SCRIPT
    $homeDir = $env:FIXTURE
    $programs = (New-Item -ItemType Directory "$homeDir\menu").FullName
    function New-Trial {
      $name = 'trial-' + [guid]::NewGuid().ToString('N')
      $dir = "$homeDir\$name"
      New-Item -ItemType Directory "$dir\runtime" | Out-Null
      Set-Content "$dir\BooksiteLocal.exe" $name
      Set-Content "$dir\runtime\node.exe" node
      return $name
    }
    function Check-Links($name) {
      $ws = New-Object -ComObject WScript.Shell
      foreach ($title in 'Booksite Local', 'Restore Booksite Local') {
        $link = $ws.CreateShortcut("$programs\$title.lnk")
        if ($link.TargetPath -ne "$homeDir\$name\BooksiteLocal.exe" -or
            $link.Arguments -ne $(if ($title.StartsWith('Restore')) {'--restore'} else {''})) {
          throw "Incorrect shortcut $title"
        }
      }
    }
    $manual = New-Trial
    $a = New-Trial
    Set-Playtest $homeDir $programs $a
    $b = New-Trial
    Set-Playtest $homeDir $programs $b
    Check-Links $b
    Set-Playtest $homeDir $programs -Rollback
    Check-Links $a
    Set-Playtest $homeDir $programs -Rollback
    Check-Links $b
    $c = New-Trial
    Set-Playtest $homeDir $programs $c -Running @($a)
    if (!(Test-Path "$homeDir\$a")) { throw 'Running build removed' }
    Set-Content "$homeDir\$b\runtime\node.exe" changed
    $d = New-Trial
    Set-Playtest $homeDir $programs $d
    if (Test-Path "$homeDir\$a") { throw 'Inactive build retained' }
    if ((Get-Content "$homeDir\$b\runtime\node.exe") -ne 'changed') { throw 'Modified build changed' }
    if (!(Test-Path "$homeDir\$manual")) { throw 'Unregistered folder touched' }
    Set-Content "$homeDir\$c\owner.txt" keep
    $failed = $false
    try { Set-Playtest $homeDir $programs -Rollback } catch { $failed = $true }
    if (!$failed) { throw 'Accepted changed rollback' }
    Check-Links $d
    $e = New-Trial
    Set-Playtest $homeDir $programs $e
    if ((Get-Content "$homeDir\$c\owner.txt") -ne 'keep') { throw 'Removed extra file' }
    Check-Links $e
    # Simulate a stopped installer after the first shortcut save.
    $f = New-Trial
    $path = "$programs\Booksite Local.lnk"
    $before = @{}
    $before[$path] = [Convert]::ToBase64String([IO.File]::ReadAllBytes($path))
    @{to=$f; before=$before} | ConvertTo-Json | Set-Content "$homeDir\switch.json"
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
    $link.TargetPath = "$homeDir\$f\BooksiteLocal.exe"
    $link.Save()
    Set-Playtest $homeDir $programs -Rollback
    Check-Links $d
    if (Test-Path "$homeDir\switch.json") { throw 'Unsettled switch' }
    $junction = Join-Path "$homeDir\$e" 'outside'
    New-Item -ItemType Junction -Path $junction -Target "$homeDir\$manual" | Out-Null
    try {
      Set-Playtest $homeDir $programs $f
      Check-Links $f
      if (!(Test-Path "$homeDir\$e\BooksiteLocal.exe") -or !(Test-Path "$homeDir\$manual\runtime\node.exe")) {
        throw 'Redirected content changed'
      }
    } finally { [IO.Directory]::Delete($junction) }
  `], { encoding: 'utf8', env: { ...process.env, FIXTURE: root,
    SCRIPT: fileURLToPath(new URL('../local-app/Playtest.ps1', import.meta.url)) } });
  assert.equal(run.status, 0, run.stderr + run.stdout);
});
