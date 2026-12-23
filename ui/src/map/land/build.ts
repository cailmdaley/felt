// What each building is made of. Everything people built is put together from two parts: a block
// under a roof (gabled, hipped or flat) and a drum under a cone or a dome. A cottage is a block and
// a chimney; a church a nave, a tower and a spire. What a building is for is said here, and is the
// same everywhere: a kiln smokes, a lighthouse shines. How its walls and roofs are made is said by
// the country's way of building (styles.ts). The parts are instances of two small meshes, so
// a whole country of them is a few draws. All of it is worked out once, when the land is settled.
import type { Dweller, Place } from './plan.js'
import { STYLES, type Mason } from './styles.js'
import { ROOF, SPAN, WALL } from './townshade.js'

const { min, max, cos, sin, PI, round } = Math
/** Most the corner of an eave sweeps up, world units. */
const SWEEP = 0.02
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v)

/** Bytes of one part. */
export const PART_BYTES = 32

export interface Parts {
  /** 32 bytes each: see `write`. */
  bytes: Uint8Array
  /** Longest side of each, world units, by which small parts are left out from afar. */
  span: Float32Array
  /** Which place each belongs to. */
  place: Int32Array
  /** 1 for a drum. */
  drum: Uint8Array
  count: number
}

/** Collects parts. */
export class Yard {
  private bytes = new ArrayBuffer(PART_BYTES * 4096)
  private f = new Float32Array(this.bytes)
  private h = new Uint16Array(this.bytes)
  private b = new Uint8Array(this.bytes)
  private span: number[] = []
  private place: number[] = []
  private drum: number[] = []
  count = 0
  write(
    place: number,
    drum: boolean,
    x: number,
    y: number,
    z: number,
    turn: number,
    d: readonly number[],
    sink: number,
    a: readonly number[],
    b: readonly number[],
  ): void {
    if ((this.count + 1) * PART_BYTES > this.bytes.byteLength) {
      const old = this.b
      this.bytes = new ArrayBuffer(this.bytes.byteLength * 2)
      this.f = new Float32Array(this.bytes)
      this.h = new Uint16Array(this.bytes)
      this.b = new Uint8Array(this.bytes)
      this.b.set(old)
    }
    const i = this.count++,
      { f, h, b: u } = this
    f[i * 8] = x
    f[i * 8 + 1] = y
    f[i * 8 + 2] = z
    for (let k = 0; k < 4; k++) h[i * 16 + 6 + k] = clamp(d[k] / SPAN, 0, 1) * 65535
    h[i * 16 + 10] = (((turn / (2 * PI)) % 1) + 1) * 65535 // wraps, as a turn does
    h[i * 16 + 11] = clamp(sink * 2, 0, 1) * 65535
    for (let k = 0; k < 4; k++) u[i * 32 + 24 + k] = clamp(round(a[k]), 0, 255)
    for (let k = 0; k < 4; k++) u[i * 32 + 28 + k] = clamp(round(b[k] * 255), 0, 255)
    this.span.push(max(d[0], d[1], d[2] + d[3]))
    this.place.push(place)
    this.drum.push(drum ? 1 : 0)
  }
  done(): Parts {
    return {
      bytes: new Uint8Array(this.bytes, 0, this.count * PART_BYTES),
      span: Float32Array.from(this.span),
      place: Int32Array.from(this.place),
      drum: Uint8Array.from(this.drum),
      count: this.count,
    }
  }
}

/** Where a building ended up: for labels, lights and touches. */
export interface Stood {
  x: number
  /** Its floor, and the top of its roof. */
  y: number
  z: number
  top: number
  /** Half its width. */
  r: number
  /** What its roof is made of. */
  roof: number
}

/** The ground a building stands on. */
export interface Setting {
  ground(x: number, z: number): number
  steep(x: number, z: number): number
  /** 0 to 1 at a place: how green the land is. */
  lush(x: number, z: number): number
}

