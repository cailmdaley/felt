// Continuous Grid-Free Jittered-Delaunay Terrain Mesh, Coastal Bathymetry Apron,
// Alpine Tarn Lake Mesh & Organic Drainage River Ribbon.
import * as THREE from 'three'
import type { CoverMapData } from './coverMap.js'
import { attachCoverShader, type CoverShaderController } from './coverShader.js'
import { SEA_Y, type TerrainPatch } from './geomorphology.js'
import { RADIUS, biomeOf, key, unworld } from './layout.js'
import { TERRAIN_CHUNK, compactChunkIndices, useFarTerrain, type TerrainChunk } from './lod.js'
import type {
  BiomeId,
  BiomePalette,
  FineTile,
  LensState,
  MicroHex,
  PickOwner,
  PlacedContinent,
  SchemePalette,
  TerrainSampler,
  TileOwner,
} from './types.js'

export { SEA_Y }

function hash2i(ix: number, iz: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Smooth value noise in [-1, 1]. */
export function noise2(x: number, z: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash2i(ix, iz)
  const b = hash2i(ix + 1, iz)
  const c = hash2i(ix, iz + 1)
  const d = hash2i(ix + 1, iz + 1)
  return (a + (b - a) * ux + (c - a + (a - b - c + d) * ux) * uz) * 2 - 1
}

export function fbm2(x: number, z: number): number {
  return (
    0.55 * noise2(x, z) +
    0.3 * noise2(x * 2.13 + 17.3, z * 2.13 - 9.1) +
    0.15 * noise2(x * 4.35 - 6.4, z * 4.35 + 12.7)
  )
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

/** Seamless subtle world-space turf/granite micro-grain texture (no baked hex borders). */
export function makeTerrainDetailTexture(renderer: THREE.WebGLRenderer): THREE.CanvasTexture {
  const S = 128
  const c = document.createElement('canvas')
  c.width = c.height = S
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#f6f6f2'
  ctx.fillRect(0, 0, S, S)
  let a = 424242 >>> 0
  const rnd = (): number => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = 0; i < 420; i++) {
    const x = Math.floor(rnd() * S)
    const y = Math.floor(rnd() * S)
    ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,248,0.13)' : 'rgba(105,120,114,0.11)'
    ctx.fillRect(x, y, 2, 2)
  }
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy())
  return tex
}

export interface TerrainColorPalettes {
  day: { scheme: SchemePalette; biomes: Record<BiomeId, BiomePalette> }
  night: { scheme: SchemePalette; biomes: Record<BiomeId, BiomePalette> }
}

export interface ErodedTerrainResult {
  mesh: THREE.Mesh
  shoalMesh: THREE.Mesh
  lakeMesh: THREE.Mesh | null
  cover: CoverShaderController
  updateColors(
    p: SchemePalette,
    bp: Record<BiomeId, BiomePalette>,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void
  /** Compact visible 24-unit terrain & shoal chunks for the current zoom and ground bounds into one draw call each. */
  updateVisibleChunks(
    upp: number,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
  ): { terrainTris: number; shoalTris: number }
  triCount: number
  farTriCount: number
}

export interface RiverWaterResult {
  mesh: THREE.Mesh
  /** Update zoom-dependent river width thinning, tributary hierarchy fade, and emissive softening. */
  setView(upp: number): void
  updateColors(
    p: SchemePalette,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void
}

export interface TerrainArraysOptions {
  patches: readonly TerrainPatch[]
  tileMap: ReadonlyMap<string, FineTile>
  /** The land's L3 cells; each vertex, and each tap from continent zoom in, belongs to the cell's owner. */
  l3Tiles: readonly MicroHex[]
  ownerForL2(t: FineTile): PickOwner
  ownerForL3(m: MicroHex): PickOwner
  contMap: ReadonlyMap<string, PlacedContinent>
}

/** Maximum vertical height error (world units) allowed in a coarsened far-mesh super-cell (< 1 CSS px at upp = 0.05). */
export const FAR_TERRAIN_MAX_ERR = 0.06

/** The indexed, land-only, chunked terrain, shoal and lake meshes as transferable arrays. */
export interface TerrainArrays {
  positions: Float32Array
  /** Per-vertex target Y on the far terrain surface for continuous geomorph across `FAR_TERRAIN_UPP`. */
  farY: Float32Array
  normals: Float32Array
  uvs: Float32Array
  /** Near (full-resolution) land-only triangle indices packed contiguously by 24-unit chunk. */
  indices: Uint32Array
  chunks: TerrainChunk[]
  /** Far (2x-decimated) land-only triangle indices over the same vertex buffer, packed by 24-unit chunk. */
  farIndices: Uint32Array
  farChunks: TerrainChunk[]
  vOwnerIdx: Int32Array
  vBiomeIdx: Uint8Array
  vHAbove: Float32Array
  vHNorm: Float32Array
  vSlope: Float32Array
  vAo: Float32Array
  vRiverMix: Float32Array
  /** Bit 0: lake bed; bit 1: land. */
  vFlags: Uint8Array
  vNoise: Float32Array
  vFine: Float32Array
  vStrata: Float32Array
  /** Each distinct owner once; vertices index into it. */
  owners: PickOwner[]
  /** The owner of each L3 cell and each L2 tile, by axial key, for picking. */
  l3Owners: Map<string, PickOwner>
  l2Owners: Map<string, PickOwner>
  /** Indexed, chunked coastal shoal apron (near + 2x-decimated far). */
  shoalPos: Float32Array
  shoalDist: Float32Array
  shoalOwnerIdx: Int32Array
  shoalIndices: Uint32Array
  shoalChunks: TerrainChunk[]
  shoalFarIndices: Uint32Array
  shoalFarChunks: TerrainChunk[]
  lake: { pos: Float32Array; depths: Float32Array; ownerIdx: Int32Array } | null
  triCount: number
  farTriCount: number
}

const BIOME_LIST: readonly BiomeId[] = ['mediterranean', 'temperate', 'savanna', 'nordic']

function biomeIndex(b: BiomeId): number {
  const idx = BIOME_LIST.indexOf(b)
  return idx >= 0 ? idx : 0
}

/** Group triangle index triples by 24-unit centroid chunk into one contiguous Uint32Array + chunk AABB table. */
function packChunkedTriangles(
  rawTris: number[],
  positions: Float32Array,
): { indices: Uint32Array; chunks: TerrainChunk[] } {
  const byChunk = new Map<string, { minX: number; maxX: number; minZ: number; maxZ: number; tris: number[] }>()
  for (let i = 0; i < rawTris.length; i += 3) {
    const a = rawTris[i]
    const b = rawTris[i + 1]
    const c = rawTris[i + 2]
    const ax = positions[a * 3]
    const az = positions[a * 3 + 2]
    const bx = positions[b * 3]
    const bz = positions[b * 3 + 2]
    const cx = positions[c * 3]
    const cz = positions[c * 3 + 2]
    const chX = Math.floor((ax + bx + cx) / (3 * TERRAIN_CHUNK))
    const chZ = Math.floor((az + bz + cz) / (3 * TERRAIN_CHUNK))
    const ck = `${chX},${chZ}`
    let bucket = byChunk.get(ck)
    if (!bucket) {
      bucket = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, tris: [] }
      byChunk.set(ck, bucket)
    }
    const loX = Math.min(ax, bx, cx)
    const hiX = Math.max(ax, bx, cx)
    const loZ = Math.min(az, bz, cz)
    const hiZ = Math.max(az, bz, cz)
    if (loX < bucket.minX) bucket.minX = loX
    if (hiX > bucket.maxX) bucket.maxX = hiX
    if (loZ < bucket.minZ) bucket.minZ = loZ
    if (hiZ > bucket.maxZ) bucket.maxZ = hiZ
    bucket.tris.push(a, b, c)
  }

