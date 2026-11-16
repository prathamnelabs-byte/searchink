# SearchInk watchdog
#
# Keeps the database and the engine alive. Both can die independently:
#   - PostgreSQL aborts when Windows runs out of memory (0xC0000142),
#   - the Node server exits if its database disappears underneath it.
# Opening the UI then shows a raw JSON error, which is not something the user
# should ever have to diagnose.
#
# Runs every 20 seconds, starts whatever is missing, and writes one line to the
# log only when it actually had to intervene.

$ErrorActionPreference = 'SilentlyContinue'

$Repo     = 'C:\Users\Pratham Ramnani\Downloads\nelabs-search'
$PgBin    = Join-Path $Repo '.data\pgvenv\Lib\site-packages\pgserver\pginstall\bin\postgres.exe'
$PgData   = Join-Path $Repo '.data\pgdata'
$PgLog    = Join-Path $Repo '.data\postgres.log'
$Server   = Join-Path $Repo 'server'
$ApiLog   = 'C:\Users\Public\nelabs-search.log'
$WatchLog = 'C:\Users\Public\searchink-watchdog.log'
$PgPort   = 5433
$ApiPort  = 8790

function Test-Port([int]$port) {
    $c = New-Object Net.Sockets.TcpClient
    try {
        $ok = $c.ConnectAsync('127.0.0.1', $port).Wait(1200)
        return ($ok -and $c.Connected)
    } catch { return $false } finally { $c.Dispose() }
}

function Write-Watch([string]$msg) {
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Add-Content -Path $WatchLog -Value $line -Encoding UTF8
}

function Start-Pg {
    if (-not (Test-Path $PgBin)) { Write-Watch "postgres.exe missing at $PgBin"; return }
    Start-Process -FilePath $PgBin -ArgumentList @(
        '-D', $PgData, '-p', "$PgPort", '-c', 'listen_addresses=127.0.0.1'
    ) -RedirectStandardError $PgLog -RedirectStandardOutput "$PgLog.out" -WindowStyle Hidden
    Write-Watch "database was down - started postgres on $PgPort"
}

function Start-Api {
    if (-not (Test-Path (Join-Path $Server 'dist\index.js'))) { Write-Watch 'dist/index.js missing'; return }
    Start-Process -FilePath 'node' -ArgumentList @('dist/index.js') `
        -WorkingDirectory $Server `
        -RedirectStandardError $ApiLog -RedirectStandardOutput "$ApiLog.out" -WindowStyle Hidden
    Write-Watch "engine was down - started node on $ApiPort"
}

Write-Watch "watchdog started (pid $PID)"

$mine = $PID
$others = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*watchdog.ps1*' -and $_.ProcessId -ne $mine }
if ($others) {
    Write-Watch "another watchdog is already running - exiting this one"
    exit 0
}

while ($true) {
    if (-not (Test-Port $PgPort)) {
        Start-Pg
        for ($i = 0; $i -lt 30 -and -not (Test-Port $PgPort); $i++) { Start-Sleep -Milliseconds 500 }
    }
    if (-not (Test-Port $ApiPort)) {
        Start-Api
        for ($i = 0; $i -lt 30 -and -not (Test-Port $ApiPort); $i++) { Start-Sleep -Milliseconds 500 }
    }
    Start-Sleep -Seconds 20
}
