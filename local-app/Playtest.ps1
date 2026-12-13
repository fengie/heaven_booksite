# Installed playtests are disposable only while every packaged byte still matches.
function Get-PlaytestFiles($Folder) {
  $item = Get-Item -LiteralPath $Folder -Force
  if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected an ordinary build folder.'
  }
  foreach ($child in Get-ChildItem -LiteralPath $Folder -Force) {
    if ($child.LinkType -or ($child.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Linked build content.'
    }
    if ($child.PSIsContainer) { Get-PlaytestFiles $child.FullName }
    $child
  }
}

function Get-PlaytestDigest($Folder, $Items = @(Get-PlaytestFiles $Folder)) {
  $rows = foreach ($item in $Items) {
    $key = $item.FullName.Substring($Folder.Length + 1)
    $hash = if ($item.PSIsContainer) { 'directory' } else {
      if (Get-Item -LiteralPath $item.FullName -Stream * | Where-Object Stream -ne ':$DATA') {
        throw 'Additional file stream.'
      }
      (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
    }
    "$hash $key"
  }
  if (!(Test-Path -LiteralPath "$Folder\BooksiteLocal.exe" -PathType Leaf)) { throw 'Launcher missing.' }
  [array]::Sort($rows, [StringComparer]::Ordinal)
  [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes(($rows -join "\n"))))
}

