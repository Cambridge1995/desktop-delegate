param(
    [switch]$DryRun,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$flags = @("--force-renderer-accessibility", "--disable-backgrounding-occluded-windows")

$desktopDir = [Environment]::GetFolderPath("Desktop")
$startMenuPrograms = [Environment]::GetFolderPath("Programs")
$taskbarPinned = Join-Path $env:APPDATA "Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"

$wsh = New-Object -ComObject WScript.Shell

function Find-GeminiShortcuts {
    $roots = @($desktopDir, $startMenuPrograms, $taskbarPinned) | Where-Object { $_ -and (Test-Path $_) }
    $found = @()
    foreach ($root in $roots) {
        $lnks = Get-ChildItem -Path $root -Filter "*.lnk" -Recurse -ErrorAction SilentlyContinue
        foreach ($f in $lnks) {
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

$geminiShortcuts = Find-GeminiShortcuts

if ($Uninstall) {
    foreach ($lnk in $geminiShortcuts) {
        $bak = "$lnk.geminidock.bak"
        if (Test-Path $bak) {
            Write-Host "[a11y-shortcuts] Restoring original shortcut from backup: $lnk"
            if (-not $DryRun) {
                Copy-Item -Force $bak $lnk
                Remove-Item -Force $bak
            }
        }
    }
    Write-Host "[a11y-shortcuts] Uninstall complete."
    exit 0
}

if ($geminiShortcuts.Count -eq 0) {
    Write-Host "[a11y-shortcuts] No existing Gemini.exe shortcuts found under Desktop, Start Menu, or Taskbar."
    exit 0
}

$patched = 0
foreach ($lnk in $geminiShortcuts) {
    $sc = $wsh.CreateShortcut($lnk)
    $curArgs = if ($sc.Arguments) { $sc.Arguments.Trim() } else { "" }
    $missing = @()
    foreach ($f in $flags) {
        if ($curArgs -notlike "*$f*") { $missing += $f }
    }
    if ($missing.Count -eq 0) {
        Write-Host "[a11y-shortcuts] Shortcut already has all flags: $lnk"
        continue
    }
    $addStr = ($missing -join " ")
    Write-Host "[a11y-shortcuts] Appending '$addStr' to shortcut: $lnk"
    if (-not $DryRun) {
        $bak = "$lnk.geminidock.bak"
        if (-not (Test-Path $bak)) { Copy-Item -Force $lnk $bak }
        $sc.Arguments = if ($curArgs) { "$curArgs $addStr" } else { $addStr }
        $sc.Save()
    }
    $patched++
}

Write-Host "[a11y-shortcuts] Done! Checked $($geminiShortcuts.Count) shortcut(s), updated $patched."
