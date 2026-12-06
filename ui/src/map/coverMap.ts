// Land cover map and per-region parameter textures built in the worker and
// cached per continent island.
//
// Global RGBA8 cover texture (~4 texels per L3 cell over the land box):
//   R, G : 16-bit dense DFS `pre` id of the owning land region (0 = sea)
//   B    : unsigned world distance to the exact corner-cut region border (0..COVER_MAX_BORDER_DIST)
//   A    : local building density (0..255)
//
// Small 256 x H RGBA8 region parameter textures indexed by dense `pre`:
//   regionMeta    : R = county hue shift (±6° centered at 128), G, B = country dS/dL in [-1, 1], A = depth (0..3)
//   regionCover   : R = familyCode (bits 0..2) | fieldSizeQ (bits 3..7), G = wetness (0..255), B = fieldOrient (0..pi), A = canopyDensity (0.65..1.35)
//   regionParents : R, G = 16-bit country `pre`, B, A = 16-bit county `pre`

import { COUNTRY_TINTS, resolveRegionCovers } from './country.js'
import { DIRECTIONS, RADIUS, hashString, key, unworld } from './layout.js'
import type { AtlasLayout, MicroHex, PlacedRegion, WorldXZ } from './types.js'

/** World units per cover-map texel (~4 texels across a 0.97-unit L3 cell). */
export const COVER_TEXEL_SIZE = 0.25
/** Maximum cover texture edge length (px) to stay inside mobile WebGL limits. */
export const COVER_MAX_DIM = 2048
/** World distance encoded by B = 255 in the cover texture. */
export const COVER_MAX_BORDER_DIST = 1.0
/** Fixed width of the 2D per-region parameter textures (256 x rows). */
export const COVER_REGION_TEX_WIDTH = 256
/** Maximum county hue shift encoded in `regionMeta.r` (±6° in turns, with exact 0 at byte 128). */
export const COVER_MAX_HUE_SHIFT = 6 / 360

const L3_RADIUS = RADIUS * 0.5
const CUT_DIST = 0.75 * L3_RADIUS
const CUT_DIST2 = CUT_DIST * CUT_DIST

const CORNER_ANGLES = Array.from({ length: 6 }, (_, k) => (k * Math.PI) / 3 - Math.PI / 6)
const CORNER_COS = CORNER_ANGLES.map(Math.cos)
const CORNER_SIN = CORNER_ANGLES.map(Math.sin)
const CORNER_DQ = [2, 1, -1, -2, -1, 1] as const
const CORNER_DR = [-1, 1, 2, 1, -1, -2] as const

/** Cached cover raster for one continent island (persisted per continent in IndexedDB). */
export interface LandmassCover {
  ix0: number
  iz0: number
  width: number
  height: number
  /** 1-based local region id -> PlacedRegion.id (`localRegionIds[localId - 1]`). */
  localRegionIds: string[]
  /** RGBA8 texels: R,G = local region id (0 = sea), B = border dist, A = building density. */
  data: Uint8Array
}

/** Compact region metadata row indexed by dense 1-based DFS `pre`. */
export interface CoverRegionEntry {
  id: string
  continent: string
  area: string
  pre: number
  post: number
  depth: number
  shared: boolean
  /** Land-cover family code: 0 = seat, 1..7 = woodland/farmland/pasture/heath/wetland/steppe/orchard. */
  familyCode: number
  /** Continuous land wetness in [0, 1] derived from recency. */
  wetness: number
}

/** Global cover map + per-region parameter textures transferred from the worker to the page. */
export interface CoverMapData {
  minX: number
  minZ: number
  texelSize: number
  width: number
  height: number
  /** Global RGBA8 cover map (`width * height * 4`). */
  data: Uint8Array
  /** Number of land-owning regions (`1 .. regionCount`; 0 is sea). */
  regionCount: number
  /** Height of the 256-wide region data textures. */
  regionRows: number
  /** 256 x regionRows RGBA8: R = county hue shift (±6°, 0 at byte 128), G,B = country dS/dL, A = depth. */
  regionMeta: Uint8Array
  /** 256 x regionRows RGBA8: R = family|fieldSize, G = wetness, B = fieldOrient, A = canopyDensity. */
  regionCover: Uint8Array
  /** 256 x regionRows RGBA8: R,G = 16-bit country pre, B,A = 16-bit county pre. */
  regionParents: Uint8Array
  /** Dense region list (`regions[pre - 1]` for `pre = 1..regionCount`). */
  regions: CoverRegionEntry[]
}

