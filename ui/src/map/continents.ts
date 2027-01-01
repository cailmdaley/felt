import { partitionContinent, type LandCell } from './partition'

/**
 * Where each country of notes lies. Countries that cite each other share a
 * continent, and lie closer the more they do, so a weak tie leaves a gulf and
 * a lone one a peninsula. The smallest stand offshore as island chains, off
 * the coast they cite most. Each continent is one landmass grown from a hidden
 * landscape, then shared among its countries by size.
 */

export interface Country {
  id: string
  uid: string
  born: number
  /** Land it needs, in tiles. */
  tiles: number
  /** Country kind: `guild` is cross-cutting craft (`practices`/`roles`) that should not bridge unrelated projects. */
  kind?: string
}
export interface Tie {
  a: string
  b: string
  w: number
}
export interface Tile {
  q: number
  r: number
}
export interface Territory {
  id: string
  /** The landmass it stands on: countries sharing one share a number. */
  continent: number
  tiles: Tile[]
}

const AROUND = [
  [1, 0],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [0, -1],
  [1, -1],
] as const
const ROOT3 = Math.sqrt(3)
/** No continent holds more than this share of the land, unless one country does. */
const SHARE = 0.35
/** A country under this share of the land is an island. */
const ISLET = 0.012
/** Open water kept between continents, and around an island, in tiles. */
const STRAIT = 7
const SOUND = 2
/** How wide the world is for its height: it has to fill a desktop and still fit a phone. */
const WIDE = 1.1
const GOLDEN = Math.PI * (3 - Math.sqrt(5))

type P = { x: number; z: number }
const keyOf = (q: number, r: number): number => (q + 4096) * 8192 + (r + 4096)

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39)
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296
}

/** Smooth noise in [-1, 1], one lattice cell to a unit. */
function noise(x: number, z: number, seed: number): number {
  const X = Math.floor(x)
  const Z = Math.floor(z)
  const at = (i: number, j: number): number => {
    let h = Math.imul(X + i, 374761393) ^ Math.imul(Z + j, 668265263) ^ seed
    h = Math.imul(h ^ (h >>> 13), 1274126177)
    return ((h ^ (h >>> 16)) >>> 0) / 2147483648 - 1
  }
  const s = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10)
  const u = s(x - X)
  const a = at(0, 0) * (1 - u) + at(1, 0) * u
  const b = at(0, 1) * (1 - u) + at(1, 1) * u
  return a + (b - a) * s(z - Z)
}

/** Strength of each pair's tie for its size: 0 for strangers, near 1 for the closest. */
function ties(countries: readonly Country[], links: readonly Tie[]): Float64Array {
  const n = countries.length
  const index = new Map(countries.map((c, i) => [c.id, i]))
  const w = new Float64Array(n * n)
  for (const l of links) {
    const i = index.get(l.a)
    const j = index.get(l.b)
    if (i === undefined || j === undefined || i === j) continue
    const s = (6 * l.w) / Math.pow(countries[i]!.tiles * countries[j]!.tiles, 0.5)
    w[i * n + j]! += s
    w[j * n + i]! += s
  }
  return w.map((s) => s / (1 + s))
}

/** Minimum modularity gain required for two groups of projects to share a continent. */
const MIN_MODULARITY = 0.01

/**
 * Join project countries by citation modularity until no pair gains enough over
 * chance without swallowing the world. Cross-cutting guild countries (`practices`
 * and `roles`) stay out of project merging so they never bridge unrelated work,
 * then join the continent whose members tie to them most strongly.
 */
