// Raises the land from the notes: positions and citations in, a worn height field and its cover
// maps out. It works from coarse to fine and hands back a whole landscape at every size, so there
// is something to see at once and it grows finer while you look. It touches no page, so it runs in
// a worker as well as in one.
//
// What the land says:
// - Rock rises where notes are cited, so ranges stand over the most cited work.
// - Rivers and gullies are the erosion of that rock, and recent work falls on it as rain.
// - Cover: forest where notes are cited, bare badland where strays gather, green where work is
//   fresh, gold where it is quiet. Each country keeps its own tone of earth.
// - Mist lies over machines that have gone silent.

const { min, max, floor, abs, hypot, log2, pow, exp, sqrt, round, ceil } = Math

/** World units above and below the waterline. */
export const PEAK = 5.6
export const DEEP = 5

/** What `river` holds at the water's edge, and how much it falls with each world unit from there. */
const EDGE = 0.345,
  BANK = 0.9

/** Flag bits on a note. */
export const STRAY = 1,
  LIVE = 2,
  SILENT = 4

export interface LandSource {
  /** The square of world it covers: its side, and its corner. */
  size: number
  x0: number
  z0: number
  note: {
    x: ArrayLike<number>
    z: ArrayLike<number>
    /** How many notes cite it. */
    cited: ArrayLike<number>
    /** How recently it was touched, 0 to 1. */
    fresh: ArrayLike<number>
    flag: ArrayLike<number>
  }
  tile: {
    x: ArrayLike<number>
    z: ArrayLike<number>
    /** Its country's tone of earth, 0 (gold) to 1 (sage). */
    tone: ArrayLike<number>
  }
}

export interface Land {
  /** What it was raised from. Two lands with one key are the same land. */
  key?: string
  size: number
  x0: number
  z0: number
  /** Texels along a side of `height` and `river`. */
  n: number
  /** World units, the sea at 0. */
  height: Float32Array
  river: Uint8Array
  /** Texels along a side of `cover` and `relief`. */
  cn: number
  /** RGBA: cited, stray, fresh, tone. */
  cover: Uint8Array
  /** RGB: standing above the ground close by, above the ground at large, mist. */
  relief: Uint8Array
}

/** Splits `size` steps of erosion between the sizes: [steps, time step, creep, route every]. */
const STAGES: [number, number, number, number][] = [
  [64, 0.34, 0.012, 1],
  [22, 0.16, 0.007, 1],
  [9, 0.07, 0.0035, 2],
  [6, 0.03, 0.0018, 2],
]
const FIRST = 256

