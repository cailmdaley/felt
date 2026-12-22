# Installation reference

For a guided first installation, start with [Setup & Tutorial](../getting-started.md).
[Connect your machines](remotes.md) covers the multi-host path, [Opening conversations](conversations.md) covers terminals and Remote Control, [Configuration](configuration.md) covers stores, agents, host trust, and remotes, and [Sharp edges](troubleshooting.md) collects common symptoms.

`felt` (fiber data) and `shuttle` (orchestration) are installed together as static Go binaries. The Elixir daemon and served board UI are optional and can be installed from a prebuilt release tarball or built from a source checkout.

!!! note "Supported platforms"
    Linux and macOS support single-host and multi-host operation (Tailscale discovery or SSH port forwarding). Windows is unsupported.

## Prerequisites

At runtime:

| Tool | Required | Purpose |
| --- | --- | --- |
| `felt` | yes | Fiber reads and generic writes. |
| `shuttle` | yes | Resolved reads, Shuttle operations, and the CLI contract. |
| `tmux` | yes | Default worker backend, auxiliary services, and respawn loop on Linux hosts without systemd. |

Building from a source checkout additionally requires **Go 1.26+**, **Elixir 1.19+ / OTP 28**, **Node 22+ / npm**, and **Python 3** (`scripts/bootstrap.sh` checks that each is installed, not its version).

## Fetch the release

The install script installs both Go CLIs. Pass `SHUTTLE_DAEMON=1` to also unpack the platform's prebuilt Mix daemon release (bundled Erlang runtime + UI bundle):

```bash
curl -fsSL https://raw.githubusercontent.com/cailmdaley/felt/main/install.sh | SHUTTLE_DAEMON=1 sh
```

!!! warning "Environment variables go after the pipe"
    Put `SHUTTLE_DAEMON=1`, `FELT_VERSION`, and `SHUTTLE_HOME` after `|` so they apply to `sh`, not `curl`.

