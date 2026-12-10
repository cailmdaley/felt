"""Tests for Colab runtime lifecycle: warm reuse, pruned recovery, idle reaper, max-age rotation."""

from __future__ import annotations

import base64
import json
import re
import shutil
import tempfile
from pathlib import Path

import pytest

from shuttle_search_colab import kernel_bridge
from shuttle_search_colab.colab_runtime import ColabRuntimeError, ColabRuntimeManager, ExecResult
from shuttle_search_colab.config import load_config


class FakeClock:
    def __init__(self, t: float = 1000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += dt


def _extract_markers(code: str) -> tuple[str, str]:
    m = re.search(r"b64decode\('([A-Za-z0-9+/=]+)'\)", code)
    assert m, "encoded payload not found in exec code"
    payload = json.loads(base64.b64decode(m.group(1)).decode("utf-8"))
    return payload["result_begin"], payload["result_end"]


class FakeRunner:
    def __init__(self):
        self.calls: list[list[str]] = []
        self.fail_next_exec_404 = False
        self.fail_next_exec_nameerror = False
        self.fail_next_exec_generic_404 = False

    def run(
        self,
        cmd: list[str],
        *,
        stdin_text: str | None = None,
        timeout: float = 120.0,
        interactive: bool = False,
    ) -> ExecResult:
        self.calls.append(cmd)
        verb = next((a for a in cmd if a in ("new", "exec", "stop")), "")
        if verb == "new":
            return ExecResult(stdout="[colab] Session READY.\n", stderr="", returncode=0)
        if verb == "stop":
            return ExecResult(stdout="[colab] Session terminated.\n", stderr="", returncode=0)
        if verb == "exec":
            if self.fail_next_exec_404:
                self.fail_next_exec_404 = False
                return ExecResult(stdout="[colab] Session appears to be lost (404).\n", stderr="", returncode=1)
            if self.fail_next_exec_generic_404:
                self.fail_next_exec_generic_404 = False
                return ExecResult(stdout="", stderr="urllib.error.HTTPError: HTTP Error 404: Not Found\n", returncode=1)
            if self.fail_next_exec_nameerror:
                self.fail_next_exec_nameerror = False
                return ExecResult(stdout="", stderr="NameError: shuttle_worker_not_loaded\n", returncode=1)
            begin, end = _extract_markers(stdin_text or "")
            payload = {
                "protocol": 1,
                "hits": [],
                "errors": [],
                "timing": {"shards_queried": 1, "shards_downloaded": 0, "cached_shards": {"s1": "m1"}},
            }
            return ExecResult(
                stdout=f"noise\n{begin}\n{json.dumps(payload)}\n{end}\n",
                stderr="",
                returncode=0,
            )
        return ExecResult(stdout="", stderr="unknown", returncode=1)


def test_pruned_session_recovery_and_idle_reaper(tmp_path: Path):
    clock = FakeClock(1000.0)
    runner = FakeRunner()
    cfg = load_config(
        {
            "cache_dir": str(tmp_path / "cache"),
            "drive_mode": "api",
            "drive_quota_project": "proj",
            "idle_timeout_seconds": 600,
            "max_runtime_seconds": 3600,
        }
    )
    mgr = ColabRuntimeManager(cfg, runner=runner, now_fn=clock, spawn_reaper=False)

    # Cold start
    _, meta1 = mgr.execute_op("search", {"query": "x"}, [], None)
    assert meta1["cold_start"] is True
    assert sum(1 for c in runner.calls if "new" in c) == 1

    # Warm reuse
    clock.advance(100)
    _, meta2 = mgr.execute_op("search", {"query": "y"}, [], None)
    assert meta2["cold_start"] is False
    assert sum(1 for c in runner.calls if "new" in c) == 1

    # Colab prunes the VM (404): manager transparently recreates and retries once.
    runner.fail_next_exec_404 = True
    _, meta3 = mgr.execute_op("search", {"query": "z"}, [], None)
    assert meta3["cold_start"] is True
    assert sum(1 for c in runner.calls if "new" in c) == 2

    # Kernel restart (NameError): reloads worker without allocating a new VM.
    runner.fail_next_exec_nameerror = True
    _, meta4 = mgr.execute_op("search", {"query": "w"}, [], None)
    assert meta4["cold_start"] is False
    assert sum(1 for c in runner.calls if "new" in c) == 2

    # Not yet idle-expired -> reaper leaves VM running.
    clock.advance(300)
    assert mgr.maybe_reap_once() is False
    assert mgr.status()["active"] is True

    # Idle-expired (>= 600s since last_used_at) -> reaper stops VM cleanly.
    clock.advance(301)
    assert mgr.maybe_reap_once() is True
    assert mgr.status()["active"] is False
    assert sum(1 for c in runner.calls if "stop" in c) == 1


def test_max_runtime_age_rotation(tmp_path: Path):
    clock = FakeClock(5000.0)
    runner = FakeRunner()
    cfg = load_config(
        {
            "cache_dir": str(tmp_path / "cache"),
            "drive_mode": "api",
            "drive_quota_project": "proj",
            "idle_timeout_seconds": 1800,
            "max_runtime_seconds": 600,
        }
    )
    mgr = ColabRuntimeManager(cfg, runner=runner, now_fn=clock, spawn_reaper=False)

    mgr.execute_op("search", {"query": "a"}, [], None)
    clock.advance(605)
    _, meta = mgr.execute_op("search", {"query": "b"}, [], None)
    assert meta["cold_start"] is True
    assert sum(1 for c in runner.calls if "stop" in c) == 1
    assert sum(1 for c in runner.calls if "new" in c) == 2


def test_concurrent_cold_start_shares_single_runtime(tmp_path: Path):
    import threading
    import time as _time

    class SlowNewRunner(FakeRunner):
        def run(self, cmd, *, stdin_text=None, timeout=120.0, interactive=False):
            if "new" in cmd:
                _time.sleep(0.15)
            return super().run(cmd, stdin_text=stdin_text, timeout=timeout, interactive=interactive)

    runner = SlowNewRunner()
    cfg = load_config(
        {
            "cache_dir": str(tmp_path / "cache"),
            "drive_mode": "api",
            "drive_quota_project": "proj",
            "idle_timeout_seconds": 0,
        }
    )

    metas = []
    errors = []

    def worker(q: str):
        try:
            mgr = ColabRuntimeManager(cfg, runner=runner, spawn_reaper=False)
            _, meta = mgr.execute_op("search", {"query": q}, [], None)
            metas.append(meta)
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(f"q{i}",)) for i in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    assert len(metas) == 3
    # Exactly ONE cold start across all 3 concurrent sessions; the other 2 reuse warm VM.
    assert sum(1 for c in runner.calls if "new" in c) == 1
    assert sum(1 for m in metas if m["cold_start"]) == 1
    assert sum(1 for m in metas if not m["cold_start"]) == 2


