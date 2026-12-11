#requires -Version 5.1
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$ListenAddress,
    [Parameter(Mandatory)][string[]]$ClientAddress,
    [string]$CaddyPath = (Join-Path $env:LOCALAPPDATA 'Heaven\BooksiteLan\caddy.exe'),
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'
if ($env:COMPUTERNAME -cne 'HEAVEN') { throw 'Run this on H1.' }

function Get-PrivateAddressNumber([string]$Value) {
    $address = $null
    if (-not [Net.IPAddress]::TryParse($Value, [ref]$address) -or
        $address.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or $address.ToString() -cne $Value) {
        throw 'Use an exact IPv4 address in dotted decimal form.'
    }
    $bytes = $address.GetAddressBytes()
    if ($bytes[0] -ne 10 -and -not ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -and
        -not ($bytes[0] -eq 192 -and $bytes[1] -eq 168)) {
        throw 'Use a private LAN address.'
    }
    [Array]::Reverse($bytes)
    return [BitConverter]::ToUInt32($bytes, 0)
}

$listen = Get-PrivateAddressNumber $ListenAddress
$interface = @(Get-NetIPAddress -AddressFamily IPv4 -IPAddress $ListenAddress -AddressState Preferred)
if ($interface.Count -ne 1 -or $interface[0].PrefixLength -notin (1..30) -or
    (Get-NetConnectionProfile -InterfaceIndex $interface[0].InterfaceIndex).NetworkCategory -ne 'Private') {
    throw 'The H1 listener must be on one active private LAN interface.'
}
$clients = @($ClientAddress | Sort-Object -Unique)
if (-not $clients.Count) { throw 'Specify at least one receiving-device IP.' }
$mask = [uint32]::MaxValue -shl (32 - $interface[0].PrefixLength)
$network = $listen -band $mask
$broadcast = $network -bor (-bnot $mask)
foreach ($client in $clients) {
    $number = Get-PrivateAddressNumber $client
    if (($number -band $mask) -ne $network -or $number -in @($network, $broadcast, $listen)) {
        throw 'Each receiving device must have its own unicast address on the same private LAN.'
    }
}

$program = Get-Item -LiteralPath $CaddyPath
if ($program.PSIsContainer -or $program.Name -ine 'caddy.exe' -or
    $program.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Supply the verified Caddy executable.' }
$rule = @{
    Name = 'HeavenBooksite-Lan-HTTPS'
    DisplayName = 'Heaven Booksite private LAN HTTPS'
    Program = $program.FullName
    InterfaceAlias = $interface[0].InterfaceAlias
    LocalAddress = $ListenAddress
    RemoteAddress = $clients
    Protocol = 'TCP'
    LocalPort = 443
    Profile = 'Private'
    Direction = 'Inbound'
    Action = 'Allow'
    Enabled = 'True'
    EdgeTraversalPolicy = 'Block'
}
if (-not $Apply) {
    $rule | ConvertTo-Json -Compress
    return
}
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Windows administrator access is required to enable this firewall rule.'
}

function Test-ExactRule($Stored) {
    if (@($Stored).Count -ne 1 -or -not $Stored) { return $false }
    $addresses = $Stored | Get-NetFirewallAddressFilter
    $port = $Stored | Get-NetFirewallPortFilter
    $application = $Stored | Get-NetFirewallApplicationFilter
    $boundInterface = $Stored | Get-NetFirewallInterfaceFilter
    return $Stored.Enabled -eq 'True' -and $Stored.Profile -eq 'Private' -and $Stored.Direction -eq 'Inbound' -and
        $Stored.Action -eq 'Allow' -and $Stored.EdgeTraversalPolicy -eq 'Block' -and
        (@($addresses.LocalAddress) -join ',') -eq $ListenAddress -and
        (@($addresses.RemoteAddress | Sort-Object) -join ',') -eq ($clients -join ',') -and
        $port.Protocol -eq 'TCP' -and (@($port.LocalPort) -join ',') -eq '443' -and
        $application.Program -ieq $program.FullName -and
        (@($boundInterface.InterfaceAlias) -join ',') -eq $rule.InterfaceAlias
}

$existing = Get-NetFirewallRule -PolicyStore PersistentStore -Name $rule.Name -ErrorAction SilentlyContinue
if ($existing -and -not (Test-ExactRule $existing)) {
    throw 'The existing Booksite firewall rule has a different scope. Review it before changing LAN access.'
}
if (-not $existing -and $PSCmdlet.ShouldProcess($rule.Name, 'Allow Booksite HTTPS from the exact LAN clients')) {
    New-NetFirewallRule @rule -PolicyStore PersistentStore | Out-Null
}
if ($WhatIfPreference) { return }
$active = Get-NetFirewallRule -PolicyStore ActiveStore -Name $rule.Name -ErrorAction SilentlyContinue
if (-not (Test-ExactRule $active)) { throw 'Windows did not report the expected effective Booksite rule.' }
$rule.Status = 'active'
$rule | ConvertTo-Json -Compress
