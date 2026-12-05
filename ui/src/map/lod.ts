// Level-of-detail bands, spatial chunking (24-unit grid), and index / instance
// buffer compaction so terrain is one draw call and dense world/dress batches
// cull to the visible ground box without multiplying draw calls.

import { TIER0, TIER2, screenToGround, type Box, type View, type Viewport } from './camera.js'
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
/** Above this `upp` (bands W and C), terrain and shoals use the 2x-decimated far index buffer. */
export const FAR_TERRAIN_UPP = REGION_UPP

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
  if (tier === 'l1_only') return upp <= TIER0 && upp > TIER2
  if (tier === 'l12') return upp <= TIER0
  if (tier === 'r_in') return upp <= REGION_UPP
  if (tier === 'r_close') return upp <= REGION_CLOSE_UPP
  if (tier === 'l2_only') return upp <= TIER2
  return true
}

/** Whether `upp` uses the 2x-decimated far terrain / shoal mesh (bands W and C). */
export function useFarTerrain(upp: number): boolean {
  return upp > FAR_TERRAIN_UPP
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
  const rockRole = role === 'rock' || role === 'granite' || role === 'slate'
  const archTexRole = role === 'wall' || role === 'roof' || role === 'active'
  const texBucket =
    rockRole
      ? 'rock'
      : archTexRole || role === 'river'
        ? role
        : kind === 'hex' && (role === 'land' || role === 'meadow' || role === 'valley')
          ? role
          : ''
  const roughBucket =
    role === 'river'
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

/** One `(tier, cx, cz)` slice of a merged compacted instance batch. */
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
      let ch = bucket.byChunk.get(ck)
      if (!ch) {
        ch = { tier: batch.tier, minX: item.x, maxX: item.x, minZ: item.z, maxZ: item.z, items: [] }
        bucket.byChunk.set(ck, ch)
      } else {
        if (item.x < ch.minX) ch.minX = item.x
        if (item.x > ch.maxX) ch.maxX = item.x
        if (item.z < ch.minZ) ch.minZ = item.z
        if (item.z > ch.maxZ) ch.maxZ = item.z
      }
      ch.items.push({ item, role: batch.role, glow: batch.glow, custom: batch.custom })
    }
  }

  const plans: MergedBatchPlan[] = []
  for (const [key, bucket] of byMat) {
    const items: MergedInstanceItem[] = []
    const chunks: InstanceChunk[] = []
    for (const ch of bucket.byChunk.values()) {
      const offset = items.length
      for (const entry of ch.items) items.push(entry)
      // Pad chunk AABB by 1 world unit for tree crowns / wide rooftops.
      chunks.push({
        tier: ch.tier,
        minX: ch.minX - 1,
        maxX: ch.maxX + 1,
        minZ: ch.minZ - 1,
        maxZ: ch.maxZ + 1,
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

/**
 * Compact visible `(tier, chunk)` slices of `masterMatrices` (16 floats/item),
 * `masterColors` (3 floats/item), and optional `masterGlows` (1 float/item)
 * into their active buffers.
 */
export function compactInstanceChunks(
  chunks: readonly InstanceChunk[],
  upp: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  masterMatrices: Float32Array,
  masterColors: Float32Array,
  outMatrices: Float32Array,
  outColors: Float32Array,
  lastMask: Uint8Array,
  force = false,
  masterGlows?: Float32Array,
  outGlows?: Float32Array,
): { count: number; changed: boolean } {
  let changed = force
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    const vis =
      tierVisible(c.tier, upp) && c.maxX >= minX && c.minX <= maxX && c.maxZ >= minZ && c.minZ <= maxZ ? 1 : 0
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
    outMatrices.set(masterMatrices.subarray(c.offset * 16, (c.offset + c.count) * 16), write * 16)
    outColors.set(masterColors.subarray(c.offset * 3, (c.offset + c.count) * 3), write * 3)
    if (masterGlows && outGlows) {
      outGlows.set(masterGlows.subarray(c.offset, c.offset + c.count), write)
    }
    write += c.count
  }
  return { count: write, changed: true }
}
