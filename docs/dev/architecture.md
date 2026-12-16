# Architecture

One repo, one checkout, four artifacts: the **felt CLI** and **shuttle CLI**
(Go), the **shuttle daemon** (Elixir/OTP), and the **board UI** (TypeScript,
`ui/`). felt is a lean fiber library and notes CLI; shuttle is the orchestration
layer built on felt. The daemon is the production dispatcher.

## Architecture stance

- **Two Go CLIs, one-way dependency.** `felt` owns fiber storage and generic
  frontmatter. `shuttle` owns the network and orchestration, and reads and
  writes fibers through felt's Go library. felt has no dependency on shuttle or
  messaging packages; a test enforces that import boundary.
- **One repo, one checkout, four artifacts.** `cmd/felt` and `cmd/shuttle`
  build the two CLIs, while the same source tree builds the daemon release and
  board UI. Shuttle needs no separate browser application or dispatcher.
- **The `shuttle:` block is opaque to felt.** felt preserves it as ordinary
  frontmatter. shuttle owns the schema, validation, resolution, and lifecycle
  fields. The daemon reads and writes fiber content through felt and shells
  shuttle for Shuttle-owned behavior. Continuation state
  (`session_uuid` / `dispatched_at` / `handed_off_at`) lives in the block.
- **Resolved views belong to shuttle.** `shuttle ls` and `shuttle show` use
  felt's fiber readers and add Shuttle's resolved facet; felt's JSON output
  contains the plain frontmatter without a `resolved` sub-key.

**The Elixir/OTP daemon is the production dispatcher.** Dispatch, the
per-worker watcher, and the `:4000` API are where OTP earns its keep. A Go
rewrite collapsing everything into a single binary is a deferred, must-earn-
itself idea.

**Continuity across dispatches lives in frontmatter and git, not an event log.**
The daemon detects clean worker exits via the `shuttle.runtime.handed_off_at`
frontmatter field. The editorial chain lives in the constitution body's
`## Status` block plus the git log of the fiber.

## Pages

Beside the board, the UI bundle holds **pages**: small views, each at an
address of its own, meant to stand in a Rex pane beside a worker's chat or in
a browser tab. They are a second Vite build, `ui/pages.html` →
`ui/src/pages/main.ts` (`vite.pages.config.ts`), which the daemon serves at
each page's one-segment path, so the bundle's relative asset base holds.
Built apart from the board, the pages share no chunks with it. Each page's code is a
chunk of its own (`src/pages/<Name>Page.ts`), and `pages.html` asks for it,
and for the composite's live read, as the document arrives, before the
entry has run: a cold open over a slow link pays one round trip for code and
data together rather than three in a row (`pagePreloads` in `vite.config.ts`;
`PageFeed` takes the early read). The Desk reads the thread page's code once
its board has landed. The pages:

- **`/thread?f=<uid>@<host>`** shows one constitution as the board's view of
  it (`FamilyPage`): its head, its last post, its live sub-threads and its
  tapestry or sent files, unfolding in place. Its feed polls the composite's
  live read, `/api/v1/fibers/composite?archived=false`, with `If-None-Match`
  only while the page is visible, and lists no tempered or discarded fiber but
  its own, which it reads from the archive (`?archived=only`) when the live
  read leaves it out. Its
  top bar holds the thread's lifecycle acts beside the Console, whether or not
  a worker is live: the verb that fits its state, and a `⋯` menu of every act
  it offers, Clear question and New session among them. Each act has one key
  on the page: the Desk's bare `t`, `s`, `a` and `x` anywhere outside the
  message box and the tapestry's frame, whose report never passes a verdict
  up, and `⌥⌘N` for New session wherever the caret is
  (`pages/pageActions.ts`). In Rex, its app-wide `⌥⌘T`, `⌥⌘S`, `⌥⌘A`, `⌥⌘X`
  and `⌥⌘N` (`daemon/share/rex/shuttle.lua`) act on the focused thread from
  its terminal or tapestry too; the page neither draws nor answers them. A
  chord with no thread to act on, or one the thread does not offer, says so in
  Rex's palette. The
  acts write at once, with no undo window. One that would stop a live worker asks first, in a dialog of
  the page's own (`board/ConfirmDialog.ts`): a Rex pane's web view answers
  `window.confirm` false unasked. Tempering, discarding, resting or closing a thread for
  review closes its Rex window, its page included
  (`RexLayout.close_place/2`), from whichever surface it was given.
