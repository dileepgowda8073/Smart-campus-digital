<#
.SYNOPSIS
  One-command launcher for the Smart Campus Digital Twin (Windows PowerShell 5.1 or PowerShell 7).

.DESCRIPTION
  start  (default)  Builds and starts the full Docker stack, waits until the backend is healthy,
                    optionally backfills ML history, and opens the dashboard pages.
  dev               Runs without Docker for the app code: starts the MQTT broker in Docker, then
                    opens three windows at the same time (backend, simulator, frontend).
  status            Shows container status and backend health.
  logs              Follows the backend and simulator logs (Ctrl+C to stop watching).
  stop              Stops the stack and keeps the data.
  reset             Stops the stack and deletes all stored data.

.EXAMPLE
  .\run.ps1                    # start everything with Docker
  .\run.ps1 -Backfill          # start, then add 6 past days so the ML forecast works right away
  .\run.ps1 dev                # local development: backend, simulator and frontend in 3 windows
  .\run.ps1 stop

  If scripts are blocked, run:  powershell -ExecutionPolicy Bypass -File .\run.ps1
  or double-click run.cmd.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('start', 'dev', 'status', 'logs', 'stop', 'reset')]
    [string]$Mode = 'start',

    [switch]$Backfill,              # add simulated history for the ML models (start mode)
    [ValidateRange(1, 6)]
    [int]$Days = 6,                 # days of history to backfill (keep below RETENTION_DAYS = 7)
    [switch]$NoBrowser              # don't open the browser
)

# 'Continue': in Windows PowerShell 5.1, 'Stop' turns docker's normal progress output (stderr) into errors.
$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

function Info($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "    $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "    $msg" -ForegroundColor Yellow }
function Fail($msg) { Write-Host "ERROR: $msg" -ForegroundColor Red; exit 1 }

# ---------------------------------------------------------------- helpers
function Read-DotEnv {
    $vals = @{}
    if (Test-Path .env) {
        foreach ($line in Get-Content .env) {
            if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
                $vals[$matches[1]] = $matches[2].Trim().Trim('"').Trim("'")
            }
        }
    }
    return $vals
}

function Get-EnvValue($vals, $name, $default) {
    if ($vals.ContainsKey($name) -and $vals[$name]) { return $vals[$name] }
    return $default
}

function Ensure-DotEnv {
    if (-not (Test-Path .env)) {
        Copy-Item .env.example .env
        Warn ".env created from .env.example. Change the passwords in .env before sharing this setup."
    }
}

function Assert-Docker {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        Fail "Docker is not installed. Install Docker Desktop: https://www.docker.com/products/docker-desktop/"
    }
    docker info *> $null
    if ($LASTEXITCODE -ne 0) {
        Fail "Docker is installed but not running. Start Docker Desktop, wait for 'Engine running', then run this again."
    }
    docker compose version *> $null
    if ($LASTEXITCODE -ne 0) { Fail "'docker compose' is not available. Update Docker Desktop." }
}

function Wait-Backend([int]$TimeoutSec = 240) {
    Info "Waiting for the backend to become healthy (up to $TimeoutSec s)..."
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $h = Invoke-RestMethod -Uri 'http://localhost:8000/api/health' -TimeoutSec 3 -ErrorAction Stop
            if ($h.status -eq 'ok') {
                Ok "Backend healthy: database=$($h.database), mqtt=$($h.mqtt_connected), assets online=$($h.assets_online)"
                return $true
            }
        } catch { }
        Start-Sleep -Seconds 3
    }
    Warn "Backend did not report healthy in time. Check: docker compose logs backend"
    return $false
}

function Open-Pages {
    if ($NoBrowser) { return }
    Start-Process 'http://localhost:3000'
    Start-Process 'http://localhost:8000/docs'
}

