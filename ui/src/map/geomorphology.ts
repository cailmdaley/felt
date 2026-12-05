// Model C+ Grid-Free Jittered-Delaunay Geomorphology Engine.
// Builds an isotropic Lawson-legalized jittered equilateral-triangle mesh per
// continent island, then evolves topography via Priority-Flood, Braun-Willett
// implicit stream-power with hillslope-channel initiation threshold A_crit,
// nonlinear crest-preserving cotangent-Laplacian diffusion, and thermal talus
// slumping. Extracts exact flat alpine lakes (tarns), Chaikin-smoothed organic
// drainage rivers, and an O(1) barycentric TerrainSampler.
import { WETLAND_FAMILY_CODE, countryTints, ruggednessForCode } from './country.js'
import { RADIUS, hash, key, unworld } from './layout.js'
import {
  RELIEF_INIT_FRAC,
  RELIEF_SOLVER_SCALE,
  RIDGED_STRENGTH,
  applyBasinsToUplift,
  basinBoundRadius,
  buildReliefIndex,
  evaluateUplift,
  extractContinentSummits,
  type ReliefSummit,
  type UpliftBasin,
} from './relief.js'
import { SITE_FOOTING_RADIUS } from './scale.js'
import type {
  AtlasLayout,
  FineTile,
  NaturalSample,
  PlacedContinent,
  RiverSamplePoint,
  RiverSegment,
  SampledRiverPath,
  TerrainParams,
  TerrainSample,
  TerrainSampler,
  TileOwner,
  WorldXZ,
} from './types.js'

export const SEA_Y = -0.28
const SQRT3 = Math.sqrt(3)

export const DEFAULT_TERRAIN_PARAMS: TerrainParams = {
  uplift: 1.0,
  erosionK: 1.0,
  aCrit: 16,
  valleySmooth: 1.0,
  crestSharpness: 0.96,
  talusSlope: 1.0,
  lakeLevel: 1.0,
  iterations: 28,
  seed: 0,
}

/** Whether `params` match `DEFAULT_TERRAIN_PARAMS` on every knob. */
export function isDefaultTerrainParams(params: TerrainParams): boolean {
  return (Object.keys(DEFAULT_TERRAIN_PARAMS) as Array<keyof TerrainParams>).every(k => params[k] === DEFAULT_TERRAIN_PARAMS[k])
}

const HEX_RING2: ReadonlyArray<readonly [number, number]> = (() => {
  const out: Array<[number, number]> = []
  for (let dq = -2; dq <= 2; dq++) {
    for (let dr = -2; dr <= 2; dr++) {
      if (Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)) <= 2) {
        out.push([dq, dr])
      }
    }
  }
  return out
})()

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

function hash2(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

function vnoise2(x: number, z: number, seed: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash2(ix, iz, seed)
  const b = hash2(ix + 1, iz, seed)
  const c = hash2(ix, iz + 1, seed)
  const d = hash2(ix + 1, iz + 1, seed)
  return (a + (b - a) * ux + (c - a + (a - b - c + d) * ux) * uz) * 2 - 1
}

/** Rotated multi-octave fBM in [0, 1] with zero XY axis alignment. */
export function fbmRotated(x: number, z: number, seed: number, octaves = 4): number {
  let val = 0
  let amp = 0.5
  let freq = 1
  const c0 = 0.8
  const s0 = 0.6
  let px = x
  let pz = z
  for (let o = 0; o < octaves; o++) {
    val += amp * vnoise2(px * freq + o * 19.1, pz * freq - o * 13.7, seed + o * 31)
    const nx = c0 * px - s0 * pz
    const nz = s0 * px + c0 * pz
    px = nx
    pz = nz
    freq *= 2.03
    amp *= 0.5
  }
  return val * 0.5 + 0.5
}

/** Domain-warped rotated ridged multifractal in ~[0, 1]. */
export function ridgedRotated(x: number, z: number, seed: number, octaves = 4, baseFreq = 0.145): number {
  const px = x * baseFreq
  const pz = z * baseFreq
  let wx = px + 0.72 * vnoise2(px * 0.78 + 5.1, pz * 0.78 - 3.7, seed + 7)
  let wz = pz + 0.72 * vnoise2(px * 0.78 - 9.3, pz * 0.78 + 11.4, seed + 19)
  let val = 0
  let weight = 1
  let amp = 0.54
  let freq = 1
  const c0 = 0.8
  const s0 = 0.6
  for (let o = 0; o < octaves; o++) {
    const n = vnoise2(wx * freq + o * 23.7, wz * freq - o * 17.3, seed + 101 + o * 37)
    let sig = 1 - Math.abs(n)
    sig = sig * sig * weight
    weight = clamp(sig * 1.75, 0, 1)
    val += sig * amp
    const nwx = c0 * wx - s0 * wz
    const nwz = s0 * wx + c0 * wz
    wx = nwx
    wz = nwz
    freq *= 2.05
    amp *= 0.5
  }
  return val
}

function cellKey(cx: number, cz: number): number {
  return (cx + 2048) * 4096 + (cz + 2048)
}

function distSqToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax
  const dz = bz - az
  const lenSq = dx * dx + dz * dz
  if (lenSq < 1e-8) return (px - ax) * (px - ax) + (pz - az) * (pz - az)
  const t = clamp(((px - ax) * dx + (pz - az) * dz) / lenSq, 0, 1)
  const cx = ax + dx * t
  const cz = az + dz * t
  return (px - cx) * (px - cx) + (pz - cz) * (pz - cz)
}

// ---------- 1. Exact Lawson-Legalized Jittered Equilateral Delaunay Mesh ----------

/** Geometry of a solved landmass mesh kept for rendering and barycentric sampling (no solver adjacency buffers). */
export interface PatchMesh {
  V: number
  T: number
  nx: number
  nz: number
  spacing: number
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  vx: Float64Array
  vz: Float64Array
  verts: Int32Array
  flips: number
  violations: number
}

export interface DelaunayMesh extends PatchMesh {
  cellArea: Float32Array
  nbrPtr: Int32Array
  nbrIdx: Int32Array
  nbrDist: Float32Array
  nbrCot: Float32Array
}

function inCircle(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const adx = ax - dx
  const ady = ay - dy
  const bdx = bx - dx
  const bdy = by - dy
  const cdx = cx - dx
  const cdy = cy - dy
  const al = adx * adx + ady * ady
  const bl = bdx * bdx + bdy * bdy
  const cl = cdx * cdx + cdy * cdy
  return adx * (bdy * cl - bl * cdy) - ady * (bdx * cl - bl * cdx) + al * (bdx * cdy - bdy * cdx) > 1e-11
}

function orient2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

