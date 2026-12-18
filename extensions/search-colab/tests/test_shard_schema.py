"""Tests for Protocol v1 shard SQLite FTS5 schema, ingest, pruning, and search."""

from __future__ import annotations

from pathlib import Path
import sqlite3

from shuttle_search_colab.kernel_worker import KERNEL_WORKER_SOURCE
from shuttle_search_colab.shard_schema import (
    apply_push_to_shard,
    literal_query,
    month_from_timestamp,
    prune_shards,
    sqlite_ro_uri,
)


def _load_kernel_worker() -> dict:
    ns: dict = {}
    exec(KERNEL_WORKER_SOURCE, ns)
    return ns


def test_literal_query_and_agent_key():
    worker = _load_kernel_worker()
    worker_literal = worker["_shuttle_literal_query"]
    worker_agent_key = worker["_shuttle_agent_key"]
    cases = [
        ("socket timeout", '"socket timeout" OR ("socket" AND "timeout")'),
        ('foo_bar "baz" ---', '"foo_bar ""baz""" OR ("foo_bar" AND """baz""")'),
        ("   ...   ", ""),
        (
            "seminar tuesday OR wednesday OR thursday room",
            '"seminar" AND ("tuesday" OR "wednesday" OR "thursday") AND "room"',
        ),
        ("OR bureau OR", '"bureau"'),
        ("tuesday or friday", '"tuesday or friday" OR ("tuesday" AND "or" AND "friday")'),
    ]
    for query, expected in cases:
        assert literal_query(query) == expected
        assert worker_literal(query) == expected
    assert worker_agent_key("/a/b/session.jsonl") == ""
    assert worker_agent_key("/a/subagents/agent-aslide7-rebuild-b75db097fa97b60c.jsonl") == "b75db097"
    assert month_from_timestamp("2026-11-15T10:00:00Z") == "2026-11"
    assert month_from_timestamp("") == "undated"


def test_idempotent_push_replace_append_delete_and_search(tmp_path: Path):
    shard = tmp_path / "shards" / "host-a" / "2026-11.sqlite"
    files = [
        {
            "mode": "replace",
            "path": "/home/u/.claude/projects/p/11111111-aaaa-4bbb-8ccc-111111111111.jsonl",
            "session": "11111111-aaaa-4bbb-8ccc-111111111111",
            "harness": "claude",
            "project": "/work/felt",
            "title": "Socket timeout fix",
            "subagent": "",
            "messages": [
                {
                    "line": 1,
                    "seq": 0,
                    "timestamp": "2026-11-20T10:00:00Z",
                    "role": "user",
                    "text": "Investigate socket timeout recovery path",
                },
                {
                    "line": 2,
                    "seq": 0,
                    "timestamp": "2026-11-20T10:01:00Z",
                    "role": "assistant",
                    "text": "[external_agent_tool_result] socket timeout socket timeout socket timeout",
                },
            ],
        },
        {
            "mode": "replace",
            "path": "/home/u/.claude/projects/p/subagents/agent-helper-abcdef123456.jsonl",
            "session": "11111111-aaaa-4bbb-8ccc-111111111111",
            "harness": "claude",
            "project": "/work/felt",
            "title": "",
            "subagent": "helper",
            "messages": [
                {
                    "line": 1,
                    "seq": 0,
                    "timestamp": "2026-11-20T10:02:00Z",
                    "role": "assistant",
                    "text": "subagent saw socket timeout in logs",
                }
            ],
        },
    ]
    summary, acc_f, acc_m, del_f = apply_push_to_shard(shard, "host-a", "2026-11-20T12:00:00Z", files, [])
    assert (acc_f, acc_m, del_f) == (2, 3, 0)
    assert summary["sessions"] == 1
    assert summary["messages"] == 3

    # Re-applying the exact same append batch is idempotent (no duplicate rows).
    append_files = [dict(files[0], mode="append")]
    summary2, _, _, _ = apply_push_to_shard(shard, "host-a", "2026-11-20T12:05:00Z", append_files, [])
    assert summary2["messages"] == 3

    worker = _load_kernel_worker()
    query_shard = worker["_shuttle_query_shard"]
    merge_hits = worker["_shuttle_merge_hits"]
    conn = sqlite3.connect(sqlite_ro_uri(shard, immutable=True), uri=True, timeout=10.0)
    conn.execute("PRAGMA query_only=ON;")
    try:
        match = worker["_shuttle_literal_query"]("socket timeout")
        # Grouped by session: main-thread message is preferred over /subagents/, matches=3.
        grouped = query_shard(conn, "host-a", match, {"limit": 10, "per_message": False}, 10)
        hits = merge_hits(grouped, per_message=False, limit=10)
        assert len(hits) == 1
        assert hits[0]["matches"] == 3
        assert "/subagents/" not in hits[0]["path"]
        assert "«socket" in hits[0]["snippet"]
        assert hits[0]["role"] == "user"

        # Per-message mode detects the external_agent_tool_result envelope role.
        per_msg = query_shard(conn, "host-a", match, {"limit": 10, "per_message": True}, 10)
        pm_hits = merge_hits(per_msg, per_message=True, limit=10)
        assert len(pm_hits) == 3
        roles = {h["role"] for h in pm_hits}
        assert "tool_result" in roles
    finally:
        conn.close()

    # Delete removes the subagent file cleanly.
    summary3, _, _, del_f3 = apply_push_to_shard(
        shard,
        "host-a",
        "2026-11-20T12:10:00Z",
        [],
        [{"path": files[1]["path"], "month": "2026-11"}],
    )
    assert del_f3 == 1
    assert summary3["messages"] == 2


def test_prune_shards_by_host_and_since():
    manifest = {
        "version": 1,
        "hosts": {
            "host-a": {
                "host": "host-a",
                "shards": {
                    "2026-09": {
                        "month": "2026-09",
                        "file": "shards/host-a/2026-09.sqlite",
                        "messages": 50,
                        "max_timestamp": "2026-09-30T23:59:00Z",
                    },
                    "2026-11": {
                        "month": "2026-11",
                        "file": "shards/host-a/2026-11.sqlite",
                        "messages": 100,
                        "max_timestamp": "2026-11-28T10:00:00Z",
                    },
                },
            },
            "host-b": {
                "host": "host-b",
                "shards": {
                    "2026-11": {
                        "month": "2026-11",
                        "file": "shards/host-b/2026-11.sqlite",
                        "messages": 20,
                        "max_timestamp": "2026-11-29T10:00:00Z",
                    }
                },
            },
        },
    }
    all_since = prune_shards(manifest, hosts_filter=None, since="2026-11-01T00:00:00Z")
    assert [(s["host"], s["month"]) for s in all_since] == [("host-a", "2026-11"), ("host-b", "2026-11")]

    only_a = prune_shards(manifest, hosts_filter=["host-a"], since="")
    assert [(s["host"], s["month"]) for s in only_a] == [("host-a", "2026-09"), ("host-a", "2026-11")]
