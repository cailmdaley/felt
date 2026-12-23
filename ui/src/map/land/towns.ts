// The towns: everything people built on the land, drawn as one `Standing` of the engine.
//
// `planTowns` (plan.ts) says what stands where, off the page's thread. This lays it on the ground,
// keeps it in squares of country, and on each draw sends only the parts that are in view and would
// show: a chimney is left out long before its house. From further off a house is a speck of roof by
// day and a lamp by night, so a town never vanishes, it only grows small.
import { PART_BYTES, raise, Yard, type Setting, type Stood } from './build.js'
import { mend, span, type Bridge, type Water, type Way } from './bridges.js'
import type { Frame, Standing, View } from './engine.js'
import type { Gl, Source } from './gl.js'
import { formOf, seedOf, type Dweller, type Place, type TownPlan } from './plan.js'
import type { Land } from './raise.js'
import { spread, whole, type Steps } from './spread.js'
import * as S from './townshade.js'

const { min, max, floor, hypot } = Math

/** Side of the squares the country is kept in, world units. */
const SQUARE = 5

interface Square {
  x: number
  y: number
  z: number
  r: number
  /** First item and one past the last. Items are sorted by size, largest first. */
  from: number
  to: number
}

/** How much river the land has at a place, read smoothly. */
function riverAt({ river, n, x0, z0, size }: Land, x: number, z: number): number {
  const u = min(n - 1.001, max(0, ((x - x0) / size) * n - 0.5)),
    v = min(n - 1.001, max(0, ((z - z0) / size) * n - 0.5)),
    i = floor(u),
    j = floor(v),
    f = u - i,
    g = v - j,
    k = j * n + i
  return ((river[k] * (1 - f) + river[k + 1] * f) * (1 - g) + (river[k + n] * (1 - f) + river[k + n + 1] * f) * g) / 255
}

/** One kind of instance: all of them, by square, and a buffer for those that show. */
class Stream {
  readonly buffer: WebGLBuffer
  private readonly bytes: Uint8Array
  private readonly size: Float32Array
  private readonly squares: Square[]
  private readonly stride: number
  private readonly out: Uint8Array
  constructor(
    gl: WebGL2RenderingContext,
    bytes: Uint8Array,
    stride: number,
    at: (i: number) => [number, number, number],
    size: ArrayLike<number>,
  ) {
    const n = bytes.length / stride,
      cells = new Map<number, number[]>(),
      where = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      const p = at(i),
        k = (floor(p[0] / SQUARE) + 4096) * 8192 + floor(p[2] / SQUARE) + 4096
      where.set(p, i * 3)
      const l = cells.get(k)
      if (l) l.push(i)
      else cells.set(k, [i])
    }
    this.stride = stride
    this.bytes = new Uint8Array(bytes.length)
    this.out = new Uint8Array(bytes.length)
    this.size = new Float32Array(n)
    this.squares = []
    let o = 0
    for (const l of cells.values()) {
      l.sort((a, b) => size[b] - size[a])
      const s: Square = { x: 0, y: 0, z: 0, r: 0, from: o, to: o + l.length }
      let [x0, y0, z0] = [Infinity, Infinity, Infinity],
        [x1, y1, z1] = [-Infinity, -Infinity, -Infinity]
      for (const i of l) {
        const x = where[i * 3],
          y = where[i * 3 + 1],
          z = where[i * 3 + 2]
        x0 = min(x0, x)
        x1 = max(x1, x)
        y0 = min(y0, y)
        y1 = max(y1, y)
        z0 = min(z0, z)
        z1 = max(z1, z)
        this.bytes.set(bytes.subarray(i * stride, (i + 1) * stride), o * stride)
        this.size[o++] = size[i]
      }
      s.x = (x0 + x1) / 2
      s.y = (y0 + y1) / 2
      s.z = (z0 + z1) / 2
      s.r = hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + size[l[0]]
      this.squares.push(s)
    }
    this.buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
    gl.bufferData(gl.ARRAY_BUFFER, bytes.length, gl.DYNAMIC_DRAW)
  }
  /** Fill the buffer with what shows between two sizes on the page, in layout pixels, nearest square first. */
  show(gl: WebGL2RenderingContext, view: View, least: number, most = Infinity, limit = Infinity): number {
    const seen: [number, Square][] = []
    for (const s of this.squares) {
      const d = max(0.01, hypot(s.x - view.eye[0], s.y - view.eye[1], s.z - view.eye[2]) - s.r)
      if (this.size[s.from] < least * view.px * d || !inView(view, s)) continue
      seen.push([d, s])
    }
    seen.sort((a, b) => a[0] - b[0])
    let n = 0
    const { stride, size } = this
    for (const [d, s] of seen) {
      let a = s.from,
        b = s.to
      const cut = (v: number, lo: number): number => {
        let hi = s.to
        while (lo < hi) {
          const m = (lo + hi) >> 1
          if (size[m] >= v) lo = m + 1
          else hi = m
        }
        return lo
      }
      if (most < Infinity) a = cut(most * view.px * d, a)
      b = cut(least * view.px * d, a)
      b = min(b, a + limit - n)
      if (b <= a) continue
      this.out.set(this.bytes.subarray(a * stride, b * stride), n * stride)
      n += b - a
      if (n >= limit) break
    }
    if (n) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
      gl.bufferData(gl.ARRAY_BUFFER, this.bytes.length, gl.DYNAMIC_DRAW) // a new store, so the last frame's is not waited for
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.out, 0, n * stride)
    }
    return n
  }
  drop(gl: WebGL2RenderingContext): void {
    gl.deleteBuffer(this.buffer)
  }
}