export function buildJitteredLawsonDelaunay(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  spacing: number,
  jitterFrac = 0.36,
  seed = 0,
  extraPoints: readonly WorldXZ[] = [],
): DelaunayMesh {
  const spanX = Math.max(spacing * 4, maxX - minX)
  const spanZ = Math.max(spacing * 4, maxZ - minZ)
  const rowDy = spacing * SQRT3 * 0.5
  const nx = Math.max(5, Math.ceil(spanX / spacing) + 2)
  const nz = Math.max(5, Math.ceil(spanZ / rowDy) + 2)
  const baseV = nx * nz
  const cols = nx - 1
  const rows = nz - 1
  const baseT = 2 * cols * rows
  const extraCap = extraPoints.length
  const maxV = baseV + extraCap
  const maxT = baseT + 2 * extraCap
  const maxE = 3 * maxT

  let V = baseV
  let T = baseT
  const vx = new Float64Array(maxV)
  const vz = new Float64Array(maxV)

  const actualW = (nx - 0.5) * spacing
  const actualH = (nz - 1) * rowDy
  const originX = (minX + maxX) * 0.5 - actualW * 0.5
  const originZ = (minZ + maxZ) * 0.5 - actualH * 0.5

  const s1 = 9187 + seed * 7919
  const s2 = 3571 + seed * 6101
  for (let j = 0; j < nz; j++) {
    const z0 = originZ + j * rowDy
    const xShift = j & 1 ? 0.5 * spacing : 0
    const interiorZ = j > 0 && j < nz - 1
    for (let i = 0; i < nx; i++) {
      const idx = j * nx + i
      const x0 = originX + i * spacing + xShift
      if (interiorZ && i > 0 && i < nx - 1) {
        const u1 = hash2(i, j, s1)
        const u2 = hash2(i, j, s2)
        const r = jitterFrac * spacing * Math.sqrt(u1)
        const a = 2 * Math.PI * u2
        vx[idx] = x0 + r * Math.cos(a)
        vz[idx] = z0 + r * Math.sin(a)
      } else {
        vx[idx] = x0
        vz[idx] = z0
      }
    }
  }

  const verts = new Int32Array(maxE)
  const twin = new Int32Array(maxE).fill(-1)

  for (let j = 0; j < rows; j++) {
    const odd = (j & 1) === 1
    for (let i = 0; i < cols; i++) {
      const t0i = 2 * (j * cols + i)
      const t1i = t0i + 1
      const v00 = j * nx + i
      const v10 = v00 + 1
      const v01 = (j + 1) * nx + i
      const v11 = v01 + 1

      if (!odd) {
        verts[3 * t0i + 0] = v00
        verts[3 * t0i + 1] = v10
        verts[3 * t0i + 2] = v01
        verts[3 * t1i + 0] = v10
        verts[3 * t1i + 1] = v11
        verts[3 * t1i + 2] = v01

        twin[3 * t0i + 1] = 3 * t1i + 2
        twin[3 * t1i + 2] = 3 * t0i + 1

        if (i + 1 < cols) {
          const rT0 = 2 * (j * cols + i + 1)
          twin[3 * t1i + 0] = 3 * rT0 + 2
          twin[3 * rT0 + 2] = 3 * t1i + 0
        }
        if (j + 1 < rows) {
          const bT0 = 2 * ((j + 1) * cols + i)
          twin[3 * t1i + 1] = 3 * bT0 + 0
          twin[3 * bT0 + 0] = 3 * t1i + 1
        }
      } else {
        verts[3 * t0i + 0] = v00
        verts[3 * t0i + 1] = v10
        verts[3 * t0i + 2] = v11
        verts[3 * t1i + 0] = v00
        verts[3 * t1i + 1] = v11
        verts[3 * t1i + 2] = v01

        twin[3 * t0i + 2] = 3 * t1i + 0
        twin[3 * t1i + 0] = 3 * t0i + 2

        if (i + 1 < cols) {
          const rT1 = 2 * (j * cols + i + 1) + 1
          twin[3 * t0i + 1] = 3 * rT1 + 2
          twin[3 * rT1 + 2] = 3 * t0i + 1
        }
        if (j + 1 < rows) {
          const bT0 = 2 * ((j + 1) * cols + i)
          twin[3 * t1i + 1] = 3 * bT0 + 0
          twin[3 * bT0 + 0] = 3 * t1i + 1
        }
      }
    }
  }

  // Lawson Edge-Flip Legalization via dirty-edge ring buffer
  const inQueue = new Uint8Array(maxE)
  const queue = new Int32Array(maxE)
  let qHead = 0
  let qTail = 0
  const enqueue = (e: number): void => {
    if (e < 0 || twin[e] < 0 || inQueue[e]) return
    inQueue[e] = 1
    queue[qTail++] = e
    if (qTail === maxE) qTail = 0
  }

  for (let e = 0; e < 3 * baseT; e++) {
    if (twin[e] > e) enqueue(e)
  }

  let flips = 0
  const maxFlips = maxE * 6
  const legalizeQueue = (): void => {
    while (qHead !== qTail && flips < maxFlips) {
      const e0 = queue[qHead++]
      if (qHead === maxE) qHead = 0
      inQueue[e0] = 0

      const e1 = twin[e0]
      if (e1 < 0) continue

      const tA = (e0 / 3) | 0
      const kA = e0 - 3 * tA
      const a1 = 3 * tA + (kA === 2 ? 0 : kA + 1)
      const a2 = 3 * tA + (kA === 0 ? 2 : kA - 1)

      const tB = (e1 / 3) | 0
      const kB = e1 - 3 * tB
      const b1 = 3 * tB + (kB === 2 ? 0 : kB + 1)
      const b2 = 3 * tB + (kB === 0 ? 2 : kB - 1)

      const va = verts[e0]
      const vb = verts[a1]
      const vc = verts[a2]
      const vd = verts[b2]

      if (!inCircle(vx[va], vz[va], vx[vb], vz[vb], vx[vc], vz[vc], vx[vd], vz[vd])) {
        continue
      }
      if (
        orient2d(vx[vd], vz[vd], vx[vc], vz[vc], vx[va], vz[va]) <= 1e-10 ||
        orient2d(vx[vc], vz[vc], vx[vd], vz[vd], vx[vb], vz[vb]) <= 1e-10
      ) {
        continue
      }

      const twA1 = twin[a1]
      const twA2 = twin[a2]
      const twB1 = twin[b1]
      const twB2 = twin[b2]

      verts[e0] = vd
      verts[a1] = vc
      verts[a2] = va
      verts[e1] = vc
      verts[b1] = vd
      verts[b2] = vb

      twin[a1] = twA2
      if (twA2 >= 0) twin[twA2] = a1
      twin[a2] = twB1
      if (twB1 >= 0) twin[twB1] = a2
      twin[b1] = twB2
      if (twB2 >= 0) twin[twB2] = b1
      twin[b2] = twA1
      if (twA1 >= 0) twin[twA1] = b2

      flips++

      enqueue(a1)
      enqueue(a2)
      enqueue(b1)
      enqueue(b2)
    }
  }
  legalizeQueue()

  // Incremental Delaunay insertion of extra points (cited summit apices and local refinement rings)
  if (extraCap > 0) {
    const pinned = new Uint8Array(maxV)
    const walkStamp = new Int32Array(maxT)
    let stamp = 0
    const padX = spacing * 0.55
    const padZ = rowDy * 0.55
    const loX = originX + padX
    const hiX = originX + actualW - padX
    const loZ = originZ + padZ
    const hiZ = originZ + actualH - padZ
    const snapR2 = (0.2 * spacing) * (0.2 * spacing)
    const fanEdges: number[] = []

    const isBaseInterior = (u: number): boolean => {
      if (u >= baseV) return true
      const j = (u / nx) | 0
      const i = u - j * nx
      return i > 0 && i < nx - 1 && j > 0 && j < nz - 1
    }

    for (let pi = 0; pi < extraCap; pi++) {
      const px = extraPoints[pi].x
      const pz = extraPoints[pi].z
      if (px <= loX || px >= hiX || pz <= loZ || pz >= hiZ) continue

      const ci = clamp(Math.floor((px - originX) / spacing), 0, cols - 1)
      const cj = clamp(Math.floor((pz - originZ) / rowDy), 0, rows - 1)
      let curT = 2 * (cj * cols + ci)
      stamp++
      let found = false
      let o0 = 0
      let o1 = 0
      let o2 = 0
      for (let step = 0; step < 2048; step++) {
        walkStamp[curT] = stamp
        const a = verts[3 * curT]
        const b = verts[3 * curT + 1]
        const c = verts[3 * curT + 2]
        o0 = orient2d(vx[a], vz[a], vx[b], vz[b], px, pz)
        o1 = orient2d(vx[b], vz[b], vx[c], vz[c], px, pz)
        o2 = orient2d(vx[c], vz[c], vx[a], vz[a], px, pz)
        if (o0 >= -1e-10 && o1 >= -1e-10 && o2 >= -1e-10) {
          found = true
          break
        }
        let bestK = -1
        let minO = 0
        if (o0 < minO && twin[3 * curT + 0] >= 0) {
          minO = o0
          bestK = 0
        }
        if (o1 < minO && twin[3 * curT + 1] >= 0) {
          minO = o1
          bestK = 1
        }
        if (o2 < minO && twin[3 * curT + 2] >= 0) {
          minO = o2
          bestK = 2
        }
        if (bestK < 0) break
        const nextT = (twin[3 * curT + bestK] / 3) | 0
        if (walkStamp[nextT] === stamp) break
        curT = nextT
      }
      if (!found) continue

      const v0 = verts[3 * curT]
      const v1 = verts[3 * curT + 1]
      const v2 = verts[3 * curT + 2]
      const d0 = (px - vx[v0]) * (px - vx[v0]) + (pz - vz[v0]) * (pz - vz[v0])
      const d1 = (px - vx[v1]) * (px - vx[v1]) + (pz - vz[v1]) * (pz - vz[v1])
      const d2 = (px - vx[v2]) * (px - vx[v2]) + (pz - vz[v2]) * (pz - vz[v2])
      let nearK = 0
      let nearV = v0
      let minD2 = d0
      if (d1 < minD2) {
        minD2 = d1
        nearK = 1
        nearV = v1
      }
      if (d2 < minD2) {
        minD2 = d2
        nearK = 2
        nearV = v2
      }

      // Already coincident with an existing vertex.
      if (minD2 <= 1e-8) {
        pinned[nearV] = 1
        continue
      }

      // Snap an unpinned interior base-grid vertex when it is very close and every incident triangle stays positively oriented.
      if (minD2 < snapR2 && !pinned[nearV] && isBaseInterior(nearV)) {
        fanEdges.length = 0
        const startE = 3 * curT + nearK
        let e = startE
        let closedFan = false
        let validSnap = true
        for (let guard = 0; guard < 64; guard++) {
          const ti = (e / 3) | 0
          const ki = e - 3 * ti
          const nextE = 3 * ti + (ki === 2 ? 0 : ki + 1)
          const prevE = 3 * ti + (ki === 0 ? 2 : ki - 1)
          const vNext = verts[nextE]
          const vPrev = verts[prevE]
          if (orient2d(px, pz, vx[vNext], vz[vNext], vx[vPrev], vz[vPrev]) <= 1e-9) {
            validSnap = false
            break
          }
          fanEdges.push(e, nextE)
          const tw = twin[prevE]
          if (tw < 0) {
            validSnap = false
            break
          }
          e = tw
          if (e === startE) {
            closedFan = true
            break
          }
        }
        if (closedFan && validSnap) {
          vx[nearV] = px
          vz[nearV] = pz
          pinned[nearV] = 1
          for (let fi = 0; fi < fanEdges.length; fi++) enqueue(fanEdges[fi])
          legalizeQueue()
          continue
        }
      }

      // Check whether `(px, pz)` lies on/near one of `curT`'s edges; if so, split that shared edge into 4 triangles.
      const l0 = Math.hypot(vx[v1] - vx[v0], vz[v1] - vz[v0])
      const l1 = Math.hypot(vx[v2] - vx[v1], vz[v2] - vz[v1])
      const l2 = Math.hypot(vx[v0] - vx[v2], vz[v0] - vz[v2])
      const alt0 = l0 > 1e-12 ? o0 / l0 : Infinity
      const alt1 = l1 > 1e-12 ? o1 / l1 : Infinity
      const alt2 = l2 > 1e-12 ? o2 / l2 : Infinity
      let edgeK = 0
      let minAlt = alt0
      if (alt1 < minAlt) {
        minAlt = alt1
        edgeK = 1
      }
      if (alt2 < minAlt) {
        minAlt = alt2
        edgeK = 2
      }

      const newV = V++
      vx[newV] = px
      vz[newV] = pz
      pinned[newV] = 1

      if (minAlt < 1e-4 * spacing && twin[3 * curT + edgeK] >= 0) {
        const e0 = 3 * curT + edgeK
        const e1 = twin[e0]
        const tA = curT
        const a1 = 3 * tA + (edgeK === 2 ? 0 : edgeK + 1)
        const a2 = 3 * tA + (edgeK === 0 ? 2 : edgeK - 1)
        const tB = (e1 / 3) | 0
        const kB = e1 - 3 * tB
        const b1 = 3 * tB + (kB === 2 ? 0 : kB + 1)
        const b2 = 3 * tB + (kB === 0 ? 2 : kB - 1)

        const va = verts[e0]
        const vb = verts[a1]
        const vc = verts[a2]
        const vd = verts[b2]
        const twA1 = twin[a1]
        const twA2 = twin[a2]
        const twB1 = twin[b1]
        const twB2 = twin[b2]

        const t1 = T++
        const t2 = T++

        verts[3 * tA + 0] = va
        verts[3 * tA + 1] = newV
        verts[3 * tA + 2] = vc

        verts[3 * t1 + 0] = newV
        verts[3 * t1 + 1] = vb
        verts[3 * t1 + 2] = vc

        verts[3 * tB + 0] = vb
        verts[3 * tB + 1] = newV
        verts[3 * tB + 2] = vd

        verts[3 * t2 + 0] = newV
        verts[3 * t2 + 1] = va
        verts[3 * t2 + 2] = vd

        twin[3 * tA + 0] = 3 * t2 + 0
        twin[3 * t2 + 0] = 3 * tA + 0
        twin[3 * tA + 1] = 3 * t1 + 2
        twin[3 * t1 + 2] = 3 * tA + 1
        twin[3 * tA + 2] = twA2
        if (twA2 >= 0) twin[twA2] = 3 * tA + 2

        twin[3 * t1 + 0] = 3 * tB + 0
        twin[3 * tB + 0] = 3 * t1 + 0
        twin[3 * t1 + 1] = twA1
        if (twA1 >= 0) twin[twA1] = 3 * t1 + 1

        twin[3 * tB + 1] = 3 * t2 + 2
        twin[3 * t2 + 2] = 3 * tB + 1
        twin[3 * tB + 2] = twB2
        if (twB2 >= 0) twin[twB2] = 3 * tB + 2

        twin[3 * t2 + 1] = twB1
        if (twB1 >= 0) twin[twB1] = 3 * t2 + 1

        enqueue(3 * tA + 2)
        enqueue(3 * t1 + 1)
        enqueue(3 * tB + 2)
        enqueue(3 * t2 + 1)
      } else {
        const tw0 = twin[3 * curT + 0]
        const tw1 = twin[3 * curT + 1]
        const tw2 = twin[3 * curT + 2]

        const t0 = curT
        const t1 = T++
        const t2 = T++

        verts[3 * t0 + 0] = v0
        verts[3 * t0 + 1] = v1
        verts[3 * t0 + 2] = newV

        verts[3 * t1 + 0] = v1
        verts[3 * t1 + 1] = v2
        verts[3 * t1 + 2] = newV

        verts[3 * t2 + 0] = v2
        verts[3 * t2 + 1] = v0
        verts[3 * t2 + 2] = newV

        twin[3 * t0 + 0] = tw0
        if (tw0 >= 0) twin[tw0] = 3 * t0 + 0
        twin[3 * t1 + 0] = tw1
        if (tw1 >= 0) twin[tw1] = 3 * t1 + 0
        twin[3 * t2 + 0] = tw2
        if (tw2 >= 0) twin[tw2] = 3 * t2 + 0

        twin[3 * t0 + 1] = 3 * t1 + 2
        twin[3 * t1 + 2] = 3 * t0 + 1
        twin[3 * t1 + 1] = 3 * t2 + 2
        twin[3 * t2 + 2] = 3 * t1 + 1
        twin[3 * t2 + 1] = 3 * t0 + 2
        twin[3 * t0 + 2] = 3 * t2 + 1

        enqueue(3 * t0 + 0)
        enqueue(3 * t1 + 0)
        enqueue(3 * t2 + 0)
      }
      legalizeQueue()
    }
  }

  const E = 3 * T
  let violations = 0
  for (let e0 = 0; e0 < E; e0++) {
    const e1 = twin[e0]
    if (e1 <= e0) continue
    const tA = (e0 / 3) | 0
    const kA = e0 - 3 * tA
    const a1 = 3 * tA + (kA === 2 ? 0 : kA + 1)
    const a2 = 3 * tA + (kA === 0 ? 2 : kA - 1)
    const tB = (e1 / 3) | 0
    const kB = e1 - 3 * tB
    const b2 = 3 * tB + (kB === 0 ? 2 : kB - 1)
    if (
      inCircle(
        vx[verts[e0]],
        vz[verts[e0]],
        vx[verts[a1]],
        vz[verts[a1]],
        vx[verts[a2]],
        vz[verts[a2]],
        vx[verts[b2]],
        vz[verts[b2]],
      )
    ) {
      violations++
    }
  }

  // CSR neighbor graph + cotangent Laplacian weights + barycentric dual cell areas
  const deg = new Int32Array(V)
  const cellArea = new Float32Array(V)
  for (let t = 0; t < T; t++) {
    deg[verts[3 * t]] += 2
    deg[verts[3 * t + 1]] += 2
    deg[verts[3 * t + 2]] += 2
  }
  const rawPtr = new Int32Array(V + 1)
  let acc = 0
  for (let i = 0; i < V; i++) {
    rawPtr[i] = acc
    acc += deg[i]
  }
  rawPtr[V] = acc

  const rawNbr = new Int32Array(acc)
  const rawCot = new Float32Array(acc)
  const cur = rawPtr.subarray(0, V).slice()

  for (let t = 0; t < T; t++) {
    const a = verts[3 * t]
    const b = verts[3 * t + 1]
    const c = verts[3 * t + 2]
    const ax = vx[a]
    const az = vz[a]
    const bx = vx[b]
    const bz = vz[b]
    const cx = vx[c]
    const cz = vz[c]
    const area2 = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax))
    const a3 = area2 / 6
    cellArea[a] += a3
    cellArea[b] += a3
    cellArea[c] += a3

    const den = area2 > 1e-10 ? area2 : 1e-10
    const cotC = clamp(((ax - cx) * (bx - cx) + (az - cz) * (bz - cz)) / den, 0.05, 6) * 0.5
    const cotA = clamp(((bx - ax) * (cx - ax) + (bz - az) * (cz - az)) / den, 0.05, 6) * 0.5
    const cotB = clamp(((cx - bx) * (ax - bx) + (cz - bz) * (az - bz)) / den, 0.05, 6) * 0.5

    rawNbr[cur[a]] = b
    rawCot[cur[a]++] = cotC
    rawNbr[cur[b]] = a
    rawCot[cur[b]++] = cotC
    rawNbr[cur[b]] = c
    rawCot[cur[b]++] = cotA
    rawNbr[cur[c]] = b
    rawCot[cur[c]++] = cotA
    rawNbr[cur[c]] = a
    rawCot[cur[c]++] = cotB
    rawNbr[cur[a]] = c
    rawCot[cur[a]++] = cotB
  }

  const nbrPtr = new Int32Array(V + 1)
  const nbrIdx = new Int32Array(acc)
  const nbrDist = new Float32Array(acc)
  const nbrCot = new Float32Array(acc)
  let outK = 0

  for (let u = 0; u < V; u++) {
    nbrPtr[u] = outK
    const p0 = rawPtr[u]
    const p1 = rawPtr[u + 1]
    for (let i = p0 + 1; i < p1; i++) {
      const kn = rawNbr[i]
      const kw = rawCot[i]
      let j = i - 1
      while (j >= p0 && rawNbr[j] > kn) {
        rawNbr[j + 1] = rawNbr[j]
        rawCot[j + 1] = rawCot[j]
        j--
      }
      rawNbr[j + 1] = kn
      rawCot[j + 1] = kw
    }
    const ux = vx[u]
    const uz = vz[u]
    let i = p0
    while (i < p1) {
      const v = rawNbr[i]
      let wSum = rawCot[i++]
      while (i < p1 && rawNbr[i] === v) wSum += rawCot[i++]
      nbrIdx[outK] = v
      nbrDist[outK] = Math.max(1e-6, Math.hypot(vx[v] - ux, vz[v] - uz))
      nbrCot[outK] = wSum
      outK++
    }
  }
  nbrPtr[V] = outK

  return {
    V,
    T,
    nx,
    nz,
    spacing,
    minX: originX,
    maxX: originX + actualW,
    minZ: originZ,
    maxZ: originZ + actualH,
    vx: V === maxV ? vx : vx.slice(0, V),
    vz: V === maxV ? vz : vz.slice(0, V),
    verts: E === maxE ? verts : verts.slice(0, E),
    cellArea,
    nbrPtr,
    nbrIdx: nbrIdx.subarray(0, outK),
    nbrDist: nbrDist.subarray(0, outK),
    nbrCot: nbrCot.subarray(0, outK),
    flips,
    violations,
  }
}

