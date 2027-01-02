# CLI Reference

`felt` manages fiber notes and structure; `shuttle` interprets the optional `shuttle:` block and owns orchestration. Run `<cmd> --help` for full flag details and examples.

| CLI | Global flag | Purpose |
| --- | --- | --- |
| `felt` | `-C, --directory <dir>` | Run as if started in `<dir>` |
| `felt` | `-j, --json` | JSON output |
| `shuttle` | `-C, --store <dir>` | Select a felt store root |
| `shuttle` | `-j, --json` | JSON output |
| both | `-h, --help` | Command help |

`felt --version` prints the CLI version; `shuttle version` prints the running daemon's version or local Mix release version.

## Core fiber verbs

Anywhere a verb accepts a fiber id, `store:path` targets a [named store](../concepts/cross-project.md#named-stores).

| Command | Purpose |
| --- | --- |
| `felt init` | Create or repair `.felt/` and `.felt/.gitignore` (`*.md.lock`, `.*.tmp`, `.move-pending.json*`) |
| `felt add <slug> <name>` | Create a fiber (`-b` body, `-o` outcome, `-s` status, `-t` tag, `-D` due, `-R` role defaulting for open work to `git config felt.person`, `--top-level`, `--namespace`, `--uid`). Enforces [the slug convention](../concepts/fibers.md#the-slug-convention) |
| `felt edit <id>` | Edit native fields (`--name`, `-o`, `-s`, `-t`/`--untag`, `-b`, `-D`, `-R`, `--set`/`--unset` for opaque scalars) |
| `felt tried <id> "<question>" "<what>"` | File one thing the note tried on a question (`--leaves answered\|partly\|open`, `--how` in a sentence, `--at` a past date), and name the notes that ask it ([questions](../concepts/fibers.md#questions-tried-and-asked)) |
| `felt asks <id> "<question>"` | File a question the note leaves open. Both refuse a near copy of a question on file and show it; `--new` files it anyway |
| `felt show <id>[#<heading>]` | Show a fiber, or one section of it (`-d summary` lists the headings and their word counts). Flags: `-d name\|compact\|summary\|full`, `--body`, `--citations`, `--consumers`, `--field`, `--exact`, `--path-hint` |
| `felt rm <id>` | Delete a fiber file and name the fibers whose links that breaks (leaving nested children in place; refuses guessed ids) |
| `felt sync [--push]` | Fetch and merge the store's upstream (never stages, stashes, or force-pushes), then sync each symlinked git mount (`--peers` includes all named stores; `--fetch-timeout`, default `2m`). Reports unparseable fibers and exits non-zero if any exist |

## Search and reading

| Command | Purpose |
| --- | --- |
| `felt ls [query]` | List/search fibers (bodies searched by default; `--no-body`, `--body`, `--any field:<k>\|tag:<t>`, `--ids-from`, `--json-field`, `--unreadable`, `--person <name>`, `-v`); `--since 7d` and `--before 90d` filter by when a fiber was last touched, `--untended` lists the ones nothing links to and nobody has touched for 60 days |
| `felt roles` | List role charters across the store, mounts, and named stores ([where a charter lives](../concepts/roles.md#where-a-charter-lives)) |
| `felt stores` | List [named stores](../concepts/cross-project.md#named-stores) (`git config felt.store.<name>`) |
| `felt find [query]` | Search across the local view, enclosing store, and all named stores (same filter flags as `ls`) |
| `felt questions ["words"]` | List the questions the notes ask and have tried, or everything tried on one (`--open`, `--limit`, `--json`); `--rename "old" "new"` changes a question's words in every note, merging two that then read alike |
| `felt session` | Print the SessionStart fiber summary as plain text |
| `felt tree [id]` | Show the containment tree across all statuses (`-L`/`--depth`) |

## Structure

| Command | Purpose |
| --- | --- |
| `felt nest <child> <parent>` | Move a subtree under `<parent>` (or `store:path` / `store:`), rewriting wikilinks, markdown links, and `inputs.from` across stores |
| `felt rename <id> <new-slug>` | Rename directory and document basename, preserving ULID and rewriting references across stores (live Shuttle workers stay bound by ULID) |
| `felt unnest <child>` | Move a nested subtree to the top level, rewriting references |
| `felt recover-move [--abandon]` | Finish (or abandon) an interrupted move's `.move-pending.json` reference repairs |

Moves refuse bare-form namespace files (`.felt/<slug>.md`) and guessed ids.

## Maintenance

| Command | Purpose |
| --- | --- |
| `felt check` | Check for unparseable fibers, broken wikilinks/`inputs.from`, stale links, collisions, and slug warnings |
| `felt migrate` | Normalize legacy storage into directory-per-fiber form (`--dir`, `--dry-run`); `--peer-links` rewrites mount links to `store:path` |
| `felt backfill-ids` | Assign ULID `id:` fields to fibers missing one (`--dir`, `--dry-run`) |

## Setup / update

| Command | Purpose |
| --- | --- |
| `felt setup claude`, `felt setup codex`, `felt setup pi`, `felt setup antigravity` | Install or refresh the felt plugin/package for that harness (`--source`, `--uninstall`) |
| `felt setup receipt` | Report promoted/loaded harness generations, hooks, and health (`--json`) |
| `felt setup skills` | Symlink felt skills into a directory without hooks (`--target`, default `~/.claude/skills`) |
| `felt setup validate --source <checkout>` | Validate a local plugin checkout without mutating state |
| `felt uninstall` | Remove felt integrations across installed harnesses |
| `felt update` | Update `felt` and `shuttle` binaries together and refresh installed harness integrations; warns if a running daemon needs `shuttle daemon upgrade` |

## `felt hook` (agent-harness adapters)

| Command | Purpose |
| --- | --- |
| `felt hook session` | Emit the SessionStart `additionalContext` envelope |
| `felt hook pretool` | PreToolUse gate requiring the felt skill before non-felt tools in a felt store |
| `felt hook posttool` | PostToolUse recency stamper (`updated-at`) and frontmatter syntax check on direct fiber edits |

## Session transcript search

`shuttle find "<query>"` searches fibers (`felt find`) and session transcripts in one call (`--fibers` or `--transcripts` for one half; `--fiber`, `--session`, `--exclude-session`, `--include-self`, `--host`, `--project`, `--since`, `--harness`, `--per-message`, `--backend`, `--limit`, `--no-index`, `--json`). Hits print a `<session>[/<agent>][@<host>]:<line>` address readable with `shuttle show <address>`.

```sh
shuttle transcript <session-id>                                # resolve/materialize native transcript path
shuttle transcript index [--rebuild] [--no-push]               # incremental local FTS5 index (+ push if configured)
shuttle transcript push                                        # push deltas to configured central backend
shuttle transcript scope                                       # active backend coverage and per-host freshness
shuttle transcript serve --dir <path> --listen 127.0.0.1:4747  # serve a sharded FTS5 search backend over HTTP
shuttle transcript store apply --dir <path>                    # apply Protocol v1 PushBatch JSON from stdin
shuttle transcript store query --dir <path>                    # run Protocol v1 SearchRequest JSON from stdin
```

Backends (`local`, `store`, `http`, `exec`) are configured in `~/.config/shuttle/search.json` ([Configuring transcript search](../shuttle/configuration.md#configuring-transcript-search)). See [Transcript search](../dev/transcript-search.md) for ranking, tokenization, cache paths, and Protocol v1.

## Shuttle hooks

| Command | Purpose |
| --- | --- |
| `shuttle hook event` | Append a harness hook event to `~/.shuttle/events.jsonl`, record `PostToolUse` Bash commits to `commits.jsonl`, and handle mailbox registration/delivery |
| `shuttle hook antigravity` | Translate Antigravity CLI hook payloads into `events.jsonl` and inject queued mailbox context |
| `shuttle hook commit` | Record a Bash `git commit` into `~/.shuttle/commits.jsonl` (used by the Pi extension) |
| `shuttle hook handoff` | Emit the one-shot context-budget handoff nudge |
| `shuttle hook interrupted` | Record a human interrupt detected in a Claude/Codex transcript (daemon-internal) |

## `shuttle` (dispatch layer)

`shuttle` validates the `shuttle:` block schema and routes lifecycle/control verbs (`arm`, `set`, `pause`, `rest`, `close`, `uninstall`, `dispatch`, `kill`) through the local daemon to the owning host named in `shuttle.host` (with `--local` writing offline on the owning host). Remote `arm` and `dispatch` carry this host's copy (`--carry` forces overwrite of the owner's body while keeping owner status/verdict/outcome). The daemon never runs Git or `felt sync`. See the [HTTP API](api.md) for direct endpoints.

```bash
shuttle find "<words>"              # fibers and session transcripts
shuttle thread <parent> "<ask>"     # create and arm a child constitution
shuttle arm <fiber>                 # arm from any state
shuttle set <fiber> key=value       # update agent, host, schedule, role, ...
shuttle message <fiber> "..."       # reach its worker (or queue for next)
shuttle close --post "<conclusion>" # close for review; handoff, ask, or rest otherwise
```

### Work: read

| Command | Purpose |
| --- | --- |
| `shuttle find <query>` | Search fibers and session transcripts (`--fibers`, `--transcripts`, see above) |
| `shuttle show <fiber>` | Felt-compatible fiber read with Shuttle's resolved facet in `--json` |
| `shuttle show <session>[/<agent>][@<host>][:<line>]` | Read a transcript slice around a line (`--around`, `--before`, `--after`) or outline / `--tail N` |
| `shuttle status [fiber]` | Summary table of shuttle-managed fibers (owner-authoritative; `--closed`, `--all`, `--remote <name>`, `--include-orphans`, `--json`) or detailed single-fiber dispatch verdict |
| `shuttle status --workers` | Live worker terminals Shuttle launched (`--host <host>`, `--json`) |
| `shuttle board [fiber]` | Read family activity oldest-first (`--since`, `--all`, `--turns`, `--files`, `--json`) |
| `shuttle threads <fiber>` | Direct child threads grouped by Waiting, Working, Armed, To review, Draft, Resting (`--all` includes archived/deeper levels; `--json`) |
| `shuttle sessions [fiber\|session-uuid]` | Live fleet sessions (no args), recent transcripts (`--since`), or composite session ledger & `--commit <sha>` reverse lookup (`--materialize`, `--host`, `--harness`, `--json`) |

### Work: shape the work

| Command | Purpose |
| --- | --- |
| `shuttle thread <parent> "<ask>"` | Create a child constitution (armed unless `--draft`), inheriting host, `project_dir` and role. Without `--agent`, Shuttle chooses the agent at each launch. Flags: `--host`, `--project-dir`, `--role`, `--agent`, `--slug`, `--swarm` (Antigravity native `/swarm` coordinator mode), `--take` (move live session into child) |
| `shuttle arm <fiber>` | Arm a fiber (`status: active`) from any state; adds a `shuttle:` block if absent (`--project-dir`, `--host`, `--agent`, `-s/--schedule`, `-z/--tz`, `--draft`, `--carry`, `--local`) |
| `shuttle set <fiber> [key=value ...]` | Read (no pairs) or write validated constitution fields for the next launch without starting/stopping workers (`--local`) |

Settable fields on `shuttle set`:

| Field | Writes |
| --- | --- |
| `agent=<id>` | Registry agent id or alias (`shuttle agents` lists valid ids) |
| `effort=<level>` | Effort override (empty resets to agent default) |
| `chrome=true\|false` | Claude worker browser access |
| `ultracode=true\|false` | Claude Code's ultracode, beside any effort (Claude agents only) |
| `swarm=true\|false` | Antigravity native `/swarm` coordinator mode (defaults unset agent to `agy-neon` at `xhigh`) |
| `project_dir=<dir>` | Worker directory on the owning host |
| `kind=oneshot\|standing` | Constitution kind (`standing` requires `schedule`) |
| `schedule="<cron>"`, `tz=<zone>` | 5-field cron schedule and IANA timezone |
| `role=<office>[/<person>]` | Top-level `role` (requires a charter; empty clears role and seat) |
| `seat=true\|false` | Mark as a resting seat of its role (`shuttle.seat`) |
| `channel=<name>` | Board channel name (`shuttle.channel`; empty clears) |
| `outcome=<text>` | Fiber `outcome:` headline |
| `host=<host>` | Move constitution to another host (combine with `project_dir=`) |

### Work: leave

Inside a worker, omitting `<fiber>` targets the worker's own fiber (resolved from native session binding / tmux pane ahead of `SHUTTLE_FIBER_PATH`).

| Command | Purpose |
| --- | --- |
| `shuttle close [fiber]` | Close for review, or record a verdict (`--temper` / `--discard`). Standing runs require a verdict (`--temper` ends the run and keeps the schedule; `--discard` retires it). Options: `--post "<conclusion>"` (writes `outcome` and closing board line, with `--file`, `--option`, `--default`, `--mode`, `--corrects`, and top-level `--wake`), `--review "<why>"` (orchestrator marks child thread for human), `--quiet` (thread closes without waking orchestrator). Top-level closes require a fresh `tapestry.html`, run a fast-forward push on the store repo if ahead, note commits that landed on `main`, and run [the glance test](../shuttle/configuration.md#the-glance-test) if configured |
| `shuttle ask [fiber] "<question>"` | Raise a non-blocking question (`shuttle.ask`) putting the card in Waiting on you (`--clear` removes it; `--option`, `--default`, `--mode` attach structured choices; top-level requires a fresh `tapestry.html`) |
| `shuttle decide <fiber> <id> [choice]` | Record a reversible structured decision, sensory bend, explicit hold, or premise challenge in the board ledger (`--label`, `--value`, `--note`, `--kind choice\|taste\|challenge\|hold`, `--mode default-go\|hold`, `--default`, `--clear`, `--deliver`, `--clear-ask`, `--origin`, `--local`) |
| `shuttle skeptic <fiber>` | Run an on-demand cross-family fresh-context hostile cold-read on a fiber's outcome, tapestry, and open questions (`--agent`, `--force`, `--no-record`, `--json`), recording a `skeptic` verdict on the board |
| `shuttle thinking "<what you are working out>" [--unsure "<choice>"]` | Put your own words on your light on the Fleet Map (`shuttle.thinking`); new ones replace the last, and no status changes |
| `shuttle handoff [fiber]` | Stamp clean-exit handoff so a fresh worker takes the next slice (fast-forward pushes store repo if ahead; refuses unknown registry agents). Exits non-zero if this session is still running 75 seconds after its terminal was closed, since no successor starts until it ends |
| `shuttle rest [fiber]` | Park in Resting (`status: open`, `horizon: stashed`) and stop any live worker. `--until YYYY-MM-DD\|<fiber>\|<text>` sets a return day or dependency (`--until ''` clears) |

### Work: talk

| Command | Purpose |
| --- | --- |
| `shuttle message <target> [text\|-]` | Send to a fiber, unique session UUID, or full `shuttle://` address (`--attach`, `--file`, `--context-only`, `--wake`, `--fresh`, `--notify-when-idle`, `--notify-wake`, `--from`, `--message-id`, `--json`) |
| `shuttle message [<fiber>] <text> --in <dur>\|--at <time>` | Schedule a durable fiber check-in (RFC 3339, local `YYYY-MM-DD HH:MM`, next `HH:MM`, or Go duration/`d`) |
| `shuttle post <text\|->` | Post a line to a family channel without waking (`--fiber`, `--to human\|<person>\|<fiber>`, `--file`, `--wake`, `--no-reply`, `--option`, `--default`, `--mode`, `--corrects`) |
| `shuttle send-file <path> [path...]` | Publish readable files to the board (`--caption`, `--show`, `--session`) |

### Session discovery and messaging

- **Fiber sends** route through the owning daemon's durable inbox ([The inbox](../dev/inbox.md)), delivering via hook/wake (Claude), terminal follow-up (Codex), or steering (Pi). Plain sends to a cold Claude session past 250k tokens are held as context (escalated after 1h); `--wake` forces a turn, `--context-only` queues without waking, and `--fresh` starts a new session when launch gates allow.
- **Session sends** target one exact conversation (never forwarding to a successor); `SessionEnd` withdraws hook registration, and stale session IDs report the fiber's current worker from the session ledger.
- **Attachments (`--attach`)** transfer up to 8 files (20 MiB total) as SHA-256-verified owner-local copies outside the project. (`--file` supplies message text; `shuttle send-file` publishes artifacts to the board.)
- **Another person's fiber:** messaging a shared-store fiber whose `role` names another person (`<office>/<person>`) crosses via their configured `doorway` ([Two people on one machine](../shuttle/configuration.md#two-people-on-one-machine)). Posts (`shuttle post --to <person>`) cross via doorway when available, else via the shared Git remote ([posts and messages between people](../dev/family-board.md#posts-and-messages-between-people)).
- **`shuttle send-file`** copies files (up to 256 MiB, 30-day retention) into the host's `sent-files/` store beside `events.jsonl` so files from launchd-unreadable paths (e.g., `~/Documents`) still open on the board. `shuttle board <fiber> --files [--json]` lists up to 50 sent files newest-first (falling back to local `events.jsonl` when the daemon is offline).
- **Caller identity** for omitted fibers and `send-file`/`message`/`take`/`thread` resolves from the nearest registered ancestor harness process, else `PI_SESSION_ID` (`AI_AGENT=pi`), else `ANTIGRAVITY_CONVERSATION_ID`, `CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_SESSION_ID`, `PI_SESSION_ID`.

### More

| Command | Purpose |
| --- | --- |
| `shuttle pause <fiber>` | Move to Drafts (`status: open`, schedule kept) and kill any live worker (`--no-kill` keeps it) |
| `shuttle take <fiber> [title]` | Bind the current live session as `<fiber>`'s worker (or move from your current fiber, launching a fresh worker on the source unless `--rest`/`--draft`; `--from`, `--project-dir`, `--agent`, `--role`, `--session-uuid`, `--json`). Fails closed as an unarmed draft if claim fails |
| `shuttle tapestry <fiber>` | Locate a fiber's `tapestry.html` (`--path`, `--url`, `--open`, `--glance`, `--json`) |
| `shuttle inbox ls <fiber-or-key> [--scheduled]` | List pending (or delayed `--scheduled`) inbox entries (`--json`) |
| `shuttle inbox cancel <fiber-or-key> <message-id>` | Cancel a pending inbox entry |
| `shuttle inbox put <address> <message-id> <text>` | Enqueue directly into this host's inbox (`--source`, `--turn`, `--if-costly`, `--not-before`, `--from`, `--derived`; [The inbox](../dev/inbox.md)) |
| `shuttle say "<text>"` | Queue TTS playback on the speaker host in the role's `voice:` (`--fiber`, `--voice`, `--voices`, `--held`, `--play`, `--next`, `--stop`) |
| `shuttle listen` | Read a recorder's spoken day transcript (`--date`, `--fiber`, `--since`, `--recorder`, `--json`) |
| `shuttle meeting start`, `shuttle meeting end` | Pin Listen to the card and transcribe computer + mic audio (`--fiber`; auto-ends after 20m quiet) |
| `shuttle agents`, `shuttle agents resolve <agent>`, `shuttle agents choose`, `shuttle agents init`, `shuttle agents effort <agent> <level>` | Inspect or manage `~/.config/shuttle/agents.json` ([Configuring agents](../shuttle/configuration.md#configuring-agents)) |
| `shuttle quota` | Report live subscription headroom across Claude Max, Antigravity (`agy usage --json`), and GitHub Copilot (`--no-network`, `--json`) |
| `shuttle pulse` | Print a compact four-line fleet summary of hosts, workers, human attention signal, and cached fuel headroom (`--json`) |
| `shuttle change <fiber> [--pr N \| --base B \| --list]` | Bake a `.change.json` diff + optional `--story` companion (or `--cache`, `--check`, `--list` PRs from `shuttle.change.prs`, `--head`, `--repo`, `--name`, `--json`). See [Changes](../concepts/changes.md) |
| `shuttle capture <prompt> --project-dir <dir>` | Launch a worker from a prompt to file and take its own fiber (`--host`, `--agent`, `--effort`, `--chrome`, `--ultracode`, `--json`) |
| `shuttle dispatch <fiber>` | Request immediate dispatch (`--ad-hoc`, `--force`, `--swarm`, `--carry`, `--message`, `--message-file`) |
| `shuttle swarm` | Start, inspect, and collect Antigravity native `/swarm` sessions |
| `shuttle swarm start <fiber> ["<directive>"]` | Configure `shuttle.swarm=true` (defaulting to `agy-neon` at `xhigh`), arm if needed, and dispatch in `/swarm` coordinator mode (`--agent`, `--effort`, `--project-dir`, `--no-force`, `--local`) |
| `shuttle swarm status [<fiber>]` | Show a live swarm's goal, title, worker roster, and post count (`--session`, `--local`, `--json`) |
| `shuttle swarm board [<fiber>]` | Read posts from a live swarm's message board (`--since`, `--limit`, `--full`, `--session`, `--local`, `--json`) |
| `shuttle swarm collect [<fiber>]` | Collect `[done]` posts, worker worktree branches/commits, pending workers, and open blockers (`--session`, `--local`, `--json`) |
| `shuttle kill <fiber\|terminal>` | Stop a live worker or fiberless terminal (e.g. `capture-…`) without changing fiber status (`--host`, `--json`) |

### Operate

| Command | Purpose |
| --- | --- |
| `shuttle daemon start` | Run the selected Mix release in the foreground with an atomic endpoint claim |
| `shuttle daemon stop [--within <dir>]` | Stop the local daemon cleanly and mark shutdown intentional |
| `shuttle daemon status` | Print daemon status and booted `release_path` (exits 2 when down) |
| `shuttle daemon check` | Compare running/installed daemon version and contract against these CLIs |
| `shuttle daemon upgrade` | Download and verify the matching prebuilt daemon release and cycle the supervisor (refuses checkout-built releases) |
| `shuttle daemon release` | Release the host's boot quarantine |
| `shuttle daemon reset <remote>` | Reset a tripped or degraded remote's recovery backoff |
| `shuttle daemon install [options]` | Install the per-user keep-alive supervisor (`--stores`, `--path`, `--log`, `--label`, `--port`, `--print`, `--os`) |
| `shuttle daemon uninstall [--label <name>]` | Remove the keep-alive supervisor |
| `shuttle daemon select-release <path>` | Validate and atomically select a release in `~/.shuttle/repo` for next boot |
| `shuttle daemon snapshot` | Print the local daemon's state snapshot |
| `shuttle daemon remote-control` | Inspect managed `claude remote-control` hosts (`--json`) |
| `shuttle host` | Print host id, class, terminal backend, ambient mode, and listener (`--json`) |
| `shuttle host class <class>` | Set trust class in `host.json` (`single-user`, `shared-multi-user`, `exposed`) |
| `shuttle host ambient [on\|off]` | Show or toggle ambient mode in `host.json` |
| `shuttle host glance [<agent>\|off]` | Show or configure [the glance test](../shuttle/configuration.md#the-glance-test) model |
| `shuttle host check-owner` | Verify Linux `/proc/net/tcp{,6}` ownership of a local TCP daemon listener |
| `shuttle host seed` | Write `$SHUTTLE_HOST` or normalized hostname to `~/.shuttle/host` if absent |
| `shuttle host rex-setup` | Install `share/rex/shuttle.lua` into Rex's config (`--config-dir`, `--source`, `--key`, `--dry-run`) |
| `shuttle remotes ls [--configured]` | List and validate configured + discovered tailnet peers with reach and build info (`--json`) |
| `shuttle remotes add <name>` | Add/replace a remote in `remotes.json` (`--port`\|`--url`, `--ssh`, `--remote-port`, `--remote-socket`, `--display`, `--checkout`) |
| `shuttle remotes rm <name>` | Remove a configured remote (or suppress a discovered peer with `enabled: false`) |
| `shuttle remotes path` | Print `~/.config/shuttle/remotes.json` |
| `shuttle doctor [--store\|--identity]` | Diagnose binaries, host class, listener, identity, store marks, contract, and tmux/Rex (`--store` validates blocks; `--identity` checks federated UIDs) |
| `shuttle version` | Print running daemon version or local Mix release version |
| `shuttle attach <fiber>` | Attach tmux or select a Rex worker in the Rex app |
| `shuttle uninstall <fiber>` | Remove the `shuttle:` block without touching fiber content or live workers |
| `shuttle channels dismiss <key>... [--fiber <uid>]` | Record a channel/line dismissal (`office:`, `pin:`, `hide:`, `show:`, `clear:`, `unclear:`, `read:`, `unread:`, `line:`, `unline:`) |
| `shuttle channels pin <key> [--fiber <uid>]` | Pin a channel in the Channels rail |
| `shuttle channels order <key>...` | Persist Channels rail ordering across the fleet |

Judge remote reach via `shuttle remotes ls` or `/api/v1/fleet`, not shell `curl`/`ssh` (which do not traverse a userspace-Tailscale LocalAPI socket).

### Daemon plumbing

Hidden from `shuttle --help`; invoked by the daemon and hooks:

| Command | Purpose |
| --- | --- |
| `shuttle contract` | Print daemon-facing CLI contract version checked at boot |
| `shuttle mark-runtime <fiber>` | Stamp `shuttle.runtime` continuation fields (`--dispatched-at`, `--session`, `--run-id`, `--handed-off-at`, `--thread-exit-verb`) |
| `shuttle ls [query]`, `shuttle roles` | Resolved JSON listings read by the daemon |
| `shuttle sent-files clear <fiber> [--path <file>]` | Hide a fiber's (or single absolute path's) sent-files trail up to now |
| `shuttle inbox consume\|record-begin\|record-settle\|pending\|rekey\|thread-state\|thread-put\|routes\|route\|settle` | Durable inbox consumption, transport recording, and thread-result routing ([The inbox](../dev/inbox.md)) |
| `shuttle context-mailbox put\|get\|receiver\|revoke` | Session hook mailbox storage and receiver registration |
