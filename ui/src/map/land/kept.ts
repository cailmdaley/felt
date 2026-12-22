// The last land raised on this device, kept in IndexedDB. The map opens on it at once, and raises
// a new one only when the notes have changed enough to show. Where nothing can be kept, or what is
// kept was raised by other code, the map simply raises its land again.
import { DEEP, PEAK, type Land, type LandSource } from './raise.js'

const DB = 'fleet-map-land',
  STORE = 'land',
  LAST = 'last'
/** How far a note may fade before the land's colours are worth working out again. */
const FADED = 0.12
/** Heights are kept in 16 bits, with some room past the highest and the deepest. */
const LOW = -DEEP * 1.5,
  SPAN = (DEEP + PEAK) * 1.5

/** What is stored: a land with its heights packed, and what it was raised from. */
export interface Kept {
  version: string
  source: LandSource
  land: Omit<Land, 'height'>
  height: Uint16Array
}
/** A land from an earlier visit. `current` when raising it again would show nothing new. */
export interface Remembered {
  land: Land
  current: boolean
}

export function pack(version: string, source: LandSource, { height, ...land }: Land): Kept {
  return { version, source, land, height: Uint16Array.from(height, (h) => Math.min(1, Math.max(0, (h - LOW) / SPAN)) * 65535 + 0.5) }
}
export function unpack({ land, height }: Kept): Land {
  return { ...land, height: Float32Array.from(height, (h) => (h / 65535) * SPAN + LOW) }
}

const same = (a: ArrayLike<number>, b: ArrayLike<number>, slack = 0): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > slack) return false
  return true
}
/** Whether two sources raise a land nobody could tell apart. */
export function alike(a: LandSource, b: LandSource): boolean {
  return (
    a.size === b.size && a.x0 === b.x0 && a.z0 === b.z0 &&
    (['x', 'z', 'cited', 'flag'] as const).every((k) => same(a.note[k], b.note[k])) &&
    same(a.note.fresh, b.note.fresh, FADED) &&
    (['x', 'z', 'tone'] as const).every((k) => same(a.tile[k], b.tile[k]))
  )
}

const done = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
async function open(): Promise<IDBDatabase> {
  const r = indexedDB.open(DB, 1)
  r.onupgradeneeded = () => r.result.createObjectStore(STORE)
  return done(r)
}

/** The land of the last visit, or null. Pass the version of the code that raises lands. */
export async function recall(version: string, source: LandSource): Promise<Remembered | null> {
  try {
    const db = await open()
    try {
      const kept = (await done(db.transaction(STORE).objectStore(STORE).get(LAST))) as Kept | undefined
      return kept?.version === version ? { land: unpack(kept), current: alike(kept.source, source) } : null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

/** Keep a finished land in place of the last one. Says whether it was kept. */
export async function remember(version: string, source: LandSource, land: Land): Promise<boolean> {
  try {
    const db = await open()
    try {
      const work = db.transaction(STORE, 'readwrite')
      work.objectStore(STORE).put(pack(version, source, land), LAST)
      await new Promise<void>((resolve, reject) => {
        work.oncomplete = () => resolve()
        work.onabort = work.onerror = () => reject(work.error)
      })
      return true
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}