function gather(countries: readonly Country[], w: Float64Array): number[][] {
  const n = countries.length
  const total = countries.reduce((s, c) => s + c.tiles, 0)
  const mass = (g: readonly number[]): number => g.reduce((s, i) => s + countries[i]!.tiles, 0)
  const projects = countries.map((_, i) => i).filter((i) => countries[i]!.kind !== 'guild')
  const guilds = countries.map((_, i) => i).filter((i) => countries[i]!.kind === 'guild')

  const deg = new Float64Array(n)
  let twoM = 0
  for (const i of projects) {
    let d = 0
    for (const j of projects) d += w[i * n + j]!
    deg[i] = d
    twoM += d
  }

  const groups: number[][] = projects.map((i) => [i])
  if (twoM > 0) {
    for (;;) {
      let best = MIN_MODULARITY
      let pair: [number, number] | null = null
      for (let a = 0; a < groups.length; a++)
        for (let b = a + 1; b < groups.length; b++) {
          if (mass(groups[a]!) + mass(groups[b]!) > total * SHARE) continue
          let eab = 0
          for (const i of groups[a]!) for (const j of groups[b]!) eab += w[i * n + j]!
          let da = 0
          for (const i of groups[a]!) da += deg[i]!
          let db = 0
          for (const j of groups[b]!) db += deg[j]!
          const dq = (2 * eab) / twoM - (2 * da * db) / (twoM * twoM)
          if (dq > best) {
            best = dq
            pair = [a, b]
          }
        }
      if (!pair) break
      groups[pair[0]]!.push(...groups[pair[1]]!)
      groups.splice(pair[1], 1)
    }
  }

  for (const gIdx of guilds) {
    let best = 0
    let target = -1
    for (let a = 0; a < groups.length; a++) {
      if (mass(groups[a]!) + countries[gIdx]!.tiles > total * SHARE) continue
      let tieSum = 0
      for (const i of groups[a]!) tieSum += w[gIdx * n + i]!
      if (tieSum > best) {
        best = tieSum
        target = a
      }
    }
    if (target >= 0) groups[target]!.push(gIdx)
    else groups.push([gIdx])
  }

  return groups
}

/** The members' middles, close where they are tied and apart where they aren't. The longest way leans off north, some to one side and some to the other. */
function spread(members: readonly number[], countries: readonly Country[], w: Float64Array): P[] {
  const n = countries.length
  const R = members.map((i) => Math.sqrt((countries[i]!.tiles * ROOT3 * 1.5) / Math.PI))
  const at = members.map((i, k) => {
    const a = 2 * Math.PI * hash(`lie:${countries[i]!.uid}`)
    const r = k ? R[0]! + R[k]! : 0
    return { x: Math.cos(a) * r, z: Math.sin(a) * r }
  })
  for (let step = 0; step < 600; step++)
    for (let a = 0; a < at.length; a++)
      for (let b = 0; b < a; b++) {
        const dx = at[b]!.x - at[a]!.x
        const dz = at[b]!.z - at[a]!.z
        const d = Math.hypot(dx, dz) || 1e-6
        const s = w[members[a]! * n + members[b]!]!
        const rest = (R[a]! + R[b]!) * (1.35 - 0.5 * s)
        const k = d < rest ? 0.2 : 0.004 + 0.05 * s
        const f = (k * (d - rest)) / d
        const share = (R[b]! * R[b]!) / (R[a]! * R[a]! + R[b]! * R[b]!)
        at[a]!.x += dx * f * share
        at[a]!.z += dz * f * share
        at[b]!.x -= dx * f * (1 - share)
        at[b]!.z -= dz * f * (1 - share)
      }
  let [xx, xz, zz, x, z, m] = [0, 0, 0, 0, 0, 0]
  at.forEach((p, k) => ((x += p.x * R[k]! ** 2), (z += p.z * R[k]! ** 2), (m += R[k]! ** 2)))
  for (const p of at) (xx += (p.x - x / m) ** 2), (xz += (p.x - x / m) * (p.z - z / m)), (zz += (p.z - z / m) ** 2)
  const lean = 2 * hash(`lean:${countries[members[0]!]!.uid}`) - 1
  const turn = Math.PI / 2 + Math.sign(lean) * (0.25 + 0.65 * Math.abs(lean)) - Math.atan2(2 * xz, xx - zz) / 2
  const [c, s] = [Math.cos(turn), Math.sin(turn)]
  return at.map((p) => ({ x: p.x * c - p.z * s, z: p.x * s + p.z * c }))
}

const place = (q: number, r: number): P => ({ x: ROOT3 * (q + r / 2), z: 1.5 * r })

const middleOf = (land: readonly Tile[]): P => {
  const at = land.map((t) => place(t.q, t.r))
  return { x: at.reduce((s, p) => s + p.x, 0) / at.length, z: at.reduce((s, p) => s + p.z, 0) / at.length }
}

