"""CLI entrypoint for shuttle-search-colab (Protocol v1 exec plugin + operator commands)."""

from __future__ import annotations

import argparse
import copy
import dataclasses
import json
import os
import socket
import sys
from pathlib import Path
from typing import Any

from . import PROTOCOL_VERSION
from .colab_runtime import ColabCLIRunner, ColabRuntimeManager
from .config import PluginConfig, load_config
from .drive_client import DriveClient, DriveClientProtocol
from .kernel_bridge import HeldKernel
from .shard_schema import literal_query, prune_shards, scope_from_manifest
from .sync_job import (
    apply_push_batch,
    backup_raw_transcripts,
    flush_dirty_shards,
    load_cached_or_remote_manifest,
    merge_dirty_into_manifest,
    sync_from_local_index,
    sync_from_store_dir,
)


def _read_stdin_json() -> dict[str, Any]:
    raw = sys.stdin.read().strip()
    if not raw:
        return {}
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("stdin payload must be a JSON object")
    return data


def _write_json(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle_scope(
    req: dict[str, Any],
    *,
    drive_factory=DriveClient,
    runtime_factory=ColabRuntimeManager,
) -> dict[str, Any]:
    cfg = load_config(req.get("config"))
    drive: DriveClientProtocol = drive_factory(cfg)
    manifest = load_cached_or_remote_manifest(cfg, drive)
    rt = runtime_factory(cfg).status()
    note = (
        f"colab runtime warm ({rt['session_name']}, idle {int(rt['idle_seconds'])}s/{rt['idle_timeout_seconds']}s)"
        if rt["active"]
        else f"colab runtime cold (spins up on demand via {cfg.drive_mode})"
    )
    return scope_from_manifest(
        manifest,
        backend_name=cfg.backend_name,
        local_host=req.get("local_host", ""),
        note=note,
    )


def handle_search(
    req: dict[str, Any],
    *,
    drive_factory=DriveClient,
    runtime_factory=ColabRuntimeManager,
) -> dict[str, Any]:
    cfg = load_config(req.get("config"))
    drive: DriveClientProtocol = drive_factory(cfg)
    # Search reads what Drive holds; pushes staged since the last upload reach
    # it on the next push-time upload or flush timer, never inside a query.
    manifest = load_cached_or_remote_manifest(cfg, drive, overlay_dirty=False)
    scope = scope_from_manifest(
        merge_dirty_into_manifest(cfg, copy.deepcopy(manifest)),
        backend_name=cfg.backend_name,
        local_host=req.get("local_host", ""),
    )

    limit = int(req.get("limit") or 20)
    if limit < 1:
        raise ValueError("limit must be positive")

    query = (req.get("query") or "").strip()
    if not literal_query(query):
        return {
            "protocol": PROTOCOL_VERSION,
            "scope": scope,
            "hits": [],
            "errors": [],
        }

    shards = prune_shards(manifest, req.get("hosts"), req.get("since", ""))
    if not shards:
        scope["note"] = "no shards matched host/since filter"
        return {
            "protocol": PROTOCOL_VERSION,
            "scope": scope,
            "hits": [],
            "errors": [],
        }

    mgr = runtime_factory(cfg)
    # Strip plugin config before sending the search request into the Colab kernel.
    clean_req = {k: v for k, v in req.items() if k != "config"}
    result, meta = mgr.execute_op("search", clean_req, shards, drive)

    timing = result.get("timing") or {}
    if meta.get("cold_start") or timing.get("shards_downloaded"):
        # This query fetched what it needed; fetch the rest for the next one.
        mgr.spawn_prefetch()
    mode_tag = "cold" if meta.get("cold_start") else "warm"
    scope["note"] = (
        f"colab {mode_tag} ({meta.get('wall_s', 0):.2f}s wall, "
        f"{timing.get('shards_queried', len(shards))} shards, "
        f"{timing.get('shards_downloaded', 0)} fetched)"
    )
    return {
        "protocol": PROTOCOL_VERSION,
        "scope": scope,
        "hits": result.get("hits") or [],
        "errors": result.get("errors") or [],
    }


def handle_push(
    req: dict[str, Any],
    *,
    drive_factory=DriveClient,
    runtime_factory=ColabRuntimeManager,
) -> dict[str, Any]:
    cfg = load_config(req.get("config"))
    drive: DriveClientProtocol = drive_factory(cfg)
    ack = apply_push_batch(cfg, drive, req)
    if ack.get("uploaded_shards"):
        runtime_factory(cfg).spawn_prefetch()
    return ack


def handle_prefetch(
    req: dict[str, Any],
    *,
    drive_factory=DriveClient,
    runtime_factory=ColabRuntimeManager,
) -> dict[str, Any]:
    """Bring a warm runtime's shard cache up to date with Drive; never boots one."""
    cfg = load_config(req.get("config"))
    drive: DriveClientProtocol = drive_factory(cfg)
    shards = prune_shards(load_cached_or_remote_manifest(cfg, drive, overlay_dirty=False), None, "")
    return runtime_factory(cfg).prefetch(shards, drive)


def handle_show(
    req: dict[str, Any],
    *,
    drive_factory=DriveClient,
    runtime_factory=ColabRuntimeManager,
) -> dict[str, Any]:
    prefix = (req.get("session") or "").strip()
    if not prefix:
        raise ValueError("session prefix is required")
    cfg = load_config(req.get("config"))
    drive: DriveClientProtocol = drive_factory(cfg)
    manifest = load_cached_or_remote_manifest(cfg, drive)
    req_host = (req.get("host") or "").strip()
    shards = prune_shards(manifest, [req_host] if req_host else None, "")
    if not shards:
        raise RuntimeError(f"no indexed shards available for session {prefix!r}")
    needed_keys = {f"{s['host']}/{s['month']}" for s in shards}
    flushed = flush_dirty_shards(cfg, drive, only_keys=needed_keys)
    if flushed.get("flushed_shards"):
        manifest = load_cached_or_remote_manifest(cfg, drive, force_refresh=True)
        shards = prune_shards(manifest, [req_host] if req_host else None, "")
    mgr = runtime_factory(cfg)
    clean_req = {k: v for k, v in req.items() if k != "config"}
    result, _ = mgr.execute_op("show", clean_req, shards, drive)
    return {
        "protocol": PROTOCOL_VERSION,
        "file": result["file"],
        "messages": result.get("messages") or [],
    }


def _cmd_doctor(cfg: PluginConfig) -> dict[str, Any]:
    checks: dict[str, Any] = {
        "config": {
            "auth_provider": cfg.auth_provider,
            "drive_mode": cfg.drive_mode,
            "drive_folder": cfg.drive_folder,
            "drive_quota_project": cfg.drive_quota_project,
            "session_name": cfg.session_name,
            "high_mem": cfg.high_mem,
            "idle_timeout_seconds": cfg.idle_timeout_seconds,
            "cache_dir": str(cfg.cache_path),
        }
    }
    runner = ColabCLIRunner()
    usage = runner.run([cfg.colab_bin, "--auth", cfg.auth_provider, "usage"], timeout=30.0)
    checks["colab_usage"] = {
        "ok": usage.returncode == 0,
        "output": (usage.stdout or usage.stderr).strip(),
    }
    if cfg.drive_mode == "api":
        try:
            about = DriveClient(cfg).about()
            checks["drive_api"] = {"ok": True, "about": about}
        except Exception as exc:
            checks["drive_api"] = {"ok": False, "error": str(exc)}
    checks["runtime"] = ColabRuntimeManager(cfg).status()
    return checks


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="shuttle-search-colab",
        description="Opt-in Google Colab + Drive transcript search backend for Shuttle (Protocol v1)",
    )
    sub = parser.add_subparsers(dest="verb", required=True)

    # Protocol v1 verbs (stdin JSON -> stdout JSON)
    sub.add_parser("search", help="Protocol v1: run search request from stdin JSON")
    sub.add_parser("push", help="Protocol v1: ingest PushBatch from stdin JSON")
    sub.add_parser("scope", help="Protocol v1: report fleet scope from Drive manifest")
    sub.add_parser("show", help="Protocol v1: read a session's indexed messages")

    # Operator verbs
    sub.add_parser("status", help="Show warm Colab runtime state and idle countdown")
    sub.add_parser("stop", help="Immediately stop the warm Colab runtime")
    sub.add_parser("doctor", help="Check Colab auth, compute units, Drive API, and runtime status")
    sub.add_parser("prefetch", help="Fetch every Drive shard a warm runtime lacks (never boots one)")

    p_sync = sub.add_parser("sync-shards", help="Build/sync index shards to Google Drive")
    p_sync.add_argument("--from-store", type=Path, help="Sync from a Shuttle sharded store directory")
    p_sync.add_argument("--from-local-index", type=Path, help="Build shards from local transcript-index.sqlite")
    p_sync.add_argument("--host", default="", help="Host name (for --from-local-index or --backup-raw)")
    p_sync.add_argument("--prune", action="store_true", help="Delete Drive shards missing from --from-store")
    p_sync.add_argument("--backup-raw", type=Path, help="Also cold-backup raw JSONL transcripts under this dir")
    p_sync.add_argument("--flush-dirty", action="store_true", help="Upload locally staged dirty shards to Drive")
    p_sync.add_argument("--drive-folder", default="", help="Override Drive root folder name")
    p_sync.add_argument("--quota-project", default="", help="Override GCP quota project for Drive API")
    p_sync.add_argument(
        "--write-push-state",
        type=Path,
        help="Seed Shuttle's transcript-push-state.json after --from-local-index so incremental push skips backfilled rows",
    )
    p_sync.add_argument("--target", default="colab", help="Push target key for --write-push-state (default: colab)")

    p_reap = sub.add_parser("_reaper", help=argparse.SUPPRESS)
    p_reap.add_argument("--cache-dir", required=True)
    p_reap.add_argument("--session", required=True)
    p_reap.add_argument("--colab-bin", default="colab")
    p_reap.add_argument("--auth", default="oauth2")
    p_reap.add_argument("--idle-timeout", type=int, required=True)
    p_reap.add_argument("--max-runtime", type=int, required=True)

    args = parser.parse_args(argv)

    try:
        if args.verb == "search":
            _write_json(handle_search(_read_stdin_json()))
            return 0
        if args.verb == "push":
            _write_json(handle_push(_read_stdin_json()))
            return 0
        if args.verb == "scope":
            _write_json(handle_scope(_read_stdin_json()))
            return 0
        if args.verb == "show":
            _write_json(handle_show(_read_stdin_json()))
            return 0
        if args.verb == "prefetch":
            _write_json(handle_prefetch(_read_stdin_json()))
            return 0
        if args.verb == "status":
            cfg = load_config()
            _write_json(ColabRuntimeManager(cfg).status())
            return 0
        if args.verb == "stop":
            cfg = load_config()
            _write_json(ColabRuntimeManager(cfg).stop())
            return 0
        if args.verb == "doctor":
            cfg = load_config()
            _write_json(_cmd_doctor(cfg))
            return 0
        if args.verb == "sync-shards":
            overrides: dict[str, Any] = {}
            if args.drive_folder:
                overrides["drive_folder"] = args.drive_folder
            if args.quota_project:
                overrides["drive_quota_project"] = args.quota_project
            cfg = load_config(overrides)
            drive = DriveClient(cfg)
            host = args.host.strip() or os.environ.get("SHUTTLE_HOST", "").strip() or socket.gethostname().split(".")[0]
            out: dict[str, Any] = {}
            if args.from_store:
                out["store_sync"] = sync_from_store_dir(cfg, drive, args.from_store, prune=args.prune)
            elif args.from_local_index:
                out["local_index_sync"] = sync_from_local_index(
                    cfg,
                    drive,
                    args.from_local_index,
                    host,
                    write_push_state=args.write_push_state,
                    push_target=args.target,
                )
            if args.backup_raw:
                out["raw_backup"] = backup_raw_transcripts(cfg, drive, args.backup_raw, host)
            if args.flush_dirty:
                out["flush_dirty"] = flush_dirty_shards(cfg, drive)
                if out["flush_dirty"].get("flushed_shards"):
                    # Inline, not spawned: a timer's oneshot unit kills what it leaves behind.
                    out["prefetch"] = handle_prefetch({"config": dataclasses.asdict(cfg)}, drive_factory=lambda _cfg: drive)
            if not out:
                parser.error("sync-shards requires --from-store, --from-local-index, --flush-dirty, and/or --backup-raw")
            _write_json(out)
            return 0
        if args.verb == "_reaper":
            cfg = load_config(
                {
                    "cache_dir": args.cache_dir,
                    "session_name": args.session,
                    "colab_bin": args.colab_bin,
                    "auth_provider": args.auth,
                    "idle_timeout_seconds": args.idle_timeout,
                    "max_runtime_seconds": args.max_runtime,
                }
            )
            try:
                kernel = HeldKernel(cfg)
            except Exception as exc:
                sys.stderr.write(f"shuttle-search-colab keeper: no held kernel ({exc}); queries use colab exec\n")
                kernel = None

            ColabRuntimeManager(cfg, spawn_reaper=False).run_reaper_loop(kernel=kernel)
            # The kernel connection's websocket threads would otherwise keep the keeper alive.
            os._exit(0)
    except Exception as exc:
        sys.stderr.write(f"shuttle-search-colab {args.verb}: {exc}\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
