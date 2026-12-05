import type { WorldStore } from './world.js'

const DB_NAME = 'fleet-map-world'
const ENTRIES = 'entries'

/** A stored continent shape (`shape:<continent>`) or landmass solve (`group:<ids>`), with the code version and input key it was made under. */
interface Entry {
  version: string
  key: string
  value: unknown
}

/** A world store read from IndexedDB, and written back as builds change it. */
export interface WorldCache {
  store: WorldStore
  /** Writes the entries `store` holds that differ from what was read or last written, and deletes those it no longer holds. */
  save(): void
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function openDb(): Promise<IDBDatabase> {
  const req = indexedDB.open(DB_NAME, 1)
  req.onupgradeneeded = () => req.result.createObjectStore(ENTRIES)
  return request(req)
}

/**
 * The world store kept in IndexedDB under `version`, one entry per continent and
 * per welded landmass. Entries made under another version are not read and are
 * replaced or deleted at the next save. With no IndexedDB, or one that fails, the
 * store lives in memory only.
 */
export async function openWorldCache(version: string): Promise<WorldCache> {
  const store: WorldStore = { shapes: new Map(), groups: new Map() }
  /** The key each stored entry was written under: '' for one from another version. */
  const written = new Map<string, string>()
  let db: IDBDatabase | null = null
  try {
    db = await openDb()
    const tx = db.transaction(ENTRIES, 'readonly').objectStore(ENTRIES)
    const [ids, entries] = await Promise.all([request(tx.getAllKeys()), request(tx.getAll() as IDBRequest<Entry[]>)])
    ids.forEach((id, i) => {
      const { version: v, key, value } = entries[i]
      const name = String(id)
      written.set(name, v === version ? key : '')
      if (v !== version) return
      if (name.startsWith('shape:')) store.shapes.set(name.slice(6), { key, shape: value as never })
      else store.groups.set(name.slice(6), { key, solve: value as never })
    })
  } catch {
    db = null
  }
  return {
    store,
    save() {
      if (!db) return
      const held = new Map<string, Omit<Entry, 'version'>>()
      for (const [id, { key, shape }] of store.shapes) held.set(`shape:${id}`, { key, value: shape })
      for (const [id, { key, solve }] of store.groups) held.set(`group:${id}`, { key, value: solve })
      try {
        const os = db.transaction(ENTRIES, 'readwrite').objectStore(ENTRIES)
        for (const [name, { key, value }] of held) {
          if (written.get(name) === key) continue
          os.put({ version, key, value } satisfies Entry, name)
          written.set(name, key)
        }
        for (const name of written.keys()) {
          if (held.has(name)) continue
          os.delete(name)
          written.delete(name)
        }
      } catch {
        // A full or closed database leaves the store in memory.
      }
    },
  }
}
