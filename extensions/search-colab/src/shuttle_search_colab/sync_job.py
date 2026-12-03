"""Shard builder and Google Drive refresh/push jobs for shuttle-search-colab.

Supports three ingest paths:
1. Protocol v1 ``push``: incremental delta batches applied to local staging
   shards and uploaded to Drive (downloading an existing Drive shard first if
   staging does not have it yet).
2. ``sync-shards --from-store <dir>``: mirrors a Shuttle ``store`` directory
   (``manifest.json`` + ``shards/<host>/<month>.sqlite``) into Google Drive,
   uploading only shards whose MD5 changed (taking a consistent SQLite backup
   snapshot whenever a WAL sidecar is present).
3. ``sync-shards --from-local-index <path> --host <host>``: splits a host's
   ``transcript-index.sqlite`` into Protocol v1 monthly shards and uploads
   changed shards to Drive.

Optionally backs up raw JSONL transcripts (gzipped) to Drive as cold storage.
"""

from __future__ import annotations

import contextlib
import fcntl
import gzip
import json
import os
import secrets
import sqlite3
import tempfile
import time
from pathlib import Path
from typing import Any, Iterator

from . import PROTOCOL_VERSION
from .config import PluginConfig
from .drive_client import DriveClientProtocol
from .shard_schema import (
    apply_push_to_shard,
    empty_manifest,
    file_md5,
    load_manifest_file,
    month_from_timestamp,
    save_manifest_file,
    shard_rel_path,
    sqlite_ro_uri,
    utc_now_rfc3339,
    validate_host_segment,
    validate_month_key,
)


