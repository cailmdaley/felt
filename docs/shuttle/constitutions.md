# Writing a constitution

A constitution specifies a **desired state**, not a plan: you define what "done" looks like; the worker chooses the steps.

## 1. Create the fiber

```bash
felt add pipeline/covariance-loader "Rewrite the covariance loader" -t constitution
```

The `constitution` tag is for browsing only (`felt ls -t constitution`); dispatch reads only the `shuttle:` block. Nest the slug under its natural parent ([Organizing](../concepts/organizing.md)).

## 2. Write the spec

- **Lede** (heading-less opening paragraph): what this is, why now, where it sits, with `[[wikilinks]]`.
- **`## Desired State`** (the one required heading): checkable done-conditions, quality bar, and explicit non-goals.
- **Earned sections only:** named for what they hold ("Touch points", "Considered alternatives"), not generic "Context". Keep worker mechanics out of the spec (the shuttle skill carries those).

```markdown
The loader rebuilds the full covariance on every call, dominating the
[[pipeline/mcmc-driver]] inner loop.

## Desired State

`load_covariance()` returns in under 50 ms warm on the fiducial binning.
The cache key includes the binning scheme and survey mask hash.
`pytest tests/test_covariance.py` passes, including the two skipped cache tests.

Not in scope: the Gaussian-approximation path ([[pipeline/gauss-cov]]).
```

### The `## Status` handoff

Owned by the *worker* (rewritten every session, never appended): what landed, where it got stuck, and what the next session needs on arrival.

### The kanban headline

`outcome:` is one or two sentences rewritten each session — where work stands and what the reader does next (lead with `Blocked: …` when blocked).

### Optional: `tapestry.html`

Living visual index to sub-fibers, figures, and findings, embedded with `:::{embed} tapestry.html :::` (existing `report.html` companions also work). Code-shaped work whose story is commits + outcome needs none.

## 3. Arm the dispatch contract

```bash
shuttle arm pipeline/covariance-loader --project-dir "$PWD" --agent claude-opus
```

`shuttle arm` writes a schema-validated `shuttle:` block and sets `status: active` (`--draft` leaves it `status: open` in Drafts). Update fields later with `shuttle set <fiber> key=value`, inspect with `shuttle status <fiber>`, or remove the block with `shuttle uninstall`.

## The two kinds

### `oneshot`

Default. Dispatches while `status: active` and redispatches after clean handoffs until closed or put to rest (`shuttle rest`, which parks hubs and seats in Resting with `status: open` + `horizon: stashed`; see [Lifecycle](lifecycle.md)).

### `standing`

Cron-driven recurring work (`shuttle arm <fiber> --schedule "0 9 * * 1-5" --tz Europe/Paris --project-dir "$PWD"`). Due-ness is computed from the cron expression against the last dispatch/handoff stamp.

- Standing constitutions have no review: each run hands off leaving `status: active` for the next tick.
- When a run needs human input, it calls `shuttle ask`; finish that run with `shuttle close --temper` (keeps schedule).
- Pause with `shuttle rest`, resume with `shuttle arm`, retire with `shuttle close --discard`.

### Channels

`shuttle.channel: <name>` (`shuttle set <fiber> channel=<name>`) puts a constitution's posts, questions, and closes into one board channel independent of role or directory path. Threads inherit their orchestrator's channel; constitutions with none speak in `#misc`.

### Seats

