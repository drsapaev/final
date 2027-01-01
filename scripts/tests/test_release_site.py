"""Exercise the host-side protocol without production files, COM or a database."""

import json
import os
import shutil
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

SOURCE = Path(__file__).resolve().parents[2] / "ops/windows/release_site.ps1"
OLD, NEW = "a" * 40, "b" * 40
SID = "S-1-5-21-1-2-3-1001"

STUB = r"""
function Invoke-Probe([string]$Tool, [string[]]$Options) {
    $name = $Options[[array]::IndexOf($Options, '-Phase') + 1]
    Add-Content -LiteralPath "$SiteRoot/calls" -Value $name -Encoding ASCII
    $global:LASTEXITCODE = [int]($name -eq $env:FAIL_TOOL)
    'private diagnostic'
}

function New-TestScheduler {
    $action = [pscustomobject]@{
        Type = 0
        Path = "$BackupRoot\backend\.venv\Scripts\python.exe"
        WorkingDirectory = $BackupRoot
        Arguments = "-I -B $BackupRoot\ops\scripts\backup_local_to_r2.py --source local --schema public " +
            '--preserve-existing --include-capabilities --dedicated-reader --pg-dump "' +
            $Bin + '\pg_dump.exe" --pg-restore "' + $Bin + '\pg_restore.exe" ' +
            "--env-file $BackupRoot\backup.env --backup-dir $BackupRoot\archives"
    }
    $actions = [pscustomobject]@{ Count = 1; Entry = $action }
    $actions | Add-Member ScriptMethod Item { if ($args[0] -eq 1) { $this.Entry } }
    $spec = [pscustomobject]@{
        Actions = $actions
        Triggers = [pscustomobject]@{Count = 0}
        Principal = [pscustomobject]@{UserId = 'S-1-5-21-1-2-3-1001'; RunLevel = 0; LogonType = 1}
        Settings = [pscustomobject]@{AllowDemandStart = $true; MultipleInstances = 2; RestartCount = 0}
    }
    $script:job = [pscustomobject]@{
        Path = '\FinalClinicReleaseBackup'
        Enabled = $true
        Definition = $spec
        State = 3
        LastRunTime = [datetime]::Now.AddDays(-1)
        LastTaskResult = 0
        Poll = 0
    }
    switch ($env:FAIL_TOOL) {
        'extra' { $actions.Count = 2 }
        'offsite' { $action.Arguments += ' --offsite-r2' }
        'principal' { $spec.Principal.UserId = $DeliverySid }
        'elevated' { $spec.Principal.RunLevel = 1 }
        'busy' { $script:job.State = 4 }
        'wrong_path' { $action.Path = 'C:\final\python.exe' }
    }
    $script:job | Add-Member ScriptMethod Run {
        Add-Content -LiteralPath "$SiteRoot/calls" -Value 'Backup' -Encoding ASCII
        $this.Poll = 1
        [pscustomobject]@{InstanceGuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'; Path = $this.Path}
    }
    $script:job | Add-Member ScriptMethod GetInstances {
        $list = [pscustomobject]@{Count=0; InstanceGuid='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'}
        $list | Add-Member ScriptMethod Item { if ($args[0] -eq 1) { $this } }
        if ($this.Poll -eq 1) {
            $this.Poll++
            $this.State = 4
            if ($env:FAIL_TOOL -ne 'stale_run') { $this.LastRunTime = [datetime]::Now }
            $list.Count = 1
            if ($env:FAIL_TOOL -eq 'other_run') { $list.InstanceGuid = [guid]::NewGuid() }
            if ($env:FAIL_TOOL -eq 'multiple') { $list.Count = 2 }
        } elseif ($this.Poll -gt 1) {
            $this.State = 3
            if ($env:FAIL_TOOL -eq 'failed') { $this.LastTaskResult = 1 }
            if ($env:FAIL_TOOL -eq 'changed') { $this.LastRunTime = $this.LastRunTime.AddSeconds(3) }
        }
        return $list
    }
    $scheduler = [pscustomobject]@{}
    $scheduler | Add-Member ScriptMethod Connect {}
    $scheduler | Add-Member ScriptMethod GetFolder { if ($args[0] -eq '\') { $this } }
    $scheduler | Add-Member ScriptMethod GetTask {
        if ($args[0] -ne 'FinalClinicReleaseBackup') { throw 'wrong task' }
        $script:job
    }
    return $scheduler
}
"""


