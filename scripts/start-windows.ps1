# ============================================
# my-openclaw - Windows Startup Script (PowerShell)
# Right-click "Run with PowerShell" or double-click
#
# Usage:
#   .\start-windows.ps1              # default port 3001
#   .\start-windows.ps1 4000         # port 4000
#   .\start-windows.ps1 -Port 4000   # port 4000
# ============================================

param(
    [Parameter(Position = 0)]
    [int]$Port = 0,
    [switch]$Help
)

$ErrorActionPreference = "Stop"

if ($Help) {
    Write-Host "Usage:"
    Write-Host "  .\start-windows.ps1             # default port 3001"
    Write-Host "  .\start-windows.ps1 4000        # port 4000"
    Write-Host "  .\start-windows.ps1 -Port 4000  # port 4000"
    exit 0
}

Write-Host "============================================" -ForegroundColor Cyan
Write-Host "  my-openclaw Startup Script" -ForegroundColor Cyan
Write-Host "============================================" -ForegroundColor Cyan
Write-Host ""

# Check Node.js
try {
    $nodeVersion = node --version
    Write-Host "[OK] Node.js version: $nodeVersion" -ForegroundColor Green
} catch {
    Write-Host "[ERROR] Node.js not found. Please install Node.js 18+ first." -ForegroundColor Red
    Write-Host "        https://nodejs.org" -ForegroundColor Yellow
    Read-Host "Press Enter to exit"
    exit 1
}

Write-Host ""

# Resolve project root.
#   Layout A (repo):    <root>\scripts\start-windows.ps1  -> project root = <root>
#   Layout B (release): <pkg>\start-windows.ps1            -> project root = <pkg>
# In the release package backend/ is a sibling of this script, while in the
# repo backend/ is a sibling of scripts/. Probe backend/ to tell them apart.
$projectRoot = $PSScriptRoot
if (-not (Test-Path (Join-Path $projectRoot "backend\package.json"))) {
    $projectRoot = Split-Path -Parent $PSScriptRoot
}

# Install dependencies if node_modules is missing
$backendModules = Join-Path $projectRoot "backend\node_modules"
if (-not (Test-Path $backendModules)) {
    Write-Host "[INFO] Installing backend dependencies..." -ForegroundColor Yellow
    Set-Location (Join-Path $projectRoot "backend")
    npm install --registry https://registry.npmjs.org/
    Set-Location $projectRoot
    Write-Host ""
}

# Resolve port
# Priority: CLI argument (-Port / positional) > env PORT > env OPENCLAW_PORT > default 3001
$AppPort = $Port
if ($AppPort -eq 0) {
    $parsed = 0
    if ($env:PORT -and [int]::TryParse($env:PORT, [ref]$parsed) -and $parsed -gt 0) {
        $AppPort = $parsed
    } elseif ($env:OPENCLAW_PORT -and [int]::TryParse($env:OPENCLAW_PORT, [ref]$parsed) -and $parsed -gt 0) {
        $AppPort = $parsed
    } else {
        $AppPort = 3001
    }
}
if ($AppPort -lt 1 -or $AppPort -gt 65535) {
    Write-Host "[WARN] Invalid port $AppPort, falling back to 3001" -ForegroundColor Yellow
    $AppPort = 3001
}

Write-Host "[INFO] Starting server on http://localhost:$AppPort" -ForegroundColor Green
Write-Host "        Press Ctrl+C to stop" -ForegroundColor Yellow
Write-Host ""
$env:PORT = "$AppPort"
$env:OPENCLAW_PORT = "$AppPort"
Set-Location (Join-Path $projectRoot "backend")
npm start -- --port $AppPort
