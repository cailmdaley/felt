// Classifies terrain tiles (foothill, ridge, peak, high_peak) from the solved
// elevation above sea level for conifer belts and world-zoom peaks.
import { TREE_CLEAR, buildTree, type Clearance } from './assets.js'
import { SEA_Y } from './geomorphology.js'
import { DIRECTIONS, RADIUS, hash, key } from './layout.js'
import type {
  AssetContext,
  AtlasLayout,
  FineTile,
  MountainClass,
  MountainField,
  MountainL1Entry,
  MountainL2Cell,
  MountainStats,
  PickOwner,
  RenderTier,
  TerrainSampler,
} from './types.js'

export const HEX_DIST = Math.sqrt(3) * RADIUS
export const MOUNTAIN_CLASSES = new Set<MountainClass>(['ridge', 'peak', 'high_peak'])

/** Solved elevation above sea thresholds aligned with contour rings (`0.6 + 0.5 * j`). */
const FOOTHILL_H = 0.72
const RIDGE_H = 1.1
const PEAK_H = 1.6
const HIGH_PEAK_H = 2.1

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

/** Classify a solved height above sea level into a mountain tier, or null for lowland. */
export function classifyHeight(hAbove: number): MountainClass | null {
  if (hAbove >= HIGH_PEAK_H) return 'high_peak'
  if (hAbove >= PEAK_H) return 'peak'
  if (hAbove >= RIDGE_H) return 'ridge'
  if (hAbove >= FOOTHILL_H) return 'foothill'
  return null
}

/**
 * Classify L2 tiles and L1 coarse cells from the solved terrain surface.
 * Tiles below `FOOTHILL_H` stay lowland unless they border a ridge/peak tile
 * (forming the foothill conifer apron).
 */
export function classifyMountainField(
  atlas: AtlasLayout,
  sampler: Pick<TerrainSampler, 'sampleHeight'>,
): MountainField {
  const l2 = new Map<string, MountainL2Cell>()
  const stats: MountainStats[] = []

  const heights = new Map<string, number>()
  const primary = new Map<string, MountainClass>()

  for (const t of atlas.level2) {
    if (t.isthmus) continue
    const tk = key(t)
    const hAbove = sampler.sampleHeight(t.x, t.z) - SEA_Y
    heights.set(tk, hAbove)
    const cls = classifyHeight(hAbove)
    if (cls) primary.set(tk, cls)
  }

  for (const c of atlas.continents) {
    const contTiles = atlas.level2.filter(t => t.continent === c.id)
    if (!contTiles.length) continue

    let cRidge = 0
    let cPeak = 0
    let cHigh = 0
    let cFoot = 0

    for (const t of contTiles) {
      if (t.isthmus) continue
      const tk = key(t)
      const hAbove = heights.get(tk) ?? 0
      let cls: MountainClass | null = primary.get(tk) ?? null

      if (!cls) {
        for (const [dq, dr] of DIRECTIONS) {
          const nbCls = primary.get(`${t.q + dq},${t.r + dr}`)
          if (nbCls && MOUNTAIN_CLASSES.has(nbCls)) {
            cls = 'foothill'
            break
          }
        }
      }
      if (!cls) continue

      if (cls === 'high_peak') cHigh++
      else if (cls === 'peak') cPeak++
      else if (cls === 'ridge') cRidge++
      else cFoot++

      l2.set(tk, {
        tile: t,
        key: tk,
        continent: c.id,
        height: hAbove,
        mClass: cls,
      })
    }

    stats.push({
      continent: c.id,
      totalL2: contTiles.length,
      ridge: cRidge,
      peak: cPeak,
      high_peak: cHigh,
      foothill: cFoot,
      mountains: cRidge + cPeak + cHigh,
      l1Mountains: 0,
    })
  }

  const l2ByL1 = new Map<string, FineTile[]>()
  for (const t of atlas.level2) {
    if (!t.cell) continue
    let arr = l2ByL1.get(t.cell)
    if (!arr) l2ByL1.set(t.cell, (arr = []))
    arr.push(t)
  }

  const l1 = new Map<string, MountainL1Entry>()
  for (const c of atlas.level1) {
    if (c.isthmus) continue
    const ck = key(c)
    const chList = l2ByL1.get(ck)
    if (!chList || chList.length === 0) continue

    let mCount = 0
    let fCount = 0
    let maxH = 0
    let wx = 0
    let wz = 0
    let wSum = 0

    for (const t of chList) {
      const mc = l2.get(key(t))
      if (!mc) continue
      if (mc.height > maxH) maxH = mc.height
      if (MOUNTAIN_CLASSES.has(mc.mClass)) {
        mCount++
        const w = 0.5 + mc.height
        wx += t.x * w
        wz += t.z * w
        wSum += w
      } else {
        fCount++
      }
    }

    if (mCount >= 1) {
      const mClass: MountainClass = maxH >= HIGH_PEAK_H ? 'high_peak' : maxH >= PEAK_H ? 'peak' : 'ridge'
      l1.set(ck, {
        cell: c,
        key: ck,
        continent: c.continent,
        height: maxH,
        mClass,
        mCount,
        cx: wSum ? (wx / wSum) * 0.62 + c.x * 0.38 : c.x,
        cz: wSum ? (wz / wSum) * 0.62 + c.z * 0.38 : c.z,
      })
    } else if (fCount >= 1) {
      l1.set(ck, {
        cell: c,
        key: ck,
        continent: c.continent,
        height: maxH,
        mClass: 'foothill',
        mCount: 0,
        cx: c.x,
        cz: c.z,
      })
    }
  }

  for (const st of stats) {
    let l1M = 0
    for (const e of l1.values()) {
      if (e.continent === st.continent && MOUNTAIN_CLASSES.has(e.mClass)) l1M++
    }
    st.l1Mountains = l1M
  }

  return { l2, l1, stats }
}

