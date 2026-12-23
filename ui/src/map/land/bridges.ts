// Where a road meets a river. A plan is made on a coarse land, before the ground is carved, so its
// roads only know roughly where the water runs. Here they meet the river that is drawn: a road
// that splashed along the water keeps to the bank, one that has to cross goes straight over, and
// a stone bridge stands under it.
import type { Yard } from './build.js'
import type { Steps } from './spread.js'
import { ROOF, WALL } from './townshade.js'

const { min, max, floor, round, hypot, atan2, sin, cos } = Math

export interface Way {
  /** x, z, x, z ... */
  path: number[]
  width: number
  street: boolean
}
export interface Bridge {
  ax: number
  az: number
  bx: number
  bz: number
  /** Of the road over it. */
  width: number
}
export interface Water {
  /** How much river there is at a place; over `WET` it is water. */
  river(x: number, z: number): number
  ground(x: number, z: number): number
}

/** Where a road counts as in the water: just outside the line where a river is drawn. */
const WET = 0.27
/** Side of a cell when a crossing is looked for, and how far round the water it may look. */
const CELL = 0.07,
  ROUND = 0.7
/** How many times longer a step through the water seems, and one along a road that is there. */
const WADE = 7,
  WORN = 0.4
/** The longest bridge anyone built. */
const LONGEST = 1.1
/** Roads this close are one road. */
const SAME = 0.05

/** Points by square, for asking what is near. */
class Spots {
  private readonly at = new Map<number, number[]>()
  private static key(i: number, j: number): number {
    return (i + 5000) * 10007 + j + 5000
  }
  add(x: number, z: number): void {
    const k = Spots.key(floor(x), floor(z)),
      l = this.at.get(k)
    if (l) l.push(x, z)
    else this.at.set(k, [x, z])
  }
  /** The nearest one closer than `r`, up to 1. */
  near(x: number, z: number, r: number): [number, number] | null {
    let best: [number, number] | null = null
    for (let i = floor(x - r); i <= floor(x + r); i++)
      for (let j = floor(z - r); j <= floor(z + r); j++) {
        const l = this.at.get(Spots.key(i, j))
        for (let k = 0; l && k < l.length; k += 2) {
          const d = hypot(l[k] - x, l[k + 1] - z)
          if (d < r) ((r = d), (best = [l[k], l[k + 1]]))
        }
      }
    return best
  }
}

const reversed = (p: readonly number[]): number[] => {
  const o: number[] = []
  for (let i = p.length - 2; i >= 0; i -= 2) o.push(p[i], p[i + 1])
  return o
}
/** The same way with its corners cut. Its ends stay. */
function ease(p: number[]): number[] {
  for (let pass = 0; pass < 2; pass++) {
    const o = [p[0], p[1]]
    for (let i = 0; i < p.length - 2; i += 2)
      for (const t of [0.25, 0.75]) o.push(p[i] + (p[i + 2] - p[i]) * t, p[i + 1] + (p[i + 3] - p[i + 1]) * t)
    o.push(p[p.length - 2], p[p.length - 1])
    p = o
  }
  return p
}

