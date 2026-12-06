import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { buildingForm, plainFiberForm } from './assets.js'
import {
  DEFAULT_TERRAIN_PARAMS,
  SEA_Y,
  islandInputs,
  makeTerrainSampler,
  solveIsland,
  type IslandInput,
} from './geomorphology.js'
import { RADIUS, key, layout, world } from './layout.js'
import { MOUNTAIN_CLASSES, classifyHeight, classifyMountainField } from './mountains.js'
import {
  BASE_COAST,
  BASE_INLAND,
  CONE_SLOPE,
  CONTOUR_BASE,
  CONTOUR_INTERVAL,
  SUMMIT_TEMPLE_CITERS,
  baseHeight,
  buildReliefIndex,
  classifyPeakAttribution,
  contourHeight,
  contoursCrossed,
  maxCones,
  maxConesDirect,
  type AttributionFiber,
  type ReliefSummit,
} from './relief.js'
import { SITE_FOOTING_RADIUS } from './scale.js'
import { citerDoublings } from './tree.js'
import type { TerrainBundle, TerrainParams, TreeRow, WorldXZ } from './types.js'
import { computeWorld, islandKey, type WorldStore } from './world.js'

function makeIslandTiles(hexR = 8) {
  const tiles = []
  for (let q = -hexR; q <= hexR; q++) {
    for (let r = -hexR; r <= hexR; r++) {
      const d = Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r))
      if (d > hexR) continue
      const w = world({ q, r }, RADIUS)
      tiles.push({ q, r, x: w.x, z: w.z, coast: d === hexR })
    }
  }
  return tiles
}

function makeSyntheticInput(
  summits: ReliefSummit[],
  opts: {
    seed?: number
    hexR?: number
    cities?: WorldXZ[]
    params?: Partial<TerrainParams>
  } = {},
): IslandInput {
  const { seed = 0, hexR = 8, cities = [], params = {} } = opts
  const tiles = makeIslandTiles(hexR)
  const owner = {
    isTile: true,
    continent: 'cal',
    continentName: 'Cal',
    areaName: 'Cal',
    mass: 100,
    cities: cities.length,
    citedBy: 0,
    shared: false,
  } as const
  return {
    id: 'cal',
    tiles,
    summits,
    cities,
    owner,
    params: { ...DEFAULT_TERRAIN_PARAMS, seed, ...params },
  }
}

function solveSynthetic(
  summits: ReliefSummit[],
  opts: Parameters<typeof makeSyntheticInput>[1] = {},
) {
  const input = makeSyntheticInput(summits, opts)
  const solved = solveIsland(input)
  const sampler = makeTerrainSampler([solved.patch], solved.rivers, new Map())
  return { input, patch: solved.patch, sampler }
}