def synthetic_source():
    source = SOURCE.read_text(encoding="utf-8")
    changes = {
        r"$SiteRoot = 'C:\ProgramData\FinalClinicDelivery'": "$SiteRoot = $env:TEST_DIR",
        r"$BackupRoot = 'C:\ProgramData\FinalClinicBackup'": "$BackupRoot = $SiteRoot",
        r"$Bin = 'C:\Program Files\PostgreSQL\17\bin'": "$Bin = $SiteRoot",
        "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value": "'S-1-5-21-1-2-3-1002'",
        "function Invoke-Checked(": STUB + "\nfunction Invoke-Checked(",
        "& $Program @Arguments": "Invoke-Probe $Program $Arguments",
        r"$Path -notmatch '\A[A-Za-z]:\\[^:]+$'": "!$Path.StartsWith($SiteRoot)",
        "[IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))": "[pscustomobject]@{DriveType='Fixed'}",
        "    if ($Private) {": (
            "    if ($Backup -and $env:FAIL_TOOL -eq 'acl') { throw 'acl' }\n"
            "    return\n    if ($Private) {"
        ),
        "[IO.DriveInfo]::new([IO.Path]::GetPathRoot($BackupRoot))": (
            "[pscustomobject]@{AvailableFreeSpace=100GB}"
        ),
        "[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()": (
            "@([pscustomobject]@{Port=[int]$env:TEST_PORT})"
        ),
        "New-Object -ComObject 'Schedule.Service'": "New-TestScheduler",
        "[Diagnostics.Stopwatch]::StartNew()": (
            "[pscustomobject]@{Elapsed=@{TotalSeconds=[int]$env:ELAPSED}}"
        ),
    }
    for old, new in changes.items():
        assert source.count(old) == 1
        source = source.replace(old, new)
    assert "C:\\ProgramData" not in source and "-ComObject" not in source
    assert "& $Program" not in source and "PGPASSFILE" not in source
    return source


@pytest.mark.parametrize(
    "phase,problem,expected",
    [
        ("Check", "", ["Check"]),
        ("Check", "acl", []),
        ("Check", "stale", []),
        ("Check", "disk", []),
        ("Check", "unexpected_hook", []),
        ("Check", "no_writers", []),
        ("Pause", "missing", []),
        ("Pause", "mismatch", []),
        ("Pause", "", ["Pause"]),
        ("Pause", "Pause", ["Pause"]),
        *[("Backup", failure, []) for failure in (
            "listener", "extra", "offsite", "principal", "elevated", "busy", "wrong_path",
        )],
        *[("Backup", failure, ["Backup"]) for failure in (
            "", "multiple", "other_run", "stale_run", "failed", "timeout", "changed",
        )],
        ("Resume", "Resume", ["Resume"]),
        ("Resume", "", ["Resume"]),
    ],
)
def test_site_phases(tmp_path, phase, problem, expected):
    shell = shutil.which("powershell.exe" if os.name == "nt" else "pwsh")
    if not shell:
        pytest.skip("PowerShell is unavailable")
    script = tmp_path / "probe.ps1"
    script.write_text(synthetic_source(), encoding="utf-8")
    (tmp_path / "archives").mkdir()
    for stub in (
        "pg_dump.exe", "pg_restore.exe", "backup.env", "backend/.venv/Scripts/python.exe",
        "ops/scripts/backup_local_to_r2.py", "backend/app/db/windows_roles.py",
        "backend/app/db/capability_namespace.py",
    ):
        path = tmp_path / stub
        path.parent.mkdir(exist_ok=True, parents=True)
        path.touch()
    if problem != "no_writers":
        (tmp_path / "writers.ps1").touch()
    drill = datetime.now(timezone.utc) - timedelta(days=31 if problem == "stale" else 1)
    config = {
        "backup_sid": SID,
        "min_free_gib": 101 if problem == "disk" else 2,
        "restore_drill_utc": drill.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "writers": "none" if problem in ("unexpected_hook", "no_writers") else "hook",
    }
    (tmp_path / "site.json").write_text(json.dumps(config), encoding="utf-8")
    if phase != "Check" and problem != "missing":
        state = {"previous": OLD, "revision": OLD if problem == "mismatch" else NEW}
        (tmp_path / "pending.json").write_text(json.dumps(state), encoding="utf-8")
    run = subprocess.run(
        [
            shell, "-NoProfile", "-NonInteractive", "-File", str(script),
            "-Phase", phase, "-Previous", OLD, "-Revision", OLD if phase == "Check" else NEW,
        ],
        cwd=tmp_path,
        env={
            **os.environ, "TEST_DIR": str(tmp_path), "FAIL_TOOL": problem,
            "TEST_PORT": "18000" if problem == "listener" else "0",
            "ELAPSED": "901" if problem == "timeout" else "11",
        },
        capture_output=True,
        timeout=20,
    )
    assert b"private diagnostic" not in run.stdout + run.stderr
    assert run.returncode == int(problem not in ("", "no_writers")), (run.stdout, run.stderr)
    calls = tmp_path / "calls"
    assert (calls.read_text(encoding="ascii").splitlines() if calls.exists() else []) == expected
    assert not list((tmp_path / "archives").iterdir())
