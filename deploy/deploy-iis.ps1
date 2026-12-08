<#
.SYNOPSIS
  Builds Microtrader and deploys it to local IIS.
    E:\Projects\microtrader\sites\main  ->  https://dev.microtrader.com

.DESCRIPTION
  1. Prerequisites: Node/npm, IIS, URL Rewrite, Application Request Routing (ARR)
  2. Runs the tests, then builds the Vue front-end (typecheck + Vite) into dist\
  3. App pool (no managed code) and IIS site bound to 127.0.0.1 only, http and https; hosts-file entry
  4. HTTPS: a self-signed certificate for the host name, created once, trusted on this computer only,
     and bound to port 443. Plain http redirects to https (deploy\web.config).
  5. ARR proxy: IIS serves the static files and forwards /api to the Microtrader Node server on 127.0.0.1:5191
  6. Copies dist\ into the site folder (mirrored: anything else there is deleted) plus deploy\web.config
  7. Restarts the Node server (the API, the bots engine and the TWS connection) through the
     "Microtrader dev backend" scheduled task, so it runs as you and not elevated. The task also starts it when the
     computer starts, before anyone signs in, and again within a few minutes whenever it isn't running
     (deploy\ensure-backend.ps1, copied to %ProgramData%\Microtrader so it's there even while the code drive isn't)
  8. Smoke test

  The site has no login and can place orders in an IBKR account, so it is bound to this computer only, web.config
  refuses requests from other machines, and the API checks the host as well.

  The database (code\data\microtrader.db) stays in the code folder, outside the site folder.
  The deployed server and `npm run dev` each connect to TWS with the same client id: run one of them at a time.

.EXAMPLE
  # Run PowerShell as Administrator, from E:\Projects\microtrader\code:
  .\deploy\deploy-iis.ps1

  # Deploy the existing dist\ without testing or building:
  .\deploy\deploy-iis.ps1 -SkipBuild
#>
#Requires -RunAsAdministrator
param(
    [string] $SitePath    = "E:\Projects\microtrader\sites\main",
    [string] $SiteName    = "Microtrader",
    [string] $AppPool     = "Microtrader",
    [string] $HostName    = "dev.microtrader.com",
    [int]    $Port        = 80,
    [int]    $HttpsPort   = 443,
    [int]    $BackendPort = 5191,          # must match preview.port in vite.config.ts and the /api rule in web.config
    [string] $CertThumbprint = "",         # use this certificate from LocalMachine\My instead of creating one
    [switch] $SkipTests,
    [switch] $SkipBuild                    # don't test or build; deploy the existing dist\
)

$ErrorActionPreference = "Stop"
$root     = Split-Path -Parent $PSScriptRoot
$dist     = Join-Path $root "dist"
$taskName = "Microtrader dev backend"
$HostName = $HostName.ToLowerInvariant()
function Step($m) { Write-Host "`n== $m" -ForegroundColor Green }

# ---------------------------------------------------------------- prerequisites
Step "Checking prerequisites"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js not found. Install it, then open a new PowerShell." }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw "npm not found. Install Node.js, then open a new PowerShell." }
if (-not (Get-Service W3SVC -ErrorAction SilentlyContinue)) { throw "IIS isn't installed. Turn on 'Internet Information Services' in Windows Features." }
if (-not (Test-Path "$env:windir\System32\inetsrv\rewrite.dll")) {
    throw "IIS URL Rewrite not found. Install it from https://www.iis.net/downloads/microsoft/url-rewrite"
}
if (-not (Test-Path "$env:ProgramFiles\IIS\Application Request Routing")) {
    throw "Application Request Routing not found. Install it from https://www.iis.net/downloads/microsoft/application-request-routing"
}
Import-Module WebAdministration

