// Ways over the land: round steep ground, along the river rather than through
// it, and by boat over the sea. Footpaths leave one place for many, and join
// where they go the same way.
//
// It touches no page, and stops every few thousand steps (`spread`), so a map
// under a finger never waits for it.

import type { Land } from './land/raise.js'
import type { Steps } from './land/spread.js'

export interface Spot {
  x: number
  z: number
}

/** A stretch of way that looks the same from end to end. */
export interface Piece {
  /** x, z, x, z, … beginning at the end nearer to where all ways begin. */
  xz: number[]
  /** Whether each point is at sea. */
  sea: boolean[]
  /** How far along the way its first point is. */
  along: number
  /** 0 to 1: how broad and bare it is trodden. */
  worn: number
  /** 0 to 1: how brightly it is picked out. */
  lit: number
  /** Which of the places asked for it leads to, by their order. */
  to: number[]
}
export type Look = Pick<Piece, 'worn' | 'lit'>

/** A stretch of land, laid out in squares to find ways over. */
interface Chart {
  w: number
  h: number
  x0: number
  z0: number
  cell: number
  height: Float32Array
  /** How hard each square is to cross, times its length. */
  hard: Float32Array
}

/** Squares along a side of the whole land. */
const WORLD_CELLS = 512
/** The value of `Land.river` from which there is water to wade. */
const WET = 88
/** Going aboard or ashore costs as much as walking this many squares. */
const EMBARK = 7
/** Squares looked at between two pauses. */
const TURN = 3000

const { floor, ceil, abs, hypot } = Math
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v)

function hash(x: number, y: number): number {
  let q = Math.imul(x, 374761393) + Math.imul(y, 668265263)
  q = Math.imul(q ^ (q >>> 13), 1274126177)
  return ((q ^ (q >>> 16)) >>> 0) / 4294967296
}

/** Height of the land, the sea floor below 0. */
export function heightAt({ n, size, x0, z0, height }: Land, x: number, z: number): number {
  const u = clamp(((x - x0) / size) * n - 0.5, 0, n - 1.001)
  const v = clamp(((z - z0) / size) * n - 0.5, 0, n - 1.001)
  const k = floor(v) * n + floor(u)
  const f = u - floor(u)
  const g = v - floor(v)
  return (height[k] * (1 - f) + height[k + 1] * f) * (1 - g) + (height[k + n] * (1 - f) + height[k + n + 1] * f) * g
}

function* chart(land: Land, x0: number, z0: number, x1: number, z1: number, cell: number): Steps<Chart> {
  const w = ceil((x1 - x0) / cell)
  const h = ceil((z1 - z0) / cell)
  const height = new Float32Array(w * h)
  const hard = new Float32Array(w * h)
  const wade = (x: number, z: number): boolean => {
    const i = floor(((x - land.x0) / land.size) * land.n)
    const j = floor(((z - land.z0) / land.size) * land.n)
    return i >= 0 && j >= 0 && i < land.n && j < land.n && land.river[j * land.n + i] > WET
  }
  for (let j = 0, k = 0; j < h; j++) {
    for (let i = 0; i < w; i++, k++) {
      const x = x0 + (i + 0.5) * cell
      const z = z0 + (j + 0.5) * cell
      height[k] = heightAt(land, x, z)
      // Uneven ground, so that a way over a plain still wanders.
      hard[k] = (0.7 + 0.6 * hash(i >> 1, j >> 1)) * (wade(x, z) ? 3.2 : 1)
    }
    if (j % 16 === 15) yield
  }
  return { w, h, x0, z0, cell, height, hard }
}

const cellOf = (c: Chart, p: Spot): number =>
  clamp(floor((p.z - c.z0) / c.cell), 0, c.h - 1) * c.w + clamp(floor((p.x - c.x0) / c.cell), 0, c.w - 1)

