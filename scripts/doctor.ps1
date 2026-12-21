$ErrorActionPreference = "Continue"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$pass = 0; $warn = 0; $fail = 0

function Ok($m)   { $script:pass++; Write-Host "  [OK]   $m" -ForegroundColor Green }
function Warn($m) { $script:warn++; Write-Host "  [WARN] $m" -ForegroundColor Yellow }
function Fail($m) { $script:fail++; Write-Host "  [FAIL] $m" -ForegroundColor Red }

Write-Host "================================================================"
Write-Host "  GeminiDock-Win Environment Doctor"
Write-Host "================================================================"

Write-Host "`n1. System & Toolchain"
$nodeVer = (node -v 2>$null)
if ($nodeVer) { Ok "Node.js $nodeVer" } else { Fail "Node.js 22+ not found in PATH" }

$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (Test-Path $csc) { Ok ".NET Framework 4.x csc.exe available" } else { Fail "csc.exe not found" }

Write-Host "`n2. Build Artifacts"
$workerExe = Join-Path $repoRoot "bin\UiaWorker.exe"
$distIndex = Join-Path $repoRoot "dist\index.js"
if (Test-Path $workerExe) { Ok "bin\UiaWorker.exe ready" } else { Fail "bin\UiaWorker.exe missing (run npm run build)" }
if (Test-Path $distIndex) { Ok "dist\index.js ready" } else { Fail "dist\index.js missing (run npm run build)" }

Write-Host "`n3. Official Gemini Windows Desktop & UIA Health"
$geminiDirs = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "Google\Gemini") -Directory -Filter "app-*" -ErrorAction SilentlyContinue
if ($geminiDirs) { Ok "Found $($geminiDirs.Count) Gemini installation(s) under %LOCALAPPDATA%\Google\Gemini" } else { Fail "Official Gemini Desktop not found" }

if (Test-Path $workerExe) {
    $statusJson = '{"id":"doc","cmd":"status"}' + "`n" + '{"id":"bye","cmd":"exit"}' | & $workerExe | Select-Object -First 1
    try {
        $parsed = $statusJson | ConvertFrom-Json
        if ($parsed.ok -and $parsed.data.ready) {
            Ok "Gemini UIA healthy (mode=$($parsed.data.mode), model=$($parsed.data.model), folder=$($parsed.data.mounted_folder), $($parsed.data.elapsed_ms)ms)"
        } else {
            Warn "Gemini Desktop not ready: $($parsed.data.error_code) $($parsed.data.error_message)"
        }
    } catch {
        Fail "Failed to parse UiaWorker status response"
    }
}

Write-Host "`n4. MCP Stdio Handshake (geminidock-win)"
if (Test-Path $distIndex) {
    $mcpCheck = node -e "
      import { spawn } from 'node:child_process';
      const p = spawn(process.execPath, [process.argv[1]], { stdio: ['pipe','pipe','pipe'] });
      let buf = '';
      p.stdout.on('data', d => {
        buf += d.toString();
        const lines = buf.split(/\r?\n/).filter(Boolean);
        if (lines.length >= 2) {
          const tools = JSON.parse(lines[1]).result?.tools?.map(t => t.name) || [];
          console.log(tools.join(','));
          p.kill();
          process.exit(0);
        }
      });
      p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'doctor',version:'1.0'}}}) + '\n');
      p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list',params:{}}) + '\n');
      setTimeout(() => { p.kill(); process.exit(1); }, 8000);
    " $distIndex 2>$null
    if ($LASTEXITCODE -eq 0 -and $mcpCheck) {
        $cnt = ($mcpCheck -split ",").Count
        Ok "MCP stdio handshake passed ($cnt tools: $mcpCheck)"
    } else {
        Fail "MCP stdio handshake failed"
    }
}

Write-Host "`n5. Conversation Pool & Circuit Breaker"
$stateDir = Join-Path $env:USERPROFILE ".geminidock\state"
$poolFile = Join-Path $stateDir "conv_pool.json"
$pauseFile = Join-Path $stateDir "paused.json"
if (Test-Path $pauseFile) { Warn "Circuit breaker is PAUSED ($pauseFile)" } else { Ok "Circuit breaker healthy (not paused)" }
if (Test-Path $poolFile) {
    $pool = Get-Content -Raw $poolFile | ConvertFrom-Json
    Ok "Conversation pool initialized ($($pool.slots.Count) slot(s))"
} else {
    Warn "Conversation pool empty (will auto-populate on first task or via gemini_pool_prepare)"
}

Write-Host "`n6. Optional Extensions (desktop-commander Gateway & Colab GPU)"
$gwDir = Join-Path $env:USERPROFILE ".geminidock\mcp-gateway"
if (Test-Path (Join-Path $gwDir "dc-bridge.cmd")) { Ok "desktop-commander gateway installed ($gwDir)" } else { Warn "desktop-commander gateway not installed (optional: scripts\setup-mcp.ps1)" }

$colabExe = Join-Path $env:USERPROFILE ".geminidock\colab-mcp\.cli-venv\Scripts\colab.exe"
if (Test-Path $colabExe) { Ok "Colab headless CLI installed ($colabExe)" } else { Warn "Colab GPU bridge not installed (optional: scripts\setup-colab.ps1)" }

Write-Host "`n7. Gemini Desktop Shortcut A11y Flag"
$wshDoc = New-Object -ComObject WScript.Shell
$scRoots = @([Environment]::GetFolderPath("Desktop"), [Environment]::GetFolderPath("Programs"), (Join-Path $env:APPDATA "Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar")) | Where-Object { $_ -and (Test-Path $_) }
$geminiLnks = @()
$readyLnks = 0
foreach ($r in $scRoots) {
    foreach ($f in (Get-ChildItem -Path $r -Filter "*.lnk" -Recurse -ErrorAction SilentlyContinue)) {
        try {
            $s = $wshDoc.CreateShortcut($f.FullName)
            if ($s.TargetPath -and ($s.TargetPath -match "Gemini\.exe$" -or $s.TargetPath -match "GeminiAppLauncher\.exe$")) {
                $geminiLnks += $f.FullName
                if ($s.Arguments -like "*--force-renderer-accessibility*") { $readyLnks++ }
            }
        } catch {}
    }
}
if ($geminiLnks.Count -gt 0 -and $readyLnks -eq $geminiLnks.Count) {
    Ok "All $($geminiLnks.Count) Gemini shortcut(s) include --force-renderer-accessibility"
} elseif ($geminiLnks.Count -gt 0) {
    Warn "$readyLnks/$($geminiLnks.Count) Gemini shortcut(s) have --force-renderer-accessibility (run scripts\setup-a11y-shortcuts.ps1)"
} else {
    Warn "No Gemini.exe shortcuts found under Desktop/Start Menu/Taskbar"
}

Write-Host "`n================================================================"
Write-Host "  Doctor Summary: PASS=$pass WARN=$warn FAIL=$fail"
Write-Host "================================================================"
if ($fail -gt 0) { exit 1 }
