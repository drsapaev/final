"""Short-lived display authorization. Neither the visible code nor cookie is stored."""

import hashlib
import hmac
import json
import os
import secrets
from functools import lru_cache

from fastapi import HTTPException
from redis import Redis
from redis.exceptions import RedisError

from app.core.config import settings

TTL = 300
# Only the originating browser can collect a grant during the final poll.
# The visible code still closes at five minutes, even if it was never used.
BROWSER_TTL = TTL + 10
COOKIE = "clinic_tv_pair"
PAIR_PATH = "/api/v1/display/devices/token/pair"


@lru_cache(maxsize=1)
def store() -> Redis:
    url = os.getenv("WS_REDIS_URL") or os.getenv("REDIS_URL") or settings.ARQ_REDIS_URL
    return Redis.from_url(
        url, decode_responses=True, socket_timeout=2, socket_connect_timeout=2
    )


def _key(kind: str, value: str) -> str:
    digest = hmac.new(settings.SECRET_KEY.encode(), value.encode(), hashlib.sha256)
    return f"display:pair:{kind}:{digest.hexdigest()}"


def unavailable() -> HTTPException:
    return HTTPException(503, "Display pairing unavailable")


def begin() -> tuple[str, str]:
    nonce = secrets.token_urlsafe(32)
    browser = _key("browser", nonce)
    try:
        cache = store()
        if not cache.set(browser, "pending", ex=BROWSER_TTL, nx=True):
            raise unavailable()
        for _ in range(8):
            code = f"{secrets.randbelow(1_000_000):06d}"
            if cache.set(_key("code", code), browser, ex=TTL, nx=True):
                return code, nonce
    except RedisError:
        raise unavailable() from None
    raise unavailable()


def approve(
    code: str, *, board_id: int, admin_id: int, name: str, cabinets: list[str] | None
) -> None:
    try:
        cache = store()
        # SET ... GET atomically claims the code, retaining a tombstone until expiry.
        browser = cache.set(_key("code", code), "used", xx=True, get=True, keepttl=True)
        if not browser or browser == "used":
            raise HTTPException(409, "Invalid or expired display code")
        grant = json.dumps(
            {
                "board_id": board_id,
                "admin_id": admin_id,
                "name": name,
                "cabinets": cabinets,
            }
        )
        if not cache.set(browser, grant, xx=True, keepttl=True):
            raise HTTPException(409, "Invalid or expired display code")
    except RedisError:
        raise unavailable() from None


def redeem(nonce: str | None) -> dict | None:
    if not nonce or len(nonce) != 43:
        raise HTTPException(410, "Display pairing expired")
    key = _key("browser", nonce)
    try:
        cache = store()
        if cache.get(key) == "pending":
            return None
        grant = cache.getdel(key)
        if not grant:
            raise HTTPException(410, "Display pairing expired")
        return json.loads(grant)
    except RedisError:
        raise unavailable() from None
