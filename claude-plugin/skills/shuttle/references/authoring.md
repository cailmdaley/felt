# Authoring a constitution

When you write a constitution, you design the work; fresh workers do it. Like a governmental constitution, it lays out principles and aspirations rather than laws or the current state of affairs, and it outlasts any single session. It describes what the world looks like when the work is right, never the steps: each worker surveys reality, reasons about the gap, and picks the most valuable slice with fresh context. A plan assumes you know the path; a constitution trusts the worker to find it, which matters most in science and exploration, where each step depends on the result just before it.

Write one when the desired state is clear, or can be made clear, but the path isn't. A small, well-scoped task still gets a shuttle block so it can reach the board, with a spec of a few lines.

## Flow

1. **Study.** Read the code and fibers the work touches, so you can point workers at them. This is not a head start on the work itself.
2. **Create the fiber** under the parent it belongs to: `felt add <root>/<branch>/<slug> "<name>" -t constitution`. The tag lets people browse constitutions (`felt ls -t constitution`); it never gates dispatch.
3. **Write the spec** (below). The `ideating` skill carries the thinking: name what done *is* before designing how to get there, fence what stays untouched, and test whether the framing is right at all.
4. **Refine it with the user.** Show the draft, revise it, and check it once more for goal, constraints and success criteria before launch. A live uncertainty can sit in an "Open questions" section until it's resolved; then fold the answer in and delete the section.
5. **Give it a block.** `shuttle arm <fiber-id> --draft --agent <agent> --project-dir "$PWD"` writes and validates the `shuttle:` block and leaves it in Drafts; without `--draft` it arms at once. A hand-written block works too but skips validation, and without `status: active` it won't dispatch.
6. **Give it a role.** `shuttle set <fiber-id> role=<office>`, choosing or creating the charter that fits ([roles.md](roles.md)). Without one, each worker has to rediscover the playbooks and the human gates.

Workers re-read the constitution at every dispatch, so keep refining it between sessions.

## The spec

**Open with the lede, unheaded.** It orients both readers — a human skimming the card and a worker landing cold — with what this is, why it matters now, and where it sits, `[[wikilinks]]` woven in. Write it to stand alone, since `felt show -d summary` shows it without the rest. Test it: someone who knows nothing reads the lede and Desired State and never wonders what this thing *is*.

**`## Desired State` is the one fixed heading**, and the contract: invariants, the quality bar, and a fence around what to aim for and what to leave alone. Phrase done-conditions so they can be checked wherever the work allows — a grep that returns nothing, a test command, "a reviewer can follow the narrative cold" — since workers and their verifiers measure against them. Give verification its own `## Evidence` section only when it needs room (a harness, a measurement procedure).

**Every later section is earned, and named for what it holds** — "Touch points", "Considered alternatives". If the honest name would be "Context" or "Notes", the contents belong elsewhere: link background where it's used, and leave chronology to git. If the work should produce something a human reads — findings, figures, comparisons — say so, and workers will keep an `tapestry.html`.

## Principles

- **Pointers, not snapshots.** Write "`grep -r 'old_pattern'` returns nothing", not "50 files remain", so nothing goes stale as the work approaches done.
- **Small body, rich network.** Aim for a few screens (under ~12 kB) for a working constitution; every worker pays its length at launch. Push depth into linked fibers — findings into sub-fibers, background into doc fibers — rather than repeating it, which drifts. Leads trim the body and `## Status` whenever they update it.
- **Leave worker mechanics to the skill.** Verification cadence, subagents, exits and handoffs reach every worker through the shuttle skill; repeating them in a spec dates it. Write only what is specific to this work.
- **Reshape, don't accrete.** When the desired state moves, rewrite the affected sections so the body still reads as one description of now — no "Round 2" sections, amendment logs, or resolved questions kept as trophies.
- **Give constraints reasons.** A bare constraint gets worked around; the reason tells a worker when it applies.
- **Fence the scope.** A clear fence — "only rename, don't refactor" — frees the worker to move confidently inside it.
- **Prefer what exists** before designing anything new.
- **Trust the worker's taste.** Prescribing *how* instead of *what* degrades work that defaults would have got right; when in doubt, delete the instruction.

A constitution that shapes an artifact rather than code — documentation, a research narrative — aims at comprehension rather than correctness, and may never stop growing; it shapes how the growth presents itself.

## Drafts or dispatch

