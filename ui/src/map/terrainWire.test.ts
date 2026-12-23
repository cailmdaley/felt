import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../harness/map-fixture-gen.js'
import { wireTerrain } from '../../harness/map-wire.js'
import { expandTerrain, treeIds } from './terrainWire.js'
import { slugWords } from './tree.js'

describe('the terrain as it travels', () => {
  const full = loomFixture()
  const wire = wireTerrain(full)
  const got = expandTerrain(wire)

  it('gives back every thread, closed ones by their place in the tree', () => {
    const byId = new Map(got.cities.map(c => [c.id, c]))
    expect(byId.size).toBe(full.cities.length)
    const closed = full.cities.filter(c => c.state === 'closed')
    expect(closed.length).toBeGreaterThan(0)
    for (const c of closed) {
      expect(byId.get(c.id)).toMatchObject({ uid: c.uid, host: c.host, continent: c.continent, area: c.area, citedBy: c.citedBy, state: 'closed' })
    }
    for (const c of full.cities) if (c.state !== 'closed') expect(byId.get(c.id)).toEqual(c)
  })

  it('keeps the tree, its places by name and its leaves by their slugs', () => {
    const ids = treeIds(full.tree!)
    expect(treeIds(got.tree!)).toEqual(ids)
    got.tree!.forEach((row, i) => {
      expect(row.slice(4)).toEqual(full.tree![i].slice(4))
      expect(row[2]).toBe(row.length > 9 ? full.tree![i][2] : '')
    })
    expect(slugWords('atlas/dark-matter_notes')).toBe('dark matter notes')
  })

  it('is far smaller', () => {
    expect(JSON.stringify(wire).length).toBeLessThan(JSON.stringify(full).length * 0.6)
  })

  it('leaves a terrain that came whole as it is', () => {
    expect(expandTerrain(full)).toBe(full)
  })
})