function inView(v: View, s: Square): boolean {
  const x = s.x - v.eye[0],
    y = s.y - v.eye[1],
    z = s.z - v.eye[2]
  const f = x * v.forward[0] + y * v.forward[1] + z * v.forward[2],
    r = x * v.right[0] + y * v.right[1] + z * v.right[2],
    u = x * v.up[0] + y * v.up[1] + z * v.up[2]
  if (f < -s.r) return false
  const side = v.aspect / v.g,
    tall = 1 / v.g
  return Math.abs(r) - f * side < s.r * hypot(1, side) && Math.abs(u) - f * tall < s.r * hypot(1, tall)
}

// ---- meshes

/** A block: four walls, two gables and a roof of up to four slopes. Close to, its eaves have a thickness,
 *  and pieces of their own at the corners, where some countries sweep them up. */
function blockMesh(eaves: boolean): Float32Array {
  const v: number[] = []
  type P = [number, number, number]
  const tri = (face: number, ...p: P[]) => p.forEach((q) => v.push(...q, face)),
    quad = (face: number, a: P, b: P, c: P, d: P) => tri(face, a, b, c, a, c, d)
  for (const s of [1, -1]) {
    quad(s > 0 ? 0 : 1, [s, -1, 0], [s, 1, 0], [s, 1, 1], [s, -1, 1])
    quad(s > 0 ? 2 : 3, [-1, s, 0], [1, s, 0], [1, s, 1], [-1, s, 1])
    tri(s > 0 ? 0 : 1, [s, -1, 1], [s, 1, 1], [s, 0, 6])
    const slope = s > 0 ? 4 : 5,
      end = s > 0 ? 6 : 7
    if (!eaves) {
      quad(slope, [-1, s, 2], [1, s, 2], [1, 0, 3], [-1, 0, 3])
      tri(end, [s, -1, 2], [s, 1, 2], [s, 0, 3])
    } else {
      quad(slope, [-0.6, s, 2], [0.6, s, 2], [1, 0, 3], [-1, 0, 3])
      for (const x of [1, -1]) {
        tri(slope, [0.6 * x, s, 2], [x, s, 2], [x, 0, 3])
        quad(8, [0.6 * x, s, 2], [x, s, 2], [x, s, 4], [0.6 * x, s, 4])
        tri(end, [s, x, 2], [s, 0, 2], [s, 0, 3])
      }
      quad(8, [-0.6, s, 2], [0.6, s, 2], [0.6, s, 4], [-0.6, s, 4])
      for (const x of [1, -1]) quad(8, [x, s, 2], [x, 0, 3], [x, 0, 5], [x, s, 4])
    }
  }
  return new Float32Array(v)
}
/** A drum with a wall that may lean in, under a cone or a dome. */
function drumMesh(sides: number): Float32Array {
  const v: number[] = []
  for (let i = 0; i < sides; i++) {
    const a = i / sides,
      b = (i + 1) / sides
    v.push(a, 0, 0, 10, b, 0, 0, 10, b, 0, 1, 10, a, 0, 0, 10, b, 0, 1, 10, a, 0, 1, 10)
    v.push(a, 0, 2, 11, b, 0, 2, 11, b, 0, 3, 11, a, 0, 2, 11, b, 0, 3, 11, a, 0, 3, 11)
    v.push(a, 0, 3, 11, b, 0, 3, 11, a, 0, 4, 11)
  }
  return new Float32Array(v)
}
/** A square of `n` by `m` cells from 0 to 1. */
function patch(n: number, m: number): Float32Array {
  const v: number[] = []
  for (let j = 0; j < m; j++)
    for (let i = 0; i < n; i++)
      for (const [x, y] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
        [1, 1],
        [0, 1],
      ])
        v.push((i + x) / n, (j + y) / m)
  return new Float32Array(v)
}

