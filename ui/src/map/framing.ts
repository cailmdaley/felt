// Which view shows a place: fits, centring, the least pan, and the way from one
// view to the next. All of it reads the table camera, so a frame and a finger
// agree about where the land is.

import { UPP_MIN, visibleRect, type Box, type Ground, type Insets, type Point, type Rect, type Viewport } from './camera.js'
import { facing, fovOf, placeAt, restingHeight, screenToTable, tableMoves, tableToScreen, type Heights, type Limits, type TableView } from './tableCamera.js'

/** A place and the height it stands at. */
export interface Place extends Ground {
  y: number
}

/** What a view is framed for. */
export interface Scene {
  vp: Viewport
  insets: Insets
  limits: Limits
  heights: Heights
  /** The way the map is turned and leaned; without it, north and the usual slope. */
  way?: Pick<TableView, 'turn' | 'tilt'>
}

/** How far beyond the whole world the zoom may go out, as a factor of its fit. */
export const WORLD_MARGIN = 1.25
const FIT_PAD = 1.08
const ROUNDS = 24

/** How a view of `s` that goes to a place looks at it: turned as the map is, but no lower than usual, where a hill could hide it. */
const wayIn = ({ way }: Scene): Pick<TableView, 'turn' | 'tilt'> => ({ turn: way?.turn ?? 0, tilt: Math.max(0, way?.tilt ?? 0) })

const clamp = (v: number, a: number, b: number): number => Math.min(Math.max(v, a), b)
const perDist = (vp: Viewport): number => (2 * Math.tan(fovOf(vp) / 2)) / vp.h

/** World units one CSS pixel covers at the place the eye looks at. */
export const uppOf = (v: TableView, vp: Viewport): number => v.dist * perDist(vp)
/** How far off the eye is where a pixel covers `upp`. */
export const distFor = (upp: number, vp: Viewport): number => upp / perDist(vp)

const whole = (vp: Viewport): Rect => ({ x0: 0, y0: 0, x1: vp.w, y1: vp.h })
const middle = (r: Rect): Point => ({ x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 })

/** `v`, slid so that `at` shows under `p`. The table settles for the new place on the way. */
function under(v: TableView, at: Place, p: Point, vp: Viewport, heights: Heights): TableView {
  let next = v
  for (let i = 0; i < 14; i++) {
    const g = placeAt(next, vp, p, at.y) ?? screenToTable(next, vp, p, at.y)
    next = { ...next, x: next.x + at.x - g.x, z: next.z + at.z - g.z }
    if (i < 13) next = { ...next, y: next.y + (restingHeight(next, heights) - next.y) * 0.6 }
  }
  return next
}

/** The view that shows `at` in the middle of the visible map from `dist` away. */
export function centreOn(at: Place, dist: number, s: Scene): TableView {
  const d = clamp(dist, s.limits.minDist, s.limits.maxDist)
  const p = middle(visibleRect(s.vp, s.insets) ?? whole(s.vp))
  return under({ ...wayIn(s), x: at.x, z: at.z, dist: d, y: at.y }, at, p, s.vp, s.heights)
}

/** The places that can be outermost on the screen, on any side of it, of a map turned by `turn`. */
function outermost(points: readonly Place[], turn: number): Place[] {
  const out = new Set<Place>()
  const [ct, st] = [Math.cos(turn), Math.sin(turn)]
  for (let k = 0; k < 24; k++) {
    const [c, s] = [Math.cos((k * Math.PI) / 12), Math.sin((k * Math.PI) / 12)]
    let best = points[0]
    let far = -Infinity
    for (const p of points) {
      const d = (p.x * ct + p.z * st) * c + (p.z * ct - p.x * st - p.y) * s
      if (d > far) [best, far] = [p, d]
    }
    out.add(best)
  }
  return [...out]
}

/** The view that puts every place inside the visible map, as large as they fit; null when nothing is visible. */
export function fitPlaces(points: readonly Place[], s: Scene): TableView | null {
  const r = visibleRect(s.vp, s.insets)
  if (!r || !points.length) return null
  const way = wayIn(s)
  // A summit in the middle of the others can still be outermost on the screen. A long coast is flat.
  const rim = points.length > 24 ? outermost(points, way.turn) : points
  const across = (k: 'x' | 'z'): number => Math.max(...rim.map(p => p[k])) - Math.min(...rim.map(p => p[k]))
  const mean = (k: 'x' | 'y' | 'z'): number => rim.reduce((a, p) => a + p[k], 0) / rim.length
  const p = middle(r)
  const at: Place = { x: mean('x'), y: mean('y'), z: mean('z') }
  let v: TableView = { ...way, x: at.x, z: at.z, y: at.y, dist: clamp(2.5 * Math.max(across('x'), across('z')), s.limits.minDist, s.limits.maxDist) }
  // Close to steep land a step nearer can change the view far more than it should. The next
  // try stays between the nearest view that holds all the points and the farthest that doesn't.
  let near = 0
  let far = Infinity
  let best: TableView | null = null
  const tryFrom = (dist: number): void => {
    v = { ...v, dist: clamp(dist > near && dist < far ? dist : Math.sqrt(near * far), s.limits.minDist, s.limits.maxDist) }
  }
  for (let i = 0; i < ROUNDS; i++) {
    v = under(v, at, p, s.vp, s.heights)
    const seen = rim.map(q => tableToScreen(v, s.vp, q, q.y))
    if (seen.some(q => !q)) {
      near = Math.max(near, v.dist)
      tryFrom(v.dist * 1.6)
      continue
    }
    const xs = seen.map(q => q!.x)
    const ys = seen.map(q => q!.y)
    const box = { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) }
    const fills = Math.max((box.x1 - box.x0) / (r.x1 - r.x0), (box.y1 - box.y0) / (r.y1 - r.y0)) * FIT_PAD
    const all = box.x0 >= r.x0 && box.x1 <= r.x1 && box.y0 >= r.y0 && box.y1 <= r.y1
    if (all) {
      if (fills > 0.96 || v.dist <= s.limits.minDist) return v
      if (!best || v.dist < best.dist) best = v
      far = Math.min(far, v.dist)
    } else if (fills > 1) near = Math.max(near, v.dist)
    const g = screenToTable(v, s.vp, middle(box), at.y)
    ;[at.x, at.z] = [g.x, g.z]
    // A box that is only off centre needs a step aside, and in the end a step back.
    tryFrom(v.dist * (all ? fills : Math.max(fills, i > ROUNDS / 2 ? 1.04 : 1)))
  }
  if (best) return best
  return under(v, at, p, s.vp, s.heights)
}

