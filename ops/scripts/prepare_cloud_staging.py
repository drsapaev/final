"""Prepare an isolated Compose override for the published Linux Cloud runner."""

import json
import ssl
import tempfile
from pathlib import Path

CA = "/etc/ssl/certs/ca-certificates.crt"
UPGRADE = "pip install --upgrade pip"
BUILDS = {
    "backend": (
        "backend/Dockerfile.staging",
        (UPGRADE, "pip install -r requirements.txt -r requirements-monitoring.txt"),
    ),
    "worker": ("ops/backend.Dockerfile", (UPGRADE, "pip install -r requirements.txt")),
    "frontend": (
        "frontend/Dockerfile.staging",
        ("npm ci --legacy-peer-deps --include=dev",),
    ),
}


def with_ca(source: str, installs: tuple[str, ...]) -> str:
    """Only the reviewed dependency steps may see the runner's trust bundle."""
    lines = source.splitlines(keepends=True)
    for command in installs:
        line = f"RUN {command}\n"
        if lines.count(line) != 1:
            raise ValueError(f"Expected exactly one dependency install: {command}")
        env = "PIP_CERT" if command.startswith("pip ") else "NODE_EXTRA_CA_CERTS"
        lines[lines.index(line)] = (
            "RUN --mount=type=secret,id=cloud_ca,required=true "
            f"{env}=/run/secrets/cloud_ca {command}\n"
        )
    return "".join(lines)


def prepare(root: Path, scratch: Path) -> Path:
    dockerfiles = {
        name: with_ca((root / path).read_text(encoding="utf-8"), commands)
        for name, (path, commands) in BUILDS.items()
    }
    scratch.mkdir(exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="cloud-compose-", dir=scratch)).resolve()
    services = {}
    for name, content in dockerfiles.items():
        path = work / f"{name}.Dockerfile"
        path.write_text(content, encoding="utf-8")
        services[name] = {"build": {"dockerfile": str(path), "secrets": ["cloud_ca"]}}

    # Compose merges mounts by target. Keep the application read-only and
    # replace the checkout's backups bind with an empty, project-local one.
    for name in ("backend", "worker"):
        services[name]["volumes"] = ["../backend:/app:ro"]
        services[name]["tmpfs"] = ["/app/storage", "/app/uploads", "/app/logs"]
    backups = work / "backups"
    backups.mkdir()
    services["backend"]["volumes"].append(f"{backups}:/app/backups")
    services["frontend"]["healthcheck"] = {
        "test": [
            "CMD",
            "wget",
            "-Y",
            "off",
            "-q",
            "-O",
            "/dev/null",
            "http://127.0.0.1/",
        ]
    }
    overlay = work / "compose.json"
    config = {"services": services, "secrets": {"cloud_ca": {"file": CA}}}
    overlay.write_text(json.dumps(config), encoding="utf-8")
    return overlay


if __name__ == "__main__":
    ssl.create_default_context(cafile=CA)
    checkout = Path(__file__).resolve().parents[2]
    print(prepare(checkout, checkout / ".scratch"))