interface Mesh {
  vao: WebGLVertexArrayObject
  count: number
}

/** One settlement, for its name on the map. */
export interface TownMark {
  id: string
  x: number
  y: number
  z: number
  r: number
  mass: number
  depth: number
}

/** Triangles a frame may spend on towns. The garden trees share the rest of the 80,000 allowed. */
const CAP = 62_000

export class Towns implements Standing {
  readonly programs: readonly Source[] = [
    ['building', S.BUILD_VS, S.BUILD_FS],
    ['shade', S.SHADE_VS, S.SHADE_FS],
    ['field', S.FIELD_VS, S.FIELD_FS],
    ['road', S.ROAD_VS, S.ROAD_FS],
    ['speck', S.SPECK_VS, S.SPECK_FS],
    ['haze', S.HAZE_VS, S.HAZE_FS],
    ['smoke', S.SMOKE_VS, S.SMOKE_FS],
  ]
  dirty = false
  /** Triangles and draws of the last frame, for the budget. */
  readonly stats = { triangles: 0, draws: 0, parts: 0 }
  marks: TownMark[] = []
  /** How many times coarser than it would like the towns are drawn, to stay in the budget. */
  private coarse = 1
  private plan: TownPlan | null = null
  private people: readonly Dweller[] = []
  private where = new Map<string, Stood>()
  private stood: (Stood | null)[] = []
  /** The people the standing buildings belong to: the last ones, until new ones stand. */
  private shown: { plan: TownPlan; people: readonly Dweller[] } | null = null
  private work: Steps | null = null
  /** The roads as this land's rivers let them run. */
  private mended: { land: Land; from: readonly Way[]; roads: Way[]; bridges: Bridge[] } | null = null
  private readonly wake?: () => void
  private streams: {
    blocks: Stream
    drums: Stream
    fields: Stream
    roads: Stream
    specks: Stream
    hazes: Stream
    smoke: Stream
  } | null = null
  private meshes: { full: Mesh; lite: Mesh; drum: Mesh; near: Mesh; field: Mesh; far: Mesh; road: Mesh; smoke: Mesh } | null = null
  private held: { gl: Gl; land: Land; ground: (x: number, z: number) => number } | null = null

  /** With `wake`, buildings go up a few milliseconds at a time while the last ones stay, and `wake`
   *  is called when they stand: draw again, and put the lights where the buildings are. */
  constructor(wake?: () => void) {
    this.wake = wake
  }

