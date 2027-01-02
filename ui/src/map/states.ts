import { parseSwarmSummary, swarmSummaryEqual } from '../board/swarmTypes.js'
import { LIVE_FIELDS } from './labels.js'
import { hash } from './layout.js'
import type { AtlasLayout, CityInput, CityState, TerrainBundle, Thinking } from './types.js'

/**
 * One map from the daemon's Desk column and turn to the atlas's six city
 * states. Urgent human turns (`question`, `blocked`, or an active `ask`)
 * light a lighthouse (`ask`); closed work waiting on a human verdict renders
 * as a calm review pavilion (`review`); an idle live worker that asked nothing
 * stays `working`. A constitution with no live row falls back to its document.
 */

export interface CityStateInput {
  column?: string | null
  turn?: string | null
  status?: string | null
  horizon?: string | null
  kind?: string | null
  ask?: unknown
}

function hasActiveAsk(ask: unknown): boolean {
  if (typeof ask === 'string') return ask.trim() !== ''
  if (ask && typeof ask === 'object' && 'text' in ask) {
    const text = (ask as { text?: unknown }).text
    return typeof text === 'string' && text.trim() !== ''
  }
  return false
}

export function cityState({ column, turn, status, horizon, kind, ask }: CityStateInput): CityState {
  if (column) {
    if (column === 'tempered' || column === 'discarded' || column === 'composted') return 'closed'
    if (turn === 'question' || turn === 'blocked' || (status === 'active' && hasActiveAsk(ask))) return 'ask'
    if (column === 'awaiting_review') return 'review'
    if (column === 'in_flight') return 'working'
    if (column === 'drafts') return 'draft'
    return 'resting'
  }
  if (status === 'closed') return 'closed'
  if (status === 'active' && hasActiveAsk(ask)) return 'ask'
  if (horizon === 'stashed' || kind === 'standing' || status === 'active') return 'resting'
  return 'draft'
}

/** A terrain's city with the state its row's column says; one without a column keeps the state it came with. */
export const asRead = (n: CityInput): CityInput =>
  n.column ? { ...n, state: cityState({ column: n.column, turn: n.turn, status: n.status, horizon: n.horizon, kind: n.kind }) } : n

/**
 * Carries the bundle's thread states (and uids, which polls fill in) onto a
 * standing atlas's fibers. An ask on a quiet continent shows as resting. A
 * thread gone from the bundle stays as it was until the world built without
 * it lands.
 */
export function carryStates(atlas: Pick<AtlasLayout, 'fibers'>, { cities, mapConfig }: Pick<TerrainBundle, 'cities' | 'mapConfig'>): void {
  const byId = new Map(cities.map(c => [c.id, c])), quiet = new Set(mapConfig?.quiet)
  for (const f of atlas.fibers) {
    const c = byId.get(f.id)
    if (!c) continue
    for (const k of LIVE_FIELDS) (f as unknown as Record<string, unknown>)[k] = c[k]
    if (f.state === 'ask' && quiet.has(f.continent)) f.state = 'resting'
    f.uid = c.uid
  }
}

/** Curated cartographic dot palette for deterministic host coloring. */
const HOST_PALETTE = [
  '#b66643',
  '#5a8f9b',
  '#728764',
  '#8c799c',
  '#b0954b',
  '#6a91aa',
  '#9e6b78',
  '#5e8c7a',
  '#a67c52',
  '#788baf',
] as const

/** Deterministic harmonious dot color for any host identifier. */
export function hostColor(host: string | undefined): string {
  if (!host) return '#8b9e91'
  return HOST_PALETTE[Math.floor(hash(host) * HOST_PALETTE.length) % HOST_PALETTE.length]
}

/** Sorted list of distinct hosts appearing in terrain origins or cities. */
export function collectHosts(bundle: Pick<TerrainBundle, 'origins' | 'cities'>): string[] {
  const hosts = new Set<string>()
  if (bundle.origins) {
    for (const h of Object.keys(bundle.origins)) {
      if (h) hosts.add(h)
    }
  }
  for (const c of bundle.cities) {
    const h = c.origin || c.host
    if (h) hosts.add(h)
  }
  return [...hosts].sort((a, b) => a.localeCompare(b))
}

