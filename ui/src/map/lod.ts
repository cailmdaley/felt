// Level-of-detail bands, spatial chunking (24-unit grid), and index / instance
// buffer compaction so terrain is one draw call and dense world/dress batches
// cull to the visible ground box without multiplying draw calls.

import { TIER0, TIER2, VIEW_DIRECTION, screenToGround, type Box, type View, type Viewport } from './camera.js'
import type { BatchGroup, BatchItem, GeometryKind, RenderTier } from './types.js'

/** Region zoom threshold: county borders, plain-fiber homesteads, and near terrain appear at or below this `upp`. */
export const REGION_UPP = 0.05
/** Closer edge of region zoom R: county/estate halls appear here to keep R well inside the 300k phone triangle budget. */
export const REGION_CLOSE_UPP = 0.038
/** Street zoom threshold: every fiber is tappable on touch and plain-fiber names show. */
export const STREET_UPP = 0.014
/** Spatial chunk width (world units) for terrain index compaction. */
export const TERRAIN_CHUNK = 24
/** Spatial chunk width (world units) for compacted instance culling (zero extra draw calls). */
export const INSTANCE_CHUNK = 16
/** Above this `upp` (bands W and C), terrain and shoals use the adaptive far index buffer and shadows are off. */
export const FAR_TERRAIN_UPP = REGION_UPP
/** Zoom at which the continuous near/far terrain vertex geomorph finishes reaching full near relief. */
export const LOD_MORPH_END_UPP = REGION_CLOSE_UPP
/** Zoom at which directional sun shadows reach full intensity after turning on at `REGION_UPP`. */
export const SHADOW_RAMP_END_UPP = 0.044

/**
 * Five zoom bands (W/C/R/D/S) nested inside the interaction camera's tiers:
 * 0 = W (world, > 0.13), 1 = C (continent, 0.05..0.13), 2 = R (region, 0.028..0.05),
 * 3 = D (district, 0.014..0.028), 4 = S (street, <= 0.014).
 */
export function lodBand(upp: number): 0 | 1 | 2 | 3 | 4 {
  if (upp > TIER0) return 0
  if (upp > REGION_UPP) return 1
  if (upp > TIER2) return 2
  if (upp > STREET_UPP) return 3
  return 4
}

export function tierVisible(tier: RenderTier, upp: number): boolean {
  if (tier === 'all') return true
  if (tier === 'l0') return upp > TIER0
  if (tier === 'l1_only') return upp <= TIER0 && upp > REGION_UPP
  if (tier === 'l12') return upp <= TIER0
  if (tier === 'r_in') return upp <= REGION_UPP
  if (tier === 'r_close') return upp <= REGION_CLOSE_UPP
  if (tier === 'l2_only') return upp <= TIER2
  return true
}

/** Whether `upp` uses the adaptive far terrain / shoal mesh (bands W and C). */
export function useFarTerrain(upp: number): boolean {
  return upp > FAR_TERRAIN_UPP
}

/** Whether directional sun shadows are enabled (off in bands W and C, on from region zoom R in). */
export function shadowsEnabled(upp: number): boolean {
  return !useFarTerrain(upp)
}

/** Continuous shadow intensity in `[0, 1]`, ramping smoothly from `0` at `REGION_UPP` to `1` at `SHADOW_RAMP_END_UPP`. */
export function shadowIntensity(upp: number): number {
  if (upp >= REGION_UPP) return 0
  if (upp <= SHADOW_RAMP_END_UPP) return 1
  const t = (REGION_UPP - upp) / (REGION_UPP - SHADOW_RAMP_END_UPP)
  return t * t * (3 - 2 * t)
}

/**
 * Continuous geomorph blend factor in `[0, 1]` between near terrain (`0`) and
 * far terrain (`1`). Equals `1` at the `FAR_TERRAIN_UPP` index switch so the
 * surface does not jump, then smoothly settles to `0` by `LOD_MORPH_END_UPP`.
 */
export function terrainLodMorph(upp: number): number {
  if (upp >= FAR_TERRAIN_UPP) return 1
  if (upp <= LOD_MORPH_END_UPP) return 0
  const t = (upp - LOD_MORPH_END_UPP) / (FAR_TERRAIN_UPP - LOD_MORPH_END_UPP)
  return t * t * (3 - 2 * t)
}

