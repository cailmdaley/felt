import { describe, expect, it } from 'vitest'
import { pitchOf } from '../tableCamera'
import { CountingGl, textureReads } from './countingGl'
import { Engine, type Eye, type Shown } from './engine'
import { Forest } from './forest'
import { MOVING_PIXELS, Pace } from './pace'
import { Paths } from './paths'
import { planTowns, type Dweller } from './plan'
import { raise, type LandSource } from './raise'
import { TERRAIN_FS, WATER_FS } from './shaders'
import { Towns } from './towns'

// What the map may cost on a phone. It is a page people leave open in their hand, so heat and
// memory count as much as frames do. A change that breaks a limit here has to save elsewhere.
const PHONE = { w: 390, h: 844, bw: 780, bh: 1688 }
const LIMIT = {
  /** While the eye travels, the whole scene: ground, all that stands on it, water and lights. */
  triangles: 180_000,
  draws: 30,
  /** Of the canvas: every pass of a frame together, small ones too. */
  passes: 3.2,
  /** The passes of a resting map whose lights breathe. */
  breath: 3.2,
  megabytes: 90,
  /** Working out the finest land: millions of pixels, and the most memory held on the way. */
  landing: 20,
  changing: 160,
  peak: 130,
  /** Texture reads of one pixel. What changes slowly is read at the corners of the ground instead, a tenth as often. */
  groundReads: 30,
  waterReads: 26,
}

function world(): LandSource {
  const x: number[] = [],
    z: number[] = []
  for (let i = -30; i <= 30; i++) {
    for (let j = -30; j <= 30; j++) {
      const a = i * 2 + (j & 1),
        b = j * 1.75
      if (Math.hypot(a / 56, b / 46) < 1 + 0.2 * Math.sin(Math.atan2(b, a) * 3)) x.push(a), z.push(b)
    }
  }
  const all = (f: (i: number) => number) => Float32Array.from(x, (_, i) => f(i))
  const at = { x: Float32Array.from(x), z: Float32Array.from(z) }
  return {
    size: 157, x0: -78.5, z0: -78.5,
    note: { ...at, cited: all((i) => (i % 7 ? 0 : 5)), fresh: all((i) => (i % 10) / 10), flag: all(() => 0) },
    tile: { ...at, tone: all(() => 0.5) },
  }
}

const gl = new CountingGl(PHONE.bw, PHONE.bh),
  engine = new Engine(gl.context, true),
  pace = new Pace('small')
const source = world(),
  { x, z, cited } = source.note
// every note lives in one of some sixty folders, each the notes of one stretch of the land
const people: Dweller[] = Array.from(x, (at, i) => {
  const folder = `home/${Math.floor((at + 80) / 18)}-${Math.floor((z[i] + 80) / 18)}`
  const state = i % 41 === 0 ? 'working' : i % 67 === 0 ? 'ask' : i % 3 ? 'open' : 'closed'
  return { id: `${folder}/${i}`, root: 'home', x: at, z: z[i], cited: cited[i], fresh: (i % 10) / 10, state }
})
const towns = new Towns()
engine.stand(new Forest())
engine.stand(towns)
engine.setLights(Array.from({ length: 40 }, (_, i) => ({ x: i - 20, z: i % 9, kind: i % 9 ? 'review' : 'ask' })))
const eye = (dist: number): Eye => ({ x: 0, z: 0, dist, pitch: 0.34 + 0.46 * Math.min(1, dist / 150), fov: 0.8 })
const canvas = PHONE.bw * PHONE.bh
let clock = 0
const draw = (scale: number, flow: number) =>
  gl.measure(() => {
    engine.flow = flow
    engine.render((clock += 0.016), PHONE.w, PHONE.h, PHONE.bw, PHONE.bh, scale)
  })
const moving = pace.scale(PHONE.bw, PHONE.bh)
// the finest land arrives under a map that is already drawn, as it does on a phone
const lands = [...raise(source, 1024)].filter((land) => land !== undefined),
  finest = lands.pop()!
for (const land of lands) engine.setLand(land)
towns.populate(planTowns(people, finest), people)
engine.eye = eye(60)
draw(moving, 1)
draw(1, 0)
draw(1, 0)
const landing = gl.measure(() => engine.setLand(finest)).pixels
const { peak } = gl

