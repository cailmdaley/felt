import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { DEFAULT_TERRAIN_PARAMS } from './geomorphology.js'
import type { TerrainBundle, TreeLink, TreeRow } from './types.js'
import { computeWorld, worldTransfer, type WorldData, type WorldInput, type WorldStore } from './world.js'

const input = (bundle: TerrainBundle): WorldInput => ({ bundle: structuredClone(bundle), heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } })
const empty = (): WorldStore => ({ shapes: new Map(), islands: new Map(), covers: new Map() })
/** A world's data, but for how long its solve took. */
const data = (w: WorldData) => ({ ...w, solveMs: 0 })

/** The bundle with one thread more, beside the first thread of `continent`. */
function plusOne(bundle: TerrainBundle, continent: string): TerrainBundle {
  const c = bundle.cities.find(n => n.continent === continent)!
  return { ...bundle, cities: [...bundle.cities, { ...c, id: `${c.id}-sibling`, uid: `${c.uid ?? c.id}-sibling`, parent: undefined }] }
}

// Each build solves a whole archipelago: seconds on a busy machine.
describe('the world stage as data', { timeout: 120_000 }, () => {
  const bundle = mapTerrainFixture()
  const store = empty()
  const here = computeWorld(input(bundle), store)

  it('arrives from a worker as the world built in place: preserves shared object identity and keeps store buffers attached', () => {
    const workerStore = empty()
    const built = computeWorld(input(bundle), workerStore)
    const sent = structuredClone(built, { transfer: worldTransfer(built) })
    expect(data(sent)).toEqual(data(here))

    // Shared object references the page relies on survive structured cloning.
    const batchItems = new Set([...sent.batches.values()].flatMap(b => b.items))
    expect(sent.boats.length).toBeGreaterThan(0)
    for (const boat of sent.boats) {
      for (const part of [boat.hull, boat.deck, boat.mast, boat.mainSail, boat.jibSail, boat.wake]) {
        expect(batchItems.has(part)).toBe(true)
      }
    }
    const atlasFibers = new Set(sent.atlas.fibers)
    for (const c of sent.atlas.continents) {
      for (const f of c.fibers) expect(atlasFibers.has(f)).toBe(true)
    }

    // Transferring `worldTransfer(built)` did not detach any buffer owned by `workerStore`.
    const again = computeWorld(input(bundle), workerStore)
    expect(again.solveMs).toBeLessThan(100)
    expect(data(again)).toEqual(data(here))
  })

  it('built from a stored world equals one built afresh, and a fiber added re-solves only its continent', () => {
    // What IndexedDB gives back is a structured clone.
    const read: WorldStore = structuredClone(store)
    expect(data(computeWorld(input(bundle), read))).toEqual(data(here))

    const continent = bundle.cities[0].continent
    const grown = plusOne(bundle, continent)
    const beforeIslands = new Map(read.islands)
    const beforeCovers = new Map(read.covers)
    const cached = computeWorld(input(grown), read)
    expect(data(cached)).toEqual(data(computeWorld(input(grown), empty())))
    expect(cached.solveMs).toBeGreaterThan(0)
    const changedIslands = [...read.islands].filter(([id, entry]) => beforeIslands.get(id) !== entry).map(([id]) => id)
    const changedCovers = [...read.covers].filter(([id, entry]) => beforeCovers.get(id) !== entry).map(([id]) => id)
    expect(changedIslands).toEqual([continent])
    expect(changedCovers).toEqual([continent])
    expect(read.islands.size).toBe(bundle.continents.length)
  })

  it('drops the stored continents a bundle no longer holds', () => {
    const gone = bundle.continents[bundle.continents.length - 1].id
    const fewer: TerrainBundle = {
      ...bundle,
      continents: bundle.continents.filter(c => c.id !== gone),
      areas: bundle.areas.filter(a => a.continent !== gone),
      cities: bundle.cities.filter(n => n.continent !== gone),
    }
    computeWorld(input(fewer), store)
    expect(store.shapes.has(gone)).toBe(false)
    expect(store.islands.has(gone)).toBe(false)
    expect(store.covers.has(gone)).toBe(false)
  })

  it('transfers and caches tree-bearing worlds (regions, plainFibers, and county/estate borders) without detaching store buffers', () => {
    const loom = loomFixture()
    const keepIds = loom.continents.filter(c => c.total >= 60 && c.total <= 250).slice(0, 2).map(c => c.id)
    const keep = new Set(keepIds)
    const rows = loom.tree ?? []
    const rootOf: string[] = new Array(rows.length)
    const idxMap = new Map<number, number>()
    const tree: TreeRow[] = []
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const root = r[0] < 0 ? r[1] : rootOf[r[0]]
      rootOf[i] = root
      if (!keep.has(root)) continue
      const ni = tree.length
      idxMap.set(i, ni)
      const np = r[0] < 0 ? -1 : idxMap.get(r[0])!
      tree.push(
        r.length === 10
          ? [np, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9]]
          : [np, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]],
      )
    }
    const treeLinks: TreeLink[] = []
    for (const [a, b, w] of loom.treeLinks ?? []) {
      const na = idxMap.get(a)
      const nb = idxMap.get(b)
      if (na !== undefined && nb !== undefined) treeLinks.push([na, nb, w])
    }
    const keptAreas = new Set(loom.areas.filter(a => keep.has(a.continent)).map(a => a.id))
    const treeBundle: TerrainBundle = {
      ...loom,
      continents: loom.continents.filter(c => keep.has(c.id)),
      areas: loom.areas.filter(a => keep.has(a.continent)),
      cities: loom.cities.filter(c => keep.has(c.continent)),
      areaLinks: loom.areaLinks.filter(l => keptAreas.has(l.a) && keptAreas.has(l.b)),
      domainLinks: loom.domainLinks.filter(l => keep.has(l.a) && keep.has(l.b)),
      tree,
      treeLinks,
    }
    const workerStore = empty()
    const built = computeWorld(input(treeBundle), workerStore)
    expect(built.atlas.regions.some(r => r.depth >= 2)).toBe(true)
    expect(built.atlas.plainFibers.length).toBeGreaterThan(50)
    expect(built.coverMap.regionCount).toBeGreaterThan(5)
    expect(built.coverMap.data.byteLength).toBe(built.coverMap.width * built.coverMap.height * 4)
    expect(workerStore.covers.size).toBeGreaterThan(0)
    for (const entry of workerStore.shapes.values()) {
      expect(entry.key.length).toBeLessThanOrEqual(32)
    }

    const sent = structuredClone(built, { transfer: worldTransfer(built) })
    const cold = computeWorld(input(treeBundle), empty())
    expect(data(sent)).toEqual(data(cold))
    expect(sent.atlas.regions).toEqual(cold.atlas.regions)
    expect(sent.atlas.plainFibers).toEqual(cold.atlas.plainFibers)

    // Store survived transfer intact and produces identical world after IndexedDB-style structuredClone.
    const fromIdb: WorldStore = structuredClone(workerStore)
    expect(data(computeWorld(input(treeBundle), fromIdb))).toEqual(data(cold))

    // Changing only recency/wetness redresses regionCover without busting shape, island, or landmass cover caches.
    const beforeShape = fromIdb.shapes.get(keepIds[0])
    const beforeIsland = fromIdb.islands.get(keepIds[0])
    const beforeCover = fromIdb.covers.get(keepIds[0])
    const driedBundle: TerrainBundle = {
      ...treeBundle,
      continents: treeBundle.continents.map(c => ({ ...c, recentRatio: 0.01 })),
      areas: treeBundle.areas.map(a => ({ ...a, recentRatio: 0.01 })),
      tree: treeBundle.tree!.map(r =>
        r.length === 10
          ? [r[0], r[1], r[2], r[3], r[4], r[5], r[6], 0.01, r[8], r[9]]
          : [r[0], r[1], r[2], r[3], r[4], r[5], r[6], 0.01, r[8]],
      ),
    }
    const dried = computeWorld(input(driedBundle), fromIdb)
    expect(dried.solveMs).toBeLessThan(50)
    expect(fromIdb.shapes.get(keepIds[0])).toBe(beforeShape)
    expect(fromIdb.islands.get(keepIds[0])).toBe(beforeIsland)
    expect(fromIdb.covers.get(keepIds[0])).toBe(beforeCover)
    // Wetness byte in regionCover dropped cleanly without rebuilding any landmass.
    const sampleReg = dried.coverMap.regions.find(r => r.depth === 1)!
    expect(dried.coverMap.regionCover[sampleReg.pre * 4 + 1]).toBeLessThan(30)
  })
})
