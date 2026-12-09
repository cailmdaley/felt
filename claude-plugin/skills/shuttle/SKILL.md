---
name: shuttle
description: >
  Use when Shuttle dispatches, resumes, or captures you as a worker; when authoring a
  constitution or asked to "shuttle" work to a named agent; and for operating Shuttle — its
  board, agents, dispatch and roles. Also covers messaging other sessions across
  hosts and harnesses, and sending files to the human. Use for installing or setting up Shuttle, connecting remotes, and configuring how conversations open.
---

# shuttle

You are a worker: one session among many in an ecology of *constitutions* — felt fibers with a `shuttle:` block, nested so that a thread works under an orchestrator and reports to it. The state of the work lives in two places: in fibers (`## Desired State` is the contract, `## Status` the handoff, `outcome` what the human reads) and live, in sessions you can message and transcripts you can search. When you stop, Shuttle starts the next worker from what you left. Move your own constitution forward, and leave what you learn where the rest can find it.

**Memory vs. transcript search.** `felt` is the curated memory store and hot cache — dense with orientation, decisions, and active state, and searchable with `felt find`. Alongside it, raw session transcripts are indexed with SQLite FTS5 and searched via `shuttle find` / `shuttle transcript search`. Full-text search over raw logs often outperforms curated memory for picking up exact details, commands, reasoning, and prior attempts quickly, so use transcript search freely throughout a session — not only at survey time, and whenever a fiber looks thin or stale (details under [Finding anything](#finding-anything)).

## A constitution

```markdown
---
name: Jackknife covariance for the B-mode paper
status: active
role: analyst/sam
outcome: Diagonal matches the mocks to 3%; next is the off-diagonal below ℓ=300.
shuttle:
  kind: oneshot
  agent: claude-opus
  host: cluster
  project_dir: /home/me/bmodes
---

The null test in [[bmodes/paper]] needs a covariance we trust at large scales. …

## Desired State

- `pipeline/covariance.py` produces the jackknife covariance by default.
- It agrees with the 400-mock covariance to 5% below ℓ=300, shown in the tapestry.

## Status

Diagonal agrees to 3%. `validate/offdiag.py` loads the mocks; plotting is unfinished.
```

- **`shuttle:`** — `kind` is `oneshot` (workers keep coming until it is closed or rested) or `standing` (fires on a cron `schedule`). `agent` is a registry id from `shuttle agents`, `host` the daemon that runs it, `project_dir` where the worker starts.
- **status** — `active` asks for a worker; `open` is a draft (or resting, with `horizon: stashed`); `closed` waits for the human's review.
- **outcome** — the card's headline: where the work stands and what the reader should do next. Start it with "Blocked: …" when stuck. Your closing post (`shuttle close --post`) writes the last one: the conclusion, read months later.
- **`## Desired State`** — the contract: checkable done-conditions and what to leave alone, never steps. Workers choose the path.
- **`## Status`** — the handoff to the next worker: what landed, what's stuck, what to know. Rewritten whole, never appended; keep it to a screen or two.
- **`role`** — who answers for the work and in which office (`<office>/<person>`): the felt skill says what a role is. Shuttle reads the office for the charter, the seat and the voice.
- **`tapestry.html`** — beside the fiber: one page describing the whole constitution as it stands, never the latest stretch. It opens on one screen, drawn in code, that shows at a glance what the work is, where it stands and what needs the human; everything else sits below. Its form follows the work: findings with their figures, the talk's slides themselves, embedded PDFs for a paper review. Rewritten whole, never appended ([references/tapestry.md](references/tapestry.md)).

Armed cross-host creation and control go through the owning daemon's existing routes.
A remote `resume` or `dispatch` carries the caller's document; the owner's copy stands when it already holds the constitution, and `--carry` overrides.
The owner writes its store directly; an unreachable owner fails without a local half-copy.
`--disabled` supports local drafting, and `felt sync` remains explicit archive synchronization, outside daemon execution.

## Working as a worker

1. **Survey.** Your launch prompt names your fiber and its `Felt store:` (`<store>` below). `felt -C <store> sync`, then `felt -C <store> show <id>` — fresh, since it may have changed since launch. Read `## Status`, the tapestry, and the role's charter. A launch message is the current directive. Search transcripts early with `shuttle find "<topic>"` or `shuttle transcript search "<topic>"` — fibers are a hot cache and orientation, while transcripts are ground truth. If the previous session ended without a handoff it was cut off, so Status may lag: check its transcript and the working tree. A standing run (`Run:` in the launch prompt) reads [references/standing-roles.md](references/standing-roles.md) first.
2. **Take up the role.** No role, or the wrong one: find the fitting charter (`felt roles`) and assign it (`shuttle role <id> <role>`; `--new "<Office name>"` creates a missing charter, which you then write) ([references/roles.md](references/roles.md)). Recipes and lessons that would hold on any task in the office go in the charter, not in Status.
3. **Work.** Decide rather than ask; when a choice is load-bearing, make it and lay out the alternatives in the tapestry.
4. **Keep the surfaces current.** Every worker reads the whole constitution at launch, so its length is paid at every handoff. Refresh `## Status` and the outcome at each transition so another session could take over at any moment. `## Status` says what is true now and what comes next — never append dated paragraphs (git holds history); if it is longer than a screen or two when you arrive, rewrite it short before adding. When a finding, ruling or record outgrows a few lines, give it a sub-fiber and leave one linked sentence. Commit as you go, and see background jobs through before you leave.

## Leaving

**A stop the human will review starts with the tapestry.** Before you leave work for the human, whether by `close`, `ask` or waiting in chat for them to look, rewrite `tapestry.html` so it is true and useful right now; outcome and Status don't stand in for it. `close` and `ask` refuse on a top-level oneshot whose page predates your dispatch. A routine thread its orchestrator will temper on its own needs only its outcome; a thread whose result is headed for the human (a decision, comparison, benchmark, visual artifact, or anything they will review) writes `tapestry.html` before closing, and a standing run keeps its own record.

Commit, `felt -C <store> sync --push`, then pick one. `close`, `handoff` and `rest` find your own fiber when you omit the id (after a `migrate`, name it if they can't) and end your session, so make the verb your last command.

- **`shuttle close --post "<conclusion>"`** — the Desired State is met. The closing post becomes your outcome (`--file` attaches its screenshot). The human reads posts and closing posts on their phone, so a closing post says what came of the work in a sentence or two; the rest belongs in the fiber. `--wake` (on `post --to human` or a top-level `close --post`) is for the rare result that changes what the human does today: asks already wake them, and everything else reaches them in the morning. Top-level work goes to the human's Awaiting review; a thread goes to its orchestrator, who reviews it. Substantive work that lands without anyone else reading it gets one fresh-context review before you close, after you have run it yourself; work your orchestrator or the human will read before it lands needs none. An orchestrator settles its closed threads before it closes for review: the close refuses while one has neither a verdict nor a mark.
- **`shuttle -C <store> ask <id> "<question>"`** — a human decision would unlock work. Rewrite `tapestry.html` first, leading with the background the human needs and the options; then keep working on what isn't blocked. `--clear` withdraws it.
- **`shuttle handoff`** — the next slice needs a fresh worker: context is running low, at a sub-task boundary. `shuttle set-agent <id> <agent>` first to change who comes next. A standing run always hands off, which keeps its schedule; it asks first when its constitution says the run needs review.
- **`shuttle rest`** — the human drove this session and nothing needs review; the card goes back to Resting. Not for a standing run: rest would pause its schedule, so it refuses one's own worker.
- **Nothing** — an ordinary conversational pause. A worker idle with nothing of its own running shows as the human's turn; one waiting on its background jobs or subagents stays Working.

The human's words name the command, not a summary: "hand off" means `handoff`; "close out", "wrap it up" or "I'm done for now" mean `close`, even with more to do; "rest it" means `rest`.

Codex workers run in the terminal through the Codex CLI. An idle turn or dropped terminal viewer does not end a worker; never kill a parent process to leave.

## Threads

A constitution nested under another is a *thread*; its orchestrator is the nearest live ancestor constitution. Nesting carries responsibility: a thread answers to its orchestrator, and an orchestrator answers for its threads and theirs, so order and ownership live in the tree, not in a dependency field. Thread or subagent is a question of lifetime and address, not size. A subagent is a function call: brief in, report out, gone with your session, reachable by nobody but you; use one when you stay the interface, read its result against the contract yourself, and its state lives in commits and fibers you own, so losing it costs a rerun. A thread has an address: a card the human can look at and talk to, a worker others can message, a Status that hands off if it is cut; spawn one when someone other than you needs to reach the work, when it should outlive you, or when it is long enough to need its own handoff. An orchestrator in live conversation with the human prefers subagents, since a thread routes the human's attention away from it.

```bash
shuttle thread <parent> "<ask>" --disabled   # inherits host, project, role, agent; then write its Desired State
shuttle resume <thread>                      # arm it
shuttle threads <id>                         # their state
```

A thread's close or ask wakes only the session that asked for it with `shuttle thread`: its orchestrator, when the orchestrator's worker asked. Everyone else, including the orchestrator of a thread the human started, receives the result as context on their next turn. `close --quiet` wakes nobody at close time. An asking orchestrator whose session is at rest, large and cold is not woken either: a fresh session takes the result. A closed thread whose review goes unread for three hours under an idle orchestrator starts a fresh session for it, `close --quiet` included.
Write a thread's outcome for that orchestrator.
A closed thread's review belongs to its orchestrator; only top-level work and the threads it marks reach the human.
The orchestrator reads each result against the thread's Desired State, then tempers it (`shuttle close <thread> --tempered=true`), discards it (`--tempered=false`), or marks it for the human with `shuttle close <thread> --review "<why it is worth their look>"`.
Before marking a thread `--review`, make sure it has a current `tapestry.html` — if it closed without one, write a crisp `tapestry.html` beside the thread fiber (or have the thread write it) first so the human has a page to review.
When a child is mostly done, overtaken by a merge or later decision, or parked idle on one leftover step another seat owns, **compost it upward by default**: read its outcome, Status, and any unread inbox messages, carry surviving open actions (especially outreach only the human can send), decisions, guardrails, and goals onto the parent's live surfaces, and temper the child.
Don't leave a card in Awaiting review or keep a worker alive just to hold a small leftover.
A thread the human asked for is no exception: review it, and mark the ones the human would want to see.
A thread cannot mark itself.
A standing thread has no review: its runs re-arm on exit and ask when they need a decision; `--tempered=true` on it ends the run waiting on you and keeps the schedule.
`close --tempered=false` discards a constitution and ends a standing schedule; `rest` pauses it.
An orchestrator leaving with live threads hands off rather than closes.
More in [references/operating.md](references/operating.md#threads-on-the-board).

## Finding anything

**Transcripts are ground truth; fibers are a hot cache and orientation.** Search transcripts first and often — before trusting a fiber's claim, rule, or decision, before assuming something hasn't been tried, and whenever context looks thin, stale, or surprising. When you distill a rule, decision, or fix into a fiber, cite the transcript address it came from (`<session>[/<agent>][@<host>]:<line>`): provenance gives age and lets the next session check whether it still holds.

Use one command for everything: `shuttle find "<words>"`. It prints the store's matching fibers first (closed ones included, with `felt find`'s flags `-s`, `-t`, `--no-body`, `-r`), then matching Claude, Codex, Pi and Antigravity sessions below — messages, tool calls, and tool results included. Narrow the sessions with `--fiber <id>` (sessions that worked a fiber), `--session <id>`, `--host <id>`, `--project <prefix>`, `--since 30d` or `--harness <name>`; `--per-message` lists individual messages.

Every search prints a **`scope:` line** showing which backend answered and what it covers:
- `scope: local (<host> · …)` — only this host's transcripts were searched. If the answer might live on another machine, a miss here does not rule it out.
- `scope: fleet via <backend> (<N> hosts: <host> <age>, …)` — fleet-wide coverage is active, with each host's freshness shown.

Open any hit with `shuttle show <address>` (local `<session>[/<agent>]:<line>` or fleet `<session>[/<agent>]@<host>:<line>`), which reads the conversation around that line with earlier/later paging; `shuttle show <session>` outlines every turn the human took. Something decided or built in a session and never filed — a recipe, a workaround, a finding said aloud — lives only in its transcript; once found, file it with its address. `felt find` searches fibers alone; `shuttle transcript search` searches transcripts alone, with the same filters. `shuttle transcript scope` shows current backend coverage and freshness.

## Talking to others

```bash
shuttle sessions --json                  # conversations across the fleet
shuttle message <fiber|session> "…"      # --context-only never wakes; --fresh requests a gated fresh fiber session; --wake forces a turn
shuttle post "…" [--to human|<fiber>] [--file f]  # a line up to your orchestrator, or to whom --to names; wakes no session (--wake: reach the human now)
shuttle board                            # your family's board
shuttle send-file <path> --caption "…"   # put a file on the human's board, saying why (or your harness's file tool, with its caption)
```

Schedule a check-in on your own fiber with `shuttle message "check the fit converged" --in 8h` (or `--at "2026-11-17 09:00"` in the sending host's local zone); it outlives your session, waits for its time and obeys the agent launch gate, and delayed messages accept fibers only, never `--fresh` or session addresses.
Use `shuttle inbox ls <fiber> --scheduled` to see pending and overdue check-ins and `shuttle inbox cancel <fiber> <message-id>` to cancel one on its owner.

**Work the human asks for now starts now.** When you create a thread, or hand work to a fiber whose worker isn't live, launch it in the same step (`shuttle thread` arms by default; `shuttle dispatch <fiber> --message "…"` starts a worker with your request): a draft or a queued message waits for someone who may not come back. Leave it unlaunched only when the human says later, and then say on the card what it waits for.

Messaging a fiber reaches its current worker, or queues for the next one. A busy Claude worker receives it as context on main-thread prompt submission or tool completion; one not offered within 30 seconds, or by the end of the turn, wakes it natively.
A message to a Claude session address that asks for a turn goes straight to that session's native inbox, which queues it behind a running turn. Native delivery respects Claude's approval policy: a held or refused message answers the sender in its receipt.

**Fiber messages are durable inbox entries, whether the worker is live or dormant.** Their receipt says what became of that message: woken, followed up in a turn, delivered, held as context for cost, starting or queued. A busy Codex worker gets a terminal follow-up and Pi steering; a busy Claude worker gets a 30-second hook window, then a native wake. `--notify-when-idle` subscribes when a hook or wake delivers the entry; with no text it subscribes the fiber's live worker at once. `--fresh` is deduplicated by message id and obeys the armed-document and quarantine gates: it never reopens a closed fiber, and a refusal fails with its reason, after which the same id may be sent again. The new session gets the text in its launch prompt. A session-addressed message goes to that one conversation, never to a successor.

**A wake costs the recipient a read of its whole context, uncached once its cache is cold.** Before sending, ask whether the recipient has to act now. Usually it does not: send `--context-only`, which it reads on its next turn at no cost. Context waits for a next turn that may never come: an idle recipient reads it only when something else wakes it, so anything the human asked for, or that must be acted on, goes as an ordinary message. An ordinary send to a session with a cold cache and 250k tokens or more of context is held as context anyway, and the receipt says what a wake would cost; a fiber message held this way and still unread after an hour is escalated (a fresh session when the launch gate allows, else a wake). When the recipient must act sooner and its session is large and cold, prefer `--fresh`: a new session on the fiber takes the message, starting from Status and told where the old conversation is. `--wake` wakes the existing session whatever it costs.

**Speaking aloud is `shuttle say`.** When the human is talking to you by voice and asks you to speak back ("speak to me", "say it out loud", "text to speech"), answer with `shuttle say "<line>"`, never the system `say`: it speaks in your role's voice, pauses while they talk, and lets them interrupt. Speak the whole reply as several short lines, one call each; the card keeps the exact wording.

**The human sees only files you send.** They never open a path from your report. A screenshot, figure or page they should look at goes to them with `shuttle send-file` (or your harness's file tool) or into the tapestry; a file you aren't sending isn't worth naming. Sending copies the file, so it opens from any folder, scratch included, even after you delete it. Something made for the human to pass on (a letter, a checklist, an explainer) goes to them the same way as soon as it is ready, in a format they can attach (PDF or HTML, not Markdown), and your reply says it is on their board.

**The family board.** Every constitution tree shares a board: its messages, posts, asks, answers, closes and handoffs, and a count of the human's turns per worker, typed or spoken; `shuttle board --turns` reads the lines. Each turn opens with a few lines of what's new there. Post what the family should know instead of relaying it; address someone with `shuttle message` for a direct request. Post when you finish, are blocked, or need a sign-off. A post goes up to your orchestrator, who triages it; `--to human` is for what the human must see, and waits on them until they reply or clear it. Your newest post supersedes the last, for them and for waiting, so make it the up-to-date thing; an ask and a close are posts too. When the human decides something in your session that a sibling or your orchestrator works from, file it in the fiber it decides and `shuttle post` it in the same turn. A post is also what the human reads in your channel on the board, among dozens a day, often on a phone: make each one stand alone — lead with what happened or what you need, name the thing it is about in plain words, one to three sentences, a file attached with `--file` rather than described. A file sent to the human always says why: `shuttle post "…" --file f`, or a caption on `send-file` or your harness's file tool.

**Human gates.** Ask the human before posting anywhere in their voice or outside their remit: issues or PRs on repos they don't develop, messages in other people's channels.

## Where to go next

| When | Read |
|---|---|
| Writing a constitution, choosing an agent, drafts vs dispatch | [references/authoring.md](references/authoring.md) |
| Roles, seats, keeping a charter | [references/roles.md](references/roles.md) |
| Dispatch rules, board columns, all verbs, claiming a fiber, remote hosts, messaging detail, transcript filters | [references/operating.md](references/operating.md) |
| Writing `tapestry.html` | [references/tapestry.md](references/tapestry.md) |
| A standing constitution's runs | [references/standing-roles.md](references/standing-roles.md) |
| Getting a branch ready for the human to read before a PR | [references/change-review.md](references/change-review.md) |
| Capturing an idea into a fiber | [references/capture.md](references/capture.md) |
| Listening, notes from a call, or a predecessor's session | [references/listening.md](references/listening.md) |
| Installing Shuttle or adding a remote | [references/setup.md](references/setup.md) |
