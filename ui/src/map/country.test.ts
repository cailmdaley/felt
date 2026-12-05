import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { COUNTRY_TINTS, countryTints } from './country.js'
import { RADIUS, layout } from './layout.js'
import { buildCountryBorders, countryBorderVerts } from './terrainMesh.js'
import type { MicroHex, PlacedArea, PlacedContinent, TerrainBundle, TerrainSampler } from './types.js'

const cell = (q: number, r: number, area: string): MicroHex => ({
  q,
  r,
  x: 0,
  z: 0,
  level: 3,
  parentTile: '0,0',
  cell: '0,0',
  continent: 'c',
  area,
  height: 0.3,
  valley: false,
  river: false,
  coast: false,
  citedBy: 0,
  depth: 2,
  recentRatio: 0,
})

const area = (id: string, uid: string | undefined, bornAt: string): PlacedArea => ({
  id,
  uid,
  bornAt,
  name: id,
  continent: 'c',
  mass: 10,
  cities: 0,
  citedBy: 0,
  maxDepth: 1,
  topLevelBreadth: 1,
  decisionCount: 0,
  recentRatio: 0,
  cells: 1,
  x: 0,
  z: 0,
  elevation: 0.3,
  extent: 1,
})

const continent = (areas: PlacedArea[]): PlacedContinent => ({
  id: 'c',
  name: 'C',
  kind: 'project',
  shared: false,
  total: 100,
  cities: 0,
  sea: 'mediterranean',
  biome: 'mediterranean',
  topLevelBreadth: areas.length,
  coarse: 10,
  rc: 2,
  q: 0,
  r: 0,
  fq: 0,
  fr: 0,
  x: 0,
  z: 0,
  areas,
  highland: 0,
  citedBy: 0,
  fibers: [],
  peak: 0.3,
  land: 10,
})

describe('country tints', () => {
  const atlas = layout(loomFixture())
  const tints = countryTints(atlas.continents)

  it('tints every country and leaves the seats their land colour', () => {
    const countries = atlas.continents.flatMap(c => c.areas.filter(a => a.cells > 0))
    expect(tints.size).toBe(countries.length)
    for (const a of countries) {
      const t = tints.get(a.id)!
      expect(t).toBeGreaterThanOrEqual(1)
      expect(t).toBeLessThan(COUNTRY_TINTS.length)
    }
    for (const c of atlas.continents) expect(tints.has(c.id)).toBe(false)
  })

  it('depends only on a country\'s uid (falling back to id), never on neighbours, birth, path, or repartitioning', () => {
    const target = area('c/alpha', '01ARZ3NDEKTSV4RRFFQ69G5T01', '2025-01-01T00:00:00Z')
    const alone = countryTints([continent([target])]).get(target.id)!
    expect(alone).toBeGreaterThanOrEqual(1)
    expect(alone).toBeLessThan(COUNTRY_TINTS.length)

    // Same uid under a different path, birth date, and crowded continent keeps the exact tint.
    const renamed = area('c/moved/beta', target.uid, '2026-12-01T00:00:00Z')
    const crowd = Array.from({ length: 40 }, (_, i) => area(`c/other-${i}`, `uid-${i}`, `2025-02-01T00:00:0${i % 10}Z`))
    expect(countryTints([continent([...crowd, renamed])]).get(renamed.id)).toBe(alone)

    // Adding a country that repartitions a 100-country continent recolours zero existing countries.
    const mkAreas = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `mega/d${i}`,
        uid: `01ARZ3NDEKTSV4RRFFQ69G${String(i).padStart(4, '0')}`,
        bornAt: new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString(),
        name: `D${i}`,
        continent: 'mega',
        mass: 20,
        cities: 0,
      }))
    const mkBundle = (n: number): TerrainBundle => ({
      continents: [{ id: 'mega', name: 'Mega', kind: 'project', total: n * 20 + 100, cities: 0 }],
      areas: mkAreas(n),
      areaLinks: [],
      domainLinks: [],
      cities: [],
    })
    const before = countryTints(layout(mkBundle(100)).continents)
    const after = countryTints(layout(mkBundle(101)).continents)
    for (const [id, tint] of before) expect(after.get(id), id).toBe(tint)

    // Without a uid, tint hashes deterministically from id alone.
    const noUidA = area('c/fallback', undefined, '2025-01-01T00:00:00Z')
    const noUidB = area('c/fallback', '', '2026-06-01T00:00:00Z')
    expect(countryTints([continent([noUidA])]).get(noUidA.id)).toBe(countryTints([continent([...crowd, noUidB])]).get(noUidB.id))
  })

  it('drapes country borders to coastal corners and forms Y-junctions instead of triple-junction triangles', () => {
    const flat = {
      sampleHeight: () => 0.5,
      sampleSlope: () => 0,
      isInRiver: () => false,
      isInWater: () => false,
      lakeSurfaceY: () => null,
    } as unknown as TerrainSampler
    const r = RADIUS / 2
    // Single shared edge between (0,0) and (1,0) has two degree-1 coastal endpoints.
    const pair = buildCountryBorders(countryBorderVerts([cell(0, 0, 'a'), cell(1, 0, 'b')], r, flat), '#000')
    const pairStart = pair.geometry.attributes.instanceStart
    const pairEnd = pair.geometry.attributes.instanceEnd
    expect(pairStart.count).toBe(6) // 2 coastal half-edges × 3 drape steps
    const corner0 = [r * Math.cos(-Math.PI / 6), r * Math.sin(-Math.PI / 6)]
    const corner1 = [r * Math.cos(Math.PI / 6), r * Math.sin(Math.PI / 6)]
    const touches = (attr: typeof pairStart, tx: number, tz: number) => {
      for (let i = 0; i < attr.count; i++) {
        if (Math.hypot(attr.getX(i) - tx, attr.getZ(i) - tz) < 1e-4) return true
      }
      return false
    }
    expect(touches(pairEnd, corner0[0], corner0[1])).toBe(true)
    expect(touches(pairEnd, corner1[0], corner1[1])).toBe(true)

    // Three hexes meeting at corner 1 of (0,0): (0,0), (1,0), (0,1).
    const tri = buildCountryBorders(countryBorderVerts([cell(0, 0, 'a'), cell(1, 0, 'b'), cell(0, 1, 'c')], r, flat), '#000')
    const triEnd = tri.geometry.attributes.instanceEnd
    // Exactly 3 branches (one from each edge midpoint) terminate at corner1 (the Y-junction centre).
    let hitsCorner1 = 0
    for (let i = 0; i < triEnd.count; i++) {
      if (Math.hypot(triEnd.getX(i) - corner1[0], triEnd.getZ(i) - corner1[1]) < 1e-4) hitsCorner1++
    }
    expect(hitsCorner1).toBe(3)
    pair.geometry.dispose()
    tri.geometry.dispose()
  })
})
