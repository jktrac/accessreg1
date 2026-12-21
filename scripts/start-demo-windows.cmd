@echo off
rem TracRegisterOne: demonstration with sample data (Windows 10 or 11).
rem
rem Put this file in any folder and double-click it. It downloads the latest version next to this file, builds a sample
rem database (a made-up company: 3 campuses, 100 terminals, 500 employees, contractors, visitors and 90 days of
rem transactions ending now) and starts the app on it, on its own port.
rem
rem The sample data is built again on each day you start it. Everything in it is invented. The user names and the
rem password are shown in this window and saved in "demo-logins.txt". To stop the app: close this window.
rem
rem The lines below hand over to PowerShell, which is part of Windows. Nothing is installed and nothing outside this
rem folder is changed.
title TracRegisterOne demonstration
set "AR_SELF=%~f0"
set "AR_HERE=%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$t = [IO.File]::ReadAllText($env:AR_SELF); $i = $t.IndexOf('#POWERSHELL' + '#'); Invoke-Expression $t.Substring($i + 12)"
echo.
pause
exit /b
#POWERSHELL#
$ErrorActionPreference = 'Stop'
$here = $env:AR_HERE.TrimEnd('\')
$app = Join-Path $here 'app'; $db = Join-Path $here 'demo-data.db'; $logins = Join-Path $here 'demo-logins.txt'; $port = 8095
$key = 'demo-data-key-not-a-secret'   # not a secret: the sample data holds nothing real
$zipUrl = 'https://github.com/jktrac/accessreg1/archive/refs/heads/main.zip'
function Say($m) { Write-Host ''; Write-Host $m }
function Halt($m) { Say $m; throw 'stopped' }
function VersionOf($dir) { $f = Join-Path $dir 'package.json'; if (Test-Path $f) { try { return (Get-Content -Raw $f | ConvertFrom-Json).version } catch { return '' } } return '' }

try {
  # ---- Node.js
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Halt 'Node.js is not installed. Install version 22 or newer from https://nodejs.org (the Windows Installer), then run this again.' }
  $major = [int]((& node -p 'process.versions.node.split(String.fromCharCode(46))[0]') | Select-Object -First 1)
  if ($major -lt 22) { Halt "Node.js $major is too old. Install version 22 or newer from https://nodejs.org." }

  # ---- update: fetch the latest version; keep the one already here if the download fails
  Say 'Looking for the latest version...'
  $updated = $false
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('accessreg-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $got = $false
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $ProgressPreference = 'SilentlyContinue'
      Invoke-WebRequest -Uri $zipUrl -OutFile (Join-Path $tmp 'app.zip') -UseBasicParsing -TimeoutSec 90
      Expand-Archive -Path (Join-Path $tmp 'app.zip') -DestinationPath (Join-Path $tmp 'new') -Force
      $src = (Get-ChildItem -Directory (Join-Path $tmp 'new') | Select-Object -First 1).FullName   # the folder in the download carries the repository's name
      $got = $src -and (Test-Path (Join-Path $src 'src\main.ts'))
    } catch { $got = $false }
    if ($got) {
      $new = VersionOf $src; $old = VersionOf $app
      if ($new -ne $old) {
        if (Test-Path "$app.previous") { Remove-Item -Recurse -Force "$app.previous" }
        if (Test-Path $app) { Move-Item $app "$app.previous" }
        Move-Item $src $app
        if ($old) { Write-Host "Updated $old -> $new." } else { Write-Host "Downloaded version $new." }
        $updated = $true
      } else { Write-Host "Already on the latest version ($new)." }
    } elseif (Test-Path (Join-Path $app 'src\main.ts')) { Write-Host 'Could not download (no internet?). Starting the version already here.' }
    else { Halt 'Could not download the app and there is no earlier copy here. Check the internet connection and try again.' }
  } finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
  if (-not (Test-Path (Join-Path $app 'scripts\demo-data.ts'))) { Halt 'This version of the app has no sample data builder. Connect to the internet and run this again.' }

  # ---- stop a copy that is still running on this port
  try {
    $busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($busy) { Write-Host "Stopping the copy already running on port $port."; Stop-Process -Id $busy.OwningProcess -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1 }
  } catch { }
  Set-Location $app

  # ---- sample data: built once a day, and again after an update
  $env:ACCESSCTL_SECRET_KEY = $key
  $today = (Get-Date).ToString('yyyy-MM-dd')
  $built = if (Test-Path $db) { (Get-Item $db).LastWriteTime.ToString('yyyy-MM-dd') } else { '' }
  if (($built -ne $today) -or $updated) {
    Say 'Building the sample data (about half a minute)...'
    if (Test-Path $db) { Remove-Item -Force $db }
    & cmd /c "node --no-warnings scripts\demo-data.ts ""$db"" > ""$logins.new"" 2>&1"
    if ($LASTEXITCODE -ne 0) { if (Test-Path "$logins.new") { Get-Content "$logins.new" | Write-Host }; Halt 'The sample data could not be built (see above).' }
    Move-Item -Force "$logins.new" $logins
  } else { Write-Host 'Using the sample data built earlier today.' }
  $show = $false
  foreach ($line in (Get-Content $logins)) {
    if ($line -like 'Sign in with any of these*') { $show = $true }
    if ($line -like 'Start the app on this data*') { $show = $false }
    if ($show) { Write-Host $line }
  }

  # ---- open the browser once the app answers, then run the app in this window
  $url = "http://localhost:$port"
  Start-Job -ArgumentList $url -ScriptBlock { param($u) for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 500; try { Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 2 | Out-Null; Start-Process $u; break } catch { } } } | Out-Null
  Say "Starting the demonstration on $url"
  Write-Host 'The 100 simulated terminals are loaded in the first two minutes; the screens work meanwhile.'
  Write-Host 'Leave this window open while you use it. Close the window to stop.'
  $env:PORT = "$port"; $env:ACCESSCTL_DEMO = '1'; $env:ACCESSCTL_PLATFORM = 'supplier'; $env:ACCESSCTL_DB = $db; $env:ACCESSCTL_BACKUP = 'off'
  do { & node --no-warnings src\main.ts } while ($LASTEXITCODE -eq 75)   # 75: the app asks to be started again (a client was put back from a backup)
  if ($LASTEXITCODE -ne 0) { Say 'The app stopped with an error (see above).' }
} catch {
  if ("$_" -ne 'stopped') { Say "Something went wrong: $_" }
}
