"""Warm Colab runtime manager via google-colab-cli (`colab`).

Owns one named Colab runtime on this host, serialized across concurrent local
and HTTP-forwarded queries by a file lock. Keeps the runtime warm across calls,
runs queries through the kernel connection its keeper holds
(``kernel_bridge``), falling back to ``colab exec`` (no server or tunnel inside
Colab), automatically recovers from Colab-pruned runtimes, and spawns a
detached keeper per session that holds that connection and shuts the runtime
down via ``colab stop`` once idle.
"""

from __future__ import annotations

import base64
import contextlib
import dataclasses
import fcntl
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Iterator

from .config import PluginConfig
from . import kernel_bridge
from .drive_client import DriveClientProtocol
from .kernel_bridge import ExecResult
from .kernel_worker import (
    KERNEL_WORKER_SOURCE,
    RESULT_BEGIN_PREFIX,
    RESULT_END_PREFIX,
    WORKER_VERSION,
)


class ColabRuntimeError(RuntimeError):
    """Raised when a Colab CLI lifecycle or execution step fails."""


class ColabCLIRunner:
    """Thin subprocess wrapper around the ``colab`` CLI (injectable for tests)."""

    def run(
        self,
        cmd: list[str],
        *,
        stdin_text: str | None = None,
        timeout: float = 120.0,
        interactive: bool = False,
    ) -> ExecResult:
        env = dict(os.environ)
        env.pop("PYTHONPATH", None)
        if interactive:
            proc = subprocess.run(cmd, timeout=timeout, env=env)
            return ExecResult(stdout="", stderr="", returncode=proc.returncode)
        proc = subprocess.run(
            cmd,
            input=stdin_text,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
        return ExecResult(stdout=proc.stdout, stderr=proc.stderr, returncode=proc.returncode)


def _pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _extract_framed_json(output: str, begin_marker: str, end_marker: str) -> dict[str, Any] | None:
    start = output.find(begin_marker)
    if start < 0:
        return None
    body_start = start + len(begin_marker)
    end = output.rfind(end_marker, body_start)
    if end < 0:
        return None
    raw = output[body_start:end].strip()
    if not raw:
        return None
    return json.loads(raw)


_SESSION_NOT_FOUND_RE = re.compile(r"session\s+['\"]?[^'\"\s]+['\"]?\s+not found", re.IGNORECASE)


def _is_lost_session_error(text: str) -> bool:
    """Match only colab-cli's own session-lost/pruned diagnostics (not Drive/user errors)."""
    lower = text.lower()
    if "appears to be lost" in lower or "no active session" in lower:
        return True
    return bool(_SESSION_NOT_FOUND_RE.search(text))


def _redact_secrets(text: str, *secrets_to_mask: str) -> str:
    out = text
    for s in secrets_to_mask:
        if s:
            out = out.replace(s, "[REDACTED]")
    return out


class ColabRuntimeManager:
    """Manages one warm Colab runtime and executes search/show queries on it."""

    def __init__(
        self,
        cfg: PluginConfig,
        runner: ColabCLIRunner | None = None,
        now_fn=time.time,
        spawn_reaper: bool = True,
    ):
        self.cfg = cfg
        self.runner = runner or ColabCLIRunner()
        self.now_fn = now_fn
        self.spawn_reaper = spawn_reaper

    def _base_cmd(self) -> list[str]:
        self.cfg.ensure_cache_dir()
        return [
            self.cfg.colab_bin,
            "--config",
            str(self.cfg.colab_config_path),
            "--auth",
            self.cfg.auth_provider,
        ]

    @contextlib.contextmanager
    def lock(self) -> Iterator[None]:
        self.cfg.ensure_cache_dir()
        lock_path = self.cfg.runtime_lock_path
        fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    def load_state(self) -> dict[str, Any]:
        p = self.cfg.runtime_state_path
        if not p.exists():
            return {}
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def save_state(self, state: dict[str, Any]) -> None:
        self.cfg.ensure_cache_dir()
        p = self.cfg.runtime_state_path
        data = json.dumps(state, indent=2) + "\n"
        fd, tmp_name = tempfile.mkstemp(prefix=".runtime-state-", suffix=".json.tmp", dir=str(p.parent))
        try:
            os.chmod(tmp_name, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(data)
            os.replace(tmp_name, p)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    def _scrub_colab_history(self, session_name: str | None = None) -> None:
        """Remove colab-cli execution history for our managed session only.

        ``google-colab-cli`` writes executed code strings to
        ``~/.config/colab-cli/history/<session>.jsonl`` regardless of ``--config``.
        Scrubbing only our own managed session file prevents short-lived Drive
        access tokens or query outputs from lingering on disk while leaving the
        user's other interactive Colab session histories untouched.
        """
        sname = session_name or self.cfg.session_name
        candidates = [
            self.cfg.cache_path / "history" / f"{sname}.jsonl",
            Path.home() / ".config" / "colab-cli" / "history" / f"{sname}.jsonl",
        ]
        for path in candidates:
            try:
                path.unlink()
            except OSError:
                pass

    def _create_session_locked(self) -> dict[str, Any]:
        if self.cfg.drive_mode == "mount" and not sys.stdin.isatty():
            raise ColabRuntimeError(
                "drive_mode='mount' requires an interactive TTY for `colab drivemount` "
                "(Google Colab requires browser consent per fresh VM). "
                "Use drive_mode='api' (the default) for unattended cold starts, "
                "or run `colab --config "
                f"{self.cfg.colab_config_path} drivemount -s {self.cfg.session_name}` interactively."
            )

        cmd = self._base_cmd() + ["new", "-s", self.cfg.session_name]
        if self.cfg.high_mem:
            cmd.append("--high-mem")
        res = self.runner.run(cmd, timeout=max(60.0, float(self.cfg.exec_timeout_seconds)))
        if res.returncode != 0:
            raise ColabRuntimeError(
                f"colab new failed (exit {res.returncode}): {(res.stderr or res.stdout).strip()}"
            )

        now = self.now_fn()
        state: dict[str, Any] = {
            "session_name": self.cfg.session_name,
            "active": True,
            "high_mem": self.cfg.high_mem,
            "drive_mode": self.cfg.drive_mode,
            "booted_at": now,
            "last_used_at": now,
            "worker_bootstrapped": False,
            "drive_mounted": False,
            "cached_shards": {},
        }
        self.save_state(state)
        self._ensure_reaper_locked(state)

        if self.cfg.drive_mode == "mount":
            try:
                self._mount_drive_locked(state)
                self.save_state(state)
            except Exception:
                self._stop_session_locked(state)
                raise

        return state

    def _mount_drive_locked(self, state: dict[str, Any]) -> None:
        cmd = self._base_cmd() + [
            "drivemount",
            "-s",
            self.cfg.session_name,
            self.cfg.drive_mount_path,
        ]
        res = self.runner.run(cmd, timeout=600.0, interactive=True)
        if res.returncode != 0:
            raise ColabRuntimeError(
                f"colab drivemount failed (exit {res.returncode}): {(res.stderr or res.stdout).strip()}"
            )
        state["drive_mounted"] = True

    def _stop_session_locked(self, state: dict[str, Any]) -> None:
        sname = state.get("session_name") or self.cfg.session_name
        if state.get("active") or self.cfg.colab_config_path.exists():
            cmd = self._base_cmd() + ["stop", "-s", sname]
            self.runner.run(cmd, timeout=60.0)
        self._scrub_colab_history(sname)
        self._stop_keeper(state)
        state["active"] = False
        state["worker_bootstrapped"] = False
        state["drive_mounted"] = False
        state["cached_shards"] = {}
        state["stopped_at"] = self.now_fn()
        state["reaper_pid"] = None
        self.save_state(state)

    def spawn_prefetch(self) -> None:
        """Run the ``prefetch`` verb over the whole manifest in a detached process.

        A query returns without waiting for it; the next one finds the shards
        already on the runtime's disk.
        """
        if not self.spawn_reaper or not self.load_state().get("active"):
            return
        proc = subprocess.Popen(
            [sys.executable, "-m", "shuttle_search_colab.cli", "prefetch"],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
            env=self._child_env(),
        )
        with proc.stdin:
            proc.stdin.write(json.dumps({"config": dataclasses.asdict(self.cfg)}).encode("utf-8"))

    def _child_env(self) -> dict[str, str]:
        # A child imports this package (the keeper also colab_cli) into this
        # interpreter, so a login shell's PYTHONPATH (another Python's
        # site-packages) must not reach it.
        env = dict(os.environ)
        env["PYTHONPATH"] = str(Path(__file__).resolve().parent.parent)
        return env

    def _stop_keeper(self, state: dict[str, Any]) -> None:
        reaper_pid = state.get("reaper_pid")
        if reaper_pid and reaper_pid != os.getpid() and _pid_alive(reaper_pid):
            try:
                os.kill(reaper_pid, signal.SIGTERM)
            except OSError:
                pass

    def _ensure_reaper_locked(self, state: dict[str, Any]) -> None:
        if not self.spawn_reaper or self.cfg.idle_timeout_seconds <= 0:
            return
        if _pid_alive(state.get("reaper_pid")):
            return
        cmd = [
            sys.executable,
            "-m",
            "shuttle_search_colab.cli",
            "_reaper",
            "--cache-dir",
            str(self.cfg.cache_path),
            "--session",
            self.cfg.session_name,
            "--colab-bin",
            self.cfg.colab_bin,
            "--auth",
            self.cfg.auth_provider,
            "--idle-timeout",
            str(self.cfg.idle_timeout_seconds),
            "--max-runtime",
            str(self.cfg.max_runtime_seconds),
        ]
        env = self._child_env()
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
            env=env,
        )
        state["reaper_pid"] = proc.pid
        self.save_state(state)

    def _needs_drive_token(self, shards: list[dict[str, Any]], cached_shards: dict[str, str]) -> bool:
        if self.cfg.drive_mode != "api":
            return False
        for s in shards:
            rel = s.get("file", "")
            ver = s.get("md5") or s.get("updated_at") or ""
            if not ver or cached_shards.get(rel) != ver:
                return True
        return False

    def _build_exec_code(self, payload: dict[str, Any], include_worker: bool) -> tuple[str, str]:
        encoded = base64.b64encode(
            json.dumps(payload, ensure_ascii=False).encode("utf-8")
        ).decode("ascii")
        parts: list[str] = []
        if include_worker:
            parts.append(KERNEL_WORKER_SOURCE)
        # Decode into a separate local before invoking _shuttle_handle so tracebacks
        # inside _shuttle_handle never echo the encoded payload line.
        parts.append(
            "import base64 as _b64, json as _json\n"
            f"if globals().get('_SHUTTLE_COLAB_WORKER_VERSION') != {WORKER_VERSION!r}:\n"
            "    raise NameError('shuttle_worker_not_loaded')\n"
            f"_shuttle_req = _json.loads(_b64.b64decode({encoded!r}).decode('utf-8'))\n"
            "try:\n"
            "    _shuttle_handle(_shuttle_req)\n"
            "finally:\n"
            "    _shuttle_req = None\n"
        )
        return "\n".join(parts), encoded

    def execute_op(
        self,
        op: str,
        request_dict: dict[str, Any],
        shards: list[dict[str, Any]],
        drive_client: DriveClientProtocol | None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Execute ``search`` or ``show`` on the warm Colab runtime.

        Returns ``(result_dict, runtime_meta)``.
        """
        return self._execute(op, request_dict, shards, drive_client, maintenance=False)

    def prefetch(
        self,
        shards: list[dict[str, Any]],
        drive_client: DriveClientProtocol | None,
    ) -> dict[str, Any]:
        """Bring the warm runtime's shard cache up to date with ``shards``.

        Maintenance, not use: it never boots or recovers a runtime and leaves
        the idle clock alone, so it cannot keep Colab running. Returns the
        kernel's timing, or why it did nothing.
        """
        result, meta = self._execute("prefetch", {}, shards, drive_client, maintenance=True)
        if "skipped" in meta:
            return {"skipped": meta["skipped"]}
        timing = dict(result.get("timing") or {})
        timing.pop("cached_shards", None)
        return timing

    def _execute(
        self,
        op: str,
        request_dict: dict[str, Any],
        shards: list[dict[str, Any]],
        drive_client: DriveClientProtocol | None,
        *,
        maintenance: bool,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        t_total0 = time.monotonic()
        with self.lock():
            state = self.load_state()
            now = self.now_fn()
            cold_start = False

            if maintenance:
                if not state.get("active"):
                    return {}, {"skipped": "runtime cold"}
                if not self._needs_drive_token(shards, dict(state.get("cached_shards") or {})):
                    return {}, {"skipped": "shards current"}

            # Rotate runtime if max age elapsed or shape/mode/session changed.
            if state.get("active") and not maintenance:
                booted = float(state.get("booted_at") or 0)
                if (
                    (now - booted) >= self.cfg.max_runtime_seconds
                    or bool(state.get("high_mem")) != self.cfg.high_mem
                    or state.get("drive_mode", self.cfg.drive_mode) != self.cfg.drive_mode
                    or state.get("session_name", self.cfg.session_name) != self.cfg.session_name
                ):
                    self._stop_session_locked(state)

            if not state.get("active"):
                t_new0 = time.monotonic()
                state = self._create_session_locked()
                cold_start = True
                boot_s = time.monotonic() - t_new0
            else:
                boot_s = 0.0

            cached_shards = dict(state.get("cached_shards") or {})
            include_worker = not bool(state.get("worker_bootstrapped"))

            for attempt in range(2):
                nonce = secrets.token_hex(8)
                begin_marker = f"{RESULT_BEGIN_PREFIX}{nonce}__"
                end_marker = f"{RESULT_END_PREFIX}{nonce}__"

                need_token = self._needs_drive_token(shards, cached_shards)
                access_token = (
                    drive_client.get_access_token()
                    if (need_token and drive_client is not None)
                    else ""
                )
                payload = {
                    "op": op,
                    "request": request_dict,
                    "shards": shards,
                    "drive_mode": self.cfg.drive_mode,
                    "access_token": access_token,
                    "quota_project": self.cfg.drive_quota_project if need_token else "",
                    "mount_root": os.path.join(self.cfg.drive_mount_path, "MyDrive", self.cfg.drive_folder),
                    "copy_from_mount": self.cfg.copy_from_mount,
                    "download_workers": self.cfg.download_workers,
                    "result_begin": begin_marker,
                    "result_end": end_marker,
                }
                code, encoded = self._build_exec_code(payload, include_worker=include_worker)
                cmd = self._base_cmd() + [
                    "exec",
                    "-s",
                    self.cfg.session_name,
                    "--timeout",
                    str(self.cfg.exec_timeout_seconds),
                ]
                t_exec0 = time.monotonic()
                res = kernel_bridge.call(
                    self.cfg.kernel_socket_path, code, float(self.cfg.exec_timeout_seconds)
                )
                via = "held kernel"
                if res is None:
                    via = "colab exec"
                    try:
                        res = self.runner.run(
                            cmd,
                            stdin_text=code,
                            timeout=float(self.cfg.exec_timeout_seconds) + 30.0,
                        )
                    finally:
                        self._scrub_colab_history(self.cfg.session_name)
                exec_s = time.monotonic() - t_exec0

                combined = _redact_secrets(
                    (res.stdout or "") + "\n" + (res.stderr or ""),
                    access_token,
                    encoded,
                )
                parsed = _extract_framed_json(res.stdout or "", begin_marker, end_marker)
                if res.returncode == 0 and parsed is not None:
                    state["active"] = True
                    state["worker_bootstrapped"] = True
                    if not maintenance:
                        state["last_used_at"] = self.now_fn()
                    timing = parsed.get("timing") or {}
                    if isinstance(timing.get("cached_shards"), dict):
                        state["cached_shards"] = timing["cached_shards"]
                    self.save_state(state)
                    self._ensure_reaper_locked(state)
                    meta = {
                        "cold_start": cold_start,
                        "boot_s": round(boot_s, 4),
                        "exec_s": round(exec_s, 4),
                        "exec_via": via,
                        "wall_s": round(time.monotonic() - t_total0, 4),
                        "session_name": self.cfg.session_name,
                        "high_mem": self.cfg.high_mem,
                    }
                    return parsed, meta

                # Retry once if the kernel restarted (NameError) or Colab pruned the VM.
                if attempt == 0:
                    if "shuttle_worker_not_loaded" in combined:
                        include_worker = True
                        cached_shards = {}
                        continue
                    if _is_lost_session_error(combined) and not maintenance:
                        t_new0 = time.monotonic()
                        self._stop_keeper(state)
                        state = self._create_session_locked()
                        cold_start = True
                        boot_s += time.monotonic() - t_new0
                        include_worker = True
                        cached_shards = {}
                        continue

                raise ColabRuntimeError(
                    f"colab exec failed (exit {res.returncode}): {combined.strip()[:1200]}"
                )

            raise ColabRuntimeError("colab exec exhausted retries")

    def stop(self) -> dict[str, Any]:
        with self.lock():
            state = self.load_state()
            was_active = bool(state.get("active"))
            self._stop_session_locked(state)
            return {
                "stopped": True,
                "was_active": was_active,
                "session_name": self.cfg.session_name,
            }

    def status(self) -> dict[str, Any]:
        state = self.load_state()
        now = self.now_fn()
        active = bool(state.get("active"))
        last_used = float(state.get("last_used_at") or 0)
        booted = float(state.get("booted_at") or 0)
        idle_s = max(0.0, now - last_used) if active and last_used else 0.0
        remaining_idle_s = (
            max(0.0, self.cfg.idle_timeout_seconds - idle_s)
            if active and self.cfg.idle_timeout_seconds > 0
            else 0.0
        )
        return {
            "session_name": self.cfg.session_name,
            "active": active,
            "high_mem": bool(state.get("high_mem", self.cfg.high_mem)),
            "drive_mode": self.cfg.drive_mode,
            "drive_folder": self.cfg.drive_folder,
            "idle_timeout_seconds": self.cfg.idle_timeout_seconds,
            "max_runtime_seconds": self.cfg.max_runtime_seconds,
            "age_seconds": round(max(0.0, now - booted), 1) if active and booted else 0.0,
            "idle_seconds": round(idle_s, 1),
            "remaining_idle_seconds": round(remaining_idle_s, 1),
            "reaper_alive": _pid_alive(state.get("reaper_pid")),
            "cached_shards": len(state.get("cached_shards") or {}),
        }

    def maybe_reap_once(self) -> bool:
        """Check idle/max-age timeout under lock; stop VM if expired. Returns True if stopped or inactive."""
        with self.lock():
            state = self.load_state()
            if not state.get("active"):
                return True
            now = self.now_fn()
            last_used = float(state.get("last_used_at") or 0)
            booted = float(state.get("booted_at") or 0)
            idle_expired = self.cfg.idle_timeout_seconds > 0 and (now - last_used) >= self.cfg.idle_timeout_seconds
            age_expired = (now - booted) >= self.cfg.max_runtime_seconds
            if idle_expired or age_expired:
                self._stop_session_locked(state)
                return True
            return False

    def run_reaper_loop(self, poll_interval: float = 30.0, kernel: kernel_bridge.Kernel | None = None) -> None:
        """Keep the session: serve ``kernel`` to queries until the idle or age limit stops it."""
        step = max(1.0, min(poll_interval, max(1.0, self.cfg.idle_timeout_seconds / 4.0)))
        server = kernel_bridge.serve(self.cfg.kernel_socket_path, kernel) if kernel is not None else None
        if server is not None:
            # Stopping the session SIGTERMs the keeper; take its socket down with it.
            def stop(_signum, _frame):
                kernel_bridge.unlink_own(self.cfg.kernel_socket_path, server)
                os._exit(0)

            signal.signal(signal.SIGTERM, stop)
        try:
            while True:
                try:
                    if self.maybe_reap_once():
                        return
                except Exception:
                    # Transient colab stop/lock error: keep watching and retry next tick.
                    pass
                time.sleep(step)
        finally:
            if server is not None:
                server.server_close()
                kernel_bridge.unlink_own(self.cfg.kernel_socket_path, server)
