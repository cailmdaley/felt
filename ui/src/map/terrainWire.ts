// The Fleet Map's terrain as it travels. A large store is mostly notes nobody
// opens in one visit, so `/api/v1/map/terrain` carries what the land is made
// of and leaves out what only a reader needs: a leaf's title and uid, and
// everything about a closed thread that its place in the tree already says.
// `expandTerrain` puts back what can be worked out; `noteNames.ts` fetches the
// rest for the part of the map in hand.

import { slugWords, TREE_FLAG_THREAD } from './tree.js'
import type { CityInput, TerrainBundle, TreeRow } from './types.js'

/** A closed thread: its row in `tree`, and what the row does not say. */
export interface ClosedThread {
  at: number
  uid?: string
  host?: string
  /** Only when it was discarded. */
  tempered?: false
  kind?: string
  channel?: string
  isOrchestrator?: true
  hasTapestry?: true
}

export type WireTerrain = Omit<TerrainBundle, 'cities'> & { cities: Array<CityInput | ClosedThread> }

const DAY_MS = 86_400_000

const isClosed = (c: CityInput | ClosedThread): c is ClosedThread => 'at' in c

/** The id of every row of a tree, by index. */
export function treeIds(tree: ReadonlyArray<readonly [parent: number, segment: string, ...unknown[]]>): string[] {
  const ids: string[] = new Array(tree.length)
  tree.forEach(([parent, segment], i) => {
    ids[i] = parent < 0 ? segment : segment.startsWith('/') ? segment.slice(1) : `${ids[parent]}/${segment}`
  })
  return ids
}

export function expandTerrain(wire: WireTerrain): TerrainBundle {
  const { tree } = wire
  if (!tree || !Array.isArray(wire.cities) || !wire.cities.some(isClosed)) return wire as TerrainBundle
  const ids = treeIds(tree)
  const uids = new Map<string, string>()
  const cities = wire.cities.map((c): CityInput => {
    const city = isClosed(c) ? closedCity(c, tree, ids) : c
    if (city.uid) uids.set(city.id, city.uid)
    return city
  })
  return {
    ...wire,
    cities: cities.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    tree: tree.map((row, i): TreeRow => {
      const uid = !row[3] && uids.get(ids[i])
      return uid ? withName(row, row[2], uid) : row
    }),
  }
}

export function withName(row: TreeRow, name: string, uid = row[3]): TreeRow {
  const [parent, segment, , , ...rest] = row
  return [parent, segment, name, uid, ...rest]
}

function closedCity({ at, host, ...said }: ClosedThread, tree: readonly TreeRow[], ids: readonly string[]): CityInput {
  const row = tree[at]
  let area = at
  let root = at
  let parent: string | null = null
  let depth = 0
  for (let up = row[0]; up >= 0; up = tree[up][0]) {
    if (parent === null && tree[up][6] & TREE_FLAG_THREAD) parent = ids[up]
    area = root
    root = up
    depth++
  }
  return {
    kind: 'oneshot',
    tempered: true,
    ...said,
    id: ids[at],
    name: row[2] || slugWords(ids[at]),
    continent: ids[root],
    area: ids[area],
    parent,
    depth,
    citedBy: row[4],
    state: 'closed',
    ...(host ? { host, origin: host } : {}),
    ...(row[8] ? { createdAt: new Date(row[8] * DAY_MS).toISOString() } : {}),
  }
}
