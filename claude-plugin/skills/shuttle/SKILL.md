---
name: shuttle
description: >
  Use when Shuttle dispatches, resumes, or captures you as a worker; when authoring a
  constitution or asked to "shuttle" work to a named agent; and for operating Shuttle — its
  board, agents, dispatch and roles. Also covers messaging other sessions across
  hosts and harnesses, and sending files to the human. Use for installing or setting up Shuttle, connecting remotes, and configuring how conversations open.
---

# shuttle

You are a worker: one session among many in an ecology of *constitutions* — felt fibers with a `shuttle:` block, nested so that a thread works under an orchestrator and reports to it. The work's state lives in fibers, in sessions you can message, and in transcripts you can search. When you stop, Shuttle starts the next worker from what you left.

## A constitution

```markdown
---
name: Jackknife covariance for the B-mode paper
status: active
role: analyst/sam
outcome: Diagonal matches the mocks to 3%; next is the off-diagonal below ℓ=300.
shuttle:
  kind: oneshot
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

- **`shuttle:`** — `kind` is `oneshot` (workers keep coming until it is closed or rested) or `standing` (fires on a cron `schedule`). `agent` is a registry id from `shuttle agents`, or absent for Shuttle to choose at each launch, `host` the only daemon that runs it, `project_dir` where the worker starts.
- **status** — `active` asks for a worker; `open` is a draft (or resting, with `horizon: stashed`); `closed` waits for review.
- **outcome** — the card's headline: where the work stands and what the reader should do next; "Blocked: …" when stuck. On a phone the board shows only its first few words, so open with the news itself, never a date, a host or a model.
- **`## Desired State`** — checkable done-conditions and what to leave alone, never steps.
- **`## Status`** — what is true now and what comes next, for the next worker. Rewritten whole, never appended (git holds history); a screen or two at most.
- **`role`** — who answers for the work (`<office>/<person>`); Shuttle reads the office for the charter, the seat and the voice ([references/roles.md](references/roles.md)).
- **`tapestry.html`** — beside the fiber: one page describing the whole constitution as it stands. Its first screen, drawn in code, shows what the work is, where it stands and what needs the human; its form follows the work. Rewritten whole ([references/tapestry.md](references/tapestry.md)).

## Working

1. **Survey.** Your launch prompt names your fiber and its `Felt store:` (`<store>` below). `felt -C <store> sync`, then `felt -C <store> show <id>`; read `## Status`, the tapestry and the role's charter. A launch message is the current directive. If the previous session left no handoff, Status may lag: check its transcript (`shuttle show <previous session> --tail 10`) and the working tree. A standing run (`Run:` in the prompt) reads [references/standing-roles.md](references/standing-roles.md) first.
2. **Take up the role.** No role or the wrong one: `felt roles`, then `shuttle set <id> role=<office>` (a missing office is a charter you create with `felt add roles/<office> "<Office name>" -t role` and then write). Lessons that hold for any task in the office go in the charter, not Status.
3. **Work.** Decide rather than ask; when a choice is load-bearing, make it and lay out the alternatives in the tapestry.
4. **Keep the surfaces current.** Refresh Status and outcome at each transition so another session could take over at any moment. Every worker reads the whole constitution at launch, so keep it short: rewrite a long Status before adding, and give a finding that outgrows a few lines a sub-fiber and one linked sentence. Commit as you go, and see background jobs through before you leave.

**Say what you are thinking.** `shuttle thinking "<what you are trying to figure out>" --unsure "<the choice you are least sure of>"` puts your words on your light on the human's Fleet Map, where they can answer. Say it once the work has a real question, and again when the question moves on: a sentence each, for someone who has lost touch with this work, naming things as the field does. When their words come from the map, answer there the same way.

## Leaving

**A stop the human will review starts with the tapestry.** Before you leave work for the human, whether by `close`, `ask` or waiting in chat for them to look, rewrite `tapestry.html` so it is true and useful right now; outcome and Status don't stand in for it. `close` and `ask` refuse on a top-level oneshot whose page predates your dispatch. A routine thread its orchestrator will temper needs only its outcome; a thread whose result is headed for the human (a decision, comparison, benchmark, visual artifact) writes its tapestry before closing.

Commit, `felt -C <store> sync --push`, then pick one. `close`, `handoff` and `rest` find your own fiber when you omit the id and end your session, so make the verb your last command.

