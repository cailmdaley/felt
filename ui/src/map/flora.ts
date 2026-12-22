// Procedural trees, groves, cover-driven flora, and riparian foliage for the Fleet diorama.
import type { RegionCoverSpec } from './country.js'
import { DIRECTIONS, RADIUS, hash, key } from './layout.js'
import { smoothstep } from './math.js'
import { TREE } from './scale.js'
import { SEA_Y, fbm2 } from './terrainArrays.js'
import type {
  AssetContext,
  AtlasLayout,
  BiomeId,
  MicroHex,
  MountainClass,
  MountainField,
  PickOwner,
  PlacedPlainFiber,
  RenderTier,
  TerrainSampler,
  WorldXZ,
} from './types.js'

const MAX_TREE_SLOPE = 0.62
export const MIN_TREE_Y = SEA_Y + 0.14
/** The widest tree crown's radius (a tall pine's), world units. */
export const TREE_CLEAR = 0.1

/** Whether a thing of radius `r` at (x, z) would stand in a building, world units. */
export type Clearance = (x: number, z: number, r: number) => boolean

/** Clearance against circles of taken ground: any circle and thing together narrower than a cell. */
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

export function buildGroveCluster(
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

  const keepClear = clearance([...placedBridgePts.map(({ x, z }) => ({ x, z, r: 0.88 })), ...(atlas.fibers || []).map(({ x, z }) => ({ x, z, r: 0.96 }))])
  const nearBlocked = (px: number, pz: number): boolean => keepClear(px, pz, 0)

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