/** A step to a road, or part of one, so that the work can be spread. */
export function* mend(roads: readonly Way[], water: Water): Steps<{ roads: Way[]; bridges: Bridge[] }> {
  const out: Way[] = [],
    bridges: Bridge[] = [],
    old = new Spots(),
    laid = new Spots(),
    decks = new Spots()
  const deep = (x: number, z: number): boolean => water.river(x, z) > WET || water.ground(x, z) < 0.012
  const wet = (x: number, z: number): boolean => deep(x, z) && !decks.near(x, z, SAME)

  /** The easiest way from one dry place to another near by. */
  const around = (ax: number, az: number, bx: number, bz: number): number[] | null => {
    const x0 = min(ax, bx) - ROUND,
      z0 = min(az, bz) - ROUND,
      w = Math.ceil((max(ax, bx) + ROUND - x0) / CELL),
      h = Math.ceil((max(az, bz) + ROUND - z0) / CELL),
      cost = new Float32Array(w * h).fill(Infinity),
      from = new Int32Array(w * h).fill(-1),
      price = new Float32Array(w * h),
      cell = (x: number, z: number) => min(h - 1, floor((z - z0) / CELL)) * w + min(w - 1, floor((x - x0) / CELL)),
      start = cell(ax, az),
      to = cell(bx, bz)
    // a ring of buckets does for a queue, because no step costs more than a few cells
    const most = WADE * 1.5,
      wide = 0.25,
      ring = Array.from({ length: Math.ceil(most / wide) + 2 }, () => [] as number[])
    cost[start] = 0
    ring[0].push(start)
    let waiting = 1
    for (let b = 0; waiting; b++) {
      const l = ring[b % ring.length]
      while (l.length) {
        const i = l.pop()!
        waiting--
        if (floor(cost[i] / wide) < b) continue
        if (i === to) {
          const back: number[] = []
          for (let c = from[to]; c >= 0 && c !== start; c = from[c]) back.push(c)
          const p = [ax, az]
          for (const c of back.reverse()) p.push(x0 + ((c % w) + 0.5) * CELL, z0 + (floor(c / w) + 0.5) * CELL)
          p.push(bx, bz)
          return p
        }
        const x = i % w,
          y = floor(i / w)
        for (let q = -1; q <= 1; q++)
          for (let p = -1; p <= 1; p++) {
            if ((!p && !q) || x + p < 0 || y + q < 0 || x + p >= w || y + q >= h) continue
            const j = i + q * w + p
            if (!price[j]) {
              const wx = x0 + (x + p + 0.5) * CELL,
                wz = z0 + (y + q + 0.5) * CELL
              price[j] = wet(wx, wz) ? WADE : laid.near(wx, wz, SAME) ? WORN : 1
            }
            const c = cost[i] + (p && q ? 1.414 : 1) * price[j]
            if (c >= cost[j]) continue
            cost[j] = c
            from[j] = i
            ring[floor(c / wide) % ring.length].push(j)
            waiting++
          }
      }
    }
    return null
  }

  for (const r of roads) {
    if (r.street) {
      out.push(r)
      continue
    }
    yield
    let p = r.path
    // an end that lay on an older road finds that road again, wherever it lies now
    const joins = [0, p.length - 2].map((i) => !!old.near(p[i], p[i + 1], 0.2))
    for (let i = 0; i < p.length; i += 2) old.add(p[i], p[i + 1])
    let a = 0,
      b = p.length - 2
    while (a < b && wet(p[a], p[a + 1])) a += 2
    while (b > a && wet(p[b], p[b + 1])) b -= 2
    if (b - a < 2) continue
    p = p.slice(a, b + 2)
    for (const end of [0, 1]) {
      if (!joins[end]) continue
      const i = end ? p.length - 2 : 0,
        to = laid.near(p[i], p[i + 1], 1)
      if (!to || hypot(to[0] - p[i], to[1] - p[i + 1]) < SAME) continue
      const way = around(p[i], p[i + 1], to[0], to[1])
      if (!way) continue
      p = end ? [...p, ...ease(way).slice(2)] : [...ease(reversed(way)), ...p.slice(2)]
    }

    // round the water, or over it at its narrowest
    const q: number[] = []
    for (let i = 0; i < p.length; i += 2) {
      if (!wet(p[i], p[i + 1])) {
        q.push(p[i], p[i + 1])
        continue
      }
      let e = i
      // stretches of one river with a step of bank between them are one crossing
      for (let k = i; k < p.length && k < e + 8; k += 2) if (wet(p[k], p[k + 1])) e = k
      let to = min(p.length - 2, e + 4)
      while (to < p.length - 2 && wet(p[to], p[to + 1])) to += 2
      if (q.length > 4) q.length -= 2
      const n = q.length,
        way = n && around(q[n - 2], q[n - 1], p[to], p[to + 1])
      q.push(...(way ? ease(way).slice(2) : p.slice(i, to + 2)))
      i = to
    }
    const path = soften(straighten(q, r.width))
    for (let i = 0; i < path.length; i += 2) if (!wet(path[i], path[i + 1])) laid.add(path[i], path[i + 1])
    out.push({ ...r, path })
  }
  return { roads: out, bridges }

  /** The last dry place on the way from one that is dry to one that is not. */
  function bank(ax: number, az: number, bx: number, bz: number): [number, number] {
    let [lo, hi] = [0, 1]
    for (let k = 0; k < 5; k++) {
      const t = (lo + hi) / 2
      if (wet(ax + (bx - ax) * t, az + (bz - az) * t)) hi = t
      else lo = t
    }
    return [ax + (bx - ax) * lo, az + (bz - az) * lo]
  }

  /** Take the corners out of a road, except on its bridges and at its ends. */
  function soften(p: number[]): number[] {
    const n = p.length
    // a bridge does not move, and the first step off it goes on the way it pointed
    const held = Array.from({ length: n / 2 }, (_, i) => !i || i === n / 2 - 1 || !!decks.near(p[i * 2], p[i * 2 + 1], 0.02))
    for (let pass = 0; pass < 14; pass++) {
      const o = p.slice()
      for (let i = 2; i < n - 2; i += 2) {
        if (held[i / 2]) continue
        const x = (p[i - 2] + p[i] * 2 + p[i + 2]) / 4,
          z = (p[i - 1] + p[i + 1] * 2 + p[i + 3]) / 4
        if (!wet(x, z)) ((o[i] = x), (o[i + 1] = z))
      }
      p = o
    }
    return p
  }

  /** Make every crossing of a road straight from bank to bank, and put a bridge there. */
  function straighten(p: number[], width: number): number[] {
    const o: number[] = []
    for (let i = 0; i < p.length; i += 2) {
      if (!i || !wet(p[i], p[i + 1])) {
        // over a bridge that is there, a road keeps to the middle of it
        o.push(...((deep(p[i], p[i + 1]) && decks.near(p[i], p[i + 1], SAME)) || [p[i], p[i + 1]]))
        continue
      }
      let e = i
      while (e < p.length - 2 && wet(p[e], p[e + 1])) e += 2
      const [ax, az] = bank(p[i - 2], p[i - 1], p[i], p[i + 1]),
        [bx, bz] = e > i ? bank(p[e], p[e + 1], p[e - 2], p[e - 1]) : [p[e], p[e + 1]],
        long = hypot(bx - ax, bz - az)
      if (long > 0.01 && long < LONGEST) {
        bridges.push({ ax, az, bx, bz, width })
        o.push(ax, az)
        const n = max(1, round(long / 0.05))
        for (let k = 0; k <= n; k++) {
          const x = ax + ((bx - ax) * k) / n,
            z = az + ((bz - az) * k) / n
          decks.add(x, z)
          if (k) o.push(x, z)
        }
        if (!wet(p[e], p[e + 1])) o.push(p[e], p[e + 1])
      } else for (let k = i; k <= e; k += 2) o.push(p[k], p[k + 1])
      i = e
    }
    return o
  }
}

