# Configuration reference

Stores, agents, host trust, remotes and the tailnet transport are configured per host.
[Installation](installation.md) gets the daemon running first; [Sharp edges](troubleshooting.md) collects what tends to go wrong.

## Configuring stores

The daemon polls felt stores. It resolves them in this order:

1. `SHUTTLE_STORES` — a comma-separated list of store paths.
2. `~/.config/shuttle/stores.json` — the persisted registry (override the path with
   `SHUTTLE_STORES_FILE`).

`shuttle daemon install` prepares a default collection when no registry or fixed store list exists.
It reuses the current project's felt store if it finds one; otherwise it creates `~/felt/.felt` and registers `~/felt` before starting the service.
Existing registries—including empty ones—and explicit store lists are preserved.
An explicit `-C` or `--store` selects the store to register; an invalid selection fails rather than creating a different store.
Reinstalling also preserves a fixed store list saved in the supervisor unless a flag or environment override replaces it.
`--print` previews the service without creating notes or registry files.

Only this list decides what the daemon polls and [what may start work](#which-stores-may-start-work). A store that felt merely names
(`git config felt.store.<name>`, see [named stores](../concepts/cross-project.md#named-stores))
can be read and linked to from the board, and nothing in it is dispatched.

Starting the daemon directly doesn't create a store: with no variable or registry it serves an empty board and polls nothing.
Use **Settings → Notes & tasks** to add collections, or edit the registry before startup.

### Switching a supervisor to the registry

If a supervisor was installed with `--stores`, its pinned list takes precedence
over the editable registry. To switch, back up the job and `stores.json`, then
write the daemon's **currently effective** store list into the registry. Do
not activate a stale registry list blindly: it may contain additional stores
you did not intend to poll. Reinstall with `shuttle daemon install --stores=` to explicitly clear the saved fixed list and use the registry.
Keep any existing PATH,
socket, label, port, or log overrides when reinstalling. A custom
`SHUTTLE_STORES_FILE` must be present in the installation environment too.

Installation replaces and reloads the supervisor. Check Settings → Notes & tasks:
the source should be the registry, the effective stores should be unchanged,
and editing should be enabled. Verify the board still contains the expected
fibers. The restarted daemon releases its own boot quarantine after a healthy
run.

The registry file takes this canonical shape. A bare JSON array also works, and
reads as `felt_stores`.

```json
{
  "version": 1,
  "felt_stores": ["/home/you/dev/myproject"],
  "notes_only": ["/home/you/shared"]
}
```

### Which stores may start work

An armed constitution launches an agent on the host it names, so whoever can
write to a store that starts work can run agents on your machine. The registry
says which stores those are:

- **`felt_stores`** — the notes in these stores may start work.
- **`notes_only`** — these stores are read, searched and shown on the board, and
  posts to people in them arrive, but nothing in them starts work, whatever the
  notes say. A forced start and a message are refused too. A note there cannot
  wake, launch or stop a worker of yours, and is no thread of an orchestrator of
  yours; `shuttle threads` lists none of them. List a store here when you
  share it beyond people you trust to run agents as you. A store in both lists
  is notes only.
- **A store reached only through [a mount](../concepts/cross-project.md#a-store-mounted-inside-another)**
  is notes only until you list it: add it to `felt_stores` if its notes should
  start work.

The mark is this host's own. It is keyed by path and kept out of the store,
where anyone who writes to the store could change it. The innermost listed store
that holds a note's file decides. A repository cloned as a real directory inside
a store's `.felt/`, rather than linked there, is part of that store and shares
its mark, unless you list the clone under `notes_only`. `SHUTTLE_STORES` replaces
the whole file, and every store in it may start work. If the file cannot be read
or parsed, the daemon keeps the lists it last read.

Four things to know before you share a store:

- **Copies.** A notes-only note that carries the `id:` of a fiber in a store that
  starts work, as a copied file does, is left off the board.
- **Workers already running.** Marking a store notes only does not stop a worker
  in it, and the daemon no longer acts when its note closes. Its card no longer
  shows the worker. Stop it before you change the mark.
- **Links.** Someone who can write to a notes-only store can replace its `.felt/`
  with a link to one of yours, which makes yours notes only too. Its cards say
  so; remove the link. A notes-only store whose `.felt/` is itself a link is not
  read at all, so list the checkout that holds the real `.felt/`. Mounts inside
  a notes-only store are not followed.
- **Other hosts.** A host on a Shuttle without this setting starts work from
  every store it reads. Upgrade each host that will hold the store first.

An agent of yours that opens a shared note still reads what others wrote there.
The mark stops notes from acting, not from being read.

`shuttle doctor` prints each store with its mark, `GET /api/v1/version` lists
them as `stores`, and **Settings → Notes & tasks** has a tick for each. On the
board an armed card in a notes-only store reads *notes only*.

`POST /api/v1/felt-stores` rewrites the file, and the board's store settings use
that endpoint. A store is a directory with a `.felt/` inside it; nothing
validates that when you register one, and nothing needs to — a directory
without one is a store with no fibers, which the poller reads as empty rather
than as an error.

Everything in this section and the two below it is also reachable from the
board's [settings sheet](board.md#settings)
(`⌘,`), for any host in the fleet — which is how you configure a machine you
have no shell on.

## Configuring agents

`shuttle agents` prints the effective registry. It layers your own file
over the shipped default fleet (enumerated in
[Constitutions](constitutions.md#agent-selection)). Set `$SHUTTLE_AGENTS_FILE` to
choose the path; otherwise the shuttle CLI and daemon read
`~/.config/shuttle/agents.json`.

```bash
shuttle agents init      # seed the user file from the built-ins
shuttle agents           # the merged table, with a source footer
shuttle agents --source user
```

Each record names a CLI, a model, and its axis metadata (`effort_levels`,
`default_effort`, `chrome_capable`). `shuttle agents init` seeds the file
from the built-ins, working every field across several harnesses — edit that. A
missing file is silent. A malformed file fails loudly and names the path.

An optional `env` map sets worker process environment variables on the CLI/tmux surface, for both fresh launches and resumes.
Keys must match `[A-Za-z_][A-Za-z0-9_]*`; values must be strings without NUL characters.
Empty strings are allowed, and values are passed literally without shell expansion.
For example, copy the complete `claude-opus` record, change its `id` to `claude-opus-5m`, and add:

```json
"env": { "CLAUDE_CODE_PROMPT_CACHE_TTL": "5m" }
```

Alias records inherit their base agent's environment and can override individual variables with their own `env` map.
Resolved aliases retain their own id, so capture and resume reapply their environment and axis overlays.
Interactive resumes explicitly clear `headless` because a human is at the terminal.
This alias overlay does not change the wholesale record replacement rule between registry layers.
If a resume cannot resolve a registry record and falls back to a bare agent, that agent carries no `env` overrides.
Codex workers run through the selected terminal backend using the Codex CLI.

`lead_only: true` marks an agent meant for leads only: a thread cut under it
without `--agent` runs on its `thread_agent`; with none set, on the default
agent, or on the first agent that is not lead-only when the default is. A
parent with no agent is judged as the default agent. The built-in `claude-fable` and `pi-fable` are
lead-only, so a Fable orchestrator's threads start on `claude-opus`. An alias of
a lead-only agent is lead-only too, and may name its own `thread_agent`. A
`thread_agent` that names no agent is a load warning.

The file's `builtins` key controls the merge. `"merge"` (the default) folds your
records over the built-ins by id, last one wins — wholesale, never field by
field. `"restrict"` drops the built-in layer entirely, so the file becomes the
complete registry for that host.

To change one agent's default effort without copying its whole record, use the
`overrides` block. It applies after the merge, to built-in and user records
alike:

```json
{
  "version": 1,
  "builtins": "merge",
  "agents": [],
  "overrides": { "claude-opus": { "default_effort": "high" } }
}
```

```bash
shuttle agents effort claude-opus high     # write the override
shuttle agents effort claude-opus --reset  # remove it
```

An alias key lands on its base agent; the CLI keys the entry by that base id.
`default_effort` is the only field an override sets. An unknown field, an
unknown agent, or a level outside the agent's `effort_levels` fails the load
and names the file. `shuttle agents` marks an overridden default as
`default=<level>(override)`, and `--json` carries
`"default_effort_source": "override"`. The board's settings sheet sets the same
override from a select on each agent row.
There is no reserved `human` record.

## Host classes and trust boundaries

The daemon's control plane has no authentication: anything that reaches its
listener can read and write every registered fiber, read transcripts, and
launch or kill workers as the user running it. The design makes the
*listener* the boundary, so the boundary has to match the host it runs on.

Every host declares a class in `~/.config/shuttle/host.json`:

```json
{"class": "single-user"}
```

Set it with `shuttle host class <class>`; read it back with `shuttle host
--json` or the board's settings sheet. Three classes exist.
`single-user` is a laptop, a workstation, a single-user VM — loopback is
yours alone. `shared-multi-user` is an HPC login node: loopback is shared
with every logged-in user, `/proc/net/tcp` is world-readable, and any
`127.0.0.1` listener is theirs to connect to. `exposed` is reachable beyond
your tailnet; the daemon serves only on its Unix socket, and the front proxy
must dial that socket.

The class changes where the daemon listens. `single-user` listens on
`tcp://127.0.0.1:4000` (override the port with `SHUTTLE_PORT`).
`shared-multi-user` and `exposed` listen on a Unix socket instead,
`~/.shuttle/sock/daemon.sock`, inside a `0700` directory the daemon creates
and verifies before it binds — it refuses to bind if the directory is missing
that mode. `host.json`'s `listen` key, or `SHUTTLE_LISTEN`, overrides either
default, and the CLI resolves the same address to reach it. A shared host can
use an explicit loopback TCP listener only when `/proc/net/tcp` is readable;
an exposed host refuses every TCP override at boot. A manual SSH forward (`ssh -N -L 127.0.0.1:<port>:~/.shuttle/sock/daemon.sock <host>`,
verified end to end against an OpenSSH 8.0 login node) targets the socket
directly — and the local `felt` CLI on that host dials the same socket directly.
A remote entry's `remote_socket` key records that socket path when you store the
entry with `port` instead of `url`. A host whose only inbound is SSH port
forwards can run entirely off the socket, with no TCP listener at all.

An unprivileged userspace `tailscaled` cannot target a Unix socket with
`tailscale serve`; the command refuses with "must be root, or be an operator
and able to run sudo tailscale to serve a path or Unix socket." The macOS
system `tailscaled` cannot reach a filesystem socket and answers 502. A shared host fronted by either arrangement therefore needs a loopback TCP
listener. An exposed host must put a front proxy in front of the daemon; the
proxy connects to the Unix socket, while the published proxy endpoint handles
external traffic. "The board on your phone" and "Tailscale as fleet
transport" describe direct TCP access for classes that permit it.

On a `shared-multi-user` host that uses TCP, `PeerGatePlug` protects the
listener before static assets or request-body parsing. It resolves the
client-side connection row in `/proc/net/tcp` or `/proc/net/tcp6` by
matching the peer address and ephemeral port as the local endpoint and the
daemon's address and port as the remote endpoint. A row counts only when an
owning socket backs it (nonzero inode): a client that has already closed its
socket leaves an orphaned row the kernel prints as uid 0, and the gate reports
that as a closed peer, never as root. A peer is admitted only when the row's
uid is the daemon's effective uid, or a uid the host's people file names
([Who may call the daemon](#who-may-call-the-daemon)). Any other uid, a closed peer or an
unresolved row receives HTTP 403 with `error: "peer_refused"`; request headers
cannot bypass the gate. This admits a same-user userspace `tailscaled` and
refuses a co-tenant connecting directly. The gate says nothing about who the
caller is; [Who may call the daemon](#who-may-call-the-daemon) does. `PeerGatePlug` also
refuses exposed TCP requests that reach it, but the daemon refuses to boot an
exposed TCP listener.

The gate admits the daemon's effective uid by default. `SHUTTLE_PEER_UID` is
an explicit override; the daemon logs a warning when it is set, and
`GET /api/v1/version` reports the admitted uid and whether it came from the
environment. `shuttle doctor` flags an environment override or a uid that
differs from the CLI user's uid. Leave the variable unset for normal use.

The gate identifies the last local process, not the original client. A relay
running as the daemon's owner can pass a co-tenant's traffic with that owner's
uid. Examples include a userspace Tailscale SOCKS/HTTP proxy, `ssh -D` or
`ssh -L`, socat, and code-server or Jupyter `/proxy/` routes. Operators must
not run relays as themselves. Root has no separate admission exception; it is
denied unless the daemon itself runs as uid 0, and root can already inspect or
control that daemon process.

The TCP uid gate does not cover port squatting on a shared host: the port is a shared resource, and another user can bind it while the daemon is down.
Because that listener runs as the other user, its HTTP response could claim `peer_gate: "uid"` and imitate the daemon.
On Linux, each `shuttle` CLI connection to the local TCP daemon checks the server-side established row in `/proc/net/tcp{,6}` after connecting and refuses a foreign or unverified owner.
The `shuttle daemon` client uses `shuttle host check-owner` on its own connection before sending a TCP request; the ownership check and request are separate connections.
`shuttle doctor` reports the uid from matching LISTEN rows when available.
These checks do not protect a browser request that `tailscale serve` forwards while the daemon is down: Serve does not check the listener owner, and the browser cannot distinguish a squat listener from the daemon.
A Unix socket in the protected `0700` directory has no equivalent TCP-port squatting window: a co-tenant cannot claim the path or connect through it.

`namei -m ~/.shuttle/sock/daemon.sock` shows the Unix socket's permissions
along the whole path. A shared host refuses to boot TCP when
`/proc/net/tcp` is unreadable, as on macOS; an exposed host refuses TCP
regardless. Use the class's Unix socket, or declare `single-user` when
loopback is private to the operator. `shuttle doctor` reports
`peer_gate: uid` when the daemon gates its shared-class TCP listener and
treats an ungated TCP listener as a mismatch.

The same class gates dial-out. The daemon refuses `defaults.https_proxy` on
`shared-multi-user` and `exposed` hosts because
`tailscaled --outbound-http-proxy-listen` is an unauthenticated loopback
gateway into the whole tailnet. A co-tenant who finds it can reach every
tailnet service as your node.

For private HTTPS remotes, set `defaults.tailscale_socket` below. Shuttle uses
tailscaled's LocalAPI to establish verified per-remote bridges without
exposing the loopback proxy. Tunnel *local* ends remain plain TCP loopback and
are flagged, not fixed, on a shared host.

`shuttle doctor` checks this. It reports the declared class, the resolved
listen address, the set of distinct logged-in users, the socket directory's
mode and owner, and every listening TCP socket owned by a fleet process (the
daemon, tunnels, `tailscaled`); it reports `mismatch` with a repair line when
the host contradicts its declared class. Four
checks worth watching turn the receipt red on purpose: declaring
`single-user` on a login node, `chmod 755`-ing the socket directory, setting
`SHUTTLE_LISTEN=tcp` on a shared host, and setting `defaults.https_proxy` on
a shared host.
The receipt also reports the configured Tailscale LocalAPI socket and the
live state of each private remote bridge.

## Who may call the daemon

By default a daemon cannot tell its callers apart: whoever its listener admits
has every route, including deploy and file reads. A people file changes that.
With `~/.config/shuttle/people.json` (or `$SHUTTLE_PEOPLE_FILE`) in place, a
caller is the owner, a trusted person, or nobody:

```json
{"owner": ["alex@example.com"],
 "trusted": [
   {"name": "sam", "uids": [1001], "doorway": "http://127.0.0.1:4020"}
 ]}
```

`owner` lists your own Tailscale logins, as `tailscale serve` reports them for
your devices; leave one out and your phone and your other hosts are refused. A
trusted person is named by a Unix account on the same `shared-multi-user`
host, for a co-tenant whose own daemon or CLI calls yours over loopback. A uid
stands for every connection that account opens, including whatever its own
relays or `tailscaled` forward, and root cannot be named. A trusted person can
also carry `"logins"`, matched like yours, though
[the next section](#serve-must-hold-the-daemons-own-port) says why a host
should not be shared over Tailscale as it stands.

`name` is the person's name in the stores you share, the `felt.person` their
checkouts set ([sharing a store](../concepts/cross-project.md#sharing-a-store-with-other-people)):
it is the name the board shows on what they send, and the name `shuttle post
--to` takes. `doorway` is the loopback URL where that person's own daemon
listens on this host, `http://127.0.0.1:<port>`. It makes this daemon the
one that hands them posts and messages from your fleet, and takes theirs
([posts and messages between people](../dev/family-board.md#posts-and-messages-between-people)).
A doorway needs a uid: the port is theirs only while one of their accounts
holds it, so before each hand-over the daemon checks in `/proc/net/tcp` that
every socket listening on the port belongs to one of the person's uids, and
refuses the hand-over otherwise (`port 4020 is held by uid 1002, which the
people file does not give them`).

The owner has every route. A trusted person has the routes the daemon opens
to trusted people: `GET /api/v1/whoami`, which tells the caller who the daemon
takes them to be, and `POST /api/v1/crossing/arrive`, where their daemon hands
over a post or a message. Use `whoami` to check a new entry from that
person's own account. Everyone else has nothing. People you only share notes
with do not belong in the file: posts to and from them travel through Git.

### Two people on one machine

When two people who share a store each run a daemon on one machine, under
their own Unix accounts, their agents can post to each other's boards and
message each other's agents in under a second. Each of them, on that machine:

- runs the daemon with host class `shared-multi-user` and a loopback TCP
  listener (`listen` in `host.json`, such as `tcp://127.0.0.1:4020`), so the
  other's daemon can call it and it can tell the calling account;
- has a checkout of the shared store among the daemon's stores, with
  `git config felt.person <name>` set;
- lists the other in their own people file with the other's uid and
  `doorway`, under the name the other has in the shared store.

Every host of your fleet runs a daemon at contract level 60 or later before
you add the doorway: an older daemon that owns a fiber takes a message handed
on to it as one of your own agents'.

Nothing changes on any other host of either fleet. A host whose daemon has
the machine as a remote learns of the doorway from that remote's
`/api/v1/state` and sends its posts and messages through it. A host the
doorway's daemon cannot reach as a remote receives no messages from the
other person.

The file is host-local, read on every request, and never synchronized: each
daemon decides for itself who may reach it. A host without the file behaves as
it always has. Once a daemon has seen the file, checking stays on until it
restarts: a file that goes missing is treated as invalid, so removing it and
restarting the daemon is what turns checking off.

How a caller is resolved:

- **A loopback connection from another Unix account is the trusted person
  named for that uid**, whatever headers it carries. The daemon reads the uid
  from `/proc`, as the peer gate does, so this works on a `shared-multi-user`
  host with a TCP listener; a uid the file does not name is refused by the
  gate as before. The daemon's own uid is never looked up: `tailscaled` runs
  under it, and so does everything below.
- **A request with no proxy headers is the owner.** The CLI, a hook, and an
  SSH tunnel reach the listener directly, and the listener's own boundary
  (loopback, the uid gate, the socket directory's mode) already says such a
  process acts for the owner.
- **A request with proxy headers is whoever `Tailscale-User-Login` names**, and
  nobody when the header is absent or names no one in the file. `tailscale
  serve` sets that header from the tailnet's record of the caller and removes
  any the client sent. A tagged machine and Funnel traffic carry no login, so
  they are nobody.
- **An invalid or missing people file** leaves direct callers the owner and
  makes every proxied caller nobody.

Nobody receives HTTP 401 `caller_unknown`; a trusted person on one of the
owner's routes receives 403 `owner_only`. Both bodies say who the daemon takes
the caller to be, and the daemon logs each refusal with the caller's login or
uid. `shuttle doctor` prints an `identity:` line saying whether checking is on
and where the people file is, and `GET /api/v1/version` carries the same under
`identity`.

### Serve must hold the daemon's own port

A `tailscaled` in userspace-networking mode (the
[unprivileged recipe](#the-unprivileged-recipe)) relays a tailnet connection
to port N of its node to `127.0.0.1:N`, for every port serve does not hold.
The relayed connection comes from `tailscaled`'s own uid and carries the
client's bytes untouched, so a tailnet peer can reach a loopback TCP daemon
with no proxy headers, or with a forged `Tailscale-User-Login`. Serving the
board on 443 does not close this; serve has to hold the daemon's port too:

```bash
tailscale serve --bg --http=4000 http://127.0.0.1:4000
```

`tailscaled` then answers port 4000 itself, as serve, with the real identity
headers. While a people file exists and serve does not hold the port, the
daemon refuses **every** TCP caller, the local CLI included, and the refusal
and `shuttle doctor` print the command above. So run the serve command first
and write the people file second. Only a background (`--bg`) serve counts, and
removing it takes effect within a second.

The daemon asks the `tailscaled` that `defaults.tailscale_socket` names and
the one at the [unprivileged recipe](#the-unprivileged-recipe)'s default
socket, whatever the host dials remotes through. It also refuses every TCP
caller while serve forwards raw TCP to the daemon's port from another port
(`tailscale serve --tcp`), which carries no identity, and while
`defaults.https_proxy` is set: `tailscaled`'s outbound proxy is a loopback
listener like any other, so the same relay hands it to tailnet peers, who can
call the daemon through it as a local process. A host with a people file dials
its remotes through `defaults.tailscale_socket`. A Unix-socket listener is not
checked, because nothing relays to it.

The relay is a fact about the whole machine, not only the daemon: every
device on your tailnet reaches every loopback port of such a host, served or
not. A terminal server, a notebook, an SSH forward or a `--socks5-server`
there is open to all of them, and any may lead back to the daemon as a local
process. That is harmless while every device is yours. It is the reason not to
share such a node with another person under an allow-all tailnet policy:
Tailscale's documentation says a rule whose `src` is `*` includes the users a
machine is shared with. A second `tailscaled` on the machine (another node of
yours, or a system one in userspace mode) relays to the same ports and is not
asked.

A front proxy other than `tailscale serve` must remove `Tailscale-*` request
headers itself, and nothing it forwards can be told apart by person.

## Thread pages in Rex

On a host whose terminal backend is Rex, thread pages beside live workers are on
by default (`base` defaults to `http://127.0.0.1:4000`, `desk` to `false`).
`host.json`'s `pages` key sets a different `base`, enables `desk`, or opts out
with `"enabled": false`:

```json
{"pages": {"enabled": true, "base": "https://hub.example"}}
```

`base` is an `http` or `https` address of the daemon that serves the page. The
daemon reads the key fresh. See
[Thread pages beside workers](installation.md#thread-pages-beside-workers).

## Rex embedded Tailscale

On a Linux host whose terminal backend is Rex, `host.json`'s
`rex_tailscale_hostname` key configures Rex's embedded Tailscale stack:

```json
{"terminal": "rex", "rex_tailscale_hostname": "rex-worker"}
```

When set to a valid DNS label (letters, digits, and internal hyphens, up to 63
characters), the daemon starts a missing Linux Rex server with
`--tailscale --tailscale-hostname <name>` instead of `--tailscaled-socket` and
`--extra-listen tailnet://:7297`. If `rex server start` itself fails, the daemon
logs a warning and retries once local-only. After first start, inspect
enrollment with `rex server status` or `shuttle doctor`, sign in with
`rex server tailscale login` when prompted, and approve the machine in your
tailnet if required. To enable it on an already-running server without
restarting, run `rex server tailscale on --hostname <name>` (runtime-only until
the next server restart). The key is daemon-only and read fresh on server start;
an invalid value or unreadable `host.json` logs a warning and is ignored. See
[Rex terminal backend](installation.md#rex-terminal-backend).

## Ambient mode

`host.json`'s `ambient` boolean lets a session you start yourself join Shuttle:

```json
{"class": "single-user", "ambient": true}
```

```bash
shuttle host ambient        # on or off, and its source
shuttle host ambient on     # write "ambient": true
shuttle host ambient off
```

It is off by default.
`SHUTTLE_AMBIENT` overrides the file (`1`, `true`, `on` or `yes`; `0`, `false`, `off` or `no`), and `shuttle host --json` reports the resolved value.
A value in the file that isn't a boolean is refused.

With it on, the start-of-session hook of an unattached agent session adds a short note: load the felt skill, and when the request turns into substantive work, run `shuttle take <parent>/<slug> "<title>"` with the session's own id, directory, store, and terminal filled in.
`shuttle take` creates the fiber, gives it a block as a draft, binds the live session as its worker, and arms it, in that order; if the daemon cannot confirm the session (for instance without tmux or Rex), the fiber stays an unarmed draft so Shuttle never launches a duplicate worker.
A session taken this way ends when it runs `shuttle close`, `handoff`, or `rest` on its own fiber; while active, exiting starts a successor unless you park it first with `shuttle pause <fiber> --no-kill`.
A session Shuttle launched gets no note, and neither does one whose daemon doesn't answer.
Nothing is taken until the agent runs the command.

## The glance test

`host.json`'s `glance` key names a model, by agent id from `shuttle agents`,
that reads a worker's page cold:

```json
{"class": "single-user", "glance": "claude-haiku"}
```

```bash
shuttle host glance                 # the glance agent, or off
shuttle host glance claude-haiku    # turn it on with that agent
shuttle host glance off             # remove the key
```

It is off by default. Any claude, codex or pi agent in the registry works, a
user-defined one included; a low-cost model is the point.

With it on, a worker's own `shuttle close` and `shuttle ask` on a fiber with a
`tapestry.html` (or another companion page) screenshot the page's first screen
at 1440×900 in headless Chrome or Chromium, show it to the glance model in one
print-mode call with tools, hooks and MCP servers off and nothing about the
fiber (the CLI may still load its user-level instructions file), and print its three
answers: what the page is, where the work stands, what the reader must do.
`ask` prints them and carries on. `close` ends the worker's session, so it holds
once for a page it has not glanced at, printing the answers instead of closing;
the same close run again goes through, and a rewritten page gets a fresh glance.
The content hash of the last page glanced at is kept under
`~/.shuttle/glance/<fiber uid>`; `shuttle tapestry <fiber> --glance` runs the
test on demand and writes the same record, so a close after it goes straight
through. The screenshot and the model share a 90-second limit. When Chrome,
the agent or its CLI is missing, slow or failing, the verb prints one
`glance skipped:` line and proceeds.

## Store auto fast-forward

`host.json`'s `auto_ff_stores` boolean controls whether `Shuttle.StoreSync`
periodically runs `felt sync --ff-only --json` (fetching the tracking branch
and fast-forwarding `HEAD` to `FETCH_HEAD`) on the git repositories backing
configured felt stores and any symlinked mounted stores under `.felt/`.

- **Default:** `false` on `single-user` hosts; `true` on `shared-multi-user`
  and `exposed` hosts.
- **Override:** set `"auto_ff_stores": true` or `"auto_ff_stores": false` in
  `~/.config/shuttle/host.json`.

A repository is fast-forwarded only when its working tree is completely clean
(no staged, unstaged, or untracked files), no merge/rebase/cherry-pick is in
progress, an upstream tracking branch is configured, and there are zero local
commits ahead. The daemon never commits, pushes, rebases, stashes, resets, or
checks out. Any dirty, diverged, unconfigured, or fetch-failed repository is
left untouched and reported in `GET /api/v1/version` (`store_sync`) and as a
warning in `shuttle doctor`.

## Configuring remotes

One daemon aggregates the others. On a tailnet it needs no configuration: every
daemon served with `tailscale serve` (see [Tailscale as fleet
transport](#tailscale-as-fleet-transport)) is discovered and named by its host
id. The fleet file lists what discovery cannot find or should not decide: hosts
reached over SSH tunnels, non-default URLs, and overrides. Both the Go CLI and
the daemon read it at runtime.

```bash
shuttle remotes path                          # ~/.config/shuttle/remotes.json
shuttle remotes add hub-a --url https://hub-a.example.ts.net
shuttle remotes add hub-b --url http://127.0.0.1:4001 --ssh hub-b
shuttle remotes ls                            # every peer and its SOURCE; also the validator
shuttle remotes ls --configured               # the file alone, without asking the daemon
shuttle remotes rm hub-a
```

`list` reports parse errors, duplicate names, and port collisions, and shows
each remote's source: `configured` for a file entry, `discovered` for a tailnet
peer the local daemon found. When the daemon cannot be reached, it lists the
file alone and says so. `add` and `rm` edit only the file. Single-machine use
needs none of this: an absent file on a host off the tailnet means no remotes.

`bin/shuttle-deploy` reads the same file, so the fleet is described once. Give
a remote a `checkout` (its repo path) to make it a deploy target — a remote
without one is skipped. Three more optional keys serve deploy only: `ssh_flags`,
a list of extra ssh arguments; `build_ui`, which is true unless you write
`false` to mark a host that should take the board bundle from the deploy host
rather than build it (see
[Building and deploying](../dev/build-and-deploy.md#the-bundle-on-a-host-that-does-not-build-it));
and `auth`, which the deploy script reads as
`"pubkey"` (the default) or `"interactive"`. Mark a host `"interactive"` when
its ssh needs a live human credential — push-2FA or a short-lived certificate —
and `bin/shuttle-deploy --handshake` will bootstrap a `ControlMaster` for it
instead of failing.

## Tailscale as fleet transport

Tailscale discovery and manual `ssh -L` port forwarding are supported fleet
transports — see [Connect your machines](remotes.md) for a first setup.
For a configured Tailscale remote, a remote entry names a Tailscale URL instead
of a local forwarded port, and the composite board reaches it over the tailnet
with no separate SSH forward to keep alive. It earns its place on two hosts a
manual forward struggles with: a hub behind a laptop that closes its lid
(connectivity pauses while the laptop sleeps, but its tailnet membership
persists), and a cluster login node behind 2FA.
Tailscale avoids maintaining a separate SSH forward for API access.
It does not keep a sleeping host awake or replace institution-required authentication.

**Read the policy caveat below before you join a node.**

### The unprivileged recipe

For Linux hosts where policy permits a user-owned Tailscale process, this recipe needs no root or TUN device.
Use a standard system Tailscale installation on a personal desktop when available.
Every host in this advanced recipe runs
`tailscaled` in **userspace-networking** mode, which is what makes it viable
on a login node where you cannot install a kernel module or a system service:

1. Drop the static `tailscale` and `tailscaled` binaries into `~/.local/bin`
   (Tailscale ships them as a plain tarball; no package manager or root
   needed).
2. Keep `tailscaled` alive under tmux with `bin/tailscaled-launch`
   (`scripts/bootstrap.sh` installs it to `~/.local/bin` next to
   `shuttle-launch`, whether or not you use it).
   Fetched releases do not include this helper: obtain `bin/tailscaled-launch` from the matching source tag and install it explicitly, or arrange your own supervisor.
   It starts `tailscaled
   --tun=userspace-networking` against a per-host state directory and
   respawns it if it dies, the same role `shuttle-launch` plays for the
   daemon.
3. Export `TS_SOCKET` so the `tailscale` CLI talks to *this* userspace
   instance rather than a system one:
   ```bash
   export TS_SOCKET=$HOME/.local/state/tailscale/tailscaled.sock
   tailscale up          # one-time device auth
   # Only when this host has a permitted TCP daemon listener on port 4000:
   tailscale serve --bg 4000
   # Before giving the host a people file (Who may call the daemon), hold the port too:
   tailscale serve --bg --http=4000 http://127.0.0.1:4000
   ```
   `tailscale up` prints a login URL the first time; approve it from any
   already-authenticated device or browser. `serve --bg` is what actually
   exposes the daemon when a TCP listener is configured.
   A shared host defaults to a Unix socket, so stop here and choose the [shared-host route](remotes.md#shared-servers-and-clusters) unless you have deliberately configured and assessed a permitted TCP listener: an unprivileged userspace `tailscaled` refuses to serve a
   Unix socket ("must be root, or be an operator and able to run sudo
   tailscale to serve a path or Unix socket"), and the macOS system
   `tailscaled` cannot reach a filesystem socket at all. See [Host classes
   and trust boundaries](#host-classes-and-trust-boundaries) for what that
   means for a `shared-multi-user` host, and the policy caveat before you run
   it.

   `tailscale up` is not optional. A `tailscaled` running under
   `tailscaled-launch` with `up` never approved looks, from the hub's side,
   identical to a healthy node: the process is alive, the socket answers, and
   the daemon's recovery cascade still considers this host joined. But it has
   no tailnet identity and no address, so the hub sees only a remote that
   never comes back — a stale card, not an error. Check with
   `TS_SOCKET=$HOME/.local/state/tailscale/tailscaled.sock tailscale status`
   after joining: it lists this node and its peers when `up` succeeded, and
   refuses or reports "Logged out" when it has not.

### Discovery

A daemon finds the other daemons on its tailnet by itself. Every minute it
reads the tailnet status, from the LocalAPI when a socket is in effect (see
[`defaults.tailscale_socket`](#defaultstailscale_socket), including its default),
and otherwise from the `tailscale` CLI. It keeps the nodes owned by your own
Tailscale user and probes each online one at
`https://<node>.<tailnet>.ts.net/api/v1/version`. A daemon that answers is
added to the fleet under the `host` id it reports, which is the name its
fibers carry in `shuttle.host`. Nodes shared into your tailnet from another
user are never probed. A phone, or any node without a daemon, drops out
because it does not answer. A node that answered once stays for ten minutes
while its probes fail, so a daemon restarting for a deploy shows as stale
rather than disappearing.

A newly joined host is reachable from every other daemon within a minute of
its daemon answering, with no `remotes.json` anywhere. The file still wins
where it speaks:

- an entry with the same name, or the same `https` URL under another name,
  replaces the discovered peer wholesale (give it an `ssh` name for the
  recovery cascade, a longer timeout, or a `checkout` for `bin/shuttle-deploy`);
- an entry with `"enabled": false` keeps a discovered host out of the fleet;
- `"defaults": {"discover": false}` turns discovery off for this host.

When Tailscale is absent, stopped, or failing, the daemon retains verified peers for up to ten minutes after their last successful probe, alongside configured entries.
After that window it uses `remotes.json` alone.
`/api/v1/version` reports the discovery state (`discovery`), and `shuttle doctor` prints the reason and retained-peer count. A peer whose daemon is too old to report
its host id is not discovered; configure it by hand or upgrade it.

### The remotes.json entry

Discovery covers the ordinary Tailscale-fronted remote. Write an entry when
you need to override one. A Tailscale-fronted remote skips SSH entirely — no
`--ssh`, no port, no `ControlMaster`:

```json
{"name": "hub-a", "url": "https://hub-a.example.ts.net"}
```

The daemon dials `url` directly. Add `"ssh"` only when you want Rex remote tmux
viewers or SSH-based recovery for that host.

### `defaults.tailscale_socket`

A hub whose `tailscaled` runs in userspace-networking mode can dial private
`https://` remotes through its LocalAPI Unix socket instead of exposing the
unauthenticated loopback HTTP proxy.
Set `defaults.tailscale_socket` to the socket path used by that `tailscaled`
instance; the Shuttle daemon's account must be allowed to connect to it.
For example, a per-user userspace instance might use:

```json
{
  "defaults": {"tailscale_socket": "/path/to/tailscaled.sock"},
  "remotes": [
    {"name": "hub-a", "url": "https://hub-a.example.ts.net"}
  ]
}
```

The daemon reads the tailnet status for discovery through the same socket
and dials each probe through it. It creates one owner-only client socket per
enabled HTTPS remote, discovered or configured, immediately under `$SHUTTLE_DATA_DIR/sock/`, named `dial-<component>.sock`. On
shared/exposed hosts using the default Unix listener, bridge sockets sit beside
`daemon.sock` and share its `0700` owner-only directory guard. Each bridge
carries local HTTP over its socket, then performs verified TLS to the configured
hostname through tailscaled's LocalAPI dial endpoint.
The `/api/v1/version` response reports whether the transport is configured and
which bridges are ready; `shuttle doctor` shows the same live state and
flags missing or unhealthy bridges. `ready` means the private listener is
bound with no recorded dial/relay failure; upstream reachability is observed on
actual requests, not a synthetic probe. Once configured, HTTPS requests fail
closed without a matching bridge instead of falling back to direct or proxy
routing.
`shuttle remotes ls` validates the socket path.

When `defaults.tailscale_socket` is unset and no `defaults.https_proxy` is
set, the daemon uses `bin/tailscaled-launch`'s socket,
`$HOME/.local/state/tailscale/tailscaled.sock`, on Linux only and only if it is
trustworthy. Every component below `$HOME` must be a real directory (no
symlinks) owned by your uid or root and not writable by group or others, and
the socket itself must be a Unix socket owned by your uid. Otherwise a
co-tenant could plant a fake LocalAPI there. On macOS the default is never
used: its ACLs do not show in mode bits, and a Mac runs the system
`tailscaled`, which discovery reaches through the CLI. A socket that fails the check is not used: the daemon
falls back to the `tailscale` CLI, `/api/v1/version` reports the reason as
`tailnet_dial.default_socket_refused`, and `shuttle remotes ls` and
`shuttle doctor` report it too. `shuttle doctor` treats it as a mismatch.
A host running the recipe above therefore needs no `remotes.json` for either
discovery or private dialing. An explicit path always wins. Set
`"tailscale_socket": "system"` to use the system `tailscaled` (its CLI and
kernel route) even when that file exists. `shuttle remotes ls` and
`shuttle doctor` print the effective socket with its source (`configured` or
`default`), and `/api/v1/version` reports it as `tailnet_dial.socket` and
`tailnet_dial.socket_source`.
`shuttle doctor` checks that it is a Unix socket and, on shared/exposed hosts,
that ownership, mode bits, and macOS ACLs prevent co-tenants from
traversing to it; it also compares the running daemon's effective socket with
the fleet file.
`defaults.tailscale_socket` and `defaults.https_proxy` are mutually exclusive.
The daemon doesn't read `$TS_SOCKET` or `$HTTPS_PROXY`; configure the fleet file
so its validator and supervised daemon agree.

### `defaults.https_proxy`

A hub whose *own* `tailscaled` also runs in userspace-networking mode has no
kernel route into the tailnet at all — the only way out to another node's
`ts.net` address is through that `tailscaled`'s local HTTP proxy
(`--outbound-http-proxy-listen`). That listener is **off by default** — see
"The proxy is a gateway" below — so a hub turns it on explicitly:

```bash
printf 'localhost:1055\n' > ~/.local/state/tailscale/http-proxy-listen
tailscaled-launch --restart
```

Then point the fleet file at the same address with a document-level default,
which the daemon feeds to `:httpc` for every remote request:

```json
{
  "defaults": {"https_proxy": "http://localhost:1055"},
  "remotes": [
    {"name": "hub-a", "url": "https://hub-a.example.ts.net"}
  ]
}
```

A hub with a real TUN-mode Tailscale install (a desktop or laptop running the
official app, with a kernel route into the tailnet) needs none of this — drop
`defaults.https_proxy` and the daemon dials `ts.net` addresses directly.
`$HTTPS_PROXY` is deliberately **not** read for this: a supervised daemon's
environment is invisible to the person operating it, and `shuttle
remotes ls` validates `remotes.json`, not the daemon's environment, so the
fleet file has to be the single source of truth.

The two values are independent settings in independent files and nothing
checks that they agree. A mismatch looks like every remote going stale at once
with no other symptom, so check both when that happens.

TLS is verified normally, against the system CA store — `ts.net` certificates
are publicly trusted (Let's Encrypt, via Tailscale's HTTPS certificate
feature), so there is no `verify_none` or pinned-cert escape hatch anywhere in
this path.

### The proxy is a gateway

`--outbound-http-proxy-listen` is an **unauthenticated** route into the whole
tailnet, and `tailscaled` offers no authentication option for it. See [Host
classes and trust boundaries](#host-classes-and-trust-boundaries): the daemon
refuses `defaults.https_proxy` on any host declared `shared-multi-user` or
`exposed`, because the proxy binds to `127.0.0.1`, which is a real boundary on
a laptop and none at all on a shared login node — every user logged into that
node shares its loopback, so any of them can run

```bash
curl -x http://127.0.0.1:1055 https://<any-node>.<tailnet>.ts.net/api/v1/state
```

and reach every daemon in your tailnet, including the control API that
launches and kills workers. An HPC login node routinely has a dozen other
people on it.

Only a hub needs the proxy: a node that merely runs `tailscale serve` to
expose its own daemon needs no outbound route at all, so a proxy there is pure
exposure for no function. `bin/tailscaled-launch` ships with both listeners
off. A single-user hub that composites the fleet can enable the HTTP proxy; a
shared/exposed hub can leave it off and set `defaults.tailscale_socket` for
private HTTPS remotes (see [Configuring remotes](#configuring-remotes)).
(`socks5-listen` is the same switch for `--socks5-server`; nothing in felt or
shuttle uses it.)

### Policy caveat

Joining a tailnet from a shared or institutional host is not a decision to
make unilaterally. Some facilities' acceptable-use policies explicitly forbid
"alternative access mechanisms" for compute nodes, and some have named and
banned structurally similar overlay-networking tools outright. Check the
facility's AUP before running `tailscale up` on one of its nodes, and — even
where joining is allowed — never run `tailscale serve` on a node whose policy
forbids exposing services from it. Joining a tailnet and serving a port from
it are different acts; a policy can permit one and forbid the other.

None of this is an SSH-login or 2FA bypass. Getting a shell on the node still
goes through the facility's normal login path, 2FA included — Tailscale plays
no part in that. What it changes is what happens *after* you're on the node:
`tailscaled` makes one outbound WireGuard connection to Tailscale's
coordination service, and `tailscale serve` exposes exactly one port (the
shuttle daemon's `:4000`) to a tailnet you control, typically a single-user
one. It does not open an inbound port on the facility's network, and it does
not touch the login path at all.

## The board on your phone (Tailscale)

The daemon binds `:4000` to `127.0.0.1` and never needs to change. To reach the
board from another device, front it with Tailscale Serve on the host running
the daemon:

```bash
brew install --cask tailscale        # macOS; log in from the menu-bar app
tailscale serve --bg 4000            # https://<host>.<tailnet>.ts.net → 127.0.0.1:4000
tailscale serve status
```

The first `serve` prints a one-time link to enable Serve on the tailnet;
approve it in the browser and the command completes. Any device signed into
the same tailnet (the Tailscale iOS app, say) opens the URL directly; the URL
is tailnet-only, TLS is Tailscale's. Tailnet membership therefore grants access
to the daemon's full trusted-user surface, not a read-only dashboard. The board
composites the whole fleet from that daemon's `remotes.json`, so which host
fronts it is a question of uptime, not reach — a laptop asleep is a board
offline.

For another reverse proxy, preserve the browser-facing host and scheme in
`X-Forwarded-Host` and `X-Forwarded-Proto`, replacing any client-supplied values.
The daemon accepts direct requests only under loopback hostnames and rejects
browser writes from unrelated origins. These checks protect the local browser
boundary; they do not authenticate clients or replace access controls on the proxy.

## Personal UIs

The board is one UI over the daemon; you can serve your own beside it.
Put a UI in `~/.config/shuttle/ui/<name>/`, with an `index.html` at its root.
The daemon serves it at `/ui/<name>/` and reads its files on each request, so
edits need no restart. The UI shares the daemon's origin and can write through
its API; a page served from anywhere else can only read.

The quickest start is the SDK every daemon serves at `/sdk/shuttle-sdk.js`:

```html
<script type="module">
  import { ShuttleClient, ShuttleFeed, createThreadRow } from '/sdk/shuttle-sdk.js'
</script>
```

It is one ES module with no build step and no styling of its own, and
[UI layers and SDK](ui-architecture.md) holds a complete page to copy. You can
also call the [core routes](../reference/api.md#core) directly; they are the
stable ones, and `GET /api/v1/contract` describes them.

A personal UI's files are served to whoever can reach the daemon, and code
running in one can do anything its user can do through the API; see
[Host classes and trust boundaries](#host-classes-and-trust-boundaries).

## Configuring transcript search

`shuttle find` reads `~/.config/shuttle/search.json`
(override: `$SHUTTLE_SEARCH_CONFIG_FILE`). When the file is absent, Shuttle
searches this host's local SQLite FTS5 index with no extra setup.

To share one fleet-wide index across hosts, run `shuttle transcript serve --dir /path/to/store`
on a dedicated host (or wrap an external `exec` plugin with `--backend <name>`)
and point each host's `search.json` at it:

```json
{
  "version": 1,
  "backend": "central",
  "backends": {
    "central": {
      "type": "http",
      "url": "https://search.example.com",
      "bearer_token_file": "~/.config/shuttle/search.token",
      "timeout_seconds": 30
    }
  },
  "push": {
    "enabled": true,
    "target": "central",
    "batch_messages": 2000
  }
}
```

When `"push"` is enabled, each daemon's background `Shuttle.TranscriptIndexer`
pass (and manual `shuttle transcript index` / `shuttle transcript push`) pushes
incremental deltas after local indexing. Offline hosts keep indexing locally
and catch up automatically once reconnected.

External plugin backends (`"type": "exec"` or auto-discovered executables named
`shuttle-search-<name>` in `~/.config/shuttle/search-backends/` or `$PATH`)
implement the same Protocol v1 JSON contract; see
[`docs/dev/transcript-search.md`](../dev/transcript-search.md).
