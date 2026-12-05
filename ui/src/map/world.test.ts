import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { DEFAULT_TERRAIN_PARAMS } from './geomorphology.js'
import type { TerrainBundle } from './types.js'
import { computeWorld, worldTransfer, type WorldData, type WorldInput, type WorldStore } from './world.js'

const input = (bundle: TerrainBundle): WorldInput => ({ bundle: structuredClone(bundle), heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } })
const empty = (): WorldStore => ({ shapes: new Map(), groups: new Map() })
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

  it('arrives from a worker as the world built in place: same inputs, identical arrays', () => {
    const built = computeWorld(input(bundle), empty())
    const sent = structuredClone(built, { transfer: worldTransfer(built) })
    expect(data(sent)).toEqual(data(here))
  })

  it('built from a stored world equals one built afresh, and a thread added re-solves only its landmass', () => {
    // What IndexedDB gives back is a structured clone.
    const read: WorldStore = structuredClone(store)
    expect(data(computeWorld(input(bundle), read))).toEqual(data(here))

    const continent = bundle.cities[0].continent
    const grown = plusOne(bundle, continent)
    const before = new Map(read.groups)
    const cached = computeWorld(input(grown), read)
    expect(data(cached)).toEqual(data(computeWorld(input(grown), empty())))
    expect(cached.solveMs).toBeGreaterThan(0)
    const changed = [...read.groups].filter(([id, entry]) => before.get(id) !== entry).map(([id]) => id)
    expect(changed).toEqual([...read.groups.keys()].filter(id => id.split('+').includes(continent)))
  })

  it('drops the stored landmasses and continents a bundle no longer holds', () => {
    const gone = bundle.continents[bundle.continents.length - 1].id
    const fewer: TerrainBundle = {
      ...bundle,
      continents: bundle.continents.filter(c => c.id !== gone),
      areas: bundle.areas.filter(a => a.continent !== gone),
      cities: bundle.cities.filter(n => n.continent !== gone),
    }
    computeWorld(input(fewer), store)
    expect(store.shapes.has(gone)).toBe(false)
    expect([...store.groups.keys()].some(id => id.split('+').includes(gone))).toBe(false)
  })
})
