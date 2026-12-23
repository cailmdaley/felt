// Settles the notes on a finished land: which folders become towns, where each town stands, and
// what is built for every note in it. It is all worked out from the ground, never the other way
// round: no valley is cut to fit a town. It touches no page, so it runs in a worker as well.
//
// What a place says:
// - One settlement is one folder. A small folder is a quarter of its parent's town, side by side.
// - One building is one note. It is larger when more notes cite it, its windows are lit when it was
//   touched lately, and it loses its roof when nobody has touched or cited it.
// - Finished notes are the fields around the town: green when finished lately, straw when long ago.
// - A road joins each town to the town of the folder above it.
import { borders, CULTURE, culturesOf, type Culture } from './culture.js'
import type { Land } from './raise.js'

const { min, max, floor, hypot, sqrt, log2, PI, sin, cos, atan2, exp, round } = Math
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v)
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const sm = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1)
  return t * t * (3 - 2 * t)
}
/** A number from 0 to 1 that a string always gives, and a chain of them. */
export function seedOf(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}
const chance = (seed: number, k: number): number => {
  let h = Math.imul(seed ^ Math.imul(k + 1, 0x9e3779b1), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

export type NoteState = 'open' | 'closed' | 'working' | 'ask' | 'review' | 'draft' | 'resting'

/** A note as the towns need it. */
export interface Dweller {
  id: string
  /** The folder its whole continent is made from: how its id begins. */
  root: string
  /** Where the layout put it: the town is sought around its people. */
  x: number
  z: number
  cited: number
  /** How recently it was touched, 0 to 1. */
  fresh: number
  state: NoteState
  /** A thread: a note that an agent works on. */
  thread?: boolean
  decision?: boolean
  /** It runs other threads. */
  keeper?: boolean
  discarded?: boolean
}

export type Form =
  | 'house' // an open note
  | 'shell' // an open note nobody has touched or cited: four walls and no roof
  | 'field' // a finished note
  | 'church' // the note of the town's own folder
  | 'abbey' // a note many others cite, on a height of its own
  | 'stone' // a decision
  | 'manor' // a thread at rest
  | 'frame' // a thread not started: a building with its timbers up
  | 'kiln' // a thread running
  | 'beacon' // a thread that asks you something
  | 'hall' // a thread whose work can be looked at
  | 'keep' // a thread that runs others
  | 'ruin' // a thread that was dropped

export interface Place {
  /** Which note. */
  note: number
  form: Form
  /** Which town. */
  town: number
  x: number
  z: number
  /** Which way its front looks: 0 is east, a quarter turn south. */
  turn: number
  /** Times its form's own size. */
  size: number
  /** 0 to 1, always the same for the same note. */
  seed: number
  /** How it is built: a number of `CULTURE`. */
  culture: number
  /** For a field: its four corners, going round. */
  corners?: number[]
}

export interface Town {
  /** The folder. */
  id: string
  x: number
  z: number
  /** From its middle to its last house. */
  r: number
  /** Every note in the folder, however deep. */
  mass: number
  /** The town of the folder above, or -1. */
  parent: number
  /** 0 for a continent's own town. */
  depth: number
  /** How its country builds: a number of `CULTURE`. */
  culture: number
}

export interface Road {
  /** x, z, x, z and so on. */
  path: number[]
  width: number
  /** A street of a town, or a road between two. */
  street: boolean
}

export interface TownPlan {
  places: Place[]
  towns: Town[]
  roads: Road[]
  /** Garden trees: x, z and size. The more a note is cited, the more stand by it. */
  trees: number[]
}

/** A folder this large has a town of its own; a smaller one is a quarter of its parent's. */
const TOWN = 14
/** World units. A lot is a house with its yard. */
const LOT = 0.098,
  STREET = 0.024,
  FIELD = 0.3
const ABBEY = 16

interface Folder {
  id: string
  self: number
  parent: Folder | null
  kids: Folder[]
  own: number[]
  mass: number
}

/** How large all that people built is: one yard here in world units. Slopes stay as they are. */
const YARD = 1.35

export function planTowns(all: readonly Dweller[], ofWorld: Land): TownPlan {
  const u = YARD,
    notes = all.map((n) => ({ ...n, x: n.x / u, z: n.z / u })),
    land = {
      ...ofWorld,
      size: ofWorld.size / u,
      x0: ofWorld.x0 / u,
      z0: ofWorld.z0 / u,
      height: ofWorld.height.map((h) => h / u),
    }
  const plan = lay(notes, land)
  for (const p of plan.places) {
    p.x *= u
    p.z *= u
    p.size *= u
    if (p.corners) p.corners = p.corners.map((v) => v * u)
  }
  for (const t of plan.towns) {
    t.x *= u
    t.z *= u
    t.r *= u
  }
  for (const w of plan.roads) {
    w.width *= u
    w.path = w.path.map((v) => v * u)
  }
  plan.trees = plan.trees.map((v) => v * u)
  return plan
}

function lay(notes: readonly Dweller[], land: Land): TownPlan {
  const ground = new Ground(land)
  const plan: TownPlan = { places: [], towns: [], roads: [], trees: [] }
  const roots = folders(notes)
  const drafts: Draft[] = []
  for (const r of roots) settle(r, null, 0, drafts)

  // The largest towns choose their ground first.
  const taken = new Near(3)
  const order = drafts.map((_, i) => i).sort((a, b) => drafts[b].homes - drafts[a].homes || a - b)
  for (const d of drafts) {
    const people = d.wards.flat()
    let x = 0,
      z = 0
    for (const i of people) {
      x += notes[i].x / people.length
      z += notes[i].z / people.length
    }
    let spread = 0
    for (const i of people) spread += hypot(notes[i].x - x, notes[i].z - z) / people.length
    d.x = x
    d.z = z
    d.spread = spread
  }
  const nearest = nearestNote(notes, ground),
    town = new Array<Draft>(notes.length)
  for (const d of drafts) for (const i of d.wards.flat()) town[i] = d
  const cultures = culturesOf(notes),
    mixed = borders(notes, cultures)
  for (const d of drafts) d.culture = cultures.get(notes[d.wards.flat()[0]].root)!
  for (const i of order) site(drafts[i], ground, taken, (at) => town[nearest[at]])
  drafts.forEach((d) =>
    plan.towns.push({
      id: d.folder.id,
      x: d.x,
      z: d.z,
      r: d.r,
      mass: d.folder.mass,
      parent: d.parent ? drafts.indexOf(d.parent) : -1,
      depth: d.depth,
      culture: d.culture,
    }),
  )

  const built = new Near(0.4)
  const ways = new Ways(ground)
  // roads first, so that a town's main street is the road that comes to it
  for (const i of order) {
    const d = drafts[i]
    if (!d.parent) continue
    const way = ways.join(d.x, d.z, d.parent.x, d.parent.z)
    if (!way) continue
    for (const path of way.fresh) plan.roads.push({ path, width: d.homes > 40 ? 0.034 : 0.026, street: false })
    d.gates.push(leaving(way.whole, d.r))
    d.parent.gates.push(leaving(reversed(way.whole), d.parent.r))
  }
  for (const w of plan.roads) for (let i = 0; i < w.path.length; i += 2) ways.paved.add(w.path[i], w.path[i + 1], 0.014)
  for (const i of order) build(drafts[i], i, notes, ground, built, plan, ways)
  for (const i of order) farm(drafts[i], i, notes, ground, built, plan, ways)
  for (const i of order) climb(drafts[i], i, notes, ground, built, plan, ways)
  // near a border some build as the neighbours do
  for (const p of plan.places) if (p.form !== 'church' && p.form !== 'keep') p.culture = mixed(p.x, p.z, p.culture, chance(seedOf(notes[p.note].id), 77))
  return plan
}

// ---- folders and who lives in which town

function folders(notes: readonly Dweller[]): Folder[] {
  const all = new Map<string, Folder>(),
    roots: Folder[] = []
  const inside = new Set<string>()
  for (const n of notes) {
    for (let at = n.id.lastIndexOf('/'); at > 0 && at >= n.root.length; at = n.id.lastIndexOf('/', at - 1))
      inside.add(n.id.slice(0, at))
    inside.add(n.root)
  }
  const folder = (id: string, root: string): Folder => {
    let f = all.get(id)
    if (f) return f
    f = { id, self: -1, parent: null, kids: [], own: [], mass: 0 }
    all.set(id, f)
    if (id === root) roots.push(f)
    else {
      const up = id.lastIndexOf('/')
      f.parent = folder(up >= root.length ? id.slice(0, up) : root, root)
      f.parent.kids.push(f)
    }
    return f
  }
  notes.forEach((n, i) => {
    const up = n.id.lastIndexOf('/')
    const f = inside.has(n.id) ? folder(n.id, n.root) : folder(up >= n.root.length ? n.id.slice(0, up) : n.root, n.root)
    if (inside.has(n.id)) f.self = i
    else f.own.push(i)
    for (let g: Folder | null = f; g; g = g.parent) g.mass++
  })
  return roots
}

interface Draft {
  folder: Folder
  parent: Draft | null
  depth: number
  /** Notes by quarter; the folder's own note first of all. */
  wards: number[][]
  homes: number
  x: number
  z: number
  r: number
  spread: number
  /** Directions its roads leave in. */
  gates: number[]
  culture: number
}

function settle(f: Folder, parent: Draft | null, depth: number, out: Draft[]): void {
  const d: Draft = {
    folder: f,
    parent,
    depth,
    wards: [[...(f.self >= 0 ? [f.self] : []), ...f.own]],
    homes: 0,
    x: 0,
    z: 0,
    r: 0,
    spread: 0,
    gates: [],
    culture: CULTURE.timber,
  }
  const all = (g: Folder): number[] => [...(g.self >= 0 ? [g.self] : []), ...g.own, ...g.kids.flatMap(all)]
  const own = f.kids.filter((k) => k.mass >= TOWN),
    wards = f.kids.filter((k) => k.mass < TOWN)
  for (const k of wards) d.wards.push(all(k))
  const empty = d.wards.every((w) => !w.length)
  if (!empty) out.push(d)
  for (const k of own) settle(k, empty ? parent : d, empty ? depth : depth + 1, out)
}

/** What stands for a note, before it is known where. */
export function formOf(n: Dweller, heads: boolean): Form {
  if (n.thread) {
    if (n.state === 'ask') return 'beacon'
    if (n.state !== 'closed' && n.keeper) return 'keep'
    if (n.state === 'working') return 'kiln'
    if (n.state === 'review') return 'hall'
    if (n.state === 'draft') return 'frame'
    if (n.state === 'closed') return n.discarded ? 'ruin' : n.cited >= ABBEY ? 'abbey' : 'field'
    return 'manor'
  }
  if (heads) return 'church'
  if (n.cited >= ABBEY) return 'abbey'
  if (n.state === 'closed') return 'field'
  if (n.decision) return 'stone'
  return n.cited === 0 && n.fresh < 0.06 ? 'shell' : 'house'
}

// ---- the ground

/** Height, slope and water of the land, read from its own maps. */
class Ground {
  readonly land: Land
  /** A coarse grid for choosing sites and laying roads. */
  readonly n: number
  readonly d: number
  readonly slope: Float32Array
  /** Distance to a river or the shore, world units, up to 3. */
  readonly water: Float32Array
  /** 1 for a cell that a river touches anywhere: most are finer than a cell. */
  readonly ford: Uint8Array
  constructor(land: Land) {
    this.land = land
    const n = (this.n = min(384, land.n)),
      d = (this.d = land.size / n)
    this.slope = new Float32Array(n * n)
    this.water = new Float32Array(n * n)
    this.ford = new Uint8Array(n * n)
    for (let j = 0, i = 0; j < n; j++) {
      for (let k = 0; k < n; k++, i++) {
        const x = land.x0 + (k + 0.5) * d,
          z = land.z0 + (j + 0.5) * d,
          h = this.height(x, z)
        if (h < 0.05) {
          this.slope[i] = 9
          this.water[i] = 0
          continue
        }
        const e = max(d * 0.5, land.size / land.n)
        this.slope[i] =
          hypot(this.height(x + e, z) - this.height(x - e, z), this.height(x, z + e) - this.height(x, z - e)) / (2 * e)
        this.water[i] = this.river(x, z) > 0.35 ? 0 : 3
        for (let q = -1; q <= 1; q++) for (let p = -1; p <= 1; p++) if (this.river(x + (p * d) / 3, z + (q * d) / 3) > 0.3) this.ford[i] = 1
      }
    }
    const w = this.water,
      near = (i: number, j: number, by: number) => {
        if (w[j] + by < w[i]) w[i] = w[j] + by
      }
    for (let i = n + 1; i < n * n; i++) {
      near(i, i - 1, d)
      near(i, i - n, d)
      near(i, i - n - 1, d * 1.41)
    }
    for (let i = n * n - n - 2; i >= 0; i--) {
      near(i, i + 1, d)
      near(i, i + n, d)
      near(i, i + n + 1, d * 1.41)
    }
  }
  private read(a: ArrayLike<number>, n: number, x: number, z: number): number {
    const { size, x0, z0 } = this.land,
      u = clamp(((x - x0) / size) * n - 0.5, 0, n - 1.001),
      v = clamp(((z - z0) / size) * n - 0.5, 0, n - 1.001)
    const i = floor(u),
      j = floor(v),
      f = u - i,
      g = v - j,
      k = j * n + i
    return mix(mix(a[k], a[k + 1], f), mix(a[k + n], a[k + n + 1], f), g)
  }
  height(x: number, z: number): number {
    return this.read(this.land.height, this.land.n, x, z)
  }
  river(x: number, z: number): number {
    return this.read(this.land.river, this.land.n, x, z) / 255
  }
  /** Downhill: x, z and how steep. */
  fall(x: number, z: number, e = 0.12): [number, number, number] {
    const a = (this.height(x - e, z) - this.height(x + e, z)) / (2 * e),
      b = (this.height(x, z - e) - this.height(x, z + e)) / (2 * e)
    return [a, b, hypot(a, b)]
  }
  cell(x: number, z: number): number {
    const { x0, z0 } = this.land
    return clamp(floor((z - z0) / this.d), 0, this.n - 1) * this.n + clamp(floor((x - x0) / this.d), 0, this.n - 1)
  }
  /** How steeply the land to the south climbs over a place: the eye always looks north, so a hill there hides it. */
  veil(x: number, z: number, r: number): number {
    const y = this.height(x, z)
    let most = 0
    for (let s = r + 0.3; s < 14; s *= 1.16) most = max(most, (this.height(x, z + s) - y) / s)
    return most
  }
  /** Dry, and not so steep that a house would slide off. */
  fit(x: number, z: number, steepest: number): boolean {
    return this.height(x, z) > 0.055 && this.river(x, z) < 0.12 && this.fall(x, z)[2] < steepest
  }
}

/** Circles on the ground, found by where they are. */
class Near {
  private readonly at = new Map<number, number[]>()
  private readonly step: number
  constructor(step: number) {
    this.step = step
  }
  private key(i: number, j: number): number {
    return (i + 5000) * 10007 + j + 5000
  }
  add(x: number, z: number, r: number): void {
    const { step } = this,
      reach = r
    for (let i = floor((x - reach) / step); i <= floor((x + reach) / step); i++) {
      for (let j = floor((z - reach) / step); j <= floor((z + reach) / step); j++) {
        const k = this.key(i, j),
          l = this.at.get(k)
        if (l) l.push(x, z, r)
        else this.at.set(k, [x, z, r])
      }
    }
  }
  /** Whether a circle here would touch one that is there. */
  hits(x: number, z: number, r: number): boolean {
    const { step } = this
    for (let i = floor((x - r) / step); i <= floor((x + r) / step); i++) {
      for (let j = floor((z - r) / step); j <= floor((z + r) / step); j++) {
        const l = this.at.get(this.key(i, j))
        if (l) for (let k = 0; k < l.length; k += 3) if ((l[k] - x) ** 2 + (l[k + 1] - z) ** 2 < (l[k + 2] + r) ** 2) return true
      }
    }
    return false
  }
}

// ---- where a town stands

/** The note nearest each cell of the coarse grid: whose land it is. */
function nearestNote(notes: readonly Dweller[], g: Ground): Int32Array {
  const { n, d } = g,
    { x0, z0 } = g.land,
    whose = new Int32Array(n * n).fill(-1)
  const away = (i: number, k: number, j: number): number =>
    hypot(notes[i].x - x0 - (k + 0.5) * d, notes[i].z - z0 - (j + 0.5) * d)
  const offer = (at: number, k: number, j: number, i: number): void => {
    if (i >= 0 && (whose[at] < 0 || away(i, k, j) < away(whose[at], k, j))) whose[at] = i
  }
  notes.forEach((note, i) => {
    const at = g.cell(note.x, note.z)
    offer(at, at % n, floor(at / n), i)
  })
  // Two sweeps carry each note outward, down the grid and back up.
  for (const way of [1, -1]) {
    for (let q = 0; q < n * n; q++) {
      const at = way > 0 ? q : n * n - 1 - q,
        k = at % n,
        j = floor(at / n),
        side = k - way >= 0 && k - way < n,
        up = j - way >= 0 && j - way < n
      if (side) offer(at, k, j, whose[at - way])
      if (!up) continue
      offer(at, k, j, whose[at - way * n])
      if (side) offer(at, k, j, whose[at - way * n - way])
      if (k + way >= 0 && k + way < n) offer(at, k, j, whose[at - way * n + way])
    }
  }
  return whose
}

/** The slope at which the eye looks down on a town close by. Land that climbs faster to the south stands before it. */
const IN_SIGHT = 0.34

/** Whether `d` stands somewhere above `t`. */
function holds(d: Draft, t: Draft | null): boolean {
  while (t && t !== d) t = t.parent
  return !!t
}

/** Level ground near water, in sight, close to where its notes lie. */
function site(d: Draft, g: Ground, taken: Near, whose: (cell: number) => Draft): void {
  d.homes = d.wards.reduce((a, w) => a + w.length, 0)
  const r = (d.r = 0.12 + LOT * 0.62 * sqrt(d.homes)),
    seed = seedOf(d.folder.id)
  const reach = d.spread * 0.9 + 1.2,
    { x: cx, z: cz } = d
  let best = Infinity,
    bx = cx,
    bz = cz
  for (const wide of [1, 2.2, 5]) {
    for (let q = 0; q < 160; q++) {
      const a = q * 2.39996 + seed,
        s = sqrt((q + 0.5) / 160) * reach * wide,
        x = cx + cos(a) * s,
        z = cz + sin(a) * s
      const h = g.height(x, z)
      if (h < 0.07 || taken.hits(x, z, r + 0.25)) continue
      let steep = 0,
        wet = 0
      for (let k = 0; k < 9; k++) {
        const px = x + (k ? cos(k * 0.7854) * r * 0.8 : 0),
          pz = z + (k ? sin(k * 0.7854) * r * 0.8 : 0),
          i = g.cell(px, pz)
        steep += min(1.5, g.slope[i]) / 9
        if (g.water[i] < 0.05) wet += 1 / 9
      }
      const at = g.cell(x, z),
        w = g.water[at],
        owner = whose(at)
      // Its own land first, then a folder's inside it, and a neighbour's only when there is no other.
      const abroad = owner === d ? 0 : holds(d, owner) ? 0.4 : 3
      let cost =
        abroad +
        (s / reach) ** 2 * 0.7 + (steep / 0.3) ** 2 + wet * 3 + sm(1.7, 3.2, h) * 2 - 0.55 * exp(-(((w - r - 0.1) / 0.6) ** 2))
      if (cost < best) cost += sm(IN_SIGHT * 0.8, IN_SIGHT, g.veil(x, z, r)) * 4
      if (cost < best) {
        best = cost
        bx = x
        bz = z
      }
    }
    if (best < 1.6) break
  }
  d.x = bx
  d.z = bz
  taken.add(bx, bz, r)
}

// ---- roads

const reversed = (p: number[]): number[] => {
  const o: number[] = []
  for (let i = p.length - 2; i >= 0; i -= 2) o.push(p[i], p[i + 1])
  return o
}
/** The direction a road has taken once it is clear of a town. */
function leaving(p: number[], r: number): number {
  let i = 2
  while (i < p.length - 2 && hypot(p[i] - p[0], p[i + 1] - p[1]) < r * 0.8) i += 2
  return atan2(p[i + 1] - p[1], p[i] - p[0])
}

/** Finds the way a road would take: round the steep ground, over a river where it must, along an older road. */
class Ways {
  private readonly g: Ground
  private readonly worn: Uint8Array
  private readonly cost: Float32Array
  private readonly from: Int32Array
  private readonly seen: Int32Array
  private turn = 0
  /** Where the roads between towns lie. */
  readonly paved = new Near(0.3)
  constructor(g: Ground) {
    this.g = g
    const N = g.n * g.n
    this.worn = new Uint8Array(N)
    this.cost = new Float32Array(N)
    this.from = new Int32Array(N)
    this.seen = new Int32Array(N)
  }
  /** The whole way, and the parts of it that no older road covers. */
  join(ax: number, az: number, bx: number, bz: number): { whole: number[]; fresh: number[][] } | null {
    const { g, worn, cost, from, seen } = this,
      { n, d } = g,
      a = g.cell(ax, az),
      b = g.cell(bx, bz),
      turn = ++this.turn
    if (a === b) {
      const whole = this.draw([a, b], ax, az, bx, bz)
      return { whole, fresh: [whole] }
    }
    const heapK: number[] = [],
      heapV: number[] = []
    const push = (k: number, v: number): void => {
      let i = heapK.length
      heapK.push(k)
      heapV.push(v)
      while (i > 0) {
        const p = (i - 1) >> 1
        if (heapK[p] <= k) break
        heapK[i] = heapK[p]
        heapV[i] = heapV[p]
        i = p
      }
      heapK[i] = k
      heapV[i] = v
    }
    const pop = (): number => {
      const top = heapV[0],
        k = heapK.pop()!,
        v = heapV.pop()!,
        m = heapK.length
      if (m) {
        let i = 0
        for (;;) {
          let c = 2 * i + 1
          if (c >= m) break
          if (c + 1 < m && heapK[c + 1] < heapK[c]) c++
          if (heapK[c] >= k) break
          heapK[i] = heapK[c]
          heapV[i] = heapV[c]
          i = c
        }
        heapK[i] = k
        heapV[i] = v
      }
      return top
    }
    const bi = b % n,
      bj = floor(b / n),
      far = (i: number) => hypot((i % n) - bi, floor(i / n) - bj) * d * 0.45
    cost[a] = 0
    from[a] = -1
    seen[a] = turn
    push(far(a), a)
    let left = 14000
    while (heapK.length && left-- > 0) {
      const i = pop()
      if (i === b) {
        const cells: number[] = []
        for (let c = i; c >= 0; c = from[c]) cells.push(c)
        cells.reverse()
        const fresh: number[][] = []
        for (let s = 0; s < cells.length - 1; s++) {
          if (worn[cells[s]] && worn[cells[s + 1]]) continue
          let e = s + 1
          while (e < cells.length - 1 && !worn[cells[e]]) e++
          fresh.push(this.draw(cells.slice(s, e + 1), ax, az, bx, bz, s === 0, e === cells.length - 1))
          s = e - 1
        }
        for (const c of cells) worn[c] = 1
        return { whole: this.draw(cells, ax, az, bx, bz), fresh }
      }
      const x = i % n,
        y = floor(i / n),
        c0 = cost[i]
      for (let q = -1; q <= 1; q++) {
        for (let p = -1; p <= 1; p++) {
          if ((!p && !q) || x + p < 0 || y + q < 0 || x + p >= n || y + q >= n) continue
          const j = i + q * n + p,
            steep = g.slope[j]
          if (steep > 8) continue // no road over the sea
          const step = d * (p && q ? 1.414 : 1) * (1 + (steep / 0.22) ** 2 + (g.ford[j] ? 5 : 0)) * (worn[j] ? 0.45 : 1),
            c = c0 + step
          if (seen[j] === turn && cost[j] <= c) continue
          seen[j] = turn
          cost[j] = c
          from[j] = i
          push(c + far(j), j)
        }
      }
    }
    return null
  }
  /** From cells to a line a cart could follow. It wanders by where it is, so that roads still meet. */
  private draw(cells: number[], ax: number, az: number, bx: number, bz: number, starts = true, ends = true): number[] {
    const { g } = this,
      { x0, z0 } = g.land
    let p: number[] = []
    cells.forEach((c, i) => {
      if (i === 0 && starts) p.push(ax, az)
      else if (i === cells.length - 1 && ends) p.push(bx, bz)
      else {
        const x = x0 + ((c % g.n) + 0.5) * g.d,
          z = z0 + (floor(c / g.n) + 0.5) * g.d
        p.push(
          x + 0.13 * sin(x * 1.9 + 1.3 * sin(z * 1.1)) + 0.05 * sin(z * 5.1),
          z + 0.13 * sin(z * 2.1 + 1.7 * sin(x * 0.9)) + 0.05 * sin(x * 4.7),
        )
      }
    })
    for (let k = 0; k < 3; k++) {
      const o = [p[0], p[1]]
      for (let i = 0; i < p.length - 2; i += 2) {
        const a = p[i],
          b = p[i + 1],
          c = p[i + 2],
          e = p[i + 3]
        o.push(mix(a, c, 0.25), mix(b, e, 0.25), mix(a, c, 0.75), mix(b, e, 0.75))
      }
      o.push(p[p.length - 2], p[p.length - 1])
      p = o
    }
    return even(p, 0.13)
  }
}
/** The same line with its points an even step apart. */
function even(p: number[], step: number): number[] {
  const o = [p[0], p[1]]
  let left = step
  for (let i = 0; i < p.length - 2; i += 2) {
    let x = p[i],
      z = p[i + 1]
    const ex = p[i + 2],
      ez = p[i + 3]
    for (;;) {
      const l = hypot(ex - x, ez - z)
      if (l < left) {
        left -= l
        break
      }
      x += ((ex - x) * left) / l
      z += ((ez - z) * left) / l
      o.push(x, z)
      left = step
    }
  }
  o.push(p[p.length - 2], p[p.length - 1])
  return o
}

// ---- streets and houses

interface Lot {
  x: number
  z: number
  /** Towards the street. */
  turn: number
  far: number
}

/** Room a form needs round it, world units. A thread's forms all need the same, so that a town keeps
 *  its shape while its threads start, ask and rest. */
const ROOM: Record<Form, number> = {
  house: 0.044,
  shell: 0.044,
  field: 0,
  church: 0.085,
  abbey: 0.13,
  stone: 0.03,
  manor: 0.075,
  frame: 0.075,
  kiln: 0.075,
  beacon: 0.075,
  hall: 0.075,
  keep: 0.11,
  ruin: 0.055,
}

/** How far the streets of each way of building stray from a straight line, and side streets from a right angle. */
const WANDER: Record<Culture, number> = { timber: 1, plank: 0.5, tile: 1.2, dome: 1.7, earth: 0.7, eaves: 0 },
  WANDERS = Object.entries(CULTURE).reduce<number[]>((all, [name, c]) => ((all[c] = WANDER[name as Culture]), all), [])

function build(d: Draft, town: number, notes: readonly Dweller[], g: Ground, built: Near, plan: TownPlan, ways: Ways): void {
  const seed = seedOf(d.folder.id),
    head = d.folder.self,
    wander = WANDERS[d.culture]
  const living = d.wards
    .map((w) => w.filter((i) => !['field', 'abbey'].includes(formOf(notes[i], i === head)) && i !== head))
    .filter((w) => w.length)
  const want = living.reduce((a, w) => a + w.reduce((s, i) => s + (ROOM[formOf(notes[i], false)] > 0.055 ? 2 : 1), 0), 0)
  const [fx, fz, steep] = g.fall(d.x, d.z, 0.3)
  // On a slope the main street runs along the hill. On the level it is the road through.
  const along =
    steep > 0.12 || !d.gates.length ? atan2(fx, -fz) + (chance(seed, 1) - 0.5) * (1 - sm(0, 0.12, steep)) * PI : d.gates[0]
  if (head >= 0 && formOf(notes[head], true) !== 'field') {
    const n = notes[head],
      form = formOf(n, true),
      size = clamp(0.72 + 0.13 * log2(d.folder.mass + 1), 0.8, 1.75)
    plan.places.push({ note: head, form, town, x: d.x, z: d.z, turn: along + PI / 2, size, seed: chance(seedOf(n.id), 0), culture: d.culture })
    built.add(d.x, d.z, ROOM[form] * size)
  }
  const lots: Lot[] = [],
    streets: Road[] = [],
    lanes = new Near(0.4)
  /** Walk a street out from `x`,`z`, bending with the hill, and mark out a lot on either side of each step. */
  const walk = (x: number, z: number, heading: number, length: number, main: boolean, k: number): number[] => {
    const path = [x, z]
    let a = heading,
      since = 0
    const bend = (chance(seed, k) - 0.5) * 0.5 * wander
    for (let s = 0; s < length; s += 0.035) {
      const [px, pz, st] = g.fall(x, z)
      let hill = atan2(px, -pz)
      if (cos(hill - a) < 0) hill += PI
      const pull = main ? sm(0.05, 0.4, st) * 0.3 : 0
      a +=
        Math.atan2(sin(hill - a), cos(hill - a)) * pull + bend * 0.035 * 2 + (chance(seed, k * 97 + round(s * 30)) - 0.5) * 0.16 * wander
      const nx = x + cos(a) * 0.035,
        nz = z + sin(a) * 0.035
      if (!g.fit(nx, nz, 0.95) || (s > 0.08 && lanes.hits(nx, nz, 0.035))) break
      x = nx
      z = nz
      path.push(x, z)
      since += 0.035
      if (since >= LOT * 0.5) {
        since = 0
        for (const side of [1, -1]) {
          const off = STREET / 2 + 0.012 + 0.03,
            t = a + (side * PI) / 2,
            lx = x + cos(t) * off,
            lz = z + sin(t) * off
          lots.push({ x: lx, z: lz, turn: t + PI, far: hypot(lx - d.x, lz - d.z) })
        }
      }
    }
    if (path.length > 4) {
      streets.push({ path: even(path, 0.09), width: main ? STREET * 1.15 : STREET * 0.85, street: true })
    }
    return path
  }
  const reach = 0.1 + LOT * 0.6 * sqrt(max(want, 1))
  const arms = want < 3 ? 1 : 2,
    mains: number[][] = []
  for (let k = 0; k < arms; k++) mains.push(walk(d.x, d.z, along + k * PI + PI * 0, reach * 1.35, true, 10 + k))
  if (want > 24) for (let k = 0; k < 2; k++) mains.push(walk(d.x, d.z, along + PI / 2 + k * PI, reach * 1.1, false, 20 + k))
  for (const m of mains) for (let i = 0; i < m.length; i += 6) lanes.add(m[i], m[i + 1], 0.02)
  if (want > 7) {
    let k = 40
    mains.forEach((m) => {
      let side = chance(seed, k) > 0.5 ? 1 : -1
      const gap = floor(0.2 / 0.035) * 2
      for (let i = gap; i < m.length - 2; i += gap + 2 * floor(chance(seed, k) * 4)) {
        const h = atan2(m[i + 1] - m[i - 1], m[i] - m[i - 2]) + (side * PI) / 2 + (chance(seed, k + 500) - 0.5) * 0.5 * wander
        const away = hypot(m[i] - d.x, m[i + 1] - d.z),
          s = walk(m[i], m[i + 1], h, max(0.12, sqrt(max(0, (reach * 1.12) ** 2 - away * away))), false, k++)
        for (let q = 6; q < s.length; q += 6) lanes.add(s[q], s[q + 1], 0.02)
        side = -side
      }
    })
  }
  // a street is no place for a house
  const paved = new Near(0.2)
  for (const s of streets) for (let i = 0; i < s.path.length; i += 2) paved.add(s.path[i], s.path[i + 1], 0.006)
  lots.sort((a, b) => a.far - b.far)

  // Each quarter takes a slice of the town, so that notes of one folder live side by side.
  const queue: { note: number; ward: number }[] = []
  living.forEach((w, ward) => {
    for (const i of [...w].sort((a, b) => notes[b].cited - notes[a].cited || a - b)) queue.push({ note: i, ward })
  })
  const room = (i: number) => ROOM[formOf(notes[i], false)] * sizeOf(notes[i])
  const good: Lot[] = []
  const test = new Near(0.2)
  for (const l of lots) {
    if (good.length >= want * 1.12 + 2) break
    if (
      paved.hits(l.x, l.z, 0.028) ||
      test.hits(l.x, l.z, 0.036) ||
      built.hits(l.x, l.z, 0.036) ||
      ways.paved.hits(l.x, l.z, 0.024) ||
      !g.fit(l.x, l.z, 0.85)
    )
      continue
    test.add(l.x, l.z, 0.036)
    good.push(l)
  }
  const start = along
  const angle = (l: Lot) => (((atan2(l.z - d.z, l.x - d.x) - start) % (2 * PI)) + 2 * PI) % (2 * PI)
  const round_ = good.map((l) => ({ l, a: angle(l) })).sort((p, q) => p.a - q.a)
  const free = new Set(good)
  let at = 0,
    far = 0
  const put = (i: number, l: Lot): void => {
    const n = notes[i],
      form = formOf(n, false),
      s = seedOf(n.id),
      size = sizeOf(n) * (0.92 + 0.16 * chance(s, 3))
    const [, , st] = g.fall(l.x, l.z)
    // on a hillside a house turns its gable to the valley
    const turn = l.turn + (chance(s, 2) - 0.5) * 0.22 * wander + (form === 'house' && st < 0.25 && chance(s, 5) < 0.3 ? PI / 2 : 0)
    plan.places.push({ note: i, form, town, x: l.x, z: l.z, turn, size, seed: chance(s, 0), culture: d.culture })
    built.add(l.x, l.z, room(i))
    far = max(far, l.far)
    gardens(n, l, size, s, g, built, plan)
  }
  const homeless: number[] = []
  for (let w = 0; w < living.length; w++) {
    const mine = queue.filter((q) => q.ward === w),
      need = mine.reduce((a, q) => a + (room(q.note) > 0.055 ? 2 : 1), 0),
      share = max(need, floor((need / max(want, 1)) * round_.length))
    const slice = round_
      .slice(at, at + share)
      .map((q) => q.l)
      .sort((a, b) => a.far - b.far)
    at += share
    for (const { note } of mine) {
      const r = room(note),
        l = slice.find((q) => free.has(q) && !built.hits(q.x, q.z, r * 0.92))
      if (!l) homeless.push(note)
      else {
        free.delete(l)
        put(note, l)
      }
    }
  }
  // whoever found no lot builds on the edge of town
  for (const i of homeless) {
    const r = room(i),
      left = good.find((l) => free.has(l) && !built.hits(l.x, l.z, r * 0.92))
    if (left) {
      free.delete(left)
      put(i, left)
      continue
    }
    for (let q = 0; q < 900; q++) {
      const a = q * 2.39996 + chance(seed, 9) * 6,
        s = 0.1 + LOT * 0.42 * sqrt(q + living.length),
        x = d.x + cos(a) * s,
        z = d.z + sin(a) * s
      if (
        (q < 700 ? !g.fit(x, z, 0.8) : g.height(x, z) < 0.04) ||
        built.hits(x, z, r) ||
        (q < 700 && (paved.hits(x, z, 0.03) || ways.paved.hits(x, z, 0.03)))
      )
        continue
      put(i, { x, z, turn: a + PI, far: s })
      break
    }
  }
  d.r = max(far + 0.05, 0.1)
  plan.towns[town].r = d.r
  // streets end where the houses do
  for (const s of streets) {
    let end = s.path.length
    while (end > 4 && !built.hits(s.path[end - 2], s.path[end - 1], 0.07)) end -= 2
    if (end > 4) plan.roads.push({ ...s, path: s.path.slice(0, end) })
  }
}

const sizeOf = (n: Dweller): number => 0.86 + 0.13 * log2(1 + min(n.cited, 24))

/** Trees by a house: one for each note that cites it, up to six. */
function gardens(n: Dweller, l: Lot, size: number, seed: number, g: Ground, built: Near, plan: TownPlan): void {
  const many = min(6, n.cited)
  for (let k = 0; k < many; k++) {
    const a = l.turn + PI + (chance(seed, 20 + k) - 0.5) * 2.4,
      s = 0.05 * size + 0.02 + 0.03 * chance(seed, 30 + k),
      x = l.x + cos(a) * s,
      z = l.z + sin(a) * s
    if (built.hits(x, z, 0.006) || !g.fit(x, z, 0.9)) continue
    plan.trees.push(x, z, 0.46 + 0.34 * chance(seed, 40 + k))
  }
}

// ---- fields

/** The finished notes, as fields round the town, their hedges running with the hill. */
function farm(d: Draft, town: number, notes: readonly Dweller[], g: Ground, built: Near, plan: TownPlan, ways: Ways): void {
  const seed = seedOf(d.folder.id),
    all = d.wards.flatMap((w) => w.filter((i) => formOf(notes[i], i === d.folder.self) === 'field'))
  if (!all.length) return
  all.sort((a, b) => notes[b].cited - notes[a].cited || notes[b].fresh - notes[a].fresh || a - b)
  const [fx, fz, st] = g.fall(d.x, d.z, 0.4),
    a = st > 0.05 ? atan2(fx, -fz) : (d.gates[0] ?? chance(seed, 60) * PI)
  const W = FIELD,
    H = FIELD * 0.58,
    ca = cos(a),
    sa = sin(a)
  // one bent grid, so that neighbours share a hedge
  const bend = (u: number, v: number): [number, number] => {
    const p = u * W + 0.05 * sin(v * 0.8 + seed) + 0.018 * sin(u * 2.3 + v),
      q = v * H + 0.05 * sin(u * 0.9 + seed * 1.3) + 0.014 * sin(v * 2.9 - u)
    return [d.x + p * ca - q * sa, d.z + p * sa + q * ca]
  }
  // rows of uneven depth, each cut into fields of uneven width
  const cells: { u: [number, number]; v: [number, number]; far: number }[] = [],
    span = 5 + Math.ceil(sqrt(all.length) * 1.5 + (d.r * 2) / H),
    cuts = (key: number, least: number, most: number): number[] => {
      const o: number[] = []
      for (let at = -span * (0.92 + 0.08 * chance(seed, key)), k = 0; at < span; k++) {
        o.push(at)
        at += mix(least, most, chance(seed, key + k * 31))
      }
      return o
    }
  const rows = cuts(7001, 0.68, 1.42)
  for (let j = 0; j < rows.length - 1; j++) {
    const cols = cuts(8000 + j * 977, 0.55, 1.5)
    for (let i = 0; i < cols.length - 1; i++) {
      const u: [number, number] = [cols[i], cols[i + 1]],
        v: [number, number] = [rows[j], rows[j + 1]],
        [x, z] = bend((u[0] + u[1]) / 2, (v[0] + v[1]) / 2)
      cells.push({ u, v, far: hypot(x - d.x, z - d.z) + 0.25 * chance(seed, i * 71 + j * 1013) })
    }
  }
  cells.sort((p, q) => p.far - q.far)
  let k = 0
  const mine: number[] = []
  for (const steepest of [0.45, 0.8, 9]) {
    for (const c of cells) {
      if (k >= all.length) break
      if (c.far < 0) continue
      const [u0, u1] = c.u,
        [v0, v1] = c.v,
        m = bend((u0 + u1) / 2, (v0 + v1) / 2)
      if (built.hits(m[0], m[1], 0.085) || ways.paved.hits(m[0], m[1], 0.05)) continue
      const corners = [bend(u0, v0), bend(u1, v0), bend(u1, v1), bend(u0, v1)]
      if (
        corners.some(
          ([x, z]) => g.height(x, z) < 0.06 || g.river(x, z) > 0.2 || built.hits(x, z, 0.012) || ways.paved.hits(x, z, 0.012),
        ) ||
        !g.fit(m[0], m[1], steepest)
      )
        continue
      const i = all[k++],
        s = seedOf(notes[i].id)
      c.far = -1
      plan.places.push({
        note: i,
        form: 'field',
        town,
        x: m[0],
        z: m[1],
        turn: a,
        size: 1,
        seed: chance(s, 0),
        culture: d.culture,
        corners: corners.flat(),
      })
      mine.push(m[0], m[1])
    }
  }
  for (let i = 0; i < mine.length; i += 2) built.add(mine[i], mine[i + 1], 0.085)
  // no ground left: the rest lie where their notes do
  for (; k < all.length; k++) {
    const n = notes[all[k]]
    plan.places.push({ note: all[k], form: 'field', town, x: n.x, z: n.z, turn: a, size: 1, seed: chance(seedOf(n.id), 0), culture: d.culture })
  }
}

// ---- abbeys

/** The notes that many others cite stand on the nearest height, with a path up. */
function climb(d: Draft, town: number, notes: readonly Dweller[], g: Ground, built: Near, plan: TownPlan, ways: Ways): void {
  for (const w of d.wards) {
    for (const i of w) {
      const n = notes[i]
      if (formOf(n, i === d.folder.self) !== 'abbey') continue
      const seed = seedOf(n.id),
        size = clamp(0.8 + 0.12 * log2(n.cited / ABBEY + 1), 0.9, 1.35)
      let best = -Infinity,
        bx = d.x,
        bz = d.z
      for (let q = 0; q < 260; q++) {
        const a = q * 2.39996 + seed,
          s = d.r + 0.2 + sqrt(q / 260) * 2.6,
          x = d.x + cos(a) * s,
          z = d.z + sin(a) * s,
          h = g.height(x, z)
        if (h < 0.08 || g.river(x, z) > 0.05 || built.hits(x, z, ROOM.abbey * size) || ways.paved.hits(x, z, ROOM.abbey * size))
          continue
        const st = g.fall(x, z, 0.14)[2]
        let round = 0
        for (let k = 0; k < 6; k++) round += max(0, g.height(x + cos(k * 1.047) * 0.7, z + sin(k * 1.047) * 0.7)) / 6
        const score = (h - round) * 2.2 - (st / 0.45) ** 2 - s * 0.16 - sm(2, 3, h)
        if (score > best) {
          best = score
          bx = x
          bz = z
        }
      }
      const [fx, fz] = g.fall(bx, bz, 0.3)
      plan.places.push({ note: i, form: 'abbey', town, x: bx, z: bz, turn: atan2(fz, fx), size, seed: chance(seed, 0), culture: d.culture })
      built.add(bx, bz, ROOM.abbey * size)
      for (const path of ways.join(bx, bz, d.x, d.z)?.fresh ?? []) plan.roads.push({ path, width: 0.017, street: false })
    }
  }
}
