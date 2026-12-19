// Exact Lawson-legalized jittered equilateral Delaunay mesh builder.
import { clamp } from './math.js'
import type { WorldXZ } from './types.js'

const SQRT3 = Math.sqrt(3)

export function hash2(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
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
