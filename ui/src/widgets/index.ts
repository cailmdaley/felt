// Shuttle's phone widgets, as scenes. A phone's widget runs none of this: the
// connector it asks loads this module from the daemon (`/sdk/shuttle-widgets.js`)
// and runs it beside the daemon, so what a widget shows is always what the
// deployed board, Channels and Fleet Map would.
import { LIVE_FEED } from '../board/archive.js'
import { settleWaits, type BoardRecord, type Wait } from '../board/boardFeed.js'
import { bygone } from '../board/channels.js'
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
import { frameOf, Parts, SIZES, type Leaves, type Scene, type Size, type Subject } from './scene.js'

export type { Op, Scene, Tap, View } from './scene.js'

export interface Ask {
  view: 'desk' | 'posts' | 'map'
  /** The size that asks, as iOS names it; one with no picture of its own counts as the smallest. */
  size?: string
  /**
   * Where the widget stands: a place a tap named (`Tap.to`). A phone that shows
   * more than one size says where each stands, as JSON: `{"large":"waiting#1","small":""}`.
   */
  at?: string
  /** The phone's time zone, an IANA name. */
  zone?: string
  /** Epoch ms; the present when absent. */
  now?: number
}
/** What the module asks of the daemon: a `GET` of its API, answered as parsed JSON. The same object again says that nothing changed. */
export type Read = (path: string) => Promise<unknown>

interface FamilyAnswer { records?: BoardRecord[]; reach_ms?: number; waiting?: Record<string, Wait> }
interface RailAnswer { dismissed?: string[]; pinned?: Record<string, number>; order?: { keys: string[] } | null }

const REACH_MS = 14 * 86_400_000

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
  return bound(await subject(ask, now, read), now, own, stands)
}

async function subject(ask: Ask, now: number, read: Read): Promise<Subject> {
  const hour = localHour(now, zone(ask.zone ?? 'UTC')), night = isNightHour(hour)
  if (ask.view === 'map') {
    const [terrain, live] = await Promise.all([read('/api/v1/map/terrain'), read(LIVE_FEED)]), { atlas, land, bundle } = world(terrain)
    carryStates(atlas, { ...bundle, cities: mergeCompositeSnapshot(bundle.cities, live).cities })
    return map({ atlas, land }, { now, hour })
  }
  const [live, family, rail] = await Promise.all([
    read(LIVE_FEED),
    read(`/api/v1/board/family?all=true&since_ms=${now - REACH_MS}`) as Promise<FamilyAnswer>,
    ask.view === 'posts' ? read('/api/v1/channels/dismissed') as Promise<RailAnswer> : undefined,
  ])
  const board = buildKanbanResponseFromComposite(parseCompositeFeed(live), { nowMs: now }), index = threadIndexFor(board)
  const records = family.records ?? [], byId = new Map(records.map(record => [record.id, record])), waits = settleWaits(Object.entries(family.waiting ?? {}), id => byId.get(id))
  if (ask.view === 'desk') return desk(index, waits, { now, night })
  return posts(boardCards(board), index, records, waits, {
    now, night, reachMs: family.reach_ms ?? REACH_MS, dismissed: rail?.dismissed, pinned: new Map(Object.entries(rail?.pinned ?? {})), order: rail?.order?.keys.filter(key => !bygone(key)),
  })
}

/**
 * `own` opened where it stands and every other size at home, then where those
 * stand, and then the places near for as long as they fit. A tap that leads to
 * a place left out asks for it (`Ask.at`).
 */
function bound(shown: Subject, now: number, own: Size, stands: Partial<Record<Size, string>>): Scene {
  const parts = new Parts(), out: Scene = { v: 2, at: now, lock: shown.lock, sizes: {}, parts: {} }
  let weight = bytes(out)
  /** Adds a view with the parts it is the first to draw, if there is room. */
  const hold = (size: Size, leaves: Leaves, name: string): boolean => {
    const view = leaves.view(name), fresh = new Map<string, unknown>(), queue = [view.under, ...(view.roll?.pages ?? []), ...used(view.over)]
    while (queue.length) {
      const part = queue.pop()!, ops = parts.drawn.get(part)
      if (!part || !ops || part in out.parts || fresh.has(part)) continue
      fresh.set(part, ops)
      queue.push(...used(ops))
    }
    const more = bytes({ [name]: view }) + bytes(Object.fromEntries(fresh)) + 40
    if (weight + more > WEIGHT) return false
    weight += more
    Object.assign(out.parts, Object.fromEntries(fresh));
    (out.sizes[size] ??= { first: name, views: {} }).views[name] = view
    return true
  }
  // An iPad's wide frame is drawn only for an iPad.
  const books = SIZES.filter(size => size !== 'extraWide' || size in stands).sort((a, b) => Number(b === own) - Number(a === own)).map(size => ({ size, leaves: shown.leaves(parts, frameOf(size), stands[size] ?? '') }))
  for (const { size, leaves } of books) hold(size, leaves, size === own ? leaves.first : leaves.home)
  for (const { size, leaves } of books) {
    const book = out.sizes[size]
    if (book && (book.views[leaves.first] || hold(size, leaves, leaves.first))) book.first = leaves.first
  }
  const near = books.filter(({ size }) => size in stands)
  for (let i = 0, room = true; room && near.some(({ leaves }) => i < leaves.near.length); i++) {
    for (const { size, leaves } of near) if (room && i < leaves.near.length && !out.sizes[size]?.views[leaves.near[i]]) room = hold(size, leaves, leaves.near[i])
  }
  return out
}
/** The parts that `ops` use. */
const used = (ops: Scene['parts'][string]): string[] => ops.flatMap(op => op[0] === 'use' ? [op[4]] : [])
