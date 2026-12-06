// A building is built into its ground: its floor at the highest corner of its
// footprint, so no door is buried, and its footing down past the lowest ground
// it covers, so nothing floats. The terrain mesh is planar across a footprint
// (its triangles are wider than a house), so this is checked on random tilted
// planes, at random turns, through a building's own site (scaled and turned
// about its anchor).

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import * as THREE from 'three'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { SITE_FOOTING_RADIUS, buildFooting, dryWithin, footingReach, groundUnder, settle, site, siteBuilding } from './assets.js'
import { solveArchipelagoGeomorphology } from './geomorphology.js'
import { RADIUS, key, layout, unworld } from './layout.js'
import { BEACON, COTTAGE_WIDTH, FOOTPRINT, PROP, beaconAlpha } from './scale.js'
import type { AssetContext, BatchItem, PickOwner, TerrainBundle, TerrainSampler } from './types.js'
import { settleBuildings } from './world.js'

interface Placed {
  x: number
  y: number
  z: number
  sx: number
  sy: number
  sz: number
  rotation: number
}

function world(
  height: (x: number, z: number) => number,
  ground: Pick<AssetContext, 'sampleSlope' | 'isInRiver' | 'isInWater'> = { sampleSlope: () => 0, isInRiver: () => false, isInWater: () => false },
): { ctx: AssetContext; boxes: Placed[] } {
  const boxes: Placed[] = []
  const put = (_kind: string, _role: string, x: number, y: number, z: number, sx: number, sy: number, sz: number, _o?: unknown, rotation = 0): BatchItem => {
    boxes.push({ x, y, z, sx, sy, sz, rotation })
    return { x, y, z, sx, sy, sz, owner: null, biome: null, rotation }
  }
  const ctx = {
    scale: 1,
    root: new THREE.Group(),
    put,
    box: (role: string, x: number, y: number, z: number, w: number, h: number, d: number, o?: unknown, _g?: number, rot = 0) => put('box', role, x, y, z, w, h, d, o, rot),
    cyl: (role: string, x: number, y: number, z: number, r: number, h: number) => put('cyl', role, x, y, z, r, h, r),
    ao: (x: number, y: number, z: number, r = 1) => put('ao', 'ao', x, y, z, r, 1, r),
    sampleHeight: height,
    ...ground,
  } as unknown as AssetContext
  return { ctx, boxes }
}

/** Points of a placed box's footprint in the world: its corners, or with `k` an evenly spaced (2k+1)² grid. */
function corners(b: Pick<Placed, 'x' | 'z' | 'sx' | 'sz' | 'rotation'>, k = 1): [number, number][] {
  const c = Math.cos(b.rotation)
  const s = Math.sin(b.rotation)
  const out: [number, number][] = []
  for (let i = -k; i <= k; i += k === 1 ? 2 : 1) {
    for (let j = -k; j <= k; j += k === 1 ? 2 : 1) {
      const dx = ((i / k) * b.sx) / 2
      const dz = ((j / k) * b.sz) / 2
      out.push([b.x + dx * c + dz * s, b.z - dx * s + dz * c])
    }
  }
  return out
}

const ground = fc.record({
  h0: fc.double({ min: -0.1, max: 3, noNaN: true }),
  gx: fc.double({ min: -1.2, max: 1.2, noNaN: true }),
  gz: fc.double({ min: -1.2, max: 1.2, noNaN: true }),
  turn: fc.double({ min: -Math.PI, max: Math.PI, noNaN: true }),
  form: fc.constantFrom(...(Object.keys(FOOTPRINT) as (keyof typeof FOOTPRINT)[])),
})

