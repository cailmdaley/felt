// The camera of the raised land, in screen terms.
//
// The eye leans over the land as over a table: almost overhead when far, low
// and oblique when close. A view is the place on the table the eye looks at, how
// far off it is, the table's own height (`y`), and what a hand has added: how far
// it walked round the table (`turn`) and how far it leaned from the usual slope
// (`tilt`). Everything is stated here without WebGL or the DOM, so the renderer,
// the labels and the fingers cannot disagree about where a place is.
//
// Four rules keep the land in hand:
// - A drag slides the eye level over the land. The table's height follows the
//   ground on its own slow clock (`settle`), never from one move to the next,
//   so mountains do not make the view bob.
// - The ground a finger took hold of stays under it (`held`).
// - Toward the horizon a pixel covers more and more land. Past `REACH` that
//   growth is held steady, so no touch can throw the map away.
// - A lean is a part of the way there is to go, up or down, so a map tilted from
//   afar is still tilted, and still clear of the hills, once it is close.

import type { Ground, Point, Viewport } from './camera.js'
import type { Moves } from './gestures.js'

export interface TableView {
  x: number
  z: number
  /** From the eye to the place it looks at. */
  dist: number
  /** Height of the table. */
  y: number
  /** The way the eye faces, radians clockwise from north. */
  turn: number
  /** How far it leans from its usual slope: 0 not at all, 1 to straight above, -1 down toward the horizon. */
  tilt: number
}

/** Height of the land or sea at a place, never below the waterline. */
export type Heights = (x: number, z: number) => number

