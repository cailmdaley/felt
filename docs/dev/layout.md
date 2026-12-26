# Codebase layout and tests

## Codebase layout

```text
felt/
├── README.md                public front door
├── AGENTS.md                contributor invariants and daily loop (CLAUDE.md links here)
├── CONTRIBUTING.md          contribution guide
├── LICENSE / LICENSE-APACHE / NOTICE
├── Makefile                 builds, tests, and daemon lifecycle from the repo root
├── install.sh               public release-binary installer
├── cmd/
│   ├── felt/main.go         felt CLI entrypoint
│   └── shuttle/main.go      shuttle CLI entrypoint
├── internal/
│   ├── feltcli/             felt command tree
│   ├── feltsetup/           felt setup, update and uninstall
│   ├── shuttlecli/          shuttle command tree
│   ├── daemonclient/        the CLI's HTTP client for the daemon, and its listener owner check
│   ├── felt/                fiber storage, parsing, and generic frontmatter
│   ├── shuttle/             Shuttle schema, registry, and orchestration
│   ├── harness/             each harness's facts and transcript roots (docs/dev/harnesses.md)
│   ├── quota/               subscription headroom: Claude Max, Antigravity, Copilot
│   ├── messaging/           Shuttle session and message transport
│   └── tailnetdial/         Tailscale LocalAPI dialer, proxy grammar, and StrictModes checks
├── go.mod  go.sum           Go module
├── daemon/                  shuttle's Elixir/OTP Mix project
│   ├── mix.exs  mix.lock  .formatter.exs
│   ├── lib/                 dispatcher, poller, and HTTP API
│   ├── config/              environment configuration
│   ├── priv/                daemon assets
│   ├── rel/                 release environment template
│   ├── share/               launchd and systemd templates
│   └── test/                daemon tests and shared parity fixtures
├── bin/                     tracked operator and deploy helpers
│   └── rel/                 built daemon release (gitignored)
├── ui/                      TypeScript board; npm run build produces ui/dist
│   ├── src/sdk/             the Shuttle primitives, served as /sdk/shuttle-sdk.js
│   ├── src/widgets/         what phone widgets show, served as /sdk/shuttle-widgets.js
│   ├── src/drawn/           a page draws itself for a phone widget, served as /sdk/drawn-runtime.js
│   ├── src/board/views/     the board's registered views (BoardViewPlugin)
│   ├── src/board/workspace/change/  Git change reader, validation, and review controls
│   ├── src/map/render/      Three.js theme, texture, and material builders (main thread only)
│   ├── src/pages/           the pages: one view per address (/thread), no workspace
│   ├── src/phone/           browser microphone, PCM worklet, relay, and audio session
│   ├── harness/             offline visual-verification harnesses
│   └── e2e/                 document workspace browser suite
├── claude-plugin/           Claude Code, Codex and Antigravity plugin payload
├── scripts/                 bootstrap, release, and verification tooling
└── docs/                    documentation, artwork, and mkdocs.yml
```

`daemon/deps/` and `daemon/_build/` are Mix-managed and gitignored.
The `shuttle` Go CLI manages the Mix daemon release and its BEAM launcher.
Run root Make targets for the daily loop; run direct Mix commands inside `daemon/`.
`make build` builds both CLIs, the UI, and the daemon; `make ui` builds just the board;
`make build SKIP_UI=1` leaves the bundle to whatever put it there.
The documentation builds from the root with `mkdocs build -f docs/mkdocs.yml`.
`daemon/lib/shuttle/terminal/` holds the tmux and Rex backends; `terminal.ex` owns shared worker policy and `rex.ex` wraps the Rex CLI.

The board harness mounts the real board against a mocked daemon.
Run `npm run harness:board` inside `ui/` to build a self-contained bundle in
`ui/harness-board-dist/`. It opens over `file://` without a running daemon.
With `?page=thread&f=<uid>@<host>` the same bundle mounts the thread page
instead of the board (add `&in=rex` to post `go` on a click); the query strings
are listed at the top of `ui/harness/harness-board.ts`.

