# Building and deploying

The developer build and fleet-deploy workflow. For end-user installation and keep-alive supervisors, see [Installation reference](../shuttle/installation.md).

## Build targets

```text
make build [SKIP_UI=1]                         # Go CLIs + UI + daemon release
make cli / cli-install                         # build or install felt + shuttle → ~/.local/bin
make ui / daemon [SKIP_CLI=1]                  # UI bundle or Mix release → bin/rel-built
make test                                      # go-test + mix-test + js-test + plugin-hooks-test + bootstrap-test
make go-test / mix-test / js-test / plugin-hooks-test / bootstrap-test
make lint-personal                             # hygiene check: no personal host/account names
make restart / all                             # main checkout: rebuild, select, cycle (worktree: build only)
make start / stop / logs / status / clean
make install / install-agent / uninstall-agent
```

`make ui` and `make daemon` serialize on `scripts/build-lock.sh` (`bin/.build.lock`, auto-breaking dead PIDs). `npm ci` is gated on `ui/node_modules/.npm-ci-stamp` so `vite build` skips `npm ci` when `ui/package-lock.json` is unchanged.

**Release selection and lifecycle:**
- `make daemon` builds an immutable `bin/rel.generation-*` release and atomically updates `bin/rel-built`. **Builds never select a release, install CLIs, or touch the running host daemon.**
- `scripts/build-daemon-release.sh <out>` is the one Mix recipe: `make daemon`, `scripts/build-linux-release.sh` and the release workflow all run it.
- Supervisors (launchd, systemd, tmux respawn loop) invoke `shuttle daemon start`, which reads `~/.shuttle/repo` (`SHUTTLE_RELEASE` overrides for direct CLI calls). `/api/v1/version` and `shuttle daemon status` report the booted `release_path`.
- `make restart` selects and cycles only from the main checkout; linked worktrees only build (`bin/shuttle-deploy --hosts local --ref <commit>` deploys a worktree commit).
- Cycle a supervised daemon via `launchctl kickstart -k gui/$(id -u)/io.shuttle.daemon` (macOS), `systemctl --user restart shuttle-daemon` (Linux), or `lsof -ti:4000 -sTCP:LISTEN | xargs kill` (tmux respawn loop). Workers live in tmux/Rex and survive daemon restarts.

### The CLI/daemon contract

`shuttle contract` prints the integer contract level checked against `daemon/lib/shuttle/contract.ex` at boot; any mismatch holds fresh dispatch and reports skew on `/api/v1/version`. Run `make cli-install` before `make mix-test` after changing either side. Locked CLI writers (`conclude-run`, `patch-document`) verify ownership/SHA-256 under the fiber lock, and `shuttle scan-changes` streams incremental fiber metadata indexes as opaque bytes to the daemon.

### The release's runtime stays out of workers and builds

A booted Mix release prepends its ERTS to `PATH` and sets `ROOTDIR`, `BINDIR`, `PROGNAME`, `EMU`, and `RELEASE_*`. Every worker/resume run script and every `make` Mix target strips release `PATH` entries and unsets those variables so workers and Mix builds never resolve the daemon's ERTS.

## Deploying

`bin/shuttle-deploy` deploys source checkouts across remotes in `~/.config/shuttle/remotes.json` that declare a `"checkout"` path (use `--hosts local,hub-a` for a subset, `--ref <commit|tag>` to pin a revision, `--no-push` to skip pushing). Every invocation resolves `--ref` (default `HEAD`) to a full commit, verifies remote targets are reachable from `origin`, and checks out a detached worktree under `<main-worktree>.deploy/<commit>`. A daemon already serving that exact commit and root coalesces cleanly.

### Reaching a remote: its daemon over the tailnet, or ssh

- **Tailnet daemon deploy (default when remote has `url`):** uploads the stage tarball and framed bootstrap to `POST /api/v1/deploy/runs` (`~/.shuttle/deploy/runs/<id>`), running `scripts/deploy-run.sh` detached from the daemon so it survives the daemon cycle without SSH or MFA. `scripts/deploy-relay/main.go` streams output and heartbeats (lease `SHUTTLE_DEPLOY_TAILNET_LEASE_SECONDS`, default 300s).
- **SSH deploy (`--ssh` or `--ssh=<host>`):** used for first install, a down daemon, or a remote with no `url`. For `"auth": "interactive"` hosts (2FA/short-lived certs), `--handshake` establishes a `ControlMaster` before the `BatchMode=yes` transaction. `bin/shuttle-deploy --list` shows each host's transport.

### Transaction ownership and diagnostics

