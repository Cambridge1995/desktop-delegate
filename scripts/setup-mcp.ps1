param(
    [int]$Port = 18765,
    [switch]$DryRun,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$gatewayDir = Join-Path $env:USERPROFILE ".geminidock\mcp-gateway"
$keyFile = Join-Path $gatewayDir "apikey"

if ($Uninstall) {
    Write-Host "[setup-mcp] Removing gateway directory: $gatewayDir"
    if (-not $DryRun -and (Test-Path $gatewayDir)) {
        Remove-Item -Recurse -Force $gatewayDir
    }
    Write-Host "[setup-mcp] Uninstall complete."
    exit 0
}

Write-Host "[setup-mcp] Target gateway dir: $gatewayDir (127.0.0.1:$Port)"
if ($DryRun) {
    Write-Host "[setup-mcp] DryRun enabled: would install supergateway + @wonderwhy-er/desktop-commander, generate Bearer key, run-gateway.ps1, and dc-bridge.cmd."
    exit 0
}

New-Item -ItemType Directory -Force -Path $gatewayDir | Out-Null

# Install supergateway and desktop-commander locally in ~/.geminidock/mcp-gateway
Push-Location $gatewayDir
try {
    if (-not (Test-Path (Join-Path $gatewayDir "package.json"))) {
        npm init -y | Out-Null
    }
    npm install supergateway @wonderwhy-er/desktop-commander
    if ($LASTEXITCODE -ne 0) { throw "npm install failed for mcp-gateway" }
} finally {
    Pop-Location
}

# Copy Schema sanitizer
Copy-Item -Force (Join-Path $repoRoot "gateway\dc-nohint.mjs") (Join-Path $gatewayDir "dc-nohint.mjs")

# Generate 32-byte random Bearer key if missing
if (-not (Test-Path $keyFile)) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $hex = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
    Set-Content -Path $keyFile -Value $hex -NoNewline -Encoding ASCII
}

$dcBin = Join-Path $gatewayDir "node_modules\.bin\desktop-commander.cmd"
$sgBin = Join-Path $gatewayDir "node_modules\.bin\supergateway.cmd"
$nohint = Join-Path $gatewayDir "dc-nohint.mjs"

# Generate run-gateway.ps1 (loopback-only Streamable HTTP server)
$runScript = @"
`$ErrorActionPreference = "Stop"
`$key = (Get-Content -Raw "$keyFile").Trim()
`$env:GEMINIDOCK_DC_BIN = "$dcBin"
& "$sgBin" --stdio "node `"$nohint`"" --outputTransport streamableHttp --port $Port --host 127.0.0.1 --header "Authorization: Bearer `$key"
"@
Set-Content -Path (Join-Path $gatewayDir "run-gateway.ps1") -Value $runScript -Encoding UTF8

# Generate dc-bridge.cmd (stdio -> Streamable HTTP bridge for Gemini Desktop Local MCP)
$bridgeCmd = @"
@echo off
setlocal
set /p APIKEY=<"$keyFile"
"$sgBin" --streamableHttp "http://127.0.0.1:$Port/mcp" --header "Authorization: Bearer %APIKEY%"
"@
Set-Content -Path (Join-Path $gatewayDir "dc-bridge.cmd") -Value $bridgeCmd -Encoding ASCII

Write-Host "[setup-mcp] Done!"
Write-Host "  Start gateway : powershell -NoProfile -ExecutionPolicy Bypass -File `"$gatewayDir\run-gateway.ps1`""
Write-Host "  Local MCP cmd : $gatewayDir\dc-bridge.cmd"
