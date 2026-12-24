"""Private staging backend controller. No token in argv, URL logs or artifacts."""

import json
import os
import re
import signal
import sys
import time
import urllib.request
from pathlib import Path

HOST = "miniapp-staging.finalclinic.fyi"
PATH = "/api/v1/telegram/webhook/"
WINDOW = 25 * 60
WINDOW_FILE = Path("/run/forum-window/ready.json")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def require(ok):
    if not ok:
        raise RuntimeError("staging check failed")


def read(url, payload=None):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(
        url,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "Cache-Control": "no-cache"},
    )
    with opener.open(request, timeout=5) as reply:
        require(reply.status == 200)
        return reply.read(65536)


def api(method, **payload):
    require(
        method in {"getMe", "getChat", "getWebhookInfo", "setWebhook", "deleteWebhook"}
    )
    token = os.environ["TELEGRAM_BOT_TOKEN"]
    require(re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]{20,}", token))
    reply = json.loads(read(f"https://api.telegram.org/bot{token}/{method}", payload))
    require(reply["ok"] is True)
    return reply["result"]


def identity():
    me = api("getMe")
    require(me["is_bot"] is True and me["username"] == "kosmed_staging_bot")
    require(str(me["id"]) == os.environ["TELEGRAM_BOT_TOKEN"].split(":")[0])


def preflight():
    identity()
    group = int(os.environ["GROUP_FORUM_ID"])
    require(-(2**52) < group < 0)
    for key in ("GROUP_TOPIC_ID", "GROUP_ACTOR_ID"):
        require(0 < int(os.environ[key]) < 2**52)
    chat = api("getChat", chat_id=group)
    require(
        chat["id"] == group
        and chat["type"] == "supergroup"
        and chat["is_forum"] is True
    )
    info = api("getWebhookInfo")
    require(info["url"] == "" and info["pending_update_count"] == 0)
    # Telegram retains the previous allowed_updates setting. Never change it.
    allowed = info.get("allowed_updates")
    require(not allowed or "message" in allowed)


def cleanup(url):
    identity()
    info = api("getWebhookInfo")
    if info["url"]:
        require(info["url"] == url)
        require(api("deleteWebhook", drop_pending_updates=False) is True)
        info = api("getWebhookInfo")
    require(info["url"] == "")
    print("Staging webhook absent.", flush=True)
    require(info["pending_update_count"] == 0)


def configure(url, secret):
    from app.crud import telegram_config as crud
    from app.db.session import SessionLocal
    from app.models.telegram_config import TelegramUser

    with SessionLocal() as db:
        target = db.get_bind().url
        require(target.host == "postgres" and target.database == "miniapp_synthetic")
        require(db.query(TelegramUser).first() is None)
        row = crud.get_telegram_config(db)
        require(not row or not (row.bot_token or row.webhook_secret or row.webhook_url))
        save = (
            crud.create_telegram_config if row is None else crud.update_telegram_config
        )
        save(
            db,
            {
                "webhook_url": url,
                "webhook_secret": secret,
                "bot_username": "kosmed_staging_bot",
            },
        )


def accept(url):
    preflight()
    secret = os.environ["GROUP_WEBHOOK_SECRET"]
    require(re.fullmatch(r"[0-9a-f]{64}", secret))
    configure(url, secret)
    proof = os.environ["GROUP_PROOF"].encode()
    probe = url.replace(f"https://{HOST}", "http://gateway:8080")
    require(read(probe) == proof + b":waiting")
    preflight()
    require(not WINDOW_FILE.exists())
    try:
        require(
            api(
                "setWebhook",
                url=url,
                secret_token=secret,
                max_connections=1,
                drop_pending_updates=False,
            )
            is True
        )
        require(api("getWebhookInfo")["url"] == url)
        # Both containers use the same Linux runner's monotonic clock.
        # Publish once, only after registration. Probes cannot extend the window.
        deadline = time.monotonic() + WINDOW
        with WINDOW_FILE.open("x", encoding="ascii") as stream:
            json.dump([os.environ["GROUP_ROUTE"], int(time.time()), deadline], stream)
        print("READY: one scoped forum command, maximum 25 minutes.", flush=True)
        while time.monotonic() < deadline:
            state = read(probe)
            if state == proof + b":accepted":
                print(
                    "Backend acknowledged the scoped update. Confirm reply visually.",
                    flush=True,
                )
                return
            require(state == proof + b":waiting")
            time.sleep(min(4, max(0, deadline - time.monotonic())))
        raise TimeoutError
    finally:
        try:
            WINDOW_FILE.unlink(missing_ok=True)
        finally:
            cleanup(url)


def stop(*_):
    raise InterruptedError


def relay():
    """TCP passthrough to one pre-resolved public Telegram address. TLS stays end to end."""
    import ipaddress
    import selectors
    import socket
    import socketserver

    peer = ipaddress.IPv4Address(os.environ["BOT_UPSTREAM"])
    require(peer.is_global and not peer.is_multicast)

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            try:
                with (
                    socket.create_connection((str(peer), 443), timeout=8) as remote,
                    selectors.DefaultSelector() as sel,
                ):
                    self.request.settimeout(15)
                    sel.register(self.request, selectors.EVENT_READ, remote)
                    sel.register(remote, selectors.EVENT_READ, self.request)
                    while events := sel.select(timeout=15):
                        for key, _ in events:
                            data = key.fileobj.recv(65536)
                            if not data:
                                return
                            key.data.sendall(data)
            except OSError:
                return

    with socketserver.ThreadingTCPServer(("0.0.0.0", 443), Handler) as server:
        server.serve_forever()


def main(mode):
    require(os.environ["ENV"] == "staging")
    if mode == "relay":
        return relay()
    route = os.environ["GROUP_ROUTE"]
    require(re.fullmatch("[0-9a-f]{32}", route))
    url = f"https://{HOST}{PATH}{route}"
    if mode == "cleanup":
        cleanup(url)
    elif mode == "preflight":
        preflight()
    elif mode == "accept":
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        accept(url)
    else:
        raise ValueError


def safe_failure(*_):
    # HTTP exceptions may contain credentials. Suppress traceback at the CLI boundary.
    print(
        "Staging operation failed. Verify webhook ownership and pending count.",
        file=sys.stderr,
    )


if __name__ == "__main__":
    sys.excepthook = safe_failure
    main(sys.argv[1])
