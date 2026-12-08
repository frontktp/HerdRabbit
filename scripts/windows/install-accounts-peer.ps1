# Opens this Windows PC's AI accounts to one other PC's HerdRabbit page
# (Connect PC), and keeps it open across sign-outs and restarts.
#
#   powershell -ExecutionPolicy Bypass -File scripts\windows\install-accounts-peer.ps1 -AllowFrom <hub tailnet IP>
#
# Run it in an administrator PowerShell. It:
#   1. adds a Windows Firewall rule: TCP <Port> in, from -AllowFrom only;
#   2. registers the scheduled task "HerdRabbit accounts peer", started at boot
#      and at sign-in, without a window or a stored password (S4U);
#   3. starts it, listening on this PC's Tailscale address only.
# -Herdr also serves this PC's Herdr sessions (workspaces, tabs, terminals):
# the allowed PC's page can then run commands here.
# -Uninstall removes the task and the rule.

param(
  [string[]]$AllowFrom,
  [int]$Port = 38788,
  [string]$TailnetIp,
  [string]$TailnetName,
  [switch]$Herdr,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$TaskName = 'HerdRabbit accounts peer'
$RuleName = 'HerdRabbit accounts peer'

# Ending the task leaves node running, so the peer itself is stopped too.
function Stop-AccountsPeer {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*accounts-peer.mjs*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Run this in an administrator PowerShell.' }

if ($Uninstall) {
  Stop-AccountsPeer
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  "Removed the task and the firewall rule."
  return
}

if (-not $AllowFrom) { throw '-AllowFrom is required: the tailnet IP of the PC whose HerdRabbit page connects here.' }
if (-not $TailnetIp) {
  $TailnetIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.InterfaceAlias -like '*Tailscale*' } | Select-Object -First 1).IPAddress
}
if (-not $TailnetIp) { throw 'No Tailscale address found. Is Tailscale running? Or pass -TailnetIp.' }

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$node = (Get-Command node -ErrorAction Stop).Source
$arguments = @('"' + (Join-Path $repo 'bin\accounts-peer.mjs') + '"', '--host', $TailnetIp, '--port', $Port, '--allow', ($AllowFrom -join ','))
if ($TailnetName) { $arguments += @('--name', $TailnetName) }
if ($Herdr) {
  if (-not (Get-Command herdr -ErrorAction SilentlyContinue)) { throw 'herdr is not installed (or not on PATH). Install Herdr for Windows first.' }
  $arguments += '--herdr'
}

if (-not (Test-Path (Join-Path $repo 'node_modules'))) {
  Push-Location $repo
  try { npm install --omit=dev --no-audit --no-fund } finally { Pop-Location }
}

Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Protocol TCP -LocalPort $Port `
  -RemoteAddress $AllowFrom -Action Allow -Profile Any | Out-Null

$action = New-ScheduledTaskAction -Execute $node -Argument ($arguments -join ' ') -WorkingDirectory $repo
$triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME))
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Stop-AccountsPeer
# the old copy lets go of the port a moment after it is stopped; starting the
# new one before that ends it at once (address in use)
foreach ($i in 1..20) {
  if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 500
}
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
$listening = $null
foreach ($i in 1..20) {
  $listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if ($listening) { break }
  Start-Sleep -Milliseconds 500
}
if ($listening) {
  "Listening on http://${TailnetIp}:$Port, allowed from $($AllowFrom -join ', ')."
  "On that PC's HerdRabbit page: this PC's row ... -> Connect PC... -> http://${TailnetIp}:$Port"
} else {
  "The task started but nothing listens on $Port yet. Run it by hand to see why:"
  "  node $($arguments -join ' ')"
}
