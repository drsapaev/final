#requires -Version 5.1
<#
.SYNOPSIS
    Guarded production deploy/restart for the clinic backend (uvicorn :18000).

.DESCRIPTION
    Enforces the Multi-Session Worktree & Deploy Convention (AGENTS.md, #3001):
    production may run only from the main tree (C:\final), on branch 'main',
    with a fully clean tracked AND untracked tree, synced with origin/main.

    A global named mutex serializes every deploy/restart/watchdog on this
    host: while one operation holds Global\FinalClinicProductionRestart,
    any other deploy/restart attempt FAILS immediately without killing
    processes, restarting, or mutating git state.

    Deploy checks the backend Python's Alembic CLI before stopping uvicorn.
    The managed uvicorn listener is stopped and verified absent BEFORE any
    migration runs. A failed stop prevents migrations; a failed migration
    leaves the listener stopped and does not launch the new runtime.
    Independently managed queue-writing workers must also be quiesced by
    the operator before Deploy; this script owns only the listener below.

    Modes (mutually exclusive, Deploy is the default):
      -Deploy          sync main with origin/main (ff-only), apply pending
                       database migrations (alembic upgrade head), restart
                       runtime. -SkipMigrations skips the alembic step for
                       a deliberate code-only deploy. -ExpectedRevision
                       requires the fetched main to match a tested Git SHA.
                       Only a pinned deploy with migrations can attest frontend
                       readiness. A failed attestation leaves the API running.
      -RestartRuntime  restart the CURRENTLY DEPLOYED runtime only — no git
                       fetch/pull/mutation, no migrations. This is the only
                       mode a watchdog may call (it must never deploy).
      -AutomaticFrom   internal, requires -Deploy and -ExpectedRevision. The
                       installed poller owns admission and the recovery lock.
                       Pause writers, stop, back up, then advance main.
      -CheckOnly       fetch origin and run the checkout guards only.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy_restart.ps1 -CheckOnly
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy_restart.ps1 -Deploy
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy_restart.ps1 -RestartRuntime
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$RestartRuntime,
    [switch]$Deploy,
    [switch]$SkipMigrations,
    [ValidatePattern('\A[0-9a-fA-F]{40}\z')]
    [string]$ExpectedRevision,
    [ValidatePattern('\A[0-9a-f]{40}\z')]
    [string]$AutomaticFrom
)

$ErrorActionPreference = 'Stop'

$MainTree = 'C:\final'
$Port = 18000
$HealthTimeoutSec = 90
$MutexName = 'Global\FinalClinicProductionRestart'
$delivery = 'C:\ProgramData\FinalClinicDelivery'

function Fail {
    param([string] $Message)
    Write-Error "deploy_restart: $Message"
    exit 1
}

function Get-LoopbackListenerPid {
    $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
    if ($listeners.Count -eq 1 -and $listeners[0].LocalAddress -eq '127.0.0.1' -and $listeners[0].OwningProcess -gt 0) {
        return $listeners[0].OwningProcess
    }
}

function Assert-ManagedListener {
    $listener = Get-LoopbackListenerPid
    if (!$listener) { Fail 'One managed listener is required for automatic delivery.' }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$listener" -ErrorAction Stop
    if (!$process -or $process.Name -ine 'python.exe' -or
        $process.CommandLine -cnotmatch '(?:^|\s)-m\s+app\.windows_server\s*$') {
        Fail 'Refusing to stop an unidentified process.'
    }
    return $listener
}

function Set-DeliveryPhase([string]$Phase) {
    [IO.File]::WriteAllText((Join-Path $delivery 'last-phase.txt'), $Phase)
}

function Invoke-DeliveryStep([string]$Phase) {
    Set-DeliveryPhase $Phase
    $runner = Join-Path $delivery 'windows_release.py'
    $site = Join-Path $MainTree 'ops\windows\release_site.ps1'
    $global:LASTEXITCODE = -1
    $previous = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        if ($Phase -in 'arm', 'finish') {
            & $python -I -B $runner "--$Phase" $AutomaticFrom $deployRevision *> $null
        } else {
            & powershell.exe -NoProfile -NonInteractive -File $site -Phase $Phase -Previous $AutomaticFrom -Revision $deployRevision *> $null
        }
        $result = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($result -ne 0) { Fail "Automatic delivery held at $Phase." }
}

