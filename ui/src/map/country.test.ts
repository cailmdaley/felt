import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { countryTints } from './country.js'
import { DIRECTIONS, key, layout } from './layout.js'

describe('country tints', () => {
  const atlas = layout(loomFixture())
  const tints = countryTints(atlas.level3, atlas.continents)
  const tintAt = (area: string): number => tints.get(area) ?? 0

  it('tints every country and leaves the seats their land colour', () => {
    const countries = atlas.continents.flatMap(c => c.areas.filter(a => a.cells > 0))
    expect(tints.size).toBe(countries.length)
    for (const a of countries) expect(tints.get(a.id)).toBeGreaterThan(0)
    for (const c of atlas.continents) expect(tints.has(c.id)).toBe(false)
  })

  it('never gives two neighbours the same tint', () => {
    const ownerAt = new Map(atlas.level3.map(m => [key(m), m.area]))
    let borders = 0
    for (const m of atlas.level3) {
      for (const [dq, dr] of DIRECTIONS) {
        const other = ownerAt.get(key({ q: m.q + dq, r: m.r + dr }))
        if (other === undefined || other === m.area) continue
        borders++
        expect(tintAt(other), `${m.area} | ${other}`).not.toBe(tintAt(m.area))
      }
    }
    expect(borders).toBeGreaterThan(0)
  })
})
