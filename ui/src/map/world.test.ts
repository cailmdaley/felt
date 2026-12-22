import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { buildWorld, landToSend, sameLand, townsKey, type World, type WorldStore } from './world.js'

const FINEST = 256
const store = (): WorldStore => ({ shapes: new Map(), atlas: null, land: null, towns: null })
const parts = (bundle = mapTerrainFixture(), s = store()) => [...buildWorld({ bundle, finest: FINEST }, s)].filter(p => p !== undefined)
const world = (bundle = mapTerrainFixture(), s = store()): World => Object.assign({}, ...parts(bundle, s))

describe('a world', () => {
  it('stands every note on dry land', () => {
    const { atlas, land } = world()
    const at = (x: number, z: number) => land.height[Math.floor(((z - land.z0) / land.size) * land.n) * land.n + Math.floor(((x - land.x0) / land.size) * land.n)]
    const notes = [...atlas.fibers, ...atlas.plainFibers]
    expect(notes.length).toBeGreaterThan(10)
    expect(notes.filter(n => at(n.x, n.z) <= 0).map(n => n.id)).toEqual([])
  })

  it('is raised once: the same notes find their land and towns in the store, and a new note raises it again', () => {
    const s = store()
    const first = world(undefined, s)
    const again = parts(undefined, s)
    expect(again).toHaveLength(1)
    expect(world(undefined, s).land).toBe(first.land)
    expect(world(undefined, s).towns).toBe(first.towns)
    expect(world(undefined, s).atlas).toBe(first.atlas)
    const more = mapTerrainFixture()
    more.cities.push({ ...more.cities[0], id: `${more.cities[0].area}/one-more`, uid: 'one-more', name: 'One more' })
    const third = world(more, s)
    expect(third.land).not.toBe(first.land)
    expect(third.towns).not.toBe(first.towns)
  })

  it('shows the land of the last visit at once, and raises it again only for a change that shows', () => {
    const s = store()
    const first = world(undefined, s)
    const cited = mapTerrainFixture()
    cited.cities[0].citedBy = (cited.cities[0].citedBy ?? 0) + 5
    const [at, ...later] = parts(cited, s)
    expect(at.land).toBe(first.land)
    const raised = later.filter(p => p.land)
    expect(raised).toHaveLength(1)
    expect(raised[0].land).not.toBe(first.land)
    const { from } = s.land!
    const faded = (by: number) => ({ ...from, note: { ...from.note, fresh: Float32Array.from(from.note.fresh, f => f - by) } })
    expect(sameLand(from, faded(0.05))).toBe(true)
    expect(sameLand(from, faded(0.3))).toBe(false)
  })

  it('builds something for every note', () => {
    const { atlas, towns } = world()
    expect(new Set(towns!.places.map(p => p.note)).size).toBe(atlas.fibers.length + atlas.plainFibers.length)
  })

  it('keeps its towns when a thread starts or stops', () => {
    const notes = [{ id: 'a/b', root: 'a', x: 1, z: 2, cited: 0, fresh: 0.5, state: 'resting' as const, thread: true }]
    expect(townsKey([{ ...notes[0], state: 'working' }])).toBe(townsKey(notes))
    expect(townsKey([{ ...notes[0], state: 'closed' }])).not.toBe(townsKey(notes))
  })

  it('can be sent away without losing the store its land', () => {
    const { land } = world()
    const sent = landToSend(land)
    const there = structuredClone(sent.land, { transfer: sent.give })
    expect(sent.land.height.length).toBe(0)
    expect(there).toEqual(land)
  })
})
