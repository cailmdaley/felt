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

const { min, max, floor, hypot, exp, pow, abs, sqrt, sin } = Math
const RAD = Math.PI / 180
const INV255 = 1 / 255
const INV24 = 1 / 2.4

/** The window on the world: its top left corner, and how much of the world a cell spans. */
export interface StillView { x: number; z: number; cell: number; columns: number; rows: number }
export interface StillLight {
  /** The hour at the place, 0 to 24. */
  hour: number
  season: Season
}

function ramp(a: number, b: number, v: number): number {
  const t = (v - a) / (b - a)
  if (t <= 0) return 0
  if (t >= 1) return 1
  return t * t * (3 - 2 * t)
}

function film(x: number): number {
  return (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.432951) + 0.238081)
}

// Lookup table for sRGB encoding indexed by sqrt(linear) over [0, 1], where
// s^(1/2.4) = u^(1/1.2) is nearly linear and interpolation error is < 0.0005 / 255.
const SRGB_N = 4096
const SRGB_LUT = new Float32Array(SRGB_N + 1)
for (let i = 0; i <= SRGB_N; i++) {
  const u = i / SRGB_N, s = u * u
  SRGB_LUT[i] = (s <= 0.0031308 ? s * 12.92 : 1.055 * pow(s, INV24) - 0.055) * 255
}

function srgbByte(v: number): number {
  if (v <= 0) return 0.5
  if (v < 1) {
    const f = sqrt(v) * SRGB_N, idx = f | 0
    return SRGB_LUT[idx] + (SRGB_LUT[idx + 1] - SRGB_LUT[idx]) * (f - idx) + 0.5
  }
  if (v === 1) return 255.5
  return (1.055 * pow(v, INV24) - 0.055) * 255 + 0.5
}

function sampleHeight(
  hField: ArrayLike<number>, hn: number, hn1: number,
  x0: number, z0: number, invSize: number, edgeScale: number,
  x: number, z: number,
): number {
  const u = (x - x0) * invSize, v = (z - z0) * invSize
  let outDist = 0
  if (u < 0) outDist = -u
  else if (u > 1) outDist = u - 1
  if (v < 0 && -v > outDist) outDist = -v
  else if (v > 1 && v - 1 > outDist) outDist = v - 1
  const fx = u * hn - 0.5, fy = v * hn - 0.5
  const i = floor(fx), j = floor(fy), a = fx - i, b = fy - j
  const i0 = i < 0 ? 0 : i > hn1 ? hn1 : i
  const i1 = i + 1 < 0 ? 0 : i + 1 > hn1 ? hn1 : i + 1
  const j0 = (j < 0 ? 0 : j > hn1 ? hn1 : j) * hn
  const j1 = (j + 1 < 0 ? 0 : j + 1 > hn1 ? hn1 : j + 1) * hn
  const top = hField[j0 + i0] + (hField[j0 + i1] - hField[j0 + i0]) * a
  const bot = hField[j1 + i0] + (hField[j1 + i1] - hField[j1 + i0]) * a
  return top + (bot - top) * b - outDist * edgeScale
}

let grain: Noise | undefined

/** The latitude of a picture's middle. */
const middle = (view: StillView): number => latitude(view.z + (view.rows / 2) * view.cell)
/** The sun as the shaders stand it: never so low that a range darkens a whole valley. */
const lifted = ([x, y, z]: readonly [number, number, number]): Vec3 => { const h = max(y, LOW), l = hypot(x, h, z); return [x / l, h / l, z / l] }

// Unpacked Earth pigment constants for scalar inner loops without array allocations.
const [DRY_A, DRY_B] = EARTH.dry, [WET_A, WET_B] = EARTH.wet
const [HDRY_A, HDRY_B] = EARTH.hotDry, [HWET_A, HWET_B] = EARTH.hotWet
const [CDRY_A, CDRY_B] = EARTH.coldDry, [CWET_A, CWET_B] = EARTH.coldWet
const SDRY = EARTH.springDry, [SWET_A, SWET_B] = EARTH.springWet
const [FDRY_A, FDRY_B] = EARTH.fallDry, FWET = EARTH.fallWet
const [BAD_A, BAD_B] = EARTH.bad
const [FIR_A, FIR_B] = EARTH.fir, BARE = EARTH.bare
const [ROCK_A, ROCK_B] = EARTH.rock
const [SAND_A, SAND_B] = EARTH.sand, SNOW = EARTH.snow
const [BED_A, BED_B] = EARTH.bed, [DEEP_A, DEEP_B] = EARTH.deep
const [TAKES_A, TAKES_B] = EARTH.takes, [SHELF_A, SHELF_B] = EARTH.shelf

