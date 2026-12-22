// The titles and uids of notes, read for the part of the map in hand. The
// terrain leaves them out (see `terrainWire.ts`); until a place's arrive, its
// notes go by the words of their slugs.

import { treeIds, withName } from './terrainWire.js'
import type { AtlasLayout, TerrainBundle } from './types.js'

/** `GET /api/v1/map/names`: rows that open as the terrain's do, with parents indexed within the answer. */
export interface NamesAnswer {
  tree: Array<[parent: number, segment: string, name: string, uid: string]>
}

/** Reads one place's names, or with null the whole map's. */
export type ReadNames = (under: string | null, signal: AbortSignal) => Promise<NamesAnswer>

export type Named = ReadonlyMap<string, { name: string; uid: string }>

/** The most notes read at once: a note comes with the largest place around it that holds no more. */
export const PLACE_MOST = 200

const GATHER_MS = 60

export class NoteNames {
  /** What has been read, by id. It outlives a terrain, so a newer one keeps its names while they are read again. */
  private readonly found = new Map<string, { name: string; uid: string }>()
  private ids: string[] = []
  private at = new Map<string, number>()
  private parent: number[] = []
  /** One past the last row of each row's subtree. */
  private end: number[] = []
  /** 1 for a row that is read, on its way, or came with its name. */
  private asked = new Uint8Array(0)
  private telling: ReturnType<typeof setTimeout> | undefined
  private reading = new AbortController()

  private readonly read: ReadNames
  private readonly arrived: () => void

  /** `arrived` is told when `known` has grown. */
  constructor(read: ReadNames, arrived: () => void) {
    this.read = read
    this.arrived = arrived
  }

  /** Takes up a newer terrain, giving it back with the names already known. */
  take(bundle: TerrainBundle): TerrainBundle {
    this.stop()
    this.reading = new AbortController()
    const tree = bundle.tree ?? []
    this.ids = treeIds(tree)
    this.at = new Map(this.ids.map((id, i) => [id, i]))
    this.parent = tree.map(row => row[0])
    this.end = tree.map((_, i) => i + 1)
    for (let i = tree.length - 1; i > 0; i--) {
      const p = this.parent[i]
      if (p >= 0) this.end[p] = Math.max(this.end[p], this.end[i])
    }
    this.asked = Uint8Array.from(tree, row => Number(Boolean(row[2] && row[3])))
    return nameBundle(bundle, this.found)
  }

  /** Reads the names of these notes and places, each with its neighbours; of a place too large to read at once, its own notes. */
  want(ids: Iterable<string | undefined>): void {
    const spots = new Set<number>()
    for (const id of ids) {
      const i = this.at.get(id ?? '')
      if (i === undefined) continue
      if (this.end[i] - i > PLACE_MOST) {
        for (let j = i + 1; j < this.end[i]; j = this.end[j]) if (this.end[j] === j + 1) spots.add(j)
        continue
      }
      let place = i
      for (let up = i; up >= 0 && this.end[up] - up <= PLACE_MOST; up = this.parent[up]) place = up
      spots.add(place)
    }
    let done = 0
    for (const i of [...spots].sort((a, b) => a - b)) {
      // A place inside the last one comes with it.
      if (i < done) continue
      done = this.end[i]
      if (this.asked.subarray(i, done).includes(0)) void this.fetch(this.ids[i], i, done)
    }
  }

  /** Reads the names of the whole map, for a search or a survey of it. */
  all(): void {
    if (this.asked.includes(0)) void this.fetch(null, 0, this.asked.length)
  }

  /** Everything read so far, by id. */
  get known(): Named {
    return this.found
  }

  stop(): void {
    this.reading.abort()
    clearTimeout(this.telling)
    this.telling = undefined
  }

  private async fetch(under: string | null, from: number, end: number): Promise<void> {
    const { signal } = this.reading
    const { asked } = this
    const before = asked.slice(from, end)
    asked.fill(1, from, end)
    try {
      const answer = await this.read(under, signal)
      if (signal.aborted) return
      const ids = treeIds(answer.tree)
      answer.tree.forEach(([, , name, uid], i) => {
        if (name) this.found.set(ids[i], { name, uid })
      })
      // Places in view arrive close together, and the map takes them up at once.
      this.telling ??= setTimeout(() => {
        this.telling = undefined
        this.arrived()
      }, GATHER_MS)
    } catch {
      // The slugs' words stand, and the next look at the place asks again.
      asked.set(before, from)
    }
  }
}

/** The bundle with these names. Uids stay out of the tree: the land is raised by them, and must not move when they come. */
export function nameBundle(bundle: TerrainBundle, found: Named): TerrainBundle {
  if (!found.size || !bundle.tree) return bundle
  const ids = treeIds(bundle.tree)
  return {
    ...bundle,
    tree: bundle.tree.map((row, i) => {
      const name = found.get(ids[i])?.name
      // The map can call a continent by a name of its own.
      return name && name !== row[2] && (row[0] >= 0 || !row[2]) ? withName(row, name) : row
    }),
    cities: bundle.cities.map(c => {
      const name = c.state === 'closed' && found.get(c.id)?.name
      return name && name !== c.name ? { ...c, name } : c
    }),
  }
}

/** Puts these names on what stands on the map: its notes, and the threads that are closed. */
export function nameAtlas(atlas: AtlasLayout, found: Named): void {
  for (const f of atlas.plainFibers) {
    const note = found.get(f.id)
    if (note) Object.assign(f, { name: note.name, uid: note.uid || f.uid })
  }
  for (const r of atlas.regions ?? []) r.uid = found.get(r.id)?.uid || r.uid
  for (const f of atlas.fibers) {
    const note = f.state === 'closed' && found.get(f.id)
    if (note) f.name = note.name
  }
}
