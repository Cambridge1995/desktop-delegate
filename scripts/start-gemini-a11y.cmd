@echo off
setlocal enabledelayedexpansion

if defined GEMINIDOCK_GEMINI_EXE (
    if exist "%GEMINIDOCK_GEMINI_EXE%" (
        echo [geminidock-win] Launching override: "%GEMINIDOCK_GEMINI_EXE%" --force-renderer-accessibility --disable-backgrounding-occluded-windows
        start "" "%GEMINIDOCK_GEMINI_EXE%" --force-renderer-accessibility --disable-backgrounding-occluded-windows
        exit /b 0
    )
)

set "GEMINI_BASE=%LOCALAPPDATA%\Google\Gemini"
if not exist "%GEMINI_BASE%" (
    echo [geminidock-win] ERROR: Gemini Desktop directory not found at "%GEMINI_BASE%"
    exit /b 1
)

for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "$d = Get-ChildItem -Path '%GEMINI_BASE%' -Directory -Filter 'app-*' | Sort-Object { [version]($_.Name -replace '^app-','') } -Descending | Select-Object -First 1; if ($d) { Join-Path $d.FullName 'Gemini.exe' }"`) do set "LATEST_EXE=%%I"

if not defined LATEST_EXE (
    echo [geminidock-win] ERROR: No app-*\Gemini.exe found under "%GEMINI_BASE%"
    exit /b 1
)

echo [geminidock-win] Launching "%LATEST_EXE%" --force-renderer-accessibility --disable-backgrounding-occluded-windows
start "" "%LATEST_EXE%" --force-renderer-accessibility --disable-backgrounding-occluded-windows
exit /b 0
