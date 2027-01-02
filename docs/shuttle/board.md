# The board

The daemon serves the board at `http://127.0.0.1:4000/`: two full-page views behind hotkeys `1`–`2` and a settings sheet on `⌘,` (or bare `,`). It stores no state of its own — everything is a view over polled fibers and host-local [ledgers](telemetry.md). The daemon tells open pages when the board changed, and they read the changed rows at once, at most every 3 s; a page that no such message reaches still reads the board every 15 s.

| Key | View | What it answers |
| --- | --- | --- |
| `1` | **Desk** (`#/desk`) | What waits on you, what is working, what awaits review, and what rests |
| `2` | **Channels** (`#/channels`, `#/board`) | Where the work talks to you: a channel per line of work, a thread per worker |
| `⌘,` / `,` | **Settings** | Every operator config file on any host in the fleet |

A constitution deep-links at `#/board/<uid>@<owner>/<document>`; Back returns to the view you opened it from ([The reader](#the-reader)).

## Desk — six sections

What is live (**Waiting on you**, **Working**, **Awaiting review**, top to bottom) stands beside a narrower shelf (**Drafts**, **Resting**, **Roles & standing**); in a window under 900px the shelf follows below. A section is as tall as what it holds, and an empty one is a single line. Each holds family cards (a top-level constitution with its threads at any depth), placed in the first matching section:

| Section | Holds a family when |
| --- | --- |
| **Waiting on you** | Any member has an open `shuttle ask`, an unhandled post/question addressed to you, a worker stopped at a prompt, a worker that never answered its last message, or a launch failure. |
| **Awaiting review** | Nothing waits on an answer, and a member is closed for your review (top-level, orchestrator-marked `--review`, or orphaned thread). |
| **Working** | Nothing waits on you, and a member has a live worker. |
| **Roles & standing** | Quiet, and its top-level is a seat (resting or pulsed) or a standing constitution. |
| **Resting** | Quiet, and its top-level is at rest (`horizon: stashed`). |
| **Drafts** | Quiet otherwise (draft, boot-quarantine hold, or notes-only armed fiber). |

Tempered or discarded top-level families stay off the Desk unless a member still waits or works.

![The Desk with fictional workshop work: the participant guide and venue access working, the programme and venue decision awaiting review, and two drafts on the shelf below.](../assets/board-desk.jpg)

*The cards use fictional data.*

### One state

`attentionOf` (`ui/src/board/attention.ts`) drives every state dot across Desk, Channels, and constitution views:
- **Waiting on you** (gold dot) — unhandled post/question/close addressed to you, open `shuttle ask`, stopped/failed turn, or closed for your review.
- **Working** (blue dot; breathing mid-turn, still when idle) — live worker.
- **Quiet** (hollow dot) — drafts, rest, seats, boot holds, orchestrator-only closes, verdicts.

### A family card

Each card is its top-level's thread row (state dot, slug, what it wants or last said, and age), then one for every waiting member and every live member. On the shelf, a row's age gives way to when it returns or next runs. A waiting post carries a ✓ to clear it (with 6s undo). Clicking a member row opens that member's view; clicking elsewhere opens the top-level's. Waiting on you's header has `+` (Stash draft) and Working's has `✶` (Capture by voice). On a phone, the three columns paginate under tabs above the shelf.

### Moving work by hand

On the Desk page (`/desk`, the Desk tab in Rex), drag a card or a member's row with the mouse. The sections that take it say what a drop there does, and **Temper** and **Discard** appear at the foot of the window.

The Queue (`/queue`, **Queue** beside the Desk's search, or the Queue tab in Rex, `⌥⌘4`) goes through what waits on you one thread at a time: what it asks or says, its tapestry, and its reply box. Replying, picking a choice, giving a verdict or **Mark read** moves on to the next; `j` and `k` (or `→` and `←`) step without answering, and what you pass over comes round again at the end.

| Drop on | What happens |
| --- | --- |
| **Working** | A new worker starts. A paused schedule runs now and resumes. |
| **Awaiting review** | It closes for review. |
| **Drafts** | It becomes a draft; the day a rest was to end is cleared. |
| **Resting** | It rests, keeping a return day still ahead. |
| **Roles & standing** | A seat rests, or a schedule pauses. |

All but the first stop a live worker. Nothing is written for five seconds: **Undo** or `z` takes the drop back, and closing the page in that time leaves the card where it was. A dragged top-level moves alone, so its family stays in the section its other members hold it in. `Esc` puts back a card in the air. **Waiting on you** takes no drop, since only a worker's word puts a card there. On a touch screen, hold a row for the same acts as a menu.

<a id="attach"></a>
### Open a worker

Press `c` (or `.`) or click the conversation icon (›_) to open the remembered destination; long-press or right-click to choose between destinations (Rex app, `shuttle attach`, or Claude Remote Control web/app). See [Opening conversations](conversations.md).

### Desk keyboard & Find

- **Navigation:** `j`/`k` (or `↓`/`↑`) step cards/rows; `g`/`G` jump to first/last in section; `h`/`l` (or `←`/`→`) step sections; `Enter`/`o` opens; `Esc` clears selection; `?` shows help.
- **Selected-row actions:** `c` (open conversation), `a` (close for review), `s` (rest / pause / resume schedule), `t` (temper), `x` (discard), `z` (undo latest verdict).
- **Find (`/`):** scoped to the current channel or constitution (chip in field; Backspace clears to whole-board search). Whole-board Find searches **Constitutions** (by name/id and daemon body search `GET /api/v1/search`), **Channels** (including hidden), **Said** (posts/questions/closes), **Files**, and **Search transcripts** (`⌘↵`/`Ctrl↵`).

## Channels — where the work talks to you

Hotkey `2` opens Channels. A constitution speaks in its own `shuttle.channel`, else its nearest ancestor's, else `#misc` (catch-all shown while waiting or active within the week). Each channel's chair (topmost non-standing seat, else eldest top-level) supplies the header pages and bottom console.

**Core contract:**
1. **Persistent stream:** nothing leaves the stream when read; opens to oldest unread/waiting (or last 8) with a **New** divider. Unanswered questions float to the foot of the channel under an **Open question** hairline so they are always easy to find. Escape marks the channel read (`Shift-Esc` marks all).
2. **Rail counts:** what you have not read, the same on every device: a gold disc for the lines that want something of you, a ringed numeral for the rest. Scrolling past a line reads it only if it asks nothing. Unanswered questions stay loud until answered or cleared; marking read (a line's ✓, or the whole channel) puts down closes for review, posts and stops without deciding anything — a close stays unjudged on the Desk and in the stream, and the channel keeps a small hollow gold ring. Only something you had not been shown counts again.
3. **In-stream settlement:** unanswered questions carry **Answered** (`e`; one click clears the ask via `ask-clear`); waiting posts, closes for review and stops carry ✓ (`e`; 6s undo) to mark them read; closes for review also carry Temper and Discard, before and after; `t` opens a post's tapestry; `c` opens the chair's conversation.
4. **Files & previews:** HTML pages and images preview in fixed-height boxes so the stream does not jump; non-visual files render as 56px cards; clicking opens the file in the reader.
5. **Thread margin:** fine colour-coded fibres down the stream's left show each thread's starts, handoffs, posts (collaterals with state drops), and ends (arbors for tempered/closed/discarded/rested), gathering quiet threads into a neutral strand with an active-thread counter in the gutter.
6. **Rail management:** waiting channels float to the top; drag or `Alt+↑`/`↓` to reorder; right-click or menu for **Hide**, **Pin/Unpin**, **Move to bottom**, **Move a thread…**, and **Archive** (6s undo). Order, pins, and hides sync across devices via `shuttle channels`. **Jump to** filters the rail; `/` searches inside the open channel. `[` or sideways swipe toggles the rail.

### The reader

Opening a constitution, item, or file enters the reader: one full-width frame with back, title, sent-files toggle, Expand, Download, and document menu. A Constitution with a `project_dir` adds a **Change** page that bakes diffs on open (or lists `shuttle.change.prs` from GitHub). Open files are live-watched and fall back to retained send copies when originals are unreadable ([Companions](../concepts/companions.md#sent-files-shuttle-only)).

**The board and Rex move apart.** Opening a card, reader page, thread row or channel item moves neither Rex nor voice, and switching workers in Rex leaves the board where it is. Opening a conversation (`c`, `.` or ›_) is what goes to Rex. Rex keeps focused, asking, and active-turn windows visible, hiding backgrounded windows after thirty minutes while their workers keep running.

**The console** docks under every constitution page and channel:
- Head: channel/slug path, context size (tinted verdigris → red as the window fills), Claude prompt-cache warm dot (red ring when cold), and acts (Open conversation, Settings, Constitution).
- Message line: Enter sends (typed into a live worker, fresh after clean handoff, or resumed on dirty exit via `resume_mode: continue`; empty Enter does nothing in Channels), Start/Resume, and New session.
- **Listen:** single mic toggle (off → unmuted → muted). Muted speech is held up to 6 hours with **Recover** to transcribe straight into **Today's transcript** (never sent to a worker; [Muted speech](../reference/api.md#muted-speech)). Menu `▾` switches routes (off, Follow me, Pin to this card, Start/End meeting — auto-ends after 20m quiet), quiet seconds, and Today's transcript.

**Back & keys:** Back (`‹`, `Esc`, browser Back, right swipe) returns directly to Desk or Channels in one step (or out of full screen to the constitution view first). Keys: `h`/`l` step pages, `j`/`k` step constitutions, `J`/`K` step Desk sections, `b` goes up to orchestrator, `d`/`u`/`Space` scroll, `Enter`/`o` expand, `c` opens conversation, `t`/`x`/`a`/`s` act on the constitution view, `Alt+arrows` navigate while typing, `?` shows help.

### A constitution's view

Every constitution opens one consistent single-column view:
- **Orchestrators:** pinned ancestor thread rows above the view (click or pull down past top to climb).
- **Head:** state dot, slug, waiting/quiet label, age, page buttons (constitution, tapestry, sent-files list, Change `±`), conversation, settings, and lifecycle verdicts (plus **Release boot quarantine** when held).
- **Words:** newest board post, open question, or review note.
- **Threads:** waiting and live child rows (waiting descendants nested beneath) plus a collapsible `N quiet` toggle.
- **Tapestry:** inline preview (up to 320px) of `tapestry.html` or newest sent file; click or press `l` to unfold in place (with `‹ 1 / n ›`, full-screen toggle, and `←`/`→` stepping).

### Where voice goes

With **Follow me** on, voice goes to the fiber last in view in Rex; nothing on the board changes that but the Listen menu's own pin or meeting. Cold targets require a closing standalone `"send"` (or `"sent"`) clause; pinned targets deliver every batch and start cold workers. All utterances stay in the recorder's day transcript (`shuttle listen`).

## The Fleet Map (`/map`)

The Fleet Map renders your stores as a landscape of continents, towns (folders), and buildings (notes and threads): kilns smoke while a thread runs, lighthouses ask you something, windows light up on recent edits, and footpaths trace where agents move between notes.

- **Now (`w`):** lists threads waiting on you, what is running, and what finished since you last looked; `j` flies to the next waiting thread and `r` walks through running work.
- **Notes (`t`):** shows each place's size and untended loose ends (`felt ls --untended`), cold threads, duplicate titles, crowded folders, and **Tidy this up** / **Move** actions.
- **Start here (`s`):** opens the New Thread form pre-filled with the selected place's host, project, and parent path.
- **Acting from the map & talking lights:** click a lighthouse or running kiln to read what its worker is working out and least sure of (`shuttle thinking`), answer it in place, or choose **Open in Rex**.
- **Moving the map:** drag to pan, pinch or scroll to zoom, twist two fingers (or right-drag / `Shift`-scroll / `Shift`-arrows) to turn, slide two fingers up or down to tilt, and tap the compass to face north again.

## Phone widgets

Shuttle serves still-picture phone widgets for Home Screen and Lock Screen views of the **Desk**, newest **Posts**, **Tapestries**, and the **Fleet Map**, with paging and deep links straight back into the thread or map. See [Phone widgets](../dev/widgets.md) for the widget routes and rendering model.

## The board bundle

Prebuilt daemon releases ship `ui/dist` inside `priv/`. In a source checkout, build it with `make ui` (`make build` and `make restart` include it; `SKIP_UI=1` skips it; `SHUTTLE_UI_DIST` overrides the directory). Without a built bundle, `/` returns 404 while `/api/v1` remains usable.

## Settings

`⌘,` (or bare `,`, or ⚙︎) opens the settings overlay for any host in the fleet:

| Section | Backing file / scope |
| --- | --- |
| **Conversations** | Browser-local preferred opener (Rex, terminal, Claude browser/app) |
| **Notes & tasks** | `stores.json` (`felt_stores` vs `notes_only` ticks; read-only if `SHUTTLE_STORES` is pinned) |
| **Project folders** | `projects.json` (Stash/Capture picker projects) |
| **Worker agents** | Effective `agents.json` registry + per-agent default-effort overrides |
| **Connected hosts** | `remotes.json` + discovered peers, reachability, and builds |
| **Access & listening** | Host trust class (`host.json`) and caller policy |
| **Daemon status** | Build, CLI contract, poll health, running workers, boot quarantine |

Every host config section offers an advanced raw-text editor validated by the owning CLI before saving ([The operator files](../reference/api.md#the-operator-files)). `~/.shuttle/host` is intentionally excluded because the daemon freezes its host ID at boot.

If a card never appears at all, check [Sharp edges](troubleshooting.md) and [Dispatch eligibility](lifecycle.md#dispatch-eligibility).