@contextlib.contextmanager
def _store_lock(cfg: PluginConfig) -> Iterator[None]:
    cfg.ensure_cache_dir()
    fd = os.open(str(cfg.store_lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def load_cached_or_remote_manifest(
    cfg: PluginConfig,
    drive: DriveClientProtocol,
    *,
    force_refresh: bool = False,
) -> dict[str, Any]:
    cache_path = cfg.manifest_cache_path
    if not force_refresh and cfg.manifest_cache_ttl_seconds > 0 and cache_path.exists():
        try:
            age = time.time() - cache_path.stat().st_mtime
            if age <= cfg.manifest_cache_ttl_seconds:
                return load_manifest_file(cache_path)
        except Exception:
            # Corrupt or concurrently replaced cache file: treat as a miss.
            pass
    manifest = drive.read_manifest()
    cfg.ensure_cache_dir()
    save_manifest_file(cache_path, manifest)
    return manifest


def _recompute_host_totals(hm: dict[str, Any], now_str: str) -> None:
    total_sessions = 0
    total_messages = 0
    for sm in hm.get("shards", {}).values():
        total_sessions += int(sm.get("sessions", 0))
        total_messages += int(sm.get("messages", 0))
    hm["sessions"] = total_sessions
    hm["messages"] = total_messages
    hm["updated_at"] = now_str


@contextlib.contextmanager
def _wal_safe_shard_snapshot(shard_path: Path) -> Iterator[Path]:
    """Yield a single-file consistent SQLite snapshot if a WAL sidecar exists."""
    wal_path = Path(str(shard_path) + "-wal")
    if not wal_path.exists() or wal_path.stat().st_size == 0:
        yield shard_path
        return
    with tempfile.TemporaryDirectory(prefix="shuttle-colab-snap-") as tmp_dir:
        snap = Path(tmp_dir) / shard_path.name
        src = sqlite3.connect(sqlite_ro_uri(shard_path, immutable=False), uri=True, timeout=10.0)
        dst = sqlite3.connect(str(snap))
        try:
            src.backup(dst)
            dst.execute("PRAGMA journal_mode=DELETE;")
            dst.commit()
        finally:
            dst.close()
            src.close()
        yield snap


def apply_push_batch(
    cfg: PluginConfig,
    drive: DriveClientProtocol,
    batch: dict[str, Any],
) -> dict[str, Any]:
    """Apply a Protocol v1 PushBatch to staged shards and sync touched shards to Drive."""
    host = (batch.get("host") or "").strip()
    validate_host_segment(host)

    by_month: dict[str, dict[str, list[dict[str, Any]]]] = {}

    def ensure_month(month: str) -> dict[str, list[dict[str, Any]]]:
        m = month or "undated"
        validate_month_key(m)
        return by_month.setdefault(m, {"files": [], "deletes": []})

    for f in batch.get("files") or []:
        path = (f.get("path") or "").strip()
        if not path:
            raise ValueError("push file missing path")
        mode = f.get("mode")
        if mode not in ("replace", "append"):
            raise ValueError(f"push file {path!r}: invalid mode {mode!r} (want replace or append)")
        month = (f.get("month") or "").strip()
        if not month and f.get("messages"):
            month = month_from_timestamp(f["messages"][0].get("timestamp", ""))
        entry = ensure_month(month or "undated")
        entry["files"].append(f)

    for d in batch.get("deletes") or []:
        path = (d.get("path") or "").strip()
        if not path:
            raise ValueError("push delete missing path")
        entry = ensure_month((d.get("month") or "").strip() or "undated")
        entry["deletes"].append(d)

    now_str = utc_now_rfc3339()
    ack: dict[str, Any] = {
        "protocol": PROTOCOL_VERSION,
        "host": host,
        "accepted_files": 0,
        "accepted_messages": 0,
        "deleted_files": 0,
        "updated_at": now_str,
        "errors": [],
    }

    with _store_lock(cfg):
        manifest = drive.read_manifest()
        manifest.setdefault("version", PROTOCOL_VERSION)
        if not manifest.get("store_id"):
            manifest["store_id"] = secrets.token_hex(16)
        hosts = manifest.setdefault("hosts", {})
        hm = hosts.setdefault(host, {"host": host, "sessions": 0, "messages": 0, "shards": {}})
        hm.setdefault("shards", {})

        for month in sorted(by_month.keys()):
            work = by_month[month]
            rel = shard_rel_path(host, month)
            local_shard = cfg.staging_dir / rel
            existing_sm = hm["shards"].get(month) or {}
            existing_file_id = existing_sm.get("drive_file_id", "")

            # Hydrate local staging shard from Drive if missing or outdated locally.
            if existing_file_id:
                need_hydrate = not local_shard.exists()
                if not need_hydrate and existing_sm.get("md5"):
                    need_hydrate = file_md5(local_shard) != existing_sm["md5"]
                if need_hydrate:
                    drive.download_shard(existing_file_id, local_shard)

            summary, acc_files, acc_msgs, del_files = apply_push_to_shard(
                local_shard, host, now_str, work["files"], work["deletes"]
            )
            ack["accepted_files"] += acc_files
            ack["accepted_messages"] += acc_msgs
            ack["deleted_files"] += del_files

            md5 = file_md5(local_shard)
            size_bytes = local_shard.stat().st_size
            uploaded = drive.upload_shard(
                host, month, local_shard, existing_file_id=existing_file_id
            )
            if uploaded.get("md5Checksum"):
                md5 = uploaded["md5Checksum"]

            hm["shards"][month] = {
                "month": month,
                "file": rel,
                "sessions": summary["sessions"],
                "messages": summary["messages"],
                "min_timestamp": summary["min_timestamp"],
                "max_timestamp": summary["max_timestamp"],
                "updated_at": now_str,
                "md5": md5,
                "size_bytes": size_bytes,
                "drive_file_id": uploaded["id"],
            }

        _recompute_host_totals(hm, now_str)
        manifest["updated_at"] = now_str

        save_manifest_file(cfg.staging_dir / "manifest.json", manifest)
        drive.write_manifest(manifest)
        save_manifest_file(cfg.manifest_cache_path, manifest)
        ack["store_id"] = manifest["store_id"]

    return ack


def sync_from_store_dir(
    cfg: PluginConfig,
    drive: DriveClientProtocol,
    store_dir: Path,
    *,
    prune: bool = False,
) -> dict[str, Any]:
    """Sync a local Protocol v1 sharded store directory to Google Drive (MD5 dedup)."""
    local_manifest_path = store_dir / "manifest.json"
    if not local_manifest_path.exists():
        raise FileNotFoundError(f"store manifest not found: {local_manifest_path}")
    local_manifest = load_manifest_file(local_manifest_path)

    uploaded_count = 0
    skipped_count = 0
    pruned_count = 0
    uploaded_bytes = 0
    now_str = utc_now_rfc3339()

    with _store_lock(cfg):
        remote_manifest = drive.read_manifest()
        if not remote_manifest.get("store_id"):
            remote_manifest["store_id"] = local_manifest.get("store_id") or secrets.token_hex(16)
        remote_hosts = remote_manifest.setdefault("hosts", {})

        seen_keys: set[tuple[str, str]] = set()
        for host, hm in sorted(local_manifest.get("hosts", {}).items()):
            validate_host_segment(host)
            r_hm = remote_hosts.setdefault(
                host, {"host": host, "sessions": 0, "messages": 0, "shards": {}}
            )
            r_shards = r_hm.setdefault("shards", {})

            for month, sm in sorted(hm.get("shards", {}).items()):
                validate_month_key(month)
                seen_keys.add((host, month))
                rel = sm.get("file") or shard_rel_path(host, month)
                shard_path = store_dir / rel
                if not shard_path.exists():
                    continue

                with _wal_safe_shard_snapshot(shard_path) as upload_src:
                    md5 = file_md5(upload_src)
                    size_bytes = upload_src.stat().st_size
                    prev = r_shards.get(month) or {}
                    existing_id = prev.get("drive_file_id", "")

                    if existing_id and prev.get("md5") == md5:
                        skipped_count += 1
                        file_id = existing_id
                    else:
                        res = drive.upload_shard(
                            host, month, upload_src, existing_file_id=existing_id
                        )
                        file_id = res["id"]
                        if res.get("md5Checksum"):
                            md5 = res["md5Checksum"]
                        uploaded_count += 1
                        uploaded_bytes += size_bytes

                r_shards[month] = {
                    "month": month,
                    "file": rel,
                    "sessions": int(sm.get("sessions", 0)),
                    "messages": int(sm.get("messages", 0)),
                    "min_timestamp": sm.get("min_timestamp", ""),
                    "max_timestamp": sm.get("max_timestamp", ""),
                    "updated_at": sm.get("updated_at") or now_str,
                    "md5": md5,
                    "size_bytes": size_bytes,
                    "drive_file_id": file_id,
                }

            _recompute_host_totals(r_hm, hm.get("updated_at") or now_str)

        if prune:
            for host in list(remote_hosts.keys()):
                r_hm = remote_hosts[host]
                r_shards = r_hm.get("shards", {})
                for month in list(r_shards.keys()):
                    if (host, month) not in seen_keys:
                        fid = r_shards[month].get("drive_file_id", "")
                        if fid:
                            drive.delete_file(fid)
                        del r_shards[month]
                        pruned_count += 1
                if not r_shards:
                    del remote_hosts[host]
                else:
                    _recompute_host_totals(r_hm, now_str)

        remote_manifest["version"] = PROTOCOL_VERSION
        remote_manifest["updated_at"] = now_str
        drive.write_manifest(remote_manifest)
        save_manifest_file(cfg.manifest_cache_path, remote_manifest)

    return {
        "uploaded_shards": uploaded_count,
        "skipped_shards": skipped_count,
        "pruned_shards": pruned_count,
        "uploaded_bytes": uploaded_bytes,
        "updated_at": now_str,
    }


def sync_from_local_index(
    cfg: PluginConfig,
    drive: DriveClientProtocol,
    index_path: Path,
    host: str,
) -> dict[str, Any]:
    """Build Protocol v1 monthly shards from a host's transcript-index.sqlite and sync to Drive."""
    validate_host_segment(host)
    if not index_path.exists():
        raise FileNotFoundError(f"local transcript index not found: {index_path}")

    with tempfile.TemporaryDirectory(prefix="shuttle-colab-build-") as tmp_dir:
        tmp_store = Path(tmp_dir)
        now_str = utc_now_rfc3339()

        src = sqlite3.connect(sqlite_ro_uri(index_path, immutable=False), uri=True, timeout=10.0)
        try:
            files_rows = src.execute(
                "SELECT id, path, harness, session, project FROM files WHERE session != ''"
            ).fetchall()
            by_month: dict[str, list[dict[str, Any]]] = {}
            for file_id, path, harness, session, project in files_rows:
                msg_rows = src.execute(
                    "SELECT line, timestamp, role, text FROM messages WHERE file_id = ? ORDER BY line, id",
                    (file_id,),
                ).fetchall()
                if not msg_rows:
                    continue
                first_ts = next((r[1] for r in msg_rows if r[1]), "")
                month = month_from_timestamp(first_ts)
                line_seq: dict[int, int] = {}
                msgs = []
                for line, ts, role, text in msg_rows:
                    seq = line_seq.get(line, 0)
                    line_seq[line] = seq + 1
                    msgs.append(
                        {
                            "line": int(line),
                            "seq": seq,
                            "timestamp": ts or "",
                            "role": role or "",
                            "text": text or "",
                        }
                    )
                by_month.setdefault(month, []).append(
                    {
                        "mode": "replace",
                        "path": path,
                        "session": session,
                        "harness": harness,
                        "project": project,
                        "month": month,
                        "title": "",
                        "subagent": "",
                        "messages": msgs,
                    }
                )
        finally:
            src.close()

        manifest = empty_manifest()
        hm: dict[str, Any] = {"host": host, "sessions": 0, "messages": 0, "shards": {}}
        for month, file_entries in sorted(by_month.items()):
            rel = shard_rel_path(host, month)
            shard_path = tmp_store / rel
            summary, _, _, _ = apply_push_to_shard(shard_path, host, now_str, file_entries, [])
            hm["shards"][month] = {
                "month": month,
                "file": rel,
                "sessions": summary["sessions"],
                "messages": summary["messages"],
                "min_timestamp": summary["min_timestamp"],
                "max_timestamp": summary["max_timestamp"],
                "updated_at": now_str,
            }
        _recompute_host_totals(hm, now_str)
        manifest["hosts"][host] = hm
        manifest["updated_at"] = now_str
        save_manifest_file(tmp_store / "manifest.json", manifest)

        result = sync_from_store_dir(cfg, drive, tmp_store, prune=False)
        result["built_shards"] = len(by_month)
        result["host"] = host
        return result


def backup_raw_transcripts(
    cfg: PluginConfig,
    drive: DriveClientProtocol,
    source_dir: Path,
    host: str,
) -> dict[str, Any]:
    """Cold-backup raw JSONL transcript files (gzipped) to Drive, skipping unchanged files."""
    validate_host_segment(host)
    if not source_dir.is_dir():
        raise FileNotFoundError(f"transcript source directory not found: {source_dir}")

    with _store_lock(cfg):
        state_path = cfg.cache_path / f"raw-backup-{host}.json"
        prev_state: dict[str, dict[str, Any]] = {}
        if state_path.exists():
            try:
                prev_state = json.loads(state_path.read_text(encoding="utf-8"))
            except Exception:
                prev_state = {}

        uploaded = 0
        skipped = 0
        uploaded_bytes = 0

        with tempfile.TemporaryDirectory(prefix="shuttle-colab-raw-") as tmp_dir:
            for path in sorted(source_dir.rglob("*.jsonl")):
                if not path.is_file():
                    continue
                rel = path.relative_to(source_dir).as_posix()
                st = path.stat()
                sig = {"size": st.st_size, "mtime_ns": st.st_mtime_ns}
                if prev_state.get(rel) == sig:
                    skipped += 1
                    continue
                gz_name = rel.replace("/", "__") + ".gz"
                gz_path = Path(tmp_dir) / gz_name
                with open(path, "rb") as src, gzip.open(gz_path, "wb", compresslevel=6) as dst:
                    while True:
                        chunk = src.read(1 << 20)
                        if not chunk:
                            break
                        dst.write(chunk)
                drive.upload_raw_backup(host, gz_name, gz_path)
                uploaded += 1
                uploaded_bytes += gz_path.stat().st_size
                prev_state[rel] = sig

        save_manifest_file(state_path, prev_state)
        return {
            "host": host,
            "uploaded_files": uploaded,
            "skipped_files": skipped,
            "uploaded_bytes": uploaded_bytes,
        }