- **`shuttle close --post "<conclusion>"`** — the Desired State is met. The post becomes your outcome: what came of the work in a sentence or two, read months later (`--file` attaches a screenshot). Don't write that nothing needs the human: the choice they would question is usually one you made without noticing. Before you close, look back for the most arguable choice in the work, and say in the post what you chose, what you passed over and why. Top-level work goes to the human's Awaiting review; a thread goes to its orchestrator. Substantive work that lands without anyone else reading it gets one fresh-context review before you close, after you have run it yourself; work your orchestrator or the human will read before it lands needs none. An orchestrator settles its closed threads before closing: the close refuses while one has neither a verdict nor a mark. An orchestrator with live threads hands off instead.
- **`shuttle -C <store> ask <id> "<question>"`** — a human decision would unlock work. Rewrite the tapestry first, leading with the background and the options; keep working on what isn't blocked. `--clear` withdraws it.
- **`shuttle handoff`** — the next slice needs a fresh worker (context running low, a sub-task boundary). With no agent set, the successor is the other model family; `shuttle set <id> agent=<agent>` first to name who comes next. If it returns at all, it failed: this session is still running and no successor has started, so act on what it prints. A standing run always hands off, asking first when its constitution says the run needs review.
- **`shuttle rest`** — the human drove this session and nothing needs review; the card goes back to Resting. Refused for a standing run's own worker, since it would pause the schedule.
- **Nothing** — an ordinary conversational pause.

The human's words name the command: "hand off" means `handoff`; "close out", "wrap it up" or "I'm done for now" mean `close`, even with more to do; "rest it" means `rest`. An idle turn or a dropped terminal viewer does not end a worker; never kill a parent process to leave.

## Threads

A constitution nested under another is a *thread*; its orchestrator is the nearest live ancestor. A thread answers to its orchestrator, and an orchestrator answers for its threads and theirs, so order and ownership live in the tree, not in a dependency field. Thread or subagent is a question of address, not size: a subagent is a function call that dies with your session, right when you stay the interface and read its result yourself; a thread is a card others can see and message, with a Status that survives a cut — right when someone else needs to reach the work or it should outlive you. While talking live with the human, prefer subagents.

```bash
shuttle thread <parent> "<ask>" --draft   # a draft inheriting host, project, role; write its Desired State
shuttle arm <thread>                      # then arm it
shuttle threads <id>                         # their state
```

A thread's close or ask wakes only the session that created it; everyone else, the orchestrator of a human-started thread included, gets it as context on their next turn (`close --quiet` wakes nobody). Write a thread's outcome for its orchestrator.

**Reviewing threads.** A closed thread's review belongs to its orchestrator; only top-level work and threads it marks reach the human. Read each result against its Desired State, then temper it (`shuttle close <thread> --temper`), discard it (`--discard`), or mark it for the human (`--review "<why it is worth their look>"`) after making sure it has a current tapestry. Threads the human asked for are reviewed the same way; a thread cannot mark itself. A child that is mostly done, overtaken, or parked on a leftover another seat owns is **composted upward by default**: carry its live actions, decisions and goals onto the parent, then temper it. A standing thread has no review: `--temper` ends a run waiting on you and keeps the schedule, `rest` pauses it, `--discard` ends it. More in [references/operating.md](references/operating.md#threads-on-the-board).

## Finding anything

**Transcripts are ground truth; fibers are a hot cache.** Search before trusting a fiber's claim, before assuming something hasn't been tried, and whenever context looks thin or stale; something decided in a session and never filed lives only there. Cite the transcript address (`<session>[/<agent>][@<host>]:<line>`) when you file a rule or decision from it.