  /** Show a plan. It holds for every fineness of the same land. */
  populate(plan: TownPlan, people: readonly Dweller[]): void {
    this.plan = plan
    this.people = people
    if (this.held) this.start()
  }
  /** The same notes in new states: buildings change and nothing moves. False when the plan no longer
   *  fits them (notes came, went, or were reopened) and has to be made again. */
  restate(people: readonly Dweller[]): boolean {
    const plan = this.plan
    if (!plan || people.length !== this.people.length) return false
    const at = new Map(people.map((n, i) => [n.id, i])),
      heads = new Set(plan.towns.map((t) => t.id)),
      places: Place[] = []
    let fits = true
    for (const p of plan.places) {
      const id = this.people[p.note].id,
        note = at.get(id)
      if (note === undefined) return false
      const form = formOf(people[note], heads.has(id)),
        moves = form !== p.form && [form, p.form].some((f) => f === 'field' || f === 'abbey')
      if (moves) fits = false
      places.push({ ...p, note, form: moves ? p.form : form })
    }
    this.populate({ ...plan, places }, people)
    return fits
  }
  settle(gl: Gl, land: Land, ground: (x: number, z: number) => number): void {
    this.held = { gl, land, ground }
    if (this.plan) this.start()
  }

  /** Where the building of a note stands, or null for one that has none. */
  place(id: string): Stood | null {
    return this.where.get(id) ?? null
  }
  /** The note whose building or field is at a place of the ground, within `slack`. */
  at(x: number, z: number, slack = 0): string | null {
    let best = Infinity,
      found: string | null = null
    const { shown } = this
    shown?.plan.places.forEach((p, i) => {
      const s = this.stood[i]
      if (!s) return
      const d = p.corners && within(p.corners, x, z) ? 0.02 : hypot(s.x - x, s.z - z) - (p.corners ? 0.1 : s.r)
      if (d < slack && d < best) {
        best = d
        found = shown.people[p.note].id
      }
    })
    return found
  }
  /** The roads that stand, once they do. */
  get roads(): Way[] | null {
    return this.mended?.roads ?? null
  }
  /** Garden trees: x, z and size. */
  get trees(): readonly number[] {
    return this.plan?.trees ?? []
  }

  private start(): void {
    this.work?.return()
    const work = (this.work = this.lay()),
      { wake } = this
    if (!wake) return whole(work)
    void spread(work, () => work === this.work).then(() => {
      if (work === this.work) wake()
    })
  }

