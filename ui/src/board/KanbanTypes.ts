import type { SwarmSummary } from './swarmTypes.js'
import type { Turn } from './turn.js'

/** Column identifier within the Now surface — also doubles as the API target. */
export type ColumnKind = 'drafts' | 'inFlight' | 'awaitingReview' | 'tempered' | 'composted'
/**
 * Where a card stands, as its owning daemon serves it (`Shuttle.Lifecycle`):
 * a lifecycle column, a closed thread its orchestrator reviews
 * (`orchestratorReview`), or at rest — put down, or a standing constitution
 * between firings (`resting`), or a seat (`roles`).
 */
export type DeskColumn = ColumnKind | 'orchestratorReview' | 'resting' | 'roles'
export type HorizonKind = 'now' | 'stashed'

/** The two shapes a shuttle block can take — the values `shuttle
 *  reshape` accepts and the daemon's lifecycle controller allows. */
export type ShuttleKind = 'oneshot' | 'standing'

/** A `shuttle.project_dir` read off an ancestor fiber: the directory and the
 *  ancestor it came from. */
export interface InheritedProjectDir {
  path: string
  from: string
}

export interface ScheduledMessage { id: string; not_before: string; text: string; from?: string }

/** A person of another fleet, as the board names them. */
export const personName = (person: string): string => person.charAt(0).toUpperCase() + person.slice(1)

