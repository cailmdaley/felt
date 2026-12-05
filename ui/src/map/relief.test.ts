import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { buildingForm, plainFiberForm } from './assets.js'
import {
  DEFAULT_TERRAIN_PARAMS,
  SEA_Y,
  groupInputs,
  makeTerrainSampler,
  solveGroup,
  type GroupInput,
} from './geomorphology.js'
import { RADIUS, key, layout, world } from './layout.js'
import { MOUNTAIN_CLASSES, classifyMountainField } from './mountains.js'
import {
  BASE_COAST,
  BASE_INLAND,
  CONE_SLOPE,
  CONTOUR_BASE,
  CONTOUR_INTERVAL,
  SUMMIT_TEMPLE_CITERS,
  baseHeight,
  buildReliefIndex,
  smaxCones,
  smaxConesDirect,
  type ReliefSummit,
} from './relief.js'
import { citerDoublings } from './tree.js'
import type { TerrainBundle, TreeRow } from './types.js'
import { computeWorld, groupKey, type WorldStore } from './world.js'

function makeIslandTiles(id: string, hexR = 8) {
  const tiles = []
  for (let q = -hexR; q <= hexR; q++) {
    for (let r = -hexR; r <= hexR; r++) {
      const d = Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r))
      if (d > hexR) continue
      const w = world({ q, r }, RADIUS)
      tiles.push({ q, r, x: w.x, z: w.z, coast: d === hexR, isthmus: false, continent: id })
    }
  }
  return tiles
}

function solveSynthetic(summits: ReliefSummit[], seed = 0) {
  const tiles = makeIslandTiles('cal', 8)
  const owner = {
    isTile: true,
    continent: 'cal',
    continentName: 'Cal',
    areaName: 'Cal',
    mass: 100,
    cities: 0,
    citedBy: 0,
    shared: false,
  } as const
  const input: GroupInput = {
    id: 'cal',
    continentIds: ['cal'],
    tiles,
    summits,
    cities: [],
    owners: { cal: owner },
    params: { ...DEFAULT_TERRAIN_PARAMS, seed },
  }
  const solved = solveGroup(input)
  const sampler = makeTerrainSampler([solved.patch], solved.rivers, new Map())
  return { patch: solved.patch, sampler }
}