  private *lay(): Steps {
    const { gl: G, land, ground } = this.held!,
      { gl } = G,
      plan = this.plan!,
      people = this.people
    const at = (x: number, z: number) =>
      floor(min(0.9999, max(0, (z - land.z0) / land.size)) * land.cn) * land.cn +
      floor(min(0.9999, max(0, (x - land.x0) / land.size)) * land.cn)
    const setting: Setting = {
      ground,
      steep: (x, z) => hypot(ground(x + 0.15, z) - ground(x - 0.15, z), ground(x, z + 0.15) - ground(x, z - 0.15)) / 0.3,
      lush: (x, z) => land.cover[at(x, z) * 4 + 2] / 255 + (1 - land.cover[at(x, z) * 4 + 3] / 255) * 0.35,
    }
    const yard = new Yard(),
      specks: number[] = [],
      smoke: number[] = []
    const where = new Map<string, Stood>(),
      stood: Stood[] = []
    for (let i = 0; i < plan.places.length; i++) {
      if (i % 128 === 127) yield
      const p = plan.places[i]
      const n = people[p.note]
      const s: Stood =
        p.form === 'field'
          ? { x: p.x, y: ground(p.x, p.z), z: p.z, top: ground(p.x, p.z), r: 0.17, roof: 0 }
          : raise(i, p, n, setting, yard)
      where.set(n.id, s)
      if (p.form !== 'field')
        specks.push(
          s.x,
          (s.y + s.top) / 2,
          s.z,
          min(0.16, s.r * 1.7),
          p.form === 'shell' || p.form === 'ruin' || p.form === 'stone' ? 5 : s.roof,
          n.fresh > 0.12 ? n.fresh : 0,
          p.seed,
          0,
        )
      if (p.form === 'kiln') {
        const x = p.x - Math.sin(p.turn) * 0.022 * p.size,
          z = p.z + Math.cos(p.turn) * 0.022 * p.size
        for (let k = 0; k < 14; k++) smoke.push(x, s.y + 0.095 * p.size, z, 1.15, k / 14, p.seed + k * 0.137, 0.62, 1.15)
      } else if (p.form === 'house' && n.fresh > 0.6)
        for (let k = 0; k < 4; k++) smoke.push(p.x, s.y + 0.045 * p.size, p.z, 0.2, k / 4, p.seed + k * 0.31, 0.32, 0.2)
      stood.push(s)
    }
    yield
    const water: Water = { ground, river: (x, z) => riverAt(land, x, z) }
    // threads change what they do far more often than a river moves
    if (this.mended?.land !== land || this.mended.from !== plan.roads) this.mended = { land, from: plan.roads, ...(yield* mend(plan.roads, water)) }
    const { roads: ways, bridges } = this.mended
    for (const b of bridges) span(b, water, yard)
    yield
    const marks = plan.towns.map((t) => ({ id: t.id, x: t.x, y: ground(t.x, t.z), z: t.z, r: t.r, mass: t.mass, depth: t.depth }))
    const parts = yard.done(),
      f = new Float32Array(parts.bytes.buffer, 0, parts.count * 8)
    const some = (drum: number) => {
      const ix: number[] = []
      for (let i = 0; i < parts.count; i++) if (parts.drum[i] === drum) ix.push(i)
      const b = new Uint8Array(ix.length * PART_BYTES)
      ix.forEach((i, k) => b.set(parts.bytes.subarray(i * PART_BYTES, (i + 1) * PART_BYTES), k * PART_BYTES))
      return new Stream(
        gl,
        b,
        PART_BYTES,
        (k) => [f[ix[k] * 8], f[ix[k] * 8 + 1], f[ix[k] * 8 + 2]],
        ix.map((i) => parts.span[i]),
      )
    }
    const fields: number[] = [],
      roads: number[] = []
    for (const p of plan.places)
      if (p.corners) fields.push(...p.corners, p.seed, people[p.note].fresh, min(1, people[p.note].cited / 12), p.culture)
    for (const r of ways) {
      const q = r.path,
        n = q.length / 2
      const normal = (i: number): [number, number] => {
        const a = max(0, i - 1),
          b = min(n - 1, i + 1),
          x = q[b * 2] - q[a * 2],
          z = q[b * 2 + 1] - q[a * 2 + 1],
          l = hypot(x, z) || 1
        return [-z / l, x / l]
      }
      let along = 0
      for (let i = 0; i < n - 1; i++) {
        const step = hypot(q[i * 2 + 2] - q[i * 2], q[i * 2 + 3] - q[i * 2 + 1])
        roads.push(
          q[i * 2],
          q[i * 2 + 1],
          q[i * 2 + 2],
          q[i * 2 + 3],
          ...normal(i),
          ...normal(i + 1),
          r.width,
          along,
          step,
          r.street ? 1 : 0,
        )
        along += step
      }
    }
    const plain = (a: number[], n: number, size: (i: number) => number) => {
      const v = new Float32Array(a)
      return new Stream(
        gl,
        new Uint8Array(v.buffer),
        n * 4,
        (i) => (n === 8 ? [v[i * n], v[i * n + 1], v[i * n + 2]] : [v[i * n], ground(v[i * n], v[i * n + 1]), v[i * n + 1]]),
        Array.from({ length: a.length / n }, (_, i) => size(i)),
      )
    }
    // each in a step of its own
    const made: Record<string, Stream> = {},
      make: [keyof NonNullable<Towns['streams']>, () => Stream][] = [
        ['blocks', () => some(0)],
        ['drums', () => some(1)],
        ['fields', () => plain(fields, 12, () => 0.3)],
        ['roads', () => plain(roads, 12, (i) => roads[i * 12 + 8])],
        ['hazes', () => plain(this.hazes(plan, people, stood, ground), 8, () => 1)],
        ['specks', () => plain(specks, 8, (i) => specks[i * 8 + 3])],
        ['smoke', () => plain(smoke, 8, (i) => smoke[i * 8 + 7])],
      ]
    try {
      for (const [name, of] of make) {
        yield
        made[name] = of()
      }
    } finally {
      // given up for newer notes half way
      if (!made.smoke) for (const s of Object.values(made)) s.drop(gl)
    }
    if (this.streams) for (const s of Object.values(this.streams)) s.drop(gl)
    this.streams = made as NonNullable<Towns['streams']>
    this.where = where
    this.stood = stood
    this.marks = marks
    this.shown = { plan, people }
    this.meshes = this.meshes ?? this.model(gl)
    this.dirty = true
  }

