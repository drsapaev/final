"""Offline tests for the opt-in Cloud Compose overlay."""

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "prepare_cloud_staging", ROOT / "ops/scripts/prepare_cloud_staging.py"
)
cloud = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cloud)


def test_sentry_browser_uses_cloud_egress_only_for_remote_hosts(monkeypatch):
    monkeypatch.delenv("https_proxy", raising=False)
    monkeypatch.delenv("HTTPS_PROXY", raising=False)
    assert cloud.sentry_browser_options() == {}
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.invalid:3128")
    assert cloud.sentry_browser_options() == {
        "proxy": {"server": "http://proxy.invalid:3128", "bypass": "127.0.0.1,localhost,[::1]"}
    }
    monkeypatch.setenv("https_proxy", "http://synthetic:p%40ss@[::1]:9090/")
    options = cloud.sentry_browser_options()["proxy"]
    assert options["server"] == "http://[::1]:9090"
    assert options["username"] == "synthetic"
    assert options["password"] == "p@ss"


@pytest.mark.parametrize("invalid", ["file:///tmp/path", "https://proxy.invalid:bad", "http://host/path"])
def test_proxy_errors_do_not_include_input(monkeypatch, invalid):
    monkeypatch.setenv("https_proxy", invalid)
    with pytest.raises(ValueError, match="^Invalid staging HTTPS proxy$"):
        cloud.sentry_browser_options()


def test_overlay_preserves_sources_and_limits_trust_to_installs(tmp_path):
    overlay = json.loads(cloud.prepare(ROOT, tmp_path).read_text())
    assert overlay["secrets"] == {
        "cloud_ca": {"file": "/etc/ssl/certs/ca-certificates.crt"}
    }
    services = overlay["services"]
    assert set(services) == {"backend", "worker", "frontend"}
    for service, (source, installs) in cloud.BUILDS.items():
        config = services[service]
        assert "environment" not in config and "secrets" not in config
        assert config["build"]["secrets"] == ["cloud_ca"]
        rendered = Path(config["build"]["dockerfile"]).read_text()
        assert rendered.count("--mount=type=secret,id=cloud_ca,required=true") == len(
            installs
        )
        assert rendered.count("/run/secrets/cloud_ca") == len(installs)
        original = (ROOT / source).read_text()
        for command in installs:
            env = "PIP_CERT" if command.startswith("pip ") else "NODE_EXTRA_CA_CERTS"
            prefix = f"--mount=type=secret,id=cloud_ca,required=true {env}=/run/secrets/cloud_ca "
            rendered = rendered.replace(f"RUN {prefix}{command}\n", f"RUN {command}\n")
        assert rendered == original
    for name in ("backend", "worker"):
        mount = services[name]["volumes"][0]
        assert mount.endswith(":/app:ro")
        app = Path(mount.removesuffix(":/app:ro"))
        assert app.is_relative_to(tmp_path.resolve())
        assert (app / "Dockerfile.staging").read_bytes() == (
            ROOT / "backend/Dockerfile.staging"
        ).read_bytes()
        for directory in ("backups", "storage", "uploads", "logs"):
            assert not list((app / directory).iterdir())
        assert set(services[name]["tmpfs"]) == {
            "/app/storage",
            "/app/uploads",
            "/app/logs",
        }
    probe = services["frontend"]["healthcheck"]["test"]
    assert probe[:4] == ["CMD", "wget", "-Y", "off"]
    assert probe[-1] == "http://127.0.0.1/"


@pytest.mark.parametrize(
    "replacement",
    ["", "RUN pip install -r other.txt", "RUN pip install --upgrade pip\n" * 2],
)
def test_rejects_missing_or_duplicate_install(replacement):
    with pytest.raises(ValueError, match="install"):
        cloud.with_ca(replacement, ("pip install --upgrade pip",))


def test_preparations_do_not_reuse_a_directory(tmp_path):
    first = cloud.prepare(ROOT, tmp_path)
    second = cloud.prepare(ROOT, tmp_path)
    assert first.parent != second.parent
    assert first.is_file() and second.is_file()
