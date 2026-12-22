# Plugin integration and releasing

`claude-plugin/` holds the shared hook and skill sources:
- **Claude Code:** combined plugin from `claude-plugin/`.
- **Codex:** two independent plugins generated under `.agents/plugins/marketplace.json` — `felt` (hooks + manifest + `pluginHookBasenames` shims only; no Pi JS) and `felt-skills` (exposing `felt-skills:felt` and `felt-skills:shuttle`). Adapter-format version is independent of CLI release tags. When manually rolling back to a combined-plugin release, run `codex plugin remove felt-skills@cailmdaley-felt` first.
- **Pi:** loads the promoted generation directory (`package.json` + `extensions/pi/` + skills).
- **Antigravity (`agy`):** generated `antigravity/` plugin (`plugin.json`, `hooks.json`, `agy.sh`, `shuttle-bin.sh`, skills).

Running `felt setup <harness>` promotes one generation at `~/.felt/plugin-runtime/current` and brings every other harness that already carries felt onto it (`felt update` and Homebrew `post_install` do the same without opting in new harnesses). Binary-owned hook logic (`felt hook …`, `shuttle hook …`) updates with the CLIs; keep CLI hook interfaces backward-compatible with installed shell wrappers.

## Context handoff nudges

Pi and Codex emit a soft nudge at `min(window × 75%, 500k)` tokens and a hard nudge at `min(window × 88%, 750k)`; Claude Code (whose transcripts omit window size) fires at 300k and 400k tokens. Override via `SHUTTLE_HANDOFF_PCT`, `SHUTTLE_HANDOFF_TOKENS`, `SHUTTLE_HANDOFF_HARD_PCT`, `SHUTTLE_HANDOFF_HARD_TOKENS` (invalid values disable nudges fail-open).

- Each level fires once per session (claims stored under `~/.shuttle/handoff/`, override `SHUTTLE_HANDOFF_STATE_DIR`).
- `shuttle hook handoff` (no Node) reads the last 256 KiB of the transcript (expanding up to 16 MiB on Claude) and computes main-thread context tokens; Pi uses `getContextUsage()` and records `shuttle-handoff` entries.
- For Codex hook trust (`felt setup codex --trust-hooks`) and live App Server cutover after hook-bundle changes, see [Agents & Plugin](../agents.md#live-codex-sessions-during-a-hook-change).

## Plugin promotion

Every `felt setup` source enters one locked, journaled promotion transaction under `~/.felt/plugin-runtime/`:

1. Acquire remote ref into a disposable checkout (or read `--source` directly) and validate manifests, skills, hooks, `agy.sh`, and CLI contract parity (`felt setup validate --source <checkout>` checks without mutating).
2. Promote into `~/.felt/plugin-runtime/current` with external provenance at `.felt-generation.json` (source commit, Felt build identity, per-bundle SHA-256 digests — never copied into native plugin roots).
3. Ask each enabled native harness CLI to install/update from `current`, then verify the actually loaded native cache bytes against `.felt-generation.json` (forcing one reinstall if `plugin update` kept an old cache on an unchanged manifest version). Roll back on failure; retain the crash journal until reconciliation succeeds.

`TestCodexPluginPayloadClassificationGate` enforces exact file classification across hook, skills, and Pi-only payloads. Inspect installed state with `felt setup receipt --json` and host/daemon health with `shuttle doctor`.

## Versioning

Minor versions rise for new features (including breaking changes); patch versions carry fixes alone; major versions mark maintainer-declared eras. CI runs the Go, Elixir and board suites, the browser journeys, `govulncheck`, `mix_audit` and `npm audit --omit=dev` on every PR and every push to `main`. The release workflow publishes nothing until CI has passed on the tagged commit (`scripts/await-ci.sh`): it waits up to 90 minutes for a run still going, and stops when CI failed, was cancelled, or never ran there (CI runs on the last commit of each push to `main`). After a failure the code didn't cause, re-run CI's failed jobs, then the release workflow.

## Cutting a release

`scripts/release.sh <version>` verifies a clean `origin/main` checkout, bumps both plugin manifests (`claude-plugin/.claude-plugin/plugin.json` and `.codex-plugin/plugin.json`) in sync with the tag, commits, creates the annotated tag, and prints `git push origin main v<version>`.

Pushing the tag waits for CI on that commit, then runs GoReleaser and the native daemon release matrix:

- **Go CLIs:** `felt_<os>_<arch>.tar.gz` (`darwin`/`linux` × `amd64`/`arm64`), validated against manifest-version parity.
- **Daemon releases:** `shuttled_<os>_<arch>.tar.gz`. Linux legs build in `almalinux:8` (cached OTP pinned by `EL8_OTP_VERSION`), boot-test the release, and gate every ELF binary with `scripts/check-glibc-floor.sh` (`GLIBC_2.28` / `GLIBCXX_3.4.25` / `GCC_7.0.0`).
- **Atomic publication:** GoReleaser creates a draft release and defers the Homebrew Formula update (`brew install cailmdaley/tap/felt`) until all eight archives upload and verify.
- **Consumer verification:**

```bash
PROBE_ROOT="$(mktemp -d)"
HOME="$PROBE_ROOT/felt-home" PATH=/usr/bin:/bin \
  FELT_INSTALL_DIR="$PROBE_ROOT/cli" FELT_VERSION=2.1.0 SHUTTLE_DAEMON=1 \
  SHUTTLE_HOME="$PROBE_ROOT/shuttle" sh ./install.sh
"$PROBE_ROOT/cli/felt" --version
SHUTTLE_RELEASE="$PROBE_ROOT/shuttle" "$PROBE_ROOT/cli/shuttle" version
```

`install.sh` verifies both CLIs and boots the bundled BEAM via `shuttled eval 'Application.load(:shuttle); IO.puts(Application.spec(:shuttle, :vsn))'` before replacing an install; `shuttle version` reads the release version via `shuttled version`. For a clean-container source bootstrap check, see [the stranger test](layout.md#the-stranger-test-bootstrap-in-a-clean-container).

**Release candidates:** any `X.Y.Z-<suffix>` tag marks a GitHub prerelease (`releases/latest`, `install.sh`, `felt update`, and Homebrew all skip it; testers opt in with `FELT_VERSION`, see [Pin a release](../shuttle/installation.md#pin-a-release)).
