# Installs the reader as an offline Windows app: builds the offline web app,
# loads it once into a dedicated browser profile and adds shortcuts (Start Menu
# and Desktop) that open it in an app window. No server is needed afterwards.
# Run from the repository root:
#   powershell -ExecutionPolicy Bypass -File apps\pwa\install-windows.ps1 -Release
# Re-run it to update after changes.
#
# -Release: the public edition, "Adaptive Reader": port 5180, profile
#   %LOCALAPPDATA%\AdaptiveReader\profile, "Adaptive Reader" shortcuts.
# Without it: the development edition, "Reader": port 5179 (the lab dev
#   server's origin, so it shares that origin's reading data), profile
#   %USERPROFILE%\.reader-app\profile, "Reader" shortcuts. Stop the lab dev
#   server first.
# The two editions never share a port, profile or shortcut, so installing one
# leaves the other and its reading data untouched.
param([switch]$Release)
$ErrorActionPreference = "Stop"
if ($Release) {
  $edition = "release"; $name = "Adaptive Reader"; $port = 5180
  $profileDir = Join-Path $env:LOCALAPPDATA "AdaptiveReader\profile"
  $description = "Adaptive Reader (offline)"
} else {
  $edition = "development"; $name = "Reader"; $port = 5179
  $profileDir = Join-Path $env:USERPROFILE ".reader-app\profile"
  $description = "Reader (offline, personal evaluation build)"
}
$repo = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$candidates = @(
  "$env:USERPROFILE\scoop\apps\brave\current\brave.exe",
  "$env:LOCALAPPDATA\BraveSoftware\Brave-Browser\Application\brave.exe",
  "$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
)
$browser = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $browser) { throw "No Chromium-based browser found (Brave, Edge or Chrome)." }
New-Item -ItemType Directory -Force $profileDir | Out-Null

Push-Location $repo
$oldEdition = $env:READER_EDITION; $oldPort = $env:PORT
try {
  $env:READER_EDITION = $edition; $env:PORT = "$port"
  npm run -s app:pwa
  if ($LASTEXITCODE -ne 0) { throw "build failed" }
  node apps\pwa\prime.mjs $browser $profileDir
  if ($LASTEXITCODE -ne 0) { throw "loading the app into the profile failed" }
} finally { $env:READER_EDITION = $oldEdition; $env:PORT = $oldPort; Pop-Location }

$args = "--user-data-dir=`"$profileDir`" --app=http://127.0.0.1:$port/app/index.html --no-first-run --no-default-browser-check"
$shell = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath("Programs"), [Environment]::GetFolderPath("Desktop"))) {
  $lnk = $shell.CreateShortcut((Join-Path $dir "$name.lnk"))
  $lnk.TargetPath = $browser
  $lnk.Arguments = $args
  $lnk.WorkingDirectory = Split-Path $browser
  $lnk.IconLocation = "$browser,0"
  $lnk.Description = $description
  $lnk.Save()
  Write-Host "Shortcut: $(Join-Path $dir "$name.lnk")"
}
Write-Host "Done. Open $name from the Start Menu or the Desktop; it runs offline."