/** The land through `view`, in sRGB, three bytes a cell, left to right and down. */
export function still(land: Land, view: StillView, { hour, season }: StillLight): Uint8Array {
  const noise = grain ??= makeNoise(256), nval = noise.value
  const { size, x0, z0, n: hn, cn, height: hField, river: riverField, cover: coverField, relief: reliefField } = land
  const hn1 = hn - 1, cn1 = cn - 1, invSize = 1 / size, edgeScale = size * 0.4
  const cols = view.columns, rows = view.rows, cell = view.cell, vx = view.x, vz = view.z

  // Precompute column-constant horizontal coordinates for height/river, cover/relief, and noise.
  const colX = new Float64Array(cols), colOutU = new Float64Array(cols)
  const colHi0 = new Int32Array(cols), colHi1 = new Int32Array(cols), colHa = new Float64Array(cols)
  const colCi0 = new Int32Array(cols), colCi1 = new Int32Array(cols), colCa = new Float64Array(cols)
  const colN0i = new Int32Array(cols), colN0i1 = new Int32Array(cols), colN0a = new Float64Array(cols)
  const colN1i = new Int32Array(cols), colN1i1 = new Int32Array(cols), colN1a = new Float64Array(cols)
  const colNsi = new Int32Array(cols), colNsi1 = new Int32Array(cols), colNsa = new Float64Array(cols)
  const colN2i = new Int32Array(cols), colN2i1 = new Int32Array(cols), colN2a = new Float64Array(cols)

  for (let c = 0; c < cols; c++) {
    const x = vx + (c + 0.5) * cell, u = (x - x0) * invSize
    colX[c] = x
    colOutU[c] = u < 0 ? -u : u > 1 ? u - 1 : 0
    const fx = u * hn - 0.5, hi = floor(fx)
    colHi0[c] = hi < 0 ? 0 : hi > hn1 ? hn1 : hi
    colHi1[c] = hi + 1 < 0 ? 0 : hi + 1 > hn1 ? hn1 : hi + 1
    colHa[c] = fx - hi
    const cx = u * cn - 0.5, ci = floor(cx)
    colCi0[c] = ci < 0 ? 0 : ci > cn1 ? cn1 : ci
    colCi1[c] = ci + 1 < 0 ? 0 : ci + 1 > cn1 ? cn1 : ci + 1
    colCa[c] = cx - ci

    const xu0 = (x * 0.021 - floor(x * 0.021)) * 256, ni0 = xu0 | 0
    colN0i[c] = ni0; colN0i1[c] = (ni0 + 1) & 255; colN0a[c] = xu0 - ni0
    const xu1 = (x * 0.11 + 0.3 - floor(x * 0.11 + 0.3)) * 256, ni1 = xu1 | 0
    colN1i[c] = ni1; colN1i1[c] = (ni1 + 1) & 255; colN1a[c] = xu1 - ni1
    const xus = (x * 0.09 - floor(x * 0.09)) * 256, nis = xus | 0
    colNsi[c] = nis; colNsi1[c] = (nis + 1) & 255; colNsa[c] = xus - nis
    const xu2 = (x * 0.47 - floor(x * 0.47)) * 256, ni2 = xu2 | 0
    colN2i[c] = ni2; colN2i1[c] = (ni2 + 1) & 255; colN2a[c] = xu2 - ni2
  }

  const out = new Uint8Array(cols * rows * 3)
  const step = max(cell, size / hn) * 0.75, inv2Step = 1 / (2 * step), cell14 = cell * 1.4
  // One sky for the picture, as for the page: what turns with the latitude is where its light comes from.
  const sky = daylight(hour, season.sun, middle(view))
  const sun0 = sky.sun[0], sun1 = sky.sun[1], sun2 = sky.sun[2]
  const amb0 = sky.amb[0], amb1 = sky.amb[1], amb2 = sky.amb[2]
  const zen0 = sky.zenith[0] * 0.02, zen1 = sky.zenith[1] * 0.02, zen2 = sky.zenith[2] * 0.02
  const exposure = sky.exposure

  for (let row = 0; row < rows; row++) {
    const z = vz + (row + 0.5) * cell, lat = latitude(z)
    const L = sky.up ? lifted(sunAt(hour, season.sun, lat)) : sky.light
    const Lx = L[0], Ly = L[1], Lz = L[2]
    const stepX = (Lx / Ly) * 0.9, stepZ = (Lz / Ly) * 0.9
    const near = abs(lat) * RAD
    const hot = 1 - ramp(0.16, 0.5, near), warm = 1 - ramp(0.18, 0.75, near)
    const lean = min(1, max(-1, lat * RAD * 1.7)), summer = season.summer * lean, autumn = season.autumn * lean
    const rowAir0 = air(season, z, 0), snowLatTerm = 0.3 * lat * season.summer

    // Row-constant sea and sand pigments.
    const takes0 = TAKES_A[0] + (TAKES_B[0] - TAKES_A[0]) * warm
    const takes1 = TAKES_A[1] + (TAKES_B[1] - TAKES_A[1]) * warm
    const takes2 = TAKES_A[2] + (TAKES_B[2] - TAKES_A[2]) * warm
    const bed0 = BED_A[0] + (BED_B[0] - BED_A[0]) * warm
    const bed1 = BED_A[1] + (BED_B[1] - BED_A[1]) * warm
    const bed2 = BED_A[2] + (BED_B[2] - BED_A[2]) * warm
    const deepT = ramp(-0.1, 0.8, warm)
    const deep0 = DEEP_A[0] + (DEEP_B[0] - DEEP_A[0]) * deepT
    const deep1 = DEEP_A[1] + (DEEP_B[1] - DEEP_A[1]) * deepT
    const deep2 = DEEP_A[2] + (DEEP_B[2] - DEEP_A[2]) * deepT
    const glow0 = SHELF_A[0] + (SHELF_B[0] - SHELF_A[0]) * warm
    const glow1 = SHELF_A[1] + (SHELF_B[1] - SHELF_A[1]) * warm
    const glow2 = SHELF_A[2] + (SHELF_B[2] - SHELF_A[2]) * warm
    const seaLy = Ly > 0.05 ? Ly : 0.05
    const seaLit0 = sun0 * seaLy + amb0, seaLit1 = sun1 * seaLy + amb1, seaLit2 = sun2 * seaLy + amb2
    const sand0 = SAND_A[0] + (SAND_B[0] - SAND_A[0]) * hot
    const sand1 = SAND_A[1] + (SAND_B[1] - SAND_A[1]) * hot
    const sand2 = SAND_A[2] + (SAND_B[2] - SAND_A[2]) * hot

    // Row-constant vertical coordinates for tiling noise (n = 256) and land fields.
    const zv0 = (z * 0.021 - floor(z * 0.021)) * 256, nj0 = zv0 | 0, nj01 = (nj0 + 1) & 255, nb0 = zv0 - nj0, nb0i = 1 - nb0
    const zv1 = (z * 0.11 + 0.3 - floor(z * 0.11 + 0.3)) * 256, nj1 = zv1 | 0, nj11 = (nj1 + 1) & 255, nb1 = zv1 - nj1, nb1i = 1 - nb1
    const zv2 = (z * 0.47 - floor(z * 0.47)) * 256, nj2 = zv2 | 0, nj21 = (nj2 + 1) & 255, nb2 = zv2 - nj2, nb2i = 1 - nb2
    const zvs = (z * 0.09 - floor(z * 0.09)) * 256, njs = zvs | 0, njs1 = (njs + 1) & 255, nbs = zvs - njs, nbsi = 1 - nbs
    const nr0a = nj0 << 8, nr0b = nj01 << 8
    const nr1a = nj1 << 8, nr1b = nj11 << 8
    const nr2a = nj2 << 8, nr2b = nj21 << 8
    const nrsa = njs << 8, nrsb = njs1 << 8

    const v = (z - z0) * invSize
    const outV = v < 0 ? -v : v > 1 ? v - 1 : 0
    const hy = v * hn - 0.5, hj = floor(hy), hb = hy - hj, hbi = 1 - hb
    const hj0 = (hj < 0 ? 0 : hj > hn1 ? hn1 : hj) * hn
    const hj1 = (hj + 1 < 0 ? 0 : hj + 1 > hn1 ? hn1 : hj + 1) * hn
    const cy = v * cn - 0.5, cj = floor(cy), cb = cy - cj, cbi = 1 - cb
    const cj0 = (cj < 0 ? 0 : cj > cn1 ? cn1 : cj) * cn
    const cj1 = (cj + 1 < 0 ? 0 : cj + 1 > cn1 ? cn1 : cj + 1) * cn

    let o = row * cols * 3
    for (let column = 0; column < cols; column++, o += 3) {
      const hi0 = colHi0[column], hi1 = colHi1[column], ha = colHa[column]
      const hTop = hField[hj0 + hi0] + (hField[hj0 + hi1] - hField[hj0 + hi0]) * ha
      const hBot = hField[hj1 + hi0] + (hField[hj1 + hi1] - hField[hj1 + hi0]) * ha
      const outU = colOutU[column]
      const h = hTop + (hBot - hTop) * hb - (outU > outV ? outU : outV) * edgeScale

      // Noise 0 (ch 0, 1) and Noise 1 (ch 0, 1) — used on both sea and land.
      const ni0 = colN0i[column], ni01 = colN0i1[column], na0 = colN0a[column], na0i = 1 - na0
      const p00 = (nr0a | ni0) << 2, p10 = (nr0a | ni01) << 2, p01 = (nr0b | ni0) << 2, p11 = (nr0b | ni01) << 2
      const w00 = na0i * nb0i, w10 = na0 * nb0i, w01 = na0i * nb0, w11 = na0 * nb0
      const n0 = (nval[p00] * w00 + nval[p10] * w10 + nval[p01] * w01 + nval[p11] * w11) * INV255
      const n0g = (nval[p00 + 1] * w00 + nval[p10 + 1] * w10 + nval[p01 + 1] * w01 + nval[p11 + 1] * w11) * INV255

      const ni1 = colN1i[column], ni11 = colN1i1[column], na1 = colN1a[column], na1i = 1 - na1
      const q00 = (nr1a | ni1) << 2, q10 = (nr1a | ni11) << 2, q01 = (nr1b | ni1) << 2, q11 = (nr1b | ni11) << 2
      const u00 = na1i * nb1i, u10 = na1 * nb1i, u01 = na1i * nb1, u11 = na1 * nb1
      const n1 = (nval[q00] * u00 + nval[q10] * u10 + nval[q01] * u01 + nval[q11] * u11) * INV255

      let c0: number, c1: number, c2: number
      if (h <= 0) {
        // From above, the shelf glows over its sand and the deep keeps its indigo.
        const nis = colNsi[column], nis1 = colNsi1[column], nas = colNsa[column], nasi = 1 - nas
        const s00 = ((nrsa | nis) << 2) + 2, s10 = ((nrsa | nis1) << 2) + 2, s01 = ((nrsb | nis) << 2) + 2, s11 = ((nrsb | nis1) << 2) + 2
        const shelfNoise = (nval[s00] * nasi * nbsi + nval[s10] * nas * nbsi + nval[s01] * nasi * nbs + nval[s11] * nas * nbs) * INV255
        const shelf = shelfNoise * 0.55 + n0g * 0.45
        const shMix = 0.45 + 1.95 * ramp(0.35, 0.65, shelf)
        const dep = -h * (1 + (shMix - 1) * ramp(0.03, 0.25, -h))
        const path = dep * 2.7
        const T0 = exp(-path * takes0), T1 = exp(-path * takes1), T2 = exp(-path * takes2)
        const bedGain = 0.8 + 0.4 * n1, deepGain = 0.92 + 0.16 * n0, glowGain = (1 - T0) * T1
        c0 = (bed0 * bedGain * T0 + deep0 * (1 - T0) * deepGain + glow0 * glowGain) * seaLit0 + zen0
        c1 = (bed1 * bedGain * T1 + deep1 * (1 - T1) * deepGain + glow1 * glowGain) * seaLit1 + zen1
        c2 = (bed2 * bedGain * T2 + deep2 * (1 - T2) * deepGain + glow2 * glowGain) * seaLit2 + zen2
      } else {
        const x = colX[column]
        const n1g = (nval[q00 + 1] * u00 + nval[q10 + 1] * u10 + nval[q01 + 1] * u01 + nval[q11 + 1] * u11) * INV255
        const ni2 = colN2i[column], ni21 = colN2i1[column], na2 = colN2a[column], na2i = 1 - na2
        const n2 = (nval[(nr2a | ni2) << 2] * na2i * nb2i + nval[(nr2a | ni21) << 2] * na2 * nb2i + nval[(nr2b | ni2) << 2] * na2i * nb2 + nval[(nr2b | ni21) << 2] * na2 * nb2) * INV255

        const dx = (sampleHeight(hField, hn, hn1, x0, z0, invSize, edgeScale, x + step, z) - sampleHeight(hField, hn, hn1, x0, z0, invSize, edgeScale, x - step, z)) * inv2Step
        const dz = (sampleHeight(hField, hn, hn1, x0, z0, invSize, edgeScale, x, z + step) - sampleHeight(hField, hn, hn1, x0, z0, invSize, edgeScale, x, z - step)) * inv2Step

        // Shared bilinear lookup on the `cn x cn` cover (4 ch) and relief (3 ch) grids.
        const ci0 = colCi0[column], ci1 = colCi1[column], ca = colCa[column], cai = 1 - ca
        const cw00 = cai * cbi, cw10 = ca * cbi, cw01 = cai * cb, cw11 = ca * cb
        const k00 = cj0 + ci0, k10 = cj0 + ci1, k01 = cj1 + ci0, k11 = cj1 + ci1
        const c00 = k00 << 2, c10 = k10 << 2, c01 = k01 << 2, c11 = k11 << 2
        const citedV = (coverField[c00] * cw00 + coverField[c10] * cw10 + coverField[c01] * cw01 + coverField[c11] * cw11) * INV255
        const strayV = (coverField[c00 + 1] * cw00 + coverField[c10 + 1] * cw10 + coverField[c01 + 1] * cw01 + coverField[c11 + 1] * cw11) * INV255
        const freshV = (coverField[c00 + 2] * cw00 + coverField[c10 + 2] * cw10 + coverField[c01 + 2] * cw01 + coverField[c11 + 2] * cw11) * INV255
        const own = (coverField[c00 + 3] * cw00 + coverField[c10 + 3] * cw10 + coverField[c01 + 3] * cw01 + coverField[c11 + 3] * cw11) * INV255
        const r00 = k00 * 3, r10 = k10 * 3, r01 = k01 * 3, r11 = k11 * 3
        const close = (reliefField[r00] * cw00 + reliefField[r10] * cw10 + reliefField[r01] * cw01 + reliefField[r11] * cw11) * INV255 - 0.5
        const wide = (reliefField[r00 + 1] * cw00 + reliefField[r10 + 1] * cw10 + reliefField[r01 + 1] * cw01 + reliefField[r11 + 1] * cw11) * INV255 - 0.5

        const air_ = rowAir0 - 7 * h, T = air_ + (n1 - 0.5) * 4
        const cold = 1 - ramp(0, 9, T)
        const spring = (autumn < 0 ? -autumn : 0) * ramp(2, 8, T) * (1 - ramp(12, 20, T))
        const fall = ramp(0.1, 0.38, autumn) * (1 - ramp(8, 16, T))
        const mott = n0 * 0.5 + n1g * 0.3 + n2 * 0.2
        const slope = 1 - 1 / sqrt(1 + dx * dx + dz * dz)
        const negWide = wide < 0 ? -wide : 0
        const lush = ramp(0.03, 0.42, freshV + (mott - 0.5) * 0.34 + negWide * 0.35)
        const bad = ramp(0.42, 0.8, strayV + (mott - 0.5) * 0.75)

        let dry0 = DRY_A[0] + (DRY_B[0] - DRY_A[0]) * n1
        let dry1 = DRY_A[1] + (DRY_B[1] - DRY_A[1]) * n1
        let dry2 = DRY_A[2] + (DRY_B[2] - DRY_A[2]) * n1
        let wet0 = WET_A[0] + (WET_B[0] - WET_A[0]) * n1g
        let wet1 = WET_A[1] + (WET_B[1] - WET_A[1]) * n1g
        let wet2 = WET_A[2] + (WET_B[2] - WET_A[2]) * n1g

        if (hot > 0) {
          const hdT = ramp(0.4, 0.62, n0g), ht = hot * 0.8
          dry0 += (HDRY_A[0] + (HDRY_B[0] - HDRY_A[0]) * hdT - dry0) * ht
          dry1 += (HDRY_A[1] + (HDRY_B[1] - HDRY_A[1]) * hdT - dry1) * ht
          dry2 += (HDRY_A[2] + (HDRY_B[2] - HDRY_A[2]) * hdT - dry2) * ht
          wet0 += (HWET_A[0] + (HWET_B[0] - HWET_A[0]) * n1g - wet0) * ht
          wet1 += (HWET_A[1] + (HWET_B[1] - HWET_A[1]) * n1g - wet1) * ht
          wet2 += (HWET_A[2] + (HWET_B[2] - HWET_A[2]) * n1g - wet2) * ht
        }
        if (cold > 0) {
          const cd = cold * 0.75, cw = cold * 0.7
          dry0 += (CDRY_A[0] + (CDRY_B[0] - CDRY_A[0]) * n1 - dry0) * cd
          dry1 += (CDRY_A[1] + (CDRY_B[1] - CDRY_A[1]) * n1 - dry1) * cd
          dry2 += (CDRY_A[2] + (CDRY_B[2] - CDRY_A[2]) * n1 - dry2) * cd
          wet0 += (CWET_A[0] + (CWET_B[0] - CWET_A[0]) * n1g - wet0) * cw
          wet1 += (CWET_A[1] + (CWET_B[1] - CWET_A[1]) * n1g - wet1) * cw
          wet2 += (CWET_A[2] + (CWET_B[2] - CWET_A[2]) * n1g - wet2) * cw
        }
        if (spring > 0) {
          const sd = spring * 0.45, sw = spring * 0.7
          dry0 += (SDRY[0] - dry0) * sd; dry1 += (SDRY[1] - dry1) * sd; dry2 += (SDRY[2] - dry2) * sd
          wet0 += (SWET_A[0] + (SWET_B[0] - SWET_A[0]) * n1g - wet0) * sw
          wet1 += (SWET_A[1] + (SWET_B[1] - SWET_A[1]) * n1g - wet1) * sw
          wet2 += (SWET_A[2] + (SWET_B[2] - SWET_A[2]) * n1g - wet2) * sw
        }
        if (fall > 0) {
          const fdT = ramp(0.48, 0.6, n0), fd = fall * 0.75, fw = fall * 0.55
          dry0 += (FDRY_A[0] + (FDRY_B[0] - FDRY_A[0]) * fdT - dry0) * fd
          dry1 += (FDRY_A[1] + (FDRY_B[1] - FDRY_A[1]) * fdT - dry1) * fd
          dry2 += (FDRY_A[2] + (FDRY_B[2] - FDRY_A[2]) * fdT - dry2) * fd
          wet0 += (FWET[0] - wet0) * fw; wet1 += (FWET[1] - wet1) * fw; wet2 += (FWET[2] - wet2) * fw
        }
        if (own > 0) {
          const od = own * 0.28 * (1 - cold), ow = own * 0.6
          const prevDry0 = dry0, prevDry1 = dry1
          dry0 += (prevDry1 * 1.15 - prevDry0) * od
          dry1 += (prevDry0 * 0.8 - prevDry1) * od
          dry2 += (dry2 * 1.05 - dry2) * od
          wet0 += (wet0 * 0.75 - wet0) * ow
          wet1 += (wet1 * 0.92 - wet1) * ow
          wet2 += (wet2 * 1.55 - wet2) * ow
        }
        c0 = dry0 + (wet0 - dry0) * lush
        c1 = dry1 + (wet1 - dry1) * lush
        c2 = dry2 + (wet2 - dry2) * lush

        if (bad > 0) {
          const badT = ramp(0.25, 0.75, 0.5 + 0.5 * sin(h * 34 + n0g * 9 + n1 * 3)), bt = bad * 0.88
          c0 += (BAD_A[0] + (BAD_B[0] - BAD_A[0]) * badT - c0) * bt
          c1 += (BAD_A[1] + (BAD_B[1] - BAD_A[1]) * badT - c1) * bt
          c2 += (BAD_A[2] + (BAD_B[2] - BAD_A[2]) * badT - c2) * bt
        }
        const wood = ramp(0.36, 0.56, citedV * 0.95 + (n0 - 0.5) * 0.8 + (n1 - 0.5) * 0.55 + (n2 - 0.5) * 0.5 + negWide * 0.5 - bad * 0.4) * (1 - ramp(1.9, 2.7, h)) * (1 - ramp(0.24, 0.36, slope)) * ramp(0.05, 0.13, h)
        if (wood > 0) {
          let tr0 = FIR_A[0] + (FIR_B[0] - FIR_A[0]) * lush
          let tr1 = FIR_A[1] + (FIR_B[1] - FIR_A[1]) * lush
          let tr2 = FIR_A[2] + (FIR_B[2] - FIR_A[2]) * lush
          const bareT = (1 - ramp(0.35, 0.65, ramp(0.55, 1.5, h + (n0 - 0.5) * 2.2 + (near - 0.45) * 1.5))) * (1 - ramp(1, 7, T + autumn * 3))
          if (bareT > 0) {
            tr0 += (BARE[0] - tr0) * bareT; tr1 += (BARE[1] - tr1) * bareT; tr2 += (BARE[2] - tr2) * bareT
          }
          const wt = wood * 0.86
          c0 += (tr0 - c0) * wt; c1 += (tr1 - c1) * wt; c2 += (tr2 - c2) * wt
        }
        const rockW = ramp(0.13, 0.25, slope + (n2 - 0.5) * 0.1 + (h > 2.4 ? h - 2.4 : 0) * 0.06) * 0.8
        if (rockW > 0) {
          const rockT = 0.3 + n2 * 0.5
          c0 += (ROCK_A[0] + (ROCK_B[0] - ROCK_A[0]) * rockT - c0) * rockW
          c1 += (ROCK_A[1] + (ROCK_B[1] - ROCK_A[1]) * rockT - c1) * rockW
          c2 += (ROCK_A[2] + (ROCK_B[2] - ROCK_A[2]) * rockT - c2) * rockW
        }
        const sandW = (1 - ramp(0.035, 0.1, h + (n1 - 0.5) * 0.1)) * 0.85
        if (sandW > 0) {
          c0 += (sand0 - c0) * sandW; c1 += (sand1 - c1) * sandW; c2 += (sand2 - c2) * sandW
        }
        // Snow lies where the year's air is cold: deeper with height, thinner where the wind and people keep it off.
        const mean = air_ - snowLatTerm
        const months = ramp(3, -9, (air_ + mean) * 0.5 + summer * 2 + (n1 - 0.5) * 5 + (n2 - 0.5) * 3 - close * 5)
        if (months > 0) {
          const lb = lush > bad * 0.9 ? lush : bad * 0.9
          const snow = months * (1 - 0.75 * lb) * (1 - ramp(0.3, 0.5, slope)) * ramp(0.01, 0.05, h)
          if (snow > 0) {
            const st = snow * (1 - 0.6 * wood)
            c0 += (SNOW[0] - c0) * st; c1 += (SNOW[1] - c1) * st; c2 += (SNOW[2] - c2) * st
          }
        }
        // River shares the `hn x hn` grid with height.
        const hai = 1 - ha
        const riverV = (riverField[hj0 + hi0] * hai * hbi + riverField[hj0 + hi1] * ha * hbi + riverField[hj1 + hi0] * hai * hb + riverField[hj1 + hi1] * ha * hb) * INV255
        const water = ramp(0.3, 0.38, riverV)
        if (water > 0) {
          const wt = water * 0.8
          if (cold > 0.9) {
            c0 += (0.3 - c0) * wt; c1 += (0.42 - c1) * wt; c2 += (0.5 - c2) * wt
          } else {
            c0 += (0.03 - c0) * wt; c1 += (0.09 - c1) * wt; c2 += (0.1 - c2) * wt
          }
        }
        // The light rakes the relief, steeper than it stands, since a cell is too wide to hold a gully.
        const nx = -dx * 1.7, nz = -dz * 1.7, invL = 1 / sqrt(nx * nx + 1 + nz * nz)
        const dot = (nx * Lx + Ly + nz * Lz) * invL
        const lit = dot > 0 ? dot : 0
        let shade = 1
        for (let k = 1, t = cell14; k <= 5; k++, t *= 1.6) {
          const sh = 1 - ramp(0, 0.5, (sampleHeight(hField, hn, hn1, x0, z0, invSize, edgeScale, x + stepX * t, z + stepZ * t) - h - t) / 0.6)
          if (sh < shade) {
            shade = sh
            if (shade <= 0) break
          }
        }
        const aoRaw = 0.92 + close * 0.9
        const ao = aoRaw < 0.55 ? 0.55 : aoRaw > 1.15 ? 1.15 : aoRaw
        const sFac = lit * (0.35 + 0.65 * shade), aFac = 1.2 * ao
        c0 *= sun0 * sFac + amb0 * aFac
        c1 *= sun1 * sFac + amb1 * aFac
        c2 *= sun2 * sFac + amb2 * aFac
      }

      // Film curve (`FINAL_FS`), saturation boost, and sRGB encode.
      const er = c0 * exposure, eg = c1 * exposure, eb = c2 * exposure
      const fR = film(0.59719 * er + 0.35458 * eg + 0.04823 * eb)
      const fG = film(0.076 * er + 0.90834 * eg + 0.01566 * eb)
      const fB = film(0.0284 * er + 0.13383 * eg + 0.83777 * eb)
      let d0 = 1.60475 * fR - 0.53108 * fG - 0.07367 * fB
      let d1 = -0.10208 * fR + 1.10813 * fG - 0.00605 * fB
      let d2 = -0.00327 * fR - 0.07276 * fG + 1.07602 * fB
      if (d0 < 0) d0 = 0; else if (d0 > 1) d0 = 1
      if (d1 < 0) d1 = 0; else if (d1 > 1) d1 = 1
      if (d2 < 0) d2 = 0; else if (d2 > 1) d2 = 1
      const lum = 0.2126 * d0 + 0.7152 * d1 + 0.0722 * d2
      out[o] = srgbByte(lum + (d0 - lum) * 1.1)
      out[o + 1] = srgbByte(lum + (d1 - lum) * 1.1)
      out[o + 2] = srgbByte(lum + (d2 - lum) * 1.1)
    }
  }
  return out
}

