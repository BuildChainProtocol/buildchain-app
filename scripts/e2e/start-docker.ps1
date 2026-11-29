# Starts Docker Desktop for the end-to-end rig.
#
# On this machine Docker Desktop leaves socket files behind when it stops, and
# Windows will not let it remove them on the next start ("The file cannot be
# accessed by the system"), so the engine never comes up. This moves the
# folders that hold them aside (nothing is deleted) and then starts Docker.
#
#   powershell -File scripts\e2e\start-docker.ps1
$ErrorActionPreference = 'SilentlyContinue'
$engine = & docker version --format '{{.Server.Version}}' 2>$null
if ("$engine" -match '^\d') { "Docker is already running ($engine)"; exit 0 }

Get-Process 'Docker Desktop', 'com.docker.backend', 'com.docker.build' | Stop-Process -Force
Start-Sleep -Seconds 3
$n = 0
foreach ($dir in @("$env:LOCALAPPDATA\Docker\run", "$env:LOCALAPPDATA\docker-secrets-engine")) {
  if (Test-Path $dir) {
    $n++
    Rename-Item $dir "$dir.stale-$(Get-Date -Format 'yyyyMMdd-HHmmss')-$n"
    "moved aside: $dir"
  }
}
Start-Process 'C:\Program Files\Docker\Docker\Docker Desktop.exe' -WindowStyle Minimized
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Seconds 5
  $job = Start-Job { & docker version --format '{{.Server.Version}}' 2>$null }
  if (Wait-Job $job -Timeout 10) { $engine = Receive-Job $job }
  Remove-Job $job -Force
  if ("$engine" -match '^\d') { "Docker is up ($engine)"; exit 0 }
}
"Docker did not start. See $env:LOCALAPPDATA\Docker\log\host\com.docker.backend.exe.log"
exit 1
