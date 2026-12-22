// The world builder's worker: computes each world it is asked for against the
// world cache, and sends it back with its fresh arrays transferred.
import { isDefaultTerrainParams } from './geomorphology.js'
import { computeWorld, worldTransfer, type WorldInput, type WorldStore } from './world.js'
import { openWorldCache } from './worldCache.js'

const cache = openWorldCache(__MAP_CODE_VERSION__)
void cache.then(() => self.postMessage({ ready: true }))
const scratchIslands: WorldStore['islands'] = new Map()
const scratchCovers: WorldStore['covers'] = new Map()

self.onmessage = async (e: MessageEvent<{ id: number; input: WorldInput }>) => {
  const { id, input } = e.data
  const c = await cache
  const persist = isDefaultTerrainParams(input.params)
  const store: WorldStore = persist ? c.store : { shapes: c.store.shapes, islands: scratchIslands, covers: scratchCovers }
  try {
    const world = computeWorld(input, store)
    self.postMessage({ id, world }, { transfer: worldTransfer(world) })
  } catch (err) {
    self.postMessage({ id, error: String(err instanceof Error ? (err.stack ?? err.message) : err) })
    return
  }
  if (persist) c.save()
}