function hash(x: number, y: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}
function noise(x: number, y: number): number {
  const i = floor(x),
    j = floor(y),
    u = x - i,
    v = y - j
  const a = u * u * u * (u * (u * 6 - 15) + 10),
    b = v * v * v * (v * (v * 6 - 15) + 10)
  const p = hash(i, j),
    q = hash(i + 1, j),
    r = hash(i, j + 1),
    s = hash(i + 1, j + 1)
  return p + (q - p) * a + (r - p) * b + (p - q - r + s) * a * b
}
/** Octaves of noise, -1 to 1, each turned a little so no grid shows. */
function fbm(x: number, y: number, octaves: number): number {
  let sum = 0,
    amp = 0.5,
    total = 0
  for (let k = 0; k < octaves; k++) {
    sum += amp * (noise(x, y) * 2 - 1)
    total += amp
    amp *= 0.5
    const nx = x * 1.6 + y * 1.2,
      ny = -x * 1.2 + y * 1.6
    x = nx + 17.3
    y = ny - 9.1
  }
  return sum / total
}
/** 0 at `a`, 1 at `b`, eased between. */
function ramp(a: number, b: number, x: number): number {
  const t = min(1, max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
function peakOf(a: Float32Array): number {
  let m = 0
  for (const v of a) if (v > m) m = v
  return m || 1
}
function quantile(a: Float32Array, p: number): number {
  const v = Float32Array.from(a).sort()
  return v[floor(v.length * p)] || peakOf(a)
}

/** Box blur, `passes` times over a radius of `r` texels. Works by whole rows: columns miss the cache. */
function blur(src: ArrayLike<number>, n: number, r: number, passes: number): Float32Array {
  const a = Float32Array.from(src),
    b = new Float32Array(n * n),
    k = 1 / (2 * r + 1)
  const clamp = (i: number) => min(n - 1, max(0, i))
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < n; y++) {
      const o = y * n
      let s = 0
      for (let i = -r; i <= r; i++) s += a[o + clamp(i)]
      for (let x = 0; x < n; x++) {
        b[o + x] = s * k
        s += a[o + min(n - 1, x + r + 1)] - a[o + max(0, x - r)]
      }
    }
    const s = new Float64Array(n)
    for (let i = -r; i <= r; i++) {
      const o = clamp(i) * n
      for (let x = 0; x < n; x++) s[x] += b[o + x]
    }
    for (let y = 0; y < n; y++) {
      const o = y * n,
        u = min(n - 1, y + r + 1) * n,
        d = max(0, y - r) * n
      for (let x = 0; x < n; x++) {
        a[o + x] = s[x] * k
        s[x] += b[u + x] - b[d + x]
      }
    }
  }
  return a
}
/** Bilinear doubling of a cell-centred field. */
function double(a: Float32Array, n: number): Float32Array {
  const m = n * 2,
    o = new Float32Array(m * m)
  for (let y = 0; y < m; y++) {
    const v = max(0, min(n - 1.001, y / 2 - 0.25)),
      j = floor(v),
      g = v - j
    for (let x = 0; x < m; x++) {
      const u = max(0, min(n - 1.001, x / 2 - 0.25)),
        i = floor(u),
        f = u - i,
        k = j * n + i
      o[y * m + x] = (a[k] * (1 - f) + a[k + 1] * f) * (1 - g) + (a[k + n] * (1 - f) + a[k + n + 1] * f) * g
    }
  }
  return o
}

const DX = [1, 1, 0, -1, -1, -1, 0, 1],
  DY = [0, 1, 1, 1, 0, -1, -1, -1]
const STEP = DX.map((d, i) => hypot(d, DY[i]))

/** Drainage: a flood from the sea inwards, lowest ground first, gives every cell its way down. */
class Rivers {
  readonly n: number
  readonly land: Uint8Array
  readonly shore: number[] = []
  readonly isShore: Uint8Array
  /** The cell each one drains to, or -1 at the shore, and how far that is. */
  readonly to: Int32Array
  readonly len: Float32Array
  /** Cells from the sea upwards, so a cell always comes after the one it drains to. */
  readonly order: Int32Array
  /** The ground with its hollows filled; between floods, room to work in. */
  readonly fill: Float32Array
  /** Rain gathered from everything upstream. */
  readonly flow: Float32Array
  count = 0
  private readonly seen: Uint8Array
  private readonly key: Float32Array
  private readonly val: Int32Array
  private held = 0

  constructor(land: Uint8Array, n: number) {
    const size = n * n
    this.n = n
    this.land = land
    this.isShore = new Uint8Array(size)
    let cells = 0
    for (let i = 0; i < size; i++) {
      if (!land[i]) continue
      cells++
      if (land[i - 1] && land[i + 1] && land[i - n] && land[i + n]) continue
      this.shore.push(i)
      this.isShore[i] = 1
    }
    this.to = new Int32Array(size)
    this.len = new Float32Array(size)
    this.order = new Int32Array(cells)
    this.fill = new Float32Array(size)
    this.flow = new Float32Array(size)
    this.seen = new Uint8Array(size)
    this.key = new Float32Array(cells)
    this.val = new Int32Array(cells)
  }

