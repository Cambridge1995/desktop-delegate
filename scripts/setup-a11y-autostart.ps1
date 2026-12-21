param(
    [switch]$DryRun,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$startCmd = Join-Path $scriptDir "start-gemini-a11y.cmd"
$flag = "--force-renderer-accessibility"

$startupDir = [Environment]::GetFolderPath("Startup")
$startupLnk = Join-Path $startupDir "Gemini-A11y.lnk"
$desktopDir = [Environment]::GetFolderPath("Desktop")
$startMenuPrograms = [Environment]::GetFolderPath("Programs")

$wsh = New-Object -ComObject WScript.Shell

# Helper: locate latest Gemini.exe for shortcut icon
$geminiIcon = $null
$geminiBase = Join-Path $env:LOCALAPPDATA "Google\Gemini"
if (Test-Path $geminiBase) {
    $latestDir = Get-ChildItem -Path $geminiBase -Directory -Filter "app-*" -ErrorAction SilentlyContinue |
        Sort-Object { [version]($_.Name -replace '^app-', '') } -Descending |
        Select-Object -First 1
    if ($latestDir) {
        $candidate = Join-Path $latestDir.FullName "Gemini.exe"
        if (Test-Path $candidate) { $geminiIcon = "$candidate,0" }
    }
}

function Find-GeminiShortcuts {
    $roots = @($desktopDir, $startMenuPrograms) | Where-Object { $_ -and (Test-Path $_) }
    $found = @()
    foreach ($root in $roots) {
        $lnks = Get-ChildItem -Path $root -Filter "*.lnk" -Recurse -ErrorAction SilentlyContinue
        foreach ($f in $lnks) {
            if ($f.FullName -eq $startupLnk) { continue }
            try {
                $sc = $wsh.CreateShortcut($f.FullName)
                if ($sc.TargetPath -and ($sc.TargetPath -match "Gemini\.exe$" -or $sc.TargetPath -match "GeminiAppLauncher\.exe$")) {
                    $found += $f.FullName
                }
            } catch {}
        }
    }
    return $found
}

if ($Uninstall) {
    if (Test-Path $startupLnk) {
        Write-Host "[a11y-autostart] Removing startup shortcut: $startupLnk"
        if (-not $DryRun) { Remove-Item -Force $startupLnk }
    }
    $existing = Find-GeminiShortcuts
    foreach ($lnk in $existing) {
        $bak = "$lnk.geminidock.bak"
        if (Test-Path $bak) {
            Write-Host "[a11y-autostart] Restoring original shortcut from backup: $lnk"
            if (-not $DryRun) {
                Copy-Item -Force $bak $lnk
                Remove-Item -Force $bak
            }
        }
    }
    Write-Host "[a11y-autostart] Uninstall complete."
    exit 0
}

if (-not (Test-Path $startCmd)) {
    Write-Error "Missing launcher script: $startCmd"
    exit 1
}

# 1. Create/update Windows Startup shortcut pointing to start-gemini-a11y.cmd (auto-tracks latest Gemini app-* version)
Write-Host "[a11y-autostart] Configuring Windows Startup shortcut: $startupLnk -> $startCmd"
if (-not $DryRun) {
    $sc = $wsh.CreateShortcut($startupLnk)
    $sc.TargetPath = $env:ComSpec
    $sc.Arguments = "/c `"$startCmd`""
    $sc.WorkingDirectory = $scriptDir
    $sc.WindowStyle = 7  # Minimized so no console flashes
    $sc.Description = "Launch official Gemini Windows Desktop with --force-renderer-accessibility for GeminiDock-Win"
    if ($geminiIcon) { $sc.IconLocation = $geminiIcon }
    $sc.Save()
}

# 2. Patch existing user Desktop / Start Menu Gemini shortcuts (with .bak backup) to include --force-renderer-accessibility
$geminiShortcuts = Find-GeminiShortcuts
if ($geminiShortcuts.Count -eq 0) {
    Write-Host "[a11y-autostart] No existing Desktop/Start Menu Gemini.exe shortcuts found to patch (Startup shortcut is ready)."
} else {
    foreach ($lnk in $geminiShortcuts) {
        $sc = $wsh.CreateShortcut($lnk)
        $curArgs = if ($sc.Arguments) { $sc.Arguments.Trim() } else { "" }
        if ($curArgs -like "*$flag*") {
            Write-Host "[a11y-autostart] Shortcut already has ${flag}: $lnk"
            continue
        }
        Write-Host "[a11y-autostart] Appending $flag to shortcut: $lnk"
        if (-not $DryRun) {
            $bak = "$lnk.geminidock.bak"
            if (-not (Test-Path $bak)) { Copy-Item -Force $lnk $bak }
            $sc.Arguments = if ($curArgs) { "$curArgs $flag" } else { $flag }
            $sc.Save()
        }
    }
}

Write-Host "[a11y-autostart] Done! Gemini Desktop will automatically launch with accessibility enabled on login and shortcut click."