  const indices = new Uint32Array(rawTris.length)
  const chunks: TerrainChunk[] = []
  let write = 0
  for (const bucket of byChunk.values()) {
    const count = bucket.tris.length
    for (let k = 0; k < count; k++) indices[write + k] = bucket.tris[k]
    chunks.push({
      minX: bucket.minX,
      maxX: bucket.maxX,
      minZ: bucket.minZ,
      maxZ: bucket.maxZ,
      offset: write,
      count,
    })
    write += count
  }
  return { indices, chunks }
}

/** Emit a front-facing (+Y) triangle `(a, b, c)` into `out`, flipping winding if its XZ cross points -Y. */
function pushUpTri(
  out: number[],
  vx: Float64Array,
  vz: Float64Array,
  a: number,
  b: number,
  c: number,
): void {
  // In Three.js Y-up right-handed coords, (p1 - p0) x (p2 - p0) has y = (z1 - z0)(x2 - x0) - (x1 - x0)(z2 - z0).
  const ny = (vz[b] - vz[a]) * (vx[c] - vx[a]) - (vx[b] - vx[a]) * (vz[c] - vz[a])
  if (ny >= 0) out.push(a, b, c)
  else out.push(a, c, b)
}

function evalTriH(
  vx: Float64Array,
  vz: Float64Array,
  h: Float32Array,
  a: number,
  b: number,
  c: number,
  px: number,
  pz: number,
): { y: number; minW: number } | null {
  const x0 = vx[a]
  const z0 = vz[a]
  const x1 = vx[b]
  const z1 = vz[b]
  const x2 = vx[c]
  const z2 = vz[c]
  const den = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2)
  if (Math.abs(den) < 1e-12) return null
  const w0 = ((z1 - z2) * (px - x2) + (x2 - x1) * (pz - z2)) / den
  const w1 = ((z2 - z0) * (px - x2) + (x0 - x2) * (pz - z2)) / den
  const w2 = 1 - w0 - w1
  return { y: w0 * h[a] + w1 * h[b] + w2 * h[c], minW: Math.min(w0, w1, w2) }
}

/** Emit one half `(a, b, c)` of a 2x2 super-cell, subdividing outer edges `(a, b)` / `(b, c)` where a neighbor is refined. */
function emitConformingHalf(
  out: number[],
  vx: Float64Array,
  vz: Float64Array,
  a: number,
  b: number,
  c: number,
  midAB: number,
  midBC: number,
): void {
  if (midAB < 0 && midBC < 0) {
    pushUpTri(out, vx, vz, a, b, c)
  } else if (midAB >= 0 && midBC < 0) {
    pushUpTri(out, vx, vz, a, midAB, c)
    pushUpTri(out, vx, vz, midAB, b, c)
  } else if (midAB < 0 && midBC >= 0) {
    pushUpTri(out, vx, vz, a, b, midBC)
    pushUpTri(out, vx, vz, a, midBC, c)
  } else {
    pushUpTri(out, vx, vz, midAB, b, midBC)
    const d0 = (vx[c] - vx[midAB]) ** 2 + (vz[c] - vz[midAB]) ** 2
    const d1 = (vx[midBC] - vx[a]) ** 2 + (vz[midBC] - vz[a]) ** 2
    if (d0 <= d1) {
      pushUpTri(out, vx, vz, a, midAB, c)
      pushUpTri(out, vx, vz, midAB, midBC, c)
    } else {
      pushUpTri(out, vx, vz, a, midAB, midBC)
      pushUpTri(out, vx, vz, a, midBC, c)
    }
  }
}

/** Emit a 1x1 fine quad split along its shorter XZ diagonal (preferring an all-lake diagonal when straddling a shoreline). */
function emitFineQuad(
  out: number[],
  vx: Float64Array,
  vz: Float64Array,
  q00: number,
  q10: number,
  q01: number,
  q11: number,
  lakeId?: Int32Array,
): void {
  const d0 = (vx[q11] - vx[q00]) ** 2 + (vz[q11] - vz[q00]) ** 2
  const d1 = (vx[q01] - vx[q10]) ** 2 + (vz[q01] - vz[q10]) ** 2
  const d0Lake = lakeId !== undefined && lakeId[q00] >= 0 && lakeId[q11] >= 0
  const d1Lake = lakeId !== undefined && lakeId[q01] >= 0 && lakeId[q10] >= 0
  const useD0 = d0Lake !== d1Lake ? d0Lake : d0 <= d1
  if (useD0) {
    pushUpTri(out, vx, vz, q00, q01, q11)
    pushUpTri(out, vx, vz, q00, q11, q10)
  } else {
    pushUpTri(out, vx, vz, q00, q01, q10)
    pushUpTri(out, vx, vz, q10, q01, q11)
  }
}

/**
 * Emit a conforming adaptive far terrain mesh over a patch's `(nx, nz)` grid.
 * Retains full resolution on every coastal and lake super-cell and every
 * interior cell whose coarse surface exceeds `FAR_TERRAIN_MAX_ERR` or submerges
 * land, stitches refined-to-coarse boundaries with conforming edges, and
 * returns per-vertex `farY` heights so the near mesh geomorphs continuously out
 * of the far surface.
 */
function collectAdaptiveFarTerrain(
  nx: number,
  nz: number,
  vx: Float64Array,
  vz: Float64Array,
  h: Float32Array,
  land: Uint8Array,
  lakeId: Int32Array,
): { tris: number[]; farY: Float32Array } {
  const cols = Math.ceil((nx - 1) / 2)
  const rows = Math.ceil((nz - 1) / 2)
  const active = new Uint8Array(cols * rows)
  const split = new Uint8Array(cols * rows)

  for (let cj = 0; cj < rows; cj++) {
    const j0 = cj * 2
    const j1 = Math.min(j0 + 2, nz - 1)
    for (let ci = 0; ci < cols; ci++) {
      const i0 = ci * 2
      const i1 = Math.min(i0 + 2, nx - 1)
      let anyLand = false
      let anySea = false
      let anyLake = false
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const u = j * nx + i
          if (land[u] === 1) anyLand = true
          else anySea = true
          if (lakeId[u] >= 0) anyLake = true
        }
      }
      if (!anyLand) continue
      const idx = cj * cols + ci
      active[idx] = 1
      if (anySea || anyLake) {
        split[idx] = 1
        continue
      }
      const p00 = j0 * nx + i0
      const p10 = j0 * nx + i1
      const p01 = j1 * nx + i0
      const p11 = j1 * nx + i1
      const d0 = (vx[p11] - vx[p00]) ** 2 + (vz[p11] - vz[p00]) ** 2
      const d1 = (vx[p01] - vx[p10]) ** 2 + (vz[p01] - vz[p10]) ** 2
      const tA: [number, number, number] = d0 <= d1 ? [p00, p01, p11] : [p00, p01, p10]
      const tB: [number, number, number] = d0 <= d1 ? [p00, p11, p10] : [p10, p01, p11]
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          if ((i === i0 || i === i1) && (j === j0 || j === j1)) continue
          const u = j * nx + i
          const rA = evalTriH(vx, vz, h, tA[0], tA[1], tA[2], vx[u], vz[u])
          const rB = evalTriH(vx, vz, h, tB[0], tB[1], tB[2], vx[u], vz[u])
          const best = !rA ? rB : !rB ? rA : rA.minW >= rB.minW ? rA : rB
          const ih = best ? best.y : h[u]
          if (Math.abs(h[u] - ih) > FAR_TERRAIN_MAX_ERR || ih <= SEA_Y) {
            split[idx] = 1
            break
          }
        }
        if (split[idx]) break
      }
    }
  }

  const cellStart = new Int32Array(cols * rows)
  const cellEnd = new Int32Array(cols * rows)
  let out: number[] = []
  let farY = new Float32Array(h)

  // Emit conforming triangles and verify every omitted vertex meets FAR_TERRAIN_MAX_ERR (re-splitting the rare transition cell whose edge split shifts center height past the bound).
  for (let pass = 0; pass < 3; pass++) {
    out = []
    for (let cj = 0; cj < rows; cj++) {
      const j0 = cj * 2
      const j1 = Math.min(j0 + 2, nz - 1)
      for (let ci = 0; ci < cols; ci++) {
        const idx = cj * cols + ci
        cellStart[idx] = out.length
        if (!active[idx]) {
          cellEnd[idx] = out.length
          continue
        }
        const i0 = ci * 2
        const i1 = Math.min(i0 + 2, nx - 1)
        if (split[idx]) {
          for (let j = j0; j < j1; j++) {
            for (let i = i0; i < i1; i++) {
              const q00 = j * nx + i
              const q10 = q00 + 1
              const q01 = q00 + nx
              const q11 = q01 + 1
              if (land[q00] === 1 || land[q10] === 1 || land[q01] === 1 || land[q11] === 1) {
                emitFineQuad(out, vx, vz, q00, q10, q01, q11, lakeId)
              }
            }
          }
        } else {
          const p00 = j0 * nx + i0
          const p10 = j0 * nx + i1
          const p01 = j1 * nx + i0
          const p11 = j1 * nx + i1
          const midT = cj > 0 && split[(cj - 1) * cols + ci] === 1 && i1 - i0 === 2 ? j0 * nx + i0 + 1 : -1
          const midB = cj + 1 < rows && split[(cj + 1) * cols + ci] === 1 && i1 - i0 === 2 ? j1 * nx + i0 + 1 : -1
          const midL = ci > 0 && split[cj * cols + ci - 1] === 1 && j1 - j0 === 2 ? (j0 + 1) * nx + i0 : -1
          const midR = ci + 1 < cols && split[cj * cols + ci + 1] === 1 && j1 - j0 === 2 ? (j0 + 1) * nx + i1 : -1
          const d0 = (vx[p11] - vx[p00]) ** 2 + (vz[p11] - vz[p00]) ** 2
          const d1 = (vx[p01] - vx[p10]) ** 2 + (vz[p01] - vz[p10]) ** 2
          if (d0 <= d1) {
            emitConformingHalf(out, vx, vz, p00, p01, p11, midL, midB)
            emitConformingHalf(out, vx, vz, p11, p10, p00, midR, midT)
          } else {
            emitConformingHalf(out, vx, vz, p10, p00, p01, midT, midL)
            emitConformingHalf(out, vx, vz, p01, p11, p10, midB, midR)
          }
        }
        cellEnd[idx] = out.length
      }
    }

    const usedInFar = new Uint8Array(nx * nz)
    for (let k = 0; k < out.length; k++) usedInFar[out[k]] = 1

    farY = new Float32Array(h)
    const assigned = new Uint8Array(nx * nz)
    let promoted = false
    for (let cj = 0; cj < rows; cj++) {
      const j0 = cj * 2
      const j1 = Math.min(j0 + 2, nz - 1)
      for (let ci = 0; ci < cols; ci++) {
        const idx = cj * cols + ci
        if (!active[idx] || split[idx]) continue
        const i0 = ci * 2
        const i1 = Math.min(i0 + 2, nx - 1)
        for (let j = j0; j <= j1; j++) {
          for (let i = i0; i <= i1; i++) {
            const u = j * nx + i
            if (usedInFar[u] || assigned[u]) continue
            assigned[u] = 1
            let bestW = -Infinity
            let bestY = h[u]
            const px = vx[u]
            const pz = vz[u]
            for (let nIdx = 0; nIdx < 5; nIdx++) {
              const nci = nIdx === 0 ? ci : nIdx === 1 ? ci - 1 : nIdx === 2 ? ci + 1 : ci
              const ncj = nIdx === 0 ? cj : nIdx === 3 ? cj - 1 : nIdx === 4 ? cj + 1 : cj
              if (nci < 0 || nci >= cols || ncj < 0 || ncj >= rows) continue
              const c = ncj * cols + nci
              for (let k = cellStart[c]; k < cellEnd[c]; k += 3) {
                const r = evalTriH(vx, vz, h, out[k], out[k + 1], out[k + 2], px, pz)
                if (r && r.minW > bestW) {
                  bestW = r.minW
                  bestY = r.y
                }
              }
            }
            farY[u] = bestY
            if (Math.abs(h[u] - bestY) > FAR_TERRAIN_MAX_ERR || (land[u] === 1 && bestY <= SEA_Y)) {
              split[idx] = 1
              promoted = true
            }
          }
        }
      }
    }
    if (!promoted) break
  }

  return { tris: out, farY }
}

