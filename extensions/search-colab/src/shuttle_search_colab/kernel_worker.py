"""Self-contained Python worker script loaded into the warm Colab Jupyter kernel.

It stays resident in the Colab kernel across ``colab exec`` calls, keeping a
local SSD cache of Drive shards (``/content/shuttle_shards``) and open read-only
SQLite connections so warm queries do zero Drive downloads and zero SQLite
reopens when shard MD5s have not changed.

There is NO network server, NO listening socket, and NO tunnel inside Colab.
Every call arrives as code executed on the kernel (through the keeper's held
connection, else ``colab exec``) and prints its JSON result framed between
per-invocation nonce markers supplied in the request payload.
"""

from __future__ import annotations

WORKER_VERSION = "6"
RESULT_BEGIN_PREFIX = "__SHUTTLE_COLAB_JSON_BEGIN_"
RESULT_END_PREFIX = "__SHUTTLE_COLAB_JSON_END_"

KERNEL_WORKER_SOURCE = r'''
import concurrent.futures
import json
import os
import shutil
import sqlite3
import time
import urllib.parse
import urllib.request

_SHUTTLE_COLAB_WORKER_VERSION = "6"
_SHUTTLE_SHARDS_ROOT = "/content/shuttle_shards"

# Persistent kernel-memory caches across colab exec calls:
#   _SHUTTLE_CONN_CACHE: rel_path -> (version_tag, sqlite3.Connection)
#   _SHUTTLE_FILE_VERSION: rel_path -> version_tag (md5 or updated_at)
if "_SHUTTLE_CONN_CACHE" not in globals():
    _SHUTTLE_CONN_CACHE = {}
if "_SHUTTLE_FILE_VERSION" not in globals():
    _SHUTTLE_FILE_VERSION = {}


def _shuttle_is_subagent(path):
    return "/subagents/" in path.replace("\\", "/")


def _shuttle_agent_key(path):
    if not _shuttle_is_subagent(path):
        return ""
    base = os.path.basename(path.replace("\\", "/"))
    if base.startswith("agent-"):
        base = base[len("agent-"):]
    if base.endswith(".jsonl"):
        base = base[:-len(".jsonl")]
    if "-" in base:
        base = base.rsplit("-", 1)[1]
    return base[:8]


def _shuttle_literal_query(query):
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


def _shuttle_close_conn(rel):
    entry = _SHUTTLE_CONN_CACHE.pop(rel, None)
    if entry is not None:
        try:
            entry[1].close()
        except Exception:
            pass


def _shuttle_download_drive_shard(shard, access_token, quota_project):
    rel = shard["file"]
    ver = shard.get("md5") or shard.get("updated_at") or ""
    dest = os.path.join(_SHUTTLE_SHARDS_ROOT, rel)
    if _SHUTTLE_FILE_VERSION.get(rel) == ver and ver and os.path.exists(dest):
        return rel, dest, ver, False, 0.0

    t0 = time.monotonic()
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    file_id = shard.get("drive_file_id", "")
    if not file_id:
        raise RuntimeError(f"shard {rel} missing drive_file_id")
    if not access_token:
        raise RuntimeError(f"shard {rel} needs Drive download but no access token was provided")

    url = f"https://www.googleapis.com/drive/v3/files/{urllib.parse.quote(file_id)}?alt=media"
    headers = {"Authorization": f"Bearer {access_token}"}
    if quota_project:
        headers["x-goog-user-project"] = quota_project

    req = urllib.request.Request(url, headers=headers)
    tmp = dest + f".tmp.{os.getpid()}.{time.monotonic_ns()}"
    try:
        with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as out:
            while True:
                buf = resp.read(1 << 20)
                if not buf:
                    break
                out.write(buf)
        os.replace(tmp, dest)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
        raise
    _SHUTTLE_FILE_VERSION[rel] = ver
    return rel, dest, ver, True, time.monotonic() - t0


def _shuttle_prepare_mount_shard(shard, mount_root, copy_from_mount):
    rel = shard["file"]
    src = os.path.join(mount_root, rel)
    if not os.path.exists(src):
        raise FileNotFoundError(f"mounted shard not found: {src}")
    st = os.stat(src)
    ver = f"{st.st_size}:{int(st.st_mtime_ns)}"
    if not copy_from_mount:
        return rel, src, ver, False, 0.0
    dest = os.path.join(_SHUTTLE_SHARDS_ROOT, rel)
    if _SHUTTLE_FILE_VERSION.get(rel) == ver and os.path.exists(dest):
        return rel, dest, ver, False, 0.0
    t0 = time.monotonic()
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + f".tmp.{os.getpid()}.{time.monotonic_ns()}"
    shutil.copy2(src, tmp)
    os.replace(tmp, dest)
    _SHUTTLE_FILE_VERSION[rel] = ver
    return rel, dest, ver, True, time.monotonic() - t0


def _shuttle_open_ro(rel, path, ver):
    cached = _SHUTTLE_CONN_CACHE.get(rel)
    if cached is not None and cached[0] == ver:
        return cached[1]
    _shuttle_close_conn(rel)
    encoded_path = urllib.parse.quote(path, safe="/:")
    conn = sqlite3.connect(f"file:{encoded_path}?mode=ro&immutable=1", uri=True, timeout=10.0)
    conn.execute("PRAGMA query_only=ON;")
    conn.execute("PRAGMA cache_size=-32768;")
    conn.execute("PRAGMA mmap_size=268435456;")
    _SHUTTLE_CONN_CACHE[rel] = (ver, conn)
    return conn


def _shuttle_ensure_shards(shards, drive_mode, access_token, quota_project, mount_root, copy_from_mount, max_workers):
    errors = []
    ready = []
    downloaded = 0
    download_sec = 0.0

    # Close any stale SQLite connections on the main thread before spawning
    # download threads (sqlite3 connections are bound to the thread that opened them).
    for shard in shards:
        rel = shard["file"]
        ver = shard.get("md5") or shard.get("updated_at") or ""
        cached = _SHUTTLE_CONN_CACHE.get(rel)
        if cached is not None and (not ver or cached[0] != ver):
            _shuttle_close_conn(rel)

    def _one(shard):
        if drive_mode == "mount":
            return shard, _shuttle_prepare_mount_shard(shard, mount_root, copy_from_mount)
        return shard, _shuttle_download_drive_shard(shard, access_token, quota_project)

    workers = max(1, min(int(max_workers or 4), len(shards) or 1))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(_one, s): s for s in shards}
        for fut in concurrent.futures.as_completed(futs):
            shard = futs[fut]
            try:
                s, (rel, path, ver, did_dl, dt) = fut.result()
                if did_dl:
                    downloaded += 1
                    download_sec += dt
                ready.append((s, rel, path, ver))
            except Exception as exc:
                errors.append(f"shard {shard.get('file', '?')}: {exc}")
    ready.sort(key=lambda item: (item[0]["host"], item[0]["month"]))
    return ready, downloaded, download_sec, errors


def _shuttle_query_shard(conn, host, match, req, limit):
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
    args = [match]
    # Session ids match by prefix: search prints their first eight characters.
    session_match = (
        "m.file_id IN (SELECT files.id FROM files, json_each(?) AS want "
        "WHERE want.value!='' AND substr(files.session,1,length(want.value))=want.value)"
    )
    sessions = req.get("sessions") or []
    if sessions:
        sql += " AND " + session_match
        args.append(json.dumps(sessions))
    exclude = req.get("exclude_sessions") or []
    if exclude:
        sql += " AND NOT " + session_match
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

    out = []
    for row in conn.execute(sql, args):
        hit = {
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


def _shuttle_merge_hits(all_scored, per_message, limit):
    if per_message:
        all_scored.sort(key=lambda x: (x[0].get("host", ""), x[0]["line"]))
        all_scored.sort(key=lambda x: x[0].get("timestamp", ""), reverse=True)
        all_scored.sort(key=lambda x: x[0]["score"], reverse=True)
        return [h for h, _ in all_scored[:limit]]

    merged = {}
    for hit, sscore in all_scored:
        key = (hit.get("host", ""), hit["session"])
        existing = merged.get(key)
        if existing is None:
            merged[key] = [dict(hit), sscore]
            continue
        existing[0]["matches"] += hit["matches"]
        if sscore > existing[1]:
            existing[1] = sscore
        existing_main = not _shuttle_is_subagent(existing[0]["path"])
        cand_main = not _shuttle_is_subagent(hit["path"])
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


def _shuttle_handle(payload):
    t_start = time.monotonic()
    op = payload["op"]
    shards = payload.get("shards") or []
    drive_mode = payload.get("drive_mode", "api")
    access_token = payload.pop("access_token", "")
    quota_project = payload.get("quota_project", "")
    mount_root = payload.get("mount_root", "")
    copy_from_mount = bool(payload.get("copy_from_mount", False))
    download_workers = int(payload.get("download_workers", 4))
    result_begin = payload.get("result_begin") or "__SHUTTLE_COLAB_JSON_BEGIN__"
    result_end = payload.get("result_end") or "__SHUTTLE_COLAB_JSON_END__"

    t_dl0 = time.monotonic()
    ready, downloaded, download_sec, errors = _shuttle_ensure_shards(
        shards, drive_mode, access_token, quota_project, mount_root, copy_from_mount, download_workers
    )
    t_dl = time.monotonic() - t_dl0

    if op == "search":
        req = payload["request"]
        limit = int(req.get("limit") or 20)
        if limit < 1:
            raise ValueError("limit must be positive")
        match = _shuttle_literal_query(req.get("query", ""))
        all_scored = []
        t_q0 = time.monotonic()
        if match:
            for shard, rel, path, ver in ready:
                try:
                    conn = _shuttle_open_ro(rel, path, ver)
                    all_scored.extend(_shuttle_query_shard(conn, shard["host"], match, req, limit))
                except Exception as exc:
                    errors.append(f"shard {rel}: {exc}")
        hits = _shuttle_merge_hits(all_scored, bool(req.get("per_message", False)), limit)
        t_q = time.monotonic() - t_q0
        res = {
            "protocol": 1,
            "hits": hits,
            "errors": errors,
            "timing": {
                "download_wall_s": round(t_dl, 4),
                "download_sum_s": round(download_sec, 4),
                "query_s": round(t_q, 4),
                "total_s": round(time.monotonic() - t_start, 4),
                "shards_queried": len(ready),
                "shards_downloaded": downloaded,
                "cached_shards": dict(_SHUTTLE_FILE_VERSION),
            },
        }
    elif op == "show":
        req = payload["request"]
        prefix = (req.get("session") or "").strip()
        if not prefix:
            raise ValueError("session prefix is required")
        agent = req.get("agent") or ""
        req_host = req.get("host") or ""
        sessions = set()
        matches = []
        for shard, rel, path, ver in ready:
            if req_host and shard["host"] != req_host:
                continue
            try:
                conn = _shuttle_open_ro(rel, path, ver)
                rows = conn.execute(
                    "SELECT path, session, harness, project, title, subagent FROM files "
                    "WHERE session != '' AND substr(session,1,length(?))=? ORDER BY session, path",
                    (prefix, prefix),
                ).fetchall()
                for row in rows:
                    fobj = {
                        "host": shard["host"],
                        "path": row[0],
                        "session": row[1],
                        "harness": row[2],
                        "project": row[3],
                    }
                    if row[4]:
                        fobj["title"] = row[4]
                    if row[5]:
                        fobj["subagent"] = row[5]
                    sessions.add(f"{shard['host']}:{row[1]}")
                    if _shuttle_agent_key(row[0]) == agent:
                        matches.append((fobj, rel, path, ver))
            except Exception as exc:
                errors.append(f"shard {rel}: {exc}")
        if len(sessions) > 1:
            raise RuntimeError(f"session {prefix!r} is ambiguous: {', '.join(sorted(sessions))}")
        if not matches:
            if errors:
                raise RuntimeError(f"failed to read shards while resolving session {prefix!r}: {'; '.join(errors)}")
            if agent and len(sessions) == 1:
                raise RuntimeError(f"session {prefix} has no subagent {agent!r}")
            raise RuntimeError(f"no indexed session {prefix!r}")
        chosen_file, rel, path, ver = matches[-1]
        conn = _shuttle_open_ro(rel, path, ver)
        msgs = [
            {"line": int(r[0]), "timestamp": r[1], "role": r[2], "text": r[3]}
            for r in conn.execute(
                "SELECT m.line, m.timestamp, m.role, m.text "
                "FROM messages m JOIN files f ON f.id = m.file_id "
                "WHERE f.path = ? ORDER BY m.line, m.seq, m.id",
                (chosen_file["path"],),
            )
        ]
        res = {
            "protocol": 1,
            "file": chosen_file,
            "messages": msgs,
            "timing": {
                "download_wall_s": round(t_dl, 4),
                "total_s": round(time.monotonic() - t_start, 4),
                "shards_downloaded": downloaded,
                "cached_shards": dict(_SHUTTLE_FILE_VERSION),
            },
        }
    elif op == "prefetch":
        res = {
            "protocol": 1,
            "errors": errors,
            "timing": {
                "download_wall_s": round(t_dl, 4),
                "shards_downloaded": downloaded,
                "cached_shards": dict(_SHUTTLE_FILE_VERSION),
            },
        }
    else:
        raise ValueError(f"unknown op {op!r}")

    print(result_begin)
    print(json.dumps(res, ensure_ascii=False))
    print(result_end)
'''
