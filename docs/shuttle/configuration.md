# Configuration reference

All per-host settings live under `~/.config/shuttle/` (`stores.json`, `agents.json`, `host.json`, `people.json`, `remotes.json`, `search.json`) and are editable from the board's [settings sheet](board.md#settings) (`⌘,`) for any host in the fleet.
[Installation](installation.md) gets the daemon running first; [Sharp edges](troubleshooting.md) collects common symptoms.

## `host.json` overview

`~/.config/shuttle/host.json` controls per-host runtime policy:

| Key | Type / Values | Default | Summary |
| --- | --- | --- | --- |
| `class` | `"single-user"` \| `"shared-multi-user"` \| `"exposed"` | `"single-user"` | Listener and trust boundary (`shuttle host class`). |
| `listen` | `"tcp://127.0.0.1:4000"` or `"unix://..."` | TCP on `single-user`, Unix socket otherwise | Listener override (`SHUTTLE_LISTEN`). |
| `terminal` | `"tmux"` \| `"rex"` | `"tmux"` | Worker terminal backend (restart required). |
| `pages` | `{"enabled": bool, "base": url, "desk": bool}` | `enabled: true` on Rex | Thread pages beside Rex workers (live-reloaded). |
| `rex_tailscale_hostname` | DNS label | unset | Embedded Tailscale hostname for Linux Rex server. |
| `ambient` | boolean | `false` | Prompt unattached sessions to `shuttle take` (`shuttle host ambient`). |
| `glance` | agent id string | unset | Cold-read screenshot check on `close`/`ask` (`shuttle host glance`). |
| `auto_ff_stores` | boolean | `false` (`single-user`), `true` (shared/exposed) | Periodic `felt sync --ff-only` on clean store repos. |
| `max_concurrent_workers` | integer | unset (uncapped) | Maximum concurrent live workers on this host (restart required). |
| `transcript_index` | boolean | `true` | Enable background `Shuttle.TranscriptIndexer` (`false` opts out live). |
| `resume_after_quota` | boolean | `true` | Continue an Antigravity worker that its quota stopped mid-turn, once the quota has reset (`false` opts out live). |
| `full_scan_budget_ms` | integer | `10000` | Longest full store listing, in ms, that every poll may repeat where the incremental pass cannot read the store (`0` never repeats it). |
| `remote_control` | object or list of `{dir, args?}` | unset | Managed `claude remote-control` hosts ([Installation](installation.md#claude-remote-control-hosts)). |

## Configuring stores

The daemon resolves polled stores in order:

1. `SHUTTLE_STORES` — comma-separated store paths (pins the list; Settings becomes read-only).
2. `~/.config/shuttle/stores.json` — editable registry (`SHUTTLE_STORES_FILE` overrides).

`shuttle daemon install` seeds a default store when neither exists (reusing the current project's `.felt` or creating `~/felt/.felt`), preserving any existing registry or saved fixed list. Starting the daemon directly creates nothing and polls nothing if unconfigured. Named stores (`git config felt.store.<name>`) can be read and linked on the board, but only stores in `stores.json` / `SHUTTLE_STORES` are polled.

```json
{
  "version": 1,
  "felt_stores": ["/home/you/dev/myproject", "/home/you/shared-signed"],
  "notes_only": ["/home/you/shared"],
  "allowed_signers": {
    "/home/you/shared-signed": "~/.config/shuttle/shared-signed.allowed_signers"
  }
}
```

A bare JSON array also works and reads as `felt_stores`.

### Switching a supervisor to the registry

If a supervisor was installed with `--stores`, copy the daemon's currently effective stores into `stores.json` first, then reinstall with `shuttle daemon install --stores=` (keeping any custom `--path`, `--log`, `--label`, `--port`, or `SHUTTLE_STORES_FILE` overrides). Confirm in **Settings → Notes & tasks** that the source is now the registry.

### Which stores may start work

Because armed constitutions run agents as you, `stores.json` separates executable stores from read-only or signature-gated shared stores:

- **`felt_stores`** — fibers here may start workers.
- **`notes_only`** — read, searched, and shown on the board (and posts to people arrive), but nothing here starts, wakes, messages, or stops workers; `shuttle threads` excludes them. A store in both lists is `notes_only`.
- **`allowed_signers`** — maps a store in `felt_stores` to an OpenSSH `allowed_signers` file (one `<principal> <key-type> <pubkey>` line per allowed key). Every tracked fiber in that store starts work only when the latest Git commit touching that file carries a valid SSH signature (`git log -1 --format=%G?` = `G`, Git ≥ 2.34) from a key in that file; unsigned commits, commits signed by other keys, missing/empty signers files, and non-Git stores fail closed into the same quarantine as `notes_only`. Locally created files not in `HEAD` are allowed, and symlinked substores inside a signature-gated store are not followed. Note contributors do not need to sign commits; only hosts authoring executable constitutions configure `gpg.format=ssh`, `user.signingkey`, and `commit.gpgsign=true`. An entry naming a store in neither list, or a misspelt `allowed_signers` key, makes the whole file invalid: the daemon logs why, keeps the last lists it read, and starts nothing if it has none; Settings refuses to save it. Remove a store's entry before removing the store.
- **Mounted substores** reached only through [a mount](../concepts/cross-project.md#a-store-mounted-inside-another) are `notes_only` until explicitly listed in `felt_stores`.

The mark is host-local (keyed by path outside the store); the innermost listed store wins. `SHUTTLE_STORES` treats every listed store as executable.

Before sharing a store:
- **Executables and hooks:** move `.githooks/`, scripts, and plugins out of any Git repository shared with note contributors, and unset `core.hooksPath` in that checkout, so `git pull` / `felt sync` executes nothing automatically.
- **Copies:** a notes-only fiber sharing a UID with a fiber in an executable store is hidden from the board.
- **Live workers:** marking a store `notes_only` stops future orchestration but does not kill an already-running worker — stop it first.
- **Symlinks:** mounts inside a `notes_only` or `allowed_signers` store are ignored, and a `notes_only` store whose `.felt/` is a symlink is skipped.
- **Other hosts:** upgrade every host holding the shared store before relying on `notes_only` or `allowed_signers`.

`shuttle doctor`, `GET /api/v1/version` (`stores`), and **Settings → Notes & tasks** show each store's mark. Armed cards in a `notes_only` store or failing signature verification read *notes only*.

## Configuring agents

`shuttle agents` shows the effective fleet registry: built-in records layered with `~/.config/shuttle/agents.json` (`$SHUTTLE_AGENTS_FILE` overrides).

```bash
shuttle agents init                        # seed ~/.config/shuttle/agents.json from built-ins
shuttle agents                             # merged table + source footer
shuttle agents --source user               # user file alone
shuttle agents effort claude-opus high     # override default effort without copying record
shuttle agents effort claude-opus --reset  # clear effort override
```

- **Merge mode:** `"builtins": "merge"` (default) overlays user records wholesale by `id`; `"restrict"` drops built-ins entirely.
- **Fields:** each record names a CLI, model, axis metadata (`effort_levels`, `default_effort`, `chrome_capable`), and optional literal `env` (`[A-Za-z_][A-Za-z0-9_]*` keys, no shell expansion) applied on both fresh launches and resumes. Aliases inherit base `env` and axes and may override individual variables; interactive resumes clear `headless`.
- **Shuttle's choice:** `"auto": { "agents": ["claude-opus", "agy-neon"], "talk": "pi-neon" }` lists the agents Shuttle chooses among for a constitution that names none. Without the entry such a constitution runs the default agent. See [Letting Shuttle choose](constitutions.md#letting-shuttle-choose).
- **Overrides:** `"overrides": { "<base-id>": { "default_effort": "<level>" } }` adjusts default effort on built-in or user records without duplicating the record (also editable in Settings). There is no `human` agent record.

## Host classes and trust boundaries

The daemon HTTP API has no built-in password/token auth: the **listener** is the trust boundary. Declare the host's class in `~/.config/shuttle/host.json` (`shuttle host class <class>`, inspect via `shuttle host --json` or `shuttle doctor`):

| Class | Use for | Default listener | Notes |
| --- | --- | --- | --- |
| `single-user` | Laptops, personal desktops, single-user VMs | `tcp://127.0.0.1:4000` (`SHUTTLE_PORT`) | Loopback is private to you. |
| `shared-multi-user` | HPC login nodes, multi-user servers | `unix://~/.shuttle/sock/daemon.sock` (`0700` dir) | Refuses `defaults.https_proxy`. Explicit loopback TCP allowed only when `/proc/net/tcp` is readable (gated by `PeerGatePlug`). |
| `exposed` | Hosts reachable beyond your tailnet | `unix://~/.shuttle/sock/daemon.sock` (`0700` dir) | Refuses all TCP listeners and `defaults.https_proxy`; front proxy must dial the Unix socket. |

- **Unix socket forwarding:** `ssh -N -L 127.0.0.1:<port>:~/.shuttle/sock/daemon.sock <host>` forwards the socket directly (record `remote_socket` in `remotes.json`). Note that unprivileged userspace `tailscaled` and macOS system `tailscaled` cannot `tailscale serve` a Unix socket.
- **Linux TCP UID gate (`PeerGatePlug`):** on `shared-multi-user` hosts using explicit loopback TCP, every request is checked against `/proc/net/tcp{,6}` (requiring a live socket inode) and admitted only for the daemon's effective UID or a UID named in `people.json`; all others receive `403 peer_refused`. Never run relays (`ssh -D`, socat, Jupyter/code-server proxies, userspace Tailscale HTTP/SOCKS proxies) as your own user on a shared host, since they carry your UID. Leave `SHUTTLE_PEER_UID` unset in normal use.
- **Port squatting:** on shared TCP hosts, the `shuttle` CLI checks `/proc/net/tcp{,6}` server-socket ownership after connecting, and `shuttle doctor` reports listener UIDs. A Unix socket in a `0700` directory has no TCP squatting window.
- **Diagnostics:** `shuttle doctor` checks class, listener, logged-in users, socket directory mode (`namei -m ~/.shuttle/sock/daemon.sock`), listening sockets, and Tailscale bridges, flagging any mismatch.

## Who may call the daemon

Add `~/.config/shuttle/people.json` (`$SHUTTLE_PEOPLE_FILE`) to distinguish the owner from trusted collaborators (on a shared host or across a tailnet):

```json
{
  "owner": ["alex@example.com"],
  "trusted": [
    {"name": "sam", "uids": [1001], "doorway": "http://127.0.0.1:4020"},
    {"name": "mira", "logins": ["mira@example.org"], "doorway": "https://mira-mac.tail.ts.net"}
  ]
}
```

- **`owner`:** your Tailscale logins (as reported by `tailscale serve`). Has access to every route.
- **`trusted`:** collaborators named by their `felt.person` value in shared stores, authenticated by Unix `uids` (never root) on a `shared-multi-user` host, by Tailscale `logins`, or both. May call only `GET /api/v1/whoami` and `POST /api/v1/crossing/arrive`. Optional `doorway` enables direct cross-daemon posts and messages ([posts and messages between people](../dev/family-board.md#posts-and-messages-between-people)) and takes either:
  - a loopback port on the same host (`http://127.0.0.1:<port>`, requires `uids`; before each hand-over the daemon verifies in `/proc/net/tcp` that every socket on that port belongs to the person's UIDs), or
  - a Tailscale Serve HTTPS URL (`https://<host>.ts.net` or `https://<host>.ts.net:<port>`, requires `logins`, no local UID needed). On hosts using userspace `tailscaled`, `Shuttle.TailnetDial` opens a private LocalAPI bridge for each Tailscale doorway automatically.
- **Resolution:** loopback connections from another Unix UID map to that trusted person; direct requests without proxy headers are the owner; proxied requests use `Tailscale-User-Login` (absent/unknown → `401 caller_unknown`; trusted person on owner route → `403 owner_only`). Once loaded, `people.json` stays enforced until daemon restart (a deleted/invalid file fails closed for proxied callers). Check status in `shuttle doctor` and `GET /api/v1/version` (`identity`).

### Two people on one machine

Each collaborator on the shared host runs their daemon as `shared-multi-user` with a distinct loopback TCP `listen` port, mounts the shared store with `git config felt.person <name>`, and lists the other's `uids` and `doorway` in `people.json`. Every host in each fleet learns of the doorway automatically from that remote's `/api/v1/state` (requires daemon contract level 60+).

### Two people over Tailscale

Collaborators on a shared tailnet do not need a shared Unix host. Each exposes one doorway daemon with `tailscale serve --bg 4000` (plus `tailscale serve --bg --http=4000 http://127.0.0.1:4000` on a TCP daemon behind userspace `tailscaled`), mounts the shared store with `git config felt.person <name>`, and lists the other's Tailscale `logins` and `https://<peer>.ts.net` `doorway` in `people.json`. If a collaborator's doorway is offline (for example, a sleeping laptop), `shuttle post --to` falls back to Git while `shuttle message` queues the crossing durably under `~/.shuttle/crossing-outbox/` and delivers it automatically once their doorway comes back online.

### Serve must hold the daemon's own port

Userspace `tailscaled` relays any unserved tailnet port `N` straight to `127.0.0.1:N` as your own UID, which would bypass proxy-header checks. While `people.json` is active on a TCP daemon, you must hold the daemon's port with background Serve first (otherwise the daemon refuses every TCP request, including local CLI):

```bash
tailscale serve --bg --http=4000 http://127.0.0.1:4000
```

The daemon also refuses TCP callers while raw `tailscale serve --tcp` targets its port or while `defaults.https_proxy` is configured. A Unix-socket listener is unaffected. Any non-Tailscale reverse proxy must strip client-supplied `Tailscale-*` headers. Do not share a userspace-Tailscale node with another user under an allow-all tailnet ACL.

## Thread pages in Rex

On Rex hosts, split thread pages beside live workers are on by default (`base`: `http://127.0.0.1:4000`, `desk`: `false`). Override or disable live (no restart) in `host.json`:

```json
{"pages": {"enabled": true, "base": "https://hub.example"}}
```

See [Thread pages beside workers](installation.md#thread-pages-beside-workers).

## Rex embedded Tailscale

On Linux Rex hosts, set `"rex_tailscale_hostname": "<dns-label>"` in `host.json` to start Rex with `--tailscale --tailscale-hostname <label>` instead of `--extra-listen tailnet://:7297`. See [Rex terminal backend](installation.md#rex-terminal-backend).

## Ambient mode

Off by default (`shuttle host ambient on|off`, env override `SHUTTLE_AMBIENT=1|0`). When on, the session-start hook of an unattached session adds a note pointing the agent at `shuttle take <parent>/<slug> "<title>"` once work turns substantive. `shuttle take` creates the fiber, writes a draft block, claims the live session with the daemon, and arms it (staying an unarmed draft if claim fails, so no duplicate worker launches). Sessions launched by Shuttle receive no note.

## The glance test

Off by default (`shuttle host glance <agent-id>|off`). Names a low-cost registry agent (claude, codex, or pi) to cold-read a 1440×900 headless Chrome (or Playwright Chromium) screenshot of `tapestry.html` on `shuttle close` and `shuttle ask` (no fiber context, tools/hooks/MCP off; 90s budget), reporting what the page is, where work stands, and what the reader must do. `ask` prints and continues; `close` pauses once per page content hash (cached under `~/.shuttle/glance/<uid>`) so the worker can inspect the cold read, then passes on repeat or after `shuttle tapestry <fiber> --glance`. Missing Chrome/CLI prints `glance skipped:` and proceeds.

## Store auto fast-forward

`Shuttle.StoreSync` periodically runs `felt sync --ff-only --json` on configured stores and mounted substores when `"auto_ff_stores"` is true (default `false` on `single-user`, `true` on `shared-multi-user` and `exposed`). It fast-forwards only completely clean repos with an upstream branch and zero local commits ahead — never committing, pushing, rebasing, or resetting. Any skipped or failed repo appears in `GET /api/v1/version` (`store_sync`) and `shuttle doctor`.

## Configuring remotes

On a tailnet, daemons served with `tailscale serve` discover one another automatically. `~/.config/shuttle/remotes.json` configures SSH-tunneled hosts, custom URLs, overrides, and deploy targets:

```bash
shuttle remotes path                                       # ~/.config/shuttle/remotes.json
shuttle remotes add hub-a --url https://hub-a.example.ts.net
shuttle remotes add hub-b --url http://127.0.0.1:4001 --ssh hub-b
shuttle remotes ls [--configured]                          # list & validate
shuttle remotes rm hub-a
```

`bin/shuttle-deploy` reads the same file. Optional deploy-only fields per remote:
- `checkout` — repo path on the remote (remotes without it are skipped by deploy).
- `ssh_flags` — list of extra SSH flags.
- `build_ui` — `false` to rsync `ui/dist` from the deploy host instead of building remotely ([The bundle on a host that does not build it](../dev/build-and-deploy.md#the-bundle-on-a-host-that-does-not-build-it)).
- `auth` — `"pubkey"` (default) or `"interactive"` (prompts `bin/shuttle-deploy --handshake` to establish a `ControlMaster` for 2FA/short-lived certs).

## Tailscale as fleet transport

See [Connect your machines](remotes.md) for initial setup. Tailscale URLs avoid long-lived SSH forwards on laptops and 2FA login nodes, without bypassing institutional login or keeping sleeping hosts awake. Check institutional acceptable-use policies before joining a shared compute node to a tailnet or exposing a port with `tailscale serve`.

### The unprivileged recipe

On Linux hosts without root or TUN where policy allows a user-owned Tailscale process:

1. Place static `tailscale` and `tailscaled` in `~/.local/bin`.
2. Supervise `tailscaled --tun=userspace-networking` with `bin/tailscaled-launch` (installed to `~/.local/bin` by `scripts/bootstrap.sh`).
3. Authenticate and expose a permitted TCP daemon listener:

   ```bash
   export TS_SOCKET=$HOME/.local/state/tailscale/tailscaled.sock
   tailscale up                              # required one-time device approval
   tailscale serve --bg 4000                 # only when daemon listens on TCP 4000
   # With people.json active, also hold the daemon's own port:
   tailscale serve --bg --http=4000 http://127.0.0.1:4000
   ```

Verify with `TS_SOCKET=... tailscale status` (an unapproved `tailscaled` looks running locally while remotes stay stale). A shared host using its default Unix socket cannot use `tailscale serve` unprivileged — use [SSH socket forwarding](remotes.md#shared-servers-and-clusters) unless you deliberately configure a UID-gated TCP listener.

### Discovery

Every minute, the daemon reads same-user online tailnet peers (via LocalAPI when a socket is active, else `tailscale` CLI) and probes `https://<node>.<tailnet>.ts.net/api/v1/version`. Responding peers join the fleet under their reported host ID; peers shared from other users are never probed. Verified peers are retained for 10 minutes through restarts or brief Tailscale outages.

`remotes.json` overrides discovery: matching by name or `https` URL replaces the peer entry wholesale, `"enabled": false` excludes a peer, and `"defaults": {"discover": false}` disables discovery.

### The remotes.json entry

```json
{"name": "hub-a", "url": "https://hub-a.example.ts.net"}
```

Add `"ssh"` only when you want Rex remote tmux viewers or SSH daemon recovery.

### `defaults.tailscale_socket`

Allows a hub running userspace `tailscaled` to dial private `https://` remotes via LocalAPI without exposing an unauthenticated loopback proxy:

```json
{
  "defaults": {"tailscale_socket": "/path/to/tailscaled.sock"},
  "remotes": [{"name": "hub-a", "url": "https://hub-a.example.ts.net"}]
}
```

The daemon creates one `0700` owner-only bridge socket per enabled HTTPS remote (`$SHUTTLE_DATA_DIR/sock/dial-<component>.sock`), performing verified TLS through LocalAPI (failing closed if a bridge is missing). On Linux, when neither `tailscale_socket` nor `https_proxy` is set, the daemon automatically uses `$HOME/.local/state/tailscale/tailscaled.sock` if every parent directory under `$HOME` is real (no symlinks), owned by you or root, not group/world-writable, and the socket is owned by you. Set `"tailscale_socket": "system"` to force the system `tailscaled`. Inspect live bridge status in `shuttle doctor` and `/api/v1/version` (`tailnet_dial`).

### `defaults.https_proxy`

Only for a **single-user** hub running userspace `tailscaled` (`shared-multi-user` and `exposed` refuse it because `--outbound-http-proxy-listen` is an unauthenticated loopback gateway into the entire tailnet). Mutually exclusive with `defaults.tailscale_socket`; the daemon ignores `$HTTPS_PROXY` so `remotes.json` stays the single source of truth:

```bash
printf 'localhost:1055\n' > ~/.local/state/tailscale/http-proxy-listen
tailscaled-launch --restart
```

```json
{
  "defaults": {"https_proxy": "http://localhost:1055"},
  "remotes": [{"name": "hub-a", "url": "https://hub-a.example.ts.net"}]
}
```

Hosts with kernel/TUN Tailscale need neither setting and dial `ts.net` directly with standard CA TLS verification.

## The board on your phone (Tailscale)

On a `single-user` host, expose the loopback board to your tailnet with:

```bash
tailscale serve --bg 4000    # https://<host>.<tailnet>.ts.net → 127.0.0.1:4000
```

Any device on your tailnet can open the URL (which grants full operator access to the daemon, not read-only). Behind another reverse proxy, set `X-Forwarded-Host` and `X-Forwarded-Proto` (replacing client headers). If the proxy passes on its own public `Host`, list that name in `SHUTTLE_TRUSTED_HOSTS` (comma-separated); loopback, IP-address and `*.ts.net` hosts need no entry. Direct requests are accepted only on loopback hostnames, and browser writes require a matching origin.

## Personal UIs

Drop a static app with `index.html` into `~/.config/shuttle/ui/<name>/` to serve it live at `/ui/<name>/` (no restart, same-origin API write access). Use the zero-build ES module served at `/sdk/shuttle-sdk.js` ([UI layers and SDK](ui-architecture.md)) or call the [core routes](../reference/api.md#core) (`GET /api/v1/contract`). Because personal UIs run on the daemon's origin, treat them with the same trust boundary as the API.

## Configuring transcript search

`shuttle find` reads `~/.config/shuttle/search.json` (`$SHUTTLE_SEARCH_CONFIG_FILE`); when absent, it searches this host's local SQLite FTS5 index. To share a fleet-wide index, run `shuttle transcript serve --dir /path/to/store` and point hosts at it:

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
  "push": {"enabled": true, "target": "central", "batch_messages": 2000}
}
```

With `"push"` enabled, `Shuttle.TranscriptIndexer` (and `shuttle transcript index|push`) ships incremental deltas after local indexing, catching up automatically after offline stretches. External `exec` plugins (`shuttle-search-<name>`) implement the same Protocol v1 JSON contract ([Transcript search](../dev/transcript-search.md)).
