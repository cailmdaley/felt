// Procedural high-craft architectural miniatures & organic flora for the Fleet diorama.
// Every builder emits instanced primitives (pitched gable roofs, hipped turret caps, tapered stone
// cylinders, faceted organic tree canopies & conifers, tapered sailboat hulls & triangular sails)
// plus soft radial contact-AO discs so every structure sits flush on the eroded Delaunay terrain.
import type { LandCoverFamily, RegionCoverSpec } from './country.js'
import { DIRECTIONS, RADIUS, hash, key } from './layout.js'
import { SUMMIT_TEMPLE_CITERS } from './relief.js'
import { CHALET_HEIGHT, CHALET_SLOPE, FOOTING, FOOTPRINT, PROP, SITE_FOOTING_RADIUS, SITE_REACH, SITE_SLOPE, STEP_RELIEF, TREE } from './scale.js'
import { SEA_Y, fbm2 } from './terrainArrays.js'
import type {
  AssetContext,
  AtlasLayout,
  BiomeId,
  MountainClass,
  MountainField,
  MicroHex,
  PickOwner,
  PlacedCity,
  PlacedPlainFiber,
  RenderTier,
  SeaLane,
  TerrainSampler,
  WorldXZ,
} from './types.js'

const MAX_TREE_SLOPE = 0.62
export const MIN_TREE_Y = SEA_Y + 0.14
/** The widest tree crown's radius (a tall pine's), world units. */
export const TREE_CLEAR = 0.1
/** How far a village's own grove spreads, world units. */
const VILLAGE_GROVE_SPREAD = 0.12

/** A building's site: a context in its builder's units, and the world it stands in. */
export interface SiteContext extends AssetContext {
  /** The context the site was made from. */
  ground: AssetContext
  /** Where a point of the site lies in `ground`. */
  toGround(x: number, z: number): WorldXZ
}

/**
 * A building's site: the context `ctx` seen from a builder that models in its own
 * units about the ground point (ax, ay, az). Everything it places is turned by
 * `turn` and scaled by `s` about that point, raw meshes included; heights it
 * samples come back in its units, so a builder sits parts on the ground as if
 * nothing were scaled.
 */
export function site(ctx: AssetContext, ax: number, ay: number, az: number, s: number, turn = 0): SiteContext {
  const c = Math.cos(turn)
  const sn = Math.sin(turn)
  const X = (x: number, z: number): number => ax + ((x - ax) * c + (z - az) * sn) * s
  const Z = (x: number, z: number): number => az + (-(x - ax) * sn + (z - az) * c) * s
  const Y = (y: number): number => ay + (y - ay) * s
  return {
    ...ctx,
    ground: ctx,
    toGround: (x, z) => ({ x: X(x, z), z: Z(x, z) }),
    scale: ctx.scale * s,
    put: (kind, role, x, y, z, sx, sy, sz, owner, rotation = 0, glow, custom, tier) =>
      ctx.put(kind, role, X(x, z), Y(y), Z(x, z), sx * s, sy * s, sz * s, owner, rotation + turn, glow, custom, tier),
    box: (role, x, y, z, w, h, d, owner, g, rot = 0, tier) => ctx.box(role, X(x, z), Y(y), Z(x, z), w * s, h * s, d * s, owner, g, rot + turn, tier),
    cyl: (role, x, y, z, r, h, owner, g, tier) => ctx.cyl(role, X(x, z), Y(y), Z(x, z), r * s, h * s, owner, g, tier),
    ao: (x, y, z, r = 1.2, tier) => ctx.ao(X(x, z), Y(y), Z(x, z), r * s, tier),
    smoke: (item, n, k, sway, rise) => ctx.smoke(item, n, k, sway * s, rise * s),
    signal: (type, n, x, y, z, scale = 1, opts) => ctx.signal(type, n, X(x, z), Y(y), Z(x, z), scale * s, opts),
    halo: (n, x, y, z, ask) => ctx.halo(n, X(x, z), Y(y), Z(x, z), ask),
    sampleHeight: (x, z) => ay + (ctx.sampleHeight(X(x, z), Z(x, z)) - ay) / s,
    sampleSlope: (x, z) => ctx.sampleSlope(X(x, z), Z(x, z)),
    isInRiver: (x, z) => ctx.isInRiver(X(x, z), Z(x, z)),
    isInWater: (x, z) => ctx.isInWater(X(x, z), Z(x, z)),
  }
}

/** Whether a thing of radius `r` at (x, z) would stand in a building, world units. */
export type Clearance = (x: number, z: number, r: number) => boolean

/** Clearance against the circles of ground buildings stand on: any circle and thing together narrower than a cell. */
export function clearance(taken: ReadonlyArray<WorldXZ & { r: number }>): Clearance {
  const CELL = 1
  const grid = new Map<string, Array<WorldXZ & { r: number }>>()
  for (const c of taken) {
    const k = `${Math.floor(c.x / CELL)},${Math.floor(c.z / CELL)}`
    const cell = grid.get(k)
    if (cell) cell.push(c)
    else grid.set(k, [c])
  }
  return (x, z, r) => {
    const i = Math.floor(x / CELL)
    const j = Math.floor(z / CELL)
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        for (const c of grid.get(`${i + di},${j + dj}`) ?? []) {
          if (Math.hypot(x - c.x, z - c.z) < c.r + r) return true
        }
      }
    }
    return false
  }
}

function rotPoint(x: number, z: number, dx: number, dz: number, angle: number): [number, number] {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return [x + dx * c + dz * s, z - dx * s + dz * c]
}

/**
 * A tree of `size` (a countryside oak is 0.56–0.92) standing at (x, y, z): about
 * 0.75·size·TREE world units tall, a conifer 1.05·size·TREE, whatever context it
 * is placed from, so a tree in a building's garden and one in a wood are the same
 * kind of thing. One crown of about 20 triangles on a 10-triangle trunk.
 */
export function buildTree(
  ctx: AssetContext,
  x: number,
  y: number,
  z: number,
  size = 1,
  owner: PickOwner | null = null,
  species = 'oak',
  tint = 'leaf',
  tier: RenderTier = 'all',
  rot = 0,
): void {
  const { put } = ctx
  const k = (size * TREE) / ctx.scale
  const trunk = (h: number, r: number): void => {
    put('trunk', 'trunk', x, y + (h / 2) * k, z, r * k, h * k, r * k, owner, rot, 0, null, tier)
  }
  if (species === 'cypress') {
    trunk(0.16, 0.035)
    put('conifer', tint === 'leaf' ? 'spruce' : tint, x, y + 0.5 * k, z, 0.24 * k, 0.72 * k, 0.24 * k, owner, rot, 0, null, tier)
  } else if (species === 'pine' || species === 'spruce') {
    trunk(0.2, 0.04)
    put('conifer', 'spruce', x, y + 0.45 * k, z, 0.5 * k, 0.6 * k, 0.5 * k, owner, rot, 0, null, tier)
    put('conifer', tint === 'spruce' ? 'leaf' : tint, x, y + 0.8 * k, z, 0.34 * k, 0.5 * k, 0.34 * k, owner, rot + 0.55, 0, null, tier)
  } else if (species === 'willow') {
    trunk(0.24, 0.045)
    put('canopy', 'valley', x, y + 0.42 * k, z, 0.64 * k, 0.38 * k, 0.64 * k, owner, rot, 0, null, tier)
  } else {
    trunk(0.28, 0.045)
    put('canopy', tint, x, y + 0.5 * k, z, 0.5 * k, 0.48 * k, 0.5 * k, owner, rot, 0, null, tier)
  }
}

function pickBiomeTree(biome: BiomeId, hVal: number, coniferBias = 0): { species: string; tint: string } {
  const c = Math.max(0, Math.min(1, coniferBias))
  if (biome === 'nordic') {
    if (hVal < 0.72 + c * 0.18) return { species: 'pine', tint: hVal < 0.42 ? 'spruce' : 'valley' }
    return { species: 'oak', tint: 'leaf' }
  }
  if (biome === 'savanna') {
    if (hVal < 0.18 + c * 0.42) return { species: 'pine', tint: 'valley' }
    if (hVal < 0.28) return { species: 'cypress', tint: 'leaf' }
    return { species: 'oak', tint: hVal > 0.68 ? 'canopyLight' : 'leaf' }
  }
  if (biome === 'temperate') {
    if (hVal < 0.28 + c * 0.46) return { species: 'pine', tint: hVal < 0.18 + c * 0.22 ? 'spruce' : 'leaf' }
    return { species: 'oak', tint: hVal > 0.72 ? 'canopyLight' : 'leaf' }
  }
  if (hVal < 0.16 + c * 0.48) return { species: 'pine', tint: 'spruce' }
  if (hVal < 0.34) return { species: 'cypress', tint: 'leaf' }
  return { species: 'oak', tint: hVal > 0.7 ? 'canopyLight' : 'leaf' }
}

function buildGroveCluster(
  ctx: AssetContext,
  cx: number,
  cz: number,
  count: number,
  spread: number,
  scaleMin: number,
  scaleMax: number,
  owner: PickOwner,
  biome: BiomeId,
  coniferBias: number,
  tier: RenderTier,
  seedKey: string,
  blocked: Clearance | null = null,
): number {
  const { ao, sampleHeight, sampleSlope, isInWater } = ctx
  if (isInWater(cx, cz)) return 0
  const cy = sampleHeight(cx, cz)
  if (cy < MIN_TREE_Y || cy > 1.32 || sampleSlope(cx, cz) > MAX_TREE_SLOPE) return 0

  let placed = 0
  const baseAng = hash(seedKey + ':ga') * Math.PI * 2
  for (let i = 0; i < count; i++) {
    const a = baseAng + (i / count) * Math.PI * 2 + (hash(seedKey + ':a' + i) - 0.5) * 0.62
    const r = i === 0 ? hash(seedKey + ':r0') * spread * 0.28 : spread * (0.58 + hash(seedKey + ':r' + i) * 0.42)
    const px = cx + Math.cos(a) * r
    const pz = cz + Math.sin(a) * r
    if (blocked?.(px, pz, TREE_CLEAR)) continue
    if (isInWater(px, pz)) continue
    const py = sampleHeight(px, pz)
    if (py < MIN_TREE_Y || py > 1.35 || sampleSlope(px, pz) > MAX_TREE_SLOPE) continue
    const { species, tint } = pickBiomeTree(biome, hash(seedKey + ':sp' + i), coniferBias)
    const sc = scaleMin + hash(seedKey + ':sc' + i) * (scaleMax - scaleMin)
    const rot = hash(seedKey + ':rt' + i) * Math.PI * 2
    buildTree(ctx, px, py, pz, sc, owner, species, tint, tier, rot)
    placed++
  }
  if (placed > 0) {
    ao(cx, cy, cz, Math.max(0.75, spread * 2.45 + scaleMax * 0.45), tier)
  }
  return placed
}

/**
 * Small host-coloured pennant on a slender finial mast, drawn from district zoom
 * in (`l2_only`) in `HOST_PALETTE`. Uses `box` + `host` so it merges into the
 * existing matte box batch with zero extra draw calls.
 */
export function buildHostPennant(
  ctx: AssetContext,
  n: PlacedCity,
  x: number,
  baseY: number,
  z: number,
  tier: RenderTier = 'l2_only',
): void {
  const hostCol = ctx.hostColor(n.origin || n.host)
  if (!hostCol) return
  ctx.box('metal', x, baseY + 0.24, z, 0.024, 0.48, 0.024, n, 0, 0, tier)
  ctx.put('box', 'host', x + 0.13, baseY + 0.39, z, 0.24, 0.13, 0.024, n, 0.06, 0.2, hostCol, tier)
}

