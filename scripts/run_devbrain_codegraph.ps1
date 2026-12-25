<#
.SYNOPSIS
Read local CodeGraph, DevBrain, OpenAPI and Archify evidence for a registered worktree.
.DESCRIPTION
Only Index starts CodeGraph, once, in the foreground. Other actions never build or
refresh the graph. Defaults to the caller's current directory. Output is a single JSON value.
See docs/devbrain/CODEGRAPH_ADAPTER.md.
.EXAMPLE
& ".\scripts\run_devbrain_codegraph.ps1" -Worktree . -Action Status -CodexReadOnly
.EXAMPLE
& ".\scripts\run_devbrain_codegraph.ps1" -Action Lookup -Symbol record_payment -Limit 3
.EXAMPLE
& ".\scripts\run_devbrain_codegraph.ps1" -Action Route -Method POST -Path /api/v1/billing/payments
.EXAMPLE
& ".\scripts\run_devbrain_codegraph.ps1" -Action Client -File frontend/src/api/queue.ts -Line 359
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Status', 'Index', 'Lookup', 'Route', 'Client')]
    [string] $Action,
    [ValidateNotNullOrEmpty()]
    [string] $Worktree = '.',
    [string] $Symbol,
    [string] $File,
    [int] $Line,
    [string] $Method,
    [string] $Path,
    [string] $TaskId,
    [ValidateRange(1, 15)]
    [int] $Limit = 6,
    [switch] $CodexReadOnly,
    [switch] $Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
try {
    $resolved = Resolve-Path -LiteralPath $Worktree -ErrorAction Stop
    if ($resolved.Provider.Name -ne 'FileSystem') { throw 'invalid_worktree' }
    $target = $resolved.ProviderPath
} catch {
    Write-Output '{"error":"invalid_worktree"}'
    exit 2
}

if ($CodexReadOnly) {
    if ($Action -eq 'Index' -or $Force) { throw 'Build actions are unavailable in read-only mode.' }
    $command = @((Get-Process -Id $PID).Path, '-NoProfile', '-NoLogo', '-NonInteractive',
        '-File', $PSCommandPath, '-Worktree', $target, '-Action', $Action, '-Limit', "$Limit")
    foreach ($name in 'Symbol', 'File', 'Line', 'Method', 'Path', 'TaskId') {
        if ($PSBoundParameters.ContainsKey($name)) {
            $command += @("-$name", [string]$PSBoundParameters[$name])
        }
    }
    & (Join-Path $PSScriptRoot 'run_codex_readonly.ps1') -Worktree $target -Command $command
    exit $LASTEXITCODE
}

$arguments = @('-B', '-E', '-s', '-S', (Join-Path $PSScriptRoot 'devbrain_codegraph.py'), $Action.ToLowerInvariant(), "--limit=$Limit", "--worktree=$target")
foreach ($name in 'Symbol', 'File', 'Line', 'Method', 'Path', 'TaskId') {
    if ($PSBoundParameters.ContainsKey($name)) {
        $key = if ($name -eq 'TaskId') { 'task-id' } else { $name.ToLowerInvariant() }
        $arguments += "--$key=$($PSBoundParameters[$name])"
    }
}
if ($Force) { $arguments += '--force' }

Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
try {
    & (Join-Path $PSScriptRoot 'run_python.ps1') -PythonArgs $arguments 6>$null
    $exitCode = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $exitCode
