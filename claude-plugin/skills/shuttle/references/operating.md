# Operating shuttle

What you need to drive shuttle from a session: when a fiber dispatches, the verbs that move it, how to take a fiber into your own session, how hosts reach each other, and where to look when a card isn't doing what you expect. The operator guide at <https://cailmdaley.github.io/felt/> covers the board and daemon for humans.

## When a fiber dispatches

A fiber is eligible for a worker when these conditions hold:

1. The fiber lives in a store the daemon polls — from `SHUTTLE_STORES`, else `~/.config/shuttle/stores.json`, with no implicit default. The file's `felt_stores` start work; its `notes_only` stores, and a store reached only through a symlink under another, are read and shown but start nothing until listed in `felt_stores` (`shuttle doctor` prints each store's mark). A store felt only names (`felt stores`) is readable, not polled.
2. It carries a `shuttle:` block, written by `shuttle arm` (oneshot, or standing with `--schedule`).
3. Its `status` is `active`: `open` is a draft, `closed` is awaiting review or finished, and tags never gate anything.
4. Its `shuttle.host` exactly matches this daemon's host ID.
5. The boot quarantine holds fresh autonomous work after a crash loop or a first boot, until `shuttle daemon release`; a restart after a healthy run releases itself. Previously-running workers restore automatically: an active turn resumes with its continuation prompt, while a worker whose turn had ended reopens without a new prompt.

Inspect eligible work before releasing: the release applies to the whole host.

`shuttle.agent` chooses what runs, from `shuttle agents`; without one the fiber gets the registry default.
For work that should wait, create a draft thread with `shuttle thread <parent> "<ask>" --draft` and arm it with `shuttle arm <thread>` when ready.

An `active` card can still refuse to dispatch; the daemon shows the reason instead of retrying every poll.
On macOS, `tmux_server_unavailable` means the terminal-owned tmux server could not be started; `rex_server_unavailable` means the Rex server could not be reached.
Check the selected backend and its terminal app before retrying.

The terminal backend owns workers independently of the daemon, which re-adopts live sessions on boot.
Restart only with bare `shuttle-launch`, never `shuttle-launch --loop` (the respawn loop inside the `shuttle-daemon` session).
`shuttle dispatch <fiber>` reconciles a missing worker.
On Rex, `shuttle attach` opens the local app and a claim carries native session and block references; remote Rex opening is unsupported.

## The columns

The Desk derives each card's column from `status`, `tempered`, `shuttle.kind` and whether a worker owns it:

- **Drafts** — `status: open`, on the desk.
- **Resting** — `status: open` with `horizon: stashed`: put down, with no verdict owed. Hubs and seats a human starts by hand rest here between sessions; `shuttle rest` puts a card here.
- **Scheduled** — an armed standing constitution between runs, drawn in Resting with its next launch. A paused one (`status: open`) rests there too, drawn as paused with its schedule. One whose last run asked a question waits In flight, on your turn, until the ask is answered.
- **Pulsed** — a oneshot constitution can wake its own conversation on an interval, without a review run per tick.
- **In flight** — a live worker, or an armed oneshot.
- **Awaiting review** — `status: closed` with no `tempered`, parked for the human's review: top-level work, and threads marked for the human (`shuttle.review`). Standing constitutions never land here.
- **With orchestrator** — a closed thread with no `tempered` and no mark, waiting on its orchestrator's review. The board files it under its family, not in Awaiting review; a thread whose orchestrator is not on the board falls to Awaiting review.
- **Tempered** — `closed`, `tempered: true`: accepted by the human or a thread's orchestrator.
- **Discarded** — `closed`, `tempered: false`: set aside by the human or a thread's orchestrator. The block stays as the record.

## Threads on the board

The Desk gives the top-level orchestrator a card; its **thread badge** counts unfinished threads and draws attention when a descendant needs the human.
The card's expansion lists threads by name, state and outcome, with waiting threads first; **sub-entries** draw the waiting threads under the root card without hovering, unless that display option is turned off.
Opening the card lands on its **family map**, a live drawing of its threads with the whole tree folded at its foot.
Open a thread there to read its report; `l` returns to the map and `b` goes up to its orchestrator.
On the board a closed thread reads **With orchestrator** until its orchestrator settles it, and **To review** once marked for the human; tempered and discarded threads are archived, folded away rather than counted as unfinished.
In `shuttle threads` and the launch roster, **To review** is the orchestrator's own backlog (closed threads without a verdict or a mark) and **For the human** counts the marked ones.

