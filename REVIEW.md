# Code Review Guidelines

Review diffs for real failure modes in `felt`, `shuttle`, the Elixir daemon, and the board UI. Keep feedback concrete and grounded in the diff.

## Always Important

Flag any diff that introduces one of these failures:

- **Public-repo hygiene leaks** — personal hostnames, usernames, `/Users/...` paths, or private fleet names in shipped code, docs, skills, or Markdown outside tests and `testdata/`.
- **Architectural boundary violations** — `internal/felt*` importing or probing `shuttle` or `messaging`; `ui/src/pages/` importing workspace or board shell modules; the daemon shelling out to `git` or mutating fiber stores directly; `internal/` calling `os.Getenv`, `os.Getwd`, or `os/exec` directly instead of `*sysenv.Env`.
- **CLI↔daemon contract and fixture drift** — changes to `shuttle contract` without matching updates in `daemon/lib/shuttle/contract.ex`, or Go↔Elixir drift across `internal/shuttlecli/testdata/events_golden.jsonl`, `remotes.json` resolution, or `daemon/test/fixtures/tailnet_peers/`.
- **Host-ownership and lifecycle race regressions** — bypassing the strict `shuttle.host` gate, writing lifecycle frontmatter outside the CLI's locked writer, or worktree builds mutating the live `:4000` daemon or host-installed CLIs.
- **Test isolation breaches** — tests reading live OAuth credentials, touching `~/.config/shuttle`, or talking to `:4000` or live fleet hosts.
- **Plugin and hook regressions** — version drift between `claude-plugin/.claude-plugin/plugin.json` and `claude-plugin/.codex-plugin/plugin.json`, or hook scripts exiting non-zero when a binary is absent or older than expected.

## Evidence and Patterns

- Every Important finding must cite `file:line` and explain the concrete failure mechanism.
- When the same defect repeats across files, name the pattern once and list every occurrence in the diff.

## Skip

Do not spend review budget on:

- Lockfiles and generated fixtures: `go.sum`, `daemon/mix.lock`, `ui/package-lock.json`, `ui/harness/generated/`.
- Formatting, linting, type errors, and hygiene scans already enforced by CI: `gofmt`, `mix compile --warnings-as-errors`, `tsc`, `internal/feltcli/hygiene_test.go`.

## Nits

Naming, phrasing, and minor style suggestions are Nits. Label them clearly and cap Nits at **5 per review**.