Set `role: <office>` (charter at `roles/<office>`, [where a charter lives](../concepts/roles.md#where-a-charter-lives)) and `shuttle.seat: true` (`shuttle set <fiber> role=analyst seat=true`) to mark a constitution as a resting seat of an office (drawn in Roles & standing on the Desk). Charters stay host-free and never dispatch.

### Changing kind

```bash
shuttle set <fiber> kind=standing schedule="0 9 * * 1" tz=UTC
```

Updates `kind`/`schedule`/`tz` in place without touching `runtime:` or felt lifecycle fields (`status`, `tempered`, `outcome`).

## Agent selection

`shuttle agents` prints this host's effective registry. Built-in families:

| Family | Built-in ids | Notes |
| --- | --- | --- |
| Claude | `claude-opus` (default), `claude-sonnet`, `claude-fable`, `claude-haiku` | `chrome=true` enables browser access; `ultracode=true` turns on Claude Code's ultracode, which plans a multi-agent workflow for every substantive task, beside any `effort`. |
| Codex | `codex-astra`, `codex-terra`, `codex-sol`, `codex-luna` | Launched with `--approve-for-me`. |
| Pi | `pi-luna`, `pi-haiku`, `pi-sonnet`, `pi-opus`, `pi-fable`, `pi-grok`, `pi-gemini-flash`, `pi-kimi`, `pi-deepseek-flash`, `pi-glm-flash`, `pi-union-alpha` | Claude models use Pi's `/login anthropic`. |
| Antigravity | `agy-neon`, `agy-argon`, `agy-flash` | Launched with `--dangerously-skip-permissions`. |

Layer `effort`, `chrome` and `ultracode` via `shuttle set <fiber> agent=claude-opus effort=max ultracode=true`. They apply to the next launch or resume; a running worker keeps what it started with. To change a running Claude worker without a restart, type `/effort max` and `/effort ultracode on` in its terminal between turns: each lasts for that session, and its subagents keep running. Customize per host in `~/.config/shuttle/agents.json` ([Configuring agents](configuration.md#configuring-agents)).

### Letting Shuttle choose

A block with no `agent:` leaves the choice to Shuttle, which makes it at each fresh launch among the registry's [`auto` agents](configuration.md#configuring-agents). An agent somebody set is never changed; `shuttle set <fiber> agent=` hands the choice back.

- **What is left decides.** Each subscription is measured as the share left over the share of its week left, so one that resets soon is spent first. One with 5% or less left in any window goes last. A subscription nobody can meter, such as a Google plan used from Pi, counts as on pace.
- **A handoff goes to the other family,** unless that subscription is used up or at under half the pace. The family is the model's maker, so Neon in Pi and in Antigravity are one. A crash or restart reopens the same conversation in the same harness.
- **A session you talk to prefers the `talk` agent.** Shuttle counts a launch that carries your message, a *New session* you open, and the successor of a session you wrote to since it launched. When a session you wrote to hands off by itself, the switch of family still comes first, and the `talk` agent is how its own family runs.
- **A set `effort` is kept,** as the nearest lower level where the agent lacks it; otherwise each agent runs at its own default. `chrome` and `ultracode` limit the choice to agents that have them.
- **A harness that cannot start, or begins no conversation, gives way to the next agent.**

The launch records its agent as `shuttle.runtime.agent`, and the card names it as Shuttle's choice. Daemons read the subscriptions in the background and share readings across the fleet, so a launch never waits for one; without any reading every subscription counts as on pace. `shuttle agents choose` prints the ranking now.

## Required gates

Three author-controlled gates (see [Dispatch eligibility](lifecycle.md#dispatch-eligibility) for the full ordered list):

- **`project_dir`** — worker directory on the target host (checked to exist last to avoid unnecessary filesystem stats).
- **`host`** — exact match against the daemon's frozen host ID (`SHUTTLE_HOST`, else `~/.shuttle/host`, else hostname; no wildcard).
- **`status: active`** — the sole status gate (`open` = draft/resting; `closed` = review/verdict).

And the fiber must live in a polled executable store ([Which stores may start work](configuration.md#which-stores-may-start-work)).

For child threads, `shuttle thread <parent> "<ask>" [--draft]` records `shuttle.thread_parent` and `asked_by`. Closed threads wait in `orchestrator_review` for their orchestrator ([Thread review](lifecycle.md#thread-review)), and thread lifecycle notices travel durably through the inbox ([The inbox](../dev/inbox.md#thread-results-and-routing)).

## Human in the loop

Dispatches run autonomously. Express human gates either **per-dispatch** (a "From User" line from the board console asking the worker to check in first) or **structurally** in the constitution body (*"I will be present; drive to the send and wait."*).
