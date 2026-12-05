import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import {
  buildCitadel,
  buildCottage,
  buildDiscardedRuin,
  buildFooting,
  buildForge,
  buildLighthouse,
  buildObservatory,
  buildReviewPavilion,
  buildTemperedVillage,
  buildTree,
  dryWithin,
  footingReach,
  groundUnder,
  MIN_TREE_Y,
  site,
  siteBuilding,
} from './assets.js'
import { Batcher } from './batches.js'
import { TIER0, TIER2 } from './camera.js'
import { DEFAULT_TERRAIN_PARAMS, SEA_Y, makeTerrainSampler } from './geomorphology.js'
import { biomeOf, hash, key } from './layout.js'
import {
  INSTANCE_CHUNK,
  REGION_CLOSE_UPP,
  REGION_UPP,
  STREET_UPP,
  TERRAIN_CHUNK,
  compactChunkIndices,
  compactInstanceChunks,
  lodBand,
  planMergedBatches,
  tierVisible,
  useFarTerrain,
  viewGroundBounds,
} from './lod.js'
import { FOOTPRINT, PROP } from './scale.js'
import { buildDelaunayTerrain } from './terrainMesh.js'
import type { AssetContext, BatchItem, GeometryKind, RenderTier } from './types.js'
import { computeWorld, observatoryAt } from './world.js'

function geoTriCounts(): Record<GeometryKind, number> {
  const count = (g: THREE.BufferGeometry): number => {
    const t = g.index ? g.index.count / 3 : g.attributes.position.count / 3
    g.dispose()
    return t
  }
  const gableShape = new THREE.Shape()
  gableShape.moveTo(-0.5, -0.5).lineTo(-0.5, -0.4).lineTo(0, 0.5).lineTo(0.5, -0.4).lineTo(0.5, -0.5).closePath()
  const hullShape = new THREE.Shape()
  hullShape
    .moveTo(0, 0.5)
    .quadraticCurveTo(0.48, 0.16, 0.42, -0.36)
    .lineTo(0.28, -0.5)
    .lineTo(-0.28, -0.5)
    .lineTo(-0.42, -0.36)
    .quadraticCurveTo(-0.48, 0.16, 0, 0.5)
  const sailShape = new THREE.Shape()
  sailShape.moveTo(-0.48, -0.5).lineTo(0.48, -0.42).quadraticCurveTo(0.08, 0.06, -0.44, 0.5).closePath()
  return {
    box: count(new THREE.BoxGeometry(1, 1, 1)),
    hex: count(new THREE.CylinderGeometry(0.985, 1, 1, 6)),
    cyl: count(new THREE.CylinderGeometry(1, 1, 1, 12)),
    taperCyl: count(new THREE.CylinderGeometry(0.76, 1, 1, 12)),
    dome: count(new THREE.SphereGeometry(1, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2)),
    ao: count(new THREE.PlaneGeometry(1, 1)),
    canopy: count(new THREE.IcosahedronGeometry(0.5, 0)),
    conifer: count(new THREE.ConeGeometry(0.5, 1, 7)),
    trunk: count(new THREE.CylinderGeometry(1, 1, 1, 5, 1, true)),
    gable: count(new THREE.ExtrudeGeometry(gableShape, { depth: 1, bevelEnabled: false, steps: 1 })),
    hipCap: count(new THREE.ConeGeometry(Math.SQRT1_2, 1, 4)),
    hull: count(new THREE.ExtrudeGeometry(hullShape, { depth: 1, bevelEnabled: false, steps: 1 })),
    sail: count(new THREE.ExtrudeGeometry(sailShape, { depth: 1, bevelEnabled: false, steps: 1 })),
  }
}