function Sync-SelectedRevision {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & git merge --ff-only $deployRevision 2>&1 | Out-Null
    $mergeExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($mergeExit -ne 0) { Fail 'Cannot fast-forward main. Resolve manually.' }
    $selected = (& git rev-parse --verify HEAD)
    if ($LASTEXITCODE -ne 0 -or $selected -cne $deployRevision) { Fail 'Fast-forward missed the selected revision.' }
    $changes = @(& git status --porcelain --untracked-files=all)
    if ($LASTEXITCODE -ne 0 -or $changes.Count) { Fail 'Checkout changed during fast-forward.' }
    Write-Host "deploy_restart: main fast-forwarded to $deployRevision."
}

# --- Mode resolution ----------------------------------------------------------
$modeCount = @($CheckOnly, $RestartRuntime, $Deploy | Where-Object { $_ }).Count
if ($modeCount -gt 1) {
    Fail "-CheckOnly, -RestartRuntime and -Deploy are mutually exclusive."
}
if (-not $CheckOnly -and -not $RestartRuntime -and -not $Deploy) {
    $Deploy = $true  # backward-compatible default
}
if ($ExpectedRevision -and -not $Deploy) {
    Fail '-ExpectedRevision applies only to -Deploy.'
}
if ($AutomaticFrom -and (!$Deploy -or !$ExpectedRevision -or $SkipMigrations -or $AutomaticFrom -eq $ExpectedRevision)) {
    Fail 'Automatic delivery requires two distinct pins and migrations.'
}

# --- Mutex: serialize deploy/restart/watchdog on this host --------------------
# Held for the whole operation. If it is busy, we FAIL before touching git,
# the port, or any process — no taskkill, no restart, no git mutation.
$script:DeployMutex = $null
function Acquire-DeployMutex {
    $m = New-Object System.Threading.Mutex($false, $MutexName)
    $acquired = $false
    try {
        $acquired = $m.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        # Previous holder died without releasing — the mutex is ours now.
        $acquired = $true
    }
    if (-not $acquired) {
        $m.Dispose()
        Fail ("deployment/restart mutex '$MutexName' is held by another " +
              'process - refusing (no taskkill, no restart, no git mutation). ' +
              'Wait for the other operation to finish and retry.')
    }
    $script:DeployMutex = $m
    Write-Host "deploy_restart: acquired $MutexName."
}

function Release-DeployMutex {
    if ($script:DeployMutex) {
        try { $script:DeployMutex.ReleaseMutex() } catch { }
        $script:DeployMutex.Dispose()
        $script:DeployMutex = $null
    }
}

