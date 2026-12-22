import type { Land } from './land/raise.js'
import { buildWorld, type World, type WorldInput } from './world.js'
import { openWorldCache, type WorldCache } from './worldCache.js'
import WorldWorker from './worldWorker.ts?worker&inline'

/** How long a worker has to say it runs before the page builds its worlds itself. */
export const WORKER_START_MS = 5000

/** Builds worlds off the page's thread, or on it in slices where no worker can start. */
export interface WorldBuilder {
  /** The world, as soon as its land is worth showing. `finer` then gets each finer land. */
  build(input: WorldInput, finer: (land: Land) => void): Promise<World>
  dispose(): void
}

interface Pending {
  input: WorldInput
  finer(land: Land): void
  resolve(w: World): void
  reject(e: Error): void
  shown: boolean
}
interface Reply {
  ready?: boolean
  id: number
  world?: World
  land?: Land
  done?: boolean
  error?: string
}

const pause = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

export function worldBuilder(): WorldBuilder {
  const pending = new Map<number, Pending>()
  let next = 0
  let worker: Worker | null = null
  let local: Promise<WorldCache> | null = null
  let disposed = false
  let startTimer: ReturnType<typeof setTimeout> | undefined

  const show = (p: Pending, w: World): void => {
    if (p.shown) p.finer(w.land)
    else p.resolve(w)
    p.shown = true
  }
  /** The same work on this thread, against the same cache. */
  const onPage = async (p: Pending): Promise<void> => {
    try {
      const c = await (local ??= openWorldCache(__MAP_CODE_VERSION__))
      for (const world of buildWorld(p.input, c.store)) {
        if (disposed) throw new Error('World builder disposed')
        if (world) show(p, world)
        await pause()
      }
      c.save()
    } catch (err) {
      p.reject(err instanceof Error ? err : new Error(String(err)))
    }
  }
  const fallBack = (): void => {
    clearTimeout(startTimer)
    worker?.terminate()
    worker = null
    for (const p of pending.values()) void onPage(p)
    pending.clear()
  }

  try {
    worker = new WorldWorker()
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      clearTimeout(startTimer)
      if (data.ready) return
      const p = pending.get(data.id)
      if (!p) return
      if (data.world) show(p, data.world)
      else if (data.land) p.finer(data.land)
      else pending.delete(data.id)
      if (data.error) p.reject(new Error(data.error))
    }
    // A worker that cannot load (a blocked script) or whose reply cannot deserialize falls back to the page.
    worker.onerror = fallBack
    worker.onmessageerror = fallBack
    // One that is blocked without an error event says nothing at all.
    startTimer = setTimeout(fallBack, WORKER_START_MS)
  } catch {
    worker = null
  }

  return {
    build(input, finer) {
      return new Promise((resolve, reject) => {
        const p: Pending = { input, finer, resolve, reject, shown: false }
        if (!worker) {
          void onPage(p)
          return
        }
        const id = next++
        pending.set(id, p)
        try {
          worker.postMessage({ id, input })
        } catch (err) {
          pending.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    dispose() {
      disposed = true
      clearTimeout(startTimer)
      worker?.terminate()
      worker = null
      pending.clear()
      if (local) {
        void local.then(c => c.close())
        local = null
      }
    },
  }
}
