$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$srcFile = Join-Path $scriptDir "Program.cs"
$outDir = Join-Path $repoRoot "bin"
$outExe = Join-Path $outDir "UiaWorker.exe"

if (-not (Test-Path $outDir)) {
    New-Item -ItemType Directory -Path $outDir | Out-Null
}

# Locate Windows built-in .NET Framework 4.x csc.exe (64-bit preferred, fallback to 32-bit)
$frameworkDirs = @(
    (Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"),
    (Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319")
)

$csc = $null
$fwDir = $null
foreach ($dir in $frameworkDirs) {
    $candidate = Join-Path $dir "csc.exe"
    if (Test-Path $candidate) {
        $csc = $candidate
        $fwDir = $dir
        break
    }
}

if (-not $csc) {
    Write-Error "Could not find .NET Framework 4.x csc.exe under $env:WINDIR\Microsoft.NET"
    exit 1
}

$wpfDir = Join-Path $fwDir "WPF"
$refs = @(
    (Join-Path $wpfDir "UIAutomationClient.dll"),
    (Join-Path $wpfDir "UIAutomationTypes.dll"),
    (Join-Path $wpfDir "WindowsBase.dll"),
    (Join-Path $fwDir "System.Web.Extensions.dll")
)

foreach ($r in $refs) {
    if (-not (Test-Path $r)) {
        Write-Error "Missing required Windows .NET Framework assembly: $r"
        exit 1
    }
}

$argsList = @(
    "/nologo",
    "/optimize+",
    "/target:exe",
    "/platform:anycpu",
    "/out:$outExe"
)
foreach ($r in $refs) {
    $argsList += "/r:$r"
}
$argsList += $srcFile

Write-Host "[uia-worker] Compiling $srcFile -> $outExe"
& $csc @argsList
if ($LASTEXITCODE -ne 0) {
    Write-Error "csc.exe compilation failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host "[uia-worker] Build succeeded: $outExe"