export interface Limits {
  minDist: number
  maxDist: number
  /** Where the eye may look. */
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

type Vec = [number, number, number]

/** The eye and its axes. `g` is the focal length in half-heights, `aspect` width over height. */
export interface Frame {
  eye: Vec
  forward: Vec
  right: Vec
  up: Vec
  g: number
  aspect: number
}

/** Ground closer than this many times the centre's distance follows a finger exactly. */
export const REACH = 1.8
/** Time constant of the table's rise and fall, ms. */
export const SETTLE_MS = 420
const NEAR = 6
const FAR = 220
const LOW = 0.34
const HIGH = 0.8
/** The steepest lean. The trees lean back under the eye up to here. */
const OVERHEAD = 1.25
/** The lowest lean near the ground and from afar, where a low eye would look across the whole world. */
const FLAT_NEAR = 0.14
const FLAT_FAR = 0.34
/** The steepest slope past which a finger's ground is laid out evenly. */
const EVEN = Math.tan(HIGH) / REACH
/** Screen travel that leans by a radian, px. */
const LEAN_PX = 170
/** Screen travel that turns by a radian where one hand turns the map, px. */
const TURN_PX = 200
/** A key turns to the next of these, radians, and leans to the next of those. */
const TURN_STEP = Math.PI / 12
const TILT_STEP = 0.25
/** A map let go this near to north, radians, or to its usual slope, comes to rest there. */
export const NORTH_SNAP = 0.12
export const TILT_SNAP = 0.08

const clamp = (v: number, a: number, b: number): number => Math.min(Math.max(v, a), b)
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** The same way, between half a turn left and half a turn right of north. */
export const facing = (turn: number): number => turn - 2 * Math.PI * Math.round(turn / (2 * Math.PI))

/** The slope the eye takes `dist` away by itself, and the lowest it can be leaned to there, radians below level. */
function slopes(dist: number): { usual: number; flat: number } {
  const t = clamp(Math.log(dist / NEAR) / Math.log(FAR / NEAR), 0, 1)
  const e = t * t * (3 - 2 * t)
  return { usual: LOW + (HIGH - LOW) * e, flat: FLAT_NEAR + (FLAT_FAR - FLAT_NEAR) * e }
}

/** How far below level the eye looks, radians. */
export function pitchOf(v: Pick<TableView, 'dist' | 'tilt'>): number {
  const { usual, flat } = slopes(v.dist)
  return usual + v.tilt * (v.tilt > 0 ? OVERHEAD - usual : usual - flat)
}

/** The lean that has the eye look `pitch` below level from `dist` away. */
export function tiltFor(pitch: number, dist: number): number {
  const { usual, flat } = slopes(dist)
  return clamp((pitch - usual) / (pitch > usual ? OVERHEAD - usual : usual - flat), -1, 1)
}

/** The height of the view, radians: a tall screen takes in more. */
export const fovOf = (vp: Viewport): number => ((vp.w < vp.h ? 46 : 36) / 180) * Math.PI

export function frame(v: TableView, vp: Viewport): Frame {
  const p = pitchOf(v)
  const [sp, cp] = [Math.sin(p), Math.cos(p)]
  const [st, ct] = [Math.sin(v.turn), Math.cos(v.turn)]
  return {
    eye: [v.x - st * cp * v.dist, v.y + sp * v.dist, v.z + ct * cp * v.dist],
    forward: [st * cp, -sp, -ct * cp],
    right: [ct, 0, st],
    up: [st * sp, cp, -ct * sp],
    g: 1 / Math.tan(fovOf(vp) / 2),
    aspect: vp.w / vp.h,
  }
}

/** The direction through a screen point; its length is not 1. */
function ray(f: Frame, vp: Viewport, p: Point): Vec {
  const a = ((p.x / vp.w) * 2 - 1) * (f.aspect / f.g)
  const b = (1 - (p.y / vp.h) * 2) / f.g
  return [0, 1, 2].map(i => f.forward[i] + f.right[i] * a + f.up[i] * b) as Vec
}

/**
 * The ground at height `y` under a screen point. Every point has some, the sky
 * included: past `REACH` the land is laid out evenly instead of running off to
 * the horizon.
 */
export function screenToTable(v: TableView, vp: Viewport, p: Point, y = v.y): Ground {
  const f = frame(v, vp)
  const d = ray(f, vp, p)
  const level = Math.max(Math.hypot(d[0], d[2]), 1e-6)
  const centre = Math.tan(pitchOf(v))
  // Ground held higher than most of the way up to the eye would slip past too fast.
  const above = Math.max(f.eye[1] - y, 0.4 * v.dist * Math.sin(pitchOf(v)))
  const slope = -d[1] / level
  const least = Math.min(centre / REACH, EVEN)
  const far = slope >= least ? above / slope : (above / least) * (2 - slope / least)
  return { x: f.eye[0] + (d[0] / level) * far, z: f.eye[2] + (d[2] / level) * far }
}

/** The place at height `y` that shows at a screen point; null where the eye looks over or under it. */
export function placeAt(v: TableView, vp: Viewport, p: Point, y: number): Ground | null {
  const f = frame(v, vp)
  const d = ray(f, vp, p)
  const t = (y - f.eye[1]) / d[1]
  return t > 0 && Number.isFinite(t) ? { x: f.eye[0] + d[0] * t, z: f.eye[2] + d[2] * t } : null
}

/** Where a place shows on the screen, and how far in front of the eye it is; null when it is behind. */
export function tableToScreen(v: TableView, vp: Viewport, at: Ground, y = 0): (Point & { depth: number }) | null {
  const f = frame(v, vp)
  const d: Vec = [at.x - f.eye[0], y - f.eye[1], at.z - f.eye[2]]
  const depth = dot(d, f.forward)
  if (depth < 0.01) return null
  return {
    x: ((dot(d, f.right) * f.g) / f.aspect / depth + 1) * 0.5 * vp.w,
    y: (1 - (dot(d, f.up) * f.g) / depth) * 0.5 * vp.h,
    depth,
  }
}

/** The way to a place from the middle of the screen, radians clockwise from the right, for a marker at the map's edge. */
export function wayTo(v: TableView, at: Ground): number {
  return facing(Math.atan2(at.z - v.z, at.x - v.x) - v.turn)
}

export function limit(v: TableView, l: Limits): TableView {
  const dist = clamp(v.dist, l.minDist, l.maxDist)
  const x = clamp(v.x, l.minX, l.maxX)
  const z = clamp(v.z, l.minZ, l.maxZ)
  return dist === v.dist && x === v.x && z === v.z ? v : { ...v, dist, x, z }
}

/** `next`, slid so that the ground `v` had under `from` is under `to`. */
function hold(v: TableView, next: TableView, vp: Viewport, from: Point, to: Point, y: number): TableView {
  const a = screenToTable(v, vp, from, y)
  const b = screenToTable(next, vp, to, y)
  return { ...next, x: next.x + a.x - b.x, z: next.z + a.z - b.z }
}

const span = (a: Point, b: Point): number => Math.max(16, Math.hypot(a.x - b.x, a.y - b.y))
const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

/** How a finger moves this camera. `held` is the height of the ground it took hold of. */
export function tableMoves(vp: Viewport, limits: Limits, held?: number): Moves<TableView> {
  const reach = (dist: number): number => clamp(dist, limits.minDist, limits.maxDist)
  const move = (v: TableView, from: Point, to: Point, f: number, by = 0): TableView =>
    limit(hold(v, { ...v, dist: reach(v.dist * f), turn: by ? facing(v.turn - by) : v.turn }, vp, from, to, held ?? v.y), limits)
  const lean = (v: TableView, dy: number): TableView => ({ ...v, tilt: tiltFor(pitchOf(v) + dy / LEAN_PX, v.dist) })
  return {
    pan: (v, from, to) => move(v, from, to, 1),
    zoomAbout: (v, p, f) => move(v, p, p, f),
    // The map turns and zooms as the fingers do on the glass, about the ground between them. Holding the ground under
    // each finger as well would make a plain twist over slanting land zoom, by three times where the eye is low.
    pinch: (v, a0, b0, a1, b1, twist) => move(v, mid(a0, b0), mid(a1, b1), span(a0, b0) / span(a1, b1), twist),
    lean,
    // The near ground follows the hand across, and the eye goes the way two fingers would lean it.
    orbit: (v, p, dx, dy) => {
      const turned = dx ? move(v, p, p, 1, -dx / TURN_PX) : v
      return dy ? lean(turned, dy) : turned
    },
  }
}

/** One key's turn (`across`: 1 to the right) and lean (`up`: 1 toward the horizon), to the next even step, about `p`. */
export function nudged(v: TableView, across: number, up: number, moves: Moves<TableView>, p: Point): TableView {
  // Just past a step counts as on it.
  const next = (at: number, by: number, way: number): number =>
    way > 0 ? (Math.floor(at / by + 1e-3) + 1) * by : (Math.ceil(at / by - 1e-3) - 1) * by
  let to = v
  if (across) {
    const turn = next(v.turn, TURN_STEP, across)
    to = { ...moves.orbit(v, p, (turn - v.turn) * TURN_PX, 0), turn: facing(Math.abs(turn) < 1e-9 ? 0 : turn) }
  }
  if (up) to = { ...to, tilt: clamp(next(v.tilt, TILT_STEP, -up), -1, 1) + 0 }
  return to
}

/** Where a map let go comes to rest: facing north and at its usual slope if it is all but there. */
export function squared(v: TableView): TableView {
  const turn = Math.abs(v.turn) < NORTH_SNAP ? 0 : v.turn
  const tilt = Math.abs(v.tilt) < TILT_SNAP ? 0 : v.tilt
  return turn === v.turn && tilt === v.tilt ? v : { ...v, turn, tilt }
}

/** The height the table wants here: most of the way up the ground in view, and never so low that the eye is in a hillside. */
export function restingHeight(v: TableView, heights: Heights): number {
  const r = Math.max(0.6, v.dist * 0.12)
  let sum = 0
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) sum += Math.max(0, heights(v.x + i * r, v.z + j * r))
  return Math.max((sum / 9) * 0.8, clearance(v, heights))
}

/** The lowest table that keeps the eye clear of the ground beneath it. */
function clearance(v: TableView, heights: Heights): number {
  const p = pitchOf(v)
  const back = v.dist * Math.cos(p)
  const under = Math.max(0, heights(v.x - Math.sin(v.turn) * back, v.z + Math.cos(v.turn) * back))
  return under + 0.35 + v.dist * 0.02 - v.dist * Math.sin(p)
}

/**
 * The table a little later: it eases toward its resting height and never lets
 * the eye into a hillside. `grip` is the finger on the map, if there is one,
 * and the height it holds: that ground stays under it. Returns `v` itself once
 * there is nothing left to do.
 */
export function settle(v: TableView, vp: Viewport, heights: Heights, dt: number, grip?: { p: Point; y: number }): TableView {
  const rest = restingHeight(v, heights)
  if (Math.abs(rest - v.y) < 1e-3) return v
  const y = Math.max(v.y + (rest - v.y) * (1 - Math.exp(-Math.max(dt, 0) / SETTLE_MS)), clearance(v, heights))
  const next = { ...v, y }
  return grip ? hold(v, next, vp, grip.p, grip.p, grip.y) : next
}