function Set-Playtest($Root, $Programs, $Candidate, [switch]$Rollback, [string[]]$Running = @()) {
  $ErrorActionPreference = 'Stop'
  $ledger = "$Root\playtests.json"
  $ws = New-Object -ComObject WScript.Shell
  $links = @{"$Programs\Booksite Local.lnk" = ''; "$Programs\Restore Booksite Local.lnk" = '--restore'}
  $state = @{ current = $null; previous = $null; retired = @() }
  if (Test-Path -LiteralPath $ledger) {
    if ((Get-Item -LiteralPath $ledger -Force).LinkType) { throw 'Linked state file.' }
    $state = Get-Content -Raw -LiteralPath $ledger | ConvertFrom-Json -AsHashtable
  }
  # Recover a process interruption between shortcut writes and ledger commit.
  $journal = "$Root\switch.json"
  if (Test-Path -LiteralPath $journal) {
    if ((Get-Item -LiteralPath $journal -Force).LinkType) { throw 'Linked recovery record.' }
    $intent = Get-Content -Raw -LiteralPath $journal | ConvertFrom-Json -AsHashtable
    if ($state.current.name -ne $intent.to) {
      if ($intent.to -cnotmatch '^(trial-[a-f0-9]{32}|local-[a-f0-9]{12})$') { throw 'Invalid install recovery record.' }
      foreach ($path in $links.Keys) {
        if (!(Test-Path -LiteralPath $path)) { continue }
        if ((Get-Item -LiteralPath $path -Force).LinkType) { throw 'Linked shortcut.' }
        $link = $ws.CreateShortcut($path)
        if ($link.TargetPath -ne "$Root\$($intent.to)\BooksiteLocal.exe" -or $link.Arguments -ne $links[$path]) { continue }
        if ($intent.before.ContainsKey($path)) {
          [IO.File]::WriteAllBytes($path, [Convert]::FromBase64String($intent.before[$path]))
        } else { [IO.File]::Delete($path) }
      }
    }
    [IO.File]::Delete($journal)
  }
  $backups = @{}
  foreach ($path in $links.Keys) {
    if (!(Test-Path -LiteralPath $path)) {
      if ($state.current) { throw 'Missing existing shortcut.' }
      continue
    }
    if ((Get-Item -LiteralPath $path -Force).LinkType) { throw 'Linked shortcut.' }
    $link = $ws.CreateShortcut($path)
    $name = Split-Path (Split-Path $link.TargetPath) -Leaf
    if ($link.TargetPath -ne "$Root\$name\BooksiteLocal.exe" -or $link.Arguments -ne $links[$path]) {
      throw 'Unexpected shortcut target.'
    }
    if (!$state.current -and $name -cmatch '^local-[a-f0-9]{12}$') {
      # Existing unmanaged install can be a rollback target, never a cleanup candidate.
      $state.current = @{name=$name; hash=(Get-PlaytestDigest "$Root\$name")}
    }
    if ($name -ne $state.current.name) { throw 'Shortcut and recorded install differ.' }
    $backups[$path] = [Convert]::ToBase64String([IO.File]::ReadAllBytes($path))
  }
  if ($backups.Count -eq 1) { throw 'Incomplete shortcut pair.' }
  if ($state.current -and ($state.current.name -cnotmatch '^(local-[a-f0-9]{12}|trial-[a-f0-9]{32})$' -or
      (Get-PlaytestDigest "$Root\$($state.current.name)") -ne $state.current.hash)) {
    throw 'Current installation changed. Preserve it for review.'
  }
  if ($Rollback) {
    $next = $state.previous
    if (!$next -or $next.name -cnotmatch '^(local-[a-f0-9]{12}|trial-[a-f0-9]{32})$' -or
        (Get-PlaytestDigest "$Root\$($next.name)") -ne $next.hash) { throw 'No intact previous installation.' }
  } else {
    if ($Candidate -cnotmatch '^trial-[a-f0-9]{32}$') { throw 'Invalid build name.' }
    $next = @{name=$Candidate; hash=(Get-PlaytestDigest "$Root\$Candidate")}
    if ($state.previous.name -cmatch '^trial-[a-f0-9]{32}$') { $state.retired += $state.previous }
  }
  $state.previous = $state.current
  $state.current = $next
  $target = "$Root\$($next.name)\BooksiteLocal.exe"
  function Save-PlaytestState {
    $temp = "$ledger.$([guid]::NewGuid()).tmp"
    [IO.File]::WriteAllText($temp, ($state | ConvertTo-Json -Depth 5))
    [IO.File]::Move($temp, $ledger, $true)
  }
  $intent = @{to=$next.name; before=$backups}
  $stage = "$journal.$([guid]::NewGuid()).tmp"
  [IO.File]::WriteAllText($stage, ($intent | ConvertTo-Json))
  [IO.File]::Move($stage, $journal)
  try {
    foreach ($path in $links.Keys) {
      $link = $ws.CreateShortcut($path)
      $link.TargetPath = $target
      $link.WorkingDirectory = Split-Path $target
      $link.Arguments = $links[$path]
      $link.IconLocation = "$target,0"
      $link.Save()
      $check = $ws.CreateShortcut($path)
      if ($check.TargetPath -ne $target -or $check.Arguments -ne $links[$path]) { throw 'Shortcut failed readback.' }
    }
    Save-PlaytestState
  } catch {
    foreach ($path in $links.Keys) {
      if ($backups.ContainsKey($path)) { [IO.File]::WriteAllBytes($path, [Convert]::FromBase64String($backups[$path])) }
      elseif (Test-Path -LiteralPath $path) { [IO.File]::Delete($path) }
    }
    throw
  }
  [IO.File]::Delete($journal)
  if (!$state.retired.Count) { return $target }
  $pending = foreach ($old in $state.retired) {
    $name = $old.name
    if ($name -cnotmatch '^trial-[a-f0-9]{32}$' -or $name -in @($next.name,$state.previous.name)) { continue }
    $folder = "$Root\$name"
    if ($name -in $Running) { $old; continue }
    try {
      $quarantine = "$Root\retiring-$name"
      if (!(Test-Path -LiteralPath $folder)) {
        if (!(Test-Path -LiteralPath $quarantine)) { continue }
        if ((Get-Item -LiteralPath $quarantine -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected quarantine.' }
        [IO.Directory]::Move($quarantine, $folder)
      }
      if ((Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected folder.' }
      $original = $folder
      $folder = $quarantine
      [IO.Directory]::Move($original, $folder)
      try {
        $items = @(Get-PlaytestFiles $folder)
        if ((Get-PlaytestDigest $folder $items) -ne $old.hash) { throw 'Build changed.' }
      } catch {
        [IO.Directory]::Move($folder, $original)
        throw
      }
      # Never recurse over new entries. A new file makes directory removal fail closed.
      foreach ($item in $items) {
        if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName) }
        else { [IO.File]::Delete($item.FullName) }
      }
      [IO.Directory]::Delete($folder)
    } catch {
      Write-Warning "Retained $name for review. $_"
      $old
    }
  }
  $state.retired = @($pending | Where-Object { $_ })
  Save-PlaytestState
  $target
}