  private push(k: number, v: number): void {
    const { key, val } = this
    let i = this.held++
    while (i > 0) {
      const p = (i - 1) >> 1
      if (key[p] <= k) break
      key[i] = key[p]
      val[i] = val[p]
      i = p
    }
    key[i] = k
    val[i] = v
  }
  private pop(): number {
    const { key, val } = this,
      first = val[0],
      held = --this.held,
      k = key[held],
      w = val[held]
    let i = 0
    for (;;) {
      let c = 2 * i + 1
      if (c >= held) break
      if (c + 1 < held && key[c + 1] < key[c]) c++
      if (key[c] >= k) break
      key[i] = key[c]
      val[i] = val[c]
      i = c
    }
    key[i] = k
    val[i] = w
    return first
  }

  route(z: Float32Array): void {
    const { n, land, to, len, order, fill, seen, isShore } = this
    seen.fill(0)
    let count = 0
    for (const i of this.shore) {
      seen[i] = 1
      this.push((fill[i] = z[i]), i)
    }
    while (this.held) {
      const at = this.pop()
      order[count++] = at
      const base = fill[at] + 1e-5
      for (let k = 0; k < 8; k++) {
        const j = at + DY[k] * n + DX[k]
        if (!land[j] || seen[j]) continue
        seen[j] = 1
        this.push((fill[j] = z[j] > base ? z[j] : base), j)
      }
    }
    for (let q = 0; q < count; q++) {
      const i = order[q]
      if (isShore[i]) {
        to[i] = -1
        continue
      }
      let best = -1,
        steepest = 0,
        far = 1
      for (let k = 0; k < 8; k++) {
        const j = i + DY[k] * n + DX[k]
        if (!land[j]) continue
        const s = (fill[i] - fill[j]) / STEP[k]
        if (s > steepest) {
          steepest = s
          best = j
          far = STEP[k]
        }
      }
      to[i] = best
      len[i] = far
    }
    this.count = count
  }

  gather(rain: Float32Array): void {
    const { order, flow, to, count } = this
    for (let q = 0; q < count; q++) flow[order[q]] = rain[order[q]]
    for (let q = count - 1; q >= 0; q--) {
      const i = order[q]
      if (to[i] >= 0) flow[to[i]] += flow[i]
    }
  }
}

/** The fields the land is raised from, read at any place in the world. */
class Fields {
  /** Texels along a side: enough for features a world unit across. */
  static readonly N = 256
  readonly cell: number
  private readonly src: LandSource
  constructor(src: LandSource) {
    this.src = src
    this.cell = src.size / Fields.N
  }
  /** Soft discs of `radius` world units, `weight` high, summed. */
  splat(
    at: { x: ArrayLike<number>; z: ArrayLike<number> },
    radius: number | ((i: number) => number),
    weight: (i: number) => number,
  ): Float32Array {
    const L = Fields.N,
      d = this.cell,
      g = new Float32Array(L * L)
    for (let q = 0; q < at.x.length; q++) {
      const w = weight(q)
      if (!w) continue
      const r = typeof radius === 'number' ? radius : radius(q)
      const x = (at.x[q] - this.src.x0) / d,
        z = (at.z[q] - this.src.z0) / d
      const reach = (r * 2.4) / d,
        f = (1.6 * d * d) / (r * r)
      const i0 = max(0, floor(x - reach)),
        i1 = min(L - 1, floor(x + reach))
      for (let j = max(0, floor(z - reach)); j <= min(L - 1, z + reach); j++) {
        const v = w * exp(-((j + 0.5 - z) ** 2) * f),
          o = j * L
        if (v < 1e-5) continue
        for (let i = i0; i <= i1; i++) g[o + i] += v * exp(-((i + 0.5 - x) ** 2) * f)
      }
    }
    return g
  }
  read(a: Float32Array, x: number, z: number): number {
    const L = Fields.N
    const u = max(0, min(L - 1.001, (x - this.src.x0) / this.cell - 0.5))
    const v = max(0, min(L - 1.001, (z - this.src.z0) / this.cell - 0.5))
    const i = floor(u),
      j = floor(v),
      f = u - i,
      g = v - j,
      k = j * L + i
    return (a[k] * (1 - f) + a[k + 1] * f) * (1 - g) + (a[k + L] * (1 - f) + a[k + L + 1] * f) * g
  }
  each(f: (x: number, z: number, i: number) => number): Float32Array {
    const L = Fields.N,
      o = new Float32Array(L * L)
    for (let j = 0; j < L; j++) {
      for (let i = 0; i < L; i++) {
        o[j * L + i] = f(this.src.x0 + (i + 0.5) * this.cell, this.src.z0 + (j + 0.5) * this.cell, j * L + i)
      }
    }
    return o
  }
}