/** From every square on the easiest way to a goal, the square before it; -1 at `from`, -2 where no way led. */
function* explore(c: Chart, from: number, goals: Iterable<number>): Steps<Int32Array> {
  const { w, h, cell, height, hard } = c
  const cost = new Float32Array(w * h).fill(Infinity)
  const back = new Int32Array(w * h).fill(-2)
  const left = new Set(goals)
  const keys: number[] = []
  const at: number[] = []
  const push = (k: number, v: number): void => {
    let i = keys.length
    keys.push(k)
    at.push(v)
    for (; i; ) {
      const p = (i - 1) >> 1
      if (keys[p] <= k) break
      keys[i] = keys[p]
      at[i] = at[p]
      i = p
    }
    keys[i] = k
    at[i] = v
  }
  const pop = (): number => {
    const top = at[0]
    const k = keys.pop()!
    const v = at.pop()!
    const n = keys.length
    if (n) {
      let i = 0
      for (;;) {
        let q = 2 * i + 1
        if (q >= n) break
        if (q + 1 < n && keys[q + 1] < keys[q]) q++
        if (keys[q] >= k) break
        keys[i] = keys[q]
        at[i] = at[q]
        i = q
      }
      keys[i] = k
      at[i] = v
    }
    return top
  }
  cost[from] = 0
  back[from] = -1
  push(0, from)
  for (let seen = 1; keys.length; seen++) {
    if (seen % TURN === 0) yield
    const g = keys[0]
    const v = pop()
    if (g > cost[v]) continue
    left.delete(v)
    if (!left.size) break
    const x = v % w
    const y = (v / w) | 0
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const X = x + i
        const Y = y + j
        if ((!i && !j) || X < 0 || Y < 0 || X >= w || Y >= h) continue
        const u = Y * w + X
        const l = i && j ? Math.SQRT2 : 1
        const [wasSea, isSea] = [height[v] <= 0, height[u] <= 0]
        const up = abs(height[u] - height[v]) / (l * cell)
        const step = wasSea && isSea ? 1.25 * l : wasSea !== isSea ? l + EMBARK : l * (1 + 4 * up + 20 * up * up) * hard[u]
        const next = Math.fround(g + step)
        if (next < cost[u]) {
          cost[u] = next
          back[u] = v
          push(next, u)
        }
      }
    }
  }
  return back
}

/** The squares from the start to `goal`, or none where no way led. */
function trace(back: Int32Array, goal: number): number[] {
  const way: number[] = []
  if (back[goal] === -2) return way
  for (let v = goal; v >= 0; v = back[v]) way.push(v)
  return way.reverse()
}

/** The squares as a line on the ground, its corners walked off and its ends where they are given. */
function line(c: Chart, cells: readonly number[], first?: Spot, last?: Spot): Pick<Piece, 'xz' | 'sea'> {
  if (cells.length < 2) return { xz: [], sea: [] }
  const xz = cells.flatMap(v => [c.x0 + ((v % c.w) + 0.5) * c.cell, c.z0 + (((v / c.w) | 0) + 0.5) * c.cell])
  if (first) [xz[0], xz[1]] = [first.x, first.z]
  if (last) [xz[xz.length - 2], xz[xz.length - 1]] = [last.x, last.z]
  for (let round = 0; round < 7; round++) {
    let [px, pz] = xz
    for (let i = 2; i < xz.length - 2; i += 2) {
      const [x, z] = [xz[i], xz[i + 1]]
      xz[i] = (px + 2 * x + xz[i + 2]) / 4
      xz[i + 1] = (pz + 2 * z + xz[i + 3]) / 4
      ;[px, pz] = [x, z]
    }
  }
  return { xz, sea: cells.map(v => c.height[v] <= 0) }
}

export interface Footpaths {
  pieces: Piece[]
  /** The way to each place in turn, x, z, x, z, … from the start; empty where there is none. */
  routes: number[][]
}

/**
 * The footpaths from one place to many. Where several go the same way they are
 * one path, trodden by all of them: `look` says how a stretch looks that was
 * walked `steps` times.
 */
export function* footpaths(land: Land, from: Spot, to: ReadonlyArray<Spot & { steps: number }>, look: (steps: number) => Look): Steps<Footpaths> {
  const c = yield* chart(land, land.x0, land.z0, land.x0 + land.size, land.z0 + land.size, land.size / WORLD_CELLS)
  const start = cellOf(c, from)
  const goals = new Map<number, Spot>()
  const walkers = new Map<number, number[]>()
  for (const p of to) if (cellOf(c, p) !== start) goals.set(cellOf(c, p), p)
  if (!goals.size) return { pieces: [], routes: to.map(() => []) }
  const back = yield* explore(c, start, goals.keys())
  const routes = to.map((p, k) => {
    const way = trace(back, cellOf(c, p))
    for (const v of way) walkers.set(v, [...(walkers.get(v) ?? []), k])
    return line(c, way, from, p).xz
  })
  yield
  const far = new Map<number, number>([[start, 0]])
  const laid = new Set<number>()
  const pieces: Piece[] = []
  for (const goal of goals.keys()) {
    const way = trace(back, goal)
    for (let i = 1; i < way.length; i++) {
      const [a, b] = [way[i - 1], way[i]]
      far.set(b, far.get(a)! + c.cell * hypot((a % c.w) - (b % c.w), ((a / c.w) | 0) - ((b / c.w) | 0)))
    }
    // Every square is laid once, with the stretch it lies in that the same walkers take: paths only part, so as many are the same.
    for (let i = 1; i < way.length; ) {
      const first = i
      const by = walkers.get(way[i])!
      while (i < way.length && walkers.get(way[i])!.length === by.length && !laid.has(way[i])) laid.add(way[i++])
      if (i === first) {
        i++
        continue
      }
      const cells = way.slice(first - 1, i)
      pieces.push({ ...line(c, cells, cells[0] === start ? from : undefined, goals.get(cells.at(-1)!)), along: far.get(cells[0])!, to: by, ...look(by.reduce((sum, k) => sum + to[k].steps, 0)) })
    }
  }
  return { pieces, routes }
}
