# Daemon HTTP API

The shuttle daemon binds `127.0.0.1:4000` and serves its whole surface under
`/api/v1`. This page groups the routes by module, so a client can tell which
routes it can rely on and which it can ignore.

| Module | What it is for | Stability | Routes |
|---|---|---|---|
| [Core](#core) | Reading the fleet and its fibers, and acting on them: what any UI builds on | Stable, described by an OpenAPI contract | 15 |
| [Board](#board) | What the board UI alone needs | Internal: moves with the board bundle | 31 |
| [Fleet](#fleet) | Legs the `shuttle` CLI and other daemons call, and operator diagnostics | Internal: moves with the CLI (`contract_level`) | 26 |
| [Extensions](#extensions) | `voice`, `speak`, `rex` and `remote-control`, each needing software beyond a plain daemon | Internal; optional | 13 |

Paths in the tables omit the `/api/v1` prefix.

## Core

The core routes are stable.
The OpenAPI document `contract/shuttle-api.json` in the repo describes them, and every daemon serves the copy built into it at `GET /api/v1/contract`:

```bash
curl -s http://127.0.0.1:4000/api/v1/contract | jq
```

`GET /version` reports `api_level`, an integer.
Adding a route or an optional field leaves it alone; removing or renaming anything in the contract raises it by one.
A client states the level it was built against and warns when the daemon's is higher.
`api_level` is separate from `contract_level`, which pins the daemon to the CLI it shells.
Responses may carry fields the contract does not name; clients ignore them.

A personal UI placed in `~/.config/shuttle/ui/<name>/` is served at `/ui/<name>/` on the daemon's own origin, so it may send write requests; see [Personal UIs](../shuttle/configuration.md#personal-uis).
Other browser origins are read-only.

The routing column names one of the patterns in [How a route is routed](#how-a-route-is-routed).

| Route | Routing | Purpose |
|---|---|---|
| `GET /version` | local; `origin` forwards to that owner | Daemon build stamp and liveness probe — see [Version and boot](#version-and-boot) |
| `GET /whoami` | local | Who the daemon takes the caller to be: the owner or a trusted person — see [Callers](#callers). Open to trusted people. Available while booting |
| `GET /contract` | local | The OpenAPI document for the stable routes, as built into this daemon. Available while booting |
| `GET /fleet` | host-addressed | A host's fleet as rows: the normalized fleet file and its discovered tailnet peers (each row's `source` says which), joined to live reachability and each remote's build |
| `GET /peers` | fleet fan-in | Discover addressable live sessions; `?local=true` serves only this daemon's owner-local sessions |
| `GET /fibers/composite` | fan-in | The cross-host board feed, with reconciled per-host liveness. `?archived=false` leaves out tempered and discarded fibers (the board's polled live read); `?archived=only` serves them alone (its archive, read on demand). Both drop `shuttle.resolved.agent`. With `?archived=false`, a fiber another person of a shared store [posted from](../dev/family-board.md#posts-and-messages-between-people) that has no other row in this read has one with `from: <person>`: its `fiber.id` is the uid, its `outcome` their newest post, and nothing but `/dispatch` or `/deliver` with the human's line applies to it |
| `GET /fibers/*id` | owner-routed | One fiber by canonical id, body fetched from its owner |
| `GET /sent-files` | owner-routed | One fiber's sent-files trail from `events.jsonl`, capped at 50 |
| `GET /file` | owner-routed | Raw bytes by absolute path, with `ETag` / `Last-Modified` conditional GET; HTML, XHTML and SVG carry a CSP sandbox without `allow-same-origin` |
| `POST /capture` | owner-routed | Launch an agent from a free-text prompt to file and claim a constitution |
| `POST /fiber/create` | owner-routed | Create a fiber |
| `POST /dispatch` | owner-routed | Launch a worker for a fiber now, bypassing the poll |
| `POST /inbox` | owner-routed | List or cancel pending fiber entries: `{fiber_id, origin?, action: "list"\|"cancel", message_id?}`. List answers `{entries: [...]}` with delay times, first lines and overdue wait reasons; cancel moves a pending entry to offered as cancelled, refusing a delivery in flight |
| `POST /deliver` | owner-routed | Enqueue agent text in a fiber's inbox, then consume it (`consumed` reports the live action); a dormant or fresh launch obeys its gates. Human lines are recorded before typed paste or a From User launch. `message_id` deduplicates. See [inbox internals](../dev/inbox.md) |
| `POST /messages` | host-addressed | Deliver a durable, idempotent text message to an exact `shuttle://HOST/HARNESS/NATIVE_ID` address |
| `POST /lifecycle` | owner-routed | Invoke a named lifecycle action on a fiber — see [below](#lifecycle-actions) |
| `POST /kill` | owner-routed | Hard-kill a live worker; writes no lifecycle verdict. `{fiber_id, origin?}` names a fiber's worker; `{terminal, origin?}` names a worker terminal, for a worker with no fiber such as an unclaimed capture: a tracked worker's name gets the fiber kill's teardown, any other live terminal Shuttle launched is stopped through its terminal backend, and any other name answers `killed: false` |

### Version and boot

`GET /version` is the daemon build stamp and liveness probe, including `ready` and boot duration; deploy verifiers require matching `git_short_sha`, fresh `booted_at`, canonical `release_path`, `ready: true`, `contract.ok: true` with `contract.observed` equal to `contract.expected` (`contract.error` says why the latest check could not run), explicit `reconciliation_hold: null` and a nonempty `incarnation`; also carries `host` (the frozen host id this daemon dispatches under, by which other daemons' discovery names it), `listen`, `host_class`, peer-gate mode/uid/source, `identity` (see [Callers](#callers)), `stores` (each store it watches as `path`, `starts_work`, and `listed`, false for one reached only through a mount), `tailnet_dial` (with `socket_source`: `configured`, `default`, `system` or `none`, and `default_socket_refused` when an untrusted default socket was passed over), and `discovery` (this daemon's tailnet peer discovery: `enabled`, `state` of `pending`/`ok`/`unavailable`/`disabled`, `via` of `cli`/`localapi`, `error`, `last_run_at`, the `peers` found with `name`, `url`, `dns_name` and `last_seen_at`, and the nodes `rejected` with a `reason`).

```bash
curl -s http://127.0.0.1:4000/api/v1/version | jq
```

`GET /api/v1/version` includes `terminal`, the local host's configured `tmux` or `rex` backend.

`release_path` is the absolute root of the release the running VM booted from, or `"unknown"` when running under Mix.
It describes the current process, not the release selected for the next boot in `~/.shuttle/repo`.
`shuttle daemon status` includes this field even when it prints the state response.

The endpoint binds before synchronous store resolution, orphan adoption,
event-stream seeding, and Tailnet bridge reconciliation finish. Until every
application child has started, `/version` returns HTTP 200 with `ready: false`
and a boot duration. Routes that depend on initialized state return HTTP 503
with `{"error":"booting","ready":false,...}` and no `Retry-After` header.
The liveness-safe exceptions are the board shell `GET /`, static assets (served
before the gate), `GET`/`HEAD /version`, `GET /peers`, `GET /sessions`, and
`POST /messages` plus `/messages/files`. Session discovery and direct message
delivery do not call into the initializing Poller. Remote message delivery can
still return its explicit `no_bridge` result before this host's Tailnet bridge
has initialized. `shuttle daemon status` reports a bound listener as alive while
booting, and the launcher polls every five seconds until it is ready or stops
answering.

A TailnetDial bridge is `ready` when its private listener is bound and no
dial/relay failure is recorded. Upstream reachability is observed on actual
requests, not by a synthetic probe. A recorded request error clears when a
later dial succeeds; a relay error from that request can set the status back
to `error`.

A TCP peer refused by the uid gate receives HTTP 403 before static assets
are served or a request body is parsed. Exposed hosts refuse TCP listeners at
boot; this response also describes the gate's defense-in-depth behavior if an
exposed TCP request reaches the plug:

```json
{"error":"peer_refused","reason":"uid 2000 is not the daemon's uid 1000"}
```

When `/proc` cannot resolve the peer, `reason` is
`"peer uid unresolved: no matching /proc TCP row"`. When the connection's row
has no owning socket — the client closed it, usually after timing out, before
the daemon read the request — `reason` is `"peer closed its connection before
the daemon read the request (its /proc TCP row has no owning socket)"`. The
`shuttle` CLI reports a refusal as `daemon at <url> refused this connection
(403 peer_refused): <reason>`. The `peer_gate` field on
`GET /version` reports whether this admission check is active for the daemon's
bound class and listener.

### Callers

With a [people file](../shuttle/configuration.md#who-may-call-the-daemon) on
the host, every request is resolved to the owner, a trusted person or nobody
before static assets are served or a body is parsed. Every route is the
owner's alone except two a trusted person may also call:
`POST /crossing/arrive`, where their daemon hands over a post or a message
([below](#crossing)), and `GET /whoami`:

```json
{"as":"trusted","person":"sam","login":null,"uid":1001,"via":"local","identity":"on","host":"hub"}
```

`as` is `owner` or `trusted`. A co-tenant named by Unix uid has `uid` set; a
caller named by Tailscale login has `login` set. `via` is `local` for a
co-tenant and for a request with no proxy headers, and `proxy` otherwise;
`identity` is `off` on a host with no people file, where every caller is the
owner. A caller the daemon cannot name receives 401, and a trusted person on
one of the owner's routes receives 403:

```json
{"error":"caller_unknown",
 "caller":{"as":null,"person":null,"login":"kim@example.net","uid":null,"via":"proxy"},
 "message":"GET /api/v1/fleet is for the owner alone, and this daemon does not know who you are: the Tailscale login kim@example.net is not in this host's people file."}
```

```json
{"error":"owner_only",
 "caller":{"as":"trusted","person":"sam","login":null,"uid":1001,"via":"local"},
 "message":"GET /api/v1/fleet is for the owner alone. This daemon takes you to be sam (uid 1001), a trusted person."}
```

The `shuttle` CLI prints either as `daemon at <url> refused this connection
(<status> <error>): <message>`. `GET /version` carries `identity`:
`checking` (`on`, `off`, or `invalid` when the file cannot be read),
`people_file`, `trusted` (how many trusted people, when on) and `error` (why
the file is invalid). While tailnet peers can reach a TCP listener around
`tailscale serve`, every TCP caller but a named co-tenant receives the 401,
`GET /version` included, and its `message` says why.

### Fiber feeds

Every `/composite` route and `/state/composite` return a weak `ETag` and
`Cache-Control: no-cache`; a matching `If-None-Match` answers 304 without
encoding the body, and the ledger composites without reading their ledgers. The bodies carry no per-poll bookkeeping, so a
304 means nothing a reader draws has changed: an origin reports
`last_polled_at` only while it is stale (the instant its data dates from), and
the fibers composite reports each origin's `cache` as its `state` alone. The
board keeps its existing copy on a 304 and tracks poll time itself.

The owner feed (`GET /fibers?shuttle=true`) and the fibers composite's local
origin serve the daemon's last observed owner rows after a restart
(`$SHUTTLE_DATA_DIR/local-fibers/<host>.json`) until its first successful
listing replaces them, always with `cache.state` `cold` (even if a failed
initial listing left the underlying cache `partial`), the local origin `stale`,
and no `ETag`. A viewer that has already observed a remote owner (including
warm-empty) keeps its own rows when that owner answers cold; only a viewer with
no prior observation seeds from the owner's cold rows, and either way the rows
stay stale until a warm feed arrives. Dispatch never reads them.

Each constitution entry in the owner's Desk feed has `orchestrator`: the wire id of its nearest strict ancestor carrying a `shuttle:` block and no tempered or discarded verdict, or null for a top-level constitution.
The relation skips intervening ordinary fibers and retains ancestors owned by another host, even though those ancestors do not appear in this owner's rows.
Containment uses canonical slugs within each felt store; existing fiber, path, report and runtime fields remain unchanged.
A fiber with an `outcome-at` frontmatter stamp carries `fiber.outcome_at`, the instant its outcome was written; the field is absent without a stamp.

Every constitution entry a daemon serves (its owner feed, `/fibers/:id`, and
the listings) carries `column` and `turn`, read against the worker runtime
that daemon serves on the row (`Shuttle.Lifecycle`); a document read serves
none, so its pair is the constitution's at rest. `column` is the Desk column:
`drafts`, `in_flight`, `awaiting_review`, `orchestrator_review`, `tempered`, `discarded`, `resting` or
`roles`, by the rule `shuttle status --json` reports. `turn` is whose move it
is: `question`, `blocked` or `idle` (the human's), `working`, `starting` or
`no-signal` (the worker's), or `none`. The daemon answers Claude Code's folder-trust
dialog itself at the first poll that sees it on the worker's screen. A worker whose harness
has not written its session's transcript in the five minutes since launch never began its
first turn (its harness is stopped at a startup prompt the daemon did not answer): its
runtime carries `state: "blocked"` and a `launch_error` saying so, and its
turn is `blocked` until the transcript appears. The composite carries each remote
owner's pair unchanged. Shuttle's resolved view under `fiber.shuttle.resolved`
carries a standing schedule's `next_due` and, when it can be said plainly, its
`schedule_text` (`weekdays 9:00`).

An owned constitution entry with no live worker carries `pending_results` while something waits for its next worker: the number of entries in its inbox that no worker has taken, plus thread results addressed to it still in the owner's routing inbox.
The field is absent when nothing waits or a worker is live.
The owner counts after each poll's delivery pass, so a count trails a new arrival by up to one poll; the composite carries each remote owner's count unchanged.

The owner feed's live-worker `runtime` carries `tasks` beside its existing `phase` and session fields.
Each task has `{id, subject, status, activeForm}`; `activeForm` is null when the harness supplies none.
The asynchronous daemon poll reads Claude Code's session task directory in numeric id order and follows Codex's native transcript for the latest valid `update_plan`.
Missing or malformed task records yield no tasks; a worker without a checklist has `tasks: []`.
The snapshot's running-worker rows carry the same checklist, and the owner feed performs no harness filesystem reads while serving a request.

### Fiber creation

`POST /fiber/create` takes `{id, name, body?, frontmatter?, origin?, uid?}`.
The owning daemon addresses `id` in its configured namespaces, without requiring the immediate parent document to exist.
The nearest existing ancestor determines the physical namespace and local address, including through linked project stores.
A project whose `.felt` points into a subtree uses the enclosing store's namespace, so the project prefix is not added again.
It validates an armed constitution's `project_dir` on that host and stamps its `shuttle.host`.
Without an existing ancestor, creation prefers the cwd's namespace when that namespace is polled, then the primary store. The worker cwd does not create or register a store.
The owner resolves and checks the intended physical destination before writing and checks the resulting path before confirming; a path outside every polled store is refused.
Transferred UIDs already present on the owner are refused; unreadable matching UID candidates are resolution failures, not permission to transfer.
The response is `{id, path, uid, host, status}` after an exact read-back; `id` echoes the requested namespace address and `path` identifies the physical destination.
Before cross-host creation or `resume --project-dir`, the CLI reads the owner's live `/version?origin=<owner>` and requires `contract_level >= 31`.
`GET /version` publishes `contract_level` even while the daemon is booting; with `origin`, it forwards to that owner.
`path` is the owner's Markdown filename, `uid` is the intrinsic fiber identity, and `host` and `status` confirm the owning host and persisted status.
A resumed local draft is retained unless the response confirms the requested identity and armed status.
A supplied `uid` preserves an existing document's identity during transfer.
Metadata injection uses a locked source-digest check.
A concurrent edit is retained and reported as a create error; the initially created fiber remains present, so inspect it before retrying.
An unavailable owner fails the request, and a duplicate document is refused rather than overwritten.

### Lifecycle actions

`POST /lifecycle` takes `{fiber, action, origin?}` plus the action's own
fields, and runs the matching `shuttle <action>` on the owning host:
`install`, `repeat`, `reshape`, `pause`, `rest`, `resume`, `close`, `reopen`,
`set-model`, `set-agent`, `role`, `seat`, `channel`, `set-outcome` or
`uninstall`; `ask-clear` runs `shuttle ask <fiber> --clear`.
Lifecycle requests can carry `fiber_path`, an exact namespace path verified against the requested UID before a full UID search.
A stale or mismatched hint falls back to UID resolution; it never changes the requested identity. Hint read errors and timeouts are resolution failures, not stale hints.
The writer reads the resolved address directly, without convenient lookup or remote fallback. UID-less documents retain exact path addressing even if the file disappears between resolution and the write.
An authoritative miss returns 404 with `{error_code: "fiber_not_found", host, fiber, error}`.
Ambiguous identities and resolution failures are not misses and never authorize a draft transfer.
The `role` action takes `role: <role-slug>`, or `clear: true` to remove both role and seat.
An optional `new_name: "Office name"` passes `--new "Office name"` to the CLI to create a missing charter in the shared namespace.
Existing charters are preserved, and without `new_name` the charter must already exist.
The `seat` action sets `shuttle.seat: true` and requires an assigned role; `clear: true` removes the seat field.
The `channel` action takes `channel: "<name>"` to set `shuttle.channel` (trimmed; an empty or multi-line name is a 422 refusal), or `channel: null` or no `channel` key to remove it; any other value is 400. It accepts a constitution of any status, closed included, and changes nothing else in the document.
The `ask-clear` action withdraws the worker's outstanding question (`shuttle.ask`) as the human's: it runs `shuttle ask <fiber> --clear --answered-by human`, whose family-board row names the human. A fiber with no question succeeds and records no row.
`resume`, `role`, `seat`, `channel`, `ask-clear` and `rest` run the Shuttle CLI's write verb (`shuttle <verb> <fiber> --local`; `ask` without `--local`) inside the
owning daemon's Poller, serialized with its state changes — a rest then stops
any live worker through its backend — which then refreshes
that fiber's document cache; a poll read in flight sees the old document or
the new one, whose status and `handed_off_at` land in one atomic write. The
outcome is always kept. A success is 200 with the Shuttle CLI's output as
text. A Shuttle refusal is 422 with `shuttle exited <status>: <message>`; an
unknown action or a missing field is 400.

Lifecycle requests, dispatch requests (including remote `reopen`), and `GET /fibers/*id` return 404 when the owning daemon lacks the document.
The error names the host and fiber identifier.
Lifecycle identifiers are intrinsic ULIDs or exact enclosing-store-relative paths; an absent path never falls back to its last segment.
The CLI forwards the ULID when the fiber has one.
`resume` accepts `project_dir` in the same serialized write that arms the constitution.

A `resume` may carry the caller's copy of the constitution: `document` (the raw fiber file text) and `carry: true` to insist on it.
Before resuming, the owner runs `shuttle adopt <fiber> --document-file <file> [--carry]` in its Poller.
A copy the owner holds (its `shuttle:` block names the owner) stands unless `carry` is set, and any other copy is replaced by the caller's document, keeping the owner's path and identity.
adopt's line, which says what the owner kept or took and what differed, precedes the resume's output; an adopt refusal is 422 and the resume does not run.
A request without `document` adopts nothing.
No request runs Git or `felt sync`; remote creation writes the document through `POST /fiber/create`.

### Capture

`POST /capture` accepts `{prompt, project_dir, agent?, effort?, chrome?, origin?}` and launches an agent through the selected terminal backend.
The prompt and project directory are required; the agent files a constitution and claims it through `/claim`.
A successful response includes `spawned: true`, `agent`, terminal coordinates, and `session_uuid` when the launch assigned a harness session.
Capture does not start or control recording.
To listen to a new topic, capture its card, then pin Listen to that card with `POST /voice`.

### Worker delivery

`POST /dispatch` accepts `{fiber_id, force?, ad_hoc?, resume_mode?,
user_message?, from?, reply_to?, images?, project_dir?, existing_only?, document?, carry?, fiber_path?}` (plus `origin` to forward).
`from` names the agent session that sent `user_message` (`reply_to` the fiber a reply reaches); without it the line is the human's.
`document`, `carry` and `fiber_path` carry the caller's copy of the constitution, which the owner adopts before dispatching as `/lifecycle` resume does.
adopt's line returns as `carried` in the response body; an adopt refusal answers 422 `{dispatched: false, reason: "adopt_refused", fiber_id, error}` without dispatching, and a carried request for a fiber the owner lacks answers 404 with `reason` and `error_code` both `fiber_not_found`, plus `host`, `fiber` and `error`.
`images` is up to 8 `{name, data}` objects, `data` base64 PNG, JPEG, GIF or WebP, 20 MB in all; the body may reach 32 MB.
The owning daemon writes each to `<data dir>/images/<sha256>.<ext>` and appends one `[Image: <path>]` line per image to `user_message`; anything else answers 400 before a launch.
`resume_mode` is `previous` (resume the fiber's session), `fresh` (a new session, cutting a live one), `continue`, or absent (the autonomous rule).
`continue` lets the worker's state choose, as a human line through `/deliver` does: a live worker has the message typed into it, otherwise the session starts fresh after a clean handoff and is resumed (or started cold) when it ended without one.
The board console's plain send uses `continue`.
With `existing_only: true`, only a `previous` message to a live worker is allowed.
A missing worker returns 422 `no_live_worker` without arming, reopening or launching anything.
The change reader uses this form.
A forced start
(`force` or `ad_hoc`) runs every check before a session is cut or a document
written: a `project_dir` the block declares must be a directory on the owning
host, and a block that declares none starts its worker in the fiber's felt
store, as an autonomous dispatch does. It then arms the fiber in one
write — re-arming a closed or parked role, or reopening a closed fiber with
`shuttle reopen` — cuts any open session for a fresh start, and spawns. A start
that cannot arm its fiber answers **422** `{dispatched: false, reason:
"arm_refused", fiber_id, host, message, needs?}`: `message` is the refusal (the
Shuttle CLI's own words when the CLI refused), `host` is the owning daemon,
where any command the message names has to run, and `needs: "project_dir"`
says the directory is the problem: the one declared or confirmed is not a
directory there. Resend with `project_dir`, a directory a
human confirmed: the daemon resolves it with `shuttle resolve-dir`, then saves
it and arms the fiber in the same write (`shuttle reopen --project-dir`), and
the worker starts in the directory the CLI saved.
A launch the owning Poller does not reach within its call timeout (30 s) stays
in its queue and answers **202** `{dispatched: false, queued: true, reason:
"poller_busy", fiber_id, message}`: it launches when the Poller gets to it, so
the caller does not send it again.

`POST /deliver` accepts `{fiber_id, text, from?, message_id?, not_before?}` (plus `origin` to forward).
`person`, set by a doorway for a message another person's daemon handed over ([Crossing](#crossing)) and carried on every hop to the owner, makes the request an agent's inbox entry under its `from`, whatever else it says: only `text`, `message_id`, `reply_to`, `attachments` and a `turn` of `ask` or `force` are kept, and it clears no question the worker asked its own human ([inbox internals](../dev/inbox.md#messages-from-another-persons-agent)).
A future `not_before` (UTC RFC 3339) answers 202 with `status: scheduled`, `queued: true`, `delivered: false` and `not_before`, without clearing an ask or starting consumption or a launch.
Agent text goes through the fiber inbox with `turn: ask`.
`notify_when_idle: true` with no `text` (absent or null; blank text is refused with 400) subscribes `from` (or `notify_address`) to one idle notice from the fiber's live worker, as a session message with no text does (below), and answers that message receipt: 200 with status `subscribed`, or `rejected` with a `detail` when it cannot be made: 200 when the worker cannot take it (a Claude session with no native inbox), 400 for an invalid request, 409 when its `message_id` already names a different message; or 502 or 504 `unknown` when its outcome is not known, to be retried under the same id. It requires a `message_id` (400 without one). A daemon that does not own the fiber, a fiber with no live worker, and a live worker whose delivery address is not yet confirmed answer 409 with an `error` saying which.
An agent's `resume_mode: fresh` is recorded under its id instead and starts a fresh session with the text in its launch prompt, under the inbox launch gate: 200 `{delivery: fresh, fiber_id, delivered: true}` with the worker's `surface`, `terminal` and `tmux_session`, 202 with `delivered: null` and a `detail` when the start is unconfirmed (a busy Poller), or 409 with `reason` and `error` when refused, after which the same id may be sent again; a repeated id starts nothing and answers `duplicate: true` with its `message_id`, as 200 with `delivered: true` once the first started, or 202 with `delivered: null` when whether it started is unknown.
The owner mints an id for a caller without one.
A 202 answer carries `delivery: context`, `queued: true`, a status saying what became of this message (`woken`, `followed_up`, `delivered`, `held`, `starting`, `queued`) and, for a live worker, `consumed` with the consumer's action, evidence and this message's state.
`delivered` is true once this message is delivered, null when it was sent and its outcome is unconfirmed or when consuming the inbox for the live worker failed (`detail` says why), and false while it waits or a session starts for it.
With `context_only: true`, the entry is quiet unless `turn` or `wake` requests a turn; `message_id` is required.
`attachments` is an array of `{name, data, sha256}` publications (`data` is base64); the owner retains files and records references in the inbox.

With `from: human`, the owner records and deduplicates the line before typed terminal paste or a From User launch prompt transports it, answering `delivery: input`.
A repeated id submits nothing and answers `duplicate: true` with the first submission's `disposition`: `delivered` (and `delivered: true`), or `unknown` when it may not have arrived (`delivered: null`).
`POST /dispatch` with `user_message` (including attached image references) uses the same human entry, including `existing_only` review requests.
The board supplies ids; a caller without one gets an owner-minted id.
The human's line on a fiber another person [posted from](../dev/family-board.md#posts-and-messages-between-people) is posted back to them and launches nothing: `/dispatch` answers `{dispatched: false, posted: true, to: <person>, fiber_id}` and `/deliver` `{delivery: "post", delivered: true, to: <person>, fiber_id}`. `/dispatch` answers 502 with the reason when the post did not leave, and 400 when it came with `images`.
The record writes the line's family-board row; for typed input, the worker's prompt hook clears the ask and replaces that row under the same identity.
Ambiguous typed input is settled unknown and never re-sent automatically.
Human launches have forced-start authority; agent inbox launches, including fresh replacements, obey the armed-document and quarantine gates.
`live_input: true` records a spoken line as a human entry with source `voice` and transports it the same way, as typed input or a From User launch prompt.

### Codex terminal workers

Codex workers use the Codex CLI through the owning host's selected terminal
backend. Capture, dispatch and claim responses include the worker's native
session identity and terminal coordinates. A `shuttle.surface` field is opaque
and ignored by execution.

Opening a worker's terminal is the board's [`POST /attach`](#board).

### Messages and peers

`GET /peers` returns `{host, sessions, gaps}`. Fleet discovery queries each
configured daemon once with `local=true`; an offline, old, timed-out, or
malformed peer becomes an explicit `{host, error}` gap while successful peers
remain usable. A session row includes `fiber` and `fiber_uid` when its host
knows the pairing. Returned addresses
use the configured routing alias and canonical harness name:
`shuttle://HOST/HARNESS/NATIVE_ID`, where `HARNESS` is
`claude`, `codex`, or `pi`.

`POST /messages` accepts `{address, text, from, wake, message_id}` with a full
`shuttle://` address. The parser accepts known ledger or registry spellings,
such as `claude-code`, and normalizes the routed address and receipt to the
canonical harness name. The CLI also resolves unique native session IDs and
fiber paths, slugs, or UIDs before calling this endpoint. Omitting `wake`
requests an active task turn; set `wake: false` explicitly for context-only
delivery. The CLI's default also sends `context_if_busy: true`, which marks a
wake the sender did not force: an idle Claude receiver that is costly to wake gets it as context instead.
`context_if_busy` must be a boolean and requires `wake: true`.
A forced wake without that field never silently becomes context-only delivery. The address selects the
owner strictly; an unknown host is refused rather than attempted locally. Its
receipt reports the furthest observed submission stage (`accepted`,
`context_added`, `submitted`, `queued`, `subscribed`, `unknown`, or `rejected`), transport, and detail;
it does not claim that the recipient acted on the message. For Claude-native
delivery, `queued` means the receiver queues it behind its current turn,
`submitted` means the transcript shows it admitted as a user turn, and `accepted`
means a correlated real assistant reply appears. Hook-mailbox `queued` is
context-only and starts no turn. With `wake: true`, Claude-native
`queued`/`submitted` receipts are valid; `context_if_busy: true` also permits a
Claude-hook `queued` receipt, which is the held-as-context answer.
A retry with the same message ID returns the stored receipt.
Native admission alone never means a model reply.
Claude's native approval policy applies; Shuttle cannot start a turn that Claude holds for approval, and its receipt says so.
`context_if_busy` isn't part of the message's retry identity: a retry with or without it is the same message.

`from` names the sender, as given; a request without one reads `[from external]`.
Messages produced inside the daemon are `from: shuttle`.

`notify_when_idle: true` subscribes `from`, which must be a `shuttle://`
address, to one idle notice from the receiver; `notify_wake: true` makes that
notice wake the subscriber. With it, `text` may be empty: the receipt is then
`subscribed` and nothing is delivered. Every receipt for such a request carries
`idle: {state, signal, detail}`, with `state` `watching` or `unsupported`. See
`shuttle message --notify-when-idle` in the CLI reference.

A processed delivery returns HTTP 200 for any receipt status, including
`rejected` and `unknown`. HTTP 400 corresponds to `invalid_address`,
`wrong_host`, `invalid_request`, `unsupported_harness`, and `preflight_failed`
(which releases the message ID), even when Felt supplies a rejection receipt.
A `message_id_conflict` returns 409. Other rejected receipts—including
`unavailable`, `session_not_found`, `wake_required`, and `wake_refused`—
return 200. HTTP 5xx means Felt did not provide a valid receipt or the owner
could not be reached; the daemon may include a synthetic `unknown` receipt.

Reusing a `message_id` with the same request returns its durable receipt,
unchanged, and never sends to the receiver again, unless the first send failed
preflight (`preflight_failed`), which released the ID. A request that finds the
first send still running, or stopped before it saved a result, answers
`unknown` (`ambiguous_delivery`) at once without resending. Reusing the ID for
changed content is rejected by the local felt adapter.

Attachments go through the fleet route [`POST /messages/files`](#fleet).

### Files

`/file` sits outside the JSON pipeline on purpose: it returns arbitrary content
types, so a strict `Accept: application/pdf` would otherwise 406 before the
controller ran. A 200 response carries `Last-Modified` and a weak `ETag`: a
content digest (`W/"sha256-<hex>"`), or for a large file without a settled
digest a metadata validator (`W/"stat-…"`); only a matching `If-None-Match`
returns a bodyless 304, because a whole-second timestamp can't see a
same-second rewrite. Owner-routed reads forward these validators and relay the
owner's cache headers, including a remote 304. The board sends `If-None-Match`
only with a digest `ETag`; an owner that offers none is read in full and the
board compares a content fingerprint, leaving unchanged views untouched.

A local path's bytes come from the file itself when the owner can open it,
else from the copy the newest retained send of that path took (each send
records `copies`, see [the event stream](../dev/event-stream.md)), served with
the requested path's content type; `/file-info` answers the same way. A path
with neither is a 404. A regular file the owner cannot open is a 403
`{error: "owner could not read file", detail}`, for `GET` and `HEAD` alike.
An open can block without bound (macOS holds one in a folder it keeps from a
launchd daemon, such as `~/Documents`, while a consent prompt nobody sees
waits; a stalled mount holds every open beneath it), so before the owner
opens a path, a throwaway process opens that file: one that has not finished
in 3 seconds is killed, and the 403 says so. That verdict stands for that file
for 30 seconds, during which it answers at once; the files beside it are
probed and served on their own. An open that returned also stands for 30
seconds, during which the owner reads the file without asking again. No
folder is refused by name: a daemon with access to `~/Documents` serves it.
`/file-info` never opens a file; it adds `readable: false` when the file's
mode bars the owner or its open is known to hang. An owner-routed request relays the owner's 403;
a 502 means the owner did not answer.

`/sent-files` is owner-routed like `/file` — one fiber's trail is read on the
host that owns the fiber; it carries a weak `ETag` and honors
`If-None-Match` with a 304, and a forwarded read relays the owner's validators.
`/sent-files/all` is the host-scoped feed with the composite.

Each entry of both routes is `{fullPath, basename, timestamp, sessionId}`
(`/sent-files/all` adds `uid`), plus `caption` when its send had one: the
`--caption` of `shuttle send-file`, or a `SendUserFile` call's caption. The key
is absent when a send had none.

`/sent-files` takes `uid` (required; 400 without it) and `origin`. Its `ETag`
covers the `events.jsonl` pair and the session ledger. The trail is whatever
`events.jsonl.1` and `events.jsonl` hold, so a send survives one rotation and is
gone after the second.

`shuttle sent-files clear` hides sends from both read surfaces.
Without `path`, both sent-files read surfaces hide sends at or before the latest whole-fiber clear timestamp for that UID.
With `path`, only that file is hidden, including when it shares a send event with other files.
Each file uses the latest of its path-specific and whole-fiber cutoffs; later resends remain visible.
Artifact files and body embeds are untouched.

Neither route is defended by the 304, and neither needs to be: `events.jsonl`
is the live hook stream for every session on the host and moves every few
seconds, so a conditional request on a busy host essentially never hits. What
makes both routes cheap is `Shuttle.EventStream`, which holds the parsed
sent-file events in memory and reads only the bytes appended since its last
poll. A request costs one `stat`; the files are read once, at boot.

## How a route is routed

Four patterns, and knowing which one a route follows explains most of its
behaviour on a multi-host setup.

| Pattern | Meaning |
|---|---|
| **owner-routed** | The request carries an `origin`; the daemon runs it locally or forwards it to the daemon that *owns* the fiber. A fiber's files live on its owner's disk. An explicit unknown origin returns 400 naming the origin before any local lookup, read or write. An absent origin means local, except on `GET /fibers/*id`, which reads the local copy and forwards to the owner its `shuttle.host` names. |
| **host-addressed** | Uses the same fail-closed origin rule as owner-routed requests. The subject is a host rather than a fiber — a config file, a store list, a quarantine — and every host has one, so degrading would not fail: it would succeed on the wrong machine. |
| **host-scoped** | The route answers for *this* machine only, because what it reads (a transcript, an event stream, a ledger) lives on the machine that wrote it. |
| **fan-in** | A `/composite` sibling that merges this host's live read with each configured remote's cached read, reporting per-origin freshness. |

There is no shared routing plug: each controller decides for itself. The
per-controller `@moduledoc` says which, and is the thing to read when this table
is not enough.

## Internal

!!! warning "An operator surface, not a stability contract"
    The routes in this section and in [Extensions](#extensions) exist so the
    board and the operator tooling can talk to the daemon. Their shape moves
    with the board and the CLI — a route added, renamed or removed is paired
    with a bundle rebuild, not with a deprecation window. Script against them
    for your own machine; do not build a product on them.

    `daemon/lib/shuttle_web/router.ex` is the authority, and it carries per-route
    rationale comments this page does not repeat.

### Board

| Route | Routing | Purpose |
|---|---|---|
| `POST /transition` | owner-routed | The lifecycle write behind a verdict: move a fiber to a column (tempered, composted, awaiting review), one call per verdict |
| `POST /attach` | **not** owner-routed | Open a worker or past-session viewer on the local Rex display; remote tmux uses SSH; brings the terminal forward. With both `tmux_session` and `session`, a terminal that has gone reopens that past session instead. `{select_only: true}` is a click's: Rex moves to a window the conversation already has, creating none, launching or raising no app and resuming no session, and answers `{moved, session}` |
| `POST /go` | owner-routed | `{fiber_id, origin, platform?}` shows the fiber's live worker in Rex (`platform: "macos"` by default, or `"ios"` to select directly in the connected iOS Rex app via `session.select` without macOS activation), the [pages'](../dev/architecture.md#pages) one verb. The owner selects its Rex window in the chosen app client and the asked daemon brings Rex forward on macOS; a tmux worker opens as `/attach` opens it on macOS. Without a live worker, it opens a view-only Rex place when pages are enabled. Add `live_only: true` to select an existing Rex worker window only: no place, hidden worker window, or tmux viewer is created. Answers `{went, place}`: `place` is `"live"` for a live worker, `"view"` for a view-only place, or `"none"` when there is no worker and no place is opened; `went: false` means it could not be shown. It never starts a worker. `{"target": "desk"}`, `{"target": "map"}` or `{"target": "channels"}` opens (or restores) and selects that global page's tab in Rex when `pages.desk` is enabled, answering `{went, place}` (the target, or `"none"`); any other target is a 400. 404 for an unknown fiber, 502 when Rex or the owner cannot be reached |
| `POST /rex/page-focus` | local | `{block_id, url, trigger?}` from a Rex `page-holder.sh` pane on Focus-In (`"focus"`) or SGR mouse tap (`"tap"`). Strictly gated on a loopback URL and a connected iOS Rex client owning `block_id` (macOS RexWeb is untouched): opens the page in Rex's in-app browser via `client.url.open`, bouncing worker splits back to Chat (`pane.focus.left`) concurrently and suppressing the dismiss Focus-In once on single-pane tabs |
| `GET /palette` | local, over cached owner feeds | Entries and contextual lifecycle actions for Rex's native `⌘P` palette (`daemon/share/rex/shuttle.lua`), optionally scoped by what Rex has focused: any of `session_id`, `window_id` and `block_id` names its thread, a window or block within the session when one is given; a global page's tab names the thread that page last reported |
| `POST /palette/focus` | local | `{page, fiber_id?, origin?}` from the Desk or Channels page in a Rex tab (`page` is `desk`, `map` or `channels`): the thread its lifecycle keys act on, or none without `fiber_id`. Held in memory for `GET /palette`; 422 for any other page |
| `GET /map/terrain` | local + composite | Aggregated Fleet Map terrain graph (continents, areas, links, cities, live cross-host overlay, full fiber `tree` `[parentIndex, segment, name, uid, citers, status, flags, recency, bornDay, subtreeCiters?]` in DFS order, and depth ≥ 2 sibling directory `treeLinks`) built from configured base felt stores, filtered by `.gitignore` and optional `~/.config/shuttle/map.json` (`exclude`, `guild_roots`, `merge`, `display`, `seas`, `pins`). Citation counts exclude lineal links and count each citing fiber once. The first configured store stands at its own ids; each other [named store](../concepts/cross-project.md#named-stores) stands under its name, as a mounted one does. In those shared stores, when the repo sets `git config felt.person`, top-level subtrees whose owned fibers all belong to one other person roll into one continent per person. Cached in ETS with a 120 s TTL and stale-while-revalidate background refresh; returns 503 when every configured store fails to list |
| `GET /map/citers` | local + composite | External citing fibers for `?id=<fiber or directory>` (`{id, isDirectory, total, citers: [{id, name, uid, host, state, isThread, citers, count}]}`), sorted by each citer's own citation count and counted by the same lineage-excluding predicate as `/map/terrain` so `citers` length equals the shown badge count. Pass `&scope=fiber` to query direct citers of a directory's own index fiber rather than its subtree. Returns 400 on missing `id`, 404 when `id` is not in the terrain tree, 503 when terrain build fails |
| `POST /felt-edit` | owner-routed | Shell `felt edit` on the owning host — felt keeps the validation |
| `POST /felt-nest` | owner-routed | Shell `felt nest` on the owning host |
| `GET /search` | local | Search constitution bodies in this daemon's configured stores |
| `GET /transcripts/search` | local (active search backend) | Full-text search over transcripts through this host's configured search backend (`local` by default, or fleet-wide via `~/.config/shuttle/search.json`), grouped by session (best message plus `matches` count; `limit` counts sessions) — shells `shuttle transcript search --json` (`q`, repeatable `host` and `session`, `fiber`, `since`, `project`, `harness`, `backend`, `limit`, optional `per_message=true` for individual rows) and relays `{query, scope, index, hits, errors}` |
| `GET /agents` | host-addressed | The effective agent registry (shells `shuttle agents --json`) — a per-host fact, since the built-in layer travels with that host's shuttle binary |
| `POST /agents/effort` | host-addressed | `{id, effort}` sets one agent's default effort, `effort: null` resets it — shells `shuttle agents effort <id> <level>\|--reset` |
| `GET /roles` | local | Role charters as an array of `{slug, id, name, outcome}` (and `address`, its `store:path`, when felt names the store), `id` being the charter's fiber id in the store that holds it ([where a charter lives](../concepts/roles.md#where-a-charter-lives)); shells `shuttle roles --json` in configured stores, deduplicates by slug, and sorts by slug. CLI failures or malformed responses contribute no roles (200, empty array when none are available). Role charters are synchronized documents, not owner-routed host state |
| `GET /file-info` | owner-routed | File existence, mtime, and size without downloading bytes — metadata for browser-native artifact refreshes |
| `POST /fibers/<id>/change` | owner-routed | Bake the constitution's [change](../concepts/changes.md#the-change-on-open) into the owner's cache, writing nothing in the store — shells `shuttle change <id> --cache --json [--pr N]`. Body `{origin?, pr?}`; answers `{path, report}`, whose `path` the board reads through `/file`, else `{error}` with Shuttle's reason (422 for a failed bake, 404 for a fiber the owner does not hold, 400 for a bad `pr`, 503 when the bake timed out or Shuttle could not run). One bake per fiber and PR runs at a time; a page reopened mid-bake shares it |
| `GET /changes/<id>` | owner-routed | The PRs in the constitution's `shuttle.change.prs`, read from GitHub without fetching or baking — shells `shuttle change <id> --list --json`. Answers `{prs: [...]}` in the order named, each with `number`, `title`, `url`, `head_branch`, `base_branch`, `state`, `draft`, `mergeable`, `checks`, `additions`, `deletions`, or `error` for a PR `gh` cannot read; failures as the bake's |
| `GET /file-assets/:origin/*path` | owner-routed | The same raw bytes as `/file` under a path-shaped URL, so HTML reports resolve sibling images, CSS, and scripts; no CORS access for opaque origins |
| `GET /felt-stores` | fleet-aggregating | The registered store list, this host's live and each remote's off the cached owner feed (`stores` block) |
| `POST /felt-stores` | host-addressed | Persist a daemon's registered felt stores: `felt_stores`, whose notes [may start work](../shuttle/configuration.md#which-stores-may-start-work), and `notes_only`, kept as it is when omitted (whole lists; takes `expected_digest`) |
| `GET /config` | host-addressed | Every operator file on a host: path, whether it exists, size, mtime, and any environment variable overriding it |
| `GET /config/:id` | host-addressed | One operator file's text and digest — `stores`, `projects`, `agents`, `remotes` or `host` — plus `entries` for the two path lists, and for `stores` its `notes_only` list and the `mounted` stores it lists nowhere |
| `POST /config/:id` | host-addressed | Replace one operator file's text, validated first by whoever owns its grammar |
| `POST /fleet/remotes` | host-addressed | Add, replace or remove one remote — shells `shuttle remotes add\|rm` |
| `POST /projects` | host-addressed | Register a picker project and initialize its `.felt/` when needed, or set the whole list with `projects: [...]` (which takes `expected_digest`) |
| `POST /choose-folder` | host-addressed | Open the named host's native folder picker and return the chosen path. Blocks for as long as the human takes, so the forward outlasts the dialog's own five-minute bound |
| `GET /transcript/usage` | host-routed | A session's latest context and cache facts, read from the transcript's tail |
| `GET /sessions/links` | host-routed | For a batch of sessions: transcript present, harness, and a bridged Claude session's claude.ai URL |
| `GET /state/composite` | fan-in | The full local state of [`GET /state`](#fleet) plus per-origin remote snapshots |

`GET /` outside `/api/v1` serves the board's `index.html`, and `GET /thread`, `GET /desk`, `GET /map`, and `GET /channels` serve the pages' `pages.html` ([pages](../dev/architecture.md#pages)), or a 404 with a build hint when `ui/dist` has never been built.

```bash
curl -s http://127.0.0.1:4000/api/v1/agents  | jq
```

`/attach` prepares an existing terminal worker session on its owning host.
It does not start a model turn. A missing or uncertain terminal session is
reported without creating a replacement conversation. Historical sessions
resume through the harness and the host's session ledger.

Each origin in `GET /felt-stores` also reports `browser_capable`.
It is true only for a macOS daemon whose user has an active GUI session.
Capture and Stash offer `--chrome` only when both the selected host and selected agent support it.

The composite routes' `ETag` and 304 behaviour is described with the [fiber feeds](#fiber-feeds).

`/transcript/usage` accepts the same parameters as [`/transcript`](#fleet) and reads at most the file's
last 16 MiB, so it stays cheap on a huge transcript, and it needs no live
worker. It answers `{context?, window?, cached?, cache_warm_until?, cache_ttl?, hit_share?,
at}`: `context` is the latest turn's prompt tokens, absent after a compaction
that records no count until the next measured turn; `window` is the context
window, which only Codex records; `cached` is the tokens that turn read from
the prompt cache; `cache_warm_until` is an estimate that only Claude's native
usage establishes, and it may already be past; `cache_ttl` is the lifetime in
milliseconds of the entry behind that estimate; `hit_share` is the share of
context tokens read from the cache over the turns in the tail. Times are epoch
milliseconds. A session with nothing to report answers 404 with the `/transcript`
receipt, `availability` being `transcript_missing` or `usage_missing`; an
unreachable owner answers 503 with `host_unreachable`.

`/sessions/links` accepts `sessions=<uuid>,<uuid>,…` (at most 50) and an
optional `host=<name>`, and answers `{host, links}` with one entry per session
in request order: `session`, `availability` (`resolving`, `available_local`,
`transcript_missing` or `host_unreachable`), `harness` and `url` — a Claude
Code transcript's last `remote_session_change` bridge URL, and only when that
is a `https://claude.ai/` address. A cold lookup returns `resolving` while the
supervised resolver works outside the request path; the board retries pending
entries while History stays open. Claude transcripts are read once for their
observed baseline and then only for appended bytes. A remote's answer is
re-checked by the daemon that relays it: entries for sessions not asked about
are dropped, and a URL of any other shape is nulled. It is a sibling of
`/transcript` because that receipt hashes the whole file.

#### Ledger composites

The board reads session history, board marks and the fleet's documents through these
fan-in siblings of the fleet's [ledger feeds](#ledger-feeds):

| Route | Reads | Serves |
|---|---|---|
| `GET /sessions/composite` | local ledger + remote caches | Cross-host fiber/session pairings; `uid=` narrows to one fiber |
| `GET /commits/composite` | local ledger + remote caches | Cross-host commit narration and shortstat counts |
| `GET /sent-files/all/composite` | local feed + remote caches | Cross-host `SendUserFile` pushes |
| `GET /channels/dismissed` | local and remote board feeds | `{dismissed: [key…], pinned: {key: latest pin ms}, order: {keys: [key…], at: ms} \| null, reach_ms}` over the board's 14-day reach; `order` is the newest `ordered` record |
| `POST /channels/dismiss` | local CLI write | `{key, fiber?}` appends a `dismissed` board record; returns `{ok: true}` or a failed-write error |
| `POST /channels/pin` | local CLI write | `{key, fiber?}` appends a `pinned` board record, which keeps a channel listed until it leaves the reach; same replies as dismiss |
| `POST /channels/order` | local CLI write | `{keys: [key…]}` appends an `ordered` board record, the human's order of the rail; same replies as dismiss |
| `GET /board/marks` | session and commit composites | Each thread's launches and commits over the board's reach |
| `POST /board/holdings` | local file write | A JSON object, what the board says it holds, appended with the host's local `time` as one line of `<data dir>/tmp/board-holdings.jsonl`; returns `{ok: true}`. The board sends one a minute only when it runs as the installed web app from this host's own address |
| `POST /board/open` | every board in the fleet | `{fiber_id, origin?, page}` asks every board on a `/voice/events` stream to show that fiber's `constitution`, `tapestry` or `files` page; `origin` defaults to this host. The daemon tells its own boards and passes the request, marked `forwarded: true`, to every other daemon in the fleet, which tells only its own |

`/board/marks` answers `{reach_ms, marks, origins}`: `marks` maps a fiber uid
to `{launches, commits}`, epoch-ms lists oldest first, over the last `reach_ms`
(the board's 14-day retention). A launch is a session-ledger pairing; a burst
of three or more resumes on one host within one two-minute bucket is a daemon
restart and marks nothing, and a resume of a session paired with the same
thread less than fifteen minutes before is a retry of that launch and marks
nothing either. A commit joins its thread by `{host, session}`
against the session ledger, and on the serving host also through that
session's current successor.

The board reads only these composites; the single-host routes are what a hub
asks each peer for. A composite asks each remote for that feed when it is
requested, not on a timer: a remote already asked within the last minute is served from the
hub's cache, and one that does not answer within five seconds is served from
its last good copy (kept on disk under `remote-temporal/<feed>/`). `origins`
marks a remote `stale` once its last success for that feed is more than ten
minutes old. Each composite carries a
weak `ETag` over its local inputs and every remote's cached copy, and answers
`304` when none of them has moved.

#### The operator files

`GET`/`POST /api/v1/config/:id` is a **text** plane over the five JSON files a
daemon reads from `~/.config/shuttle/` — `stores`, `projects`, `agents`,
`remotes`, `host`. It deliberately does not parse a file into a structure and
re-encode it: that round trip drops every key the structure does not know
about, and `remotes.json` carries several (`auth`, `ssh_flags`,
per-entry timeouts) that no CLI flag can even express.

A write is refused unless the tool that really reads the file accepts it
first. The candidate goes to a temporary file, the owning reader is pointed at
it through its own path-override environment variable, and only a clean exit
commits:

| File | Validator |
|---|---|
| `remotes` | `shuttle remotes list --configured --json` under `SHUTTLE_REMOTES_FILE` |
| `agents` | `shuttle agents --json` under `SHUTTLE_AGENTS_FILE` |
| `host` | `shuttle host --json` under `SHUTTLE_HOST_CONFIG_FILE` |
| `stores`, `projects` | shape-checked in the daemon — no felt verb validates them |

A refusal is a 400 carrying that tool's own sentence verbatim. Empty text
removes the file, which is the same vocabulary the structured writers already
speak for stores (saving an empty list deletes `stores.json`).
Dropping the last configured remote retains `remotes.json` and its discovery and transport policy.

A read serves a `digest` — a hash of the bytes as sent, and of *those* bytes
rather than of a second read of the file. Send it back as `expected_digest` and
the write is refused with a **409** carrying `conflict: true` if the file has
moved since, which matters because this board is reachable from two hubs and a
phone at once and an editor left open while a CLI writes the same file would
otherwise save its stale text back over the new one. The two whole-list
endpoints (`/felt-stores`, `/projects`) take the same key and answer the same
409. Omit it entirely for last-write-wins, which is what a script wants. (A
hash rather than an mtime: POSIX mtime is second-granular, so a write landing
in the same second as the read is invisible to it, and that is exactly the
interleaving a fast tool produces.)

409 is its own status because a client branches on it: a conflict is the one
refusal with a recovery move attached — show me what it says now — and an
affordance keyed to a status survives a rewording of the sentence.

A **503** is not a refusal of the bytes. It means the host could not RUN the
check — `felt` or `shuttle` is missing from a supervised daemon's PATH, or a
CLI timed out — so nothing is known about what was sent and nothing the author
retypes will help.
A 400 says "fix this"; a 503 says "ask again".

Reads are owner-routed as well as writes, which is unusual here and is the
point: a config file describes the daemon that reads it, and only that daemon
can see its own `~/.config/shuttle/`. A host whose daemon predates these routes
answers 404, and the board renders that as "deploy it to configure it from
here" rather than as a missing file.

### Fleet

| Route | Routing | Purpose |
|---|---|---|
| `POST /claim` | owner-routed | Register an already-live terminal session as a fiber's running worker |
| `POST /migrate` | local owner | Move a live worker from one installed fiber to another on the same host, without ending its conversation — see [Worker migration](#worker-migration) |
| `POST /rehome` | orchestrated | Move a constitution to another host for `shuttle set <fiber> host=` and the board (`fiber`, `target_host`, optional `origin`, `project_dir`, `fiber_path`); takes over on `target_host` first and releases `origin` best-effort |
| `POST /sessions/resume` | local | Resume a past session: a constitution's own session as its worker, leaving the card's lifecycle as it was, any other in a terminal of its own; answers the terminal to open |
| `POST /sessions/input` | host-addressed | Paste `{session_uuid, text}` into the live terminal of a Codex session this host owns, from the session ledger; answers `{status: "submitted"}`, 404 when the session is not running or not owned, 503 when terminal state is unknown or the paste failed before typing (`terminal_input_failed`), 502 `terminal_input_ambiguous` when it failed after text may have reached the composer. A 4xx or 503 means nothing was typed |
| `POST /sessions/receiver` | host-addressed | Resolve the live native Codex process for `{session_uuid}` and return `{session_uuid, pid, process_start}` from a kernel lifetime probe; 404 means absent or stale, 503 means process state is unknown |
| `POST /sessions/prepare-terminal` | host-addressed | Prepare the terminal viewer of an owned Codex thread by fiber UID or recorded tmux name, without starting a turn |
| `POST /thread-signals/current` | owner-routed | Check a queued thread lifecycle notice against its owner — see [below](#post-apiv1thread-signalscurrent) |
| `POST /messages/files` | host-addressed | Deliver a message with receiver-local attachment copies to an exact session address |
| `POST /crossing` | local, or forwarded to the fleet's doorway | Hand a post or message to another person's daemon — see [Crossing](#crossing) |
| `POST /crossing/arrive` | local | Take a post or message a trusted person's daemon hands over; the one route besides `/whoami` open to trusted people — see [Crossing](#crossing) |
| `GET /state` | local | Full local state: running workers, blocked and `pending_launch` rows, standing constitutions, boot quarantine, contract check and `poll_health` |
| `GET /terminals` | host-addressed | Live terminals Shuttle launched on the `origin` host, fiberless ones included: `{host, terminals}`, sorted; 503 when the terminal backend cannot list them. `shuttle status --workers --host` reads it |
| `GET /fibers` | local | Every fiber this daemon's stores expose |
| `GET /threads/*id` | local, over cached owner feeds | A constitution's threads to every depth, for `shuttle threads` |
| `POST /project-dir/resolve` | host-addressed | Validate `{path, origin?}` on the named host with `shuttle resolve-dir`; return `{path}` with the expanded absolute directory, or 422 for an invalid directory. Does not create or arm a fiber |
| `POST /document-changed` | local | `{fiber_id}`: a local Shuttle CLI write tells the Poller to re-read that document promptly; answers `{ok: true}` |
| `GET /sessions/recent` | host-routed | Every Claude, Codex, Pi and Antigravity session on one host with transcript activity since `since`, live or ended — shells `shuttle sessions --since --local --json` there (`since`, optional `host`, `harness`) and answers `{host, since, sessions, errors}` |
| `GET /transcript` | host-routed | Availability receipt for a native session transcript, including its authoritative path and digest |
| `GET /transcript/raw` | host-routed | Exact native JSONL bytes for a session — no parsing or normalization |
| `GET /debug/profile` | host-scoped | A blocking CPU and VM profile of this daemon |
| `POST /quarantine/release` | host-addressed | Release the boot quarantine (`shuttle daemon release`); optional `expected: {incarnation, release_path}` binds authorization to a verified daemon, with HTTP 409 `incarnation_mismatch` if it changed |
| `POST /remotes/:name/reset` | host-addressed | Restart recovery for a tripped, degraded or unreachable remote; one reset buys one attempt, and it 409s when no recovery action is waiting |
| `POST /deploy/runs` | host-addressed | Create a deploy run, a directory under `~/.shuttle/deploy/runs/<id>`; 201 `{id, dir}`. Runs older than a day are removed |
| `PUT /deploy/runs/:id/files/:name` | host-addressed | Store the raw body as `<dir>/<name>` (`[a-z0-9][a-z0-9._-]*`, not a name the run writes itself) |
| `POST /deploy/runs/:id/start` | host-addressed | Run the raw body as `bash launch` in the run directory, in its own session with the daemon's environment less the release's Erlang runtime, so it outlives this daemon; its output goes to `<dir>/out` and its exit status to `<dir>/status`; 409 once started |
| `GET /deploy/runs/:id/output?offset=N` | host-addressed | Output bytes from `N`, with `x-deploy-status: <code>` once the run has exited and the response reaches its end; each read writes the time to `<dir>/beat` |
| `POST /deploy/runs/:id/cancel` | host-addressed | Create `<dir>/cancel`, which the run's script reads as a request to stop |
| `DELETE /deploy/runs/:id` | host-addressed | Remove a finished or never-started run (204); 409 while it runs |

The six [ledger feeds](#ledger-feeds) below are fleet routes too.

For Rex terminal claims, `tmux_session` and `tmux_pane` carry the native `session:` and `block:` references respectively.
`harness_pid`, which `shuttle take` sends when a harness runs it, names the claiming process: its exit ends the worker, and the daemon then gives the terminal back to the human under its own name (tmux) or the fiber's leaf as its Rex label, rather than closing it.

`GET /api/v1/state` serves the Poller's latest published snapshot without waiting
for its mailbox. It returns a generation ETag; a matching `If-None-Match`
returns 304 with no body. `X-State-Age-Ms` reports how old the published view
was when served, including when the Poller is busy. State changes are
coalesced for up to one second while the Poller is available; successful
lifecycle and worker actions publish before answering. Terminal worker state is
observed on the five-second watcher cadence, then published within the
one-second coalescing window. A missing publication
during startup or Poller restart returns 503 with `ready: false`. The
`/api/v1/version` response includes cumulative `poller_publication` counters
(`publish_count`, `encode_us`, `total_publish_us`, and `state_request_count`),
plus the latest generation, incarnation and age, for measuring publication rate
and cost between reads. The timing counters measure elapsed wall time, not CPU
time.

The snapshot's `doorways` lists, sorted, the people this daemon's people file
gives a `doorway`: the people it hands posts and messages to
([Crossing](#crossing)). The fleet's other hosts read it from their cached
copy of this route to find where to send theirs.

`GET /fibers?fields=index` returns the local wikilink and parent-picker index: only `id`, optional `slug`, `name`, and `store` (the name felt gives the store that holds it, if any) inside each `fiber` row.
The first request shares one live listing with concurrent callers.
Warm requests return a pre-encoded in-memory response; after 30 seconds, the next request starts one background refresh and returns the cached response immediately.
Store-registry changes become visible through that refresh, and a failed refresh retains the last successful response with a 30-second retry interval.
A strong `ETag` hashes the response bytes; matching `If-None-Match` returns 304 with an empty body.
Full metadata and `body=true` listings without `fields=index` stay live.
`shuttle=true` without bodies takes precedence and serves the poller's owner feed, independently of the all-fiber index cache.

`GET /threads/*id` carries the same count as the [fiber feeds](#fiber-feeds) on the orchestrator (`pending_results`) and on each thread this host owns.
Thread lifecycle state comes from each owner's document feed, including fibers
absent from the local archive. Each node and the root carry `stale`,
`host_unreachable` and `owner_cache_state`. An unreachable owner's archive
fallback is stale and retains its last recorded state. A reachable owner with
an incomplete (`cold` or `partial`) cache reports `Unknown` rather than inferring
live state from an archive copy; `host_unreachable` stays false.

`POST /messages/files` accepts the same envelope as [`POST /messages`](#messages-and-peers) plus one to eight
`attachments`, each `{name, data, sha256}`. `name` is a portable basename,
`data` is base64, and `sha256` is lowercase hexadecimal. Decoded attachments
may total at most 20 MiB. Successful receipts include
`files: [{name, path, sha256, size}]`, where each path names the receiver-local
copy. File-bearing envelopes are refused on `/messages`; this dedicated route
prevents an older daemon from silently dropping fields it does not recognize.

`/transcript` accepts `session=<uuid>` and an optional `host=<name>`. Its JSON
receipt carries `availability` (`available_local`, `available_remote`,
`transcript_missing`, `host_unreachable`, or the fleet-level
`identity_pending` state), `host`, `harness`, `source_path`, `byte_count`, and
`sha256`. `/transcript/raw` serves the authoritative JSONL bytes unchanged and
adds `X-Transcript-Byte-Count` and `X-Transcript-SHA256` headers. Agents should
use ordinary `jq`/`rg` recipes on that file; Shuttle deliberately does not
define a transcript reader or search language.

Ordinary human prompt records retain their prompt boundary even when their text copies a recorded envelope.

`GET /api/v1/debug/profile?seconds=N` is host-scoped and peer-gated; it blocks for 1–300 seconds (default 30), returns OS CPU, VM microstates, process reductions and layered file/port-call attribution, and rejects concurrent profiles with 409. Add `&mode=cpu` for a bounded 1–10 second window (default 10) with selected function counters and route, peer, status, and duration HTTP counts. Function rows include uninstrumented callees and exclude separately instrumented callees; they do not cover total VM CPU. Its `forwarded_for_untrusted` value is an untrusted proxy assertion. Profiler work contributes to the measurement window, so exclude that window from steady-rate comparisons.

#### Crossing

A post or a message from an agent of this fleet to another person, handed
from one person's daemon to the other's on a machine they share
([posts and messages between people](../dev/family-board.md#posts-and-messages-between-people)).
The envelope is the `post.json` a post through Git carries, with its id, files
and, for a message, its addressee beside it:

```json
{"id": "01KCX4M7Q8T2V5W9Y3Z6A1B4C7",
 "post": {"from": "alex", "fiber": "01KCX0A1B2C3D4E5F6G7H8J9K0", "id": "work/plan",
          "title": "Plan", "text": "The fit converged."},
 "files": [{"name": "fig.txt", "data": "<base64>", "sha256": "<hex>"}],
 "to": "01KCX1Z9Y8X7W6V5T4S3R2Q1P0", "turn": "ask", "message_id": "m-1"}
```

`id` is a ULID within the last 14 days and no more than a day ahead. `to`, a
fiber's uid, makes the envelope a message to that fiber's worker, with `turn`
(`ask` or `force`, absent for context alone) and the sender's `message_id`;
without `to` it is a post for the person's board. Bodies may reach 32 MB.

`POST /crossing` is the owner's: `{person, envelope, relayed?}`, from
`shuttle post --to <person>` and `shuttle message <fiber>`. The daemon whose
people file gives `person` a `doorway` checks that only that person's uids
listen on its port and posts the envelope to the other daemon's
`/crossing/arrive`. Any other host forwards the request once, with
`relayed: true`, to the remote whose cached `/state` lists the person under
`doorways`; a relayed request is handed over or refused, never passed on
again. It answers as the other daemon did, or:

| Status | `error` | Meaning |
|---|---|---|
| 400 | `person and envelope are required` | The request names no person or carries no envelope |
| 404 | `no_doorway` | No host of this fleet has a doorway to that person |
| 502 | `doorway_unreachable` | Nothing was handed over: nothing listens on the port, another account holds it, or the connection failed; `message` says which |
| 504 | `crossing_unconfirmed` | The other daemon did not answer within 45 seconds; it may have taken the envelope |

`POST /crossing/arrive` is a trusted person's, the one route besides
`/whoami` they may use. The sender is the person the people file names for
the calling account, never a name in the body: `post.from` is overwritten
with it. The daemon pipes the envelope to `shuttle board receive --from
<person>`. A post is recorded on this host's board and answers 200
`{crossed: true, delivery: "board", id: "brd-<ulid>"}`, also when it was
already taken up by Git. A message goes to the host that owns its fiber
through [`/deliver`](#worker-delivery) with `person`, answers as `/deliver`
does with `crossed: true` added, and is then recorded on this host's board
under the envelope's id. It answers 422 `{error: "refused", message}` with a
sentence saying why nothing was taken: blank text, an id outside the 14 days,
a message to a fiber in no store shared with the sender, to an address that
is not a uid, with another turn, with a malformed `message_id` or with text
over 64 KiB, and any call from the owner.

#### Ledger feeds

The feeds behind Channels' files, session history, board marks and the reader. The
three host-scoped ledger feeds each have a `/composite` fan-in sibling; `/sent-files`
is owner-routed instead and has none. See [Telemetry and the
ledgers](../shuttle/telemetry.md) for what writes the files underneath.

| Route | Reads | Serves |
|---|---|---|
| `GET /sessions` | `sessions.jsonl` | Which fiber each harness session belonged to; a Codex row may carry a separate `thread_id`; `uid=` narrows to one fiber |
| `GET /commits` | `commits.jsonl` | Which session made each commit, with `--shortstat` counts |
| `GET /sent-files/all` | `events.jsonl` | Every `SendUserFile` push on this host |
| `GET /board` | `events.jsonl` | Host-local board records since `since_ms`, oldest first; ETag/304 supported |
| `GET /board/family` | local and remote board feeds | Current family board, resolved against constitution containment |

`/board/family` accepts `fiber=<id|slug|uid>` or `session=<harness>:<id>` (required unless `all=true`), `since_ms`, and optional `viewer=<uid>` for delivery marking.
It returns `{family, viewer, records, reach_ms, waiting}`, `reach_ms` being the board's reach (its retention, 14 days), which `shuttle`'s board hook also uses to prune its per-session cursors; records are deduplicated by id and carry `member`, `to_member`, `actor`, and `delivered`.
A record is delivered when the viewer is its subject, actor or recipient, or is the orchestrator of a thread's ask, close, handoff, rest or unblock.
An externally cleared ask about the viewer is not delivered.
`waiting` maps each fiber uid whose line waits on the human to `{id, at}`, that line's record and time, computed over the board's whole reach whatever `since_ms` is.
A fiber's line is its newest `post`, `asked` or `closed` record, so a newer one supersedes the last; it waits when its `to` is a person (a `label` with no `fiber` or `session`) and no `human`, `answered`, `cleared`, `rested` or `run_tempered` record about that fiber has come since, nor a `dismissed` `clear:<uid>:<ms>` reaching the line's time that a newer `unclear:<uid>:<ms>` has not voided.
The default window is 24 hours, or six hours for `all=true`, limited to the board's 14-day reach and bounded by the two retained event files.
Remote records carry `received_at`, the viewer daemon's first receipt time, preserved across refreshes and restarts.
The family view filters and orders remote records by that time, so a delayed host or a skewed writer clock cannot hide an arrival behind the viewer's cursor.
Remote records are served from the last cached feed while a due refresh runs asynchronously.
Hook digests request the retained window and deduplicate record IDs; an unresolved viewer leaves its cursor unchanged.

#### Worker migration

`POST /migrate` takes `{from, to, session_id?, tmux_pane?, rest?, disabled?}`.
Both fibers must be installed on the receiving daemon's host, and the destination must have no live worker.
The daemon serializes the move with polling, writes both runtime blocks through `LifecycleStore`, and moves the watcher, session binding and durable worker assignment.
For tmux workers it renames the session without replacing its pane or process; Codex conversations keep their native thread identity.
The destination becomes active with the moved `session_uuid` and a new `dispatched_at`.
The source loses its session identity and stays active for a fresh worker from `## Status`; `rest: true` leaves it open with `horizon: stashed`, and `disabled: true` leaves it open in Drafts.
The two options are mutually exclusive.

A durable migration journal pins the session identity, backend and before/after values of touched fields before the backend moves.
Recovery finishes or reverses interrupted moves before ordinary adoption and dispatch.
Journals live in `$SHUTTLE_DATA_DIR/migrations/<sha256(host-id)>/` (the data directory defaults to `~/.shuttle`); only the daemon's frozen host identity may replay them.
Other hosts' namespaces and flat journals are logged and ignored, never used to hold unrelated launches.
Matching flat journals are relocated into their owner's namespace before replay.
Changing `~/.shuttle/host` does not transfer pending migrations: finish recovery before changing the identity, or restore the old identity and restart to recover.
Do not rename a namespace or edit a journal's host to adopt it; backend ownership and installed fiber anchors must agree with the original owner.
Fiber changes use both documents' advisory locks and preserve their current bodies and untouched fields; the journal never stores historical bodies.
An unresolved migration holds every launch, including force-dispatch, cron and previously observed workers.
Restore the recorded backend or reconcile conflicting fiber fields, then restart the daemon to retry recovery; keep the journal and surviving worker intact.
Tmux intent captures the native session UUID and the tmux session ID, creation time, pane IDs and pane PIDs before any rename.
Replay verifies the captured panes at the source or destination, then addresses a rename by the captured tmux ID rather than the reusable name.
A replacement conversation causes `backend_identity_mismatch`; the journal is durably marked `unresolvable` with that reason, and restart holds launches rather than retrying the replacement.
A journal without captured tmux identity requires operator reconciliation; recovery never invents identity from a reused name.
Recovery validates the complete journal schema before executing any pending move.
Invalid JSON, unsupported versions and incomplete or wrongly typed records hold launches without crashing startup; the hold names the file and invalid field.
`GET /api/v1/version` exposes `reconciliation_hold`, and `shuttle doctor` reports it even when the CLI contract matches.
`shuttle daemon release` cannot clear a reconciliation hold.

To clear an invalid journal, stop the daemon and back up the named file outside the migrations directory.
Inspect both fibers, the session ledger and the native backend to determine which fiber owns the surviving conversation; repair its assignment and runtime fields consistently without stopping that conversation.
Restore a valid journal from backup to let recovery finish, or, only after manually reconciling those resources, move the invalid or unresolvable file outside the migrations directory.
For an identity mismatch, preserve the replacement conversation and reconcile the original resource separately; never clear the marker merely to retry against the replacement.
Restart the daemon, confirm that `shuttle doctor` no longer reports the hold, then release the boot quarantine.
Removing a journal alone is not recovery: it discards the evidence that prevents duplicate launches.

Success returns `{ok: true, from, to, session_uuid}`.
A retry identifying the same session and destination succeeds without moving it again.
Refusals carry a `reason` and a corrective message, including `not_installed`, `already_running`, `other_host`, and `same_fiber`.
Ordinary refusals return 422; incomplete rollback or unresolved recovery returns 503 because the assignment needs inspection rather than a blind retry.
Messages to the destination follow the moved session; messages to the source wait for its next worker.
Messages to the exact session address keep reaching the same conversation.
No conversation context is copied or merged.

#### POST /api/v1/thread-signals/current

Checks a queued thread lifecycle notice against the thread owner's fresh fiber.
The request carries `message_id`, `text`, and optional `signal` with `uid`, `verb`, `stamp`, and `owner`.
The response is `{current: true|false}`.
A cleared or replaced ask, a rearmed close, or an unreviewed close superseded by a human verdict returns false.
A reviewed close has a distinct quiet notice naming the verdict.
Unreachable owners and failed reads return 503, so the mailbox retains the notice for retry.
Existing notices without structured signal metadata are checked by their lifecycle message ID and the thread address in their text.
Routing validates notices before placing or forwarding them, and inbox consumption again before worker emission; each records delivery or supersession durably.

## Extensions

Each extension needs software beyond a plain daemon.
A client that does not use the feature never calls its routes.
They share the stability of the [internal](#internal) routes.

### voice

Listen, the dictation relay, needs the hark recorder.
`sources` in `GET /voice` is `[]` without hark.

| Route | Routing | Purpose |
|---|---|---|
| `GET /voice` | recorder-routed | Listen settings, source, launch, selected target, pending speech and last delivery |
| `GET /voice/transcript` | recorder-addressed | Read the recorder-local day transcript as `{date, rows, recorder}`; filters `date`, `fiber`, `since` |
| `POST /voice` | recorder-routed | Update `{enabled?, muted?, follow?, meeting?, system_audio?, source?, target?}`; returns voice state |
| `POST /voice/target` | recorder-routed | Route following to `{fiber_id, origin?, name?}`, the board's view; returns voice state, unchanged unless following |
| `POST /voice/toggle` | recorder-routed | Start Listen unmuted when off; otherwise flip mic mute |
| `POST /voice/discard` | recorder-routed | Drop unsent buffered words and return the number discarded |
| `POST /voice/recover` | recorder-routed | Transcribe the speech the listening recorder holds from while the mic was muted; the words reach the board as one document, never a worker |
| `GET /voice/events` | recorder-routed for `target`, local for `focus` | The board's one live stream: server-sent `target` events (the new target with its `cold`), and with `rex=1` `focus` events `{fiber_id, origin, name}` when Rex's worker changes, voice on or off; every stream carries `page` events from `POST /board/open` (not `open`, which EventSource reserves for the connection) |
| `GET /voice/audio` | recorder-addressed | Launch-bound phone PCM WebSocket, optionally relayed through a hub |

Listen's recorder and the receiving worker's owner are separate addresses.
Use the `recorder` returned by `/voice` for subsequent polling, controls, transcript reads and phone audio.
A phone-source request without an explicit recorder probes reachable fleet daemons and prefers an available desktop-capable recorder; it defaults to this daemon when none qualifies.
On a daemon whose own voice is unavailable, every unaddressed read and control does the same, so a session's band on any host shows and drives the human's recorder; that choice is held for 30 s.
Probes are addressed reads of `/voice`, bounded to 800 ms, and cannot recursively select another recorder.
All recorder control forwarding is one-hop and single-attempt; an uncertain response never causes a fallback start.

#### Listen

`GET /voice` returns `{available, sources, enabled, muted, follow, system_audio, words, quiet_seconds, pinned_quiet_seconds, source, launch, state, mode, destination, paused, target, pending, pending_words, sends_in_ms, preview, level, muted_speech, last, error, recorder}`.
`recorder=<host>` selects the recording daemon independently of the worker's `origin`; without it, the receiving daemon answers locally.
`sources` is `[]` without hark, `["desktop", "phone"]` on macOS, and `["phone"]` on other hosts.
`source` is `desktop` or `phone`; `launch` is the active recorder's `voice-…` identity or null.
`state` is `off`, `starting`, `listening`, or `failed`.
`mode` is `off` when disabled, `meeting` while system audio is on, otherwise `following` or `pinned` according to `follow`.
`target` is `{fiber_id, origin, name, slug, pinned, source?}` or null; the optional source names the view that selected it, such as `board` or `rex`.
`destination` is `{fiber_id, origin, name, cold}` while enabled and null otherwise.
`paused` reflects mic `muted` while enabled and is false when off.
Its `cold` says whether that card lacks a live conversation, so its words are dropped unless they end with "send" (and the day transcript marks them `held`); an idle live worker is warm, an unreadable owner is cold, and a pinned target is never cold.
`pending` is `{fiber_id, words, text}` or null, and `pending_words` totals finalized unsent words across buffers, excluding speaker labels.
`sends_in_ms` is the time until the quiet gap sends the buffered words, or null with nothing buffered or while speech runs.
`preview` is `{fiber_id, origin, text}` or null, pinned to the target where the in-progress partial began; it is display-only and clears when muted, disabled, empty or stopped.
`level` is `{mic, at}` or null, the latest microphone peak in dBFS and its ISO 8601 arrival time, absent after one second without a meter update.
`muted_speech` is `{seconds, since, recovering}` or null: the seconds of speech said into the muted mic that the listening recorder holds, when the oldest of it was said, and whether a recovery is requested or running (see [Muted speech](#muted-speech)).
`last` is `{fiber_id, origin?, text?, at, status, detail?}` or null, with status `delivered`, `unconfirmed` or `failed`.
`enabled` is persisted intent even when capture fails; invalid settings fail off with a visible configuration error.

`POST /voice` accepts `{enabled?, muted?, follow?, meeting?, system_audio?, words?, quiet_seconds?, pinned_quiet_seconds?, source?, target?, recorder?}` and returns the same state.
The five switch fields must be booleans, and `source`, when supplied, must be `desktop` or `phone`.
A pin is one request: `{follow: false, target: {fiber_id, origin?, name?}}`.
`target` requires `follow: false`; omitting it when turning follow off retains the current target.
A pin can be set while disabled and survives daemon restarts through the route journal and persisted follow setting.
While pinned, `POST /voice/target` and Rex view changes remember the view but do not move the target.
`{follow: true}` resumes following the latest view seen while listening.
Invalid input and control failures return 422; unknown recorder addresses return 400, and unconfirmed remote controls 502.

`{enabled: true, source: "phone"}` starts the same recorder with `hark --voice --phone`.
Without an explicit recorder it prefers a reachable desktop-capable fleet recorder, while an explicit `recorder` pins the request.
Desktop starts use `hark --voice`, adding `--system-audio` when the setting is on.
The desktop recorder retains system audio as its echo-cancellation reference even when system transcription is off.
`system_audio` is a meeting: Listen on and pinned to a card, transcribing the computer's audio as well as the mic.
`{meeting: true, target}` starts one, unmuted and pinned to `target` (the current pin without one); `{meeting: false}` ends it and follows again, and is a no-op outside a meeting.
`system_audio: true` is refused unless the result is enabled, pinned and has a target.
Stopping Listen or `{follow: true}` ends the meeting, and so do twenty minutes in which no track was heard; the daemon logs the self-ending.
A settings file holding `system_audio` while off or following reads as no meeting.
The setting applies live through hark's `system-paused` flag file and persists across launches.
Phone audio has no system track; it retains the desktop preference without applying a system gate.
Changing source replaces the recorder after stopping the old launch.
`source` is a runtime choice, not a `voice.json` setting; a surviving phone launch is adopted after daemon restart.

`POST /voice/toggle` starts Listen unmuted with the desktop source on a desktop-capable host when disabled; otherwise it flips mic mute without changing follow or pin.
Any enable without an explicit source selects desktop on a desktop-capable host; stopping Listen clears the phone source.
`POST /voice/discard` drops unsent buffered words and returns the state plus `discarded`, the number dropped.
Already-submitted batches still go, and utterances begun before discard stay in the day transcript but do not enter a buffer.
Mic mute sets hark's `paused` flag file and survives recorder restarts.
There is one retained terminal launch, `hark-voice`, and no scheduled recorder restart.
Crash retries wait 1, 2, 4 and 8 seconds; five failures latch until enabled is toggled off and on.
Thirty stable seconds reset that budget; a daemon restart starts a fresh budget.
Disabled idle ticks inspect lifecycle files without shelling out; boot always observes retained captures and stops an orphan when disabled.

`POST /voice/target` accepts `{fiber_id, origin?, name?, recorder?}` from the view, returning voice state.
While following, whichever of Rex and the board had focus last sets the target.
Routes append `{t, fiber_id, origin, name, slug, pinned, source?}` to `<Shuttle.data_dir()>/voice-routes.jsonl` with recorder UTC receipt time.
Each utterance takes the route at its spoken start (`wall_start`, falling back to `wall`), not recognition completion.
A switch flushes the old target's buffer; a late utterance still uses its spoken-time target and follow/pin setting.
An unreadable or malformed journal fails off with a visible error.
No route means no delivery; the day transcript still keeps the speech.

`voice.json`, exposed by the config API as `voice`, defaults to:

```json
{"enabled": false, "follow": true, "system_audio": false, "words": 200, "quiet_seconds": 15, "pinned_quiet_seconds": 120}
```

`words` must be a positive integer and both quiet intervals positive numbers of seconds.
The relay polls every 250 ms and flushes on the word limit, a closing `send`, target switch, capture end, or quiet since the last spoken end.
Following uses `quiet_seconds`; pinned listening uses `pinned_quiet_seconds`.
A nonempty fresh Hark partial holds quiet-triggered delivery until the utterance finishes.
Hark reads the same file through `--settings`.
Only the listed top-level settings participate; nested settings do not affect thresholds.
`{enabled: false}` repairs an invalid file with disabled defaults.

Following drops ordinary batches for a cold target; a final `send` clause starts or resumes its worker.
`send` must stand alone at the start of an utterance or after sentence punctuation, a comma, semicolon or colon; “did you send?” does not trigger delivery.
Pinned listening delivers every batch and starts a cold worker without a trigger.
Names have no routing or delivery meaning.
The owner decides resume versus first launch from its current document.
Speaker-labelled paragraphs merge adjacent utterances by the same speaker, without a header, and omit a final `send`.
A bare `send` delivers nothing.
A delivered batch is the speaker-labelled text alone; `shuttle listen --since HH:MM:SS`, with `--recorder HOST` when the recording is on another host, reads around it.
The `/voice/transcript` endpoint reads the corresponding day rows.
Live workers take terminal input through `/deliver` with `live_input: true`; cold workers receive the same text as their launch directive.
Batches stay ordered per destination; different destinations proceed independently.
A batch is sent once: an answer of any status, or a delivery task that crashes, finishes it, and a failure is not retried. A batch a restart interrupted is handed to the owner again under the same id, and the owner's record decides whether it may paste.
A 202 with `delivered: null` or an interrupted delivery is unconfirmed; `last` explains that the words remain in the transcript.

#### Muted speech

While the mic is muted, hark keeps the audio around speech it would have heard, on disk beside the recording's transcript, until the recording process stops: Listen off, or the process ending any other way.
The one exception is its cap: a process holds the newest six hours of muted speech, and past that drops the oldest, saying so in its transcript.
A board meeting that ends, by `{meeting: false}` or after twenty quiet minutes, follows again on the same process and keeps what is held.
Hark registers each recording process in `held/<pid>.json` under its home; `GET /voice` serves the one `meeting.json` names, while Listen is listening, as `muted_speech`, and null otherwise.
`POST /voice/recover` asks that process to transcribe all of it, through the `held/<pid>.recover` request `hark recover` also creates, and returns the voice state, in which a request not yet taken up already reads `recovering: true`; a request while one is pending or running changes nothing, and one with no listening recorder or nothing held answers 422.
Hark replays what it held at the request in batches of at most twenty minutes, each in a separate process, so live capture continues, and appends the words to the transcript's JSONL as `recovered` rows at the times they were said, then one `recovery` row for the request; recovered audio is dropped, and a failed batch stops the recovery with its speech still held (`recovery.left`).
Recovered words are never routed or delivered: they may have been muted on purpose.
Each recovered row enters the recorder-local day transcript as soon as the relay reads it, stamped with the route in force at its spoken time and `recovered: true`, and ordered chronologically alongside live speech; it is readable through `/api/v1/voice/transcript` (`Today's transcript` in the board's Listen menu and `shuttle transcript`).

#### Day transcript

`GET /voice/transcript?recorder=<host>&date=YYYY-MM-DD&fiber=<id-or-slug>&since=HH:MM[:SS]` returns `{date, rows, recorder}` with `Cache-Control: no-store`.
All filters are optional: `date` defaults to today on the recorder, `fiber` matches an id or slug, and `since` is an inclusive recorder-local time.
Rows are `{t, speaker, text, fiber_id, origin, name, slug, launch, held?, recovered?}`, ordered chronologically by spoken time; `t` is the spoken-start ISO 8601 timestamp and the four fiber fields are null when speech had no route.
`held: true` marks speech routed to a card with no live session and dropped without "send", and `recovered: true` marks speech recovered from a muted mic: neither reached a worker.
`slug` is the resolved fiber path; transcript readers display its last segment.
The recorder appends every ingested utterance — live, cold-dropped, discarded, and recovered — to `<Shuttle.data_dir()>/transcripts/YYYY-MM-DD.jsonl`, using its local date.
Rows survive recording stops and launch changes.
An empty or absent day returns an empty `rows` list, not 404.
Invalid filters return 422, an unknown recorder 400, and an unreachable recorder 502; reads never fall back to another host.
`origin` does not select the recorder, and reading the transcript does not control capture.

#### Phone audio

The phone enables Listen with `source: "phone"`, then binds its microphone stream to the returned `recorder` and `launch` at `/api/v1/voice/audio`.
A secure context such as a tailnet HTTPS front is required for browser microphone access.
iOS screen lock or backgrounding can interrupt the microphone; the transport never queues missed audio for later.

`GET /voice/audio?recorder=<host>&launch=<voice-launch>` upgrades to a phone PCM WebSocket on the serving hub.
`launch` is required for local and remote connections; missing launch returns 409.
The hub relays one hop to the addressed recorder's `/voice/audio`, and that recorder validates the voice launch before feeding hark's Unix socket.
Binary frames are raw signed 16-bit little-endian 16 kHz mono PCM.
No audio is replayed: frames are dropped until hark's socket accepts, and the daemon retries connection every 500 ms while models load.
Hark places audio on its own wall clock and pads gaps with silence; a new sender replaces the old one.
Status text frames are `{"state":"waiting","reason":…}`, `{"state":"connected"}`, or a terminal status before closure.
Terminal states are `refused` (4404: absent, different launch or desktop source), `ended` (4410: stopped or failed), and `replaced` (4409: another sender).
Close reasons are clipped to 123 bytes at a character boundary; the status frame contains the full reason.
A non-upgrade request returns 426; a disallowed browser Origin returns 403.
An idle socket closes after one minute.
Remote connection/send deadlines are bounded, closure propagates both ways, and slow or disconnected relays close rather than queue audio.

### speak

The spoken outbox needs pocket-tts and an audio player on the speaking host.
A request no host can speak answers 400.

| Route | Routing | Purpose |
|---|---|---|
| `GET /speak` | speaker-routed | The spoken outbox: `{available, speaking, queued, held, inbox, paused, muted, error, recorder}` |
| `GET /speak/voices` | speaker-routed | `{voices: [{name, kind, role}]}`: the voice bank and pocket-tts built-ins, each with the role claiming it |
| `POST /speak` | speaker-routed | Queue `{fiber_id, text, voice?}`, set `{muted}`, or drive the inbox with `{inbox: "play"\|"next"\|"stop"}` |

`shuttle say` (including `--held`, `--play`, `--next`, `--stop` and `--voices`) drives the spoken outbox (`Shuttle.Speaker`).
A request goes to the host that can speak: `recorder=<host>` addresses one, else the receiving daemon answers when it has `afplay`, else the first remote that reports `available`; 400 when none can.
Every response names that host as `recorder`.
Lines render with pocket-tts in the voice of their fiber's role (the charter's `voice:`, default `dylan_thomas`) and play one at a time in arrival order.
While Listen has a target, only that constitution's lines play; the rest are `held` per card until it is in view.
Playback pauses while the human is talking or the speaker is `muted`, and resumes from just before where it stopped.
`POST /speak` with a line answers `{voice, ahead, held, recorder}`; `ahead` counts lines before it.
`held` in `GET /speak` lists `{fiber_id, name, n, first, at}` per card (`at` is the oldest line's queue time in epoch milliseconds), oldest first; `inbox` is `{playing, card}`.
The queue and current line are journaled, so a daemon restart resumes rather than drops them.

### rex

Revealing a worker needs the Rex terminal backend (`terminal: rex` in `GET /version`) and an attached Rex app client.

| Route | Routing | Purpose |
|---|---|---|
| `POST /terminal/reveal` | host-addressed | `{name, select_only?}`: select this host's Rex-held worker in an attached Rex app client; another host's opener forwards here. 422 `no_app_client` when no client is attached, optionally carrying `endpoint` (available embedded Tailscale HTTPS URL) or `tailscale_state` (active or errored embedded Tailscale state before HTTPS is available) |

### remote-control

The status route lists the Claude Remote Control hosts configured in host.json's `remote_control`; without it, `hosts` is empty.

| Route | Routing | Purpose |
|---|---|---|
| `GET /remote_control` | host-scoped | `{hosts: [...]}`: each Claude Remote Control host's reconciled status, last exit screen, and retry time; see the fields below |

`GET /api/v1/remote_control` is host-scoped and returns this daemon's last reconciled Claude Remote Control hosts, configured folders first in their listed order, then any host still being stopped.
Reading it does not trigger reconciliation or start a host.
The daemon reads host.json's `remote_control` configuration every 30 seconds; the host runs independently of the worker boot quarantine.

| Field | Meaning |
|---|---|
| `state` | `running`, `waiting`, `starting`, or `error` |
| `dir`, `args` | Configured absolute directory and literal extra arguments; `null` and `[]` for a host found running whose folder is no longer listed |
| `pid` | tmux pane PID, or `null` when not observed running |
| `started_at` | Session creation time, retained across daemon adoption, or `null` |
| `restarts` | Successful starts during this daemon lifetime, including its first launch; adoption doesn't increment it |
| `last_exit` | `null` or `{status, at, screen}`; status is an exit code or `null` when unknown, and screen is up to 20 nonempty lines |
| `next_attempt_at` | Retry time, or `null` |
| `message` | Diagnostic text, or `null` |

Timestamps use UTC ISO 8601.
A dead pane's own death timestamp measures lifetime even when the daemon adopts it later.
A missing session without that timestamp counts as a short failure.
Uncertain tmux or process observations hold instead of authorizing a launch.
`shuttle daemon remote-control [--json]` reads this endpoint using the local daemon transport.