- **`/desk`** shows the host's Desk page in Rex when `pages.desk` is enabled.
  In Rex, a click on a card whose live worker Rex holds (`terminal: rex`) shows
  that worker's window through `POST /api/v1/go`, which creates nothing for a
  live worker. Any other card or member's line, an ⌥-click, Enter, or any click
  outside Rex opens that thread's page beside the Desk, at
  `/desk?f=<uid>@<host>`, with the Desk narrowed to the column the card stands
  in; the Desk takes a third of the width until its divider is dragged, a share
  each browser keeps, and below 900px the thread stands alone with `← Desk`.
  Another card, `j`/`k` or the arrows open theirs in the same place, never Rex
  (`h`/`l` and the side arrows turn the Desk to the neighbouring column);
  Escape, `← Desk` and the browser's back return to the whole Desk where it
  was, the card last read selected. Nothing on the Desk starts a session or
  opens a Rex window that was not open: a conversation opens from a Console
  only, the thread's, a row's, or `c`.
  The same bare `t`, `s`, `a` and `x` act on its selected row (beside
  a thread, the thread's page answers them for the same card), a right-click on
  a row opens the same menu, and under the pointer or a key a row's acts, every
  one that menu offers and its Console, stand in for its age (`pages/rowActs.ts`).
  The thread beside the Desk reads the Desk's own feed (`PageFeed.follow`), so
  it paints from the board already read, and the two threads read before it
  stay asleep in the pane (`ThreadPage.sleep`: hidden, drawing nothing, its
  files paused as a hidden reader tab's are, its keys acting on nothing), so a
  return to one shows it as it was, tapestry and leads held, with no frame
  reloaded; an older one is disposed. Every thread beside the Desk follows one
  voice (`PageVoice`).
- **`/map`** shows the Fleet Map terrain view over `GET /api/v1/map/terrain`
  and opens threads through `POST /api/v1/go`. Its world (layout, the terrain
  solve, the land's meshes as arrays, countryside and roads) is computed in a
  Web Worker (`ui/src/map/world.ts`) and cached in the browser's IndexedDB per
  continent and per welded landmass (`worldCache.ts`); the page wraps the
  arrays in meshes and dresses the world with buildings.
- **`/channels`** hosts the board's own Channels view (`ChannelsView`): the
  rail of channels and each channel's stream of what its workers addressed to
  the human, with no workspace and no console. An item, a line or a chair's
  name opens that fiber as the other pages do; a file opens in a window of its
  own. Its `⌥⌘` chords act on the line in focus, else the line last pressed
  while it is still drawn.

In a Rex tab, the Desk and Channels tell the daemon the thread their keys act
on (`POST /api/v1/palette/focus`, `pages/pageFocus.ts`): beside the Desk the
thread open there, else its selected row; in Channels the line in focus or last
pressed. RexWeb hands the `⌥⌘` chords to Rex before the page hears them, and
Rex's palette (`GET /api/v1/palette` with the tab's window or block) acts on
that thread, on whichever host owns it (`Shuttle.PageFocus`).

The Desk, the Fleet Map and Channels are the global pages
(`RexPages.surfaces/0`). In Rex with `pages.desk` enabled, `RexLayout` holds
them as the windows of one Desk session, the Desk first and the others as tabs
after it, opened on first creation and after a Rex restart. A tab the human
closes stays closed in that session until `POST /api/v1/go {"target": "map"}`
(or `"channels"`, or the Rex palette's item and `⌥⌘2`/`⌥⌘3`) reopens and selects
it.

A page never touches voice, Rex focus or swipe handling, and touches the
history API only for the thread page's one entry, a file shown full screen on a
phone, and the Desk's, a thread opened beside it ([Where back goes](navigation.md)).
The thread page and Channels move Rex with one verb,
[`POST /api/v1/go`](../reference/api.md#board), and only when their address
carries `in=rex`; without it, going to another fiber
opens that fiber's page in place. The Desk moves Rex only for a click on a
card whose worker Rex holds; going to a fiber from the thread beside it opens
that thread beside it. `ui/test/pagesImports.test.ts` fails if the
pages entry ever loads the workspace, the board shell, its history or voice.

## Thread results

A child constitution publishes lifecycle results to its nearest ancestor constitution that is not archived (tempered or discarded).
Only the child's owning daemon publishes them.
Results reach only that nearest orchestrator; each orchestrator decides what to pass on, with no automatic upward propagation.
Every result is context in the orchestrator's inbox.
A close or ask wakes only the session that asked for the thread, recorded by `shuttle thread` in `shuttle.thread_parent.asked_by` as the asking session and the constitution it worked: when that constitution is the orchestrator, its worker is woken; otherwise the asking session gets a waking notice of its own, sent once through its session transport and retried only while the daemon cannot learn what that transport answered.
A thread with no recorded asker wakes no one, and `shuttle close --quiet` publishes context whoever asked.
A wake is weighed against its cost (`Shuttle.WakeCost`: a Claude conversation with a cold prompt cache and at least 250k tokens of context is costly). An ordinary `shuttle message` to a costly idle conversation is held as context (a session address's receipt says what a wake would cost); a waking thread result for a costly idle worker launches a fresh session, which takes the result from the inbox. `shuttle message --wake` and `--fresh` are the explicit choices.
A thread resting until a fiber (`shuttle.blocked_on`, set by `shuttle rest --until`) publishes `unblocked` as context when that fiber closes with any verdict; it never wakes and arms nothing.
The quiet marker names its exact close timestamp and an ordinary close clears it, so it cannot affect a later publication.
The first capture freezes the wake choice with the publication through retries and restarts.
Before the first poll, the daemon establishes a durable first-deployment timestamp, the capture baseline, in `mailboxes/threads.json`.
Signals stamped at or before that baseline stay in fiber history and are never backfilled.
The baseline survives restarts; a corrupt one holds boot rather than replaying historical results.

The sender captures each publication, with its intended parent's UID (felt's intrinsic frontmatter identity), text and message ID, into its host's routing inbox before attempting delivery.
That one inbox holds every publication the host has not yet placed; a placed result is an ordinary entry in its recipient's inbox, and no routed entry sits in a worker's inbox.
Each poll resolves the UID from fresh authoritative documents, past an archived parent and never by slug, and uses the recipient's current host.
The first resolution is frozen in the entry: moving the child does not change a pending publication's recipient, and a missing parent leaves it pending.
A result for a fiber this host owns is placed in that fiber's inbox; one for another host's fiber is forwarded to its owner's `/api/v1/deliver` by UID, and settles only when the owner confirms a durable enqueue.
A lost confirmation repeats the same enqueue, which stores nothing new.
On the owner, the result stays pending until a worker takes it or currency checking drops it as superseded.
Settled routing entries keep their ids for 14 days, so a re-capture stores nothing; they settle after their signal is stamped, and the inbox refuses a stamp older than 14 days, so a signal cannot publish again after they expire.
Boot establishes the capture baseline once; a corrupt capture state holds boot without discarding anything.
See [The inbox](inbox.md#thread-results-and-routing) for routing and the baseline, and [its rollback notes](inbox.md#rollback).

The parent Poller publishes one durable receiver identity and epoch synchronously with worker registration, recovery, removal and conversation rotation.
A CLI claim binds its supplied conversation UUID in worker metadata before registration publishes authority, never borrowing the predecessor's runtime UUID.
Recovery restores the durable receiver for the same live execution before consulting frontmatter: a known conversation and an explicitly unknown identity both survive failed runtime-mirror writes.
The execution retains its committed receiver harness in worker metadata and restores it from that record on adoption, independently of the current agent registry.
A missing registry entry remains visibly unresolved in the fiber and live-worker view; it neither blocks startup nor changes the receiver identity, address, or epoch.
A claim whose frontmatter write fails retains its committed receiver, exposes the mirror error, and retries the identity mirror during polling.
Mirror repair does not rotate the receiver epoch or append a duplicate session-resume event.
Boot recovery completes only after both the session scan and document listings are healthy; an uncertain boot defers authority reconciliation to a healthy poll.
Recovery adopts live workers before revoking untracked receivers.
An unchanged worker keeps its epoch across flushes and daemon restarts.
Publishing a worker transition revokes the predecessor before the Poller reports completion, even before a successor's delivery task runs.
Hooks check the current receiver under the mailbox emission lock; asynchronous delivery carries its epoch and cannot change authority.
A failed authority write aborts the transition instead of reporting success.

## Stores and views

Fiber documents synchronize through ordinary Git. Workers use `felt sync`
before substantive work and publish committed changes with
`felt sync --push`. The syncing agent first commits the store's dirty fiber
changes, whoever wrote them, including daemon lifecycle writes. Mixed commits
are fine. A worker resolves relevant conflicts with the work's
context. Role charters at `roles/<role>`, in this store, a repository
linked in at its top level or another named store ([the rule](../concepts/roles.md#where-a-charter-lives)),
have intrinsic IDs and no host owner. A task's top-level `role` names its office (the first segment, whose charter it is) and the person responsible; `shuttle.seat`
marks whether the constitution is a seat of that office.
Synchronizing a constitution does not change its `shuttle.host` dispatch gate.
Armed cross-host creation writes through the owner daemon; dispatch never depends on archive synchronization.
A remote `shuttle arm` or `shuttle dispatch` carries the caller's copy of the fiber, and the owner runs `shuttle adopt` on it before the verb.
The owner holds a constitution when its copy has a `shuttle:` block naming the owner; a held copy stands, because the caller's mirror may lag the owner's worker-written state, unless the caller passes `--carry`, which replaces what the constitution says and keeps where it stands on the owner: status, verdict, outcome and runtime. `shuttle arm` reads the owner's copy to choose between resume and reopen, so a hub whose mirror predates a close there still reopens it.
A copy with no block, or a block for another host, takes the caller's document, and an owner without the fiber has it created from the caller's copy.
The command output says so whenever the two copies differ.
The daemon never runs Git or `felt sync`, and a missing document returns not-found naming its host and identifier.
Remote-owned live state comes from the owner daemon. An unreachable-owner
fallback to an archive copy is explicitly marked stale.
Host-addressed board requests use the daemon's routing for that host's
current content, artifacts, and execution controls.

A **store** is a `.felt/` directory and everything under it — one namespace,
one git repo. A **view** (or substore) is a project whose `.felt` is a *symlink*
into a subdirectory of a larger store: this repo's `.felt` points into
`~/loom/.felt/pando/felt`, where `pando` is itself a link to a shared
repository mounted in the loom. The loom is the store; the project is a lens on
it. A lens narrows what is *listed*, never what can be *found* or *reached*.

An **id** is resolved against the local store first, then — on a miss — against
the enclosing store, which resolves it by its own scope and suffix rules from
this view's position out there. A hit is reported as external and the command
runs where the fiber lives, appending `(in <root>)` so a cross-store write is
never silent. The one thing that never crosses is the **basename rescue** (the
"your path went stale but the slug is unique" guess): the external probe sits
above it, so felt never guesses at a fiber and then deletes or moves it.

**Named stores** are siblings: separate repositories, each with its own ids, named
by `git config felt.store.<name> <dir>` and reached as `name:path`
(`internal/felt/stores.go`). A fiber belongs to the named store whose real
directory holds its file, whichever mount or view reached it, so a move can
respell every link to it (`store_moves.go`). The registry is felt's and only
spells links. What the daemon polls and dispatches from is `stores.json`, keyed
by path: `felt_stores` may start work, `notes_only` and unlisted mounts may not
(`Shuttle.FeltStores.check_starts_work/1`, [dispatch.md](dispatch.md#how-dispatch-works)); `Shuttle.FeltStores.named_stores/1` asks `felt stores` for the names to
label the board's link index and the map.

The verb contract, in one line each:

- **`felt ls` lists the view.** Every flag filters this store's own listing.
  Fast, local, always — in a substore a filtered ls closes with a line naming
  `felt find` and the store it would search.
- **`felt find` searches every store.** Local hits first, then the rest of the
  enclosing store and each other named store under a separator naming it, each by
  its full id or `store:path`, capped with an exact remainder count (`--limit`).
  `-j` merges them into one array, each entry naming its `store`.
- **An id reaches anywhere.** `show`, `edit`, `rm`, `nest`, `tree`, and every
  `shuttle` verb acts on the fiber the id names, in the store that holds it.

## The `shuttle:` block

**The `shuttle:` block is opaque frontmatter to felt.** felt preserves it like
any other unknown field and does not validate or resolve it. The shuttle CLI
owns its typed facet and lifecycle writes; the Elixir daemon reads fiber content
with `felt`, then uses `shuttle ls`/`shuttle show` when it needs resolved
Shuttle data and `shuttle` for Shuttle-owned operations. `shuttle contract`
checks the CLI/daemon contract at boot, and a test keeps felt's import graph
free of shuttle and messaging packages.

## Execution backends

The agent registry selects a harness, model and reasoning effort. Every worker
runs through the host's selected terminal backend. Shuttle assigns fibers,
observes worker lifecycle and records native conversation identity so an
existing session can be recovered after a daemon restart. Closing a terminal
viewer does not end its worker. `shuttle attach <fiber>` opens the existing
session when the terminal backend supports attachment.

Codex conversations run through the Codex CLI in the terminal, like Claude
Code and Pi. Dispatch, capture, messaging and resume use the terminal worker's
native identity. A `shuttle.surface` value is opaque data that does not
affect execution; config writes preserve it.

## Trust boundaries

The daemon's control plane has no authentication: anything that reaches its
listener can read and write every registered fiber, read transcripts, and
launch or kill workers as the user running it. The stance this follows from is
that the *listener* is the boundary, so the listener has to match the trust
of the host it runs on rather than the daemon carrying its own authentication
layer.

A host declares its trust class — `single-user`, `shared-multi-user`, or
`exposed` — in `~/.config/shuttle/host.json`, set with `shuttle host class`
and read with `shuttle host --json`, which also reports the host id. The
daemon reads `host.json` with the same rules, but takes its host id from
`shuttle` at boot. The class is a declared fact the operator asserts, not
something the daemon infers from the host; `shuttle doctor` checks that the
assertion still holds against reality (logged-in users, the socket directory's
mode, every fleet-owned listening socket).

The class determines where the daemon binds. `single-user` listens on
`tcp://127.0.0.1:4000` (`SHUTTLE_PORT`). `shared-multi-user` and `exposed`
listen on the Unix socket `$SHUTTLE_DATA_DIR/sock/daemon.sock` (default
`~/.shuttle/sock/daemon.sock`), inside a `0700`
directory the daemon creates and verifies before binding — a directory found
with looser permissions is a refusal to bind, not a downgrade. `host.json`'s
`listen` key or `SHUTTLE_LISTEN` overrides either default, and the CLI
resolves the same address to reach the daemon it is driving. A Unix socket
changes who can even open a connection: a caller has to traverse the
filesystem to the socket path, so only `sshd` running as the host's owner (an
SSH tunnel's far end) or the local CLI can reach it, which is a permission
check the kernel enforces rather than one the daemon has to implement. A host
whose only inbound is SSH tunnels can run entirely off the socket.
An unprivileged userspace `tailscaled` cannot target a Unix socket with
`tailscale serve`, and the macOS system `tailscaled` cannot reach a filesystem
socket at all. A shared host using either arrangement needs a loopback TCP
listener. An exposed host instead places a front proxy before the daemon; that
proxy dials the daemon's Unix socket.

On shared TCP listeners, `PeerGatePlug` runs before static assets or
request-body parsing and admits only a peer whose uid from `/proc/net/tcp` or
`/proc/net/tcp6` matches the daemon's effective uid or is named in the people
file. An unresolved or other uid receives a 403 response. The plug also refuses exposed TCP requests that
reach it, while daemon boot refuses to create an exposed TCP listener.

The gate identifies the last local process, not the original client. A relay
running as the daemon's owner can pass co-tenant traffic with that owner's uid;
examples include userspace Tailscale SOCKS/HTTP proxies, `ssh -D`/`-L`, socat,
and code-server or Jupyter `/proxy/` routes. Operators must not run relays as
themselves. Root has no separate admission exception; it can already inspect
or control the daemon process.

### Caller identity

The peer gate answers "may this local process connect"; `CallerPlug` and
`TrustPlug`, next in the endpoint and still ahead of static assets and the
router, answer "who is calling, and is this route theirs to use". A caller is
the owner, a trusted person, or nobody.
`Shuttle.People` reads the host-local people file
([Who may call the daemon](../shuttle/configuration.md#who-may-call-the-daemon)); with no
file every admitted caller is the owner. `TrustPlug` holds the only list of
routes open to trusted people, so a route added to the router is owner-only
until it is listed there.

A co-tenant needs none of the Tailscale reasoning below. On a shared TCP
listener `PeerPlug` already knows which Unix account opened the connection;
the gate admits a uid the people file names, and `CallerPlug` takes such a
connection to be that person and ignores its headers. The daemon's own uid is
excluded, because `tailscaled` and every other local relay run under it.

For everyone else, the rules rest on what `tailscale serve` and a userspace
`tailscaled` were observed to do (Tailscale 1.106.5, unprivileged `tailscaled` with
`--tun=userspace-networking`, a loopback server echoing its request headers,
called from a second node of the same tailnet):

- Through serve a request carries `Tailscale-User-Login`,
  `Tailscale-User-Name`, `Tailscale-User-Profile-Pic`,
  `Tailscale-Headers-Info`, `X-Forwarded-For` (the caller's tailnet address),
  `X-Forwarded-Host` and `X-Forwarded-Proto`. A node owned by a user arrives
  with that user's login, including the serving node calling its own address.
- Serve replaces or removes a client's own `Tailscale-User-Login`,
  `Tailscale-User-Name`, `Tailscale-App-Capabilities`, `X-Forwarded-For` and
  `Forwarded`. A `Tailscale-*` header it does not know passes through.
- Serve reuses one backend connection for different callers, so identity is a
  fact about a request, never about a connection.
- Without serve on port N, plain TCP to the node's tailnet address on port N
  is relayed to `127.0.0.1:N` under `tailscaled`'s uid with the bytes
  untouched: forged headers arrive as written, and the uid gate admits the
  connection because `tailscaled` runs as the daemon's owner.
- With `tailscale serve --http=N` holding the port, the same connection is
  answered by `tailscaled`'s own HTTP server: real identity headers, or 404
  for a Host it does not serve.
- The LocalAPI `whois` names the peer of a relayed loopback connection in
  under a millisecond, but a miss (any local caller) takes 180 to 365 ms and
  holds `tailscaled`'s main lock. Asking per connection was rejected for that;
  `Shuttle.TailnetBypass` reads the serve configuration instead, cached for
  a second.

Read from Tailscale's source at that version and its documentation, not
observed: a tagged node gets no identity headers; Funnel traffic gets
`Tailscale-Funnel-Request: ?1` and no identity; identity headers are set for
a user from another tailnet who accepted a share; the app-capabilities header
is added for tagged nodes too and never for Funnel.

So a request with no proxy headers on a listener peers cannot reach around
serve was written by a local process, and one with proxy headers is believed
only as far as its `Tailscale-User-Login`. A tagged machine is nobody: fleet
hosts are nodes of the owner's own account and arrive with the owner's login.

"A local process" is as far as the daemon can see. Any relay the owner runs
on loopback is one, `tailscaled`'s own outbound proxy included, and the
userspace relay makes each of them reachable from the tailnet. The daemon
refuses TCP callers while it knows of one (`defaults.https_proxy`); the rest
is the tailnet policy's to close, as
[Who may call the daemon](../shuttle/configuration.md#serve-must-hold-the-daemons-own-port)
says. This part is reasoned from Tailscale's source (the proxy dials
non-tailnet addresses with the system dialer), not observed.

Checking is off without a people file and never turns off again in a running
daemon: `Shuttle.People` treats a file that disappears as invalid, so the
moment an editor renames the old file away does not make every caller the
owner.

The daemon refuses `defaults.https_proxy` on shared and exposed hosts because
the local Tailscale HTTP proxy is an unauthenticated loopback gateway to the
whole tailnet.

For `https://` remotes, `defaults.tailscale_socket` asks the daemon to open a
private, owner-only Unix socket per remote and dial the remote through
tailscaled's LocalAPI. On shared/exposed hosts using the default Unix listener,
bridge sockets sit beside `daemon.sock` under the same `0700` directory guard.
The bridge verifies the remote TLS certificate and hostname before it relays
traffic; it never exposes a loopback proxy to co-tenants.
When the private socket is configured, HTTPS requests fail closed if their
bridge is missing or unavailable; they never fall back to direct or proxy
routing. The two transport defaults are mutually exclusive. Tailnet discovery
uses the same socket: it reads the status from the LocalAPI and dials each probe
through it with the same certificate and hostname checks.

Every connection gets peer facts in `conn.assigns.peer`: transport (`unix` or
`tcp`), TCP uid when `/proc` resolves it, whether forwarding headers are
present, and a `tailscale_login` header. The uid gate consumes those facts on
shared and exposed TCP listeners; single-user TCP and Unix connections bypass
that gate. Unix reachability is bounded by the socket directory's filesystem
permissions. The `tailscale_login` value is retained on TCP only after the uid
gate admits the peer, but the header remains an assertion rather than an
independent credential. A shared TCP listener refuses to boot when
`/proc/net/tcp` is unreadable; an exposed TCP listener is refused regardless
of `/proc`. Use the class's Unix socket or declare the host `single-user` when
loopback is private to its operator.

Four host-boundary traps hold across implementations and tests:

- **Shared-hub umask `002`:** `mkdir` and temporary directories inherit `0775`, which fails the ancestor-permission guard unless explicit `0700` modes are applied.
- **Linux `/proc/net/tcp` uid `0` before `accept()` and on unowned rows:** `SYN_RECV`, `TIME_WAIT`, and orphaned closing rows carry `uid 0` (and `inode 0` on orphans) rather than a live peer's uid; `Shuttle.ProcNetTcp` admits only uid-bearing states with a nonzero inode.
- **Literal-path `lstat` ancestry checks:** `Shuttle.Host.private_socket_problem/3` walks every component below the trusted root literally with `lstat` and refuses symlinks, rather than resolving symlinks first and validating the target path instead of the traversed ancestors.
- **macOS ACL `delete_child`:** POSIX mode bits can read `0700` while an extended ACL grants `delete_child` to another principal; inspect ACLs (`ls -le`) when auditing macOS directory boundaries.

## The fleet

Every daemon finds the others itself. `Shuttle.TailnetPeers` reads the tailnet
status, keeps the peers owned by this node's own Tailscale user, probes each
online one at `https://<magicdns-name>/api/v1/version`, and names every
Shuttle daemon that answers by the `host` id it reports there. Fibers route by
`shuttle.host`, so a peer is named by its host id, never by its MagicDNS label.
A node shared in from another tailnet is never probed or trusted; a peer that
reports this daemon's own id, reports no id, or shares an id with another peer
is dropped. Phones and other nodes without a daemon drop out because they do
not answer. The round runs shortly after boot, off the boot path, and every
minute after that. A peer that answered once survives ten minutes of failed
probes, so a daemon restarting for a deploy goes stale on the board instead of
vanishing from it.

`~/.config/shuttle/remotes.json` holds the exceptions: hosts outside the
tailnet (reached through an ssh tunnel port), non-default URLs, ssh names for
the recovery cascade, and deploy metadata. `Shuttle.Remotes.resolve/2` merges
the two sources. A configured entry wins over a discovered peer with the same
name or `https` authority, `"enabled": false` suppresses a discovered host, and
`defaults.discover: false` turns discovery off. The resolved fleet feeds the
registries, `Shuttle.OriginRouter`, messaging, and the dial bridges. A newly
discovered peer reaches them without a restart, because the discovery
generation is part of `Shuttle.Remotes.config_token/0`.

The Go CLI does not probe the tailnet. `shuttle remotes ls` and every verb
that routes by host name read the local daemon's discovered peers from
`/api/v1/version` and merge them with the file through `resolveRemotes`, the Go
mirror of the Elixir resolver; `daemon/test/fixtures/remotes/` and
`daemon/test/fixtures/tailnet_peers/` hold the shared parity cases. `shuttle
remotes ls|add|rm|path` manages the file, and `ls` doubles as the validator
behind the board's settings sheet. Nothing about hosts is baked into a build.
When Tailscale is absent, stopped, or failing, the daemon retains verified peers for up to ten minutes after their last successful probe, then uses the file alone.
It records the reason, and `shuttle doctor` reports it.

The daemon shares one-second snapshots of small local documents: fleet config,
Rex bindings, worker migration aliases, and store/project path lists.
`Shuttle.RuntimeDocuments` serializes cache fills and writes per path;
daemon writers invalidate the snapshot before returning. External edits enter
within one second. Binding mutations read the current file under their write
lock. Kernel process evidence and socket authorization bypass these snapshots.
Expired runtime cache entries are reclaimed every minute.

## Listen and recorder routing

`Shuttle.Voice` owns one Listen switch, its follow/pin target, and the spoken-time route journal.
`Shuttle.Recorder` controls one retained `hark --voice` launch, named `hark-voice`; desktop and phone are sources of that same recorder.
Follow, system transcription and relay thresholds live in `voice.json`.
Following targets the latest board or Rex view, while pinning keeps a target until follow is enabled again.
A pin selects its target and disables follow in one `/voice` request.
The recorder runs independently of the target worker's owner; delivery routes to that owner through `/deliver`.
There is no separate recording lifecycle attached to Capture or a scribe claim.

`Shuttle.Voice.TranscriptRelay` ingests Hark JSONL, assigns routes by spoken start, and appends every utterance to recorder-local day files under `<Shuttle.data_dir()>/transcripts/`.
Cold-dropped, unrouted, discarded, and recovered muted words remain readable through `/api/v1/voice/transcript?date&fiber&since`.
A delivered batch is the speaker-labelled text alone; `shuttle listen --since HH:MM:SS` reads around it.
Following drops cold batches unless they close with `send`; pinned batches start cold workers without a trigger.
Both use at-most-once automatic delivery attempts, with durable offsets, buffers, outboxes and per-destination FIFO ordering under `voice-transcript-relays/`.
No transcript mirror or worker claim is needed to route speech.
`Shuttle.ServedFibers` supplies the fiber documents that voice name resolution and spoken output share.

`Shuttle.RecorderRouter` selects a recorder independently of the worker origin.
Desktop requests default to the receiving daemon; `source: "phone"` prefers a reachable desktop-capable remote before starting, and an explicit recorder always wins.
Capability probes are bounded addressed `/voice` reads, so they cannot recurse into another selection round.
Every response names its recorder; later polling, control, transcript reads and phone audio carry that address.
Controls forward once without automatic retries or fallback after an uncertain response.

Phone audio stays phone audio even when a remote Mac records it.
The browser connects only to the hub's `/voice/audio?recorder&launch` WebSocket, relayed one hop to the recorder's endpoint.
`Shuttle.PhoneAudioRelay` and the phone socket modules retain the launch-bound transport; `Shuttle.Recorder.phone_socket/1` resolves the local Hark socket.
The recorder runs `hark --voice --phone` and validates the launch before accepting audio.
Connections have bounded connection and send deadlines, propagate status and closure, and never replay audio after a disconnect.
Desktop voice starts with `--system-audio` when enabled and toggles live through Hark's system gate, independently of the system reference used for mic echo cancellation.

## Platform story

### Support tiers

| Layer | Option | Tier | Role |
|---|---|---|---|
| **Fleet transport** | Tailscale (`tailscale serve` + peer discovery) | Primary | Automatic same-user discovery, HTTPS API routing, private LocalAPI dial bridges on shared hosts, and daemon-routed deploys. |
| **Fleet transport** | Manual `ssh -L` port forwarding | Fallback | Multi-host connectivity for networks or clusters where Tailscale cannot be installed or institutional policy forbids it (`shuttle remotes add <host> --url http://127.0.0.1:<port>`). |
| **Host access** | Plain SSH | Baseline | First-time bootstrap, daemon-down recovery (`shuttle-deploy --ssh`), and attaching to remote tmux workers. |
| **Terminal backend** | Rex | Primary | Rich workspace backend with constitution-family sessions, tree-ordered tabs, inline pages (`/thread`, `/desk`, `/map`, `/channels`), and focus tracking. |
| **Terminal backend** | tmux | Portable baseline | Zero-dependency terminal backend for onboarding, headless or container environments, CI smoke tests, and cluster daemon respawn loops. |
| **Conversation opener** | Rex app | Primary | Click-to-open for local and remote Rex workers, plus viewer tabs for local or remote tmux workers. |
| **Conversation opener** | `shuttle attach` | Portable baseline | Attaches to tmux workers from any terminal emulator with no opener configuration. |

**Linux and macOS are both supported for single-host and hub use.** One host
runs the shuttle CLI, daemon, board, and workers on either OS. The keep-alive
differs — a launchd LaunchAgent on macOS, a systemd user unit on Linux
(`shuttle daemon install` picks the branch from `uname -s`) — and so does the
log path, but the CLI, daemon, and bundle are built from this repo.

**Terminal backends and opening.** `Shuttle.Terminal` launches through the host's configured backend (`tmux` by default, `rex` when selected) and retains tmux as an observation and stop backend on Rex hosts when available.
The worker name is Shuttle's identity; Rex's daemon-written session/window/block binding is authoritative.
A Rex session holds a constitution family, resolved from the topmost constitution ancestor at launch, and each worker or viewer has its own window.
Session labels name the family; tab labels and order present its fiber tree; block labels retain worker names for recovery.
Shuttle closes worker windows independently and destroys only empty daemon-created sessions.
`Shuttle.Opener` drives Rex for the local display: Rex reveals local workers, asks remote Rex owners to select their worker in an attached Rex app client, and opens viewer windows for local or remote tmux sessions; tmux-only hosts attach from any terminal with `shuttle attach`.
Remote Control and Hark use the selected terminal. On Rex, `Shuttle.RetainedTerminal` records immutable launch addresses, configuration metadata, exit receipts and output under the Shuttle data directory. A changed Rex server instance makes an old launch dead, even if Rex restored its block. Remote Control retries through its reconciler; an interrupted Hark capture remains failed with its transcript intact. Cluster daemon supervision loops retain tmux.

Windows is unsupported.

### Codex terminal workers

Codex workers launch through the selected terminal backend. The daemon does
not manage a separate Codex App Server dependency. Codex CLI authentication,
configuration and model selection remain in the worker's normal environment.
Existing terminal conversations retain their session identity and resume
through their harness. App Server APIs used by `felt setup codex` are transient
hook-trust operations; they do not run Shuttle workers.
