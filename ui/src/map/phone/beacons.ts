// Edge beacons: up close most of the world is somewhere else, so each
// thread that asks for you and lies outside the visible map gets a marker on
// the map's edge, on the line from its centre to the thread. Threads the same
// way share one marker.

import type { Point, Rect, Viewport } from '../camera.js'
import type { Place } from '../framing.js'
import { tableToScreen, wayTo, type TableView } from '../tableCamera.js'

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
  at: Place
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

/** `p` on the edge of `r`, slid along it out of the corner that is `taken`. */
function clearOf(taken: Rect | null, p: Point | null, r: Rect): Point | null {
  if (!p || !taken) return p
  const [x, y] = [taken.x0 - BEACON_INSET, taken.y0 - BEACON_INSET]
  if (p.x <= x || p.y <= y) return p
  return p.x >= r.x1 ? { x: p.x, y: Math.max(r.y0, y) } : { x: Math.max(r.x0, x), y: p.y }
}

/** The markers on `visible`'s edge. `taken` is the part of its bottom right corner that is not theirs. */
export function edgeBeacons(sources: readonly BeaconSource[], view: TableView, vp: Viewport, visible: Rect, taken: Rect | null = null): Beacon[] {
  const r = { x0: visible.x0 + BEACON_INSET, y0: visible.y0 + BEACON_INSET, x1: visible.x1 - BEACON_INSET, y1: visible.y1 - BEACON_INSET }
  if (r.x1 <= r.x0 || r.y1 <= r.y0) return []
  const c = { x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 }
  // What is behind the eye has no place on the screen, only a way to it.
  const shown = (at: Place): Point => {
    const way = wayTo(view, at)
    return tableToScreen(view, vp, at, at.y) ?? { x: c.x + Math.cos(way) * 1e5, y: c.y + Math.sin(way) * 1e5 }
  }
  const away = sources
    .map(s => ({ id: s.id, q: shown(s.at), d: Math.hypot(s.at.x - view.x, s.at.z - view.z) }))
    .filter(s => s.q.x < visible.x0 || s.q.x > visible.x1 || s.q.y < visible.y0 || s.q.y > visible.y1)
    .sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : 1))
  const out: Beacon[] = []
  for (const s of away) {
    const p = clearOf(taken, edgePoint(r, s.q), r)
    if (!p) continue
    const near = out.find(b => Math.hypot(b.p.x - p.x, b.p.y - p.y) < BEACON_MERGE)
    if (near) near.ids.push(s.id)
    else out.push({ p, angle: Math.atan2(s.q.y - c.y, s.q.x - c.x), ids: [s.id] })
  }
  return out
}
