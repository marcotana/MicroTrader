<#
  Makes sure the Microtrader Node server is running; starts it when it isn't. This is what the "Microtrader dev backend"
  scheduled task runs: when the computer starts (before anyone signs in) and every few minutes after that, so a server
  that died is started again.

  deploy-iis.ps1 copies this file to %ProgramData%\Microtrader and the task runs that copy: the code folder is on a
  drive that may not be ready when Windows starts, and a task whose script isn't there fails before it can wait.
  Edit this file, not the copy.

  Does nothing when the server already answers on -Port, or when `npm run dev` answers on -DevPort: both connect to TWS
  with the same client id, so only one may run. Otherwise it waits up to -WaitSeconds for the code folder, then runs
  deploy\start-backend.ps1 from it.

  To keep the deployed server off (to use `npm run dev` for longer than a few minutes, say), disable the task first:
    Disable-ScheduledTask "Microtrader dev backend"    # Enable-ScheduledTask turns it back on

  Log: %LOCALAPPDATA%\Microtrader\backend-launcher.log (starts and failures only, not the checks that found it running)
  Exit code: 0 running or started, 1 the start failed, 2 the code folder never appeared. The task retries on 1 and 2.
#>
param(
  [Parameter(Mandatory)][string]$Repo,
  [int]$Port = 5191,
  [int]$DevPort = 5190,
  [int]$WaitSeconds = 300
)
$ErrorActionPreference = 'Stop'

$logDir = Join-Path $env:LOCALAPPDATA 'Microtrader'
$log = Join-Path $logDir 'backend-launcher.log'
function Write-Log([string]$message) {
  try {
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 1MB) {
      $keep = Get-Content -LiteralPath $log -Tail 200
      Set-Content -LiteralPath $log -Value $keep -Encoding UTF8
    }
    Add-Content -LiteralPath $log -Value ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message.Trim()) -Encoding UTF8
  } catch { }   # a log that can't be written must not stop the server from starting
}

function Test-PortAnswers([int]$p) {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $attempt = $client.BeginConnect('127.0.0.1', $p, $null, $null)
    return ($attempt.AsyncWaitHandle.WaitOne(1000) -and $client.Connected)
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

if (Test-PortAnswers $Port) { exit 0 }
if (Test-PortAnswers $DevPort) { exit 0 }

# .NET paths, not Join-Path and Test-Path: those throw while the drive doesn't exist, which is the case being waited for.
$start = [IO.Path]::Combine($Repo, 'deploy\start-backend.ps1')
$waited = $false
$deadline = (Get-Date).AddSeconds($WaitSeconds)
while (-not [IO.File]::Exists($start)) {
  if ((Get-Date) -gt $deadline) {
    Write-Log "Not started: $start wasn't there after $WaitSeconds seconds. Is the drive connected?"
    exit 2
  }
  $waited = $true
  Start-Sleep -Seconds 5
}
if ($waited) { Write-Log "Waited for $Repo to appear" }

# In a new PowerShell: this one started before the drive appeared and may not see it. 'Continue', because Windows
# PowerShell turns each line a program writes to stderr into an error, and start-backend.ps1 reports failures there.
$ErrorActionPreference = 'Continue'
$output = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $start -Port $Port 2>&1 | Out-String
$code = $LASTEXITCODE
if ($code) {
  Write-Log "Start failed (exit code $code): $output"
  exit 1
}
Write-Log $output
exit 0