describe('what the map costs a phone', () => {
  for (const dist of [180, 60, 18, 7]) {
    it(`keeps a moving frame small from ${dist} away`, () => {
      engine.eye = eye(dist)
      draw(moving, 1)
      engine.eye = { ...eye(dist), x: 0.1 }
      const work = draw(moving, 1)
      expect(work.triangles).toBeLessThan(LIMIT.triangles)
      expect(work.draws).toBeLessThanOrEqual(LIMIT.draws)
      expect(work.pixels / canvas).toBeLessThan(LIMIT.passes)
      expect(canvas * moving ** 2).toBeLessThanOrEqual(MOVING_PIXELS.small * 1.001)
    })
  }
  // Two fingers turn the eye any way, lay it nearly flat along the ground, or raise it straight above.
  for (const tilt of [-1, 0, 1]) {
    for (const turn of [0, 0.8, 1.6, 2.4, 4]) {
      it(`keeps a moving frame small when turned by ${turn} and tilted by ${tilt}`, () => {
        for (const dist of [180, 60, 30, 18, 9, 5]) {
          const at = { ...eye(dist), pitch: pitchOf({ dist, tilt }), turn }
          // a hand gives the towns a few frames to fit their share; here the eye jumps
          let work = draw(moving, 1)
          for (let i = 0; i < 4; i++) {
            engine.eye = { ...at, x: i / 10 }
            work = draw(moving, 1)
          }
          expect(work.triangles).toBeLessThan(LIMIT.triangles)
          expect(work.draws).toBeLessThanOrEqual(LIMIT.draws)
          expect(work.pixels / canvas).toBeLessThan(LIMIT.passes)
        }
      })
    }
  }
  it('raises the finest land in many short steps, and shows it in one', () => {
    const steps = engine.raise(finest, true),
      before = engine.land
    let count = 0,
      step = steps.next()
    for (; !step.done; step = steps.next()) count++
    expect(count).toBeGreaterThan(40)
    expect(engine.land).toBe(before)
    // nothing is left to bake
    expect(gl.measure(() => engine.show(step.value as Shown)).pixels).toBe(0)
    // one finest land over another, when the notes have changed what grows
    expect(gl.peak / 1e6).toBeLessThan(LIMIT.changing)
  })
  it('draws the land while its woods are still being cut', () => {
    const early = new Engine(new CountingGl(PHONE.bw, PHONE.bh).context, true)
    early.stand(new Forest(() => {}))
    early.setLand(lands[0])
    early.eye = eye(60)
    expect(() => early.render(0, PHONE.w, PHONE.h, PHONE.bw, PHONE.bh)).not.toThrow()
    expect(early.stats.nodes).toBeGreaterThan(0)
  })
  it('keeps the ground while nothing but water moves', () => {
    engine.eye = eye(60)
    draw(1, 1)
    const { stood } = engine.stats
    expect(draw(1, 1).triangles).toBeLessThan(200)
    expect(engine.stats.stood).toBe(stood)
  })
  it('draws only lights over a kept picture at rest', () => {
    engine.eye = eye(60)
    draw(1, 1)
    draw(1, 0)
    draw(1, 0)
    expect(draw(1, 0).pixels / canvas).toBeLessThan(LIMIT.breath)
  })
  it('opens the water again when the eye or the water moves', () => {
    const { stood } = engine.stats
    draw(1, 1)
    expect(engine.stats.stood).toBe(stood + 1)
  })
  it('raises the finest land in a few frames of work', () => {
    expect(landing / 1e6).toBeLessThan(LIMIT.landing)
    expect(peak / 1e6).toBeLessThan(LIMIT.peak)
  })
  it('holds little memory at rest', () => {
    engine.eye = { ...eye(60), x: 1 }
    draw(moving, 1)
    draw(1, 0)
    draw(1, 0)
    expect(gl.bytes / 1e6).toBeLessThan(LIMIT.megabytes)
  })
  it('reads few textures for a pixel of ground or water', () => {
    expect(textureReads(TERRAIN_FS)).toBeLessThanOrEqual(LIMIT.groundReads)
    expect(textureReads(WATER_FS)).toBeLessThanOrEqual(LIMIT.waterReads)
  })
  it('draws ways on the ground in one call over a kept picture, and none at no cost', () => {
    const paths = new Paths()
    engine.eye = eye(60)
    const before = draw(1, 1).draws
    engine.stand(paths)
    draw(1, 1)
    draw(1, 0)
    draw(1, 0)
    const { stood } = engine.stats
    expect(draw(1, 0).draws).toBeLessThanOrEqual(before)
    // forty ways up a mountain
    paths.lay(Array.from({ length: 40 }, (_, k) => ({ xz: Array.from({ length: 200 }, (_, i) => (i % 2 ? k / 4 : i / 20)), sea: Array(100).fill(false), along: 0, worn: 0.5, lit: 0.6, hue: 0 })))
    paths.grow(1)
    engine.eye = { ...eye(60), x: 2 }
    const work = draw(moving, 1)
    expect(work.triangles).toBeLessThan(LIMIT.triangles)
    expect(work.draws).toBeLessThanOrEqual(LIMIT.draws)
    draw(1, 0)
    draw(1, 0)
    const rest = engine.stats.stood
    draw(1, 0)
    expect(engine.stats.stood).toBe(rest)
    expect(rest).toBeGreaterThan(stood)
  })
})