/**
 * Ground-plane bounding box visible in `(view, vp)`, padded for elevated terrain
 * and buildings (mountains south of the bottom screen edge project upward onto
 * the viewport under the fixed 39.4° camera tilt).
 */
export function viewGroundBounds(view: View, vp: Viewport, padX = 3, padZNeg = 3, padZPos = 8): Box {
  const gTL = screenToGround(view, vp, { x: 0, y: 0 })
  const gBR = screenToGround(view, vp, { x: vp.w, y: vp.h })
  return {
    minX: Math.min(gTL.x, gBR.x) - padX,
    maxX: Math.max(gTL.x, gBR.x) + padX,
    minZ: Math.min(gTL.z, gBR.z) - padZNeg,
    maxZ: Math.max(gTL.z, gBR.z) + padZPos,
  }
}

/** A contiguous slice of a chunk-ordered index buffer covering one ~24-unit grid cell. */
export interface TerrainChunk {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  /** Start index into the master `Uint32Array` (multiple of 3). */
  offset: number
  /** Number of indices in this chunk (multiple of 3). */
  count: number
}

/**
 * Compact the visible chunks from `master` into `out`. Returns the total active
 * index count and whether the visible chunk set changed since `lastMask`.
 * When unchanged, `out` is untouched so the caller skips any GPU upload.
 */
export function compactChunkIndices(
  master: Uint32Array,
  chunks: readonly TerrainChunk[],
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  out: Uint32Array,
  lastMask: Uint8Array,
  force = false,
): { count: number; changed: boolean } {
  let changed = force
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    const vis = c.maxX >= minX && c.minX <= maxX && c.maxZ >= minZ && c.minZ <= maxZ ? 1 : 0
    if (vis !== lastMask[i]) {
      lastMask[i] = vis
      changed = true
    }
  }
  if (!changed) {
    let total = 0
    for (let i = 0; i < chunks.length; i++) if (lastMask[i]) total += chunks[i].count
    return { count: total, changed: false }
  }
  let write = 0
  for (let i = 0; i < chunks.length; i++) {
    if (!lastMask[i]) continue
    const c = chunks[i]
    out.set(master.subarray(c.offset, c.offset + c.count), write)
    write += c.count
  }
  return { count: write, changed: true }
}

/** Batches that lie on the ground or drift above it: they cast no shadow and raise no roof. */
export const FLAT_ROLES = new Set(['shallow', 'foam', 'road', 'river', 'smoke', 'lane', 'ao', 'field'])

/**
 * Material equivalence key for merging instanced `BatchGroup`s that share
 * geometry and Three.js material properties into a single draw call (each
 * instance keeps its own colour via `instanceColor` and glow via `aGlow`).
 */
export function instanceMaterialKey(kind: GeometryKind, role: string): string {
  if (role === 'ao') return `${kind}|ao`
  if (role === 'smoke') return `${kind}|smoke`
  const useTex = kind === 'box' || kind === 'hex' || kind === 'gable'
  const rockRole = useTex && (role === 'rock' || role === 'granite' || role === 'slate')
  const archTexRole = useTex && (role === 'wall' || role === 'roof' || role === 'active')
  const texBucket =
    rockRole
      ? 'rock'
      : useTex && role === 'active'
        ? 'roof'
        : archTexRole || (useTex && role === 'river')
          ? role
          : kind === 'hex' && (role === 'land' || role === 'meadow' || role === 'valley')
            ? role
            : ''
  const roughBucket =
    kind === 'dome'
      ? 'metal'
      : role === 'river'
        ? 'river'
        : role === 'shallow'
          ? 'shallow'
          : role === 'dome' || role === 'copper' || role === 'metal'
            ? 'metal'
            : role === 'snow'
              ? 'snow'
              : 'matte'
  const shadowBit = FLAT_ROLES.has(role) ? '0' : '1'
  return `${kind}|${texBucket}|${roughBucket}|${shadowBit}`
}

const GROUND_Z_PER_Y = VIEW_DIRECTION.z / VIEW_DIRECTION.y

