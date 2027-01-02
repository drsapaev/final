"""Exercise the actual deploy script with every host mutation replaced.

No real git sync, process kill/start, HTTP call, migration or release proof:
all commands are mocked inside a disposable PowerShell child. Only the
hard-coded root, mutex name and Python executable are redirected; the
script's control flow is executed unchanged.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "scripts" / "deploy_restart.ps1"

HARNESS = r"""
$ErrorActionPreference = 'Stop'
$script:Revision = 'a' * 40
$script:OtherRevision = 'b' * 40
$script:RemoteRevision = $script:Revision
$script:LocalRevision = $script:Revision
$script:Started = $false
$script:Migrated = $false
$script:FreshHealth = $false
$script:LaunchId = $null
$script:Listener = 12001
$script:Pending = $env:PROBE_SCENARIO -eq 'pending-restart'
if ($env:PROBE_SCENARIO -like 'auto-*') { $script:LocalRevision = $script:OtherRevision }
$script:Now = [datetime]'2026-01-01T00:00:00Z'
if ($env:PROBE_SCENARIO -eq 'no-listener') { $script:Listener = $null }
if ($env:PROBE_SCENARIO -eq 'pinned-deploy') { $script:LocalRevision = $script:OtherRevision }
if ($env:PROBE_SCENARIO -eq 'pin-mismatch') { $script:RemoteRevision = $script:OtherRevision }
if ($env:PROBE_SCENARIO -eq 'invalid-origin-revision') { $script:RemoteRevision = 'not-a-commit' }
function Record-Probe([string]$Event) {
    [IO.File]::AppendAllText($env:PROBE_LOG, ($Event + [Environment]::NewLine))
}
function git {
    $global:LASTEXITCODE = 0
    switch ($args[0]) {
        'branch' { return 'main' }
        'status' { return }
        'rev-parse' {
            if ($args -match '^origin/main(?:\^\{commit\})?$') { return $script:RemoteRevision }
            if ($args -match '^HEAD(?:\^\{commit\})?$') { return $script:LocalRevision }
        }
        'fetch' { Record-Probe 'fetch'; return }
        'merge' {
            if ($args[1] -ne '--ff-only' -or $args[2] -cne $script:Revision) {
                throw 'The merge must use the selected commit, not a moving ref'
            }
            Record-Probe 'merge'
            $script:LocalRevision = $args[2]
            $script:RemoteRevision = $script:OtherRevision
            return
        }
    }
    throw "Unexpected mocked git command: $args"
}
function Set-Location { param($LiteralPath) }
function Push-Location {
    param($Path)
    if ($Path -ne (Join-Path $env:PROBE_ROOT 'backend')) { throw 'Wrong working directory' }
    $script:InBackend = $true
}
function Pop-Location { $script:InBackend = $false }
function Test-Path {
    param($Path, $LiteralPath, $PathType, $ErrorAction)
    if ($LiteralPath -like '*pending.json') { return $script:Pending }
    if ($env:PROBE_SCENARIO -eq 'missing-config' -and $LiteralPath -like '*alembic.ini') { return $false }
    if ($env:PROBE_SCENARIO -eq 'missing-env' -and $LiteralPath -like '*env.py') { return $false }
    return $true
}
function Get-CimInstance {
    if ($env:PROBE_SCENARIO -eq 'auto-foreign') { return [pscustomobject]@{ Name = 'other.exe' } }
    return [pscustomobject]@{ Name = 'python.exe'; CommandLine = 'python.exe -m app.windows_server' }
}
function Invoke-SiteProbe {
    if ($args[3] -ne (Join-Path $env:PROBE_ROOT 'ops\windows\release_site.ps1') -or
        $args[7] -cne $script:OtherRevision -or $args[9] -cne $script:Revision -or
        !$script:Pending -or !$script:DeployMutex) { throw 'Illegal site invocation' }
    Record-Probe $args[5]
    $global:LASTEXITCODE = [int]($env:PROBE_SCENARIO -eq "auto-$($args[5])-failure")
}
function New-ProbeListener([int]$ProcessId, [string]$Address = '127.0.0.1') {
    return [pscustomobject]@{ OwningProcess = $ProcessId; LocalAddress = $Address; LocalPort = 18000 }
}
function Get-NetTCPConnection {
    param($LocalPort, $State, $ErrorAction, $LocalAddress)
    if ($LocalPort -ne 18000 -or $State -ne 'Listen') { throw 'Unexpected mocked listener query' }
    if ($script:Started) {
        switch ($env:PROBE_SCENARIO) {
            'listener-missing' { return }
            'listener-old' { New-ProbeListener 12001; return }
            'listener-ambiguous' { New-ProbeListener 12002; New-ProbeListener 12003; return }
            'listener-wildcard' {
                if (-not $LocalAddress) { New-ProbeListener 12002 '0.0.0.0' }
                return
            }
            'listener-unknown-pid' { New-ProbeListener 0; return }
        }
    }
    if ($script:Listener) { New-ProbeListener $script:Listener }
}
function taskkill {
    Record-Probe 'stop'
    $global:LASTEXITCODE = 0
    if ($env:PROBE_SCENARIO -ne 'stop-failure') { $script:Listener = $null }
}
function Start-Sleep { param($Seconds) }
function Get-Date {
    $script:Now = $script:Now.AddSeconds(35)
    return $script:Now
}
function Invoke-MigrationProbe {
    if ($args[2] -eq (Join-Path $env:PROBE_ROOT 'windows_release.py')) {
        if (!$script:DeployMutex -or $args[4] -cne $script:OtherRevision -or $args[5] -cne $script:Revision) {
            throw 'Unexpected release arguments'
        }
        Record-Probe $args[3]
        $global:LASTEXITCODE = [int]($env:PROBE_SCENARIO -eq 'auto-arm-failure')
        $script:Pending = $args[3] -eq '--arm' -and $global:LASTEXITCODE -eq 0
        return
    }
    if (-not $script:InBackend) { throw 'Python must run from backend' }
    $command = $args -join ' '
    $helper = Join-Path $env:PROBE_ROOT 'scripts\verify_frontend_release.py'
    if ($script:LaunchId -and $args.Count -eq 7 -and
        $command -ceq "-I -B $helper --revision $script:Revision --launch-id $script:LaunchId") {
        if (-not $script:DeployMutex -or -not $script:Migrated -or -not $script:FreshHealth) {
            throw 'Release proof before verified rollout'
        }
        Record-Probe 'verify-release'
        switch ($env:PROBE_SCENARIO) {
            'release-launch-failure' { throw 'private diagnostic' }
            'release-no-exit-code' {
                Write-Error 'private diagnostic'
                return
            }
            # Windows PowerShell 5.1 maps redirected native stderr (including
            # informational messages) to this nonterminating error stream.
            'release-stderr' { Write-Error 'private diagnostic' }
            'release-rejected' {
                $global:LASTEXITCODE = 1
                return 'private diagnostic'
            }
        }
        $global:LASTEXITCODE = 0
        return
    }
    if ($command -ceq '-I -B -m alembic -c alembic.ini --version') {
        Record-Probe 'preflight'
        $global:LASTEXITCODE = 0
        switch ($env:PROBE_SCENARIO) {
            'blocked-launch' { throw 'private diagnostic' }
            'preflight-stderr' { Write-Error 'private diagnostic' }
            'module-failure' { $global:LASTEXITCODE = 1 }
            'invalid-version' { return 'private diagnostic' }
        }
        return 'alembic 1.18.4'
    }
    if ($command -cne '-I -B -m alembic -c alembic.ini upgrade head') {
        throw 'Unexpected migration command'
    }
    Record-Probe 'migrate'
    $global:LASTEXITCODE = 0
    if ($env:PROBE_SCENARIO -like '*migration-failure') { $global:LASTEXITCODE = 1 }
    $script:Migrated = $global:LASTEXITCODE -eq 0
}
function Start-Process {
    param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle)
    $launcher = Join-Path $env:PROBE_ROOT 'scripts\run_uvicorn_prod.ps1'
    if ($FilePath -cne 'powershell.exe' -or
        ($ArgumentList[0..4] -join ' ') -cne "-NoProfile -ExecutionPolicy Bypass -File $launcher") {
        throw 'Unexpected launcher'
    }
    if ($env:PROBE_SCENARIO -in @('deploy', 'default-deploy', 'no-listener', 'restart', 'skip-migrations', 'pinned-skip')) {
        if ($ArgumentList.Count -ne 5) { throw 'Unexpected frontend launch parameter' }
    } else {
        if (-not $script:Migrated -or $ArgumentList.Count -ne 7 -or $ArgumentList[5] -cne '-FrontendLaunchId' -or
            $ArgumentList[6] -cnotmatch '\A[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}\z' -or
            $ArgumentList[6] -eq $env:APP_FRONTEND_LAUNCH_ID) { throw 'Missing fresh launch ID' }
        $script:LaunchId = $ArgumentList[6]
    }
    Record-Probe 'start'
    $script:Started = $true
    $script:Listener = 12002
}
function Invoke-RestMethod {
    param($Uri, $TimeoutSec, $MaximumRedirection, $Headers)
    if ($Uri -ne 'http://127.0.0.1:18000/api/v1/health') { throw 'Unexpected mocked HTTP request' }
    $script:FreshHealth = $script:Started -and $MaximumRedirection -eq 0 -and $Headers['Cache-Control'] -eq 'no-cache'
    switch ($env:PROBE_SCENARIO) {
        'health-not-boolean' { return [pscustomobject]@{ ok = 'false'; db = 'ok'; revision = $script:Revision } }
        'health-not-ready' { return [pscustomobject]@{ ok = $false; db = 'ok'; revision = $script:Revision } }
        'database-array' { return [pscustomobject]@{ ok = $true; db = @('ok'); revision = $script:Revision } }
        'revision-array' { return [pscustomobject]@{ ok = $true; db = 'ok'; revision = @($script:Revision) } }
        'revision-missing' { return [pscustomobject]@{ ok = $true; db = 'ok' } }
        'revision-wrong' {
            return [pscustomobject]@{ ok = $true; db = 'ok'; revision = $script:OtherRevision }
        }
        'database-unavailable' {
            return [pscustomobject]@{ ok = $true; db = 'error: OperationalError'; revision = $script:Revision }
        }
        'listener-replaced-during-health' {
            if ($script:Listener -eq 12002) { Record-Probe 'replace-listener' }
            $script:Listener += 1
        }
        'restart' { return [pscustomobject]@{ ok = $true; db = 'error: OperationalError' } }
    }
    return [pscustomobject]@{ ok = $true; db = 'ok'; revision = $script:Revision }
}
$text = [IO.File]::ReadAllText($env:PROBE_SOURCE)
$rootAssignment = "`$MainTree = 'C:\final'"
$mutexAssignment = "`$MutexName = 'Global\FinalClinicProductionRestart'"
$pythonAssignment = "`$python = Join-Path `$backendDir '.venv\Scripts\python.exe'"
foreach ($anchor in @($rootAssignment, $mutexAssignment, $pythonAssignment)) {
    if (-not $text.Contains($anchor)) { throw "Test anchor missing; refuse execution" }
}
$text = $text.Replace($rootAssignment, ("`$MainTree = '" + $env:PROBE_ROOT + "'"))
$text = $text.Replace($mutexAssignment, ("`$MutexName = 'review-test-" + [guid]::NewGuid().ToString('D') + "'"))
$text = $text.Replace($pythonAssignment, "`$python = 'Invoke-MigrationProbe'")
$text = $text.Replace('C:\ProgramData\FinalClinicDelivery', $env:PROBE_ROOT)
if (!$text.Contains('& powershell.exe -NoProfile -NonInteractive')) { throw 'Missing mock anchor' }
$text = $text.Replace('& powershell.exe -NoProfile -NonInteractive', '& Invoke-SiteProbe -NoProfile -NonInteractive')
$block = [scriptblock]::Create($text)
if ($env:PROBE_SCENARIO -like 'auto-*') {
    & $block -Deploy -ExpectedRevision $script:Revision -AutomaticFrom $script:OtherRevision
    exit $LASTEXITCODE
}
switch ($env:PROBE_SCENARIO) {
    'pending-restart' { & $block -RestartRuntime }
    'deploy' { & $block -Deploy }
    'default-deploy' { & $block }
    'no-listener' { & $block -Deploy }
    'restart' { & $block -RestartRuntime }
    'check-only' { & $block -CheckOnly }
    'skip-migrations' { & $block -Deploy -SkipMigrations }
    'pinned-skip' { & $block -Deploy -SkipMigrations -ExpectedRevision $script:Revision }
    'pin-abbreviated' { & $block -Deploy -ExpectedRevision 'abcdef1' }
    'pin-trailing-newline' { & $block -Deploy -ExpectedRevision ($script:Revision + [char]10) }
    'pin-restart' { & $block -RestartRuntime -ExpectedRevision $script:Revision }
    'pin-check' { & $block -CheckOnly -ExpectedRevision $script:Revision }
    default { & $block -Deploy -ExpectedRevision $script:Revision }
}
"""


@pytest.mark.parametrize(
    ('scenario', 'expected_exit', 'expected_events'),
    [
        ('deploy', 0, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('pending-restart', 1, []),
        ('auto-foreign', 1, ['fetch', 'preflight']),
        ('auto-arm-failure', 1, ['fetch', 'preflight', '--arm']),
        ('auto-Pause-failure', 1, ['fetch', 'preflight', '--arm', 'Pause']),
        ('auto-Backup-failure', 1, ['fetch', 'preflight', '--arm', 'Pause', 'stop', 'Backup']),
        ('auto-migration-failure', 1, [
            'fetch', 'preflight', '--arm', 'Pause', 'stop', 'Backup', 'merge', 'migrate']),
        ('auto-Resume-failure', 1, [
            'fetch', 'preflight', '--arm', 'Pause', 'stop', 'Backup', 'merge', 'migrate', 'start', 'Resume']),
        ('auto-ok', 0, ['fetch', 'preflight', '--arm', 'Pause', 'stop', 'Backup', 'merge', 'migrate',
                        'start', 'Resume', 'verify-release', '--finish']),
        ('default-deploy', 0, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('pinned-deploy', 0, ['fetch', 'merge', 'preflight', 'stop', 'migrate', 'start', 'verify-release']),
        ('pinned-synced', 0, ['fetch', 'preflight', 'stop', 'migrate', 'start', 'verify-release']),
        ('preflight-stderr', 0, ['fetch', 'preflight', 'stop', 'migrate', 'start', 'verify-release']),
        ('release-stderr', 0, ['fetch', 'preflight', 'stop', 'migrate', 'start', 'verify-release']),
        ('release-no-exit-code', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start', 'verify-release']),
        ('release-launch-failure', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start', 'verify-release']),
        ('release-rejected', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start', 'verify-release']),
        ('pin-abbreviated', 1, []),
        ('pin-trailing-newline', 1, []),
        ('pin-restart', 1, []),
        ('pin-check', 1, []),
        ('pin-mismatch', 1, ['fetch']),
        ('invalid-origin-revision', 1, ['fetch']),
        ('missing-config', 1, ['fetch']),
        ('missing-env', 1, ['fetch']),
        ('blocked-launch', 1, ['fetch', 'preflight']),
        ('module-failure', 1, ['fetch', 'preflight']),
        ('invalid-version', 1, ['fetch', 'preflight']),
        ('stop-failure', 1, ['fetch', 'preflight', 'stop']),
        ('migration-failure', 1, ['fetch', 'preflight', 'stop', 'migrate']),
        ('restart', 0, ['stop', 'start']),
        ('check-only', 0, ['fetch']),
        ('skip-migrations', 0, ['fetch', 'stop', 'start']),
        ('pinned-skip', 0, ['fetch', 'stop', 'start']),
        ('no-listener', 0, ['fetch', 'preflight', 'migrate', 'start']),
        ('health-not-boolean', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('health-not-ready', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('database-array', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('revision-array', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('database-unavailable', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('revision-missing', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('revision-wrong', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('listener-missing', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('listener-old', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('listener-ambiguous', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('listener-wildcard', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        ('listener-unknown-pid', 1, ['fetch', 'preflight', 'stop', 'migrate', 'start']),
        (
            'listener-replaced-during-health',
            1,
            ['fetch', 'preflight', 'stop', 'migrate', 'start', 'replace-listener'],
        ),
    ],
)
@pytest.mark.parametrize('shell', ['pwsh', 'powershell.exe'] if os.name == 'nt' else ['pwsh'])
def test_deploy_migration_order(tmp_path, scenario, expected_exit, expected_events, shell):
    pwsh = shutil.which(shell)
    if not pwsh:
        pytest.skip('PowerShell is required for the host-command mock harness')
    harness = tmp_path / 'harness.ps1'
    harness.write_text(HARNESS)
    log = tmp_path / 'events.log'
    env = dict(os.environ, PROBE_SCENARIO=scenario, PROBE_SOURCE=str(SOURCE), APP_FRONTEND_LAUNCH_ID="c" * 32,
               PROBE_ROOT=str(tmp_path), PROBE_LOG=str(log))
    result = subprocess.run(
        [pwsh, '-NoProfile', '-File', str(harness)],
        cwd=tmp_path, env=env, capture_output=True, text=True, errors='replace', timeout=30, check=False,
    )
    events = log.read_text().splitlines() if log.exists() else []
    evidence = json.dumps({'scenario': scenario, 'exit': result.returncode, 'events': events})
    output = result.stdout + result.stderr
    assert not re.search(r"\b[0-9a-f]{32}\b", output), "Launch identifier in deploy output"
    assert result.returncode == expected_exit, evidence + output
    assert events == expected_events, evidence
    assert 'private diagnostic' not in output
    assert ('frontend readiness verified' in output) == (expected_exit == 0 and 'verify-release' in expected_events)
    if scenario in ('release-launch-failure', 'release-no-exit-code', 'release-rejected'):
        assert 'API running, frontend promotion held' in output
    if scenario in ('missing-config', 'missing-env', 'blocked-launch', 'module-failure', 'invalid-version'):
        assert 'Alembic preflight failed' in output
    if expected_exit == 0 and 'start' in expected_events:
        assert 'deploy_restart: healthy' in output
        assert ('deploy_restart: verified revision ' in output) == (scenario != 'restart')
    elif expected_exit != 0:
        assert 'deploy_restart: healthy' not in output
    if scenario == 'listener-replaced-during-health':
        assert 'health check did not turn OK within' in output
