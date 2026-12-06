import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import {
  FAMILY_RUGGEDNESS,
  LAND_COVER_FAMILIES,
  countryFamilies,
  countryFamily,
  countryFamilyCodes,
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

describe('country family codes', () => {
  const atlas = layout(loomFixture())
  const codes = countryFamilyCodes(atlas.continents)

  it('assigns every country a family code in 1..7 and leaves the seats their land colour', () => {
    const countries = atlas.continents.flatMap(c => c.areas.filter(a => a.cells > 0))
    expect(codes.size).toBe(countries.length)
    for (const a of countries) {
      const code = codes.get(a.id)!
      expect(code).toBeGreaterThanOrEqual(1)
      expect(code).toBeLessThanOrEqual(LAND_COVER_FAMILIES.length)
    }
    for (const c of atlas.continents) expect(codes.has(c.id)).toBe(false)
  })

  it('depends only on a country\'s uid (falling back to id), never on neighbours, birth, path, or repartitioning', () => {
    const target = area('c/alpha', '01ARZ3NDEKTSV4RRFFQ69G5T01', '2025-01-01T00:00:00Z')
    const alone = countryFamilyCodes([continent([target])]).get(target.id)!
    expect(alone).toBeGreaterThanOrEqual(1)
    expect(alone).toBeLessThanOrEqual(LAND_COVER_FAMILIES.length)

    // Same uid under a different path, birth date, and crowded continent keeps the exact family code.
    const renamed = area('c/moved/beta', target.uid, '2026-12-01T00:00:00Z')
    const crowd = Array.from({ length: 40 }, (_, i) => area(`c/other-${i}`, `uid-${i}`, `2025-02-01T00:00:0${i % 10}Z`))
    expect(countryFamilyCodes([continent([...crowd, renamed])]).get(renamed.id)).toBe(alone)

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
    const before = countryFamilyCodes(layout(mkBundle(100)).continents)
    const after = countryFamilyCodes(layout(mkBundle(101)).continents)
    for (const [id, code] of before) expect(after.get(id), id).toBe(code)

    // Without a uid, family code hashes deterministically from id alone.
    const noUidA = area('c/fallback', undefined, '2025-01-01T00:00:00Z')
    const noUidB = area('c/fallback', '', '2026-06-01T00:00:00Z')
    expect(countryFamilyCodes([continent([noUidA])]).get(noUidA.id)).toBe(
      countryFamilyCodes([continent([...crowd, noUidB])]).get(noUidB.id),
    )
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

  it('derives family, county variant, and ruggedness for uid-less directories from the eldest descendant fiber uid', () => {
    const eldestCountryFiberUid = '01ARZ3NDEKTSV4RRFFQ69G5E01'
    const youngerCountryFiberUid = '01ARZ3NDEKTSV4RRFFQ69G5E99'
    const eldestCountyFiberUid = '01ARZ3NDEKTSV4RRFFQ69G5K10'
    const mkBundle = (countrySeg: string, countySeg: string): TerrainBundle => ({
      continents: [{ id: 'c', name: 'C', kind: 'project', total: 30, cities: 0 }],
      areas: [{ id: `c/${countrySeg}`, name: countrySeg, continent: 'c', mass: 20, cities: 0 }],
      areaLinks: [],
      domainLinks: [],
      cities: [],
      tree: [
        [-1, 'c', 'C', '', 0, '', 8, 0, 0, 0],
        // Empty-uid country directory containing an empty-uid county directory and fibers of different ages.
        [0, countrySeg, countrySeg, '', 0, '', 8, 0, 0, 0],
        [1, 'younger', 'Younger', youngerCountryFiberUid, 0, 'open', 1, 0.4, 20050, 0],
        [1, 'eldest', 'Eldest', eldestCountryFiberUid, 0, 'open', 1, 0.6, 20001, 0],
        [1, countySeg, countySeg, '', 0, '', 8, 0, 0, 0],
        [4, 'leaf-b', 'Leaf B', '01ARZ3NDEKTSV4RRFFQ69G5K20', 0, 'open', 1, 0.5, 20030, 0],
        [4, 'leaf-a', 'Leaf A', eldestCountyFiberUid, 0, 'open', 1, 0.5, 20010, 0],
        [4, 'leaf-c', 'Leaf C', '01ARZ3NDEKTSV4RRFFQ69G5K21', 0, 'open', 1, 0.5, 20035, 0],
        [4, 'leaf-d', 'Leaf D', '01ARZ3NDEKTSV4RRFFQ69G5K22', 0, 'open', 1, 0.5, 20036, 0],
        [4, 'leaf-e', 'Leaf E', '01ARZ3NDEKTSV4RRFFQ69G5K23', 0, 'open', 1, 0.5, 20037, 0],
        [4, 'leaf-f', 'Leaf F', '01ARZ3NDEKTSV4RRFFQ69G5K24', 0, 'open', 1, 0.5, 20038, 0],
        [4, 'leaf-g', 'Leaf G', '01ARZ3NDEKTSV4RRFFQ69G5K25', 0, 'open', 1, 0.5, 20039, 0],
        [4, 'leaf-h', 'Leaf H', '01ARZ3NDEKTSV4RRFFQ69G5K26', 0, 'open', 1, 0.5, 20040, 0],
        [4, 'leaf-i', 'Leaf I', '01ARZ3NDEKTSV4RRFFQ69G5K27', 0, 'open', 1, 0.5, 20041, 0],
      ],
    })

    const a1 = layout(mkBundle('old-dir', 'old-sub'))
    const a2 = layout(mkBundle('renamed-dir', 'moved-sub'))
    const r1 = resolveRegionCovers(a1.regions)
    const r2 = resolveRegionCovers(a2.regions)

    const c1 = r1.get('c/old-dir')!
    const c2 = r2.get('c/renamed-dir')!
    expect(c1.family).toBe(countryFamily(eldestCountryFiberUid))
    expect(c2.family).toBe(c1.family)
    expect(c2.ruggedness).toBe(c1.ruggedness)
    // PlacedArea (used by geomorphology ruggedness/wetland & MapPage) also gets the eldest descendant uid.
    expect(countryFamilyCodes(a1.continents).get('c/old-dir')).toBe(countryFamilyCodes(a2.continents).get('c/renamed-dir'))
    expect(countryFamilyCodes(a1.continents).get('c/old-dir')).toBe(c1.familyCode)

    const k1 = r1.get('c/old-dir/old-sub')!
    const k2 = r2.get('c/renamed-dir/moved-sub')!
    expect(k1.variant).toEqual(countyVariant(eldestCountyFiberUid))
    expect(k2.variant).toEqual(k1.variant)
    expect(k2.family).toBe(c1.family)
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