export interface KanbanCard {
  scheduledMessages?: ScheduledMessage[]
  /** Nearest ancestor constitution; absent on older feeds and plain notes. */
  orchestrator?: string | null
  /** Its orchestrator is named but not on the board, so its review falls to the human. */
  orphan?: boolean
  id: string
  /** Intrinsic frontmatter ULID when present. */
  uid?: string
  name: string
  path: string
  /**
   * Origin that contributed this fiber — the composite row's `origin`: the
   * serving daemon's own host id, or the name of the remote it came from.
   * Routes owner-addressed writes and drives the "waiting on `<hostname>`"
   * stale badge and the drag-disable when that origin is disconnected.
   */
  originId: string
  /** The person whose fiber this is, when it belongs to another fleet's Shuttle. The card holds their posts: the human may answer, and nothing here can launch, move or close it. */
  from?: string
  /**
   * The owning host's felt store path (the feed row's `felt_store`, e.g.
   * `/home/user/store` for a remote-host card). Threaded into owner-routed
   * fiber reads so the workspace reader reads the OWNER's copy, not the
   * git-synced local one.
   */
  feltStore?: string
  /**
   * Absolute path to the fiber's own directory on the owning host
   * (`dirname(felt.path)`). The base the workspace reader resolves a relative
   * `:::{embed}` / markdown image against before handing it to the `/file`
   * route. Absent for remote-origin fibers served by an older daemon and for
   * fibers felt carries no path for; the reader then falls back to a placeholder.
   */
  fiberDir?: string
  /** Owner-resolved companion page (`tapestry.html` or `report.html`), when present. */
  reportPath?: string
  status: string
  /** Its owner-served Desk column. */
  column: DeskColumn
  /** Whose move it is, as its owner serves it; `turnOf` adds what only this board knows. */
  turn: Turn
  outcome?: string
  /** When the outcome was written (`outcome_at`). */
  outcomeAt?: string
  /** Bundled theme for this channel; Desk surfaces do not consume it. */
  theme?: string
  due?: string
  tags?: string[]
  createdAt: string
  closedAt?: string
  /** File mtime the owning daemon reports (`modified_at`). Tracks last activity
   * — a launch/rest/edit rewrites the frontmatter. */
  modifiedAt?: string
  tempered?: boolean
  /**
   * The owning daemon's worker for this fiber: `running`, or `blocked` (an app
   * launch or conversation that failed and waits on a human, explained by
   * `launchError`). Absent when the daemon holds no worker for the fiber. This
   * is the card's liveness — ask it through `hasLiveWorker`, never through
   * `tmuxSession`, which only CLI workers have.
   */
  workerState?: 'running' | 'blocked'
  /** Owner-served live harness checklist, absent without a tracked worker. */
  /**
   * The live worker's terminal session name, used by attach and session history.
   */
  tmuxSession?: string
  terminalBackend?: 'tmux' | 'rex'
  /** The Rex session holding this worker's family, by its label. */
  rexSession?: string
  /**
   * The daemon's report of the live worker: `working` (busy, or idle over
   * work it started), `waiting` (its turn ended with nothing running under
   * it), `attention` (stopped on a harness prompt), `blocked` (the worker is
   * `workerState: 'blocked'` with `launchError`), or `identity_pending` /
   * `identity_failed`. Read it through `turnOf` (turn.ts), which joins it
   * with `ask` and `launchError` into the one turn every surface draws.
   * Absent when there is no worker, or before a live worker's first
   * activity event.
   */
  runtimePhase?: string
  /** Non-blocking request for the human's view; the worker keeps working. */
  ask?: { text: string; at: string }
  /** Why a thread's orchestrator sent it to the human's review, and when. */
  reviewMark?: { note: string; at: string }
  /** Durable explanation for a blocked app launch. */
  launchError?: string
  /**
   * The instant, epoch ms, the live worker's turn last changed: it began its
   * turn, ended it, or stopped on a prompt (the feed's `phase_since`), or its
   * launch before its first hook event. The turn's age and a working family's
   * place on the Desk read from it. Absent for worker-less cards.
   */
  lastActivityAt?: number
  /** A working worker silent past the owner's floor: the instant of its last
   * hook event (the feed's `quiet_since`). */
  quietSince?: number
  /** When the message was sent that the live worker never answered, even after
   * Shuttle put it again (the feed's `unanswered_since`). */
  unansweredSince?: number
  /** Owner-observed launch instant of the current worker, epoch milliseconds. */
  workerStartedAt?: number
  /**
   * True when the owning daemon is holding this fiber under boot quarantine — a
   * genuinely-fresh launch parked in `pending_launch`, awaiting
   * `shuttle daemon release`. Distinct from `workerState` (a live worker) and from
   * an idle-active card: it reads as "held, awaiting release", not "running" or
   * "idle between workers". Served per-fiber by the owning host.
   */
  held?: boolean
  /** Ms timestamp the boot-quarantine hold began (`parked_at`), for a tooltip. */
  heldSince?: number
  /** Its store is notes only on the owning host: no worker starts from it there. */
  notesOnly?: boolean
  /**
   * `shuttle.runtime.dispatched_at` — the INSTANT the owning daemon launched
   * the most recent worker. Rides the composite feed inside felt's `shuttle`
   * map (felt serializes the whole block), so no daemon change was needed to
   * surface it. Opens the fiber page's session-window line.
   */
  dispatchedAt?: string
  /**
   * `shuttle.runtime.handed_off_at` — the INSTANT the worker stamped on a clean
   * exit. A stamp OLDER than `dispatchedAt` belongs to the previous run, not
   * this one; the session-window line treats that as "no clean handoff" rather
   * than computing a negative span.
   */
  handedOffAt?: string
  /**
   * Where a phone opens the live worker: the claude.ai bridge URL its session
   * wrote into its own transcript, stamped by the owning daemon on the feed
   * row's `runtime` (see `Shuttle.SessionLink`). Present only for a live CLI
   * worker (`tmuxSession`), and only for a session that was bridged.
   */
  sessionLink?: string
  /** Native desktop app route; never treated as a phone universal link. */
  /**
   * `shuttle.runtime.session_uuid` — the harness session the daemon most
   * recently launched for this fiber, and the key that says WHICH session
   * `sessionLink` points at. The tmux session name (`tmuxSession`) is keyed
   * on the fiber's uid and so is byte-for-byte identical across dispatches;
   * this is not. Absent for a codex/pi worker until the scrape backfills it.
   */
  sessionUuid?: string
  /**
   * `shuttle.agent` — the agent to dispatch with. Present when the fiber
   * has a shuttle block and the block specifies an agent.
   */
  shuttleAgent?: string
  /** `shuttle.runtime.agent` — the agent of the last launch, set or chosen. */
  shuttleRanAgent?: string
  /**
   * `shuttle.effort` — reasoning-effort axis (a harness-native token, e.g.
   * `high`, `xhigh`, `max`). Absent resolves to the agent registry's concrete
   * default. Drives the effort select in the fiber page's agent picker.
   */
  shuttleEffort?: string
  /**
   * `shuttle.chrome` — browser-automation axis (claude harness only). Present
   * (true) when the block enables `--chrome`; drives the chrome toggle in the
   * fiber page's agent picker.
   */
  shuttleChrome?: boolean
  /** `shuttle.ultracode` — Claude Code's ultracode, beside any effort (claude harness only). */
  shuttleUltracode?: boolean
  /** `shuttle.swarm` — true when this fiber is configured for Antigravity `/swarm`. */
  shuttleSwarm?: boolean
  /** Live Antigravity swarm summary stamped onto the coordinator's runtime entry. */
  swarm?: SwarmSummary

