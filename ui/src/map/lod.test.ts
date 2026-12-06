import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { Batcher } from './batches.js'
import { TIER0, TIER2, groundOf, groundToScreen } from './camera.js'
import { DEFAULT_TERRAIN_PARAMS, SEA_Y, makeTerrainSampler } from './geomorphology.js'
import { biomeOf, key } from './layout.js'
import {
  FLAT_ROLES,
  INSTANCE_CHUNK,
  LOD_MORPH_END_UPP,
  REGION_CLOSE_UPP,
  REGION_UPP,
  SHADOW_RAMP_END_UPP,
  STREET_UPP,
  TERRAIN_CHUNK,
  compactChunkIndices,
  compactInstanceParts,
  lodBand,
  planMergedBatches,
  shadowIntensity,
  shadowsEnabled,
  terrainLodMorph,
  tierVisible,
  useFarTerrain,
  viewGroundBounds,
  type InstancePartBuffer,
} from './lod.js'
import { ASK_HALO, PROP, WORK_HALO, beaconAlpha } from './scale.js'
import { buildSignalBatches } from './signals.js'
import {
  FAR_TERRAIN_MAX_ERR,
  buildDelaunayTerrain,
  buildRiverWaterMesh,
  makeSeaLaneMaterial,
  riverWorldFade,
  riverZoomFactor,
} from './terrainMesh.js'
import type { AssetContext, BatchGroup, BatchItem, GeometryKind, RenderTier, SignalEntry } from './types.js'
import { computeWorld, dressWorld } from './world.js'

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

    expect(shadowsEnabled(0.25)).toBe(false)
    expect(shadowsEnabled(0.09)).toBe(false)
    expect(shadowsEnabled(REGION_UPP)).toBe(true)
    expect(shadowsEnabled(0.01)).toBe(true)

    expect(shadowIntensity(0.09)).toBe(0)
    expect(shadowIntensity(REGION_UPP)).toBe(0)
    expect(shadowIntensity(0.047)).toBeGreaterThan(0)
    expect(shadowIntensity(0.047)).toBeLessThan(1)
    expect(shadowIntensity(SHADOW_RAMP_END_UPP)).toBe(1)
    expect(shadowIntensity(0.01)).toBe(1)

    expect(terrainLodMorph(0.09)).toBe(1)
    expect(terrainLodMorph(REGION_UPP)).toBe(1)
    expect(terrainLodMorph(0.044)).toBeGreaterThan(0)
    expect(terrainLodMorph(0.044)).toBeLessThan(1)
    expect(terrainLodMorph(LOD_MORPH_END_UPP)).toBe(0)
    expect(terrainLodMorph(0.01)).toBe(0)

    expect(tierVisible('l1_only', TIER0 + 0.001)).toBe(false)
    expect(tierVisible('l1_only', TIER0)).toBe(true)
    expect(tierVisible('l1_only', REGION_UPP + 0.001)).toBe(true)
    expect(tierVisible('l1_only', REGION_UPP)).toBe(false)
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

  it('compacts production world + dress instance parts across matrices, colours, glows, and reordered states-only updates', () => {
    const worldPart: InstancePartBuffer = {
      chunks: [{ tier: 'all', minX: 0, maxX: 5, minZ: 0, maxZ: 5, offset: 0, count: 1 }],
      masterMatrices: new Float32Array(16).fill(0),
      masterColors: new Float32Array([0.1, 0.2, 0.3]),
      lastMask: new Uint8Array([2]),
    }
    worldPart.masterMatrices[0] = 1

    const dressPart: InstancePartBuffer = {
      chunks: [
        { tier: 'r_in', minX: 0, maxX: 5, minZ: 0, maxZ: 5, offset: 0, count: 1 },
        { tier: 'all', minX: 50, maxX: 55, minZ: 0, maxZ: 5, offset: 1, count: 1 },
      ],
      masterMatrices: new Float32Array(32).fill(0),
      masterColors: new Float32Array([0.7, 0.8, 0.9, 0.4, 0.5, 0.6]),
      masterGlows: new Float32Array([1.5, 2.5]),
      lastMask: new Uint8Array([2, 2]),
    }
    dressPart.masterMatrices[0] = 2
    dressPart.masterMatrices[16] = 3

    const oMat = new Float32Array(48)
    const oCol = new Float32Array(9)
    const oGlow = new Float32Array(3).fill(9)

    // At far zoom (0.09), only worldPart's 'all' chunk is visible; worldPart has no glow so oGlow[0] is zero-filled.
    const far = compactInstanceParts([worldPart, dressPart], 0.09, -10, 10, -10, 10, oMat, oCol, oGlow)
    expect(far).toEqual({ count: 1, changed: true })
    expect(oMat[0]).toBe(1)
    expect(Array.from(oCol.slice(0, 3)).map(v => +v.toFixed(2))).toEqual([0.1, 0.2, 0.3])
    expect(oGlow[0]).toBe(0)

    // Repeat query with unchanged visibility is a no-op.
    expect(compactInstanceParts([worldPart, dressPart], 0.09, -10, 10, -10, 10, oMat, oCol, oGlow)).toEqual({
      count: 1,
      changed: false,
    })

    // At near zoom (0.04), both worldPart and dressPart's r_in chunk pack in order with aligned matrices, colours, and glow.
    const near = compactInstanceParts([worldPart, dressPart], 0.04, -10, 10, -10, 10, oMat, oCol, oGlow)
    expect(near).toEqual({ count: 2, changed: true })
    expect(oMat[0]).toBe(1)
    expect(oMat[16]).toBe(2)
    expect(Array.from(oCol.slice(0, 6)).map(v => +v.toFixed(2))).toEqual([0.1, 0.2, 0.3, 0.7, 0.8, 0.9])
    expect(Array.from(oGlow.slice(0, 2))).toEqual([0, 1.5])

    // Reordered states-only dress update (forced) refreshes colours/matrices/glows in place without stale glow leakage.
    const reorderedDress: InstancePartBuffer = {
      chunks: [{ tier: 'all', minX: 0, maxX: 5, minZ: 0, maxZ: 5, offset: 0, count: 1 }],
      masterMatrices: new Float32Array(16).fill(0),
      masterColors: new Float32Array([0.95, 0.25, 0.15]),
      lastMask: new Uint8Array([2]),
    }
    reorderedDress.masterMatrices[0] = 4
    const polled = compactInstanceParts([worldPart, reorderedDress], 0.04, -10, 10, -10, 10, oMat, oCol, oGlow, true)
    expect(polled).toEqual({ count: 2, changed: true })
    expect(oMat[16]).toBe(4)
    expect(Array.from(oCol.slice(3, 6)).map(v => +v.toFixed(2))).toEqual([0.95, 0.25, 0.15])
    expect(oGlow[1]).toBe(0)
  })

  it('keeps elevated instances visible when their screen projection lies inside the viewport', () => {
    // Regression for Astra #3: viewport 390x844, view (0, 0, 0.01), singleton at (0, 4, 10.8553) projects to (195, 801).
    const view = { cx: 0, cz: 0, upp: 0.01 }
    const vp = { w: 390, h: 844 }
    const screen = groundToScreen(view, vp, groundOf(0, 4, 10.8553))
    expect(Math.round(screen.x)).toBe(195)
    expect(Math.round(screen.y)).toBe(801)

    const batch: BatchGroup = {
      kind: 'box',
      role: 'wall',
      tier: 'all',
      glow: 0,
      custom: null,
      items: [{ x: 0, y: 4, z: 10.8553, sx: 0.2, sy: 0.2, sz: 0.2, rotation: 0, slope: 0, owner: null, biome: null }],
    }
    const plans = planMergedBatches([batch], undefined, INSTANCE_CHUNK)
    expect(plans).toHaveLength(1)
    const part: InstancePartBuffer = {
      chunks: plans[0].chunks,
      masterMatrices: new Float32Array(16),
      masterColors: new Float32Array(3),
      lastMask: new Uint8Array(plans[0].chunks.length).fill(2),
    }
    const exactBox = viewGroundBounds(view, vp, 0, 0, 0)
    const res = compactInstanceParts(
      [part],
      view.upp,
      exactBox.minX,
      exactBox.maxX,
      exactBox.minZ,
      exactBox.maxZ,
      new Float32Array(16),
      new Float32Array(3),
      null,
    )
    expect(res.count).toBe(1)
  })
})

