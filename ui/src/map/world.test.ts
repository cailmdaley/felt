import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { buildWorld, landToSend, type World, type WorldStore } from './world.js'

const FINEST = 256
const store = (): WorldStore => ({ shapes: new Map(), land: null })
const worlds = (bundle = mapTerrainFixture(), s = store()): World[] => [...buildWorld({ bundle, finest: FINEST }, s)].filter(w => w !== undefined)

describe('a world', () => {
  it('stands every note on dry land', () => {
    const { atlas, land } = worlds().at(-1)!
    const at = (x: number, z: number) => land.height[Math.floor(((z - land.z0) / land.size) * land.n) * land.n + Math.floor(((x - land.x0) / land.size) * land.n)]
    const notes = [...atlas.fibers, ...atlas.plainFibers]
    expect(notes.length).toBeGreaterThan(10)
    expect(notes.filter(n => at(n.x, n.z) <= 0).map(n => n.id)).toEqual([])
  })

  it('is raised once: the same notes find their land in the store, and a new note raises it again', () => {
    const s = store()
    const first = worlds(undefined, s).at(-1)!
    expect(worlds(undefined, s)).toEqual([{ atlas: first.atlas, land: first.land }])
    expect(worlds(undefined, s)[0].land).toBe(first.land)
    const more = mapTerrainFixture()
    more.cities.push({ ...more.cities[0], id: `${more.cities[0].area}/one-more`, uid: 'one-more', name: 'One more' })
    expect(worlds(more, s).at(-1)!.land).not.toBe(first.land)
  })

  it('can be sent away without losing the store its land', () => {
    const { land } = worlds().at(-1)!
    const sent = landToSend(land)
    const there = structuredClone(sent.land, { transfer: sent.give })
    expect(sent.land.height.length).toBe(0)
    expect(there).toEqual(land)
  })
})
