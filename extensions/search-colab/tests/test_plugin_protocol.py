"""End-to-end Protocol v1 contract tests with a local fake Drive and real kernel worker exec."""

from __future__ import annotations

import contextlib
import io
import json
import shutil
import urllib.request
from pathlib import Path
from typing import Any

from shuttle_search_colab.cli import handle_prefetch, handle_push, handle_scope, handle_search, handle_show
from shuttle_search_colab.colab_runtime import ColabRuntimeManager, ExecResult
from shuttle_search_colab.shard_schema import file_md5


class FakeDrive:
    """Filesystem-backed fake Drive matching DriveClientProtocol."""

    def __init__(self, root: Path):
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self.files: dict[str, Path] = {}
        self.manifest: dict[str, Any] = {"version": 1, "updated_at": "", "hosts": {}}
        self.tokens_issued = 0
        self.uploads = 0
        self.downloads = 0
        self.deleted: list[str] = []
        self._counter = 0

    def get_access_token(self) -> str:
        self.tokens_issued += 1
        return f"fake-short-lived-token-{self.tokens_issued}"

    def ensure_root_folder(self) -> str:
        return "root-folder-1"

    def read_manifest(self) -> dict[str, Any]:
        return json.loads(json.dumps(self.manifest))

    def write_manifest(self, manifest: dict[str, Any]) -> dict[str, Any]:
        self.manifest = json.loads(json.dumps({k: v for k, v in manifest.items() if not k.startswith("_")}))
        return {"id": "manifest-1"}

    def upload_shard(
        self,
        host: str,
        month: str,
        local_path: Path,
        existing_file_id: str = "",
    ) -> dict[str, Any]:
        self.uploads += 1
        fid = existing_file_id or f"file-{self._next_id()}"
        dest = self.root / f"{fid}.sqlite"
        shutil.copy2(local_path, dest)
        self.files[fid] = dest
        return {"id": fid, "md5Checksum": file_md5(dest), "size": str(dest.stat().st_size)}

    def download_shard(self, file_id: str, dest_path: Path) -> None:
        self.downloads += 1
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(self.files[file_id], dest_path)

    def delete_file(self, file_id: str) -> None:
        self.deleted.append(file_id)
        p = self.files.pop(file_id, None)
        if p and p.exists():
            p.unlink()

    def upload_raw_backup(self, host: str, name: str, local_gz_path: Path) -> dict[str, Any]:
        fid = f"raw-{self._next_id()}"
        dest = self.root / f"{fid}_{name}"
        shutil.copy2(local_gz_path, dest)
        self.files[fid] = dest
        return {"id": fid}

    def _next_id(self) -> int:
        self._counter += 1
        return self._counter


class InProcessColabRunner:
    """Simulates a stateful Colab Jupyter kernel executing real kernel_worker.py code."""

    def __init__(self, drive: FakeDrive, vm_disk: Path):
        self.drive = drive
        self.vm_disk = vm_disk
        self.kernel_ns: dict[str, Any] = {}
        self.new_calls = 0
        self.exec_calls = 0
        self.stop_calls = 0
        self.active = False
        self.seen_tokens: list[str] = []

    def run(self, cmd: list[str], *, stdin_text: str | None = None, timeout: float = 120.0, interactive: bool = False) -> ExecResult:
        verb = next((a for a in cmd if a in ("new", "exec", "stop", "drivemount")), "")
        if verb == "new":
            self.new_calls += 1
            self.active = True
            self.kernel_ns = {}
            if self.vm_disk.exists():
                shutil.rmtree(self.vm_disk)
            self.vm_disk.mkdir(parents=True, exist_ok=True)
            return ExecResult(stdout="[colab] Session READY.\n", stderr="", returncode=0)
        if verb == "stop":
            self.stop_calls += 1
            self.active = False
            self.kernel_ns = {}
            return ExecResult(stdout="[colab] Session terminated.\n", stderr="", returncode=0)
        if verb == "exec":
            self.exec_calls += 1
            if not self.active:
                return ExecResult(stdout="[colab] Session appears to be lost (404).\n", stderr="", returncode=1)
            code = stdin_text or ""
            # Redirect /content/shuttle_shards to our temp vm_disk and Drive URLs to FakeDrive.
            patched = code.replace("/content/shuttle_shards", str(self.vm_disk))
            buf = io.StringIO()
            orig_urlopen = urllib.request.urlopen

            def fake_urlopen(req, timeout=60):
                url = req.full_url if hasattr(req, "full_url") else str(req)
                auth = req.headers.get("Authorization", "") if hasattr(req, "headers") else ""
                self.seen_tokens.append(auth)
                fid = url.split("/files/")[1].split("?")[0]
                return open(self.drive.files[fid], "rb")

            urllib.request.urlopen = fake_urlopen
            try:
                with contextlib.redirect_stdout(buf):
                    exec(patched, self.kernel_ns)
            except Exception as exc:
                return ExecResult(stdout=buf.getvalue(), stderr=f"{type(exc).__name__}: {exc}\n", returncode=1)
            finally:
                urllib.request.urlopen = orig_urlopen
            return ExecResult(stdout=buf.getvalue(), stderr="", returncode=0)
        return ExecResult(stdout="", stderr=f"unknown cmd {cmd}", returncode=1)


