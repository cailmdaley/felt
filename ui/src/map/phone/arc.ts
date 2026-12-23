// A long flight rises, travels and comes down, so the land between two places
// is seen on the way: the smooth zoom-and-pan path of van Wijk and Nuij (2003),
// stated for the map's camera. A short hop stays the plain tween.

import type { Viewport } from '../camera.js'
import { lookingFrom, tween, uppOf } from '../framing.js'
import type { TableView } from '../tableCamera.js'

export interface Flight {
  to: TableView
  ms: number
  /** The view at eased progress `e` in [0, 1]. */
  at(e: number): TableView
}

/** How strongly a flight prefers rising over crossing low. */
const RHO = 1.3
const RHO2 = RHO * RHO
/** Below this many screens of travel, measured at the wider zoom, a flight is a hop. */
export const HOP_SCREENS = 1.2
/** Flight time per unit of perceived path length. */
const MS_PER_LENGTH = 210
export const ARC_MIN_MS = 420
export const ARC_MAX_MS = 1500

/**
 * The flight from `v0` to `v1`: an arc when they lie apart, else the tween over
 * `hopMs`. The arc never rises past `maxDist`, from where all the world shows.
 */
export function flightBetween(v0: TableView, v1: TableView, vp: Viewport, maxDist: number, hopMs: number): Flight {
  const dx = v1.x - v0.x
  const dz = v1.z - v0.z
  const u1 = Math.hypot(dx, dz)
  const screen = Math.max(1, Math.min(vp.w, vp.h))
  const w0 = uppOf(v0, vp) * screen
  const w1 = uppOf(v1, vp) * screen
  if (u1 < HOP_SCREENS * Math.max(w0, w1)) return { to: v1, ms: hopMs, at: e => tween(v0, v1, e) }

  const b = (w: number, sign: 1 | -1): number => (w1 * w1 - w0 * w0 + sign * RHO2 * RHO2 * u1 * u1) / (2 * w * RHO2 * u1)
  // asinh keeps the digits that log(sqrt(b² + 1) − b) loses for a large b.
  const r0 = -Math.asinh(b(w0, 1))
  const r1 = -Math.asinh(b(w1, -1))
  const length = (r1 - r0) / RHO
  const top = Math.max(maxDist, v0.dist, v1.dist)
  return {
    to: v1,
    ms: Math.min(ARC_MAX_MS, Math.max(ARC_MIN_MS, length * MS_PER_LENGTH)),
    at: e => {
      if (e <= 0) return v0
      if (e >= 1) return v1
      const s = e * length
      const f = Math.min(1, Math.max(0, (w0 / (RHO2 * u1)) * (Math.cosh(r0) * Math.tanh(RHO * s + r0) - Math.sinh(r0))))
      const w = (w0 * Math.cosh(r0)) / Math.cosh(RHO * s + r0)
      return { x: v0.x + f * dx, z: v0.z + f * dz, dist: Math.min(top, (v0.dist * w) / w0), y: v0.y + e * (v1.y - v0.y), ...lookingFrom(v0, v1, e) }
    },
  }
}