/** How wide each arch is, and the pier between two. */
const ARCH = 0.075,
  PIER = 0.014
/** How far the deck stands over the banks and over the water, and how thick it is. */
const OVER = 0.01,
  CLEAR = 0.042,
  DECK = 0.007
/** Stones a side that make the round of an arch. */
const STONES = 4

/** Put up a bridge: piers, arches of stepped stone, a deck and a low wall on either side. */
export function span({ ax, az, bx, bz, width }: Bridge, water: Water, yard: Yard): void {
  const long = hypot(bx - ax, bz - az) + 0.05,
    turn = atan2(bx - ax, az - bz),
    [ex, ez] = [sin(turn), -cos(turn)],
    [mx, mz] = [(ax + bx) / 2, (az + bz) / 2],
    // the water lies a little lower than either bank
    low = max(0, min(water.ground(mx, mz), water.ground(ax, az), water.ground(bx, bz))),
    top = max(water.ground(ax, az) + OVER, water.ground(bx, bz) + OVER, low + CLEAR),
    wide = width * 1.5 + 0.012,
    n = max(1, round((long - PIER) / (ARCH + PIER))),
    gap = (long - PIER * (n + 1)) / n,
    under = top - DECK - low
  /** `at` is how far along from the middle, `side` how far to one side, `y` over the water. */
  const stone = (at: number, side: number, y: number, l: number, w: number, h: number, sink = 0): void =>
    yard.write(
      -1,
      false,
      mx + ex * at - ez * side,
      low + y,
      mz + ez * at + ex * side,
      turn,
      [l, w, h, 0],
      sink,
      [0, 0, WALL.ashlar, ROOF.stone],
      [0.37, 0, 0.4, 0],
    )
  stone(0, 0, under, long, wide, DECK)
  for (const s of [-1, 1]) stone(0, s * (wide / 2 - 0.002), top - low, long, 0.004, 0.008)
  for (let k = 0; k <= n; k++) {
    const at = -long / 2 + PIER / 2 + k * (gap + PIER)
    stone(at, 0, 0, PIER, wide, under, 0.12)
    for (let i = 0; i < STONES; i++) {
      // a quarter circle on either side of the pier, as deep as the arch is high there
      const l = gap / 2 / STONES,
        deep = under * 0.92 * (1 - Math.sqrt(1 - (1 - (i + 0.5) / STONES) ** 2))
      for (const s of [-1, 1])
        if (s < 0 ? k > 0 : k < n) stone(at + s * (PIER / 2 + (i + 0.5) * l), 0, under - deep, l, wide * 0.94, deep)
    }
  }
}