/** Cache key covering everything a landmass's cover raster reads (L3 ownership, continent membership, and building density). */
export function landmassCoverKey(cells: readonly MicroHex[], buildings: readonly WorldXZ[]): string {
  const parts: string[] = []
  for (let i = 0; i < cells.length; i++) {
    const m = cells[i]
    parts.push(`${m.q},${m.r}:${m.continent}:${m.region ?? m.area}`)
  }
  parts.push('|')
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]
    parts.push(`${Math.floor(b.x / COVER_TEXEL_SIZE)},${Math.floor(b.z / COVER_TEXEL_SIZE)}`)
  }
  return hashString(parts.join(';'))
}

/** Minimum squared distance from point `(px, pz)` to line segment `(ax, az)-(bx, bz)`. */
function pointToSegmentDist2(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax
  const dz = bz - az
  const len2 = dx * dx + dz * dz
  if (len2 <= 1e-12) return (px - ax) * (px - ax) + (pz - az) * (pz - az)
  let t = ((px - ax) * dx + (pz - az) * dz) / len2
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const qx = ax + t * dx
  const qz = az + t * dz
  return (px - qx) * (px - qx) + (pz - qz) * (pz - qz)
}

interface BorderSeg {
  ax: number
  az: number
  bx: number
  bz: number
}

/**
 * Rasterize one continent island's cover map on the global `COVER_TEXEL_SIZE`
 * grid: exact corner-cut region ownership in R,G, exact Euclidean distance to
 * the corner-cut region/coast boundary in B, and splatted building density in A.
 */
