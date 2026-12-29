#requires -Version 5.1
<#
One-time installation after a pinned deployment. Run as the dedicated API
owner. Credentials for a logged-off session belong in Task Scheduler's UI.
No registration update, initial deployment, or automatic enablement here.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$TaskUser,
    [Parameter(Mandatory)][string]$ExpectedRevision
)
$ErrorActionPreference = 'Stop'
$repo = 'C:\final'
$homeDir = 'C:\ProgramData\FinalClinicDelivery'
$name = 'FinalClinicDelivery'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($ExpectedRevision -cnotmatch '\A[0-9a-f]{40}\z' -or $TaskUser -ne $identity.Name -or
    $identity.User.Value -in 'S-1-5-18','S-1-5-19','S-1-5-20' -or
    'S-1-5-32-544' -in $identity.Groups.Value) {
    throw 'Require a full lowercase SHA and the current dedicated non-admin account.'
}

$trusted = @('S-1-5-18', 'S-1-5-32-544', $identity.User.Value)
$writes = [Security.AccessControl.FileSystemRights]'Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
function Assert-LockedPath([string]$Path, [bool]$Directory) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -ne $Directory -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected path type: $Path"
    }
    $acl = Get-Acl -LiteralPath $Path
    $sid = [Security.Principal.SecurityIdentifier]
    if ($acl.GetOwner($sid).Value -notin $trusted) { throw "Unexpected owner: $Path" }
    $rules = @($acl.GetAccessRules($true, $true, $sid))
    if (!$rules.Count) { throw "Missing ACL: $Path" }
    foreach ($rule in $rules) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
            ($Path.StartsWith($homeDir) -or ([int]$rule.FileSystemRights -band ([int]$writes -bor 0x50000000)))) {
            throw "Unexpected permission: $Path"
        }
    }
}

if ($PSScriptRoot -ne (Join-Path $repo 'ops\windows') -or
    ((Get-Item -LiteralPath (Split-Path $homeDir) -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Use the official checkout and local ProgramData.'
}
foreach ($dir in @('', '.git', 'scripts', 'ops', 'ops\windows', 'backend', 'backend\.venv', 'backend\.venv\Scripts')) {
    Assert-LockedPath (Join-Path $repo $dir) $true
}
Assert-LockedPath $homeDir $true
Assert-LockedPath (Join-Path $homeDir 'site.json') $false
$writers = Join-Path $homeDir 'writers.ps1'
if (Test-Path -LiteralPath $writers) { Assert-LockedPath $writers $false }
if (Test-Path -LiteralPath (Join-Path $homeDir 'pending.json')) { throw 'Unresolved release. Stop for recovery.' }

$python = Join-Path $repo 'backend\.venv\Scripts\python.exe'
$source = Join-Path $repo 'scripts\windows_release.py'
$installed = Join-Path $homeDir 'windows_release.py'
$current = Join-Path $homeDir 'current.txt'
foreach ($file in $source, $python, $PSCommandPath, (Join-Path $repo 'scripts\deploy_restart.ps1'),
         (Join-Path $repo 'scripts\run_uvicorn_prod.ps1'), (Join-Path $repo 'ops\windows\release_site.ps1')) {
    Assert-LockedPath $file $false
}

$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$folder = $service.GetFolder('\')
if ($folder.GetTasks(1) | Where-Object { $_.Name -eq $name }) { throw 'Task already exists.' }

# Never replace a previous installation or reset its baseline on a retry.
if (-not (Test-Path -LiteralPath $installed)) {
    if (Test-Path -LiteralPath $current) { throw 'Missing installed runner. Stop for recovery.' }
    [IO.File]::Copy($source, $installed, $false)
}
Assert-LockedPath $installed $false
# Compare the exact installed bytes even in minimal Windows PowerShell
# sessions where the utility module's Get-FileHash is not discoverable.
$comparer = [System.Collections.StructuralComparisons]::StructuralEqualityComparer
if (!$comparer.Equals([IO.File]::ReadAllBytes($installed), [IO.File]::ReadAllBytes($source))) {
    throw 'Installed runner differs. Stop for review.'
}
if (Test-Path -LiteralPath $current) {
    Assert-LockedPath $current $false
    if ([IO.File]::ReadAllText($current).Trim() -cne $ExpectedRevision) { throw 'Baseline mismatch.' }
    $options = @('--check')
} else {
    $options = @('--bootstrap', $ExpectedRevision)
}
$global:LASTEXITCODE = -1
try {
    $ErrorActionPreference = 'Continue'
    & $python -I -B $installed @options *> $null
    $result = $LASTEXITCODE
} finally {
    $ErrorActionPreference = 'Stop'
}
if ($result -ne 0) { throw 'Release baseline check failed. No registration.' }
Assert-LockedPath $current $false
if ([IO.File]::ReadAllText($current).Trim() -cne $ExpectedRevision) { throw 'Unverified bootstrap state.' }

# The native Scheduler API can require atomic create-only registration.
$task = $service.NewTask(0)
$task.Principal.UserId = $identity.Name
$task.Principal.LogonType = 3  # InteractiveToken until the operator provisions unattended logon
$task.Principal.RunLevel = 0
$task.Settings.Enabled = $false
$task.Settings.MultipleInstances = 2  # IgnoreNew
$task.Settings.ExecutionTimeLimit = 'PT0S'
$task.Settings.StopIfGoingOnBatteries = $false
$task.Settings.DisallowStartIfOnBatteries = $false
$task.Settings.StartWhenAvailable = $true
$trigger = $task.Triggers.Create(1)  # time trigger with indefinite repetition
$trigger.StartBoundary = (Get-Date).AddMinutes(1).ToString('s')
$trigger.Repetition.Interval = 'PT1M'
$action = $task.Actions.Create(0)
$action.Path = $python
$action.WorkingDirectory = $repo
$action.Arguments = "-I -B `"$installed`" --apply"
# TASK_CREATE | TASK_DISABLE. A concurrent existing registration must win.
$null = $folder.RegisterTaskDefinition($name, $task, 10, $identity.Name, $null, 3, $null)
Write-Host 'FinalClinicDelivery installed disabled. Complete logon setup and --check before enabling.'
