// Parser for Shuttle's unified cross-host board feed,
// `GET /api/v1/fibers/composite`.
//
// The daemon concatenates its own owner feed with each remote daemon's cached
// owner feed into one flat per-fiber list. Every row's liveness was resolved by
// its OWNING host (one observer per fiber, no cross-observer disagreement — the
// property that dissolves the drag-to-drafts bounce), and every row carries an
// `origin` naming the owning host/remote so the view routes worker focus and
// transitions without re-deriving owner from the `shuttle.host` block.
//
// This is the generalization of the backend's `extractRemoteFiberDocuments`:
// where that parsed only remote owner feeds, the composite feed makes local and
// remote rows the same wire shape, so one parser handles both.
//
// Wire shape (post JSON encoding, string-keyed):
//   {
//     host: string,                 // the local composer's own host id
//     fibers: [
//       {
//         felt_store: string,       // owning store path
//         path: string,             // fiber path relative to .felt/
//         fiber: {...felt JSON...}, // → mapFeltJsonToFiber
//         column: string,           // owner-served Desk column (drafts, in_flight, …)
//         turn: string,             // owner-served turn (question, idle, working, …)
//         runtime?: { state, tmux_session?, session_uuid?, phase?, phase_since?, quiet_since?, unanswered_since?, ... } | null,  // owner-served liveness
//         dir?: string,             // fiber's own dir (embed/image base), owner-resolved
//         report_path?: string,     // companion page, owner-resolved
//         origin: string,           // owning host/remote name
//       }, ...
//     ],
//     origins: {
//       "<name>": {
//         kind: "local" | "remote",
//         stale: boolean,
//         last_polled_at?: string,  // only while stale: when its rows date from
//         last_error?: string,
//         fiber_count: number,
//         cache?: { state },        // the owner's cache state
//       }, ...
//     },
//   }

import { mapFeltJsonToFiber, type Fiber } from './KanbanFiber.js';
import type { DeskColumn, ScheduledMessage, UnreadableFiber } from './KanbanTypes.js';
import { parseSwarmSummary, type SwarmSummary } from './swarmTypes.js';
import { TURN_WORD, type Turn } from './turn.js';

/** The owner's `column`, in the board's names. */
export const WIRE_COLUMN: Record<string, DeskColumn> = {
  drafts: 'drafts', in_flight: 'inFlight', awaiting_review: 'awaitingReview', orchestrator_review: 'orchestratorReview',
  tempered: 'tempered', discarded: 'composted', resting: 'resting', roles: 'roles',
};
const TURNS = Object.keys(TURN_WORD) as Turn[];

/**
 * The owning daemon's worker for one fiber. The daemon emits a `runtime` only
 * for a fiber in its running map, so the record's presence IS the liveness
 * observation; `state` says whether that worker is running or stuck.
 */
interface CompositeRuntime {
  /** `running` for a live worker; `blocked` for a worker whose launch failed. */
  state: 'running' | 'blocked';
  /** Owner-served tmux session name for a CLI worker — the terminal handle.
   * App workers have none. */
  tmuxSession?: string;
  terminalBackend?: 'tmux' | 'rex';
  /** The Rex session holding this worker's family, by its label. */
  rexSession?: string;
  agent?: string;
  sessionUuid?: string;
  /** Owner-served activity category: `"attention"` (stopped on a harness
   * prompt), `"waiting"` (turn ended, nothing running under it) or
   * `"working"` (mid-turn, or idle over work it started), plus the identity
   * phases. The board reads it through `turnOf`. Absent until the worker's
   * first hook event. */
  phase?: string;
  /** Owner-served instant, epoch ms, at which the worker entered its current
   * `phase`: began its turn, ended it, or stopped on a prompt. Tool calls
   * inside a phase leave it, so the feed holds still while a worker works.
   * Absent until the worker's first hook event. */
  phaseSince?: number;
  /** Owner-served: a working worker with no hook event for the owner's silence
   * floor (ten minutes) is quiet, and this is the instant of its last event.
   * Absent otherwise. */
  quietSince?: number;
  /** Owner-served: when the message was sent that the worker never answered,
   * even after Shuttle put it again. Absent otherwise. */
  unansweredSince?: number;
  /** Owner-observed launch instant of the current worker, epoch milliseconds. */
  startedAt?: number;
  /** Owner-served: where a phone opens this worker — the claude.ai bridge URL
   * the session wrote into its own transcript. Absent when never bridged. */
  sessionLink?: string;
  launchError?: string;
  /** Owner-served Antigravity `/swarm` summary for a running coordinator. */
  swarm?: SwarmSummary;
}

/** Owner-served operational pulse clock, separate from worker liveness. */
interface PulseRuntime {
  next_tick?: string | null;
  last_tick?: string | null;
  state: 'scheduled' | 'held' | 'paused' | 'unsupported' | 'sending';
}

