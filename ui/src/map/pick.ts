// What a tap on the Fleet Map means, before the terrain is asked.
//
// Labels are drawn, not hit: a tap inside a placed label's rect, grown to a
// 44 px touch target, picks that label. Failing that, the nearest town's roof
// within a pointer-sized radius picks the town. Failing both, the caller asks
// the terrain under the point.

import type { Point } from './camera.js'
import type { PointerKind } from './gestures.js'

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
  p: Point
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
  let best: PlacedLabel<T> | null = null
  let bestD = Infinity
  for (const l of labels) {
    if (!inside(p, grown(l.rect))) continue
    const d = distanceTo(p, l.rect)
    if (d < bestD) {
      best = l
      bestD = d
    }
  }
  if (best) return best.item
  if (tier === 0) return null
  const r = CITY_RADIUS[kind]
  let city: T | null = null
  let cityD = Infinity
  for (const c of cities) {
    const d = Math.hypot(c.p.x - p.x, c.p.y - p.y)
    if (d <= r && d < cityD) {
      city = c.item
      cityD = d
    }
  }
  return city
}
