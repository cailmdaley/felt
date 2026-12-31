// Draws the land: ground, water, sky, whatever stands on it, and the lights of living threads.
//
// It knows nothing of the page. It takes a WebGL2 context, a `Land`, an `Eye` and what stands
// where, and draws a frame when asked.
//
// A frame has two halves. The *standing* half is everything that only changes when the eye, the
// light or the land does: ground, buildings, trees, sky. It is drawn once and kept, with its
// depth. The *living* half is drawn over it every frame: water, currents and lights. So a map
// nobody is moving costs a fraction of one that is travelling. When the water stands still too, it
// is poured into the kept half, and only the lights are drawn. When to draw at all is pace.ts.
//
// Things that stand on the land plug in as `Standing`: see that interface.
import { latitude } from './climate.js'
import { daylight, type Daylight, type Vec3 } from './daylight.js'
import { GroundBaker, type Ground } from './ground.js'
import { Gl, type Source, type Target, type Uniforms } from './gl.js'
import { makeNoise } from './noise.js'
import type { Land } from './raise.js'
import { seasonOf, seasonUniforms, type Season } from './season.js'
import { whole, type Steps } from './spread.js'
import * as S from './shaders.js'

const { min, max, hypot, floor, abs, ceil, sqrt, exp, log2, round } = Math
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v)
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = (v: Vec3): Vec3 => {
  const l = hypot(...v) || 1
  return [v[0] / l, v[1] / l, v[2] / l]
}

/** Where the map is seen from: looking north and down at a point of the ground. */
export interface Eye {
  x: number
  z: number
  /** From the eye to that point, world units. */
  dist: number
  /** Down from the horizon, and the view's height, radians. */
  pitch: number
  fov: number
  /** The way it faces, radians clockwise from north. Left out, north. */
  turn?: number
  /** Height of the table the eye leans over. Left out, it follows the ground. */
  y?: number
}

export type LightKind = 'working' | 'ask' | 'review' | 'found' | 'resting'
export interface Light {
  x: number
  z: number
  /** Height it stands at; the ground's if left out. */
  y?: number
  kind: LightKind
  size?: number
  dim?: number
  selected?: boolean
}
export interface Current {
  /** x, z and height along the way. */
  points: [number, number, number][]
  /** 0 to 1. */
  weight: number
}

/** What a frame is drawn with. `uniforms` holds everything the shared shader source declares. */
export interface Frame {
  gl: Gl
  view: View
  sky: Daylight
  /** Seconds, for things that sway. It only runs while the standing half is being redrawn. */
  time: number
  uniforms: Uniforms
  land: Land
  /** Height of the ground, the sea being 0. */
  ground(x: number, z: number): number
}

/**
 * Something that stands on the land: buildings, trees. `draw` runs inside the standing half, with
 * depth on, after the ground. Build its programs with the source in shaders.ts (`COMMON` and
 * `LIT`), so it takes the same sun, shadow, haze and night as the ground under it.
 */
export interface Standing {
  /** What it is drawn with. */
  readonly programs: readonly Source[]
  /** What it has to work out once, before the first land. */
  ready?(gl: Gl): Steps
  /** New land: place yourself on it. Runs again each time the land grows finer. */
  settle(gl: Gl, land: Land, ground: (x: number, z: number) => number): void
  draw(frame: Frame): void
  /** Set when it has changed, so that the standing half is drawn again; the engine clears it. */
  dirty: boolean
  /** Anything it tells the ground's own shader, for this view. */
  shade?(view: View, gl: Gl): Uniforms
}

export interface View {
  eye: Vec3
  forward: Vec3
  right: Vec3
  up: Vec3
  /** World to clip, column by column. */
  matrix: Float32Array
  /** Cotangent of half the view's height, and width over height. */
  g: number
  aspect: number
  /** In layout pixels. */
  w: number
  h: number
  /** World units across a layout pixel, one unit from the eye. */
  px: number
}

/** A land and all that is worked out of it. */
export interface Shown extends Ground {
  season: Season
  /** Highest ground under every node of the quadtree, coarsest first. */
  tops: Float32Array[]
}

/** The buffers behind one size of picture. */
interface Screen {
  w: number
  h: number
  /** What the standing half is drawn into, several samples to a pixel. Only there while it is being redrawn. */
  samples: { f: WebGLFramebuffer; buffers: WebGLRenderbuffer[] } | null
  /** The moment the water poured into `still` stands at, or null while its hole is open. */
  poured: number | null
  /** The standing half, resolved, and its depth. */
  still: Target
  depth: WebGLRenderbuffer
  /** The whole scene before it is developed. */
  scene: Target
  blooms: Target[]
}