describe('LOD bands and chunk compaction', () => {
  it('places zoom values into the five nested bands W/C/R/D/S and gates tiers cleanly', () => {
    expect(lodBand(0.25)).toBe(0)
    expect(lodBand(TIER0 + 0.001)).toBe(0)
    expect(lodBand(TIER0)).toBe(1)
    expect(lodBand(REGION_UPP + 0.001)).toBe(1)
    expect(lodBand(REGION_UPP)).toBe(2)
    expect(lodBand(TIER2 + 0.001)).toBe(2)
    expect(lodBand(TIER2)).toBe(3)
    expect(lodBand(STREET_UPP + 0.001)).toBe(3)
    expect(lodBand(STREET_UPP)).toBe(4)

    expect(useFarTerrain(0.25)).toBe(true)
    expect(useFarTerrain(0.09)).toBe(true)
    expect(useFarTerrain(REGION_UPP)).toBe(false)
    expect(useFarTerrain(0.01)).toBe(false)

    expect(tierVisible('r_in', REGION_UPP)).toBe(true)
    expect(tierVisible('r_in', REGION_UPP + 0.001)).toBe(false)
    expect(tierVisible('r_close', REGION_UPP)).toBe(false)
    expect(tierVisible('r_close', REGION_CLOSE_UPP)).toBe(true)
    expect(tierVisible('l2_only', TIER2)).toBe(true)
    expect(tierVisible('l2_only', TIER2 + 0.001)).toBe(false)
  })

  it('compacts only overlapping chunks and reports unchanged on repeat queries', () => {
    const master = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8])
    const chunks = [
      { minX: 0, maxX: 10, minZ: 0, maxZ: 10, offset: 0, count: 3 },
      { minX: 30, maxX: 40, minZ: 0, maxZ: 10, offset: 3, count: 3 },
      { minX: 60, maxX: 70, minZ: 0, maxZ: 10, offset: 6, count: 3 },
    ]
    const out = new Uint32Array(9)
    const mask = new Uint8Array(3).fill(2)

    const r1 = compactChunkIndices(master, chunks, -5, 15, -5, 15, out, mask)
    expect(r1).toEqual({ count: 3, changed: true })
    expect(Array.from(out.slice(0, 3))).toEqual([0, 1, 2])

    const r2 = compactChunkIndices(master, chunks, -2, 12, -2, 12, out, mask)
    expect(r2).toEqual({ count: 3, changed: false })

    const r3 = compactChunkIndices(master, chunks, 25, 75, -5, 15, out, mask)
    expect(r3).toEqual({ count: 6, changed: true })
    expect(Array.from(out.slice(0, 6))).toEqual([3, 4, 5, 6, 7, 8])
  })

  it('compacts instance matrices, colours, and glow by tier and chunk', () => {
    const chunks = [
      { tier: 'all' as RenderTier, minX: 0, maxX: 5, minZ: 0, maxZ: 5, offset: 0, count: 1 },
      { tier: 'r_in' as RenderTier, minX: 0, maxX: 5, minZ: 0, maxZ: 5, offset: 1, count: 1 },
    ]
    const mMat = new Float32Array(32)
    mMat[0] = 1
    mMat[16] = 2
    const mCol = new Float32Array([0.1, 0.2, 0.3, 0.7, 0.8, 0.9])
    const mGlow = new Float32Array([0.5, 1.5])
    const oMat = new Float32Array(32)
    const oCol = new Float32Array(6)
    const oGlow = new Float32Array(2)
    const mask = new Uint8Array(2).fill(2)

    const far = compactInstanceChunks(chunks, 0.09, -10, 10, -10, 10, mMat, mCol, oMat, oCol, mask, false, mGlow, oGlow)
    expect(far).toEqual({ count: 1, changed: true })
    expect(oMat[0]).toBe(1)
    expect(oGlow[0]).toBe(0.5)

    const near = compactInstanceChunks(chunks, 0.04, -10, 10, -10, 10, mMat, mCol, oMat, oCol, mask, false, mGlow, oGlow)
    expect(near).toEqual({ count: 2, changed: true })
    expect(oMat[16]).toBe(2)
    expect(oGlow[1]).toBe(1.5)
  })
})