/**
 * The same, seen as an eye would: each cell averages the finer ones in it, and
 * `notes` stand on their ground as pale roofs by day and lamps by night.
 */
export function landSeen(land: Land, view: StillView, light: StillLight, notes: Iterable<{ x: number; z: number }>): Uint8Array {
  const cols = view.columns, rows = view.rows
  const fine = still(land, { ...view, cell: view.cell / 2, columns: cols * 2, rows: rows * 2 }, light)
  const out = new Uint8Array(cols * rows * 3)
  const roofs = new Float32Array(cols * rows), wide = cols * 6
  const invCell = 1 / view.cell, roofGain = view.cell > 0.7 ? 0.09 : 0.3
  for (const { x, z } of notes) {
    const i = floor((x - view.x) * invCell), j = floor((z - view.z) * invCell)
    if (i >= 0 && j >= 0 && i < cols && j < rows) roofs[j * cols + i] += roofGain
  }
  const seen = new Float32Array(cols * rows * 3)
  for (let j = 0; j < rows; j++) {
    const rowOut = j * cols * 3, rowFine = j * 2 * wide
    for (let i = 0; i < cols; i++) {
      const from = rowFine + i * 6, dst = rowOut + i * 3
      seen[dst] = (fine[from] + fine[from + 3] + fine[from + wide] + fine[from + wide + 3]) * 0.25
      seen[dst + 1] = (fine[from + 1] + fine[from + 4] + fine[from + wide + 1] + fine[from + wide + 4]) * 0.25
      seen[dst + 2] = (fine[from + 2] + fine[from + 5] + fine[from + wide + 2] + fine[from + wide + 5]) * 0.25
    }
  }
  const dark = daylight(light.hour, light.season.sun, middle(view)).night
  const roof0 = 222 + (236 - 222) * dark, roof1 = 214 + (178 - 214) * dark, roof2 = 196 + (104 - 196) * dark
  const rowStride = cols * 3
  for (let j = 0; j < rows; j++) {
    const rowBase = j * rowStride
    const upBase = (j > 0 ? j - 1 : 0) * rowStride
    const dnBase = (j + 1 < rows ? j + 1 : rows - 1) * rowStride
    const roofRow = j * cols
    for (let i = 0; i < cols; i++) {
      const r = roofs[roofRow + i], share = r < 0.4 ? r : 0.4
      const i3 = i * 3
      const im3 = (i > 0 ? i - 1 : 0) * 3
      const ip3 = (i + 1 < cols ? i + 1 : cols - 1) * 3
      const dst = rowBase + i3
      const h0 = seen[dst], n0 = (seen[rowBase + im3] + seen[rowBase + ip3] + seen[upBase + i3] + seen[dnBase + i3]) * 0.25
      const h1 = seen[dst + 1], n1 = (seen[rowBase + im3 + 1] + seen[rowBase + ip3 + 1] + seen[upBase + i3 + 1] + seen[dnBase + i3 + 1]) * 0.25
      const h2 = seen[dst + 2], n2 = (seen[rowBase + im3 + 2] + seen[rowBase + ip3 + 2] + seen[upBase + i3 + 2] + seen[dnBase + i3 + 2]) * 0.25
      const e0 = h0 + (h0 - n0) * 0.5, v0 = e0 + (roof0 - e0) * share
      const e1 = h1 + (h1 - n1) * 0.5, v1 = e1 + (roof1 - e1) * share
      const e2 = h2 + (h2 - n2) * 0.5, v2 = e2 + (roof2 - e2) * share
      out[dst] = v0 < 0 ? 0 : v0 > 255 ? 255 : v0
      out[dst + 1] = v1 < 0 ? 0 : v1 > 255 ? 255 : v1
      out[dst + 2] = v2 < 0 ? 0 : v2 > 255 ? 255 : v2
    }
  }
  return out
}