const CELLS = 32
/** Texels along a side of the map of firelight, and of the marked country. */
const LIT = 512
/** World units from a border at which its map has nothing more to say. */
const BORDER_REACH = 1.6
type Ground2 = { x: number; z: number }

/** How far inside a country every texel is, from its cells: 0 well outside, 255 well inside, its border at the middle. */
function borderOf({ x0, z0, size }: Land, own: Ground2[], others: Ground2[], cell: number): Uint8Array {
  const n = LIT,
    d = size / n,
    mine = new Float32Array(n * n),
    all = new Float32Array(n * n),
    reach = ceil((cell * 2.2) / d),
    soft = (cell * 0.62) ** 2
  const lay = (cells: Ground2[], ...into: Float32Array[]) => {
    for (const c of cells) {
      const px = (c.x - x0) / d - 0.5,
        pz = (c.z - z0) / d - 0.5
      for (let j = max(0, floor(pz - reach)); j <= min(n - 1, pz + reach); j++) {
        for (let i = max(0, floor(px - reach)); i <= min(n - 1, px + reach); i++) {
          const g = exp((-((i - px) ** 2 + (j - pz) ** 2) * d * d) / (2 * soft))
          for (const f of into) f[j * n + i] += g
        }
      }
    }
  }
  lay(own, mine, all)
  lay(others, all)
  for (let i = 0; i < n * n; i++) mine[i] = all[i] > 1e-4 ? mine[i] / all[i] : -1
  const o = new Uint8Array(n * n)
  for (let j = 0, i = 0; j < n; j++) {
    for (let k = 0; k < n; k++, i++) {
      const m = mine[i]
      if (m < 0) continue
      // the share of a country falls off steadily near its border, so its slope there tells the distance
      const next = (q: number, at: boolean) => (at && mine[q] >= 0 ? mine[q] : m)
      const slope = hypot(next(i + 1, k < n - 1) - next(i - 1, k > 0), next(i + n, j < n - 1) - next(i - n, j > 0)) / (2 * d)
      o[i] = 255 * (0.5 + 0.5 * clamp((m - 0.5) / max(slope, 0.05) / BORDER_REACH, -1, 1))
    }
  }
  return o
}
const KIND: Record<LightKind, number> = { working: 0, ask: 1, review: 2, found: 4, resting: 5 }
const FIRELIGHT: Record<LightKind, Vec3> = {
  working: [1, 0.46, 0.12],
  ask: [1, 0.16, 0.22],
  review: [0.28, 0.42, 0.75],
  found: [0.9, 0.62, 0.18],
  resting: [0.36, 0.48, 0.48],
}

export class Engine {
  readonly gl: Gl
  readonly standing: Standing[] = []
  eye: Eye = { x: 0, z: 0, dist: 120, pitch: 0.8, fov: 0.7 }
  hour = 15
  /** Day of the year. A land is raised for the day it is, and keeps it. */
  day = 172
  /** 0 to 1: how far the land is turned over to where notes sprawl. */
  sprawl = 0
  /** 0 to 1: how strongly the marked country stands out. See `mark`. */
  picked = 0
  /** 0 to 1: how strongly citations between countries show. */
  currents = 0
  /** 0 to 1: how fast water, cloud and leaves run. */
  flow = 1
  view: View | null = null
  readonly stats = { nodes: 0, stood: 0 }
  private shown: Shown | null = null
  private readonly noise: WebGLTexture
  private readonly grain: WebGLTexture
  private readonly baker: GroundBaker
  private readonly mesh: { vao: WebGLVertexArrayObject; nodes: WebGLBuffer; count: number }
  private lights: Light[] = []
  private lightData: Float32Array | null = null
  private lightMesh: { vao: WebGLVertexArrayObject; buffer: WebGLBuffer; count: number } | null = null
  private linkMesh: { vao: WebGLVertexArrayObject; buffer: WebGLBuffer; runs: [number, number][] } | null = null
  private lit: WebGLTexture | null = null
  private litDirty = true
  /** How far inside the marked country each texel of `lit` is, or null with none marked. */
  private inside: Uint8Array | null = null
  private shadow: Target | null = null
  /** The season, the hour and which light the shadows were thrown by. */
  private shadowFrom = ''
  private screens: Screen[] = []
  /** What the kept standing half was drawn from. */
  private stood = ''
  private standingTime = 0
  private waterTime = 0
  private lastTime = 0

  /** There is no graphics card here. */
  get soft(): boolean {
    return this.gl.soft
  }