// ---------- 2. Graph Hydrology Primitives (Priority-Flood, Flow Tree, Dijkstra Coast Dist) ----------

export function runPriorityFlood(
  h: Float32Array,
  land: Uint8Array,
  nbrPtr: Int32Array,
  nbrIdx: Int32Array,
  filled: Float32Array,
  closed: Uint8Array,
  heapVal: Float32Array,
  heapIdx: Int32Array,
  eps: number,
): void {
  const V = h.length
  closed.fill(0)
  let hsize = 0
  for (let u = 0; u < V; u++) {
    if (land[u] === 0) {
      closed[u] = 1
      const hv = h[u]
      filled[u] = hv
      let c = hsize++
      heapVal[c] = hv
      heapIdx[c] = u
      while (c > 0) {
        const p = (c - 1) >> 1
        if (heapVal[p] <= heapVal[c]) break
        const tv = heapVal[p]
        const ti = heapIdx[p]
        heapVal[p] = heapVal[c]
        heapIdx[p] = heapIdx[c]
        heapVal[c] = tv
        heapIdx[c] = ti
        c = p
      }
    }
  }

  while (hsize > 0) {
    const curW = heapVal[0]
    const u = heapIdx[0]
    hsize--
    if (hsize > 0) {
      heapVal[0] = heapVal[hsize]
      heapIdx[0] = heapIdx[hsize]
      let c = 0
      while (true) {
        const l = (c << 1) + 1
        const r = l + 1
        let s = c
        if (l < hsize && heapVal[l] < heapVal[s]) s = l
        if (r < hsize && heapVal[r] < heapVal[s]) s = r
        if (s === c) break
        const tv = heapVal[c]
        const ti = heapIdx[c]
        heapVal[c] = heapVal[s]
        heapIdx[c] = heapIdx[s]
        heapVal[s] = tv
        heapIdx[s] = ti
        c = s
      }
    }
    const p0 = nbrPtr[u]
    const p1 = nbrPtr[u + 1]
    for (let p = p0; p < p1; p++) {
      const v = nbrIdx[p]
      if (closed[v] === 0) {
        closed[v] = 1
        const hv = h[v]
        const nv = hv <= curW + eps ? curW + eps : hv
        filled[v] = nv
        let c = hsize++
        heapVal[c] = nv
        heapIdx[c] = v
        while (c > 0) {
          const pr = (c - 1) >> 1
          if (heapVal[pr] <= heapVal[c]) break
          const tv = heapVal[pr]
          const ti = heapIdx[pr]
          heapVal[pr] = heapVal[c]
          heapIdx[pr] = heapIdx[c]
          heapVal[c] = tv
          heapIdx[c] = ti
          c = pr
        }
      }
    }
  }
}

function runFlowAndArea(
  filled: Float32Array,
  land: Uint8Array,
  cellArea: Float32Array,
  nbrPtr: Int32Array,
  nbrIdx: Int32Array,
  nbrDist: Float32Array,
  receiver: Int32Array,
  recDist: Float32Array,
  donorCount: Int32Array,
  donorPtr: Int32Array,
  donors: Int32Array,
  cursor: Int32Array,
  order: Int32Array,
  stack: Int32Array,
  area: Float32Array,
): number {
  const V = filled.length
  donorCount.fill(0)
  for (let u = 0; u < V; u++) {
    if (land[u] === 0) {
      receiver[u] = u
      recDist[u] = 1
      continue
    }
    const wu = filled[u]
    let bestS = -1
    let bestV = u
    let bestD = 1
    const p0 = nbrPtr[u]
    const p1 = nbrPtr[u + 1]
    for (let p = p0; p < p1; p++) {
      const v = nbrIdx[p]
      const diff = wu - filled[v]
      if (diff > 0) {
        const d = nbrDist[p]
        const s = diff / d
        if (s > bestS) {
          bestS = s
          bestV = v
          bestD = d
        }
      }
    }
    receiver[u] = bestV
    recDist[u] = bestD
    if (bestV !== u) donorCount[bestV]++
  }

  let acc = 0
  for (let u = 0; u < V; u++) {
    donorPtr[u] = acc
    cursor[u] = acc
    acc += donorCount[u]
  }
  donorPtr[V] = acc

  for (let u = 0; u < V; u++) {
    const r = receiver[u]
    if (r !== u) donors[cursor[r]++] = u
  }

  let ordLen = 0
  for (let u = 0; u < V; u++) {
    if (receiver[u] === u) {
      let sp = 0
      stack[sp++] = u
      while (sp > 0) {
        const cur = stack[--sp]
        order[ordLen++] = cur
        const p0 = donorPtr[cur]
        const p1 = donorPtr[cur + 1]
        for (let p = p0; p < p1; p++) stack[sp++] = donors[p]
      }
    }
  }

  area.set(cellArea)
  for (let k = ordLen - 1; k >= 0; k--) {
    const u = order[k]
    const r = receiver[u]
    if (r !== u) area[r] += area[u]
  }
  return ordLen
}

/** Exact multi-source Dijkstra distance to shoreline on the Delaunay CSR graph. */
function computeShoreDistances(
  mesh: DelaunayMesh,
  land: Uint8Array,
): { distInland: Float32Array; distSea: Float32Array } {
  const { V, nbrPtr, nbrIdx, nbrDist } = mesh
  const distInland = new Float32Array(V)
  const distSea = new Float32Array(V)

  const runSide = (targetSide: number, out: Float32Array): void => {
    out.fill(1e9)
    let cap = Math.max(V * 4, nbrIdx.length, 64)
    let heapVal = new Float32Array(cap)
    let heapIdx = new Int32Array(cap)
    let hsize = 0

    const push = (val: number, idx: number): void => {
      if (hsize >= cap) {
        cap *= 2
        const nextVal = new Float32Array(cap)
        const nextIdx = new Int32Array(cap)
        nextVal.set(heapVal)
        nextIdx.set(heapIdx)
        heapVal = nextVal
        heapIdx = nextIdx
      }
      let c = hsize++
      heapVal[c] = val
      heapIdx[c] = idx
      while (c > 0) {
        const p = (c - 1) >> 1
        if (heapVal[p] <= heapVal[c]) break
        const tv = heapVal[p]
        const ti = heapIdx[p]
        heapVal[p] = heapVal[c]
        heapIdx[p] = heapIdx[c]
        heapVal[c] = tv
        heapIdx[c] = ti
        c = p
      }
    }

    for (let u = 0; u < V; u++) {
      if (land[u] !== targetSide) {
        out[u] = 0
        continue
      }
      const p0 = nbrPtr[u]
      const p1 = nbrPtr[u + 1]
      let minShore = 1e9
      for (let p = p0; p < p1; p++) {
        if (land[nbrIdx[p]] !== targetSide) {
          const halfD = nbrDist[p] * 0.5
          if (halfD < minShore) minShore = halfD
        }
      }
      if (minShore < 1e8) {
        out[u] = minShore
        push(minShore, u)
      }
    }

    while (hsize > 0) {
      const curD = heapVal[0]
      const u = heapIdx[0]
      hsize--
      if (hsize > 0) {
        heapVal[0] = heapVal[hsize]
        heapIdx[0] = heapIdx[hsize]
        let c = 0
        while (true) {
          const l = (c << 1) + 1
          const r = l + 1
          let s = c
          if (l < hsize && heapVal[l] < heapVal[s]) s = l
          if (r < hsize && heapVal[r] < heapVal[s]) s = r
          if (s === c) break
          const tv = heapVal[c]
          const ti = heapIdx[c]
          heapVal[c] = heapVal[s]
          heapIdx[c] = heapIdx[s]
          heapVal[s] = tv
          heapIdx[s] = ti
          c = s
        }
      }
      if (curD > out[u] + 1e-5) continue
      const p0 = nbrPtr[u]
      const p1 = nbrPtr[u + 1]
      for (let p = p0; p < p1; p++) {
        const v = nbrIdx[p]
        if (land[v] !== targetSide) continue
        const nd = curD + nbrDist[p]
        if (nd < out[v]) {
          out[v] = nd
          push(nd, v)
        }
      }
    }
  }

  runSide(1, distInland)
  runSide(0, distSea)
  return { distInland, distSea }
}

// ---------- 3. Landmass Patch Data & Spatial Barycentric Sampler ----------

export interface LakeComponent {
  id: number
  waterY: number
  triIndices: Int32Array
  continentId: string
  centerX: number
  centerZ: number
  vertexCount: number
}

export interface TerrainPatch {
  /** The continent id this island patch belongs to. */
  id: string
  mesh: PatchMesh
  land: Uint8Array
  distInland: Float32Array
  distSea: Float32Array
  h: Float32Array
  slope: Float32Array
  ao: Float32Array
  lakeId: Int32Array
  lakeY: Float32Array
  riverMix: Float32Array
  maxLandHeight: number
  lakes: LakeComponent[]
  flowAngles?: Float32Array
  // Spatial triangle lookup grid
  gridCellSize: number
  gridNx: number
  gridNz: number
  gridPtr: Int32Array
  gridTris: Int32Array
}

export interface GeomorphologyStats {
  solveMs: number
  patchCount: number
  totalVerts: number
  totalLandVerts: number
  totalTris: number
  lakeCount: number
  riverCount: number
  delaunayViolations: number
}

export interface GeomorphologyResult {
  patches: TerrainPatch[]
  sampler: TerrainSampler
  stats: GeomorphologyStats
  params: TerrainParams
}

function quantile(arr: number[], q: number): number {
  if (!arr.length) return 0
  const s = arr.slice().sort((a, b) => a - b)
  const idx = clamp(Math.floor(q * (s.length - 1)), 0, s.length - 1)
  return s[idx]
}