/** Uncover the lowest-lying `count` tiles of a hidden landscape, spreading from its middle. */
function uncover(count: number, middles: readonly P[], radii: readonly number[], uid: string): Tile[] {
  const seed = (hash(`coast:${uid}`) * 0x7fffffff) | 0
  const whole = Math.sqrt((count * ROOT3 * 1.5) / Math.PI)
  const f = 1 / Math.max(5, whole * 0.85)
  const rough = Math.min(1, whole / 9)
  const depth = (p: P): number => {
    const wx = p.x + whole * 0.32 * noise(p.x * f * 1.3 + 7.7, p.z * f * 1.3, seed + 1)
    const wz = p.z + whole * 0.32 * noise(p.x * f * 1.3, p.z * f * 1.3 + 3.1, seed + 2)
    let near = 0
    for (let i = 0; i < middles.length; i++)
      near += Math.exp(-1.6 * (Math.hypot(wx - middles[i]!.x, wz - middles[i]!.z) / radii[i]!))
    const n =
      noise(wx * f, wz * f, seed + 3) +
      0.6 * noise(wx * f * 2.1 + 5, wz * f * 2.1, seed + 4) +
      0.34 * noise(wx * f * 4.3, wz * f * 4.3 + 9, seed + 5) +
      0.2 * noise(p.x * 0.31, p.z * 0.31, seed + 6)
    return -Math.log(near + 1e-9) / 1.6 - 0.8 * rough * n
  }
  const heap: { s: number; q: number; r: number }[] = []
  const push = (e: (typeof heap)[number]): void => {
    let i = heap.push(e) - 1
    while (i > 0) {
      const up = (i - 1) >> 1
      if (heap[up]!.s <= e.s) break
      heap[i] = heap[up]!
      i = up
    }
    heap[i] = e
  }
  const pop = (): (typeof heap)[number] => {
    const top = heap[0]!
    const e = heap.pop()!
    if (heap.length) {
      let i = 0
      for (;;) {
        let c = 2 * i + 1
        if (c >= heap.length) break
        if (c + 1 < heap.length && heap[c + 1]!.s < heap[c]!.s) c++
        if (heap[c]!.s >= e.s) break
        heap[i] = heap[c]!
        i = c
      }
      heap[i] = e
    }
    return top
  }
  const r0 = Math.round(middles[0]!.z / 1.5)
  const q0 = Math.round(middles[0]!.x / ROOT3 - r0 / 2)
  const seen = new Set([keyOf(q0, r0)])
  const land: Tile[] = []
  push({ s: 0, q: q0, r: r0 })
  while (land.length < count) {
    const { q, r } = pop()
    land.push({ q, r })
    for (const [dq, dr] of AROUND) {
      const k = keyOf(q + dq, r + dr)
      if (seen.has(k)) continue
      seen.add(k)
      push({ s: depth(place(q + dq, r + dr)), q: q + dq, r: r + dr })
    }
  }
  return land
}

/** Share one landmass among its countries, each in one piece. */
function share(land: readonly Tile[], members: readonly Country[], links: readonly Tie[]): Map<string, Tile[]> {
  const out = new Map<string, Tile[]>(members.map((c) => [c.id, []]))
  if (members.length === 1) return out.set(members[0]!.id, [...land])
  const index = new Map(land.map((t, i) => [keyOf(t.q, t.r), i]))
  // Borders wander as rivers and ridges do: the lattice is bent before it is cut.
  const seed = (hash(`border:${members[0]!.uid}`) * 0x7fffffff) | 0
  const bend = (p: P): P => ({
    x: p.x + 5 * noise(p.x * 0.09, p.z * 0.09, seed) + 2.2 * noise(p.x * 0.23, p.z * 0.23, seed + 1),
    z: p.z + 5 * noise(p.x * 0.09, p.z * 0.09, seed + 2) + 2.2 * noise(p.x * 0.23, p.z * 0.23, seed + 3),
  })
  const cells: LandCell[] = land.map((t) => ({
    ...bend(place(t.q, t.r)),
    neighbors: AROUND.map(([dq, dr]) => index.get(keyOf(t.q + dq, t.r + dr))).filter((i): i is number => i !== undefined),
  }))
  const mass = members.reduce((s, c) => s + c.tiles, 0)
  const { deepestOwner } = partitionContinent(
    cells,
    [
      { id: '', uid: '', mass, born: 0, parent: null, isDirectory: true },
      ...members.map((c) => ({ id: c.id, uid: c.uid, mass: c.tiles, born: c.born, parent: '', isDirectory: true })),
    ],
    links.map((l) => ({ a: l.a, b: l.b, weight: l.w })),
    { maxDepth: 1, cellRadius: 1, cellArea: ROOT3 * 1.5, samplesPerCell: 7 },
  )
  // Whatever no country claims goes to a neighbour.
  const owner = [...deepestOwner]
  for (let left = true, pass = 0; left && pass < land.length; pass++) {
    left = false
    for (let i = 0; i < land.length; i++) {
      if (owner[i]) continue
      left = true
      const near = cells[i]!.neighbors.find((j) => owner[j])
      if (near !== undefined) owner[i] = owner[near]!
    }
  }
  land.forEach((t, i) => out.get(owner[i]!)!.push(t))
  return out
}