$siteFull = [IO.Path]::GetFullPath($SitePath).TrimEnd('\') + '\'
$rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
if ($rootFull.StartsWith($siteFull, [StringComparison]::OrdinalIgnoreCase) -or $siteFull.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "SitePath ($SitePath) and the code folder ($root) overlap. The deploy mirrors the build into the site folder and deletes anything else there."
}

# The person signed in at the console runs the Node server, even when this window was elevated with another account.
$runAs = (Get-CimInstance Win32_ComputerSystem).UserName
if (-not $runAs) { $runAs = "$env:USERDOMAIN\$env:USERNAME" }

# ---------------------------------------------------------------- build
Push-Location $root
try {
    if (-not $SkipBuild) {
        # Installed when missing, and again when package-lock.json changed since the last install (a new dependency).
        $installed = Join-Path $root "node_modules\.package-lock.json"
        $stale = (Test-Path $installed) -and ((Get-Item (Join-Path $root "package-lock.json")).LastWriteTime -gt (Get-Item $installed).LastWriteTime)
        if ($stale -or -not (Test-Path (Join-Path $root "node_modules\.bin\vite.cmd"))) {
            Step "Installing packages (npm ci)"
            # npm ci deletes node_modules, and Windows won't delete a native module a running process has loaded.
            # Stop the deployed server first (it is restarted below); anything else from this folder must be closed by hand.
            # The task is switched off meanwhile, or it would start the server again in the middle of the install.
            $paused = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            if ($paused) { $paused | Disable-ScheduledTask | Out-Null }
            $off = "The deployed server was stopped and its task is disabled, so it stays off until the next deploy."
            & (Join-Path $PSScriptRoot "start-backend.ps1") -Port $BackendPort -StopOnly
            $modules = [regex]::Escape((Join-Path $root "node_modules"))
            $users = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match $modules })
            if ($users.Count) {
                $list = ($users | ForEach-Object { "  PID $($_.ProcessId): $($_.CommandLine)" }) -join "`n"
                throw "These processes use $root\node_modules, so npm ci can't replace it. Stop them (for example npm run dev, or vitest), then deploy again. $off`n$list"
            }
            npm ci --no-audit --no-fund
            if ($LASTEXITCODE) { throw "npm ci failed. $off" }
            # Installed: the task may start the server again while the tests and the build run.
            if ($paused) { $paused | Enable-ScheduledTask | Out-Null }
        }
        if (-not $SkipTests) {
            Step "Running the tests"
            npm test
            if ($LASTEXITCODE) { throw "Tests failed; nothing was deployed." }
        }
        Step "Building (typecheck + Vite)"
        npm run build
        if ($LASTEXITCODE) { throw "Build failed; nothing was deployed." }
    }
} finally { Pop-Location }
if (-not (Test-Path (Join-Path $dist "index.html"))) { throw "No build in $dist. Run without -SkipBuild." }

# ---------------------------------------------------------------- app pool
Step "Configuring app pool $AppPool"
if (-not (Test-Path "IIS:\AppPools\$AppPool")) { New-WebAppPool -Name $AppPool | Out-Null }
$pool = "IIS:\AppPools\$AppPool"
Set-ItemProperty $pool -Name managedRuntimeVersion -Value ""     # static files and a reverse proxy: no .NET code runs here
Set-ItemProperty $pool -Name processModel.identityType -Value "ApplicationPoolIdentity"

# ---------------------------------------------------------------- copy
Step "Copying the build to $SitePath"
New-Item -ItemType Directory -Force -Path $SitePath | Out-Null
robocopy $dist $SitePath /MIR /R:3 /W:2 /NP /NFL /NDL /NJH /XF web.config | Out-Host
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }
$global:LASTEXITCODE = 0
Copy-Item (Join-Path $PSScriptRoot "web.config") (Join-Path $SitePath "web.config") -Force
icacls $SitePath /grant "IIS_IUSRS:(OI)(CI)RX" "IUSR:(OI)(CI)RX" /T /Q | Out-Null

# ---------------------------------------------------------------- IIS site, this computer only
Step "Configuring IIS site $SiteName"
if (-not (Get-Website -Name $SiteName)) {
    New-Website -Name $SiteName -PhysicalPath $SitePath -ApplicationPool $AppPool -IPAddress "127.0.0.1" -Port $Port -HostHeader $HostName | Out-Null
} else {
    Set-ItemProperty "IIS:\Sites\$SiteName" -Name physicalPath -Value $SitePath
    Set-ItemProperty "IIS:\Sites\$SiteName" -Name applicationPool -Value $AppPool
    if (-not (Get-WebBinding -Name $SiteName -Protocol http -IPAddress "127.0.0.1" -Port $Port -HostHeader $HostName)) {
        New-WebBinding -Name $SiteName -Protocol http -IPAddress "127.0.0.1" -Port $Port -HostHeader $HostName
    }
}

