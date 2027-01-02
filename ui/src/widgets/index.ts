// Shuttle's phone widgets, as scenes. A phone's widget runs none of this: the
// connector it asks loads this module from the daemon (`/sdk/shuttle-widgets.js`)
// and runs it beside the daemon, so what a widget shows is always what the
// deployed board, Channels and Fleet Map would.
import { LIVE_FEED } from '../board/archive.js'
import { settleWaits, type BoardRecord, type ReadMark, type Wait } from '../board/boardFeed.js'
import { parseCompositeFeed } from '../board/KanbanComposite.js'
import { buildKanbanResponseFromComposite } from '../board/KanbanReadModel.js'
import { boardCards, threadIndexFor } from '../board/threads.js'
import type { Land } from '../map/land/raise.js'
import { isNightHour } from '../map/labels.js'
import { asRead, carryStates, mergeCompositeSnapshot } from '../map/states.js'
import { expandTerrain, type WireTerrain } from '../map/terrainWire.js'
import type { AtlasLayout, TerrainBundle } from '../map/types.js'
import { buildWorld, FIRST_LAND, type WorldStore } from '../map/world.js'
import { localHour, zone } from '../sdk/civilDay.js'
import { desk } from './desk.js'
import { map } from './map.js'
import { posts } from './posts.js'
import { tapestries } from './tapestry.js'
import { withThreads } from './thread.js'
import { frameOf, Parts, SIZES, type Scene, type Size, type Subject } from './scene.js'

export type { Op, Scene, Tap, View } from './scene.js'

export interface Ask {
  view: 'desk' | 'posts' | 'map' | 'tapestries'
  /** The size that asks, as iOS names it; one with no picture of its own counts as the smallest. */
  size?: string
  /**
   * Where the widget stands: a place that a tap of the last scene named. A phone that shows
   * more than one size says where each stands, as JSON: `{"large":"…","small":""}`.
   */
  at?: string
  /** The phone's time zone, an IANA name. */
  zone?: string
  /** Epoch ms; the present when absent. */
  now?: number
}
/** What the module asks of the daemon: a `GET` of its API, answered as parsed JSON. The same object again says that nothing changed. */
export type Read = (path: string) => Promise<unknown>

interface FamilyAnswer { records?: BoardRecord[]; reach_ms?: number; waiting?: Record<string, Wait>; read?: Record<string, ReadMark> }
interface RailAnswer { dismissed?: string[]; pinned?: Record<string, number> }

const REACH_MS = 14 * 86_400_000
/** What the fleet's workers wrote across the board's retention window (`since_ms=0` clamps to the daemon's reach). */
const FAMILY = '/api/v1/board/family?all=true&since_ms=0'

const store: WorldStore = { shapes: new Map(), atlas: null, land: null, towns: null }
interface Charted { from: unknown; bundle: TerrainBundle; atlas: AtlasLayout; land: Land }
let charted: Charted | null = null

/** The world of a terrain, built once for as long as the terrain stands. */
function world(terrain: unknown): Charted {
  if (charted && charted.from === terrain) return charted
  const read = expandTerrain(terrain as WireTerrain), bundle = { ...read, cities: (read.cities ?? []).map(asRead) }
  // The first land worth showing is as fine as a phone's picture can hold.
  for (const step of buildWorld({ bundle, finest: FIRST_LAND }, store)) {
    if (!step || !('atlas' in step)) continue
    charted = { from: terrain, bundle, atlas: step.atlas, land: step.land }
    return charted
  }
  throw new Error('The map has no land')
}

/** What a scene may weigh as JSON, in bytes: a phone gives a widget 64 KB to remember, its own notes among them. */
const WEIGHT = 58_000
const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length

/** The view in every size a phone shows, so that one answer serves all of its widgets. */
export async function scene(ask: Ask, read: Read): Promise<Scene> {
  const now = ask.now ?? Date.now(), own = frameOf(ask.size).size
  const stands: Partial<Record<Size, string>> = { [own]: '', ...(ask.at?.startsWith('{') ? JSON.parse(ask.at) as object : { [own]: ask.at ?? '' }) }
  return bound(await subject(ask, now, read, Object.values(stands)), now, own, stands)
}

