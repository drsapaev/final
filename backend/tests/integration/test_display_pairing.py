"""Synthetic monitor pairing through the real HTTP routes."""

import pytest

from app.services import display_pairing
from tests.conftest import mint_access_token


class Store(dict):
    """Subset of Redis used by the single-use challenge service."""

    def __init__(self):
        super().__init__()
        self.now = 0
        self.deadlines = {}

    def advance(self, seconds):
        self.now += seconds
        for key, deadline in list(self.deadlines.items()):
            if deadline <= self.now:
                self.pop(key, None)
                del self.deadlines[key]

    def set(self, key, value, *, nx=False, ex=None, **kwargs):
        if nx and key in self:
            return False
        prior = self.get(key)
        if kwargs.get("xx") and prior is None:
            return None
        self[key] = value
        if ex is not None:
            self.deadlines[key] = self.now + ex
        elif not kwargs.get("keepttl"):
            self.deadlines.pop(key, None)
        return prior if kwargs.get("get") else True

    def getdel(self, key):
        return self.pop(key, None)


def test_last_second_approval_is_collectable_once_without_extending_code(monkeypatch):
    from fastapi import HTTPException

    cache = Store()
    monkeypatch.setattr(display_pairing, "store", lambda: cache)
    code, nonce = display_pairing.begin()
    expired_code, _ = display_pairing.begin()
    uncollected, other_nonce = display_pairing.begin()

    def approve(value):
        display_pairing.approve(
            value, admin_id=1, board_id=2, name="SYNTHETIC-TV", cabinets=["207"]
        )

    cache.advance(297)
    assert display_pairing.redeem(nonce) is None
    cache.advance(2)
    approve(code)
    approve(uncollected)
    cache.advance(2)
    with pytest.raises(HTTPException) as expired:
        approve(expired_code)
    assert expired.value.status_code == 409
    assert display_pairing.redeem(nonce)["board_id"] == 2
    with pytest.raises(HTTPException) as used:
        display_pairing.redeem(nonce)
    assert used.value.status_code == 410
    cache.advance(9)
    with pytest.raises(HTTPException) as missed:
        display_pairing.redeem(other_nonce)
    assert missed.value.status_code == 410


@pytest.mark.integration
def test_pair_only_original_browser_and_restrict_monitor(
    client, admin_user, db, monkeypatch
):
    from app.models.clinic import Doctor

    store = Store()
    monkeypatch.setattr(display_pairing, "store", lambda: store)
    headers = {"Authorization": f"Bearer {mint_access_token(admin_user)}"}
    base = "/api/v1/admin/display"
    board = client.get(base + "/boards", headers=headers).json()[0]
    devices = f"{base}/boards/{board['id']}/devices"
    db.add(Doctor(user_id=admin_user.id, specialty="SYNTHETIC", cabinet="207"))
    db.commit()
    assert "207" in client.get(base + "/cabinets", headers=headers).json()
    pair = "/api/v1/display/devices/token/pair"
    start = client.post(pair)
    assert start.status_code == 200, start.text
    assert "HttpOnly" in start.headers["set-cookie"]
    assert start.json()["expires_in"] == 300
    attributes = start.headers["set-cookie"].split("; ")[1:]
    assert "Max-Age=310" in attributes
    assert start.headers["cache-control"] == "no-store"
    code = start.json()["verification_code"]
    assert len(code) == 6 and code.isdecimal()
    assert client.post(pair + "/poll").json()["status"] == "pending"
    body = {
        "verification_code": code,
        "device_name": "SYNTHETIC-TV",
        "cabinets": ["207"],
    }
    assert client.post(devices + "/pair", json=body).status_code in (401, 403)
    for invalid in ([], ["unknown"]):
        assert (
            client.post(
                devices + "/pair", headers=headers, json={**body, "cabinets": invalid}
            ).status_code
            == 422
        )
    approved = client.post(devices + "/pair", headers=headers, json=body)
    assert approved.status_code == 200, approved.text
    assert client.post(devices + "/pair", headers=headers, json=body).status_code == 409
    cookies = dict(client.cookies)
    client.cookies.clear()
    assert client.post(pair + "/poll").status_code == 410
    client.cookies.update(cookies)
    result = client.post(pair + "/poll")
    assert result.json() == {"status": "connected", "board_name": board["name"]}
    assert "HttpOnly" in result.headers["set-cookie"]
    token = client.post(
        "/api/v1/display/devices/token", json={"board_name": board["name"]}
    )
    assert token.status_code == 200
    client.cookies.update(cookies)
    assert client.post(pair + "/poll").status_code == 410
    rows = client.get(devices, headers=headers).json()
    tv = next(row for row in rows if row["device_name"] == body["device_name"])
    assert tv["cabinets"] == ["207"]
    assert "secret" not in tv
    edit = devices + f"/{tv['id']}/cabinets"
    assert client.put(edit, headers=headers, json={"cabinets": None}).status_code == 200
    assert (
        next(
            row
            for row in client.get(devices, headers=headers).json()
            if row["id"] == tv["id"]
        )["cabinets"]
        is None
    )


@pytest.mark.redis
def test_redis_pairing_single_use_across_workers(monkeypatch):
    import os
    from concurrent.futures import ThreadPoolExecutor

    from fastapi import HTTPException
    from redis import Redis

    url = os.getenv("TEST_DISPLAY_REDIS_URL")
    if (
        not url
        and os.getenv("GITHUB_ACTIONS") == "true"
        and os.getenv("GITHUB_JOB") == "backend-tests"
        and os.getenv("ARQ_REDIS_URL") == "redis://localhost:6379/0"
    ):
        # Disposable Redis service in ci-cd-unified. Keep the application
        # queue (0) and reminder tests (15) separate. Never flush the DB.
        url = "redis://localhost:6379/14"
    if not url:
        pytest.skip("Requires isolated TEST_DISPLAY_REDIS_URL")
    cache = Redis.from_url(url, decode_responses=True)
    monkeypatch.setattr(display_pairing, "store", lambda: cache)
    code, nonce = display_pairing.begin()

    def approve(index):
        try:
            display_pairing.approve(
                code, admin_id=index, board_id=1, name="SYNTHETIC-TV", cabinets=["207"]
            )
            return True
        except HTTPException as error:
            assert error.status_code == 409
            return False

    def poll(_):
        try:
            assert display_pairing.redeem(nonce)["cabinets"] == ["207"]
            return True
        except HTTPException as error:
            assert error.status_code == 410
            return False

    with ThreadPoolExecutor(max_workers=4) as workers:
        assert sum(workers.map(approve, range(4))) == 1
        assert sum(workers.map(poll, range(4))) == 1
    code, nonce = display_pairing.begin()
    cache.delete(display_pairing._key("browser", nonce))
    assert not approve(1)
    assert not poll(1)
    cache.close()
