param(
    [ValidateSet("antigravity", "claude", "codex", "cursor", "all")]
    [string]$Agent = "all",
    [switch]$IncludeColab,
    [switch]$SkipShortcuts,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$distIndex = Join-Path $repoRoot "dist\index.js"
$distColab = Join-Path $repoRoot "dist\colab-bridge.js"

if (-not (Test-Path $distIndex)) {
    Write-Error "dist\index.js not found. Run 'npm run build' first."
    exit 1
}

function Merge-JsonMcp($configPath, $serverName, $entryObj) {
    Write-Host "[setup-agent] Target: $configPath -> mcpServers.$serverName"
    if ($DryRun) { return }
    $parent = Split-Path -Parent $configPath
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }

    $root = @{}
    if (Test-Path $configPath) {
        Copy-Item -Force $configPath "$configPath.bak"
        $raw = Get-Content -Raw -Encoding UTF8 $configPath
        if ($raw.Trim()) {
            $parsed = $raw | ConvertFrom-Json
            foreach ($p in $parsed.PSObject.Properties) { $root[$p.Name] = $p.Value }
        }
    }
    if (-not $root.ContainsKey("mcpServers") -or -not $root["mcpServers"]) {
        $root["mcpServers"] = @{}
    }
    $servers = @{}
    foreach ($p in $root["mcpServers"].PSObject.Properties) { $servers[$p.Name] = $p.Value }
    $servers[$serverName] = $entryObj
    $root["mcpServers"] = $servers
    ($root | ConvertTo-Json -Depth 10) | Set-Content -Path $configPath -Encoding UTF8
}

$gdEntry = @{ command = "node"; args = @($distIndex) }
$colabEntry = @{ command = "node"; args = @($distColab) }

# Install shared agent skill to %USERPROFILE%\.agents\skills\geminidock-win (never under ~/.gemini/config/skills to avoid self-recursion)
$skillDest = Join-Path $env:USERPROFILE ".agents\skills\geminidock-win"
Write-Host "[setup-agent] Installing Skill -> $skillDest"
if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path $skillDest | Out-Null
    Copy-Item -Force (Join-Path $repoRoot "skills\geminidock-win\SKILL.md") (Join-Path $skillDest "SKILL.md")
}

if ($Agent -eq "antigravity" -or $Agent -eq "all") {
    $agCfg = Join-Path $env:USERPROFILE ".gemini\antigravity\mcp_config.json"
    Merge-JsonMcp $agCfg "geminidock-win" $gdEntry
    if ($IncludeColab) { Merge-JsonMcp $agCfg "geminidock-colab" $colabEntry }
}

if ($Agent -eq "cursor" -or $Agent -eq "all") {
    $curCfg = Join-Path $env:USERPROFILE ".cursor\mcp.json"
    Merge-JsonMcp $curCfg "geminidock-win" $gdEntry
    if ($IncludeColab) { Merge-JsonMcp $curCfg "geminidock-colab" $colabEntry }
}

if ($Agent -eq "claude" -or $Agent -eq "all") {
    $claudeBin = Get-Command claude -ErrorAction SilentlyContinue
    if ($claudeBin) {
        Write-Host "[setup-agent] Registering with Claude Code CLI"
        if (-not $DryRun) {
            & claude mcp add -s user geminidock-win -- node $distIndex
            if ($IncludeColab) { & claude mcp add -s user geminidock-colab -- node $distColab }
        }
    } else {
        Write-Host "[setup-agent] Skipping Claude Code (claude CLI not found)"
    }
}

if (-not $SkipShortcuts) {
    $shortcutScript = Join-Path $scriptDir "setup-a11y-shortcuts.ps1"
    if (Test-Path $shortcutScript) {
        Write-Host "[setup-agent] Patching existing Gemini Desktop shortcuts with --force-renderer-accessibility..."
        if ($DryRun) {
            & $shortcutScript -DryRun
        } else {
            & $shortcutScript
        }
    }
}

Write-Host "[setup-agent] Done! Restart your host IDE/Agent to load geminidock-win."
