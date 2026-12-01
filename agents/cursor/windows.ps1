param(
    [ValidateSet('Setup','Export','Import','Prepare','Requests','Result','Publish','Refresh','Sync','Pull','Status','Open','Verify')]
    [string]$Task = 'Open',
    [string]$Records,
    [string]$Request,
    [string]$Result,
    [string]$Source
)
$ErrorActionPreference = 'Stop'
$taskScriptsPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$taskBundledNodePath = Join-Path $taskScriptsPath 'runtime\node.exe'
$taskNodeCommand = Get-Command node -ErrorAction SilentlyContinue
$taskNodePath = if (Test-Path -LiteralPath $taskBundledNodePath) { $taskBundledNodePath } elseif ($taskNodeCommand) { $taskNodeCommand.Source } else { Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe' }
if (-not (Test-Path -LiteralPath $taskNodePath)) { throw 'Node.js 24 or later is required.' }
$taskRuntimePath = Join-Path $taskScriptsPath '.local'
$taskTemporaryPath = Join-Path $taskRuntimePath 'cursor-launch-tmp'
New-Item -ItemType Directory -Force -Path $taskTemporaryPath | Out-Null
$env:TEMP = $taskTemporaryPath
$env:TMP = $taskTemporaryPath
$env:TMPDIR = $taskTemporaryPath
$taskGitBin = Join-Path $env:ProgramFiles 'Git\bin'
if (Test-Path -LiteralPath $taskGitBin) { $env:PATH = "$taskGitBin;$env:PATH" }
$taskCliPath = Join-Path $taskScriptsPath 'cli.mjs'
Push-Location -LiteralPath $taskScriptsPath
try {
    if ($Task -eq 'Setup') {
        & $taskNodePath $taskCliPath init-cursor
        exit $LASTEXITCODE
    }
    $taskProfilePath = Join-Path $taskRuntimePath 'cursor-profile.json'
    if (-not $Source) {
        if (-not (Test-Path -LiteralPath $taskProfilePath)) {
            & $taskNodePath $taskCliPath init-cursor
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
        $taskProfile = Get-Content -LiteralPath $taskProfilePath -Raw | ConvertFrom-Json
        $Source = $taskProfile.sourceId
    }
    if ($Source -notmatch '^cursor-[a-z0-9-]+$') { throw 'Select a separate Cursor source.' }
    [string[]]$taskArguments = switch ($Task) {
        'Export' { @('cursor-export') }
        'Import' { if (-not $Records) { throw 'Import requires -Records with a project-local records file.' }; @('cursor-import','--records',$Records) }
        'Prepare' { @('cursor-prepare') }
        'Requests' { @('cursor-requests') }
        'Result' { if (-not $Request -or -not $Result) { throw 'Result requires -Request with a request ID and -Result with a project-local result file.' }; @('cursor-result','--request',$Request,'--result',$Result) }
        'Publish' { @('cursor-publish') }
        'Refresh' { @('refresh') }
        'Sync' { @('sync') }
        'Pull' { @('sync','--pull-only') }
        'Status' { @('status') }
        'Open' { @('start') }
        'Verify' { @('verify-sources','--expect-source',$Source) }
    }
    & $taskNodePath $taskCliPath @taskArguments --source $Source
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
