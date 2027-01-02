# Daemon HTTP API

The shuttle daemon serves its HTTP surface under `/api/v1` (bound to `127.0.0.1:4000` on `single-user` hosts, or `~/.shuttle/sock/daemon.sock` on shared/exposed hosts). Paths in the tables omit `/api/v1`.

| Module | Purpose | Stability |
| --- | --- | --- |
| [Core](#core) | Reading the fleet and fibers, acting on them: what any UI builds on | Stable, OpenAPI-described (`GET /api/v1/contract`) |
| [Board](#board) | Board UI & standalone page support | Internal: moves with the board bundle |
| [Fleet](#fleet) | CLI/daemon plumbing, worker control, operator diagnostics | Internal: moves with `contract_level` |
| [Extensions](#extensions) | Optional `voice`, `speak`, `rex`, and `remote-control` surfaces | Internal; optional |

## Core

The stable Core contract lives in `contract/shuttle-api.json` and is served by every daemon at `GET /api/v1/contract`. `GET /version` reports `api_level` (bumps only on breaking removals/renames, separate from `contract_level`). Personal UIs under `~/.config/shuttle/ui/<name>/` share the daemon's origin and may write; other browser origins are read-only ([Personal UIs](../shuttle/configuration.md#personal-uis)).

| Route | Routing | Purpose |
| --- | --- | --- |
| `GET /version` | local; `origin` forwards | Build stamp, boot readiness, host/listener/identity/store/tailnet/discovery health ([Version and boot](#version-and-boot)) |
| `GET /whoami` | local | Caller identity (`owner` or `trusted`); open to trusted people; available while booting ([Callers](#callers)) |
| `GET /contract` | local | Embedded Core OpenAPI JSON; available while booting |
| `GET /fleet` | host-addressed | Normalized fleet file + discovered tailnet peers joined to live reachability and builds |
| `GET /peers` | fleet fan-in | Addressable live sessions (`?local=true` for this host only) |
| `GET /fibers/composite` | fan-in | Cross-host board feed with owner-reconciled liveness (`?archived=false\|only`; includes cross-person `from: <person>` rows) |
| `GET /fibers/*id` | owner-routed | One fiber by canonical id with body from its owner |
| `GET /find` | local + fleet index | Unified fiber (bodies included), transcript, and board-post search (`shuttle find`): `q`, `scope`, `limit`, `since`, `host`, `fiber`, `project`, `harness`, `backend`, `tag`, `status`, `no_body`, `person`, `channel` |
| `GET /sent-files` | owner-routed | One fiber's sent-files trail from `events.jsonl` (`uid` required; capped at 50) |
| `GET /swarm` | owner-routed | Live Antigravity native `/swarm` state (`fiber` or `session`, `origin?`, `since?`, `limit?`, `collect?`) |
| `GET /file` | owner-routed | Raw file bytes by absolute path (`ETag` / `Last-Modified`; CSP sandbox on HTML/XHTML/SVG) |
| `POST /capture` | owner-routed | Launch a worker from `{prompt, project_dir, agent?, effort?, chrome?, ultracode?, message_id?, origin?}` to file and claim its own constitution; sent again under the same `message_id` it starts nothing and answers the first launch with `duplicate: true`; `focus: true` shows it in the Mac's Rex app, or in the app that `client_id` or `platform` names |
| `POST /fiber/create` | owner-routed | Create a fiber on the owning host (`{id, name, body?, frontmatter?, origin?, uid?}`) |
| `POST /dispatch` | owner-routed | Launch/resume a worker now, bypassing the poll ([Worker delivery](#worker-delivery)) |
| `POST /inbox` | owner-routed (local for `held`/`cancel_held`) | List or cancel pending fiber inbox entries (`{fiber_id, origin?, action: "list"\|"cancel", message_id?}`), or inspect/cancel messages held locally for unreachable hosts (`{action: "held", origin?, fiber_id?}` / `{action: "cancel_held", message_id}`) |
| `POST /deliver` | owner-routed | Enqueue agent/human text in a fiber's inbox and consume it ([Worker delivery](#worker-delivery)) |
| `POST /messages` | host-addressed | Idempotent delivery to an exact `shuttle://HOST/HARNESS/NATIVE_ID` address ([Messages and peers](#messages-and-peers)) |
| `POST /lifecycle` | owner-routed | Serialized lifecycle write on the owning host ([Lifecycle actions](#lifecycle-actions)) |
| `POST /kill` | owner-routed | Hard-kill a live worker (`{fiber_id, origin?}` or fiberless `{terminal, origin?}`) without writing a verdict |

### Version and boot

`GET /version` returns `git_short_sha`, `booted_at`, `release_path` (booted release root or `"unknown"` under Mix), `ready`, `incarnation`, `contract` (`ok`, `expected`, `observed`, `error`), `reconciliation_hold`, `host`, `terminal`, `listen`, `host_class`, `peer_gate`, `identity`, `stores`, `tailnet_dial`, `discovery`, `store_sync`, and `transcript_indexer`.

Until boot completes, `/version` answers `200` with `ready: false` while state-dependent routes return `503 {"error":"booting","ready":false}`. Liveness-safe routes available during boot: `GET /`, static assets, `GET`/`HEAD /version`, `GET /whoami`, `GET /contract`, `GET /peers`, `GET /sessions`, and `POST /messages` + `/messages/files`.

On `shared-multi-user` TCP listeners, `PeerGatePlug` refuses unauthorized UIDs with `403 {"error":"peer_refused","reason":...}` before parsing bodies or serving assets.

### Callers

With `~/.config/shuttle/people.json` active ([Who may call the daemon](../shuttle/configuration.md#who-may-call-the-daemon)), every request resolves to `owner`, `trusted`, or nobody. Trusted people may call only `GET /whoami` and `POST /crossing/arrive`. Unrecognized callers receive `401 caller_unknown`; trusted people on owner routes receive `403 owner_only`. While userspace `tailscaled` leaves the daemon's TCP port unserved, all non-co-tenant TCP callers receive `401` (including `/version`).

### Fiber feeds

- **Caching:** `/composite` routes and `/state/composite` return weak `ETag`s (`Cache-Control: no-cache`) and `304` on `If-None-Match`. `GET /fibers/composite?changes=1` with an `If-None-Match` this daemon still knows (it remembers a feed for 150 s) answers `{host, origins, base, changes}`: `base` is that ETag, and `changes` lists the new feed's rows in order, each a new row or a run `[start, count]` of `base`'s rows. Otherwise it answers with the whole feed. After a restart, the local owner feed serves cached rows (`$SHUTTLE_DATA_DIR/local-fibers/<host>.json`) marked `cache.state: "cold"` and `stale: true` (no `ETag`) until the first live listing completes; dispatch never reads cold rows.
- **Row shape:** each constitution entry carries `orchestrator` (nearest non-archived ancestor constitution wire id or `null`), `column` (`drafts`, `in_flight`, `awaiting_review`, `orchestrator_review`, `tempered`, `discarded`, `resting`, `roles`), `turn` (`question`, `blocked`, `idle`, `working`, `starting`, `no-signal`, `none`), optional `outcome_at`, `pending_results` (when workerless with queued inbox/routing entries), `fiber.shuttle.resolved` (`next_due`, `schedule_text`), and live `runtime.tasks` (`[{id, subject, status, activeForm}]` from Claude tasks / Codex `update_plan`). A worker that produces no transcript within 5 minutes of launch is marked `state: "blocked"` with `launch_error`.

### Fiber creation

`POST /fiber/create` resolves `id` within polled stores (preferring nearest existing ancestor, then cwd namespace, then primary store), validates `project_dir`, stamps `shuttle.host`, refuses paths outside polled stores and duplicate UIDs, checks source digests under lock, and returns `{id, path, uid, host, status}` after read-back. Requires owner `contract_level >= 31`.

### Lifecycle actions

`POST /lifecycle` accepts `{fiber, action, origin?, fiber_path?, ...}` and executes the matching `shuttle` verb on the owner (`install`, `repeat`, `reshape`, `pause`, `rest`, `resume`, `close`, `reopen`, `set-model`, `set-agent`, `role`, `seat`, `channel`, `set-outcome`, `uninstall`, `ask-clear`).

- Identifiers must be intrinsic ULIDs or exact store-relative paths (absent fiber returns `404 {error_code: "fiber_not_found", host, fiber, error}`).
- `resume`, `role`, `seat`, `channel`, `ask-clear`, and `rest` execute inside the owning Poller (serialized with polls) and refresh the fiber cache; `rest` also stops live workers.
- `resume` accepts optional `project_dir`, `document` (raw fiber text), and `carry: true` to run `shuttle adopt` on the owner before arming (owner's held constitution stands unless `carry: true`; `422` on refusal).

### Worker delivery

- **`POST /dispatch`** takes `{fiber_id, force?, ad_hoc?, swarm?, resume_mode?, user_message?, from?, reply_to?, images?, project_dir?, existing_only?, document?, carry?, fiber_path?, origin?}`.
  - `images`: up to 8 base64 PNG/JPEG/GIF/WebP objects (20 MiB total; 32 MiB request cap), stored under `<data dir>/images/<sha256>.<ext>` for 30 days after the last send and appended as `[Image: <path>]`.
  - `resume_mode`: `previous`, `fresh`, `continue` (live → paste; clean handoff → fresh; otherwise resume/cold start), or omitted (autonomous rule). `existing_only: true` requires a live worker (`422 no_live_worker`).
  - Forced starts validate `project_dir` and arm/reopen before spawning (`422 {reason: "arm_refused", host, message, needs?}`; `needs: "project_dir"` prompts resend with confirmed `project_dir`). Poller call timeouts (30s) answer `202 {queued: true, reason: "poller_busy"}`.
  - An owner that does not answer a forwarded write within 40s answers `504 {dispatched: null, reason: "forward_timeout", message}`: it may still have run. `POST /capture` answers the same with `spawned: null`. A request that never reached the owner is `502 {reason: "forward_failed"}`. A read from an owner the daemon's own polls cannot connect to is refused with `502` at once; a write is always tried.
- **`POST /deliver`** takes `{fiber_id, text, from?, message_id?, not_before?, context_only?, wake?, resume_mode?, notify_when_idle?, attachments?, live_input?, person?, origin?}`.
  - Agent messages enqueue into the owner's durable inbox (`202` with `delivery: "context"`, status `woken|followed_up|delivered|held|starting|queued`, and `consumed`; future `not_before` returns `202 status: "scheduled"`). `resume_mode: "fresh"` obeys armed/quarantine gates (`200`, `202`, or `409`). `notify_when_idle: true` without `text` subscribes `from` to one idle notice (`message_id` required).
  - Human lines (`from: "human"` or `live_input: true` for voice) are recorded and deduplicated before terminal paste or `From User:` launch (`delivery: "input"`, `duplicate: true` on retry; ambiguous pastes settle `unknown` without auto-retry). When the terminal's input box holds the human's unsent text, the line goes to the inbox instead: `202` with `held: true` and the reason in `detail` (`message` from `/dispatch`), or `422 composer_held` with `existing_only`. A human line on a cross-person fiber posts back instead of launching (`delivery: "post"`).
  - When forwarding to an unreachable remote owner, queueable agent and human messages are held durably on the forwarding daemon (`$SHUTTLE_DATA_DIR/forward-hold/`) and answer `202` (`delivery: "held"`, `queued: true`, `held: true`, `status: "held_for_host"`, `reason: "host_unreachable"`, `origin`, `fiber_id`, `message_id`, `detail`), surviving restarts and forwarding once when the owner returns; repeating a held `message_id` answers `202` with `duplicate: true` (`409` on conflict). Voice (`live_input`), subscribe-only `notify_when_idle`, `resume_mode: "fresh"`, attachments, and `thread_signal` do not queue and still answer `502`.
  - Doorway-forwarded messages carry `person` and cannot clear asks owed to the local human ([The inbox](../dev/inbox.md#messages-from-another-persons-agent)).

### Messages and peers

- **`GET /peers`** returns `{host, sessions, gaps}`, querying each peer once with `local=true` and addressing sessions as `shuttle://HOST/HARNESS/NATIVE_ID` (`claude`, `codex`, `pi`, `antigravity`).
- **`POST /messages`** accepts `{address, text, from?, wake?, context_if_busy?, message_id?, notify_when_idle?, notify_wake?}` (attachments use [`POST /messages/files`](#fleet)).
  - Receipts report the furthest observed stage (`accepted`, `context_added`, `submitted`, `queued`, `subscribed`, `unknown`, `rejected`) plus `transport` and `detail`.
  - `context_if_busy: true` (with `wake: true`) lets costly idle Claude sessions hold the message as context.
  - HTTP `200` covers processed receipts (including `unavailable`/`session_not_found`/`wake_refused`); `400` covers invalid requests/addresses/`preflight_failed` (releasing the ID); `409` covers `message_id_conflict`; `5xx` covers transport/owner failures. Reusing a `message_id` with identical content returns the stored receipt without resending.

### Files

`/file` serves raw bytes outside the JSON pipeline with `Last-Modified` and weak `ETag` (`W/"sha256-…"` or `W/"stat-…"`), honoring `If-None-Match` (`304`) across owner relays. If the live path is unreadable or gone, `/file` and `/file-info` fall back to the newest retained send copy (`sent-files/`). Before opening a path, a throwaway helper probes `open()` with a 3s timeout (cached 30s) so macOS TCC prompts or stalled mounts answer `403` instead of hanging the daemon.

`/sent-files` (owner-routed, requires `uid`) and `/sent-files/all` (host-scoped) serve `{fullPath, basename, timestamp, sessionId, caption?}` (plus `uid` on `/all`) from `Shuttle.EventStream`'s in-memory index over `events.jsonl` and `events.jsonl.1`, honoring `shuttle sent-files clear` cutoffs.

## How a route is routed

| Pattern | Meaning |
| --- | --- |
| **owner-routed** | Runs locally or forwards to `origin` (explicit unknown origin returns `400` fail-closed; absent `origin` is local, except `GET /fibers/*id` which forwards to `shuttle.host`). |
| **host-addressed** | Same fail-closed `origin` rule for host-level config, stores, quarantine, and deploy state. |
| **host-scoped** | Answers for this machine only (local transcripts, ledgers, event streams). |
| **fan-in** | `/composite` sibling merging local live reads with cached remote feeds and per-origin staleness. |

## Internal

!!! warning "Operator surface, not a stability contract"
    Internal and [Extensions](#extensions) routes move with the board bundle and CLI; `daemon/lib/shuttle_web/router.ex` is the authority.

### Board

| Route | Routing | Purpose |
| --- | --- | --- |
| `POST /transition` | owner-routed | Verdict write (tempered, discarded, awaiting review) |
| `POST /attach` | local | Open a live worker or past-session viewer in local Rex/SSH tmux (`select_only: true` focuses an existing Rex window without launching/raising) |
| `POST /go` | owner-routed | Show a fiber's live worker or view-only Rex place (`{fiber_id, origin, platform?, live_only?}`), or open a global Rex tab (`{"target": "desk"\|"map"\|"channels"}`). The Mac's app moves unless `platform` is `"ios"` or `client_id` names the Rex app that asked |
| `POST /go/link` | owner-routed | The same place as a link, moving no app (`{fiber_id, origin}` or `{"target": …}` → `{url, place}`). `url` is the session and tab as Rex's own Copy Tab Link writes them (`rex://session/session:<id>?window_id=window:<id>`), which opens wherever Rex has the owner's server among its hosts, or null when no link can lead there. On a phone that follows it to a page's tab, the page opens over the tab by itself as soon as Rex is on the screen there. With a target, `show` is the path and query of another of this daemon's pages (`/thread?f=…&view=tapestry`), which then opens there instead |
| `POST /rex/page-focus` | local | iOS `page-holder.sh` Focus-In/tap hook opening loopback URLs in Rex's in-app browser and bouncing worker splits back to Chat; for two minutes after `/go/link` led to a tab, the daemon also looks for a phone showing it and opens what the link was for |
| `GET /palette` | local (cached) | Entries and contextual lifecycle actions for Rex's `⌘P` palette (`session_id`, `window_id`, `block_id`); `show` is `open`, `finished` or `focused` for a part of it |
| `GET /now` | local (cached) | What waits on the human, what runs and what just ended across the fleet, one row a thread with the words to read (`items`, optionally carrying `options`, `decisions`, and `skeptic`), and the agents recent threads ran with the model each runs (`starts`), for Rex's **Shuttle: Now…** |
| `GET /pulse` | local (cached) | Compact four-part fleet summary: reachable/skewed `hosts`, live `workers`, 6-hour `attention` signal ratio, and non-blocking `fuel` headroom from `Shuttle.Quota` |
| `POST /decide` | local ledger + owner delivery | Record reversible structured human decisions (`{fiber_id, origin?, decisions: [{id, choice, label?, value?, default?, note?, kind?, mode?}], deliver?, clear_ask?}`) into `events.jsonl` and optionally deliver one formatted summary to the worker via `/deliver` |
| `POST /skeptic` | owner-routed | Run an on-demand cross-family fresh-context hostile cold-read (`{fiber_id, origin?, agent?, force?}`) via `shuttle skeptic --json`, persisting a `kind: "skeptic"` verdict to `events.jsonl` |
| `POST /palette/focus` | local | Record the focused fiber for a Rex Desk/Map/Channels tab (`{page, fiber_id?, origin?}`) |
| `GET /map/terrain` | local + composite | Aggregated Fleet Map terrain graph, live overlay, DFS fiber `tree`, and `treeLinks`. A leaf's title and uid are left out, and a closed thread is its row in `tree` (`at`) with what the row does not say (cached 120s with stale-while-revalidate, across restarts too; gzip and `ETag`/304; `X-Shuttle-Cache: stale` while a newer map is being built; respects `.gitignore` and `map.json`, whose `quiet` lists continents where an ask shows as resting because it is someone else's to answer) |
| `GET /map/names` | local (cached) | The titles and uids of every fiber in the place at `?under=<path>`, or of the whole map without it: `{tree: [[parent, segment, title, uid], …]}`, whose first row is the place (gzip and `ETag`/304) |
| `GET /map/citers` | local + composite | External citing fibers for `?id=<path>` (`&scope=fiber` for directory index fiber alone) |
| `GET /map/steps` | local + remote caches | Where agents went from the place at `?from=<path>`, most worn first: `{from, to: [[id, sessions, worn, known, week], …]}`. `worn` counts recent weeks more, `known` is the same over every step to that fiber from anywhere. The fleet's count is kept for an hour, once every host has answered or failed |
| `GET /map/findings` | local (cached) | What the fibers on the map leave open and lately found: `{questions: [{text, asks: [id, …]}, …], found: [{note, at, says}, …]}`, `questions` being those no attempt has answered, and `found` holding the outcomes of the last two weeks' notes (gzip and `ETag`/304) |
| `POST /felt-edit` | owner-routed | Shell `felt edit` on the owning host |
| `POST /felt-nest` | owner-routed | Shell `felt nest` on the owning host |
| `GET /search` | local | Search constitution bodies in configured stores |
| `GET /transcripts/search` | local (active backend) | Full-text transcript search (`q`, `host`, `session`, `fiber`, `since`, `project`, `harness`, `backend`, `limit`, `per_message`) |
| `GET /agents` | host-addressed | Effective agent registry (`shuttle agents --json`), each with the model it launches on that host, version included (`model_name`) |
| `POST /agents/effort` | host-addressed | Set or reset (`effort: null`) an agent's default effort override |
| `GET /roles` | local | Deduplicated, sorted role charters (`{slug, id, name, outcome, address?}`) |
| `GET /file-info` | owner-routed | Existence, mtime, size, and `readable` without downloading bytes |
| `GET /drawing` | local | The first screen of an HTML page as a phone sees it, in the [drawing operations of the phone widgets](../dev/widgets.md#a-page-as-a-drawing): `{light, dark}` for the page at `path` on `origin`, as it was `at` its `modified_at` (`ETag`/304). A headless Chrome on this host draws it in about a second, once for each version of the page; 502 with the reason where it can't |
| `POST /fibers/<id>/change` | owner-routed | Bake constitution change into host cache (`{origin?, pr?}` → `{path, report}`; coalesced per fiber/PR) |
| `GET /changes/<id>` | owner-routed | List `shuttle.change.prs` metadata from GitHub via `shuttle change <id> --list --json` |
| `GET /file-assets/:origin/*path` | owner-routed | Path-shaped `/file` alias so HTML reports resolve relative CSS/images/scripts. A page asked for by a frame with `drawn=1` hands that frame a drawing of itself |
| `GET /felt-stores` | fleet-aggregating | Registered stores and `browser_capable` across hosts |
| `POST /felt-stores` | host-addressed | Save `felt_stores` / `notes_only` lists (`expected_digest` for `409` optimistic concurrency) |
| `GET /config` | host-addressed | Metadata for all five operator config files (`stores`, `projects`, `agents`, `remotes`, `host`) |
| `GET /config/:id` | host-addressed | Raw text + `digest` (plus `entries`/`notes_only`/`mounted` for path lists) |
| `POST /config/:id` | host-addressed | Validated raw-text replacement (`expected_digest` → `409` on conflict, `400` on grammar error, `503` if validator could not run; empty text deletes file) |
| `POST /fleet/remotes` | host-addressed | Add, replace, or remove a remote (`shuttle remotes add\|rm`) |
| `POST /projects` | host-addressed | Register a picker project or replace the list (`expected_digest`) |
| `POST /choose-folder` | host-addressed | Open native folder picker on host (5-minute timeout) |
| `GET /transcript/usage` | host-routed | Latest context tokens, window, cached tokens, `cache_warm_until`, `cache_ttl`, and `hit_share` from transcript tail (last 16 MiB; no live worker needed) |
| `GET /sessions/links` | host-routed | Batch lookup (≤ 50 sessions) for transcript availability and bridged `https://claude.ai/` Remote Control URLs |
| `GET /state/composite` | fan-in | Local [`GET /state`](#fleet) plus per-origin remote snapshots |

Outside `/api/v1`, `GET /` serves the board shell (`index.html`), and `GET /thread`, `/desk`, `/map`, `/channels`, `/decide` serve standalone pages (`pages.html`).

#### The operator files

`GET`/`POST /api/v1/config/:id` reads and replaces the raw text of `~/.config/shuttle/{stores,projects,agents,remotes,host}.json` on the owning host without dropping unknown keys. Writes validate first through the owning CLI (`shuttle remotes list`, `shuttle agents`, `shuttle host`, or daemon shape-check for `stores`/`projects`): `400` returns the validator error verbatim, `409` signals an `expected_digest` conflict (also on `/felt-stores` and `/projects`), `503` means the validator could not run, and empty text removes the file.

#### Ledger composites

| Route | Reads | Serves |
| --- | --- | --- |
| `GET /sessions/composite` | local + remote caches | Cross-host fiber/session pairings (`uid=` filter) |
| `GET /commits/composite` | local + remote caches | Cross-host commits and `--shortstat` counts |
| `GET /sent-files/all/composite` | local + remote caches | Cross-host sent-file pushes |
| `GET /channels/dismissed` | local + remote board feeds | `{dismissed, pinned, order, reach_ms}` over 14-day reach |
| `POST /channels/dismiss` | local CLI write | Append a `dismissed` board record (`{key, fiber?}`), or one for each of `{keys}` in order |
| `POST /channels/pin` | local CLI write | Append a `pinned` board record (`{key, fiber?}`) |
| `POST /channels/order` | local CLI write | Append an `ordered` board record (`{keys}`) |
| `GET /board/marks` | session + commit composites | Per-UID `{launches, commits}` over 14-day reach (filtering restart bursts/retries) |
| `POST /board/holdings` | local file write | Append PWA memory telemetry line to `<data dir>/tmp/board-holdings.jsonl` |
| `POST /board/open` | fleet broadcast | Ask every `/voice/events` client to show `{fiber_id, origin?, page}` |

Composites refresh remotes on demand (1-minute cache, 5s fetch timeout, disk fallback under `remote-temporal/<feed>/`, marked `stale` after 10m) and return weak `ETag`s (`304` on match).

### Fleet

| Route | Routing | Purpose |
| --- | --- | --- |
| `POST /claim` | owner-routed | Register a live terminal session (`tmux_session`, `tmux_pane`, optional `harness_pid`) as a fiber's worker |
| `POST /migrate` | local owner | Move a live worker between two fibers on the same host ([Worker migration](#worker-migration)) |
| `POST /rehome` | orchestrated | Move a constitution to `target_host` (`{fiber, target_host, origin?, project_dir?, fiber_path?}`); `504` `takeover_unconfirmed` = the target may still take it over and nothing was released, so send the same move again |
| `POST /sessions/resume` | local | Resume a past session (fiber's own or standalone terminal) |
| `POST /sessions/input` | host-addressed | Paste `{session_uuid, text}` into a live owned Codex or Antigravity terminal (`404`/`409`/`503` = nothing typed, `409 composer_held` because its input box holds the human's unsent text or cannot be read; `502` = ambiguous) |
| `POST /sessions/receiver` | host-addressed | Probe live native Codex PID and process start for `{session_uuid}` |
| `POST /sessions/prepare-terminal` | host-addressed | Recreate a missing terminal viewer for an owned Codex thread without starting a turn |
| `POST /thread-signals/current` | owner-routed | Check whether a queued thread lifecycle signal is still current ([below](#post-apiv1thread-signalscurrent)) |
| `POST /messages/files` | host-addressed | Deliver a session message with 1–8 SHA-256-verified attachments (≤ 20 MiB total) |
| `POST /crossing` | local or doorway-relayed | Forward a cross-person post or message to a collaborator's doorway ([Crossing](#crossing)) |
| `POST /crossing/arrive` | local (trusted people) | Receive a cross-person post or message from a trusted co-tenant daemon ([Crossing](#crossing)) |
| `GET /state` | local | Poller snapshot (workers, blocked, `pending_launch`, standing, quarantine, `doorways`, `poll_health`; generation `ETag` + `X-State-Age-Ms`) |
| `GET /terminals` | host-addressed | Live Shuttle-launched terminals on `origin`, fiberless ones included |
| `GET /fibers` | local | All fibers in configured stores (`?fields=index` cached 30s with strong `ETag`; `?shuttle=true` serves Poller owner feed) |
| `GET /threads/*id` | local (cached feeds) | Constitution's thread tree with `stale`, `host_unreachable`, `owner_cache_state`, and `pending_results` |
| `POST /project-dir/resolve` | host-addressed | Validate and expand `{path, origin?}` via `shuttle resolve-dir` |
| `POST /document-changed` | local | Hint Poller to re-read `{fiber_id}` promptly after a local CLI write |
| `GET /sessions/recent` | host-routed | Sessions with transcript activity since `since` (`host`, `harness`) |
| `GET /transcript` | host-routed | Native transcript availability receipt (`source_path`, `byte_count`, `sha256`) |
| `GET /transcript/raw` | host-routed | Exact native JSONL bytes (`X-Transcript-Byte-Count`, `X-Transcript-SHA256`) |
| `GET /debug/profile` | host-scoped | Blocking VM/CPU profile (`?seconds=1..300`, optional `&mode=cpu` for 1–10s function/HTTP counts; `409` if concurrent) |
| `POST /quarantine/release` | host-addressed | Release boot quarantine (optional `expected: {incarnation, release_path}` → `409 incarnation_mismatch`) |
| `POST /remotes/:name/reset` | host-addressed | Reset recovery backoff for a degraded/tripped remote (`409` if healthy) |
| `POST /deploy/runs` | host-addressed | Create a deploy run directory under `~/.shuttle/deploy/runs/<id>` (24h retention) |
| `PUT /deploy/runs/:id/files/:name` | host-addressed | Upload raw file bytes into a deploy run |
| `POST /deploy/runs/:id/start` | host-addressed | Launch `bash launch` detached without release ERTS env (`409` if already started) |
| `GET /deploy/runs/:id/output?offset=N` | host-addressed | Stream deploy output from `N` with `x-deploy-status` on exit; updates heartbeat |
| `POST /deploy/runs/:id/cancel` | host-addressed | Signal deploy cancellation (`<dir>/cancel`) |
| `DELETE /deploy/runs/:id` | host-addressed | Remove a finished/unstarted deploy run (`409` while running) |

#### Crossing

`POST /crossing` takes `{person, envelope, relayed?}` (32 MiB cap; `envelope` holds ULID `id` within 14d, `post`, `files`, and for messages `to` fiber UID, `turn`, `message_id`). The host whose `people.json` defines `person`'s `doorway` verifies `/proc/net/tcp` port ownership for loopback doorways or dials verified HTTPS (via `Shuttle.TailnetDial` on userspace `tailscaled`) for `https://<host>.ts.net` doorways, and posts to their `POST /crossing/arrive`; other fleet hosts relay once (`relayed: true`) to the remote listing `person` in `/state`'s `doorways`. Unreachable agent messages are persisted in `~/.shuttle/crossing-outbox/` and answered `202` with `queued_for_peer: true`; active refusals (`4xx`) and redirects are never queued. Status codes: `200`/`202` delivered or queued, `400` bad body, `404 no_doorway`, `409 message_id_conflict`, `502 doorway_unreachable`, `504 crossing_unconfirmed`.

`POST /crossing/arrive` overwrites `post.from` with the trusted caller's configured name and invokes `shuttle board receive --from <person>`: posts record on the board (`200 {crossed: true, delivery: "board"}`); messages forward to the fiber's owner via `/deliver` with `person` (`422` on refusal or owner self-calls).

#### Ledger feeds

| Route | Reads | Serves |
| --- | --- | --- |
| `GET /sessions` | `sessions.jsonl` | Fiber/session pairings (`uid=` filter) |
| `GET /commits` | `commits.jsonl` | Session-attributed commits with `--shortstat` counts |
| `GET /steps` | `visits.jsonl` | Sessions that went between two fibers, by week |
| `GET /sent-files/all` | `events.jsonl` | All sent-file events on this host |
| `GET /board` | `events.jsonl` | Host-local board records since `since_ms` (`ETag`/`304`) |
| `GET /board/family` | local + remote board feeds | Family board (`fiber` or `session` or `all=true`, `since_ms`, `viewer`) returning `{family, viewer, records, reach_ms, waiting, read, decisions, skeptic, superseded_by}` |
| `GET /board/posts` | local + remote board feeds | Search and filter board posts across the fleet's retained board window (`q`, `person`, `channel`, `since`, `fiber`, `limit`) |

`/board/family` computes `waiting` across the full 14-day reach (newest `post`/`asked`/`closed` addressed to a person, `no_reply` posts aside, without a subsequent reply/clear/rest/verdict/dismissal) and orders remote records by `received_at`. `records` start at `since_ms`; without it they reach back 24 hours for a family and only 6 hours for `all=true`. `since_ms=0` returns the full reach. `read` is what the human has read over the same reach, by channel key or fiber uid: `{here, elsewhere}`, the newest `read:<key>:<ms>` dismissal written on this host and on any other, less those an `unread:<key>:<ms>` reaches; a fiber's `read` leaves its line in `waiting`.

#### Worker migration

`POST /migrate` takes `{from, to, session_id?, tmux_pane?, rest?, disabled?}` for two fibers on the same host (destination workerless). Serialized with polling, it updates both runtime blocks via `LifecycleStore`, renames tmux sessions in place (preserving Codex native thread identity), moves watcher and bindings, and leaves the source active (`rest: true` → Resting; `disabled: true` → Drafts; mutually exclusive).

A durable migration journal under `$SHUTTLE_DATA_DIR/migrations/<sha256(host-id)>/` pins session identity, backend coordinates (tmux session ID, creation time, pane IDs/PIDs), and before/after touched fields before any move so boot recovery finishes or reverses interrupted moves before adoption/dispatch. Only the frozen host identity may replay its namespace; never rename namespaces or edit journal hosts, and finish recovery before changing `~/.shuttle/host`. Unresolved, schema-invalid, or `backend_identity_mismatch` journals hold all launches (`reconciliation_hold` in `/api/v1/version` and `shuttle doctor`; `shuttle daemon release` cannot clear it).

**Operator recovery for an invalid or unresolvable journal:**
1. Stop the daemon and back up the named journal file outside the migrations directory.
2. Inspect both fibers, the session ledger, and the live terminal backend to identify which fiber owns the surviving conversation, and repair its runtime/assignment fields without stopping the conversation (for `backend_identity_mismatch`, preserve the replacement conversation and reconcile the original separately).
3. Either restore a valid journal to let recovery finish, or — only after manual reconciliation — move the invalid/unresolvable file out of the migrations directory.
4. Restart the daemon, verify `shuttle doctor` reports no hold, and release the boot quarantine. (Deleting a journal without reconciling discards the duplicate-launch guard.)

Responses: `200 {ok: true, from, to, session_uuid}` (idempotent retry), `422` (`not_installed`, `already_running`, `other_host`, `same_fiber`), or `503` (incomplete rollback / unresolved recovery).

#### POST /api/v1/thread-signals/current

Validates a queued thread lifecycle notice (`{message_id, text, signal?: {uid, verb, stamp, owner}}`) against the owner's fresh fiber, returning `{current: true|false}` (`503` on unreachable owner/read error so the inbox retains the notice for retry).

## Extensions

### voice

Listen dictation requires `hark` (`sources: []` when absent; `["desktop", "phone"]` on macOS; `["phone"]` elsewhere).

| Route | Routing | Purpose |
| --- | --- | --- |
| `GET /voice` | recorder-routed | Full Listen state (`available`, `sources`, `enabled`, `muted`, `follow`, `system_audio`, `source`, `launch`, `state`, `mode`, `target`, `destination`, `pending`, `preview`, `level`, `muted_speech`, `last`, `error`, `recorder`) |
| `GET /voice/transcript` | recorder-addressed | Recorder-local day transcript `{date, rows, recorder}` (`date`, `fiber`, `since`; `Cache-Control: no-store`; rows under `<data dir>/transcripts/YYYY-MM-DD.jsonl` include `held` and `recovered`) |
| `POST /voice` | recorder-routed | Update `{enabled?, muted?, follow?, meeting?, system_audio?, words?, quiet_seconds?, pinned_quiet_seconds?, speech_minutes?, source?, target?, viewing?, recorder?}` (`viewing: {fiber_id, origin?, name?}` is the thread on screen where Listen was pressed: following starts there. Without `recorder`, a start goes to a host already listening, else to the Mac whose Rex is viewing this host, else here; pinning requires `follow: false`; meetings require enabled + pinned + target and auto-end after 20m quiet) |
| `POST /voice/target` | recorder-routed | Set following target `{fiber_id, origin?, name?, recorder?, phone?}` (appends to `voice-routes.jsonl`). `phone: true` is another host's report that the phone opened the thread there; the target moves once the phone has left the recorder's own Rex |
| `POST /voice/watch` | local | `{recorder, seconds}` (up to 300): report to a listening `recorder` when the phone opens a thread in this host's Rex. Listeners renew it; it ends by itself |
| `POST /voice/toggle` | recorder-routed | Start Listen unmuted when off; otherwise flip mic mute |
| `POST /voice/discard` | recorder-routed | Drop unsent buffered words and return count |
| `POST /voice/recover` | recorder-routed | Transcribe held muted speech into the day transcript (never delivered to a worker; see [Muted speech](#muted-speech)) |
| `GET /voice/events` | recorder-routed (`target`), local (`focus`) | SSE stream carrying `target`, `focus` (`?rex=1`), `page` (`POST /board/open`), and `board` events: a bare `board` on connect and within a second of a change to `GET /fibers/composite?archived=false` or the family board, for the page to read them again |
| `GET /voice/audio` | recorder-addressed | WebSocket for launch-bound phone PCM (`?recorder&launch`; signed 16-bit LE 16 kHz mono PCM; no replay; `426`/`403`/`409`; close codes `4404` refused, `4410` ended, `4409` replaced) |

Unaddressed phone requests (and requests on a daemon without local voice) probe fleet daemons once (800 ms, cached 30s) for a desktop-capable recorder; use the returned `recorder` for subsequent calls. `voice.json` defaults to `{"enabled": false, "follow": true, "system_audio": false, "words": 200, "quiet_seconds": 15, "pinned_quiet_seconds": 120, "speech_minutes": 10}`. Following drops cold-target batches unless closed with standalone `send`; pinned listening starts cold workers automatically.

#### Muted speech

While muted, `hark` retains up to the newest 6 hours of muted audio beside the transcript (`held/<pid>.json`, surfaced in `GET /voice` as `muted_speech: {seconds, since, recovering}`) until the recording process stops (ending a meeting keeps it). `POST /voice/recover` replays held audio in ≤ 20-minute background batches into the day transcript stamped `recovered: true` at each utterance's spoken-time route (readable in **Today's transcript** and `shuttle listen`), never delivering it to any worker.

### speak

Spoken outbox (`Shuttle.Speaker`; `shuttle say` drives it; journaled across restarts). A host speaks when it has `pocket-tts`, `ffmpeg` and a player: `afplay` on macOS, `paplay` and a PulseAudio or PipeWire server on Linux, where lines go to the default speaker. A headless Linux host has no real one until something brings it, as Rex does while a phone has Rex Speaker on (a sink Rex leaves behind counts for nothing without an app connected); until then `heard` is false and lines wait, unrendered, so `pocket-tts` is not started for nobody. A line still waiting `speech_minutes` after it was said is dropped.

Unaddressed requests go to the first host whose speaker is heard, this one first, else to one that can hold the line.

| Route | Routing | Purpose |
| --- | --- | --- |
| `GET /speak` | speaker-routed | Outbox state (`available`, `heard`, `speaking`, `queued`, `held`, `inbox`, `paused`, `muted`, `error`, `recorder`) |
| `GET /speak/voices` | speaker-routed | `{voices: [{name, kind, role}]}` available voices and claiming roles |
| `POST /speak` | speaker-routed | Queue `{fiber_id, text, voice?}`, toggle `{muted}`, or drive held cards (`{inbox: "play"\|"next"\|"stop"}`) |

### rex

| Route | Routing | Purpose |
| --- | --- | --- |
| `POST /terminal/reveal` | host-addressed | `{name, select_only?}`: select this host's Rex worker in an attached Rex app client (`422 no_app_client` with optional `endpoint`/`tailscale_state`) |

### remote-control

| Route | Routing | Purpose |
| --- | --- | --- |
| `GET /remote_control` | host-scoped | `{hosts: [...]}` reconciled status for folders in `host.json`'s `remote_control` (`state`, `dir`, `args`, `pid`, `started_at`, `restarts`, `last_exit`, `next_attempt_at`, `message`; UTC ISO 8601) |
