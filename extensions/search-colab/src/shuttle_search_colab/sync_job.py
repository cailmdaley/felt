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
import shutil
import sqlite3
import sys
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
    open_shard_rw,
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


def _dirty_state_path(cfg: PluginConfig) -> Path:
    return cfg.staging_dir / "dirty-shards.json"


def _load_dirty_state(cfg: PluginConfig) -> dict[str, Any]:
    p = _dirty_state_path(cfg)
    if not p.exists():
        return {"dirty": {}, "last_uploaded": {}}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("dirty", {})
            data.setdefault("last_uploaded", {})
            return data
    except Exception:
        pass
    return {"dirty": {}, "last_uploaded": {}}


def _save_dirty_state(cfg: PluginConfig, state: dict[str, Any]) -> None:
    save_manifest_file(_dirty_state_path(cfg), state)


def merge_dirty_into_manifest(cfg: PluginConfig, remote_manifest: dict[str, Any]) -> dict[str, Any]:
    """Overlay locally dirty staged shard metadata onto a remote Drive manifest."""
    dirty_state = _load_dirty_state(cfg)
    dirty = dirty_state.get("dirty") or {}
    if not dirty:
        return remote_manifest
    staged_path = cfg.staging_dir / "manifest.json"
    if not staged_path.exists():
        return remote_manifest
    staged = load_manifest_file(staged_path)
    hosts = remote_manifest.setdefault("hosts", {})
    for key, info in dirty.items():
        host = info.get("host") or key.split("/", 1)[0]
        month = info.get("month") or (key.split("/", 1)[1] if "/" in key else "")
        s_hm = (staged.get("hosts") or {}).get(host) or {}
        s_sm = (s_hm.get("shards") or {}).get(month)
        if not s_sm:
            continue
        r_hm = hosts.setdefault(host, {"host": host, "sessions": 0, "messages": 0, "shards": {}})
        r_hm.setdefault("shards", {})[month] = dict(s_sm)
        _recompute_host_totals(r_hm, s_sm.get("updated_at") or remote_manifest.get("updated_at", ""))
    return remote_manifest


def load_cached_or_remote_manifest(
    cfg: PluginConfig,
    drive: DriveClientProtocol,
    *,
    force_refresh: bool = False,
    overlay_dirty: bool = True,
) -> dict[str, Any]:
    """Return the Drive manifest, from a short-lived local cache when fresh.

    The cache holds Drive's manifest as written; every writer on this host
    refreshes it. ``overlay_dirty`` lays locally staged, not yet uploaded
    shards over it, which says how fresh pushes are but names shard contents
    Drive does not hold yet.
    """
    cache_path = cfg.manifest_cache_path
    manifest = None
    if not force_refresh and cfg.manifest_cache_ttl_seconds > 0 and cache_path.exists():
        try:
            if time.time() - cache_path.stat().st_mtime <= cfg.manifest_cache_ttl_seconds:
                manifest = load_manifest_file(cache_path)
        except Exception:
            # Corrupt or concurrently replaced cache file: treat as a miss.
            manifest = None
    if manifest is None:
        manifest = drive.read_manifest()
        cfg.ensure_cache_dir()
        save_manifest_file(cache_path, manifest)
    return merge_dirty_into_manifest(cfg, manifest) if overlay_dirty else manifest


