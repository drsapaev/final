"""One-command gateway for a disposable #4356 staging network.

Run once, in a separate container with NO bot credentials, no host ports,
no restart and only backend:18000 reachable. Route only PATH through the
test tunnel. A trusted controller must first verify the staging bot via
getMe, empty queue, no webhook, isolated backend and unique fresh secret.
It owns registration and teardown. Never acknowledge unrelated updates.
Stop on a 503 and investigate pending updates without dropping them.
"""

import asyncio
import json
import os
import re
import secrets
from pathlib import Path
from time import monotonic, time

import httpx
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route

PATH = "/api/v1/telegram/webhook"
HEADER = "x-telegram-bot-api-secret-token"
COMMAND = "/start@kosmed_staging_bot"
WINDOW_FILE = Path("/run/forum-window/ready.json")


def _integer(value):
    return type(value) is int and 0 < value < 2**52


def _project(update, group, topic, actor, started):
    if not isinstance(update, dict) or set(update) != {"message", "update_id"}:
        return None
    msg = update["message"]
    if not isinstance(msg, dict):
        return None
    chat, sender = msg.get("chat"), msg.get("from")
    if not (
        isinstance(chat, dict)
        and isinstance(sender, dict)
        and chat.get("type") == "supergroup"
        and chat.get("is_forum") is True
        and type(chat.get("id")) is int
        and chat["id"] == group
        and _integer(sender.get("id"))
        and sender["id"] == actor
        and sender.get("is_bot") is False
        and msg.get("is_topic_message") is True
        and _integer(msg.get("message_thread_id"))
        and msg["message_thread_id"] == topic
        and _integer(update["update_id"])
        and _integer(msg.get("message_id"))
        and _integer(msg.get("date"))
        and started <= msg["date"] <= int(time()) + 5
        and msg.get("text") == COMMAND
        and not {"sender_chat", "forward_origin", "via_bot", "edit_date"}.intersection(
            msg
        )
    ):
        return None
    # Never relay profile fields, quoted messages or arbitrary payloads.
    return {
        "update_id": update["update_id"],
        "message": {
            "message_id": msg["message_id"],
            "date": msg["date"],
            "text": COMMAND,
            "chat": {"id": group, "type": "supergroup", "is_forum": True},
            "from": {"id": actor, "is_bot": False},
            "is_topic_message": True,
            "message_thread_id": topic,
        },
    }


def create_app():
    if os.getenv("ENV") != "staging" or any(
        os.getenv(key) for key in ("TELEGRAM_BOT_TOKEN", "STAGING_TELEGRAM_BOT_TOKEN")
    ):
        raise RuntimeError("requires a credential-free staging gateway")
    secret = os.getenv("GROUP_WEBHOOK_SECRET", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", secret):
        raise RuntimeError("missing or invalid webhook secret")
    try:
        group, topic, actor = (
            int(os.environ[key])
            for key in ("GROUP_FORUM_ID", "GROUP_TOPIC_ID", "GROUP_ACTOR_ID")
        )
    except (KeyError, ValueError):
        raise RuntimeError("missing or invalid forum scope") from None
    if not (_integer(-group) and _integer(topic) and _integer(actor)):
        raise RuntimeError("invalid forum scope")

    route = os.environ["GROUP_ROUTE"]
    proof = os.environ["GROUP_PROOF"]
    if not all(re.fullmatch(r"[0-9a-f]{32}", value) for value in (route, proof)):
        raise RuntimeError("invalid run scope")
    lock = asyncio.Lock()
    selected, done, blocked = None, False, False

    async def receive(request: Request):
        nonlocal selected, done, blocked
        values = request.headers.getlist(HEADER)
        if len(values) != 1 or not secrets.compare_digest(
            values[0].encode(), secret.encode()
        ):
            return Response(status_code=403)
        if (
            request.query_params
            or request.headers.get("content-type", "").split(";")[0]
            != "application/json"
        ):
            return Response(status_code=400)
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > 16384:
                return Response(status_code=413)
            body.extend(chunk)
        try:
            run, started, deadline = json.loads(WINDOW_FILE.read_text(encoding="ascii"))
        except (OSError, ValueError, TypeError):
            return Response(status_code=503)
        if (
            run != route
            or not _integer(started)
            or type(deadline) is not float
            or not monotonic() < deadline < float("inf")
        ):
            return Response(status_code=503)
        try:
            clean = _project(json.loads(body), group, topic, actor, started)
        except (ValueError, RecursionError):
            clean = None
        if clean is None:
            blocked = True
            return Response(status_code=503)
        async with lock:
            if (
                blocked
                or not WINDOW_FILE.is_file()
                or monotonic() >= deadline
                or (selected is not None and selected != clean)
            ):
                return Response(status_code=503)
            if not done:
                # One external reply is authorized. An uncertain backend result
                # must never permit a second forward of the same update.
                if selected is not None:
                    blocked = True
                    return Response(status_code=503)
                selected = clean
                try:
                    async with httpx.AsyncClient(
                        trust_env=False, timeout=8, follow_redirects=False
                    ) as client:
                        reply = await client.post(
                            "http://backend:18000" + PATH,
                            headers={HEADER: secret},
                            json=clean,
                        )
                    if reply.status_code != 200 or reply.json() != {
                        "status": "ok",
                        "handled": "clinic_bot_update",
                    }:
                        return Response(status_code=503)
                    done = True
                except (httpx.HTTPError, ValueError, RecursionError):
                    return Response(status_code=503)
                finally:
                    if not done:
                        blocked = True
            return Response(status_code=200)

    async def probe(request: Request):
        # Public proof of this connector only. Never echo any message data.
        state = "blocked" if blocked else "accepted" if done else "waiting"
        return Response(f"{proof}:{state}", headers={"Cache-Control": "no-store"})

    endpoint = f"{PATH}/{route}"
    app = Starlette(
        routes=[
            Route(endpoint, receive, methods=["POST"]),
            Route(endpoint, probe, methods=["GET"]),
        ]
    )
    app.router.redirect_slashes = False
    return app


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        create_app(), host="0.0.0.0", port=8080, access_log=False, log_level="critical"
    )
