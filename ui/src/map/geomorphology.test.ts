import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import {
  DEFAULT_TERRAIN_PARAMS,
  SEA_Y,
  buildJitteredLawsonDelaunay,
  carveBasinsAndReflood,
  flowEightFoldBias,
  runPriorityFlood,
  solveArchipelagoGeomorphology,
} from './geomorphology.js'
import { settle } from './assets.js'
import { key, layout, world } from './layout.js'
import { SITE_REACH } from './scale.js'
import type { AtlasLayout, FineTile, PlacedCity, PlacedContinent, TerrainBundle } from './types.js'

// Each solve meshes and erodes a whole archipelago: seconds on a busy machine, so the default 5s bound does not apply.
describe('Model C+ jittered-Delaunay geomorphology engine', { timeout: 60_000 }, () => {
  it('produces zero Delaunay circumcircle violations with Lawson legalization', () => {
    const mesh = buildJitteredLawsonDelaunay(-12, 12, -10, 10, 0.35, 0.36, 42)
    expect(mesh.V).toBeGreaterThan(2000)
    expect(mesh.T).toBeGreaterThan(4000)
    expect(mesh.violations).toBe(0)
    expect(mesh.flips).toBeGreaterThan(0)
    for (let u = 0; u < mesh.V; u++) {
      expect(Number.isFinite(mesh.vx[u])).toBe(true)
      expect(Number.isFinite(mesh.vz[u])).toBe(true)
      expect(mesh.cellArea[u]).toBeGreaterThan(0)
    }
  })

  it('solves the multi-continent fixture deterministically, fast, with zero NaN and low 8-fold directional bias', () => {
    const bundle = mapTerrainFixture()
    const atlas = layout(bundle)
    const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    const contMap = new Map(atlas.continents.map(c => [c.id, c]))

    const runA = solveArchipelagoGeomorphology(atlas, tileMap, contMap, DEFAULT_TERRAIN_PARAMS)
    const runB = solveArchipelagoGeomorphology(atlas, tileMap, contMap, DEFAULT_TERRAIN_PARAMS)

    expect(runA.stats.delaunayViolations).toBe(0)
    expect(runA.patches.length).toBeGreaterThanOrEqual(4)
    expect(runA.patches.length).toBe(runB.patches.length)
    expect(runA.stats.totalVerts).toBeGreaterThan(15000)

    // Determinism check: identical vertex heights across runs
    for (let i = 0; i < runA.patches.length; i++) {
      const hA = runA.patches[i].h
      const hB = runB.patches[i].h
      expect(hA.length).toBe(hB.length)
      for (let u = 0; u < hA.length; u++) {
        expect(Number.isFinite(hA[u])).toBe(true)
        expect(hA[u]).toBe(hB[u])
      }
    }

    // Isotropic irregular drainage: 8-fold harmonic |mean(cos(8*theta))| stays well below 0.08
    const bias8 = Math.abs(flowEightFoldBias(runA.patches))
    expect(bias8).toBeLessThan(0.08)

    // Alpine peaks, organic drainage rivers, and alpine tarns are extracted
    const maxLandH = Math.max(...runA.patches.map(p => p.maxLandHeight))
    expect(maxLandH).toBeGreaterThan(2.0)
    expect(runA.stats.lakeCount).toBeGreaterThanOrEqual(1)
    // Hills rise with the uplift, so erosion drains them: the plains between them do not pond.
    expect(runA.stats.lakeCount).toBeLessThanOrEqual(10)
    const lakeVerts = runA.patches.reduce((sum, p) => sum + p.lakes.reduce((a, l) => a + l.vertexCount, 0), 0)
    expect(lakeVerts / Math.max(1, runA.stats.totalLandVerts)).toBeLessThan(0.02)
    expect(runA.stats.riverCount).toBeGreaterThanOrEqual(2)
  })

  it('settles every building on dry land near where the layout put it', () => {
    const bundle = mapTerrainFixture()
    const atlas = layout(bundle)
    const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    const contMap = new Map(atlas.continents.map(c => [c.id, c]))
    const { sampler } = solveArchipelagoGeomorphology(atlas, tileMap, contMap)

    for (const city of atlas.fibers) {
      const at = settle(sampler, city.x, city.z)
      expect(Math.hypot(at.x - city.x, at.z - city.z)).toBeLessThanOrEqual(SITE_REACH + 1e-9)
      expect(sampler.isInWater(at.x, at.z)).toBe(false)
      expect(sampler.sampleHeight(at.x, at.z)).toBeGreaterThan(SEA_Y + 0.025)
    }
  })

  it('responds cleanly to TerrainParams adjustments (uplift and lakeLevel)', () => {
    const bundle = mapTerrainFixture()
    const atlas = layout(bundle)
    const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    const contMap = new Map(atlas.continents.map(c => [c.id, c]))

    const lowRelief = solveArchipelagoGeomorphology(atlas, tileMap, contMap, {
      uplift: 0.5,
      lakeLevel: 0.0,
      iterations: 16,
    })
    const highRelief = solveArchipelagoGeomorphology(atlas, tileMap, contMap, {
      uplift: 1.5,
      lakeLevel: 1.3,
      iterations: 16,
    })

    const lowPeak = Math.max(...lowRelief.patches.map(p => p.maxLandHeight))
    const highPeak = Math.max(...highRelief.patches.map(p => p.maxLandHeight))
    expect(highPeak).toBeGreaterThan(lowPeak * 1.8)
    expect(lowRelief.stats.lakeCount).toBe(0)
    expect(highRelief.stats.lakeCount).toBeGreaterThanOrEqual(1)
  })

  it('handles an empty bundle and out-of-patch sea fallbacks cleanly', () => {
    const emptyBundle: TerrainBundle = {
      continents: [],
      areas: [],
      cities: [],
      areaLinks: [],
      domainLinks: [],
    }
    const atlas = layout(emptyBundle)
    const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    const contMap = new Map(atlas.continents.map(c => [c.id, c]))
    const res = solveArchipelagoGeomorphology(atlas, tileMap, contMap)

    expect(res.patches.length).toBe(0)
    expect(res.stats.delaunayViolations).toBe(0)
    expect(res.stats.totalVerts).toBe(0)
    expect(res.sampler.sampleHeight(0, 0)).toBeLessThan(SEA_Y)
    expect(res.sampler.sampleHeight(9999, 9999)).toBeLessThan(SEA_Y)
    expect(res.sampler.sampleSlope(9999, 9999)).toBe(0)
    expect(res.sampler.isInWater(9999, 9999)).toBe(true)
    expect(res.sampler.isInLake(9999, 9999)).toBe(false)
  })

  it('solves 1-hex, 2-hex, and 3-hex islets with zero NaNs, zero Delaunay violations, and dry land', () => {
    const makeTile = (q: number, r: number, continent: string, height: number): FineTile => {
      const w = world({ q, r })
      return {
        q,
        r,
        x: w.x,
        z: w.z,
        level: 2,
        continent,
        area: `${continent}-area`,
        cell: '0,0',
        height,
        valley: false,
        river: false,
        coast: true,
        depth: 1,
        citedBy: 2,
        recentRatio: 0.4,
        decisionCount: 0,
      }
    }

    for (const tileCount of [1, 2, 3]) {
      const coords = [
        { q: 0, r: 0 },
        { q: 1, r: 0 },
        { q: 0, r: 1 },
      ].slice(0, tileCount)
      const tiles: FineTile[] = coords.map((c, idx) => makeTile(c.q, c.r, `islet-${tileCount}`, 0.45 + idx * 0.08))
      const cont: PlacedContinent = {
        id: `islet-${tileCount}`,
        name: `Islet ${tileCount}`,
        kind: 'project',
        sea: 'inner',
        biome: 'mediterranean',
        total: tileCount * 4,
        cities: 0,
        citedBy: 4,
        maxDepth: 1,
        topLevelBreadth: 1,
        coarse: 1,
        rc: 1,
        q: 0,
        r: 0,
        fq: 0,
        fr: 0,
        x: 0,
        z: 0,
        areas: [],
        highland: 0,
        fibers: [],
        peak: 0.6,
        land: tileCount,
      }
      const atlas: AtlasLayout = {
        continents: [cont],
        cells: [],
        level1: [],
        level2: tiles,
        level3: [],
        tiles,
        fibers: [],
        regions: [],
        plainFibers: [],
        roads: [],
        lanes: [],
        rivers: [],
        heightMode: 'citations',
      }
      const tileMap = new Map(tiles.map(t => [key(t), t]))
      const contMap = new Map([[cont.id, cont]])
      const res = solveArchipelagoGeomorphology(atlas, tileMap, contMap)

      expect(res.patches.length).toBe(1)
      expect(res.stats.delaunayViolations).toBe(0)
      for (const hVal of res.patches[0].h) {
        expect(Number.isFinite(hVal)).toBe(true)
      }
      for (const t of tiles) {
        const h = res.sampler.sampleHeight(t.x, t.z)
        expect(Number.isFinite(h)).toBe(true)
        expect(h).toBeGreaterThan(SEA_Y)
        expect(res.sampler.isInWater(t.x, t.z)).toBe(false)
      }
      // Out-of-patch sea fallback
      expect(res.sampler.sampleHeight(500, 500)).toBeLessThan(SEA_Y)
      expect(res.sampler.sampleSlope(500, 500)).toBe(0)
      expect(res.sampler.isInWater(500, 500)).toBe(true)
      expect(res.sampler.isInLake(500, 500)).toBe(false)
    }
  })

  it('does not let a larger concave continent AABB shadow a smaller island tucked inside its bay', () => {
    const makeTile = (q: number, r: number, continent: string, height = 0.55): FineTile => {
      const w = world({ q, r })
      return {
        q,
        r,
        x: w.x,
        z: w.z,
        level: 2,
        continent,
        area: `${continent}-area`,
        cell: `${Math.floor(q / 2)},${Math.floor(r / 2)}`,
        height,
        valley: false,
        river: false,
        coast: false,
        depth: 2,
        citedBy: 4,
        recentRatio: 0.5,
        decisionCount: 0,
      }
    }

    // Large C-shaped concave continent spanning q in [-5..5], r in [-5..5], leaving the center bay open
    const bigTiles: FineTile[] = []
    for (let q = -5; q <= 5; q++) {
      bigTiles.push(makeTile(q, -5, 'crescent', 0.65))
      bigTiles.push(makeTile(q, -4, 'crescent', 0.6))
      bigTiles.push(makeTile(q, 5, 'crescent', 0.65))
      bigTiles.push(makeTile(q, 4, 'crescent', 0.6))
    }
    for (let r = -3; r <= 3; r++) {
      bigTiles.push(makeTile(-5, r, 'crescent', 0.65))
      bigTiles.push(makeTile(-4, r, 'crescent', 0.6))
    }

    // Smaller independent island positioned right inside crescent's rectangular AABB bay
    const smallCoords = [
      { q: 1, r: 0 },
      { q: 2, r: 0 },
      { q: 1, r: 1 },
      { q: 2, r: -1 },
    ]
    const smallTiles = smallCoords.map(c => makeTile(c.q, c.r, 'bay-isle', 0.52))
    const bayCityTile = smallTiles[0]
    const bayCity: PlacedCity = {
      id: 'bay-city',
      name: 'Bay Citadel',
      continent: 'bay-isle',
      area: 'bay-isle-area',
      state: 'working',
      host: 'host-a',
      depth: 1,
      q: bayCityTile.q,
      r: bayCityTile.r,
      x: bayCityTile.x,
      z: bayCityTile.z,
      local: { q: 0, r: 0 },
      elevation: bayCityTile.height,
      shared: false,
    }

    const contBig: PlacedContinent = {
      id: 'crescent',
      name: 'Crescent',
      kind: 'project',
      sea: 'inner',
      biome: 'temperate',
      total: 40,
      cities: 0,
      citedBy: 10,
      maxDepth: 2,
      topLevelBreadth: 4,
      coarse: 12,
      rc: 5,
      q: -4,
      r: 0,
      fq: -4,
      fr: 0,
      x: -4,
      z: 0,
      areas: [],
      highland: 0.4,
      fibers: [],
      peak: 0.7,
      land: bigTiles.length,
    }
    const contSmall: PlacedContinent = {
      id: 'bay-isle',
      name: 'Bay Isle',
      kind: 'project',
      sea: 'inner',
      biome: 'mediterranean',
      total: 8,
      cities: 1,
      citedBy: 3,
      maxDepth: 1,
      topLevelBreadth: 1,
      coarse: 2,
      rc: 1,
      q: bayCityTile.q,
      r: bayCityTile.r,
      fq: bayCityTile.q,
      fr: bayCityTile.r,
      x: bayCityTile.x,
      z: bayCityTile.z,
      areas: [],
      highland: 0.2,
      fibers: [bayCity],
      peak: 0.55,
      land: smallTiles.length,
    }

    const allTiles = [...bigTiles, ...smallTiles]
    const atlas: AtlasLayout = {
      continents: [contBig, contSmall],
      cells: [],
      level1: [],
      level2: allTiles,
      level3: [],
      tiles: allTiles,
      fibers: [bayCity],
      regions: [],
      plainFibers: [],
      roads: [],
      lanes: [],
      rivers: [],
      heightMode: 'citations',
    }
    const tileMap = new Map(allTiles.map(t => [key(t), t]))
    const contMap = new Map([
      [contBig.id, contBig],
      [contSmall.id, contSmall],
    ])
    const res = solveArchipelagoGeomorphology(atlas, tileMap, contMap)

    expect(res.patches.length).toBe(2)
    // Verify small island lies inside crescent's rectangular AABB
    const crescentPatch = res.patches.find(p => p.id === 'crescent')!
    expect(bayCity.x).toBeGreaterThan(crescentPatch.mesh.minX)
    expect(bayCity.x).toBeLessThan(crescentPatch.mesh.maxX)
    expect(bayCity.z).toBeGreaterThan(crescentPatch.mesh.minZ)
    expect(bayCity.z).toBeLessThan(crescentPatch.mesh.maxZ)

    // Every tile and the city on the enclosed small island must sample dry land, never shadowed sea
    for (const t of smallTiles) {
      expect(res.sampler.sampleHeight(t.x, t.z)).toBeGreaterThan(SEA_Y)
      expect(res.sampler.isInWater(t.x, t.z)).toBe(false)
    }
    expect(res.sampler.sampleHeight(bayCity.x, bayCity.z)).toBeGreaterThan(SEA_Y + 0.1)
    expect(res.sampler.isInWater(bayCity.x, bayCity.z)).toBe(false)
  })

  it('solves every continent as its own island patch with open sea between linked neighbours', () => {
    const bundle = mapTerrainFixture()
    const atlas = layout(bundle)
    const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    const contMap = new Map(atlas.continents.map(c => [c.id, c]))
    const res = solveArchipelagoGeomorphology(atlas, tileMap, contMap)

    expect(res.patches.length).toBe(atlas.continents.length)
    expect(new Set(res.patches.map(p => p.id))).toEqual(new Set(atlas.continents.map(c => c.id)))

    // Midpoint between the closest tiles of meridian and solstice (strongly linked same-sea continents) is open ocean.
    const meridianTiles = atlas.tiles.filter(t => t.continent === 'meridian')
    const solsticeTiles = atlas.tiles.filter(t => t.continent === 'solstice')
    let bestA = meridianTiles[0]
    let bestB = solsticeTiles[0]
    let bestD = Infinity
    for (const a of meridianTiles) {
      for (const b of solsticeTiles) {
        const d = Math.hypot(a.x - b.x, a.z - b.z)
        if (d < bestD) {
          bestD = d
          bestA = a
          bestB = b
        }
      }
    }
    expect(bestD).toBeGreaterThan(7.5)
    const mx = (bestA.x + bestB.x) * 0.5
    const mz = (bestA.z + bestB.z) * 0.5
    expect(res.sampler.sampleHeight(mx, mz)).toBeLessThan(SEA_Y)
    expect(res.sampler.isInWater(mx, mz)).toBe(true)
  })

  it('refloods the carved height field before post-carve flow routing', () => {
    const mesh = buildJitteredLawsonDelaunay(-12, 12, -12, 12, 0.45, 0.36, 0)
    const { V, nx, nz, vx, vz, cellArea, nbrPtr, nbrIdx, nbrDist } = mesh
    const land = new Uint8Array(V)
    const h = new Float32Array(V)
    const uplift = new Float32Array(V)
    const erod = new Float32Array(V).fill(0.4)
    const coneEnv = new Float32Array(V)
    for (let u = 0; u < V; u++) {
      const j = (u / nx) | 0
      const i = u - j * nx
      if (i > 1 && i < nx - 2 && j > 1 && j < nz - 2 && Math.hypot(vx[u], vz[u]) < 10) {
        land[u] = 1
        h[u] = 0.55 - 0.02 * Math.hypot(vx[u], vz[u])
        uplift[u] = 0.02
      }
    }

    const filled = new Float32Array(V)
    const closed = new Uint8Array(V)
    const heapVal = new Float32Array(V)
    const heapIdx = new Int32Array(V)
    const receiver = new Int32Array(V)
    const recDist = new Float32Array(V)
    const donorCount = new Int32Array(V)
    const donorPtr = new Int32Array(V + 1)
    const donors = new Int32Array(V)
    const cursor = new Int32Array(V)
    const order = new Int32Array(V)
    const stack = new Int32Array(V)
    const area = new Float32Array(V)

    // Pre-carve flood state (stale once basins are carved).
    runPriorityFlood(h, land, nbrPtr, nbrIdx, filled, closed, heapVal, heapIdx, 1e-4)

    const basins = [
      {
        x: 0,
        z: 0,
        rx: 1.5,
        rz: 1.1,
        cos: 1,
        sin: 0,
        floorU: 0.22,
        spillU: 0.48,
        sillBoost: 0.08,
        centerCone: 0,
      },
    ]
    carveBasinsAndReflood(
      vx,
      vz,
      land,
      coneEnv,
      basins,
      0,
      h,
      uplift,
      erod,
      cellArea,
      nbrPtr,
      nbrIdx,
      nbrDist,
      filled,
      closed,
      heapVal,
      heapIdx,
      receiver,
      recDist,
      donorCount,
      donorPtr,
      donors,
      cursor,
      order,
      stack,
      area,
    )

    // Compare against a fresh Priority-Flood on the post-carve height field `h`: exact match, zero submerged flips.
    const freshFilled = new Float32Array(V)
    runPriorityFlood(h, land, nbrPtr, nbrIdx, freshFilled, closed, heapVal, heapIdx, 1e-4)
    let submergedCount = 0
    for (let u = 0; u < V; u++) {
      expect(filled[u]).toBe(freshFilled[u])
      if (land[u] === 1 && freshFilled[u] - h[u] > 0.015) submergedCount++
    }
    expect(submergedCount).toBeGreaterThan(5)
  })
})
