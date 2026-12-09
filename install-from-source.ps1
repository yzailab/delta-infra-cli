#!/usr/bin/env pwsh
# Install delta-cli from the current source tree on Windows.
# Usage (run from repository root):
#   .\install-from-source.ps1
# Or with a custom install directory:
#   .\install-from-source.ps1 -InstallDir "$env:USERPROFILE\bin"

param(
    [string]$InstallDir = "$env:LOCALAPPDATA\Programs\delta-cli"
)

$RepoRoot = $PSScriptRoot
$MainPackage = "github.com/delta-infra/delta-infra-cli"

# Validate repository layout
if (-not (Test-Path "$RepoRoot\cmd\delta-cli\main.go") -or
    -not (Test-Path "$RepoRoot\go.mod")) {
    Write-Error "This script must be run from the delta-infra-cli repository root."
    exit 1
}

# Validate Go toolchain
if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
    Write-Error "Go is not installed or not in PATH. Please install Go 1.23+ first."
    exit 1
}

# Determine version metadata
$Version = (git -C $RepoRoot describe --tags --always --dirty 2>$null)
if (-not $Version) { $Version = "dev" }
$Commit = (git -C $RepoRoot rev-parse --short HEAD 2>$null)
if (-not $Commit) { $Commit = "unknown" }
$Date = (Get-Date -Format "yyyy-MM-ddTHH:mm:ssZ")

$Ldf = "-X $MainPackage/internal/build.Version=$Version " +
       "-X $MainPackage/internal/build.Commit=$Commit " +
       "-X $MainPackage/internal/build.Date=$Date"

Write-Host "[delta-cli] Building delta-cli from source..."
Write-Host "  version : $Version"
Write-Host "  commit  : $Commit"
Write-Host "  output  : $InstallDir\delta-cli.exe"

$InstallDir = [IO.Path]::GetFullPath($InstallDir)
New-Item -ErrorAction Stop -ItemType Directory -Force -Path $InstallDir | Out-Null
$ExePath = "$InstallDir\delta-cli.exe"
Push-Location -LiteralPath $RepoRoot
try {
    & go build -ldflags $Ldf -o $ExePath ./cmd/delta-cli
    if ($LASTEXITCODE -ne 0) { exit 1 }
}
finally {
    Pop-Location
}
& $ExePath --version
if ($LASTEXITCODE -ne 0) { exit 1 }

# Match complete PATH entries and prefer this installation over user-level shims.
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Entries = @($UserPath -split ';' | Where-Object {
    $_ -and [Environment]::ExpandEnvironmentVariables($_.Trim().Trim('"')).TrimEnd('\', '/') -ine $InstallDir.TrimEnd('\', '/')
})
[Environment]::SetEnvironmentVariable("Path", (@($InstallDir) + $Entries -join ';'), "User")
$env:Path = "$InstallDir;$env:Path"
foreach ($scope in @("Machine", "User")) {
    $SearchPath = [Environment]::GetEnvironmentVariable("Path", $scope)
    foreach ($entry in ($SearchPath -split ';')) {
        if (-not $entry) { continue }
        $Directory = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim('"'))
        if ($Directory.TrimEnd('\', '/') -ieq $InstallDir.TrimEnd('\', '/')) { break }
        foreach ($Name in @("delta-cli.exe", "delta-cli.com", "delta-cli.cmd", "delta-cli.bat", "delta-cli.ps1")) {
            $Candidate = Join-Path $Directory $Name
            if (Test-Path -LiteralPath $Candidate -PathType Leaf) {
                Write-Warning "A higher-priority command may shadow delta-cli: $Candidate"
            }
        }
    }
}
Write-Host "[delta-cli] Restart open terminals and IDEs to pick up user PATH changes."
Write-Host "[delta-cli] Installed successfully: $ExePath"