describe('Fleet Map phone budget on the synthetic loom fixture', { timeout: 120_000 }, () => {
  const bundle = loomFixture()
  const world = computeWorld(
    { bundle, heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } },
    { shapes: new Map(), islands: new Map(), covers: new Map() },
  )

  it('builds a land-only indexed chunked terrain mesh with no submerged sea-only triangles', () => {
    const terr = world.terrain
    const verts = terr.positions.length / 3
    expect(verts).toBeGreaterThan(10_000)
    // Indexed mesh must reuse vertices across triangles (well under 3 * triCount).
    expect(verts).toBeLessThan(terr.triCount)
    expect(terr.chunks.length).toBeGreaterThan(1)
    expect(terr.farTriCount).toBeLessThan(terr.triCount)
    expect(terr.farY.length).toBe(verts)

    // Regression for Astra #2: far terrain must never submerge land vertices and must stay within FAR_TERRAIN_MAX_ERR.
    let submergedFar = 0
    let maxFarErr = 0
    for (let vi = 0; vi < verts; vi++) {
      const y = terr.positions[vi * 3 + 1]
      const fy = terr.farY[vi]
      const err = Math.abs(y - fy)
      if (err > maxFarErr) maxFarErr = err
      if ((terr.vFlags[vi] & 2) !== 0 && fy <= SEA_Y) submergedFar++
    }
    expect(submergedFar).toBe(0)
    expect(maxFarErr).toBeLessThanOrEqual(FAR_TERRAIN_MAX_ERR + 1e-4)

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
    const built = buildDelaunayTerrain(terr, world.coverMap)
    expect(built.mesh.geometry.getAttribute('aFarY')?.array).toBe(terr.farY)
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
    built.cover.dispose()
    built.mesh.geometry.dispose()
    built.shoalMesh.geometry.dispose()
    built.lakeMesh?.geometry.dispose()
  })

  it('preserves all lake geometry and keeps the far terrain surface below lake water level inside every shoreline', () => {
    const terr = world.terrain
    const expectedLakeTris = world.patches.reduce(
      (sum, p) => sum + p.lakes.reduce((s, l) => s + l.triIndices.length, 0),
      0,
    )
    expect(expectedLakeTris).toBeGreaterThan(0)
    expect(terr.lake).not.toBeNull()
    expect(terr.lake!.pos.length / 9).toBe(expectedLakeTris)

    const built = buildDelaunayTerrain(terr, world.coverMap)
    expect(built.lakeMesh).not.toBeNull()
    expect(built.lakeMesh!.geometry.getAttribute('position').count / 3).toBe(expectedLakeTris)
    built.cover.dispose()
    built.mesh.geometry.dispose()
    built.shoalMesh.geometry.dispose()
    built.lakeMesh?.geometry.dispose()

    // Map each (x, z) vertex in `terr.positions` so we can verify per-vertex `farY` for every lake vertex.
    const vertIndex = new Map<string, number>()
    const vertCount = terr.positions.length / 3
    for (let vi = 0; vi < vertCount; vi++) {
      vertIndex.set(`${terr.positions[vi * 3]},${terr.positions[vi * 3 + 2]}`, vi)
    }

    // Build a quick spatial index of far-mesh triangles to evaluate the actual far surface height inside lakes.
    const CELL = 2
    const farGrid = new Map<string, number[]>()
    for (let k = 0; k < terr.farIndices.length; k += 3) {
      const a = terr.farIndices[k]
      const b = terr.farIndices[k + 1]
      const c = terr.farIndices[k + 2]
      const minX = Math.floor(Math.min(terr.positions[a * 3], terr.positions[b * 3], terr.positions[c * 3]) / CELL)
      const maxX = Math.floor(Math.max(terr.positions[a * 3], terr.positions[b * 3], terr.positions[c * 3]) / CELL)
      const minZ = Math.floor(Math.min(terr.positions[a * 3 + 2], terr.positions[b * 3 + 2], terr.positions[c * 3 + 2]) / CELL)
      const maxZ = Math.floor(Math.max(terr.positions[a * 3 + 2], terr.positions[b * 3 + 2], terr.positions[c * 3 + 2]) / CELL)
      for (let gx = minX; gx <= maxX; gx++) {
        for (let gz = minZ; gz <= maxZ; gz++) {
          const gk = `${gx},${gz}`
          let arr = farGrid.get(gk)
          if (!arr) farGrid.set(gk, (arr = []))
          arr.push(k)
        }
      }
    }

    const farSurfaceAt = (px: number, pz: number): number | null => {
      const arr = farGrid.get(`${Math.floor(px / CELL)},${Math.floor(pz / CELL)}`)
      if (!arr) return null
      let bestW = -1e-4
      let bestY: number | null = null
      for (let i = 0; i < arr.length; i++) {
        const k = arr[i]
        const a = terr.farIndices[k]
        const b = terr.farIndices[k + 1]
        const c = terr.farIndices[k + 2]
        const x0 = terr.positions[a * 3]
        const z0 = terr.positions[a * 3 + 2]
        const x1 = terr.positions[b * 3]
        const z1 = terr.positions[b * 3 + 2]
        const x2 = terr.positions[c * 3]
        const z2 = terr.positions[c * 3 + 2]
        const den = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2)
        if (Math.abs(den) < 1e-12) continue
        const w0 = ((z1 - z2) * (px - x2) + (x2 - x1) * (pz - z2)) / den
        const w1 = ((z2 - z0) * (px - x2) + (x0 - x2) * (pz - z2)) / den
        const w2 = 1 - w0 - w1
        const minW = Math.min(w0, w1, w2)
        if (minW > bestW) {
          bestW = minW
          bestY = w0 * terr.positions[a * 3 + 1] + w1 * terr.positions[b * 3 + 1] + w2 * terr.positions[c * 3 + 1]
        }
      }
      return bestY
    }

    let occludedVerts = 0
    let occludedCentroids = 0
    for (const patch of world.patches) {
      const { mesh, h, lakeId, lakes } = patch
      for (let u = 0; u < mesh.V; u++) {
        const lid = lakeId[u]
        if (lid < 0) continue
        const wy = lakes[lid].waterY
        if (h[u] >= wy) continue
        const vi = vertIndex.get(`${Math.fround(mesh.vx[u])},${Math.fround(mesh.vz[u])}`)
        expect(vi).toBeDefined()
        if (terr.farY[vi!] >= wy - 1e-5) occludedVerts++
        const fy = farSurfaceAt(mesh.vx[u], mesh.vz[u])
        if (fy !== null && fy >= wy - 1e-5) occludedVerts++
      }
      for (const lake of lakes) {
        const wy = lake.waterY
        for (let k = 0; k < lake.triIndices.length; k++) {
          const t = lake.triIndices[k]
          const a = mesh.verts[3 * t]
          const b = mesh.verts[3 * t + 1]
          const c = mesh.verts[3 * t + 2]
          if (lakeId[a] !== lake.id || lakeId[b] !== lake.id || lakeId[c] !== lake.id) continue
          if (h[a] >= wy || h[b] >= wy || h[c] >= wy) continue
          const cx = (mesh.vx[a] + mesh.vx[b] + mesh.vx[c]) / 3
          const cz = (mesh.vz[a] + mesh.vz[b] + mesh.vz[c]) / 3
          const fy = farSurfaceAt(cx, cz)
          if (fy !== null && fy >= wy - 1e-5) occludedCentroids++
        }
      }
    }
    expect(occludedVerts).toBe(0)
    expect(occludedCentroids).toBe(0)

    // Regression: river ribbons carry per-vertex half-widths and far-terrain lifts so rivers never dip under the far mesh at C.
    expect(world.riverWater.widths.length).toBe(world.riverWater.positions.length / 3)
    expect(world.riverWater.farLift.length).toBe(world.riverWater.positions.length / 3)
    expect(world.riverWater.widths.length).toBeGreaterThan(0)
    expect(riverZoomFactor(0.03)).toBe(0)
    expect(riverZoomFactor(0.048)).toBeGreaterThan(0)
    expect(riverZoomFactor(0.048)).toBeLessThan(riverZoomFactor(0.052))
    expect(riverZoomFactor(0.08)).toBeGreaterThan(0.75)
    expect(riverWorldFade(0.08)).toBe(0)
    expect(riverWorldFade(0.2)).toBe(1)

    const nearGrid = new Map<string, number[]>()
    for (let k = 0; k < terr.indices.length; k += 3) {
      const a = terr.indices[k]
      const b = terr.indices[k + 1]
      const c = terr.indices[k + 2]
      const minX = Math.floor(Math.min(terr.positions[a * 3], terr.positions[b * 3], terr.positions[c * 3]) / CELL)
      const maxX = Math.floor(Math.max(terr.positions[a * 3], terr.positions[b * 3], terr.positions[c * 3]) / CELL)
      const minZ = Math.floor(Math.min(terr.positions[a * 3 + 2], terr.positions[b * 3 + 2], terr.positions[c * 3 + 2]) / CELL)
      const maxZ = Math.floor(Math.max(terr.positions[a * 3 + 2], terr.positions[b * 3 + 2], terr.positions[c * 3 + 2]) / CELL)
      for (let gx = minX; gx <= maxX; gx++) {
        for (let gz = minZ; gz <= maxZ; gz++) {
          const gk = `${gx},${gz}`
          let arr = nearGrid.get(gk)
          if (!arr) nearGrid.set(gk, (arr = []))
          arr.push(k)
        }
      }
    }
    const nearSurfaceAt = (px: number, pz: number): number | null => {
      const arr = nearGrid.get(`${Math.floor(px / CELL)},${Math.floor(pz / CELL)}`)
      if (!arr) return null
      let bestW = -1e-4
      let bestY: number | null = null
      for (let i = 0; i < arr.length; i++) {
        const k = arr[i]
        const a = terr.indices[k]
        const b = terr.indices[k + 1]
        const c = terr.indices[k + 2]
        const x0 = terr.positions[a * 3]
        const z0 = terr.positions[a * 3 + 2]
        const x1 = terr.positions[b * 3]
        const z1 = terr.positions[b * 3 + 2]
        const x2 = terr.positions[c * 3]
        const z2 = terr.positions[c * 3 + 2]
        const den = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2)
        if (Math.abs(den) < 1e-12) continue
        const w0 = ((z1 - z2) * (px - x2) + (x2 - x1) * (pz - z2)) / den
        const w1 = ((z2 - z0) * (px - x2) + (x0 - x2) * (pz - z2)) / den
        const w2 = 1 - w0 - w1
        const minW = Math.min(w0, w1, w2)
        if (minW > bestW) {
          bestW = minW
          bestY = w0 * terr.positions[a * 3 + 1] + w1 * terr.positions[b * 3 + 1] + w2 * terr.positions[c * 3 + 1]
        }
      }
      return bestY
    }
    let buriedRiversAtFar = 0
    const rp = world.riverWater.positions
    const rLift = world.riverWater.farLift
    for (let vi = 0; vi < rLift.length; vi++) {
      const px = rp[vi * 3]
      const py = rp[vi * 3 + 1]
      const pz = rp[vi * 3 + 2]
      const ny = nearSurfaceAt(px, pz)
      if (ny !== null && ny > py) continue
      const fy = farSurfaceAt(px, pz)
      if (fy !== null && py + rLift[vi] < fy) buriedRiversAtFar++
    }
    expect(buriedRiversAtFar).toBe(0)

    const riverBuilt = buildRiverWaterMesh(world.riverWater, null)
    expect(riverBuilt.mesh.geometry.getAttribute('aRiverHalfW')?.array).toBe(world.riverWater.widths)
    expect(riverBuilt.mesh.geometry.getAttribute('aFarLift')?.array).toBe(world.riverWater.farLift)
    const mat = riverBuilt.mesh.material as THREE.MeshStandardMaterial
    expect(mat.transparent).toBe(true)
    expect(mat.depthWrite).toBe(false)
    expect(mat.forceSinglePass).toBe(true)
    riverBuilt.setView(0.03)
    const nearEmissive = mat.emissiveIntensity
    riverBuilt.setView(0.08)
    expect(mat.emissiveIntensity).toBeLessThan(nearEmissive * 0.5)
    riverBuilt.mesh.geometry.dispose()
    mat.dispose()
  })

  it('stays under the §8 phone budget (< 300k triangles per pass, < 50 draw calls per pass) across a full-fixture camera sweep in W, C, R, D, and S counting double-sided transparent passes as three.js does', () => {
    const tris = geoTriCounts()
    const atlas = world.atlas
    const contMap = new Map(atlas.continents.map(c => [c.id, c]))
    const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    const sampler = makeTerrainSampler(world.patches, world.rivers, tileMap)

    const dressBatcher = new Batcher(id => biomeOf(id, contMap))
    const smokeItems = new Set<BatchItem>()
    const signals: SignalEntry[] = []
    const assetCtx: AssetContext = {
      box: dressBatcher.box,
      cyl: dressBatcher.cyl,
      put: dressBatcher.put,
      ao: dressBatcher.ao,
      scale: 1,
      textures: {},
      hostColor: () => '#888888',
      biomeOf: id => biomeOf(id, contMap),
      smoke: item => {
        smokeItems.add(item)
      },
      boats: [],
      signals,
      signal: (type, n, x, y, z, scale = 1, opts) => {
        signals.push({ type, n, x, y, z, scale, ...opts })
      },
      halo: (n, x, y, z, ask = false) => {
        signals.push({ type: 'halo', n, x, y: y + 0.055 * PROP, z, scale: ask ? ASK_HALO : WORK_HALO, ask })
        if (!ask) {
          signals.push({ type: 'forge-ring', n, x, y: y + 0.062 * PROP, z, scale: PROP })
          signals.push({ type: 'forge-glow', n, x, y: y + 1.38 * PROP, z, scale: 2.75 * PROP })
        }
      },
      sampleHeight: (x, z) => sampler.sampleHeight(x, z),
      sampleSlope: (x, z) => sampler.sampleSlope(x, z),
      isInRiver: (x, z) => sampler.isInRiver(x, z),
      isInWater: (x, z) => sampler.isInWater(x, z),
      isNearMountain: () => false,
    }
    dressWorld({
      atlas,
      roads: world.roads,
      batcher: dressBatcher,
      assetCtx,
      contMap,
      rawHeightAt: p => tileMap.get(key(p))?.height ?? 0.5,
    })

    // Verify C-only roof prisms exist (l1_only) and full buildings/trees moved out of C.
    const hasCPrisms = [...dressBatcher.batches.values()].some(b => b.tier === 'l1_only' && b.kind === 'gable' && b.items.length > 0)
    expect(hasCPrisms).toBe(true)

    // Verify lighthouse signals (ring, lantern-glow, beam, ask-ring, halo) were actually collected and batched.
    const signalBatches = buildSignalBatches(signals, {}, null)
    expect(signals.some(s => s.type === 'beam')).toBe(true)
    expect(signals.some(s => s.type === 'ring')).toBe(true)
    expect(signals.some(s => s.type === 'lantern-glow')).toBe(true)

    // Three.js WebGLRenderer issues two passes (back then front) for transparent DoubleSide materials without forceSinglePass.
    const passCount = (mat: THREE.Material): number =>
      mat.transparent && mat.side === THREE.DoubleSide && !mat.forceSinglePass ? 2 : 1

    const riverBuilt = buildRiverWaterMesh(world.riverWater, null)
    const riverPasses = passCount(riverBuilt.mesh.material as THREE.Material)
    const laneMat = makeSeaLaneMaterial('#e4f4ee', null)
    const lanePasses = passCount(laneMat)
    expect(riverPasses).toBe(1)
    expect(lanePasses).toBe(1)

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
    const animMeshes: Array<{ tier: RenderTier; tris: number; castShadow: boolean }> = []
    for (const [batches, anim] of [
      [world.batches, boatItems],
      [dressBatcher.batches, smokeItems],
    ] as const) {
      for (const b of batches.values()) {
        const cnt = b.items.filter(it => anim.has(it)).length
        if (cnt > 0) animMeshes.push({ tier: b.tier, tris: cnt * tris[b.kind], castShadow: !FLAT_ROLES.has(b.role) })
      }
    }

    const terr = world.terrain
    const lakeTris = terr.lake ? terr.lake.pos.length / 9 : 0
    const riverTris = world.riverWater.positions.length / 9
    const laneTris = world.lane ? world.lane.pos.length / 9 : 0
    const hasWorkingBeacon = atlas.fibers.some(f => f.state === 'working')
    const hasAttentionBeacon = atlas.fibers.some(f => f.state === 'ask' || f.state === 'review')
    const hasTempleFires = atlas.fibers.some(f => (f.citedBy ?? 0) >= 16) || (atlas.plainFibers ?? []).some(f => f.citers >= 16)
    const tOut = new Uint32Array(Math.max(terr.indices.length, terr.farIndices.length))
    const sOut = new Uint32Array(Math.max(terr.shoalIndices.length, terr.shoalFarIndices.length))
    const vp = { w: 390, h: 844 }

    let bx0 = Infinity
    let bx1 = -Infinity
    let bz0 = Infinity
    let bz1 = -Infinity
    for (const t of atlas.tiles) {
      if (t.x < bx0) bx0 = t.x
      if (t.x > bx1) bx1 = t.x
      if (t.z < bz0) bz0 = t.z
      if (t.z > bz1) bz1 = t.z
    }

    // Coarse sweep across the whole fixture land box at every band's edges and middle.
    const bands: Array<[string, number[]]> = [
      ['W', [0.25, TIER0 + 0.0001]],
      ['C', [TIER0, 0.09, REGION_UPP + 0.0001]],
      ['R', [REGION_UPP, 0.044, REGION_CLOSE_UPP, TIER2 + 0.0001]],
      ['D', [TIER2, 0.02, STREET_UPP + 0.0001]],
      ['S', [STREET_UPP, 0.01, 0.0035]],
    ]
    const views: Array<{ name: string; cx: number; cz: number; upp: number }> = []
    for (const [name, upps] of bands) {
      for (const upp of upps) {
        const step = Math.max(4, vp.w * upp * 0.5)
        for (let cx = bx0; cx <= bx1; cx += step) {
          for (let cz = bz0; cz <= bz1; cz += step) views.push({ name, cx, cz, upp })
        }
      }
    }

    let prevLodTier = -1
    let signalDraws = 0
    let signalTris = 0
    for (const v of views) {
      const shadowsOn = shadowsEnabled(v.upp)
      const lodTier = v.upp > TIER0 ? 0 : v.upp > TIER2 ? 1 : 2
      if (lodTier !== prevLodTier) {
        prevLodTier = lodTier
        signalBatches.updateLighting(false, lodTier, null, () => true)
        signalDraws = 0
        signalTris = 0
        for (const child of signalBatches.group.children) {
          const im = child as THREE.InstancedMesh
          if (!im.visible || im.count <= 0) continue
          const passes = passCount(im.material as THREE.Material)
          signalDraws += passes
          const g = im.geometry
          const perInstTris = g.index ? g.index.count / 3 : g.attributes.position.count / 3
          signalTris += perInstTris * im.count * passes
        }
        if (lodTier >= 1) expect(signalDraws, `${v.name} must count visible signal batches`).toBeGreaterThan(0)
      }

      const tBox = viewGroundBounds({ cx: v.cx, cz: v.cz, upp: v.upp }, vp, 4, 4, 9)
      const iBox = viewGroundBounds({ cx: v.cx, cz: v.cz, upp: v.upp }, vp, 0.5, 0.5, 0.5)
      const iMaxX = iBox.maxX + (shadowsOn ? 1.5 : 0)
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
      let shadowInstTris = 0
      let shadowInstDraws = 0
      for (const k of allKeys) {
        let keyCnt = 0
        let castShadow = false
        for (const p of [wByKey.get(k), dByKey.get(k)]) {
          if (!p) continue
          if (!FLAT_ROLES.has(p.materialRole)) castShadow = true
          let cnt = 0
          for (const c of p.chunks) {
            if (!tierVisible(c.tier, v.upp)) continue
            if (c.maxX < iBox.minX || c.minX > iMaxX || c.maxZ < iBox.minZ || c.minZ > iBox.maxZ) continue
            cnt += c.count
          }
          if (cnt > 0) {
            keyCnt += cnt
            const batchTris = cnt * tris[p.kind]
            instTris += batchTris
            if (castShadow) shadowInstTris += batchTris
          }
        }
        if (keyCnt > 0) {
          instDraws++
          if (castShadow) shadowInstDraws++
        }
      }
      for (const am of animMeshes) {
        if (!tierVisible(am.tier, v.upp)) continue
        instDraws++
        instTris += am.tris
        if (am.castShadow) {
          shadowInstDraws++
          shadowInstTris += am.tris
        }
      }

      const beaconDraws =
        (beaconAlpha(v.upp) > 0.01 ? (hasWorkingBeacon ? 1 : 0) + (hasAttentionBeacon ? 1 : 0) : 0) +
        (v.upp <= TIER0 && hasTempleFires ? 1 : 0)
      const citersArcDraws = v.upp <= REGION_UPP ? 1 : 0
      const staticDraws =
        1 + // sea plane
        (tTris > 0 ? 1 : 0) +
        (sTris > 0 ? 1 : 0) +
        (lakeTris > 0 ? 1 : 0) +
        (riverTris > 0 ? riverPasses : 0) +
        (laneTris > 0 ? lanePasses : 0) +
        beaconDraws +
        citersArcDraws
      const mainDraws = staticDraws + instDraws + signalDraws
      const mainTris = 2 + tTris + sTris + lakeTris + riverTris * riverPasses + laneTris * lanePasses + instTris + signalTris
      const shadowDraws = shadowsOn ? (tTris > 0 ? 1 : 0) + shadowInstDraws : 0
      const shadowTris = shadowsOn ? tTris + shadowInstTris : 0
      const tag = `${v.name} (${v.cx.toFixed(1)},${v.cz.toFixed(1)}@${v.upp})`

      if (v.name === 'W' || v.name === 'C') {
        expect(shadowDraws, `${tag} shadows must be off`).toBe(0)
        expect(shadowTris, `${tag} shadow tris must be 0`).toBe(0)
      }
      expect(mainTris, `${tag} main triangles (${mainTris}) must stay under 300k phone budget`).toBeLessThan(300_000)
      expect(shadowTris, `${tag} shadow triangles (${shadowTris}) must stay under 300k phone budget`).toBeLessThan(300_000)
      expect(mainDraws, `${tag} main draw calls (${mainDraws}) must stay under 50 phone budget`).toBeLessThan(50)
      expect(shadowDraws, `${tag} shadow draw calls (${shadowDraws}) must stay under 50 phone budget`).toBeLessThan(50)
    }

    riverBuilt.mesh.geometry.dispose()
    ;(riverBuilt.mesh.material as THREE.Material).dispose()
    laneMat.dispose()
    for (const child of signalBatches.group.children) {
      const im = child as THREE.InstancedMesh
      im.geometry.dispose()
      ;(im.material as THREE.Material).dispose()
    }
  })
})
