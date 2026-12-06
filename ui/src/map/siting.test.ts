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
import {
  SITE_FOOTING_RADIUS,
  buildCoverFlora,
  buildFooting,
  buildPlainFiberStructure,
  dryWithin,
  footingReach,
  groundUnder,
  settle,
  site,
  siteBuilding,
} from './assets.js'
import { Batcher } from './batches.js'
import { WETLAND_FAMILY_CODE, type LandCoverFamily, type RegionCoverSpec } from './country.js'
import { islandInputs, solveArchipelagoGeomorphology, solveIsland } from './geomorphology.js'
import { RADIUS, key, layout, unworld, world as hexWorld } from './layout.js'
import { BEACON, COTTAGE_WIDTH, FOOTPRINT, PROP, beaconAlpha } from './scale.js'
import type {
  AssetContext,
  AtlasLayout,
  BatchItem,
  MicroHex,
  MountainField,
  PickOwner,
  PlacedPlainFiber,
  PlacedRegion,
  TerrainBundle,
  TerrainSampler,
} from './types.js'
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

  it('seats field strips cleanly on flat and sloped planes without floating or tilting about the wrong axis', () => {
    const plain: PlacedPlainFiber = {
      isPlainFiber: true,
      id: 'c/farm/f1',
      uid: '01ARZ3NDEKTSV4RRFFQ69G5F01',
      name: 'F1',
      continent: 'c',
      area: 'c/farm',
      regionId: 'c/farm/k1',
      parentId: 'c/farm/k1',
      depth: 3,
      pre: 3,
      post: 3,
      status: 'closed',
      isDirectory: false,
      isDecision: false,
      citers: 0,
      subtreeCiters: 0,
      recency: 0.5,
      q: 0,
      r: 0,
      x: 0,
      z: 0,
      elevation: 0.5,
      shared: false,
    }
    const specFor = (orient: number, wetness: number): RegionCoverSpec => ({
      family: 'farmland',
      familyCode: 2,
      ruggedness: 0.15,
      variant: { fieldOrient: orient, fieldSize: 1.1, canopyDensity: 1, hueShift: 0 },
      wetness,
    })

    const euler = new THREE.Euler()
    const quat = new THREE.Quaternion()
    const v = new THREE.Vector3()
    for (const s of [0, 0.05, 0.11, 0.13, 0.16, 0.25, 0.45]) {
      for (const orient of [0, 0.7, 1.57]) {
        const height = (x: number, z: number): number => 0.5 + s * x + 0.01 * z
        const batcher = new Batcher(() => 'temperate')
        const ctx = {
          scale: 1,
          root: new THREE.Group(),
          put: batcher.put,
          box: batcher.box,
          cyl: batcher.cyl,
          ao: batcher.ao,
          sampleHeight: height,
          sampleSlope: () => Math.hypot(s, 0.01),
          isInRiver: () => false,
          isInWater: () => false,
        } as unknown as AssetContext
        buildPlainFiberStructure(ctx, { ...plain }, specFor(orient, 0.4))
        const items = [...batcher.batches.values()].flatMap(b => b.items)
        expect(items).toHaveLength(1)
        const item = items[0]
        euler.set(item.slope || 0, item.rotation, 0, 'YXZ')
        quat.setFromEuler(euler)
        for (const sx of [-0.5, 0.5]) {
          for (const sz of [-0.5, 0.5]) {
            v.set(sx * item.sx, -0.5 * item.sy, sz * item.sz).applyQuaternion(quat)
            const bx = item.x + v.x
            const by = item.y + v.y
            const bz = item.z + v.z
            expect(by, `bottom corner slope=${s} orient=${orient}`).toBeLessThanOrEqual(height(bx, bz) + 1e-6)
          }
        }
      }
    }

    // Field strip colours vary continuously with wetness while sharing a single batch group.
    const batcher = new Batcher(() => 'temperate')
    const ctx = {
      scale: 1,
      root: new THREE.Group(),
      put: batcher.put,
      box: batcher.box,
      cyl: batcher.cyl,
      ao: batcher.ao,
      sampleHeight: () => 0.5,
      sampleSlope: () => 0,
      isInRiver: () => false,
      isInWater: () => false,
    } as unknown as AssetContext
    const colors: string[] = []
    for (const w of [0.1, 0.15, 0.2, 0.25, 0.3, 0.35]) {
      buildPlainFiberStructure(ctx, { ...plain, id: `c/farm/f-${w}`, uid: `uid-${w}` }, specFor(0, w))
      const last = [...batcher.batches.values()][0].items.at(-1)!
      colors.push(last.custom!)
    }
    expect(batcher.batches.size).toBe(1)
    expect(new Set(colors).size).toBe(colors.length)
  })

  it('varies cover flora species, scrub density, and hedge/reed roles smoothly with wetness (no cliff flips)', () => {
    const l3Radius = RADIUS * 0.5
    const sampleFamily = (family: LandCoverFamily, wetness: number) => {
      const cells: MicroHex[] = []
      const regions: PlacedRegion[] = [
        {
          id: 'c/a/e1',
          uid: 'u1',
          name: 'E1',
          continent: 'c',
          parentId: 'c/a',
          depth: 3,
          pre: 1,
          post: 1,
          mass: 20,
          cities: 0,
          citers: 0,
          subtreeCiters: 0,
          cells: 200,
          extent: 10,
          x: 0,
          z: 0,
          elevation: 0.4,
          recentRatio: wetness,
          shared: false,
        },
        {
          id: 'c/a/e2',
          uid: 'u2',
          name: 'E2',
          continent: 'c',
          parentId: 'c/a',
          depth: 3,
          pre: 2,
          post: 2,
          mass: 20,
          cities: 0,
          citers: 0,
          subtreeCiters: 0,
          cells: 200,
          extent: 10,
          x: 5,
          z: 0,
          elevation: 0.4,
          recentRatio: wetness,
          shared: false,
        },
      ]
      for (let q = 0; q < 24; q++) {
        for (let r = 0; r < 24; r++) {
          const p = hexWorld({ q, r }, l3Radius)
          cells.push({
            q,
            r,
            x: p.x,
            z: p.z,
            level: 3,
            parentTile: '0,0',
            cell: '0,0',
            continent: 'c',
            area: 'c/a',
            region: (q + r) % 2 === 0 ? 'c/a/e1' : 'c/a/e2',
            height: 0.4,
            valley: false,
            river: false,
            coast: false,
            citedBy: 0,
            depth: 3,
            recentRatio: wetness,
          })
        }
      }
      const spec: RegionCoverSpec = {
        family,
        familyCode: 1,
        ruggedness: 0.15,
        variant: { fieldOrient: 0.3, fieldSize: 1, canopyDensity: 1, hueShift: 0 },
        wetness,
      }
      const coverSpecs = new Map<string, RegionCoverSpec>([
        ['c/a/e1', spec],
        ['c/a/e2', spec],
      ])
      const batcher = new Batcher(() => 'temperate')
      const ctx = {
        scale: 1,
        root: new THREE.Group(),
        put: batcher.put,
        box: batcher.box,
        cyl: batcher.cyl,
        ao: batcher.ao,
        sampleHeight: () => 0.4,
        sampleSlope: () => 0.05,
        isInRiver: () => false,
        isInWater: () => false,
      } as unknown as AssetContext
      const sampler = { isInLake: () => false } as unknown as TerrainSampler
      const mountainField: MountainField = { l2: new Map(), l1: new Map(), stats: [] }
      const atlas = { level3: cells, regions, plainFibers: [] } as unknown as AtlasLayout
      buildCoverFlora(ctx, atlas, sampler, mountainField, coverSpecs, () => ({ isTile: true, continent: 'c' } as PickOwner), () => false)
      const count = (kind: string, role?: string) =>
        [...batcher.batches.values()]
          .filter(b => b.kind === kind && (role === undefined || b.role === role))
          .reduce((s, b) => s + b.items.length, 0)
      return {
        conifers: count('conifer'),
        canopies: count('canopy'),
        leafHedges: count('box', 'leaf'),
        trimHedges: count('box', 'trim'),
        greenReeds: count('box', 'valley'),
        dryReeds: count('box', 'crop'),
      }
    }

    const steps = Array.from({ length: 21 }, (_, i) => i * 0.05)

    // Woodland: pine share glides down smoothly with wetness (never a 54% cliff at 0.35).
    const pineShares = steps.map(w => {
      const s = sampleFamily('woodland', w)
      return s.conifers / Math.max(1, s.conifers + s.canopies)
    })
    expect(pineShares[0]).toBeGreaterThan(pineShares[pineShares.length - 1] + 0.3)
    for (let i = 1; i < pineShares.length; i++) {
      expect(Math.abs(pineShares[i] - pineShares[i - 1])).toBeLessThan(0.25)
    }

    // Steppe: zero trees at dry end, gradual rise with wetness (never all appearing in one step).
    const steppeTrees = steps.map(w => sampleFamily('steppe', w).conifers)
    expect(steppeTrees[0]).toBe(0)
    expect(steppeTrees[steppeTrees.length - 1]).toBeGreaterThan(10)
    for (let i = 1; i < steppeTrees.length; i++) {
      expect(steppeTrees[i]).toBeGreaterThanOrEqual(steppeTrees[i - 1])
      expect(steppeTrees[i] - steppeTrees[i - 1]).toBeLessThan(steppeTrees[steppeTrees.length - 1] * 0.5)
    }

    // Wetland: willows/reeds shift smoothly from dry cypress/crop to wet willow/valley.
    const wetStats = steps.map(w => sampleFamily('wetland', w))
    const willowShare = wetStats.map(s => s.canopies / Math.max(1, s.canopies + s.conifers))
    const greenReedShare = wetStats.map(s => s.greenReeds / Math.max(1, s.greenReeds + s.dryReeds))
    const leafHedgeShare = wetStats.map(s => s.leafHedges / Math.max(1, s.leafHedges + s.trimHedges))
    expect(willowShare[0]).toBe(0)
    expect(willowShare[willowShare.length - 1]).toBe(1)
    expect(greenReedShare[0]).toBe(0)
    expect(greenReedShare[greenReedShare.length - 1]).toBe(1)
    expect(leafHedgeShare[0]).toBe(0)
    expect(leafHedgeShare[leafHedgeShare.length - 1]).toBe(1)
    for (let i = 1; i < steps.length; i++) {
      expect(willowShare[i] - willowShare[i - 1]).toBeLessThan(0.45)
      expect(greenReedShare[i] - greenReedShare[i - 1]).toBeLessThan(0.45)
      expect(leafHedgeShare[i] - leafHedgeShare[i - 1]).toBeLessThan(0.45)
    }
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

  it('forms wetland basins on the loom fixture and keeps every settled site out of every lake', () => {
    const inputs = islandInputs(atlas, contMap, {})
    const wetlandTileCount = inputs.reduce(
      (sum, inp) => sum + inp.tiles.filter(t => t.fam === WETLAND_FAMILY_CODE).length,
      0,
    )
    expect(wetlandTileCount).toBeGreaterThan(0)

    // Compare against the same archipelago with wetland tiles replaced by pasture: wetland basins add lakes.
    const noWetlandLakes = inputs
      .map(inp => solveIsland({ ...inp, tiles: inp.tiles.map(t => ({ ...t, fam: t.fam === WETLAND_FAMILY_CODE ? 3 : t.fam })) }))
      .reduce((sum, s) => sum + s.patch.lakes.length, 0)
    const asBuiltLakes = patches.reduce((sum, p) => sum + p.lakes.length, 0)
    expect(asBuiltLakes).toBeGreaterThan(noWetlandLakes)

    // Protected sites (Shuttle threads and cited plain fibers, k >= 1) keep their full footing ring clear of every lake,
    // and every settled plain fiber sits outside every lake.
    const protectedSites = [
      ...atlas.fibers.map(f => ({ id: f.id, x: f.x, z: f.z })),
      ...(atlas.plainFibers ?? []).filter(f => f.citers >= 1).map(f => ({ id: f.id, x: f.x, z: f.z })),
    ]
    let protectedInLake = 0
    for (const s of protectedSites) {
      let hit = sampler.isInLake(s.x, s.z)
      for (let k = 0; k < 16 && !hit; k++) {
        const a = (k * Math.PI) / 8
        hit = sampler.isInLake(s.x + Math.cos(a) * SITE_FOOTING_RADIUS * 0.99, s.z + Math.sin(a) * SITE_FOOTING_RADIUS * 0.99)
      }
      if (hit) protectedInLake++
    }
    expect(protectedInLake).toBe(0)
    for (const f of atlas.plainFibers ?? []) {
      expect(sampler.isInLake(f.x, f.z), f.id).toBe(false)
    }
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