def test_drive_mode_mount_refuses_headless(tmp_path: Path, monkeypatch):
    import io
    import pytest
    from shuttle_search_colab.colab_runtime import ColabRuntimeError

    monkeypatch.setattr("sys.stdin", io.StringIO(""))
    runner = FakeRunner()
    cfg = load_config(
        {
            "cache_dir": str(tmp_path / "cache"),
            "drive_mode": "mount",
            "idle_timeout_seconds": 0,
        }
    )
    mgr = ColabRuntimeManager(cfg, runner=runner, spawn_reaper=False)
    with pytest.raises(ColabRuntimeError, match="interactive TTY"):
        mgr.execute_op("search", {"query": "x"}, [], None)
    # Must fail BEFORE calling `colab new` so no billed VM is leaked!
    assert sum(1 for c in runner.calls if "new" in c) == 0


def test_generic_http_404_does_not_orphan_healthy_vm_and_redacts_token(tmp_path: Path):
    import pytest

    class SecretDrive:
        def get_access_token(self) -> str:
            return "ya29.super-secret-bearer-token-xyz"

    class LeakyErrorRunner(FakeRunner):
        def run(self, cmd, *, stdin_text=None, timeout=120.0, interactive=False):
            if "exec" in cmd:
                return ExecResult(
                    stdout="",
                    stderr="HTTPError 404 Not Found with ya29.super-secret-bearer-token-xyz",
                    returncode=1,
                )
            return super().run(cmd, stdin_text=stdin_text, timeout=timeout, interactive=interactive)

    runner = LeakyErrorRunner()
    cfg = load_config({"cache_dir": str(tmp_path / "cache"), "drive_quota_project": "proj", "idle_timeout_seconds": 0})
    mgr = ColabRuntimeManager(cfg, runner=runner, spawn_reaper=False)
    with pytest.raises(ColabRuntimeError) as exc_info:
        mgr.execute_op("search", {"query": "x"}, [{"file": "shards/h/2026-12.sqlite", "md5": "abc"}], SecretDrive())
    # Generic HTTP 404 must NOT trigger a second `colab new`.
    assert sum(1 for c in runner.calls if "new" in c) == 1
    assert "ya29.super-secret-bearer-token-xyz" not in str(exc_info.value)
    assert "[REDACTED]" in str(exc_info.value)




def _short_cache_dir() -> Path:
    # A unix socket path must stay under ~104 bytes, which pytest's tmp_path can exceed on macOS.
    return Path(tempfile.mkdtemp(prefix="scb-", dir="/tmp"))


class RunnerKernel:
    """A held kernel answering like FakeRunner's exec, recording what it ran."""

    def __init__(self, fail: bool = False, time_out: bool = False):
        self.codes: list[str] = []
        self.fail = fail
        self.time_out = time_out

    def execute(self, code: str, timeout: float) -> ExecResult:
        self.codes.append(code)
        if self.time_out:
            raise TimeoutError("no message from the kernel")
        if self.fail:
            raise RuntimeError("websocket closed")
        return FakeRunner().run(["colab", "exec"], stdin_text=code)