/** Give every country its tiles on one shared lattice, continents apart and islands offshore. */
export function territories(countries: readonly Country[], links: readonly Tie[]): Territory[] {
  const all = [...countries].sort((a, b) => b.tiles - a.tiles || (a.uid < b.uid ? -1 : 1))
  const total = all.reduce((s, c) => s + c.tiles, 0)
  const main = all.filter((c, i) => i === 0 || c.tiles >= total * ISLET)
  const w = ties(main, links)
  const groups = gather(main, w)
    .map((g) => g.sort((a, b) => a - b))
    .sort((a, b) => a[0]! - b[0]!)
  const taken = new Map<number, number>()
  const out: Territory[] = []
  const middle = new Map<string, P>()
  const pull = (ids: ReadonlySet<string>): { at: P; w: number }[] => {
    const to: { at: P; w: number }[] = []
    for (const l of links) {
      const other = ids.has(l.a) ? l.b : ids.has(l.b) ? l.a : undefined
      const at = other === undefined ? undefined : middle.get(other)
      if (at) to.push({ at, w: l.w })
    }
    return to
  }
  /** The world so far: its edges, its middle and how much land it holds. */
  const world = { x0: 0, x1: 0, z0: 0, z1: 0, x: 0, z: 0, tiles: 0 }
  /** How far the world would reach, as the height of a frame `WIDE` times as wide, with a stretch of land added. */
  const reach = (x0: number, x1: number, z0: number, z1: number): number =>
    Math.max((Math.max(world.x1, x1) - Math.min(world.x0, x0)) / WIDE, Math.max(world.z1, z1) - Math.min(world.z0, z0))
  /** Slide a landmass to the free water where it suits best: `cost` weighs its middle and how far the world then reaches. */
  const moor = (land: readonly Tile[], gap: number, cost: (middle: P, reach: number) => number): Tile => {
    const index = new Set(land.map((t) => keyOf(t.q, t.r)))
    const shore = land.filter((t) => AROUND.some(([dq, dr]) => !index.has(keyOf(t.q + dq, t.r + dr))))
    const mid = middleOf(land)
    const at = shore.map((t) => place(t.q, t.r))
    const [x0, x1] = [Math.min(...at.map((p) => p.x)), Math.max(...at.map((p) => p.x))]
    const [z0, z1] = [Math.min(...at.map((p) => p.z)), Math.max(...at.map((p) => p.z))]
    let best: Tile = { q: 0, r: 0 }
    let least = Infinity
    const span = 90
    for (let r = -span; r <= span; r += 2)
      for (let q = -span; q <= span; q += 2) {
        const p = place(q, r)
        const c = cost({ x: mid.x + p.x, z: mid.z + p.z }, reach(x0 + p.x, x1 + p.x, z0 + p.z, z1 + p.z))
        if (c >= least) continue
        let clear = true
        for (let i = 0; clear && i < shore.length; i++)
          if ((taken.get(keyOf(shore[i]!.q + q, shore[i]!.r + r)) ?? 0) >= gap) clear = false
        if (clear) {
          least = c
          best = { q, r }
        }
      }
    return best
  }
  /** Mark water by how near land it is, the nearest highest, so a gap of n tiles reads as < n. */
  const claim = (land: readonly Tile[]): void => {
    const far = STRAIT
    for (const t of land)
      for (let dr = -far; dr <= far; dr++)
        for (let dq = -far; dq <= far; dq++) {
          const d = Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr))
          if (d > far) continue
          const k = keyOf(t.q + dq, t.r + dr)
          if ((taken.get(k) ?? 0) < far + 1 - d) taken.set(k, far + 1 - d)
        }
  }
  const settle = (land: readonly Tile[], shares: Map<string, Tile[]>, by: Tile, continent: number): void => {
    for (const [id, tiles] of shares) {
      const moved = tiles.map((t) => ({ q: t.q + by.q, r: t.r + by.r }))
      const at = moved.reduce((s, t) => ({ x: s.x + place(t.q, t.r).x, z: s.z + place(t.q, t.r).z }), { x: 0, z: 0 })
      middle.set(id, { x: at.x / moved.length, z: at.z / moved.length })
      out.push({ id, continent, tiles: moved })
    }
    const moved = land.map((t) => ({ q: t.q + by.q, r: t.r + by.r }))
    claim(moved)
    for (const t of moved) {
      const p = place(t.q, t.r)
      world.x0 = Math.min(world.x0, p.x)
      world.x1 = Math.max(world.x1, p.x)
      world.z0 = Math.min(world.z0, p.z)
      world.z1 = Math.max(world.z1, p.z)
      world.tiles++
      world.x += (p.x - world.x) / world.tiles
      world.z += (p.z - world.z) / world.tiles
    }
  }
  const whole = Math.sqrt((total * ROOT3 * 1.5) / Math.PI)
  /** The way the second continent lies: somewhere in one quarter of the compass, and the third across the equator from it. */
  const lie = 4 * hash(`home:${all[0]?.uid}`)
  const quarter = Math.floor(lie)
  const first = (Math.PI / 2) * (quarter + 0.35 + 0.3 * (lie % 1))
  groups.forEach((g, n) => {
    const members = g.map((i) => main[i]!)
    const radii = members.map((c) => Math.sqrt((c.tiles * ROOT3 * 1.5) / Math.PI))
    const count = members.reduce((s, c) => s + c.tiles, 0)
    const land = uncover(count, spread(g, main, w), radii, members[0]!.uid)
    // The largest lies across the equator. The rest close in on it, each from its own
    // side, a golden angle on from the last: no two crowd, both hemispheres have land,
    // and none changes sides as the notes grow.
    const bearing = first + (quarter % 2 ? 1 : -1) * (n - 1) * GOLDEN
    const want = n ? { x: WIDE * whole * Math.cos(bearing), z: whole * Math.sin(bearing) } : { x: 0, z: 0 }
    const by = moor(land, 1, (at, reach) => {
      const near = 0.6 * Math.hypot(at.x - want.x, at.z - want.z)
      const tilt = Math.abs(world.z * world.tiles + at.z * count) / (world.tiles + count)
      return n ? near + reach + 0.5 * tilt : near
    })
    settle(land, share(land, members, links), by, n)
  })
  let last: P | null = null
  all
    .filter((c) => !main.includes(c))
    .forEach((c, n) => {
      // Drawn out along the chain's own bearing.
      const turn = Math.PI * hash(`isle:${c.uid}`)
      const half = Math.sqrt(c.tiles) * 0.8
      const ends = [-half, 0, half].map((d) => ({ x: Math.cos(turn) * d, z: Math.sin(turn) * d }))
      const land = uncover(
        c.tiles,
        ends,
        ends.map(() => half),
        c.uid,
      )
      const to = pull(new Set([c.id])).sort((a, b) => b.w - a.w)[0]
      // Chained off the one before, unless it cites a coast of its own.
      const want: P = last && (!to || n % 4) ? last : (to?.at ?? middle.get(all[0]!.id)!)
      settle(land, new Map([[c.id, land]]), moor(land, STRAIT + 1 - SOUND, (at, reach) => Math.hypot(at.x - want.x, at.z - want.z) + 3 * reach), groups.length + n)
      last = middle.get(c.id)!
    })
  return out
}