/** Emit a conforming adaptive far shoal apron: keeps shoreline super-cells at full resolution and coarsens outer water. */
function collectAdaptiveFarShoal(
  nx: number,
  nz: number,
  vx: Float64Array,
  vz: Float64Array,
  distSea: Float32Array,
  distInland: Float32Array,
  h: Float32Array,
  land: Uint8Array,
): number[] {
  const cols = Math.ceil((nx - 1) / 2)
  const rows = Math.ceil((nz - 1) / 2)
  const active = new Uint8Array(cols * rows)
  const split = new Uint8Array(cols * rows)

  for (let cj = 0; cj < rows; cj++) {
    const j0 = cj * 2
    const j1 = Math.min(j0 + 2, nz - 1)
    for (let ci = 0; ci < cols; ci++) {
      const i0 = ci * 2
      const i1 = Math.min(i0 + 2, nx - 1)
      let hasCoast = false
      let hasLow = false
      let anyLand = false
      let anySea = false
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const u = j * nx + i
          if (distSea[u] <= 2.3 && (distInland[u] <= 0.65 || h[u] <= SEA_Y + 0.025)) hasCoast = true
          if (h[u] <= SEA_Y + 0.04) hasLow = true
          if (land[u] === 1) anyLand = true
          else anySea = true
        }
      }
      if (!hasCoast || !hasLow) continue
      const idx = cj * cols + ci
      active[idx] = 1
      if (anyLand && anySea) split[idx] = 1
    }
  }

  const out: number[] = []
  for (let cj = 0; cj < rows; cj++) {
    const j0 = cj * 2
    const j1 = Math.min(j0 + 2, nz - 1)
    for (let ci = 0; ci < cols; ci++) {
      const idx = cj * cols + ci
      if (!active[idx]) continue
      const i0 = ci * 2
      const i1 = Math.min(i0 + 2, nx - 1)
      if (split[idx]) {
        for (let j = j0; j < j1; j++) {
          for (let i = i0; i < i1; i++) {
            const q00 = j * nx + i
            const q10 = q00 + 1
            const q01 = q00 + nx
            const q11 = q01 + 1
            const minDs = Math.min(distSea[q00], distSea[q10], distSea[q01], distSea[q11])
            const minH = Math.min(h[q00], h[q10], h[q01], h[q11])
            if (minDs <= 2.3 && minH <= SEA_Y + 0.025) {
              emitFineQuad(out, vx, vz, q00, q10, q01, q11)
            }
          }
        }
      } else {
        const p00 = j0 * nx + i0
        const p10 = j0 * nx + i1
        const p01 = j1 * nx + i0
        const p11 = j1 * nx + i1
        const midT = cj > 0 && split[(cj - 1) * cols + ci] === 1 && i1 - i0 === 2 ? j0 * nx + i0 + 1 : -1
        const midB = cj + 1 < rows && split[(cj + 1) * cols + ci] === 1 && i1 - i0 === 2 ? j1 * nx + i0 + 1 : -1
        const midL = ci > 0 && split[cj * cols + ci - 1] === 1 && j1 - j0 === 2 ? (j0 + 1) * nx + i0 : -1
        const midR = ci + 1 < cols && split[cj * cols + ci + 1] === 1 && j1 - j0 === 2 ? (j0 + 1) * nx + i1 : -1
        const d0 = (vx[p11] - vx[p00]) ** 2 + (vz[p11] - vz[p00]) ** 2
        const d1 = (vx[p01] - vx[p10]) ** 2 + (vz[p01] - vz[p10]) ** 2
        if (d0 <= d1) {
          emitConformingHalf(out, vx, vz, p00, p01, p11, midL, midB)
          emitConformingHalf(out, vx, vz, p11, p10, p00, midR, midT)
        } else {
          emitConformingHalf(out, vx, vz, p10, p00, p01, midT, midL)
          emitConformingHalf(out, vx, vz, p01, p11, p10, midB, midR)
        }
      }
    }
  }
  return out
}

/**
 * Build the indexed, land-only, chunked Delaunay terrain mesh, coastal
 * bathymetry apron, and flat depth-clipped alpine tarn lake mesh.
 */