async function subject(ask: Ask, now: number, read: Read, standing: readonly string[]): Promise<Subject> {
  const hour = localHour(now, zone(ask.zone ?? 'UTC')), night = isNightHour(hour)
  if (ask.view === 'tapestries') return tapestries(read, { now, night, standing, startOfDay: now - hour * 3_600_000 })
  if (ask.view === 'map') {
    const [terrain, live, family] = await Promise.all([read('/api/v1/map/terrain'), read(LIVE_FEED), read(FAMILY) as Promise<FamilyAnswer>]), { atlas, land, bundle } = world(terrain)
    carryStates(atlas, { ...bundle, cities: mergeCompositeSnapshot(bundle.cities, live).cities })
    return withThreads(map({ atlas, land }, { now, hour }), boardCards(buildKanbanResponseFromComposite(parseCompositeFeed(live), { nowMs: now })), family.records ?? [], { now, night })
  }
  const [live, family, rail] = await Promise.all([
    read(LIVE_FEED),
    read(FAMILY) as Promise<FamilyAnswer>,
    ask.view === 'posts' ? read('/api/v1/channels/dismissed') as Promise<RailAnswer> : undefined,
  ])
  const board = buildKanbanResponseFromComposite(parseCompositeFeed(live), { nowMs: now }), index = threadIndexFor(board)
  const records = family.records ?? [], byId = new Map(records.map(record => [record.id, record])), waits = settleWaits(Object.entries(family.waiting ?? {}), id => byId.get(id))
  const cards = boardCards(board), shown = ask.view === 'desk' ? desk(index, waits, { now, night }) : posts(cards, index, records, waits, {
    now, night, reachMs: family.reach_ms ?? REACH_MS, readLine: uid => Math.max(family.read?.[uid]?.here ?? -Infinity, family.read?.[uid]?.elsewhere ?? -Infinity), dismissed: rail?.dismissed, pinned: new Map(Object.entries(rail?.pinned ?? {})),
  })
  return withThreads(shown, cards, records, { now, night })
}

/**
 * Every size drawn where it opens, `own` where it stands; then each where it
 * stands; and then the places that taps lead to from there, the nearest
 * first and on before back, for as long as they fit. A tap that leads to a
 * place left out asks for it (`Ask.at`).
 */
function bound(shown: Subject, now: number, own: Size, stands: Partial<Record<Size, string>>): Scene {
  const parts = new Parts(), out: Scene = { v: 3, at: now, lock: shown.lock, sizes: {}, parts: {} }, { places } = shown
  let weight = bytes(out)
  /** Adds a view with the parts it is the first to draw, if there is room. */
  const hold = (size: Size, place: string): boolean => {
    if (out.sizes[size]?.views[place]) return true
    const view = shown.view(parts, frameOf(size), place), fresh = new Map<string, unknown>(), queue = used([...view.draw, ...view.fresh])
    while (queue.length) {
      const part = queue.pop()!, ops = parts.drawn.get(part)
      if (!ops || part in out.parts || fresh.has(part)) continue
      fresh.set(part, ops)
      queue.push(...used(ops))
    }
    const more = bytes({ [place]: view }) + bytes(Object.fromEntries(fresh)) + 40
    if (weight + more > WEIGHT) return false
    weight += more
    Object.assign(out.parts, Object.fromEntries(fresh));
    (out.sizes[size] ??= { first: place, views: {} }).views[place] = view
    return true
  }
  const standing = (size: Size): string => { const at = stands[size] ?? ''; return places.includes(at) || shown.knows?.(at) ? at : places[0] }
  // An iPad's wide frame is drawn only for an iPad.
  const sizes = SIZES.filter(size => size !== 'extraWide' || size in stands).sort((a, b) => Number(b === own) - Number(a === own))
  for (const size of sizes) hold(size, size === own ? standing(size) : places[0])
  for (const size of sizes) if (hold(size, standing(size))) out.sizes[size]!.first = standing(size)
  // From there on, wherever the taps of what is drawn lead, a step at a time and on before back.
  let reached = sizes.filter(size => size in stands).map(size => [size, standing(size)] as const), room = true
  const seen = new Set(reached.map(String))
  while (room && reached.length) {
    const next = reached.flatMap(([size, place]) => (out.sizes[size]?.views[place]?.taps ?? []).filter(([does]) => does !== 'open').sort(([a], [b]) => Number(a === 'back') - Number(b === 'back')).map(tap => [size, tap[5]] as const))
      .filter(each => !seen.has(String(each)) && !!seen.add(String(each)) && shown.ahead?.(each[1]) !== false)
    reached = []
    for (const [size, place] of next) { if (!(room = hold(size, place))) break; reached.push([size, place]) }
  }
  return out
}
/** The parts that `ops` use. */
const used = (ops: Scene['parts'][string]): string[] => ops.flatMap(op => op[0] === 'use' ? [op[4]] : op[0] === 'within' ? used(op[5]) : [])