function Show-Urls {
    Write-Host ""
    Write-Host "  Dashboard        http://localhost:3000" -ForegroundColor White
    Write-Host "  3D view          http://localhost:3000/?view=3d"
    Write-Host "  API docs         http://localhost:8000/docs"
    Write-Host "  Grafana          http://localhost:3001   (admin / GRAFANA_ADMIN_PASSWORD in .env)"
    Write-Host "  Prometheus       http://localhost:9090"
    Write-Host "  S3 browser       http://localhost:8888/buckets/"
    Write-Host ""
    Write-Host "  Stop with:  .\run.ps1 stop      Logs:  .\run.ps1 logs" -ForegroundColor DarkGray
    Write-Host ""
}

function Invoke-Backfill {
    $envv = Read-DotEnv
    $pgUser = Get-EnvValue $envv 'POSTGRES_USER' 'twin'
    $pgDb   = Get-EnvValue $envv 'POSTGRES_DB' 'campus_twin'

    # Skip if history already exists (backfilled rows are dated before today, UTC)
    $existing = docker compose exec -T postgres psql -U $pgUser -d $pgDb -tA -c "SELECT count(*) FROM telemetry WHERE ts < date_trunc('day', now() AT TIME ZONE 'UTC')"
    $count = 0
    [void][int]::TryParse("$existing".Trim(), [ref]$count)
    if ($count -gt 0) {
        Warn "History already present ($count rows). Skipping backfill. Use '.\run.ps1 reset' first to start over."
        return
    }

    Info "Backfilling $Days simulated past days (takes a minute or two)..."
    # Pipe between the two containers through cmd.exe: PowerShell 5.1 pipes re-encode native output.
    $copy = "COPY telemetry(ts,asset_id,building,type,sim_time,metrics) FROM STDIN WITH (FORMAT csv)"
    $tmp = Join-Path $env:TEMP "campus_twin_backfill.cmd"
    $lines = @(
        '@echo off',
        "cd /d `"$PSScriptRoot`"",
        "docker compose run --rm -T simulator python backfill.py --days $Days | docker compose exec -T postgres psql -U $pgUser -d $pgDb -c `"$copy`""
    )
    Set-Content -Path $tmp -Value $lines -Encoding Ascii
    & $tmp
    $code = $LASTEXITCODE
    Remove-Item $tmp -ErrorAction SilentlyContinue
    if ($code -ne 0) { Warn "Backfill failed (exit $code). The dashboard still works; the forecast will appear after one campus day."; return }

    Info "Retraining the ML models on the new history..."
    try {
        Invoke-RestMethod -Method Post -Uri 'http://localhost:8000/api/forecast/retrain?reload=true' -TimeoutSec 300 -ErrorAction Stop | Out-Null
        Ok "Load forecast retrained."
    } catch { Warn "Forecast retrain call failed: $($_.Exception.Message)" }
    try {
        Invoke-RestMethod -Method Post -Uri 'http://localhost:8000/api/anomaly/retrain' -TimeoutSec 300 -ErrorAction Stop | Out-Null
        Ok "Anomaly model retrained."
    } catch { Warn "Anomaly retrain call failed: $($_.Exception.Message)" }
}

# Start a new PowerShell window running $script (passed encoded, so no quoting problems)
function Start-Window([string]$title, [string]$script) {
    $full = "`$Host.UI.RawUI.WindowTitle = '$title'; Set-Location -LiteralPath '$PSScriptRoot'; " + $script
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($full))
    $shell = (Get-Process -Id $PID).Path
    Start-Process -FilePath $shell -ArgumentList @('-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded)
}

# ---------------------------------------------------------------- modes
if ($PSScriptRoot -match 'OneDrive') {
    Warn "This folder is inside OneDrive. If things are slow or fail, copy the project to e.g. C:\Projects\CCT-42."
}

