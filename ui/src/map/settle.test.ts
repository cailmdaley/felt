import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { DEFAULT_TERRAIN_PARAMS } from './geomorphology.js'
import { RADIUS, TOWN_GAP, key, layout, seatSpacing, unworld } from './layout.js'
import type { AtlasLayout, TerrainBundle, TerrainSampler } from './types.js'
import { computeWorld, settleBuildings } from './world.js'

const L3 = RADIUS * 0.5

function assertSettledInvariants(atlas: AtlasLayout, { expectFullGap = false } = {}): void {
  const all = [
    ...atlas.fibers.map(f => ({ id: f.id, x: f.x, z: f.z, regionId: f.regionId ?? f.area })),
    ...atlas.plainFibers.map(f => ({ id: f.id, x: f.x, z: f.z, regionId: f.regionId })),
  ]
  expect(all.length).toBeGreaterThan(0)

  const l3RegionAt = new Map(atlas.level3.map(m => [key(m), m.region ?? m.area]))
  const seatCellCounts = new Map<string, number>()
  for (const m of atlas.level3) {
    const rid = m.region ?? m.area
    seatCellCounts.set(rid, (seatCellCounts.get(rid) ?? 0) + 1)
  }
  const regionTotalCells = new Map(atlas.regions.map(r => [r.id, r.cells]))
  const regionMemberCounts = new Map<string, number>()
  for (const b of all) regionMemberCounts.set(b.regionId, (regionMemberCounts.get(b.regionId) ?? 0) + 1)

  const gapOf = (rid: string): number =>
    seatSpacing(seatCellCounts.get(rid) ?? regionTotalCells.get(rid) ?? 1, regionMemberCounts.get(rid) ?? 1)

  // Every building stands inside its own region.
  for (const b of all) {
    const owner = l3RegionAt.get(key(unworld(b, L3)))
    expect(owner, `${b.id} settled outside ${b.regionId}`).toBe(b.regionId)
  }

  // Every pair of buildings respects the spacing (0.45 in normal seats, scaled smoothly only in overpacked tiny seats).
  const invCell = 1 / TOWN_GAP
  const grid = new Map<string, number[]>()
  for (let i = 0; i < all.length; i++) {
    const k = `${Math.floor(all[i].x * invCell)},${Math.floor(all[i].z * invCell)}`
    let bucket = grid.get(k)
    if (!bucket) grid.set(k, (bucket = []))
    bucket.push(i)
  }

  for (let i = 0; i < all.length; i++) {
    const a = all[i]
    const ga = gapOf(a.regionId)
    if (expectFullGap) expect(ga, a.regionId).toBe(TOWN_GAP)
    const gx = Math.floor(a.x * invCell)
    const gz = Math.floor(a.z * invCell)
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        for (const j of grid.get(`${gx + ox},${gz + oz}`) ?? []) {
          if (j <= i) continue
          const b = all[j]
          const required = expectFullGap ? TOWN_GAP : (ga + gapOf(b.regionId)) * 0.5
          const d = Math.hypot(a.x - b.x, a.z - b.z)
          expect(d, `${a.id} / ${b.id} (${a.regionId} / ${b.regionId})`).toBeGreaterThanOrEqual(required - 1e-6)
        }
      }
    }
  }
}

describe('settled building spacing and region containment', () => {
  it('keeps two buildings settling off water/slope at least TOWN_GAP apart and inside their region', () => {
    const bundle: TerrainBundle = {
      continents: [{ id: 'isle', uid: '01ARZ3NDEKTSV4RRFFQ69G5001', name: 'Isle', kind: 'project', total: 40, cities: 2 }],
      areas: [{ id: 'isle/port', uid: '01ARZ3NDEKTSV4RRFFQ69G5002', name: 'Port', continent: 'isle', mass: 40, cities: 2 }],
      areaLinks: [],
      domainLinks: [],
      cities: [
        { id: 'isle/port/a', uid: '01ARZ3NDEKTSV4RRFFQ69G5003', name: 'A', continent: 'isle', area: 'isle/port', state: 'working' },
        { id: 'isle/port/b', uid: '01ARZ3NDEKTSV4RRFFQ69G5004', name: 'B', continent: 'isle', area: 'isle/port', state: 'resting' },
      ],
    }
    const atlas = layout(bundle)
    const [a, b] = atlas.fibers
    const midX = (a.x + b.x) * 0.5
    const midZ = (a.z + b.z) * 0.5
    // A river band through both initial sites forces both buildings onto the same bank.
    const riverSampler = {
      sampleHeight: () => 0.3,
      sampleSlope: (px: number, pz: number) => (Math.hypot(px - midX, pz - midZ) < 0.55 ? 0.9 : 0.1),
      isInRiver: (px: number, pz: number) => Math.hypot(px - midX, pz - midZ) < 0.45,
      isInWater: (px: number, pz: number) => Math.hypot(px - midX, pz - midZ) < 0.45,
      lakeSurfaceY: () => null,
    } as unknown as TerrainSampler

    settleBuildings(atlas, riverSampler)
    assertSettledInvariants(atlas, { expectFullGap: true })
  })

  it('holds 0.45 spacing and region containment on mapTerrainFixture after geomorphology settling', { timeout: 60_000 }, () => {
    const world = computeWorld(
      { bundle: mapTerrainFixture(), heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } },
      { shapes: new Map(), groups: new Map() },
    )
    assertSettledInvariants(world.atlas, { expectFullGap: true })
  })

  it('holds scaled spacing and region containment across all 10k+ buildings on loomFixture after settling', { timeout: 120_000 }, () => {
    const world = computeWorld(
      { bundle: loomFixture(), heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } },
      { shapes: new Map(), groups: new Map() },
    )
    assertSettledInvariants(world.atlas)
  })
})