export interface CompositeEntry {
  /** Owning host/remote name (the feed row's `origin`). Routes worker focus and
   * transition writes; this is the value to pass back as the `/transition`
   * `origin`. */
  origin: string;
  /** Nearest ancestor constitution, owner-resolved; null is a root. */
  orchestrator?: string | null;
  scheduledMessages?: ScheduledMessage[];
  /** The person whose Shuttle the fiber belongs to, when it is another fleet's: its row holds what they posted here. */
  from?: string;
  /** Owning felt store path on the owning host. */
  feltStore: string;
  /** Fiber path relative to the owning `.felt/` root. */
  path: string;
  fiber: Fiber;
  /** Owner-served Desk column (`Shuttle.Lifecycle.column/3`). */
  column: DeskColumn;
  /** Owner-served turn (`Shuttle.Lifecycle.turn/5`). */
  turn: Turn;
  /** Owner-served liveness — present iff the owning daemon holds a worker for
   * this fiber. The single reconciled liveness observation per fiber. */
  runtime?: CompositeRuntime;
  /** Owner-computed pulse clock; the board never schedules ticks itself. */
  pulse?: PulseRuntime;
  /** Owner-served failure before a worker could be registered. */
  dispatchError?: string;
  /** Owner-served boot-quarantine hold — true iff the owning daemon is
   * withholding this fiber as a genuinely-fresh launch in `pending_launch`
   * (awaiting `shuttle daemon release`). Distinct from `runtime` (a live worker)
   * and from an idle-active card. Served through the per-fiber feed by the
   * owning host, so it works cross-host with no board-side global-state lookup. */
  held?: boolean;
  /** Ms timestamp the hold began (`parked_at`), for a "held Nm" tooltip. */
  heldSince?: number;
  /** Owner-served: the fiber's store is notes only on the owning host, so
   * nothing in it starts work there. */
  notesOnly?: boolean;
  /** Absolute path to the fiber's own directory on the owning host
   * (`dirname(felt.path)`), owner-resolved. The base a relative `:::{embed}` /
   * image in the body resolves against before the `/file` route reads it.
   * Present for every fiber a current-build daemon serves. */
  dir?: string;
  /** Absolute path to the companion page (`tapestry.html`, `artifact.html` or `report.html`),
   * when the owning daemon resolved one. */
  reportPath?: string;
  /**
   * Other origins that served this same fiber, set by `dedupeMirroredRows` on
   * the row it kept. A git-synced store is served by every daemon that has it
   * on disk, so one fiber can arrive several times; the board shows ONE card
   * and names the other hosts on it rather than pretending they don't exist.
   * Absent for the ordinary single-origin row.
   */
  mirroredOrigins?: string[];
}

export interface CompositeOrigin {
  kind: 'local' | 'remote';
  /** True when this origin's feed is stale (an unreachable remote keeps its
   * last-known rows but is flagged, not dropped). */
  stale: boolean;
  /** When a stale origin's rows date from; absent while fresh. */
  lastPolledAt?: string;
  lastError?: string;
  fiberCount: number;
  /** Unreadable fiber files currently reported by this origin. */
  unreadable?: UnreadableFiber[];
}

export interface CompositeFeed {
  /** The local composer's own host id. */
  host: string;
  entries: CompositeEntry[];
  origins: Record<string, CompositeOrigin>;
}

/**
 * Parse the composite feed body. Defensive like the backend parser: a row
 * missing `felt_store`/`path` or whose `fiber` doesn't map is skipped rather
 * than failing the whole board (a single malformed remote row must not blank
 * the kanban).
 */
