// Pure geometry and typed-array builders for the Fleet Map terrain, coastal
// shoal apron, alpine tarn lakes, and organic drainage river ribbons.
// Keeps zero DOM and zero three.js imports so the world worker stays lean.
import { SEA_Y, type TerrainPatch } from './geomorphology.js'
import { RADIUS, biomeOf, key, unworld } from './layout.js'
import { TERRAIN_CHUNK, type TerrainChunk } from './lod.js'
import { RIVER_LOOK } from './lookTuning.js'
import type {
  BiomeId,
  FineTile,
  MicroHex,
  PickOwner,
  PlacedContinent,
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

/**
 * Build continuous Chaikin-smoothed organic drainage river ribbons tucked neatly
 * inside carved valleys, tapering from alpine brooks to flared coastal estuaries.
 */
export interface RiverWaterArrays {
  positions: Float32Array
  uvs: Float32Array
  /** Per-vertex river half-width in world units, used for zoom-aware thinning and tributary hierarchy. */
  widths: Float32Array
  /** Per-vertex Y lift applied at `uLodMorph = 1` so rivers stay above the adaptive far terrain mesh at C/W zoom. */
  farLift: Float32Array
  /** Each triangle's owner. */
  owners: TileOwner[]
}

/** Smooth `[0, 1]` transition across region-to-continent zoom where rivers narrow and subordinate tributaries recede. */
export function riverZoomFactor(upp: number): number {
  return smoothstep(RIVER_LOOK.zoomStartUpp, RIVER_LOOK.zoomEndUpp, upp)
}

/** Smooth `[0, 1]` world-zoom fade so continental drainage stays quiet when viewing the whole archipelago. */
export function riverWorldFade(upp: number): number {
  return smoothstep(RIVER_LOOK.worldFadeStartUpp, RIVER_LOOK.worldFadeEndUpp, upp)
}

function makeSurfaceEvaluator(
  positions: Float32Array,
  indices: Uint32Array,
): (px: number, pz: number) => number | null {
  const CELL = 2
  const grid = new Map<number, number[]>()
  const gk = (gx: number, gz: number): number => ((gx + 16384) << 15) | (gz + 16384)
  for (let k = 0; k < indices.length; k += 3) {
    const a = indices[k]
    const b = indices[k + 1]
    const c = indices[k + 2]
    const ax = positions[a * 3]
    const az = positions[a * 3 + 2]
    const bx = positions[b * 3]
    const bz = positions[b * 3 + 2]
    const cx = positions[c * 3]
    const cz = positions[c * 3 + 2]
    const x0 = Math.floor(Math.min(ax, bx, cx) / CELL)
    const x1 = Math.floor(Math.max(ax, bx, cx) / CELL)
    const z0 = Math.floor(Math.min(az, bz, cz) / CELL)
    const z1 = Math.floor(Math.max(az, bz, cz) / CELL)
    for (let gx = x0; gx <= x1; gx++) {
      for (let gz = z0; gz <= z1; gz++) {
        const key = gk(gx, gz)
        let arr = grid.get(key)
        if (!arr) grid.set(key, (arr = []))
        arr.push(k)
      }
    }
  }
  return (px: number, pz: number): number | null => {
    const arr = grid.get(gk(Math.floor(px / CELL), Math.floor(pz / CELL)))
    if (!arr) return null
    let bestW = -1e-4
    let bestY: number | null = null
    for (let i = 0; i < arr.length; i++) {
      const k = arr[i]
      const a = indices[k]
      const b = indices[k + 1]
      const c = indices[k + 2]
      const x0 = positions[a * 3]
      const z0 = positions[a * 3 + 2]
      const x1 = positions[b * 3]
      const z1 = positions[b * 3 + 2]
      const x2 = positions[c * 3]
      const z2 = positions[c * 3 + 2]
      const den = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2)
      if (Math.abs(den) < 1e-12) continue
      const w0 = ((z1 - z2) * (px - x2) + (x2 - x1) * (pz - z2)) / den
      const w1 = ((z2 - z0) * (px - x2) + (x0 - x2) * (pz - z2)) / den
      const w2 = 1 - w0 - w1
      const minW = Math.min(w0, w1, w2)
      if (minW > bestW) {
        bestW = minW
        bestY = w0 * positions[a * 3 + 1] + w1 * positions[b * 3 + 1] + w2 * positions[c * 3 + 1]
      }
    }
    return bestY
  }
}

/** The rivers' ribbons as arrays, each laid on the ground it runs over and clamped to the far terrain surface when provided. */
export function riverWaterArrays(
  sampler: TerrainSampler,
  terrain?: Pick<TerrainArrays, 'positions' | 'indices' | 'farIndices'>,
): RiverWaterArrays {
  const positions: number[] = []
  const uvs: number[] = []
  const widths: number[] = []
  const farLift: number[] = []
  const owners: TileOwner[] = []
  const nearAt = terrain ? makeSurfaceEvaluator(terrain.positions, terrain.indices) : null
  const farAt = terrain ? makeSurfaceEvaluator(terrain.positions, terrain.farIndices) : null
  const edgeLift = (px: number, pz: number, wy: number): number => {
    if (!farAt || !nearAt) return FAR_TERRAIN_MAX_ERR
    const fy = farAt(px, pz)
    if (fy === null) return 0.012
    const ny = nearAt(px, pz)
    let lift = ny !== null ? Math.max(0, fy - ny) : Math.max(0, fy - wy)
    if (ny === null || wy >= ny) {
      const need = fy + 0.015 - wy
      if (need > lift) lift = need
    }
    return Math.max(0.012, lift)
  }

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

    const leftPts: Array<{ x: number; y: number; z: number; lift: number }> = []
    const rightPts: Array<{ x: number; y: number; z: number; lift: number }> = []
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
      const lx = p.x - nx * halfW
      const lz = p.z - nz * halfW
      const rx = p.x + nx * halfW
      const rz = p.z + nz * halfW
      let liftL = edgeLift(lx, lz, waterY)
      let liftR = edgeLift(rx, rz, waterY)
      if (farAt) {
        const fyC = farAt(p.x, p.z)
        if (fyC !== null) {
          const midDeficit = fyC + 0.025 - (waterY + 0.5 * (liftL + liftR))
          if (midDeficit > 0) {
            liftL += midDeficit
            liftR += midDeficit
          }
        }
      }

      leftPts.push({ x: lx, y: waterY, z: lz, lift: liftL })
      rightPts.push({ x: rx, y: waterY, z: rz, lift: liftR })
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
      farLift.push(l0.lift, r0.lift, l1.lift)
      owners.push(rp.owner)

      positions.push(r0.x, r0.y, r0.z, r1.x, r1.y, r1.z, l1.x, l1.y, l1.z)
      uvs.push(1, v0, 1, v1, 0, v1)
      widths.push(w0, w1, w1)
      farLift.push(r0.lift, r1.lift, l1.lift)
      owners.push(rp.owner)
    }
  }
  return {
    positions: new Float32Array(positions),
    uvs: new Float32Array(uvs),
    widths: new Float32Array(widths),
    farLift: new Float32Array(farLift),
    owners,
  }
}