  /** `small`: a phone, or any machine that should do less. */
  constructor(context: WebGL2RenderingContext, small: boolean) {
    const gl = (this.gl = new Gl(context, small))
    for (const source of [
      ['shadow', S.QUAD_VS, S.SHADOW_FS],
      ['ground', S.TERRAIN_VS, S.TERRAIN_FS],
      ['sea', S.SEA_VS, S.SEA_FS],
      ['sky', S.QUAD_VS, S.SKY_FS],
      ['water', S.QUAD_VS, S.WATER_FS],
      ['light', S.LIGHT_VS, S.LIGHT_FS],
      ['current', S.LINK_VS, S.LINK_FS],
      ['down', S.QUAD_VS, S.DOWN_FS],
      ['up', S.QUAD_VS, S.UP_FS],
      ['final', S.QUAD_VS, S.FINAL_FS],
    ] as const) {
      gl.program(source)
    }
    const noise = makeNoise(small ? 256 : 512)
    this.noise = gl.image(noise.n, noise.n, noise.value, { repeat: true })
    this.grain = gl.image(noise.n, noise.n, noise.grad, { repeat: true })
    this.baker = new GroundBaker(gl, this.noise)
    this.mesh = this.grid()
  }

  /** One square of ground, drawn once for each node of the quadtree that shows. */
  private grid(): Engine['mesh'] {
    const { gl } = this.gl,
      corners: number[] = [],
      ix: number[] = []
    for (let z = 0; z <= CELLS; z++) for (let x = 0; x <= CELLS; x++) corners.push(x, z)
    for (let z = 0; z < CELLS; z++) {
      for (let x = 0; x < CELLS; x++) {
        const a = z * (CELLS + 1) + x,
          b = a + 1,
          c = a + CELLS + 1,
          d = c + 1
        if ((x + z) & 1) ix.push(a, c, b, b, c, d)
        else ix.push(a, c, d, a, d, b)
      }
    }
    const vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(ix), gl.STATIC_DRAW)
    const nodes = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, nodes)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.bindVertexArray(null)
    return { vao, nodes, count: ix.length }
  }

  // ---- the land

  get land(): Land | null {
    return this.shown?.land ?? null
  }

  /** The season the land on show was drawn in. */
  get season(): Season | null {
    return this.shown?.season ?? null
  }

  /** Works out what every land needs. `wait` as for `Gl.compiled`. */
  *ready(wait = false): Steps {
    yield* this.gl.compiled(wait)
    this.baker.ready()
    yield
    for (const s of this.standing) if (s.ready) yield* s.ready(this.gl)
  }
  /** Works out all that is drawn of a land, step by step, while the last one shows. `wait` as for `GroundBaker.make`. */
  *raise(raised: Land, wait = false): Steps<Shown> {
    yield* this.ready(wait)
    const noon = daylight(12),
      season = seasonOf(this.day),
      made = yield* this.baker.make(raised, (land, height) => this.world([0, 50, 0], noon, 0, land, height, season), wait),
      { n, height } = made.land

    const levels = floor(log2(n / CELLS)),
      finest = 1 << levels,
      cell = n / finest
    let top = new Float32Array(finest * finest)
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const i = floor(y / cell) * finest + floor(x / cell),
          h = height[y * n + x]
        if (h > top[i]) top[i] = h
      }
      if (y % 128 === 127) yield
    }
    const tops = [top]
    for (let k = finest; k > 1; k >>= 1) {
      const h = k >> 1,
        o = new Float32Array(h * h)
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < h; x++) {
          const i = y * 2 * k + x * 2
          o[y * h + x] = max(top[i], top[i + 1], top[i + k], top[i + k + 1])
        }
      }
      tops.unshift(o)
      top = o
    }
    return { ...made, tops, season }
  }

  /** Show a land, in place of the one before. */
  setLand(land: Land): void {
    this.show(whole(this.raise(land)))
  }
  /** Show a land already raised. */
  show(raised: Shown): void {
    if (this.shown) this.forget(this.shown)
    this.shown = raised
    this.shadowFrom = ''
    this.litDirty = true
    this.stood = ''
    for (const s of this.standing) s.settle(this.gl, raised.land, this.ground)
    this.lightData = null
    this.setLights(this.lights)
  }
  /** Let go of a land that was raised. */
  forget(raised: Shown): void {
    this.baker.drop(raised)
  }

  /** Add something that stands on the land. */
  stand(s: Standing): void {
    this.standing.push(s)
    for (const source of s.programs) this.gl.program(source)
    if (this.shown) s.settle(this.gl, this.shown.land, this.ground)
    this.stood = ''
  }

  /** Height of the ground, or of the sea floor below 0. */
  heightAt(x: number, z: number): number {
    if (!this.shown) return 0
    const { n, height, size, x0, z0 } = this.shown.land
    const u = clamp(((x - x0) / size) * n - 0.5, 0, n - 1.001),
      v = clamp(((z - z0) / size) * n - 0.5, 0, n - 1.001)
    const i = floor(u),
      j = floor(v),
      f = u - i,
      g = v - j,
      k = j * n + i
    return mix(mix(height[k], height[k + 1], f), mix(height[k + n], height[k + n + 1], f), g)
  }
  /**
   * Height to stand at: the ground's as it is drawn close to, or the sea's. The drawn ground is
   * triangles between corners, up to a whole house away from the height map on a steep hill.
   * `stand` in shaders.ts is the same for what is laid on the ground there.
   */
  readonly ground = (x: number, z: number): number => {
    if (!this.shown) return 0
    const { size, x0, z0 } = this.shown.land,
      cell = size / (CELLS << (this.shown.tops.length - 1)),
      i = floor((x - x0) / cell),
      j = floor((z - z0) / cell),
      f = (x - x0) / cell - i,
      g = (z - z0) / cell - j,
      at = (p: number, q: number) => this.heightAt(x0 + (i + p) * cell, z0 + (j + q) * cell),
      b = at(1, 0),
      c = at(0, 1)
    let h: number
    if ((i + j) & 1) h = f + g < 1 ? at(0, 0) * (1 - f - g) + b * f + c * g : at(1, 1) * (f + g - 1) + c * (1 - f) + b * (1 - g)
    else h = g > f ? at(0, 0) * (1 - g) + c * (g - f) + at(1, 1) * f : at(0, 0) * (1 - f) + b * (f - g) + at(1, 1) * g
    return max(h, 0)
  }

  setLights(list: readonly Light[]): void {
    const { gl } = this.gl,
      f: number[] = []
    this.lights = [...list]
    for (const l of list) {
      const seed = abs(Math.sin(l.x * 12.9 + l.z * 78.2) * 437.5) % 1,
        y = l.y ?? this.ground(l.x, l.z),
        dim = l.dim ?? 1
      if (l.kind === 'ask') f.push(l.x, y, l.z, seed, 1, -1, dim, 0) // beam behind its core
      f.push(l.x, y, l.z, seed, KIND[l.kind], l.size ?? 1, dim, l.selected ? 1 : 0)
    }
    const next = new Float32Array(f)
    if (
      this.lightMesh &&
      this.lightData &&
      this.lightData.length === next.length &&
      this.lightData.every((v, i) => v === next[i])
    ) {
      return
    }
    this.lightData = next
    if (!this.lightMesh) {
      const vao = gl.createVertexArray(),
        buffer = gl.createBuffer()
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      for (const k of [0, 1]) {
        gl.enableVertexAttribArray(k)
        gl.vertexAttribPointer(k, 4, gl.FLOAT, false, 32, k * 16)
        gl.vertexAttribDivisor(k, 1)
      }
      gl.bindVertexArray(null)
      this.lightMesh = { vao, buffer, count: 0 }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lightMesh.buffer)
    gl.bufferData(gl.ARRAY_BUFFER, next, gl.DYNAMIC_DRAW)
    this.lightMesh.count = f.length / 8
    this.litDirty = true
    this.stood = ''
  }

  /**
   * Mark a country by the middles of its cells and of everyone else's, each `cell` wide: its
   * border is drawn on the ground, as strongly as `picked` says.
   */
  mark(own: Ground2[], others: Ground2[], cell: number): void {
    if (!this.shown) return
    this.inside = own.length ? borderOf(this.shown.land, own, others, cell) : null
    this.litDirty = true
    this.stood = ''
  }

  /**
   * The glow each light throws on the ground, in a small map. Square roots, to keep the faint
   * part. Its alpha says how far inside the marked country a place is.
   */
  private bakeLit(land: Land): void {
    const n = LIT,
      { size, x0, z0 } = land,
      d = size / n,
      a = new Float32Array(n * n * 3),
      o = new Uint8Array(n * n * 4)
    for (const l of this.lights) {
      const colour = FIRELIGHT[l.kind],
        r = l.kind === 'ask' ? 3 : 1.7
      const px = (l.x - x0) / d,
        pz = (l.z - z0) / d,
        reach = ceil((r * 2.4) / d)
      for (let j = max(0, floor(pz - reach)); j <= min(n - 1, pz + reach); j++) {
        for (let i = max(0, floor(px - reach)); i <= min(n - 1, px + reach); i++) {
          const q = (((i + 0.5 - px) ** 2 + (j + 0.5 - pz) ** 2) * d * d) / (r * r),
            g = exp(-q * 2.2) * 0.62 * (l.dim ?? 1)
          for (let k = 0; k < 3; k++) a[(j * n + i) * 3 + k] += colour[k] * g
        }
      }
    }
    for (let i = 0; i < n * n; i++) for (let k = 0; k < 3; k++) o[i * 4 + k] = min(255, sqrt(a[i * 3 + k]) * 255)
    for (let i = 0; i < n * n; i++) o[i * 4 + 3] = this.inside?.[i] ?? 255
    if (this.lit) this.gl.gl.deleteTexture(this.lit)
    this.lit = this.gl.image(n, n, o, { mips: false })
    this.litDirty = false
  }

  setCurrents(list: readonly Current[]): void {
    const { gl } = this.gl,
      f: number[] = [],
      runs: [number, number][] = []
    for (const { points: p, weight } of list) {
      const first = f.length / 7
      let along = 0
      p.forEach(([x, z, y], i) => {
        const a = p[max(0, i - 1)],
          b = p[min(p.length - 1, i + 1)],
          dx = b[0] - a[0],
          dz = b[1] - a[1],
          m = hypot(dx, dz) || 1
        if (i) along += hypot(x - a[0], z - a[1])
        for (let k = 0; k < 2; k++) f.push(x, z, -dz / m, dx / m, along, weight, y)
      })
      runs.push([first, p.length * 2])
    }
    if (!this.linkMesh) {
      const vao = gl.createVertexArray(),
        buffer = gl.createBuffer()
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 28, 0)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 28, 16)
      gl.bindVertexArray(null)
      this.linkMesh = { vao, buffer, runs }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.linkMesh.buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(f), gl.STATIC_DRAW)
    this.linkMesh.runs = runs
  }

  // ---- the eye

  /** Aim the eye for a page of `w` by `h` layout pixels. `project`, `pick` and `render` use the last aim. */
  aim(w: number, h: number): View {
    const { x, z, dist, pitch, fov, turn = 0 } = this.eye,
      st = Math.sin(turn),
      ct = Math.cos(turn),
      forward: Vec3 = [st * Math.cos(pitch), -Math.sin(pitch), -ct * Math.cos(pitch)]
    // The whole camera rides over the ground, so a finger holds its place whatever the height below it.
    const back = dist * Math.cos(pitch),
      over = dist * Math.sin(pitch),
      ex = x - st * back,
      ez = z + ct * back
    const lift = this.eye.y ?? max(this.groundUnder(x, z) * 0.8, this.ground(ex, ez) + 0.35 + dist * 0.02 - over)
    const eye: Vec3 = [ex, lift + over, ez]
    const right: Vec3 = [ct, 0, st],
      up = cross(right, forward)
    const near = clamp(dist * 0.02, 0.05, 3),
      far = 14000,
      g = 1 / Math.tan(fov / 2),
      aspect = w / h
    const V = [
      right[0],
      up[0],
      -forward[0],
      0,
      right[1],
      up[1],
      -forward[1],
      0,
      right[2],
      up[2],
      -forward[2],
      0,
      -dot(right, eye),
      -dot(up, eye),
      dot(forward, eye),
      1,
    ]
    const P = [g / aspect, 0, 0, 0, 0, g, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]
    const matrix = new Float32Array(16)
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        for (let k = 0; k < 4; k++) matrix[j * 4 + i] += P[k * 4 + i] * V[j * 4 + k]
      }
    }
    return (this.view = { eye, forward, right, up, matrix, g, aspect, w, h, px: 2 / (g * h) })
  }
  /** The ground the eye looks at, averaged so it does not bob over every ridge. */
  private groundUnder(x: number, z: number): number {
    const r = max(0.6, this.eye.dist * 0.03)
    let sum = 0
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) sum += this.ground(x + i * r, z + j * r)
    return sum / 9
  }
  /** Where a place shows on the page, and how far away it is, or null behind the eye. */
  project(x: number, y: number, z: number): { x: number; y: number; far: number } | null {
    const v = this.view
    if (!v) return null
    const m = v.matrix,
      far = m[3] * x + m[7] * y + m[11] * z + m[15]
    if (far <= 0.01) return null
    return {
      x: (((m[0] * x + m[4] * y + m[8] * z + m[12]) / far) * 0.5 + 0.5) * v.w,
      y: (0.5 - ((m[1] * x + m[5] * y + m[9] * z + m[13]) / far) * 0.5) * v.h,
      far,
    }
  }
  /** The place under a point of the page: ground, or sea at height 0. Null in the sky. */
  pick(sx: number, sy: number): { x: number; y: number; z: number } | null {
    const v = this.view
    if (!v) return null
    const a = (((sx / v.w) * 2 - 1) * v.aspect) / v.g,
      b = (1 - (sy / v.h) * 2) / v.g
    const d = unit([0, 1, 2].map((i) => v.forward[i] + v.right[i] * a + v.up[i] * b) as Vec3)
    const t = this.march(v.eye, d)
    return t === null ? null : { x: v.eye[0] + d[0] * t, y: v.eye[1] + d[1] * t, z: v.eye[2] + d[2] * t }
  }
  /** Whether ground stands between the eye and a place. */
  hidden(x: number, y: number, z: number): boolean {
    const v = this.view
    if (!v) return false
    const to: Vec3 = [x - v.eye[0], y - v.eye[1], z - v.eye[2]],
      far = hypot(...to),
      t = this.march(v.eye, unit(to), far)
    return t !== null && t < far * 0.97 - 0.25
  }
  /** How far along a ray the ground or the sea is. */
  private march(e: Vec3, d: Vec3, limit = 1200): number | null {
    const TOP = 6,
      below = (t: number) => e[1] + d[1] * t - this.ground(e[0] + d[0] * t, e[2] + d[2] * t)
    let t = 0
    if (e[1] > TOP) {
      if (d[1] >= 0) return null
      t = (e[1] - TOP) / -d[1]
    }
    for (let last = t; t < limit; ) {
      const gap = below(t)
      if (gap <= 0) {
        let a = last,
          b = t
        for (let k = 0; k < 8; k++) {
          const m = (a + b) / 2
          if (below(m) <= 0) b = m
          else a = m
        }
        return b
      }
      last = t
      t += max(0.05, gap * 0.45, t * 0.002)
    }
    return null
  }

  // ---- a frame

  private world(eye: Vec3, sky: Daylight, time: number, land = this.shown!.land, height = this.shown!.height, season = this.shown!.season): Uniforms {
    return {
      ...seasonUniforms(season, this.hour, sky.up),
      uLight: sky.light,
      uH: height,
      uWorld: [land.x0, land.z0, land.size, land.n],
      uEye: eye,
      uTime: time,
      uSunDir: sky.sunDir,
      uSunCol: sky.sun,
      uZenith: sky.zenith,
      uHorizon: sky.horizon,
      uGlow: sky.glow,
      uAmb: sky.amb,
      uNight: sky.night,
      uHaze: sky.haze,
    }
  }

  /** The squares of ground to draw, finer near the eye, nearest first. Each is x, z, size, level. */
  private nodes(split: number, view: View): Float32Array {
    const { land, tops } = this.shown!,
      { size, x0, z0 } = land,
      m = view.matrix,
      e = view.eye,
      last = tops.length - 1
    const out: [number, number, number, number, number][] = []
    const planes = (
      [
        [0, 1],
        [0, -1],
        [1, 1],
        [1, -1],
      ] as const
    ).map(([r, s]) => [0, 4, 8, 12].map((c) => m[c + 3] + s * m[c + r]))
    const walk = (level: number, i: number, j: number): void => {
      const s = size / (1 << level),
        x = x0 + i * s,
        z = z0 + j * s,
        top = tops[level][j * (1 << level) + i]
      if (top <= 0) return
      for (const p of planes) {
        if (p[0] * (p[0] > 0 ? x + s : x) + p[1] * (p[1] > 0 ? top : -0.3) + p[2] * (p[2] > 0 ? z + s : z) + p[3] < 0) return
      }
      const dx = max(x - e[0], 0, e[0] - x - s),
        dz = max(z - e[2], 0, e[2] - z - s),
        far = hypot(dx, e[1], dz)
      if (level < last && far < split * s) for (let k = 0; k < 4; k++) walk(level + 1, i * 2 + (k & 1), j * 2 + (k >> 1))
      else out.push([x, z, s, level, far])
    }
    walk(0, 0, 0)
    out.sort((a, b) => a[4] - b[4])
    const f = new Float32Array(out.length * 4)
    out.forEach((n, i) => f.set(n.slice(0, 4), i * 4))
    return f
  }

  /** Buffers for a picture of `w` by `h`. The last two sizes are kept: one for moving, one for rest. */
  private screen(w: number, h: number): Screen {
    const { gl } = this.gl,
      found = this.screens.find((s) => s.w === w && s.h === h)
    if (found) return found
    if (this.screens.length > 1) this.dropScreen(this.screens.shift()!)
    const { light, bloom } = this.gl,
      still = this.gl.target(w, h, light),
      depth = this.buffer(0, gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT, w, h)
    const scene = this.gl.target(w, h, light)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth)
    const blooms = Array.from({ length: 5 }, (_, i) => this.gl.target(max(2, w >> (i + 1)), max(2, h >> (i + 1)), bloom))
    const made: Screen = { w, h, samples: null, poured: null, still, depth, scene, blooms }
    this.screens.push(made)
    this.stood = ''
    return made
  }
  /** A buffer attached to the framebuffer that is bound. */
  private buffer(samples: number, format: number, at: number, w: number, h: number): WebGLRenderbuffer {
    const { gl } = this.gl,
      b = gl.createRenderbuffer()
    gl.bindRenderbuffer(gl.RENDERBUFFER, b)
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, w, h)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, at, gl.RENDERBUFFER, b)
    return b
  }
  private samplesOf(s: Screen): WebGLFramebuffer {
    if (s.samples) return s.samples.f
    const { gl } = this.gl,
      format = this.gl.light,
      can = gl.getInternalformatParameter(gl.RENDERBUFFER, format, gl.SAMPLES) as Int32Array | null
    const count = min(this.gl.soft ? 0 : this.gl.small ? 2 : 4, can?.[0] ?? 0),
      f = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, f)
    const buffers = [
      this.buffer(count, format, gl.COLOR_ATTACHMENT0, s.w, s.h),
      this.buffer(count, gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT, s.w, s.h),
    ]
    s.samples = { f, buffers }
    return f
  }
  /** The samples are the largest buffers there are, and a standing half that is kept has no use for them. */
  private dropSamples(s: Screen): void {
    if (!s.samples) return
    for (const b of s.samples.buffers) this.gl.gl.deleteRenderbuffer(b)
    this.gl.gl.deleteFramebuffer(s.samples.f)
    s.samples = null
  }
  private dropScreen(s: Screen): void {
    const { gl } = this.gl
    this.dropSamples(s)
    gl.deleteRenderbuffer(s.depth)
    for (const t of [s.still, s.scene, ...s.blooms]) this.gl.drop(t)
  }

  /**
   * Draw a frame for a page of `w` by `h` layout pixels onto a canvas of `bw` by `bh`. `scale`
   * draws the scene smaller than the canvas, for speed; `time` is in seconds.
   */
  render(time: number, w: number, h: number, bw = w, bh = h, scale = 1): void {
    if (!this.shown) return
    const { gl } = this.gl,
      { land, season } = this.shown
    const screen = this.screen(max(2, round(bw * scale)), max(2, round(bh * scale)))
    const view = this.aim(w, h),
      sky = daylight(this.hour, season.sun, latitude(this.eye.z))
    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.CULL_FACE)
    if (this.litDirty || !this.lit) this.bakeLit(land)
    // every place has the sun of its own latitude, so where the eye is does not matter
    const thrown = [season.day, sky.up ? this.hour : 'moon'].join()
    if (!this.shadow || this.shadowFrom !== thrown) {
      const n = min(land.n * 2, this.gl.small ? 1024 : 2048)
      this.shadow = this.gl.target(n, n, gl.R8, this.shadow)
      this.gl.pass(this.shadow.f, 'shadow', this.world(view.eye, sky, 0), n, n)
      this.shadowFrom = thrown
    }

    const e = this.eye,
      from = [screen.w, screen.h, w, h, e.x, e.z, e.dist, e.pitch, e.turn, e.y, this.hour, this.sprawl, this.picked].join()
    const passed = clamp(time - this.lastTime, 0, 0.1) * this.flow
    this.lastTime = time
    this.waterTime += passed
    const spilt = screen.poured !== null && screen.poured !== this.waterTime,
      redraw = spilt || from !== this.stood || this.standing.some((s) => s.dirty)
    // clouds and leaves move only while the standing half is redrawn often enough to show it
    if (redraw) this.standingTime += passed
    const lit: Uniforms = {
      ...this.world(view.eye, sky, this.standingTime),
      uN: this.shown.normal,
      uAO: this.shown.sky,
      uSh: this.shadow.t,
      uC2: this.shown.relief,
      uAlb: this.shown.colour,
      uMat: this.shown.matter,
      uRk: this.baker.rock!,
      uTree: [0, 0],
      uNo: this.noise,
      uNg: this.grain,
      uLit: this.lit!,
      uLens: this.sprawl,
      uPicked: this.picked,
      uVP: view.matrix,
      uPix: (view.px * h) / screen.h,
      uRx: view.right.map((a) => (a * view.aspect) / view.g),
      uRy: view.up.map((a) => a / view.g),
      uRz: view.forward,
    }
    for (const s of this.standing) Object.assign(lit, s.shade?.(view, this.gl))
    if (redraw) {
      this.drawStanding(screen, view, sky, lit)
      this.stood = from
      for (const s of this.standing) s.dirty = false
      screen.poured = null
    } else if (this.gl.small) for (const s of this.screens) this.dropSamples(s)

    // the living half
    const pour = () =>
      this.gl.pass(screen.scene.f, 'water', { ...lit, uTime: this.waterTime, uStill: screen.still.t }, screen.w, screen.h)
    if (!redraw && !passed && screen.poured === null) {
      // the water stands still: keep it with the ground, and from now on this pass only copies
      pour()
      const { still, scene } = screen
      screen.still = scene
      screen.scene = still
      screen.poured = this.waterTime
    }
    pour()
    const live = { ...lit, uTime: time }
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(false)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    const uPx = [view.px, h]
    if (this.linkMesh?.runs.length && this.currents > 0.01) {
      this.gl.use('current', { ...live, uPx, uAlpha: this.currents })
      gl.bindVertexArray(this.linkMesh.vao)
      for (const [first, count] of this.linkMesh.runs) gl.drawArrays(gl.TRIANGLE_STRIP, first, count)
    }
    if (this.lightMesh?.count) {
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      this.gl.use('light', { ...live, uPx, uRight: view.right, uUp: view.up })
      gl.bindVertexArray(this.lightMesh.vao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.lightMesh.count)
    }
    gl.disable(gl.DEPTH_TEST)
    gl.depthMask(true)
    this.develop(screen, sky, time)
  }

  /** Draw the standing half, smooth its edges and keep it with its depth. */
  private drawStanding(screen: Screen, view: View, sky: Daylight, lit: Uniforms): void {
    const { gl } = this.gl,
      { w, h } = screen,
      { land, tops } = this.shown!
    const samples = this.samplesOf(screen)
    gl.bindFramebuffer(gl.FRAMEBUFFER, samples)
    gl.viewport(0, 0, w, h)
    gl.depthMask(true)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    // where the eye looks along the ground, or across its squares corner on, it sees more of them: a phone draws them coarser
    const { pitch, turn = 0 } = this.eye,
      crowd = this.gl.small ? 0.24 * Math.sin(2 * turn) ** 2 + 1.3 * max(0, 0.34 - pitch) : 0
    const split = (this.gl.soft ? 2.4 : this.gl.small ? 3.3 : 4.6) * (1 - crowd),
      nodes = this.nodes(split, view)
    this.stats.nodes = nodes.length / 4
    this.stats.stood++
    if (nodes.length) {
      this.gl.use('ground', { ...lit, uLod: [split, tops.length - 1] })
      gl.bindVertexArray(this.mesh.vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.nodes)
      gl.bufferData(gl.ARRAY_BUFFER, nodes, gl.DYNAMIC_DRAW)
      gl.drawElementsInstanced(gl.TRIANGLES, this.mesh.count, gl.UNSIGNED_SHORT, 0, nodes.length / 4)
    }
    const frame: Frame = { gl: this.gl, view, sky, time: this.standingTime, uniforms: lit, land, ground: this.ground }
    for (const s of this.standing) s.draw(frame)
    // the sea leaves a hole, which the living half fills
    this.gl.use('sea', lit)
    this.gl.triangle()
    this.gl.use('sky', lit)
    this.gl.triangle()
    gl.disable(gl.DEPTH_TEST)
    gl.bindVertexArray(null)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, samples)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, screen.still.f)
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT, gl.NEAREST)
    // a phone's GPU works in its own small memory: this spares it writing the samples out
    gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT])
  }

  /** Bloom, exposure and film, onto the page. */
  private develop(screen: Screen, sky: Daylight, time: number): void {
    const { gl } = this.gl,
      { scene, blooms } = screen
    gl.disable(gl.BLEND)
    blooms.forEach((b, i) => {
      const from = i ? blooms[i - 1] : scene
      this.gl.pass(b.f, 'down', { uT: from.t, uK: [1 / from.w, 1 / from.h, i ? 0 : 1.15 / sky.exposure] }, b.w, b.h)
    })
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    for (let i = blooms.length - 2; i >= 0; i--) {
      const from = blooms[i + 1],
        to = blooms[i]
      this.gl.pass(to.f, 'up', { uT: from.t, uK: [1 / from.w, 1 / from.h, 0.8] }, to.w, to.h)
    }
    gl.disable(gl.BLEND)
    this.gl.pass(
      null,
      'final',
      { uT: scene.t, uB: blooms[0].t, uG: [sky.exposure, 0.18, 0.55, time % 10] },
      gl.drawingBufferWidth,
      gl.drawingBufferHeight,
    )
    gl.bindVertexArray(null)
  }

  /** Let the context go. */
  dispose(): void {
    for (const s of this.screens) this.dropScreen(s)
    this.screens = []
    this.gl.gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}
