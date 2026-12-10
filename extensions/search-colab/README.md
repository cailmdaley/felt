# `shuttle-search-colab` — Optional Google Colab + Drive Backend for Shuttle

An opt-in external search backend plugin for Shuttle speaking Protocol v1
(`search`, `push`, `scope`, `show`). Core Shuttle has no Google dependencies or
configuration; install this extension only on the single host that owns your
Google credentials and Colab runtime.

## Architecture

```
Peer Shuttle hosts ──(HTTP /v1/*)──▶ Owner host: `shuttle transcript serve --backend colab`
                                         │
                                         ├─ Protocol v1 `exec`: `shuttle-search-colab`
                                         │    ├─ `scope` / `push` / `sync-shards` ──▶ Google Drive API v3 (`drive.file`)
                                         │    └─ `search` / `show` ──▶ keeper's held kernel (or `colab exec`); `colab new` / `colab stop`
                                         │                                 │
                                         │                                 ▼
                                         │                       Single warm Colab CPU VM
                                         │                       (NO server, NO tunnel)
                                         │                       Pulls pruned shards ──▶ /content/shuttle_shards/
                                         │                       Runs SQLite FTS5 in persistent kernel
                                         └─ Keeper: holds the kernel connection, stops VM after `idle_timeout_seconds`
```

Key design choices:

- **No server or tunnel inside Colab.** Every query executes over Colab's
  Jupyter kernel channel through Google's official `google-colab-cli`: on the
  kernel connection the session's keeper holds open (below), or with
  `colab exec -s <name>` when there is none. The front-door HTTP server lives in Shuttle on the owning
  host (`shuttle transcript serve --backend colab`), so peer hosts query that
  Shuttle host and never touch Colab directly.
- **Headless Drive v3 API by default (`drive_mode: "api"`).** `colab drivemount`
  uses Colab's `dfs_ephemeral` propagation, which requires an interactive
  browser consent click on every fresh VM and therefore cannot cold-start
  unattended. `google-colab-cli`'s own OAuth2 token already includes the
  least-privilege `https://www.googleapis.com/auth/drive.file` scope (access
  only to the folder and files this plugin creates). On cold start, the host
  passes a short-lived (~1 h) access token only when shards need fetching; the
  Colab kernel downloads only the host/date-pruned `.sqlite` shards to local
  `/content/shuttle_shards/` SSD and caches open read-only SQLite connections
  in kernel memory. Warm queries with unchanged shards send zero Drive tokens
  and perform zero Drive downloads.
- **Prefetch keeps a warm runtime's shards current.** After a query that had
  to fetch (a cold start, or a shard a push changed) and after any upload to
  Drive, a detached `prefetch` brings every shard in the manifest onto the warm
  runtime's disk, so the next query fetches nothing. Prefetch never boots or
  recovers a runtime and does not reset the idle clock.
- **Optional `drive_mode: "mount"`** is supported for interactive sessions where
  you manually mount Drive via `colab drivemount`.
- **Single warm runtime with automatic idle shutdown.** A local file lock
  serializes cold-start provisioning and kernel access so concurrent sessions
  share one warm VM instead of spawning duplicates. A detached keeper process
  per session calls `colab stop` after `idle_timeout_seconds` (default 1800 s /
  30 min) or `max_runtime_seconds` (default 21600 s / 6 h).
- **A held kernel connection.** The keeper also holds one websocket to the
  session's kernel (`colab_cli.runtime.ColabRuntime`) and serves executions on
  a unix socket in the cache directory (`kernel.sock`, owner-only). A warm
  query is then one round trip on an open connection, about 0.1 s, instead of
  starting the colab CLI and reconnecting (1.5 s idle, several seconds on a
  loaded host). The connection is on the owner host; nothing listens inside
  Colab. When the keeper has no connection or an execution fails there, the
  query runs through `colab exec`, which also recovers lost sessions.

## Prerequisites & Setup

1. **Install `google-colab-cli` and authenticate once** with your own Google account:
   ```sh
   uv tool install google-colab-cli
   colab usage
   ```