export function terrainArrays(opts: TerrainArraysOptions): TerrainArrays {
  const { patches, tileMap, l3Tiles, ownerForL2, ownerForL3, contMap } = opts

  // One entry per distinct owner, for vertex metadata, lens colouring and O(1) raycast picking.
  const ownerList: PickOwner[] = []
  const ownerIdx = new Map<PickOwner, number>()
  const indexOf = (owner: PickOwner): number => {
    let idx = ownerIdx.get(owner)
    if (idx === undefined) {
      idx = ownerList.length
      ownerList.push(owner)
      ownerIdx.set(owner, idx)
    }
    return idx
  }
  const l3ByKey = new Map<string, PickOwner>()
  for (const m of l3Tiles) l3ByKey.set(key(m), ownerForL3(m))

  // The owner under (x, z): its L3 cell's, else the nearest L2 tile's (coastline and shelf vertices too).
  const resolveOwner = (x: number, z: number, fallbackContId: string): { idx: number; biomeIdx: number } => {
    const c0 = unworld({ x, z }, RADIUS)
    const m = l3ByKey.get(key(unworld({ x, z }, RADIUS * 0.5)))
    let bestT = tileMap.get(key(c0)) ?? null
    if (!bestT) {
      let bestD2 = Infinity
      for (let dq = -2; dq <= 2; dq++) {
        for (let dr = -2; dr <= 2; dr++) {
          if (Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)) > 2) continue
          const t = tileMap.get(`${c0.q + dq},${c0.r + dr}`)
          if (t) {
            const d2 = (x - t.x) * (x - t.x) + (z - t.z) * (z - t.z)
            if (d2 < bestD2) {
              bestD2 = d2
              bestT = t
            }
          }
        }
      }
    }
    const biomeIdx = biomeIndex(biomeOf(bestT?.continent ?? fallbackContId, contMap))
    if (m) return { idx: indexOf(m), biomeIdx }
    if (bestT) return { idx: indexOf(ownerForL2(bestT)), biomeIdx }
    return { idx: -1, biomeIdx }
  }

  // First pass: collect land-only near triangles, conforming adaptive far triangles, shoals, and lakes per patch.
  const patchNearTris: number[][] = []
  const patchFarTris: number[][] = []
  const patchFarY: Float32Array[] = []
  const patchLandVertMap: Int32Array[] = []
  const patchShoalNearTris: number[][] = []
  const patchShoalFarTris: number[][] = []
  const patchShoalVertMap: Int32Array[] = []
  let totalLandVerts = 0
  let totalShoalVerts = 0
  let totalLakeTris = 0

  for (const patch of patches) {
    const { mesh, distSea, distInland, h, land, lakeId } = patch
    const { V, T, nx, nz, vx, vz, verts } = mesh

    const nearTris: number[] = []
    const shoalNear: number[] = []
    for (let t = 0; t < T; t++) {
      const a = verts[3 * t]
      const b = verts[3 * t + 1]
      const c = verts[3 * t + 2]
      // Land-only: keep triangles touching at least one land vertex (includes the coastal apron down to SEA_Y, drops submerged sea triangles).
      if (land[a] === 1 || land[b] === 1 || land[c] === 1) {
        pushUpTri(nearTris, vx, vz, a, c, b)
      }
      // Coastal shoal apron at SEA_Y + 0.01: keep coastal triangles that are not completely buried under land.
      const minDs = Math.min(distSea[a], distSea[b], distSea[c])
      const minH = Math.min(h[a], h[b], h[c])
      if (minDs <= 2.3 && minH <= SEA_Y + 0.025) {
        const minDi = Math.min(distInland[a], distInland[b], distInland[c])
        if (minDi <= 0.65 || minH <= SEA_Y + 0.025) {
          pushUpTri(shoalNear, vx, vz, a, c, b)
        }
      }
    }

    const { tris: farTris, farY: pFarY } = collectAdaptiveFarTerrain(nx, nz, vx, vz, h, land, lakeId)

    const shoalFar = collectAdaptiveFarShoal(nx, nz, vx, vz, distSea, distInland, h, land)

    // Compact vertex remap for terrain (shared by near and far index buffers).
    const landMap = new Int32Array(V).fill(-1)
    for (let k = 0; k < nearTris.length; k++) {
      const u = nearTris[k]
      if (landMap[u] === -1) landMap[u] = totalLandVerts++
    }
    for (let k = 0; k < farTris.length; k++) {
      const u = farTris[k]
      if (landMap[u] === -1) landMap[u] = totalLandVerts++
    }

    // Compact vertex remap for shoal (shared by near and far shoal index buffers).
    const shoalMap = new Int32Array(V).fill(-1)
    for (let k = 0; k < shoalNear.length; k++) {
      const u = shoalNear[k]
      if (shoalMap[u] === -1) shoalMap[u] = totalShoalVerts++
    }
    for (let k = 0; k < shoalFar.length; k++) {
      const u = shoalFar[k]
      if (shoalMap[u] === -1) shoalMap[u] = totalShoalVerts++
    }

    patchNearTris.push(nearTris)
    patchFarTris.push(farTris)
    patchFarY.push(pFarY)
    patchLandVertMap.push(landMap)
    patchShoalNearTris.push(shoalNear)
    patchShoalFarTris.push(shoalFar)
    patchShoalVertMap.push(shoalMap)
    for (const lake of patch.lakes) totalLakeTris += lake.triIndices.length
  }

  // Allocate indexed terrain vertex buffers (flat facets come from dFdx/dFdy in the fragment shader).
  const positions = new Float32Array(totalLandVerts * 3)
  const farY = new Float32Array(totalLandVerts)
  const normals = new Float32Array(totalLandVerts * 3)
  const uvs = new Float32Array(totalLandVerts * 2)

  const vOwnerIdx = new Int32Array(totalLandVerts)
  const vBiomeIdx = new Uint8Array(totalLandVerts)
  const vHAbove = new Float32Array(totalLandVerts)
  const vHNorm = new Float32Array(totalLandVerts)
  const vSlope = new Float32Array(totalLandVerts)
  const vAo = new Float32Array(totalLandVerts)
  const vRiverMix = new Float32Array(totalLandVerts)
  const vFlags = new Uint8Array(totalLandVerts) // bit 0: isLakeBed, bit 1: isLand
  const vNoise = new Float32Array(totalLandVerts)
  const vFine = new Float32Array(totalLandVerts)
  const vStrata = new Float32Array(totalLandVerts)

  const allNearTris: number[] = []
  const allFarTris: number[] = []
  const patchOwnerIdx: Int32Array[] = []
  const uvScale = 0.22

  for (let pi = 0; pi < patches.length; pi++) {
    const patch = patches[pi]
    const { mesh, h, slope, ao, land, riverMix, lakeId } = patch
    const { V, vx, vz } = mesh
    const fallbackCont = patch.id
    const nearTris = patchNearTris[pi]
    const farTris = patchFarTris[pi]
    const pFarY = patchFarY[pi]
    const landMap = patchLandVertMap[pi]

    // Area-weighted smooth vertex normals and incident triangle slope over land-only triangles.
    const smoothNx = new Float32Array(V)
    const smoothNy = new Float32Array(V)
    const smoothNz = new Float32Array(V)
    const triSlopeSum = new Float32Array(V)
    const triSlopeCnt = new Uint16Array(V)
    for (let k = 0; k < nearTris.length; k += 3) {
      const a = nearTris[k]
      const b = nearTris[k + 1]
      const c = nearTris[k + 2]
      const e1x = vx[b] - vx[a]
      const e1y = h[b] - h[a]
      const e1z = vz[b] - vz[a]
      const e2x = vx[c] - vx[a]
      const e2y = h[c] - h[a]
      const e2z = vz[c] - vz[a]
      let nx = e1y * e2z - e1z * e2y
      let ny = e1z * e2x - e1x * e2z
      let nz = e1x * e2y - e1y * e2x
      if (ny < 0) {
        nx = -nx
        ny = -ny
        nz = -nz
      }
      smoothNx[a] += nx
      smoothNy[a] += ny
      smoothNz[a] += nz
      smoothNx[b] += nx
      smoothNy[b] += ny
      smoothNz[b] += nz
      smoothNx[c] += nx
      smoothNy[c] += ny
      smoothNz[c] += nz

      const fl = Math.hypot(nx, ny, nz) || 1
      const tSlope = Math.hypot(nx / fl, nz / fl) / Math.max(0.12, ny / fl)
      triSlopeSum[a] += tSlope
      triSlopeCnt[a]++
      triSlopeSum[b] += tSlope
      triSlopeCnt[b]++
      triSlopeSum[c] += tSlope
      triSlopeCnt[c]++
    }

    // Resolve owner & biome only for vertices used by land, shoal, or lakes.
    const shoalMap = patchShoalVertMap[pi]
    const pOwnerIdx = new Int32Array(V).fill(-1)
    const pBiomeIdx = new Uint8Array(V)
    const needOwner = new Uint8Array(V)
    for (let u = 0; u < V; u++) {
      if (landMap[u] !== -1 || shoalMap[u] !== -1) needOwner[u] = 1
    }
    for (const lake of patch.lakes) {
      for (let k = 0; k < lake.triIndices.length; k++) {
        const t = lake.triIndices[k]
        needOwner[mesh.verts[3 * t]] = 1
        needOwner[mesh.verts[3 * t + 1]] = 1
        needOwner[mesh.verts[3 * t + 2]] = 1
      }
    }
    for (let u = 0; u < V; u++) {
      if (!needOwner[u]) continue
      const resolved = resolveOwner(vx[u], vz[u], fallbackCont)
      pOwnerIdx[u] = resolved.idx
      pBiomeIdx[u] = resolved.biomeIdx
    }
    patchOwnerIdx.push(pOwnerIdx)

    // Fixed global height reference so elevation colouring is absolute across continents.
    const hScaleRef = 3.2
    for (let u = 0; u < V; u++) {
      const vi = landMap[u]
      if (vi === -1) continue
      const px = vx[u]
      const py = h[u]
      const pz = vz[u]
      positions[vi * 3] = px
      positions[vi * 3 + 1] = py
      positions[vi * 3 + 2] = pz
      farY[vi] = pFarY[u]
      uvs[vi * 2] = px * uvScale
      uvs[vi * 2 + 1] = pz * uvScale

      const nl = Math.hypot(smoothNx[u], smoothNy[u], smoothNz[u])
      if (nl > 1e-6) {
        normals[vi * 3] = smoothNx[u] / nl
        normals[vi * 3 + 1] = smoothNy[u] / nl
        normals[vi * 3 + 2] = smoothNz[u] / nl
      } else {
        normals[vi * 3] = 0
        normals[vi * 3 + 1] = 1
        normals[vi * 3 + 2] = 0
      }

      const hAbove = py - SEA_Y
      const avgTriSlope = triSlopeCnt[u] > 0 ? triSlopeSum[u] / triSlopeCnt[u] : 0
      vOwnerIdx[vi] = pOwnerIdx[u]
      vBiomeIdx[vi] = pBiomeIdx[u]
      vHAbove[vi] = hAbove
      vHNorm[vi] = Math.max(0, hAbove / hScaleRef)
      vSlope[vi] = Math.max(slope[u], avgTriSlope * 0.82)
      vAo[vi] = ao[u]
      vRiverMix[vi] = riverMix[u]
      vFlags[vi] = (lakeId[u] >= 0 ? 1 : 0) | (land[u] === 1 ? 2 : 0)
      vNoise[vi] = noise2(px * 0.24, pz * 0.24)
      vFine[vi] = noise2(px * 1.35 + 9.2, pz * 1.35 - 4.7)
      vStrata[vi] = 0.95 + 0.05 * Math.sin(py * 12.5 + px * 0.32 - pz * 0.24)
    }

    for (let k = 0; k < nearTris.length; k++) allNearTris.push(landMap[nearTris[k]])
    for (let k = 0; k < farTris.length; k++) allFarTris.push(landMap[farTris[k]])
  }

  const nearPacked = packChunkedTriangles(allNearTris, positions)
  const farPacked = packChunkedTriangles(allFarTris, positions)

  // ---------- Indexed, Chunked Coastal Bathymetry & Surf-Foam Apron ----------
  const SHOAL_Y = SEA_Y + 0.01
  const shoalPos = new Float32Array(totalShoalVerts * 3)
  const shoalDist = new Float32Array(totalShoalVerts)
  const shoalOwnerIdx = new Int32Array(totalShoalVerts)
  const allShoalNear: number[] = []
  const allShoalFar: number[] = []

  for (let pi = 0; pi < patches.length; pi++) {
    const patch = patches[pi]
    const { mesh: pm, distSea, distInland } = patch
    const { V, vx, vz } = pm
    const pOwner = patchOwnerIdx[pi]
    const shoalMap = patchShoalVertMap[pi]

    for (let u = 0; u < V; u++) {
      const si = shoalMap[u]
      if (si === -1) continue
      shoalPos[si * 3] = vx[u]
      shoalPos[si * 3 + 1] = SHOAL_Y
      shoalPos[si * 3 + 2] = vz[u]
      shoalDist[si] = distSea[u] > 0 ? distSea[u] : -distInland[u]
      shoalOwnerIdx[si] = pOwner[u]
    }
    const sNear = patchShoalNearTris[pi]
    const sFar = patchShoalFarTris[pi]
    for (let k = 0; k < sNear.length; k++) allShoalNear.push(shoalMap[sNear[k]])
    for (let k = 0; k < sFar.length; k++) allShoalFar.push(shoalMap[sFar[k]])
  }

  const shoalNearPacked = packChunkedTriangles(allShoalNear, shoalPos)
  const shoalFarPacked = packChunkedTriangles(allShoalFar, shoalPos)

  // ---------- Flat Depth-Clipped Alpine Tarn Lakes ----------
  let lake: TerrainArrays['lake'] = null
  if (totalLakeTris > 0) {
    const lakeVertCount = totalLakeTris * 3
    const lakePos = new Float32Array(lakeVertCount * 3)
    const lakeDepths = new Float32Array(lakeVertCount)
    const lakeOwnerIdxs = new Int32Array(lakeVertCount)
    let li = 0
    for (let pi = 0; pi < patches.length; pi++) {
      const patch = patches[pi]
      const { mesh: pm, h } = patch
      const { vx, vz, verts } = pm
      const pOwner = patchOwnerIdx[pi]
      for (const lake of patch.lakes) {
        const wy = lake.waterY
        const tris = lake.triIndices
        for (let k = 0; k < tris.length; k++) {
          const t = tris[k]
          const a = verts[3 * t]
          const b = verts[3 * t + 1]
          const c = verts[3 * t + 2]
          const ids = [a, c, b]
          for (let m = 0; m < 3; m++) {
            const u = ids[m]
            const px = vx[u]
            const pz = vz[u]
            lakePos[li * 3] = px
            lakePos[li * 3 + 1] = wy
            lakePos[li * 3 + 2] = pz
            lakeDepths[li] = Math.max(0, wy - h[u])
            lakeOwnerIdxs[li] = pOwner[u]
            li++
          }
        }
      }
    }

    lake = { pos: lakePos, depths: lakeDepths, ownerIdx: lakeOwnerIdxs }
  }

  const l2Owners = new Map<string, PickOwner>()
  for (const [k, t] of tileMap) l2Owners.set(k, ownerForL2(t))
  return {
    positions,
    farY,
    normals,
    uvs,
    indices: nearPacked.indices,
    chunks: nearPacked.chunks,
    farIndices: farPacked.indices,
    farChunks: farPacked.chunks,
    vOwnerIdx,
    vBiomeIdx,
    vHAbove,
    vHNorm,
    vSlope,
    vAo,
    vRiverMix,
    vFlags,
    vNoise,
    vFine,
    vStrata,
    owners: ownerList,
    l3Owners: l3ByKey,
    l2Owners,
    shoalPos,
    shoalDist,
    shoalOwnerIdx,
    shoalIndices: shoalNearPacked.indices,
    shoalChunks: shoalNearPacked.chunks,
    shoalFarIndices: shoalFarPacked.indices,
    shoalFarChunks: shoalFarPacked.chunks,
    lake,
    triCount: nearPacked.indices.length / 3,
    farTriCount: farPacked.indices.length / 3,
  }
}

