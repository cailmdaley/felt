# Architecture

One repo, four artifacts: the **felt CLI** (`cmd/felt`, Go), the **shuttle CLI** (`cmd/shuttle`, Go), the **shuttle daemon** (`daemon/`, Elixir/OTP Mix release), and the **board UI** (`ui/`, TypeScript).

## Architecture stance

- **Two Go CLIs, one-way dependency.** `felt` owns fiber storage and generic frontmatter; `shuttle` owns orchestration and networking and imports `felt`. A Go test enforces that `felt` packages never import `shuttle` or `messaging`.
- **Opaque `shuttle:` block.** `felt` preserves `shuttle:` as opaque frontmatter. `shuttle` owns its schema, resolved facet (`shuttle ls`/`show`), and lifecycle writes. The daemon shells `felt` for fiber content and `shuttle` for Shuttle-owned reads/writes; `shuttle contract` checks CLI/daemon parity at boot.
- **OTP daemon as production dispatcher.** Polling, worker supervision, origin routing, and the HTTP API live in `daemon/`.
- **Continuity in frontmatter and Git.** Clean handoffs live in `shuttle.runtime.handed_off_at`; editorial state lives in `## Status` and Git history.

## Pages

Alongside the main board bundle, a separate Vite build (`ui/pages.html` → `ui/src/pages/main.ts`, `vite.pages.config.ts`) serves standalone pages at one-segment paths for Rex panes and browser tabs, preloading each page's chunk and live composite feed in one round trip:

- **`/thread?f=<uid>@<host>`** — one constitution's `FamilyPage` (head, last post, sub-threads, tapestry/sent files, console, lifecycle keys `t`/`s`/`a`/`x`, `⌥⌘N` for New session; Rex app-wide `⌥⌘` chords via `daemon/share/rex/shuttle.lua`; the page answers one Rex left to it, and a focused tapestry passes `⌥⌘S` up). Live-polled with `If-None-Match`; destructive acts confirm via `board/ConfirmDialog.ts` and close the worker's Rex window (`RexLayout.close_place/2`).
- **`/desk`** — the Desk page (`pages.desk`). In Rex, clicking a live Rex worker jumps via `POST /api/v1/go`; any other card opens `/desk?f=<uid>@<host>` split beside the narrowed Desk (keeping the last two opened threads asleep via `ThreadPage.sleep` and sharing one `PageFeed` and `PageVoice`).
- **`/queue`** — the Queue: what the Desk lists under Waiting on you and Awaiting review, one `ThreadPage` at a time, moving on when the human answers (`QueuePage`, `ThreadPager`).
- **`/map`** — Fleet Map over `GET /api/v1/map/terrain`, which answers from memory, then from the last build kept in `map-terrain.snapshot` under the data dir, and builds only when it has neither. The page draws the browser's stored copy first and asks for a newer one once that map stands. The terrain is only what the land is made of (`Shuttle.MapTerrain.Wire`, `ui/src/map/terrainWire.ts`): a phone reads the titles of notes from `GET /api/v1/map/names` for the place in hand, and all of them once search opens; a desktop reads them all behind the first draw (`ui/src/map/noteNames.ts`). A Web Worker (`ui/src/map/worldWorker.ts`) lays out the continents, raises the land, and plans the towns, and keeps all three in IndexedDB (`worldCache.ts`), so a return visit draws at once. `MapPage.ts` runs the page; `ui/src/map/land/` draws it in raw WebGL2: the ground, woods, and towns only when something changes, and water, currents, and lights over that kept picture (`land/pace.ts`).
- **`/channels`** — standalone `ChannelsView` rail and stream without workspace chrome.

In Rex tabs, Desk, Queue and Channels report their active thread via `POST /api/v1/palette/focus` (`Shuttle.PageFocus`) so Rex's palette acts on it. With `pages.desk` enabled, `RexLayout` holds Desk, Map, Channels, and Queue (`RexPages.surfaces/0`) as tabs of one Desk session.