export function buildLandmassCover(cells: readonly MicroHex[], buildings: readonly WorldXZ[]): LandmassCover {
  if (cells.length === 0) {
    return { ix0: 0, iz0: 0, width: 1, height: 1, localRegionIds: [], data: new Uint8Array(4) }
  }

  const localRegionIds: string[] = []
  const localIdByReg = new Map<string, number>()
  const cellMap = new Map<string, { m: MicroHex; localId: number; cx: number; cz: number }>()

  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity

  for (let i = 0; i < cells.length; i++) {
    const m = cells[i]
    const rid = m.region ?? m.area
    let lid = localIdByReg.get(rid)
    if (lid === undefined) {
      lid = localRegionIds.length + 1
      localIdByReg.set(rid, lid)
      localRegionIds.push(rid)
    }
    const cx = Math.sqrt(3) * L3_RADIUS * (m.q + m.r / 2)
    const cz = 1.5 * L3_RADIUS * m.r
    cellMap.set(key(m), { m, localId: lid, cx, cz })
    if (cx < minX) minX = cx
    if (cx > maxX) maxX = cx
    if (cz < minZ) minZ = cz
    if (cz > maxZ) maxZ = cz
  }

  // Pad around all L3 cells so coastal texels have sea (0) neighbors and clean distance gradients.
  const pad = L3_RADIUS + COVER_MAX_BORDER_DIST + COVER_TEXEL_SIZE
  const ix0 = Math.floor((minX - pad) / COVER_TEXEL_SIZE)
  const iz0 = Math.floor((minZ - pad) / COVER_TEXEL_SIZE)
  const ix1 = Math.ceil((maxX + pad) / COVER_TEXEL_SIZE)
  const iz1 = Math.ceil((maxZ + pad) / COVER_TEXEL_SIZE)
  const width = Math.max(1, ix1 - ix0)
  const height = Math.max(1, iz1 - iz0)

  // Precompute per-cell corner-cut targets and exact corner-cut border segments.
  // At corner k of cell m, the two adjacent neighbors are dir[(k+5)%6] and dir[k].
  // A degree-2 land corner (both neighbors belong to the same other land region on the same continent)
  // is corner-cut along the chord between the two edge midpoints ((P - C) . u_k = 0.75 * L3_RADIUS).
  type CornerAcc = {
    x: number
    z: number
    mids: Array<{ x: number; z: number }>
    hasCoast: boolean
  }
  const atCorner = new Map<string, CornerAcc>()
  const cellCuts = new Map<string, Uint16Array>()

  const pushCornerEdge = (m: MicroHex, cx: number, cz: number, k: number, isCoast: boolean): void => {
    const kn = (k + 1) % 6
    const ax = cx + L3_RADIUS * CORNER_COS[k]
    const az = cz + L3_RADIUS * CORNER_SIN[k]
    const bx = cx + L3_RADIUS * CORNER_COS[kn]
    const bz = cz + L3_RADIUS * CORNER_SIN[kn]
    const mid = { x: (ax + bx) * 0.5, z: (az + bz) * 0.5 }
    for (const [ci, x, z] of [
      [k, ax, az],
      [kn, bx, bz],
    ] as const) {
      const ck = `${3 * m.q + CORNER_DQ[ci]},${3 * m.r + CORNER_DR[ci]}`
      let entry = atCorner.get(ck)
      if (!entry) {
        entry = { x, z, mids: [], hasCoast: false }
        atCorner.set(ck, entry)
      }
      entry.mids.push(mid)
      if (isCoast) entry.hasCoast = true
    }
  }

  for (const [mk, entry] of cellMap) {
    const { m, localId, cx, cz } = entry
    let cuts: Uint16Array | null = null
    const nbrIds = new Int32Array(6)
    const nbrContSame = new Uint8Array(6)
    for (let k = 0; k < 6; k++) {
      const [dq, dr] = DIRECTIONS[k]
      const ok = key({ q: m.q + dq, r: m.r + dr })
      const across = cellMap.get(ok)
      nbrIds[k] = across ? across.localId : 0
      nbrContSame[k] = across && across.m.continent === m.continent ? 1 : 0
      if (!across) {
        pushCornerEdge(m, cx, cz, k, true)
      } else if (across.localId !== localId) {
        if (mk < ok) pushCornerEdge(m, cx, cz, k, across.m.continent !== m.continent)
      }
    }
    for (let k = 0; k < 6; k++) {
      const kp = (k + 5) % 6
      const rPrev = nbrIds[kp]
      const rNext = nbrIds[k]
      if (rPrev > 0 && rPrev === rNext && rPrev !== localId && nbrContSame[kp] === 1 && nbrContSame[k] === 1) {
        if (!cuts) cuts = new Uint16Array(6)
        cuts[k] = rPrev
      }
    }
    if (cuts) cellCuts.set(mk, cuts)
  }

  // Emit exact border segments (corner-cut only at pure degree-2 internal land corners, matching `cellCuts`).
  const segs: BorderSeg[] = []
  for (const { x, z, mids, hasCoast } of atCorner.values()) {
    if (!hasCoast && mids.length === 2) {
      segs.push({ ax: mids[0].x, az: mids[0].z, bx: mids[1].x, bz: mids[1].z })
    } else {
      for (let i = 0; i < mids.length; i++) {
        segs.push({ ax: mids[i].x, az: mids[i].z, bx: x, bz: z })
      }
    }
  }

  // Bucket border segments into a 1-unit spatial grid for O(1) distance queries per texel.
  const segGrid = new Map<number, number[]>()
  const gridKey = (gx: number, gz: number): number => ((gx + 16384) << 15) | (gz + 16384)
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]
    const gx0 = Math.floor(Math.min(s.ax, s.bx))
    const gx1 = Math.floor(Math.max(s.ax, s.bx))
    const gz0 = Math.floor(Math.min(s.az, s.bz))
    const gz1 = Math.floor(Math.max(s.az, s.bz))
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const gk = gridKey(gx, gz)
        let arr = segGrid.get(gk)
        if (!arr) segGrid.set(gk, (arr = []))
        arr.push(i)
      }
    }
  }

  const data = new Uint8Array(width * height * 4)
  const maxD2 = COVER_MAX_BORDER_DIST * COVER_MAX_BORDER_DIST
  const invMaxD = 255 / COVER_MAX_BORDER_DIST

  for (let tz = 0; tz < height; tz++) {
    const wz = (iz0 + tz + 0.5) * COVER_TEXEL_SIZE
    const gz = Math.floor(wz)
    for (let tx = 0; tx < width; tx++) {
      const wx = (ix0 + tx + 0.5) * COVER_TEXEL_SIZE
      const h = unworld({ x: wx, z: wz }, L3_RADIUS)
      const hk = key(h)
      const entry = cellMap.get(hk)
      let lid = 0
      if (entry) {
        lid = entry.localId
        const cuts = cellCuts.get(hk)
        if (cuts) {
          const dx = wx - entry.cx
          const dz = wz - entry.cz
          if (dx * dx + dz * dz > CUT_DIST2) {
            for (let k = 0; k < 6; k++) {
              const target = cuts[k]
              if (target > 0 && dx * CORNER_COS[k] + dz * CORNER_SIN[k] > CUT_DIST) {
                lid = target
                break
              }
            }
          }
        }
      }

      let bestD2 = maxD2
      const gx = Math.floor(wx)
      for (let oz = -1; oz <= 1; oz++) {
        for (let ox = -1; ox <= 1; ox++) {
          const bucket = segGrid.get(gridKey(gx + ox, gz + oz))
          if (!bucket) continue
          for (let bi = 0; bi < bucket.length; bi++) {
            const s = segs[bucket[bi]]
            const d2 = pointToSegmentDist2(wx, wz, s.ax, s.az, s.bx, s.bz)
            if (d2 < bestD2) bestD2 = d2
          }
        }
      }

      const distByte = bestD2 >= maxD2 ? 255 : Math.max(1, Math.min(255, Math.round(Math.sqrt(bestD2) * invMaxD)))
      const off = (tz * width + tx) * 4
      data[off] = lid & 0xff
      data[off + 1] = (lid >> 8) & 0xff
      data[off + 2] = distByte
      // A (building density) is splatted in the pass below.
    }
  }

  // Splat settled buildings into the A channel (3x3 Gaussian-like kernel).
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]
    const cx = Math.floor(b.x / COVER_TEXEL_SIZE) - ix0
    const cz = Math.floor(b.z / COVER_TEXEL_SIZE) - iz0
    for (let oz = -1; oz <= 1; oz++) {
      const tz = cz + oz
      if (tz < 0 || tz >= height) continue
      for (let ox = -1; ox <= 1; ox++) {
        const tx = cx + ox
        if (tx < 0 || tx >= width) continue
        const w = ox === 0 && oz === 0 ? 72 : ox === 0 || oz === 0 ? 36 : 18
        const off = (tz * width + tx) * 4 + 3
        const next = data[off] + w
        data[off] = next > 255 ? 255 : next
      }
    }
  }

  return { ix0, iz0, width, height, localRegionIds, data }
}

