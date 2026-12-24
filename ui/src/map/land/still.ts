// A small still of the land from straight above, for a surface with no
// graphics card: what the shaders paint for every pixel, worked out once a
// cell with the detail a cell can hold. Earth, sea, season and daylight are
// theirs (`earth.ts`, `season.ts`, `daylight.ts`).
import { latitude } from './climate.js'
import { daylight, type Vec3 } from './daylight.js'
import { EARTH } from './earth.js'
import { makeNoise, type Noise } from './noise.js'
import type { Land } from './raise.js'
import { air, LOW, sunAt, type Season } from './season.js'

const { min, max, floor, hypot, exp, pow, abs, sqrt } = Math
const RAD = Math.PI / 180

/** The window on the world: its top left corner, and how much of the world a cell spans. */
export interface StillView { x: number; z: number; cell: number; columns: number; rows: number }
export interface StillLight {
  /** The hour at the place, 0 to 24. */
  hour: number
  season: Season
}

const ramp = (a: number, b: number, v: number): number => { const t = min(1, max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t) }
const mix = (a: number, b: number, t: number): number => a + (b - a) * t
/** Moves the color in `c` towards a pigment, or towards one between two. */
const lay = (c: number[], to: Readonly<Vec3>, t: number): void => { for (let i = 0; i < 3; i++) c[i] += (to[i] - c[i]) * t }
const between = (pair: readonly [Vec3, Vec3], t: number): Vec3 => [mix(pair[0][0], pair[1][0], t), mix(pair[0][1], pair[1][1], t), mix(pair[0][2], pair[1][2], t)]

/** The film the shaders develop on (`FINAL_FS`), then sRGB. */
function develop(r: number, g: number, b: number, exposure: number): Vec3 {
  const film = (x: number): number => (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.432951) + 0.238081)
  r *= exposure; g *= exposure; b *= exposure
  const R = film(0.59719 * r + 0.35458 * g + 0.04823 * b), G = film(0.076 * r + 0.90834 * g + 0.01566 * b), B = film(0.0284 * r + 0.13383 * g + 0.83777 * b)
  const c = [1.60475 * R - 0.53108 * G - 0.07367 * B, -0.10208 * R + 1.10813 * G - 0.00605 * B, -0.00327 * R - 0.07276 * G + 1.07602 * B].map(v => min(1, max(0, v)))
  const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  return c.map(v => { const s = max(0, mix(l, v, 1.1)); return s <= 0.0031308 ? s * 12.92 : 1.055 * pow(s, 1 / 2.4) - 0.055 }) as Vec3
}

let grain: Noise | undefined
/** One channel of the shaders' noise at a place, smoothly; `r` and `g` are cloudy, `b` is cells, `a` fine grain. */
function noiseAt(noise: Noise, x: number, z: number, channel: 0 | 1 | 2 | 3): number {
  const { n, value } = noise, u = (x - floor(x)) * n, v = (z - floor(z)) * n, i = floor(u) % n, j = floor(v) % n, i1 = (i + 1) % n, j1 = (j + 1) % n, a = u - floor(u), b = v - floor(v)
  const at = (p: number, q: number): number => value[(q * n + p) * 4 + channel]
  return (mix(mix(at(i, j), at(i1, j), a), mix(at(i, j1), at(i1, j1), a), b)) / 255
}

/** Reads a square field at a place in it, 0 to 1 each way, holding its edge. */
function sampler(field: ArrayLike<number>, n: number, stride = 1, channel = 0): (u: number, v: number) => number {
  const at = (i: number, j: number): number => field[(min(n - 1, max(0, j)) * n + min(n - 1, max(0, i))) * stride + channel]
  return (u, v) => {
    const x = u * n - 0.5, y = v * n - 0.5, i = floor(x), j = floor(y), a = x - i, b = y - j
    return mix(mix(at(i, j), at(i + 1, j), a), mix(at(i, j + 1), at(i + 1, j + 1), a), b)
  }
}

/** The latitude of a picture's middle. */
const middle = (view: StillView): number => latitude(view.z + (view.rows / 2) * view.cell)
/** The sun as the shaders stand it: never so low that a range darkens a whole valley. */
const lifted = ([x, y, z]: readonly [number, number, number]): Vec3 => { const h = max(y, LOW), l = hypot(x, h, z); return [x / l, h / l, z / l] }