  workerAgent?: string
  /**
   * `shuttle.host` — the daemon that owns this fiber's dispatch (e.g.
   * `cluster-a`, `my-laptop`). Routes a force-dispatch to the owning daemon and
   * tells the human where a worker will run.
   */
  shuttleHost?: string
  /**
   * `shuttle.kind` — `oneshot` (default) or `standing`. Present iff the fiber
   * has a shuttle block. Drives the kind segmented control in the fiber page
   * and reveals the schedule/tz row when standing.
   */
  shuttleKind?: ShuttleKind
  /**
   * `shuttle.seat` — whether this constitution is an office seat.
   * A seat at rest (not running, not closed) is drawn in the Roles
   * band rather than Drafts or Resting; its lifecycle is a oneshot's or a
   * standing constitution's like any other.
   */
  shuttleSeat?: boolean
  /** `shuttle.channel` — the board channel this constitution speaks in; a thread inherits its parent's. */
  shuttleChannel?: string
  /** `shuttle.blocked_on` — what a resting constitution waits for: a fiber uid, or text. */
  shuttleBlockedOn?: string
  /** `shuttle.role` — the office's slug, its charter's (`roles/<slug>`). */
  shuttleRole?: string
  /** `shuttle.person` — who is responsible under the role. */
  shuttlePerson?: string
  /**
   * `shuttle.schedule.expr` — 5-field cron expression for standing constitutions.
   * Absent on one-shot fibers and on fibers without a shuttle block.
   */
  shuttleSchedule?: string
  /**
   * `shuttle.schedule.tz` — IANA timezone name paired with `shuttleSchedule`.
   * Absent when `shuttleSchedule` is absent.
   */
  shuttleTz?: string
  /** `shuttle.pulse` interval and optional active window. */
  shuttlePulse?: { every: string; window?: { start: string; end: string; tz: string } }
  /** Clock supplied by the owning daemon; timestamps are never inferred locally. */
  shuttlePulseRuntime?: {
    nextTick?: string | null
    lastTick?: string | null
    state: 'scheduled' | 'held' | 'paused' | 'unsupported' | 'sending'
  }
  /**
   * `shuttle.project_dir` — the worker's cwd on the owning host. Echoed back
   * on kind/schedule reshapes (uninstall + reinstall via `:4000/lifecycle`)
   * so the block survives the round trip; falls back to the owning city's
   * project path when absent.
   */
  shuttleProjectDir?: string
  /** `shuttle.change.prs` — the GitHub PRs its Change page follows, in the order named. */
  shuttleChangePRs?: number[]
  /**
   * The nearest ancestor's `shuttle.project_dir` on this card's owning host,
   * for a card whose block names none. A suggestion only: the board offers it
   * when a start is refused for want of a directory, and a human confirms it.
   */
  inheritedProjectDir?: InheritedProjectDir
  /**
   * ISO timestamp of the next cron occurrence, as Shuttle resolves it
   * (`shuttle.resolved.next_due`). Present only for an armed standing
   * constitution (`status: active`); absent in every other case. The
   * timeline sorts and places a sleeping standing constitution by it.
   */
  nextLaunchAt?: string
  /** The schedule as a person says it (`shuttle.resolved.schedule_text`), when it can be said. */
  scheduleText?: string
  /** Raw top-level `horizon:` value from fiber frontmatter, if present. */
  storedHorizon?: HorizonKind
  /** Planning horizon derived from due date and stored `horizon:` value. */
  effectiveHorizon: HorizonKind
  /** True when an imminent `due:` promotes a deferred/stashed fiber into Now. */
  drifted: boolean
  /**
   * Other hosts that also serve this fiber (a git-synced store mirrored across
   * daemons). The board renders ONE card — the locally-owned or freshest row,
   * per `dedupeMirroredRows` — and names the rest here, so a mirrored fiber
   * reads as one thing living in several places rather than as duplicate work.
   * Absent for the ordinary single-origin fiber.
   */
  mirroredOrigins?: string[]
  /**
   * Parse error when the fiber file on disk no longer parses; the card keeps
   * its last-known metadata so its channel and threads stay intact.
   */
  unreadable?: string
  /**
   * Set when the owning daemon is unreachable: its runtime fields are frozen
   * at the last poll (`since`), so they say nothing about the worker now.
   * `turnOf` reads such a worker's turn as unknown.
   */
  originStale?: { since?: string }
  /**
   * True when the fiber carries the `cycle` tag — a named span of time drawn as
   * a band by the temporal views, not a piece of work. A cycle card appears
   * ONLY in `KanbanResponse.cycles`; the read model keeps it out of every
   * lifecycle column, so no desk surface and no column count ever sees one.
   */
  isCycle: boolean
  /**
   * The cycle's opening edge as a BARE CIVIL DAY (`YYYY-MM-DD`), already
   * normalized from frontmatter `start:` — do NOT re-parse it with `new Date`,
   * which reads a civil day as UTC midnight and labels it a day early west of
   * Greenwich (see civilDay.ts). Null on a non-cycle card, and on a cycle whose
   * `start:` is absent or unreadable — `cycleSpan` in KanbanRules resolves that
   * case (and the open-ended one) into two concrete days for drawing.
   *
   * The closing edge is plain `due`, which is already on this card.
   */
  cycleStart: string | null
}

