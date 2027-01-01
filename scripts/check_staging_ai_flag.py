"""Check the AI kill switch on an owned synthetic loopback backend only."""

import http.client
import json
import os
import re
import signal
import subprocess
import sys
from http.cookies import SimpleCookie
from pathlib import Path

FLAG = "ai_smart_template"
ADMIN = "/api/v1/admin/feature-flags/" + FLAG
PROBE = "/api/v1/emr/ai-enhanced/generate-smart-template?specialty=cardiology"


class CheckFailed(Exception):
    pass


def _exchange(port, path, token=None, payload=None, *, csrf=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if payload is not None:
        if not csrf:
            raise CheckFailed
        headers["Cookie"] = "csrf_token=" + csrf
        headers["X-CSRF-Token"] = csrf
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=12)
    try:
        data = json.dumps(payload) if payload is not None else None
        connection.request("POST" if data else "GET", path, data, headers)
        response = connection.getresponse()
        body = response.read(65537)
        if len(body) > 65536:
            raise CheckFailed
        return response.status, json.loads(body), response.headers
    finally:
        connection.close()


def _csrf_pair(port):
    status, body, headers = _exchange(port, "/api/v1/auth/csrf-token")
    token = body.get("csrf_token") if isinstance(body, dict) else None
    if status != 200 or not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", token):
        raise CheckFailed
    matches = []
    for header in headers.get_all("Set-Cookie", []):
        cookies = SimpleCookie(header)
        if "csrf_token" in cookies:
            matches.append(cookies["csrf_token"])
    if len(matches) != 1:
        raise CheckFailed
    cookie = matches[0]
    # The probe is HTTP loopback only. Accept the staging endpoint's host-only cookie.
    if cookie.value != token or cookie["secure"] or cookie["domain"] or cookie["path"] != "/":
        raise CheckFailed
    max_age = cookie["max-age"]
    if max_age and (not max_age.isdecimal() or int(max_age) <= 0):
        raise CheckFailed
    return token


def run(port, sha, admin, doctor, call=None):
    if not (1024 <= port <= 65535 and port != 18000 and re.fullmatch("[0-9a-f]{40}", sha)):
        raise CheckFailed
    if not admin or not doctor:
        raise CheckFailed

    def send(path, token=None, payload=None, *, csrf=None):
        if call is not None:
            return call(port, path, token, payload)
        status, body, _ = _exchange(port, path, token, payload, csrf=csrf)
        return status, body

    code, health = send("/api/v1/health/detailed")
    app = health["checks"]["app"]
    if code != 200 or app.get("env") != "staging" or app.get("version") != sha:
        raise CheckFailed

    def read():
        status, body = send(ADMIN, admin)
        if status != 200 or type(body.get("enabled")) is not bool:
            raise CheckFailed
        return body["enabled"]

    def set_flag(value):
        status, body = send(ADMIN + "/toggle", admin, {
            "enabled": value, "reason": "synthetic staging kill-switch validation",
        }, csrf=admin_csrf)
        if status != 200 or body.get("enabled") is not value or read() is not value:
            raise CheckFailed

    original = read()
    # Prepare both contexts before writing so a rollback needs no new bootstrap.
    admin_csrf, doctor_csrf = (_csrf_pair(port), _csrf_pair(port)) if call is None else (None, None)
    print("Original ai_smart_template enabled =", original, flush=True)
    try:
        set_flag(True)
        code, body = send(PROBE, doctor, {}, csrf=doctor_csrf)
        if code != 503 or body != {"detail": {"error": "ai_feature_unavailable"}}:
            raise CheckFailed
        set_flag(False)
        code, body = send(PROBE, doctor, {}, csrf=doctor_csrf)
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
