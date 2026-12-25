"""Single-process Uvicorn entry point for the Windows clinic host."""

from __future__ import annotations

import asyncio
import logging
import socket
import sys

import psutil
import uvicorn

_ACCEPT_ATTEMPTS = 5
_LOG = logging.getLogger("uvicorn.error")


def _normalize_boot_priority() -> None:
    # Task Scheduler can pass BelowNormal down through PowerShell and cmd.
    # Only the serving process needs normal priority for interactive requests.
    try:
        process = psutil.Process()
        if process.nice() == psutil.BELOW_NORMAL_PRIORITY_CLASS:
            process.nice(psutil.NORMAL_PRIORITY_CLASS)
    except (psutil.Error, OSError):
        _LOG.warning("Could not normalize Windows API priority. Continuing startup.")


def create_loop() -> asyncio.AbstractEventLoop:
    from asyncio.windows_events import IocpProactor, ProactorEventLoop

    class ClinicProactor(IocpProactor):
        # The proactor loop expects a cancellable future from accept(). If it
        # sees an OSError it closes the listening socket, even for a peer that
        # disconnected during AcceptEx (ERROR_NETNAME_DELETED).
        def accept(self, listener: socket.socket) -> asyncio.Task:
            return asyncio.get_running_loop().create_task(self._accept_peer(listener))

        async def _accept_peer(self, listener: socket.socket):
            for attempt in range(1, _ACCEPT_ATTEMPTS + 1):
                try:
                    return await super().accept(listener)
                except OSError as exc:
                    if (
                        getattr(exc, "winerror", None) != 64
                        or listener.fileno() == -1
                        or attempt == _ACCEPT_ATTEMPTS
                    ):
                        raise
                    await asyncio.sleep(0.05)

    return ProactorEventLoop(ClinicProactor())


class WindowsServer(uvicorn.Server):
    listener_lost = False

    async def on_tick(self, counter: int) -> bool:
        if await super().on_tick(counter):
            return True
        if self.started and not any(
            sock.fileno() >= 0 for server in self.servers for sock in server.sockets
        ):
            self.listener_lost = True
            _LOG.error(
                "API listener closed unexpectedly. Shutting down for watchdog recovery."
            )
            return True
        return False


def main() -> int:
    if sys.platform == "win32":
        from app.windows_native import configure

        configure()
        _normalize_boot_priority()

    config = uvicorn.Config(
        "app.main:app",
        host="127.0.0.1",
        port=18000,
        log_level="warning",
        timeout_graceful_shutdown=30,
    )
    server = WindowsServer(config)
    with asyncio.Runner(loop_factory=create_loop) as runner:
        runner.run(server.serve())
    return 0 if server.started and not server.listener_lost else 1


if __name__ == "__main__":
    raise SystemExit(main())
