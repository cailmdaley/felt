"""Protocol v1 sharded SQLite FTS5 schema, ingest, pruning, search, and show.

Matches Shuttle's built-in ``internal/transcriptsearch/store.go`` byte-for-byte
on SQLite schema, manifest structure, FTS5 literal query tokenization, BM25
role weighting, session grouping, and show resolution.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import re
import sqlite3
import tempfile
import urllib.parse
from pathlib import Path
from typing import Any

from . import PROTOCOL_VERSION

SHARD_SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
 id INTEGER PRIMARY KEY,
 host TEXT NOT NULL,
 path TEXT NOT NULL UNIQUE,
 harness TEXT NOT NULL,
 session TEXT NOT NULL,
 project TEXT NOT NULL,
 title TEXT NOT NULL DEFAULT '',
 subagent TEXT NOT NULL DEFAULT '',
 messages INTEGER NOT NULL DEFAULT 0,
 min_timestamp TEXT NOT NULL DEFAULT '',
 max_timestamp TEXT NOT NULL DEFAULT '',
 updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS messages (
 id INTEGER PRIMARY KEY,
 file_id INTEGER NOT NULL,
 line INTEGER NOT NULL,
 seq INTEGER NOT NULL DEFAULT 0,
 timestamp TEXT NOT NULL,
 role TEXT NOT NULL,
 text TEXT NOT NULL,
 UNIQUE(file_id, line, seq)
);
CREATE INDEX IF NOT EXISTS messages_file ON messages(file_id);
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
 text,
 content='messages',
 content_rowid='id',
 tokenize="unicode61 remove_diacritics 2 tokenchars '_'"
);
CREATE TRIGGER IF NOT EXISTS messages_insert AFTER INSERT ON messages BEGIN
 INSERT INTO search(rowid, text) VALUES(new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_delete AFTER DELETE ON messages BEGIN
 INSERT INTO search(search, rowid, text) VALUES('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_update AFTER UPDATE ON messages BEGIN
 INSERT INTO search(search, rowid, text) VALUES('delete', old.id, old.text);
 INSERT INTO search(rowid, text) VALUES(new.id, new.text);
END;
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
PRAGMA user_version=1;
"""

_VALID_HOST_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$")
_VALID_MONTH_RE = re.compile(r"^([0-9]{4}-[0-9]{2}|undated)$")


def utc_now_rfc3339() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def validate_host_segment(host: str) -> None:
    if not _VALID_HOST_RE.match(host) or ".." in host:
        raise ValueError(f"invalid host segment {host!r}")


def validate_month_key(month: str) -> None:
    if not _VALID_MONTH_RE.match(month):
        raise ValueError(f"invalid shard month {month!r} (want YYYY-MM or undated)")


def month_from_timestamp(ts: str) -> str:
    s = (ts or "").strip()
    if not s:
        return "undated"
    try:
        dt = _dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is not None:
            dt = dt.astimezone(_dt.timezone.utc)
        return dt.strftime("%Y-%m")
    except ValueError:
        pass
    if len(s) >= 7 and _VALID_MONTH_RE.match(s[:7]):
        return s[:7]
    return "undated"


def parse_rfc3339(ts: str) -> _dt.datetime | None:
    s = (ts or "").strip()
    if not s:
        return None
    try:
        dt = _dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_dt.timezone.utc)
        return dt.astimezone(_dt.timezone.utc)
    except ValueError:
        return None


def is_subagent_path(path: str) -> bool:
    return "/subagents/" in path.replace("\\", "/")


def agent_key(path: str) -> str:
    if not is_subagent_path(path):
        return ""
    base = os.path.basename(path.replace("\\", "/"))
    if base.startswith("agent-"):
        base = base[len("agent-"):]
    if base.endswith(".jsonl"):
        base = base[:-len(".jsonl")]
    if "-" in base:
        base = base.rsplit("-", 1)[1]
    return base[:8]


def literal_query(query: str) -> str:
    """Quote whitespace-separated terms for FTS5 literal-AND matching. An
    uppercase OR between two terms makes them alternatives; without one, a
    multi-term query also matches the terms as one phrase, which ranks the
    exact sequence first without changing which messages match."""
    groups = []
    joining = False
    for word in (query or "").split():
        if word == "OR":
            joining = bool(groups)
            continue
        if not any(ch.isalnum() or ch == "_" for ch in word):
            continue
        word = word.replace('"', '""')
        if joining:
            groups[-1].append(word)
        else:
            groups.append([word])
        joining = False
    if any(len(g) > 1 for g in groups):
        return " AND ".join(
            '"' + g[0] + '"' if len(g) == 1 else "(" + " OR ".join('"' + w + '"' for w in g) + ")"
            for g in groups
        )
    words = [g[0] for g in groups]
    terms = ['"' + w + '"' for w in words]
    if len(terms) < 2:
        return "".join(terms)
    return '"' + " ".join(words) + '" OR (' + " AND ".join(terms) + ")"