  /** What is left of each town from far off: how many live there, and how many have been in lately. */
  private hazes(
    plan: TownPlan,
    people: readonly Dweller[],
    stood: readonly Stood[],
    ground: (x: number, z: number) => number,
  ): number[] {
    const built = plan.towns.map(() => 0),
      lamps = plan.towns.map(() => 0),
      farmed = plan.towns.map(() => 0),
      roofs = plan.towns.map(() => Object.values(S.ROOF).map(() => 0))
    plan.places.forEach((p, i) => {
      if (p.town < 0) return
      if (p.form === 'field') farmed[p.town]++
      else {
        built[p.town]++
        lamps[p.town] += people[p.note].fresh > 0.12 ? people[p.note].fresh : 0
        roofs[p.town][stood[i].roof]++
      }
    })
    return plan.towns.flatMap((t, i) => {
      if (!built[i]) return []
      const y = max(
        ground(t.x, t.z),
        ...[0, 1, 2, 3].map((k) => ground(t.x + Math.cos(k * 1.57) * t.r * 0.8, t.z + Math.sin(k * 1.57) * t.r * 0.8)),
      )
      const grand = min(1, Math.log2(1 + built[i] + farmed[i] / 3) / 8)
      return [t.x, y, t.z, t.r, roofs[i].indexOf(max(...roofs[i])), min(1, Math.log2(1 + lamps[i]) / 4), seedOf(t.id), grand]
    })
  }

