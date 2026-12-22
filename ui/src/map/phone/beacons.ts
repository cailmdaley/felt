// Edge beacons: on a small screen most of the world is somewhere else, so each
// thread that asks for you and lies outside the visible map gets a marker on
// the map's edge, on the line from its centre to the thread. Threads the same
// way share one marker.

import { groundToScreen, type Ground, type Point, type Rect, type View, type Viewport } from '../camera.js'

export interface Beacon {
  /** The marker's centre, in map px. */
  p: Point
  /** The way to go, radians, clockwise from the right. */
  angle: number
  /** The threads it stands for, nearest first. */
  ids: string[]
}

export interface BeaconSource {
  id: string
  at: Ground
}

/** Px between the visible map's edge and a marker's centre. */
export const BEACON_INSET = 26
/** Markers closer than this along the edge become one, so a busy fleet still leaves the map open. */
export const BEACON_MERGE = 110

/** Where the ray from `r`'s centre towards `q` leaves `r`; null when `q` is inside it. */
export function edgePoint(r: Rect, q: Point): Point | null {
  if (q.x >= r.x0 && q.x <= r.x1 && q.y >= r.y0 && q.y <= r.y1) return null
  const c = { x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 }
  const dx = q.x - c.x
  const dy = q.y - c.y
  const t = Math.min(dx ? (r.x1 - c.x) / Math.abs(dx) : Infinity, dy ? (r.y1 - c.y) / Math.abs(dy) : Infinity)
  return { x: c.x + dx * t, y: c.y + dy * t }
}

export function edgeBeacons(sources: readonly BeaconSource[], view: View, vp: Viewport, visible: Rect): Beacon[] {
  const r = { x0: visible.x0 + BEACON_INSET, y0: visible.y0 + BEACON_INSET, x1: visible.x1 - BEACON_INSET, y1: visible.y1 - BEACON_INSET }
  if (r.x1 <= r.x0 || r.y1 <= r.y0) return []
  const c = { x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 }
  const away = sources
    .map(s => ({ id: s.id, q: groundToScreen(view, vp, s.at) }))
    .filter(s => s.q.x < visible.x0 || s.q.x > visible.x1 || s.q.y < visible.y0 || s.q.y > visible.y1)
    .map(s => ({ ...s, d: Math.hypot(s.q.x - c.x, s.q.y - c.y) }))
    .sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : 1))
  const out: Beacon[] = []
  for (const s of away) {
    const p = edgePoint(r, s.q)
    if (!p) continue
    const near = out.find(b => Math.hypot(b.p.x - p.x, b.p.y - p.y) < BEACON_MERGE)
    if (near) near.ids.push(s.id)
    else out.push({ p, angle: Math.atan2(s.q.y - c.y, s.q.x - c.x), ids: [s.id] })
  }
  return out
}