// 1. Orchestrator Citadel (pitched gable keep + hipped copper turret spires + faceted smoke)
export function buildCitadel(ctx: AssetContext, n: PlacedCity, x: number, y: number, z: number, tier: RenderTier = 'all'): void {
  const { box, cyl, put, ao, hostColor, halo } = ctx
  ao(x, y, z, 1.85, tier)

  box('rock', x, y + 0.04, z, 1.34, 0.08, 1.22, n, 0, 0, tier)
  box('trim', x, y + 0.1, z, 1.22, 0.08, 1.1, n, 0, 0, tier)
  box('trim', x, y + 0.24, z + 0.46, 1.12, 0.22, 0.09, n, 0, 0, tier)
  box('trim', x, y + 0.24, z - 0.46, 1.12, 0.22, 0.09, n, 0, 0, tier)
  box('trim', x - 0.52, y + 0.24, z, 0.09, 0.22, 0.96, n, 0, 0, tier)
  box('trim', x + 0.52, y + 0.24, z, 0.09, 0.22, 0.96, n, 0, 0, tier)

  box('wall', x, y + 0.52, z - 0.04, 0.92, 0.78, 0.76, n, 0, 0, tier)
  box('trim', x, y + 0.93, z - 0.04, 0.98, 0.06, 0.82, n, 0, 0, tier)
  box('wall', x, y + 1.18, z - 0.04, 0.78, 0.46, 0.64, n, 0, 0, tier)

  // True pitched gable keep roof with overhanging eaves + copper ridge crest
  const roofRole = n.state === 'working' ? 'active' : 'roof'
  put('gable', roofRole, x, y + 1.61, z - 0.04, 0.92, 0.4, 0.78, n, 0, 0, null, tier)
  box('copper', x, y + 1.82, z - 0.04, 0.08, 0.055, 0.8, n, 0, 0, tier)

  const turretCoords: ReadonlyArray<[number, number]> = [
    [-0.46, -0.38],
    [0.46, -0.38],
    [-0.46, 0.32],
    [0.46, 0.32],
  ]
  for (const [idx, [tx, tz]] of turretCoords.entries()) {
    const tall = idx < 2 ? 1.58 : 1.32
    box('wall', x + tx, y + 0.12 + tall / 2, z + tz, 0.26, tall, 0.26, n, 0, 0, tier)
    box('trim', x + tx, y + 0.14 + tall, z + tz, 0.31, 0.06, 0.31, n, 0, 0, tier)
    for (const [mx, mz] of [
      [-0.1, -0.1],
      [0.1, -0.1],
      [-0.1, 0.1],
      [0.1, 0.1],
    ] as const) {
      box('white', x + tx + mx, y + 0.21 + tall, z + tz + mz, 0.075, 0.1, 0.075, n, 0, 0, tier)
    }
    if (idx < 2) {
      // Four-sided hipped copper spire
      put('hipCap', 'copper', x + tx, y + 0.41 + tall, z + tz, 0.32, 0.34, 0.32, n, 0, 0, null, tier)
      box('amber', x + tx, y + 0.6 + tall, z + tz, 0.05, 0.06, 0.05, n, 1.0, 0, tier)
    }
  }

  box('trim', x, y + 0.34, z + 0.39, 0.34, 0.44, 0.14, n, 0, 0, tier)
  box('trunk', x, y + 0.28, z + 0.45, 0.2, 0.32, 0.05, n, 0, 0, tier)
  box('white', x, y + 0.48, z + 0.45, 0.26, 0.06, 0.07, n, 0, 0, tier)
  for (let k = 0; k < 3; k++) {
    box('wall', x, y + 0.03 + k * 0.045, z + 0.56 + k * 0.09, 0.46 - k * 0.04, 0.045, 0.14, n, 0, 0, tier)
  }

  const glow = n.state === 'working' ? 2.2 : 1.1
  for (const dx of [-0.24, 0.24]) {
    box('amber', x + dx, y + 0.72, z + 0.35, 0.11, 0.22, 0.03, n, glow, 0, tier)
    box('trim', x + dx, y + 0.59, z + 0.36, 0.15, 0.035, 0.06, n, 0, 0, tier)
    box('amber', x + dx, y + 1.18, z + 0.29, 0.09, 0.18, 0.03, n, glow * 0.9, 0, tier)
  }
  for (const dx of [-0.21, 0.21]) {
    box('metal', x + dx, y + 0.38, z + 0.48, 0.04, 0.04, 0.07, n, 0, 0, tier)
    box('amber', x + dx, y + 0.42, z + 0.5, 0.065, 0.09, 0.065, n, 2.1, 0, tier)
  }

  const hostCol = hostColor(n.origin || n.host)
  cyl('metal', x + 0.46, y + 2.24, z - 0.38, 0.022, 0.96, n, 0, tier)
  box('amber', x + 0.46, y + 2.74, z - 0.38, 0.06, 0.06, 0.06, n, 1.2, 0, tier)
  put('box', 'host', x + 0.63, y + 2.54, z - 0.38, 0.3, 0.2, 0.028, n, 0.08, 0.25, hostCol, tier)
  put('box', 'host', x + 0.84, y + 2.51, z - 0.35, 0.2, 0.15, 0.024, n, -0.14, 0.25, hostCol, tier)

  if (n.state === 'working') {
    const cx = x - 0.26
    const cz = z - 0.24
    put('taperCyl', 'rock', cx, y + 1.72, cz, 0.095, 0.42, 0.095, n, 0, 0, null, tier)
    cyl('metal', cx, y + 1.94, cz, 0.095, 0.045, n, 0, tier)
    cyl('amber', cx, y + 1.97, cz, 0.055, 0.03, n, 2.2, tier)
    for (let k = 0; k < 3; k++) {
      const item = put(
        'canopy',
        'smoke',
        cx + k * 0.045,
        y + 2.08 + k * 0.22,
        cz,
        0.18 + k * 0.05,
        0.16 + k * 0.04,
        0.18 + k * 0.05,
        n,
        k * 0.9,
        0,
        null,
        tier,
      )
      ctx.smoke(item, n, k, 0.045, 0.48)
    }
    halo(n, x, y, z, false)
  }
}

// 2. Working Forge / Workshop (pitched gable roof + tapered stone chimney + organic smoke)
export function buildForge(ctx: AssetContext, n: PlacedCity, x: number, y: number, z: number, tier: RenderTier = 'all'): void {
  const { box, cyl, put, ao, halo } = ctx
  ao(x, y, z, 1.68, tier)

  box('rock', x, y + 0.04, z, 1.18, 0.08, 0.98, n, 0, 0, tier)
  box('trim', x, y + 0.095, z, 1.06, 0.06, 0.88, n, 0, 0, tier)

  const w = 0.88
  const d = 0.72
  const h = 0.82
  box('wall', x - 0.06, y + 0.12 + h / 2, z, w, h, d, n, 0, 0, tier)
  for (const dx of [-w / 2, 0, w / 2]) {
    for (const dz of [-d / 2, d / 2]) {
      box('trunk', x - 0.06 + dx, y + 0.12 + h / 2, z + dz, 0.055, h + 0.02, 0.055, n, 0, 0, tier)
    }
  }
  box('trunk', x - 0.06, y + 0.52, z + d / 2 + 0.01, w + 0.04, 0.048, 0.04, n, 0, 0, tier)
  box('trunk', x - 0.06, y + 0.52, z - d / 2 - 0.01, w + 0.04, 0.048, 0.04, n, 0, 0, tier)

  // Steep pitched gable workshop roof + timber ridge beam
  put('gable', 'active', x - 0.06, y + 1.16, z, w + 0.24, 0.46, d + 0.22, n, 0, 0, null, tier)
  box('trunk', x - 0.06, y + 1.4, z, 0.08, 0.055, d + 0.26, n, 0, 0, tier)

  for (const dx of [-0.24, 0.2]) {
    box('amber', x - 0.06 + dx, y + 0.66, z + d / 2 + 0.016, 0.16, 0.22, 0.028, n, 2.6, 0, tier)
    box('trunk', x - 0.06 + dx, y + 0.66, z + d / 2 + 0.028, 0.025, 0.22, 0.02, n, 0, 0, tier)
    box('trim', x - 0.06 + dx, y + 0.53, z + d / 2 + 0.03, 0.2, 0.035, 0.06, n, 0, 0, tier)
  }
  box('trunk', x - 0.06, y + 0.3, z + d / 2 + 0.018, 0.18, 0.36, 0.04, n, 0, 0, tier)
  box('amber', x - 0.06, y + 0.34, z + d / 2 + 0.032, 0.11, 0.15, 0.02, n, 2.2, 0, tier)

  const fx = x + 0.48
  const fz = z + 0.04
  put('gable', 'roof', fx, y + 0.65, fz, 0.38, 0.08, 0.58, n, 0, 0, null, tier)
  for (const dz of [-0.22, 0.22]) {
    box('trunk', fx + 0.13, y + 0.35, fz + dz, 0.045, 0.52, 0.045, n, 0, 0, tier)
  }
  box('rock', fx - 0.02, y + 0.22, fz - 0.04, 0.26, 0.22, 0.28, n, 0, 0, tier)
  box('amber', fx + 0.02, y + 0.34, fz - 0.04, 0.18, 0.07, 0.2, n, 3.4, 0, tier)
  box('trunk', fx + 0.08, y + 0.16, fz + 0.16, 0.11, 0.12, 0.11, n, 0, 0, tier)
  box('metal', fx + 0.08, y + 0.24, fz + 0.16, 0.14, 0.06, 0.08, n, 0, 0.3, tier)

  // Tapered masonry & brick forge chimney stack + organic faceted smoke puffs
  const cx = x + 0.34
  const cz = z - 0.24
  put('taperCyl', 'rock', cx, y + 0.62, cz, 0.18, 1.05, 0.18, n, 0, 0, null, tier)
  put('taperCyl', 'active', cx, y + 1.5, cz, 0.145, 0.84, 0.145, n, 0, 0, null, tier)
  cyl('metal', cx, y + 1.94, cz, 0.155, 0.09, n, 0, tier)
  cyl('amber', cx, y + 2.0, cz, 0.095, 0.045, n, 2.6, tier)
  for (let k = 0; k < 5; k++) {
    const item = put(
      'canopy',
      'smoke',
      cx + k * 0.075,
      y + 2.18 + k * 0.27,
      cz,
      0.28 + k * 0.065,
      0.24 + k * 0.045,
      0.28 + k * 0.065,
      n,
      k * 0.8,
      0,
      null,
      tier,
    )
    ctx.smoke(item, n, k, 0.06, 0.7)
  }

  box('trim', x - 0.56, y + 0.16, z + 0.18, 0.22, 0.18, 0.22, n, 0, 0.2, tier)
  box('trunk', x - 0.54, y + 0.32, z + 0.16, 0.17, 0.15, 0.17, n, 0, -0.3, tier)
  cyl('metal', x + 0.58, y + 0.34, z + 0.4, 0.022, 0.58, n, 0, tier)
  box('amber', x + 0.58, y + 0.65, z + 0.4, 0.11, 0.13, 0.11, n, 2.4, 0, tier)
  put('hipCap', 'roof', x + 0.58, y + 0.76, z + 0.4, 0.18, 0.08, 0.18, n, 0, 0, null, tier)

  buildHostPennant(ctx, n, x - 0.44, y + 1.18, z - 0.28)
  halo(n, x, y, z, false)
}