# ---------------------------------------------------------------- HTTPS certificate
Step "HTTPS certificate for $HostName"
$friendly = "Microtrader local ($HostName)"
if ($CertThumbprint) {
    $thumb = ($CertThumbprint -replace '[^0-9A-Fa-f]', '').ToUpper()
    if (-not (Test-Path "Cert:\LocalMachine\My\$thumb")) { throw "Certificate $thumb isn't in LocalMachine\My (Personal)." }
    $cert = Get-Item "Cert:\LocalMachine\My\$thumb"
} else {
    # Reuse the one from an earlier deploy while it has more than 30 days left; otherwise make a new one.
    $cert = Get-ChildItem Cert:\LocalMachine\My |
        Where-Object { $_.FriendlyName -eq $friendly -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date).AddDays(30) -and ($_.DnsNameList.Unicode -contains $HostName) } |
        Sort-Object NotAfter -Descending | Select-Object -First 1
    if ($cert) { Write-Host "Using the existing certificate $($cert.Thumbprint), valid until $($cert.NotAfter.ToString('yyyy-MM-dd'))" }
    else {
        # Server authentication only, private key not exportable: it can't sign other certificates or be copied off this machine.
        $cert = New-SelfSignedCertificate -DnsName $HostName -CertStoreLocation "Cert:\LocalMachine\My" -FriendlyName $friendly `
            -NotAfter (Get-Date).AddYears(2) -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 `
            -KeyExportPolicy NonExportable -KeyUsage DigitalSignature, KeyEncipherment -TextExtension @("2.5.29.37={text}1.3.6.1.5.5.7.3.1")
        Write-Host "Created certificate $($cert.Thumbprint), valid until $($cert.NotAfter.ToString('yyyy-MM-dd'))"
    }
    # Trust it on this computer (public part only), so browsers show no warning.
    if (-not (Test-Path "Cert:\LocalMachine\Root\$($cert.Thumbprint)")) {
        $public = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList (, $cert.Export("Cert"))
        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store -ArgumentList "Root", "LocalMachine"
        $store.Open("ReadWrite")
        try { $store.Add($public) } finally { $store.Close() }
        Write-Host "Added it to this computer's trusted root certificates"
    }
}
if (-not (Get-WebBinding -Name $SiteName -Protocol https -IPAddress "127.0.0.1" -Port $HttpsPort -HostHeader $HostName)) {
    New-WebBinding -Name $SiteName -Protocol https -IPAddress "127.0.0.1" -Port $HttpsPort -HostHeader $HostName -SslFlags 1   # 1 = SNI
}
$binding = Get-WebBinding -Name $SiteName -Protocol https -IPAddress "127.0.0.1" -Port $HttpsPort -HostHeader $HostName
if ($binding.certificateHash -ne $cert.Thumbprint) {
    if ($binding.certificateHash) { $binding.RemoveSslCertificate() }
    $binding.AddSslCertificate($cert.Thumbprint, "My")
    Write-Host "Bound the certificate to https://${HostName}:$HttpsPort"
}

# Any binding not on 127.0.0.1 (one added by hand on *, say) would put the site on the network: remove it.
foreach ($b in @(Get-WebBinding -Name $SiteName)) {
    if (-not $b.bindingInformation.StartsWith("127.0.0.1:")) {
        Remove-WebBinding -Name $SiteName -BindingInformation $b.bindingInformation -Protocol $b.protocol
        Write-Host "Removed binding $($b.protocol) $($b.bindingInformation) (not on 127.0.0.1)"
    }
}

# ---------------------------------------------------------------- hosts file
$hostsFile = "$env:SystemRoot\System32\drivers\etc\hosts"
if (-not (Select-String -Path $hostsFile -Pattern "^\s*[^#]*\s$([regex]::Escape($HostName))(\s|$)" -Quiet)) {
    Add-Content -Path $hostsFile -Value "`r`n127.0.0.1`t$HostName`t# $SiteName" -Encoding ASCII
    Write-Host "Added $HostName to the hosts file"
}

# ---------------------------------------------------------------- ARR proxy for /api
Step "Reverse proxy /api -> 127.0.0.1:$BackendPort"
# These ARR settings are machine-wide (other local sites that proxy use the same values).
$apphost = "MACHINE/WEBROOT/APPHOST"
Set-WebConfigurationProperty -PSPath $apphost -Filter "system.webServer/proxy" -Name "enabled" -Value $true
# Keep Host: dev.microtrader.com so the API's host and same-origin checks pass.
Set-WebConfigurationProperty -PSPath $apphost -Filter "system.webServer/proxy" -Name "preserveHostHeader" -Value $true
Set-WebConfigurationProperty -PSPath $apphost -Filter "system.webServer/proxy" -Name "timeout" -Value "00:02:00"
$varFilter = "system.webServer/rewrite/allowedServerVariables"
$vars = Get-WebConfigurationProperty -PSPath $apphost -Location $SiteName -Filter $varFilter -Name collection
if (-not ($vars | Where-Object name -eq "HTTP_X_FORWARDED_PROTO")) {
    Add-WebConfigurationProperty -PSPath $apphost -Location $SiteName -Filter $varFilter -Name "." -Value @{ name = "HTTP_X_FORWARDED_PROTO" }
}

