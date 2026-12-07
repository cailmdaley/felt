# Pluggable Transcript Search Backends & Fleet Index

Shuttle exposes transcript search behind one CLI surface (`shuttle find` and
`shuttle transcript search`) and one skill text. Per-user configuration selects
which backend answers queries and where hosts push incremental deltas. With no
configuration, Shuttle uses each host's local SQLite FTS5 index
(`~/.cache/felt/transcript-index.sqlite`), so every host works out of the box.

Core Shuttle has no vendor-specific dependencies or settings. Optional external
backends plug in through the Protocol v1 `exec` or `http` contract below.

## Configuration (`~/.config/shuttle/search.json`)

Override the file path with `$SHUTTLE_SEARCH_CONFIG_FILE`. A missing file
defaults silently to `backend: "local"` with push disabled. A malformed file or
unknown key fails loudly naming the file path.

Active query backend precedence:
1. `--backend <name>` flag on `shuttle find`, `shuttle transcript search`, `shuttle transcript scope`, or `shuttle show`
2. `$SHUTTLE_SEARCH_BACKEND`
3. `"backend"` in `search.json`
4. `"local"`

```json
{
  "version": 1,
  "backend": "central",
  "backends": {
    "central": {
      "type": "http",
      "url": "https://search.example.com",
      "bearer_token_env": "SHUTTLE_SEARCH_TOKEN",
      "bearer_token_file": "~/.config/shuttle/search.token",
      "timeout_seconds": 30
    },
    "custom": {
      "type": "exec",
      "command": ["shuttle-search-custom"],
      "timeout_seconds": 90,
      "env": {
        "MY_PLUGIN_FLAG": "1"
      },
      "options": {
        "shard_cache_dir": "~/.cache/shuttle-custom"
      }
    }
  },
  "push": {
    "enabled": true,
    "target": "central",
    "batch_messages": 2000,
    "timeout_seconds": 120
  }
}
```

### Backend types