/** The land through `view`, in sRGB, three bytes a cell, left to right and down. */
export function still(land: Land, view: StillView, { hour, season }: StillLight): Uint8Array {
  const noise = grain ??= makeNoise(256), { size, x0, z0 } = land
  const height = sampler(land.height, land.n), river = sampler(land.river, land.n)
  const [cited, stray, fresh, tone] = [0, 1, 2, 3].map(c => sampler(land.cover, land.cn, 4, c)), wideOf = sampler(land.relief, land.cn, 3, 1), closeOf = sampler(land.relief, land.cn, 3, 0)
  /** The sea floor falls away past the edge of what was raised. */
  const heightAt = (x: number, z: number): number => {
    const u = (x - x0) / size, v = (z - z0) / size, out = max(0, -u, u - 1, -v, v - 1) * size
    return height(u, v) - out * 0.4
  }
  const out = new Uint8Array(view.columns * view.rows * 3), step = max(view.cell, size / land.n) * 0.75
  // One sky for the picture, as for the page: what turns with the latitude is where its light comes from.
  const sky = daylight(hour, season.sun, middle(view))
  for (let row = 0; row < view.rows; row++) {
    const z = view.z + (row + 0.5) * view.cell, lat = latitude(z), L = sky.up ? lifted(sunAt(hour, season.sun, lat)) : sky.light, near = abs(lat) * RAD
    const hot = 1 - ramp(0.16, 0.5, near), warm = 1 - ramp(0.18, 0.75, near), lean = min(1, max(-1, lat * RAD * 1.7)), summer = season.summer * lean, autumn = season.autumn * lean
    for (let column = 0; column < view.columns; column++) {
      const x = view.x + (column + 0.5) * view.cell, u = (x - x0) / size, v = (z - z0) / size, h = heightAt(x, z)
      const n0 = noiseAt(noise, x * 0.021, z * 0.021, 0), n0g = noiseAt(noise, x * 0.021, z * 0.021, 1), n1 = noiseAt(noise, x * 0.11 + 0.3, z * 0.11 + 0.3, 0), n1g = noiseAt(noise, x * 0.11 + 0.3, z * 0.11 + 0.3, 1), n2 = noiseAt(noise, x * 0.47, z * 0.47, 0)
      const dx = (heightAt(x + step, z) - heightAt(x - step, z)) / (2 * step), dz = (heightAt(x, z + step) - heightAt(x, z - step)) / (2 * step)
      let c: number[]
      if (h <= 0) {
        // From above, the shelf glows over its sand and the deep keeps its indigo.
        const shelf = noiseAt(noise, x * 0.09, z * 0.09, 2) * 0.55 + n0g * 0.45, dep = -h * mix(1, mix(0.45, 2.4, ramp(0.35, 0.65, shelf)), ramp(0.03, 0.25, -h)), path = dep * 2.7
        const takes = between(EARTH.takes, warm), T = takes.map(k => exp(-path * k)), bed = between(EARTH.bed, warm), deep = between(EARTH.deep, ramp(-0.1, 0.8, warm)), glow = between(EARTH.shelf, warm)
        c = [0, 1, 2].map(i => (bed[i] * (0.8 + 0.4 * n1) * T[i] + deep[i] * (1 - T[i]) * (0.92 + 0.16 * n0) + glow[i] * (1 - T[0]) * T[1]) * (sky.sun[i] * max(L[1], 0.05) + sky.amb[i]) + sky.zenith[i] * 0.02)
      } else {
        const air_ = air(season, z, h), T = air_ + (n1 - 0.5) * 4, cold = 1 - ramp(0, 9, T), spring = max(-autumn, 0) * ramp(2, 8, T) * (1 - ramp(12, 20, T)), fall = ramp(0.1, 0.38, autumn) * (1 - ramp(8, 16, T))
        const mott = n0 * 0.5 + n1g * 0.3 + n2 * 0.2, wide = wideOf(u, v) / 255 - 0.5, close = closeOf(u, v) / 255 - 0.5, slope = 1 - 1 / sqrt(1 + dx * dx + dz * dz)
        const lush = ramp(0.03, 0.42, fresh(u, v) / 255 + (mott - 0.5) * 0.34 + max(-wide, 0) * 0.35), bad = ramp(0.42, 0.8, stray(u, v) / 255 + (mott - 0.5) * 0.75), own = tone(u, v) / 255
        const dry = between(EARTH.dry, n1), wet = between(EARTH.wet, n1g)
        lay(dry, between(EARTH.hotDry, ramp(0.4, 0.62, n0g)), hot * 0.8); lay(wet, between(EARTH.hotWet, n1g), hot * 0.8)
        lay(dry, between(EARTH.coldDry, n1), cold * 0.75); lay(wet, between(EARTH.coldWet, n1g), cold * 0.7)
        lay(dry, EARTH.springDry, spring * 0.45); lay(wet, between(EARTH.springWet, n1g), spring * 0.7)
        lay(dry, between(EARTH.fallDry, ramp(0.48, 0.6, n0)), fall * 0.75); lay(wet, EARTH.fallWet, fall * 0.55)
        lay(dry, [dry[1] * 1.15, dry[0] * 0.8, dry[2] * 1.05], own * 0.28 * (1 - cold)); lay(wet, [wet[0] * 0.75, wet[1] * 0.92, wet[2] * 1.55], own * 0.6)
        c = dry
        lay(c, wet as Vec3, lush)
        lay(c, between(EARTH.bad, ramp(0.25, 0.75, 0.5 + 0.5 * Math.sin(h * 34 + n0g * 9 + n1 * 3))), bad * 0.88)
        const wood = ramp(0.36, 0.56, cited(u, v) / 255 * 0.95 + (n0 - 0.5) * 0.8 + (n1 - 0.5) * 0.55 + (n2 - 0.5) * 0.5 + max(-wide, 0) * 0.5 - bad * 0.4) * (1 - ramp(1.9, 2.7, h)) * (1 - ramp(0.24, 0.36, slope)) * ramp(0.05, 0.13, h)
        const tree = between(EARTH.fir, lush)
        lay(tree, EARTH.bare, (1 - ramp(0.35, 0.65, ramp(0.55, 1.5, h + (n0 - 0.5) * 2.2 + (near - 0.45) * 1.5))) * (1 - ramp(1, 7, T + autumn * 3)))
        lay(c, tree, wood * 0.86)
        lay(c, between(EARTH.rock, 0.3 + n2 * 0.5), ramp(0.13, 0.25, slope + (n2 - 0.5) * 0.1 + max(h - 2.4, 0) * 0.06) * 0.8)
        lay(c, between(EARTH.sand, hot), (1 - ramp(0.035, 0.1, h + (n1 - 0.5) * 0.1)) * 0.85)
        // Snow lies where the year's air is cold: deeper with height, thinner where the wind and people keep it off.
        const mean = air_ - 0.3 * lat * season.summer, months = ramp(3, -9, (air_ + mean) / 2 + summer * 2 + (n1 - 0.5) * 5 + (n2 - 0.5) * 3 - close * 5)
        const snow = months * (1 - 0.75 * max(lush, bad * 0.9)) * (1 - ramp(0.3, 0.5, slope)) * ramp(0.01, 0.05, h)
        lay(c, EARTH.snow, snow * mix(1, 0.4, wood))
        const water = ramp(0.3, 0.38, river(u, v) / 255)
        if (water) lay(c, cold > 0.9 ? [0.3, 0.42, 0.5] : [0.03, 0.09, 0.1], water * 0.8)
        // The light rakes the relief, steeper than it stands, since a cell is too wide to hold a gully.
        const nx = -dx * 1.7, nz = -dz * 1.7, l = hypot(nx, 1, nz), lit = max((nx * L[0] + L[1] + nz * L[2]) / l, 0)
        let shade = 1
        for (let k = 1, t = view.cell * 1.4; k <= 5; k++, t *= 1.6) shade = min(shade, 1 - ramp(0, 0.5, (heightAt(x + L[0] / L[1] * t * 0.9, z + L[2] / L[1] * t * 0.9) - h - t) / 0.6))
        const ao = min(1.15, max(0.55, 0.92 + close * 0.9))
        for (let i = 0; i < 3; i++) c[i] *= sky.sun[i] * lit * mix(0.35, 1, shade) + sky.amb[i] * 1.2 * ao
      }
      const [r, g, b] = develop(c[0], c[1], c[2], sky.exposure), o = (row * view.columns + column) * 3
      out[o] = r * 255 + 0.5; out[o + 1] = g * 255 + 0.5; out[o + 2] = b * 255 + 0.5
    }
  }
  return out
}