describe('Fleet Map phone budget on the synthetic loom fixture', { timeout: 120_000 }, () => {
  const bundle = loomFixture()
  const world = computeWorld({ bundle, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, { shapes: new Map(), groups: new Map() })

  it('builds a land-only indexed chunked terrain mesh with no submerged sea-only triangles', () => {
    const terr = world.terrain
    const verts = terr.positions.length / 3
    expect(verts).toBeGreaterThan(10_000)
    // Indexed mesh must reuse vertices across triangles (well under 3 * triCount).
    expect(verts).toBeLessThan(terr.triCount)
    expect(terr.chunks.length).toBeGreaterThan(1)
    expect(terr.farTriCount).toBeLessThan(terr.triCount * 0.4)

    // Every near terrain triangle must touch at least one land vertex (no submerged sea triangles).
    for (let i = 0; i < terr.indices.length; i += 3) {
      const a = terr.indices[i]
      const b = terr.indices[i + 1]
      const c = terr.indices[i + 2]
      const hasLand = (terr.vFlags[a] & 2) !== 0 || (terr.vFlags[b] & 2) !== 0 || (terr.vFlags[c] & 2) !== 0
      expect(hasLand).toBe(true)
      const maxY = Math.max(terr.positions[a * 3 + 1], terr.positions[b * 3 + 1], terr.positions[c * 3 + 1])
      expect(maxY).toBeGreaterThanOrEqual(SEA_Y - 0.05)
    }

    // Chunks partition the master index buffer completely.
    const nearSum = terr.chunks.reduce((s, c) => s + c.count, 0)
    expect(nearSum).toBe(terr.indices.length)
    const farSum = terr.farChunks.reduce((s, c) => s + c.count, 0)
    expect(farSum).toBe(terr.farIndices.length)
    expect(TERRAIN_CHUNK).toBe(24)

    // Regression: updateVisibleChunks must write directly into the geometry's live index BufferAttribute array (not a detached copy).
    const built = buildDelaunayTerrain(terr)
    const lastChunk = terr.chunks[terr.chunks.length - 1]
    const res = built.updateVisibleChunks(0.01, lastChunk.minX, lastChunk.maxX, lastChunk.minZ, lastChunk.maxZ)
    expect(res.terrainTris).toBeGreaterThan(0)
    const liveIdx = built.mesh.geometry.index!.array as Uint32Array
    const liveX = terr.positions[liveIdx[0] * 3]
    const liveZ = terr.positions[liveIdx[0] * 3 + 2]
    expect(liveX).toBeGreaterThanOrEqual(lastChunk.minX - TERRAIN_CHUNK)
    expect(liveX).toBeLessThanOrEqual(lastChunk.maxX + TERRAIN_CHUNK)
    expect(liveZ).toBeGreaterThanOrEqual(lastChunk.minZ - TERRAIN_CHUNK)
    expect(liveZ).toBeLessThanOrEqual(lastChunk.maxZ + TERRAIN_CHUNK)
    built.mesh.geometry.dispose()
    built.shoalMesh.geometry.dispose()
    built.lakeMesh?.geometry.dispose()
  })

  it('stays under the §8 phone budget (< 300k triangles per pass, < 50 draw calls) across W, C, R, and S', () => {
    const tris = geoTriCounts()
    const atlas = world.atlas
    const contMap = new Map(atlas.continents.map(c => [c.id, c]))
    const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    const sampler = makeTerrainSampler(world.patches, world.rivers, tileMap)

    // Replicate MapPage.dress() batch emission for Shuttle threads and open roads.
    const dressBatcher = new Batcher(id => biomeOf(id, contMap))
    const fiberById = new Map(atlas.fibers.map(n => [n.id, n]))
    const poured = new Set<string>()
    for (const r of world.roads) {
      if (fiberById.get(r.to)?.state === 'closed') continue
      dressBatcher.pour(r.body)
      for (const [k, b] of r.bridges) {
        if (poured.has(k)) continue
        poured.add(k)
        dressBatcher.pour(b.stamp)
      }
    }
    const smokeItems = new Set<BatchItem>()
    const assetCtx: AssetContext = {
      box: dressBatcher.box,
      cyl: dressBatcher.cyl,
      put: dressBatcher.put,
      ao: dressBatcher.ao,
      scale: 1,
      root: new THREE.Group(),
      textures: {},
      hostColor: () => '#888888',
      biomeOf: id => biomeOf(id, contMap),
      smoke: item => {
        smokeItems.add(item)
      },
      boats: [],
      signals: [],
      halo: () => {},
      sampleHeight: (x, z) => sampler.sampleHeight(x, z),
      sampleSlope: (x, z) => sampler.sampleSlope(x, z),
      isInRiver: (x, z) => sampler.isInRiver(x, z),
      isInWater: (x, z) => sampler.isInWater(x, z),
      isNearMountain: () => false,
    }
    for (const n of atlas.fibers) {
      const { form, chalet, half, ctx, base, low } = siteBuilding(assetCtx, n)
      const { x, z } = n
      const seed = hash(n.id)
      const settled = form === 'ruin' || form === 'village'
      const tier: RenderTier = settled ? 'l12' : n.state === 'ask' || n.state === 'working' || n.isOrchestrator ? 'all' : 'l12'
      buildFooting(ctx, n, x, base, low, z, half, tier)
      if (form === 'ruin') buildDiscardedRuin(ctx, n, x, base, z, tier)
      else if (form === 'village') buildTemperedVillage(ctx, n, x, base, z, tileMap.get(key(n))?.height ?? 0.5, tier)
      else {
        if (form === 'lighthouse') buildLighthouse(ctx, n, x, base, z, tier)
        else if (form === 'pavilion') buildReviewPavilion(ctx, n, x, base, z, seed, tier)
        else if (form === 'citadel') buildCitadel(ctx, n, x, base, z, tier)
        else if (form === 'forge') buildForge(ctx, n, x, base, z, tier)
        else buildCottage(ctx, n, x, base, z, tier, chalet)
        if (n.hasTapestry) {
          const o = observatoryAt(n)
          const at = site(ctx.ground, o.x, ctx.ground.sampleHeight(o.x, o.z), o.z, PROP)
          const reach = footingReach(PROP, FOOTPRINT.observatory)
          if (dryWithin(at, o.x, o.z, reach * Math.SQRT2)) {
            const g = groundUnder(at, o.x, o.z, FOOTPRINT.observatory, reach)
            buildFooting(at, n, o.x, g.base, g.low, o.z, FOOTPRINT.observatory, tier)
            buildObservatory(at, n, o.x, g.base, o.z, seed, tier)
          }
        }
        const tx = x + 0.4 + half
        const tz = z - 0.54
        const at = ctx.toGround(tx, tz)
        if (!ctx.isInWater(tx, tz) && ctx.sampleSlope(tx, tz) <= 0.62 && ctx.ground.sampleHeight(at.x, at.z) > MIN_TREE_Y) {
          const sp = seed > 0.62 ? 'cypress' : seed > 0.32 ? 'oak' : 'pine'
          buildTree(ctx, tx, ctx.sampleHeight(tx, tz), tz, 0.62 + seed * 0.22, n, sp, 'leaf', 'l12', seed * Math.PI * 2)
        }
      }
    }

    const boatItems = new Set<BatchItem>()
    for (const b of world.boats) {
      boatItems.add(b.hull)
      boatItems.add(b.deck)
      boatItems.add(b.mast)
      boatItems.add(b.mainSail)
      boatItems.add(b.jibSail)
      boatItems.add(b.wake)
    }

    const wByKey = new Map(planMergedBatches(world.batches.values(), it => boatItems.has(it), INSTANCE_CHUNK).map(p => [p.key, p]))
    const dByKey = new Map(planMergedBatches(dressBatcher.batches.values(), it => smokeItems.has(it), INSTANCE_CHUNK).map(p => [p.key, p]))
    const allKeys = new Set([...wByKey.keys(), ...dByKey.keys()])
    const animMeshes: Array<{ tier: RenderTier; tris: number }> = []
    for (const [batches, anim] of [
      [world.batches, boatItems],
      [dressBatcher.batches, smokeItems],
    ] as const) {
      for (const b of batches.values()) {
        const cnt = b.items.filter(it => anim.has(it)).length
        if (cnt > 0) animMeshes.push({ tier: b.tier, tris: cnt * tris[b.kind] })
      }
    }

    const terr = world.terrain
    const lakeTris = terr.lake ? terr.lake.pos.length / 9 : 0
    const tOut = new Uint32Array(Math.max(terr.indices.length, terr.farIndices.length))
    const sOut = new Uint32Array(Math.max(terr.shoalIndices.length, terr.shoalFarIndices.length))
    const mainCont = [...atlas.continents].sort((a, b) => b.total - a.total)[0]
    const vp = { w: 390, h: 844 }

    const views = [
      { name: 'W', cx: 0, cz: 0, upp: 0.25 },
      { name: 'C', cx: mainCont.x, cz: mainCont.z, upp: 0.09 },
      { name: 'R-far', cx: mainCont.x, cz: mainCont.z, upp: REGION_UPP },
      { name: 'R', cx: mainCont.x, cz: mainCont.z, upp: 0.04 },
      { name: 'S', cx: mainCont.x, cz: mainCont.z, upp: 0.01 },
    ]

    for (const v of views) {
      const tBox = viewGroundBounds({ cx: v.cx, cz: v.cz, upp: v.upp }, vp, 4, 4, 9)
      const iBox = viewGroundBounds({ cx: v.cx, cz: v.cz, upp: v.upp }, vp, 1.5, 1.5, 3)
      const far = useFarTerrain(v.upp)
      const tChunks = far ? terr.farChunks : terr.chunks
      const tMaster = far ? terr.farIndices : terr.indices
      const sChunks = far ? terr.shoalFarChunks : terr.shoalChunks
      const sMaster = far ? terr.shoalFarIndices : terr.shoalIndices

      const tTris =
        compactChunkIndices(tMaster, tChunks, tBox.minX, tBox.maxX + 2, tBox.minZ, tBox.maxZ, tOut, new Uint8Array(tChunks.length).fill(2), true)
          .count / 3
      const sTris =
        compactChunkIndices(sMaster, sChunks, tBox.minX, tBox.maxX + 2, tBox.minZ, tBox.maxZ, sOut, new Uint8Array(sChunks.length).fill(2), true)
          .count / 3

      let instTris = 0
      let instDraws = 0
      for (const k of allKeys) {
        let keyCnt = 0
        for (const p of [wByKey.get(k), dByKey.get(k)]) {
          if (!p) continue
          let cnt = 0
          for (const c of p.chunks) {
            if (!tierVisible(c.tier, v.upp)) continue
            if (c.maxX < iBox.minX || c.minX > iBox.maxX + 1.5 || c.maxZ < iBox.minZ || c.minZ > iBox.maxZ) continue
            cnt += c.count
          }
          if (cnt > 0) {
            keyCnt += cnt
            instTris += cnt * tris[p.kind]
          }
        }
        if (keyCnt > 0) instDraws++
      }
      for (const am of animMeshes) {
        if (!tierVisible(am.tier, v.upp)) continue
        instDraws++
        instTris += am.tris
      }

      const borderDraws =
        (tierVisible('l0', v.upp) ? 1 : 0) +
        (tierVisible('l1_only', v.upp) ? 1 : 0) +
        (tierVisible('l2_only', v.upp) ? 1 : 0) +
        (tierVisible('l12', v.upp) ? 1 : 0) +
        (tierVisible('r_in', v.upp) && world.borders.county.length > 0 ? 1 : 0) +
        (tierVisible('l2_only', v.upp) && world.borders.estate.length > 0 ? 1 : 0)
      const staticDraws = 1 + (tTris > 0 ? 1 : 0) + (sTris > 0 ? 1 : 0) + (lakeTris > 0 ? 1 : 0) + 1 + (world.lane ? 1 : 0) + borderDraws
      const totalDraws = staticDraws + instDraws
      const totalTris = tTris + sTris + lakeTris + instTris

      expect(totalTris, `${v.name} triangles (${totalTris}) must stay under 300k phone budget`).toBeLessThan(300_000)
      expect(totalDraws, `${v.name} draw calls (${totalDraws}) must stay under 50 phone budget`).toBeLessThan(50)
    }
  })
})