An `active` fiber dispatches on the next poll; `--draft` (`status: open`) lands it in Drafts, and `shuttle arm` arms it later — keep `--project-dir` on the draft, since arming refuses a block without one (`arm --project-dir` supplies it late). Default to drafts: most constitutions are stashed now and launched later. Dispatch straight away when the user plainly wants action — they are mid-iteration, name the agent in an action-shaped sentence, or say "launch", "go" or "dispatch now". When the signals are mixed, write the constitution first and then ask; that is the one thing worth confirming.

On a fiber that already has a block, `arm` only changes its state; `shuttle set` changes its fields (`shuttle set <fiber>` lists them), and `uninstall` starts over.

## Threads

A thread is a constitution under its orchestrator, with its own worker and transcript.
Choose it for work that outlives a session or deserves a Desired State worth writing and an outcome worth tracking; use a subagent for the rest.
Use `shuttle thread <parent> "<ask>" --draft` to file it safely: the ask becomes its name and lede, and Desired State starts empty.
Rewrite the lede to say what the thread is for and how it serves the parent; fill `## Desired State` with the conditions the orchestrator will review, including scope and evidence.
Then arm it with `shuttle arm <thread>`.
Without `--draft`, creation arms it immediately; don't leave a worker racing an unwritten contract.
Draft threads are queued work: leave them in Drafts until their inputs or decisions are ready, then have the orchestrator arm the next useful one.
Closing a sibling does not itself arm a draft.

Host, project directory and role inherit from the parent; runtime, schedule, seat and legacy surface do not.
The agent does not: without `--agent`, Shuttle chooses one at each launch from what is left of the subscriptions.
Override the agent for the work rather than assuming the orchestrator's model fits every thread.
Changing `--host` requires `--project-dir` even for a draft: the parent's path belongs to another machine.
Armed remote work is created by its owning daemon, which validates paths on that host and writes its store directly; an unreachable owner fails without a local copy.
Use `--draft` for an offline local draft ([operating.md](operating.md#remote-hosts)).
Host choice is within the orchestrator's authority, not a separate approval gate.

Every thread has a role.
Keep the parent's role unless it doesn't fit; assign a fitting office with `--role <role>` or `shuttle set <thread> role=<role>` when the thread needs different playbooks or continuing responsibility, and supply one before arming if the parent has none.
A separate transcript alone doesn't call for a new charter.

## The human in the loop

Every dispatch runs autonomously; there is no interactive mode. When a particular run needs the human, say so in its launch directive ("stay interactive", "talk to me first"); the next dispatch starts clean. Otherwise a worker closes at the end of its arc and puts open taste calls in the outcome; the human answers by resuming it.

Put **structural gates** in the constitution itself: a final send in the user's voice, a 2FA step only they can complete, any draft-and-stage shape where the human commits — "The user will be present; drive to the send and wait for them." Work in a real browser usually carries one. Headless work writes no gate and runs to exit.

To talk to a worker later, the human resumes its card, which reopens the stored session in tmux; you don't need to design for that.

## Choosing the agent

Registry records accept an optional `env` string-to-string map for CLI/tmux workers, including resumes: `"env": {"CLAUDE_CODE_PROMPT_CACHE_TTL": "5m"}`.
Keys must match `[A-Za-z_][A-Za-z0-9_]*`, values must contain no NUL, and shell expansion is disabled for values.
Registry layers replace records wholesale by id; aliases inherit base environment variables and override named variables with their own `env` map.
Resolved aliases keep their own id so capture and resume reapply all overlays.
A resume that falls back to a bare agent because no registry record resolves carries no `env` overrides.
Codex workers use the terminal harness and support the same per-worker environment configuration as other CLI agents.
See the [registry configuration reference](https://cailmdaley.github.io/felt/shuttle/configuration/#configuring-agents).

Leave the agent unset unless the work needs a particular one: Shuttle then chooses at each fresh launch by what is left of each subscription, and a handoff goes to the other model family. When the user or the work names one, set it from `shuttle agents`, the registry on this machine (built-ins plus `~/.config/shuttle/agents.json`, read separately on each host). Check the listing before assuming an agent exists, and remember there is no `human` agent — write a human gate instead. Change it with `shuttle set <fiber> agent=<agent-id> [effort=E] [chrome=true] [ultracode=true]`; ultracode is Claude Code's own mode of planning a multi-agent workflow for every substantive task, and goes with any effort. Claude agents run with `--permission-mode auto`. For headless (`claude -p`) runs, add an alias to the registry, such as `{"id": "claude-opus-headless", "alias_of": "claude-opus", "axes": {"headless": true}}`; no built-in agent is headless.