def flush_dirty_shards(
    cfg: PluginConfig,
    drive: DriveClientProtocol,
    *,
    only_keys: set[str] | None = None,
) -> dict[str, Any]:
    """Upload locally staged dirty shards to Google Drive and update manifest.json."""
    now_epoch = time.time()
    now_str = utc_now_rfc3339()
    uploaded = 0
    uploaded_bytes = 0

    with _store_lock(cfg):
        dirty_state = _load_dirty_state(cfg)
        dirty = dirty_state.get("dirty") or {}
        last_uploaded = dirty_state.get("last_uploaded") or {}
        to_flush = [k for k in sorted(dirty.keys()) if only_keys is None or k in only_keys]
        if not to_flush:
            return {"flushed_shards": 0, "uploaded_bytes": 0, "remaining_dirty": len(dirty)}

        manifest = drive.read_manifest()
        manifest.setdefault("version", PROTOCOL_VERSION)
        if not manifest.get("store_id"):
            staged = load_manifest_file(cfg.staging_dir / "manifest.json")
            manifest["store_id"] = staged.get("store_id") or secrets.token_hex(16)
        staged = load_manifest_file(cfg.staging_dir / "manifest.json")
        hosts = manifest.setdefault("hosts", {})

        for key in to_flush:
            info = dirty[key]
            host = info["host"]
            month = info["month"]
            rel = shard_rel_path(host, month)
            local_shard = cfg.staging_dir / rel
            if not local_shard.exists():
                del dirty[key]
                continue

            r_hm = hosts.setdefault(host, {"host": host, "sessions": 0, "messages": 0, "shards": {}})
            r_shards = r_hm.setdefault("shards", {})
            existing_id = (r_shards.get(month) or {}).get("drive_file_id", "")

            t_u0 = time.monotonic()
            res = drive.upload_shard(host, month, local_shard, existing_file_id=existing_id)
            t_u = time.monotonic() - t_u0
            size_bytes = local_shard.stat().st_size
            md5 = res.get("md5Checksum") or file_md5(local_shard)

            s_sm = ((staged.get("hosts") or {}).get(host) or {}).get("shards", {}).get(month) or {}
            r_shards[month] = {
                "month": month,
                "file": rel,
                "sessions": int(s_sm.get("sessions", 0)),
                "messages": int(s_sm.get("messages", 0)),
                "min_timestamp": s_sm.get("min_timestamp", ""),
                "max_timestamp": s_sm.get("max_timestamp", ""),
                "updated_at": s_sm.get("updated_at") or now_str,
                "md5": md5,
                "size_bytes": size_bytes,
                "drive_file_id": res["id"],
            }
            _recompute_host_totals(r_hm, r_shards[month]["updated_at"])
            del dirty[key]
            last_uploaded[key] = now_epoch
            uploaded += 1
            uploaded_bytes += size_bytes
            mb = size_bytes / (1024 * 1024)
            sys.stderr.write(
                f"[shuttle-search-colab] flushed {host}/{month}.sqlite "
                f"({mb:.1f} MB in {t_u:.1f}s, {mb / max(0.01, t_u):.1f} MB/s)\n"
            )
            sys.stderr.flush()

        manifest["updated_at"] = now_str
        drive.write_manifest(manifest)
        _save_dirty_state(cfg, {"dirty": dirty, "last_uploaded": last_uploaded})
        save_manifest_file(cfg.manifest_cache_path, manifest)
        save_manifest_file(cfg.staging_dir / "manifest.json", merge_dirty_into_manifest(cfg, manifest))

    return {
        "flushed_shards": uploaded,
        "uploaded_bytes": uploaded_bytes,
        "remaining_dirty": len(dirty),
        "updated_at": now_str,
    }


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
        "uploaded_shards": 0,
        "updated_at": now_str,
        "errors": [],
    }

    with _store_lock(cfg):
        dirty_state = _load_dirty_state(cfg)
        dirty = dirty_state.get("dirty") or {}
        last_uploaded = dirty_state.get("last_uploaded") or {}
        now_epoch = time.time()
        min_interval = cfg.drive_upload_min_interval_seconds

        # When throttling Drive uploads, avoid a Drive manifest round-trip on every push
        # if we already have a staged manifest on disk.
        staged_manifest_path = cfg.staging_dir / "manifest.json"
        if min_interval > 0 and staged_manifest_path.exists():
            manifest = load_manifest_file(staged_manifest_path)
        else:
            manifest = merge_dirty_into_manifest(cfg, drive.read_manifest())

        manifest.setdefault("version", PROTOCOL_VERSION)
        if not manifest.get("store_id"):
            manifest["store_id"] = secrets.token_hex(16)
        hosts = manifest.setdefault("hosts", {})
        hm = hosts.setdefault(host, {"host": host, "sessions": 0, "messages": 0, "shards": {}})
        hm.setdefault("shards", {})

        any_uploaded = False
        for month in sorted(by_month.keys()):
            work = by_month[month]
            rel = shard_rel_path(host, month)
            key = f"{host}/{month}"
            local_shard = cfg.staging_dir / rel
            existing_sm = hm["shards"].get(month) or {}
            existing_file_id = existing_sm.get("drive_file_id", "")

            # Never overwrite an already-dirty local staging shard from Drive.
            if existing_file_id and key not in dirty:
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
            shard_meta: dict[str, Any] = {
                "month": month,
                "file": rel,
                "sessions": summary["sessions"],
                "messages": summary["messages"],
                "min_timestamp": summary["min_timestamp"],
                "max_timestamp": summary["max_timestamp"],
                "updated_at": now_str,
                "md5": md5,
                "size_bytes": size_bytes,
            }
            if existing_file_id:
                shard_meta["drive_file_id"] = existing_file_id

            last_up = float(last_uploaded.get(key) or 0.0)
            should_upload = min_interval <= 0 or (last_up > 0 and (now_epoch - last_up) >= min_interval)
            if should_upload:
                uploaded = drive.upload_shard(
                    host, month, local_shard, existing_file_id=existing_file_id
                )
                shard_meta["drive_file_id"] = uploaded["id"]
                if uploaded.get("md5Checksum"):
                    shard_meta["md5"] = uploaded["md5Checksum"]
                dirty.pop(key, None)
                last_uploaded[key] = now_epoch
                any_uploaded = True
                ack["uploaded_shards"] += 1
            else:
                dirty[key] = {"host": host, "month": month, "dirty_since": dirty.get(key, {}).get("dirty_since", now_epoch)}
                if key not in last_uploaded:
                    # Anchor the first throttle window from the initial dirty write so
                    # multi-batch backfills coalesce into one upload after min_interval
                    # (or on explicit --flush-dirty / next search).
                    last_uploaded[key] = now_epoch

            hm["shards"][month] = shard_meta

        _recompute_host_totals(hm, now_str)
        manifest["updated_at"] = now_str

        _save_dirty_state(cfg, {"dirty": dirty, "last_uploaded": last_uploaded})
        save_manifest_file(staged_manifest_path, manifest)
        if any_uploaded:
            # Merge with remote manifest before writing so concurrent other-host shards stay intact.
            remote = drive.read_manifest()
            r_hosts = remote.setdefault("hosts", {})
            r_hm = r_hosts.setdefault(host, {"host": host, "sessions": 0, "messages": 0, "shards": {}})
            r_shards = r_hm.setdefault("shards", {})
            for month in sorted(by_month.keys()):
                key = f"{host}/{month}"
                if key not in dirty:
                    r_shards[month] = hm["shards"][month]
            _recompute_host_totals(r_hm, now_str)
            remote["version"] = PROTOCOL_VERSION
            remote["store_id"] = remote.get("store_id") or manifest["store_id"]
            remote["updated_at"] = now_str
            drive.write_manifest(remote)
            manifest["store_id"] = remote["store_id"]
            save_manifest_file(cfg.manifest_cache_path, remote)
            save_manifest_file(staged_manifest_path, merge_dirty_into_manifest(cfg, remote))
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
                        t_u0 = time.monotonic()
                        res = drive.upload_shard(
                            host, month, upload_src, existing_file_id=existing_id
                        )
                        t_u = time.monotonic() - t_u0
                        file_id = res["id"]
                        if res.get("md5Checksum"):
                            md5 = res["md5Checksum"]
                        uploaded_count += 1
                        uploaded_bytes += size_bytes
                        mb = size_bytes / (1024 * 1024)
                        sys.stderr.write(
                            f"[shuttle-search-colab] uploaded {host}/{month}.sqlite "
                            f"({mb:.1f} MB in {t_u:.1f}s, {mb / max(0.01, t_u):.1f} MB/s)\n"
                        )
                        sys.stderr.flush()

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
        "store_id": remote_manifest.get("store_id", ""),
        "uploaded_shards": uploaded_count,
        "skipped_shards": skipped_count,
        "pruned_shards": pruned_count,
        "uploaded_bytes": uploaded_bytes,
        "updated_at": now_str,
    }