Standalone pages touch neither voice nor Rex focus directly (routing via `POST /api/v1/go` only under `in=rex`); `ui/test/pagesImports.test.ts` enforces that `pages/main.ts` never imports workspace, board shell, reader, or history modules ([Navigation](navigation.md)).

## Thread results

Each child's owning daemon publishes lifecycle results to its nearest non-archived ancestor constitution (no automatic upward propagation). Every result enters the orchestrator's inbox as context; a close or ask wakes only the recorded asker (`shuttle.thread_parent.asked_by`) unless `--quiet` was passed. Wakes check `Shuttle.WakeCost` (cold Claude sessions ≥ 250k tokens trigger a fresh session on thread wakes and hold ordinary `shuttle message` as context). A resting fiber's `shuttle.blocked_on` publishes non-waking `unblocked` context when its target closes.

Publications are captured into the sender's routing inbox with the intended parent's UID (established after a durable first-boot capture baseline in `mailboxes/threads.json`), resolved from authoritative feeds, and either placed locally or forwarded to the owner's `/api/v1/deliver`. Settled IDs are retained for 14 days ([The inbox](inbox.md#thread-results-and-routing)).

The parent Poller publishes durable receiver identity and epoch synchronously with worker registration, recovery, removal, and rotation. Claims bind the supplied conversation UUID directly; recovery adopts live workers before revoking untracked receivers and preserves committed harness/receiver state across mirror-write failures; hooks check current authority under the mailbox lock.

## Stores and views

