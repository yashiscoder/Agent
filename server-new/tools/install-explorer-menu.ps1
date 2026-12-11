# Adds "Ask Claude here" to the Explorer right-click menu for folders (current user only, no admin needed).
# -AddToPath also lets you type "claude-here" in any terminal. Undo with uninstall-explorer-menu.ps1.
param([switch]$AddToPath)
$ErrorActionPreference = 'Stop'
$ps1 = Join-Path $PSScriptRoot 'claude-here.ps1'
$command = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ps1`" `"%V`""
$keys = @(
  'HKCU:\Software\Classes\Directory\shell\ClaudeCentralized',            # right-click a folder
  'HKCU:\Software\Classes\Directory\Background\shell\ClaudeCentralized'  # right-click inside an open folder
)
foreach ($key in $keys) {
  New-Item -Path "$key\command" -Force | Out-Null
  Set-Item -Path $key -Value 'Ask Claude here'
  Set-ItemProperty -Path $key -Name 'Icon' -Value 'imageres.dll,-5323'
  Set-Item -Path "$key\command" -Value $command
}
Write-Host "Added 'Ask Claude here' to the folder right-click menu (Windows 11: under 'Show more options')."
if ($AddToPath) {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($userPath -split ';') -notcontains $PSScriptRoot) {
    [Environment]::SetEnvironmentVariable('Path', ($userPath.TrimEnd(';') + ';' + $PSScriptRoot), 'User')
    Write-Host "Added $PSScriptRoot to your PATH: open a new terminal and type 'claude-here'."
  }
}
