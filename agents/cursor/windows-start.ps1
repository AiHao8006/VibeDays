$ErrorActionPreference = 'Stop'
$taskScriptsPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$taskRuntimePath = Join-Path $taskScriptsPath '.local'
New-Item -ItemType Directory -Force -Path $taskRuntimePath | Out-Null
$taskLaunchId = [guid]::NewGuid().ToString('N')
$taskWrapperPath = Join-Path $PSScriptRoot 'windows.ps1'
Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"{0}"' -f $taskWrapperPath),'-Task','Open') -WorkingDirectory $taskScriptsPath -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskRuntimePath "cursor-launch-$taskLaunchId.log") -RedirectStandardError (Join-Path $taskRuntimePath "cursor-launch-$taskLaunchId.error.log")