| Type | Required fields | Description |
|---|---|---|
| `local` | — | Built-in host-local SQLite FTS5 index (`transcript-index.sqlite`). |
| `store` | `dir` | Built-in sharded SQLite FTS5 store directory (`manifest.json` + `shards/<host>/<month>.sqlite`). |
| `http` | `url` | HTTP/HTTPS or `unix://` client speaking Protocol v1 (`/v1/search`, `/v1/push`, `/v1/scope`, `/v1/show`). Supports `bearer_token_env`, `bearer_token_file`, and optional `tailscale_socket` / `https_proxy` (tailnet URLs automatically inherit `remotes.json` dial defaults and Linux's private `~/.local/state/tailscale/tailscaled.sock` via LocalAPI `/localapi/v0/dial`). |
| `exec` | `command` | External executable speaking Protocol v1 JSON on stdin/stdout (`<command...> search\|push\|scope\|show`). |

### Plugin auto-discovery

If the active backend name (or `push.target`) is not `"local"` and is not
declared under `"backends"`, Shuttle looks for an executable named
`shuttle-search-<name>` in:

1. `~/.config/shuttle/search-backends/` (override: `$SHUTTLE_SEARCH_BACKENDS_DIR`)
2. `$PATH`

If found, it is invoked as an `exec` backend with a 90-second default timeout.
For configured `exec` backends, the opaque `"options"` object in `search.json`
is passed as top-level `"config"` in every stdin JSON request, keeping all
backend-specific settings out of Shuttle core.

## Protocol v1 Wire Contract

HTTP and `exec` backends share the exact same JSON payloads:

| Verb | HTTP route | `exec` invocation | Stdin / Body | Stdout / Response |
|---|---|---|---|---|
| Search | `POST /v1/search` | `<cmd> search` | `SearchRequest` | `SearchResponse` |
| Push | `POST /v1/push` | `<cmd> push` | `PushBatch` | `PushAck` |
| Scope | `GET /v1/scope` | `<cmd> scope` | `ScopeRequest` (exec only) | `Scope` |
| Show (optional) | `POST /v1/show` | `<cmd> show` | `ShowRequest` | `ShowResponse` (HTTP 501 when backend omits `Shower`; `exec` plugins exit non-zero with a reason on stderr) |
| Health (HTTP) | `GET /v1/health` | — | — | `{"ok": true, "protocol": 1, "backend": "..."}` |

### `SearchRequest` and `SearchResponse`

```json
{
  "protocol": 1,
  "query": "socket timeout",
  "hosts": ["cluster-a"],
  "sessions": [],
  "exclude_sessions": ["self-session-uuid"],
  "since": "2026-11-03T00:00:00Z",
  "project": "/work/sky",
  "harness": "claude",
  "limit": 20,
  "per_message": false,
  "local_host": "workstation",
  "config": {}
}
```

```json
{
  "protocol": 1,
  "scope": {
    "backend": "central",
    "kind": "fleet",
    "local_host": "workstation",
    "hosts": [
      {
        "host": "workstation",
        "sessions": 412,
        "messages": 98210,
        "updated_at": "2026-12-03T22:10:00Z"
      }
    ],
    "note": ""
  },
  "hits": [
    {
      "host": "cluster-a",
      "session": "22222222-2222-4222-8222-222222222222",
      "harness": "codex",
      "project": "/work/sky",
      "path": "/home/user/.codex/sessions/rollout-22222222-2222-4222-8222-222222222222.jsonl",
      "line": 42,
      "timestamp": "2026-11-29T14:22:10Z",
      "role": "assistant",
      "score": 14.32,
      "snippet": "the «socket» «timeout» recovery path",
      "matches": 3,
      "title": "Fix socket timeout recovery",
      "subagent": ""
    }
  ],
  "errors": []
}
```

Ranking and grouping contract:
- Whitespace-separated terms are literal-ANDed (FTS operators are not evaluated),
  except that an uppercase `OR` between two terms makes them alternatives, as in
  web search (`a b OR c` → `"a" AND ("b" OR "c")`). A multi-term query without
  `OR` is also matched as one phrase (`"a b" OR ("a" AND "b")`), which leaves the
  matching messages unchanged and ranks the exact sequence first; tokenization matches SQLite `unicode61 remove_diacritics 2 tokenchars '_'`.
- `score` is higher-is-better (`-bm25 * 1.5` for `user`/`assistant`, `-bm25 * 1.0`
  for `tool_call`/`tool_result`).
- `snippet` marks matched spans with `«` and `»`.
- When `per_message` is `false`, group hits by `(host, session)`, ranking each
  session by its highest-scoring message while choosing its best main-thread
  message over any `/subagents/` hit, with `matches` counting all matching
  messages in the session.

### `PushBatch` and `PushAck`

```json
{
  "protocol": 1,
  "host": "workstation",
  "sent_at": "2026-12-03T22:25:00Z",
  "files": [
    {
      "mode": "replace",
      "path": "/home/user/.claude/projects/-repo/11111111-1111-4111-8111-111111111111.jsonl",
      "session": "11111111-1111-4111-8111-111111111111",
      "harness": "claude",
      "project": "/work/repo",
      "month": "2026-12",
      "title": "Optional title",
      "subagent": "",
      "messages": [
        {
          "line": 1,
          "seq": 0,
          "timestamp": "2026-12-03T21:00:00Z",
          "role": "user",
          "text": "Investigate timeout"
        }
      ]
    }
  ],
  "deletes": [
    {
      "path": "/home/user/.claude/projects/-repo/old.jsonl",
      "session": "99999999-...",
      "month": "2026-10"
    }
  ],
  "config": {}
}
```

```json
{
  "protocol": 1,
  "host": "workstation",
  "accepted_files": 1,
  "accepted_messages": 14,
  "deleted_files": 1,
  "updated_at": "2026-12-03T22:25:01Z",
  "errors": []
}
```

- `mode` is `"replace"` (clear existing rows for `(host, path)` first, then
  upsert) or `"append"` (upsert onto existing rows).
- `(host, path, line, seq)` is the idempotent natural key, so retrying a batch
  after a timeout or dropped connection never creates duplicate rows.
- `month` is `YYYY-MM` from the file's earliest timestamp, or `"undated"`.

### `ShowRequest` and `ShowResponse`

```json
{"protocol": 1, "host": "cluster-a", "session": "22222222", "agent": "", "config": {}}
```

```json
{
  "protocol": 1,
  "file": {
    "host": "cluster-a",
    "path": "/home/user/.codex/sessions/rollout-22222222-....jsonl",
    "session": "22222222-2222-4222-8222-222222222222",
    "harness": "codex",
    "project": "/work/sky",
    "title": "Fix socket timeout recovery",
    "subagent": ""
  },
  "messages": [
    {"line": 1, "timestamp": "2026-11-29T14:20:00Z", "role": "user", "text": "..."}
  ]
}
```

## Sharded SQLite FTS5 Store Layout

Both the built-in `store` backend (`internal/transcriptsearch/store.go`) and
`shuttle transcript serve --dir <dir>` store one SQLite FTS5 database per
`(host, month)` alongside a `manifest.json`:

```
<store-dir>/
├── manifest.json
└── shards/
    └── <host>/
        ├── 2026-11.sqlite
        └── 2026-12.sqlite
```

Each shard uses standard SQLite3 + FTS5 (`unicode61 remove_diacritics 2 tokenchars '_'`)
with `files`, `messages` (`UNIQUE(file_id, line, seq)`), `search` (FTS5
external content over `messages(text)`), and `state`, so shards are natively
readable from Go, Python `sqlite3`, or any standard SQLite client without
extensions.

`manifest.json` records a `store_id` plus per-host and per-shard `{month, file,
sessions, messages, min_timestamp, max_timestamp, updated_at}`. Queries with
`--host` or `--since` prune non-matching shards from `manifest.json` before
opening any SQLite file.

Operational notes:
- Keep a `store` directory on a local POSIX filesystem (not NFS/SMB): shards use
  SQLite WAL mode and an advisory `.store.lock` file for multi-process safety.
- BM25 scores are computed within each shard's term-frequency statistics before
  top-K merging across shards, so scores across very differently sized shards
  are approximate rather than globally normalized.

## Incremental Push & Offline Tolerance

`shuttle transcript push` (and `shuttle transcript index` when `push` is enabled
in `search.json`, unless `--no-push` or hook `--file` mode is used) computes
file-level diffs against `$XDG_CACHE_HOME/felt/transcript-push-state.json`
(override: `$SHUTTLE_TRANSCRIPT_PUSH_STATE`).

- Batches are bounded (`push.batch_messages`, default 2000; 4 MiB byte cap) and
  split on JSONL line boundaries.
- The checkpoint is saved atomically after every acknowledged batch.
- When a host is offline or the central store is unreachable, `shuttle transcript index`
  still completes local indexing cleanly (`exit 0`), leaves the push checkpoint
  unchanged, and catches up on the next daemon tick (`Shuttle.TranscriptIndexer`)
  or manual `shuttle transcript push`.

## Serving Topologies

1. **Dedicated central store (e.g. a rented VM or workstation):**
   ```sh
   shuttle transcript serve --dir /var/lib/shuttle-search --listen 127.0.0.1:4747 --token-file ~/.config/shuttle/search.token
   ```
   Put TLS or a mesh VPN proxy in front; every host pushes and queries via
   `"type": "http"`.
2. **Single-owner front door for an `exec` plugin:**
   ```sh
   shuttle transcript serve --backend custom --listen 127.0.0.1:4747 --token-file ~/.config/shuttle/search.token
   ```
   One host owns the plugin and its credentials; peer hosts configure
   `"type": "http"` pointing to that Shuttle host and never invoke the plugin
   or its upstream service directly.
3. **Direct shard CLI helpers (for external sync/build jobs):**
   - `shuttle transcript store apply --dir <dir>` reads a `PushBatch` from stdin and writes `PushAck` to stdout.
   - `shuttle transcript store query --dir <dir>` reads a `SearchRequest` from stdin and writes `SearchResponse` to stdout.
