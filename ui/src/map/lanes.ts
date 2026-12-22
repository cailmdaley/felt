import { DIRECTIONS, distance, key, world } from './layout'
import type { Axial, WorldXZ } from './types'

/** Tiles of open water a search may stray past the lands' own reach. */
const MARGIN = 8

/**
 * The way over water from one land to another: over the open sea where it can,
 * eased so it reads as a current. Null where no water joins them.
 */
export function sail(from: readonly Axial[], to: readonly Axial[], land: ReadonlySet<string>): WorldXZ[] | null {
  let best = Infinity
  let a = from[0]!
  let b = to[0]!
  for (const p of from)
    for (const q of to) {
      const d = distance({ q: p.q - q.q, r: p.r - q.r })
      if (d < best) [best, a, b] = [d, p, q]
    }
  const goal = key(b)
  const far = distance({ q: a.q - b.q, r: a.r - b.r }) + MARGIN * 2
  const cost = new Map([[key(a), 0]])
  const back = new Map<string, string>()
  const at = new Map([[key(a), a]])
  const buckets: string[][] = [[key(a)]]
  for (let c = 0; c < buckets.length; c++)
    for (const k of buckets[c] ?? []) {
      if (cost.get(k) !== c) continue
      if (k === goal) return ease(trace(k, back).map((s) => world(at.get(s)!)))
      const p = at.get(k)!
      for (const [dq, dr] of DIRECTIONS) {
        const n = { q: p.q + dq, r: p.r + dr }
        const nk = key(n)
        if (nk !== goal && land.has(nk)) continue
        if (distance({ q: n.q - a.q, r: n.r - a.r }) > far) continue
        const shore = DIRECTIONS.some(([x, y]) => land.has(key({ q: n.q + x, r: n.r + y })))
        const next = c + (shore ? 4 : 2)
        if (next >= (cost.get(nk) ?? Infinity)) continue
        cost.set(nk, next)
        at.set(nk, n)
        back.set(nk, k)
        ;(buckets[next] ??= []).push(nk)
      }
    }
  return null
}

function trace(k: string, back: ReadonlyMap<string, string>): string[] {
  const way = [k]
  for (let p = back.get(k); p !== undefined; p = back.get(p)) way.push(p)
  return way.reverse()
}

/** Drop the lattice's zigzag: average along the way, holding both ends. */
function ease(way: WorldXZ[]): WorldXZ[] {
  for (let pass = 0; pass < 6; pass++)
    way = way.map((p, i) => {
      const a = way[i - 1]
      const b = way[i + 1]
      return a && b ? { x: (a.x + 2 * p.x + b.x) / 4, z: (a.z + 2 * p.z + b.z) / 4 } : p
    })
  return way
}
