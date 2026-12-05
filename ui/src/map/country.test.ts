import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import {
  COUNTRY_TINTS,
  FAMILY_RUGGEDNESS,
  LAND_COVER_FAMILIES,
  countryFamilies,
  countryFamily,
  countryTints,
  countyVariant,
  resolveRegionCovers,
  wetnessFromRecency,
} from './country.js'
import { COVER_MAX_BORDER_DIST, COVER_TEXEL_SIZE, buildLandmassCover } from './coverMap.js'
import { RADIUS, layout } from './layout.js'
import type { MicroHex, PlacedArea, PlacedContinent, PlacedRegion, TerrainBundle } from './types.js'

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

  it('rasterises country borders to coastal corners and forms clean Y-junctions in the cover map', () => {
    const r = RADIUS / 2
    const sampleAt = (lm: ReturnType<typeof buildLandmassCover>, wx: number, wz: number) => {
      const tx = Math.floor(wx / COVER_TEXEL_SIZE) - lm.ix0
      const tz = Math.floor(wz / COVER_TEXEL_SIZE) - lm.iz0
      const off = (tz * lm.width + tx) * 4
      return {
        id: lm.data[off] | (lm.data[off + 1] << 8),
        dist: (lm.data[off + 2] / 255) * COVER_MAX_BORDER_DIST,
      }
    }
    // Single shared edge between (0,0) and (1,0): texels on opposite sides take distinct ids and small border distance.
    const pair = buildLandmassCover([cell(0, 0, 'a'), cell(1, 0, 'b')], [])
    const left = sampleAt(pair, 0.2, 0)
    const right = sampleAt(pair, Math.sqrt(3) * r - 0.2, 0)
    expect(left.id).toBeGreaterThan(0)
    expect(right.id).toBeGreaterThan(0)
    expect(left.id).not.toBe(right.id)
    expect(left.dist).toBeLessThan(0.4)
    expect(right.dist).toBeLessThan(0.4)

    // Three regions meeting at corner 1 of (0,0): (0,0), (1,0), (0,1) form a Y-junction with distance near 0 at the corner.
    const tri = buildLandmassCover([cell(0, 0, 'a'), cell(1, 0, 'b'), cell(0, 1, 'c')], [])
    const corner1x = r * Math.cos(Math.PI / 6)
    const corner1z = r * Math.sin(Math.PI / 6)
    expect(sampleAt(tri, corner1x, corner1z).dist).toBeLessThan(COVER_TEXEL_SIZE)
  })

  it('assigns all seven land-cover families, ruggedness values, and uid-pure county variants with inheritance', () => {
    const fams = countryFamilies(atlas.continents)
    const seen = new Set(fams.values())
    expect(seen.size).toBe(LAND_COVER_FAMILIES.length)
    for (const f of LAND_COVER_FAMILIES) expect(seen.has(f)).toBe(true)

    expect(FAMILY_RUGGEDNESS.wetland).toBe(0.05)
    expect(FAMILY_RUGGEDNESS.steppe).toBe(0.12)
    expect(FAMILY_RUGGEDNESS.farmland).toBe(0.15)
    expect(FAMILY_RUGGEDNESS.pasture).toBe(0.2)
    expect(FAMILY_RUGGEDNESS.woodland).toBe(0.25)
    expect(FAMILY_RUGGEDNESS.heath).toBe(0.25)

    // Family and county variant are pure functions of uid: rename, move, and sibling additions never alter them.
    const countryUid = '01ARZ3NDEKTSV4RRFFQ69G5C01'
    const countyUid = '01ARZ3NDEKTSV4RRFFQ69G5K02'
    const mkRegion = (id: string, uid: string, depth: number, parentId: string | null, recentRatio = 0.5): PlacedRegion => ({
      id,
      uid,
      name: id,
      continent: 'c',
      parentId,
      depth,
      pre: depth,
      post: depth,
      mass: 10,
      cities: 0,
      citers: 0,
      subtreeCiters: 0,
      cells: 5,
      extent: 2,
      x: 0,
      z: 0,
      elevation: 0.3,
      recentRatio,
      shared: false,
    })

    const baseRegions = [
      mkRegion('c', '01CONT', 0, null, 0.5),
      mkRegion('c/alpha', countryUid, 1, 'c', 0.2),
      mkRegion('c/alpha/west', countyUid, 2, 'c/alpha', 0.8),
      mkRegion('c/alpha/west/est', '01EST', 3, 'c/alpha/west', 0.1),
    ]
    const movedRegions = [
      mkRegion('c', '01CONT', 0, null, 0.5),
      mkRegion('c/sibling', '01SIB', 1, 'c', 0.9),
      mkRegion('c/renamed-alpha', countryUid, 1, 'c', 0.2),
      mkRegion('c/renamed-alpha/sibling-k', '01SIBK', 2, 'c/renamed-alpha', 0.4),
      mkRegion('c/renamed-alpha/moved-east', countyUid, 2, 'c/renamed-alpha', 0.8),
      mkRegion('c/renamed-alpha/moved-east/deep-est', '01EST', 3, 'c/renamed-alpha/moved-east', 0.1),
    ]

    const c1 = resolveRegionCovers(baseRegions)
    const c2 = resolveRegionCovers(movedRegions)
    expect(c2.get('c/renamed-alpha')!.family).toBe(c1.get('c/alpha')!.family)
    expect(c2.get('c/renamed-alpha')!.family).toBe(countryFamily(countryUid))
    expect(c2.get('c/renamed-alpha/moved-east')!.family).toBe(c1.get('c/alpha/west')!.family)
    expect(c2.get('c/renamed-alpha/moved-east')!.variant).toEqual(c1.get('c/alpha/west')!.variant)
    expect(c2.get('c/renamed-alpha/moved-east')!.variant).toEqual(countyVariant(countyUid))
    // Deeper estates inherit country family and county variant, while carrying their own wetness.
    expect(c2.get('c/renamed-alpha/moved-east/deep-est')!.family).toBe(c1.get('c/alpha')!.family)
    expect(c2.get('c/renamed-alpha/moved-east/deep-est')!.variant).toEqual(countyVariant(countyUid))
    expect(Math.abs(countyVariant(countyUid).hueShift)).toBeLessThanOrEqual(6 / 360 + 1e-9)
  })

  it('maps recency monotonically and continuously to wetness in [0, 1]', () => {
    expect(wetnessFromRecency(0)).toBe(0)
    expect(wetnessFromRecency(-0.5)).toBe(0)
    expect(wetnessFromRecency(1)).toBe(1)
    expect(wetnessFromRecency(1.5)).toBe(1)
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (a, b) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a]
          const wLo = wetnessFromRecency(lo)
          const wHi = wetnessFromRecency(hi)
          expect(wLo).toBeGreaterThanOrEqual(0)
          expect(wHi).toBeLessThanOrEqual(1)
          expect(wLo).toBeLessThanOrEqual(wHi)
          if (hi - lo > 1e-6) expect(wLo).toBeLessThan(wHi)
        },
      ),
    )
  })
})
