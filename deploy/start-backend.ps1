<#
  Starts (or restarts) the Microtrader Node server that IIS forwards /api to: the API, the bots engine and the TWS connection.
  It's `vite preview` on 127.0.0.1 only, serving the same API as `npm run dev`. Run one or the other, not both: each connects to TWS with the same client id.
  The "Microtrader dev backend" scheduled task runs it through deploy\ensure-backend.ps1, as you and not elevated: when
  the computer starts, when the server is found not running, and when deploy-iis.ps1 starts the task after a deploy.
  -StopOnly stops the running server and returns; deploy-iis.ps1 uses it (elevated) first, so a server that an elevated
  shell started can't block the new one. The task starts a stopped server again within a few minutes: disable the task
  to keep it off.
  Logs: data\logs\backend.log and backend.err.log

  Throws unless the old server is gone and the new process is the one serving the port. Windows can report
  a listening port with no row or with owning PID 0, so the old server is also found by its command line.
  The server is started without inheriting this script's handles, so callers that pipe the output don't hang.
#>
param([int]$Port = 5191, [switch]$StopOnly)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

# Real PIDs listening on the port. PID 0 and 4 are what Windows reports when it can't name the owner.
function Get-PortOwners {
  @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 4 })
}

function Get-PreviewServers {
  $pattern = "vite(\.js)?`"?\s+preview\b.*--port[=\s]+`"?$Port\b"
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match $pattern } | Select-Object -ExpandProperty ProcessId)
}

function Test-PortAnswers {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $attempt = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    return ($attempt.AsyncWaitHandle.WaitOne(500) -and $client.Connected)
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Get-ErrorLogTail {
  try {
    $tail = Get-Content -LiteralPath $errLog -Tail 20 -ErrorAction Stop
    if ($tail) { return "`n--- backend.err.log ---`n" + ($tail -join "`n") }
  } catch { }
  return " (nothing in $errLog)"
}

if (-not $StopOnly -and -not (Test-Path (Join-Path $repo 'dist\index.html'))) { throw "No build in $repo\dist. Run deploy\deploy-iis.ps1" }

# Stop the previous server, then make sure it really went: a server left running would keep serving the old code.
$old = @(@(Get-PortOwners) + @(Get-PreviewServers) | Sort-Object -Unique)
foreach ($id in $old) {
  Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  Write-Host "  Stopped the previous Microtrader server (PID $id)"
}
$deadline = (Get-Date).AddSeconds(10)
while ($true) {
  $alive = @($old | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
  $portBusy = Test-PortAnswers
  if (-not $alive.Count -and -not $portBusy) { break }
  if ((Get-Date) -gt $deadline) {
    $who = if ($alive.Count) { "PID $($alive -join ', ') would not stop" } else { 'something this script could not identify is listening' }
    throw "Port $Port is still in use after trying to stop the old server: $who. The new code was not started."
  }
  Start-Sleep -Milliseconds 250
}
if ($StopOnly) { return }

$logDir = Join-Path $repo 'data\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$errLog = Join-Path $logDir 'backend.err.log'
$node = (Get-Command node -ErrorAction Stop).Source
$vite = Join-Path $repo 'node_modules\vite\bin\vite.js'

$outLog = Join-Path $logDir 'backend.log'

# Start-Process without -Redirect* goes through ShellExecute, which passes no handles to the new process.
# With -Redirect* the server would inherit the caller's output pipe, and anything reading this script's output through
# a pipe (CI, agent tools) would wait until the server stopped. cmd.exe writes the logs instead; it exits with node.
$command = "`"`"$node`" `"$vite`" preview --host 127.0.0.1 --port $Port --strictPort > `"$outLog`" 2> `"$errLog`"`""
$shell = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList "/d /s /c $command" `
  -WorkingDirectory $repo -WindowStyle Hidden -PassThru
$null = $shell.Handle  # Windows PowerShell only keeps ExitCode if the handle was read while the process was alive.
$serverId = $null      # node.exe, the child of $shell that owns the port

function Stop-NewServer {
  if ($serverId) { Stop-Process -Id $serverId -Force -ErrorAction SilentlyContinue }
  Stop-Process -Id $shell.Id -Force -ErrorAction SilentlyContinue
}
function Assert-NewServerAlive {
  if ($shell.HasExited) { throw "The new Microtrader server exited with code $($shell.ExitCode).$(Get-ErrorLogTail)" }
}

for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 500
  Assert-NewServerAlive
  if (-not $serverId) {
    $serverId = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($shell.Id) AND Name='node.exe'" |
      Select-Object -First 1 -ExpandProperty ProcessId
  }
  if (-not $serverId -or -not (Test-PortAnswers)) { continue }

  $owners = @(Get-PortOwners)
  if ($owners.Count -and $owners -notcontains $serverId) {
    Stop-NewServer
    throw "Port $Port belongs to PID $($owners -join ', '), not the new Microtrader server (PID $serverId).$(Get-ErrorLogTail)"
  }

  # A process that lost the port exits just after the port answers, so look once more before reporting success.
  Start-Sleep -Milliseconds 500
  Assert-NewServerAlive
  Write-Host "  Microtrader server listening on 127.0.0.1:$Port (PID $serverId)"
  return
}
Stop-NewServer
throw "The Microtrader server didn't start on port $Port within 20 seconds.$(Get-ErrorLogTail)"