switch ($Mode) {

    'start' {
        Assert-Docker
        Ensure-DotEnv
        Info "Building and starting all services (first run takes several minutes)..."
        docker compose up --build -d
        if ($LASTEXITCODE -ne 0) { Fail "docker compose up failed. Is a port (3000, 8000, 5432, 1883) already in use?" }
        docker compose ps
        $healthy = Wait-Backend
        if ($Backfill -and $healthy) { Invoke-Backfill }
        elseif (-not $Backfill) { Warn "Tip: run '.\run.ps1 -Backfill' once to give the ML forecast history right away." }
        Show-Urls
        Open-Pages
        Ok "Campus clock starts at 08:30 and runs 30x faster. Classes begin about a minute after startup."
    }

    'dev' {
        Assert-Docker
        Ensure-DotEnv
        if (-not (Get-Command python -ErrorAction SilentlyContinue)) { Fail "Python not found. Install Python 3.12 and tick 'Add to PATH'." }
        if (-not (Get-Command npm -ErrorAction SilentlyContinue))    { Fail "Node.js (npm) not found. Install Node.js 20 LTS." }

        $envv = Read-DotEnv
        $mqUser = Get-EnvValue $envv 'MQTT_USERNAME' 'campus'
        $mqPass = Get-EnvValue $envv 'MQTT_PASSWORD' 'change-me-mqtt'

        Info "Starting the MQTT broker in Docker..."
        docker compose up -d mosquitto
        if ($LASTEXITCODE -ne 0) { Fail "Could not start the MQTT broker." }

        # Backend venv (shared with the simulator, which only needs paho-mqtt)
        $venvPy = Join-Path $PSScriptRoot 'backend\.venv\Scripts\python.exe'
        if (-not (Test-Path $venvPy)) {
            Info "Creating Python virtual environment and installing backend packages (first run only)..."
            python -m venv backend\.venv
            & $venvPy -m pip install --upgrade pip
            & $venvPy -m pip install -r backend\requirements-dev.txt
            if ($LASTEXITCODE -ne 0) { Fail "pip install failed." }
        }
        if (-not (Test-Path 'frontend\node_modules')) {
            Info "Installing frontend packages (first run only)..."
            Push-Location frontend; npm install; $npmCode = $LASTEXITCODE; Pop-Location
            if ($npmCode -ne 0) { Fail "npm install failed." }
        }

        $mqEnv = "`$env:MQTT_USERNAME = '$mqUser'; `$env:MQTT_PASSWORD = '$mqPass'; "
        Info "Opening backend, simulator and frontend windows..."
        Start-Window 'Campus Twin - backend'   ($mqEnv + "Set-Location backend; & '$venvPy' -m uvicorn app.main:app --reload --port 8000")
        Start-Sleep -Seconds 3
        Start-Window 'Campus Twin - simulator' ($mqEnv + "Set-Location simulator; & '$venvPy' simulator.py")
        Start-Window 'Campus Twin - frontend'  ("Set-Location frontend; npm run dev")

        Write-Host ""
        Write-Host "  Dashboard (dev)  http://localhost:5173" -ForegroundColor White
        Write-Host "  API docs         http://localhost:8000/docs"
        Write-Host "  Close the three windows to stop; then '.\run.ps1 stop' stops the broker." -ForegroundColor DarkGray
        Write-Host "  Dev mode uses SQLite (backend\twin.db) and has no S3, Grafana or Prometheus." -ForegroundColor DarkGray
        if (-not $NoBrowser) { Start-Sleep -Seconds 8; Start-Process 'http://localhost:5173' }
    }

    'status' {
        Assert-Docker
        docker compose ps
        try { Invoke-RestMethod -Uri 'http://localhost:8000/api/health' -TimeoutSec 3 -ErrorAction Stop | Format-List }
        catch { Warn "Backend not reachable on http://localhost:8000" }
    }

    'logs' {
        Assert-Docker
        docker compose logs -f --tail 50 backend simulator
    }

    'stop' {
        Assert-Docker
        Info "Stopping all services (data is kept)..."
        docker compose down
    }

    'reset' {
        Assert-Docker
        $answer = Read-Host "This deletes ALL stored data (database, S3 archive, Grafana). Type YES to continue"
        if ($answer -ceq 'YES') { docker compose down -v; Ok "Stack stopped and data deleted." }
        else { Warn "Cancelled." }
    }
}
