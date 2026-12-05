// The world builder's worker: computes each world it is asked for against the
// world cache, and sends it back with its fresh arrays transferred.
import { computeWorld, worldTransfer, type WorldInput } from './world.js'
import { openWorldCache } from './worldCache.js'

const cache = openWorldCache(__MAP_CODE_VERSION__)

self.onmessage = async (e: MessageEvent<{ id: number; input: WorldInput }>) => {
  const { id, input } = e.data
  const c = await cache
  try {
    const world = computeWorld(input, c.store)
    self.postMessage({ id, world }, { transfer: worldTransfer(world) })
  } catch (err) {
    self.postMessage({ id, error: String(err instanceof Error ? (err.stack ?? err.message) : err) })
    return
  }
  c.save()
}
