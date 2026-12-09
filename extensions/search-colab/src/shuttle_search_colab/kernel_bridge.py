"""A held kernel connection for the managed Colab session.

``colab exec`` costs about 1.5 s per query on an idle hub and several seconds
on a loaded one: it starts the colab CLI (a second Python process importing
typer, rich and google-auth), opens a fresh websocket to the kernel, and runs a
``chdir`` before the code. The query itself takes a fraction of that.

The keeper process (the idle reaper spawned for each session) holds one kernel
connection and serves executions over a unix socket in the plugin's cache
directory, so a warm query is one round trip on an open websocket. The
connection lives on this host; nothing runs in the Colab runtime but its own
kernel. Whenever the bridge is absent or fails, the caller runs ``colab exec``,
which also owns lost-session recovery.
"""

from __future__ import annotations

import json
import os
import socket
import socketserver
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from .config import PluginConfig


@dataclass
class ExecResult:
    stdout: str
    stderr: str
    returncode: int


class Kernel(Protocol):
    def execute(self, code: str, timeout: float) -> ExecResult: ...


def result_from_outputs(outputs: list[dict[str, Any]]) -> ExecResult:
    """Fold Jupyter output messages into what ``colab exec`` would print."""
    stdout: list[str] = []
    stderr: list[str] = []
    failed = False
    for out in outputs:
        kind = out.get("output_type")
        if kind == "stream":
            (stdout if out.get("name") == "stdout" else stderr).append(out.get("text", ""))
        elif kind == "error":
            failed = True
            stderr.append(f"{out.get('ename', 'Error')}: {out.get('evalue', '')}\n")
            stderr.extend(f"{line}\n" for line in out.get("traceback") or [])
    return ExecResult(stdout="".join(stdout), stderr="".join(stderr), returncode=1 if failed else 0)


class HeldKernel:
    """One open connection to the managed session's kernel, rebuilt when the session moves."""

    def __init__(self, cfg: PluginConfig):
        from colab_cli.auth import AuthProvider
        from colab_cli.common import state

        state.config_path = str(cfg.colab_config_path)
        state.auth_provider = AuthProvider(cfg.auth_provider)
        self._state = state
        self._session_name = cfg.session_name
        self._runtime = None
        self._key: tuple[str, str, str | None] | None = None

    def _connect(self):
        from colab_cli.runtime import ColabRuntime

        state = self._state
        # Refreshes the runtime proxy token when it is near expiry.
        s = state.get_session(self._session_name, ignore_missing_session=True)
        if s is None:
            raise RuntimeError(f"session {self._session_name!r} not found")
        key = (s.url, s.token, s.kernel_id)
        if self._runtime is not None and key == self._key:
            return self._runtime
        self.close()

        def on_kernel_started(kid: str) -> None:
            s.kernel_id = kid
            state.store.add(s)

        # A session id of its own: the Jupyter server closes an older websocket
        # when another opens with the same id, so sharing `colab exec`'s would
        # make every fallback drop this connection.
        self._runtime = ColabRuntime(
            s.url,
            s.token,
            kernel_id=s.kernel_id,
            on_kernel_started=on_kernel_started,
        )
        self._key = key
        return self._runtime

    def execute(self, code: str, timeout: float) -> ExecResult:
        try:
            return result_from_outputs(self._connect().execute_code(code, timeout=timeout))
        except Exception:
            self.close()
            raise

    def close(self) -> None:
        runtime, self._runtime, self._key = self._runtime, None, None
        client = getattr(runtime, "_kernel_client", None)
        if client is not None:
            try:
                client.stop()
            except Exception:
                pass


def serve(socket_path: Path, kernel: Kernel) -> socketserver.UnixStreamServer:
    """Serve ``kernel`` on ``socket_path`` from a daemon thread, one execution at a time."""
    lock = threading.Lock()

    class Handler(socketserver.StreamRequestHandler):
        def handle(self) -> None:
            try:
                req = json.loads(self.rfile.readline())
                with lock:
                    res = kernel.execute(req["code"], float(req["timeout"]))
                reply: dict[str, Any] = {
                    "stdout": res.stdout,
                    "stderr": res.stderr,
                    "returncode": res.returncode,
                }
            except TimeoutError as exc:
                # The code may still be running on the kernel; rerunning it
                # through `colab exec` would only queue behind it.
                reply = {"stdout": "", "stderr": f"TimeoutError: {exc}\n", "returncode": 124}
            except Exception as exc:
                reply = {"error": f"{type(exc).__name__}: {exc}"}
            self.wfile.write(json.dumps(reply).encode("utf-8") + b"\n")

    try:
        socket_path.unlink()
    except FileNotFoundError:
        pass
    old_umask = os.umask(0o077)
    try:
        server = socketserver.UnixStreamServer(str(socket_path), Handler)
    finally:
        os.umask(old_umask)
    server.socket_ino = os.stat(socket_path).st_ino
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def unlink_own(socket_path: Path, server: socketserver.UnixStreamServer) -> None:
    """Remove the socket only if it is still the one ``server`` bound, not a newer keeper's."""
    try:
        if os.stat(socket_path).st_ino == server.socket_ino:
            socket_path.unlink()
    except FileNotFoundError:
        pass


def call(socket_path: Path, code: str, timeout: float) -> ExecResult | None:
    """Run ``code`` through the keeper's held kernel, or None when the bridge cannot answer."""
    if not socket_path.exists():
        return None
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        try:
            sock.connect(str(socket_path))
        except OSError:
            return None
        sock.settimeout(timeout + 30.0)
        try:
            sock.sendall(json.dumps({"code": code, "timeout": timeout}).encode("utf-8") + b"\n")
            with sock.makefile("rb") as f:
                reply = json.loads(f.readline())
        except TimeoutError:
            # The keeper took the code; a fallback would queue behind it.
            return ExecResult(stdout="", stderr="TimeoutError: held kernel did not answer\n", returncode=124)
        except (OSError, ValueError):
            return None
    if "error" in reply:
        return None
    return ExecResult(
        stdout=reply.get("stdout", ""),
        stderr=reply.get("stderr", ""),
        returncode=int(reply.get("returncode", 1)),
    )