def _write_push_state_checkpoint(
    push_state_path: Path,
    target: str,
    store_id: str,
    file_states: dict[str, dict[str, Any]],
) -> None:
    """Merge backfilled file watermarks into Shuttle's transcript-push-state.json."""
    doc: dict[str, Any] = {"version": PROTOCOL_VERSION, "store_ids": {}, "targets": {}}
    if push_state_path.exists():
        try:
            loaded = json.loads(push_state_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                doc = loaded
        except Exception:
            pass
    doc.setdefault("version", PROTOCOL_VERSION)
    store_ids = doc.setdefault("store_ids", {})
    if store_id:
        store_ids[target] = store_id
    targets = doc.setdefault("targets", {})
    targets[target] = file_states
    save_manifest_file(push_state_path, doc)


def sync_from_local_index(
    cfg: PluginConfig,
    drive: DriveClientProtocol,
    index_path: Path,
    host: str,
    *,
    write_push_state: Path | None = None,
    push_target: str = "colab",
    populate_staging: bool = True,
) -> dict[str, Any]:
    """Stream a host's transcript-index.sqlite into monthly Protocol v1 shards and sync to Drive."""
    validate_host_segment(host)
    if not index_path.exists():
        raise FileNotFoundError(f"local transcript index not found: {index_path}")

    with tempfile.TemporaryDirectory(prefix="shuttle-colab-build-") as tmp_dir:
        tmp_store = Path(tmp_dir)
        now_str = utc_now_rfc3339()

        src = sqlite3.connect(sqlite_ro_uri(index_path, immutable=False), uri=True, timeout=10.0)
        try:
            # Inspect available columns on files so minimal test fixtures also work.
            cols = {r[1] for r in src.execute("PRAGMA table_info(files)").fetchall()}
            has_checkpoints = {"identity", "tail", "offset", "line"}.issubset(cols)
            if has_checkpoints:
                file_sql = (
                    "SELECT f.id, f.path, f.harness, f.session, f.project, "
                    "f.identity, f.tail, f.offset, f.line, "
                    "coalesce((SELECT min(timestamp) FROM messages m WHERE m.file_id=f.id AND m.timestamp!=''), '') "
                    "FROM files f WHERE f.session != ''"
                )
            else:
                file_sql = (
                    "SELECT f.id, f.path, f.harness, f.session, f.project, "
                    "'', '', 0, 0, "
                    "coalesce((SELECT min(timestamp) FROM messages m WHERE m.file_id=f.id AND m.timestamp!=''), '') "
                    "FROM files f WHERE f.session != ''"
                )

            by_month: dict[str, list[tuple[Any, ...]]] = {}
            for row in src.execute(file_sql).fetchall():
                month = month_from_timestamp(row[9])
                by_month.setdefault(month, []).append(row)

            manifest = empty_manifest()
            hm: dict[str, Any] = {"host": host, "sessions": 0, "messages": 0, "shards": {}}
            push_file_states: dict[str, dict[str, Any]] = {}

            for month in sorted(by_month.keys()):
                rows_meta = by_month[month]
                rel = shard_rel_path(host, month)
                shard_path = tmp_store / rel
                dst = open_shard_rw(shard_path)
                month_msgs = 0
                try:
                    dst.execute("PRAGMA synchronous=OFF;")
                    dst.execute("BEGIN IMMEDIATE")
                    for file_id, path, harness, session, project, ident, tail, offset, last_line, _ in rows_meta:
                        msg_rows = src.execute(
                            "SELECT line, timestamp, role, text FROM messages WHERE file_id = ? ORDER BY line, id",
                            (file_id,),
                        ).fetchall()
                        if not msg_rows:
                            continue
                        cur = dst.execute(
                            "INSERT INTO files(host, path, harness, session, project, title, subagent, updated_at) "
                            "VALUES(?, ?, ?, ?, ?, '', '', ?)",
                            (host, path, harness, session, project, now_str),
                        )
                        dst_fid = cur.lastrowid
                        line_seq: dict[int, int] = {}
                        batch_rows = []
                        min_ts = ""
                        max_ts = ""
                        for ln, ts, role, text in msg_rows:
                            seq = line_seq.get(ln, 0)
                            line_seq[ln] = seq + 1
                            ts_s = ts or ""
                            if ts_s:
                                if not min_ts or ts_s < min_ts:
                                    min_ts = ts_s
                                if not max_ts or ts_s > max_ts:
                                    max_ts = ts_s
                            batch_rows.append((dst_fid, int(ln), seq, ts_s, role or "", text or ""))
                        dst.executemany(
                            "INSERT INTO messages(file_id, line, seq, timestamp, role, text) VALUES(?, ?, ?, ?, ?, ?)",
                            batch_rows,
                        )
                        dst.execute(
                            "UPDATE files SET messages=?, min_timestamp=?, max_timestamp=?, updated_at=? WHERE id=?",
                            (len(batch_rows), min_ts, max_ts, now_str, dst_fid),
                        )
                        month_msgs += len(batch_rows)
                        if has_checkpoints:
                            push_file_states[path] = {
                                "identity": ident,
                                "tail": tail,
                                "offset": int(offset),
                                "last_line": int(last_line),
                                "session": session,
                                "harness": harness,
                                "project": project,
                                "month": month,
                                "pushed_at": now_str,
                            }

                    dst.execute(
                        "INSERT INTO state(key, value) VALUES('updated_at', ?) "
                        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                        (now_str,),
                    )
                    sessions_cnt, messages_cnt, s_min, s_max = dst.execute(
                        "SELECT count(DISTINCT session), coalesce(sum(messages), 0), "
                        "coalesce(min(CASE WHEN min_timestamp != '' THEN min_timestamp END), ''), "
                        "coalesce(max(CASE WHEN max_timestamp != '' THEN max_timestamp END), '') "
                        "FROM files WHERE session != '' AND messages > 0"
                    ).fetchone()
                    dst.commit()
                except Exception:
                    dst.rollback()
                    raise
                finally:
                    dst.close()

                if int(messages_cnt) == 0:
                    shard_path.unlink(missing_ok=True)
                    continue

                hm["shards"][month] = {
                    "month": month,
                    "file": rel,
                    "sessions": int(sessions_cnt),
                    "messages": int(messages_cnt),
                    "min_timestamp": s_min or "",
                    "max_timestamp": s_max or "",
                    "updated_at": now_str,
                }
                sz_mb = shard_path.stat().st_size / (1024 * 1024)
                sys.stderr.write(
                    f"[shuttle-search-colab] built {host}/{month}.sqlite "
                    f"({sz_mb:.1f} MB, {sessions_cnt} sessions, {messages_cnt} messages)\n"
                )
                sys.stderr.flush()

                if populate_staging:
                    stage_dst = cfg.staging_dir / rel
                    stage_dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(shard_path, stage_dst)
                    try:
                        os.chmod(stage_dst, 0o600)
                    except OSError:
                        pass
        finally:
            src.close()

        _recompute_host_totals(hm, now_str)
        manifest["hosts"][host] = hm
        manifest["updated_at"] = now_str
        save_manifest_file(tmp_store / "manifest.json", manifest)

        result = sync_from_store_dir(cfg, drive, tmp_store, prune=False)
        result["built_shards"] = len(hm["shards"])
        result["host"] = host
        if write_push_state is not None:
            _write_push_state_checkpoint(
                write_push_state,
                push_target,
                result.get("store_id", ""),
                push_file_states,
            )
            result["push_state_written"] = str(write_push_state)
            result["push_state_files"] = len(push_file_states)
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