def test_protocol_v1_push_scope_search_show_roundtrip(tmp_path: Path):
    drive = FakeDrive(tmp_path / "drive")
    runner = InProcessColabRunner(drive, tmp_path / "vm_shards")
    cache_dir = str(tmp_path / "cache")

    opts = {
        "cache_dir": cache_dir,
        "drive_mode": "api",
        "drive_quota_project": "test-project",
        "idle_timeout_seconds": 0,  # disable detached reaper in unit test
    }

    def drive_factory(cfg):
        return drive

    def runtime_factory(cfg):
        return ColabRuntimeManager(cfg, runner=runner, spawn_reaper=False)

    # 1. Push transcripts from two hosts (0 Colab VMs spawned!)
    ack_a = handle_push(
        {
            "protocol": 1,
            "host": "workstation-a",
            "sent_at": "2026-12-03T10:00:00Z",
            "files": [
                {
                    "mode": "replace",
                    "path": "/home/u/.claude/projects/sky/aaaa1111-0000-4000-8000-000000000001.jsonl",
                    "session": "aaaa1111-0000-4000-8000-000000000001",
                    "harness": "claude",
                    "project": "/work/sky",
                    "month": "2026-11",
                    "title": "Weak lensing covariance",
                    "messages": [
                        {
                            "line": 1,
                            "seq": 0,
                            "timestamp": "2026-11-15T10:00:00Z",
                            "role": "user",
                            "text": "Compare jackknife covariance against 400 mocks",
                        },
                        {
                            "line": 2,
                            "seq": 0,
                            "timestamp": "2026-11-15T10:05:00Z",
                            "role": "assistant",
                            "text": "Diagonal matches mocks to 3 percent",
                        },
                    ],
                }
            ],
            "config": opts,
        },
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert ack_a["accepted_files"] == 1
    assert ack_a["accepted_messages"] == 2
    assert runner.new_calls == 0

    ack_b = handle_push(
        {
            "protocol": 1,
            "host": "cluster-b",
            "sent_at": "2026-12-03T10:05:00Z",
            "files": [
                {
                    "mode": "replace",
                    "path": "/home/u/.codex/sessions/rollout-bbbb2222.jsonl",
                    "session": "bbbb2222-0000-4000-8000-000000000002",
                    "harness": "codex",
                    "project": "/work/felt",
                    "month": "2026-12",
                    "title": "Colab search test",
                    "messages": [
                        {
                            "line": 10,
                            "seq": 0,
                            "timestamp": "2026-12-02T09:00:00Z",
                            "role": "user",
                            "text": "Check jackknife covariance and socket timeout",
                        }
                    ],
                }
            ],
            "config": opts,
        },
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert ack_b["accepted_messages"] == 1

    # 2. Scope answers from Drive manifest without starting any Colab VM!
    scope = handle_scope(
        {"protocol": 1, "local_host": "workstation-a", "config": opts},
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert scope["backend"] == "colab"
    assert scope["kind"] == "fleet"
    assert [h["host"] for h in scope["hosts"]] == ["cluster-b", "workstation-a"]
    assert runner.new_calls == 0

    # 3. First search cold-starts Colab VM once, fetches both shards, returns fleet hits.
    res1 = handle_search(
        {
            "protocol": 1,
            "query": "jackknife covariance",
            "limit": 10,
            "local_host": "workstation-a",
            "config": opts,
        },
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert runner.new_calls == 1
    assert runner.exec_calls == 1
    assert drive.tokens_issued == 1
    assert len(res1["hits"]) == 2
    assert {h["host"] for h in res1["hits"]} == {"workstation-a", "cluster-b"}
    assert "colab cold" in res1["scope"]["note"]

    # 4. Second warm search reuses the warm VM, sends ZERO Drive access tokens, downloads 0 shards!
    res2 = handle_search(
        {
            "protocol": 1,
            "query": "socket timeout",
            "hosts": ["cluster-b"],
            "limit": 10,
            "local_host": "workstation-a",
            "config": opts,
        },
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert runner.new_calls == 1
    assert runner.exec_calls == 2
    assert drive.tokens_issued == 1  # No token fetched on warm cache hit!
    assert len(res2["hits"]) == 1
    assert res2["hits"][0]["host"] == "cluster-b"
    assert "colab warm" in res2["scope"]["note"]
    assert "0 fetched" in res2["scope"]["note"]

    # Session filters match by prefix, the form search prints.
    for field, host in (("sessions", "workstation-a"), ("exclude_sessions", "cluster-b")):
        filtered = handle_search(
            {"protocol": 1, "query": "jackknife covariance", field: ["aaaa1111"], "limit": 10, "config": opts},
            drive_factory=drive_factory,
            runtime_factory=runtime_factory,
        )
        assert [h["host"] for h in filtered["hits"]] == [host]

    # 5. Show resolves a session by prefix across the warm Colab runtime.
    shown = handle_show(
        {"protocol": 1, "host": "workstation-a", "session": "aaaa1111", "config": opts},
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert shown["file"]["session"] == "aaaa1111-0000-4000-8000-000000000001"
    assert len(shown["messages"]) == 2
    assert runner.new_calls == 1

    # 6. Pushing a new message to cluster-b updates its MD5; next search fetches ONLY the updated shard.
    handle_push(
        {
            "protocol": 1,
            "host": "cluster-b",
            "sent_at": "2026-12-03T11:00:00Z",
            "files": [
                {
                    "mode": "append",
                    "path": "/home/u/.codex/sessions/rollout-bbbb2222.jsonl",
                    "session": "bbbb2222-0000-4000-8000-000000000002",
                    "harness": "codex",
                    "project": "/work/felt",
                    "month": "2026-12",
                    "messages": [
                        {
                            "line": 11,
                            "seq": 0,
                            "timestamp": "2026-12-03T10:59:00Z",
                            "role": "assistant",
                            "text": "Fresh delta mentioning heliosphere anomaly",
                        }
                    ],
                }
            ],
            "config": opts,
        },
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    res3 = handle_search(
        {"protocol": 1, "query": "heliosphere anomaly", "limit": 10, "config": opts},
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert len(res3["hits"]) == 1
    assert "1 fetched" in res3["scope"]["note"]
    assert runner.new_calls == 1

    # 6b. Prefetch brings the warm runtime up to date after a push, so the next
    # query fetches nothing; with nothing new it does not run on the kernel.
    handle_push(
        {
            "protocol": 1,
            "host": "workstation-a",
            "sent_at": "2026-12-03T11:01:00Z",
            "files": [
                {
                    "mode": "append",
                    "path": "/home/u/.claude/projects/sky/aaaa1111-0000-4000-8000-000000000001.jsonl",
                    "session": "aaaa1111-0000-4000-8000-000000000001",
                    "harness": "claude",
                    "project": "/work/sky",
                    "month": "2026-11",
                    "messages": [
                        {
                            "line": 3,
                            "seq": 0,
                            "timestamp": "2026-11-15T10:06:00Z",
                            "role": "user",
                            "text": "Now the magnetopause tail",
                        }
                    ],
                }
            ],
            "config": opts,
        },
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    state_path = Path(cache_dir) / "runtime-state.json"
    last_used = json.loads(state_path.read_text())["last_used_at"]
    pre = handle_prefetch({"config": opts}, drive_factory=drive_factory, runtime_factory=runtime_factory)
    assert pre["shards_downloaded"] == 1
    assert json.loads(state_path.read_text())["last_used_at"] == last_used
    execs = runner.exec_calls
    assert handle_prefetch({"config": opts}, drive_factory=drive_factory, runtime_factory=runtime_factory) == {"skipped": "shards current"}
    assert runner.exec_calls == execs
    res3b = handle_search(
        {"protocol": 1, "query": "magnetopause tail", "limit": 10, "config": opts},
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert len(res3b["hits"]) == 1
    assert "0 fetched" in res3b["scope"]["note"]

    # 7. Transcript containing sentinel text does NOT break per-invocation nonce framing.
    handle_push(
        {
            "protocol": 1,
            "host": "cluster-b",
            "sent_at": "2026-12-03T11:05:00Z",
            "files": [
                {
                    "mode": "append",
                    "path": "/home/u/.codex/sessions/rollout-bbbb2222.jsonl",
                    "session": "bbbb2222-0000-4000-8000-000000000002",
                    "harness": "codex",
                    "project": "/work/felt",
                    "month": "2026-12",
                    "messages": [
                        {
                            "line": 12,
                            "seq": 0,
                            "timestamp": "2026-12-03T11:04:00Z",
                            "role": "assistant",
                            "text": "Reviewing __SHUTTLE_COLAB_JSON_END__ framing nonce_safety_check",
                        }
                    ],
                }
            ],
            "config": opts,
        },
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    res4 = handle_search(
        {"protocol": 1, "query": "nonce_safety_check", "limit": 10, "config": opts},
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert len(res4["hits"]) == 1
    assert "__SHUTTLE_COLAB_JSON_END__" in res4["hits"][0]["snippet"]

    # 8. Punctuation-only query returns empty hits without calling colab exec.
    execs_before = runner.exec_calls
    res_punct = handle_search(
        {"protocol": 1, "query": "... ---", "limit": 10, "config": opts},
        drive_factory=drive_factory,
        runtime_factory=runtime_factory,
    )
    assert res_punct["hits"] == []
    assert runner.exec_calls == execs_before


def test_launcher_status_and_stop_cli(tmp_path: Path):
    import os
    import subprocess

    launcher = Path(__file__).resolve().parent.parent / "shuttle-search-colab"
    env = dict(os.environ)
    env["SHUTTLE_COLAB_CACHE_DIR"] = str(tmp_path / "cli-cache")
    env["SHUTTLE_COLAB_DRIVE_QUOTA_PROJECT"] = "test-proj"
    proc = subprocess.run(
        [str(launcher), "status"],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    data = json.loads(proc.stdout)
    assert data["active"] is False
    assert data["drive_mode"] == "api"