Fibers synchronize via Git (`felt sync [--push]`). Role charters (`roles/<office>`) carry intrinsic IDs and no host owner ([where a charter lives](../concepts/roles.md#where-a-charter-lives)). Armed cross-host creation writes through the owner daemon (`/fiber/create`); remote `arm`/`dispatch` carries the caller's copy (`--carry` overrides body while keeping owner status/verdict/outcome). The daemon never runs Git or `felt sync`.

- **Store vs view:** a store is a `.felt/` Git repo; a project view symlinks `.felt` into a subdirectory of an enclosing store. `felt ls` lists the local view; `felt find` searches local + enclosing + named stores (`git config felt.store.<name>`); ID-taking verbs (`show`, `edit`, `rm`, `nest`, `tree`) resolve across stores (never crossing stores on a basename guess).
- **Execution authority:** `felt stores` only names links. What the daemon polls and allows to start work comes strictly from `~/.config/shuttle/stores.json` / `SHUTTLE_STORES` (`Shuttle.FeltStores.check_starts_work/1`, [Dispatch internals](dispatch.md#how-dispatch-works)).

## The `shuttle:` block

Opaque to `felt`; schema, resolution, and locked lifecycle writes belong to `shuttle` CLI (`shuttle contract` enforces version parity with `daemon/lib/shuttle/contract.ex`).

## Execution backends

Every worker (Claude Code, Codex, Pi, Antigravity) runs through the host's configured terminal backend (`tmux` default, `rex` optional). `shuttle.surface` is preserved as opaque data. Codex runs via the Codex CLI in the terminal (no supervised App Server; `felt setup codex` uses a transient App Server only for hook trust).

## Trust boundaries

The HTTP listener is the primary trust boundary; host classes (`single-user`, `shared-multi-user`, `exposed`), `people.json`, `defaults.tailscale_socket`, and `defaults.https_proxy` policies are defined in [Configuration](../shuttle/configuration.md#host-classes-and-trust-boundaries).

### Caller identity

The Plug pipeline executes ahead of static assets and the router:

1. **`PeerGatePlug`** — populates `conn.assigns.peer` (`unix`/`tcp`, `/proc` UID, proxy headers, `Tailscale-User-Login`). On shared TCP listeners, admits only the daemon's effective UID or a UID named in `people.json` (`403 peer_refused` otherwise); exposed TCP listeners are refused at boot.
2. **`CallerPlug` & `TrustPlug`** — resolve callers into owner, trusted person, or nobody (`Shuttle.People`). Once loaded, `people.json` remains enforced until restart (a missing file fails closed). `TrustPlug` holds the sole allowlist of routes open to trusted people (`GET /api/v1/whoami`, `POST /api/v1/crossing/arrive`).
3. **`Shuttle.TailnetBypass`** — on TCP hosts with `people.json`, verifies (1s cache) that `tailscale serve --http=<port>` holds the daemon's port so userspace `tailscaled` cannot relay unauthenticated tailnet traffic to loopback.

Four host-boundary implementation traps:
- **Umask `002`:** explicitly apply `0700` on socket/temp directories so ancestor-permission guards pass.
- **Linux `/proc/net/tcp` UID `0`:** `SYN_RECV`, `TIME_WAIT`, and closed orphans show `uid 0` (`inode 0` on orphans); `Shuttle.ProcNetTcp` admits only UID-bearing states with a nonzero inode.
- **Literal-path `lstat`:** `Shuttle.Host.SocketSecurity` checks every ancestor component literally with `lstat` and refuses symlinks.
- **macOS ACL `delete_child`:** inspect extended ACLs (`ls -le`), not just POSIX `0700` mode bits.

## The fleet

`Shuttle.TailnetPeers` polls same-user online tailnet peers every minute at `https://<node>.<tailnet>.ts.net/api/v1/version`, indexing responders by their reported `host` ID and retaining verified peers for 10 minutes across restarts/outages. `Shuttle.Remotes.resolve/2` merges discovered peers with `~/.config/shuttle/remotes.json` (kept in fixture-tested parity with Go's `resolveRemotes` in `daemon/test/fixtures/{remotes,tailnet_peers}/`), feeding `Shuttle.OriginRouter`, registries, messaging, and LocalAPI dial bridges via `Shuttle.Remotes.config_token/0`.

`Shuttle.RuntimeDocuments` caches small host-local files (fleet config, Rex bindings, migration aliases, store/project lists) for 1 second with per-path serialization and immediate write invalidation (kernel process and socket security checks bypass the cache).

## Listen and recorder routing

- **`Shuttle.Voice` & `Shuttle.Recorder`:** own the Listen switch, follow/pin routing journal, and a single `hark --voice` process (`hark-voice`, configured in `voice.json`). Delivery routes to the target fiber's owner via `/deliver`.
- **`Shuttle.Voice.TranscriptRelay`:** ingests Hark JSONL, routes by spoken start, logs every utterance under `<data_dir>/transcripts/`, and delivers batches with per-destination FIFO durability under `voice-transcript-relays/`. Following drops cold batches unless closed with `send`; pinned batches start cold workers.
- **`Shuttle.RecorderRouter` & `Shuttle.PhoneAudioRelay`:** select a recorder (desktop uses local daemon; `source: "phone"` prefers a desktop-capable remote) and relay `/voice/audio?recorder&launch` one hop to `hark --voice --phone` with bounded deadlines and no post-disconnect replay.

## Platform story

### Support tiers

| Layer | Primary | Portable baseline / fallback |
| --- | --- | --- |
| **Fleet transport** | Tailscale (`tailscale serve` + peer discovery + LocalAPI dial bridges) | Manual `ssh -L` port forwarding |
| **Host access** | Tailnet daemon API | Plain SSH (bootstrap, daemon-down deploy, remote tmux attach) |
| **Terminal backend** | Rex (family sessions, tree tabs, inline pages, focus tracking) | tmux (zero-dep baseline, CI, cluster daemon respawn loop) |
| **Conversation opener** | Rex app (local/remote Rex + remote tmux viewer tabs) | `shuttle attach` in any terminal |

Linux and macOS are supported for single-host and hub operation; Windows is unsupported. `Shuttle.Terminal` launches via the configured backend while retaining tmux observation/stop on Rex hosts. On Rex, each constitution family gets one session (`Shuttle.Terminal.RexLayout`), and `Shuttle.RetainedTerminal` stores immutable launch receipts for Hark and Remote Control.