/** Encode county hue shift in `[-COVER_MAX_HUE_SHIFT, +COVER_MAX_HUE_SHIFT]` with exact 0 at byte 128. */
function encodeHueShift(v: number): number {
  return Math.max(1, Math.min(255, 128 + Math.round((v / COVER_MAX_HUE_SHIFT) * 127)))
}

/** Encode a float in `[-halfSpan, halfSpan]` into a byte `0..255`. */
function encodeSigned(v: number, halfSpan: number): number {
  const t = (v / halfSpan + 1) * 0.5
  return Math.max(0, Math.min(255, Math.round(t * 255)))
}

/**
 * Assemble all cached landmass covers into one global RGBA8 cover texture and
 * compact 256-wide per-region metadata/parent textures indexed by dense DFS `pre`.
 */
export function assembleCoverMap(
  atlas: AtlasLayout,
  landmasses: readonly LandmassCover[],
  tints: ReadonlyMap<string, number>,
): CoverMapData {
  const contById = new Map(atlas.continents.map(c => [c.id, c]))

  // Sort land-owning regions in deterministic DFS pre-order grouped by continent.
  const sortedRegions = [...atlas.regions].sort((a, b) => {
    if (a.continent !== b.continent) return a.continent < b.continent ? -1 : 1
    return a.pre - b.pre
  })

  // Ensure every region id referenced by any landmass cover has an entry (fallback for synthetic bundles without atlas.regions).
  const byIdRaw = new Map<string, PlacedRegion>()
  for (const r of sortedRegions) byIdRaw.set(r.id, r)
  for (const lm of landmasses) {
    for (const rid of lm.localRegionIds) {
      if (byIdRaw.has(rid)) continue
      const cont = contById.get(rid)
      const area = !cont ? atlas.continents.flatMap(c => c.areas).find(a => a.id === rid) : undefined
      const synthetic: PlacedRegion = {
        id: rid,
        uid: cont?.uid ?? area?.uid ?? rid,
        name: cont?.name ?? area?.name ?? rid,
        continent: cont?.id ?? area?.continent ?? rid,
        parentId: cont ? null : (area?.continent ?? null),
        depth: cont ? 0 : 1,
        pre: sortedRegions.length,
        post: sortedRegions.length,
        mass: cont?.total ?? area?.mass ?? 1,
        cities: cont?.cities ?? area?.cities ?? 0,
        citers: cont?.citedBy ?? area?.citedBy ?? 0,
        subtreeCiters: cont?.citedBy ?? area?.citedBy ?? 0,
        cells: area?.cells ?? cont?.land ?? 1,
        extent: area?.extent ?? 1,
        x: cont?.x ?? area?.x ?? 0,
        z: cont?.z ?? area?.z ?? 0,
        elevation: area?.elevation ?? 0.3,
        recentRatio: cont?.recentRatio ?? area?.recentRatio ?? 0,
        shared: Boolean(cont?.shared || area?.shared),
      }
      byIdRaw.set(rid, synthetic)
      sortedRegions.push(synthetic)
    }
  }

  // Assign dense 1-based DFS pre numbers (1 .. regionCount).
  const densePreById = new Map<string, number>()
  for (let i = 0; i < sortedRegions.length; i++) {
    densePreById.set(sortedRegions[i].id, i + 1)
  }

  // Compute dense DFS post (max dense pre in subtree), country ancestor, and county ancestor for each region.
  const regionCount = sortedRegions.length
  const densePost = new Uint16Array(regionCount + 1)
  for (let i = 1; i <= regionCount; i++) densePost[i] = i

  const childrenByParent = new Map<string, number[]>()
  for (let i = 0; i < regionCount; i++) {
    const r = sortedRegions[i]
    if (r.parentId && densePreById.has(r.parentId)) {
      let arr = childrenByParent.get(r.parentId)
      if (!arr) childrenByParent.set(r.parentId, (arr = []))
      arr.push(i + 1)
    }
  }
  // Bottom-up post propagation (reverse DFS pre-order guarantees children are processed before parents).
  for (let i = regionCount; i >= 1; i--) {
    const r = sortedRegions[i - 1]
    const kids = childrenByParent.get(r.id)
    if (!kids) continue
    let mx = densePost[i]
    for (let k = 0; k < kids.length; k++) {
      const kp = densePost[kids[k]]
      if (kp > mx) mx = kp
    }
    densePost[i] = mx
  }

  const regionRows = Math.max(1, Math.ceil((regionCount + 1) / COVER_REGION_TEX_WIDTH))
  const regionMeta = new Uint8Array(COVER_REGION_TEX_WIDTH * regionRows * 4)
  const regionCover = new Uint8Array(COVER_REGION_TEX_WIDTH * regionRows * 4)
  const regionParents = new Uint8Array(COVER_REGION_TEX_WIDTH * regionRows * 4)
  // Row 0 (sea): zero county hue shift (byte 128), neutral dS/dL, depth 0, family 0, neutral wetness/variant.
  regionMeta[0] = encodeHueShift(0)
  regionMeta[1] = encodeSigned(0, 1.0)
  regionMeta[2] = encodeSigned(0, 1.0)
  regionMeta[3] = 0
  regionCover[0] = 16 << 3 // family 0, fieldSize ~1.0
  regionCover[1] = 128 // neutral wetness
  regionCover[2] = 0
  regionCover[3] = 128 // canopyDensity 1.0

  const coverSpecs = resolveRegionCovers(sortedRegions)
  const regions: CoverRegionEntry[] = []
  for (let i = 0; i < regionCount; i++) {
    const r = sortedRegions[i]
    const pre = i + 1
    // Walk up parents to find depth-1 country and depth-2 county.
    let cur: PlacedRegion | undefined = r
    let country: PlacedRegion | undefined
    let county: PlacedRegion | undefined
    while (cur) {
      if (cur.depth === 2 && !county) county = cur
      if (cur.depth === 1 && !country) country = cur
      cur = cur.parentId ? byIdRaw.get(cur.parentId) : undefined
    }
    const countryId = country?.id ?? r.continent
    const countryPre = densePreById.get(countryId) ?? pre
    const countyPre = county ? (densePreById.get(county.id) ?? countryPre) : countryPre
    const spec = coverSpecs.get(r.id)!
    const tintIdx = country ? (tints.get(country.id) ?? spec.familyCode) : 0
    const tint = COUNTRY_TINTS[tintIdx] ?? COUNTRY_TINTS[0]

    const off = pre * 4
    regionMeta[off] = encodeHueShift(spec.variant.hueShift)
    regionMeta[off + 1] = encodeSigned(tint[1], 1.0)
    regionMeta[off + 2] = encodeSigned(tint[2], 1.0)
    regionMeta[off + 3] = Math.min(3, r.depth)

    const fieldSizeQ = Math.max(0, Math.min(31, Math.round(((spec.variant.fieldSize - 0.75) / 0.6) * 31)))
    regionCover[off] = (spec.familyCode & 7) | (fieldSizeQ << 3)
    regionCover[off + 1] = Math.max(0, Math.min(255, Math.round(spec.wetness * 255)))
    regionCover[off + 2] = Math.max(0, Math.min(255, Math.round((spec.variant.fieldOrient / Math.PI) * 255)))
    regionCover[off + 3] = Math.max(0, Math.min(255, Math.round(((spec.variant.canopyDensity - 0.65) / 0.7) * 255)))

    regionParents[off] = countryPre & 0xff
    regionParents[off + 1] = (countryPre >> 8) & 0xff
    regionParents[off + 2] = countyPre & 0xff
    regionParents[off + 3] = (countyPre >> 8) & 0xff

    regions.push({
      id: r.id,
      continent: r.continent,
      area: countryId,
      pre,
      post: densePost[pre],
      depth: r.depth,
      shared: r.shared,
      familyCode: spec.familyCode,
      wetness: spec.wetness,
    })
  }

  // Global grid bounding box across all landmasses.
  let minIx = Infinity
  let minIz = Infinity
  let maxIx = -Infinity
  let maxIz = -Infinity
  for (let i = 0; i < landmasses.length; i++) {
    const lm = landmasses[i]
    if (lm.localRegionIds.length === 0) continue
    if (lm.ix0 < minIx) minIx = lm.ix0
    if (lm.iz0 < minIz) minIz = lm.iz0
    if (lm.ix0 + lm.width > maxIx) maxIx = lm.ix0 + lm.width
    if (lm.iz0 + lm.height > maxIz) maxIz = lm.iz0 + lm.height
  }

  if (!Number.isFinite(minIx)) {
    return {
      minX: 0,
      minZ: 0,
      texelSize: COVER_TEXEL_SIZE,
      width: 1,
      height: 1,
      data: new Uint8Array([0, 0, 255, 0]),
      regionCount,
      regionRows,
      regionMeta,
      regionCover,
      regionParents,
      regions,
    }
  }

  const rawW = maxIx - minIx
  const rawH = maxIz - minIz
  const stride = Math.max(1, Math.ceil(Math.max(rawW, rawH) / COVER_MAX_DIM))
  const width = Math.ceil(rawW / stride)
  const height = Math.ceil(rawH / stride)
  const texelSize = COVER_TEXEL_SIZE * stride
  const data = new Uint8Array(width * height * 4)
  // Default sea texels: pre = 0, border dist = 255 (far from land), density = 0.
  for (let i = 2; i < data.length; i += 4) data[i] = 255

  for (let li = 0; li < landmasses.length; li++) {
    const lm = landmasses[li]
    if (lm.localRegionIds.length === 0) continue
    const localToGlobal = new Uint16Array(lm.localRegionIds.length + 1)
    for (let k = 0; k < lm.localRegionIds.length; k++) {
      localToGlobal[k + 1] = densePreById.get(lm.localRegionIds[k]) ?? 0
    }
    const src = lm.data
    const ox = lm.ix0 - minIx
    const oz = lm.iz0 - minIz
    if (stride === 1) {
      for (let tz = 0; tz < lm.height; tz++) {
        const dstRow = (oz + tz) * width + ox
        const srcRow = tz * lm.width
        for (let tx = 0; tx < lm.width; tx++) {
          const sOff = (srcRow + tx) * 4
          const lid = src[sOff] | (src[sOff + 1] << 8)
          const bDist = src[sOff + 2]
          const dOff = (dstRow + tx) * 4
          if (lid > 0) {
            const gPre = localToGlobal[lid]
            data[dOff] = gPre & 0xff
            data[dOff + 1] = (gPre >> 8) & 0xff
            data[dOff + 2] = bDist
            data[dOff + 3] = src[sOff + 3]
          } else if (data[dOff] === 0 && data[dOff + 1] === 0 && bDist < data[dOff + 2]) {
            // Preserve the closest coastal border distance in sea texels around islands.
            data[dOff + 2] = bDist
          }
        }
      }
    } else {
      // Sample each destination texel at its global world center `(minIx + (dx + 0.5) * stride) * COVER_TEXEL_SIZE`.
      const halfStride = Math.floor(stride / 2)
      const dz0 = Math.max(0, Math.ceil((oz - halfStride) / stride))
      const dz1 = Math.min(height - 1, Math.floor((oz + lm.height - 1 - halfStride) / stride))
      const dx0 = Math.max(0, Math.ceil((ox - halfStride) / stride))
      const dx1 = Math.min(width - 1, Math.floor((ox + lm.width - 1 - halfStride) / stride))
      for (let dz = dz0; dz <= dz1; dz++) {
        const tz = dz * stride + halfStride - oz
        const srcRow = tz * lm.width
        const dstRow = dz * width
        for (let dx = dx0; dx <= dx1; dx++) {
          const tx = dx * stride + halfStride - ox
          const sOff = (srcRow + tx) * 4
          const lid = src[sOff] | (src[sOff + 1] << 8)
          const bDist = src[sOff + 2]
          const dOff = (dstRow + dx) * 4
          if (lid > 0) {
            const gPre = localToGlobal[lid]
            data[dOff] = gPre & 0xff
            data[dOff + 1] = (gPre >> 8) & 0xff
            data[dOff + 2] = bDist
            data[dOff + 3] = src[sOff + 3]
          } else if (data[dOff] === 0 && data[dOff + 1] === 0 && bDist < data[dOff + 2]) {
            data[dOff + 2] = bDist
          }
        }
      }
    }
  }

  return {
    minX: minIx * COVER_TEXEL_SIZE,
    minZ: minIz * COVER_TEXEL_SIZE,
    texelSize,
    width,
    height,
    data,
    regionCount,
    regionRows,
    regionMeta,
    regionCover,
    regionParents,
    regions,
  }
}
