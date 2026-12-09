# Starts the unattended Sonic session in its own window, detached from VS Code / Claude,
# so it keeps running if either is closed. Usage:
#   powershell -ExecutionPolicy Bypass -File start-overnight.ps1 -StartAt 20:00
param([string]$StartAt = "")

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$py = Join-Path $here ".venv\Scripts\python.exe"
$script = Join-Path $here "sonic_overnight.py"
$argv = @("`"$script`"", "run")
if ($StartAt) { $argv += @("--start-at", $StartAt) }

$p = Start-Process -FilePath $py -ArgumentList $argv -WorkingDirectory $here -WindowStyle Minimized -PassThru
"Started process $($p.Id) at $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" | Tee-Object -FilePath (Join-Path $here "last-start.txt")