/** Bake untinted elevation/biome/cliff/snow vertex base colours (gamma-2.0 encoded Uint8) once per world load. */
function bakeBaseColors(
  a: TerrainArrays,
  p: SchemePalette,
  bp: Record<BiomeId, BiomePalette>,
  night: boolean,
  out: Uint8Array,
): void {
  const { vBiomeIdx, vHAbove, vHNorm, vSlope, vAo, vRiverMix, vFlags, vNoise, vFine, vStrata } = a
  const totalVerts = a.positions.length / 3
  const cTmp = new THREE.Color()
  const cCliff = new THREE.Color()
  const cShallow = new THREE.Color(p.shallow)
  const cRiverBed = new THREE.Color(night ? '#263844' : '#4a5a5c')
  const makePal = (src: BiomePalette) => ({
    sand: new THREE.Color(src.sand),
    granite: new THREE.Color(src.granite),
    slate: new THREE.Color(src.slate),
    snow: new THREE.Color(src.snow),
    valley: new THREE.Color(src.valley),
    meadow: new THREE.Color(src.meadow),
    land: new THREE.Color(src.land),
    highland: new THREE.Color(src.highland),
    alpine: new THREE.Color(src.alpine),
  })
  const pals = [makePal(bp.mediterranean), makePal(bp.temperate), makePal(bp.savanna), makePal(bp.nordic)]

  for (let i = 0; i < totalVerts; i++) {
    const pal = pals[vBiomeIdx[i]]
    const hAbove = vHAbove[i]
    const hn = vHNorm[i]
    const sl = vSlope[i]
    const flags = vFlags[i]
    const isLand = (flags & 2) !== 0
    const isLakeBed = (flags & 1) !== 0
    const rMix = vRiverMix[i]
    const nVal = vNoise[i]
    const fineN = vFine[i]

    if (!isLand || hAbove <= 0.01) {
      const tShore = smoothstep(-0.34, 0.02, hAbove)
      cTmp.copy(cShallow).lerp(pal.sand, tShore * 0.85)
    } else {
      const hnMod = clamp(hn + nVal * 0.055, 0, 1.2)
      cTmp.copy(pal.valley).lerp(pal.land, clamp(hnMod / 0.16, 0, 1))
      if (hnMod > 0.13) {
        cTmp.lerp(pal.meadow, clamp((hnMod - 0.13) / 0.16, 0, 1) * (0.62 + nVal * 0.28))
      }
      if (hnMod > 0.27) {
        cTmp.lerp(pal.highland, clamp((hnMod - 0.27) / 0.2, 0, 1))
      }
      if (hnMod > 0.44) {
        cTmp.lerp(pal.alpine, clamp((hnMod - 0.44) / 0.22, 0, 1))
      }
      if (hAbove < 0.16 && sl < 0.58) {
        const sandW = (1 - hAbove / 0.16) * (1 - sl / 0.58) * 0.92
        cTmp.lerp(pal.sand, sandW)
      }
      if (rMix > 0.04 && !isLakeBed) {
        cTmp.lerp(pal.valley, clamp(rMix * 0.72, 0, 0.72))
        if (rMix > 0.55) {
          cTmp.lerp(cRiverBed, clamp((rMix - 0.55) * 1.25, 0, 0.55))
        }
      }
      if (isLakeBed) {
        cTmp.lerp(cRiverBed, 0.58)
      }
      if (sl > 0.29 || (hn > 0.46 && hAbove > 1.25)) {
        const slopeRock = clamp((sl - 0.29) / 0.38, 0, 1)
        const altRock = clamp((hn - 0.46) / 0.26, 0, 1) * 0.72
        const rockT = Math.max(slopeRock, altRock) * 0.95
        const slateT = clamp((sl - 0.55) / 0.62, 0, 1)
        cCliff.copy(pal.granite).lerp(pal.slate, slateT)
        cCliff.multiplyScalar(vStrata[i])
        cTmp.lerp(cCliff, rockT)
      }
      if (hn > 0.62 && hAbove > 1.75) {
        const snowElev = clamp((hn - 0.62) / 0.24, 0, 1)
        const snowHold = clamp(1 - (sl - 0.48) / 0.68, 0, 1)
        const crestCap = clamp((hn - 0.82) / 0.16, 0, 1) * 0.58
        const snowW = clamp(snowElev * (0.22 + 0.78 * snowHold) + crestCap, 0, 1)
        cTmp.lerp(pal.snow, snowW)
      }
      cTmp.multiplyScalar(vAo[i] * (1 + fineN * 0.036))
    }

    // Gamma-2.0 encode into Uint8 so dark night slopes retain 16-bit shadow precision at half the GPU memory.
    out[i * 3] = Math.round(Math.sqrt(clamp(cTmp.r, 0, 1)) * 255)
    out[i * 3 + 1] = Math.round(Math.sqrt(clamp(cTmp.g, 0, 1)) * 255)
    out[i * 3 + 2] = Math.round(Math.sqrt(clamp(cTmp.b, 0, 1)) * 255)
  }
}

