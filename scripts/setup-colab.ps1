param(
    [switch]$HeadlessOnly,
    [switch]$DryRun,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$baseDir = Join-Path $env:USERPROFILE ".geminidock\colab-mcp"
$cliVenv = Join-Path $baseDir ".cli-venv"
$mcpVenv = Join-Path $baseDir ".venv"

if ($Uninstall) {
    Write-Host "[setup-colab] Removing $baseDir"
    if (-not $DryRun -and (Test-Path $baseDir)) {
        Remove-Item -Recurse -Force $baseDir
    }
    Write-Host "[setup-colab] Uninstall complete."
    exit 0
}

$uv = Get-Command uv -ErrorAction SilentlyContinue
if (-not $uv) {
    Write-Error "uv is required. Install uv first: irm https://astral.sh/uv/install.ps1 | iex"
    exit 1
}

Write-Host "[setup-colab] Installing headless google-colab-cli into $cliVenv"
if ($DryRun) {
    Write-Host "[setup-colab] DryRun enabled: would create uv venv(s) and install google-colab-cli (and colab-mcp unless -HeadlessOnly)."
    exit 0
}

New-Item -ItemType Directory -Force -Path $baseDir | Out-Null
& uv venv $cliVenv --python 3.13
& uv pip install --python (Join-Path $cliVenv "Scripts\python.exe") google-colab-cli

if (-not $HeadlessOnly) {
    Write-Host "[setup-colab] Installing browser colab-mcp into $mcpVenv"
    & uv venv $mcpVenv --python 3.13
    & uv pip install --python (Join-Path $mcpVenv "Scripts\python.exe") colab-mcp
}

$colabExe = Join-Path $cliVenv "Scripts\colab.exe"
Write-Host "[setup-colab] Done!"
Write-Host "  First-time login (once): `"$colabExe`" whoami"
Write-Host "  MCP bridge entrypoint  : node <repo>/dist/colab-bridge.js"
