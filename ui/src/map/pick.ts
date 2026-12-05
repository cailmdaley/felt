// What a tap on the Fleet Map means, before the terrain is asked.
//
// Labels are drawn, not hit. A tap inside a placed label picks it. Otherwise
// the nearest named thing within a finger's reach wins: a label whose rect,
// grown to a 44 px touch target (a mouse gets no margin), holds the tap,
// measured to its real rect; or
// a town, measured to the edge of its building, so a tap on a building is
// that building's even where a neighbour's label margin reaches over it.
// Failing both, the caller asks the terrain under the point.

import type { Point } from './camera.js'
import type { PointerKind } from './gestures.js'
import { RADIUS, key, unworld } from './layout.js'
import type { FineTile, MicroHex, PlacedRegion } from './types.js'

export interface RegionLookup {
  readonly l3ByKey: ReadonlyMap<string, MicroHex>
  readonly l2ByKey?: ReadonlyMap<string, FineTile>
  readonly regionById: ReadonlyMap<string, PlacedRegion>
}

const L3_RADIUS = RADIUS * 0.5

function nearestInRings<T extends { x: number; z: number }>(
  x: number,
  z: number,
  q: number,
  r: number,
  map: ReadonlyMap<string, T>,
): T | undefined {
  for (let ring = 1; ring <= 2; ring++) {
    let best: T | undefined
    let bestD2 = Infinity
    for (let dq = -ring; dq <= ring; dq++) {
      for (let dr = -ring; dr <= ring; dr++) {
        if (Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)) !== ring) continue
        const cand = map.get(`${q + dq},${r + dr}`)
        if (!cand) continue
        const d2 = (x - cand.x) * (x - cand.x) + (z - cand.z) * (z - cand.z)
        if (d2 < bestD2) {
          bestD2 = d2
          best = cand
        }
      }
    }
    if (best) return best
  }
  return undefined
}

/**
 * The deepest land-owning region containing world point `(x, z)` whose extent
 * is at least `minWorldSize` world units (e.g. `44 * upp` for a 44 px tap),
 * walking up to the continent when deeper regions are smaller. Falls back to
 * the nearest L3 cell or L2 tile within two hex rings so fractal-warped coast
 * land still resolves to its owning region. Returns `null` over sea.
 */
export function regionAt(
  x: number,
  z: number,
  minWorldSize: number,
  lookup: RegionLookup,
): PlacedRegion | null {
  const c3 = unworld({ x, z }, L3_RADIUS)
  const m = lookup.l3ByKey.get(key(c3)) ?? nearestInRings(x, z, c3.q, c3.r, lookup.l3ByKey)
  let regionId = m ? (m.region || m.area || m.continent) : undefined
  if (!regionId && lookup.l2ByKey) {
    const c2 = unworld({ x, z }, RADIUS)
    const t2 = lookup.l2ByKey.get(key(c2)) ?? nearestInRings(x, z, c2.q, c2.r, lookup.l2ByKey)
    if (t2) regionId = t2.area || t2.continent
  }
  if (!regionId) return null
  let cur = lookup.regionById.get(regionId)
  if (!cur && m?.continent) cur = lookup.regionById.get(m.continent)
  while (cur) {
    if (cur.depth === 0 || cur.extent >= minWorldSize) return cur
    cur = cur.parentId ? lookup.regionById.get(cur.parentId) : undefined
  }
  return null
}

export interface LabelRect {
  x: number
  y: number
  w: number
  h: number
}

/** A label placed this frame, in placement order (the first placed wins a tie). */
export interface PlacedLabel<T> {
  rect: LabelRect
  item: T
}

export interface CityPoint<T> {
  /** The building's middle on screen. */
  p: Point
  /** How far its building reaches from `p`, in px. */
  r: number
  item: T
}

export const LABEL_TARGET = 44
export const CITY_RADIUS: Record<PointerKind, number> = { touch: 22, pen: 22, mouse: 8 }

function grown(r: LabelRect): LabelRect {
  const w = Math.max(r.w, LABEL_TARGET)
  const h = Math.max(r.h, LABEL_TARGET)
  return { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h }
}

function inside(p: Point, r: LabelRect): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h
}

function distanceTo(p: Point, r: LabelRect): number {
  const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.w))
  const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.h))
  return Math.hypot(dx, dy)
}

/**
 * The label or town a tap at `p` means, or null to ask the terrain. Towns are
 * candidates only at render tiers 1 and 2: at world zoom a town is two pixels
 * and the land under a tap means its continent.
 */
export function pickAt<T>(p: Point, kind: PointerKind, labels: readonly PlacedLabel<T>[], cities: readonly CityPoint<T>[], tier: number): T | null {
  const on = labels.find(l => inside(p, l.rect))
  if (on) return on.item
  let best: T | null = null
  let bestD = Infinity
  for (const l of labels) {
    if (!inside(p, kind === 'mouse' ? l.rect : grown(l.rect))) continue
    const d = distanceTo(p, l.rect)
    if (d < bestD) {
      best = l.item
      bestD = d
    }
  }
  if (tier === 0) return best
  const reach = CITY_RADIUS[kind]
  // Buildings that overlap under the tap are told apart by their middles.
  let bestMid = Infinity
  for (const c of cities) {
    const mid = Math.hypot(c.p.x - p.x, c.p.y - p.y)
    const d = Math.max(0, mid - c.r)
    if (d <= reach && (d < bestD || (d === bestD && mid < bestMid))) {
      best = c.item
      bestD = d
      bestMid = mid
    }
  }
  return best
}
