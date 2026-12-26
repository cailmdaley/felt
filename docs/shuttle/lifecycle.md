# Lifecycle

This page covers the span from an armed constitution to an accepted result.

## The worker loop

Each eligible fiber gets one terminal worker named `<slug-leaf>-<uid>-shuttle` (requiring an intrinsic `id:` ULID — run `felt backfill-ids` if missing). The launch prompt is thin (fiber id, felt store, optional "From User" line); the worker reads the current fiber fresh from disk:

1. **Survey** — read the constitution, `## Status`, recent `git log`, and sub-fibers.
2. **Work** — execute the highest-value slice toward `## Desired State`.
3. **Write back** — rewrite `outcome:` and `## Status`, update the spec if sharpened, commit.
4. **Exit** — run one exit verb: `shuttle handoff`, `shuttle close`, or `shuttle rest`.

Hand off early rather than pushing through compaction; `## Status` plus the constitution restores context cheaply.

## Exit semantics

| Situation | Worker verb | Result |
| --- | --- | --- |
| Desired state realized (after independent fresh-context review for substantive work) | `shuttle close <fiber>` | `status: closed` — top-level awaits human review; child thread lands with its orchestrator ([Thread review](#thread-review)). Refused on standing constitutions. |
| Blocked on human input | `shuttle close <fiber>` with `Blocked: …` outcome, or `shuttle ask` | Surfaces in Waiting on you on the board. |
| Human-driven session ended with nothing to review (hubs, seats) | `shuttle rest <fiber> [--until YYYY-MM-DD\|<fiber>]` | `status: open`, `horizon: stashed` — parks in Resting / Roles & standing and stops the worker. |
| More work remains (or standing run finished) | `shuttle handoff <fiber>` | Stamps `handed_off_at`; oneshot redispatches fresh, standing waits for next cron tick. |

A standing run that needs human input calls `shuttle ask` before handing off; once settled, `shuttle close --temper` concludes the run while keeping the schedule (`shuttle rest` pauses the schedule, `shuttle arm` resumes it, `shuttle close --discard` retires it). An idle standing worker with no open ask yields to the next due tick after 10 minutes.

### Tempered — never by the worker itself

`tempered` holds the review verdict (set by the human on top-level/marked work, or by an orchestrator on its threads — never by a worker on its own constitution): absent = awaiting review, `true` = accepted, `false` = discarded.

### Thread review

Threads whose role names another person than the orchestrator's stand in a group of that person's, outside these counts.
A closed child thread without a verdict lands in `orchestrator_review` (**To review** in `shuttle threads`). Its orchestrator reads it against `## Desired State` and resolves it:

```bash
shuttle close <thread> --temper           # accept
shuttle close <thread> --discard          # discard
shuttle close <thread> --review "<why>"   # mark for human review (shuttle.review)
```

- A worker cannot close its own constitution for review while an unreviewed, unmarked closed thread sits beneath it.
- Unread closed threads under an idle active orchestrator escalate after 3 hours (`SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC`), launching one fresh orchestrator session covering all waiting closes (even for `close --quiet`).

### Resume vs fresh

Workers start fresh by default. A session transcript resumes only on explicit Resume, or after a dirty death (`handed_off_at` missing or older than `dispatched_at`) when the transcript exists on this host and post-dates dispatch. New session and standing runs always start fresh.

A worker restored after an outage reopens its conversation. If its turn, or background work that turn left running, was cut off, it is prompted to check that work and continue; an idle one reopens without a prompt. A standing run reopens only when it was cut off and no newer occurrence is due; otherwise it is over, and the schedule starts the next one.

### Idle workers

A live worker on an armed oneshot that has been idle for 90 minutes with no question, dependency, scheduled check-in or armed thread is woken once a day and told to schedule its next look or leave. A conversation whose last turn you started is yours to continue and is never woken this way.

An Antigravity worker that its quota stopped mid-turn is told to go on within about fifteen minutes of the reset, in the same conversation, whoever started that turn. Set `"resume_after_quota": false` in [`host.json`](configuration.md#hostjson-overview) to turn this off.

## The board

Served at `http://127.0.0.1:4000/` with two views behind hotkeys `1` (**Desk**) and `2` (**Channels**), plus Settings (`⌘,`). See [The board](board.md).

## Dispatch eligibility

Evaluated in order by `Shuttle.Poller.Eligibility` (`daemon/lib/shuttle/poller/eligibility.ex`):

1. Lives in a polled store that [may start work](configuration.md#which-stores-may-start-work) (`SHUTTLE_STORES` or `~/.config/shuttle/stores.json`).
2. Carries a `shuttle:` block (no tag predicate).
3. `shuttle.host` matches this daemon's frozen host ID.
4. `status` is `active`.
5. No worker is already running or claimed.
6. The resume-loop circuit breaker is closed (5 consecutive deaths under 90s pause autonomous dispatch for 10m as `blocked`; cleared by a healthy run or force-dispatch).
7. The boot quarantine is released.
8. `shuttle.project_dir` (when set) exists on this host (an absent `project_dir` runs in the felt store).

### Pulsed oneshot constitutions

A oneshot constitution may set `shuttle.pulse: 59m` (1m–24h, optional `window: {start, end, tz}` in local wall time) to wake its own conversation periodically. The first tick in a window starts a fresh session from the fiber once the old one's turn is over and it asks the human nothing, whatever background work it still counts; busy conversations skip ticks without interrupting turns; `handoff` or seat `--temper` starts the next tick fresh; pause, rest, close, or `--discard` stops pulses. Supported on all harnesses.

## Boot quarantine

On start, the daemon parks fresh autonomous work in `pending_launch` while restoring previously running oneshots from durable markers (reopening quiet turns silently, continuing interrupted turns). Due standing and pulse ticks pass through.

The daemon writes `$SHUTTLE_DATA_DIR/heartbeat.json` every 10s and auto-releases its quarantine on restart when: (1) listener, host ID, and node match; (2) the prior incarnation was released; (3) it ran ≥ 90s with ≤ 3 boots in the last 10m; and (4) this boot recorded itself first. Otherwise (first boot, crash loop, corrupt heartbeat), inspect eligible work and run `shuttle daemon release`. Force-dispatch bypasses quarantine without clearing it.

### Discovery pacing

An incremental metadata pass runs 5s after each prior pass (8 concurrent readers) and picks up edits, moves, and Git changes without invoking Git (`poll_health.incremental_discovery`). While it works, a poll reads only the documents the daemon knows, and lists a store in full every 10 minutes as a check. A store the pass cannot read is listed in full on every poll, unless that takes longer than `host.json`'s `full_scan_budget_ms` (default 10,000 ms; `0` spaces full listings from the first one).

## CLI verbs & HTTP API

See [CLI reference](../reference/cli.md#shuttle-dispatch-layer) and [Daemon HTTP API](../reference/api.md) for the full command and route tables (`shuttle daemon install` manages [keep-alive](installation.md#keep-alive)).

## When to uninstall

Closing leaves the `shuttle:` block as historical record. Run `shuttle uninstall <fiber>` only for immediate mistake undo, full rebuilds, or removing a closed card from the board — never to stop a worker.

## Moving a constitution between hosts

1. Run `shuttle rest <fiber>` through the current owner and wait for confirmation (stops any live worker and disarms).
2. Update `shuttle.host` and `shuttle.project_dir` on the disarmed document (keeping `status: open` and the intrinsic `id:` ULID).
3. Run `shuttle arm <fiber>` through the destination (transfers via `/fiber/create` if missing there, preserving UID; refuses duplicate UIDs).
4. Confirm persisted state on the destination, then commit and sync Git so all copies record the new owner. (Or use `shuttle set <fiber> host=<dest> project_dir=<dir>` to orchestrate the rehome directly.)