function buildSpatialGrid(mesh: DelaunayMesh): {
  gridCellSize: number
  gridNx: number
  gridNz: number
  gridPtr: Int32Array
  gridTris: Int32Array
} {
  const { T, vx, vz, verts, minX, maxX, minZ, maxZ, spacing } = mesh
  const gridCellSize = Math.max(0.85, spacing * 3.5)
  const invCell = 1 / gridCellSize
  const gridNx = Math.max(1, Math.ceil((maxX - minX) * invCell) + 1)
  const gridNz = Math.max(1, Math.ceil((maxZ - minZ) * invCell) + 1)
  const nCells = gridNx * gridNz
  const counts = new Int32Array(nCells)

  for (let t = 0; t < T; t++) {
    const a = verts[3 * t]
    const b = verts[3 * t + 1]
    const c = verts[3 * t + 2]
    const x0 = Math.min(vx[a], vx[b], vx[c])
    const x1 = Math.max(vx[a], vx[b], vx[c])
    const z0 = Math.min(vz[a], vz[b], vz[c])
    const z1 = Math.max(vz[a], vz[b], vz[c])
    const i0 = clamp(Math.floor((x0 - minX) * invCell), 0, gridNx - 1)
    const i1 = clamp(Math.floor((x1 - minX) * invCell), 0, gridNx - 1)
    const j0 = clamp(Math.floor((z0 - minZ) * invCell), 0, gridNz - 1)
    const j1 = clamp(Math.floor((z1 - minZ) * invCell), 0, gridNz - 1)
    for (let j = j0; j <= j1; j++) {
      const row = j * gridNx
      for (let i = i0; i <= i1; i++) counts[row + i]++
    }
  }

  const gridPtr = new Int32Array(nCells + 1)
  let acc = 0
  for (let k = 0; k < nCells; k++) {
    gridPtr[k] = acc
    acc += counts[k]
  }
  gridPtr[nCells] = acc

  const gridTris = new Int32Array(acc)
  const cur = gridPtr.subarray(0, nCells).slice()
  for (let t = 0; t < T; t++) {
    const a = verts[3 * t]
    const b = verts[3 * t + 1]
    const c = verts[3 * t + 2]
    const x0 = Math.min(vx[a], vx[b], vx[c])
    const x1 = Math.max(vx[a], vx[b], vx[c])
    const z0 = Math.min(vz[a], vz[b], vz[c])
    const z1 = Math.max(vz[a], vz[b], vz[c])
    const i0 = clamp(Math.floor((x0 - minX) * invCell), 0, gridNx - 1)
    const i1 = clamp(Math.floor((x1 - minX) * invCell), 0, gridNx - 1)
    const j0 = clamp(Math.floor((z0 - minZ) * invCell), 0, gridNz - 1)
    const j1 = clamp(Math.floor((z1 - minZ) * invCell), 0, gridNz - 1)
    for (let j = j0; j <= j1; j++) {
      const row = j * gridNx
      for (let i = i0; i <= i1; i++) {
        gridTris[cur[row + i]++] = t
      }
    }
  }

  return { gridCellSize, gridNx, gridNz, gridPtr, gridTris }
}

interface BaryHit {
  h: number
  slope: number
  lakeY: number | null
  isLake: boolean
  landFrac: number
}

function samplePatchBarycentric(patch: TerrainPatch, x: number, z: number): BaryHit | null {
  const { mesh, h, slope, lakeId, lakeY, land, gridCellSize, gridNx, gridNz, gridPtr, gridTris } = patch
  if (x < mesh.minX || x > mesh.maxX || z < mesh.minZ || z > mesh.maxZ) return null
  const ci = clamp(Math.floor((x - mesh.minX) / gridCellSize), 0, gridNx - 1)
  const cj = clamp(Math.floor((z - mesh.minZ) / gridCellSize), 0, gridNz - 1)
  const cellIdx = cj * gridNx + ci
  const p0 = gridPtr[cellIdx]
  const p1 = gridPtr[cellIdx + 1]
  const { vx, vz, verts } = mesh

  for (let p = p0; p < p1; p++) {
    const t = gridTris[p]
    const a = verts[3 * t]
    const b = verts[3 * t + 1]
    const c = verts[3 * t + 2]
    const ax = vx[a]
    const az = vz[a]
    const bx = vx[b]
    const bz = vz[b]
    const cx = vx[c]
    const cz = vz[c]
    const denom = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
    if (Math.abs(denom) < 1e-12) continue
    const invD = 1 / denom
    const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) * invD
    if (l1 < -1e-4) continue
    const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) * invD
    if (l2 < -1e-4) continue
    const l3 = 1 - l1 - l2
    if (l3 < -1e-4) continue

    const hh = l1 * h[a] + l2 * h[b] + l3 * h[c]
    const sl = l1 * slope[a] + l2 * slope[b] + l3 * slope[c]
    const lf = l1 * land[a] + l2 * land[b] + l3 * land[c]
    let ly: number | null = null
    if (lakeId[a] >= 0) ly = lakeY[a]
    else if (lakeId[b] >= 0) ly = lakeY[b]
    else if (lakeId[c] >= 0) ly = lakeY[c]
    const isLake = ly !== null && hh < ly - 0.005
    return { h: hh, slope: sl, lakeY: isLake ? ly : null, isLake, landFrac: lf }
  }
  return null
}

// ---------- 4. Per-Continent Island Inputs & Full Archipelago Solver ----------

function chaikinSmooth(
  pts: Array<{ x: number; z: number; area: number }>,
  passes = 2,
): Array<{ x: number; z: number; area: number }> {
  let cur = pts
  for (let p = 0; p < passes; p++) {
    if (cur.length < 3) break
    const nxt: Array<{ x: number; z: number; area: number }> = [cur[0]]
    for (let i = 0; i < cur.length - 1; i++) {
      const a = cur[i]
      const b = cur[i + 1]
      nxt.push({
        x: 0.75 * a.x + 0.25 * b.x,
        z: 0.75 * a.z + 0.25 * b.z,
        area: 0.75 * a.area + 0.25 * b.area,
      })
      nxt.push({
        x: 0.25 * a.x + 0.75 * b.x,
        z: 0.25 * a.z + 0.75 * b.z,
        area: 0.25 * a.area + 0.75 * b.area,
      })
    }
    nxt.push(cur[cur.length - 1])
    cur = nxt
  }
  return cur
}

/** Everything one continent's terrain solve reads: its L2 tiles, cited summits (whole doublings only), thread and plain building sites, river owner, and terrain parameters. */
export interface IslandInput {
  /** The continent id. */
  id: string
  tiles: IslandTile[]
  /** Cited fibers (`k >= 1`) on this continent: position and whole doublings. */
  summits: ReliefSummit[]
  /** Shuttle thread building sites (used for coast protection and lake exclusion). */
  cities: WorldXZ[]
  /** Plain-fiber building sites (protected from lakes alongside `cities` and `summits`). */
  sites?: WorldXZ[]
  /** The owner a river on this continent is picked as. */
  owner: TileOwner
  params: TerrainParams
}

/** What a continent's terrain solve reads of an L2 tile (independent of raw citation counts or recency). */
export type IslandTile = Pick<FineTile, 'q' | 'r' | 'x' | 'z' | 'coast'> & {
  /** Land-cover family code (`0` = seat, `1..7` = country family hashed from uid); drives ruggedness and wetland lakes. */
  fam?: number
}

/** One continent island's solved surface and its rivers. */
export interface IslandSolve {
  patch: TerrainPatch
  rivers: SampledRiverPath[]
}

/** Upper effective bound of `lakeLevel` in the solver. */
export const MAX_LAKE_LEVEL = 1.6

/** Normalize `lakeLevel` to its effective range (`0` when lakes are off, else `(0.05, MAX_LAKE_LEVEL]`). */
export function normalizeLakeLevel(level: number): number {
  const v = clamp(level, 0.0, MAX_LAKE_LEVEL)
  return v <= 0.05 ? 0.0 : v
}

/** The terrain parameters, each clamped to its effective range. */
export function terrainParams(partialParams: Partial<TerrainParams> = {}): TerrainParams {
  return {
    uplift: clamp(partialParams.uplift ?? DEFAULT_TERRAIN_PARAMS.uplift, 0.3, 2.2),
    erosionK: clamp(partialParams.erosionK ?? DEFAULT_TERRAIN_PARAMS.erosionK, 0.2, 2.4),
    aCrit: clamp(partialParams.aCrit ?? DEFAULT_TERRAIN_PARAMS.aCrit, 3, 45),
    valleySmooth: clamp(partialParams.valleySmooth ?? DEFAULT_TERRAIN_PARAMS.valleySmooth, 0.2, 2.5),
    crestSharpness: clamp(partialParams.crestSharpness ?? DEFAULT_TERRAIN_PARAMS.crestSharpness, 0.3, 1.0),
    talusSlope: clamp(partialParams.talusSlope ?? DEFAULT_TERRAIN_PARAMS.talusSlope, 0.5, 1.8),
    lakeLevel: normalizeLakeLevel(partialParams.lakeLevel ?? DEFAULT_TERRAIN_PARAMS.lakeLevel),
    iterations: Math.round(clamp(partialParams.iterations ?? DEFAULT_TERRAIN_PARAMS.iterations, 8, 60)),
    seed: Math.round(partialParams.seed ?? DEFAULT_TERRAIN_PARAMS.seed),
  }
}

