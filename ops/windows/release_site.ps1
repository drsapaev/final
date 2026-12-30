#requires -Version 5.1
<#
  Host-specific checks for scripts/deploy_restart.ps1. Run in a child
  PowerShell only. Check is read-only. Other phases require the deploy
  interlock and the exact pair of revisions selected by the controller.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Check', 'Pause', 'Backup', 'Resume')][string]$Phase,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-f]{40}\z')][string]$Previous,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-f]{40}\z')][string]$Revision
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$SiteRoot = 'C:\ProgramData\FinalClinicDelivery'
$BackupRoot = 'C:\ProgramData\FinalClinicBackup'
$TaskName = 'FinalClinicReleaseBackup'
$DeliverySid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$Bin = 'C:\Program Files\PostgreSQL\17\bin'

function Assert-LocalItem([string]$Path, [bool]$Directory, [bool]$Private, [bool]$Backup = $false) {
    if ($Path -notmatch '\A[A-Za-z]:\\[^:]+$' -or [IO.Path]::GetFullPath($Path) -ne $Path) {
        throw 'path'
    }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))
    if ($drive.DriveType -ne 'Fixed') { throw 'volume' }
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -ne $Directory -or $item.FullName -ne $Path) { throw 'item' }
    $part = $item
    while ($part) {
        if ($part.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
        if ($part -is [IO.DirectoryInfo]) { $part = $part.Parent } else { $part = $part.Directory }
    }
    if ($Private) {
        $trusted = @('S-1-5-18', 'S-1-5-32-544')
        if ($Backup) { $trusted += $site.backup_sid } else { $trusted += $DeliverySid }
        $acl = Get-Acl -LiteralPath $Path
        $sid = [Security.Principal.SecurityIdentifier]
        if ($acl.GetOwner($sid).Value -notin $trusted) { throw 'owner' }
        $rules = @($acl.GetAccessRules($true, $true, $sid))
        if (!$rules.Count) { throw 'acl' }
        foreach ($rule in $rules) {
            if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $trusted) { continue }
            # Delivery may inspect the backup installation. It must not own
            # or write it, nor gain read access to the backup profile.
            if (!$Backup -or $rule.IdentityReference.Value -ne $DeliverySid) { throw 'acl' }
            $allowed = [Security.AccessControl.FileSystemRights]'ReadAndExecute, Synchronize'
            if ($Path -eq "$BackupRoot\backup.env") {
                $allowed = [Security.AccessControl.FileSystemRights]'ReadAttributes, ReadPermissions, Synchronize'
            }
            if ([int]$rule.FileSystemRights -band (-bnot [int]$allowed)) { throw 'acl' }
        }
    }
}

function Read-SiteJson([string]$Name) {
    $path = Join-Path $SiteRoot $Name
    Assert-LocalItem $path $false $true
    $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
    if ($raw -notmatch '\A\s*\{' -or $raw.Length -gt 16384) { throw 'json' }
    return ConvertFrom-Json -InputObject $raw
}

function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    # Native tools can write to stderr even on success under Windows PS 5.1.
    # Never copy native diagnostics, hook output or connection details to logs.
    $global:LASTEXITCODE = -1
    $ErrorActionPreference = 'Continue'
    $result = @(& $Program @Arguments 2>$null)
    if ($LASTEXITCODE -ne 0) { throw 'child' }
    return $result
}