# ---------------------------------------------------------------- Node server (api + bots engine)
Step "Restarting the Microtrader server as $runAs"
$start = Join-Path $PSScriptRoot "start-backend.ps1"
# The task runs a copy of ensure-backend.ps1 on the system drive, with that folder as its working directory: when
# Windows starts, the drive with the code may not be ready, and a task whose script or working directory is missing
# fails at once (0x8007010B) instead of waiting. The copy waits for the code folder, then runs start-backend.ps1.
$launcherDir = Join-Path $env:ProgramData "Microtrader"
$launcher = Join-Path $launcherDir "ensure-backend.ps1"
New-Item -ItemType Directory -Force -Path $launcherDir | Out-Null
Copy-Item (Join-Path $PSScriptRoot "ensure-backend.ps1") $launcher -Force
$action = New-ScheduledTaskAction -Execute "powershell.exe" -WorkingDirectory $launcherDir `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`" -Repo `"$root`" -Port $BackendPort"
# When the computer starts, and every 5 minutes from then on (the launcher does nothing while the server answers).
$triggers = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5))
)
# S4U: runs whether or not you're signed in, with no password stored. Never elevated.
$principal = New-ScheduledTaskPrincipal -UserId $runAs -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Principal $principal -Settings $settings `
    -Description "Microtrader api on 127.0.0.1:$BackendPort for https://$HostName (code: $root). Starts it with the computer and whenever it isn't running." -Force | Out-Null

# Stop the old server from here: one started from an elevated shell can't be stopped by the non-elevated task.
& $start -Port $BackendPort -StopOnly
$startedAt = (Get-Date).AddSeconds(-2)
Start-ScheduledTask -TaskName $taskName
# The task can take most of a minute on a busy machine before node even starts, then up to 20 s more for the port.
$waitSeconds = 180
$deadline = (Get-Date).AddSeconds($waitSeconds)
do {
    Start-Sleep -Seconds 1
    $info = Get-ScheduledTaskInfo -TaskName $taskName
    $state = (Get-ScheduledTask -TaskName $taskName).State
    if ((Get-Date) -gt $deadline) { throw "The '$taskName' task didn't finish within $waitSeconds seconds (state: $state). Check data\logs\backend.log: the server may still be starting." }
} while ($state -eq "Running" -or $info.LastRunTime -lt $startedAt)
# Read the result again now that the task has finished: the read inside the loop can come from just before it did,
# while the result still said "running" (267009).
$info = Get-ScheduledTaskInfo -TaskName $taskName
if ($info.LastTaskResult -ne 0) {
    $errLog = Join-Path $root "data\logs\backend.err.log"
    $tail = if (Test-Path $errLog) { (Get-Content $errLog -Tail 20) -join "`n" } else { "(no $errLog)" }
    throw "The Microtrader server didn't start (task result $($info.LastTaskResult)). The launcher's own log is %LOCALAPPDATA%\Microtrader\backend-launcher.log, in the profile of $runAs.`n$tail"
}
Write-Host "Server listening on 127.0.0.1:$BackendPort"

# ---------------------------------------------------------------- start + smoke test
Step "Starting"
Start-WebAppPool -Name $AppPool -ErrorAction SilentlyContinue
Start-Website -Name $SiteName -ErrorAction SilentlyContinue

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$url = "https://$HostName" + $(if ($HttpsPort -ne 443) { ":$HttpsPort" })
$httpUrl = "http://$HostName" + $(if ($Port -ne 80) { ":$Port" })
$ok = $true
try {
    # Plain http must hand over to https without serving anything itself.
    $plain = [Net.WebRequest]::Create("$httpUrl/")
    $plain.AllowAutoRedirect = $false
    $plain.Timeout = 30000
    $resp = try { $plain.GetResponse() } catch [Net.WebException] { $_.Exception.Response }
    $location = if ($resp) { $resp.Headers["Location"] }
    if ($resp) { $resp.Close() }
    if ($location -notlike "$url/*") { throw "$httpUrl did not redirect to $url (got '$location')." }
    Write-Host "$httpUrl -> redirects to https"
    $page = Invoke-WebRequest "$url/" -UseBasicParsing -TimeoutSec 30
    if ($page.Content -notmatch "<div id=`"app`">") { throw "The home page isn't the Microtrader page." }
    Write-Host "/ -> $($page.StatusCode)"
    $r = Invoke-WebRequest "$url/api/state" -UseBasicParsing -TimeoutSec 60
    Write-Host "/api/state -> $($r.StatusCode)"
} catch { $ok = $false; Write-Warning "Smoke test failed: $($_.Exception.Message)" }
if (-not $ok) {
    Write-Host "Check $root\data\logs\backend.err.log for the Node server, and Event Viewer or the IIS logs for the site, then run this again." -ForegroundColor Yellow
    exit 1
}

Write-Host "`nMicrotrader is deployed: $url" -ForegroundColor Green
Write-Host "  Site folder : $SitePath"
Write-Host "  Server      : 127.0.0.1:$BackendPort, task '$taskName' (as $runAs; starts with the computer, checked every 5 minutes)"
Write-Host "  Database    : $root\data\microtrader.db   (back it up)"
Write-Host "  Firefox only: set security.enterprise_roots.enabled = true in about:config to trust the certificate."