describe('citation-driven terrain relief', { timeout: 120_000 }, () => {
  it('computes base(x) and smooth-max cones accurately without stacking heights', () => {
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
      expect(smaxCones(x, z, idx)).toBeCloseTo(smaxConesDirect(x, z, summits), 4)
    }
    expect(smaxCones(-50, -50, idx)).toBe(0)
    // Two close summits merge into a ridge without summing heights.
    const atMain = smaxCones(0, 0, idx)
    expect(atMain).toBeGreaterThanOrEqual(CONTOUR_INTERVAL * 4)
    expect(atMain).toBeLessThan(CONTOUR_INTERVAL * 4 + 0.15)
    // Saddle between them sits above either cone alone.
    const saddle = smaxCones(0.75, 0, idx)
    const maxSingle = Math.max(CONTOUR_INTERVAL * 4 - CONE_SLOPE * 0.75, CONTOUR_INTERVAL * 3 - CONE_SLOPE * 0.75)
    expect(saddle).toBeGreaterThan(maxSingle)
  })

  it('draws no contour on uncited lowland across seeds', () => {
    for (const seed of [0, 1, 2, 3]) {
      const { patch } = solveSynthetic([], seed)
      let maxH = 0
      for (let u = 0; u < patch.h.length; u++) {
        if (patch.land[u] === 1) {
          const ha = patch.h[u] - SEA_Y
          if (ha > maxH) maxH = ha
        }
      }
      expect(maxH, `seed ${seed}`).toBeLessThan(CONTOUR_BASE)
    }
  })

  it('lands both a lone summit and a ridge of moderately cited fibers within 10% of base + C·k after erosion', () => {
    for (const k of [1, 2, 3, 4, 5, 6]) {
      const target = BASE_INLAND + CONTOUR_INTERVAL * k
      const { sampler } = solveSynthetic([{ x: 0, z: 0, k }], 0)
      const hAbove = sampler.sampleHeight(0, 0) - SEA_Y
      expect(Math.abs(hAbove - target) / target, `lone k=${k}: ${hAbove.toFixed(3)} vs ${target.toFixed(3)}`).toBeLessThan(0.1)
    }

    const ridge: ReliefSummit[] = [-4, -2, 0, 2, 4].map(x => ({ x, z: 0, k: 3 }))
    const ridgeTarget = BASE_INLAND + CONTOUR_INTERVAL * 3
    const { sampler } = solveSynthetic(ridge, 0)
    for (const s of ridge) {
      const hAbove = sampler.sampleHeight(s.x, s.z) - SEA_Y
      expect(Math.abs(hAbove - ridgeTarget) / ridgeTarget, `ridge at x=${s.x}: ${hAbove.toFixed(3)} vs ${ridgeTarget.toFixed(3)}`).toBeLessThan(0.1)
    }
  })

  it('caches landmass solves by whole doublings only: a sub-doubling citation does not bust the cache', () => {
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

    const store: WorldStore = { shapes: new Map(), groups: new Map(), covers: new Map() }
    const b4 = makeBundle(4) // k = 2
    const b5 = makeBundle(5) // still k = 2
    const b7 = makeBundle(7) // k = 3

    const w4 = computeWorld({ bundle: b4, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, store)
    const entry4 = store.groups.get('isle')!
    expect(entry4).toBeDefined()

    // Same doubling (4 -> 5): exact cache hit, no re-solve.
    const w5 = computeWorld({ bundle: b5, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, store)
    expect(store.groups.get('isle')).toBe(entry4)
    expect(w5.solveMs).toBeLessThan(10)

    const a4 = layout(b4)
    const a5 = layout(b5)
    const g4 = groupInputs(a4, new Map(a4.tiles.map(t => [key(t), t])), new Map(a4.continents.map(c => [c.id, c])), DEFAULT_TERRAIN_PARAMS)[0]
    const g5 = groupInputs(a5, new Map(a5.tiles.map(t => [key(t), t])), new Map(a5.continents.map(c => [c.id, c])), DEFAULT_TERRAIN_PARAMS)[0]
    expect(groupKey(g5)).toBe(groupKey(g4))

    // Crossing a doubling (5 -> 7, k = 2 -> 3): cache busts and landmass re-solves higher.
    const w7 = computeWorld({ bundle: b7, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, store)
    expect(store.groups.get('isle')).not.toBe(entry4)
    expect(w7.patches[0].maxLandHeight).toBeGreaterThan(w4.patches[0].maxLandHeight + 0.3)
  })

  it('attributes >= 90% of >= 4-citer fibers to highest local ground and keeps each continent top fiber within 0.3 of its peak on loomFixture', () => {
    const bundle = loomFixture()
    const w = computeWorld(
      { bundle, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } },
      { shapes: new Map(), groups: new Map(), covers: new Map() },
    )
    const tileMap = new Map(w.atlas.tiles.map(t => [key(t), t]))
    const sampler = makeTerrainSampler(w.patches, w.rivers, tileMap)
    const mField = classifyMountainField(w.atlas, sampler)

    const allFibers = [
      ...w.atlas.fibers.map(f => ({ id: f.id, cont: f.continent, citers: f.citedBy ?? 0, x: f.x, z: f.z })),
      ...w.atlas.plainFibers.map(f => ({ id: f.id, cont: f.continent, citers: f.citers, x: f.x, z: f.z })),
    ]
    const patchByCont = new Map<string, (typeof w.patches)[number]>()
    for (const p of w.patches) for (const cid of p.continentIds) patchByCont.set(cid, p)

    // Fibers with >= 16 citers get the summit temple form.
    for (const f of w.atlas.fibers) {
      if ((f.citedBy ?? 0) >= SUMMIT_TEMPLE_CITERS) expect(buildingForm(f)).toBe('temple')
    }
    for (const f of w.atlas.plainFibers) {
      if (f.citers >= SUMMIT_TEMPLE_CITERS) expect(plainFiberForm(f)).toBe('temple')
    }

    // Attribution: fibers with >= 4 citers not shadowed by an equal/higher cone within 2 units stand on the highest ground within 2 units.
    const ge4 = allFibers.filter(f => f.citers >= 4)
    let unshadowed = 0
    let unshadowedPass = 0
    let allAttributed = 0

    for (const f of ge4) {
      const fh = sampler.sampleHeight(f.x, f.z) - SEA_Y
      const fk = citerDoublings(f.citers)
      const p = patchByCont.get(f.cont)!

      const shadowed = allFibers.some(o => {
        if (o.cont !== f.cont || o.id === f.id) return false
        const ok = citerDoublings(o.citers)
        if (ok < fk) return false
        const dMin = Math.max(0, Math.hypot(o.x - f.x, o.z - f.z) - 2.0)
        return CONTOUR_INTERVAL * ok - CONE_SLOPE * dMin > CONTOUR_INTERVAL * fk - 0.1
      })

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

      const ownPeak = maxNear - fh <= 0.15
      if (!shadowed) {
        unshadowed++
        if (ownPeak) unshadowedPass++
      }
      if (ownPeak) {
        allAttributed++
      } else {
        // When another taller/equal fiber stands nearby, the highest point within 2 units must belong to such a fiber (not empty land).
        const nearEqualOrHigher = allFibers.some(
          o => o.cont === f.cont && citerDoublings(o.citers) >= fk && Math.hypot(o.x - maxX, o.z - maxZ) <= 0.85,
        )
        if (nearEqualOrHigher || shadowed) allAttributed++
      }
    }

    expect(unshadowed).toBeGreaterThan(50)
    expect(unshadowedPass / unshadowed).toBeGreaterThanOrEqual(0.9)
    expect(allAttributed / ge4.length).toBeGreaterThanOrEqual(0.9)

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
        if (p.continentIds.length > 1) {
          const nt = sampler.sampleNatural(p.mesh.vx[u], p.mesh.vz[u]).nearestTile
          if (nt && nt.continent !== c.id) continue
        }
        const hh = p.h[u] - SEA_Y
        if (hh > contMax) contMax = hh
      }
      expect(contMax - topH, `continent ${c.id} top fiber gap`).toBeLessThanOrEqual(0.3)
    }

    // Continents with no fiber >= 3 citers (k < 2) have no mountain tiles (hill country only).
    for (const c of w.atlas.continents) {
      const maxK = Math.max(0, ...allFibers.filter(f => f.cont === c.id).map(f => citerDoublings(f.citers)))
      if (maxK < 2) {
        const mTiles = [...mField.l2.values()].filter(cell => cell.continent === c.id && MOUNTAIN_CLASSES.has(cell.mClass))
        expect(mTiles.length, `uncited/low continent ${c.id} should not have mountains`).toBe(0)
      }
    }
  })
})