/** The nearest a tall screen opens on the world, as a part of the way out to all of it. Farther in than 0.8, the page takes it for a visit to one place. */
const DRAWN_IN = 0.82
/** How far inside the map a place stays that has to show when it opens, px: room for half a name. */
const NAMED = 36

/**
 * The first sight of the world: all of `shores`, except on a tall screen, where
 * that is a small world in a lot of sea. There it opens nearer, over the middle,
 * as long as every one of `lands` stays well inside the map; a far coast or an
 * islet may lie off to the side.
 */
export function opening(shores: readonly Place[], lands: readonly Place[], s: Scene): TableView | null {
  const all = fitPlaces(shores, s)
  const r = visibleRect(s.vp, s.insets)
  if (!all || !r || r.x1 - r.x0 >= r.y1 - r.y0) return all
  const mid = placeAt(all, s.vp, middle(r), all.y)
  if (!mid) return all
  for (let part = DRAWN_IN; part < 1; part += 0.03) {
    const v = centreOn({ x: mid.x, y: all.y, z: mid.z }, all.dist * part, s)
    const seen = lands.map(p => tableToScreen(v, s.vp, p, p.y))
    if (seen.every(p => p && inside(p, r, NAMED))) return v
  }
  return all
}

/** The four corners of a stretch of land, for `fitPlaces`. */
export function corners(b: Box, y = 0): Place[] {
  return [b.minX, b.maxX].flatMap(x => [b.minZ, b.maxZ].map(z => ({ x, y, z })))
}

/** How far the eye may go: over the world, and out to where all of it shows with room around it. */
export function limitsFor(world: Box, vp: Viewport, insets: Insets, heights: Heights): Limits {
  const minDist = distFor(UPP_MIN, vp)
  const open: Limits = { minDist, maxDist: 1e4, ...world }
  const all = fitPlaces(corners(world), { vp, insets: visibleRect(vp, insets) ? insets : { top: 0, right: 0, bottom: 0, left: 0 }, limits: open, heights })
  return { ...open, maxDist: Math.max(minDist, WORLD_MARGIN * (all?.dist ?? minDist)) }
}

const inside = (p: Point, r: Rect, m: number): boolean => p.x >= r.x0 + m && p.x <= r.x1 - m && p.y >= r.y0 + m && p.y <= r.y1 - m

/**
 * The least pan that brings `at` inside the visible map, `margin` px in from
 * its edges. Returns `v` itself when `at` is already there, and when nothing of
 * the map is left to show it in.
 */
export function ensureVisible(v: TableView, at: Place, s: Scene, margin = 24): TableView {
  const r = visibleRect(s.vp, s.insets)
  if (!r || r.x1 - r.x0 <= 2 * margin || r.y1 - r.y0 <= 2 * margin) return v
  let next = v
  for (let i = 0; i < 14; i++) {
    const p = tableToScreen(next, s.vp, at, at.y)
    if (!p) break
    if (inside(p, r, margin - 0.5)) return next
    const q = { x: clamp(p.x, r.x0 + margin, r.x1 - margin), y: clamp(p.y, r.y0 + margin, r.y1 - margin) }
    next = tableMoves(s.vp, s.limits, at.y).pan(next, p, q)
  }
  return centreOn(at, v.dist, s)
}

/**
 * A short hop at eased progress `e`. Zoom is geometric, and the place looked at
 * moves in step with it, so the land converges on where it is going. A map turned
 * on the way turns the short way round.
 */
export function tween(a: TableView, b: TableView, e: number): TableView {
  if (e <= 0) return a
  if (e >= 1) return b
  const dist = a.dist * (b.dist / a.dist) ** e
  // Zooms a rounding error apart leave no digits to measure progress by: that is a pan.
  const f = Math.abs(b.dist / a.dist - 1) < 1e-9 ? e : (dist - a.dist) / (b.dist - a.dist)
  return { x: a.x + f * (b.x - a.x), z: a.z + f * (b.z - a.z), dist, y: a.y + e * (b.y - a.y), ...lookingFrom(a, b, e) }
}

/** The way the eye faces and leans, `e` of the way from `a` to `b`. */
export const lookingFrom = (a: TableView, b: TableView, e: number): Pick<TableView, 'turn' | 'tilt'> => ({
  turn: facing(a.turn + e * facing(b.turn - a.turn)),
  tilt: a.tilt + e * (b.tilt - a.tilt),
})

export const sameView = (a: TableView, b: TableView): boolean =>
  a.x === b.x && a.z === b.z && a.dist === b.dist && a.y === b.y && a.turn === b.turn && a.tilt === b.tilt