/** A question's words and when it was asked, from the feed's `{text, at}` or a bare string. */
function askOf(ask: unknown): { text: string; at?: number } | null {
  if (!hasActiveAsk(ask)) return null
  if (typeof ask === 'string') return { text: ask.trim() }
  const { text, at } = ask as { text: string; at?: unknown }
  const ms = typeof at === 'string' ? Date.parse(at) : typeof at === 'number' ? at : NaN
  return { text: text.trim(), ...(Number.isFinite(ms) ? { at: ms } : {}) }
}

/** What the worker of `session` says it is working out; another session's words are not its own. */
function thinkingOf(raw: RawShuttle['thinking'], session?: string): Thinking | undefined {
  if (raw?.session && raw.session !== session) return undefined
  const at = Date.parse(raw?.at ?? '')
  return raw?.text && Number.isFinite(at) ? { text: raw.text, ...(raw.unsure ? { unsure: raw.unsure } : {}), at } : undefined
}

interface RawShuttle {
  kind?: string
  host?: string
  ask?: unknown
  thinking?: { text?: string; unsure?: string; at?: string; session?: string }
  project_dir?: string
  swarm?: boolean
}

interface RawSnapshotRecord {
  uid?: string
  id?: string
  fiber_id?: string
  nid?: string
  state?: string
  column?: string
  turn?: string
  status?: string
  horizon?: string
  tempered?: boolean
  host?: string
  origin?: string
  outcome?: string
  rex_session?: string
  session?: string
  ask?: unknown
  shuttle?: RawShuttle
  runtime?: { state?: string; rex_session?: string; phase?: string; phase_since?: number; session_uuid?: string; swarm?: unknown } | null
  fiber?: {
    id?: string
    uid?: string
    status?: string
    horizon?: string
    outcome?: string
    shuttle?: RawShuttle
  }
}

export interface SnapshotMergeResult {
  cities: CityInput[]
  matched: number
  /** The ids of cities in an open column that the snapshot holds no row for: from a live read, fibers tempered or discarded since. */
  vanished: string[]
  /** Whether anything the map draws changed. */
  changed: boolean
  /** Whether only what a selection reads changed: a question's words, a worker's phase. */
  reread: boolean
  /** The uids of open constitutions in the snapshot that no city stands for: started since the terrain was read. */
  unplaced: string[]
  origins?: Record<string, { stale?: boolean; fibers?: number }>
}

const EXPLICIT_STATE_MAP: Record<string, CityState> = {
  Working: 'working',
  Asking: 'ask',
  Review: 'review',
  'For the human': 'review',
  Resting: 'resting',
  Settled: 'closed',
  asking: 'ask',
  review: 'review',
  awaiting_review: 'review',
  running: 'working',
  working: 'working',
  ask: 'ask',
  resting: 'resting',
  closed: 'closed',
  draft: 'draft',
}

/**
 * Enrich the terrain bundle's allowlisted cities with live composite state.
 * Preserves `column + turn` priority via {@link cityState} so asking/waiting
 * workers remain lit as lighthouses even when `runtime.state === 'running'`.
 */
