$ErrorActionPreference = 'Stop'
$taskScriptsPath = Split-Path -Parent $PSScriptRoot
$taskLauncherPath = Join-Path $taskScriptsPath 'VibeDays.exe'
if (-not (Test-Path -LiteralPath $taskLauncherPath)) { throw 'VibeDays.exe is missing. Invoke the VibeDays Skill so an Agent can build or install the application package.' }
Start-Process -FilePath $taskLauncherPath -WorkingDirectory $taskScriptsPath -WindowStyle Hidden
