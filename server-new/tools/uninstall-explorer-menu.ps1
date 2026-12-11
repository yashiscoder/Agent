# Removes the "Ask Claude here" menu and the PATH entry added by install-explorer-menu.ps1.
foreach ($key in 'HKCU:\Software\Classes\Directory\shell\ClaudeCentralized', 'HKCU:\Software\Classes\Directory\Background\shell\ClaudeCentralized') {
  if (Test-Path $key) { Remove-Item -Path $key -Recurse -Force }
}
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = $userPath -split ';' | Where-Object { $_ -and $_ -ne $PSScriptRoot }
[Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')
Write-Host "Removed 'Ask Claude here' and the PATH entry."