- **Locks & concurrency:** `~/.shuttle/deploy.lock` serializes each host (bounded by `SHUTTLE_DEPLOY_LOCK_TIMEOUT_SECONDS`, default 3600s) via compiled `scripts/deploy-lock/main.go`; per-commit leases live at `~/.shuttle/deploy/leases/<commit>.lock`. Different hosts deploy concurrently after staging. Never delete lock files manually.
- **Liveness & cancellation:** observer EOF/signals or missed heartbeats (`SHUTTLE_DEPLOY_HEARTBEAT_LEASE_SECONDS`, default 60s) terminate the transaction group, except during the protected activation/readiness/release window; hard bound `SHUTTLE_DEPLOY_DEADLINE` (default 2h).
- **Logs:** each target atomically writes `~/.shuttle/deploy/last-run.log`.

### Release verification and retention

Per-host deploy sequence under the host lock and tree lease:

1. Prepare detached `<main-worktree>.deploy/<commit>` (seeding `daemon/{deps,_build}` and `ui/node_modules` from the previous live tree when building locally; unpacking shipped artifacts otherwise).
2. Run pin-only supervisor migration (stripping `SHUTTLE_RELEASE` and checkout-bound cwd while preserving all other env/unit settings) and atomically select the release before cycling the active supervisor or live tmux loop.
3. Poll `/api/v1/version` (`SHUTTLE_DEPLOY_READY_TIMEOUT_SECONDS`, default 900s) until `git_short_sha`, `booted_at`, `release_path`, `ready: true`, `contract.ok: true`, and `reconciliation_hold: null` match.
4. Release quarantine via `POST /api/v1/quarantine/release` with `expected: {incarnation, release_path}` and record `~/.shuttle/deploy/previous`.
5. Fast-forward the clean regular checkout if possible, reconcile installed [harness plugins](#harness-plugins), bring an installed [Rex plugin](#rex-plugin) along, and prune obsolete deploy worktrees and `bin/rel.generation-*` directories (retaining current, previous, running, and `pi list`-referenced roots).

### Harness plugins

After activation and checkout refresh, `bin/shuttle-deploy` reads `felt setup receipt --json` (schema 2: `harnesses[]` + `bundles[]`) and runs `felt setup <harness> --source <checkout>` only for harnesses that already carry felt (`claude`, `codex`, `pi`, `antigravity`) when the receipt does not match the deployed clean `HEAD`. Uninstalled harnesses are never auto-installed; an `unknown` inspection or unhealthy post-setup receipt fails the host with its component repair command. See [Agents & Plugin](../agents.md) and [Plugin promotion](releasing.md#plugin-promotion) for cache digests and Codex hook cutover notes.

### Rex plugin

A host whose Rex config holds the plugin `shuttle rex-setup` installed gets the deployed `daemon/share/rex/shuttle.lua`, and a running Rex reads it with `rex config reload`, which ends no session. A linked plugin, or one whose bytes no commit holds, stays as it is, and the deploy says so.

### The Rex title helper

On macOS, `make cli-install` builds `scripts/shuttle-rex-title.c` into `~/.local/bin/shuttle-rex-title` once (preserving its ad-hoc Accessibility grant across deploys). To replace it, delete the binary and re-grant Accessibility.

### What is built where

The deploy host builds locally with `make build`. For Linux `x86_64` remotes with glibc ≥ 2.28, `scripts/build-linux-release.sh` builds artifacts once per deploy run and ships them:

| Artifact | Built | Runs on |
| --- | --- | --- |
| `felt`, `shuttle` | `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build` | Any Linux `x86_64` |
| Daemon release (`rel.tar.gz`) | `mix release` in cached `almalinux:8` container (static OpenSSL, `scripts/check-glibc-floor.sh` gated) | Linux `x86_64`, glibc ≥ 2.28 |
| `ui/dist` | `make ui` on deploy host | All platforms |

Remotes on other platforms, older glibc, or without a container runtime build locally (still requiring Go/Git/Python 3 on shipped hosts for the lock helper).

### The bundle on a host that does not build it

Set `"build_ui": false` in `remotes.json` on a locally-built remote (e.g., an HPC login node with slow network home I/O) to ship the deploy host's `ui/dist` before running `make build SKIP_UI=1` (order matters: `make daemon` embeds `ui/dist` into `priv/ui/dist`). Set `"build_wrap"` (e.g., `"srun -p serial --cpus-per-task=8 --mem=16G --time=00:45:00"`) to wrap only the compilation step inside a scheduler (`srun` gets `--immediate=900` by default).

## Plugin maintenance and authentication

Claude Code and Codex plugin manifests live under `claude-plugin/`. Keep their versions synchronized (`make test` / CI checks parity); see [Releasing](releasing.md) for cutting tagged releases.