// 3. Asking Lighthouse (~2.28u total height — smooth tapered stone shaft + conical copper spire)
export function buildLighthouse(ctx: AssetContext, n: PlacedCity, x: number, y: number, z: number, tier: RenderTier = 'all'): void {
  const { box, cyl, put, ao, signal, halo } = ctx
  ao(x, y, z, 1.38, tier)

  put('hex', 'rock', x, y + 0.04, z, 0.54, 0.08, 0.54, n, 0, 0, null, tier)
  put('hex', 'trim', x, y + 0.11, z, 0.45, 0.06, 0.45, n, 0, 0, null, tier)

  // Keeper's cottage with pitched gable roof
  const cx = x - 0.3
  const cz = z + 0.14
  box('wall', cx, y + 0.265, cz, 0.34, 0.25, 0.3, n, 0, 0, tier)
  put('gable', 'roof', cx, y + 0.45, cz, 0.4, 0.15, 0.36, n, 0, 0, null, tier)
  box('amber', cx, y + 0.27, cz + 0.155, 0.08, 0.1, 0.02, n, 2.2, 0, tier)

  // Smoothly tapered lighthouse shaft bands
  const bands = ['rock', 'white', 'active', 'white']
  for (let k = 0; k < 4; k++) {
    const rBot = 0.28 * Math.pow(0.91, k)
    const cy = y + 0.14 + (k + 0.5) * 0.355
    put('taperCyl', bands[k], x, cy, z, rBot, 0.365, rBot, n, 0, 0, null, tier)
    if (k === 0 || k === 2) {
      cyl('metal', x, cy + 0.175, z, rBot * 0.89 + 0.014, 0.032, n, 0, tier)
    }
    if (k === 1 || k === 3) {
      box('amber', x, cy, z + rBot * 0.92 + 0.006, 0.042, 0.1, 0.02, n, 1.9, 0, tier)
    }
  }

  cyl('trim', x, y + 1.545, z, 0.23, 0.048, n, 0, tier)
  cyl('metal', x, y + 1.585, z, 0.29, 0.06, n, 0, tier)
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4
    box('metal', x + Math.cos(a) * 0.265, y + 1.66, z + Math.sin(a) * 0.265, 0.022, 0.11, 0.022, n, 0, a, tier)
  }

  cyl('amber', x, y + 1.76, z, 0.19, 0.26, n, 3.2, tier)
  put('dome', 'amber', x, y + 1.88, z, 0.195, 0.12, 0.195, n, 0, 3.2, null, tier)
  for (let k = 0; k < 6; k++) {
    const a = (k * Math.PI) / 3
    box('white', x + Math.cos(a) * 0.195, y + 1.76, z + Math.sin(a) * 0.195, 0.024, 0.28, 0.024, n, 0, a, tier)
  }

  // Sleek conical copper cupola cap
  put('conifer', 'copper', x, y + 2.04, z, 0.42, 0.26, 0.42, n, 0, 0, null, tier)
  cyl('metal', x, y + 2.2, z, 0.016, 0.13, n, 0, tier)
  box('amber', x, y + 2.27, z, 0.048, 0.048, 0.048, n, 2.5, 0, tier)
  buildHostPennant(ctx, n, x + 0.26, y + 1.56, z - 0.12)

  signal('ring', n, x, y + 1.78, z, 1)
  signal('lantern-glow', n, x, y + 1.8, z, 1.45)
  signal('beam', n, x, y + 1.78, z, 1)
  signal('ask-ring', n, x, y + 0.08, z, 1)
  halo(n, x, y, z, true)
}

// 3b. Awaiting-Review Pavilion / Archive Lantern (~1.24u total height)
export function buildReviewPavilion(
  ctx: AssetContext,
  n: PlacedCity,
  x: number,
  y: number,
  z: number,
  seed: number,
  tier: RenderTier = 'l12',
): void {
  const { box, cyl, put, ao, signal } = ctx
  const angle = (Math.floor(seed * 6) * Math.PI) / 3
  ao(x, y, z, 1.18, tier)

  put('hex', 'rock', x, y + 0.04, z, 0.56, 0.08, 0.56, n, angle, 0, null, tier)
  put('hex', 'trim', x, y + 0.1, z, 0.46, 0.055, 0.46, n, angle, 0, null, tier)
  const [stepX, stepZ] = rotPoint(x, z, 0, 0.48, angle)
  box('trim', stepX, y + 0.045, stepZ, 0.28, 0.05, 0.14, n, 0, angle, tier)

  put('hex', 'wall', x, y + 0.18, z, 0.39, 0.11, 0.39, n, angle, 0, null, tier)
  for (let k = 0; k < 6; k++) {
    const a = angle + (k * Math.PI) / 3 + Math.PI / 6
    const px = x + Math.cos(a) * 0.34
    const pz = z + Math.sin(a) * 0.34
    put('taperCyl', 'wall', px, y + 0.44, pz, 0.04, 0.44, 0.04, n, 0, 0, null, tier)
    box('trim', px, y + 0.67, pz, 0.085, 0.04, 0.085, n, 0, a, tier)
  }

  cyl('trim', x, y + 0.28, z, 0.16, 0.14, n, 0, tier)
  cyl('amber', x, y + 0.46, z, 0.135, 0.24, n, 1.35, tier)
  put('conifer', 'metal', x, y + 0.61, z, 0.3, 0.06, 0.3, n, angle, 0, null, tier)

  put('hex', 'trim', x, y + 0.71, z, 0.43, 0.065, 0.43, n, angle, 0, null, tier)
  cyl('copper', x, y + 0.77, z, 0.38, 0.055, n, 0, tier)
  put('dome', 'dome', x, y + 0.79, z, 0.35, 0.31, 0.35, n, 0, 0, null, tier)
  put('hipCap', 'copper', x, y + 1.13, z, 0.14, 0.09, 0.14, n, angle, 0, null, tier)
  cyl('metal', x, y + 1.2, z, 0.018, 0.09, n, 0, tier)
  box('amber', x, y + 1.25, z, 0.045, 0.045, 0.045, n, 1.1, 0, tier)
  buildHostPennant(ctx, n, x + 0.28, y + 0.78, z - 0.16)

  signal('review-glow', n, x, y + 0.52, z, 0.95)
}

// 4. Tapestry Observatory
export function buildObservatory(
  ctx: AssetContext,
  n: PlacedCity,
  ox: number,
  y: number,
  oz: number,
  seed: number,
  tier: RenderTier = 'all',
): void {
  const { box, cyl, put, ao } = ctx
  ao(ox, y, oz, 0.92, tier)

  put('hex', 'rock', ox, y + 0.04, oz, 0.44, 0.08, 0.44, n, 0, 0, null, tier)
  put('hex', 'wall', ox, y + 0.3, oz, 0.36, 0.46, 0.36, n, 0, 0, null, tier)
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + Math.PI / 4
    box('trim', ox + Math.cos(a) * 0.33, y + 0.26, oz + Math.sin(a) * 0.33, 0.08, 0.38, 0.08, n, 0, a, tier)
  }
  cyl('copper', ox, y + 0.56, oz, 0.38, 0.07, n, 0, tier)
  const domeRole = seed > 0.45 ? 'dome' : 'copper'
  put('dome', domeRole, ox, y + 0.6, oz, 0.34, 0.34, 0.34, n, 0, 0, null, tier)
  box('metal', ox, y + 0.78, oz, 0.05, 0.28, 0.42, n, 0, 0.3, tier)
  box('metal', ox + 0.08, y + 0.84, oz + 0.16, 0.07, 0.07, 0.28, n, -0.45, 0.3, tier)
  box('amber', ox + 0.11, y + 0.9, oz + 0.27, 0.055, 0.055, 0.02, n, 1.4, 0.3, tier)
  box('amber', ox, y + 0.32, oz + 0.34, 0.11, 0.16, 0.025, n, 1.3, 0, tier)
  box('trim', ox, y + 0.07, oz + 0.44, 0.2, 0.06, 0.12, n, 0, 0, tier)
  box('trim', ox, y + 0.035, oz + 0.51, 0.24, 0.04, 0.12, n, 0, 0, tier)
}

// 5. Resting Cottage (true pitched gable roof + dormer gable + tapered stone chimney); on high or
// steep ground a chalet: narrower, taller, under a steep roof with wide eaves and a balcony.
export function buildCottage(
  ctx: AssetContext,
  n: PlacedCity,
  x: number,
  y: number,
  z: number,
  tier: RenderTier = 'l12',
  chalet = false,
): void {
  const { box, cyl, put, ao } = ctx
  ao(x, y, z, 1.36, tier)

  const w = chalet ? 0.56 : 0.78
  const d = chalet ? 0.5 : 0.62
  const h = chalet ? 0.8 : 0.58
  box('rock', x, y + 0.035, z, w + 0.2, 0.07, d + 0.18, n, 0, 0, tier)
  box('trim', x, y + 0.08, z, w + 0.12, 0.05, d + 0.1, n, 0, 0, tier)
  box('wall', x, y + 0.1 + h / 2, z, w, h, d, n, 0, 0, tier)

  for (const dx of [-w / 2, w / 2]) {
    for (const dz of [-d / 2, d / 2]) {
      box('trunk', x + dx, y + 0.1 + h / 2, z + dz, 0.048, h, 0.048, n, 0, 0, tier)
    }
  }

  // Pitched gable roof + copper ridge crest
  const roofH = chalet ? 0.6 + hash(n.id + 'pitch') * 0.12 : 0.34 + hash(n.id + 'pitch') * 0.1
  const eaves = chalet ? 0.3 : 0.2
  put('gable', 'roof', x, y + h + 0.1 + roofH * 0.5, z, w + eaves, roofH, d + 0.18, n, 0, 0, null, tier)
  box('copper', x, y + h + 0.11 + roofH, z, 0.075, 0.045, d + 0.2, n, 0, 0, tier)

  if (chalet) {
    // Timber balcony across the gable front
    box('trunk', x, y + 0.1 + h * 0.55, z + d / 2 + 0.07, w + 0.06, 0.04, 0.14, n, 0, 0, tier)
    box('trim', x, y + 0.1 + h * 0.55 + 0.08, z + d / 2 + 0.13, w + 0.06, 0.1, 0.025, n, 0, 0, tier)
    box('amber', x, y + 0.1 + h * 0.78, z + d / 2 + 0.012, 0.12, 0.14, 0.02, n, 0.95, 0, tier)
  } else {
    // Dormer with miniature gable roof
    box('wall', x + 0.14, y + h + 0.2, z + d * 0.24, 0.2, 0.17, 0.22, n, 0, 0, tier)
    put('gable', 'roof', x + 0.14, y + h + 0.33, z + d * 0.24, 0.26, 0.1, 0.26, n, 0, 0, null, tier)
    box('amber', x + 0.14, y + h + 0.2, z + d * 0.35 + 0.01, 0.09, 0.1, 0.02, n, 0.95, 0, tier)
  }

  // Tapered stone chimney
  put('taperCyl', 'rock', x - 0.24 * (w / 0.78), y + h + 0.3, z - 0.16, 0.088, 0.42, 0.088, n, 0, 0, null, tier)
  cyl('trim', x - 0.24 * (w / 0.78), y + h + 0.52, z - 0.16, 0.092, 0.042, n, 0, tier)

  for (const dx of [-w * 0.27, w * 0.27]) {
    box('amber', x + dx, y + h * 0.42, z + d / 2 + 0.014, 0.13, 0.17, 0.024, n, 0.85, 0, tier)
    box('trim', x + dx, y + h * 0.42 - 0.1, z + d / 2 + 0.032, 0.17, 0.035, 0.055, n, 0, 0, tier)
    box('leaf', x + dx, y + h * 0.42 - 0.07, z + d / 2 + 0.032, 0.14, 0.035, 0.04, n, 0, 0, tier)
  }
  box('trunk', x, y + 0.24, z + d / 2 + 0.018, 0.14, 0.3, 0.04, n, 0, 0, tier)
  put('gable', 'roof', x, y + 0.43, z + d / 2 + 0.06, 0.24, 0.075, 0.14, n, 0, 0, null, tier)
  buildHostPennant(ctx, n, x + w * 0.34, y + h + 0.1 + roofH * 0.65, z - d * 0.22)
  if (chalet) return

  for (const dx of [-0.36, -0.18, 0.18, 0.36]) {
    box('trim', x + dx, y + 0.1, z + d / 2 + 0.24, 0.035, 0.14, 0.035, n, 0, 0, tier)
  }
  for (const dx of [-0.27, 0.27]) {
    box('trim', x + dx, y + 0.13, z + d / 2 + 0.24, 0.2, 0.028, 0.025, n, 0, 0, tier)
    put('canopy', 'leaf', x + dx, y + 0.09, z + d / 2 + 0.14, 0.18, 0.1, 0.14, n, 0, 0, null, tier)
  }

  cyl('metal', x + 0.42, y + 0.26, z + d / 2 + 0.2, 0.018, 0.46, n, 0, tier)
  box('amber', x + 0.42, y + 0.51, z + d / 2 + 0.2, 0.095, 0.11, 0.095, n, 1.9, 0, tier)
  put('hipCap', 'roof', x + 0.42, y + 0.6, z + d / 2 + 0.2, 0.16, 0.075, 0.16, n, 0, 0, null, tier)
}