function Test-BackupPrerequisites {
    if ($site.backup_sid -isnot [string] -or $site.backup_sid -eq $DeliverySid -or
        $site.backup_sid -cnotmatch '\AS-1-5-21-\d+-\d+-\d+-[1-9]\d{3,}\z' -or
        ($site.min_free_gib -isnot [int] -and $site.min_free_gib -isnot [long]) -or
        $site.min_free_gib -lt 1 -or $site.min_free_gib -gt 1048576) { throw 'settings' }
    Assert-LocalItem $BackupRoot $true $true $true
    foreach ($folder in 'archives','ops','ops\scripts','backend','backend\.venv','backend\.venv\Scripts',
             'backend\app','backend\app\db') {
        Assert-LocalItem (Join-Path $BackupRoot $folder) $true $true $true
    }
    foreach ($file in 'backup.env','backend\.venv\Scripts\python.exe','ops\scripts\backup_local_to_r2.py',
             'backend\app\db\windows_roles.py','backend\app\db\capability_namespace.py') {
        Assert-LocalItem (Join-Path $BackupRoot $file) $false $true $true
    }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($BackupRoot))
    if ($drive.AvailableFreeSpace -lt ([long]$site.min_free_gib * 1GB)) { throw 'space' }
    $drill = $site.restore_drill_utc
    if ($drill -is [string]) {
        $drill = [DateTime]::ParseExact($drill, "yyyy-MM-dd'T'HH:mm:ss'Z'",
            [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal')
    }
    if ($drill -isnot [datetime] -or $drill.Kind -ne 'Utc') { throw 'drill' }
    $age = [DateTime]::UtcNow - $drill
    if ($age.TotalDays -lt 0 -or $age.TotalDays -ge 30) { throw 'drill' }
    foreach ($tool in 'pg_dump.exe', 'pg_restore.exe') {
        Assert-LocalItem (Join-Path $Bin $tool) $false $false
    }
}

function Get-BackupTask($Folder) {
    $task = $Folder.GetTask($TaskName)
    $spec = $task.Definition
    $user = $spec.Principal.UserId
    if ($user -notmatch '^S-1-') {
        $user = [Security.Principal.NTAccount]::new($user).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    if ($task.Path -cne "\$TaskName" -or !$task.Enabled -or !$spec.Settings.AllowDemandStart -or
        $spec.Settings.MultipleInstances -ne 2 -or $spec.Settings.RestartCount -ne 0 -or
        $spec.Actions.Count -ne 1 -or $spec.Triggers.Count -ne 0 -or $spec.Principal.RunLevel -ne 0 -or
        $spec.Principal.LogonType -ne 1 -or $user -cne $site.backup_sid) { throw 'task' }
    $action = $spec.Actions.Item(1)
    $expected = "-I -B $BackupRoot\ops\scripts\backup_local_to_r2.py --source local --schema public " +
        '--preserve-existing --include-capabilities --dedicated-reader --pg-dump "' +
        $Bin + '\pg_dump.exe" --pg-restore "' + $Bin + '\pg_restore.exe" ' +
        "--env-file $BackupRoot\backup.env --backup-dir $BackupRoot\archives"
    if ($action.Type -ne 0 -or $action.Path -cne "$BackupRoot\backend\.venv\Scripts\python.exe" -or
        $action.WorkingDirectory -cne $BackupRoot -or $action.Arguments -cne $expected) { throw 'action' }
    if ($task.State -ne 3 -or $task.GetInstances(0).Count -ne 0) { throw 'busy' }
    return $task
}

function Assert-ApiStopped {
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if (@($listeners | Where-Object { $_.Port -eq 18000 }).Count) { throw 'listener' }
}

function Invoke-BackupTask($Folder, $Task) {
    # Demand exactly one isolated run. Never infer success from a previous
    # task result, a generic READY state or an old local archive.
    Assert-ApiStopped
    $previousRun = $Task.LastRunTime
    $started = [DateTime]::Now.AddSeconds(-2)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $run = $Task.Run($null)
    $id = [Guid]$run.InstanceGuid
    if ($id -eq [Guid]::Empty -or $run.Path -cne "\$TaskName") { throw 'run' }
    $observed = $null
    do {
        Assert-ApiStopped
        $status = $Folder.GetTask($TaskName)
        $instances = $status.GetInstances(0)
        if ($instances.Count -eq 1) {
            if ([Guid]$instances.Item(1).InstanceGuid -ne $id) { throw 'instance' }
            $stamp = $status.LastRunTime
            if ($status.State -eq 4 -and $stamp -gt $previousRun -and $stamp -ge $started -and
                $stamp -le [DateTime]::Now) {
                if ($observed -and $observed -ne $stamp) { throw 'changed' }
                $observed = $stamp
            }
        } elseif ($instances.Count -eq 0 -and $observed) {
            $finished = Get-BackupTask $Folder
            if ($finished.LastRunTime -ne $observed -or $finished.LastTaskResult -ne 0) { throw 'result' }
            Assert-ApiStopped
            return
        } elseif ($instances.Count -ne 0 -or $timer.Elapsed.TotalSeconds -ge 10) {
            throw 'ambiguous'
        }
        Start-Sleep -Milliseconds 500
    } while ($timer.Elapsed.TotalSeconds -lt 900)
    throw 'timeout'
}

try {
    Assert-LocalItem $SiteRoot $true $true
    $site = Read-SiteJson 'site.json'
    if ($Phase -ne 'Check') {
        $pending = Read-SiteJson 'pending.json'
        if ($pending.previous -isnot [string] -or $pending.previous -cne $Previous -or
            $pending.revision -isnot [string] -or $pending.revision -cne $Revision) { throw 'interlock' }
    }
    $hook = Join-Path $SiteRoot 'writers.ps1'
    if ($site.writers -isnot [string] -or $site.writers -cnotin 'none', 'hook') { throw 'writers' }
    if ($site.writers -eq 'hook') { Assert-LocalItem $hook $false $true }
    elseif (Test-Path -LiteralPath $hook) { throw 'unexpected hook' }

    if ($Phase -ne 'Resume') {
        Test-BackupPrerequisites
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        $folder = $scheduler.GetFolder('\')
        $task = Get-BackupTask $folder
    }
    if ($Phase -eq 'Backup') {
        Invoke-BackupTask $folder $task
    } elseif ($site.writers -eq 'hook') {
        $null = Invoke-Checked "$PSHOME\powershell.exe" @('-NoProfile', '-NonInteractive', '-File', $hook,
            '-Phase', $Phase, '-Previous', $Previous, '-Revision', $Revision)
    }
    exit 0
} catch {
    [Console]::Error.WriteLine("Clinic site operation failed ($Phase).")
    exit 1
}