/**
 * Populate slope-checked foothill & timberline conifer belts on mountain flanks
 * (never floating on steep granite cliffs, submerged in alpine lakes, or standing in a building).
 */
export function buildAlpineConiferBelts(
  ctx: AssetContext,
  mField: MountainField,
  ownerForTile: (t: FineTile) => PickOwner,
  blocked: Clearance,
  tier: RenderTier = 'l12',
): void {
  const { ao, sampleHeight, sampleSlope, isInWater } = ctx

  for (const cell of mField.l2.values()) {
    const t = cell.tile
    const owner = ownerForTile(t)
    const isFoothill = cell.mClass === 'foothill'
    const seedKey = `${tier}:af:${cell.key}`
    const h0 = hash(seedKey + '0')
    const h1 = hash(seedKey + '1')

    const count = isFoothill ? 6 + Math.floor(h1 * 3) : 4 + Math.floor(h1 * 2)
    let placed = 0
    let sumX = 0
    let sumZ = 0
    let sumY = 0

    for (let j = 0; j < count; j++) {
      const a = h0 * 6.28 + j * 2.39996 + (hash(`${seedKey}:ta${j}`) - 0.5) * 0.48
      const r = (0.14 + Math.sqrt((j + 0.35) / count) * 0.72) * (isFoothill ? 1.0 : 0.92)
      const px = t.x + Math.cos(a) * r
      const pz = t.z + Math.sin(a) * r
      if (blocked(px, pz, TREE_CLEAR) || isInWater(px, pz)) continue
      const py = sampleHeight(px, pz)
      const hAbove = py - SEA_Y
      // Stay below high alpine snowline and above coastal beach.
      if (hAbove < 0.22 || hAbove > 1.72) continue
      const sl = sampleSlope(px, pz)
      if (sl > 0.62) continue

      const spHash = hash(`${seedKey}:sp${j}`)
      const isOak = isFoothill && hAbove < 0.7 && spHash > 0.66
      const species = isOak ? 'oak' : 'pine'
      const tint = isOak ? (spHash > 0.84 ? 'canopyLight' : 'leaf') : spHash < 0.68 ? 'spruce' : 'valley'
      // Timberline dwarfing: conifers get slightly more compact higher up the slope.
      const altScale = 1 - smoothstep(0.95, 1.72, hAbove) * 0.32
      const sc = (0.54 + hash(`${seedKey}:ts${j}`) * 0.28) * altScale
      buildTree(ctx, px, py, pz, sc, owner, species, tint, tier, spHash * Math.PI * 2)
      placed++
      sumX += px
      sumZ += pz
      sumY += py
    }
    if (placed >= 2) {
      ao(sumX / placed, sumY / placed, sumZ / placed, isFoothill ? 1.15 : 0.85, tier)
    }
  }
}