/**
 * Whether the owning daemon holds a worker for this card. A card with one is
 * in flight whatever its document says between workers.
 */
export function hasLiveWorker(card: Pick<KanbanCard, 'workerState'>): boolean {
  return card.workerState !== undefined
}

/**
 * Whether lifecycle mutations must ask the owning daemon to stop a worker:
 * any live worker reported by its owning daemon.
 */
export function hasWorkerToStop(
  card: Pick<KanbanCard, 'workerState'>,
): boolean {
  return hasLiveWorker(card)
}

/**
 * Per-origin freshness signal returned in `/kanban` responses. Stage 3b
 * surfaces this on the cards: stale-origin cards show a "waiting on
 * `<hostname>`" badge and refuse drag, since the remote agent or document
 * feed is unavailable and any mutation would have nowhere reliable to land.
 *
 * Local origin is always 'fresh'. Remote origins are:
 *   • 'fresh'   — agent connected, last fetch landed promptly.
 *   • 'stale'   — agent disconnected or the document fetch failed; cards may
 *     be last-known-good until the feed recovers.
 */
/** A fiber file on a host that failed to parse on the latest listing. */
export interface UnreadableFiber {
  id?: string
  uid?: string
  path: string
  error: string
}

export interface KanbanOriginStaleness {
  status: 'fresh' | 'stale'
  /** Hostname for human-readable badging (e.g. "waiting on cluster-a"). */
  hostname?: string
  /** ISO timestamp; only set when status === 'stale'. */
  staleSince?: string
  /** Unreadable fiber files currently reported by this host, when any. */
  unreadable?: UnreadableFiber[]
}

export interface KanbanResponse {
  /** Descendant constitutions remain searchable and addressable, never standalone Desk cards. */
  threads?: KanbanCard[]
  feltHost: string
  /** Now surface — the desk (3 columns). */
  now: {
    drafts: KanbanCard[]
    inFlight: KanbanCard[]
    awaitingReview: KanbanCard[]
  }
  /** Timeline surface — closed work in `past`, and every armed standing constitution
   *  between runs in `futureDated`, ordered by next launch. One list: how far
   *  off a role's next firing is changes nothing about how it is drawn. */
  timeline: {
    past: KanbanCard[]
    futureDated: KanbanCard[]
  }
  /** Stash surface — dateless deferred work; frontend clusters by containment path. */
  stash: KanbanCard[]
  /** Roles surface — seats at rest (`shuttle.seat`, not running, not closed),
   *  of any kind: quiet on the Desk with the word *seat*. A running seat is
   *  in `now.inFlight`; a closed one awaits review like any other card. */
  roles: KanbanCard[]
  /**
   * Cycles — `cycle`-tagged fibers, each a named span of time. Read ONLY by the
   * temporal views, which draw them as bands behind the work; the Desk never
   * renders this surface and `totals` deliberately omits it, so a cycle can
   * never inflate a column count or land in a Resting cluster.
   *
   * Use `cycleSpan` (KanbanRules) to turn a card into two civil days rather
   * than reading `cycleStart`/`due` directly — it owns the single-day and
   * open-ended cases.
   */
  cycles: KanbanCard[]
  totals: {
    drafts: number
    inFlight: number
    awaitingReview: number
    past: number
    futureDated: number
    stash: number
    roles: number
  }
  /**
   * Per-origin freshness, keyed by `originId`. Always includes `local`
   * and an entry for every remote origin with a snapshot in the store.
   * The frontend reads this to render the "waiting on `<hostname>`"
   * stale badge and to disable drag for stale-origin cards.
   */
  staleness: Record<string, KanbanOriginStaleness>
  generatedAt: number
}
