#requires -Version 5.1
# Extract only the two decision functions. Never source the watchdog, its
# top-level checks, restart implementation, task, file writes or tunnel logic.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$path = Join-Path $PSScriptRoot '../ops/windows/watchdog_runtime.ps1'
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
    $path, [ref]$null, [ref]$parseErrors
)
if ($parseErrors.Count) { throw 'Watchdog syntax error' }
foreach ($name in 'Test-UvicornLive', 'Invoke-UvicornWatchdog') {
    $definition = $ast.Find({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $false)
    if (-not $definition) { throw "Missing $name" }
    Set-Item -Path "Function:$name" -Value $definition.Body.GetScriptBlock()
}

$Port = 1
$HealthTimeoutSec = 5
$FailureThreshold = [int]($ast.ParamBlock.Parameters[0].DefaultValue.Value)
if ($FailureThreshold -ne 3) { throw 'Unexpected default threshold' }
$script:Failures = 0
$script:Restarts = 0
$script:Responses = [System.Collections.Generic.Queue[string]]::new()
$script:DatabaseReady = $false
$script:ReadinessChecks = 0

function Get-ConsecutiveFailures { return $script:Failures }
function Set-ConsecutiveFailures([int]$Count) { $script:Failures = $Count }
function Write-WatchdogLog([string]$Message) { }
function Invoke-UvicornRestart { $script:Restarts++ }

function Invoke-RestMethod {
    [CmdletBinding()]
    param($Uri, $TimeoutSec, $MaximumRedirection)
    if ($Uri -eq 'http://127.0.0.1:1/api/v1/health') {
        $script:ReadinessChecks++
        if (-not $script:DatabaseReady) { throw 'SYNTHETIC readiness HTTP 503' }
        return @{ok = $true}
    }
    if ($Uri -ne 'http://127.0.0.1:1/api/v1/status' -or $TimeoutSec -ne 5 -or
        $MaximumRedirection -ne 0) { throw 'Unexpected synthetic request' }
    switch ($script:Responses.Dequeue()) {
        'ok' { return @{status = 'ok'} }
        'invalid' { return @{status = 'error'} }
        default { throw 'SYNTHETIC transport unavailable' }
    }
}

function Test-WatchdogCycle([string[]]$Replies, [int]$ExpectedFailures, [int]$ExpectedRestarts) {
    foreach ($reply in $Replies) { $script:Responses.Enqueue($reply) }
    Invoke-UvicornWatchdog
    if ($script:Failures -ne $ExpectedFailures -or $script:Restarts -ne $ExpectedRestarts -or
        $script:ReadinessChecks -ne 0 -or $script:Responses.Count -ne 0) {
        throw "Unexpected watchdog decision after $Replies"
    }
}

# A sustained database outage and recovery leave the same process running.
1..5 | ForEach-Object { Test-WatchdogCycle @('ok') 0 0 }
$script:DatabaseReady = $true
Test-WatchdogCycle @('ok') 0 0
Test-WatchdogCycle @('down') 1 0
Test-WatchdogCycle @('invalid') 2 0
Test-WatchdogCycle @('ok') 0 0
# First real outage reaches the threshold. Post-restart liveness clears it
# even when database readiness is still unavailable.
$script:DatabaseReady = $false
Test-WatchdogCycle @('down') 1 0
Test-WatchdogCycle @('down') 2 0
Test-WatchdogCycle @('down', 'ok') 0 1
Test-WatchdogCycle @('down') 1 1
Test-WatchdogCycle @('down') 2 1
Test-WatchdogCycle @('down', 'down') 3 2
Test-WatchdogCycle @('ok') 0 2
Write-Output 'PASS: 16 synthetic cycles, zero readiness probes and two simulated restarts'
