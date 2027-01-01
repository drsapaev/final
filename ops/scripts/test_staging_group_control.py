"""Offline controller and public gateway tests. Never use actual credentials."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import staging_group_control as ctl
import staging_group_ingress as gateway
from starlette.testclient import TestClient


class StagingTests(unittest.TestCase):
    def setUp(self):
        env = {
            "ENV": "staging",
            "GROUP_ROUTE": "a" * 32,
            "GROUP_PROOF": "b" * 32,
            "GROUP_FORUM_ID": "-990001",
            "GROUP_TOPIC_ID": "11",
            "GROUP_ACTOR_ID": "990002",
            "GROUP_WEBHOOK_SECRET": "c" * 64,
        }
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.window = (
            Path(self.enterContext(tempfile.TemporaryDirectory())) / "ready.json"
        )
        for module in (ctl, gateway):
            self.enterContext(patch.object(module, "WINDOW_FILE", self.window))
        self.enterContext(
            patch.object(gateway, "monotonic", side_effect=lambda: self.now)
        )
        self.endpoint = ctl.PATH + env["GROUP_ROUTE"]
        self.url = "https://" + ctl.HOST + self.endpoint
        self.info = {"url": "", "pending_update_count": 0}
        self.now = 0.0
        self.operations = []
        self.username = "kosmed_staging_bot"
        self.enterContext(patch.object(ctl.signal, "signal"))
        self.enterContext(patch.object(ctl, "configure"))
        self.enterContext(patch.object(ctl, "api", side_effect=self.api))
        self.enterContext(
            patch.object(ctl.time, "monotonic", side_effect=lambda: self.now)
        )
        self.enterContext(patch.object(ctl.time, "sleep", side_effect=self.tick))
        self.read = self.enterContext(
            patch.object(ctl, "read", return_value=b"b" * 32 + b":waiting")
        )

    def tick(self, n):
        self.now += n

    def api(self, method, **params):
        if method == "getMe":
            return {"username": self.username, "id": 1, "is_bot": True}
        if method == "getChat":
            return {"type": "supergroup", "id": -990001, "is_forum": True}
        if method == "getWebhookInfo":
            return self.info.copy()
        self.operations.append(method)
        self.assertIs(params["drop_pending_updates"], False)
        self.assertNotIn("allowed_updates", params)
        if method == "setWebhook":
            self.assertEqual(params["url"], self.url)
            self.assertEqual(params["max_connections"], 1)
            self.info["url"] = self.url
        elif method == "deleteWebhook":
            self.assertEqual(self.info["url"], self.url)
            self.info["url"] = ""
        else:
            self.fail("unexpected transport method")
        return True

    def run_mode(self, mode="accept"):
        with patch.dict(os.environ, {"TELEGRAM_BOT_TOKEN": "1:SYNTHETIC"}):
            ctl.main(mode)

    def test_deadline(self):
        with self.assertRaises(TimeoutError):
            self.run_mode()
        self.assertEqual(self.now, 1500)
        self.assertFalse(self.window.exists())
        self.assertEqual(self.operations, ["setWebhook", "deleteWebhook"])
        self.run_mode("cleanup")
        self.assertEqual(len(self.operations), 2)

    def test_success_closes_early(self):
        self.read.side_effect = [b"b" * 32 + b":waiting", b"b" * 32 + b":accepted"]
        self.run_mode()
        self.assertEqual(self.operations, ["setWebhook", "deleteWebhook"])
        self.assertEqual(self.now, 0)

    def test_interruption(self):
        self.read.side_effect = [b"b" * 32 + b":waiting", InterruptedError]
        with self.assertRaises(InterruptedError):
            self.run_mode()
        self.assertEqual(self.info["url"], "")
        self.assertFalse(self.window.exists())
        self.assertEqual(len(self.operations), 2)

    def test_lost_install_response(self):
        def lost(method, **payload):
            result = self.api(method, **payload)
            if method == "setWebhook":
                raise TimeoutError
            return result

        ctl.api.side_effect = lost
        with self.assertRaises(TimeoutError):
            self.run_mode()
        self.assertEqual(self.operations, ["setWebhook", "deleteWebhook"])

    def test_foreign_route(self):
        self.info["url"] = self.url + "other"
        for mode in ("accept", "cleanup"):
            with self.assertRaises(RuntimeError):
                self.run_mode(mode)
        self.assertFalse(self.operations)

    def test_wrong_identity(self):
        self.username = "another_test_bot"
        for mode in ("accept", "cleanup"):
            with self.assertRaises(RuntimeError):
                self.run_mode(mode)
        self.assertFalse(self.operations)

    def test_pending_preserved(self):
        self.info["pending_update_count"] = 1
        with self.assertRaises(RuntimeError):
            self.run_mode()
        self.assertFalse(self.operations)
        self.info["url"] = self.url
        with self.assertRaises(RuntimeError):
            self.run_mode("cleanup")
        self.assertEqual(self.operations, ["deleteWebhook"])
        self.assertEqual(self.info["pending_update_count"], 1)

    def test_bad_proof(self):
        self.read.return_value = b"other:waiting"
        with self.assertRaises(RuntimeError):
            self.run_mode()
        self.assertFalse(self.operations)

    def test_external_replacement_during_window(self):
        def replace(_):
            self.info["url"] = self.url + "-other"
            raise InterruptedError

        ctl.time.sleep.side_effect = replace
        with self.assertRaises(RuntimeError):
            self.run_mode()
        self.assertEqual(self.operations, ["setWebhook"])
        self.assertEqual(self.info["url"], self.url + "-other")

    def test_unsupported_message_subscription(self):
        self.info["allowed_updates"] = ["callback_query"]
        with self.assertRaises(RuntimeError):
            self.run_mode()
        self.assertFalse(self.operations)

    def test_blocked_stops_window(self):
        self.read.side_effect = [b"b" * 32 + b":waiting", b"b" * 32 + b":blocked"]
        with self.assertRaises(RuntimeError):
            self.run_mode()
        self.assertEqual(self.operations, ["setWebhook", "deleteWebhook"])

    def test_route_delivery(self):
        from time import time

        import httpx

        sent = []

        async def capture(_, request):
            sent.append(request)
            return httpx.Response(
                200, json={"status": "ok", "handled": "clinic_bot_update"}
            )

        message = {
            "message_id": 77,
            "date": int(time()),
            "text": gateway.COMMAND,
            "from": {"id": 990002, "is_bot": False, "first_name": "SYNTHETIC"},
            "chat": {"id": -990001, "type": "supergroup", "is_forum": True},
            "is_topic_message": True,
            "message_thread_id": 11,
        }
        with (
            patch.object(httpx.AsyncHTTPTransport, "handle_async_request", capture),
            TestClient(gateway.create_app()) as client,
        ):

            def deliver():
                return client.post(
                    self.endpoint,
                    json={"update_id": 123, "message": message},
                    headers={gateway.HEADER: os.environ["GROUP_WEBHOOK_SECRET"]},
                ).status_code

            self.assertEqual(deliver(), 503)
            self.tick(180)  # delayed HTTPS preflight

            def install(method, **params):
                if method == "setWebhook":
                    self.tick(5)
                    self.assertFalse(self.window.exists())
                return self.api(method, **params)

            def observe(_):
                if not self.window.exists():
                    return b"b" * 32 + b":waiting"
                self.assertEqual(json.loads(self.window.read_text())[2], 1685)
                self.tick(1499)
                message["date"] = int(time())
                self.assertEqual(deliver(), 200)
                self.assertEqual(deliver(), 200)
                self.tick(1)
                self.assertEqual(deliver(), 503)
                return client.get(self.endpoint).content

            ctl.api.side_effect = install
            self.read.side_effect = observe
            self.run_mode()
            self.assertFalse(self.window.exists())
            self.assertEqual(deliver(), 503)
            self.assertEqual(
                client.get(self.endpoint).content, b"b" * 32 + b":accepted"
            )
        self.assertEqual(len(sent), 1)
        self.assertEqual(
            str(sent[0].url), "http://backend:18000/api/v1/telegram/webhook"
        )
        self.assertNotIn("first_name", json.loads(sent[0].content)["message"]["from"])

    def test_uncertain_backend_result_blocks_repeat(self):
        from time import time

        import httpx

        for failure in ("timeout", "503", "invalid-json", "unexpected", "duplicate"):
            with self.subTest(failure=failure):
                self.window.write_text(json.dumps(["a" * 32, int(time()), 1500.0]))
                message = {
                    "message_id": 77,
                    "date": int(time()),
                    "text": gateway.COMMAND,
                    "from": {"id": 990002, "is_bot": False},
                    "chat": {"id": -990001, "type": "supergroup", "is_forum": True},
                    "is_topic_message": True,
                    "message_thread_id": 11,
                }
                sent = []

                async def capture(_, request):
                    sent.append(request)
                    if len(sent) > 1:
                        return httpx.Response(
                            200, json={"status": "ok", "handled": "clinic_bot_update"}
                        )
                    if failure == "timeout":
                        raise httpx.ReadTimeout("synthetic timeout")
                    if failure == "503":
                        return httpx.Response(503)
                    if failure == "invalid-json":
                        return httpx.Response(200, content=b"not json")
                    handled = (
                        "duplicate_update" if failure == "duplicate" else "unexpected"
                    )
                    return httpx.Response(
                        200, json={"status": "ok", "handled": handled}
                    )

                with (
                    patch.object(
                        httpx.AsyncHTTPTransport, "handle_async_request", capture
                    ),
                    TestClient(gateway.create_app()) as client,
                ):

                    def deliver():
                        return client.post(
                            self.endpoint,
                            json={"update_id": 123, "message": message},
                            headers={
                                gateway.HEADER: os.environ["GROUP_WEBHOOK_SECRET"]
                            },
                        ).status_code

                    self.assertEqual(deliver(), 503)
                    self.assertEqual(
                        client.get(self.endpoint).content, b"b" * 32 + b":blocked"
                    )
                    self.assertEqual(deliver(), 503)
                    self.assertEqual(len(sent), 1)

    def test_public_endpoint(self):
        with TestClient(gateway.create_app()) as client:
            self.assertEqual(client.get(self.endpoint).content, b"b" * 32 + b":waiting")
            self.assertEqual(client.get(gateway.PATH).status_code, 404)
            self.assertEqual(client.post(self.endpoint, json={}).status_code, 403)
            self.assertEqual(
                client.post(
                    self.endpoint,
                    json={},
                    headers={gateway.HEADER: os.environ["GROUP_WEBHOOK_SECRET"]},
                ).status_code,
                503,
            )


if __name__ == "__main__":
    unittest.main()