/** The indexed, chunk-compacted land, shoal and lake meshes over terrain arrays, with GPU cover tint, borders, and derivative facets. */
export function buildDelaunayTerrain(
  a: TerrainArrays,
  coverData: CoverMapData,
  detailTexture: THREE.CanvasTexture | null = null,
  palettes?: TerrainColorPalettes,
): ErodedTerrainResult {
  const { positions, normals, uvs } = a
  const { owners: ownerList, shoalPos, shoalDist, shoalOwnerIdx } = a
  const totalVerts = positions.length / 3
  const shoalVertCount = shoalDist.length
  const dayColors = new Uint8Array(totalVerts * 3)
  const nightColors = new Uint8Array(totalVerts * 3)
  const shoalCol = new Float32Array(shoalVertCount * 4)

  let bakedDay = false
  let bakedNight = false
  if (palettes) {
    bakeBaseColors(a, palettes.day.scheme, palettes.day.biomes, false, dayColors)
    bakeBaseColors(a, palettes.night.scheme, palettes.night.biomes, true, nightColors)
    bakedDay = true
    bakedNight = true
  }

  const activeIndices = new Uint32Array(Math.max(a.indices.length, a.farIndices.length))
  activeIndices.set(a.indices)
  const indexAttr = new THREE.BufferAttribute(activeIndices, 1)
  indexAttr.setUsage(THREE.DynamicDrawUsage)

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('aFarY', new THREE.BufferAttribute(a.farY, 1))
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  const dayColorAttr = new THREE.BufferAttribute(dayColors, 3, true)
  const nightColorAttr = new THREE.BufferAttribute(nightColors, 3, true)
  geo.setAttribute('color', dayColorAttr)
  geo.setAttribute('aNightColor', nightColorAttr)
  geo.setIndex(indexAttr)
  geo.setDrawRange(0, a.indices.length)
  geo.computeBoundingSphere()

  const mat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    vertexColors: true,
    map: detailTexture,
    roughness: 0.88,
    metalness: 0.02,
  })
  const cover = attachCoverShader(mat, coverData)

  const mesh = new THREE.Mesh(geo, mat)
  mesh.castShadow = true
  mesh.receiveShadow = true
  mesh.frustumCulled = false
  mesh.userData.isTerrainMesh = true
  mesh.userData.tier = 'all'

  const shoalActiveIndices = new Uint32Array(Math.max(a.shoalIndices.length, a.shoalFarIndices.length))
  shoalActiveIndices.set(a.shoalIndices)
  const shoalIndexAttr = new THREE.BufferAttribute(shoalActiveIndices, 1)
  shoalIndexAttr.setUsage(THREE.DynamicDrawUsage)

  const shoalGeo = new THREE.BufferGeometry()
  shoalGeo.setAttribute('position', new THREE.BufferAttribute(shoalPos, 3))
  const shoalColAttr = new THREE.BufferAttribute(shoalCol, 4)
  shoalGeo.setAttribute('color', shoalColAttr)
  shoalGeo.setIndex(shoalIndexAttr)
  shoalGeo.setDrawRange(0, a.shoalIndices.length)
  const shoalMat = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
  })
  const shoalMesh = new THREE.Mesh(shoalGeo, shoalMat)
  shoalMesh.renderOrder = 1
  shoalMesh.frustumCulled = false
  shoalMesh.userData.tier = 'all'

  let terrainFarMode: boolean | null = null
  let terrainMask = new Uint8Array(Math.max(a.chunks.length, a.farChunks.length))
  let shoalMask = new Uint8Array(Math.max(a.shoalChunks.length, a.shoalFarChunks.length))

  function updateVisibleChunks(
    upp: number,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
  ): { terrainTris: number; shoalTris: number } {
    const far = useFarTerrain(upp)
    const lodSwitched = far !== terrainFarMode
    if (lodSwitched) {
      terrainFarMode = far
      terrainMask.fill(2)
      shoalMask.fill(2)
    }

    const tChunks = far ? a.farChunks : a.chunks
    const tMaster = far ? a.farIndices : a.indices
    const tRes = compactChunkIndices(tMaster, tChunks, minX, maxX, minZ, maxZ, activeIndices, terrainMask, lodSwitched)
    if (tRes.changed) {
      geo.setDrawRange(0, tRes.count)
      if (tRes.count > 0) {
        indexAttr.clearUpdateRanges()
        indexAttr.addUpdateRange(0, tRes.count)
        indexAttr.needsUpdate = true
      }
    }

    const sChunks = far ? a.shoalFarChunks : a.shoalChunks
    const sMaster = far ? a.shoalFarIndices : a.shoalIndices
    const sRes = compactChunkIndices(sMaster, sChunks, minX, maxX, minZ, maxZ, shoalActiveIndices, shoalMask, lodSwitched)
    if (sRes.changed) {
      shoalGeo.setDrawRange(0, sRes.count)
      if (sRes.count > 0) {
        shoalIndexAttr.clearUpdateRanges()
        shoalIndexAttr.addUpdateRange(0, sRes.count)
        shoalIndexAttr.needsUpdate = true
      }
    }

    return { terrainTris: tRes.count / 3, shoalTris: sRes.count / 3 }
  }

  let lakeMesh: THREE.Mesh | null = null
  let lakeColAttr: THREE.BufferAttribute | null = null
  const lakeDepths = a.lake?.depths ?? null
  const lakeOwnerIdxs = a.lake?.ownerIdx ?? null
  const lakeVertCount = lakeDepths?.length ?? 0
  if (a.lake) {
    const lakeCol = new Float32Array(lakeVertCount * 3)
    const lakeGeo = new THREE.BufferGeometry()
    lakeGeo.setAttribute('position', new THREE.BufferAttribute(a.lake.pos, 3))
    lakeColAttr = new THREE.BufferAttribute(lakeCol, 3)
    lakeGeo.setAttribute('color', lakeColAttr)
    lakeGeo.computeVertexNormals()
    const lakeMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      roughness: 0.14,
      metalness: 0.16,
      transparent: true,
      opacity: 0.93,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    })
    lakeMesh = new THREE.Mesh(lakeGeo, lakeMat)
    lakeMesh.receiveShadow = true
    lakeMesh.renderOrder = 1
    lakeMesh.userData.tier = 'all'
  }

  // ---------- Fast Sunlit Cartographic Color & Hover-Lens Updater ----------
  // Terrain day/night & lens colours are driven by GPU uniforms + the tiny per-region
  // lens texture in `cover`; this updater only refreshes the coastal shoal and lake meshes.
  const cTmp = new THREE.Color()
  const cGrey = new THREE.Color()
  const cShared = new THREE.Color()
  const cShallow = new THREE.Color()
  const cFoam = new THREE.Color()
  const cSea = new THREE.Color()
  const cLakeShallow = new THREE.Color()
  const cLakeDeep = new THREE.Color()
  const cShelf = new THREE.Color()
  const cFoamShallow = new THREE.Color()

  function updateColors(
    p: SchemePalette,
    bp: Record<BiomeId, BiomePalette>,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void {
    // Lazy bake fallback when `palettes` was not supplied to `buildDelaunayTerrain`.
    if (!night && !bakedDay) {
      bakeBaseColors(a, p, bp, false, dayColors)
      dayColorAttr.needsUpdate = true
      bakedDay = true
    } else if (night && !bakedNight) {
      bakeBaseColors(a, p, bp, true, nightColors)
      nightColorAttr.needsUpdate = true
      bakedNight = true
    }

    // Update GPU uniforms + tiny per-region lens texture (no terrain vertex loop).
    cover.setLighting(night, lens, p.shared, matchesFn)

    cShallow.set(p.shallow)
    cFoam.set(p.foam)
    cSea.set(p.sea)
    cShared.set(p.shared)
    cLakeShallow.set(night ? '#2e6f82' : '#5ab7c2')
    cLakeDeep.set(night ? '#19445c' : '#35809c')

    // Precompute lens match status per unique owner once for shoal/lake vertices.
    const ownerHit = new Uint8Array(ownerList.length)
    if (lens) {
      for (let i = 0; i < ownerList.length; i++) {
        ownerHit[i] = matchesFn(ownerList[i]) ? 1 : 0
      }
    }

    const dimMul = night ? 0.18 : 0.26

    // Update coastal shoal & surf foam vertex colors
    const sArr = shoalColAttr.array as Float32Array
    cShelf.copy(cShallow).lerp(cSea, 0.56)
    cFoamShallow.copy(cFoam).lerp(cShallow, 0.62)
    for (let i = 0; i < shoalVertCount; i++) {
      const oIdx = shoalOwnerIdx[i]
      const owner = oIdx >= 0 ? ownerList[oIdx] : null
      const isHit = !lens || (oIdx >= 0 && ownerHit[oIdx] === 1)
      const dim = isHit ? 1 : night ? 0.22 : 0.3
      const sharedEdge = Boolean(owner?.shared && lens?.type === 'shared')
      const d = shoalDist[i]
      let alpha: number

      if (d <= 0.16) {
        const f = clamp(d / 0.16, 0, 1)
        cTmp.copy(cFoam).lerp(cFoamShallow, f)
        if (sharedEdge) cTmp.lerp(cShared, 0.44 - f * 0.12)
        alpha = ((night ? 0.48 : 0.78) * (1 - f) + (night ? 0.36 : 0.58) * f) * dim
      } else if (d <= 0.62) {
        const f = (d - 0.16) / 0.46
        cTmp.copy(cFoamShallow).lerp(cShallow, f)
        if (sharedEdge) cTmp.lerp(cShared, 0.32 - f * 0.1)
        alpha = ((night ? 0.36 : 0.58) * (1 - f) + (night ? 0.25 : 0.38) * f) * dim
      } else if (d <= 1.38) {
        const f = (d - 0.62) / 0.76
        cTmp.copy(cShallow).lerp(cShelf, f)
        if (sharedEdge) cTmp.lerp(cShared, 0.22 * (1 - f))
        alpha = ((night ? 0.25 : 0.38) * (1 - f) + (night ? 0.1 : 0.16) * f) * dim
      } else if (d <= 2.18) {
        const f = smoothstep(1.38, 2.18, d)
        cTmp.copy(cShelf).lerp(cSea, f)
        alpha = (night ? 0.1 : 0.16) * (1 - f) * dim
      } else {
        cTmp.copy(cSea)
        alpha = 0
      }

      if (lens && !isHit) {
        const lum = cTmp.r * 0.2126 + cTmp.g * 0.7152 + cTmp.b * 0.0722
        cGrey.setScalar(lum)
        cTmp.lerp(cGrey, 0.82).multiplyScalar(night ? 0.22 : 0.32)
      }
      sArr[i * 4] = cTmp.r
      sArr[i * 4 + 1] = cTmp.g
      sArr[i * 4 + 2] = cTmp.b
      sArr[i * 4 + 3] = alpha
    }
    shoalColAttr.needsUpdate = true

    // Update alpine tarn lake vertex colors
    if (lakeColAttr && lakeDepths && lakeOwnerIdxs) {
      const lArr = lakeColAttr.array as Float32Array
      for (let i = 0; i < lakeVertCount; i++) {
        const depth = lakeDepths[i]
        const dt = clamp(depth / 0.22, 0, 1)
        cTmp.copy(cLakeShallow).lerp(cLakeDeep, dt)
        if (depth < 0.045) {
          cTmp.lerp(cFoam, (1 - depth / 0.045) * (night ? 0.18 : 0.34))
        }
        if (lens) {
          const oIdx = lakeOwnerIdxs[i]
          const isHit = oIdx >= 0 && ownerHit[oIdx] === 1
          if (!isHit) {
            const lum = cTmp.r * 0.2126 + cTmp.g * 0.7152 + cTmp.b * 0.0722
            cGrey.setScalar(lum)
            cTmp.lerp(cGrey, 0.82).multiplyScalar(dimMul)
          }
        }
        lArr[i * 3] = cTmp.r
        lArr[i * 3 + 1] = cTmp.g
        lArr[i * 3 + 2] = cTmp.b
      }
      lakeColAttr.needsUpdate = true
    }
  }

  return { mesh, shoalMesh, lakeMesh, cover, updateColors, updateVisibleChunks, triCount: a.triCount, farTriCount: a.farTriCount }
}

