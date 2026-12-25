"""Exercise the real Windows IOCP loop without importing the clinic application."""

from __future__ import annotations

import asyncio
import ctypes
import importlib.util
import subprocess
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows IOCP only")


@pytest.fixture
def runtime(monkeypatch):
    path = Path(__file__).resolve().parents[2] / "backend/app/windows_server.py"
    monkeypatch.syspath_prepend(str(path.parents[1]))
    spec = importlib.util.spec_from_file_location("clinic_windows_server", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


async def synthetic_app(scope, receive, send):
    await send({"type": "http.response.start", "status": 200, "headers": []})
    await send({"type": "http.response.body", "body": b"synthetic-ok"})


@pytest.mark.parametrize(
    "error,failures,expected",
    [(64, 2, 0), (64, 99, 5), (10022, 1, 1)],
)
def test_accept_recovery(runtime, monkeypatch, error, failures, expected):
    from asyncio.windows_events import IocpProactor

    original = IocpProactor.accept
    injected = []

    def accept(self, listener):
        if len(injected) >= failures:
            return original(self, listener)
        injected.append(error)
        future = asyncio.get_running_loop().create_future()
        future.set_exception(ctypes.WinError(error))
        return future

    monkeypatch.setattr(IocpProactor, "accept", accept)

    async def exercise():
        loop = asyncio.get_running_loop()
        errors = []
        loop.set_exception_handler(lambda _, ctx: errors.append(ctx.get("exception")))
        config = runtime.uvicorn.Config(
            synthetic_app, host="127.0.0.1", port=0, lifespan="off", log_level="warning"
        )
        server = runtime.WindowsServer(config)
        task = asyncio.create_task(server.serve())
        try:
            while not server.started and not task.done():
                await asyncio.sleep(0.01)
            assert server.started
            if expected:
                await task
                assert server.listener_lost
                assert len(injected) == expected
                assert any(getattr(exc, "winerror", None) == error for exc in errors)
            else:
                address = server.servers[0].sockets[0].getsockname()
                for _ in range(12):
                    reader, writer = await asyncio.open_connection(*address)
                    try:
                        writer.write(
                            b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
                        )
                        await writer.drain()
                        data = await reader.read()
                        assert (
                            data.startswith(b"HTTP/1.1 200") and b"synthetic-ok" in data
                        )
                    finally:
                        writer.close()
                        await writer.wait_closed()
                assert len(injected) == failures
                assert not errors and not task.done() and not server.listener_lost
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, timeout=3)
        assert not server.servers[0].sockets

    with asyncio.Runner(loop_factory=runtime.create_loop) as runner:
        runner.run(asyncio.wait_for(exercise(), timeout=8))


def test_pending_accept_cancels(runtime):
    import socket

    async def exercise():
        loop = asyncio.get_running_loop()
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.setblocking(False)
            listener.listen()
            task = asyncio.create_task(loop.sock_accept(listener))
            await asyncio.sleep(0.01)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    with asyncio.Runner(loop_factory=runtime.create_loop) as runner:
        runner.run(asyncio.wait_for(exercise(), timeout=3))


@pytest.mark.parametrize(
    "started,lost,code", [(False, False, 1), (True, True, 1), (True, False, 0)]
)
def test_launcher_config_and_exit_status(runtime, monkeypatch, started, lost, code):
    from app import windows_native

    configured = []
    monkeypatch.setattr(windows_native, "configure", lambda: configured.append(True))
    process = Mock()
    process.nice.return_value = runtime.psutil.NORMAL_PRIORITY_CLASS
    monkeypatch.setattr(runtime.psutil, "Process", lambda: process)

    async def serve(self):
        assert configured == [True]
        assert self.config.app == "app.main:app"
        assert self.config.host == "127.0.0.1" and self.config.port == 18000
        assert self.config.log_level == "warning"
        assert self.config.timeout_graceful_shutdown == 30
        self.started = started
        self.listener_lost = lost

    monkeypatch.setattr(runtime.WindowsServer, "serve", serve)
    assert runtime.main() == code
    process.nice.assert_called_once_with()


def test_invalid_native_profile_stops_before_uvicorn(runtime, monkeypatch):
    from app import windows_native

    def fail():
        raise RuntimeError("Invalid native profile")

    process = Mock()
    monkeypatch.setattr(runtime.psutil, "Process", process)
    monkeypatch.setattr(windows_native, "configure", fail)
    monkeypatch.setattr(runtime.uvicorn, "Config", lambda *a, **kw: pytest.fail("started"))
    with pytest.raises(RuntimeError, match="Invalid native profile"):
        runtime.main()
    process.assert_not_called()


def test_boot_priority_in_disposable_process(runtime):
    # Exercise the Windows priority API without changing pytest or serving on 18000.
    probe = """
import runpy
import sys
from pathlib import Path
import psutil

# -I omits the repository path. Use the exact test checkout and stub the
# native profile loader, not the real Windows process priority API.
sys.path.insert(0, str(Path(sys.argv[1]).parents[1]))
from app import windows_native

configured = []
windows_native.configure = lambda: configured.append(True)
server = runpy.run_path(sys.argv[1])
assert psutil.Process().nice() == psutil.BELOW_NORMAL_PRIORITY_CLASS

async def serve(self):
    assert configured == [True]
    assert psutil.Process().nice() == psutil.NORMAL_PRIORITY_CLASS
    self.started = True

server["WindowsServer"].serve = serve
assert server["main"]() == 0
"""
    result = subprocess.run(
        [sys.executable, "-I", "-c", probe, runtime.__file__],
        creationflags=subprocess.BELOW_NORMAL_PRIORITY_CLASS
        | subprocess.CREATE_NO_WINDOW,
        check=False,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "priority", ["IDLE_PRIORITY_CLASS", "ABOVE_NORMAL_PRIORITY_CLASS"]
)
def test_preserves_other_priority_classes(runtime, monkeypatch, priority):
    process = Mock()
    process.nice.return_value = getattr(runtime.psutil, priority)
    monkeypatch.setattr(runtime.psutil, "Process", lambda: process)
    runtime._normalize_boot_priority()
    process.nice.assert_called_once_with()


def test_priority_denied_does_not_prevent_startup(runtime, monkeypatch):
    from app import windows_native

    monkeypatch.setattr(windows_native, "configure", lambda: None)
    process = Mock()
    process.nice.side_effect = [
        runtime.psutil.BELOW_NORMAL_PRIORITY_CLASS,
        runtime.psutil.AccessDenied(),
    ]
    monkeypatch.setattr(runtime.psutil, "Process", lambda: process)

    async def serve(self):
        self.started = True

    monkeypatch.setattr(runtime.WindowsServer, "serve", serve)
    assert runtime.main() == 0
    process.nice.assert_called_with(runtime.psutil.NORMAL_PRIORITY_CLASS)