## Tests

To add a test, read [Writing tests](testing.md) first: it maps each contract
to its test files and covers fixtures, properties and the guards. The suites
run in four tiers:

| Tier | Commands | When |
|---|---|---|
| the suites | `go test ./...`, `make mix-test`, `(cd ui && npm test)` | every change |
| full | `make test`, then `make test-linux` or `make test-colab` (CI's Ubuntu) | before pushing; CI |
| browser | `(cd ui && npm run e2e)` | changes to anything the board draws; CI, as the Journeys job |
| opt-in | real harness smoke, `scripts/test-bootstrap.sh`, `integration`-tagged tests | when touching what they cover |

```bash
make test                  # go test ./... + mix test + the board suite + the plugin hooks + the bootstrap shims
go test ./...              # Go (felt and shuttle CLIs)
make test-linux            # the Go suite in a Linux container, as CI runs it
make test-colab            # CI's core Linux test suites on an ephemeral Colab VM (COLAB_SUITE=go|elixir|ui|e2e|all|shell)
make mix-test              # full Elixir suite; shells both CLIs on PATH, so `make cli-install` first
(cd daemon && mix test --only focus)  # tagged subset
(cd ui && npm test)        # the board suite; vitest, once, under
                           # TZ=America/Los_Angeles
(cd ui && npm run e2e)     # builds the file:// harness and runs every browser journey on a headless Chrome
make plugin-hooks-test     # shell shims, Pi adapter, handoff policy and transcript pipe tests
bash scripts/test-plugin-hooks.sh  # the shell hook shims, HOME and PATH sandboxed
node extensions/pi/real-handoff.mjs  # opt-in real Pi engine; isolated synthetic provider, no credentials
bash scripts/test-bootstrap.sh     # bootstrap.sh's login PATH and fail-fast checks, HOME sandboxed

# Opt-in real harness smoke. Opens real Claude/Codex/Pi CLIs in tmux,
# sends no prompt, captures the idle pane, then kills the smoke sessions.
(cd daemon && SHUTTLE_REAL_HARNESS_SMOKE=1 mix test --only integration test/shuttle/real_harness_smoke_test.exs)
```

`scripts/test-colab.sh` (and `make test-colab`) runs CI's core Linux test suites (`go`, `elixir`, `ui`, `e2e`, `all`, or `shell`) on an ephemeral `--high-mem` Linux Google Colab VM via `google-colab-cli` (`colab`). It syncs the current working tree (uncommitted changes included, without credentials or build caches), provisions CI-matching toolchains, runs tests as a non-root `tester` user, and stops the VM on exit; pass `--keep` (or `COLAB_FLAGS="--keep --session felt-ci"`) to reuse a warm VM across runs. Through Make, use `COLAB_SUITE=... COLAB_ARGS="..."` (`COLAB_ARGS` is shell-split by Make, so pass complex regexes directly to `scripts/test-colab.sh`).

**The board suite runs once, under one pinned zone.** `npm test` pins
TZ=America/Los_Angeles, a negative-offset DST zone, so view code that defaults
to the host zone renders deterministically and away from UTC. Zone coverage
does not come from the pin: every zone-dependent computation lives in
`ui/src/sdk/civilDay.ts` and takes its zone as a parameter,
`civilDay.properties.test.ts` checks its laws across the IANA zone database,
and `ui/test/zoneReads.test.ts` fails on a local-zone `Date` read anywhere
else.
CI runs `npm test`, then type-checks and builds the bundle with
`npm run build`.

### Browser checks

The e2e suites and the `themeScope` test launch a headless Chrome of their own through `ui/e2e/browser.mjs`, never the shared browser: a browser other lanes are driving serialises their work behind ours and skews every timing the suites measure.
It keeps sandboxed report frames in the page's process (`--disable-features=IsolateSandboxedIframes`), because an out-of-process frame receives input by the compositor's last hit-test map, and a click on a sheet that opened over a report in the same moment would land in the report.

The shared browser serves agent-browser lanes. `bin/shared-browser` supports `start`, `endpoint`, `status`, `stop`, and `reap [minutes]`; its logic lives in `ui/e2e/sharedBrowser.mjs`, and `SHARED_BROWSER_PORT` chooses its port (9333 by default).
The browser it owns is the one whose processes carry its exact `--user-data-dir`, `$XDG_STATE_HOME/shared-browser/profile-<port>` (by default under `~/.local/state`).
It never records a PID and never signals a process without that argument, so another browser on a similar port, or with the same port and another profile, is left alone.
It hands out an endpoint only when the browser answering on the port is the one its own launch logged to `browser-<port>.log`; a port held by another browser is an error.

`start` and `endpoint` launch the browser when it is not running and refresh its idle clock; `status` reports `running`, `unresponsive` (alive but not answering CDP), `orphaned` (helpers whose browser process died) or `stopped`, with the PID, endpoint, process count, and RSS.
A browser that does not answer is reported, never killed: `stop` is the only way to end it.
`reap` stops a browser nobody has asked for in 120 minutes, whatever tabs lanes left open in it; `SHARED_BROWSER_IDLE_MINUTES` changes that threshold.
`start` and `endpoint` leave one detached watcher per port that runs `reap` every five minutes and exits with the browser, so an abandoned browser does not stay resident; a lane that outlives the threshold asks for the endpoint again.
`reap` also clears orphaned helpers and leaves an unresponsive browser alone.
`start`, `endpoint`, `stop`, and `reap` serialise on an `flock` taken through `perl`, which the OS releases when its holder dies.
Both it and the e2e suites find their browser in Puppeteer's Chrome for Testing cache, a Chrome for Testing install, Playwright's cache for the revision `playwright-core` pins (honouring `PLAYWRIGHT_BROWSERS_PATH`, including `0`), `CHROME_PATH`, then system Chrome or Chromium; Playwright's headless-shell builds are not used.
It stays headless and muted, with `--use-mock-keychain` and `--password-store=basic`, so it never touches the login keychain.

Give every browser lane a unique `LANE` name so it gets a pinned tab in the shared Chrome instead of launching another browser:

```bash
LANE=tests-browser-1
agent-browser --session "$LANE" connect "$(bin/shared-browser endpoint)"
agent-browser --session "$LANE" --pin-tab tab new
agent-browser --session "$LANE" open "file://$PWD/ui/harness-board-dist/index.html"
agent-browser --session "$LANE" tab close
agent-browser --session "$LANE" close
```

The board e2e suite uses a fixed clock, Europe/Paris time, and a mocked daemon; it never operates real fibers.

`cd ui && npm run perf:typing` runs only the headless WebKit typing probe against the file harness. Pair it with before/after measurements on the target host for performance work.
Install its browser with `npx playwright-core install webkit` from `ui/` first.
The probe stages 406 cards across ten hosts and measures each keydown through the task after the next rendering turn in bar Find.
Results go to `/tmp/shuttle-typing.json` (`TYPING_OUTPUT` overrides it), with `shuttle-typing*.png` screenshots in `/tmp/`.
Run it alone on a shared machine.
The ordinary Vitest suite holds the same input-path contracts without a browser.

### The stranger test: bootstrap in a clean container

`scripts/linux-container-acceptance.sh` checks that a stranger with a fresh
Linux account can go from a clone to a running daemon with
`scripts/bootstrap.sh` alone. It runs as root inside a disposable
`elixir:1.19` (Debian) container with the checkout mounted read-only at
`/src`: it installs the prerequisites a stranger would (tmux, git, jq, curl,
Node, npm, and the Go toolchain `go.mod` pins), creates an unprivileged user
with no systemd, clones `/src` as that user, and runs `bootstrap.sh --dry-run`
and then the full bootstrap. It passes when both Go CLIs are installed and run,
the release is built, `~/.shuttle/repo` names the clone, `shuttle-launch` is
installed, the tmux respawn loop is up, and `/api/v1/version` answers with a
healthy contract (`contract.ok`, expected equal to observed):

```bash
docker run --rm -v "$PWD:/src:ro" elixir:1.19 bash /src/scripts/linux-container-acceptance.sh
```

It prints `ACCEPTANCE-PASS`, or `ACCEPTANCE-FAIL: <step>` and exits 1. It
downloads packages and builds everything from scratch, so it takes minutes and
is not part of `make test` or CI; run it when changing `bootstrap.sh`,
`install-agent`, `shuttle-launch` or the build's prerequisites.

### Real harness smoke

The real harness smoke is deliberately outside ordinary `mix test`. It uses
tmux session names like `shuttle-harness-smoke-<harness>-<unique>`, records
captures under `daemon/_build/test/shuttle_harness_smoke/`, and requires the
harness wrappers to be available in `bash -l`.

### Harness authentication and test isolation

Ordinary tests use fake harness processes, sockets, and transcripts. They must
not launch an installed harness, run its setup against the operator's home, or
inherit authentication from the calling session. A temporary working directory
or `CLAUDE_CONFIG_DIR` alone does not isolate authentication.

Never copy, hardlink, or symlink live OAuth credentials into a test config.
A separate file still holds the same refresh token: a test process can rotate
or invalidate authentication used by the operator's sessions. Do not copy
account configuration, MCP credentials, or credential backups either. Fixtures
use a fresh home and config with synthetic data and a controlled environment;
they must not fall back to installed harness executables.

Production code under `internal/` reads the process — environment variables,
home and working directory, executable lookup, child processes, standard
streams — only through a `*sysenv.Env` (`internal/sysenv`) handed down from
the command's entry point; `cmd/felt` and `cmd/shuttle` build it from the live
process, and each invocation gets a fresh command tree. A test builds an
isolated env instead (`sysenv.New`, or `sysenvtest.FromProcess` plus
`sysenvtest.FakeCommand` for fake executables on its own PATH), so tests run
with `t.Parallel()` and none mutates process state. `internal/sysenv`'s
`TestProductionReadsTheProcessOnlyThroughEnv` fails on a direct read outside
the seam; its allowlist names each deliberate exception and why.

The unit-test binaries of the felt CLI, its setup commands and the shuttle CLI
each run behind a `TestMain` fence (`testmain_test.go` in `internal/feltcli`,
`internal/feltsetup` and `internal/shuttlecli`), and each package's `testEnv(t)`
carries the same fence as a per-test env. The two felt packages fence their home,
cache, and config paths; the shuttle CLI fences its home, Shuttle config files, host
identity, and daemon URL. A test never reaches the machine's live daemon or its
fleet; one that needs a daemon starts an `httptest` server and points its
env's `SHUTTLE_DAEMON_URL` at it.

Real harness smoke is an explicit integration operation against the operator's
runtime. Even starting an idle CLI or running plugin setup can initialize or
refresh authentication. For authenticated messaging acceptance, use an
operator-started disposable receiver in its normal authenticated runtime, or
independently provisioned test authentication. Send through its registered
endpoint without duplicating its credential store or starting a second writer
for the same conversation. Do not automate login, logout, token refresh, or
credential restoration as test recovery.

If authentication fails, stop live probes and preserve evidence. Distinguish
file metadata and token-presence observations from auth-status output and model
errors; record observation times without recording secrets. An observation
after startup does not establish the state before the test. Keep authenticated
reply and active approval acceptance unverified until those checks actually
pass; a synthetic API-error response is not model-response evidence.