def _bridged_manager(kernel: RunnerKernel):
    cache = _short_cache_dir()
    cfg = load_config({"cache_dir": str(cache), "drive_mode": "api", "idle_timeout_seconds": 600})
    runner = FakeRunner()
    mgr = ColabRuntimeManager(cfg, runner=runner, spawn_reaper=False)
    server = kernel_bridge.serve(cfg.kernel_socket_path, kernel)
    return mgr, runner, server, cache


def test_a_query_runs_on_the_keepers_held_kernel():
    kernel = RunnerKernel()
    mgr, runner, server, cache = _bridged_manager(kernel)
    try:
        mgr.execute_op("search", {"query": "x"}, [], None)
        _, meta = mgr.execute_op("search", {"query": "y"}, [], None)
    finally:
        server.server_close()
        shutil.rmtree(cache)
    assert meta["exec_via"] == "held kernel"
    assert len(kernel.codes) == 2
    assert not any("exec" in c for c in runner.calls)
    # The worker source goes once; the second query only calls it.
    assert "_SHUTTLE_COLAB_WORKER_VERSION =" in kernel.codes[0]
    assert "_SHUTTLE_COLAB_WORKER_VERSION =" not in kernel.codes[1]


def test_a_failing_held_kernel_falls_back_to_colab_exec():
    kernel = RunnerKernel(fail=True)
    mgr, runner, server, cache = _bridged_manager(kernel)
    try:
        _, meta = mgr.execute_op("search", {"query": "x"}, [], None)
    finally:
        server.server_close()
        shutil.rmtree(cache)
    assert meta["exec_via"] == "colab exec"
    assert len(kernel.codes) == 1
    assert sum(1 for c in runner.calls if "exec" in c) == 1


def test_kernel_errors_read_like_colab_exec_output():
    res = kernel_bridge.result_from_outputs(
        [
            {"output_type": "stream", "name": "stdout", "text": "partial\n"},
            {"output_type": "error", "ename": "NameError", "evalue": "shuttle_worker_not_loaded", "traceback": ["tb"]},
        ]
    )
    assert res.returncode == 1
    assert res.stdout == "partial\n"
    assert "NameError: shuttle_worker_not_loaded" in res.stderr


def test_a_held_kernel_timeout_fails_without_rerunning_through_colab_exec():
    kernel = RunnerKernel(time_out=True)
    mgr, runner, server, cache = _bridged_manager(kernel)
    try:
        with pytest.raises(ColabRuntimeError, match="TimeoutError"):
            mgr.execute_op("search", {"query": "x"}, [], None)
    finally:
        server.server_close()
        shutil.rmtree(cache)
    assert not any("exec" in c for c in runner.calls)


def test_a_keeper_removes_only_the_socket_it_bound():
    cache = _short_cache_dir()
    path = cache / "kernel.sock"
    try:
        old = kernel_bridge.serve(path, RunnerKernel())
        new = kernel_bridge.serve(path, RunnerKernel())
        old.server_close()
        kernel_bridge.unlink_own(path, old)
        assert path.exists()
        new.server_close()
        kernel_bridge.unlink_own(path, new)
        assert not path.exists()
    finally:
        shutil.rmtree(cache)


def test_prefetch_never_boots_recovers_or_keeps_a_runtime_alive(tmp_path: Path):
    clock = FakeClock(1000.0)
    runner = FakeRunner()
    cfg = load_config(
        {
            "cache_dir": str(tmp_path / "cache"),
            "drive_mode": "api",
            "drive_quota_project": "proj",
            "idle_timeout_seconds": 600,
            "max_runtime_seconds": 3600,
        }
    )
    mgr = ColabRuntimeManager(cfg, runner=runner, now_fn=clock, spawn_reaper=False)
    stale = [{"file": "s1", "md5": "m2", "host": "h", "month": "2026-12", "drive_file_id": "f"}]

    # A cold runtime stays cold.
    assert mgr.prefetch(stale, None) == {"skipped": "runtime cold"}
    assert not runner.calls

    mgr.execute_op("search", {"query": "x"}, [], None)
    last_used = mgr.load_state()["last_used_at"]

    # A warm one fetches, without counting as use: the reaper still stops it on time.
    clock.advance(500)
    assert mgr.prefetch(stale, None)["shards_downloaded"] == 0
    assert mgr.load_state()["last_used_at"] == last_used
    clock.advance(101)
    assert mgr.maybe_reap_once() is True

    # A session Colab pruned is left for the next query to recover.
    mgr.execute_op("search", {"query": "y"}, [], None)
    runner.fail_next_exec_404 = True
    with pytest.raises(ColabRuntimeError):
        mgr.prefetch(stale, None)
    assert sum(1 for c in runner.calls if "new" in c) == 2