/**
 * Build continuous Chaikin-smoothed organic drainage river ribbons tucked neatly
 * inside carved valleys, tapering from alpine brooks to flared coastal estuaries.
 */
export interface RiverWaterArrays {
  positions: Float32Array
  uvs: Float32Array
  /** Per-vertex river half-width in world units, used for zoom-aware thinning and tributary hierarchy. */
  widths: Float32Array
  /** Each triangle's owner. */
  owners: TileOwner[]
}

/** Smooth `[0, 1]` transition across region-to-continent zoom where rivers narrow and subordinate tributaries recede. */
export function riverZoomFactor(upp: number): number {
  return smoothstep(0.04, 0.09, upp)
}

/** Smooth `[0, 1]` world-zoom fade so continental drainage stays quiet when viewing the whole archipelago. */
export function riverWorldFade(upp: number): number {
  return smoothstep(0.1, 0.2, upp)
}

/** The rivers' ribbons as arrays, each laid on the ground it runs over. */
export function riverWaterArrays(sampler: TerrainSampler): RiverWaterArrays {
  const positions: number[] = []
  const uvs: number[] = []
  const widths: number[] = []
  const owners: TileOwner[] = []

  for (const rp of sampler.riverPaths) {
    const pts = rp.pts
    if (pts.length < 2) continue

    const rawY = pts.map((p, idx) => {
      const hCenter = sampler.sampleHeight(p.x, p.z)
      // Sample slight lateral edges so ribbons never dip beneath banked slopes
      const prev = pts[Math.max(0, idx - 1)]
      const next = pts[Math.min(pts.length - 1, idx + 1)]
      const tx = next.x - prev.x
      const tz = next.z - prev.z
      const tLen = Math.hypot(tx, tz) || 1
      const nx = -tz / tLen
      const nz = tx / tLen
      const hw = (p.halfW || 0.14) * 0.85
      const hL = sampler.sampleHeight(p.x - nx * hw, p.z - nz * hw)
      const hR = sampler.sampleHeight(p.x + nx * hw, p.z + nz * hw)
      const bedY = Math.max(hCenter, Math.max(hL, hR) * 0.55 + hCenter * 0.45)
      let wy = Math.max(SEA_Y + 0.024, bedY + 0.048)
      if (rp.isOutlet && p.frac > 0.8) {
        const mouthBlend = smoothstep(0.8, 1.0, p.frac)
        wy = wy * (1 - mouthBlend) + (SEA_Y + 0.016) * mouthBlend
      }
      return wy
    })

    // Enforce gentle downhill monotonicity & 3-point smoothing
    const monoY = rawY.slice()
    for (let i = 1; i < monoY.length; i++) {
      if (monoY[i] > monoY[i - 1] + 0.018) monoY[i] = monoY[i - 1] + 0.018
    }
    const smoothY = monoY.map((y, i) => {
      const yPrev = monoY[Math.max(0, i - 1)]
      const yNext = monoY[Math.min(monoY.length - 1, i + 1)]
      return Math.max(rawY[i] - 0.012, yPrev * 0.25 + y * 0.5 + yNext * 0.25)
    })

    const leftPts: Array<{ x: number; y: number; z: number }> = []
    const rightPts: Array<{ x: number; y: number; z: number }> = []
    const vCoords: number[] = []
    const halfWidths: number[] = []
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]
      const prev = pts[Math.max(0, i - 1)]
      const next = pts[Math.min(pts.length - 1, i + 1)]
      const tx = next.x - prev.x
      const tz = next.z - prev.z
      const tLen = Math.hypot(tx, tz) || 1
      const nx = -tz / tLen
      const nz = tx / tLen
      const halfW = p.halfW || 0.14
      const waterY = smoothY[i]

      leftPts.push({ x: p.x - nx * halfW, y: waterY, z: p.z - nz * halfW })
      rightPts.push({ x: p.x + nx * halfW, y: waterY, z: p.z + nz * halfW })
      vCoords.push((p.arc || 0) * 0.45)
      halfWidths.push(halfW)
    }

    for (let i = 0; i < pts.length - 1; i++) {
      const l0 = leftPts[i]
      const r0 = rightPts[i]
      const l1 = leftPts[i + 1]
      const r1 = rightPts[i + 1]
      const v0 = vCoords[i]
      const v1 = vCoords[i + 1]
      const w0 = halfWidths[i]
      const w1 = halfWidths[i + 1]

      positions.push(l0.x, l0.y, l0.z, r0.x, r0.y, r0.z, l1.x, l1.y, l1.z)
      uvs.push(0, v0, 1, v0, 0, v1)
      widths.push(w0, w0, w1)
      owners.push(rp.owner)

      positions.push(r0.x, r0.y, r0.z, r1.x, r1.y, r1.z, l1.x, l1.y, l1.z)
      uvs.push(1, v0, 1, v1, 0, v1)
      widths.push(w0, w1, w1)
      owners.push(rp.owner)
    }
  }
  return {
    positions: new Float32Array(positions),
    uvs: new Float32Array(uvs),
    widths: new Float32Array(widths),
    owners,
  }
}