/** Above zero on land: the tiles laid out for the notes, their edge worn from the scale of a bay to that of a cove. */
function coastline(src: LandSource, fields: Fields): (x: number, z: number) => number {
  const { size, x0, z0, tile, note } = src
  const ground = fields.splat(tile, 1.9, () => 1),
    offing = fields.splat(tile, 6, () => 1),
    solid = quantile(ground, 0.97),
    around = quantile(offing, 0.97)
  const near = fields.splat(note, 1.0, () => 1)

  return (x, z) => {
    const wx = x + 2.2 * fbm(x * 0.13, z * 0.13, 5) + 1.1 * fbm(x * 0.36 + 9, z * 0.36, 6)
    const wz = z + 2.2 * fbm(x * 0.13 + 40, z * 0.13 + 7, 5) + 1.1 * fbm(x * 0.36, z * 0.36 + 31, 6)
    const owned = min(1, fields.read(ground, wx, wz) / solid)
    const bay = fbm(x * 0.09 + 3, z * 0.09 + 8, 4),
      cove = fbm(x * 0.24 + 13, z * 0.24 + 8, 6)
    let v = owned - 0.36 + (0.42 * bay + 0.62 * cove) * ramp(1.0, 0.4, owned) * ramp(0.02, 0.26, owned)
    // skerries on the shelf, close in and small, since no note stands on them
    const shelf = ramp(0.03, 0.2, fields.read(offing, x, z) / around) * ramp(0.2, 0.02, owned)
    const reef = 1 - abs(fbm(x * 0.12 + 60, z * 0.12 + 20, 5)) * 3
    v = max(v, (reef - 0.86) * 1.2 + 0.7 * cove - 0.34 - 0.9 * (1 - shelf))
    v -= 0.9 * ramp(13, 5, min(x - x0, z - z0, x0 + size - x, z0 + size - z)) // open sea all round
    return max(v, min(0.42, fields.read(near, x, z)) - 0.3 + 0.1 * cove) // no note stands in the sea
  }
}

/**
 * Yields a whole land at 256 texels a side, then at each doubling up to `finest`. In between it
 * yields undefined, so a page without a worker can draw a frame.
 */
