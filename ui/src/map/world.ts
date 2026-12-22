// The world as data: where every note stands, and the land raised under them.
// It touches no page, so a worker can build it and send it over.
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
}

/** What an earlier world leaves for the next: each continent's outline, and the finest land with the source it was raised from. */
export interface WorldStore {
  shapes: ShapeCache
  land: { key: string; land: Land } | null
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

/** Two sources with the same key raise the same land. */
export function landKey(src: LandSource, finest: number): string {
  let h = 0x811c9dc5
  const word = new DataView(new ArrayBuffer(4))
  const eat = (v: number): void => {
    word.setFloat32(0, v)
    h = Math.imul(h ^ word.getUint32(0), 0x01000193)
    h ^= h >>> 15
  }
  const parts = [...Object.values(src.note), ...Object.values(src.tile)]
  for (const a of [[src.size, src.x0, src.z0], ...parts]) {
    eat(a.length)
    for (let i = 0; i < a.length; i++) eat(a[i])
  }
  return `${finest}:${src.note.x.length}:${src.tile.x.length}:${h >>> 0}`
}

/**
 * Builds a world: first whole as soon as its land is worth showing, then again
 * for each finer land, on the same atlas. Between slices of work it yields
 * nothing, so a page without a worker can draw a frame.
 */
export function* buildWorld({ bundle, finest }: WorldInput, store: WorldStore): Generator<World | undefined, void> {
  const atlas = layout(bundle, { mapConfig: bundle.mapConfig, shapes: store.shapes })
  yield undefined
  const tree = buildFiberTree(bundle)
  const src = landSource(atlas, id => tree.byId.get(id)?.recency ?? 0, news(bundle, atlas, tree))
  const key = landKey(src, finest)
  if (store.land?.key === key) {
    yield { atlas, land: store.land.land }
    return
  }
  yield undefined
  for (const land of raise(src, finest)) {
    if (land && land.n >= finest) store.land = { key, land }
    yield land && land.n >= Math.min(FIRST_LAND, finest) ? { atlas, land } : undefined
  }
}

/** A copy of a land whose arrays can be given away while the store keeps its own. */
export function landToSend(land: Land): { land: Land; give: ArrayBuffer[] } {
  const own = { ...land, height: land.height.slice(), river: land.river.slice(), cover: land.cover.slice(), relief: land.relief.slice() }
  return { land: own, give: [own.height.buffer, own.river.buffer, own.cover.buffer, own.relief.buffer] as ArrayBuffer[] }
}
