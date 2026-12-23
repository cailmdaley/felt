import type { WorldStore } from './world.js'

const DB_NAME = 'fleet-map-world'
const ENTRIES = 'entries'

/** A stored continent outline (`shape:<continent>`), where everything was put (`atlas`), the raised land (`land`) or the towns on it (`towns`), with the code version and input key it was made under. */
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
  /** Closes the underlying database connection, if open. */
  close(): void
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** How long the browser's database has to open; a frame that may not store anything can leave the request unanswered. */
const OPEN_MS = 2000

function openDb(onVersionChange: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let late = false
    const timer = setTimeout(() => {
      late = true
      reject(new Error('timed out'))
    }, OPEN_MS)
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(ENTRIES)
    req.onblocked = () => reject(new Error('blocked'))
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      clearTimeout(timer)
      if (late) {
        db.close()
        return
      }
      db.onversionchange = () => {
        db.close()
        onVersionChange()
      }
      resolve(db)
    }
  })
}

/**
 * The world store kept in IndexedDB under `version`: an outline per continent,
 * where everything was put, the finest land and the towns. Entries made under another version are not
 * read and are replaced or deleted at the next save. In dev, or with no
 * IndexedDB or one that fails, the store lives in memory only.
 */
export async function openWorldCache(version: string): Promise<WorldCache> {
  const store: WorldStore = { shapes: new Map(), atlas: null, land: null, towns: null }
  if (import.meta.env?.DEV) return { store, save() {}, close() {} }
  /** The key each stored entry was written under: '' for one from another version. */
  const written = new Map<string, string>()
  let db: IDBDatabase | null = null
  try {
    db = await openDb(() => {
      db = null
    })
    const tx = db.transaction(ENTRIES, 'readonly').objectStore(ENTRIES)
    const [ids, entries] = await Promise.all([request(tx.getAllKeys()), request(tx.getAll() as IDBRequest<Entry[]>)])
    ids.forEach((id, i) => {
      const { version: v, key, value } = entries[i]
      const name = String(id)
      written.set(name, v === version ? key : '')
      if (v !== version) return
      if (name.startsWith('shape:')) store.shapes.set(name.slice(6), { key, shape: value as never })
      else if (name === 'atlas') store.atlas = { key, atlas: value as never }
      else if (name === 'land') store.land = { key, ...(value as Pick<NonNullable<WorldStore['land']>, 'from' | 'land'>) }
      else if (name === 'towns') store.towns = { key, towns: value as never }
    })
  } catch {
    db?.close()
    db = null
  }
  return {
    store,
    save() {
      if (!db) return
      const held = new Map<string, Omit<Entry, 'version'>>()
      for (const [id, { key, shape }] of store.shapes) held.set(`shape:${id}`, { key, value: shape })
      if (store.atlas) held.set('atlas', { key: store.atlas.key, value: store.atlas.atlas })
      if (store.land) held.set('land', { key: store.land.key, value: { from: store.land.from, land: store.land.land } })
      if (store.towns) held.set('towns', { key: store.towns.key, value: store.towns.towns })
      const pendingWrites: Array<[string, Omit<Entry, 'version'>]> = []
      const pendingDeletes: string[] = []
      for (const [name, entry] of held) {
        if (written.get(name) !== entry.key) pendingWrites.push([name, entry])
      }
      for (const name of written.keys()) {
        if (!held.has(name)) pendingDeletes.push(name)
      }
      if (!pendingWrites.length && !pendingDeletes.length) return
      try {
        const tx = db.transaction(ENTRIES, 'readwrite')
        const os = tx.objectStore(ENTRIES)
        for (const [name, { key, value }] of pendingWrites) os.put({ version, key, value } satisfies Entry, name)
        for (const name of pendingDeletes) os.delete(name)
        tx.oncomplete = () => {
          for (const [name, { key }] of pendingWrites) written.set(name, key)
          for (const name of pendingDeletes) written.delete(name)
        }
        tx.onabort = tx.onerror = () => {
          if (tx.error?.name === 'QuotaExceededError') {
            db?.close()
            db = null
          }
        }
      } catch {
        // A full or closed database leaves the store in memory.
      }
    },
    close() {
      db?.close()
      db = null
    },
  }
}
