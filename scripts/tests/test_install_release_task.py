"""Run the installer against a fake Scheduler, identity, ACLs and Python."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

SOURCE = Path(__file__).resolve().parents[2] / "ops/windows/install_release_task.ps1"
SHA = "a" * 40

MOCKS = r"""
$owner = 'S-1-5-21-123'
$identity = [pscustomobject]@{
    Name = 'HOST\Delivery'
    User = @{Value=$owner}
    Groups = @{Value='S-1-5-32-545'}
}
if ($env:MODE -eq 'elevated') { $identity.Groups.Value = 'S-1-5-32-544' }
function Get-Acl($LiteralPath) {
    $acl = [pscustomobject]@{Path=$LiteralPath}
    $acl | Add-Member ScriptMethod GetOwner { @{Value=$owner} }
    $acl | Add-Member ScriptMethod GetAccessRules {
        $id = $owner
        if ($env:MODE -eq 'writer' -and $this.Path.TrimEnd('\','/') -eq $repo) { $id = 'S-1-1-0' }
        if ($env:MODE -eq 'public' -and $this.Path.EndsWith('site.json')) { $id = 'S-1-1-0' }
        @{AccessControlType='Allow';IdentityReference=@{Value=$id}; FileSystemRights=2}
    }
    return $acl
}
function Invoke-FakePython {
    [IO.File]::WriteAllText((Join-Path $homeDir 'call'), ($args -join '|'))
    if ($env:MODE -eq 'failure') { $global:LASTEXITCODE=1; return 'private-detail' }
    if ($args -contains '--bootstrap') { [IO.File]::WriteAllText($current, $ExpectedRevision) }
    $global:LASTEXITCODE=0
}
$trigger = @{StartBoundary='';Repetition=@{}}
$action = @{}
$definition = [pscustomobject]@{
    Principal=@{};Settings=@{}
    Triggers=[pscustomobject]@{};Actions=[pscustomobject]@{}
}
$definition.Triggers | Add-Member ScriptMethod Create { if ($args[0] -ne 1) { throw 'trigger' }; $trigger }
$definition.Actions | Add-Member ScriptMethod Create { if ($args[0] -ne 0) { throw 'action' }; $action }
$fake = [pscustomobject]@{}
$fake | Add-Member ScriptMethod Connect {}
$fake | Add-Member ScriptMethod GetFolder { $this }
$fake | Add-Member ScriptMethod GetTasks {
    if ($env:MODE -eq 'exists') { [pscustomobject]@{Name='FinalClinicDelivery'} }
}
$fake | Add-Member ScriptMethod NewTask { $definition }
$fake | Add-Member ScriptMethod RegisterTaskDefinition {
    if ($args[0] -cne 'FinalClinicDelivery' -or $args[2] -ne 10 -or $args[3] -cne 'HOST\Delivery' -or
        $null -ne $args[4] -or $args[5] -ne 3 -or $null -ne $args[6]) { throw 'invalid registration' }
    $record = @{principal=$args[1].Principal;settings=$args[1].Settings;trigger=$trigger;action=$action}
    [IO.File]::WriteAllText((Join-Path $homeDir 'task'), (ConvertTo-Json $record -Depth 5))
}
"""


@pytest.mark.parametrize("mode", [
    "new", "resume", "failure", "elevated", "writer", "public", "exists", "pending", "foreign",
])
def test_installer(tmp_path, mode):
    shell = shutil.which("powershell.exe" if os.name == "nt" else "pwsh")
    if not shell:
        pytest.skip("PowerShell required")
    root = tmp_path / "checkout"
    home = tmp_path / "FinalClinicDelivery"
    installer = root / "ops/windows/install_release_task.ps1"
    for path in (root / ".git", root / "scripts", root / "backend/.venv/Scripts", installer.parent, home):
        path.mkdir(parents=True)
    for path in ("scripts/windows_release.py", "scripts/deploy_restart.ps1", "scripts/run_uvicorn_prod.ps1",
                 "ops/windows/release_site.ps1", "backend/.venv/Scripts/python.exe"):
        (root / path).write_bytes(b"synthetic")
    (home / "site.json").touch()
    installed = home / "windows_release.py"
    current = home / "current.txt"
    if mode == "foreign":
        installed.write_bytes(b"preserve")
    if mode == "pending":
        (home / "pending.json").touch()
    if mode == "resume":
        installed.write_bytes(b"synthetic")
        current.write_bytes(SHA.encode())

    source = SOURCE.read_text(encoding="utf-8")
    for anchor, fake in (
        (r"$repo = 'C:\final'", "$repo = $env:REPO"),
        (r"$homeDir = 'C:\ProgramData\FinalClinicDelivery'", "$homeDir = $env:DELIVERY"),
        ("$identity = [Security.Principal.WindowsIdentity]::GetCurrent()", MOCKS),
        ("New-Object -ComObject 'Schedule.Service'", "$fake"),
        ("& $python -I -B", "Invoke-FakePython -I -B"),
    ):
        assert source.count(anchor) == 1
        source = source.replace(anchor, fake)
    assert "Schedule.Service" not in source
    installer.write_text(source, encoding="utf-8")
    run = subprocess.run(
        [shell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(installer),
         "-TaskUser", r"HOST\Delivery", "-ExpectedRevision", SHA],
        env={**os.environ, "MODE": mode, "REPO": str(root), "DELIVERY": str(home)},
        timeout=30, capture_output=True,
    )
    assert b"private-detail" not in run.stdout + run.stderr
    diagnostic = run.stderr.decode(errors="replace")[:900]
    if mode not in {"new", "resume"}:
        assert run.returncode != 0
        assert not (home / "task").exists() and not current.exists()
        assert (home / "call").exists() == (mode == "failure"), diagnostic
        if mode == "foreign":
            assert installed.read_bytes() == b"preserve"
        return
    assert run.returncode == 0, diagnostic
    options = "--check" if mode == "resume" else f"--bootstrap|{SHA}"
    assert (home / "call").read_text(encoding="utf-8") == f"-I|-B|{installed}|{options}"
    task = json.loads((home / "task").read_bytes())
    assert task["principal"] == {"UserId": r"HOST\Delivery", "LogonType": 3, "RunLevel": 0}
    assert task["settings"]["Enabled"] is False
    assert task["settings"]["ExecutionTimeLimit"] == "PT0S"
    assert task["settings"]["MultipleInstances"] == 2
    assert task["trigger"]["Repetition"] == {"Interval": "PT1M"}
    assert task["action"] == {
        "Path": str(root / "backend/.venv/Scripts/python.exe"),
        "Arguments": f'-I -B "{installed}" --apply',
        "WorkingDirectory": str(root),
    }
    assert installed.read_bytes() == b"synthetic"