/** The rivers' water mesh over its arrays, with zoom-aware thinning and colouring. */
export function buildRiverWaterMesh(
  { positions, uvs, widths, owners }: RiverWaterArrays,
  riverTexture: THREE.CanvasTexture | null,
): RiverWaterResult {
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geo.setAttribute('aRiverHalfW', new THREE.BufferAttribute(widths, 1))
  const colors = new Float32Array(positions.length)
  const colorAttr = new THREE.Float32BufferAttribute(colors, 3)
  geo.setAttribute('color', colorAttr)
  geo.computeVertexNormals()

  const uniforms = {
    uRiverZoom: { value: 0.0 },
    uRiverWorldFade: { value: 0.0 },
  }

  const mat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    vertexColors: true,
    map: riverTexture || null,
    roughness: 0.2,
    metalness: 0.14,
    emissive: '#1e5b6e',
    emissiveIntensity: 0.09,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })

  mat.customProgramCacheKey = () => 'river-water-v1'
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aRiverHalfW;
varying float vRiverHalfW;
varying float vRiverU;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vRiverHalfW = aRiverHalfW;
#ifdef USE_UV
vRiverU = uv.x;
#else
vRiverU = 0.5;
#endif`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uRiverZoom;
uniform float uRiverWorldFade;
varying float vRiverHalfW;
varying float vRiverU;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
float rBankDist = abs(vRiverU - 0.5) * 2.0;
float rOuter = mix(1.0, 0.52, uRiverZoom);
float rInner = mix(0.88, 0.12, uRiverZoom);
float rProfile = 1.0 - smoothstep(rInner, rOuter, rBankDist);
float rProm = smoothstep(0.085, 0.19, vRiverHalfW);
float rScaleAlpha = mix(1.0, mix(0.20, 0.64, rProm), uRiverZoom);
float rWorldAlpha = mix(1.0, mix(0.12, 0.48, rProm), uRiverWorldFade);
diffuseColor.a *= rProfile * rScaleAlpha * rWorldAlpha;
if (diffuseColor.a < 0.015) discard;`,
      )
  }

  const mesh = new THREE.Mesh(geo, mat)
  mesh.receiveShadow = true
  mesh.renderOrder = 2
  mesh.userData.tier = 'all'
  mesh.userData.isRiverMesh = true

  const cBase = new THREE.Color()
  const cDim = new THREE.Color()
  const cGrey = new THREE.Color()
  const cShared = new THREE.Color()
  const cHit = new THREE.Color()
  let baseEmissive = 0.09

  function setView(upp: number): void {
    const z = riverZoomFactor(upp)
    uniforms.uRiverZoom.value = z
    uniforms.uRiverWorldFade.value = riverWorldFade(upp)
    mat.emissiveIntensity = baseEmissive * (1 - 0.7 * z)
  }

  function updateColors(
    p: SchemePalette,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void {
    cBase.set(night ? '#255c78' : '#4696ab')
    cShared.set(p.shared)
    const dimMul = night ? 0.18 : 0.26
    const lum = cBase.r * 0.2126 + cBase.g * 0.7152 + cBase.b * 0.0722
    cGrey.setScalar(lum)
    cDim.copy(cBase).lerp(cGrey, 0.82).multiplyScalar(dimMul)

    mat.emissive.set(night ? '#123850' : '#1e5b6e')
    mat.roughness = night ? 0.22 : 0.2
    mat.metalness = 0.14
    baseEmissive = lens ? 0.03 : night ? 0.16 : 0.09
    mat.emissiveIntensity = baseEmissive * (1 - 0.7 * uniforms.uRiverZoom.value)

    const arr = colorAttr.array as Float32Array
    const sharedMix = lens?.type === 'search' ? 0.16 : 0.1
    for (let f = 0; f < owners.length; f++) {
      const owner = owners[f]
      const isHit = !lens || matchesFn(owner)
      let col: THREE.Color
      if (!isHit) {
        col = cDim
      } else if (lens && (lens.type === 'shared' || lens.type === 'search') && owner.isTile) {
        col = cHit.copy(cBase).lerp(cShared, sharedMix)
      } else {
        col = cBase
      }
      const base = f * 9
      arr[base] = col.r
      arr[base + 1] = col.g
      arr[base + 2] = col.b
      arr[base + 3] = col.r
      arr[base + 4] = col.g
      arr[base + 5] = col.b
      arr[base + 6] = col.r
      arr[base + 7] = col.g
      arr[base + 8] = col.b
    }
    colorAttr.needsUpdate = true
  }

  return { mesh, setView, updateColors }
}
