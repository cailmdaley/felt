// The world as data: where every note stands, and the land raised under them.
// It touches no page, so a worker can build it and send it over.
import { dwellers } from './land/people.js'
import { planTowns, type Dweller, type TownPlan } from './land/plan.js'
import { landSource, type LandNews } from './land/source.js'
import { raise, type Land, type LandSource } from './land/raise.js'
import { layout, type ShapeCache } from './layout.js'
import { readTend } from './tend.js'
import { buildFiberTree, type FiberTree } from './tree.js'
import type { AtlasLayout, TerrainBundle } from './types.js'

export interface WorldInput {
  bundle: TerrainBundle
  /** Texels along a side of the finest land. */
  finest: number
}

export interface World {
  atlas: AtlasLayout
  land: Land
  /** Where every note's building stands; it comes a moment after the first land. */
  towns?: TownPlan
}
/** What follows a world already shown: its land grown finer, or its towns. */
export type Finer = Partial<Pick<World, 'land' | 'towns'>>

/** What an earlier world leaves for the next: each continent's outline, where everything was put, the finest land with what it was raised from, and the towns. */
export interface WorldStore {
  shapes: ShapeCache
  atlas: { key: string; atlas: AtlasLayout } | null
  land: { key: string; from: LandSource; land: Land } | null
  towns: { key: string; towns: TownPlan } | null
}

/** The first land worth showing; a coarser one is only a step on the way. */
export const FIRST_LAND = 512

/** Which threads run, which notes nobody tends, and which machines are silent. */
function news(bundle: TerrainBundle, atlas: AtlasLayout, tree: FiberTree): LandNews {
  const silent = Object.entries(bundle.origins ?? {}).filter(([, o]) => o.stale).map(([host]) => host)
  return {
    untended: readTend(tree).untended,
    live: new Set(atlas.fibers.filter(f => f.state === 'working' || f.state === 'ask').map(f => f.id)),
    silent: new Set(silent),
  }
}

/** A hash of numbers and words, for the keys of the store. */
function digest() {
  let h = 0x811c9dc5
  const word = new DataView(new ArrayBuffer(4))
  const eat = (n: number): void => {
    h = Math.imul(h ^ n, 0x01000193)
    h ^= h >>> 15
  }
  return {
    number(v: number): void {
      word.setFloat32(0, v)
      eat(word.getUint32(0))
    },
    word(s: string): void {
      for (let i = 0; i < s.length; i++) eat(s.charCodeAt(i))
    },
    get value(): number {
      return h >>> 0
    },
  }
}

const keyOf = (text: string): string => {
  const d = digest()
  d.word(text)
  return `${text.length}:${d.value}`
}

/** Two sources with the same key raise the same land. */
export function landKey(src: LandSource, finest: number): string {
  const d = digest()
  for (const a of [[src.size, src.x0, src.z0], ...Object.values(src.note), ...Object.values(src.tile)]) {
    d.number(a.length)
    for (let i = 0; i < a.length; i++) d.number(a[i])
  }
  return `${finest}:${src.note.x.length}:${src.tile.x.length}:${d.value}`
}

/** How far a note may fade before the land's colours are worth working out again. */
const FADED = 0.12
const same = (a: ArrayLike<number>, b: ArrayLike<number>, slack = 0): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > slack) return false
  return true
}
/** Whether every note and tile of two sources stands in the same place. */
export function sameGround(a: LandSource, b: LandSource): boolean {
  return (
    a.size === b.size &&
    a.x0 === b.x0 &&
    a.z0 === b.z0 &&
    same(a.note.x, b.note.x) &&
    same(a.note.z, b.note.z) &&
    same(a.tile.x, b.tile.x) &&
    same(a.tile.z, b.tile.z)
  )
}
/** Whether two sources raise lands nobody could tell apart. */
export function sameLand(a: LandSource, b: LandSource): boolean {
  return (
    sameGround(a, b) &&
    same(a.note.cited, b.note.cited) &&
    same(a.note.flag, b.note.flag) &&
    same(a.tile.tone, b.tile.tone) &&
    same(a.note.fresh, b.note.fresh, FADED)
  )
}

/** Notes with the same key live in the same towns: what a thread is doing changes its building, never its place. */
export function townsKey(notes: readonly Dweller[]): string {
  const d = digest()
  for (const n of notes) {
    d.word(n.id)
    for (const v of [n.x, n.z, n.cited, +(n.state === 'closed')]) d.number(v)
  }
  return `${notes.length}:${d.value}`
}

/**
 * Builds a world: first its notes on the land as soon as that is worth showing,
 * then its towns, then each finer land. The land of an earlier world is shown
 * at once where every note still stands in its place. Between slices of work it yields
 * nothing, so a page without a worker can draw a frame.
 */
export function* buildWorld({ bundle, finest }: WorldInput, store: WorldStore): Generator<World | Finer | undefined, void> {
  const bundleKey = keyOf(JSON.stringify(bundle))
  const atlas = store.atlas?.key === bundleKey ? store.atlas.atlas : layout(bundle, { shapes: store.shapes })
  store.atlas = { key: bundleKey, atlas }
  yield undefined
  const tree = buildFiberTree(bundle)
  const recency = (id: string): number => tree.byId.get(id)?.recency ?? 0
  const src = landSource(atlas, recency, news(bundle, atlas, tree))
  const notes = dwellers(atlas, recency)
  const keys = { land: landKey(src, finest), towns: townsKey(notes) }
  let towns = store.towns?.key === keys.towns ? store.towns.towns : undefined
  const settle = (land: Land): Finer | undefined => {
    if (towns) return undefined
    towns = planTowns(notes, land)
    store.towns = { key: keys.towns, towns }
    return { towns }
  }
  const kept = store.land?.land.n === finest && sameGround(store.land.from, src) ? store.land : null
  const keyed = (land: Land, from: string): Land => Object.assign(land, { key: `${from}:${land.n}` })
  if (kept) {
    yield { atlas, land: keyed(kept.land, kept.key), towns }
    yield settle(kept.land)
    if (sameLand(kept.from, src)) return
  }
  yield undefined
  let shown = false
  for (const land of raise(src, finest)) {
    // A land already on screen is replaced only by one as fine.
    if (!land || land.n < (kept ? finest : Math.min(FIRST_LAND, finest))) {
      yield undefined
      continue
    }
    if (land.n >= finest) store.land = { key: keys.land, from: src, land }
    const sent = keyed(land, keys.land)
    yield shown || kept ? { land: sent } : { atlas, land: sent, towns }
    shown = true
    yield settle(land)
  }
}

/** A copy of a land whose arrays can be given away while the store keeps its own. */
export function landToSend(land: Land): { land: Land; give: ArrayBuffer[] } {
  const own = { ...land, height: land.height.slice(), river: land.river.slice(), cover: land.cover.slice(), relief: land.relief.slice() }
  return { land: own, give: [own.height.buffer, own.river.buffer, own.cover.buffer, own.relief.buffer] as ArrayBuffer[] }
}
