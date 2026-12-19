# Operating and debugging the daemon

## Quick reference

For full verb documentation see the [CLI reference](../reference/cli.md). Day-to-day daemon controls:

```bash
shuttle daemon start | stop | status | release | reset <remote> | snapshot | remote-control
shuttle doctor [--store | --identity]       # host, listener, contract, store & UID diagnostics
shuttle status [--all | --workers]          # fibers & live workers
make status / make logs                     # checkout wrappers (~/Library/Logs/shuttle.log or ~/.shuttle/shuttle.log)
felt setup receipt --json                   # CLI & plugin generation health
```

## Boot diagnostics

The HTTP listener binds before the Local and Fleet supervision trees finish starting; state-dependent routes return `503` while `/api/v1/version` reports `boot.stage`, `attempt`, `elapsed_ms`, and retry details. Transient boot errors retry with 1–30s backoff without killing workers. Only a corrupt thread-capture baseline (`shuttle inbox thread-state` exit 3) triggers `boot_hold` (repair `mailboxes/threads.json` and restart; `shuttle daemon release` cannot clear it).

## Native filesystem I/O

Daemon file operations use direct raw descriptors and `stat`/`lstat` calls. On macOS, `~/Documents`, `~/Desktop`, and `~/Downloads` (plus resolved aliases) are excluded from autonomous store walks; `notes_only` stores whose `.felt` is a symlink are excluded as `linked_felt` (`excluded_stores` in `/api/v1/version`). Symlinked substores are scanned by `shuttle scan-substores` (failures appear in `substore_discovery_errors`, retaining the last good scan and retrying every 30s).

## Remote Control & terminal backends

- **Managed Remote Control:** inspect `shuttle daemon remote-control [--json]` (configuration in [Installation](../shuttle/installation.md#claude-remote-control-hosts)). For `waiting`/`error`, check `message`, `last_exit.screen`, and `next_attempt_at` (2s–300s backoff on short exits).
- **Terminal backends (`tmux` / `rex`):** check `shuttle host --json` and `shuttle doctor`. Setup, endpoints, and macOS privacy rules live in [Installation](../shuttle/installation.md#rex-terminal-backend) and [Opening conversations](../shuttle/conversations.md). Codex runs via the Codex CLI in the selected terminal backend with no supervised App Server.

## Message identity and handoffs

Delivered messages carry a single content header (`[from <fiber>]`, `[from <address>]`, or `[from shuttle; reply to <fiber>]`) formatted in `internal/messaging`, resolving the sender from `SHUTTLE_FIBER_PATH` verified against the caller's native session / session ledger so nested sessions never inherit a parent's fiber.

Session registration and `SessionEnd` atomically replace `receiver.json` (falling back to `ended.json` when absent). When an explicit-session send is rejected or unknown, the owner's CLI consults its rotated and live session ledger to enrich the receipt with the fiber's current successor worker without redirecting the send.

## Background transcript indexing

`Shuttle.TranscriptIndexer` runs `nice -n 10 shuttle transcript index --json` 5 seconds after boot and 5 minutes after each completed pass (30m timeout; single in-flight pass; never blocks readiness or dispatch). Opt out live (no restart) by setting `"transcript_index": false` in `~/.config/shuttle/host.json`. Inspect `transcript_indexer` (`state`, `last_run_at`, `duration_ms`, `ok`, `error`) in `GET /api/v1/version`. Board search passes `--no-index --include-self`. See [Transcript search](transcript-search.md) for indexing internals and backends.

## Inspecting state & dispatch troubleshooting

```bash
shuttle status                                # offline walker view
shuttle daemon snapshot                       # daemon state JSON
tmux ls | grep -- '-shuttle:'                 # live tmux workers (<leaf>-<uid>-shuttle)
curl -s http://127.0.0.1:4000/api/v1/state/composite | jq
```

Dispatch sanity ladder:

1. **`shuttle status` shows active/eligible, not in `eligible[]`?** Check `pending_launch` (boot quarantine held — check boot logs for `boot quarantine held`, then `shuttle daemon release`), `claimed_count == max_concurrent` (`max_concurrent_workers` in `host.json`), or stale daemon binary (`make restart`).
2. **Terminal opens/closes instantly or card is `blocked`:** the daemon preflights `bash -lc 'type -t <wrapper>'` (rejecting missing binaries, zsh/fish-only functions, and shell aliases), verifies an intrinsic `id:` ULID (run `felt backfill-ids` if missing), and verifies `project_dir` exists on this host. Preflight refusals park the fiber for 5 minutes (force-dispatch skips the wait).
3. **Stalled polls (`poll_health` in snapshot):** slow store/remote reads run in a supervised task with a 300s watchdog (`stall_timeout_ms`). Rising `stalls` points to a wedged store or tunnel rather than a hung daemon.

## A worker tmux cannot see

If `/tmp/tmux-<uid>/default` (or `$TMUX_TMPDIR`) is deleted while tmux is running, tmux reports "no server running" while workers stay alive. The daemon does not treat that as death:

- It scans its own UID's processes for `shuttle-run-<session>.*.sh`, marking live run scripts `:unknown` (never dead).
- Before resuming session `<uuid>`, it refuses if any process holds `<uuid>` in its argv, parking the fiber as blocked with the PID.

Restore the socket by signaling the orphaned tmux server (PID logged in `tmux cannot see session …`):

```bash
kill -USR1 <tmux server pid>    # recreates the socket if the path is free
tmux ls
```

If another tmux server has already claimed the socket path, stop the new server or finish the orphaned workers manually.

## Remedying a daemon-born tmux server (macOS)

When `shuttle doctor` flags a daemon-born tmux server on macOS (workers inherit the daemon binary's TCC identity):

1. Confirm no worker is live (`shuttle status --workers` / `tmux ls`).
2. Stop the server (`tmux kill-server` with the matching `TMUX_TMPDIR`).
3. Start a fresh server from your own terminal (`tmux new-session -d -s shuttle-anchor`).
4. Dispatch resumes on the next poll; any stopped worker resumes from its transcript via `Shuttle.Continuation`.
