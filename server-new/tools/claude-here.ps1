# Open AGENTOVIX ready to work in a folder (default: the current folder).
# Starts the server first if it is not running. Used by the Explorer "Ask Claude here" menu and claude-here.cmd.
param(
  [string]$Path = (Get-Location).ProviderPath,
  [switch]$PrintUrl   # print the URL instead of opening the browser (for testing)
)
$ErrorActionPreference = 'Stop'
$port = if ($env:CC_PORT) { $env:CC_PORT } else { 4427 }
$base = "http://127.0.0.1:$port"

$full = (Resolve-Path -LiteralPath $Path).ProviderPath
if (Test-Path -LiteralPath $full -PathType Leaf) { $full = Split-Path -Parent $full }

function Test-Up { try { Invoke-WebRequest "$base/api/config" -UseBasicParsing -TimeoutSec 2 | Out-Null; $true } catch { $false } }
if (-not (Test-Up)) {
  $server = Split-Path -Parent $PSScriptRoot
  Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $server -WindowStyle Minimized
  for ($i = 0; $i -lt 40 -and -not (Test-Up); $i++) { Start-Sleep -Milliseconds 500 }
  if (-not (Test-Up)) { throw "AGENTOVIX did not start on $base. Run 'npm start' in $server to see why." }
}
$url = "$base/#/new?path=$([uri]::EscapeDataString($full))"
if ($PrintUrl) { $url } else { Start-Process $url }
