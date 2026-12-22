// Lands to cut up in the partition's tests: a connected coast grown cell by cell.

import { hashUid, HEX_DIRS, L3_RADIUS, type LandCell } from '../src/map/partition.js'

export interface LandDiskCell extends LandCell {
  readonly q: number
  readonly r: number
}

/** Axial L3 hex centre in world coordinates. */
export function hexWorld(q: number, r: number, radius = L3_RADIUS): { x: number; z: number } {
  return {
    x: Math.sqrt(3) * radius * (q + r / 2),
    z: 1.5 * radius * r,
  }
}

interface HeapItem {
  score: number
  q: number
  r: number
  x: number
  z: number
}

function heapLess(a: HeapItem, b: HeapItem): boolean {
  return a.score < b.score || (a.score === b.score && (a.q < b.q || (a.q === b.q && a.r < b.r)))
}

function heapPush(heap: HeapItem[], item: HeapItem): void {
  heap.push(item)
  let i = heap.length - 1
  while (i > 0) {
    const p = (i - 1) >> 1
    if (!heapLess(heap[i], heap[p])) break
    const tmp = heap[i]
    heap[i] = heap[p]
    heap[p] = tmp
    i = p
  }
}

function heapPop(heap: HeapItem[]): HeapItem {
  const top = heap[0]
  const last = heap.pop()!
  if (heap.length > 0) {
    heap[0] = last
    let i = 0
    const n = heap.length
    while (true) {
      let best = i
      const l = i * 2 + 1
      const r = l + 1
      if (l < n && heapLess(heap[l], heap[best])) best = l
      if (r < n && heapLess(heap[r], heap[best])) best = r
      if (best === i) break
      const tmp = heap[i]
      heap[i] = heap[best]
      heap[best] = tmp
      i = best
    }
  }
  return top
}

function coastHash2(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Smooth C2 value noise in [-1, 1]. */
function coastNoise2(x: number, z: number, seed: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10)
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10)
  const a = coastHash2(ix, iz, seed)
  const b = coastHash2(ix + 1, iz, seed)
  const c = coastHash2(ix, iz + 1, seed)
  const d = coastHash2(ix + 1, iz + 1, seed)
  return (a + (b - a) * ux + (c - a + (a - b - c + d) * ux) * uz) * 2 - 1
}

/** Rotated multi-octave fBm in world units with zero axis alignment. */
function coastFbm(x: number, z: number, seed: number, amps: readonly number[], baseFreq: number, lacunarity = 2.04): number {
  let sum = 0
  let freq = baseFreq
  let px = x
  let pz = z
  for (let o = 0; o < amps.length; o++) {
    sum += amps[o] * coastNoise2(px * freq + o * 19.37, pz * freq - o * 13.71, seed + o * 31)
    const nx = 0.8 * px - 0.6 * pz
    const nz = 0.6 * px + 0.8 * pz
    px = nx
    pz = nz
    freq *= lacunarity
  }
  return sum
}

const COAST_FBM_AMPS = [5.4, 3.0, 1.4, 0.55] as const

/**
 * Build a connected, prefix-monotonic fractal L3 hex landmass of `cellCount` cells
 * grown from (0, 0) by priority flood over a fixed hidden landscape (gentle
 * anisotropic dome minus seeded domain-warped fBm in absolute world units).
 * Growing `cellCount` uncovers more of the fixed landscape at the coast without
 * altering interior cells or their indices.
 */
export function buildLandDisk(cellCount: number, seedUid: string, radius = L3_RADIUS): LandDiskCell[] {
  const n = Math.max(0, Math.floor(cellCount))
  if (n === 0) return []

  const seed = (hashUid(`coast-seed:${seedUid}`) * 0x7fffffff) | 0
  const theta = hashUid(`coast-ang:${seedUid}`) * Math.PI
  const cosT = Math.cos(theta)
  const sinT = Math.sin(theta)
  const aspect = 1 + 0.58 * hashUid(`coast-asp:${seedUid}`)
  const invSqrtAsp = 1 / Math.sqrt(aspect)
  const sqrtAsp = Math.sqrt(aspect)
  const ox = (hashUid(`coast-ox:${seedUid}`) - 0.5) * 240
  const oz = (hashUid(`coast-oz:${seedUid}`) - 0.5) * 240

  const score = (x: number, z: number): number => {
    const u = x * cosT + z * sinT
    const v = -x * sinT + z * cosT
    const dome = Math.pow(Math.hypot(u * invSqrtAsp, v * sqrtAsp), 0.96)
    const wx =
      x +
      4.2 * coastNoise2(x * 0.052 + ox + 11.3, z * 0.052 + oz - 7.1, seed + 101) +
      1.1 * coastNoise2(x * 0.13 + ox + 3.7, z * 0.13 + oz + 14.2, seed + 131)
    const wz =
      z +
      4.2 * coastNoise2(x * 0.052 + ox - 5.9, z * 0.052 + oz + 17.4, seed + 211) +
      1.1 * coastNoise2(x * 0.13 + ox - 12.1, z * 0.13 + oz - 4.8, seed + 241)
    const h = coastFbm(wx + ox, wz + oz, seed + 307, COAST_FBM_AMPS, 0.045, 2.04)
    return dome - h
  }

  const seen = new Set<string>(['0,0'])
  const heap: HeapItem[] = [{ score: score(0, 0), q: 0, r: 0, x: 0, z: 0 }]
  const picked: { q: number; r: number; x: number; z: number }[] = []
  const indexByKey = new Map<string, number>()

  while (picked.length < n && heap.length > 0) {
    const cur = heapPop(heap)
    const idx = picked.length
    picked.push({ q: cur.q, r: cur.r, x: cur.x, z: cur.z })
    indexByKey.set(`${cur.q},${cur.r}`, idx)

    for (const [dq, dr] of HEX_DIRS) {
      const nq = cur.q + dq
      const nr = cur.r + dr
      const k = `${nq},${nr}`
      if (seen.has(k)) continue
      seen.add(k)
      const pt = hexWorld(nq, nr, radius)
      heapPush(heap, { score: score(pt.x, pt.z), q: nq, r: nr, x: pt.x, z: pt.z })
    }
  }

  return picked.map(c => {
    const neighbors: number[] = []
    for (const [dq, dr] of HEX_DIRS) {
      const nb = indexByKey.get(`${c.q + dq},${c.r + dr}`)
      if (nb !== undefined) neighbors.push(nb)
    }
    return { q: c.q, r: c.r, x: c.x, z: c.z, neighbors }
  })
}