/** Local-space bounding box (center + half-extents) of each instanced `GeometryKind`. */
const GEOMETRY_BOUNDS: Record<GeometryKind, { cx: number; cy: number; cz: number; hx: number; hy: number; hz: number }> = {
  box: { cx: 0, cy: 0, cz: 0, hx: 0.5, hy: 0.5, hz: 0.5 },
  hex: { cx: 0, cy: 0, cz: 0, hx: 1.0, hy: 0.5, hz: 1.0 },
  cyl: { cx: 0, cy: 0, cz: 0, hx: 1.0, hy: 0.5, hz: 1.0 },
  taperCyl: { cx: 0, cy: 0, cz: 0, hx: 1.0, hy: 0.5, hz: 1.0 },
  dome: { cx: 0, cy: 0.5, cz: 0, hx: 1.0, hy: 0.5, hz: 1.0 },
  ao: { cx: 0, cy: 0, cz: 0, hx: 0.5, hy: 0.0, hz: 0.5 },
  canopy: { cx: 0, cy: 0, cz: 0, hx: 0.56, hy: 0.54, hz: 0.56 },
  conifer: { cx: 0, cy: 0, cz: 0, hx: 0.5, hy: 0.5, hz: 0.5 },
  trunk: { cx: 0, cy: 0, cz: 0, hx: 1.0, hy: 0.5, hz: 1.0 },
  gable: { cx: 0, cy: 0, cz: 0, hx: 0.5, hy: 0.5, hz: 0.5 },
  hipCap: { cx: 0, cy: 0, cz: 0, hx: 0.5, hy: 0.5, hz: 0.5 },
  hull: { cx: 0, cy: 0, cz: 0, hx: 0.5, hy: 0.5, hz: 0.5 },
  sail: { cx: 0, cy: 0, cz: 0, hx: 0.5, hy: 0.5, hz: 0.5 },
}

/**
 * Project an instance's transformed 3D geometry bounds (including elevation `y`,
 * rotation, slope, and scale) into the orthographic camera's ground coordinates.
 */
export function itemGroundBounds(kind: GeometryKind, item: BatchItem): Box {
  const b = GEOMETRY_BOUNDS[kind]
  const cosY = Math.cos(item.rotation)
  const sinY = Math.sin(item.rotation)
  const pitch = item.slope || 0
  const cosP = Math.cos(pitch)
  const sinP = Math.sin(pitch)
  const m00 = cosY * item.sx
  const m01 = sinY * sinP * item.sy
  const m02 = sinY * cosP * item.sz
  const m11 = cosP * item.sy
  const m12 = -sinP * item.sz
  const m20 = -sinY * item.sx
  const m21 = cosY * sinP * item.sy
  const m22 = cosY * cosP * item.sz

  const wx = item.x + m00 * b.cx + m01 * b.cy + m02 * b.cz
  const wy = item.y + m11 * b.cy + m12 * b.cz
  const wz = item.z + m20 * b.cx + m21 * b.cy + m22 * b.cz

  const hx = Math.abs(m00) * b.hx + Math.abs(m01) * b.hy + Math.abs(m02) * b.hz
  const gz = wz - wy * GROUND_Z_PER_Y
  const hz = Math.abs(m20) * b.hx + Math.abs(m21 - m11 * GROUND_Z_PER_Y) * b.hy + Math.abs(m22 - m12 * GROUND_Z_PER_Y) * b.hz
  return { minX: wx - hx, maxX: wx + hx, minZ: gz - hz, maxZ: gz + hz }
}

/** One `(tier, cx, cz)` slice of a merged compacted instance batch, bounded in camera ground coordinates. */
export interface InstanceChunk {
  tier: RenderTier
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  offset: number
  count: number
}

/** An item inside a merged instanced batch, carrying its own role, glow, and custom colour. */
export interface MergedInstanceItem {
  item: BatchItem
  role: string
  glow: number
  custom: string | null
}

/**
 * Group compatible `BatchGroup`s (same geometry & material) and pack their
 * items contiguously by `(tier, chunkX, chunkZ)` at `chunkSize` world units.
 */
export interface MergedBatchPlan {
  key: string
  kind: GeometryKind
  /** Representative role for building the Three.js material. */
  materialRole: string
  items: MergedInstanceItem[]
  chunks: InstanceChunk[]
}

