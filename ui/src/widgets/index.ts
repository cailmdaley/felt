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
import { deskScene } from './desk.js'
import { mapScene } from './map.js'
import { postsScene } from './posts.js'
import { frameOf, type Scene } from './scene.js'

export type { Op, Scene, Tap, View } from './scene.js'

export interface Ask {
  view: 'desk' | 'posts' | 'map'
  /** The widget's size as iOS names it; one with no picture of its own is drawn as the smallest. */
  size?: string
  /** Where in the view to look: a view a tap named (`Tap.to`) that the last scene did not hold. */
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
const WEIGHT = 56_000
const weight = (scene: Scene): number => new TextEncoder().encode(JSON.stringify(scene)).length

/** The scene of a view, opening where `ask.at` says when there is such a place. */
export async function scene(ask: Ask, read: Read): Promise<Scene> {
  const drawn = await draw(ask, read)
  return fitted(ask.at && drawn.views[ask.at] ? { ...drawn, first: ask.at } : drawn)
}

/** `drawn` within its weight. The latest pages are left out first, and a tap that leads to one asks for it (`Ask.at`). */
function fitted(drawn: Scene): Scene {
  const page = (name: string): number => Number(/\d+$/.exec(name)?.[0] ?? 0), views = { ...drawn.views }
  const spare = Object.keys(views).filter(name => name !== drawn.first).sort((a, b) => page(a) - page(b))
  while (spare.length && weight({ ...drawn, views }) > WEIGHT) delete views[spare.pop()!]
  return { ...drawn, views }
}

async function draw(ask: Ask, read: Read): Promise<Scene> {
  const now = ask.now ?? Date.now(), frame = frameOf(ask.size), hour = localHour(now, zone(ask.zone ?? 'UTC')), night = isNightHour(hour)
  if (ask.view === 'map') {
    const [terrain, live] = await Promise.all([read('/api/v1/map/terrain'), read(LIVE_FEED)]), { atlas, land, bundle } = world(terrain)
    carryStates(atlas, { ...bundle, cities: mergeCompositeSnapshot(bundle.cities, live).cities })
    return mapScene({ atlas, land }, { frame, now, hour, at: ask.at })
  }
  const [live, family, rail] = await Promise.all([
    read(LIVE_FEED),
    read(`/api/v1/board/family?all=true&since_ms=${now - REACH_MS}`) as Promise<FamilyAnswer>,
    ask.view === 'posts' ? read('/api/v1/channels/dismissed') as Promise<RailAnswer> : undefined,
  ])
  const board = buildKanbanResponseFromComposite(parseCompositeFeed(live), { nowMs: now }), index = threadIndexFor(board)
  const records = family.records ?? [], byId = new Map(records.map(record => [record.id, record])), waits = settleWaits(Object.entries(family.waiting ?? {}), id => byId.get(id))
  if (ask.view === 'desk') return deskScene(index, waits, { frame, now, night })
  return postsScene(boardCards(board), index, records, waits, {
    frame, now, night, reachMs: family.reach_ms ?? REACH_MS, dismissed: rail?.dismissed, pinned: new Map(Object.entries(rail?.pinned ?? {})), order: rail?.order?.keys.filter(key => !bygone(key)),
  })
}
