import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { COUNTRY_TINTS, countryTints } from './country.js'
import { DIRECTIONS, RADIUS, key, layout } from './layout.js'
import { buildCountryBorders } from './terrainMesh.js'
import type { MicroHex, PlacedArea, PlacedContinent, TerrainSampler } from './types.js'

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

const area = (id: string, uid: string, bornAt: string): PlacedArea => ({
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
  active: 0,
  ask: 0,
  review: 0,
})

describe('country tints', () => {
  const atlas = layout(loomFixture())
  const tints = countryTints(atlas.level3, atlas.continents)
  const tintAt = (id: string): number => tints.get(id) ?? 0

  it('tints every country and leaves the seats their land colour', () => {
    const countries = atlas.continents.flatMap(c => c.areas.filter(a => a.cells > 0))
    expect(tints.size).toBe(countries.length)
    for (const a of countries) expect(tints.get(a.id)).toBeGreaterThan(0)
    for (const c of atlas.continents) expect(tints.has(c.id)).toBe(false)
  })

  it('keeps neighbouring countries distinct wherever a free departure tint exists', () => {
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

  it('falls back to the least-used neighbour tint when every departure tint is taken around a junction', () => {
    const n = COUNTRY_TINTS.length - 1
    const uidForTint = (target: number, salt: number): string => {
      for (let k = salt * 1000; k < (salt + 1) * 1000; k++) {
        const uid = `u-${k}`
        const probe = countryTints([cell(0, 0, 'c/p')], [continent([area('c/p', uid, '2025-01-01T00:00:00Z')])])
        if (probe.get('c/p') === target) return uid
      }
      throw new Error('no uid found')
    }
    const center = area('c/center', uidForTint(1, 99), '2026-06-01T00:00:00Z')
    // Six mutually non-adjacent elders touch the 5-cell centre strip; tints 1..5 are all taken, with tint 1 doubled.
    const wantTint = [1, 2, 3, 4, 5, 1]
    const coords: Array<[number, number]> = [[0, 1], [2, 1], [4, 1], [0, -1], [2, -1], [4, -1]]
    const spokeAreas: PlacedArea[] = []
    const stripCells: MicroHex[] = [0, 1, 2, 3, 4].map(q => cell(q, 0, center.id))
    for (let i = 0; i < coords.length; i++) {
      const a = area(`c/nb${i}`, uidForTint(wantTint[i], i + 1), `2025-01-0${i + 1}T00:00:00Z`)
      spokeAreas.push(a)
      stripCells.push(cell(coords[i][0], coords[i][1], a.id))
    }
    const res = countryTints(stripCells, [continent([...spokeAreas, center])])
    expect(new Set(spokeAreas.map(a => res.get(a.id))).size).toBe(n)
    // Tint 1 is worn by two neighbours while 2..5 are worn once each: centre avoids its preferred tint 1.
    expect(res.get(center.id)).not.toBe(1)
    expect(res.get(center.id)).toBeGreaterThan(0)
  })

  it('adding one young country recolours no elder, and renaming preserves tints', () => {
    const elders: PlacedArea[] = []
    const cells: MicroHex[] = []
    for (let i = 0; i < 40; i++) {
      const day = String(1 + (i % 28)).padStart(2, '0')
      const month = String(1 + Math.floor(i / 28)).padStart(2, '0')
      const a = area(`c/e${i}`, `uid-elder-${i}`, `2025-${month}-${day}T00:00:00Z`)
      elders.push(a)
      cells.push(cell(i % 8, Math.floor(i / 8), a.id))
    }
    const before = countryTints(cells, [continent(elders)])

    const young = area('c/young', 'uid-young', '2026-12-01T00:00:00Z')
    const after = countryTints([...cells, cell(4, 5, young.id), cell(3, 5, young.id)], [continent([...elders, young])])
    for (const e of elders) expect(after.get(e.id), e.id).toBe(before.get(e.id))
    expect(after.get(young.id)).toBeGreaterThan(0)

    const renamed = elders.map(e => (e.id === 'c/e5' ? { ...e, id: 'c/renamed-e5' } : e))
    const renamedCells = cells.map(m => (m.area === 'c/e5' ? { ...m, area: 'c/renamed-e5' } : m))
    const afterRename = countryTints(renamedCells, [continent(renamed)])
    for (const e of elders) {
      const id = e.id === 'c/e5' ? 'c/renamed-e5' : e.id
      expect(afterRename.get(id), id).toBe(before.get(e.id))
    }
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
    const pair = buildCountryBorders([cell(0, 0, 'a'), cell(1, 0, 'b')], r, flat, '#000')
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
    const tri = buildCountryBorders([cell(0, 0, 'a'), cell(1, 0, 'b'), cell(0, 1, 'c')], r, flat, '#000')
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
