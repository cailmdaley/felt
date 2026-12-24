# Dispatch internals

How the daemon decides what to run, and what the worker's prompt looks like.
The operator-facing lifecycle is in [Lifecycle](../shuttle/lifecycle.md).

## How dispatch works

- **Poller** (`daemon/lib/shuttle/poller.ex`) owns the tick. It walks each
  configured felt store with one projected listing (`shuttle ls --json
  --has-field shuttle --json-field …`), and considers a fiber eligible iff it
  carries a `shuttle:` block owned by this host (`shuttle.host` matches), felt
  `status` is `active`, its store may start work, and it isn't already
  running/claimed (see `eligible?/2` in poller.ex). A listing that fails or times out degrades that store to its
  last-known rows for the tick; there is no broader fallback listing. A shuttle
  CLI too old for the projection flags shows up at boot as a contract skew.
- **Host identity is shuttle's.** The Poller takes `SHUTTLE_HOST` (trimmed) or
  asks `shuttle host --json` once at boot and freezes the answer; a shuttle CLI
  that cannot answer stops the daemon from booting. The host-file and hostname
  chain lives only in the Go CLI (`internal/shuttlecli/host.go`).
- **An unset agent is chosen inside the dispatch.** `Shuttle.AgentChoice` asks
  `shuttle agents choose` to rank the candidates for a fresh launch, from
  `Shuttle.Quota.reading/0` (memory only: this daemon's last reading and its
  remotes', carried as `quota` in `/api/v1/state`), and the dispatcher takes the
  first whose wrapper resolves. The ranking itself is Go
  (`internal/shuttle/choose.go`, `internal/quota/headroom.go`). The choice is
  stamped as `shuttle.runtime.agent`, which `shuttle.resolved.agent` then reads,
  so a resume stays in its harness.
- **Eligibility is pure; the filesystem is the dispatch action's business.**
  `eligible?/2` reads fiber frontmatter and in-memory runtime maps and nothing
  else. Whether a `project_dir` exists is decided inside
  `do_dispatch_fiber/3` — for a fiber that has passed every pure gate and is
  about to have a worker spawned into that directory. The reason is TCC: a
  `project_dir` in a macOS file provider (iCloud Drive,
  `~/Library/CloudStorage`) answers every touch with an "access data from other
  apps" prompt that cannot be granted to a launchd-run daemon, so the cost of a
  touch is a dialog on someone's screen, not a syscall. A fiber the poller
  merely looks at each tick — parked, closed, or refused — is never touched,
  however long it sits there.
- **A declared `project_dir` missing on this host refuses the dispatch.**
  Present-but-missing means the checkout lives on another machine, so the
  fiber is refused with `{:project_dir_missing, dir}` rather than having its
  worker silently downgraded to a felt store as its cwd; a forced start refuses
  it too, with `arm_refused` and `needs: "project_dir"`. A block that declares
  no `project_dir` dispatches, autonomously or forced, with its owning felt
  store as the worker's cwd. The refusal is recorded as a dispatch failure, so
  the fiber appears in the snapshot's `blocked` list with its reason instead of
  vanishing from the board, and a successful dispatch clears the row. It also
  rides the preflight cooldown (`@preflight_cooldown_ms`, 5 minutes): a
  directory that is absent — or that this daemon is denied, which is the same
  `File.dir?` answer — will not appear between two ticks, so it is retried once
  per window rather than once per tick.
- **Workers are NOT excluded from sharing a checkout.** Several workers may run
  in one `project_dir` at once, and shuttle says nothing about it. Coordinating
  concurrent work in a shared checkout is the operator's call, not the
  dispatcher's.
- **Configured stores** come from `SHUTTLE_STORES` (comma-separated env var) →
  persisted `~/.config/shuttle/stores.json`. There is no implicit default store.
  `POST /api/v1/felt-stores` rewrites the persisted file. Inside the daemon,
  `Shuttle.FeltStores` maps a fiber to the store that holds it
  (`store_for_fiber`, `resolve_fiber` → `%{store, fiber_id, path, uid}`).
- **Whether a store's notes may start work** is
  `Shuttle.FeltStores.check_starts_work/1`, over the fiber file's real path: the
  innermost listed store holding it decides, `felt_stores` yes and `notes_only`
  no, and a file in no listed store (an unlisted mount) may not. Every explicit
  start asks it (`dispatch_eligible?/3`), as does a message
  (`Delivery.inbox_gate/2`), and every launch asks it again in
  `Dispatcher.dispatch/2` on the document it has just re-read, since an id can
  name another file there than the one admitted. The refusal is
  `{:notes_only, message}`, or `{:backend_not_ready, message}` while a signature
  check has no answer (Git is changing the store, or timed out), which the next
  poll retries; meanwhile the Poller keeps that store's rows as last accepted. An
  unreadable or malformed registry keeps the lists last read.
- **The Poller acts on no notes-only row.** `Discovery.candidates/2` returns only
  the rows whose store may start work, and the document cache, the uid, slug and
  store maps, addresses, pulses, standing runs and thread inputs are all built
  from it. An outsider's note is in none of them, whatever uid, id, session or
  parent it claims, so nothing downstream checks. The other rows sit on the
  Poller's state as `notes_only_rows`, for display: `cached_fiber_documents/2`
  adds them only when asked with `notes_only: true`, marked and without runtime,
  pulse or results. The board's feed, the palette and the map ask, then drop a
  row that copies the uid of a working one (`FiberDocuments.without_copies/1`).
  A reader that acts on sessions doesn't ask. `Shuttle.Threads` drops the rows a
  remote owner marks, so `shuttle threads` lists nothing under an orchestrator in
  a notes-only store.
- **A listed row sits at the id its file has.** A link inside a mounted store can
  lead back into the store that mounts it, so `Discovery` keeps a row only when
  its real path is the one its id names there. A thread's ancestors are likewise
  read in its own store and only at the path asked for, never by bare name.
- **Picker projects** are a separate list — `SHUTTLE_PROJECTS` → persisted
  `~/.config/shuttle/projects.json` (`Shuttle.Projects`) — and answer a different
  question: which checkouts a human can file INTO from the Stash/Capture forms.
  Kept out of the poll list on purpose, so polling never walks TCC-protected
  paths. Served at `origins.<host>.projects` of `GET /api/v1/felt-stores`. The
  file is hand-editable, and the forms add to it too. Both forms show the
  destination as **host then project** (`ui/src/forms/ProjectPicker.tsx` —
  `HostPicker` and `ProjectPicker`, both plain `<select>`s, sized to match the
  agent and effort selects beside them). The host list is the origins of `GET
  /api/v1/felt-stores`, derived in `projectModel.ts` (`deriveHosts`) alongside
  the projects so the two can't disagree; it defaults to the LOCAL origin, and
  the project list is `projectsForHost` of the selection — one host's projects,
  no host suffix on the rows.

  The "add" row is a `<select>` option, not a custom combobox: a floating list
  portalled into `<body>` sits outside the React root and never sees React
  18's delegated clicks. The option is safe because it is a sentinel, not a
  state: `interpretProjectChange` maps its
  value to `{kind: 'add'}`, so `onChange` runs the add flow and restores the
  previous selection (controlled `value` untouched, plus a direct write back to
  the DOM node), and it sits alone in a leading `<optgroup>` so it never reads
  as a project. The placeholder shown when nothing is selected is `disabled`,
  so type-ahead and arrows cannot land there either.

  The project select's FIRST option is "Add a new project…", over `POST
  /api/v1/projects` (`{"path": …, "origin": …}` — runs `felt -C <path> init`,
  which creates `<path>/.felt` when absent, then appends the path; idempotent).
  With the host already settled, that has exactly two shapes: on the **local**
  host with a dialog, `POST /api/v1/choose-folder` raises the host's own
  (`Shuttle.FolderPicker` — Finder via `osascript`, else zenity, else kdialog)
  and answers `{ok: true, path}`, `{ok: false, cancelled: true}` on a
  dismissal, or 501 when the host has none; it blocks until the human answers
  (bounded at five minutes). On any **remote** host (whose dialog would open on
  a desktop nobody is at) or a local daemon with no dialog, the add row instead
  asks for the absolute path on that host and posts it straight to
  `/api/v1/projects`, showing the owning daemon's own 400 ("not a directory:
  …") inline. The UI picks between the two from the `native_folder_picker` flag
  on each origin of `GET /api/v1/felt-stores`. Both endpoints are owner-routed.
- **Dispatcher** (`daemon/lib/shuttle/dispatcher.ex`) resolves the agent and chooses its execution backend.
  Workers use `<leaf>-<uid>-shuttle` names, parsed by `Shuttle.ULID.from_tmux/1`, on the selected terminal backend.
  Codex runs its interactive CLI; fresh conversation identity is captured from a rollout matching the launch time, project directory and fiber prompt.
  Resuming Codex uses the recorded native session UUID and never falls back to a fresh conversation.
  A fiber without a ULID `id:` is refused with `{:uid_missing, message}`, a preflight refusal like the others (the `blocked` row, the dispatch API's 422, the preflight cooldown).
- **Standing constitutions** — `shuttle.kind: standing` with a cron
  `schedule:`.
  Nothing due is stored: an armed (`active`) one is due when a cron occurrence has passed since it was last serviced — the latest of `shuttle.runtime.dispatched_at`, `handed_off_at` and the fiber's creation (`StandingRoles.standing_role_due?/1`).
  Scheduled run IDs name that most recent occurrence (`prev_due`); manual dispatch is ad-hoc (`adhoc-<ms>`).
  A run started for messages in the inbox (`inbox-<ms>`, ad-hoc mode) starts only while no occurrence is due, and its handoff or concluded exit is not service, so an occurrence that elapsed while it ran still fires ([The inbox](inbox.md#a-fiber-with-no-worker)).
  A run's exit leaves the constitution `active`: a worker that handed off already stamped `handed_off_at`; for one that exited without, the daemon shells `shuttle conclude-run`, which stamps it under the document lock only if the observed run (owner, UID, run id, dispatch timestamp) is current, still armed and unconcluded, so newer runs and human pauses or retirements are preserved.
  The dead-orphan pass concludes a run whose worker exited while the daemon was down at its dispatch instant, so an occurrence missed meanwhile still fires once.
  A run cut off inside its turn (the terminal, host or daemon died, with no handoff, a local transcript and a last recorded phase of `working`) is not concluded: it reopens in its own conversation under its own run id, as a [dirty-death restoration](#dirty-death-restoration), in quarantine too (`StandingRoles.reopens?/2`).
  It is concluded and left to the schedule when a newer occurrence is already due or the resume-loop breaker is open. Stopping the worker (`shuttle kill`, the board's stop) concludes the run.
  A scheduled run whose harness opened twice and began no conversation served nothing: its `dispatched_at` is removed and `handed_off_at` set just before the occurrence, so the occurrence is due again after the launch cooldown.
  A live worker serves an occurrence that falls due while it runs, with one exception (`StandingRoles.conclude_idle_unscheduled_runs/2`): an ad-hoc or inbox run whose worker has been idle for ten minutes (its harness turn ended, the hook phase `waiting` since then, no task of its own open) with no `ask` outstanding is concluded at its dispatch instant and its worker stopped, and the same poll starts the scheduled run fresh.
  Under a contract skew the idle run is left, since the scheduled run would be held.
  An outstanding `ask` does not gate dispatch; the constitution waits on the human between runs.
  Arming a standing constitution (`shuttle arm`, a forced start) stamps `handed_off_at = now` in the same write, resting it until its next tick.
  `close` refuses a standing constitution without a verdict: `--temper` concludes its run and keeps the schedule, `--discard` retires it; `rest` pauses it by writing `status: open`. A stashed horizon alone does not stop a schedule.
- **A finished run is finished — there is no reopen.** When a oneshot's
  worker is gone, `Dispatcher.check_resume_intent/2` decides between resuming
  its transcript and starting fresh. A `handed_off_at` newer than
  `dispatched_at` (the worker's own `shuttle handoff`) means fresh. No
  newer handoff means the session died without handing off: a transcript on
  this host resumes `session_uuid`; a missing transcript starts fresh, with
  the prompt naming the cut-off session. A transcript last written before `dispatched_at` is not
  that dispatch's session — a codex/pi launch stamps `dispatched_at` at once
  but its own id only when the scrape backfills it, so the marker can still
  name the predecessor — and that dispatch goes plain fresh. The lookup is one resolve through
  `Shuttle.Transcript.path/2` and one stat, taken only on that no-handoff
  branch.
  A standing constitution starts fresh on the autonomous loop, except to reopen a run cut off inside its turn.

  <a id="dirty-death-restoration"></a>A dirty-death restoration is separate from launching another turn. The daemon
  classifies the last durable hook-event state for the session: a `stop` with no
  later turn activity and no work left running reopens the same Claude or Pi
  session with an empty prompt, and reattaches to the same Codex thread without
  starting a turn. A turn cut off, or one whose background work was still
  running, resumes with a prompt saying that work ended with the terminal,
  however long the outage lasted. Missing or ambiguous turn evidence reopens
  quietly. This uses the durable event stream reconstructed at boot, so an idle
  conversation does not receive a message merely because its terminal or daemon
  died; a worker reopened quietly on an armed oneshot is covered by [the idle
  wake](inbox.md#a-worker-that-stopped-with-nothing-to-wake-it).

  `resume_mode` overrides the autonomous rule: `"previous"` (the board's
  Resume) resumes unconditionally; `"fresh"` (New session) never resumes but
  still names a cut-off session; `"continue"` (`Shuttle.Delivery`, a message
  to a fiber with no live worker) applies the same no-handoff rule to every
  kind of fiber, so a message after a clean handoff or to a cold session
  launches fresh carrying it.

  A clean handoff therefore *is* the end of that conversation: the next worker
  lands on the rewritten `## Status`, and `shuttle arm` on a closed or
  awaiting fiber re-arms the document for a fresh dispatch rather than
  reattaching. The only reattach window is while the run is live (`shuttle
  attach`); a worker that wants a human's word before it ends stays alive at
  the checkpoint instead of handing off. This is
  the contract, not a gap.

  A worker's `handoff`, `close` and `rest` end its own terminal as their last
  act. One that cannot (it says so on stderr and in its receipt) is ended by
  the daemon: each poll stops a running worker whose constitution closed under
  it, or whose worker-written handoff since its launch is 30 seconds old
  (`Shuttle.Lifecycle.exit_ends_worker?/1`), and the same poll dispatches the
  successor.

## Launches and stops beside the Poller

A launch, stop, claim, capture or worker exit shells out to felt, tmux or Rex and can take seconds.
Each runs as an *operation* (`Shuttle.Poller.Operations`) in its own process, so the Poller keeps polling, answering and starting other work meanwhile.

- An operation names what it touches: its fiber's uid and slug, and the conversation it may resume. It starts once no earlier operation holds one of those names, so acts on one fiber run one at a time, in arrival order, and a stop sent during a launch stops what that launch made.
- It works on a copy of the Poller's state and hands back only the entries it changed. The Poller folds them into the live state, publishes, and then answers the caller. Changing a field that is not carried back fails the tests and is logged as an error in production.
- The poll's own launches count against the worker limit from the moment they are chosen. Each reads its fiber's document again and checks the limit, the hold and the contract before it starts anything. At most four operations nobody is waiting for run at once. A launch that ends with no worker gives its slot to the next fiber the poll chose.
- A migration runs alone, after everything asked for before it.
- If the Poller dies, its operations die with it, and the next Poller adopts the workers it finds.

The backends' own locks on a worker's name and its conversation ([below](#uncertain-launch-reservations)) stand behind this order: either one alone keeps a fiber from having two workers.
`daemon/test/shuttle/poller_interleavings_test.exs` runs launches, stops, exits, closures, polls and a Poller's death in random orders and checks for a second worker, a worker past the limit, and one nobody tracks.

## Lifecycle writes

Every lifecycle write that races polling is serialized with it.
The board's `resume` and `rest` run `shuttle <verb> <fiber> --local` as an operation of the owning daemon's Poller, in turn with launches and stops of that fiber, so a poll read in flight sees either the old document or the new one, whose status and `handed_off_at` land in one atomic write.
`Shuttle.LifecycleStore` owns the daemon's own writes — worker exit, force-dispatch and migration — through the CLI's locked document writer.
`shuttle conclude-run` checks the current owner, UID, run id, dispatch timestamp and lifecycle state under the lock and skips the write when any has moved.
`shuttle patch-document` refuses a patch whose source digest is stale.
Migration applies its two document patches through `shuttle migrate-documents` and journals resource ownership before it changes the backend; an unresolved migration recovery holds every launch, including force, cron and previously observed workers (see [Worker migration](../reference/api.md#worker-migration)).

At boot, and within 30 seconds of the installed `shuttle` binary changing, the daemon runs `shuttle contract` and compares the CLI's level with `@expected_level` in `daemon/lib/shuttle/contract.ex`. A CLI that reports a different level holds fresh dispatch, with the missing surfaces named, until a later check matches. A check that could not run (a spawn failure, a timeout, a nonzero exit) is no verdict: the daemon keeps the previous one, reports why in `contract.error`, and tries again. While the last answer was a skew or no verdict, it asks every 30 seconds.
The boot quarantine's automatic release after a healthy, released previous incarnation is `Shuttle.DaemonHeartbeat`'s verdict; [Boot quarantine](../shuttle/lifecycle.md#boot-quarantine) gives its conditions.

## Uncertain launch reservations

Before requesting a worker launch from a terminal backend, Shuttle writes a host-local reservation under `$SHUTTLE_DATA_DIR/terminals/launch-attempts/`.
The record carries the worker name, script path, UTC timestamp and uncertainty reason, plus any conversation UUID and prepared dispatch facts (fresh/resume intent, harness, dispatch timestamp, session UUID and standing run id).
Launches acquire both worker-name and known-conversation locks; a live process or unresolved acquisition can refuse a second opener of the same conversation.
Conversation scans skip atomic temporaries and log undecodable unrelated entries without imposing a host-wide hold.
Prepared facts can repair a missing runtime mirror only when the exact recorded script proves the live execution.
They are cleared only after the matching mirror and durable receiver registration succeed.
Rex also records an awaiting-binding intent before terminal creation; recovery requires matching server and script ownership before committing its session, window and block binding.
Read-only preparation failures retire the reservation; an unanswered create or new-window request, an unconfirmed cleanup, or a daemon crash keeps it.
A successful launch keeps its reservation to cover a failed runtime write.
The script's exit trap deletes the script, which permits retirement only when no prepared dispatch remains unmirrored.
Confirmed absence of every terminal backend and of the run-script process also permits retirement and retry under that condition.
An unmirrored prepared dispatch holds even after positive absence or script deletion: the work may already have run and exited.
It remains blocked through polling and restart until repaired, definitely refused or cleared by a forced start; terminal liveness can still report `gone`.
There is no TTL: a killed worker can leave its script behind, so age alone never authorizes another launch.
Reservations follow the full terminal worker name, not the fiber UID alone.
Before renaming a fiber with an outstanding reservation, stop or otherwise reconcile its old named worker; renaming does not transfer this launch ownership.

When visibility is uncertain, a reservation refuses dispatch with `launch_reserved`, not `already_running`.
The dispatch API returns HTTP 409 with the reservation and a message naming the worker, when it was recorded, the reason and how a forced start clears it.
The poller retains the refusal in `blocked` and the fiber's `dispatch_error`, so the board shows it even when no worker is tracked.

A human's forced start — the board's start, or `shuttle dispatch <fiber> --force` (`POST /api/v1/dispatch` with `force` or `ad_hoc`) — clears the reservation and its script once the terminal backend observes the worker gone, then launches; the new worker may repeat work the attempt already did.
While liveness is unknown, the forced start refuses with `launch_reserved` too, because a worker running unseen is exactly what the reservation guards against; a forced start after the backend can answer again clears it.
A worker observed alive refuses with `already_running`, and the release bypasses no other ownership evidence or transcript-holder check.
Autonomous dispatch never clears the reservation of an unmirrored dispatch.
Use `shuttle daemon snapshot` to inspect held fibers through the existing `blocked` list.

## Codex terminal workers

Codex runs through the Codex CLI in the selected terminal backend, like Claude
Code and Pi. The daemon launches and observes the CLI process; the harness owns
the conversation and native session identity. Resume and message delivery use
the existing terminal session, and closing a viewer does not mean the worker
has exited. App Server APIs used by `felt setup codex` are transient hook-trust
operations and do not participate in Shuttle dispatch.

## Terminal backend and macOS ownership

The host's `terminal` setting selects tmux (default) or Rex for launches.
Rex groups workers into one session per constitution family, with one window (tab) per worker or viewer.
The family is the topmost constitution ancestor in the fiber tree at launch, or the fiber itself when it has none; the root needs no live worker.
Every session and tab shows its fiber's name, computed in one place (`Shuttle.Terminal.RexTree.names/1`) over all the paths live on this host: the shortest end of the path that no other live path ends in (`detection/judge` beside `psf/judge`). A leaf that only says what kind of thread it is, `orchestrator`, gives way to its parent (`shapes` for `unions/shapes/orchestrator`) unless that could be read as another live path, and is then `shapes/orchestrator`. A session is named after its family's root.
Tabs sort by fiber path, with `└ ` and em-space indentation for constitution levels below the root, plus ` @host` for remote viewers.
Names follow the tree: every 30 seconds `RexTree.follow/1` matches the bindings, viewers, places and views by uid to their fibers' current paths, so a renamed or moved fiber's tab takes its new name, and a renamed root keeps its session.
A name a person gives a tab or session stays. `rex.json` records under `labels` the last two labels Shuttle gave each and the one Rex shows; one that is neither is a person's. Clearing it in Rex hands the name back to Shuttle.
A shell inside a Rex terminal knows its block from `REX_BLOCK` (Rex from 0.1.0-preview.23 sets no `REX_SESSION`); the CLI finds its worker by block in the binding, and asks Rex (`target.resolve`) for an unbound block's session.
A daemon-written binding from worker name to session, window and block IDs is authoritative; only the block label retains the worker name for recovery. A resumed conversation's block is labelled with its fiber's leaf instead, and is recovered through its binding alone; its fiber comes from the session ledger, else from the fiber whose runtime last held the session.
Rex's view holds what is in focus: `Shuttle.RexView` sweeps this host's Rex server every 30 seconds, and a worker, resumed conversation or viewer window that has stood behind its session's active window for 30 minutes leaves the view, unless its worker has raised an ask (a question, a harness prompt or a block) or is running a turn; a hidden one that raises an ask or starts a turn comes back. A worker waiting at its prompt, an idle resumed conversation and a viewer leave. Its block is detached (`session.detach_block`), so the window closes while the program runs on; the session stays, and a session whose windows have all left keeps its blocks. Opening the conversation (`c`, Open in Rex) puts the block back in a window of its own, through a placeholder window it is moved beside. A click puts a hidden worker's own window back the same way and selects it; it never starts a program. Stopping a hidden worker closes its block, and the family session with it when nothing else remains. Windows the daemon did not open, such as a human's shell, hark or Remote Control, are never touched.
Launches and empty-session cleanup share a per-family lock.
Stop closes the worker's window and destroys an empty session only when Shuttle created it; human and label-recovered sessions are preserved.
Per-worker session bindings retain their addresses until their workers end, and refiling a live worker into another family renames its tab without moving its chat out of the session it was launched in.
Rex workers start under Rex Server; the daemon starts an absent Rex app and refuses dispatch if the server remains unavailable.
On Rex hosts, existing tmux workers remain observable and stoppable when tmux is installed.
Remote Control and Hark also use the selected backend. Rex launches keep their ownership, lifecycle receipts and output in Shuttle-owned files; they do not require a tmux server.

### tmux server ownership (macOS)

- **The daemon never roots the tmux server on macOS.** A worker's tmux session
  needs a tmux *server* to attach to, and if none
  exists, `tmux new-session` forks one as a child of whatever invoked it. Under
  launchd that invoker is the daemon's own beam executable, and macOS TCC
  charges every file access in a process tree to the tree's *responsible
  process* — not the process that actually opened the file, the executable the
  tree descends from. A daemon-forked server makes beam.smp the responsible
  process for every worker, every shell the worker opens, and every tool the
  worker runs, so each one raises its own "wants to access data from other
  apps" prompt, and the daemon binary has no way to hold the grant those
  prompts ask for (launchd-run processes don't keep TCC grants across
  restarts the way a terminal-launched one does). The plist template header
  documents the same fact for the daemon's own working directory; this is the
  same rule applied to everything the daemon spawns downstream of it.
- **The terminal owns the fork.** When no tmux server exists on a macOS tmux-primary host, the daemon refuses dispatch with `tmux_server_unavailable` rather than forking a server under its own launchd coalition. Start the tmux server from a terminal (`tmux new-session -d -s shuttle-anchor`) so that terminal's process tree owns the server and its privacy attribution.
- **Refusal reaches the board through the normal preflight cooldown.** The daemon never silently forks a macOS tmux server.
- **Attribution: how a running server is told apart from a daemon-forked
  one.** The kernel is asked, rather than the argv guessed at. `launchctl
  procinfo <pid>` names the responsible process outright but **requires root**
  (`This subcommand requires root privileges: procinfo`), so it is not usable
  at runtime; `launchctl print pid/<pid>` needs **no privileges** and prints
  the process's **resource coalition**, whose `name` is the launchd label or
  app bundle that rooted the tree — the same attribution TCC charges file
  access to. So: the server pid comes from `tmux display-message -p
  '#{pid}'`, and its resource-coalition name decides the origin —
  `io.shuttle.daemon` (the daemon's own launchd label) is `daemon_born`, any
  other name is `app_born` and is reported verbatim, an unparsable answer is
  `unknown`, and no server at all is `absent`. Only `daemon_born` is a defect.
  The parsing lives in `internal/shuttlecli/tmux_origin.go` (the resource coalition is
  selected by name: `launchctl print` emits a `jetsam coalition` block with
  the same `name` key, and only the resource one is TCC's). `shuttle status`
  and `shuttle doctor` surface the classification so a daemon-born server
  reads as a one-line remedy: restart it from a terminal.
- **A present server is hardened, not just accepted.** tmux's `exit-empty`
  makes a server exit as soon as it holds no sessions, and the window between
  `tmux ls` answering "present" and the dispatcher's `new-session` is real: a
  human closing their last session in that window would leave `new-session` to
  fork a fresh, daemon-rooted server. So on darwin a present server also gets
  `tmux set-option -s exit-empty off` — idempotent, and unlike `new-session` it
  never forks a server of its own (with none running it just fails to connect,
  verified), though it is only run when a server is present or was just
  started.
- **Non-darwin hosts are unaffected.** Every remote in this fleet is Linux,
  where TCC doesn't exist and a daemon-forked tmux server was never a problem;
  the check above is gated on `os_type` and is a no-op everywhere but macOS.

## Dispatch prompt structure

Prompt rendering lives in `Shuttle.Dispatcher`.

Launch messages open with `You are a Shuttle worker. Activate the felt and
shuttle skills.` and carry only what this dispatch knows and the skill cannot:

- `Fiber:` — the fiber's id relative to the store root — and `Felt store:`,
  so `felt -C <store> show <id>` resolves it whatever the worker's project
  view is.
- `Mode: resume` on a resumed session, which may have slept for any length of
  time.
- Standing run ID and scheduled/ad-hoc mode when applicable.
- On fresh launches, `Previous session: <uuid> (<harness>)` when there was
  one. When the previous session ended without a handoff and is not resumed,
  the line says so and gives its transcript path.
- `From User:` followed by the exact user message, when nonblank.

Facts the fiber already holds — its kind, role, and seat — stay in the fiber. Roles live in the same store the prompt names.

Syncing the store, reading the fiber and its `## Status`, the exit contract
(close, ask, or just end the turn; standing runs hand off), what to do with a
predecessor's transcript, and reading role charters are static instructions,
so they live in the shuttle skill's Survey step rather than in every prompt.

Capture launches point to the shuttle skill's `references/capture.md`, which
owns the `shuttle take` flow (open → draft block → claim → active) and
surface-specific adoption behavior.
Worker loop, headless handling, and handoff instructions live only in the skill.
No decorative rules, constitution snapshots, or duplicated exit contracts are
inlined. Previous transcripts support understanding; they do not supply missing
instructions. Fresh and resumed workers read the current constitution and Status.

Deploy prompt changes together with the corresponding skill generation: the
worker must be able to load every reference named by its launch message before
that daemon build starts dispatching.