export function planMergedBatches(
  batches: Iterable<BatchGroup>,
  skipItem?: (item: BatchItem) => boolean,
  chunkSize = INSTANCE_CHUNK,
): MergedBatchPlan[] {
  const byMat = new Map<
    string,
    {
      kind: GeometryKind
      materialRole: string
      byChunk: Map<string, { tier: RenderTier; minX: number; maxX: number; minZ: number; maxZ: number; items: MergedInstanceItem[] }>
    }
  >()

  for (const batch of batches) {
    const mk = instanceMaterialKey(batch.kind, batch.role)
    let bucket = byMat.get(mk)
    for (const item of batch.items) {
      if (skipItem?.(item)) continue
      if (!bucket) {
        bucket = { kind: batch.kind, materialRole: batch.role, byChunk: new Map() }
        byMat.set(mk, bucket)
      }
      const cx = Math.floor(item.x / chunkSize)
      const cz = Math.floor(item.z / chunkSize)
      const ck = `${batch.tier}:${cx},${cz}`
      const gb = itemGroundBounds(batch.kind, item)
      let ch = bucket.byChunk.get(ck)
      if (!ch) {
        ch = { tier: batch.tier, minX: gb.minX, maxX: gb.maxX, minZ: gb.minZ, maxZ: gb.maxZ, items: [] }
        bucket.byChunk.set(ck, ch)
      } else {
        if (gb.minX < ch.minX) ch.minX = gb.minX
        if (gb.maxX > ch.maxX) ch.maxX = gb.maxX
        if (gb.minZ < ch.minZ) ch.minZ = gb.minZ
        if (gb.maxZ > ch.maxZ) ch.maxZ = gb.maxZ
      }
      ch.items.push({ item, role: batch.role, glow: batch.glow, custom: item.custom ?? batch.custom })
    }
  }

  const plans: MergedBatchPlan[] = []
  for (const [key, bucket] of byMat) {
    const items: MergedInstanceItem[] = []
    const chunks: InstanceChunk[] = []
    for (const ch of bucket.byChunk.values()) {
      const offset = items.length
      for (const entry of ch.items) items.push(entry)
      chunks.push({
        tier: ch.tier,
        minX: ch.minX,
        maxX: ch.maxX,
        minZ: ch.minZ,
        maxZ: ch.maxZ,
        offset,
        count: ch.items.length,
      })
    }
    if (items.length > 0) {
      plans.push({ key, kind: bucket.kind, materialRole: bucket.materialRole, items, chunks })
    }
  }
  return plans
}

/** One static or dress part feeding a shared compacted `InstancedMesh`. */
export interface InstancePartBuffer {
  chunks: readonly InstanceChunk[]
  masterMatrices: Float32Array
  masterColors: Float32Array
  masterGlows?: Float32Array
  lastMask: Uint8Array
}

/**
 * Compact visible `(tier, chunk)` slices from one or more `InstancePartBuffer`s
 * (world + dress) into the live `InstancedMesh` buffers. Fills zero glow for
 * parts without per-instance glow when the shared mesh carries an `aGlow` buffer.
 */
export function compactInstanceParts(
  parts: readonly (InstancePartBuffer | null)[],
  upp: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  outMatrices: Float32Array,
  outColors: Float32Array,
  outGlows: Float32Array | null,
  force = false,
): { count: number; changed: boolean } {
  let changed = force
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p]
    if (!part) continue
    for (let i = 0; i < part.chunks.length; i++) {
      const c = part.chunks[i]
      const vis =
        tierVisible(c.tier, upp) && c.maxX >= minX && c.minX <= maxX && c.maxZ >= minZ && c.minZ <= maxZ ? 1 : 0
      if (vis !== part.lastMask[i]) {
        part.lastMask[i] = vis
        changed = true
      }
    }
  }
  if (!changed) {
    let total = 0
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p]
      if (!part) continue
      for (let i = 0; i < part.chunks.length; i++) if (part.lastMask[i]) total += part.chunks[i].count
    }
    return { count: total, changed: false }
  }
  let write = 0
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p]
    if (!part) continue
    for (let i = 0; i < part.chunks.length; i++) {
      if (!part.lastMask[i]) continue
      const c = part.chunks[i]
      outMatrices.set(part.masterMatrices.subarray(c.offset * 16, (c.offset + c.count) * 16), write * 16)
      outColors.set(part.masterColors.subarray(c.offset * 3, (c.offset + c.count) * 3), write * 3)
      if (outGlows) {
        if (part.masterGlows) outGlows.set(part.masterGlows.subarray(c.offset, c.offset + c.count), write)
        else outGlows.fill(0, write, write + c.count)
      }
      write += c.count
    }
  }
  return { count: write, changed: true }
}