/**
 * The same, seen as an eye would: each cell averages the finer ones in it, and
 * `notes` stand on their ground as pale roofs by day and lamps by night.
 */
export function landSeen(land: Land, view: StillView, light: StillLight, notes: Iterable<{ x: number; z: number }>): Uint8Array {
  const fine = still(land, { ...view, cell: view.cell / 2, columns: view.columns * 2, rows: view.rows * 2 }, light), out = new Uint8Array(view.columns * view.rows * 3)
  const roofs = new Float32Array(view.columns * view.rows), wide = view.columns * 6
  for (const { x, z } of notes) {
    const i = floor((x - view.x) / view.cell), j = floor((z - view.z) / view.cell)
    if (i >= 0 && j >= 0 && i < view.columns && j < view.rows) roofs[j * view.columns + i] += view.cell > 0.7 ? 0.09 : 0.3
  }
  const seen = new Float32Array(view.columns * view.rows * 3)
  for (let j = 0; j < view.rows; j++) for (let i = 0; i < view.columns; i++) {
    const from = j * 2 * wide + i * 6
    for (let c = 0; c < 3; c++) seen[(j * view.columns + i) * 3 + c] = (fine[from + c] + fine[from + 3 + c] + fine[from + wide + c] + fine[from + wide + 3 + c]) / 4
  }
  const dark = daylight(light.hour, light.season.sun, middle(view)).night, roof = [mix(222, 236, dark), mix(214, 178, dark), mix(196, 104, dark)]
  for (let j = 0; j < view.rows; j++) {
    for (let i = 0; i < view.columns; i++) {
      const at = (p: number, q: number, c: number): number => seen[(min(view.rows - 1, max(0, q)) * view.columns + min(view.columns - 1, max(0, p))) * 3 + c], share = min(0.4, roofs[j * view.columns + i])
      for (let c = 0; c < 3; c++) {
        // A little edge back, for what the paint softens.
        const here = at(i, j, c), near = (at(i - 1, j, c) + at(i + 1, j, c) + at(i, j - 1, c) + at(i, j + 1, c)) / 4
        out[(j * view.columns + i) * 3 + c] = min(255, max(0, mix(here + (here - near) * 0.5, roof[c], share)))
      }
    }
  }
  return out
}