/** Put up one place, and say where it stands. */
export function raise(index: number, p: Place, n: Dweller, land: Setting, yard: Yard): Stood {
  const S = p.size,
    c = cos(p.turn),
    s = sin(p.turn),
    roll = (k: number) => {
      const v = sin(p.seed * 9871.3 + k * 127.1) * 43758.5453
      return v - Math.floor(v)
    }
  // it stands level on the highest ground under it, on footings that reach the lowest
  const base = land.ground(p.x, p.z)
  let floor = base,
    low = base,
    top = 0,
    far = 0
  const reach =
    ({ church: 0.05, abbey: 0.085, keep: 0.075, hall: 0.045, manor: 0.045, kiln: 0.03, house: 0.026 } as Record<string, number>)[
      p.form
    ] ?? 0.02
  for (let k = 0; k < 4; k++) {
    const a = p.turn + PI / 4 + (k * PI) / 2,
      y = land.ground(p.x + cos(a) * reach * S, p.z + sin(a) * reach * S)
    floor = max(floor, y)
    low = min(low, y)
  }
  floor = low + (floor - low) * 0.72 + 0.001
  const sink = floor - low + 0.02,
    lit = n.fresh > 0.08 ? 0.12 + 0.75 * n.fresh : 0,
    worn = clamp(1 - n.fresh * 2.4, 0, 1)
  let glow = lit
  /** x is along the front, z towards the street, y up from the floor. */
  const add = (
    drum: boolean,
    x: number,
    y: number,
    z: number,
    d: readonly [number, number, number, number],
    o: { hip?: number; over?: number; wall: number; roof: number; turn?: number; bend?: number },
  ): void => {
    yard.write(
      index,
      drum,
      p.x + (s * x + c * z) * S,
      floor + y * S,
      p.z + (-c * x + s * z) * S,
      p.turn + (o.turn ?? 0),
      [d[0] * S, d[1] * S, d[2] * S, d[3] * S],
      y > 0.001 ? 0 : sink,
      [(o.hip ?? 0) * 255, ((o.over ?? 0) * S * 255) / 0.05, o.wall, o.roof],
      [p.seed, glow, worn, o.bend ?? 0],
    )
    top = max(top, y + d[2] + d[3])
    far = max(far, Math.abs(x) + d[0] / 2, Math.abs(z) + d[1] / 2)
  }
  const block: Mason['block'] = (x, z, L, W, H, R, wall, roof, { sweep = 0, y = 0, ...o } = {}) =>
    add(false, x, y, z, [L, W, H, R], { over: 0.005, ...o, wall, roof, bend: (sweep * S) / SWEEP })
  const drum: Mason['drum'] = (x, z, r0, r1, H, R, wall, roof, { y = 0, over = 0.003, dome = false } = {}) =>
    add(true, x, y, z, [r0 * 2, r1 * 2, H, R], { over, wall, roof, bend: +dome })

  const mason: Mason = {
    block,
    drum,
    roll,
    high: base > 1.05 || land.steep(p.x, p.z) > 0.36,
    lush: land.lush(p.x, p.z),
    coast: base < 0.24,
    cited: n.cited,
    town: p.town,
  }
  const style = STYLES[p.culture](mason)

  switch (p.form) {
    case 'house':
      style.house()
      break
    case 'shell':
      block(0, 0, 0.05, 0.036, 0.014 + 0.007 * roll(1), 0, style.rough, ROOF.open, { over: 0 })
      block(0.0215, 0, 0.0065, 0.034, 0.02, 0.011 * roll(2), style.rough, ROOF.stone, { over: 0, turn: 0 })
      if (roll(3) < 0.5) block(-0.036, -0.01, 0.02, 0.018, 0.007, 0, style.rough, ROOF.open, { over: 0 })
      break
    case 'church':
      style.church(S > 1.75)
      break
    case 'abbey': {
      const w = style.fine
      style.wing(0, -0.052, 0.15, 0.036, 0.055, 0.032, w)
      style.tower(-0.055, -0.052, 0.034, 0.115, w)
      style.turret(0.08, -0.052, 0.018, 0.045, w)
      style.wing(0, 0.05, 0.13, 0.026, 0.034, 0.016, w)
      style.wing(-0.056, 0, 0.09, 0.026, 0.034, 0.016, w, PI / 2)
      style.wing(0.056, 0, 0.09, 0.026, 0.034, 0.016, w, PI / 2)
      drum(0, 0, 0.007, 0.007, 0.006, 0.01, w, ROOF.lead)
      block(0, 0.004, 0.17, 0.15, 0.0035, 0, WALL.stone, ROOF.stone, { over: 0 })
      break
    }
    case 'stone':
      block(0, 0, 0.0135, 0.0085, 0.03, 0.007, WALL.rock, ROOF.stone, { hip: 0.9, over: 0 })
      for (let k = 0; k < 5; k++)
        block(
          0.026 * cos(k * 1.257 + 0.6),
          0.026 * sin(k * 1.257 + 0.6),
          0.006,
          0.0048,
          0.006 + 0.004 * roll(k),
          0.002,
          WALL.rock,
          ROOF.stone,
          { hip: 0.9, over: 0, turn: k * 1.257 },
        )
      break
    case 'manor': {
      const w = roll(1) < 0.5 ? style.fine : style.plain
      style.wing(0, 0, 0.09, 0.04, 0.05, 0.024, w, 0, 0.9)
      for (const x of [-1, 1]) style.wing(x * 0.045, 0.006, 0.06, 0.03, 0.05, 0.02, w, PI / 2, 0.9)
      style.turret(0.022, -0.024, 0.011, 0.075, w)
      if (style.hearths) for (const x of [-1, 1]) style.chimney(x * 0.02, 0.002, 0.082)
      block(0, 0.062, 0.12, 0.003, 0.008, 0, style.rough, ROOF.stone, { over: 0 })
      break
    }
    case 'frame': {
      // raised, not yet walled
      const T = 0.0034
      for (const x of [-0.03, 0, 0.03]) {
        for (const z of [-0.019, 0.019]) block(x, z, T, T, 0.03, 0, WALL.beam, ROOF.stone, { over: 0 })
        block(x, 0, T, 0.041, 0.0034, 0, WALL.beam, ROOF.stone, { over: 0, y: 0.03 })
        block(x, 0, T, T, 0.019, 0, WALL.beam, ROOF.stone, { over: 0, y: 0.033 })
      }
      for (const z of [-0.019, 0.019]) block(0, z, 0.064, T, 0.0034, 0, WALL.beam, ROOF.stone, { over: 0, y: 0.03 })
      block(0, 0, 0.066, T, 0.0034, 0, WALL.beam, ROOF.stone, { over: 0, y: 0.05 })
      block(0, 0, 0.066, 0.043, 0.004, 0, style.rough, ROOF.stone, { over: 0 })
      block(0.05, 0.012, 0.012, 0.024, 0.007, 0, WALL.beam, ROOF.shingle, { over: 0 })
      break
    }
    case 'kiln':
      // the same in every country, so that its smoke is known for what it is
      glow = 1
      drum(-0.022, 0, 0.026, 0.0125, 0.072, 0, WALL.brick, ROOF.lead, { over: 0 })
      drum(-0.022, 0, 0.0125, 0.0105, 0.024, 0.0012, WALL.brick, ROOF.fire, { y: 0.072, over: 0 })
      block(-0.022, 0.024, 0.012, 0.007, 0.012, 0, WALL.fire, ROOF.fire, { over: 0 })
      style.wing(0.034, 0, 0.056, 0.042, 0.027, 0.02, style.plain)
      block(0.034, 0.034, 0.03, 0.018, 0.007, 0.006, WALL.log, ROOF.shingle, { over: 0 })
      break
    case 'beacon':
      // so is the lighthouse: only its keeper's house is the country's own
      glow = 1
      drum(0, 0, 0.0175, 0.0115, 0.125, 0, WALL.white, ROOF.stone, { over: 0.001 })
      drum(0, 0, 0.016, 0.016, 0.003, 0, WALL.stone, ROOF.stone, { y: 0.125, over: 0 })
      drum(0, 0, 0.0085, 0.0085, 0.017, 0, WALL.fire, ROOF.fire, { y: 0.128, over: 0 })
      drum(0, 0, 0.0105, 0.0105, 0.001, 0.013, WALL.stone, ROOF.lead, { y: 0.145, over: 0.001 })
      style.wing(0.036, 0.004, 0.036, 0.027, 0.02, 0.014, style.plain)
      block(0, 0, 0.05, 0.044, 0.005, 0, WALL.stone, ROOF.stone, { over: 0 })
      break
    case 'hall': {
      // columns on every side
      glow = max(lit, 0.7)
      const w = style.fine,
        post = style.post
      for (const [k, d] of [0, 1, 2].entries())
        block(0, 0, 0.1 - d * 0.007, 0.07 - d * 0.007, 0.0035, 0, style.step, ROOF.stone, { over: 0, y: k * 0.0035 })
      block(0, -0.006, 0.066, 0.036, 0.042, 0, w, ROOF.stone, { over: 0.001, y: 0.0105 })
      for (let k = 0; k < 6; k++)
        drum(-0.0375 + k * 0.015, 0.0265, 0.0033, 0.0028, 0.042, 0, post, ROOF.stone, { y: 0.0105, over: 0 })
      for (const x of [-1, 1])
        for (let k = 0; k < 3; k++)
          drum(x * 0.0375, 0.0115 - k * 0.016, 0.0033, 0.0028, 0.042, 0, post, ROOF.stone, { y: 0.0105, over: 0 })
      style.canopy()
      break
    }
    case 'keep': {
      const w = style.fort,
        a = 0.066
      for (const k of [0, 1, 2, 3]) {
        const t = (k * PI) / 2
        block(a * sin(t), a * cos(t), a * 2, 0.011, 0.036, 0, w, ROOF.stone, { over: 0, turn: k * (PI / 2) })
        for (let q = -3; q <= 3; q++)
          block(a * sin(t) + q * 0.017 * cos(t), a * cos(t) - q * 0.017 * sin(t), 0.008, 0.011, 0.007, 0, w, ROOF.stone, {
            over: 0,
            turn: k * (PI / 2),
            y: 0.036,
          })
        style.turret(a * (sin(t) + cos(t)), a * (cos(t) - sin(t)), 0.0178, 0.056, w)
      }
      style.tower(0, -0.014, 0.046, 0.105, w)
      style.wing(0.026, 0.03, 0.05, 0.026, 0.026, 0.018, w)
      block(0, a, 0.026, 0.02, 0.05, 0, w, ROOF.stone, { over: 0.002 })
      break
    }
    case 'ruin':
      block(0, 0, 0.056, 0.04, 0.004 + 0.004 * roll(1), 0, style.rough, ROOF.open, { over: 0 })
      block(-0.0265, 0.003, 0.006, 0.03, 0.022 * roll(2) + 0.006, 0.008, style.rough, ROOF.stone, { over: 0 })
      block(0.012, -0.018, 0.02, 0.006, 0.012, 0.005, style.rough, ROOF.stone, { over: 0 })
      break
    case 'field':
      break
  }
  return { x: p.x, y: floor, z: p.z, top: floor + top * S, r: far * S, roof: style.roof }
}