def file_md5(path: Path) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def shard_rel_path(host: str, month: str) -> str:
    return f"shards/{host}/{month}.sqlite"


def open_shard_rw(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    conn = sqlite3.connect(str(path), timeout=10.0)
    conn.execute("PRAGMA busy_timeout=10000;")
    conn.execute("PRAGMA journal_mode=DELETE;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA cache_size=-32768;")
    ver = conn.execute("PRAGMA user_version").fetchone()[0]
    if ver > 1:
        conn.close()
        raise ValueError(f"shard schema version {ver} is newer than this plugin")
    conn.executescript(SHARD_SCHEMA)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return conn


def sqlite_ro_uri(path: Path, *, immutable: bool = True) -> str:
    encoded = urllib.parse.quote(str(path), safe="/:")
    suffix = "mode=ro&immutable=1" if immutable else "mode=ro"
    return f"file:{encoded}?{suffix}"


def open_shard_ro(path: Path) -> sqlite3.Connection:
    if not path.exists():
        raise FileNotFoundError(str(path))
    conn = sqlite3.connect(sqlite_ro_uri(path, immutable=True), uri=True, timeout=10.0)
    conn.execute("PRAGMA query_only=ON;")
    conn.execute("PRAGMA cache_size=-16384;")
    return conn


def empty_manifest() -> dict[str, Any]:
    return {"version": PROTOCOL_VERSION, "updated_at": "", "hosts": {}}


def load_manifest_file(path: Path) -> dict[str, Any]:
    if not path.exists():
        return empty_manifest()
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        return empty_manifest()
    data.setdefault("version", PROTOCOL_VERSION)
    data.setdefault("hosts", {})
    for hm in data["hosts"].values():
        hm.setdefault("shards", {})
    return data


def save_manifest_file(path: Path, manifest: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(manifest, indent=2, sort_keys=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".manifest-", suffix=".json.tmp", dir=str(path.parent))
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(data)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def scope_from_manifest(
    manifest: dict[str, Any],
    backend_name: str,
    local_host: str = "",
    note: str = "",
) -> dict[str, Any]:
    hosts: list[dict[str, Any]] = []
    for host_name in sorted(manifest.get("hosts", {}).keys()):
        hm = manifest["hosts"][host_name]
        entry: dict[str, Any] = {
            "host": hm.get("host", host_name),
            "sessions": int(hm.get("sessions", 0)),
            "messages": int(hm.get("messages", 0)),
        }
        if hm.get("updated_at"):
            entry["updated_at"] = hm["updated_at"]
        if hm.get("stale"):
            entry["stale"] = True
        hosts.append(entry)
    out: dict[str, Any] = {
        "backend": backend_name,
        "kind": "fleet",
        "hosts": hosts,
    }
    if local_host:
        out["local_host"] = local_host
    if note:
        out["note"] = note
    return out


def prune_shards(
    manifest: dict[str, Any],
    hosts_filter: list[str] | None = None,
    since: str = "",
) -> list[dict[str, Any]]:
    """Return manifest shard entries matching host and since filters."""
    allowed_hosts = {h.strip() for h in (hosts_filter or []) if h and h.strip()}
    since_dt = parse_rfc3339(since) if since else None

    targets: list[dict[str, Any]] = []
    for host_name in sorted(manifest.get("hosts", {}).keys()):
        if allowed_hosts and host_name not in allowed_hosts:
            continue
        hm = manifest["hosts"][host_name]
        shards = hm.get("shards", {})
        for month in sorted(shards.keys()):
            sm = shards[month]
            if int(sm.get("messages", 0)) == 0:
                continue
            if since_dt is not None and sm.get("max_timestamp"):
                max_dt = parse_rfc3339(sm["max_timestamp"])
                if max_dt is not None and max_dt < since_dt:
                    continue
            item = dict(sm)
            item["host"] = host_name
            item.setdefault("month", month)
            item.setdefault("file", shard_rel_path(host_name, month))
            targets.append(item)
    return targets


def apply_push_to_shard(
    shard_path: Path,
    host: str,
    now_str: str,
    files: list[dict[str, Any]],
    deletes: list[dict[str, Any]],
) -> tuple[dict[str, Any], int, int, int]:
    """Apply files and deletes atomically to one shard SQLite file."""
    conn = open_shard_rw(shard_path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        acc_files = 0
        acc_msgs = 0
        for f in files:
            path = f["path"]
            mode = f["mode"]
            harness = f.get("harness", "")
            session = f.get("session", "")
            project = f.get("project", "")
            title = f.get("title", "")
            subagent = f.get("subagent", "")

            row = conn.execute("SELECT id FROM files WHERE path = ?", (path,)).fetchone()
            if row is None:
                cur = conn.execute(
                    "INSERT INTO files(host, path, harness, session, project, title, subagent, updated_at) "
                    "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                    (host, path, harness, session, project, title, subagent, now_str),
                )
                file_id = cur.lastrowid
            else:
                file_id = row[0]
                conn.execute(
                    "UPDATE files SET host=?, harness=?, session=?, project=?, "
                    "title=CASE WHEN ?!='' THEN ? ELSE title END, "
                    "subagent=CASE WHEN ?!='' THEN ? ELSE subagent END, "
                    "updated_at=? WHERE id=?",
                    (host, harness, session, project, title, title, subagent, subagent, now_str, file_id),
                )

            if mode == "replace":
                conn.execute("DELETE FROM messages WHERE file_id = ?", (file_id,))

            msgs = f.get("messages") or []
            if msgs:
                conn.executemany(
                    "INSERT INTO messages(file_id, line, seq, timestamp, role, text) "
                    "VALUES(?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(file_id, line, seq) DO UPDATE SET "
                    "timestamp=excluded.timestamp, role=excluded.role, text=excluded.text",
                    [
                        (
                            file_id,
                            int(m["line"]),
                            int(m.get("seq", 0)),
                            m.get("timestamp", ""),
                            m.get("role", ""),
                            m.get("text", ""),
                        )
                        for m in msgs
                    ],
                )
                acc_msgs += len(msgs)

            conn.execute(
                "UPDATE files SET "
                "messages = (SELECT count(*) FROM messages WHERE file_id = ?), "
                "min_timestamp = coalesce((SELECT min(timestamp) FROM messages WHERE file_id = ? AND timestamp != ''), ''), "
                "max_timestamp = coalesce((SELECT max(timestamp) FROM messages WHERE file_id = ? AND timestamp != ''), ''), "
                "updated_at = ? WHERE id = ?",
                (file_id, file_id, file_id, now_str, file_id),
            )
            acc_files += 1

        del_files = 0
        for d in deletes:
            row = conn.execute("SELECT id FROM files WHERE path = ?", (d["path"],)).fetchone()
            if row is None:
                continue
            file_id = row[0]
            conn.execute("DELETE FROM messages WHERE file_id = ?", (file_id,))
            conn.execute("DELETE FROM files WHERE id = ?", (file_id,))
            del_files += 1

        conn.execute(
            "INSERT INTO state(key, value) VALUES('updated_at', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (now_str,),
        )
        sessions, messages, min_ts, max_ts = conn.execute(
            "SELECT count(DISTINCT session), coalesce(sum(messages), 0), "
            "coalesce(min(CASE WHEN min_timestamp != '' THEN min_timestamp END), ''), "
            "coalesce(max(CASE WHEN max_timestamp != '' THEN max_timestamp END), '') "
            "FROM files WHERE session != '' AND messages > 0"
        ).fetchone()
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    summary: dict[str, Any] = {
        "sessions": int(sessions),
        "messages": int(messages),
        "min_timestamp": min_ts or "",
        "max_timestamp": max_ts or "",
        "updated_at": now_str,
    }
    return summary, acc_files, acc_msgs, del_files


# Holds for a message m whose session id starts with one of the ids in the JSON
# array argument; search prints sessions by their first eight characters.
SESSION_MATCH_SQL = (
    "m.file_id IN (SELECT files.id FROM files, json_each(?) AS want "
    "WHERE want.value!='' AND substr(files.session,1,length(want.value))=want.value)"
)


def query_shard_conn(
    conn: sqlite3.Connection,
    host: str,
    match: str,
    req: dict[str, Any],
    limit: int,
) -> list[tuple[dict[str, Any], float]]:
    role_expr = (
        "CASE "
        "WHEN substr(m.text,1,28)='[external_agent_tool_result]' THEN 'tool_result' "
        "WHEN substr(m.text,1,26)='[external_agent_tool_call:' THEN 'tool_call' "
        "ELSE m.role END"
    )
    sql = (
        f"SELECT f.session,f.harness,f.project,f.path,f.title,f.subagent,m.line,m.timestamp,{role_expr} AS role,"
        f"-bm25(search) * CASE WHEN ({role_expr}) IN ('user','assistant') THEN 1.5 ELSE 1.0 END AS score,"
        f"snippet(search,0,'«','»','…',40) AS snippet,m.id AS message_id "
        "FROM search JOIN messages m ON m.id=search.rowid JOIN files f ON f.id=m.file_id "
        "WHERE search MATCH ?"
    )
    args: list[Any] = [match]
    sessions = req.get("sessions") or []
    if sessions:
        sql += f" AND {SESSION_MATCH_SQL}"
        args.append(json.dumps(sessions))
    exclude = req.get("exclude_sessions") or []
    if exclude:
        sql += f" AND NOT {SESSION_MATCH_SQL}"
        args.append(json.dumps(exclude))
    since = req.get("since") or ""
    if since:
        sql += " AND julianday(m.timestamp)>=julianday(?)"
        args.append(since)
    project = req.get("project") or ""
    if project:
        sql += " AND substr(f.project,1,length(?))=?"
        args.extend([project, project])
    harness = req.get("harness") or ""
    if harness:
        sql += " AND f.harness=?"
        args.append(harness)

    per_message = bool(req.get("per_message", False))
    if per_message:
        sql = (
            "SELECT session,harness,project,path,title,subagent,line,timestamp,role,score,snippet,"
            "1 AS matches,score AS session_score FROM (" + sql + ") ORDER BY score DESC,message_id LIMIT ?"
        )
    else:
        sql = (
            "WITH matched AS MATERIALIZED (" + sql + "), ranked AS ("
            "SELECT *, count(*) OVER (PARTITION BY session) AS matches, "
            "max(score) OVER (PARTITION BY session) AS session_score, "
            "row_number() OVER (PARTITION BY session ORDER BY instr(path,'/subagents/')=0 DESC,score DESC,message_id) AS position "
            "FROM matched) "
            "SELECT session,harness,project,path,title,subagent,line,timestamp,role,score,snippet,matches,session_score "
            "FROM ranked WHERE position=1 ORDER BY session_score DESC,message_id LIMIT ?"
        )
    args.append(limit)

    out: list[tuple[dict[str, Any], float]] = []
    for row in conn.execute(sql, args):
        hit: dict[str, Any] = {
            "host": host,
            "session": row[0],
            "harness": row[1],
            "project": row[2],
            "path": row[3],
            "line": int(row[6]),
            "timestamp": row[7],
            "role": row[8],
            "score": float(row[9]),
            "snippet": row[10],
            "matches": int(row[11]),
        }
        if row[4]:
            hit["title"] = row[4]
        if row[5]:
            hit["subagent"] = row[5]
        out.append((hit, float(row[12])))
    return out


def merge_hits(
    all_scored: list[tuple[dict[str, Any], float]],
    per_message: bool,
    limit: int,
) -> list[dict[str, Any]]:
    if per_message:
        # Match Go sort order: score DESC, timestamp DESC, host ASC, line ASC.
        all_scored.sort(key=lambda x: (x[0].get("host", ""), x[0]["line"]))
        all_scored.sort(key=lambda x: x[0].get("timestamp", ""), reverse=True)
        all_scored.sort(key=lambda x: x[0]["score"], reverse=True)
        return [h for h, _ in all_scored[:limit]]

    merged: dict[tuple[str, str], list[Any]] = {}
    for hit, sscore in all_scored:
        key = (hit.get("host", ""), hit["session"])
        existing = merged.get(key)
        if existing is None:
            merged[key] = [dict(hit), sscore]
            continue
        existing[0]["matches"] += hit["matches"]
        if sscore > existing[1]:
            existing[1] = sscore
        existing_main = not is_subagent_path(existing[0]["path"])
        cand_main = not is_subagent_path(hit["path"])
        replace = (cand_main and not existing_main) or (
            cand_main == existing_main and hit["score"] > existing[0]["score"]
        )
        if replace:
            total_matches = existing[0]["matches"]
            existing[0] = dict(hit)
            existing[0]["matches"] = total_matches

    grouped = list(merged.values())
    grouped.sort(key=lambda x: (x[0].get("host", ""), x[0]["session"]))
    grouped.sort(key=lambda x: x[0].get("timestamp", ""), reverse=True)
    grouped.sort(key=lambda x: x[1], reverse=True)
    return [item[0] for item in grouped[:limit]]