2. **Enable the Google Drive API** in a personal GCP project (needed as the
   `x-goog-user-project` quota header for `drive.googleapis.com` when using
   `colab-cli`'s OAuth2 client), and set `drive_quota_project` in `options`
   below (or configure `gcloud config set project <your-project-id>`).
3. **Install the plugin** (choose one):
   - Install onto `$PATH`:
     ```sh
     uv tool install ./extensions/search-colab
     ```
   - Or symlink the zero-install launcher into Shuttle's plugin directory:
     ```sh
     mkdir -p ~/.config/shuttle/search-backends
     ln -sf "$(pwd)/extensions/search-colab/shuttle-search-colab" \
       ~/.config/shuttle/search-backends/shuttle-search-colab
     ```
4. **Verify credentials and quota:**
   ```sh
   shuttle-search-colab doctor
   ```
5. **Configure Shuttle (`~/.config/shuttle/search.json`) on the owning host:**
   ```json
   {
     "version": 1,
     "backend": "colab",
     "backends": {
       "colab": {
         "type": "exec",
         "command": ["shuttle-search-colab"],
         "timeout_seconds": 180,
         "options": {
           "drive_folder": "shuttle-transcript-search",
           "drive_quota_project": "your-gcp-project-id",
           "high_mem": false,
           "idle_timeout_seconds": 1800,
           "max_runtime_seconds": 21600
         }
       }
     },
     "push": {
       "enabled": true,
       "target": "colab",
       "batch_messages": 2000,
       "timeout_seconds": 180
     }
   }
   ```
6. **Optional: expose to your other machines** via Shuttle's HTTP front door
   (keep bound to loopback behind your personal tailnet/VPN — never expose to
   third parties):
   ```sh
   shuttle transcript serve --backend colab \
     --listen 127.0.0.1:4747 \
     --token-file ~/.config/shuttle/search.token
   ```
   Peer hosts configure `"type": "http"` pointing at that Shuttle host.

## Syncing Shards & Cold Raw-Transcript Backup

Incremental `shuttle transcript push` (and `shuttle transcript index` when push
is enabled) automatically updates staged shards and uploads changed shards to
Drive without spinning up a Colab VM.

For bulk backfill or mirroring a central `store` directory into Drive:

```sh
# Mirror a Protocol v1 central store directory to Drive (MD5 deduplicated)
shuttle-search-colab sync-shards --from-store /path/to/central-store

# Split a host's local transcript-index.sqlite into monthly shards and upload
shuttle-search-colab sync-shards --from-local-index ~/.cache/felt/transcript-index.sqlite --host my-host

# Optional gzipped cold backup of raw JSONL transcripts to Drive
shuttle-search-colab sync-shards --backup-raw ~/.claude/projects --host my-host
```

## Runtime Control

```sh
shuttle-search-colab status   # Warm/cold state, age, idle countdown, cached shard count
shuttle-search-colab stop     # Immediately release the Colab VM
shuttle-search-colab prefetch # Fetch every shard a warm runtime lacks (never boots one)
shuttle-search-colab doctor   # Check colab usage, Drive API quota, and runtime state
```

## Configuration Options (`options` in `search.json` or `SHUTTLE_COLAB_*` env vars)

| Option | Env var | Default | Description |
|---|---|---|---|
| `drive_mode` | `SHUTTLE_COLAB_DRIVE_MODE` | `"api"` | `"api"` (headless Drive v3, default) or `"mount"` (interactive `colab drivemount`) |
| `drive_folder` | `SHUTTLE_COLAB_DRIVE_FOLDER` | `"shuttle-transcript-search"` | Root Drive folder for `manifest.json`, `shards/`, and optional `raw-transcripts/` |
| `drive_folder_id` | `SHUTTLE_COLAB_DRIVE_FOLDER_ID` | `""` | Explicit Drive root folder ID (skips name lookup) |
| `drive_quota_project` | `SHUTTLE_COLAB_DRIVE_QUOTA_PROJECT` | active `gcloud` project | GCP project ID sent in `x-goog-user-project` for Drive v3 |
| `auth_provider` | `SHUTTLE_COLAB_AUTH` | `"oauth2"` | `google-colab-cli` auth mode: `"oauth2"` or `"adc"` |
| `session_name` | `SHUTTLE_COLAB_SESSION` | `"shuttle-transcript-search"` | Named Colab runtime in isolated session store |
| `high_mem` | `SHUTTLE_COLAB_HIGH_MEM` | `false` | `false` = standard CPU (~0.08 CU/hr, 2 vCPU, 13.6 GB RAM); `true` = high-RAM CPU (~0.26 CU/hr, 8 vCPU) |
| `idle_timeout_seconds` | `SHUTTLE_COLAB_IDLE_TIMEOUT` | `1800` | Seconds of inactivity before the watchdog stops the VM (`0` disables auto-stop) |
| `max_runtime_seconds` | `SHUTTLE_COLAB_MAX_RUNTIME` | `21600` | Maximum VM lifetime before rotation (Colab caps paid runtimes at 24 h) |
| `exec_timeout_seconds` | `SHUTTLE_COLAB_EXEC_TIMEOUT` | `120` | Per-query `colab exec` timeout |
| `cache_dir` | `SHUTTLE_COLAB_CACHE_DIR` | `~/.cache/shuttle-search-colab` | Private (`0700`) directory for staging shards, locks, and isolated `colab` session state |
| `manifest_cache_ttl_seconds` | `SHUTTLE_COLAB_MANIFEST_TTL` | `300` | Local cache of Drive's `manifest.json`; every upload on this host rewrites it, so the TTL only bounds how long a manifest written by another host goes unseen |
| `drive_upload_min_interval_seconds` | `SHUTTLE_COLAB_UPLOAD_MIN_INTERVAL` | `0` | A push uploads its shard only when this long has passed since that shard's last upload; in between it stays staged as dirty (`0` uploads on every push) |
| `download_workers` | `SHUTTLE_COLAB_DOWNLOAD_WORKERS` | `4` | Parallel Drive download threads inside Colab on cold start |

A search reads the shards Drive holds and never uploads. Staged pushes reach
search at the next push-time upload or `sync-shards --flush-dirty` (run it on
a timer), so `drive_upload_min_interval_seconds` and the timer's period bound
how far search lags the newest pushes; `scope` already counts staged pushes.
`show` still flushes the shards it reads, so a session named by a fresh
address opens.

## Measured Latency & Compute-Unit Economics

Measured live on Google Colab + Drive with synthetic Protocol v1 SQLite FTS5
shards (realistic 4,000-token vocabulary, ~195k messages / 4,876 sessions in
the heavy month shard):

| Operation | Shard size | Wall latency | Breakdown |
|---|---|---|---|
| `scope` (cold VM, no wake) | — | **0.35 s** (0.00 s cached) | Drive manifest read; 0 CU burned |
| `sync-shards` (host → Drive) | 45.1 MB | **7.0 s** (6.5 MB/s) | Resumable upload; MD5 no-op sync: 2.3 s |
| Cold start (std CPU, 0.08 CU/hr) | 445.8 MB (1 shard) | **13.1 s** | 4.1 s VM boot + 4.6 s Drive→Colab download (97.4 MB/s) + 4.4 s kernel attach + **4.2 ms** FTS5 query |
| Cold start (`--high-mem`, 0.26 CU/hr) | 490.8 MB (2 shards) | **14.9 s** | 4.6 s VM boot + 5.7 s parallel Drive download (85.8 MB/s) + 4.6 s kernel attach + **3.3 ms** FTS5 query |
| Warm query (0 shards fetched) | 445.8 MB | **1.6 – 3.2 s** typical (8.8 – 16.3 s reconnect tail) via `colab exec`; **0.1 – 1.0 s** on the held kernel | **0.5 – 2.1 ms** in-kernel FTS5 query; through `colab exec` the rest is CLI startup + WebSocket reconnect |
| Warm `show` | 45.1 MB | **1.7 – 2.6 s** | 0 shards fetched, 0 Drive tokens sent |

### Compute-Unit Cost

- Standard CPU runtime (2 vCPU, 13.6 GB RAM, 242 GB local disk): **0.08 CU/hr**
- `--high-mem` CPU runtime (8 vCPU): **0.26 CU/hr**
- Typical daily active use (e.g. 4 hours warm/day with 30 min idle shutdown = 120 hr/month):
  - Standard CPU: **~9.6 CU/month** (< 0.5% of Google AI Ultra's 2,000 CU/month)
  - `--high-mem` CPU: **~31.2 CU/month** (~1.6% of 2,000 CU/month)
- Even 24/7 continuous standard CPU (730 hr/month) is **~58.4 CU/month** (< 3% of 2,000 CU/month).

## Terms of Service Notes

Per the Google Colab Additional Terms of Service (last modified August 13, 2026)
and Colab FAQ:

- **Account-owner use only:** The Additional Terms explicitly forbid sharing
  account access or *"provid[ing] direct or indirect access to Colab to any
  third party."* Keep `shuttle transcript serve --backend colab` strictly
  private to your own machines and sessions; never expose it to collaborators.
- **No server/tunnel inside Colab:** Managed runtimes disallow *"file hosting,
  media serving, or other web service offerings not related to interactive
  compute with Colab"* and connecting to remote proxies. This plugin runs no
  listening server and no tunnel inside Colab — only kernel executions through
  Google's official CLI library on paid compute units.
- **Gray area to keep in mind:** Colab's FAQ notes that managed runtimes
  prioritize interactive compute and reserves unpublished abuse detection
  discretion. Keeping `idle_timeout_seconds` short (15–30 min) so the VM only
  runs during active work bursts rather than idling 24/7 keeps usage aligned
  with on-demand personal compute.

## Testing

```sh
cd extensions/search-colab
PYTHONPATH=src:tests uv run --no-project --with pytest pytest -v
```