export function parseCompositeFeed(body: unknown): CompositeFeed {
  const root = isRecord(body) ? body : {};

  const host = typeof root.host === 'string' ? root.host : '';

  const entries: CompositeEntry[] = [];
  for (const item of arrayOfRecords(root.fibers)) {
    const feltStore = typeof item.felt_store === 'string' ? item.felt_store : undefined;
    const path = typeof item.path === 'string' ? item.path : undefined;
    const fiber = mapFeltJsonToFiber(item.fiber);
    if (!feltStore || !path || !fiber) continue;

    const origin = typeof item.origin === 'string' && item.origin ? item.origin : host;
    const runtime = parseRuntime(item.runtime);
    const pulse = parsePulseRuntime(item.pulse);
    const held = item.held === true;
    const heldSince = typeof item.held_since === 'number' ? item.held_since : undefined;
    const notesOnly = item.notes_only === true;
    const dir = typeof item.dir === 'string' ? item.dir : undefined;
    const reportPath = typeof item.report_path === 'string' ? item.report_path : undefined;

    const orchestrator = typeof item.orchestrator === 'string' && item.orchestrator ? item.orchestrator : null;
    const dispatchError = typeof item.dispatch_error === 'string' && item.dispatch_error ? item.dispatch_error : undefined;
    const column = WIRE_COLUMN[String(item.column)] ?? 'drafts';
    const turn = TURNS.includes(item.turn as Turn) ? item.turn as Turn : 'none';
    const scheduledMessages = Array.isArray(item.scheduled_messages) ? item.scheduled_messages.filter((e): e is ScheduledMessage => isRecord(e) && typeof e.id === 'string' && typeof e.not_before === 'string' && typeof e.text === 'string') : undefined;
    const from = typeof item.from === 'string' && item.from ? item.from : undefined;
    entries.push({ origin, orchestrator, from, scheduledMessages, feltStore, path, fiber, column, turn, runtime, pulse, dispatchError, held, heldSince, notesOnly, dir, reportPath });
  }

  const origins: Record<string, CompositeOrigin> = {};
  if (isRecord(root.origins)) {
    for (const [name, raw] of Object.entries(root.origins)) {
      if (!isRecord(raw)) continue;
      const unreadable = parseUnreadable(raw.unreadable);
      origins[name] = {
        kind: raw.kind === 'local' ? 'local' : 'remote',
        stale: raw.stale === true,
        lastPolledAt: typeof raw.last_polled_at === 'string' ? raw.last_polled_at : undefined,
        lastError: typeof raw.last_error === 'string' ? raw.last_error : undefined,
        fiberCount: typeof raw.fiber_count === 'number' ? raw.fiber_count : 0,
        ...(unreadable.length ? { unreadable } : {}),
      };
    }
  }

  return { host, entries, origins };
}

function parseUnreadable(value: unknown): UnreadableFiber[] {
  const out: UnreadableFiber[] = [];
  for (const item of arrayOfRecords(value)) {
    const path = typeof item.path === 'string' && item.path ? item.path : undefined;
    const error = typeof item.error === 'string' && item.error ? item.error : undefined;
    if (!path || !error) continue;
    const entry: UnreadableFiber = { path, error };
    if (typeof item.id === 'string' && item.id) entry.id = item.id;
    if (typeof item.uid === 'string' && item.uid) entry.uid = item.uid;
    out.push(entry);
  }
  return out;
}

function parsePulseRuntime(value: unknown): PulseRuntime | undefined {
  if (!isRecord(value) || !['scheduled', 'held', 'paused', 'unsupported', 'sending'].includes(String(value.state))) return undefined;
  const iso = (v: unknown): string | null | undefined =>
    v === null ? null : typeof v === 'string' && v ? v : undefined;
  return {
    state: value.state as PulseRuntime['state'],
    next_tick: iso(value.next_tick),
    last_tick: iso(value.last_tick),
  };
}

function parseRuntime(value: unknown): CompositeRuntime | undefined {
  if (!isRecord(value)) return undefined;
  const session = value.tmux_session;
  const tmuxSession = typeof session === 'string' && session.length > 0 ? session : undefined;
  const sessionUuid = typeof value.session_uuid === 'string' && value.session_uuid.length > 0
    ? value.session_uuid
    : undefined;
  // A record that neither names a worker nor states one observes nothing.
  if (!tmuxSession && !sessionUuid && typeof value.state !== 'string') return undefined;
  const state = value.state === 'blocked' ? 'blocked' : 'running';
  const phase = typeof value.phase === 'string' && value.phase.length > 0 ? value.phase : undefined;
  const phaseSince = typeof value.phase_since === 'number' ? value.phase_since : undefined;
  const quietSince = typeof value.quiet_since === 'number' ? value.quiet_since : undefined;
  const unansweredSince = typeof value.unanswered_since === 'number' ? value.unanswered_since : undefined;
  const launchError = typeof value.launch_error === 'string' && value.launch_error ? value.launch_error : undefined;
  const sessionLink =
    typeof value.session_link === 'string' && value.session_link.startsWith('https://')
      ? value.session_link
      : undefined;
  const agent = typeof value.agent === 'string' ? value.agent : undefined;
  const startedAt = typeof value.started_at === 'number' && Number.isFinite(value.started_at) ? value.started_at : undefined;
  const terminalBackend = value.terminal === 'rex' || value.terminal === 'tmux' ? value.terminal : undefined;
  const rexSession = typeof value.rex_session === 'string' && value.rex_session ? value.rex_session : undefined;
  const swarm = parseSwarmSummary(value.swarm);
  return { state: launchError ? 'blocked' : state, tmuxSession, terminalBackend, rexSession, agent, sessionUuid, phase, phaseSince, quietSince, unansweredSince, startedAt, sessionLink, launchError, ...(swarm ? { swarm } : {}) };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function arrayOfRecords(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord);
}