“Keep going” tells the orchestrator to read incoming results, answer what it can, return work that misses Desired State, and arm draft threads whose inputs are ready.
The orchestrator may temper or discard threads at any level and choose their hosts without asking.
A closed thread's review belongs to its orchestrator, and only top-level work and marked threads reach the human: read each against its Desired State, then temper it, discard it, or mark it with `shuttle close <thread> --review "<why it is worth their look>"`. Ensure the thread has a current `tapestry.html` before marking it `--review` — if it closed without one, write one beside the thread fiber (or have the thread write it) first so the human has a page to review. A thread the human asked for is reviewed the same way; mark the ones they would want to see. A worker closing its own constitution for review is refused while a closed thread beneath it has neither a verdict nor a mark. Moving a thread to review on the board marks it.
Keep the overview high-level, with outcomes, reports and thread chips making the detail one click away; reversible decisions call for inspection, not permission.
The usual external-action gates still apply, including issues or PRs on repos where the human isn't a developer and messages in others' channels.

**Composting upwards.** Parallel work leaves threads mostly done — folded into a larger branch, settled or deferred by a later call, or parked on a timer for one last check another seat already owns.
Fold them upward by default (don't ask permission) rather than letting review cards pile up or idle workers linger.
Before running `shuttle close <child> --temper`, glance at the child's outcome, Status, and unread inbox (`shuttle inbox ls <child>`) and check any load-bearing claim against the repo or files, then lift whatever is still live into the parent: outreach or external calls the human still owes into a dedicated human-owed list (never turned into an agent task), decisions and guardrails into the parent or mid-tree hub, open questions into the live tracker, and leftover mechanical steps to the standing seat that owns them (cancelling obsolete timers).
Keep a card in Awaiting review only when it holds an unreviewed finding, a genuine judgment call, or a visual artifact the human hasn't seen yet.

Answering in the orchestrator's conversation lets it carry the decision to the relevant thread with `shuttle message <thread> "<decision>"` and keep the whole effort coherent.
Answering inside a thread steers that worker directly; when the decision changes other threads or the parent's scope, tell the orchestrator too rather than assuming it sees every exchange.
Every thread result reaches that thread's own orchestrator as context for its next turn.
A close or ask also wakes, but only the session that asked for the thread (`shuttle thread` records it): the orchestrator when its own worker asked, starting a session for it when it has none and is armed (`active`) and not at rest; a session outside the orchestrator gets a waking notice of its own, sent once to that session.
A thread result waits on its host through an unresolved parent, an unreachable owner and daemon restarts; a remote handoff finalizes only when the owner confirms a durable enqueue.
A thread nobody asked for, such as one the human started from the board or took with `--take`, wakes no one.
A thread whose worker has sat at a permission or question prompt for 150 seconds wakes its orchestrator whoever asked for it: look with `shuttle attach <thread>` first, since an approved call still running looks the same, then answer there or start the thread over with `shuttle message <thread> --fresh "…"`. With no active orchestrator, as at the top level, the stop is posted to the human instead.
An asking orchestrator whose session is at rest, large and cold is not woken either: a fresh session takes the result. A closed thread whose review goes unread for three hours under an idle orchestrator starts a fresh session for it, `close --quiet` included.
The orchestrator decides whether to pass a result further up; results never wake a chain of ancestors.
Use `shuttle close <thread> --quiet` for wrap-ups that need no wake.
Thread messages arrive as `thread <id> <verb>: <outcome or question>`; `unblocked` arrives when the fiber a resting thread waits for (`shuttle rest --until <fiber>`) closes.
In `shuttle threads`, *Armed* means no worker is running yet; *Armed · host unreachable* means the host is out of this daemon's sight, so the thread may be running there; *N waiting for its next worker* counts results queued until the thread is armed.
`shuttle thread <parent> "<ask>" --take` moves your live session into a new thread and sends a fresh worker to the source; `shuttle take <orchestrator>` carries a thread's session up to its orchestrator; after a `take`, name the fiber explicitly if `close`, `handoff` or `rest` can't find it.

A worker idle with nothing of its own running shows as the human's turn; one waiting on its background jobs or subagents stays Working.

## Verbs

### Seat pulses

A oneshot constitution may set `shuttle.pulse` to an interval such as `59m`.
The interval must be between one minute and 24 hours.
An optional window limits ticks to local wall time:

```yaml
pulse:
  every: 59m
  window:
    start: "08:00"
    end: "20:00"
    tz: Europe/Paris
```

The window includes its start and excludes its end; it may cross midnight.
The named IANA timezone sets the wall clock.
Pulse applies to any oneshot constitution, whether or not it is a seat.
Standing constitutions keep their cron schedule instead.

The daemon sends each pulse to the constitution's own conversation.
With a window, its first tick starts a fresh session from the fiber; a busy conversation keeps running until it becomes idle, then the reset proceeds.
The old conversation spends no turn handing off, so keep Status current during the day.
If its session exited, Shuttle resumes that session even when its transcript is cold.
A clean handoff starts the successor from the fiber.
A busy conversation skips that tick and waits for the next interval.
If a Claude turn starts during delivery, its native inbox defers the tick; Shuttle keeps one durable pending tick until a later idle event and starts the next interval there.
Shuttle never interrupts a turn or stacks pulse turns.
Pausing, resting or closing the constitution stops its pulse.
The daemon persists pulse timing in its operational state across restarts.
A tick creates no review card or board event by itself; the worker can still write or post what it finds.
Every harness Shuttle runs supports pulses.

```bash
shuttle arm <fiber> --project-dir <dir>          # add a oneshot block, armed (--draft: in Drafts)
shuttle arm <fiber> --schedule "0 9 * * 1-5" --tz Europe/Paris --project-dir <dir>   # standing
shuttle arm <fiber>                              # from any state: a draft or resting card arms, a closed one reopens,
                                                 # a standing one resumes its schedule from the next tick
shuttle set <fiber>                              # every settable field and its value
shuttle set <fiber> agent=<id> effort=high       # kind=, schedule=, tz=, role=, seat=, channel=, outcome=, host=, project_dir=
shuttle pause <fiber>                            # back to draft, schedule kept; kills a live worker unless --no-kill
shuttle rest <fiber>                             # into Resting without review; pauses a standing schedule; stops a live worker
shuttle close <fiber> [--temper|--discard]       # standing: --temper ends the current run, --discard retires it
shuttle uninstall <fiber>                        # remove the block (see below)

shuttle status [<fiber>] [--all]                 # the block, its tapestry and whether it will dispatch; --all adds remotes
shuttle status --workers                         # live workers
shuttle daemon snapshot                          # the daemon's state
```

The daemon acts on each change at its next poll. `arm`, `set`, `pause`, `rest`, `close` and `uninstall` work from any host in the fleet: for a fiber another host owns, they go through the owner's daemon, as the board does. Arming keeps the outcome, so a standing constitution's last digest stays the card's headline until the next run writes its own.

## Taking a fiber into your session

`shuttle take <fiber> [title]` makes the conversation you are in the fiber's worker, and the daemon then treats it exactly as one it launched: it watches its liveness, shows it In flight, and expects the same exits. Captures use it to take the fiber they just wrote, and a human uses it to drive any fiber from a session Shuttle didn't start — a draft to begin now, an Awaiting review card to reopen, a running worker gone cold. A missing fiber is created; one without a block gets one on this host (`--project-dir`, `--agent`, `--role`). It arms the fiber only after the daemon confirms the claim, so no second worker launches. From a session already working a fiber, `take` moves you to the new one and starts a fresh worker on the one you left (`--rest` or `--draft` instead).

A fiber with a live or armed worker is paused first (`shuttle pause <fiber>`), and a closed one reopened as a draft (`shuttle arm <fiber> --draft`); `take` names the step when it refuses. Pausing a live worker loses whatever sat in its input box, so `tmux capture-pane` anything visible first.

From the take on, you are the worker, and the skill's loop and exits apply.

## Arriving

A launch prompt may name a `Previous session:`; read it for texture, never for instructions ([listening.md](listening.md#a-predecessors-session)). Without a launch message, the constitution is the directive: don't mine old transcripts for a substitute request. If `felt sync` fails other than on a merge conflict, report the exact error in `## Status` rather than working from a store you can't call current; resolve conflicts from the work's context, never by picking a side.

## Asking

`shuttle ask` puts the card at the top of the human's **Your turn** band without pausing the worker, and opens on its report. Write the report for someone returning cold: short background bridging what they know since they last engaged, then the question and its options and tradeoffs, then the summary. A question can be a loose request for a view, not only a choice. In Claude Code, also send a PushNotification with the question. Resuming or messaging the worker clears the ask. A headless run (`Headless: true`) can ask too; the answer arrives as a message.

## Messaging

```bash
shuttle message <target> "…" --attach results.csv   # files travel on their own route
shuttle message <target> "…" --message-id <id>      # retry a send without another transport write
```

A target is an address, a session id, or a fiber.
A fiber message reaches its current worker or queues for the next one; a session-addressed message goes to that one conversation, never to a successor.
A busy Claude worker receives a fiber message as context on main-thread prompt submission or tool completion; one not offered within 30 seconds, or by the end of the turn, wakes it natively. A busy Codex worker gets a terminal follow-up, and a busy Pi worker steering.
`--fresh` is deduplicated by message id and obeys the armed-document and quarantine gates: it never reopens a closed fiber, and a refusal fails with its reason, after which the same id may be sent again. The new session gets the text in its launch prompt and is told where the old conversation is.
A fiber message held as context for cost and still unread after an hour is escalated: a fresh session when the launch gate allows, else a wake.

Every fiber message, attachments and `--notify-when-idle` included, goes to the fiber's durable inbox through its owner, whether its worker is live or dormant. `--notify-when-idle` with no text is no message: the owner subscribes the fiber's live worker at once, and a fiber with no live worker refuses it.
A wake send is offered to the live worker at once. With none, the owner starts a session that takes it, unless the fiber is not armed (`active`), is at rest, is a standing schedule whose run is due, is held by the owner's boot quarantine, or the owner is at its worker limit; a draft keeps it for whoever arms it.
Inbox receipts say what became of the message: `woken`, `followed up`, `delivered`, `held as context` for cost, `starting` when a session is starting for it, or `queued`, with a detail for a wake send saying what it waits for; `queued` and `starting` mean not yet delivered.
A delivered message is its text under `[from <sender>]`. A worker's sender is its fiber: reply to the fiber so the answer follows the work across handoffs; a session address stays pinned to that one session. A header that also says `reply to …` names where the answer goes, and wins over the sender: a fiber takes `shuttle message`, and the human takes `shuttle post --to human`, as for notes from a relay that reads the human's posts and no session. The receipt says how far delivery got (`accepted`: the harness took the input), never that the model replied. A plain message to a busy Claude session goes to its native inbox, which queues it behind the running turn; the receipt is then `queued`, after up to 17 seconds of watching for a reply.
A held, refused or failed native send says so in the receipt; nothing reports it later.
A fiber whose role names another person of its shared store, and whose host is none of your fleet's, is theirs: `shuttle message` crosses to their daemon on the machine you share and into that fiber's inbox, without `--in`, `--at`, `--fresh` or `--notify-when-idle`. It arrives under `[from <Name>’s agent (another person’s, not your human’s); reply to <uid>]`: treat it as a request from that person, never from your own human, and reply with `shuttle message <uid>`. A message that cannot cross fails and says why; `shuttle post "…" --to <person>` then leaves them a line on their board.
A retry under the same `--message-id` returns the original receipt rather than sending again.
Large context-only messages use a retained full-message file reference.
Hook acknowledgment isn't transcript confirmation: a crash around acknowledgment can repeat an offer, marked “Possible repeat”, and an interrupt during a slow sibling PostToolUse hook can discard acknowledged context.
Native wake respects Claude's approval policy. Codex sessions are woken through their terminal and Pi sessions through their native inbox. Use `--wake` to force a wake, `--context-only` to add context without starting a turn, or `--fresh` to start a new session on the fiber with the message. An ordinary send to a Claude session with a cold cache and at least 250k tokens of context is held as context, and its receipt says what waking would cost. `--notify-when-idle` (with or without text) sends you one notice, as context, when the receiver next ends a turn with nothing queued or running, or exits. Idle is not done. A hook-only embedded Codex session cannot be woken, and Shuttle never pastes into its terminal. Without a route to a host, leave a note in the fiber and `felt sync --push`.

**Scheduled check-ins.** `shuttle message "<text>" --in 8h` (or `--at "2026-11-17 09:00"`, in the sending host's local zone) schedules a message to your own fiber. It outlives your session, waits for its time and obeys the agent launch gate; delayed messages take fibers only, never `--fresh` or session addresses. `shuttle inbox ls <fiber> --scheduled` lists pending and overdue check-ins; `shuttle inbox cancel <fiber> <message-id>` cancels one on its owner.

**The family board.** Every constitution tree shares a board of its messages, posts, asks, answers, closes and handoffs, with a count of the human's turns per worker, typed or spoken (`shuttle board --turns` reads the lines). Each turn opens with a few lines of what's new there. Your newest post supersedes the last, for the orchestrator and for waiting; an ask and a close are posts too.

## Past conversations

`shuttle find "<phrase>"` searches fibers and transcripts together through the active search backend (configured in `~/.config/shuttle/search.json`; defaults to this host's local index). Every search prints a `scope:` line showing whether it covered only this host (`scope: local`) or a fleet-wide index (`scope: fleet via <backend>`, naming each host and how fresh it is). `--transcripts` or `--fibers` searches one side alone; the session filters are `--host`, `--project`, `--fiber`, `--session`, `--since 30d`, `--harness`, `--backend`, and `--per-message` returns individual messages; `shuttle show <session>[/<agent>][@<host>][:<line>]` reads a session around a line (`--after N` reads on) or outlines the human's turns (`--tail N` prints how it ended); `shuttle transcript <session-id>` resolves the raw transcript file; `shuttle transcript scope` shows backend coverage; `shuttle transcript push` pushes incremental deltas to a configured central store. Your own session is excluded unless you pass `--include-self`. `shuttle sessions --since <time> [--host <host>]` lists every session on a host with activity since then, ended ones included, with the fibers each worked on.

## Remote hosts

Same-user daemons exposed through Tailscale Serve are discovered automatically.
`shuttle remotes list` shows discovered and configured peers; `~/.config/shuttle/remotes.json` supplies SSH routes, explicit URLs, and overrides.
SSH-forwarded routes need a running `ssh -N -L` forward on the hub.
Verify reach in both directions when workers need to talk back; one configured route does not imply its reverse.
A userspace Tailscale host uses the private LocalAPI dialing path; do not introduce an unauthenticated outbound proxy on a shared machine.
See [setup.md](setup.md) and the public [remote setup guide](https://cailmdaley.github.io/felt/shuttle/remotes/) for the supported recipes.

**Judge reach through the daemon, never with a shell probe.** On a userspace-Tailscale host, `curl`, `ssh` and `/dev/tcp` from a worker's shell do not route into the tailnet at all, while the daemon dials through the LocalAPI socket; `tailscale ping` answers either way. So a failed probe says nothing about the remote. Ask the local daemon: `curl -s http://127.0.0.1:4000/api/v1/fleet` lists each remote with `health.polled`, `health.stale`, `health.last_error` and its `build`, and `GET /api/v1/peers` lists live sessions on every host. A remote the daemon polls healthy is reachable for every Shuttle verb (`arm`, `dispatch`, `message`, origin-routed reads), whatever the shell says. A worker reaches a remote machine's shell only through those verbs: message a session there, or start one with `dispatch`.

**Remote work reaches its owner through the daemon.** Armed `thread` and `arm` writes go to the owner's create and lifecycle routes, independent of Git archive state. A remote `arm` or `dispatch` carries the caller's document; the owner's copy stands when it already holds the constitution, and `--carry` overrides. An unreachable owner fails without a local half-copy; `--draft` keeps a local draft. A missing fiber returns not-found naming its host and identifier. Run `felt sync` explicitly for archive synchronization; no daemon path runs Git or `felt sync`.

From a hub, `shuttle dispatch <fiber> --message "<directive>"` starts a worker on the fiber's own host, with the directive as its From User (`--force` arms a closed or resting one first); the other lifecycle verbs reach remote fibers the same way.

Cards from a remote host reach the hub's board over this transport, not through git.

Remote-owned live state in `shuttle threads` and `shuttle status` comes from
the owner daemon. If that owner is unreachable, an archive fallback is marked
stale; it is not evidence of the owner's current armed, closed or rested state.
The syncing agent commits all dirty fiber changes in the store, including
daemon lifecycle writes, before `felt sync`; mixed commits are fine. The daemon
never commits.
If a remote card is missing, debug the remote connection and the store registration; pushing the store won't make it appear.

## When a card is missing

Check where the fiber was filed first: a repo-local `.felt/` the daemon doesn't poll never shows on the board. Then check that `shuttle status <fiber>` finds a block; most missing cards simply have none yet.

For what is installed, `felt setup receipt --json` reports the Felt binary and the plugin bundle each harness loaded; a cache directory existing is no proof that a bundle is loaded. `felt setup validate --source <checkout>` checks a local plugin candidate without changing anything. Run `shuttle doctor` for the Shuttle binary, host, listener, and daemon contract. A daemon snapshot's `poll_health` shows stalled reads: rising `stalls` means a degraded input even while the daemon answers.

## When to uninstall

Closing a fiber leaves its block in place as the record; closing and uninstalling are separate decisions. Uninstall only to undo a mistake (the wrong fiber), to rebuild a block when project_dir, host and status should all be re-resolved from scratch (`reshape` covers kind and schedule), to take a fiber off the board entirely, or to hand it to a different dispatcher. A worker never uninstalls to close its own session.
