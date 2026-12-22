// The world builder's worker: builds each world it is asked for against the
// world cache, sends it as soon as it can be shown, and what follows: its towns
// and its land each time that grows finer.
import { buildWorld, landToSend, type WorldInput } from './world.js'
import { openWorldCache } from './worldCache.js'

const cache = openWorldCache(__MAP_CODE_VERSION__)
void cache.then(() => self.postMessage({ ready: true }))

self.onmessage = async (e: MessageEvent<{ id: number; input: WorldInput }>) => {
  const { id, input } = e.data
  const c = await cache
  try {
    for (const part of buildWorld(input, c.store)) {
      if (!part) continue
      const sent = part.land && landToSend(part.land)
      self.postMessage({ id, part: sent ? { ...part, land: sent.land } : part }, { transfer: sent?.give ?? [] })
    }
    self.postMessage({ id, done: true })
  } catch (err) {
    self.postMessage({ id, error: String(err instanceof Error ? (err.stack ?? err.message) : err) })
    return
  }
  c.save()
}