/** Whether the ground within `r` of (x, z) is dry: its middle and sixteen points on that circle. */
export function dryWithin(ground: Pick<TerrainSampler, 'isInWater'>, x: number, z: number, r: number): boolean {
  if (ground.isInWater(x, z)) return false
  for (let k = 0; k < 16; k++) {
    const a = (k * Math.PI) / 8
    if (ground.isInWater(x + Math.cos(a) * r, z + Math.sin(a) * r)) return false
  }
  return true
}

export { SITE_FOOTING_RADIUS }

/**
 * Where a building placed at (x, z) stands: there, if the ground its largest
 * footing could cover is dry and no steeper than SITE_SLOPE; otherwise the spot
 * within SITE_REACH that is, nearest first; where no footing fits, as between
 * the arms of a river, the nearest spot whose own ground is dry. When
 * `inCountry` is given, only spots inside the building's own country are
 * considered; when `tooClose` is given, spots that crowd another building are
 * skipped; if no better candidate passes, the building stays at (x, z).
 * Rivers and lakes are never moved for a building; the building moves to the
 * bank.
 */
export function settle(
  sampler: TerrainSampler,
  x: number,
  z: number,
  inCountry?: (x: number, z: number) => boolean,
  tooClose?: (x: number, z: number) => boolean,
): WorldXZ {
  const r = SITE_FOOTING_RADIUS
  let best = { x, z }
  let bestScore = Infinity
  let bank: WorldXZ | null = null
  let bankScore = Infinity
  const consider = (px: number, pz: number, d: number): void => {
    if (inCountry && !inCountry(px, pz)) return
    if (tooClose && tooClose(px, pz)) return
    const sc = d + 2 * Math.max(0, sampler.sampleSlope(px, pz) - SITE_SLOPE)
    if (sc < bestScore && dryWithin(sampler, px, pz, r)) {
      best = { x: px, z: pz }
      bestScore = sc
    } else if (sc < bankScore && !sampler.isInWater(px, pz)) {
      bank = { x: px, z: pz }
      bankScore = sc
    }
  }
  consider(x, z, 0)
  for (let ring = 1; ring <= 8; ring++) {
    const d = (ring / 8) * SITE_REACH
    if (d >= bestScore) break
    for (let k = 0; k < 16; k++) {
      const a = (k * Math.PI) / 8 + ring * 0.26
      consider(x + Math.cos(a) * d, z + Math.sin(a) * d, d)
    }
  }
  if (tooClose && bestScore === Infinity) {
    for (let ring = 9; ring <= 20; ring++) {
      const d = (ring / 8) * SITE_REACH
      if (d >= bestScore) break
      for (let k = 0; k < 24; k++) {
        const a = (k * Math.PI) / 12 + ring * 0.26
        consider(x + Math.cos(a) * d, z + Math.sin(a) * d, d)
      }
    }
  }
  return bestScore < Infinity ? best : (bank ?? best)
}

export type BuildingForm = keyof typeof FOOTPRINT

export type PlainFiberForm = 'temple' | 'hall' | 'stone' | 'homestead' | 'field'

/** The building form a plain (non-Shuttle) fiber calls for. */
export function plainFiberForm(
  f: Pick<PlacedPlainFiber, 'isDirectory' | 'isDecision' | 'status' | 'citers'>,
): PlainFiberForm {
  if ((f.citers ?? 0) >= SUMMIT_TEMPLE_CITERS) return 'temple'
  if (f.isDirectory) return 'hall'
  if (f.isDecision) return 'stone'
  return f.status === 'closed' ? 'field' : 'homestead'
}

/**
 * Summit temple with a beacon fire for fibers with 16 or more external citers
 * (~0.35 world units wide, ~0.4 tall + brazier flame at PROP). Built from
 * existing instanced primitives so it adds zero draw calls.
 */
export function buildSummitTemple(
  ctx: AssetContext,
  owner: PickOwner,
  x: number,
  y: number,
  z: number,
  tier: RenderTier = 'l12',
): number {
  const { box, cyl, put, ao } = ctx
  ao(x, y, z, 1.48, tier)

  // Three-step hexagonal stone stylobate
  put('hex', 'rock', x, y + 0.045, z, 0.64, 0.09, 0.64, owner, 0, 0, null, tier)
  put('hex', 'trim', x, y + 0.12, z, 0.55, 0.065, 0.55, owner, 0, 0, null, tier)
  put('hex', 'white', x, y + 0.175, z, 0.46, 0.05, 0.46, owner, 0, 0, null, tier)

  // Six slender perimeter columns around a warm inner sanctum
  for (let k = 0; k < 6; k++) {
    const a = (k * Math.PI) / 3 + Math.PI / 6
    const cx = x + Math.cos(a) * 0.37
    const cz = z + Math.sin(a) * 0.37
    put('taperCyl', 'white', cx, y + 0.5, z + Math.sin(a) * 0.37, 0.046, 0.6, 0.046, owner, 0, 0, null, tier)
    box('trim', cx, y + 0.81, cz, 0.095, 0.04, 0.095, owner, 0, a, tier)
  }
  put('hex', 'wall', x, y + 0.4, z, 0.22, 0.4, 0.22, owner, 0, 0, null, tier)
  cyl('amber', x, y + 0.46, z, 0.14, 0.26, owner, 1.45, tier)

  // Architrave + copper sanctuary dome
  put('hex', 'trim', x, y + 0.86, z, 0.48, 0.075, 0.48, owner, 0, 0, null, tier)
  cyl('copper', x, y + 0.92, z, 0.43, 0.05, owner, 0, tier)
  put('dome', 'copper', x, y + 0.95, z, 0.4, 0.34, 0.4, owner, 0, 0, null, tier)

  // Elevated bronze brazier + summit beacon fire
  put('taperCyl', 'metal', x, y + 1.35, z, 0.14, 0.16, 0.14, owner, 0, 0, null, tier)
  cyl('metal', x, y + 1.44, z, 0.2, 0.055, owner, 0, tier)
  cyl('amber', x, y + 1.49, z, 0.16, 0.06, owner, 3.4, tier)
  put('hipCap', 'amber', x, y + 1.69, z, 0.24, 0.38, 0.24, owner, 0, 3.8, null, tier)
  put('hipCap', 'active', x, y + 1.64, z, 0.18, 0.28, 0.18, owner, Math.PI / 4, 3.2, null, tier)

  return y + 1.88
}

/**
 * Place a plain (non-Shuttle) fiber's building on its ground, instanced and
 * lean so thousands of fibers stay inside the phone triangle budget:
 * - Summit (citers >= 16) -> summit temple with beacon fire (visible from continent zoom in)
 * - Directory index -> hall with spire (48 tris, visible from continent zoom in)
 * - Decision -> standing stone (32 tris, visible at district/street zoom)
 * - Open plain fiber -> homestead or alpine chalet (40 tris, visible from region zoom in)
 * - Closed plain fiber -> cultivated field strip (12 tris, no shadow, district/street zoom)
 */