try {
    Acquire-DeployMutex

    # The durable interlock survives a crash or a reboot. Never clear it on
    # an error, including an uncertain result after the API has started.
    $pending = Join-Path $delivery 'pending.json'
    if (!$CheckOnly -and (Test-Path -LiteralPath $pending -ErrorAction Stop)) {
        Fail 'Unresolved automatic release. Inspect the host before restarting.'
    }

    Set-Location -LiteralPath $MainTree

    # --- Guard 1: main tree is on main (ENFORCED FOR EVERY MODE) -------------
    # The runtime is launched from C:\final\backend, so a watchdog restart
    # while the tree sits on a feature branch would deploy unreviewed code.
    # Only the clean-tree and sync checks are relaxed for -RestartRuntime.
    $branch = (& git branch --show-current)
    if ($LASTEXITCODE -ne 0) { Fail "git branch failed in $MainTree." }
    if ($branch -ne 'main') {
        Fail "main tree is on branch '$branch' - production restarts and deploys only run from 'main'. Switch the tree to main, then retry."
    }

    # --- Guard 2: fully clean tree (tracked changes AND untracked files) -----
    # Untracked files have already blocked a fast-forward once (#3005's test
    # file collided with an untracked leftover), so ANY porcelain entry is a
    # hard failure. Files covered by .gitignore (venv, worktrees, output,
    # legacy scratch) do not appear in porcelain and do not interfere.
    # We never move or delete foreign files automatically.
    if (-not $RestartRuntime) {
        $dirty = @(& git status --porcelain --untracked-files=all)
        if ($LASTEXITCODE -ne 0 -or $dirty.Count -gt 0) {
            Fail 'Main tree is not clean or git status failed.'
        }
    }

    # --- Git sync: Deploy only (RestartRuntime must not mutate git) ----------
    $deployRevision = $null
    if ($Deploy) {
        & git fetch origin --quiet
        if ($LASTEXITCODE -ne 0) { Fail "git fetch origin failed (network?). Transient failures must be retried explicitly - this script never loops." }

        $local = (& git rev-parse --verify HEAD)
        if ($LASTEXITCODE -ne 0 -or $local -cnotmatch '^[0-9a-f]{40}$') { Fail 'Cannot resolve the local Git revision.' }
        $deployRevision = (& git rev-parse --verify origin/main)
        if ($LASTEXITCODE -ne 0 -or $deployRevision -cnotmatch '^[0-9a-f]{40}$') { Fail 'Cannot resolve the fetched main Git revision.' }
        if ($ExpectedRevision -and $ExpectedRevision -ine $deployRevision) {
            Fail "fetched main is $deployRevision, expected $ExpectedRevision. No fast-forward or restart performed."
        }
        if ($AutomaticFrom) {
            if ($local -cne $AutomaticFrom) { Fail 'Automatic baseline changed.' }
        } elseif ($local -cne $deployRevision) {
            Sync-SelectedRevision
        }
    }
    elseif ($CheckOnly) {
        & git fetch origin --quiet
        if ($LASTEXITCODE -ne 0) { Fail "git fetch origin failed (network?)." }
        $local = (& git rev-parse HEAD)
        $remote = (& git rev-parse origin/main)
        if ($local -ne $remote) {
            Fail "main is not synced with origin/main (local=$local remote=$remote)."
        }
        Write-Host 'deploy_restart: prechecks passed (CheckOnly - no restart performed).'
        exit 0
    }

    $backendDir = Join-Path $MainTree 'backend'
    $python = Join-Path $backendDir '.venv\Scripts\python.exe'
    if (-not (Test-Path $python)) { Fail "backend venv python not found at $python." }
    $launcher = Join-Path $MainTree 'scripts\run_uvicorn_prod.ps1'
    if (-not (Test-Path $launcher)) { Fail "launcher script not found at $launcher." }

    # Probe the same isolated module used below. Windows application control
    # can reject a generated console launcher even when venv Python works.
    $runMigrations = $Deploy -and -not $SkipMigrations
    if ($runMigrations) {
        $alembicArgs = @('-I', '-B', '-m', 'alembic', '-c', 'alembic.ini')
        foreach ($file in 'alembic.ini', 'alembic\env.py') {
            if (-not (Test-Path -LiteralPath (Join-Path $backendDir $file) -PathType Leaf)) {
                Fail "Alembic preflight failed: missing backend\$file."
            }
        }
        Push-Location $backendDir
        $previousPreference = $ErrorActionPreference
        try {
            # Windows PowerShell 5.1 reports redirected stderr as errors.
            # Accept only the validated version and an explicit zero exit.
            $global:LASTEXITCODE = -1
            $ErrorActionPreference = 'Continue'
            $version = @(& $python @alembicArgs --version 2>$null)
            $probeExit = $LASTEXITCODE
        } catch {
            Fail 'Alembic preflight failed: could not launch backend Python.'
        } finally {
            $ErrorActionPreference = $previousPreference
            Pop-Location
        }
        if ($probeExit -ne 0 -or $version.Count -ne 1 -or $version[0] -cnotmatch '^alembic [0-9]+\.[0-9]+(\.[0-9]+)?$') {
            Fail 'Alembic preflight failed: check the Alembic installation in the backend venv.'
        }
        Write-Host 'deploy_restart: Alembic preflight passed.'
    }

    if ($AutomaticFrom) {
        $managed = Assert-ManagedListener
        Invoke-DeliveryStep 'arm'
        if (!(Test-Path -LiteralPath $pending -PathType Leaf -ErrorAction Stop)) { Fail 'Missing interlock.' }
        Invoke-DeliveryStep 'Pause'
        if ((Assert-ManagedListener) -ne $managed) { Fail 'Listener changed before stop.' }
        Set-DeliveryPhase 'Stop'
    }
    # --- Stop current uvicorn -------------------------------------------------
    # Remember the OLD listener pid: if the kill fails (e.g. an elevated
    # process vs a non-elevated shell) and the same pid still answers the
    # health poll afterwards, the deploy DID NOT take effect — fail loudly
    # instead of reporting "healthy" against the previous process
    # (observed 2026-09-06: access-denied taskkill, health passed on the
    # old process, deploy silently skipped).
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -First 1
    $oldPid = $null
    if ($AutomaticFrom -and (!$conn -or $conn.OwningProcess -ne $managed)) { Fail 'Listener changed.' }
    if ($conn) {
        $oldPid = $conn.OwningProcess
        Write-Host "deploy_restart: stopping uvicorn pid=$oldPid."
        taskkill /PID $oldPid /T /F | Out-Null
        Start-Sleep -Seconds 3
        $stillListening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
        if ($stillListening) {
            Fail "old uvicorn pid=$oldPid could not be stopped (access denied?) - run this script from an elevated shell or stop the process manually; aborting instead of reporting a false deploy."
        }
    }
    else {
        Write-Host 'deploy_restart: no listener on port; starting fresh.'
    }

    if ($AutomaticFrom) {
        Invoke-DeliveryStep 'Backup'
        Set-DeliveryPhase 'Sync'
        $liveHead = (& git rev-parse --verify HEAD)
        if ($LASTEXITCODE -ne 0 -or $liveHead -cne $AutomaticFrom) { Fail 'Checkout moved.' }
        Sync-SelectedRevision
    }
    # --- Database migrations: Deploy only --------------------------------------
    # Applied while the OLD runtime is stopped and the NEW one has not
    # started: production code and schema never disagree in service. A
    # failed migration rolls back (transactional DDL) and the Fail path
    # leaves prod down-but-consistent for manual resolution - never
    # half-deployed. Missed on 2026-09-05: code shipped referencing
    # queue_entries.called_by_user_id before 0054 ran, and
    # /registrar/queues/today 500-ed for every registrar until the
    # migration was applied by hand.
    if ($runMigrations) {
        Write-Host 'deploy_restart: applying database migrations (alembic upgrade head)...'
        Push-Location $backendDir
        try {
            # Keep native stderr separate so INFO lines are not PowerShell
            # errors and a failed process launch still terminates the deploy.
            $global:LASTEXITCODE = -1
            if ($AutomaticFrom) {
                Set-DeliveryPhase 'Migrate'
                $prior = $ErrorActionPreference
                try {
                    $ErrorActionPreference = 'Continue'
                    & $python @alembicArgs upgrade head *> $null
                } finally {
                    $ErrorActionPreference = $prior
                }
            } else {
                & $python @alembicArgs upgrade head
            }
            if ($LASTEXITCODE -ne 0) {
                Fail 'alembic upgrade head failed - resolve manually, then re-run deploy. The runtime was not restarted.'
            }
        } finally {
            Pop-Location
        }
    }

    # --- Start detached uvicorn (survives the calling session) ----------------
    # Single launch point with persistent logging (tools\uvicorn_backend.log):
    # the same script the logon autostart uses, so the command line and the
    # log destination live in exactly one place.
    $verifyFrontend = $runMigrations -and $ExpectedRevision
    $launcherArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher)
    if ($verifyFrontend) {
        if ($AutomaticFrom) { Set-DeliveryPhase 'Launch' }
        # A later restart at the same commit cannot inherit this launch.
        $frontendLaunchId = [guid]::NewGuid().ToString('N')
        $launcherArgs += @('-FrontendLaunchId', $frontendLaunchId)
    }
    Start-Process -FilePath 'powershell.exe' `
        -ArgumentList $launcherArgs `
        -WorkingDirectory $MainTree `
        -WindowStyle Hidden

    # --- Health poll -----------------------------------------------------------
    $healthOptions = @{}
    if ($verifyFrontend) {
        $healthOptions.MaximumRedirection = 0
        $healthOptions.Headers = @{ 'Cache-Control' = 'no-cache' }
    }
    $deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
    $healthFailure = 'no healthy HTTP response'
    do {
        Start-Sleep -Seconds 3
        $listenerPid = Get-LoopbackListenerPid
        if (-not $listenerPid) {
            $healthFailure = 'could not verify a single IPv4 loopback listener'
            continue
        }
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/v1/health" -TimeoutSec 5 @healthOptions
        } catch {
            $healthFailure = 'no healthy HTTP response'
            continue
        }
        # A string "false" is truthy in PowerShell. Array comparisons can
        # also produce an empty result that looks like a successful match.
        if ($verifyFrontend -and ($health.ok -isnot [bool] -or
                $health.db -isnot [string] -or $health.revision -isnot [string])) {
            Fail 'Cannot verify frontend readiness from the runtime health response.'
        }
        if (-not $health.ok) {
            $healthFailure = 'no healthy HTTP response'
            continue
        }
        if ($listenerPid -ne (Get-LoopbackListenerPid)) {
            $healthFailure = 'loopback listener changed during the health check'
            continue
        }
        if ($oldPid -and $listenerPid -eq $oldPid) {
            Fail "old process pid=$oldPid is still answering after the restart attempt - the new backend did not take over."
        }
        if ($Deploy) {
            if ($health.revision -cne $deployRevision) {
                Fail "runtime response did not prove the selected Git revision $deployRevision."
            }
            if ($health.db -cne 'ok') {
                $healthFailure = 'database check did not report ok'
                continue
            }
            Write-Host "deploy_restart: verified revision $deployRevision."
        }
        if ($AutomaticFrom) {
            if ((Assert-ManagedListener) -ne $listenerPid) { Fail 'Unexpected new listener.' }
            Invoke-DeliveryStep 'Resume'
            Set-DeliveryPhase 'Verify'
        }
        # Keep the deploy mutex while the isolated helper verifies the DB
        # head and both API origins for this exact revision. Never retry a
        # failed attestation by restarting an already healthy backend.
        if ($verifyFrontend) {
            try {
                Push-Location $backendDir
                $previousPreference = $ErrorActionPreference
                try {
                    $verifier = Join-Path $MainTree 'scripts\verify_frontend_release.py'
                    # Windows PowerShell 5.1 wraps redirected native stderr
                    # (even Alembic INFO) as errors. Only an explicit zero
                    # from this invocation proves success.
                    $global:LASTEXITCODE = -1
                    $ErrorActionPreference = 'Continue'
                    & $python -I -B $verifier --revision $deployRevision --launch-id $frontendLaunchId *> $null
                    $verified = $LASTEXITCODE -eq 0
                } finally {
                    $ErrorActionPreference = $previousPreference
                    Pop-Location
                }
            } catch {
                $verified = $false
            }
            if (-not $verified) { Fail 'API running, frontend promotion held.' }
            if ($AutomaticFrom) { Invoke-DeliveryStep 'finish' }
            Write-Host "deploy_restart: frontend readiness verified for $deployRevision."
        }
        Write-Host "deploy_restart: healthy (db=$($health.db)) on port $Port (listener pid=$listenerPid)."
        exit 0
    } while ((Get-Date) -lt $deadline)

    Fail "health check did not turn OK within ${HealthTimeoutSec}s ($healthFailure) - inspect tools\uvicorn_backend.log."
}
finally {
    Release-DeployMutex
}