- **Install locations:** `felt` and `shuttle` land in `/usr/local/bin` (if writable) else `~/.local/bin` (`FELT_INSTALL_DIR` overrides). When that directory isn't on `PATH`, the installer ends with the `export` line to run and to add to `~/.bashrc` or `~/.zshrc`. The daemon release lands in `~/.local/share/shuttle` (`SHUTTLE_HOME` overrides). Daemon state lives in `~/.shuttle` and survives upgrades.
- **Foreground run:** `SHUTTLE_STORES=~/notes shuttle daemon start` runs in the foreground (`Ctrl-C` stops it). For login startup and crash recovery, install a supervisor (`shuttle daemon install`, see [Keep-alive](#keep-alive)).
- **Platform matrix & glibc floor:** `shuttled_{Linux,Darwin}_{x86_64,arm64}.tar.gz` and `felt_{os}_{arch}.tar.gz`. Linux daemon tarballs target **glibc 2.28+** (`manylinux_2_28`). Before replacing an installation, `install.sh` boots the bundled BEAM (`bin/shuttled eval …`) to verify runtime compatibility.
- **Upgrading:** re-run `install.sh` (it replaces `$SHUTTLE_HOME` cleanly), or run `felt update` to update the Go CLIs and then `shuttle daemon upgrade` to bring the daemon level with them (`shuttle daemon check` compares versions/contracts). Until the daemon matches the CLI contract, `shuttle message <fiber>` refuses to send. `shuttle daemon upgrade` keeps the previous release at `<release>.previous` until the new daemon is confirmed running.

### Set up a supervised daemon on Linux

1. **Install tmux and lsof, then the CLIs and the daemon.** Workers run in tmux; Shuttle uses lsof to tell which process holds its port when you reinstall. On Debian or Ubuntu:

   ```bash
   sudo apt install tmux lsof
   curl -fsSL https://raw.githubusercontent.com/cailmdaley/felt/main/install.sh | SHUTTLE_DAEMON=1 sh
   export PATH="$HOME/.local/bin:$PATH"     # if the installer asks for it; also add it to ~/.bashrc
   ```

2. **Create a felt store and install the systemd user unit from inside it:**

   ```bash
   mkdir -p ~/notes && cd ~/notes && felt init
   shuttle daemon install
   loginctl enable-linger "$(id -un)"       # keep running after logout, and start at boot
   ```

   With no `~/.config/shuttle/stores.json` yet, the install registers the store you are in there; add more in **Settings → Notes & tasks**. If it reports no systemd user session, as in a container or on many cluster login nodes, use the [tmux respawn loop](#linux-without-systemd-tmux-respawn-loop).

3. **Verify:**

   ```bash
   systemctl --user status shuttle-daemon
   curl -s http://127.0.0.1:4000/api/v1/version
   tail -f ~/.shuttle/shuttle.log
   ```

   Open <http://127.0.0.1:4000/> for [the board](board.md). For a machine you reach over SSH, run `ssh -L 4000:127.0.0.1:4000 <host>` on your own computer first, and open the same address there. If other people have accounts on the machine, read [Host classes and trust boundaries](configuration.md#host-classes-and-trust-boundaries).

4. **Start a first task.** A new daemon holds every launch until you run `shuttle daemon release`: see [From an empty board to a first dispatch](#from-an-empty-board-to-a-first-dispatch).

`shuttle daemon uninstall` stops the daemon and removes the unit without touching your stores or `~/.shuttle`.

### Set up a supervised daemon on macOS

1. **Install the CLIs, daemon, and tmux:**

   ```bash
   curl -fsSL https://raw.githubusercontent.com/cailmdaley/felt/main/install.sh | SHUTTLE_DAEMON=1 sh
   brew install tmux
   ```

2. **Create a felt store outside macOS TCC-protected folders and register it:**

   ```bash
   mkdir -p ~/notes && cd ~/notes && felt init
   mkdir -p ~/.config/shuttle
   printf '{"version":1,"felt_stores":["%s"]}\n' "$HOME/notes" > ~/.config/shuttle/stores.json
   ```

   !!! warning "Keep stores and releases out of `~/Documents`, `~/Desktop`, and `~/Downloads`"
       macOS blocks launchd-started processes from those folders even with Full Disk Access. Place stores in `~/notes`, `~/dev`, or `~/loom`. `shuttle daemon install` warns on stderr if a store or release sits under a protected path. To combine multiple existing repos under one entry, see [Cross-project stores](../concepts/cross-project.md).

   !!! warning "macOS tmux backend: start tmux from a terminal"
       On a tmux-primary Mac, launchd-born tmux servers inherit the daemon's TCC identity and trigger broken permission prompts. The daemon refuses to fork a new tmux server itself; start one from your terminal (`tmux new-session -d -s shuttle-anchor`). `shuttle doctor` flags a daemon-born server.

3. **Install the LaunchAgent:**

   ```bash
   shuttle daemon install
   ```

   This writes and loads `~/Library/LaunchAgents/io.shuttle.daemon.plist`. Add or edit stores anytime in **Settings → Notes & tasks**.

4. **Verify (and undo if needed):**

   ```bash
   launchctl list | grep shuttle
   curl -s http://127.0.0.1:4000/api/v1/version
   tail -f ~/Library/Logs/shuttle.log
   ```

   Open <http://127.0.0.1:4000/> for [the board](board.md), and see [From an empty board to a first dispatch](#from-an-empty-board-to-a-first-dispatch) for a first task. Run `shuttle daemon uninstall` to unload and delete the plist without touching your stores or `~/.shuttle`.

<a id="release-candidates"></a>
### Pin a release

`install.sh` and `felt update` select the latest stable release. Pin a specific tag (including prereleases/RCs) with `FELT_VERSION` (leading `v` optional):

```bash
curl -fsSL https://raw.githubusercontent.com/cailmdaley/felt/main/install.sh \
  | FELT_VERSION=2.1.0 SHUTTLE_DAEMON=1 sh
```

Check the running release tag with `curl -s http://127.0.0.1:4000/api/v1/version` (`mix_vsn`).

## Build from a checkout

```bash
git clone https://github.com/cailmdaley/felt ~/dev/felt
cd ~/dev/felt
./scripts/bootstrap.sh --dry-run     # check prerequisites and print the plan
./scripts/bootstrap.sh               # or: make install
```

`scripts/bootstrap.sh` runs six steps in order:

1. **Prerequisites** — checks that Go, Elixir/OTP, Node/npm, tmux, and Python 3 are on `PATH`.
2. **Go CLIs** — `make cli-install` builds and installs `felt` and `shuttle` from this checkout.
3. **UI bundle** — `make ui` builds `ui/dist` before assembling the release.
4. **Daemon release** — `make daemon` builds an immutable `bin/rel.generation-*` Mix release and updates `bin/rel-built` (without touching any running daemon).
5. **Agent hooks & event stream** — runs `felt setup` for installed harnesses and verifies `shuttle hook event` ([Telemetry](telemetry.md#recording-and-rotation)).
6. **Keep-alive** — installs the platform supervisor via `make install-agent` (or starts the tmux respawn loop on Linux hosts without systemd).

Flags: `--dry-run`, `--skip-hook`, `--skip-cli`. After editing daemon code in the main checkout, run `make restart` to rebuild and cycle; from a linked worktree, deploy with `bin/shuttle-deploy --hosts local --ref <commit>`.

## Verify

```bash
curl -s http://127.0.0.1:4000/api/v1/version   # daemon version and release_path
shuttle status --workers                       # live workers
shuttle daemon status                          # supervisor & listener status
```

In a checkout, `make status` and `make logs` wrap status and log tailing. Open <http://127.0.0.1:4000/> for [the board](board.md).

A single-user host defaults to `127.0.0.1:4000`; shared hosts default to a protected Unix socket ([Host classes and trust boundaries](configuration.md#host-classes-and-trust-boundaries)). The API has no authentication layer — never expose the port to untrusted networks.

## From an empty board to a first dispatch

1. Register your store in **Settings → Notes & tasks** (or `~/.config/shuttle/stores.json`; see [Configuring stores](configuration.md#configuring-stores)).
2. Create a fiber and write its lede and `## Desired State` ([Writing a constitution](constitutions.md#2-write-the-spec)):

   ```bash
   felt add pipeline/first-pass "Rewrite the covariance loader" -t constitution
   ```

3. Arm it:

   ```bash
   shuttle arm pipeline/first-pass --project-dir "$PWD" --agent claude-opus
   ```

4. Let the daemon launch. On its first start, and after a crash loop, a daemon holds every new launch (the [boot quarantine](lifecycle.md#boot-quarantine)), so nothing starts yet and `shuttle arm` says so. Release it once; a restart after a healthy run doesn't hold again:

   ```bash
   shuttle daemon release                   # launches everything armed on this host
   shuttle dispatch pipeline/first-pass     # or: launch only this task, and keep the hold
   ```

5. Watch it launch on <http://127.0.0.1:4000/>, check `shuttle status --workers`, and open its terminal with `shuttle attach pipeline/first-pass`.

## Keep-alive

`shuttle daemon install` installs the OS supervisor (launchd on macOS, systemd `--user` on Linux) and prints the tmux respawn loop command on Linux hosts without a user systemd session. `make install-agent` builds the release first and calls the same verb; `shuttle daemon uninstall` / `make uninstall-agent` removes it.

The supervisor invokes the installed `shuttle` binary with `shuttle daemon start` (working directory `$HOME`), which reads the active release pointer in `~/.shuttle/repo` on each boot and raises the open-file limit to 8192 (`NumberOfFiles` / `LimitNOFILE`). `shuttle daemon install`, main-checkout `make restart`, and `bin/shuttle-deploy` update `~/.shuttle/repo`; builds never change it. `/api/v1/version` and `shuttle daemon status` report the booted `release_path`.

Because launchd and systemd user managers inherit a minimal environment, `shuttle daemon install` bakes these settings into the rendered unit (CLI flags beat `AGENT_*` env vars):

| Flag | Environment variable | Default & notes |
| --- | --- | --- |
| `--stores <list>` | `AGENT_STORES` | Empty — daemon reads editable `~/.config/shuttle/stores.json`. Setting it pins `SHUTTLE_STORES` and makes Stores read-only in Settings. |
| — | `SHUTTLE_STORES_FILE` | `~/.config/shuttle/stores.json` |
| `--path <PATH>` | `AGENT_PATH` | Captured from a scrubbed login shell (`-lic`/`-lc`) so the daemon finds `felt`, `shuttle`, and agent CLIs. |
| `--tmux-tmpdir <dir>` | `AGENT_TMUX_TMPDIR` | Captured from the login shell so daemon and interactive shells share one tmux server (`--tmux-tmpdir=` omits it). |
| — | `CODEX_HOME` | Preserved from the existing supervisor if set, else Codex's default. |
| `--log <file>` | `AGENT_LOG` | `~/Library/Logs/shuttle.log` (macOS), `~/.shuttle/shuttle.log` (Linux). Also exported as `SHUTTLE_LOG` for rotation. |
| `--ssh-auth-sock <path>` | `AGENT_SSH_AUTH_SOCK` | `~/.ssh/agent.sock` (macOS, avoiding launchd's bare Keychain agent), omitted on Linux when empty. |
| `--label <name>` | `AGENT_LABEL` | `io.shuttle.daemon` — change alongside `--port` only when supervising a second instance. |
| `--port <n>` | `AGENT_PORT` | Unset (binds `4000`). |

Preview any unit without installing via `--print` (or `--dry-run`), optionally with `--os Darwin|Linux`. Pass the same `--label` to `shuttle daemon uninstall` when removing a secondary instance.

### macOS (launchd)

`shuttle daemon install` renders `io.shuttle.daemon.plist.template` to `~/Library/LaunchAgents/io.shuttle.daemon.plist` with `RunAtLoad` and `KeepAlive`, stops any hand-started daemon, and loads the job. Logs go to `~/Library/Logs/shuttle.log`. Remember launchd cannot read `~/Documents`, `~/Desktop`, or `~/Downloads` ([Sharp edges](troubleshooting.md)).

### Linux (systemd user unit)

`shuttle daemon install` renders `io.shuttle.daemon.service.template` to `~/.config/systemd/user/shuttle-daemon.service` with `Restart=always`, `RestartSec=10`, and `KillMode=process` (so restarting the daemon never kills worker tmux servers in its cgroup), then enables and restarts it.

Enable linger once so the user manager survives logout and starts at boot:

```bash
loginctl enable-linger $(id -un)
```

Day-to-day: `systemctl --user status|restart shuttle-daemon`, `journalctl --user -u shuttle-daemon`, and `tail -f ~/.shuttle/shuttle.log`. `shuttle daemon install` refuses while the tmux respawn loop runs; stop it first with `tmux kill-session -t shuttle-daemon`.

### Cluster login recovery and Rex

On every Linux host, `scripts/bootstrap.sh` (or `bin/shuttle-login-install` on an existing deployment) installs `shuttle-ensure` in the Bash/Zsh login profile and records the owning login node in `~/.shuttle/owner-node` (`SHUTTLE_OWNER_NODE` overrides). Only the owner node may start `tailscaled` or the daemon supervisor, which prevents duplicate daemons where cluster login nodes share a home directory. To move ownership, stop the daemon and `tailscaled` on the old node, update `~/.shuttle/owner-node`, and log in on the new node.

On a Rex host, the dispatcher starts a missing Rex server on its poll tick. Daemon restarts preserve Rex sessions; stopping the Rex server (`rex server stop`) ends its sessions and lets the live daemon restore assigned workers on the next poll (used after `bin/rex-install` replaces `~/.local/bin/rex`).

### Log rotation

The daemon checks its log hourly and at startup: past **64 MiB**, it copies to `<file>.1` and truncates in place (preserving the inode held open by the supervisor). `bin/shuttle-launch` and systemd `ExecStartPre` move logs over the same size to `<file>.1` between daemon processes.

### Log level

Set `SHUTTLE_LOG_LEVEL` (default `info`; any Elixir `Logger` level) in the supervisor environment. `debug` logs every poll and HTTP request including POST bodies — use only while diagnosing load.

### Linux without systemd (tmux respawn loop)

Where no systemd user session exists (e.g., HPC login nodes or containers), `shuttle daemon install` refuses and prints the tmux respawn loop command. Both `install.sh` and `bootstrap.sh` place `shuttle-launch` at `~/.local/bin/shuttle-launch`:

```bash
~/.local/bin/shuttle-launch
```

- It runs the release that `~/.shuttle/repo` names, which both installers write. `SHUTTLE_DIR` counts only where that file is absent.
- Pass `--tmux` after upgrading to replace an existing tmux loop; otherwise `shuttle-launch` defers to an active systemd/launchd service if present.
- Unlike a supervisor unit, the loop inherits your shell environment; persist stores in `~/.config/shuttle/stores.json` ([Configuring stores](configuration.md#configuring-stores)).
- `shuttle daemon start` holds an atomic endpoint claim against duplicate launches. Rapid crashes (< 60s lifetime) back off exponentially from 2s to 300s.
- To restart onto the release selected in `~/.shuttle/repo` (`shuttle daemon select-release <path>`), kill the listening process and let the loop respawn it: `lsof -ti:4000 -sTCP:LISTEN | xargs kill`.

## Rex terminal backend

Set `"terminal": "rex"` in `~/.config/shuttle/host.json` (default `"tmux"`) and restart the daemon.

### Linux

Run `bin/rex-install` to place the verified Linux `rex` binary at `~/.local/bin/rex` (or set `SHUTTLE_REX_BIN`), with any `rex-net-*` helpers its archive holds beside it. On each poll, the dispatcher starts a detached Rex server listening on `unix://<data dir>/rex/server.sock` (mode `0700`, state in `<data dir>/rex/state`, `--restore=false`) if absent:

- **Default tailnet listener:** Shuttle passes `--extra-listen tailnet://:7297` (using the resolved Tailscale socket), admitting only Tailscale-identified callers and refusing loopback callers.
- **Embedded Tailscale:** setting `"rex_tailscale_hostname": "<label>"` in `host.json` starts Rex with `--tailscale --tailscale-hostname <label>` instead. Check `rex server status` (or `shuttle doctor`) and complete `rex server tailscale login` / tailnet machine approval until HTTPS is `available`. (For a live server, `rex server tailscale on --hostname <name>` enables it until restart.)
- **Fallback & recovery:** if `rex server start` fails with tailnet flags, Shuttle falls back to local-only so local workers still run, and later re-enables embedded Tailscale at runtime or restarts an idle server (`if_idle`) once `tailscaled` is ready.

Run `shuttle doctor` to inspect server reachability, version, and reported `rex_endpoint`. `shuttle remotes ls` and the Settings fleet section show the version each host's running server answers with, which stays the old one after `bin/rex-install` until that server stops.

#### Adding a host to the Rex app

Read `rex_endpoint` from `shuttle doctor`, `shuttle remotes ls`, or the Settings fleet section, then in the Rex app choose **Add Remote Host…**:

- `http://<host>.<tailnet>.ts.net:7297` — tailnet listener (default).
- `https://<name>.<tailnet>.ts.net` — embedded Tailscale (`rex_tailscale_hostname`).

(`https://<host>.<tailnet>.ts.net` without a port is the Shuttle daemon behind Tailscale Serve, not Rex.) Probe an endpoint from macOS with `rex -S <endpoint> whoami --json` or `rex hosts check`. If `:7297` refuses connections (`local_only`), wait for the idle restart or run `rex -S unix://<data dir>/rex/server.sock server stop` (ends live sessions so the next poll restarts Rex with the listener). On kernels without TCP `sock_diag`, use embedded Tailscale.

### macOS

Install the Rex app, grant **Rex Server** Full Disk Access in macOS Privacy & Security, and enable Remote Control in Rex settings so Shuttle can select sessions. The app and launchd own the server; Shuttle opens the app when absent.

### Endpoints and session lifetime

`SHUTTLE_REX_SERVER` overrides server selection in both daemon and CLI. Rex holds worker sessions independently of the daemon (`--restore=false` prevents bare-shell restoration; Shuttle resumes workers itself). `rex server stop` ends all sessions on that server. Claude Remote Control and Listen's Hark recorder also run in Rex blocks on Rex hosts (kept at the end of Rex's session list). See [Opening conversations](conversations.md) for attach behavior.

### Thread pages beside workers

Thread pages are on by default on Rex hosts: each live worker window splits `[chat | page]`, where the right pane runs a `rexweb shuttle` holder block showing `<base>/thread?f=<uid>@<host>&in=rex` (in RexWeb) or tappable local links with focus-in notification on iOS. Configure or disable via `"pages"` in `~/.config/shuttle/host.json` ([Thread pages in Rex](configuration.md#thread-pages-in-rex)); the daemon reloads the setting live without a restart. Hiding or ending a worker closes its page; manually closed pages stay closed until the worker's next launch.

## Terminal program status

Inside tmux, Claude and Pi hooks emit OSC 7501 working/blocked reports (disable with `SHUTTLE_PROGRAM_STATUS=off`). Shuttle enables tmux passthrough on worker panes (tmux 3.3+); for interactive panes, set `tmux set -g allow-passthrough on`. See [Terminal program status](../dev/event-stream.md#terminal-program-status).

## Claude Remote Control hosts

Configure `"remote_control"` in `~/.config/shuttle/host.json` to keep `claude remote-control` sessions running for claude.ai and mobile access (reloaded every 30s without restart):

```json
{"remote_control": [
  {"dir": "~/loom"},
  {"dir": "/path/to/science", "args": ["--permission-mode", "auto"]}
]}
```

Each folder must be absolute, unique, and already trusted by `claude` (run `claude` once interactively). Hosts run in `shuttle-remote-control-<hash>` terminal sessions (Rex blocks on Rex hosts, terminal-rooted tmux on tmux hosts), independent of boot quarantine, with exponential backoff (2s–300s) on short failures (< 60s). Inspect status with `shuttle daemon remote-control [--json]`.

## License

Both Go CLIs and the board UI are under the MIT license; `daemon/lib/` includes code derived from OpenAI's Symphony under Apache 2.0 (see [`NOTICE`](https://github.com/cailmdaley/felt/blob/main/NOTICE)).
