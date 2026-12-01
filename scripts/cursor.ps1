param(
    [string]$Task = 'Open',
    [string]$Records,
    [string]$Request,
    [string]$Result,
    [string]$Source
)
& (Join-Path $PSScriptRoot '../agents/cursor/windows.ps1') @PSBoundParameters
exit $LASTEXITCODE