describe('citation-driven terrain relief', { timeout: 120_000 }, () => {
  it('computes base(x) and exact-max cones without stacking heights in overlap', () => {
    expect(baseHeight(0)).toBeCloseTo(BASE_COAST, 6)
    expect(baseHeight(3)).toBeCloseTo(BASE_INLAND, 6)
    expect(baseHeight(10)).toBeCloseTo(BASE_INLAND, 6)
    expect(baseHeight(1.5)).toBeGreaterThan(BASE_COAST)
    expect(baseHeight(1.5)).toBeLessThan(BASE_INLAND)

    const summits: ReliefSummit[] = [
      { x: 0, z: 0, k: 4 },
      { x: 1.5, z: 0, k: 3 },
      { x: 12, z: -4, k: 2 },
    ]
    const idx = buildReliefIndex(summits)
    for (const [x, z] of [
      [0, 0],
      [0.75, 0],
      [1.5, 0],
      [12, -4],
      [-50, -50],
    ]) {
      expect(maxCones(x, z, idx)).toBeCloseTo(maxConesDirect(x, z, summits), 6)
    }
    expect(maxCones(-50, -50, idx)).toBe(0)
    // Exact maximum never inflates a peak above C * k even with overlapping neighbors.
    expect(maxCones(0, 0, idx)).toBeCloseTo(CONTOUR_INTERVAL * 4, 6)
    // Saddle equals the exact max of the two cones at the midpoint.
    const saddle = maxCones(0.75, 0, idx)
    const maxSingle = Math.max(CONTOUR_INTERVAL * 4 - CONE_SLOPE * 0.75, CONTOUR_INTERVAL * 3 - CONE_SLOPE * 0.75)
    expect(saddle).toBeCloseTo(maxSingle, 6)
  })

  it('draws no contour on uncited lowland across seeds and hits exact contour counts across seeds', () => {
    for (const seed of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const { patch } = solveSynthetic([], { seed })
      let maxH = 0
      for (let u = 0; u < patch.h.length; u++) {
        if (patch.land[u] === 1) {
          const ha = patch.h[u] - SEA_Y
          if (ha > maxH) maxH = ha
        }
      }
      expect(maxH, `uncited seed ${seed}`).toBeLessThan(CONTOUR_BASE)
      expect(contoursCrossed(maxH), `uncited contours seed ${seed}`).toBe(0)

      const { sampler } = solveSynthetic([{ x: 0, z: 0, k: 1 }], { seed })
      const h1 = sampler.sampleHeight(0, 0) - SEA_Y
      const target1 = BASE_INLAND + CONTOUR_INTERVAL
      expect(contoursCrossed(h1), `lone k=1 seed ${seed}: ${h1.toFixed(4)}`).toBe(1)
      expect(h1 - contourHeight(0), `k=1 lower margin seed ${seed}`).toBeGreaterThan(0.15)
      expect(contourHeight(1) - h1, `k=1 upper margin seed ${seed}`).toBeGreaterThan(0.15)
      expect(Math.abs(h1 - target1) / target1, `lone k=1 seed ${seed}`).toBeLessThan(0.1)
    }
  })

  it('keeps dense 7x7 lattices at exact contour counts without false mountain classification', () => {
    for (const k of [1, 2, 3]) {
      const lattice: ReliefSummit[] = []
      for (let i = -3; i <= 3; i++) {
        for (let j = -3; j <= 3; j++) {
          lattice.push({ x: i * 0.45, z: j * 0.45, k })
        }
      }
      const target = BASE_INLAND + CONTOUR_INTERVAL * k
      const { patch, sampler } = solveSynthetic(lattice, { seed: 0 })
      expect(patch.mesh.violations).toBe(0)
      const hCenter = sampler.sampleHeight(0, 0) - SEA_Y
      expect(Math.abs(hCenter - target) / target, `7x7 k=${k}: ${hCenter.toFixed(4)} vs ${target}`).toBeLessThan(0.1)
      expect(contoursCrossed(hCenter), `7x7 k=${k} contours`).toBe(k)
      if (k === 1) {
        const cls = classifyHeight(hCenter)
        expect(cls === null || !MOUNTAIN_CLASSES.has(cls), `7x7 k=1 class ${cls}`).toBe(true)
      }
    }
  })

  it('lands lone summits, ridges, coastal summits, and large-island translated summits at exact contour counts', () => {
    for (const k of [1, 2, 3, 4, 5, 6]) {
      const target = BASE_INLAND + CONTOUR_INTERVAL * k
      const { sampler } = solveSynthetic([{ x: 0, z: 0, k }], { seed: 0 })
      const hAbove = sampler.sampleHeight(0, 0) - SEA_Y
      expect(contoursCrossed(hAbove), `lone k=${k}: ${hAbove.toFixed(3)}`).toBe(k)
      expect(Math.abs(hAbove - target) / target, `lone k=${k}: ${hAbove.toFixed(3)} vs ${target.toFixed(3)}`).toBeLessThan(0.1)
    }

    const ridge: ReliefSummit[] = [-4, -2, 0, 2, 4].map(x => ({ x, z: 0, k: 3 }))
    const ridgeTarget = BASE_INLAND + CONTOUR_INTERVAL * 3
    const { sampler: ridgeSampler } = solveSynthetic(ridge, { seed: 0 })
    for (const s of ridge) {
      const hAbove = ridgeSampler.sampleHeight(s.x, s.z) - SEA_Y
      expect(contoursCrossed(hAbove), `ridge at x=${s.x}`).toBe(3)
      expect(Math.abs(hAbove - ridgeTarget) / ridgeTarget, `ridge at x=${s.x}: ${hAbove.toFixed(3)} vs ${ridgeTarget.toFixed(3)}`).toBeLessThan(0.1)
    }

    // Coastal summits keep full contour margin even right on the outer edge of a coastal hex.
    const coast = world({ q: 8, r: 0 }, RADIUS)
    for (const off of [0.8, 0.9]) {
      for (const k of [1, 2, 4, 6]) {
        const x = coast.x + off
        const { sampler } = solveSynthetic([{ x, z: 0, k }], { seed: 0 })
        const hAbove = sampler.sampleHeight(x, 0) - SEA_Y
        expect(contoursCrossed(hAbove), `coastal off=${off} k=${k}: ${hAbove.toFixed(4)}`).toBe(k)
        expect(hAbove - contourHeight(k - 1), `coastal lower margin off=${off} k=${k}`).toBeGreaterThan(0.15)
        expect(contourHeight(k) - hAbove, `coastal upper margin off=${off} k=${k}`).toBeGreaterThan(0.15)
      }
    }

    // Large islands (hexR = 24, 40, 60) and off-origin translated summits stay independent of continent size.
    for (const hexR of [24, 40, 60]) {
      for (const [x, z, k] of [
        [0, 0, 2],
        [0.27, 0.19, 2],
        [0.27, 0.19, 6],
      ] as const) {
        const { patch, sampler } = solveSynthetic([{ x, z, k }], { hexR, seed: 0 })
        expect(patch.mesh.violations).toBe(0)
        const hAbove = sampler.sampleHeight(x, z) - SEA_Y
        const target = BASE_INLAND + CONTOUR_INTERVAL * k
        expect(contoursCrossed(hAbove), `hexR=${hexR} k=${k} at (${x},${z}): ${hAbove.toFixed(4)}`).toBe(k)
        expect(Math.abs(hAbove - target) / target, `hexR=${hexR} k=${k}`).toBeLessThan(0.1)
      }
    }
  })

  it('protects cited sites (k >= 1) and threads from lakes pre-settlement while leaving uncited plain fibers unprotected until settlement', () => {
    const site: WorldXZ = { x: 0.6730118376225298, z: 0.919310363437353 }
    const cases: Array<{ label: string; summits: ReliefSummit[]; cities: WorldXZ[] }> = [
      { label: 'thread in cities', summits: [], cities: [site] },
      { label: 'k=1 summit', summits: [{ ...site, k: 1 }], cities: [] },
      { label: 'k=2 summit', summits: [{ ...site, k: 2 }], cities: [] },
    ]
    for (const c of cases) {
      const { sampler } = solveSynthetic(c.summits, { cities: c.cities, seed: 0 })
      expect(sampler.isInLake(site.x, site.z), `${c.label} center`).toBe(false)
      for (let a = 0; a < 16; a++) {
        const ang = (a * Math.PI) / 8
        expect(
          sampler.isInLake(site.x + Math.cos(ang) * SITE_FOOTING_RADIUS, site.z + Math.sin(ang) * SITE_FOOTING_RADIUS),
          `${c.label} footing corner ${a}`,
        ).toBe(false)
      }
    }

    // Protected thread and summit coordinates enter the island key at full resolution.
    const kCityA = islandKey(makeSyntheticInput([], { cities: [{ x: 1.0, z: 2.0 }] }))
    const kCityB = islandKey(makeSyntheticInput([], { cities: [{ x: 1.01, z: 2.0 }] }))
    expect(kCityB).not.toBe(kCityA)
    const kSumA = islandKey(makeSyntheticInput([{ x: 1.0, z: 2.0, k: 1 }]))
    const kSumB = islandKey(makeSyntheticInput([{ x: 1.01, z: 2.0, k: 1 }]))
    expect(kSumB).not.toBe(kSumA)

    // Product path: a continent densely packed with uncited plain fibers still forms lakes and settles
    // any uncited fiber in a basin onto dry ground, while keeping threads and cited plain fibers dry
    // pre-settlement and leaving islandKey invariant to uncited plain-fiber changes.
    const makePlainDenseBundle = (extraUncited: number): TerrainBundle => {
      const nUncited = 180 + extraUncited
      const tree: TreeRow[] = [
        [-1, 'vale', 'Vale', '01ARZ3NDEKTSV4RRFFQ69V0001', 0, 'open', 9, 0.5, 20000, 12],
        [0, 'meadow', 'Meadow', '01ARZ3NDEKTSV4RRFFQ69V0002', 0, 'open', 8, 0.5, 20001, 12],
        [1, 'cited-note', 'Cited note', '01ARZ3NDEKTSV4RRFFQ69V0003', 3, 'open', 1, 0.8, 20002],
        [1, 'anchor-thread', 'Anchor thread', '01ARZ3NDEKTSV4RRFFQ69V0004', 0, 'active', 3, 0.9, 20003],
      ]
      for (let i = 0; i < nUncited; i++) {
        tree.push([1, `plain-${i}`, `Plain ${i}`, `01ARZ3NDEKTSV4RRFFQ69P${String(i).padStart(4, '0')}`, 0, 'open', 1, 0.4, 20010 + i])
      }
      return {
        continents: [{ id: 'vale', uid: '01ARZ3NDEKTSV4RRFFQ69V0001', name: 'Vale', kind: 'project', total: nUncited + 2, cities: 1, citedBy: 12 }],
        areas: [
          { id: 'vale', uid: '01ARZ3NDEKTSV4RRFFQ69V0001', name: 'Vale', continent: 'vale', mass: 4, cities: 0, citedBy: 0 },
          { id: 'vale/meadow', uid: '01ARZ3NDEKTSV4RRFFQ69V0002', name: 'Meadow', continent: 'vale', mass: nUncited + 2, cities: 1, citedBy: 12 },
        ],
        cities: [
          {
            id: 'vale/meadow/anchor-thread',
            uid: '01ARZ3NDEKTSV4RRFFQ69V0004',
            name: 'Anchor thread',
            continent: 'vale',
            area: 'vale/meadow',
            state: 'working',
            citedBy: 0,
          },
        ],
        areaLinks: [],
        domainLinks: [],
        tree,
      }
    }

    const denseBundle = makePlainDenseBundle(0)
    const rawAtlas = layout(denseBundle, { heightMode: 'citations' })
    const rawContMap = new Map(rawAtlas.continents.map(c => [c.id, c]))
    const rawInp = islandInputs(rawAtlas, rawContMap, DEFAULT_TERRAIN_PARAMS)[0]
    const rawSolved = solveIsland(rawInp)
    expect(rawSolved.patch.lakes.length).toBeGreaterThanOrEqual(1)
    const rawSampler = makeTerrainSampler([rawSolved.patch], rawSolved.rivers, new Map(rawAtlas.tiles.map(t => [key(t), t])))

    // Protected sites (threads + cited plain fibers) are dry of lakes pre-settlement across their footing.
    for (const s of [...rawAtlas.fibers, ...rawAtlas.plainFibers.filter(f => f.citers > 0)]) {
      expect(rawSampler.isInLake(s.x, s.z), `protected ${s.id} center`).toBe(false)
      for (let a = 0; a < 16; a++) {
        const ang = (a * Math.PI) / 8
        expect(
          rawSampler.isInLake(s.x + Math.cos(ang) * SITE_FOOTING_RADIUS, s.z + Math.sin(ang) * SITE_FOOTING_RADIUS),
          `protected ${s.id} footing ${a}`,
        ).toBe(false)
      }
    }

    // Full product computeWorld settles every building (including uncited plain fibers) onto dry land.
    const wDense = computeWorld(
      { bundle: denseBundle, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } },
      { shapes: new Map(), islands: new Map(), covers: new Map() },
    )
    expect(wDense.patches.reduce((n, p) => n + p.lakes.length, 0)).toBeGreaterThanOrEqual(1)
    const settledSampler = makeTerrainSampler(wDense.patches, wDense.rivers, new Map(wDense.atlas.tiles.map(t => [key(t), t])))
    for (const b of [...wDense.atlas.fibers, ...wDense.atlas.plainFibers]) {
      expect(settledSampler.isInWater(b.x, b.z), `post-settlement ${b.id} in water`).toBe(false)
    }

    // Island key depends on protected sites (summits + threads), not uncited plain fibers.
    const denseWithRenamedUncited: TerrainBundle = {
      ...denseBundle,
      tree: denseBundle.tree!.map((row, idx) =>
        idx === 4 ? ([row[0], 'plain-0-moved', row[2], '01ARZ3NDEKTSV4RRFFQ69Z9999', row[4], row[5], row[6], row[7], row[8]] as TreeRow) : row,
      ),
    }
    const movedAtlas = layout(denseWithRenamedUncited, { heightMode: 'citations' })
    const movedInp = islandInputs(movedAtlas, new Map(movedAtlas.continents.map(c => [c.id, c])), DEFAULT_TERRAIN_PARAMS)[0]
    expect(islandKey(movedInp)).toBe(islandKey(rawInp))
  })

  it('caches landmass solves by whole doublings and normalizes lakeLevel plateaus before solving and keying', () => {
    const makeBundle = (citers: number): TerrainBundle => {
      const tree: TreeRow[] = [
        [-1, 'isle', 'Isle', '01ARZ3NDEKTSV4RRFFQ69G0001', 0, 'open', 9, 0.5, 20000, citers],
        [0, 'note', 'Core note', '01ARZ3NDEKTSV4RRFFQ69G0002', citers, 'open', 1, 0.8, 20001],
      ]
      return {
        continents: [{ id: 'isle', uid: '01ARZ3NDEKTSV4RRFFQ69G0001', name: 'Isle', kind: 'project', total: 20, cities: 0, citedBy: citers }],
        areas: [{ id: 'isle', uid: '01ARZ3NDEKTSV4RRFFQ69G0001', name: 'Isle', continent: 'isle', mass: 20, cities: 0, citedBy: citers }],
        cities: [],
        areaLinks: [],
        domainLinks: [],
        tree,
      }
    }

    const store: WorldStore = { shapes: new Map(), islands: new Map(), covers: new Map() }
    const b4 = makeBundle(4) // k = 2
    const b5 = makeBundle(5) // still k = 2
    const b7 = makeBundle(7) // k = 3

    const w4 = computeWorld({ bundle: b4, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, store)
    const entry4 = store.islands.get('isle')!
    expect(entry4).toBeDefined()

    // Same doubling (4 -> 5): exact cache hit, no re-solve.
    const w5 = computeWorld({ bundle: b5, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, store)
    expect(store.islands.get('isle')).toBe(entry4)
    expect(w5.solveMs).toBeLessThan(10)

    const a4 = layout(b4)
    const a5 = layout(b5)
    const g4 = islandInputs(a4, new Map(a4.continents.map(c => [c.id, c])), DEFAULT_TERRAIN_PARAMS)[0]
    const g5 = islandInputs(a5, new Map(a5.continents.map(c => [c.id, c])), DEFAULT_TERRAIN_PARAMS)[0]
    expect(islandKey(g5)).toBe(islandKey(g4))

    // Crossing a doubling (5 -> 7, k = 2 -> 3): cache busts and continent island re-solves higher.
    const w7 = computeWorld({ bundle: b7, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, store)
    expect(store.islands.get('isle')).not.toBe(entry4)
    expect(w7.patches[0].maxLandHeight).toBeGreaterThan(w4.patches[0].maxLandHeight + 0.3)

    // lakeLevel plateaus normalize identically before solving and keying.
    const hiA = makeSyntheticInput([], { params: { lakeLevel: 1.6 } })
    const hiB = makeSyntheticInput([], { params: { lakeLevel: 2.0 } })
    expect(islandKey(hiB)).toBe(islandKey(hiA))
    const solvedA = solveIsland(hiA)
    const solvedB = solveIsland(hiB)
    expect(solvedB.patch.h).toEqual(solvedA.patch.h)
    expect(solvedB.patch.lakes).toEqual(solvedA.patch.lakes)

    const offA = makeSyntheticInput([], { params: { lakeLevel: 0.0 } })
    const offB = makeSyntheticInput([], { params: { lakeLevel: 0.04 } })
    expect(islandKey(offB)).toBe(islandKey(offA))

    const midA = makeSyntheticInput([], { params: { lakeLevel: 0.5 } })
    const midB = makeSyntheticInput([], { params: { lakeLevel: 1.2 } })
    expect(islandKey(midB)).not.toBe(islandKey(midA))
  })

  it('rejects unrelated spikes even when a nearby equal-k source would have triggered the old shadow shortcut', () => {
    const fibers: AttributionFiber[] = [
      { id: 'a', x: 0, z: 0, k: 2 },
      { id: 'b', x: 2.1, z: 0, k: 2 },
    ]
    // Ground is two k=2 cones plus an unrelated spike at (0, 1.5) of height 1.95.
    const sampleH = (x: number, z: number): number => {
      const coneA = Math.max(0, CONTOUR_INTERVAL * 2 - CONE_SLOPE * Math.hypot(x, z))
      const coneB = Math.max(0, CONTOUR_INTERVAL * 2 - CONE_SLOPE * Math.hypot(x - 2.1, z))
      const spike = Math.max(0, 1.6 - 2.0 * Math.hypot(x, z - 1.5))
      return BASE_INLAND + Math.max(coneA, coneB, spike)
    }
    expect(classifyPeakAttribution(fibers[0], fibers, sampleH, sampleH(0, 1.5), 0, 1.5)).toBe('unattributed')

    // By contrast, a genuine slope rising toward a taller k=5 summit at (3.5, 0) attributes to that source.
    const slopeFibers: AttributionFiber[] = [
      { id: 'low', x: 0, z: 0, k: 2 },
      { id: 'high', x: 3.5, z: 0, k: 5 },
    ]
    const sampleSlope = (x: number, z: number): number => {
      const cLow = Math.max(0, CONTOUR_INTERVAL * 2 - CONE_SLOPE * Math.hypot(x, z))
      const cHigh = Math.max(0, CONTOUR_INTERVAL * 5 - CONE_SLOPE * Math.hypot(x - 3.5, z))
      return BASE_INLAND + Math.max(cLow, cHigh)
    }
    expect(classifyPeakAttribution(slopeFibers[0], slopeFibers, sampleSlope, sampleSlope(2.0, 0), 2.0, 0)).toBe('taller-source')
  })

  it('attributes >= 90% of >= 4-citer fibers without shadow shortcuts, keeps pre-settlement sites dry, and keeps each continent top fiber within 0.3 of its peak on loomFixture', () => {
    const bundle = loomFixture()

    // Check pre-settlement lake protection across every thread and cited plain fiber (k >= 1) on loomFixture,
    // while confirming a healthy lake population survives without uncited plain fibers blocking basins.
    const rawAtlas = layout(bundle, { heightMode: 'citations' })
    const rawContMap = new Map(rawAtlas.continents.map(c => [c.id, c]))
    const rawSolves = islandInputs(rawAtlas, rawContMap, DEFAULT_TERRAIN_PARAMS).map(solveIsland)
    const rawLakeCount = rawSolves.reduce((n, s) => n + s.patch.lakes.length, 0)
    expect(rawLakeCount).toBeGreaterThanOrEqual(18)
    const rawSampler = makeTerrainSampler(
      rawSolves.map(s => s.patch),
      rawSolves.flatMap(s => s.rivers),
      new Map(rawAtlas.tiles.map(t => [key(t), t])),
    )
    for (const s of [...rawAtlas.fibers, ...rawAtlas.plainFibers.filter(f => f.citers > 0)]) {
      expect(rawSampler.isInLake(s.x, s.z), `pre-settlement protected site ${s.id} in lake`).toBe(false)
      for (let a = 0; a < 16; a++) {
        const ang = (a * Math.PI) / 8
        expect(
          rawSampler.isInLake(s.x + Math.cos(ang) * SITE_FOOTING_RADIUS, s.z + Math.sin(ang) * SITE_FOOTING_RADIUS),
          `pre-settlement protected site ${s.id} footing ${a} in lake`,
        ).toBe(false)
      }
    }

    const w = computeWorld(
      { bundle, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } },
      { shapes: new Map(), islands: new Map(), covers: new Map() },
    )
    const tileMap = new Map(w.atlas.tiles.map(t => [key(t), t]))
    const sampler = makeTerrainSampler(w.patches, w.rivers, tileMap)
    for (const b of [...w.atlas.fibers, ...w.atlas.plainFibers]) {
      expect(sampler.isInWater(b.x, b.z), `post-settlement building ${b.id} in water`).toBe(false)
    }
    const mField = classifyMountainField(w.atlas, sampler)

    const allFibers = [
      ...w.atlas.fibers.map(f => ({ id: f.id, cont: f.continent, citers: f.citedBy ?? 0, k: citerDoublings(f.citedBy ?? 0), x: f.x, z: f.z })),
      ...w.atlas.plainFibers.map(f => ({ id: f.id, cont: f.continent, citers: f.citers, k: citerDoublings(f.citers), x: f.x, z: f.z })),
    ]
    const fibersByCont = new Map<string, typeof allFibers>()
    for (const f of allFibers) {
      let arr = fibersByCont.get(f.cont)
      if (!arr) fibersByCont.set(f.cont, (arr = []))
      arr.push(f)
    }
    const patchByCont = new Map(w.patches.map(p => [p.id, p]))

    // Fibers with >= 16 citers get the summit temple form.
    for (const f of w.atlas.fibers) {
      if ((f.citedBy ?? 0) >= SUMMIT_TEMPLE_CITERS) expect(buildingForm(f)).toBe('temple')
    }
    for (const f of w.atlas.plainFibers) {
      if (f.citers >= SUMMIT_TEMPLE_CITERS) expect(plainFiberForm(f)).toBe('temple')
    }

    // Attribution: track own-peak, taller-source, and unattributed separately with explicit denominators.
    const ge4 = allFibers.filter(f => f.citers >= 4)
    const sampleAboveSea = (x: number, z: number) => sampler.sampleHeight(x, z) - SEA_Y
    let ownPeakCount = 0
    let tallerSourceCount = 0
    let unattributedCount = 0

    for (const f of ge4) {
      const fh = sampleAboveSea(f.x, f.z)
      const p = patchByCont.get(f.cont)!
      let maxNear = fh
      let maxX = f.x
      let maxZ = f.z
      for (let u = 0; u < p.h.length; u++) {
        if (p.land[u] === 0) continue
        const dx = p.mesh.vx[u] - f.x
        const dz = p.mesh.vz[u] - f.z
        if (dx * dx + dz * dz <= 4.0) {
          const hh = p.h[u] - SEA_Y
          if (hh > maxNear) {
            maxNear = hh
            maxX = p.mesh.vx[u]
            maxZ = p.mesh.vz[u]
          }
        }
      }
      const cls = classifyPeakAttribution(f, fibersByCont.get(f.cont)!, sampleAboveSea, maxNear, maxX, maxZ)
      if (cls === 'own-peak') ownPeakCount++
      else if (cls === 'taller-source') tallerSourceCount++
      else unattributedCount++
    }

    expect(ge4.length).toBeGreaterThan(200)
    expect(ownPeakCount / ge4.length).toBeGreaterThan(0.5)
    expect(tallerSourceCount).toBeGreaterThan(0)
    expect((ownPeakCount + tallerSourceCount) / ge4.length).toBeGreaterThanOrEqual(0.9)
    expect(unattributedCount / ge4.length).toBeLessThanOrEqual(0.1)

    // Each continent's most-cited fiber stands within 0.3 of its continent's highest ground.
    for (const c of w.atlas.continents) {
      const cf = allFibers.filter(f => f.cont === c.id).sort((a, b) => b.citers - a.citers)
      if (!cf.length || cf[0].citers === 0) continue
      const top = cf[0]
      const topH = sampler.sampleHeight(top.x, top.z) - SEA_Y
      const p = patchByCont.get(c.id)!
      let contMax = 0
      for (let u = 0; u < p.h.length; u++) {
        if (p.land[u] === 0) continue
        const hh = p.h[u] - SEA_Y
        if (hh > contMax) contMax = hh
      }
      expect(contMax - topH, `continent ${c.id} top fiber gap`).toBeLessThanOrEqual(0.3)
    }

    // Continents with no fiber >= 3 citers (k < 2) have no mountain tiles (hill country only).
    for (const c of w.atlas.continents) {
      const maxK = Math.max(0, ...allFibers.filter(f => f.cont === c.id).map(f => f.k))
      if (maxK < 2) {
        const mTiles = [...mField.l2.values()].filter(cell => cell.continent === c.id && MOUNTAIN_CLASSES.has(cell.mClass))
        expect(mTiles.length, `uncited/low continent ${c.id} should not have mountains`).toBe(0)
      }
    }
  })
})