  private model(gl: WebGL2RenderingContext): NonNullable<Towns['meshes']> {
    const mesh = (v: Float32Array, n: number): Mesh => {
      const vao = gl.createVertexArray()
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
      gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, n, gl.FLOAT, false, 0, 0)
      gl.bindVertexArray(null)
      return { vao, count: v.length / n }
    }
    return {
      full: mesh(blockMesh(true), 4),
      lite: mesh(blockMesh(false), 4),
      drum: mesh(drumMesh(12), 4),
      near: mesh(patch(5, 4), 2),
      field: mesh(patch(3, 2), 2),
      far: mesh(patch(2, 1), 2),
      road: mesh(patch(1, 1), 2),
      smoke: mesh(patch(1, 1), 2),
    }
  }

  draw(frame: Frame): void {
    const { streams, meshes } = this
    if (!streams || !meshes) return
    const { gl: G, view, uniforms } = frame,
      { gl } = G,
      { stats, coarse } = this
    stats.triangles = stats.draws = stats.parts = 0
    const put = (m: Mesh, n: number): void => {
      gl.drawArraysInstanced(gl.TRIANGLES, 0, m.count, n)
      stats.triangles += (m.count / 3) * n
      stats.draws++
    }
    const feed = (m: Mesh, s: Stream, stride: number, layout: readonly (readonly [number, number, number, number])[]): void => {
      gl.bindVertexArray(m.vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, s.buffer)
      for (const [at, n, type, offset] of layout) {
        gl.enableVertexAttribArray(at)
        gl.vertexAttribPointer(at, n, type, type !== gl.FLOAT, stride, offset)
        gl.vertexAttribDivisor(at, 1)
      }
    }
    const { FLOAT, UNSIGNED_SHORT, UNSIGNED_BYTE } = gl,
      FLAT = [
        [1, 4, FLOAT, 0],
        [2, 4, FLOAT, 16],
        [3, 4, FLOAT, 32],
      ] as const,
      PART = [
        [1, 3, FLOAT, 0],
        [2, 4, UNSIGNED_SHORT, 12],
        [3, 2, UNSIGNED_SHORT, 20],
        [4, 4, UNSIGNED_BYTE, 24],
        [5, 4, UNSIGNED_BYTE, 28],
      ] as const

    // laid on the ground: no depth of their own, and the picture stays opaque
    gl.enable(gl.BLEND)
    gl.depthMask(false)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE)
    let n = streams.hazes.show(gl, view, 0, 90)
    if (n) {
      G.use('haze', uniforms)
      feed(meshes.smoke, streams.hazes, 32, [
        [1, 4, FLOAT, 0],
        [2, 4, FLOAT, 16],
      ])
      put(meshes.smoke, n)
    }
    // one mesh of field a frame: close to it follows the ground, from higher up it need not
    n = streams.fields.show(gl, view, 2.2 * coarse)
    if (n) {
      G.use('field', uniforms)
      const high = view.eye[1] - this.held!.ground(view.eye[0], view.eye[2]),
        m = high < 2.6 ? meshes.near : high < 9 ? meshes.field : meshes.far
      feed(m, streams.fields, 48, FLAT)
      put(m, n)
    }
    n = streams.roads.show(gl, view, 0.55 * coarse)
    if (n) {
      G.use('road', uniforms)
      feed(meshes.road, streams.roads, 48, FLAT)
      put(meshes.road, n)
    }
    // shadows: marked in the picture's alpha, then taken off its colour once, however many overlap
    for (const [mesh, s] of [
      [meshes.lite, streams.blocks],
      [meshes.drum, streams.drums],
    ] as const) {
      n = s.show(gl, view, 5 * coarse)
      if (!n) continue
      feed(mesh, s, PART_BYTES, PART)
      gl.colorMask(false, false, false, true)
      gl.disable(gl.BLEND)
      G.use('shade', { ...uniforms, uMark: 1 })
      put(mesh, n)
      gl.colorMask(true, true, true, true)
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.ZERO, gl.DST_ALPHA, gl.ONE, gl.ZERO)
      G.use('shade', { ...uniforms, uMark: 0 })
      put(mesh, n)
    }
    gl.disable(gl.BLEND)
    gl.depthMask(true)
    for (const [mesh, s, least, most] of [
      [meshes.full, streams.blocks, 22 * coarse, Infinity],
      [meshes.lite, streams.blocks, 2.4 * coarse, 22 * coarse],
      [meshes.drum, streams.drums, 2.4 * coarse, Infinity],
    ] as const) {
      n = s.show(gl, view, least, most)
      if (!n) continue
      G.use('building', uniforms)
      feed(mesh, s, PART_BYTES, PART)
      put(mesh, n)
      stats.parts += n
    }
    // what is too small to be a building is still a roof, and a lamp at night
    n = streams.specks.show(gl, view, 0.2, 3.6 * coarse)
    if (n) {
      gl.enable(gl.BLEND)
      gl.depthMask(false)
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE)
      G.use('speck', { ...uniforms, uRight: view.right, uUp: view.up })
      feed(meshes.smoke, streams.specks, 32, [
        [1, 4, FLOAT, 0],
        [2, 4, FLOAT, 16],
      ])
      put(meshes.smoke, n)
      gl.disable(gl.BLEND)
      gl.depthMask(true)
    }
    n = streams.smoke.show(gl, view, 8)
    if (n) {
      gl.enable(gl.BLEND)
      gl.depthMask(false)
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE)
      G.use('smoke', { ...uniforms, uRight: view.right, uUp: view.up })
      feed(meshes.smoke, streams.smoke, 32, [
        [1, 4, FLOAT, 0],
        [2, 4, FLOAT, 16],
      ])
      put(meshes.smoke, n)
      gl.disable(gl.BLEND)
      gl.depthMask(true)
    }
    gl.bindVertexArray(null)
    // over budget: the next frame leaves out more of the small things; well under it, less
    if (stats.triangles > CAP) this.coarse = coarse * Math.pow(stats.triangles / CAP, 0.7) * 1.04
    else if (stats.triangles < CAP * 0.72) this.coarse = max(1, coarse * 0.92)
  }
}

function within(c: readonly number[], x: number, z: number): boolean {
  let side = 0
  for (let i = 0; i < 8; i += 2) {
    const j = (i + 2) % 8,
      s = Math.sign((c[j] - c[i]) * (z - c[i + 1]) - (c[j + 1] - c[i + 1]) * (x - c[i]))
    if (s && side && s !== side) return false
    side = s || side
  }
  return true
}