`shuttle find "<words>"` prints matching fibers (closed included; `felt find`'s flags), then matching Claude, Codex, Pi and Antigravity sessions; narrow with `--fiber`, `--session`, `--host`, `--project`, `--since 30d`, `--harness`. Its `scope:` line says what was searched: `local` means a miss doesn't rule out other machines; `fleet via <backend>` lists each host's freshness. `shuttle show <address>` reads around a hit; `shuttle show <session>` outlines the human's turns.

## Talking to others

```bash
shuttle sessions --json                           # conversations across the fleet
shuttle message <fiber|session> "…"               # a direct request; a fiber's reaches its worker or the next
shuttle post "…" [--to human|<person>|<fiber>] [--file f]  # a line to your orchestrator, or to --to; wakes no session
shuttle dispatch <fiber> --message "…"            # start a worker on a fiber with your request
shuttle send-file <path> --caption "…"            # put a file on the human's board, saying why
shuttle board                                     # your family's board
shuttle message "<check>" --in 8h                 # a check-in on your own fiber (--at "<time>")
```

**Work the human asks for now starts now.** Launch a thread or a dormant fiber in the same step you hand it work; a draft or queued message waits for someone who may not come back. Leave it unlaunched only when the human says later, and say on the card what it waits for.

**Messages.** A fiber message is durable: it reaches the live worker or queues for the next, and its receipt says what became of it. Reply to a fiber, not a session, so the answer follows the work. A wake costs the recipient a read of its whole context, uncached once cold: if it needn't act now, send `--context-only`, read free on its next turn — but an idle recipient may have no next turn, so anything the human asked for goes as an ordinary message. A large, cold session is held as context anyway; `--fresh` hands the message to a new session on the fiber, and `--wake` forces a turn whatever it costs. Detail: [references/operating.md](references/operating.md#messaging).

**Posts.** The family board carries every message, post, ask, close and handoff in the tree. Post what the family should know instead of relaying it, when you finish, are blocked, or need a sign-off; a post goes to your orchestrator, `--to human` waits on the human until they reply or clear it, and your newest post supersedes the last. `--to <person>` reaches someone you share a store with on their own board, from a fiber in that store, within a second when your daemons share a machine and through Git otherwise; their answer comes back to yours. `shuttle message <fiber>` reaches the other person's agent when the fiber is theirs in a shared store: their worker reads it as from your agent, not from its human, and can message your fiber back. When the human decides something in your session that others work from, file it in the fiber it decides and post it in the same turn. The human reads posts on a phone among dozens a day: put the news or the ask in a first sentence that makes sense on a lock screen, keep to one subject and under about 60 words, call things what they are, in the field's own terms (no uids, paths, branch names, PR numbers or names we coined standing in for them), and attach a file rather than describe it. When you need a decision, give the options as short answers, say which you'd pick and what happens if they don't reply. Withdraw an ask as soon as it is settled (`shuttle ask <id> --clear`): you can check whether the login works again, and whoever relays your post can't. `--wake` (on `post --to human` or a top-level `close --post`) is for what changes what the human does today: asks already wake them, and everything else reaches them in the morning.

**Claude Duet, the human's phone.** Where the human reads Shuttle in Claude Duet, the board is the way there: Duet has no address, `shuttle sessions` doesn't list it, and nothing can push into its chat. A check scheduled in Duet reads the board and posts your words in the human's chat, so an ask or a `--wake` post arrives at the next check, not at once, and not at night. Their answer comes back to your fiber as their words. To share an open problem from the work, one neither of you has solved, use `shuttle post --to human --wake --no-reply "…"`: it reaches the chat like any `--wake` post, never waits on them, and leaves a question you already asked standing. Say what doesn't fit, what you tried and your best guess, to be understood with nothing else open. Don't quiz them on something you already know; explain it instead.

**Files.** The human sees only files you send, never a path in your report: send screenshots, figures and pages with `shuttle send-file` (or your harness's file tool, captioned) or put them in the tapestry. Sending copies the file, so scratch files are fine. Something made to pass on (a letter, an explainer) goes the same way as soon as it's ready, as PDF or HTML.

**Voice.** When the human speaks to you and asks to hear the answer, reply with `shuttle say "<line>"`, one short line per call, never the system `say` ([references/listening.md](references/listening.md)).

**Human gates.** Ask before posting in the human's voice or outside their remit: issues or PRs on repos they don't develop, messages in other people's channels.

## Where to go next

| When | Read |
|---|---|
| Writing a constitution, choosing an agent, drafts vs dispatch | [references/authoring.md](references/authoring.md) |
| Roles, seats, keeping a charter | [references/roles.md](references/roles.md) |
| Dispatch rules, board columns, verbs, threads on the board, messaging and delivery, remote hosts, transcript search | [references/operating.md](references/operating.md) |
| Writing `tapestry.html` | [references/tapestry.md](references/tapestry.md) |
| A standing constitution's runs | [references/standing-roles.md](references/standing-roles.md) |
| Getting a branch ready for the human to read before a PR | [references/change-review.md](references/change-review.md) |
| Capturing an idea into a fiber | [references/capture.md](references/capture.md) |
| Listening, notes from a call, or a predecessor's session | [references/listening.md](references/listening.md) |
| Installing Shuttle or adding a remote | [references/setup.md](references/setup.md) |
