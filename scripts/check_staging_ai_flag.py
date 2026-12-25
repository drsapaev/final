"""Check the AI kill switch on an owned synthetic loopback backend only."""

import http.client
import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path

FLAG = "ai_smart_template"
ADMIN = "/api/v1/admin/feature-flags/" + FLAG
PROBE = "/api/v1/emr/ai-enhanced/generate-smart-template?specialty=cardiology"


class CheckFailed(Exception):
    pass


def request(port, path, token=None, payload=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=12)
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        data = json.dumps(payload) if payload is not None else None
        connection.request("POST" if data else "GET", path, data, headers)
        response = connection.getresponse()
        body = response.read(65537)
        if len(body) > 65536:
            raise CheckFailed
        return response.status, json.loads(body)
    finally:
        connection.close()


def run(port, sha, admin, doctor, call=request):
    if not (1024 <= port <= 65535 and port != 18000 and re.fullmatch("[0-9a-f]{40}", sha)):
        raise CheckFailed
    if not admin or not doctor:
        raise CheckFailed
    code, health = call(port, "/api/v1/health/detailed")
    app = health["checks"]["app"]
    if code != 200 or app.get("env") != "staging" or app.get("version") != sha:
        raise CheckFailed

    def read():
        status, body = call(port, ADMIN, admin)
        if status != 200 or type(body.get("enabled")) is not bool:
            raise CheckFailed
        return body["enabled"]

    def set_flag(value):
        status, body = call(port, ADMIN + "/toggle", admin, {
            "enabled": value, "reason": "synthetic staging kill-switch validation",
        })
        if status != 200 or body.get("enabled") is not value or read() is not value:
            raise CheckFailed

    original = read()
    print("Original ai_smart_template enabled =", original, flush=True)
    try:
        set_flag(True)
        code, body = call(port, PROBE, doctor, {})
        if code != 503 or body != {"detail": {"error": "ai_feature_unavailable"}}:
            raise CheckFailed
        set_flag(False)
        code, body = call(port, PROBE, doctor, {})
        detail = body.get("detail", {})
        if (code != 503 or set(body) != {"detail"} or detail.get("error") != "feature_disabled"
                or detail.get("flag") != FLAG or set(detail) - {"error", "flag", "message"}):
            raise CheckFailed
    finally:
        try:
            set_flag(original)
        except BaseException:
            print("RESTORE_UNVERIFIED. Stop. Check and restore the original flag manually.", file=sys.stderr)
            raise


def interrupted(*_):
    raise KeyboardInterrupt


def main():
    signal.signal(signal.SIGTERM, interrupted)
    try:
        if os.environ.get("CONFIRM_SYNTHETIC_STAGING") != "yes":
            raise CheckFailed
        root = Path(__file__).resolve().parents[1]
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
        run(int(os.environ["STAGING_BACKEND_PORT"]), sha,
            os.environ["ADMIN_TOKEN"], os.environ["DOCTOR_TOKEN"])
    except (Exception, KeyboardInterrupt):
        print("AI_FLAG failed or blocked. Inspect staging and authentication safely.", file=sys.stderr)
        return 1
    print("AI_FLAG PASS. Both denials and the original state verified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
