// The camera of the raised land, in screen terms.
//
// The eye leans over the land as over a table, always looking north: almost
// overhead when far, low and oblique when close. A view is the place on the table the eye looks at,
// how far off it is, and the table's own height (`y`). Everything is stated
// here without WebGL or the DOM, so the renderer, the labels and the fingers
// cannot disagree about where a place is.
//
// Three rules keep the land in hand:
// - A drag slides the eye level over the land. The table's height follows the
//   ground on its own slow clock (`settle`), never from one move to the next,
//   so mountains do not make the view bob.
// - The ground a finger took hold of stays under it (`held`).
// - Toward the horizon a pixel covers more and more land. Past `REACH` that
//   growth is held steady, so no touch can throw the map away.

import type { Ground, Point, Viewport } from './camera.js'
import type { Moves } from './gestures.js'

export interface TableView {
  x: number
  z: number
  /** From the eye to the place it looks at. */
  dist: number
  /** Height of the table. */
  y: number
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

const clamp = (v: number, a: number, b: number): number => Math.min(Math.max(v, a), b)
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** How far below level the eye looks, radians. */
export function pitchOf(v: TableView): number {
  const t = clamp(Math.log(v.dist / NEAR) / Math.log(FAR / NEAR), 0, 1)
  return LOW + (HIGH - LOW) * t * t * (3 - 2 * t)
}

/** The height of the view, radians: a tall screen takes in more. */
export const fovOf = (vp: Viewport): number => ((vp.w < vp.h ? 46 : 36) / 180) * Math.PI

export function frame(v: TableView, vp: Viewport): Frame {
  const p = pitchOf(v)
  const [sp, cp] = [Math.sin(p), Math.cos(p)]
  return {
    eye: [v.x, v.y + sp * v.dist, v.z + cp * v.dist],
    forward: [0, -sp, -cp],
    right: [1, 0, 0],
    up: [0, cp, -sp],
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
  const least = centre / REACH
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
  return Math.atan2(at.z - v.z, at.x - v.x)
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

/** How a finger moves this camera. `held` is the height of the ground it took hold of. */
export function tableMoves(vp: Viewport, limits: Limits, held?: number): Moves<TableView> {
  const move = (v: TableView, from: Point, to: Point, f: number): TableView => {
    const dist = clamp(v.dist * f, limits.minDist, limits.maxDist)
    return limit(hold(v, { ...v, dist }, vp, from, to, held ?? v.y), limits)
  }
  return {
    pan: (v, from, to) => move(v, from, to, 1),
    zoomAbout: (v, p, f) => move(v, p, p, f),
    pinch: (v, a0, b0, a1, b1) => {
      const spread = (a: Point, b: Point): number => Math.max(16, Math.hypot(a.x - b.x, a.y - b.y))
      const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
      return move(v, mid(a0, b0), mid(a1, b1), spread(a0, b0) / spread(a1, b1))
    },
  }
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
  const under = Math.max(0, heights(v.x, v.z + v.dist * Math.cos(p)))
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
