# felt + shuttle — Contributor & Operator Notes

One repo, four artifacts:

- **felt CLI** (`cmd/felt`, Go) — memory and notes as Markdown fibers. Preserves
  unknown frontmatter, including `shuttle:` blocks, and knows nothing about Shuttle.
- **shuttle CLI** (`cmd/shuttle`, Go) — orchestration built on felt: Shuttle's
  schema, host and fleet configuration, lifecycle, messaging, resolved views.
- **shuttle daemon** (`daemon/`, Elixir/OTP release) — the dispatcher. Polls the
  fiber tree, launches and watches terminal workers, serves the `:4000` API.
  Shells out to `felt` and `shuttle`; never imports them.
- **board UI** (`ui/`, TypeScript) — Desk kanban, Channels, settings sheet and
  standalone pages, served by the daemon at `http://127.0.0.1:4000/`.

Fibers are Git-synchronized documents; execution is host-owned. Before
`felt sync`, commit every dirty fiber change in the store (other sessions' and
the daemon's included); publish with `felt sync --push`.

## Where depth lives

| Looking for | Read |
|---|---|
| Architecture, stores/views, the `shuttle:` block, host-boundary sharp edges | [`docs/dev/architecture.md`](docs/dev/architecture.md) |
| Make targets, restarts, deploy ritual, remote deploy, UI bundle | [`docs/dev/build-and-deploy.md`](docs/dev/build-and-deploy.md) |
| Poller eligibility, stores vs picker projects, prompts | [`docs/dev/dispatch.md`](docs/dev/dispatch.md) |
| Harness adapters and their probed facts | [`docs/dev/harnesses.md`](docs/dev/harnesses.md) |
| CLI and daemon surface, symptom debugging | [`docs/dev/operating.md`](docs/dev/operating.md) |
| Event stream and ledgers | [`docs/dev/event-stream.md`](docs/dev/event-stream.md) |
| Transcript search backends | [`docs/dev/transcript-search.md`](docs/dev/transcript-search.md) |
| Inbox entries and delivery | [`docs/dev/inbox.md`](docs/dev/inbox.md) |
| Releases and the plugin | [`docs/dev/releasing.md`](docs/dev/releasing.md) |
| Codebase layout, suites, headless browser recipe | [`docs/dev/layout.md`](docs/dev/layout.md) |
| Board elements, navigation, UI SDK | [`elements.md`](docs/dev/elements.md), [`navigation.md`](docs/dev/navigation.md), [`ui-sdk.md`](docs/dev/ui-sdk.md) |
| Phone widgets: the scenes, the map without a GPU, a page as a drawing | [`docs/dev/widgets.md`](docs/dev/widgets.md) |
| Writing a test: tiers, fixtures, suite slot, CI | [`docs/dev/testing.md`](docs/dev/testing.md) |
| Running a change to look at it | [`.agents/skills/verify/SKILL.md`](.agents/skills/verify/SKILL.md) |
| Installing, keep-alive, Rex, Remote Control | [`docs/shuttle/installation.md`](docs/shuttle/installation.md) |
| Stores, agents, host classes, remotes, store fast-forward | [`docs/shuttle/configuration.md`](docs/shuttle/configuration.md) |
| Lifecycle, kinds, boot quarantine | [`docs/shuttle/lifecycle.md`](docs/shuttle/lifecycle.md) |
| macOS TCC and other sharp edges | [`docs/shuttle/troubleshooting.md`](docs/shuttle/troubleshooting.md) |
| Fiber model, frontmatter, roles | [`docs/concepts/`](docs/concepts/) |
| CLI verbs, HTTP API | [`docs/reference/cli.md`](docs/reference/cli.md), [`docs/reference/api.md`](docs/reference/api.md) |

For daemon Elixir changes, read `felt show practices/elixir`.

## Invariants

- **felt never depends on shuttle.** felt treats `shuttle:` as opaque
  frontmatter; a test fails if felt packages import shuttle or messaging
  packages. The daemon shells `felt` for content and `shuttle` for
  Shuttle-owned operations and resolved reads.
- **Dispatch has two explicit gates.** A fiber is Shuttle-managed iff it has a
  `shuttle:` block; it dispatches iff `status: active` and the boot quarantine
  isn't holding fresh work. No `enabled` flag, no tag predicate.
- **`shuttle.host` is strict.** A daemon dispatches a block iff
  `block.host == own_host_id` (`SHUTTLE_HOST`, then `~/.shuttle/host`, then the
  normalized hostname; frozen at boot). An absent host is unowned and runs
  nowhere. `shuttle arm` stamps the host and requires `--project-dir`.
- **Lifecycle writes are serialized with polling** through the CLI's locked
  writer, and `shuttle contract` must match `daemon/lib/shuttle/contract.ex` or
  the daemon holds at boot.
- **Host-local content and control route through the owner daemon**
  (`Shuttle.OriginRouter`, each row's `origin`); synchronized notes such as
  role charters are read and edited locally. The daemon never commits, pushes,
  rebases or resets stores.
- **The terminal backend owns workers** (`tmux` or `rex`); daemon restarts and
  CLI installs preserve them.
- **The shuttle CLI owns the agent registry** (embedded builtins layered with
  `~/.config/shuttle/agents.json`); the daemon has none and asks the CLI.
- **Remotes come from the tailnet plus `~/.config/shuttle/remotes.json`**, merged
  by one resolver kept in parity between daemon and CLI by shared fixtures.
  Nothing about hosts is baked into a build.
- **No personal hostname or path in the published surface** —
  `internal/feltcli/hygiene_test.go` scans code, `ui/`, docs and every `.md`.
  Host-specific details live in fibers.
- **Kinds are `oneshot` and `standing`.** A constitution at rest is
  `status: open` + `horizon: stashed`. "Role" names only an identity under
  `roles/`, never a kind.

## The daily loop

```bash
make build                 # both Go CLIs + UI + daemon release (SKIP_UI=1 to skip the UI)
make cli / make cli-install
make restart               # main checkout only: rebuild and cycle the daemon
make status / make logs
```

- Daemon `.ex` edits need `make restart`; Go CLI edits need `make cli`.
- `ui/` edits need `cd ui && npm test`, `npx tsc --noEmit -p .`,
  `go test ./internal/feltcli -run Hygiene`, and a look through
  `npm run harness:board` (mocked daemon over `file://`). Plugin edits also run
  `claude plugin test claude-plugin`.
- **Worktree builds never touch the host daemon.** Deploy a worktree's commit
  with `bin/shuttle-deploy --hosts local --ref <commit>`.
- **Full suites only through their make target** (`make go-test`, `mix-test`,
  `js-test`, `test-linux`), which queue on the machine's suite slot; targeted
  tests run freely. macOS isn't CI's platform: run `make test-linux` before
  pushing shell or OS-facing Go.
- **An agent's browser never opens the live board at `:4000`** — it would take
  the human's voice target and Rex focus. Use the harness.
- Screenshots for the public repo come from the harness, or are checked pixel by
  pixel for private fibers, paths and PII.
- A boot quarantine held after a crash loop is the human's to release: ask
  before `shuttle daemon release`.

## Landing changes

No PRs, no long-lived branches: each lane commits, runs the tests its change
touches (and runs the change itself), rebases onto `origin/main`, pushes `main`
linearly, and deploys with `bin/shuttle-deploy` to the hosts it affects — UI to
the hubs whose board is opened, daemon or CLI fleet-wide — then reports the
SHA and hosts. CI is feedback, not a gate; don't wait for it. A host needing
the human's MFA is reported and skipped. A new test goes through a product
entry point or is a property, differential or named regression; a flaky test
is fixed or deleted. Screenshots that would go in a PR go to the human with
`shuttle send-file` and into the fiber.

MIT, except `daemon/lib/` code derived from OpenAI's Symphony (Apache 2.0, see
`NOTICE`). Contributing: `CONTRIBUTING.md`.