/** Colour palette (wet / dry hex) for closed plain fibers' field strips by land-cover family. */
const FIELD_FAMILY_COLORS: Readonly<Record<LandCoverFamily, readonly [string, string]>> = {
  woodland: ['#4c703c', '#74704d'],
  farmland: ['#a8924e', '#bca872'],
  pasture: ['#6e964b', '#b29e58'],
  heath: ['#6c5864', '#8e7c64'],
  wetland: ['#487658', '#968c72'],
  steppe: ['#84905e', '#c4a46a'],
  orchard: ['#587c3e', '#868258'],
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

function lerpHex(a: string, b: string, t: number): string {
  const c = Math.max(0, Math.min(1, t))
  const ar = parseInt(a.slice(1, 3), 16)
  const ag = parseInt(a.slice(3, 5), 16)
  const ab = parseInt(a.slice(5, 7), 16)
  const br = parseInt(b.slice(1, 3), 16)
  const bg = parseInt(b.slice(3, 5), 16)
  const bb = parseInt(b.slice(5, 7), 16)
  const r = Math.round(ar + (br - ar) * c)
  const g = Math.round(ag + (bg - ag) * c)
  const bl = Math.round(ab + (bb - ab) * c)
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl.toString(16).padStart(2, '0')}`
}

export function buildPlainFiberStructure(
  world: AssetContext,
  f: PlacedPlainFiber,
  coverSpec?: RegionCoverSpec,
): number {
  const { x, z } = f
  const form = plainFiberForm(f)
  const h0 = world.sampleHeight(x, z)
  const seed = hash(f.uid || f.id)
  const family = coverSpec?.family ?? null
  const wetness = coverSpec?.wetness ?? 0.5

  const e = SITE_GRADIENT_SPAN
  const gx = (world.sampleHeight(x + e, z) - world.sampleHeight(x - e, z)) / (2 * e)
  const gz = (world.sampleHeight(x, z + e) - world.sampleHeight(x, z - e)) / (2 * e)
  const slope = Math.hypot(gx, gz)

  if (form === 'field') {
    const alpine = h0 - SEA_Y > 1.45
    const orient = coverSpec?.variant.fieldOrient ?? (Math.floor(seed * 6) * Math.PI) / 3
    const tilted = slope > 0.12
    const turn = tilted ? Math.atan2(-gx, -gz) : orient + (seed > 0.72 ? Math.PI * 0.5 : 0)
    const ctx = site(world, x, h0, z, PROP, turn)
    const fScale = coverSpec?.variant.fieldSize ?? 1
    const w = alpine
      ? 0.38 + (seed % 0.16)
      : (family === 'orchard' ? 0.72 : 0.62 + (seed % 0.2) * 0.75) * Math.min(1.15, Math.max(0.85, fScale))
    const d = alpine ? 0.28 + ((seed * 5.1) % 0.12) : family === 'orchard' ? 0.24 : 0.34 + ((seed * 7.3) % 0.12)
    const pair = family ? FIELD_FAMILY_COLORS[family] : null
    const customCol = alpine ? '#7d8388' : pair ? lerpHex(pair[1], pair[0], wetness) : null
    const drop = tilted ? 0 : slope * Math.hypot(w, d) * 0.5
    const stripH = 0.055 + drop
    const item = ctx.put('box', 'field', x, h0 + 0.015 - drop * 0.5, z, w, stripH, d, f, 0, 0, customCol, 'l2_only')
    if (tilted) item.slope = Math.atan(slope)
    f.elevation = h0
    return h0 + 0.06 * PROP
  }

  const chalet = form === 'homestead' && (h0 - SEA_Y > CHALET_HEIGHT || slope > CHALET_SLOPE)
  const half = FOOTPRINT[chalet ? 'chalet' : form]
  const on = (turn: number) => {
    const ctx = site(world, x, h0, z, PROP, turn)
    return { ctx, ...groundUnder(ctx, x, z, half, footingReach(ctx.scale, half)) }
  }
  let g = on((Math.floor(seed * 6) * Math.PI) / 3)
  if ((g.base - g.low) * PROP >= STEP_RELIEF) {
    let turn = Math.atan2(-gx, -gz)
    const r = half * PROP + FOOTING.margin
    if (world.sampleHeight(x + Math.sin(turn) * r, z + Math.cos(turn) * r) > world.sampleHeight(x - Math.sin(turn) * r, z - Math.cos(turn) * r)) {
      turn += Math.PI
    }
    g = on(turn)
  }
  const { ctx, base, low } = g
  const elevation = h0 + (base - h0) * PROP
  f.elevation = elevation

  if (form === 'temple') {
    const tier: RenderTier = 'l12'
    buildFooting(ctx, f, x, base, low, z, half, tier, family)
    const top = buildSummitTemple(ctx, f, x, base, z, tier)
    return h0 + (top - h0) * PROP
  }

  if (form === 'hall') {
    const tier: RenderTier = f.depth <= 1 ? 'l12' : 'r_close'
    buildFooting(ctx, f, x, base, low, z, half, tier, family)
    const w = 0.88
    const d = 0.68
    const h = 0.68
    const roofH = 0.42
    const spireH = 0.48 + Math.min(0.45, Math.log2(1 + Math.max(1, f.citers + 2)) * 0.1)
    ctx.box('wall', x, base + h * 0.5, z, w, h, d, f, 0, 0, tier)
    ctx.put('gable', 'roof', x, base + h + roofH * 0.5, z, w + 0.18, roofH, d + 0.16, f, 0, 0, null, tier)
    ctx.put('hipCap', 'copper', x, base + h + roofH + spireH * 0.45, z, 0.24, spireH, 0.24, f, 0, 0, null, tier)
    return h0 + (base + h + roofH + spireH - h0) * PROP
  }

  if (form === 'stone') {
    const tier: RenderTier = 'l2_only'
    buildFooting(ctx, f, x, base, low, z, half, tier, family)
    const h = 0.64 + (seed % 0.18)
    ctx.box('rock', x, base + h * 0.5, z, 0.24, h, 0.18, f, 0, 0, tier)
    ctx.put('hipCap', 'white', x, base + h + 0.09, z, 0.24, 0.18, 0.18, f, 0, 0, null, tier)
    return h0 + (base + h + 0.18 - h0) * PROP
  }

  // Open plain fiber -> lean homestead (3-4 primitives: ground-fitted footing + walls + gable roof; chalet on high/steep ground).
  const tier: RenderTier = 'r_in'
  buildFooting(ctx, f, x, base, low, z, half, tier, family)
  const w = chalet ? 0.5 : 0.68
  const d = chalet ? 0.44 : 0.54
  const h = chalet ? 0.62 : 0.44
  const roofH = chalet ? 0.52 : family === 'steppe' ? 0.22 : 0.3
  const eaves = chalet ? 0.28 : 0.16
  const wallRole = family === 'woodland' && seed > 0.45 ? 'trim' : family === 'steppe' ? 'sand' : 'wall'
  const roofRole = !chalet && seed > 0.72 ? 'copper' : 'roof'
  const roofCustom = chalet ? '#6b563e' : null
  ctx.box(wallRole, x, base + h * 0.5, z, w, h, d, f, 0, 0, tier)
  ctx.put('gable', roofRole, x, base + h + roofH * 0.5, z, w + eaves, roofH, d + 0.14, f, 0, 0, roofCustom, tier)
  return h0 + (base + h + roofH - h0) * PROP
}

/** The building a thread's state (or summit citation standing) calls for. */
export function buildingForm(n: PlacedCity): BuildingForm {
  if ((n.citedBy ?? 0) >= SUMMIT_TEMPLE_CITERS) return 'temple'
  if (n.state === 'closed' || n.state === 'settled') return n.tempered === false ? 'ruin' : 'village'
  if (n.state === 'ask') return 'lighthouse'
  if (n.state === 'review') return 'pavilion'
  if (n.isOrchestrator) return 'citadel'
  return n.state === 'working' ? 'forge' : 'cottage'
}

/** How a thread's building stands on its ground. */
export interface BuildingSite {
  form: BuildingForm
  chalet: boolean
  /** Footprint half-size, builder units. */
  half: number
  /** The building's context: builder units about its ground point, turned to face downhill where it steps. */
  ctx: SiteContext
  /** Floor and lowest ground under the footing, in `ctx`'s units. */
  base: number
  low: number
  /** The floor, world units. */
  elevation: number
}

/**
 * Where a thread's building stands at its settled (x, z): drawn at PROP of its
 * builder's size, its floor at the highest point of its footprint on a footing
 * that reaches below the lowest. Where that footing would step, the building
 * turns to face downhill so its terraces step down the slope; on high or steep
 * ground a resting thread's cottage is a chalet.
 */
export function siteBuilding(world: AssetContext, n: PlacedCity): BuildingSite {
  const { x, z } = n
  const form = buildingForm(n)
  const h0 = world.sampleHeight(x, z)
  const e = SITE_GRADIENT_SPAN
  const gx = (world.sampleHeight(x + e, z) - world.sampleHeight(x - e, z)) / (2 * e)
  const gz = (world.sampleHeight(x, z + e) - world.sampleHeight(x, z - e)) / (2 * e)
  const chalet = form === 'cottage' && (h0 - SEA_Y > CHALET_HEIGHT || Math.hypot(gx, gz) > CHALET_SLOPE)
  const half = FOOTPRINT[chalet ? 'chalet' : form]
  const on = (turn: number) => {
    const ctx = site(world, x, h0, z, PROP, turn)
    return { ctx, ...groundUnder(ctx, x, z, half, footingReach(ctx.scale, half)) }
  }
  const houses = form === 'cottage' || form === 'village'
  let g = on(houses ? (Math.floor(hash(n.id) * 6) * Math.PI) / 3 : 0)
  if ((g.base - g.low) * PROP >= STEP_RELIEF) {
    let turn = Math.atan2(-gx, -gz)
    const r = half * PROP + FOOTING.margin
    if (world.sampleHeight(x + Math.sin(turn) * r, z + Math.cos(turn) * r) > world.sampleHeight(x - Math.sin(turn) * r, z - Math.cos(turn) * r)) {
      turn += Math.PI
    }
    g = on(turn)
  }
  return { form, chalet, half, ...g, elevation: h0 + (g.base - h0) * PROP }
}

/** Half the span over which a site's downhill direction is measured: matches a building footprint's half-width. */
const SITE_GRADIENT_SPAN = 0.15

/** Ground samples per side of a footprint: dense enough to catch triangle vertices and stepped terrace edges on steep slopes. */
const GROUND_GRID = 7

/**
 * The ground under a footprint of half-size `half` centred at (x, z), in `ctx`'s
 * units, sampled on a grid: `base`, its highest point, where the floor goes, so
 * no door is buried; and `low`, the lowest ground within `reach`, where the
 * footing must reach, so nothing floats.
 */
export function groundUnder(ctx: AssetContext, x: number, z: number, half: number, reach = half): { base: number; low: number } {
  let base = -Infinity
  let low = Infinity
  for (let i = 0; i < GROUND_GRID; i++) {
    for (let j = 0; j < GROUND_GRID; j++) {
      const u = (2 * i) / (GROUND_GRID - 1) - 1
      const v = (2 * j) / (GROUND_GRID - 1) - 1
      base = Math.max(base, ctx.sampleHeight(x + u * half, z + v * half))
      low = Math.min(low, ctx.sampleHeight(x + u * reach, z + v * reach))
    }
  }
  return { base, low: Math.min(low, base) }
}

/** The footing's outermost reach from a footprint's centre, in the units of a context at `scale`. */
export function footingReach(scale: number, half: number): number {
  return half + FOOTING.margin / scale
}

/**
 * Ground-hugging foundation from a building's floor at `base` down past `low`:
 * - wetland: dark timber corner pilings + recessed crib wall into the marsh;
 * - flat ground: clean stone plinth;
 * - sloped ground: flush recessed undercroft/cellar wall sitting straight into
 *   the slope (timber-faced in woodland, masonry elsewhere) rather than stacked
 *   protruding slabs, with a modest downhill retaining apron inside the footprint.
 */
export function buildFooting(
  ctx: AssetContext,
  owner: PickOwner,
  x: number,
  base: number,
  low: number,
  z: number,
  half: number,
  tier: RenderTier,
  family: LandCoverFamily | null = null,
): void {
  const margin = FOOTING.margin / ctx.scale
  const bottom = low - FOOTING.below / ctx.scale
  const totalH = base - bottom
  const relief = base - low

  if (family === 'wetland') {
    const cribW = 2 * (half + margin * 0.2)
    ctx.box('trunk', x, (base + bottom) / 2, z, cribW * 0.86, totalH, cribW * 0.86, owner, 0, 0, tier)
    const pOff = half + margin * 0.15
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        ctx.box('trunk', x + sx * pOff, (base + bottom) / 2, z + sz * pOff, 0.11, totalH, 0.11, owner, 0, 0, tier)
      }
    }
    return
  }

  if (relief * ctx.scale < STEP_RELIEF) {
    const w = 2 * (half + margin)
    ctx.box('rock', x, (base + bottom) / 2, z, w, totalH, w, owner, 0, 0, tier)
    return
  }

  // Flush recessed undercroft sitting straight into the hillside, never wider than the footprint.
  const wallW = 2 * (half + margin * 0.35)
  const role = family === 'woodland' ? 'trunk' : 'rock'
  ctx.box(role, x, (base + bottom) / 2, z, wallW, totalH, wallW, owner, 0, 0, tier)
  // Low downhill threshold/retaining buttress tucked inside the front margin so the slope anchors visually.
  const apronTop = base - relief * 0.42
  if (apronTop > bottom + 0.02) {
    const apronDepth = Math.max(0.18, half * 0.6)
    const apronZ = z + half + margin * 0.45 - apronDepth * 0.5
    ctx.box('trim', x, (apronTop + bottom) / 2, apronZ, wallW * 0.92, apronTop - bottom, apronDepth, owner, 0, 0, tier)
  }
}

/**
 * Single pitched roof prism for continent zoom (band C, tier `l1_only`),
 * seated on the mid-slope so it keeps compact roof proportions on steep hills
 * and coloured by thread state using existing `gable` material keys.
 */
export function buildRoofPrism(
  ctx: AssetContext,
  n: PlacedCity,
  x: number,
  base: number,
  low: number,
  z: number,
  half: number,
  form: BuildingForm,
  tier: RenderTier = 'l1_only',
): void {
  const w = half * (form === 'ruin' ? 1.5 : 1.85)
  const d = half * (form === 'ruin' ? 1.35 : 1.6)
  const h = form === 'ruin' ? 0.32 : form === 'pavilion' ? 0.56 : form === 'cottage' ? 0.5 : 0.46
  const mid = (base + low) * 0.5
  const role = form === 'pavilion' ? 'dome' : form === 'cottage' ? 'copper' : 'roof'
  const custom = form === 'ruin' ? '#7e766b' : null
  ctx.put('gable', role, x, mid + h * 0.35, z, w, h, d, n, 0, 0, custom, tier)
}

// 6. Tempered Village (pitched gable cottages + organic grove clusters)
export function buildTemperedVillage(
  ctx: SiteContext,
  n: PlacedCity,
  x: number,
  y: number,
  z: number,
  rawH = 0.5,
  tier: RenderTier = 'l12',
): void {
  const { box, put, ao } = ctx
  const seed = hash(n.id + ':v')
  const at = (dx: number, dz: number): [number, number] => [x + dx, z + dz]
  const variant = Math.floor(seed * 4)
  n.scenery = ['village', 'plaza', 'courtyard', 'village'][variant]
  const biome = ctx.biomeOf(n.continent)
  // A grove of the village's own, in the world, so it is sized and sited as any wood is
  const grove = (gx: number, gz: number, count: number, bias: number, seedKey: string): void => {
    const g = ctx.toGround(gx, gz)
    buildGroveCluster(ctx.ground, g.x, g.z, count, VILLAGE_GROVE_SPREAD, 0.36, 0.5, n, biome, bias, tier, seedKey)
  }

  if (hash(n.id + ':green') < 0.56) {
    const [cx, cz] = at(-0.24, -0.18)
    ao(cx, y, cz, 0.72, tier)
    box('rock', cx, y + 0.025, cz, 0.36, 0.03, 0.3, n, 0, 0, tier)
    box('trim', cx, y + 0.045, cz, 0.32, 0.032, 0.26, n, 0, 0, tier)
    box('wall', cx, y + 0.145, cz, 0.27, 0.17, 0.22, n, 0, 0, tier)
    put('gable', seed > 0.38 ? 'roof' : 'copper', cx, y + 0.285, cz, 0.34, 0.13, 0.28, n, 0, 0, null, tier)
    const [hx, hz] = at(-0.2, 0.06)
    put('canopy', 'leaf', hx, y + 0.075, hz, 0.3, 0.1, 0.13, n, 0, 0, null, tier)
    const [gx, gz] = at(0.18, 0.18)
    grove(gx, gz, seed > 0.44 ? 3 : 2, 0.12, n.id + ':gg')
    if (hash(n.id + ':ob') < 0.14) {
      const [ox, oz] = at(0.24, -0.22)
      put('hex', 'rock', ox, y + 0.03, oz, 0.2, 0.06, 0.2, n, 0, 0, null, tier)
      put('taperCyl', 'rock', ox, y + 0.21, oz, 0.062, 0.3, 0.062, n, 0, 0, null, tier)
      box('shared', ox, y + 0.27, oz, 0.11, 0.038, 0.11, n, 0.85, 0, tier)
      put('hipCap', 'white', ox, y + 0.42, oz, 0.1, 0.12, 0.1, n, 0, 0, null, tier)
    }
    return
  }
  ao(x, y, z, 1.05, tier)

  // A farmhouse: low walls under a tall roof, about two thirds of a cottage's height
  const lowCottage = (dx: number, dz: number, w: number, d: number, wallH: number, roofRole = 'roof', rRot = 0, lit = false): void => {
    const [cx, cz] = at(dx, dz)
    const ang = rRot
    const h = wallH * 1.7
    box('trim', cx, y + 0.052, cz, w + 0.05, 0.036, d + 0.05, n, 0, ang, tier)
    box('wall', cx, y + 0.068 + h / 2, cz, w, h, d, n, 0, ang, tier)
    const roofH = Math.min(0.28, Math.max(0.2, w * 0.7))
    put('gable', roofRole, cx, y + 0.068 + h + roofH * 0.5, cz, w + 0.09, roofH, d + 0.08, n, ang, 0, null, tier)
    if (lit) {
      const [wx, wz] = rotPoint(cx, cz, 0, d * 0.5 + 0.008, ang)
      box('amber', wx, y + 0.07 + h * 0.54, wz, 0.065, 0.075, 0.018, n, 0.72, ang, tier)
    }
  }

  if (variant === 0) {
    box('rock', x, y + 0.018, z, 0.84, 0.032, 0.8, n, 0, 0, tier)
    box('trim', x, y + 0.03, z, 0.74, 0.026, 0.7, n, 0, 0, tier)
    box('sand', x, y + 0.042, z, 0.58, 0.018, 0.54, n, 0, 0, tier)
    lowCottage(-0.2, -0.15, 0.34, 0.28, 0.21, 'roof', 0, true)
    lowCottage(0.2, -0.12, 0.28, 0.26, 0.18, 'copper', Math.PI / 2, false)
    const [tx, tz] = at(0.16, 0.2)
    buildTree(ctx, tx, y + 0.035, tz, 0.44, n, seed > 0.5 ? 'cypress' : 'oak', 'leaf', tier)
    const [gx, gz] = at(-0.16, 0.22)
    put('canopy', 'leaf', gx, y + 0.072, gz, 0.28, 0.09, 0.14, n, 0, 0, null, tier)
  } else if (variant === 1) {
    box('rock', x, y + 0.018, z, 0.86, 0.032, 0.82, n, 0, 0, tier)
    box('trim', x, y + 0.03, z, 0.76, 0.026, 0.72, n, 0, 0, tier)
    box('sand', x, y + 0.042, z, 0.6, 0.018, 0.56, n, 0, 0, tier)
    lowCottage(-0.22, 0, 0.28, 0.48, 0.2, 'roof', 0, true)
    const [px, pz] = at(0.06, -0.04)
    put('hex', 'trim', px, y + 0.068, pz, 0.14, 0.05, 0.14, n, 0, 0, null, tier)
    put('hex', 'river', px, y + 0.095, pz, 0.1, 0.025, 0.1, n, 0, 0.2, null, tier)
    const [wx, wz] = at(0.14, -0.32)
    box('trim', wx, y + 0.075, wz, 0.36, 0.07, 0.055, n, 0, 0, tier)
    const [tx, tz] = at(0.22, 0.2)
    buildTree(ctx, tx, y + 0.035, tz, 0.42, n, 'oak', 'meadow', tier)
  } else if (variant === 2) {
    box('meadow', x, y + 0.02, z, 0.76, 0.032, 0.72, n, 0, 0, tier)
    box('rock', x, y + 0.032, z, 0.58, 0.022, 0.54, n, 0, 0, tier)
    box('trim', x, y + 0.042, z, 0.5, 0.018, 0.46, n, 0, 0, tier)
    lowCottage(0, -0.16, 0.42, 0.26, 0.19, seed > 0.5 ? 'roof' : 'copper', 0, true)
    const [hx, hz] = at(0, 0.28)
    put('canopy', 'leaf', hx, y + 0.07, hz, 0.34, 0.09, 0.12, n, 0, 0, null, tier)
    const [t1x, t1z] = at(-0.23, 0.16)
    const [t2x, t2z] = at(0.23, 0.16)
    buildTree(ctx, t1x, y + 0.03, t1z, 0.46, n, 'cypress', 'valley', tier)
    buildTree(ctx, t2x, y + 0.03, t2z, 0.4, n, 'oak', 'leaf', tier)
  } else {
    box('rock', x, y + 0.018, z, 0.84, 0.032, 0.8, n, 0, 0, tier)
    box('trim', x, y + 0.03, z, 0.74, 0.026, 0.7, n, 0, 0, tier)
    lowCottage(0, -0.2, 0.48, 0.26, 0.2, 'roof', 0, true)
    lowCottage(-0.2, 0.12, 0.26, 0.28, 0.17, 'copper', Math.PI / 2, false)
    const [hx, hz] = at(0.28, 0.06)
    put('canopy', 'leaf', hx, y + 0.072, hz, 0.12, 0.09, 0.28, n, 0, 0, null, tier)
    const [tx, tz] = at(0.18, 0.2)
    buildTree(ctx, tx, y + 0.035, tz, 0.42, n, 'cypress', 'leaf', tier)
  }

  if (rawH < 1.38) grove(x + Math.cos(0.65) * 0.66, z + Math.sin(0.65) * 0.66, seed > 0.52 ? 3 : 2, 0.16, n.id + ':vg')
}

// 7. Discarded closed work: weathered corner ruins
export function buildDiscardedRuin(ctx: AssetContext, n: PlacedCity, x: number, y: number, z: number, tier: RenderTier = 'l12'): void {
  const { box, put, ao } = ctx
  const seed = hash(n.id + ':r')
  const angle = (Math.floor(seed * 6) * Math.PI) / 3 + 0.35
  n.scenery = 'ruin'
  ao(x, y, z, 0.52, tier)
  box('rock', x, y + 0.085, z, 0.19, 0.17, 0.16, n, 0, angle, tier)
  box('wall', x + Math.cos(angle + 1.35) * 0.16, y + 0.06, z + Math.sin(angle + 1.35) * 0.16, 0.16, 0.12, 0.14, n, 0, angle + 0.45, tier)
  box('rock', x + Math.cos(angle - 1.25) * 0.15, y + 0.045, z + Math.sin(angle - 1.25) * 0.15, 0.14, 0.09, 0.12, n, 0, angle - 0.35, tier)
  put('canopy', 'leaf', x - Math.cos(angle) * 0.13, y + 0.06, z - Math.sin(angle) * 0.13, 0.18, 0.11, 0.18, n, angle, 0, null, tier)
}

// 8. Harbor Pier & Waterfront Warehouse (pitched gable roof), at a building's scale about the shore at sea level
export function buildHarborPier(
  world: AssetContext,
  shorePt: WorldXZ,
  seaPt: WorldXZ,
  owner: PickOwner,
  tier: RenderTier = 'all',
): void {
  const ctx = site(world, shorePt.x, SEA_Y, shorePt.z, PROP)
  const { box, cyl, put, ao } = ctx
  const angle = Math.atan2(seaPt.x - shorePt.x, seaPt.z - shorePt.z)
  const ux = Math.sin(angle)
  const uz = Math.cos(angle)
  const px = -uz
  const pz = ux

  const wx = shorePt.x - ux * 0.18
  const wz = shorePt.z - uz * 0.18
  const wy = Math.max(-0.14, ctx.sampleHeight(wx, wz) - 0.02)
  ao(wx, wy, wz, 0.92, tier)
  box('rock', wx, wy + 0.05, wz, 0.44, 0.1, 0.34, owner, 0, angle, tier)
  box('wall', wx, wy + 0.21, wz, 0.38, 0.24, 0.28, owner, 0, angle, tier)
  put('gable', 'roof', wx, wy + 0.41, wz, 0.46, 0.17, 0.34, owner, angle, 0, null, tier)
  box('amber', wx + ux * 0.15, wy + 0.22, wz + uz * 0.15, 0.09, 0.1, 0.03, owner, 1.4, angle, tier)

  const dockX = shorePt.x + ux * 0.56
  const dockZ = shorePt.z + uz * 0.56
  const dockY = -0.14
  box('trunk', dockX, dockY, dockZ, 0.26, 0.045, 0.96, owner, 0, angle, tier)
  box('trim', dockX, dockY + 0.025, dockZ, 0.22, 0.02, 0.92, owner, 0, angle, tier)

  for (const t of [-0.34, 0, 0.34]) {
    for (const s of [-0.11, 0.11]) {
      const bx = dockX + ux * t + px * s
      const bz = dockZ + uz * t + pz * s
      cyl('trunk', bx, dockY - 0.08, bz, 0.024, 0.24, owner, 0, tier)
    }
  }
  const headX = shorePt.x + ux * 0.96
  const headZ = shorePt.z + uz * 0.96
  cyl('metal', headX + px * 0.09, dockY + 0.16, headZ + pz * 0.09, 0.018, 0.28, owner, 0, tier)
  box('amber', headX + px * 0.09, dockY + 0.32, headZ + pz * 0.09, 0.075, 0.09, 0.075, owner, 2.2, angle, tier)
  box('trim', dockX - ux * 0.14 - px * 0.06, dockY + 0.07, dockZ - uz * 0.14 - pz * 0.06, 0.1, 0.09, 0.1, owner, 0, angle + 0.2, tier)

  if (owner?.shared) {
    const cx = shorePt.x - ux * 0.24 + px * 0.44
    const cz = shorePt.z - uz * 0.24 + pz * 0.44
    const g = ctx.toGround(cx, cz)
    if (world.sampleHeight(g.x, g.z) > MIN_TREE_Y && !ctx.isInWater(cx, cz)) {
      buildSharedBoundaryCairn(ctx, cx, ctx.sampleHeight(cx, cz), cz, owner, angle, tier)
    }
  }
}

export function buildSharedBoundaryCairn(
  ctx: AssetContext,
  x: number,
  y: number,
  z: number,
  owner: PickOwner,
  angle = 0,
  tier: RenderTier = 'all',
): void {
  const { box, put, ao } = ctx
  ao(x, y, z, 0.56, tier)
  put('hex', 'rock', x, y + 0.035, z, 0.2, 0.07, 0.2, owner, angle, 0, null, tier)
  put('taperCyl', 'trim', x, y + 0.16, z, 0.082, 0.22, 0.082, owner, angle, 0, null, tier)
  box('shared', x, y + 0.23, z, 0.145, 0.05, 0.145, owner, 0.65, angle, tier)
  put('hipCap', 'wall', x, y + 0.3, z, 0.12, 0.09, 0.12, owner, angle, 0, null, tier)
}

// 9. White-Sailed Boats (tapered wooden hull + slender mast + triangular canvas sails)
export function buildSailboatsForLane(ctx: AssetContext, lane: SeaLane, laneIdx: number): void {
  const { box, cyl, put, boats } = ctx
  const seaPts = lane.points.filter(p => p.sea)
  if (seaPts.length < 4) return
  const boatCount = lane.points.length >= 16 ? 2 : 1
  for (let b = 0; b < boatCount; b++) {
    const phase0 = (laneIdx * 0.37 + b * 0.5) % 1
    const dir = b % 2 === 0 ? 1 : -1
    const p0 = seaPts[Math.floor(phase0 * (seaPts.length - 1))]
    const y0 = -0.23
    const hull = put('hull', 'trunk', p0.x, y0 + 0.03, p0.z, 0.21, 0.075, 0.54, null, 0, 0, null, 'all')
    const deck = box('trim', p0.x, y0 + 0.07, p0.z - 0.04, 0.14, 0.028, 0.24, null, 0, 0, 'all')
    const mast = cyl('trunk', p0.x, y0 + 0.25, p0.z + 0.02, 0.016, 0.38, null, 0, 'all')
    const mainSail = put('sail', 'white', p0.x, y0 + 0.26, p0.z - 0.02, 0.04, 0.32, 0.28, null, 0, 0.18, null, 'all')
    const jibSail = put('sail', 'white', p0.x, y0 + 0.22, p0.z + 0.14, 0.03, 0.22, 0.17, null, 0, 0.18, null, 'all')
    const wake = box('foam', p0.x, y0 - 0.015, p0.z - 0.28, 0.18, 0.01, 0.34, null, 0, 0, 'all')
    boats.push({
      pts: seaPts,
      phase0,
      speed: (0.026 + (laneIdx % 3) * 0.006) * dir,
      hull,
      deck,
      mast,
      mainSail,
      jibSail,
      wake,
      y0,
    })
  }
}

// 10. Cover-driven stand-up flora: wood-edge trees, orchard rows, sparse pasture/wetland
// trees, estate & hamlet hedges, and wetland reeds — compacted into existing chunked batches.
export function buildCoverFlora(
  ctx: AssetContext,
  atlas: AtlasLayout,
  sampler: TerrainSampler,
  mountainField: MountainField,
  coverSpecs: ReadonlyMap<string, RegionCoverSpec>,
  ownerForL3: (m: MicroHex) => PickOwner,
  blocked: Clearance,
): void {
  const { box, put, sampleHeight, sampleSlope, isInWater } = ctx
  const l3Radius = RADIUS * 0.5
  const l3ByKey = new Map<string, MicroHex>()
  for (const m of atlas.level3) l3ByKey.set(key(m), m)
  const regionById = new Map(atlas.regions.map(r => [r.id, r]))

  const cornerAngles = [0, 1, 2, 3, 4, 5].map(k => (k * Math.PI) / 3 - Math.PI / 6)

  for (const m of atlas.level3) {
    const mk = key(m)
    if (mountainField.l2.has(m.parentTile)) continue
    const rid = m.region ?? m.area
    const spec = coverSpecs.get(rid)
    const family = spec?.family ?? null
    const wet = spec?.wetness ?? 0.5
    const canopy = spec?.variant.canopyDensity ?? 1
    const orient = spec?.variant.fieldOrient ?? 0
    const owner = ownerForL3(m)
    const h0 = hash(mk + ':cf0')
    const h1 = hash(mk + ':cf1')
    const h2 = hash(mk + ':cf2')

    // 1. Hedges on estate boundaries (depth >= 3 regions sharing an edge with another region).
    const myDepth = regionById.get(rid)?.depth ?? 0
    for (let dir = 0; dir < 6; dir++) {
      const [dq, dr] = DIRECTIONS[dir]
      const nbKey = `${m.q + dq},${m.r + dr}`
      if (mk >= nbKey) continue
      const nb = l3ByKey.get(nbKey)
      if (!nb || nb.continent !== m.continent) continue
      const nbRid = nb.region ?? nb.area
      if (nbRid === rid) continue
      const nbDepth = regionById.get(nbRid)?.depth ?? 0
      if (Math.max(myDepth, nbDepth) < 3) continue
      if (hash(mk + ':hd:' + dir) > 0.62) continue
      const a0 = cornerAngles[dir]
      const a1 = cornerAngles[(dir + 1) % 6]
      const mx = m.x + l3Radius * 0.5 * (Math.cos(a0) + Math.cos(a1))
      const mz = m.z + l3Radius * 0.5 * (Math.sin(a0) + Math.sin(a1))
      if (blocked(mx, mz, 0.14) || isInWater(mx, mz) || sampleSlope(mx, mz) > 0.45) continue
      const my = sampleHeight(mx, mz)
      if (my < MIN_TREE_Y || my > 1.25) continue
      const ang = Math.atan2(Math.cos(a1) - Math.cos(a0), Math.sin(a1) - Math.sin(a0))
      const hedgeRole =
        family === 'heath' || family === 'steppe'
          ? 'rock'
          : hash(mk + ':hr:' + dir) < smoothstep(0.1, 0.4, wet)
            ? 'leaf'
            : 'trim'
      box(hedgeRole, mx, my + 0.032, mz, 0.055, 0.064, l3Radius * 0.68, owner, 0, ang, 'l2_only')
    }

    if (isInWater(m.x, m.z) || sampleSlope(m.x, m.z) > MAX_TREE_SLOPE) continue
    const gy = sampleHeight(m.x, m.z)
    if (gy < MIN_TREE_Y || gy > 1.28) continue

    // Reeds along lake margins (any country, denser in wetland).
    if (gy < 0.65 && h0 < (family === 'wetland' ? 0.65 : 0.35)) {
      let nearLake = false
      for (let dir = 0; dir < 6; dir++) {
        const a = cornerAngles[dir]
        if (sampler.isInLake(m.x + Math.cos(a) * l3Radius * 1.1, m.z + Math.sin(a) * l3Radius * 1.1)) {
          nearLake = true
          break
        }
      }
      if (nearLake && !blocked(m.x, m.z, 0.12)) {
        const reedRole = hash(mk + ':lrr') < smoothstep(0.1, 0.4, wet) ? 'valley' : 'crop'
        for (let b = 0; b < 3; b++) {
          const bx = m.x + (b - 1) * 0.028
          const bz = m.z + (h1 - 0.5) * 0.12
          const bh = 0.062 + (b === 1 ? 0.026 : 0.008)
          box(reedRole, bx, gy + bh * 0.5, bz, 0.022, bh, 0.022, owner, 0, b * 0.4, 'l2_only')
        }
      }
    }

    // 2. Family-driven stand-up flora (only what stands up; shader paints the continuous cover).
    if (family === 'woodland') {
      // Detect wood edge: borders another family, coast, river, or shader macro clearing.
      let isEdge = m.coast || m.river
      if (!isEdge) {
        for (let dir = 0; dir < 6; dir++) {
          const nb = l3ByKey.get(`${m.q + DIRECTIONS[dir][0]},${m.r + DIRECTIONS[dir][1]}`)
          if (!nb) {
            isEdge = true
            break
          }
          const nbFam = coverSpecs.get(nb.region ?? nb.area)?.family ?? null
          if (nbFam !== 'woodland') {
            isEdge = true
            break
          }
        }
      }
      const clearingNoise = fbm2(m.x * 0.18 + 3.1, m.z * 0.18 - 2.4)
      if (!isEdge && clearingNoise > 0.24) isEdge = true

      const chance = isEdge ? Math.min(0.88, 0.52 * canopy) : Math.min(0.42, 0.22 * canopy)
      if (h0 < chance) {
        const tier: RenderTier = isEdge ? 'r_in' : 'l2_only'
        const cnt = isEdge && h1 < 0.45 ? 2 : 1
        for (let t = 0; t < cnt; t++) {
          const ang = h2 * Math.PI * 2 + t * 2.6
          const rad = 0.12 + hash(`${mk}:wr${t}`) * 0.26
          const px = m.x + Math.cos(ang) * rad
          const pz = m.z + Math.sin(ang) * rad
          if (blocked(px, pz, TREE_CLEAR) || isInWater(px, pz) || sampleSlope(px, pz) > MAX_TREE_SLOPE) continue
          const py = sampleHeight(px, pz)
          if (py < MIN_TREE_Y || py > 1.32) continue
          // Dry woodland shifts gradually to pines & olive scrub; wet woodland is lush broadleaf oak.
          const hSp = hash(`${mk}:wsp${t}`)
          const hTn = hash(`${mk}:wtn${t}`)
          const isPine = hSp < 0.24 + 0.54 * (1 - smoothstep(0.15, 0.55, wet))
          const species = isPine ? 'pine' : 'oak'
          const wetTint = smoothstep(0.15, 0.5, wet)
          const tint = isPine
            ? hTn < wetTint
              ? 'spruce'
              : 'valley'
            : hTn < wetTint
              ? h2 > 0.65
                ? 'canopyLight'
                : 'leaf'
              : 'meadow'
          const sc = (0.58 + hash(`${mk}:ws${t}`) * 0.28) * (0.85 + wet * 0.2)
          buildTree(ctx, px, py, pz, sc, owner, species, tint, tier, ang)
        }
      }
    } else if (family === 'orchard') {
      // Neat aligned orchard rows oriented with county fieldOrient, compact crowns at R+.
      if (h0 < 0.38 * canopy && sampleSlope(m.x, m.z) < 0.34) {
        const co = Math.cos(orient)
        const si = Math.sin(orient)
        const cnt = h1 < 0.5 ? 2 : 1
        for (let t = 0; t < cnt; t++) {
          const off = (t - (cnt - 1) * 0.5) * 0.28
          const px = m.x + co * off
          const pz = m.z + si * off
          if (blocked(px, pz, TREE_CLEAR) || isInWater(px, pz) || sampleSlope(px, pz) > 0.36) continue
          const py = sampleHeight(px, pz)
          if (py < MIN_TREE_Y || py > 1.15) continue
          const tint = hash(`${mk}:otn${t}`) < smoothstep(0.15, 0.45, wet) ? (t % 2 === 0 ? 'canopyLight' : 'leaf') : 'meadow'
          buildTree(ctx, px, py, pz, 0.44 + h2 * 0.12, owner, 'oak', tint, 'r_in', orient)
        }
      }
    } else if (family === 'wetland') {
      // Willows and marsh reed tufts on flat lowland (drier reeds and cypress share rise smoothly as wetness falls).
      if (h0 < 0.18 && gy < 0.55 && !blocked(m.x, m.z, TREE_CLEAR)) {
        const isWillow = hash(mk + ':wsp') < smoothstep(0.15, 0.45, wet)
        buildTree(ctx, m.x, gy, m.z, 0.52 + h1 * 0.18, owner, isWillow ? 'willow' : 'cypress', isWillow ? 'valley' : 'meadow', 'l2_only', h2 * Math.PI * 2)
      } else if (h0 < 0.52 && gy < 0.48 && sampleSlope(m.x, m.z) < 0.22 && !blocked(m.x, m.z, 0.12)) {
        const reedRole = hash(mk + ':wrr') < smoothstep(0.13, 0.43, wet) ? 'valley' : 'crop'
        for (let b = 0; b < 3; b++) {
          const bx = m.x + (b - 1) * 0.032 + (h1 - 0.5) * 0.18
          const bz = m.z + (h2 - 0.5) * 0.18
          const bh = 0.062 + (b === 1 ? 0.028 : 0.008)
          box(reedRole, bx, gy + bh * 0.5, bz, 0.022, bh, 0.022, owner, 0, b * 0.45, 'l2_only')
        }
      }
    } else if (family === 'pasture') {
      // Sparse shade oaks in open meadow.
      if (h0 < 0.11 * canopy && !blocked(m.x, m.z, TREE_CLEAR)) {
        const tint = hash(mk + ':ptn') < smoothstep(0.15, 0.45, wet) ? 'leaf' : 'meadow'
        buildTree(ctx, m.x, gy, m.z, 0.58 + h1 * 0.2, owner, 'oak', tint, 'r_in', h2 * Math.PI * 2)
      }
    } else if (family === 'farmland') {
      // Occasional windbreak cypress/oak at field edges only.
      if (h0 < 0.07 && !blocked(m.x, m.z, TREE_CLEAR)) {
        buildTree(ctx, m.x, gy, m.z, 0.54 + h1 * 0.16, owner, h2 > 0.4 ? 'cypress' : 'oak', 'leaf', 'l2_only', orient)
      }
    } else if (family === 'heath') {
      // Sparse wind-bent moorland pine or heather tussock.
      if (h0 < 0.06 && !blocked(m.x, m.z, TREE_CLEAR)) {
        buildTree(ctx, m.x, gy, m.z, 0.44 + h1 * 0.14, owner, 'pine', 'spruce', 'l2_only', h2 * Math.PI * 2)
      }
    } else if (family === 'steppe') {
      // Dormant steppe is desert (zero trees); tended steppe gains occasional dry cypress scrub smoothly with wetness.
      if (h0 < 0.05 * smoothstep(0.25, 0.55, wet) && !blocked(m.x, m.z, TREE_CLEAR)) {
        buildTree(ctx, m.x, gy, m.z, 0.46 + h1 * 0.14, owner, 'cypress', 'meadow', 'l2_only', h2 * Math.PI * 2)
      }
    } else {
      // Continent seat: light scattered garden trees.
      if (h0 < 0.09 && !blocked(m.x, m.z, TREE_CLEAR)) {
        buildTree(ctx, m.x, gy, m.z, 0.52 + h1 * 0.18, owner, h2 > 0.5 ? 'oak' : 'cypress', 'leaf', 'l2_only', h2 * Math.PI * 2)
      }
    }
  }

  // 3. Hamlet hedges: ring each hamlet cluster (plain fibers with `hamletId`) with 4 low hedge segments at D+.
  const hamlets = new Map<string, PlacedPlainFiber[]>()
  for (const f of atlas.plainFibers) {
    if (!f.hamletId) continue
    let arr = hamlets.get(f.hamletId)
    if (!arr) hamlets.set(f.hamletId, (arr = []))
    arr.push(f)
  }
  for (const [hid, members] of hamlets) {
    if (members.length < 2) continue
    let cx = 0
    let cz = 0
    for (const f of members) {
      cx += f.x
      cz += f.z
    }
    cx /= members.length
    cz /= members.length
    let maxR = 0.22
    for (const f of members) {
      const d = Math.hypot(f.x - cx, f.z - cz)
      if (d > maxR) maxR = d
    }
    const ringR = Math.min(0.68, maxR + 0.16)
    const owner = members[0]
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 2 + hash(hid) * Math.PI
      const hx = cx + Math.cos(a) * ringR
      const hz = cz + Math.sin(a) * ringR
      if (blocked(hx, hz, 0.08) || isInWater(hx, hz) || sampleSlope(hx, hz) > 0.45) continue
      const hy = sampleHeight(hx, hz)
      if (hy < MIN_TREE_Y || hy > 1.25) continue
      put('canopy', 'leaf', hx, hy + 0.028, hz, 0.16, 0.055, 0.075, owner, a + Math.PI / 2, 0, null, 'l2_only')
    }
  }
}

// 12. Riparian Groves & Reed Tufts along Chaikin-smoothed organic river bends and wetland shores
export function buildRiparianFlora(
  ctx: AssetContext,
  sampler: TerrainSampler,
  atlas: AtlasLayout,
  mountainField: MountainField,
  placedBridgePts: WorldXZ[] = [],
  coverSpecs?: ReadonlyMap<string, RegionCoverSpec>,
): void {
  const { box, sampleHeight, sampleSlope, isInWater } = ctx
  const MOUNTAIN_CLASSES = new Set<MountainClass>(['ridge', 'peak', 'high_peak'])

  const cities = atlas.fibers || []
  const nearBlocked = (px: number, pz: number): boolean => {
    for (let i = 0; i < placedBridgePts.length; i++) {
      const b = placedBridgePts[i]
      if (Math.hypot(px - b.x, pz - b.z) < 0.88) return true
    }
    for (let i = 0; i < cities.length; i++) {
      const c = cities[i]
      if (Math.hypot(px - c.x, pz - c.z) < 0.96) return true
    }
    return false
  }

  const placedTrees: WorldXZ[] = []
  const tooCloseTree = (px: number, pz: number): boolean => placedTrees.some(p => Math.hypot(px - p.x, pz - p.z) < 0.65)
  const l3ByKey = new Map(atlas.level3.map(m => [key(m), m]))
  const l3Radius = RADIUS * 0.5

  for (let rIdx = 0; rIdx < sampler.riverPaths.length; rIdx++) {
    const rp = sampler.riverPaths[rIdx]
    const pts = rp.pts
    if (pts.length < 3) continue
    const biome = ctx.biomeOf(rp.continent)

    let nextTreeArc = 0.85
    let nextReedArc = 0.45

    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i]
      const prev = pts[i - 1]
      const next = pts[i + 1]
      const tx = next.x - prev.x
      const tz = next.z - prev.z
      const tLen = Math.hypot(tx, tz) || 1
      const nx = -tz / tLen
      const nz = tx / tLen
      const hw = p.halfW || 0.16

      if (p.arc >= nextReedArc) {
        const cell = l3ByKey.get(key({ q: Math.round((Math.sqrt(3) / 3 * p.x - p.z / 3) / l3Radius), r: Math.round(((2 / 3) * p.z) / l3Radius) }))
        const spec = cell ? coverSpecs?.get(cell.region ?? cell.area) : undefined
        const isWetland = spec?.family === 'wetland'
        const isDry = hash(`rdr:${rIdx}:${i}`) >= smoothstep(0.1, 0.4, spec?.wetness ?? 0.5)
        nextReedArc = p.arc + (isWetland ? 0.38 : 0.62) + hash(`rd:${rIdx}:${i}`) * 0.44
        const side = hash(`rds:${rIdx}:${i}`) > 0.5 ? 1 : -1
        const dist = hw + 0.13 + hash(`rdd:${rIdx}:${i}`) * 0.08
        const rx = p.x + nx * side * dist
        const rz = p.z + nz * side * dist
        if (!nearBlocked(rx, rz) && !sampler.isInLake(rx, rz) && sampleSlope(rx, rz) < 0.55) {
          const ry = sampleHeight(rx, rz)
          if (ry > SEA_Y + 0.08 && ry < 1.1) {
            for (let b = 0; b < 3; b++) {
              const bx = rx + (b - 1) * 0.022 * (tx / tLen)
              const bz = rz + (b - 1) * 0.022 * (tz / tLen)
              const bh = 0.056 + (b === 1 ? 0.028 : 0.008)
              const reedRole = isDry ? 'crop' : b === 1 ? 'canopyLight' : 'valley'
              box(reedRole, bx, ry + bh * 0.5, bz, 0.021, bh, 0.021, rp.owner, 0, b * 0.4, 'l2_only')
            }
          }
        }
      }

      if (p.arc >= nextTreeArc) {
        nextTreeArc = p.arc + 1.15 + hash(`rt:${rIdx}:${i}`) * 0.8
        for (const side of [-1, 1]) {
          const hSide = hash(`rts:${rIdx}:${i}:${side}`)
          if (hSide < 0.42) continue
          const bankDist = Math.max(0.42, Math.min(0.68, hw + 0.25 + hash(`rtd:${rIdx}:${i}:${side}`) * 0.18))
          const px = p.x + nx * side * bankDist
          const pz = p.z + nz * side * bankDist
          if (isInWater(px, pz) || nearBlocked(px, pz) || tooCloseTree(px, pz)) continue
          const s = sampler.sample(px, pz)
          if (s.h < MIN_TREE_Y || s.h > 1.2 || s.slope > MAX_TREE_SLOPE) continue
          const mClass = s.ownTile ? mountainField.l2.get(key(s.ownTile))?.mClass : undefined
          if (mClass && MOUNTAIN_CLASSES.has(mClass)) continue

          const species = hSide > 0.62 ? 'willow' : biome === 'nordic' ? 'pine' : 'oak'
          const tint = species === 'pine' ? 'valley' : hSide > 0.8 ? 'canopyLight' : 'leaf'
          const sc = 0.56 + hash(`rtsc:${rIdx}:${i}:${side}`) * 0.22
          buildTree(ctx, px, s.h, pz, sc, rp.owner, species, tint, 'r_in', hSide * 3.1)
          placedTrees.push({ x: px, z: pz })
        }
      }
    }
  }
}

// 13. Arched Stone & Timber River Bridge where overland roads cross rivers
export function buildRiverBridge(
  ctx: AssetContext,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  waterY: number,
  owner: PickOwner | null,
  tier: RenderTier,
  deckW: number,
): void {
  const { box, sampleHeight } = ctx
  const dx = bx - ax
  const dz = bz - az
  const rawLen = Math.hypot(dx, dz)
  if (rawLen < 0.05) return

  const ux = dx / rawLen
  const uz = dz / rawLen
  const px = -uz
  const pz = ux
  const rot = Math.atan2(dx, dz)
  const mx = (ax + bx) * 0.5
  const mz = (az + bz) * 0.5
  const spanLen = Math.max(0.45, Math.min(1.65, rawLen + 0.1))
  const halfSpan = spanLen * 0.5

  const endAx = mx - ux * halfSpan
  const endAz = mz - uz * halfSpan
  const endBx = mx + ux * halfSpan
  const endBz = mz + uz * halfSpan
  const bankA = sampleHeight(endAx, endAz)
  const bankB = sampleHeight(endBx, endBz)
  const effWaterY = Math.max(waterY, Math.max(bankA, bankB) - 0.02)
  const abutY = Math.max(effWaterY + 0.04, Math.max(bankA, bankB) + 0.018)
  const crownY = Math.max(effWaterY + 0.075, abutY + 0.03)

  const railOff = deckW * 0.46

  for (const sgn of [-1, 1]) {
    const px0 = mx + ux * sgn * (halfSpan - 0.04)
    const pz0 = mz + uz * sgn * (halfSpan - 0.04)
    const pierH = Math.max(0.14, abutY - (waterY - 0.11))
    box('rock', px0, abutY - pierH * 0.5, pz0, deckW + 0.04, pierH, 0.09, owner, 0, rot, tier)
    box('trim', px0, abutY + 0.008, pz0, deckW + 0.05, 0.016, 0.1, owner, 0, rot, tier)
    for (const side of [-1, 1]) {
      const bx0 = px0 + px * side * (railOff + 0.008)
      const bz0 = pz0 + pz * side * (railOff + 0.008)
      box('wall', bx0, abutY + 0.036, bz0, 0.028, 0.05, 0.028, owner, 0, rot, tier)
    }
  }

  const centerLen = spanLen * 0.44
  const rampLen = spanLen * 0.34
  const rampDrop = Math.max(0.025, crownY - abutY)
  const rampSlope = Math.atan2(rampDrop, rampLen)

  box('rock', mx, crownY - 0.016, mz, deckW + 0.01, 0.026, centerLen + 0.04, owner, 0, rot, tier)
  box('road', mx, crownY, mz, deckW - 0.016, 0.014, centerLen + 0.04, owner, 0, rot, tier)

  for (const sgn of [-1, 1]) {
    const off = sgn * (centerLen * 0.5 + rampLen * 0.44)
    const rx = mx + ux * off
    const rz = mz + uz * off
    const ry = (crownY + abutY) * 0.5
    const archItem = box('rock', rx, ry - 0.015, rz, deckW + 0.006, 0.024, rampLen + 0.04, owner, 0, rot, tier)
    archItem.slope = sgn * rampSlope
    const deckItem = box('road', rx, ry, rz, deckW - 0.016, 0.014, rampLen + 0.04, owner, 0, rot, tier)
    deckItem.slope = sgn * rampSlope
  }

  for (const side of [-1, 1]) {
    const ox = px * side * railOff
    const oz = pz * side * railOff
    box('trim', mx + ox, crownY + 0.022, mz + oz, 0.018, 0.03, centerLen + 0.04, owner, 0, rot, tier)
    box('trunk', mx + ox, crownY + 0.039, mz + oz, 0.022, 0.01, centerLen + 0.04, owner, 0, rot, tier)
    for (const sgn of [-1, 1]) {
      const off = sgn * (centerLen * 0.5 + rampLen * 0.44)
      const rx = mx + ux * off + ox
      const rz = mz + uz * off + oz
      const ry = (crownY + abutY) * 0.5
      const wall = box('trim', rx, ry + 0.021, rz, 0.018, 0.028, rampLen + 0.03, owner, 0, rot, tier)
      wall.slope = sgn * rampSlope
      const cap = box('trunk', rx, ry + 0.037, rz, 0.022, 0.009, rampLen + 0.03, owner, 0, rot, tier)
      cap.slope = sgn * rampSlope
    }
  }
}