export function mergeCompositeSnapshot(
  cities: readonly CityInput[],
  snapshot: unknown,
): SnapshotMergeResult {
  const obj = (snapshot && typeof snapshot === 'object' ? snapshot : null) as Record<string, unknown> | null
  const rows = Array.isArray(snapshot)
    ? snapshot
    : obj?.nodes ?? obj?.fibers ?? obj?.entries ?? obj?.eligible
  if (!Array.isArray(rows)) throw new Error('Unrecognized snapshot shape')

  const index = new Map<string, RawSnapshotRecord>()
  for (const raw of rows as RawSnapshotRecord[]) {
    const r: RawSnapshotRecord = raw.fiber
      ? { ...raw.fiber, ...raw, uid: raw.uid || raw.fiber.uid || raw.fiber.id }
      : raw
    for (const key of [r.uid, r.id, r.fiber_id, r.nid]) {
      if (key) index.set(key, r)
    }
  }

  let matched = 0
  let reread = false
  const placed = new Set<RawSnapshotRecord>()
  const vanished: string[] = []
  let changed = false
  const updated = cities.map((n): CityInput => {
    const slashIdx = n.id.indexOf('/')
    const stripped = slashIdx > 0 ? n.id.slice(slashIdx + 1) : n.id
    const r = (n.uid ? index.get(n.uid) : undefined) ?? index.get(n.id) ?? index.get(stripped)
    if (!r) {
      if (n.column && cityState({ column: n.column }) !== 'closed') vanished.push(n.id)
      return n
    }
    matched++
    placed.add(r)
    const shuttle = r.shuttle ?? r.fiber?.shuttle ?? {}
    const explicitState = r.state ? EXPLICIT_STATE_MAP[r.state] : undefined
    let derived: string
    if (r.column) {
      derived = cityState({
        column: r.column,
        turn: r.turn,
        status: r.status ?? r.fiber?.status ?? n.status,
        horizon: r.horizon ?? r.fiber?.horizon,
        kind: shuttle.kind ?? n.kind,
        ask: r.ask ?? shuttle.ask,
      })
    } else if (explicitState) {
      derived = explicitState
    } else if (r.runtime?.state === 'running') {
      derived = 'working'
    } else {
      derived = n.state
    }
    const tempered =
      r.column === 'discarded' || r.column === 'composted' || r.tempered === false
        ? false
        : (r.tempered ?? n.tempered ?? true)

    const nextUid = r.uid || n.uid
    const nextColumn = r.column || n.column
    const nextTurn = r.turn || n.turn
    const nextHost = r.origin || r.host || shuttle.host || n.host
    const nextOrigin = r.origin || n.origin || n.host
    const nextOutcome = r.fiber?.outcome || r.outcome || n.outcome
    const nextRexSession = r.rex_session || r.runtime?.rex_session || r.session || n.rexSession
    const ask = derived === 'ask' ? askOf(r.ask ?? shuttle.ask) : null
    // A worker's words go out with its light.
    const thinking = derived === 'working' || derived === 'ask' ? thinkingOf(shuttle.thinking, r.runtime?.session_uuid) : undefined
    const nextPhase = r.runtime?.phase
    const nextPhaseSince = r.runtime?.phase_since
    const live = r.runtime?.state !== undefined
    const nextProjectDir = shuttle.project_dir || n.projectDir
    const nextSwarm = parseSwarmSummary(r.runtime?.swarm)
    const nextShuttleSwarm = typeof shuttle.swarm === 'boolean' ? (shuttle.swarm || undefined) : n.shuttleSwarm
    const swarmChanged = !swarmSummaryEqual(nextSwarm, n.swarm) || nextShuttleSwarm !== n.shuttleSwarm
    if (
      ask?.text !== n.askText ||
      ask?.at !== n.askAt ||
      thinking?.at !== n.thinking?.at ||
      nextPhase !== n.phase ||
      nextPhaseSince !== n.phaseSince ||
      live !== n.live ||
      nextProjectDir !== n.projectDir ||
      swarmChanged
    ) {
      reread = true
    }

    if (
      nextUid !== n.uid ||
      derived !== n.state ||
      nextColumn !== n.column ||
      nextTurn !== n.turn ||
      tempered !== n.tempered ||
      nextHost !== n.host ||
      nextOrigin !== n.origin ||
      nextOutcome !== n.outcome ||
      nextRexSession !== n.rexSession ||
      swarmChanged
    ) {
      changed = true
    }

    return {
      ...n,
      uid: nextUid,
      state: derived,
      column: nextColumn,
      turn: nextTurn,
      tempered,
      host: nextHost,
      origin: nextOrigin,
      outcome: nextOutcome,
      rexSession: nextRexSession,
      live,
      askText: ask?.text,
      askAt: ask?.at,
      thinking,
      phase: nextPhase,
      phaseSince: nextPhaseSince,
      projectDir: nextProjectDir,
      swarm: nextSwarm,
      shuttleSwarm: nextShuttleSwarm,
    }
  })

  const origins =
    obj?.origins && typeof obj.origins === 'object' && !Array.isArray(obj.origins)
      ? (obj.origins as Record<string, { stale?: boolean; fibers?: number }>)
      : undefined

  const unplaced = [...new Set(index.values())]
    .filter(r => !placed.has(r) && r.uid && r.column && cityState({ column: r.column }) !== 'closed')
    .map(r => r.uid!)

  return { cities: updated, matched, vanished, changed, reread, unplaced, origins }
}