export function* raise(src: LandSource, finest = 1024): Generator<Land | undefined, void> {
  const { size, x0, z0, note } = src,
    fields = new Fields(src)
  const read = (a: Float32Array, x: number, z: number) => fields.read(a, x, z)
  const coast = coastline(src, fields)
  yield undefined

  // Citations say how much rock there is, and folded noise draws it out into ranges.
  const cited = Float32Array.from(note.cited, (c) => log2(1 + c))
  const summit = fields.splat(
    note,
    (q) => 1 + 0.42 * cited[q],
    (q) => cited[q] && cited[q] ** 1.7,
  )
  const massif = fields.splat(note, 5.2, (q) => cited[q] && cited[q] ** 1.4)
  const summitPeak = peakOf(summit),
    massifPeak = peakOf(massif)
  const uplift = fields.each((x, z) => {
    const wx = x + 3.4 * fbm(x * 0.09 + 5, z * 0.09, 4),
      wz = z + 3.4 * fbm(x * 0.09, z * 0.09 + 77, 4)
    const crease = fbm(wx * 0.052 + wz * 0.026 + 31, wz * 0.062 - wx * 0.02 + 11, 4)
    const fold = pow(max(0, 1 - 2.1 * abs(crease)), 1.7)
    return (
      pow(read(summit, wx, wz) / summitPeak, 0.85) * (0.45 + 0.75 * fold) +
      pow(read(massif, wx, wz) / massifPeak, 1.1) * (0.1 + 1.0 * fold)
    )
  })
  const upliftPeak = peakOf(uplift)

  // Who lives where, for the cover and the rain.
  const has = (bit: number) => (q: number) => (note.flag[q] & bit ? 1 : 0)
  const notes = fields.splat(note, 1.5, () => 1),
    recent = fields.splat(note, 1.7, (q) => note.fresh[q])
  const linked = fields.splat(note, 1.5, (q) => (note.cited[q] ? 1 : 0)),
    stray = fields.splat(note, 1.5, has(STRAY))
  const live = fields.splat(note, 2.4, has(LIVE)),
    silent = fields.splat(note, 2.4, has(SILENT))
  const tiles = fields.splat(src.tile, 2.2, () => 1),
    toned = fields.splat(src.tile, 2.2, (q) => src.tile.tone[q])

  const rise = fields.each((x, z, i) => {
    const hills = ramp(-0.05, 0.55, fbm(x * 0.09 + 70, z * 0.09, 4))
    return 0.03 + 1.5 * pow(uplift[i] / upliftPeak, 1.12) + 0.085 * hills
  })
  const creep = fields.each((_x, _z, i) => 1 + 9 * (1 - ramp(0.02, 0.16, uplift[i] / upliftPeak)))
  const rain = fields.each((_x, _z, i) => 0.35 + (2.2 * recent[i]) / (notes[i] + 0.3))
  yield undefined

  let n = FIRST,
    shore: Float32Array | null = null,
    z: Float32Array = new Float32Array(0)
  for (const [steps, dt, soft, every] of STAGES) {
    const d = size / n,
      cells = n * n,
      coarser: Float32Array | null = shore
    if (coarser) z = double(z, n / 2)
    shore = coarser ? double(coarser, n / 2) : new Float32Array(cells)
    for (let y = 0, i = 0; y < n; y++) {
      for (let x = 0; x < n; x++, i++) {
        // only the shoreline needs a closer look at the finer sizes
        if (!coarser || abs(shore[i]) < 0.09) shore[i] = coast(x0 + (x + 0.5) * d, z0 + (y + 0.5) * d)
      }
    }
    const land = new Uint8Array(cells)
    for (let y = 1; y < n - 1; y++) for (let x = 1; x < n - 1; x++) if (shore[y * n + x] > 0) land[y * n + x] = 1
    if (!coarser) {
      z = new Float32Array(cells)
      for (let i = 0; i < cells; i++) if (land[i]) z[i] = 0.05 * hash(i, 7)
    } else {
      for (let i = 0; i < cells; i++) {
        z[i] = land[i] ? z[i] + 0.06 * min(1, z[i]) * (hash(i, 3) - 0.5) + 0.004 * hash(i, 5) : 0
      }
    }
    yield undefined

    // Stream power erosion (Braun and Willett's implicit step) with hillslope creep.
    const rivers = new Rivers(land, n)
    const lift = new Float32Array(cells),
      wet = new Float32Array(cells)
    const cut = new Float32Array(cells),
      slump = new Float32Array(cells)
    for (let y = 0, i = 0; y < n; y++) {
      for (let x = 0; x < n; x++, i++) {
        if (!land[i]) continue
        const wx = x0 + (x + 0.5) * d,
          wz = z0 + (y + 0.5) * d
        lift[i] = read(rise, wx, wz) * dt
        wet[i] = read(rain, wx, wz) * d * d
        slump[i] = min(0.2, ((soft * dt) / (d * d)) * read(creep, wx, wz))
        cut[i] = (0.62 * (1 + 0.44 * (2 * noise(wx * 0.9, wz * 0.9 + 90) - 1)) * dt) / d
      }
    }
    yield undefined
    const { to, len, order, flow, isShore, fill } = rivers
    for (let s = 0; s < steps; s++) {
      if (s % every === 0) {
        rivers.route(z)
        rivers.gather(wet)
      }
      for (let q = 0; q < rivers.count; q++) {
        const i = order[q],
          r = to[i]
        if (r < 0) {
          z[i] = 0
          continue
        }
        const f = (cut[i] * sqrt(flow[i])) / len[i]
        z[i] = (z[i] + lift[i] + f * z[r]) / (1 + f)
      }
      fill.set(z)
      for (let q = 0; q < rivers.count; q++) {
        const i = order[q]
        if (isShore[i]) continue
        z[i] = fill[i] + slump[i] * (fill[i - 1] + fill[i + 1] + fill[i - n] + fill[i + n] - 4 * fill[i])
      }
      if (n > FIRST || s % 8 === 7) yield undefined
    }

    const height = heights(n, d, land, z),
      river = channels(n, d, land, rivers)
    yield undefined
    const cn = min(n, 512)
    yield { size, x0, z0, n, height, river, cn, cover: cover(cn), relief: relief(height, n, d) }
    if (n >= finest) return
    n *= 2
  }

  /** Heights in world units: land from the worn rock, the sea floor from the distance to the shore. */
  function heights(n: number, d: number, land: Uint8Array, z: Float32Array): Float32Array {
    const top = peakOf(z),
      out = new Float32Array(n * n),
      off = new Float32Array(n * n).fill(1e9)
    for (let i = 0; i < off.length; i++) if (land[i]) off[i] = 0
    const D = Math.SQRT2
    for (let y = 1; y < n; y++) {
      for (let x = 1; x < n - 1; x++) {
        const i = y * n + x
        off[i] = min(off[i], off[i - 1] + 1, off[i - n] + 1, off[i - n - 1] + D, off[i - n + 1] + D)
      }
    }
    for (let y = n - 2; y >= 0; y--) {
      for (let x = n - 2; x > 0; x--) {
        const i = y * n + x
        off[i] = min(off[i], off[i + 1] + 1, off[i + n] + 1, off[i + n + 1] + D, off[i + n - 1] + D)
      }
    }
    for (let y = 0, i = 0; y < n; y++) {
      for (let x = 0; x < n; x++, i++) {
        if (land[i]) {
          out[i] = 0.035 + PEAK * pow(z[i] / top, 0.92)
          continue
        }
        const s = off[i] * d
        if (s > 9) {
          out[i] = -DEEP
          continue
        }
        const wx = x0 + (x + 0.5) * d,
          wz = z0 + (y + 0.5) * d
        const shelf = 0.46 * s * (1 + 1.5 * fbm(wx * 0.1 + 5, wz * 0.1, 4))
        out[i] = -min(DEEP, 0.05 + shelf + 0.16 * s * s * (1 + 0.9 * fbm(wx * 0.08, wz * 0.08, 3)))
      }
    }
    // beaches lie flat
    const o = Float32Array.from(out)
    for (let y = 1; y < n - 1; y++) {
      for (let x = 1; x < n - 1; x++) {
        const i = y * n + x
        if (abs(o[i]) < 0.5) out[i] = (o[i] * 2 + o[i - 1] + o[i + 1] + o[i - n] + o[i + n]) / 6
      }
    }
    return out
  }

  /**
   * Rivers from their spring to the sea, wider the more rain they carry. The drainage steps from cell
   * to cell in eight directions, so its course is eased into a line first. What is kept is how far a
   * place lies inside the water, or outside it, which lets a stream be finer than the grid.
   */
  function channels(n: number, d: number, land: Uint8Array, rivers: Rivers): Uint8Array {
    const river = new Uint8Array(n * n),
      { order, flow, to, len, count } = rivers,
      // how far each stretch has come from its spring: a stream starts as a thread
      come = new Float32Array(n * n),
      main = new Int32Array(n * n).fill(-1),
      run: number[] = []
    for (let q = count - 1; q >= 0; q--) {
      const i = order[q],
        down = to[i]
      if (flow[i] < 4) continue
      run.push(i)
      if (down < 0) continue
      come[down] = max(come[down], come[i] + len[i])
      if (main[down] < 0 || flow[i] > flow[main[down]]) main[down] = i
    }
    let px = new Float32Array(n * n),
      py = new Float32Array(n * n)
    for (const i of run) for (const c of to[i] < 0 ? [i] : [i, to[i]]) ((px[c] = c % n), (py[c] = (c - (c % n)) / n))
    for (let pass = 0; pass < 8; pass++) {
      const nx = px.slice(),
        ny = py.slice()
      for (const i of run) {
        if (main[i] < 0 || to[i] < 0) continue
        nx[i] = px[i] / 2 + (px[main[i]] + px[to[i]]) / 4
        ny[i] = py[i] / 2 + (py[main[i]] + py[to[i]]) / 4
      }
      px = nx
      py = ny
    }
    for (const i of run) {
      const down = to[i] < 0 ? i : to[i],
        // a quarter of a texel more, which the smooth reading of so fine a ridge takes off again
        half = (0.35 + 0.65 * ramp(0, 9, come[i])) * min(0.24, 0.07 + 0.013 * sqrt(flow[i] / 7)) + d / 4,
        reach = (half + EDGE / BANK) / d,
        ex = px[down] - px[i],
        ey = py[down] - py[i],
        along = ex * ex + ey * ey || 1
      for (let y = ceil(min(py[i], py[down]) - reach); y <= max(py[i], py[down]) + reach; y++) {
        for (let x = ceil(min(px[i], px[down]) - reach); x <= max(px[i], px[down]) + reach; x++) {
          const c = y * n + x
          if (x < 0 || y < 0 || x >= n || y >= n || !land[c]) continue
          const t = max(0, min(1, ((x - px[i]) * ex + (y - py[i]) * ey) / along)),
            v = 255 * (EDGE + BANK * (half - d * hypot(x - px[i] - t * ex, y - py[i] - t * ey)))
          if (v > river[c]) river[c] = v
        }
      }
    }
    return river
  }

  function relief(height: Float32Array, n: number, d: number): Uint8Array {
    const c = min(n, 512),
      k = n / c,
      out = new Uint8Array(c * c * 3)
    const close = blur(height, n, max(1, round(0.43 / d)), 2),
      wide = blur(height, n, max(1, round(2 / d)), 2)
    const byte = (v: number) => max(0, min(255, v * 255))
    for (let y = 0; y < c; y++) {
      for (let x = 0; x < c; x++) {
        const i = (y * c + x) * 3,
          j = y * k * n + x * k
        const wx = x0 + ((x + 0.5) * size) / c,
          wz = z0 + ((y + 0.5) * size) / c,
          quiet = read(silent, wx, wz)
        out[i] = byte(0.5 + (height[j] - close[j]) * 0.55)
        out[i + 1] = byte(0.5 + (height[j] - wide[j]) * 0.14)
        out[i + 2] = byte(min(1, quiet / 3) * ramp(0.3, 0.8, quiet / (read(live, wx, wz) + 0.4)))
      }
    }
    return out
  }

  function cover(c: number): Uint8Array {
    const out = new Uint8Array(c * c * 4)
    for (let y = 0; y < c; y++) {
      for (let x = 0; x < c; x++) {
        const i = (y * c + x) * 4,
          wx = x0 + ((x + 0.5) * size) / c,
          wz = z0 + ((y + 0.5) * size) / c
        const here = read(notes, wx, wz) + 0.25
        out[i] = 255 * ramp(0.18, 0.85, read(linked, wx, wz) / here)
        out[i + 1] = 255 * ramp(0.25, 0.95, read(stray, wx, wz) / here)
        out[i + 2] = min(255, (255 * read(recent, wx, wz)) / here)
        out[i + 3] = min(255, 255 * ((read(toned, wx, wz) + 0.01) / (read(tiles, wx, wz) + 0.02)))
      }
    }
    return out
  }
}