/** One terrain solve input per continent island, with everything its solve reads. */
export function islandInputs(
  atlas: AtlasLayout,
  contMap: ReadonlyMap<string, PlacedContinent>,
  partialParams: Partial<TerrainParams> = {},
): IslandInput[] {
  const params = terrainParams(partialParams)
  const familyByArea = countryTints(atlas.continents)
  const tilesByCont = new Map<string, FineTile[]>()
  for (const t of atlas.level2) {
    let arr = tilesByCont.get(t.continent)
    if (!arr) tilesByCont.set(t.continent, (arr = []))
    arr.push(t)
  }
  const citiesByCont = new Map<string, WorldXZ[]>()
  const fibersByCont = new Map<string, AtlasLayout['fibers']>()
  for (const c of atlas.fibers || []) {
    let coords = citiesByCont.get(c.continent)
    if (!coords) citiesByCont.set(c.continent, (coords = []))
    coords.push({ x: c.x, z: c.z })
    let fs = fibersByCont.get(c.continent)
    if (!fs) fibersByCont.set(c.continent, (fs = []))
    fs.push(c)
  }
  const plainByCont = new Map<string, AtlasLayout['plainFibers']>()
  const sitesByCont = new Map<string, WorldXZ[]>()
  for (const f of atlas.plainFibers || []) {
    let arr = plainByCont.get(f.continent)
    if (!arr) plainByCont.set(f.continent, (arr = []))
    arr.push(f)
    let coords = sitesByCont.get(f.continent)
    if (!coords) sitesByCont.set(f.continent, (coords = []))
    coords.push({ x: f.x, z: f.z })
  }
  const entries = [...tilesByCont.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
  return entries.map(([cid, tiles]) => {
    const cont = contMap.get(cid)
    const owner: TileOwner = {
      isTile: true,
      continent: cid,
      continentName: cont?.name || cid,
      areaName: 'Carved alpine valley river',
      mass: cont?.total || 0,
      cities: cont?.cities || 0,
      citedBy: cont?.citedBy || 0,
      shared: Boolean(cont?.shared),
    }
    const summits = extractContinentSummits(fibersByCont.get(cid) ?? [], plainByCont.get(cid) ?? [], cid)
    const sites = (sitesByCont.get(cid) ?? []).sort((a, b) => a.x - b.x || a.z - b.z)
    return {
      id: cid,
      tiles: tiles.map(({ q, r, x, z, coast, area }) => ({ q, r, x, z, coast, fam: familyByArea.get(area) ?? 0 })),
      summits,
      cities: citiesByCont.get(cid) ?? [],
      sites,
      owner,
      params,
    }
  })
}

/**
 * Carve seeded closed basins into `h`, `uplift` and `erod`, then immediately
 * reflood `filled` and recompute flow/drainage so the next erosion and diffusion
 * steps see hydrology consistent with the carved bed.
 */
export function carveBasinsAndReflood(
  vx: Float64Array,
  vz: Float64Array,
  land: Uint8Array,
  coneEnv: Float32Array,
  basins: readonly UpliftBasin[],
  compSeed: number,
  h: Float32Array,
  uplift: Float32Array,
  erod: Float32Array,
  cellArea: Float32Array,
  nbrPtr: Int32Array,
  nbrIdx: Int32Array,
  nbrDist: Float32Array,
  filled: Float32Array,
  closed: Uint8Array,
  heapVal: Float32Array,
  heapIdx: Int32Array,
  receiver: Int32Array,
  recDist: Float32Array,
  donorCount: Int32Array,
  donorPtr: Int32Array,
  donors: Int32Array,
  cursor: Int32Array,
  order: Int32Array,
  stack: Int32Array,
  area: Float32Array,
): number {
  const V = h.length
  for (let u = 0; u < V; u++) {
    if (land[u] === 0) continue
    const { u: hBasin, sill } = applyBasinsToUplift(vx[u], vz[u], h[u], coneEnv[u], basins, compSeed)
    if (hBasin !== h[u]) {
      const ratio = h[u] > 1e-4 ? hBasin / h[u] : 1
      h[u] = Math.max(0.04, hBasin)
      if (ratio < 1) uplift[u] *= ratio
    }
    if (sill > 0.01) erod[u] *= 1 - 0.88 * sill
  }
  runPriorityFlood(h, land, nbrPtr, nbrIdx, filled, closed, heapVal, heapIdx, 1e-4)
  return runFlowAndArea(
    filled,
    land,
    cellArea,
    nbrPtr,
    nbrIdx,
    nbrDist,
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
}

/** Solves one continent island: its mesh, uplift, erosion, lakes and rivers. */
export function solveIsland(input: IslandInput): IslandSolve {
  const { id, tiles: compTiles, summits, cities: compCities, sites: compSites = [], owner } = input
  const params = terrainParams(input.params)
  const rivers: SampledRiverPath[] = []
  const compTileMap = new Map<string, IslandTile>()
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity

  for (const t of compTiles) {
    compTileMap.set(key(t), t)
    if (t.x < minX) minX = t.x
    if (t.x > maxX) maxX = t.x
    if (t.z < minZ) minZ = t.z
    if (t.z > maxZ) maxZ = t.z
  }

  const margin = RADIUS * 2.55
  minX -= margin
  maxX += margin
  minZ -= margin
  maxZ += margin

  // Adaptive base spacing; cited summit coordinates are always inserted as exact mesh vertices,
  // with local refinement rings when the cap coarsens spacing above 0.36.
  let spacing = compTiles.length >= 110 ? 0.34 : compTiles.length >= 35 ? 0.305 : 0.255
  const boxArea = (maxX - minX) * (maxZ - minZ)
  const maxVertsPatch = compTiles.length >= 220 ? 19500 : 14500
  const estVerts = boxArea / (spacing * spacing * SQRT3 * 0.5)
  if (estVerts > maxVertsPatch) {
    spacing = Math.sqrt(boxArea / (maxVertsPatch * SQRT3 * 0.5))
  }

  const extraPoints: WorldXZ[] = []
  for (let i = 0; i < summits.length; i++) {
    extraPoints.push({ x: summits[i].x, z: summits[i].z })
  }
  if (spacing > 0.36 && summits.length > 0) {
    const refCell = 0.5
    const refMinD2 = 0.22 * 0.22
    const refGrid = new Map<number, WorldXZ[]>()
    const addRefPoint = (p: WorldXZ): boolean => {
      const cx = Math.floor(p.x / refCell)
      const cz = Math.floor(p.z / refCell)
      for (let ox = -1; ox <= 1; ox++) {
        for (let oz = -1; oz <= 1; oz++) {
          const arr = refGrid.get(cellKey(cx + ox, cz + oz))
          if (!arr) continue
          for (let i = 0; i < arr.length; i++) {
            const dx = p.x - arr[i].x
            const dz = p.z - arr[i].z
            if (dx * dx + dz * dz < refMinD2) return false
          }
        }
      }
      const gk = cellKey(cx, cz)
      let arr = refGrid.get(gk)
      if (!arr) refGrid.set(gk, (arr = []))
      arr.push(p)
      return true
    }
    for (let i = 0; i < summits.length; i++) {
      const s = summits[i]
      const gk = cellKey(Math.floor(s.x / refCell), Math.floor(s.z / refCell))
      let arr = refGrid.get(gk)
      if (!arr) refGrid.set(gk, (arr = []))
      arr.push({ x: s.x, z: s.z })
    }
    const rings: Array<{ r: number; n: number }> = [{ r: 0.34, n: 6 }]
    if (spacing > 0.55) rings.push({ r: 0.72, n: 12 })
    if (spacing > 0.95) rings.push({ r: 1.25, n: 12 })
    for (let i = 0; i < summits.length; i++) {
      const s = summits[i]
      for (let ri = 0; ri < rings.length; ri++) {
        const { r, n } = rings[ri]
        const a0 = ri * 0.26
        for (let k = 0; k < n; k++) {
          const a = a0 + (k * 2 * Math.PI) / n
          const pt = { x: s.x + Math.cos(a) * r, z: s.z + Math.sin(a) * r }
          if (addRefPoint(pt)) extraPoints.push(pt)
        }
      }
    }
  }

  const compSeed = params.seed + Math.floor(hash(id) * 10000)
  const mesh = buildJitteredLawsonDelaunay(minX, maxX, minZ, maxZ, spacing, 0.36, compSeed, extraPoints)
  const spatial = buildSpatialGrid(mesh)

  const { V, nx, nz, vx, vz, cellArea, nbrPtr, nbrIdx, nbrDist, nbrCot } = mesh
  const baseV = nx * nz

  // 1. Organic land mask from exact L2 hex footprint + noise-warped coastline
  const reliefIdx = buildReliefIndex(summits)
  const maxSummitK = reliefIdx.maxK
  const land = new Uint8Array(V)
  const seedOff = (compSeed % 997) * 0.13
  for (let u = 0; u < V; u++) {
    if (u < baseV) {
      const j = (u / nx) | 0
      const i = u - j * nx
      if (i === 0 || i === nx - 1 || j === 0 || j === nz - 1) {
        land[u] = 0
        continue
      }
    }
    const x = vx[u]
    const z = vz[u]
    const c0 = unworld({ x, z }, RADIUS)
    const ownTile = compTileMap.get(key(c0))
    // Fast-path: interior non-coast land hex is guaranteed land without 19-hex scan
    if (ownTile && !ownTile.coast) {
      land[u] = 1
      continue
    }
    let minLandD2 = 1e9
    let minSeaD2 = 1e9

    for (let k = 0; k < HEX_RING2.length; k++) {
      const q = c0.q + HEX_RING2[k][0]
      const r = c0.r + HEX_RING2[k][1]
      const hx = SQRT3 * RADIUS * (q + r * 0.5)
      const hz = 1.5 * RADIUS * r
      const dx = x - hx
      const dz = z - hz
      const d2 = dx * dx + dz * dz
      if (compTileMap.has(`${q},${r}`)) {
        if (d2 < minLandD2) minLandD2 = d2
      } else {
        if (d2 < minSeaD2) minSeaD2 = d2
      }
    }

    if (minLandD2 > 1e8) {
      land[u] = 0
      continue
    }
    const dLand = Math.sqrt(minLandD2)
    const dSea = minSeaD2 < 1e8 ? Math.sqrt(minSeaD2) : RADIUS * 3.8
    let rawSd = 0.5 * (dSea - dLand) + 0.09

    // Keep city sites & cited summits solidly above water
    let warpMask = 1.0
    for (let ci = 0; ci < compCities.length; ci++) {
      const dc = Math.hypot(x - compCities[ci].x, z - compCities[ci].z)
      if (dc < RADIUS * 1.15) {
        warpMask *= smoothstep(RADIUS * 0.55, RADIUS * 1.15, dc)
        if (dc < RADIUS * 0.72) rawSd = Math.max(rawSd, 0.36)
      }
    }
    const nearSummits = reliefIdx.grid.get(cellKey(Math.floor(x / 4.0), Math.floor(z / 4.0)))
    if (nearSummits) {
      for (let si = 0; si < nearSummits.length; si++) {
        const dc = Math.hypot(x - nearSummits[si].x, z - nearSummits[si].z)
        if (dc < RADIUS * 1.15) {
          warpMask *= smoothstep(RADIUS * 0.55, RADIUS * 1.15, dc)
          if (dc < RADIUS * 0.72) rawSd = Math.max(rawSd, 0.36)
        }
      }
    }

    const cwX = x * 0.36 + seedOff
    const cwZ = z * 0.36 - seedOff
    const dwX = cwX + 0.38 * vnoise2(cwX * 0.85 + 5.3, cwZ * 0.85 - 3.1, compSeed + 53)
    const dwZ = cwZ + 0.38 * vnoise2(cwX * 0.85 - 7.1, cwZ * 0.85 + 9.4, compSeed + 71)
    const coastWarp = (fbmRotated(dwX, dwZ, compSeed + 17, 4) - 0.5) * 0.84 * warpMask
    land[u] = rawSd + coastWarp > 0 ? 1 : 0
  }

  // Flood-fill outer ocean from boundary so tiny enclosed saltwater pinholes become land
  const oceanReached = new Uint8Array(V)
  const bfsQ = new Int32Array(V)
  let bHead = 0
  let bTail = 0
  for (let u = 0; u < baseV; u++) {
    const j = (u / nx) | 0
    const i = u - j * nx
    if ((i === 0 || i === nx - 1 || j === 0 || j === nz - 1) && land[u] === 0) {
      oceanReached[u] = 1
      bfsQ[bTail++] = u
    }
  }
  while (bHead < bTail) {
    const u = bfsQ[bHead++]
    const p0 = nbrPtr[u]
    const p1 = nbrPtr[u + 1]
    for (let p = p0; p < p1; p++) {
      const v = nbrIdx[p]
      if (land[v] === 0 && oceanReached[v] === 0) {
        oceanReached[v] = 1
        bfsQ[bTail++] = v
      }
    }
  }
  for (let u = 0; u < V; u++) {
    if (land[u] === 0 && oceanReached[u] === 0) land[u] = 1
  }

  const { distInland, distSea } = computeShoreDistances(mesh, land)

  // Resolve per-vertex country ruggedness & wetland mask from owning L2 tiles,
  // then run one light neighbor smoothing pass so hill amplitude transitions cleanly across borders.
  const vertRug = new Float32Array(V)
  const vertWet = new Uint8Array(V)
  let wetlandLandArea = 0
  for (let u = 0; u < V; u++) {
    if (land[u] === 0) continue
    const own = compTileMap.get(key(unworld({ x: vx[u], z: vz[u] }, RADIUS)))
    const fam = own?.fam ?? 0
    vertRug[u] = ruggednessForCode(fam)
    if (fam === WETLAND_FAMILY_CODE) {
      vertWet[u] = 1
      wetlandLandArea += cellArea[u]
    }
  }
  const smoothRug = new Float32Array(vertRug)
  for (let u = 0; u < V; u++) {
    if (land[u] === 0) continue
    let sum = vertRug[u] * 2
    let cnt = 2
    for (let p = nbrPtr[u]; p < nbrPtr[u + 1]; p++) {
      const nb = nbrIdx[p]
      if (land[nb] === 1) {
        sum += vertRug[nb]
        cnt++
      }
    }
    smoothRug[u] = sum / cnt
  }

  // 2. Build citation-driven tectonic uplift, initial elevation, erodibility & talus fields
  const coneEnv = new Float32Array(V)
  const apexFade = new Float32Array(V)
  const uRaw = new Float32Array(V)
  const ridgedVals = new Float32Array(V)
  const uplift = new Float32Array(V)
  const h = new Float32Array(V)
  const erod = new Float32Array(V)
  const talus = new Float32Array(V)

  let landAreaSum = 0
  let landCount = 0
  let ridgedSum = 0

  for (let u = 0; u < V; u++) {
    if (land[u] === 0) continue
    landAreaSum += cellArea[u]
    landCount++

    const x = vx[u]
    const z = vz[u]

    const rel = evaluateUplift(x, z, distInland[u], reliefIdx, compSeed, smoothRug[u])
    coneEnv[u] = rel.cone
    apexFade[u] = rel.apexFade
    uRaw[u] = rel.uplift

    const rb = ridgedRotated(x + seedOff * 2, z - seedOff * 2, compSeed + 1337, 4, 0.22)
    ridgedVals[u] = rb
    ridgedSum += rb
  }

  // Spatial index over all protected building sites (threads, plain fibers, cited summits) for lake exclusion
  const protectedSites: WorldXZ[] = []
  for (let i = 0; i < compCities.length; i++) protectedSites.push(compCities[i])
  for (let i = 0; i < compSites.length; i++) protectedSites.push(compSites[i])
  for (let i = 0; i < summits.length; i++) protectedSites.push({ x: summits[i].x, z: summits[i].z })

  const siteCell = 2.0
  const siteGrid = new Map<number, WorldXZ[]>()
  for (let si = 0; si < protectedSites.length; si++) {
    const s = protectedSites[si]
    const gk = cellKey(Math.floor(s.x / siteCell), Math.floor(s.z / siteCell))
    let arr = siteGrid.get(gk)
    if (!arr) siteGrid.set(gk, (arr = []))
    arr.push(s)
  }
  const hasProtectedWithin = (x: number, z: number, r: number): boolean => {
    if (protectedSites.length === 0) return false
    const r2 = r * r
    const span = Math.ceil(r / siteCell)
    const cx = Math.floor(x / siteCell)
    const cz = Math.floor(z / siteCell)
    for (let dx = -span; dx <= span; dx++) {
      for (let dz = -span; dz <= span; dz++) {
        const arr = siteGrid.get(cellKey(cx + dx, cz + dz))
        if (!arr) continue
        for (let i = 0; i < arr.length; i++) {
          const ex = x - arr[i].x
          const ez = z - arr[i].z
          if (ex * ex + ez * ez < r2) return true
        }
      }
    }
    return false
  }

  const ridgedMean = landCount > 0 ? ridgedSum / landCount : 0.35
  const dt = 0.78
  const totalTime = Math.max(1e-4, params.iterations * dt)

  for (let u = 0; u < V; u++) {
    if (land[u] === 0) continue
    const x = vx[u]
    const z = vz[u]
    const coneNorm = clamp(coneEnv[u] / 2.0, 0, 1)
    const bedrock = fbmRotated(x * 0.24 + 4.2, z * 0.24 - 7.1, compSeed + 777, 3)

    // Additive zero-mean ridged modulation: `U * (1 + 0.3 * (ridged - mean))` on hills, damped at summit apices and eased near the lowland ceiling so ruggedness 0.25 stays below the first contour.
    const lowCap = 1.0 - 0.72 * (1.0 - smoothstep(0.0, 0.35, coneEnv[u])) * smoothstep(0.32, 0.45, uRaw[u])
    const ridgedDelta = RIDGED_STRENGTH * lowCap * Math.min(uRaw[u], 0.9) * (ridgedVals[u] - ridgedMean) * apexFade[u]
    const uTarget = Math.max(0.15, uRaw[u] + ridgedDelta) * params.uplift

    h[u] = RELIEF_INIT_FRAC * uTarget
    uplift[u] = (RELIEF_SOLVER_SCALE * uTarget) / totalTime

    erod[u] = (0.44 - 0.17 * coneNorm) * (0.76 + 0.48 * bedrock) * params.erosionK * apexFade[u]
    talus[u] = (0.56 + 0.95 * coneNorm) * params.talusSlope
  }

  const meanLandArea = landAreaSum / Math.max(1, landCount)
  const aCrit = params.aCrit * meanLandArea

  // Pre-allocated solver buffers (zero GC pressure inside the hot loop)
  const hNew = new Float32Array(V)
  const hTmp = new Float32Array(V)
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

  const mExp = 0.48
  const dHill = 0.00028 * params.valleySmooth
  const dValley = 0.0028 * params.valleySmooth
  const crestMult = 0.985 * params.crestSharpness

  const evolveOneStep = (ordLen: number): void => {
    // Braun-Willett implicit stream power with hillslope threshold A_crit (erosion only: submerged basin beds do not aggrade uphill toward their spill rim)
    hNew.set(h)
    for (let k = 0; k < ordLen; k++) {
      const u = order[k]
      const r = receiver[u]
      if (r === u || land[u] === 0) continue
      const hUp = h[u] + dt * uplift[u]
      const aEff = area[u] - aCrit
      if (aEff > 0 && hUp > hNew[r]) {
        const alpha = (erod[u] * Math.pow(aEff, mExp) * dt) / recDist[u]
        hNew[u] = (hUp + alpha * hNew[r]) / (1 + alpha)
      } else {
        hNew[u] = hUp
      }
    }

    // Nonlinear cotangent-Laplacian diffusion (2 CFL-safe substeps)
    let src = hNew
    let dst = hTmp
    for (let sub = 0; sub < 2; sub++) {
      for (let u = 0; u < V; u++) {
        if (land[u] === 0) {
          dst[u] = src[u]
          continue
        }
        const hu = src[u]
        const p0 = nbrPtr[u]
        const p1 = nbrPtr[u + 1]
        let lapNum = 0
        let wSum = 0
        for (let p = p0; p < p1; p++) {
          const nb = nbrIdx[p]
          if (land[nb] === 0) continue
          const w = nbrCot[p]
          lapNum += w * (src[nb] - hu)
          wSum += w
        }
        const invA = 1 / (cellArea[u] > 1e-6 ? cellArea[u] : 1e-6)
        const lap = lapNum * invA
        const lowW = hu < 1.15 ? 1 - hu / 1.15 : 0
        const submerged = filled[u] - hu > 0.015
        const isVal = !submerged && (lap > 0 || area[u] > aCrit * 2.2) ? 1 : 0
        let crest = 0
        if (lap < 0 && hu > 0.28) {
          crest = Math.min(1, (hu - 0.28) / 0.55) * Math.min(1, 0.45 + 0.85 * Math.min(1, coneEnv[u] / 2.0))
        }
        let dk = submerged
          ? dHill * 0.2
          : (dHill * (0.55 + 1.15 * lowW) + dValley * isVal * (0.3 + 0.7 * lowW)) * (1 - crestMult * crest)
        const cap = 0.38 / Math.max(wSum * invA, 1e-6)
        if (dk > cap) dk = cap
        dst[u] = hu + dk * lap
      }
      const tmp = src
      src = dst
      dst = tmp
    }

    // Thermal talus rockfall slump on land-to-land Delaunay edges (sea cliffs hold without dumping coastal summits into the ocean)
    h.set(src)
    for (let u = 0; u < V; u++) {
      if (land[u] === 0) continue
      const hu = src[u]
      const sMax = talus[u]
      const p0 = nbrPtr[u]
      const p1 = nbrPtr[u + 1]
      let maxEx = 0
      let sumEx = 0
      for (let p = p0; p < p1; p++) {
        const v = nbrIdx[p]
        if (land[v] === 0) continue
        const diff = hu - src[v]
        const lim = sMax * nbrDist[p]
        if (diff > lim) {
          const ex = diff - lim
          sumEx += ex
          if (ex > maxEx) maxEx = ex
        }
      }
      if (sumEx > 0) {
        const move = 0.145 * maxEx
        h[u] -= move
        const invS = move / sumEx
        for (let p = p0; p < p1; p++) {
          const v = nbrIdx[p]
          if (land[v] === 1) {
            const diff = hu - src[v]
            const lim = sMax * nbrDist[p]
            if (diff > lim) h[v] += (diff - lim) * invS
          }
        }
      }
    }
  }

  // 4. Geomorphology evolution loop (Model C+)
  const basinIter = Math.max(0, params.iterations - 4)
  for (let it = 0; it < basinIter; it++) {
    runPriorityFlood(h, land, nbrPtr, nbrIdx, filled, closed, heapVal, heapIdx, 1e-4)
    const ordLen = runFlowAndArea(
      filled,
      land,
      cellArea,
      nbrPtr,
      nbrIdx,
      nbrDist,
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
    evolveOneStep(ordLen)
  }

  // Seed valley basins & alpine tarns into the evolved drainage network, rejecting any basin
  // whose warped bowl+rim bounding radius intersects any protected building footprint.
  let activeBasins: UpliftBasin[] = []
  runPriorityFlood(h, land, nbrPtr, nbrIdx, filled, closed, heapVal, heapIdx, 1e-4)
  let baseOrdLen = runFlowAndArea(
    filled,
    land,
    cellArea,
    nbrPtr,
    nbrIdx,
    nbrDist,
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

  if (params.lakeLevel > 0 && (landAreaSum >= 140 || wetlandLandArea >= 45)) {
    const scaleL = 0.2 + 0.8 * params.lakeLevel
    const baseBudget = landAreaSum >= 140 ? Math.max(1, Math.round(landAreaSum / 340)) : 0
    const wetlandTarget = wetlandLandArea >= 45 ? Math.min(2, Math.max(1, Math.round(wetlandLandArea / 130))) : 0
    const alpineTarget = maxSummitK >= 2 && baseBudget >= 2 ? Math.max(1, Math.floor(baseBudget * 0.3)) : 0
    const valleyTarget = Math.max(0, baseBudget - alpineTarget)
    const minSep = Math.max(4.8, Math.min(8.5, Math.sqrt(landAreaSum / Math.max(1, baseBudget + wetlandTarget)) * 0.44))
    const minCandClear = basinBoundRadius(0.96 * (0.85 + 0.15 * Math.min(1.4, scaleL)), 0.68) + SITE_FOOTING_RADIUS

    const valleyCands: Array<{ u: number; score: number }> = []
    const wetlandCands: Array<{ u: number; score: number }> = []
    const alpineCands: Array<{ u: number; score: number }> = []
    for (let u = 0; u < V; u++) {
      const isWet = vertWet[u] === 1
      if (land[u] === 0 || distInland[u] < (isWet ? 1.8 : 2.5)) continue
      const hu = h[u]
      if (hu < (isWet ? 0.16 : 0.22) || hu > 1.75) continue
      const x = vx[u]
      const z = vz[u]
      const cone = coneEnv[u]
      if (hasProtectedWithin(x, z, minCandClear)) continue

      // Prefer real valley drainage paths (rivers flow into & out of them) and gentle benches
      const drainScore = Math.log1p(area[u] / Math.max(0.15, meanLandArea))
      const inlandW = smoothstep(isWet ? 1.8 : 2.5, 6.0, distInland[u])
      const jitter = hash2(Math.round(x * 3), Math.round(z * 3), compSeed + 991) * 0.25
      if (isWet && cone <= 0.45 && hu <= 0.65 && drainScore > 0.45) {
        wetlandCands.push({ u, score: drainScore * 0.9 + inlandW * 0.8 + jitter })
      }
      if (cone <= 0.55 && hu <= 0.85) {
        if (drainScore > 1.25) {
          valleyCands.push({ u, score: drainScore * (0.75 + 0.45 * cone) + inlandW * 0.6 + jitter })
        }
      } else if (alpineTarget > 0 && cone >= 0.32 && cone <= 1.35 && hu >= 0.55 && hu <= 1.65) {
        if (drainScore > 0.8) {
          alpineCands.push({ u, score: drainScore * 0.85 + inlandW * 0.5 + jitter })
        }
      }
    }
    valleyCands.sort((a, b) => b.score - a.score)
    wetlandCands.sort((a, b) => b.score - a.score)
    alpineCands.sort((a, b) => b.score - a.score)

    const pickBasins = (
      cands: Array<{ u: number; score: number }>,
      target: number,
      kind: 'valley' | 'alpine' | 'wetland',
    ): void => {
      let picked = 0
      const sep = kind === 'wetland' ? minSep * 0.65 : minSep
      for (let i = 0; i < cands.length && picked < target; i++) {
        const u = cands[i].u
        const bx = vx[u]
        const bz = vz[u]
        if (activeBasins.some(b => Math.hypot(b.x - bx, b.z - bz) < sep)) continue
        const bi = activeBasins.length
        const ang = (hash(`basin-ang:${id}:${bi}:${compSeed}`) - 0.5) * Math.PI
        const rxBase =
          kind === 'alpine'
            ? 1.1 + hash(`basin-rx:${id}:${bi}:${compSeed}`) * 0.32
            : kind === 'wetland'
              ? 0.96 + hash(`basin-rx:${id}:${bi}:${compSeed}`) * 0.36
              : 1.32 + hash(`basin-rx:${id}:${bi}:${compSeed}`) * 0.44
        const rzBase =
          kind === 'alpine'
            ? 0.76 + hash(`basin-rz:${id}:${bi}:${compSeed}`) * 0.22
            : kind === 'wetland'
              ? 0.68 + hash(`basin-rz:${id}:${bi}:${compSeed}`) * 0.26
              : 0.88 + hash(`basin-rz:${id}:${bi}:${compSeed}`) * 0.3
        const localScaleL = kind === 'wetland' ? Math.min(1.8, scaleL * 1.28) : scaleL
        const sz = 0.85 + 0.15 * Math.min(1.4, localScaleL)
        const rx = rxBase * sz
        const rz = rzBase * sz
        const exclR = basinBoundRadius(rx, rz) + SITE_FOOTING_RADIUS
        if (hasProtectedWithin(bx, bz, exclR)) continue

        const cosA = Math.cos(ang)
        const sinA = Math.sin(ang)
        const maxR = Math.max(rx, rz) * 1.45
        const ringVals: number[] = []
        for (let v = 0; v < V; v++) {
          if (land[v] === 0) continue
          const dx = vx[v] - bx
          const dz = vz[v] - bz
          if (Math.abs(dx) > maxR || Math.abs(dz) > maxR) continue
          const lx = dx * cosA + dz * sinA
          const lz = -dx * sinA + dz * cosA
          const rv = Math.hypot(lx / rx, lz / rz)
          if (rv >= 0.85 && rv <= 1.38) ringVals.push(h[v])
        }
        if (ringVals.length < 5) continue
        const spillH = quantile(ringVals, kind === 'wetland' ? 0.2 : 0.12)
        if (spillH < (kind === 'wetland' ? 0.14 : 0.2)) continue
        const depth = (kind === 'alpine' ? 0.29 : kind === 'wetland' ? 0.22 : 0.26) * localScaleL
        const floorH = Math.max(0.05, spillH - depth)
        const sillBoost = (kind === 'alpine' ? 0.105 : kind === 'wetland' ? 0.095 : 0.085) * Math.min(1.3, localScaleL)
        activeBasins.push({
          x: bx,
          z: bz,
          rx,
          rz,
          cos: cosA,
          sin: sinA,
          floorU: floorH,
          spillU: spillH,
          sillBoost,
          centerCone: coneEnv[u],
        })
        picked++
      }
    }
    pickBasins(wetlandCands, wetlandTarget, 'wetland')
    pickBasins(valleyCands, valleyTarget, 'valley')
    pickBasins(alpineCands, alpineTarget, 'alpine')
  }

  // Save pre-basin state only when basins were seeded so an offending basin whose final
  // impounded extent reaches a protected footprint can be skipped without disturbing buildings.
  const hPre = activeBasins.length > 0 ? h.slice() : null
  const upliftPre = activeBasins.length > 0 ? uplift.slice() : null
  const erodPre = activeBasins.length > 0 ? erod.slice() : null
  const filledPre = activeBasins.length > 0 ? filled.slice() : null

  const hPf = new Float32Array(V)
  const wFlat = new Float32Array(V)
  const lakeId = new Int32Array(V).fill(-1)
  const lakeY = new Float32Array(V).fill(SEA_Y)
  let lakes: LakeComponent[] = []

  // Barycentric lake-membership probe for verifying final flooded extents against protected footprints.
  const pointLakeId = (px: number, pz: number): number => {
    if (px < mesh.minX || px > mesh.maxX || pz < mesh.minZ || pz > mesh.maxZ) return -1
    const ci = clamp(Math.floor((px - mesh.minX) / spatial.gridCellSize), 0, spatial.gridNx - 1)
    const cj = clamp(Math.floor((pz - mesh.minZ) / spatial.gridCellSize), 0, spatial.gridNz - 1)
    const cellIdx = cj * spatial.gridNx + ci
    const p0 = spatial.gridPtr[cellIdx]
    const p1 = spatial.gridPtr[cellIdx + 1]
    const verts = mesh.verts
    for (let p = p0; p < p1; p++) {
      const t = spatial.gridTris[p]
      const a = verts[3 * t]
      const b = verts[3 * t + 1]
      const c = verts[3 * t + 2]
      const ax = vx[a]
      const az = vz[a]
      const bx = vx[b]
      const bz = vz[b]
      const cx = vx[c]
      const cz = vz[c]
      const denom = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
      if (Math.abs(denom) < 1e-12) continue
      const invD = 1 / denom
      const l1 = ((bz - cz) * (px - cx) + (cx - bx) * (pz - cz)) * invD
      if (l1 < -1e-4) continue
      const l2 = ((cz - az) * (px - cx) + (ax - cx) * (pz - cz)) * invD
      if (l2 < -1e-4) continue
      const l3 = 1 - l1 - l2
      if (l3 < -1e-4) continue
      const lid = lakeId[a] >= 0 ? lakeId[a] : lakeId[b] >= 0 ? lakeId[b] : lakeId[c]
      if (lid < 0) return -1
      const ly = lakeId[a] >= 0 ? lakeY[a] : lakeId[b] >= 0 ? lakeY[b] : lakeY[c]
      const hh = l1 * h[a] + l2 * h[b] + l3 * h[c]
      // Include the 0.062 river-trough depression margin so a shore-bank river carve cannot submerge a site after basin verification.
      return hh < ly + 0.07 ? lid : -1
    }
    return -1
  }

  for (let attempt = 0; ; attempt++) {
    if (attempt > 0 && hPre && upliftPre && erodPre && filledPre) {
      h.set(hPre)
      uplift.set(upliftPre)
      erod.set(erodPre)
      filled.set(filledPre)
      baseOrdLen = runFlowAndArea(
        filled,
        land,
        cellArea,
        nbrPtr,
        nbrIdx,
        nbrDist,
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
    }

    let firstOrdLen = baseOrdLen
    if (activeBasins.length > 0) {
      firstOrdLen = carveBasinsAndReflood(
        vx,
        vz,
        land,
        coneEnv,
        activeBasins,
        compSeed,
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
    }

    for (let it = basinIter; it < params.iterations; it++) {
      let ordLen = firstOrdLen
      if (it > basinIter) {
        runPriorityFlood(h, land, nbrPtr, nbrIdx, filled, closed, heapVal, heapIdx, 1e-4)
        ordLen = runFlowAndArea(
          filled,
          land,
          cellArea,
          nbrPtr,
          nbrIdx,
          nbrDist,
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
      }
      evolveOneStep(ordLen)
    }

    // 5. Absolute elevations (no per-continent rescale) + shoreline bevel + alpine rock facets
    for (let u = 0; u < V; u++) {
      if (land[u] === 1) {
        const hs = Math.max(0.04, h[u])
        const shore = smoothstep(0, 0.35, distInland[u])
        h[u] = SEA_Y + (coneEnv[u] >= 0.35 ? hs : hs * (0.45 + 0.55 * shore))
      } else {
        h[u] = SEA_Y - 0.56 * (1 - Math.exp(-distSea[u] / 2.25))
      }
    }

    // Crisp high-frequency granite rock-facet cragginess on steep alpine slopes & arêtes (damped at summit apices).
    if (maxSummitK >= 2 && params.crestSharpness > 0.45) {
      const rockDetail = new Float32Array(V)
      for (let u = 0; u < V; u++) {
        if (land[u] === 0) continue
        const af = apexFade[u]
        if (af <= 1e-4) continue
        const hAbove = h[u] - SEA_Y
        if (hAbove < 0.72) continue
        const p0 = nbrPtr[u]
        const p1 = nbrPtr[u + 1]
        let maxSl = 0
        for (let p = p0; p < p1; p++) {
          const sl = Math.abs(h[u] - h[nbrIdx[p]]) / nbrDist[p]
          if (sl > maxSl) maxSl = sl
        }
        if (maxSl > 0.48) {
          const rf = ridgedRotated(vx[u] + 19.3, vz[u] - 11.7, compSeed + 4219, 3, 0.62)
          const w = smoothstep(0.48, 1.15, maxSl) * smoothstep(0.72, 1.7, hAbove) * af
          rockDetail[u] = clamp(w * 0.22 * params.crestSharpness * (rf - 0.34), -0.22, 0.22)
        }
      }
      for (let u = 0; u < V; u++) h[u] += rockDetail[u]
    }

    // 6. Final exact Priority-Flood for inland lakes & organic drainage river extraction
    for (let u = 0; u < V; u++) hPf[u] = land[u] === 1 ? h[u] : SEA_Y

    runPriorityFlood(hPf, land, nbrPtr, nbrIdx, wFlat, closed, heapVal, heapIdx, 0.0)
    runPriorityFlood(hPf, land, nbrPtr, nbrIdx, filled, closed, heapVal, heapIdx, 1e-4)
    runFlowAndArea(
      filled,
      land,
      cellArea,
      nbrPtr,
      nbrIdx,
      nbrDist,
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

    // Connected-component lake extraction using scale-invariant world area & depth thresholds
    lakeId.fill(-1)
    lakeY.fill(SEA_Y)
    lakes = []
    if (params.lakeLevel > 0) {
      const lakeRaw = new Uint8Array(V)
      for (let u = 0; u < V; u++) {
        if (land[u] === 1 && distInland[u] >= 0.85 && wFlat[u] > SEA_Y + 0.1 && wFlat[u] - h[u] > 0.024) {
          lakeRaw[u] = 1
        }
      }
      const visited = new Uint8Array(V)
      const qStack: number[] = []
      for (let u = 0; u < V; u++) {
        if (lakeRaw[u] === 0 || visited[u] === 1) continue
        const comp: number[] = []
        visited[u] = 1
        qStack.length = 0
        qStack.push(u)
        while (qStack.length) {
          const cur = qStack.pop()!
          comp.push(cur)
          const p0 = nbrPtr[cur]
          const p1 = nbrPtr[cur + 1]
          for (let p = p0; p < p1; p++) {
            const nb = nbrIdx[p]
            if (lakeRaw[nb] === 1 && visited[nb] === 0) {
              visited[nb] = 1
              qStack.push(nb)
            }
          }
        }
        if (comp.length < 3) continue
        let compArea = 0
        let maxDepth = 0
        const wVals: number[] = []
        let cx = 0
        let cz = 0
        for (const node of comp) {
          compArea += cellArea[node]
          const d = wFlat[node] - h[node]
          if (d > maxDepth) maxDepth = d
          wVals.push(wFlat[node])
          cx += vx[node]
          cz += vz[node]
        }
        if (compArea < 0.85 || maxDepth < 0.048) continue
        cx /= comp.length
        cz /= comp.length
        const surfY = quantile(wVals, 0.85)
        const lid = lakes.length
        for (const node of comp) {
          lakeId[node] = lid
          lakeY[node] = surfY
        }
        lakes.push({
          id: lid,
          waterY: surfY,
          triIndices: new Int32Array(0),
          continentId: id,
          centerX: cx,
          centerZ: cz,
          vertexCount: comp.length,
        })
      }
    }

    // Verify final flooded extent against every protected building site and its footing perimeter.
    if (lakes.length > 0 && protectedSites.length > 0) {
      const badLakes = new Set<number>()
      for (let si = 0; si < protectedSites.length; si++) {
        const s = protectedSites[si]
        let hit = pointLakeId(s.x, s.z)
        if (hit >= 0) badLakes.add(hit)
        for (let k = 0; k < 16; k++) {
          const a = (k * Math.PI) / 8
          hit = pointLakeId(s.x + Math.cos(a) * SITE_FOOTING_RADIUS, s.z + Math.sin(a) * SITE_FOOTING_RADIUS)
          if (hit >= 0) badLakes.add(hit)
        }
      }
      if (badLakes.size > 0) {
        if (activeBasins.length > 0) {
          // Skip the basin(s) responsible for the offending flooded lake(s) and re-run the post-basin tail.
          const dropIdx = new Set<number>()
          for (const lid of badLakes) {
            const lk = lakes[lid]
            let bestBi = 0
            let bestD2 = Infinity
            for (let bi = 0; bi < activeBasins.length; bi++) {
              const b = activeBasins[bi]
              const d2 = (b.x - lk.centerX) * (b.x - lk.centerX) + (b.z - lk.centerZ) * (b.z - lk.centerZ)
              if (d2 < bestD2) {
                bestD2 = d2
                bestBi = bi
              }
            }
            dropIdx.add(bestBi)
          }
          activeBasins = activeBasins.filter((_, bi) => !dropIdx.has(bi))
          continue
        }
        // Residual unseeded depression intersecting a protected footprint: suppress the lake component.
        const remap = new Int32Array(lakes.length).fill(-1)
        const kept: LakeComponent[] = []
        for (let lid = 0; lid < lakes.length; lid++) {
          if (badLakes.has(lid)) continue
          remap[lid] = kept.length
          kept.push({ ...lakes[lid], id: kept.length })
        }
        for (let u = 0; u < V; u++) {
          const lid = lakeId[u]
          if (lid >= 0) {
            const nl = remap[lid]
            lakeId[u] = nl
            if (nl < 0) lakeY[u] = SEA_Y
          }
        }
        lakes = kept
      }
    }

    // Collect inland Delaunay triangles touching each surviving lake component (exact depth-clipped contour, never sea)
    if (lakes.length > 0) {
      const triBuckets: number[][] = lakes.map(() => [])
      for (let t = 0; t < mesh.T; t++) {
        const a = mesh.verts[3 * t]
        const b = mesh.verts[3 * t + 1]
        const c = mesh.verts[3 * t + 2]
        if (land[a] === 0 || land[b] === 0 || land[c] === 0) continue
        let lid = lakeId[a]
        if (lid < 0) lid = lakeId[b]
        if (lid < 0) lid = lakeId[c]
        if (lid >= 0) {
          triBuckets[lid].push(t)
        }
      }
      for (let lid = 0; lid < lakes.length; lid++) {
        lakes[lid].triIndices = new Int32Array(triBuckets[lid])
      }
    }
    break
  }

  // 7. Trace Chaikin-smoothed organic drainage rivers through the Delaunay graph
  const riverMix = new Float32Array(V)
  const aRiverMin = Math.max(4.2, aCrit * 2.5)
  const isRiv = new Uint8Array(V)
  for (let u = 0; u < V; u++) {
    if (land[u] === 1 && area[u] >= aRiverMin && lakeId[u] < 0) {
      isRiv[u] = 1
    }
  }
  const rivDonors = new Int32Array(V)
  const lakeDonor = new Int32Array(V).fill(-1)
  for (let u = 0; u < V; u++) {
    const r = receiver[u]
    if (r === u) continue
    if (isRiv[u] === 1 && isRiv[r] === 1) rivDonors[r]++
    if (lakeId[u] >= 0 && isRiv[r] === 1 && (lakeDonor[r] < 0 || area[u] > area[lakeDonor[r]])) {
      lakeDonor[r] = u
    }
  }

  for (let s = 0; s < V; s++) {
    if (isRiv[s] === 0) continue
    if (rivDonors[s] !== 0 && rivDonors[s] < 2) continue

    const rawPts: Array<{ x: number; z: number; area: number; u: number }> = []
    const startsFromLake = rivDonors[s] === 0 && lakeDonor[s] >= 0
    if (startsFromLake) {
      const ld = lakeDonor[s]
      rawPts.push({ x: vx[ld], z: vz[ld], area: area[s], u: ld })
    }
    rawPts.push({ x: vx[s], z: vz[s], area: area[s], u: s })
    let cur = s
    let steps = 0
    let reachesSea = false
    let endsInLake = false
    let endsAtConfluence = false
    while (steps < V) {
      const nxt = receiver[cur]
      if (nxt === cur) break
      rawPts.push({ x: vx[nxt], z: vz[nxt], area: area[nxt], u: nxt })
      if (land[nxt] === 0) {
        reachesSea = true
        break
      }
      if (lakeId[nxt] >= 0) {
        endsInLake = true
        break
      }
      if (rivDonors[nxt] >= 2) {
        endsAtConfluence = true
        break
      }
      if (isRiv[nxt] === 0) break
      cur = nxt
      steps++
    }

    if (rawPts.length < 5) continue
    let totalLen = 0
    for (let i = 1; i < rawPts.length; i++) {
      totalLen += Math.hypot(rawPts[i].x - rawPts[i - 1].x, rawPts[i].z - rawPts[i - 1].z)
    }
    if (totalLen < 2.8 && !endsInLake && !startsFromLake) continue
    if (!reachesSea && !endsInLake && !endsAtConfluence) continue

    const startsAtHeadwater = rivDonors[s] === 0 && !startsFromLake

    // Gently depress river channel & immediate banks into a smooth green valley trough
    for (const rp of rawPts) {
      const u = rp.u
      if (land[u] === 1 && lakeId[u] < 0) {
        const strength = clamp(Math.pow(Math.max(0, rp.area / aRiverMin - 0.55), 0.42) * 0.58, 0.28, 1.0)
        if (strength > riverMix[u]) riverMix[u] = strength
        h[u] = Math.max(SEA_Y + 0.012, h[u] - 0.062 * strength)
        const p0 = nbrPtr[u]
        const p1 = nbrPtr[u + 1]
        for (let p = p0; p < p1; p++) {
          const nb = nbrIdx[p]
          if (land[nb] === 1 && lakeId[nb] < 0) {
            if (strength * 0.48 > riverMix[nb]) riverMix[nb] = strength * 0.48
            h[nb] = Math.max(SEA_Y + 0.014, h[nb] - 0.022 * strength)
          }
        }
      }
    }

    const smoothed = chaikinSmooth(rawPts, 2)
    const cumArc = [0]
    for (let i = 1; i < smoothed.length; i++) {
      cumArc.push(
        cumArc[i - 1] + Math.hypot(smoothed[i].x - smoothed[i - 1].x, smoothed[i].z - smoothed[i - 1].z),
      )
    }
    const maxArc = Math.max(1e-4, cumArc[cumArc.length - 1])

    const samplePts: RiverSamplePoint[] = smoothed.map((pt, idx) => {
      const frac = cumArc[idx] / maxArc
      const widthFactor = Math.min(3.4, Math.pow(Math.max(0, pt.area / aRiverMin - 0.65), 0.44))
      const mouthFlare = reachesSea ? smoothstep(0.75, 1.0, frac) * 0.09 : 0
      const headTaper = startsAtHeadwater ? 0.2 + 0.8 * smoothstep(0, 0.24, frac) : 1.0
      const halfW = (0.062 + 0.044 * widthFactor + mouthFlare) * headTaper
      return { x: pt.x, z: pt.z, frac, halfW, arc: cumArc[idx] }
    })

    rivers.push({ pts: samplePts, owner, continent: id, isOutlet: reachesSea })

  }

  // 10. Compute per-vertex slope |∇h|, local concavity AO, max height, and flow azimuth angles
  const slope = new Float32Array(V)
  const ao = new Float32Array(V)
  let maxLandHeight = 0.5
  const angles: number[] = []

  for (let u = 0; u < V; u++) {
    const hu = h[u]
    if (land[u] === 1 && hu - SEA_Y > maxLandHeight) maxLandHeight = hu - SEA_Y
    const p0 = nbrPtr[u]
    const p1 = nbrPtr[u + 1]
    // Least-squares gradient estimate on irregular 1-ring
    let sxx = 0
    let sxz = 0
    let szz = 0
    let sxh = 0
    let szh = 0
    let hSum = 0
    let nCnt = 0
    for (let p = p0; p < p1; p++) {
      const v = nbrIdx[p]
      const dx = vx[v] - vx[u]
      const dz = vz[v] - vz[u]
      const dh = h[v] - hu
      const w = 1 / Math.max(0.04, nbrDist[p] * nbrDist[p])
      sxx += w * dx * dx
      sxz += w * dx * dz
      szz += w * dz * dz
      sxh += w * dx * dh
      szh += w * dz * dh
      hSum += h[v]
      nCnt++
    }
    const det = sxx * szz - sxz * sxz
    if (Math.abs(det) > 1e-8) {
      const gx = (szz * sxh - sxz * szh) / det
      const gz = (sxx * szh - sxz * sxh) / det
      slope[u] = Math.hypot(gx, gz)
    }
    const avgNb = nCnt > 0 ? hSum / nCnt : hu
    // Concave valley/cirque -> subtle darkening (0.76), convex ridge -> sunlit highlight (1.05)
    const rel = clamp((hu - avgNb) / Math.max(0.18, spacing * 0.85), -1, 1)
    ao[u] = clamp(0.95 + rel * 0.14, 0.76, 1.06)

    if (land[u] === 1 && receiver[u] !== u) {
      const r = receiver[u]
      const deg = ((Math.atan2(vz[r] - vz[u], vx[r] - vx[u]) * 180) / Math.PI + 360) % 180
      angles.push(deg)
    }
  }

  const patchMesh: PatchMesh = {
    V: mesh.V,
    T: mesh.T,
    nx: mesh.nx,
    nz: mesh.nz,
    spacing: mesh.spacing,
    minX: mesh.minX,
    maxX: mesh.maxX,
    minZ: mesh.minZ,
    maxZ: mesh.maxZ,
    vx: mesh.vx,
    vz: mesh.vz,
    verts: mesh.verts,
    flips: mesh.flips,
    violations: mesh.violations,
  }
  const patch: TerrainPatch = {
    id,
    mesh: patchMesh,
    land,
    distInland,
    distSea,
    h,
    slope,
    ao,
    lakeId,
    lakeY,
    riverMix,
    maxLandHeight,
    lakes,
    flowAngles: new Float32Array(angles),
    ...spatial,
  }
  return { patch, rivers }
}

export function solveArchipelagoGeomorphology(
  atlas: AtlasLayout,
  tileMap: ReadonlyMap<string, FineTile>,
  contMap: ReadonlyMap<string, PlacedContinent>,
  partialParams: Partial<TerrainParams> = {},
): GeomorphologyResult {
  const tStart = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const solved = islandInputs(atlas, contMap, partialParams).map(solveIsland)
  const patches = solved.map(s => s.patch)
  const tEnd = typeof performance !== 'undefined' ? performance.now() : Date.now()
  return {
    patches,
    sampler: makeTerrainSampler(patches, solved.flatMap(s => s.rivers), tileMap),
    params: terrainParams(partialParams),
    stats: geomorphologyStats(patches, solved.flatMap(s => s.rivers).length, tEnd - tStart),
  }
}

/** Counts over solved patches. */
export function geomorphologyStats(patches: readonly TerrainPatch[], riverCount: number, solveMs: number): GeomorphologyStats {
  let totalLandVerts = 0
  for (const p of patches) for (let u = 0; u < p.land.length; u++) totalLandVerts += p.land[u]
  return {
    solveMs: Number(solveMs.toFixed(1)),
    patchCount: patches.length,
    totalVerts: patches.reduce((n, p) => n + p.mesh.V, 0),
    totalLandVerts,
    totalTris: patches.reduce((n, p) => n + p.mesh.T, 0),
    lakeCount: patches.reduce((n, p) => n + p.lakes.length, 0),
    riverCount,
    delaunayViolations: patches.reduce((n, p) => n + p.mesh.violations, 0),
  }
}

/** The barycentric sampler over solved patches and their rivers. */
export function makeTerrainSampler(
  patches: readonly TerrainPatch[],
  riverPaths: SampledRiverPath[],
  tileMap: ReadonlyMap<string, FineTile>,
): TerrainSampler {
  const RIVER_CELL = 4.0
  const riverGrid = new Map<number, RiverSegment[]>()
  for (const rp of riverPaths) {
    const samplePts = rp.pts
    for (let i = 1; i < samplePts.length; i++) {
      const a = samplePts[i - 1]
      const b = samplePts[i]
      const segHalfW = (a.halfW + b.halfW) * 0.5
      const seg: RiverSegment = {
        ax: a.x,
        az: a.z,
        bx: b.x,
        bz: b.z,
        halfW: segHalfW,
        frac: (a.frac + b.frac) * 0.5,
        isOutlet: rp.isOutlet,
        owner: rp.owner,
        continent: rp.continent,
      }
      const pad = Math.max(0.95, segHalfW * 3.2)
      const minCx = Math.floor((Math.min(a.x, b.x) - pad) / RIVER_CELL)
      const maxCx = Math.floor((Math.max(a.x, b.x) + pad) / RIVER_CELL)
      const minCz = Math.floor((Math.min(a.z, b.z) - pad) / RIVER_CELL)
      const maxCz = Math.floor((Math.max(a.z, b.z) + pad) / RIVER_CELL)
      for (let ix = minCx; ix <= maxCx; ix++) {
        for (let iz = minCz; iz <= maxCz; iz++) {
          const gk = cellKey(ix, iz)
          let arr = riverGrid.get(gk)
          if (!arr) {
            arr = []
            riverGrid.set(gk, arr)
          }
          arr.push(seg)
        }
      }
    }
  }


  function nearestRiver(x: number, z: number): { dist: number; seg: RiverSegment } | null {
    const arr = riverGrid.get(cellKey(Math.floor(x / RIVER_CELL), Math.floor(z / RIVER_CELL)))
    if (!arr) return null
    let bestD2 = 1.96
    let bestSeg: RiverSegment | null = null
    for (let i = 0; i < arr.length; i++) {
      const s = arr[i]
      const d2 = distSqToSegment(x, z, s.ax, s.az, s.bx, s.bz)
      if (d2 < bestD2) {
        bestD2 = d2
        bestSeg = s
      }
    }
    return bestSeg ? { dist: Math.sqrt(bestD2), seg: bestSeg } : null
  }

  function queryPatches(x: number, z: number): BaryHit | null {
    let best: BaryHit | null = null
    for (let i = 0; i < patches.length; i++) {
      const hit = samplePatchBarycentric(patches[i], x, z)
      if (!hit) continue
      if (hit.landFrac >= 0.99) return hit
      if (!best || hit.landFrac > best.landFrac + 1e-4 || (Math.abs(hit.landFrac - best.landFrac) <= 1e-4 && hit.h > best.h)) {
        best = hit
      }
    }
    return best
  }

  function sampleNatural(x: number, z: number): NaturalSample {
    const hit = queryPatches(x, z)
    const c0 = unworld({ x, z }, RADIUS)
    const ownTile = tileMap.get(key(c0)) || null
    let nearestTile = ownTile
    if (!nearestTile) {
      let bestD2 = Infinity
      for (let i = 0; i < HEX_RING2.length; i++) {
        const t = tileMap.get(`${c0.q + HEX_RING2[i][0]},${c0.r + HEX_RING2[i][1]}`)
        if (t) {
          const d2 = (x - t.x) * (x - t.x) + (z - t.z) * (z - t.z)
          if (d2 < bestD2) {
            bestD2 = d2
            nearestTile = t
          }
        }
      }
    }
    const hVal = hit ? hit.h : SEA_Y - 0.56
    const sl = hit ? hit.slope : 0
    return {
      h: hVal,
      baseH: hVal,
      ridge: sl,
      slope: sl,
      ownTile,
      nearestTile,
      landRatio: hit ? hit.landFrac : 0,
    }
  }

  function sample(x: number, z: number): TerrainSample {
    const hit = queryPatches(x, z)
    const c0 = unworld({ x, z }, RADIUS)
    const ownTile = tileMap.get(key(c0)) || null
    const hVal = hit ? hit.h : SEA_Y - 0.56
    const sl = hit ? hit.slope : 0
    const isLake = Boolean(hit?.isLake)
    const lakeY = hit?.lakeY ?? null

    let isRiver = false
    let riverBank = false
    let riverOwner: TileOwner | null = null
    let riverDist = 99
    const rv = nearestRiver(x, z)
    if (rv && hVal > SEA_Y - 0.12) {
      riverDist = rv.dist
      const hw = rv.seg.halfW || 0.14
      if (rv.dist < hw * 2.5) riverBank = true
      if (rv.dist < hw * 1.25) {
        isRiver = true
        riverOwner = rv.seg.owner
      }
    }

    return {
      h: hVal,
      baseH: hVal,
      ridge: sl,
      slope: sl,
      ownTile,
      nearestTile: ownTile,
      isRiver,
      riverBank,
      riverOwner,
      riverDist,
      isLake,
      lakeY,
    }
  }

  function sampleHeight(x: number, z: number): number {
    const hit = queryPatches(x, z)
    return hit ? hit.h : SEA_Y - 0.56
  }

  function sampleSlope(x: number, z: number): number {
    const hit = queryPatches(x, z)
    return hit ? hit.slope : 0
  }

  function isInRiver(x: number, z: number): boolean {
    const rv = nearestRiver(x, z)
    if (!rv) return false
    return rv.dist < (rv.seg.halfW || 0.14) + 0.12
  }

  function isInLake(x: number, z: number): boolean {
    const hit = queryPatches(x, z)
    return Boolean(hit?.isLake)
  }

  function isInWater(x: number, z: number): boolean {
    const hit = queryPatches(x, z)
    if (!hit || hit.h <= SEA_Y + 0.025 || hit.isLake) return true
    return isInRiver(x, z)
  }

  function lakeSurfaceY(x: number, z: number): number | null {
    const hit = queryPatches(x, z)
    return hit?.isLake ? hit.lakeY : null
  }

  function riverSurfaceY(x: number, z: number): number {
    const hVal = sampleHeight(x, z)
    return Math.max(SEA_Y + 0.022, hVal + 0.042)
  }

  const sampler: TerrainSampler = {
    sample,
    sampleNatural,
    sampleHeight,
    sampleSlope,
    isInRiver,
    isInLake,
    isInWater,
    nearestRiver,
    riverSurfaceY,
    lakeSurfaceY,
    riverPaths,
  }

  return sampler
}

/** Measure 8-fold grid alignment bias |mean(cos(8*theta))| over flow angles in degrees. */
export function flowEightFoldBias(patches: readonly TerrainPatch[]): number {
  let sum = 0
  let count = 0
  for (const p of patches) {
    const arr = p.flowAngles
    if (!arr) continue
    for (let i = 0; i < arr.length; i++) {
      sum += Math.cos((arr[i] * Math.PI * 8) / 180)
      count++
    }
  }
  return count > 0 ? sum / count : 0
}
