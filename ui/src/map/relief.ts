// Pure citation-driven terrain relief: every cited fiber raises a cone of
// `CONTOUR_INTERVAL` per whole doubling of its external citers, merged by a
// smooth maximum so close summits form ridges without stacking heights above
// their own peaks. Uncited land is the coastal-to-inland base plus hill weather.

import { citerDoublings } from './tree.js'
import type { PlacedCity, PlacedPlainFiber } from './types.js'

function hash2(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

function vnoise2(x: number, z: number, seed: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash2(ix, iz, seed)
  const b = hash2(ix + 1, iz, seed)
  const c = hash2(ix, iz + 1, seed)
  const d = hash2(ix + 1, iz + 1, seed)
  return (a + (b - a) * ux + (c - a + (a - b - c + d) * ux) * uz) * 2 - 1
}

/** Rotated 2-octave value fBM in [0, 1] for hill weather. */
function hillNoise(x: number, z: number, seed: number): number {
  const c0 = 0.8
  const s0 = 0.6
  const n0 = vnoise2(x, z, seed)
  const px = c0 * x - s0 * z
  const pz = s0 * x + c0 * z
  const n1 = vnoise2(px * 2.03 + 19.1, pz * 2.03 - 13.7, seed + 31)
  return (0.5 * n0 + 0.25 * n1) * 0.5 + 0.5
}

/** Height per doubling of external citers (one contour interval), world units. */
export const CONTOUR_INTERVAL = 0.5
/** Height above sea of the first contour ring (`0.6 + 0.5 * j`). */
export const CONTOUR_BASE = 0.6
/** Cone slope (rise over run, ~24°). */
export const CONE_SLOPE = 0.45
/** Log-sum-exp smooth-maximum temperature. */
export const SMAX_TEMP = 0.15
/** Coastal and inland lowland base elevations above sea. */
export const BASE_COAST = 0.15
export const BASE_INLAND = 0.35
export const BASE_INLAND_DIST = 3.0
/** Hill weather wavelength and peak amplitude (kept so base + weather < CONTOUR_BASE on uncited land). */
export const WEATHER_WAVELENGTH = 2.5
export const WEATHER_AMPLITUDE = 0.14
/** Additive ridged modulation strength: `U * (1 + RIDGED_STRENGTH * (ridged - mean))`. */
export const RIDGED_STRENGTH = 0.3
/** External citer threshold at which a fiber earns a summit temple with a beacon fire. */
export const SUMMIT_TEMPLE_CITERS = 16

/** One shallow closed-basin depression seeded into a landmass's uplift in world units. */
export interface UpliftBasin {
  readonly x: number
  readonly z: number
  readonly rx: number
  readonly rz: number
  readonly cos: number
  readonly sin: number
  /** Target basin floor uplift (world units above sea), below its surrounding sill. */
  readonly floorU: number
  /** Spill sill elevation (world units above sea) at the basin's rim. */
  readonly spillU: number
  /** Gentle moraine sill boost on the rim (world units). */
  readonly sillBoost: number
  /** `cone` value at the basin center; depression fades smoothly where cones rise above it. */
  readonly centerCone: number
}

/**
 * Calibrated global tectonic factor converting target `uplift(x)` into total
 * solver input (`h_init = RELIEF_INIT_FRAC * U`, `uplift_rate = RELIEF_SOLVER_SCALE * U / totalTime`)
 * so both a lone summit and a ridge of moderately cited fibers land within 10%
 * of `base + C * k_f` after erosion.
 */
export const RELIEF_INIT_FRAC = 0.22
export const RELIEF_SOLVER_SCALE = 0.80

const INV_TEMP = 1 / SMAX_TEMP
/** Cut-off margin below the running maximum where `exp(-margin / SMAX_TEMP) < 6e-6`. */
const SMAX_CUTOFF = 1.8
const GRID_CELL = 4.0

/** One cited fiber's relief input: building position and whole doublings `k >= 1`. */
export interface ReliefSummit {
  readonly x: number
  readonly z: number
  readonly k: number
}

/** Spatial grid index over a landmass's cited summits for fast per-vertex `smax`. */
export interface ReliefIndex {
  readonly summits: readonly ReliefSummit[]
  readonly maxK: number
  readonly grid: ReadonlyMap<number, readonly ReliefSummit[]>
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

function gridKey(ix: number, iz: number): number {
  return (ix + 2048) * 4096 + (iz + 2048)
}

/** Coastal-to-inland base elevation above sea: 0.15 at the shore, 0.35 three units inland. */
export function baseHeight(distInland: number): number {
  return BASE_COAST + (BASE_INLAND - BASE_COAST) * smoothstep(0, BASE_INLAND_DIST, distInland)
}

/** Elevation above sea of contour ring `j` (0-based): `0.6 + 0.5 * j`. */
export function contourHeight(j: number): number {
  return CONTOUR_BASE + CONTOUR_INTERVAL * j
}

/** Whole doublings of external citers (`floor(log2(1 + c))`), matching the contour count. */
export function summitDoublings(citers: number): number {
  return citerDoublings(citers)
}

/** Hill weather term: smooth zero-mean hill noise tapered gently at the shore. */
export function weatherHeight(
  x: number,
  z: number,
  distInland: number,
  seed: number,
  amplitude = WEATHER_AMPLITUDE,
): number {
  const seedOff = (seed % 997) * 0.13
  const n = hillNoise(x / WEATHER_WAVELENGTH + seedOff, z / WEATHER_WAVELENGTH - seedOff, seed + 6131)
  // `hillNoise` is centered at 0.5 with bounds ~[0.125, 0.875] -> map cleanly into [-amplitude, +amplitude].
  const centered = clamp((n - 0.5) / 0.375, -1, 1)
  const coastFade = smoothstep(0, 1.5, distInland)
  return centered * amplitude * coastFade
}

/** Build a spatial grid index over `summits` so `smaxCones` visits only nearby cones. */
export function buildReliefIndex(summits: readonly ReliefSummit[]): ReliefIndex {
  const grid = new Map<number, ReliefSummit[]>()
  let maxK = 0
  for (let i = 0; i < summits.length; i++) {
    const f = summits[i]
    if (f.k <= 0) continue
    if (f.k > maxK) maxK = f.k
    const rMax = (CONTOUR_INTERVAL * f.k + SMAX_CUTOFF) / CONE_SLOPE
    const i0 = Math.floor((f.x - rMax) / GRID_CELL)
    const i1 = Math.floor((f.x + rMax) / GRID_CELL)
    const j0 = Math.floor((f.z - rMax) / GRID_CELL)
    const j1 = Math.floor((f.z + rMax) / GRID_CELL)
    for (let ix = i0; ix <= i1; ix++) {
      for (let iz = j0; iz <= j1; iz++) {
        const gk = gridKey(ix, iz)
        let bucket = grid.get(gk)
        if (!bucket) grid.set(gk, (bucket = []))
        bucket.push(f)
      }
    }
  }
  return { summits, maxK, grid }
}

/**
 * Smooth maximum over `{0} ∪ {C * k_f - s * |x - x_f|}` via log-sum-exp at
 * temperature `SMAX_TEMP = 0.15`. Returns 0 on uncited land far from any cone.
 */
export function smaxCones(x: number, z: number, index: ReliefIndex): number {
  const list = index.grid.get(gridKey(Math.floor(x / GRID_CELL), Math.floor(z / GRID_CELL)))
  if (!list || list.length === 0) return 0
  let m = 0
  let sumExp = 1
  for (let i = 0; i < list.length; i++) {
    const f = list[i]
    const dx = x - f.x
    const dz = z - f.z
    const d2 = dx * dx + dz * dz
    const ck = CONTOUR_INTERVAL * f.k
    const maxD = (ck - m + SMAX_CUTOFF) / CONE_SLOPE
    if (maxD <= 0 || d2 >= maxD * maxD) continue
    const v = ck - CONE_SLOPE * Math.sqrt(d2)
    if (v > m) {
      sumExp = sumExp * Math.exp((m - v) * INV_TEMP) + 1
      m = v
    } else {
      sumExp += Math.exp((v - m) * INV_TEMP)
    }
  }
  return m + SMAX_TEMP * Math.log(sumExp)
}

/** Direct (unindexed) `smax` evaluation, convenient for small unit tests. */
export function smaxConesDirect(x: number, z: number, summits: readonly ReliefSummit[]): number {
  let m = 0
  let sumExp = 1
  for (let i = 0; i < summits.length; i++) {
    const f = summits[i]
    if (f.k <= 0) continue
    const d = Math.hypot(x - f.x, z - f.z)
    const v = CONTOUR_INTERVAL * f.k - CONE_SLOPE * d
    if (v <= m - SMAX_CUTOFF) continue
    if (v > m) {
      sumExp = sumExp * Math.exp((m - v) * INV_TEMP) + 1
      m = v
    } else {
      sumExp += Math.exp((v - m) * INV_TEMP)
    }
  }
  return m + SMAX_TEMP * Math.log(sumExp)
}

/** Full pure target uplift `base(x) + smax_f[C * k_f - s * |x - x_f|] + weather(x)`. */
export function evaluateUplift(
  x: number,
  z: number,
  distInland: number,
  index: ReliefIndex,
  seed: number,
  weatherAmplitude = WEATHER_AMPLITUDE,
): { uplift: number; base: number; cone: number; weather: number } {
  const base = baseHeight(distInland)
  const cone = smaxCones(x, z, index)
  const weather = weatherHeight(x, z, distInland, seed, weatherAmplitude) / (1 + 0.8 * cone)
  return { uplift: Math.max(BASE_COAST, base + cone + weather), base, cone, weather }
}

/**
 * Apply a landmass's seeded closed-basin depressions to target uplift `uBase` at `(x, z)`.
 * Returns the modified uplift and a `sill` weight in [0, 1] on the surrounding
 * bedrock/moraine rim (used to keep the outlet river from incising straight through
 * the lake bed). Both fade smoothly where cited cones rise above a basin's center so
 * summits keep their calibrated height.
 */
export function applyBasinsToUplift(
  x: number,
  z: number,
  uBase: number,
  cone: number,
  basins: readonly UpliftBasin[],
  seed: number,
): { u: number; sill: number } {
  if (basins.length === 0) return { u: uBase, sill: 0 }
  let u = uBase
  let sill = 0
  for (let i = 0; i < basins.length; i++) {
    const b = basins[i]
    const maxR = Math.max(b.rx, b.rz) * 1.6 + 0.75
    if (Math.abs(x - b.x) > maxR || Math.abs(z - b.z) > maxR) continue
    const wx = vnoise2(x * 0.62 + 11.3, z * 0.62 - 6.7, seed + 4099) * 0.52
    const wz = vnoise2(x * 0.62 - 7.4, z * 0.62 + 13.1, seed + 5151) * 0.52
    const dx = x - b.x + wx
    const dz = z - b.z + wz
    const lx = dx * b.cos + dz * b.sin
    const lz = -dx * b.sin + dz * b.cos
    const r = Math.hypot(lx / b.rx, lz / b.rz)
    if (r >= 1.6) continue
    const coneFade = 1 - smoothstep(b.centerCone + 0.22, b.centerCone + 0.68, cone)
    if (coneFade <= 0) continue
    if (r < 1.05) {
      const t = clamp(1 - (r / 1.05) * (r / 1.05), 0, 1)
      const bowl = t * t * (3 - 2 * t)
      const carved = u * (1 - 0.94 * bowl * coneFade) + b.floorU * (0.94 * bowl * coneFade)
      if (carved < u) u = carved
    }
    const rim = Math.exp(-Math.pow((r - 1.12) / 0.38, 2)) * coneFade
    if (rim > sill) sill = rim
    if (rim > 0.01 && b.sillBoost > 0) {
      // Raise only low/downhill parts of the rim up toward a natural moraine lip, never creating a hill on uncited lowland
      const lip = b.spillU + b.sillBoost
      if (u < lip) u = u + (lip - u) * clamp(rim * 0.9, 0, 1)
    }
  }
  return { u, sill }
}

/**
 * Extract the canonical sorted list of cited summits (`k >= 1`) belonging to
 * `continentId`, combining Shuttle threads and plain fibers. Only whole
 * doublings enter, so a citation that does not complete a doubling produces an
 * identical array and cache key.
 */
export function extractContinentSummits(
  fibers: readonly Pick<PlacedCity, 'continent' | 'x' | 'z' | 'citedBy'>[],
  plainFibers: readonly Pick<PlacedPlainFiber, 'continent' | 'x' | 'z' | 'citers'>[],
  continentId: string,
): ReliefSummit[] {
  const out: ReliefSummit[] = []
  for (let i = 0; i < fibers.length; i++) {
    const f = fibers[i]
    if (f.continent !== continentId) continue
    const k = citerDoublings(f.citedBy ?? 0)
    if (k >= 1) out.push({ x: f.x, z: f.z, k })
  }
  for (let i = 0; i < plainFibers.length; i++) {
    const f = plainFibers[i]
    if (f.continent !== continentId) continue
    const k = citerDoublings(f.citers)
    if (k >= 1) out.push({ x: f.x, z: f.z, k })
  }
  out.sort((a, b) => a.x - b.x || a.z - b.z || a.k - b.k)
  return out
}