describe('a building built into its ground', () => {
  it('stands its floor at the highest footprint corner and its footing below the ground it covers', () => {
    fc.assert(
      fc.property(ground, ({ h0, gx, gz, turn, form }) => {
        const height = (x: number, z: number): number => h0 + gx * x + gz * z
        const { ctx: w, boxes } = world(height)
        const half = FOOTPRINT[form]
        const s = site(w, 0, height(0, 0), 0, PROP, turn)
        const { base, low } = groundUnder(s, 0, 0, half, footingReach(s.scale, half))
        buildFooting(s, null as unknown as PickOwner, 0, base, low, 0, half, 'all')

        const floor = height(0, 0) + (base - height(0, 0)) * PROP
        const r = half * PROP
        const c = Math.cos(turn)
        const sn = Math.sin(turn)
        for (const [i, j] of [[0, 0], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
          const x = (i * c + j * sn) * r
          const z = (-i * sn + j * c) * r
          expect(floor).toBeGreaterThanOrEqual(height(x, z) - 1e-9)
        }
        expect(boxes.length).toBeGreaterThan(0)
        expect(Math.max(...boxes.map(b => b.y + b.sy / 2))).toBeCloseTo(floor, 9)
        for (const b of boxes) {
          const bottom = b.y - b.sy / 2
          for (const [x, z] of corners(b)) expect(bottom).toBeLessThanOrEqual(height(x, z) + 1e-9)
        }
      }),
    )
  })

  it('never crosses a country border in settle() when all in-country cells are water', () => {
    const owned = new Set(['0,0', '1,0'])
    const inCountry = (px: number, pz: number): boolean => owned.has(key(unworld({ x: px, z: pz }, RADIUS * 0.5)))
    const waterOnlyInside = {
      sampleHeight: () => 0,
      sampleSlope: () => 0,
      isInRiver: () => false,
      isInWater: (px: number, pz: number) => inCountry(px, pz),
      lakeSurfaceY: () => null,
    } as unknown as TerrainSampler
    const at = settle(waterOnlyInside, 0, 0, inCountry)
    expect(at).toEqual({ x: 0, z: 0 })
    expect(inCountry(at.x, at.z)).toBe(true)
  })
})

// The same, on the ground the loom fixture's own buildings stand on: an eroded
// Delaunay mesh whose triangles are about as wide as a citadel, with rivers,
// lakes and coasts beside them.
describe("the loom fixture's buildings on their ground", { timeout: 60_000 }, () => {
  const atlas = layout(loomFixture(), { heightMode: 'citations' })
  const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
  const contMap = new Map(atlas.continents.map(c => [c.id, c]))
  const { patches, sampler, stats } = solveArchipelagoGeomorphology(atlas, tileMap, contMap)
  settleBuildings(atlas, sampler, contMap)
  const { ctx: w, boxes } = world(sampler.sampleHeight, sampler)
  const sites = atlas.fibers.map(n => {
    boxes.length = 0
    const b = siteBuilding(w, n)
    buildFooting(b.ctx, n, n.x, b.base, b.low, n.z, b.half, 'all')
    return { n, ...b, footing: [...boxes] }
  })

  it('hold a believable lake population without ponding the plains or spilling into the sea', () => {
    expect(stats.lakeCount).toBeGreaterThanOrEqual(12)
    expect(stats.lakeCount).toBeLessThanOrEqual(40)
    let lakeVerts = 0
    for (const p of patches) {
      for (const lake of p.lakes) {
        for (let k = 0; k < lake.triIndices.length; k++) {
          const t = lake.triIndices[k]
          expect(p.land[p.mesh.verts[3 * t]]).toBe(1)
          expect(p.land[p.mesh.verts[3 * t + 1]]).toBe(1)
          expect(p.land[p.mesh.verts[3 * t + 2]]).toBe(1)
        }
        lakeVerts += lake.vertexCount
      }
    }
    expect(lakeVerts / Math.max(1, stats.totalLandVerts)).toBeLessThan(0.02)
  })

  it('stand on dry footings wherever dry ground lies within reach (threads and plain fibers)', () => {
    const r = SITE_FOOTING_RADIUS
    const stranded = sites.filter(s => !dryWithin(sampler, s.n.x, s.n.z, r))
    expect(stranded.length).toBeLessThanOrEqual(Math.ceil(atlas.fibers.length * 0.015))
    for (const s of sites) {
      expect(sampler.isInWater(s.n.x, s.n.z), s.n.id).toBe(false)
      if (stranded.includes(s)) continue
      for (const b of s.footing) for (const [x, z] of corners(b)) expect(sampler.isInWater(x, z), s.n.id).toBe(false)
    }
    expect(atlas.plainFibers.length).toBeGreaterThan(5000)
    const plainFootingR = FOOTPRINT.homestead * PROP
    let strandedPlain = 0
    for (const f of atlas.plainFibers) {
      expect(sampler.isInWater(f.x, f.z), `plain fiber ${f.id} in water`).toBe(false)
      if (!dryWithin(sampler, f.x, f.z, plainFootingR)) strandedPlain++
    }
    expect(strandedPlain).toBeLessThanOrEqual(Math.ceil(atlas.plainFibers.length * 0.015))
  })

  it('have floors no ground pokes through and footings that reach the ground', () => {
    for (const s of sites) {
      const turn = s.footing[0].rotation
      const footprint = { x: s.n.x, z: s.n.z, sx: 2 * s.half * PROP, sz: 2 * s.half * PROP, rotation: turn }
      for (const [x, z] of corners(footprint, 4)) expect(sampler.sampleHeight(x, z) - s.elevation, s.n.id).toBeLessThan(0.04)
      for (const b of s.footing) {
        for (const [x, z] of corners(b, 4)) expect(b.y - b.sy / 2, s.n.id).toBeLessThanOrEqual(sampler.sampleHeight(x, z) + 1e-6)
      }
    }
  })

  it('orient sloped undercrofts downhill and build wetland footings on timber pilings', () => {
    const sloped = sites.filter(s => s.footing.length > 1)
    const uphill = sloped.filter(s => {
      const back = s.footing[0]
      const r = back.sz / 2
      const c = Math.cos(back.rotation)
      const sn = Math.sin(back.rotation)
      return sampler.sampleHeight(s.n.x + sn * r, s.n.z + c * r) >= sampler.sampleHeight(s.n.x - sn * r, s.n.z - c * r)
    })
    expect(sloped.length).toBeGreaterThan(atlas.fibers.length / 2)
    expect(uphill.length).toBeLessThanOrEqual(sloped.length / 100)

    // Verify wetland footing uses corner pilings + crib wall, all reaching below lowest ground.
    const { ctx: wetCtx, boxes: wetBoxes } = world((x, z) => 0.3 + 0.08 * x - 0.05 * z)
    const s = site(wetCtx, 0, 0.3, 0, PROP, 0)
    const { base, low } = groundUnder(s, 0, 0, FOOTPRINT.cottage, footingReach(s.scale, FOOTPRINT.cottage))
    buildFooting(s, null as unknown as PickOwner, 0, base, low, 0, FOOTPRINT.cottage, 'all', 'wetland')
    expect(wetBoxes.length).toBe(5)
    for (const b of wetBoxes) {
      const bottom = b.y - b.sy / 2
      for (const [x, z] of corners(b)) expect(bottom).toBeLessThanOrEqual(0.3 + 0.08 * x - 0.05 * z + 1e-9)
    }
  })

  it('keeps settled buildings inside their own country on a 100-country continent and updates q/r/local', () => {
    const areas = Array.from({ length: 100 }, (_, i) => ({
      id: `mega/d${i}`,
      uid: `01ARZ3NDEKTSV4RRFFQ69G${String(i).padStart(4, '0')}`,
      bornAt: new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString(),
      name: `D${i}`,
      continent: 'mega',
      mass: i < 10 ? 60 : i < 30 ? 25 : 8,
      cities: 2,
      citedBy: i % 7 === 0 ? 40 : 4,
    }))
    const total = areas.reduce((acc, a) => acc + a.mass, 0) + 40
    const cities = areas.flatMap((a, i) => [
      { id: `${a.id}/c0`, uid: `01ARZ3NDEKTSV4RRFFQ60A${String(i).padStart(4, '0')}`, name: `C0 ${i}`, continent: 'mega', area: a.id, state: 'working' },
      { id: `${a.id}/c1`, uid: `01ARZ3NDEKTSV4RRFFQ60B${String(i).padStart(4, '0')}`, name: `C1 ${i}`, continent: 'mega', area: a.id, state: 'resting' },
    ])
    const bundle: TerrainBundle = {
      continents: [{ id: 'mega', name: 'Mega', kind: 'project', total, cities: cities.length, citedBy: 800 }],
      areas,
      areaLinks: [{ a: 'mega/d0', b: 'mega/d1', w: 30 }, { a: 'mega/d1', b: 'mega/d2', w: 20 }],
      domainLinks: [],
      cities,
    }
    const megaAtlas = layout(bundle)
    const megaTiles = new Map(megaAtlas.tiles.map(t => [key(t), t]))
    const megaConts = new Map(megaAtlas.continents.map(c => [c.id, c]))
    const { sampler: megaSampler } = solveArchipelagoGeomorphology(megaAtlas, megaTiles, megaConts)
    const megaOwnerAt = new Map(megaAtlas.level3.map(m => [key(m), m.area]))

    let moved = 0
    for (const n of megaAtlas.fibers) {
      const expected = megaOwnerAt.get(key(unworld(n, RADIUS * 0.5)))!
      expect(expected, n.id).toBe(n.area)
      const inCountry = (px: number, pz: number) => megaOwnerAt.get(key(unworld({ x: px, z: pz }, RADIUS * 0.5))) === expected
      const at = settle(megaSampler, n.x, n.z, inCountry)
      if (at.x !== n.x || at.z !== n.z) {
        moved++
        const abs = unworld(at)
        const cont = megaConts.get(n.continent)!
        Object.assign(n, at, abs, { local: { q: abs.q - cont.fq, r: abs.r - cont.fr } })
      }
      const afterOwner = megaOwnerAt.get(key(unworld(n, RADIUS * 0.5)))
      expect(afterOwner, n.id).toBe(expected)
      const abs = unworld(n)
      const cont = megaConts.get(n.continent)!
      expect({ q: n.q, r: n.r }, n.id).toEqual(abs)
      expect(n.local, n.id).toEqual({ q: abs.q - cont.fq, r: abs.r - cont.fr })
    }
    expect(moved).toBeGreaterThan(0)
  })
})

describe('beacons', () => {
  it('show fully from continent zoom out and are gone once a cottage is fadePx wide', () => {
    expect(beaconAlpha(BEACON.upp)).toBe(1)
    expect(beaconAlpha(1)).toBe(1)
    expect(beaconAlpha(COTTAGE_WIDTH / BEACON.fadePx)).toBe(0)
    fc.assert(
      fc.property(fc.double({ min: 0.001, max: 0.2, noNaN: true }), fc.double({ min: 0.001, max: 0.2, noNaN: true }), (a, b) => {
        const [lo, hi] = a < b ? [a, b] : [b, a]
        expect(beaconAlpha(lo)).toBeLessThanOrEqual(beaconAlpha(hi))
      }),
    )
  })
})
