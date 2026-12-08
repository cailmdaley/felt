"""Tests for shard builder / Drive refresh jobs (store sync, local index split, raw backup)."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from shuttle_search_colab.config import load_config
from shuttle_search_colab.shard_schema import apply_push_to_shard, save_manifest_file
from shuttle_search_colab.sync_job import (
    backup_raw_transcripts,
    sync_from_local_index,
    sync_from_store_dir,
)
from test_plugin_protocol import FakeDrive


def test_sync_from_store_dir_dedup_and_prune(tmp_path: Path):
    store = tmp_path / "store"
    s1 = store / "shards" / "host-a" / "2026-11.sqlite"
    summary, _, _, _ = apply_push_to_shard(
        s1,
        "host-a",
        "2026-11-20T10:00:00Z",
        [
            {
                "mode": "replace",
                "path": "/a.jsonl",
                "session": "sess-1",
                "harness": "claude",
                "project": "/p",
                "messages": [
                    {"line": 1, "seq": 0, "timestamp": "2026-11-20T10:00:00Z", "role": "user", "text": "hello world"}
                ],
            }
        ],
        [],
    )
    manifest = {
        "version": 1,
        "updated_at": "2026-11-20T10:00:00Z",
        "hosts": {
            "host-a": {
                "host": "host-a",
                "sessions": 1,
                "messages": 1,
                "updated_at": "2026-11-20T10:00:00Z",
                "shards": {
                    "2026-11": {
                        "month": "2026-11",
                        "file": "shards/host-a/2026-11.sqlite",
                        **summary,
                    }
                },
            }
        },
    }
    save_manifest_file(store / "manifest.json", manifest)

    drive = FakeDrive(tmp_path / "drive")
    cfg = load_config({"cache_dir": str(tmp_path / "cache"), "drive_quota_project": "proj"})

    # First sync uploads the shard.
    r1 = sync_from_store_dir(cfg, drive, store)
    assert r1["uploaded_shards"] == 1
    assert r1["skipped_shards"] == 0

    # Second sync with identical MD5 skips upload completely.
    r2 = sync_from_store_dir(cfg, drive, store)
    assert r2["uploaded_shards"] == 0
    assert r2["skipped_shards"] == 1

    # Removing the shard from local manifest with prune=True deletes it from Drive.
    manifest["hosts"] = {}
    save_manifest_file(store / "manifest.json", manifest)
    r3 = sync_from_store_dir(cfg, drive, store, prune=True)
    assert r3["pruned_shards"] == 1
    assert len(drive.deleted) == 1


def test_sync_from_local_index_splits_by_month(tmp_path: Path):
    idx = tmp_path / "transcript-index.sqlite"
    conn = sqlite3.connect(str(idx))
    conn.executescript(
        """
        CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT, harness TEXT, identity TEXT, offset INTEGER, line INTEGER, tail TEXT, session TEXT, project TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, file_id INTEGER, line INTEGER, timestamp TEXT, role TEXT, text TEXT);
        INSERT INTO files VALUES (1, '/p/s1.jsonl', 'claude', '1:10', 120, 1, 'tail1', 'sess-oct', '/work/a');
        INSERT INTO files VALUES (2, '/p/s2.jsonl', 'codex', '1:20', 240, 1, 'tail2', 'sess-nov', '/work/b');
        INSERT INTO messages VALUES (1, 1, 1, '2026-10-05T12:00:00Z', 'user', 'october note');
        INSERT INTO messages VALUES (2, 2, 1, '2026-11-05T12:00:00Z', 'user', 'november note');
        """
    )
    conn.commit()
    conn.close()

    drive = FakeDrive(tmp_path / "drive")
    push_state = tmp_path / "transcript-push-state.json"
    cfg = load_config({"cache_dir": str(tmp_path / "cache"), "drive_quota_project": "proj"})
    res = sync_from_local_index(
        cfg, drive, idx, host="laptop-1", write_push_state=push_state, push_target="colab"
    )
    assert res["built_shards"] == 2
    assert res["uploaded_shards"] == 2
    assert res["push_state_files"] == 2
    assert sorted(drive.manifest["hosts"]["laptop-1"]["shards"].keys()) == ["2026-10", "2026-11"]
    import json
    ps = json.loads(push_state.read_text(encoding="utf-8"))
    assert ps["store_ids"]["colab"] == res["store_id"]
    assert ps["targets"]["colab"]["/p/s1.jsonl"]["month"] == "2026-10"
    assert ps["targets"]["colab"]["/p/s2.jsonl"]["offset"] == 240
    # Staging shards should also be populated so incremental push avoids re-downloading.
    assert (cfg.staging_dir / "shards" / "laptop-1" / "2026-11.sqlite").exists()


def test_backup_raw_transcripts_skips_unchanged(tmp_path: Path):
    src = tmp_path / "raw"
    (src / "proj").mkdir(parents=True)
    (src / "proj" / "s1.jsonl").write_text('{"role":"user","text":"hi"}\n', encoding="utf-8")

    drive = FakeDrive(tmp_path / "drive")
    cfg = load_config({"cache_dir": str(tmp_path / "cache"), "drive_quota_project": "proj"})

    r1 = backup_raw_transcripts(cfg, drive, src, host="laptop-1")
    assert r1["uploaded_files"] == 1
    assert r1["skipped_files"] == 0

    r2 = backup_raw_transcripts(cfg, drive, src, host="laptop-1")
    assert r2["uploaded_files"] == 0
    assert r2["skipped_files"] == 1


def test_sync_from_wal_mode_store_captures_uncheckpointed_rows(tmp_path: Path):
    from shuttle_search_colab.shard_schema import SHARD_SCHEMA

    store = tmp_path / "wal_store"
    shard = store / "shards" / "host-w" / "2026-12.sqlite"
    shard.parent.mkdir(parents=True)
    # Open a WAL-mode DB and hold a reader transaction open so writes stay in -wal!
    writer = sqlite3.connect(str(shard))
    writer.execute("PRAGMA journal_mode=WAL;")
    writer.executescript(SHARD_SCHEMA)
    writer.commit()

    reader = sqlite3.connect(str(shard))
    reader.execute("BEGIN")
    reader.execute("SELECT count(*) FROM files").fetchall()

    writer.execute(
        "INSERT INTO files(host, path, harness, session, project, messages) VALUES('host-w','/w.jsonl','claude','wal-sess','/p',1)"
    )
    writer.execute(
        "INSERT INTO messages(file_id, line, seq, timestamp, role, text) VALUES(1, 1, 0, '2026-12-03T10:00:00Z', 'user', 'wal_only_secret_token')"
    )
    writer.commit()

    assert Path(str(shard) + "-wal").stat().st_size > 0
    save_manifest_file(
        store / "manifest.json",
        {
            "version": 1,
            "hosts": {
                "host-w": {
                    "host": "host-w",
                    "sessions": 1,
                    "messages": 1,
                    "shards": {
                        "2026-12": {
                            "month": "2026-12",
                            "file": "shards/host-w/2026-12.sqlite",
                            "sessions": 1,
                            "messages": 1,
                        }
                    },
                }
            },
        },
    )

    drive = FakeDrive(tmp_path / "drive")
    cfg = load_config({"cache_dir": str(tmp_path / "cache"), "drive_quota_project": "proj"})
    try:
        res = sync_from_store_dir(cfg, drive, store)
        assert res["uploaded_shards"] == 1
        fid = drive.manifest["hosts"]["host-w"]["shards"]["2026-12"]["drive_file_id"]
        # Uploaded Drive copy must contain the WAL row when opened immutable!
        check = sqlite3.connect(f"file:{drive.files[fid]}?mode=ro&immutable=1", uri=True)
        rows = check.execute("SELECT text FROM messages").fetchall()
        check.close()
        assert rows == [("wal_only_secret_token",)]
    finally:
        reader.close()
        writer.close()


def test_throttled_pushes_reach_search_through_the_flush_not_the_query(tmp_path: Path):
    from shuttle_search_colab.cli import handle_push, handle_search
    from shuttle_search_colab.colab_runtime import ColabRuntimeManager
    from shuttle_search_colab.sync_job import flush_dirty_shards
    from test_plugin_protocol import InProcessColabRunner

    drive = FakeDrive(tmp_path / "drive")
    runner = InProcessColabRunner(drive, tmp_path / "vm")
    opts = {
        "cache_dir": str(tmp_path / "cache"),
        "drive_mode": "api",
        "drive_quota_project": "proj",
        "drive_upload_min_interval_seconds": 1800,
        "idle_timeout_seconds": 0,
    }
    cfg = load_config(opts)

    # Three consecutive pushes coalesce locally with ZERO Drive shard uploads!
    for line in (1, 2, 3):
        handle_push(
            {
                "protocol": 1,
                "host": "cluster-x",
                "sent_at": "2026-12-04T10:00:00Z",
                "files": [
                    {
                        "mode": "append",
                        "path": "/home/u/.claude/s.jsonl",
                        "session": "cccc3333-0000-4000-8000-000000000003",
                        "harness": "claude",
                        "project": "/work/x",
                        "month": "2026-12",
                        "messages": [
                            {
                                "line": line,
                                "seq": 0,
                                "timestamp": f"2026-12-04T10:0{line}:00Z",
                                "role": "user",
                                "text": f"throttled_batch_msg_{line}",
                            }
                        ],
                    }
                ],
                "config": opts,
            },
            drive_factory=lambda _: drive,
        )
    assert drive.uploads == 0

    search = lambda: handle_search(
        {"protocol": 1, "query": "throttled_batch_msg_3", "limit": 5, "config": opts},
        drive_factory=lambda _: drive,
        runtime_factory=lambda c: ColabRuntimeManager(c, runner=runner, spawn_reaper=False),
    )

    # A search never uploads: it reads what Drive holds, while its scope
    # already shows the staged pushes.
    res = search()
    assert drive.uploads == 0
    assert res["hits"] == []
    assert res["scope"]["hosts"][0]["host"] == "cluster-x"

    # The flush timer's upload makes all three messages searchable.
    flushed = flush_dirty_shards(cfg, drive)
    assert flushed["flushed_shards"] == 1
    res = search()
    assert drive.uploads == 1
    assert len(res["hits"]) == 1
    assert "throttled_batch_msg_3" in res["hits"][0]["snippet"]


