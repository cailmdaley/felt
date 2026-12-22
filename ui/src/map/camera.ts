// The Fleet Map camera in screen terms.
//
// The renderer looks down a fixed direction (0, 82, 100) through an orthographic
// frustum, so the ground plane (y = 0) maps to the screen by one affine map. A
// view is the ground point under the screen centre and the world units one CSS
// pixel covers horizontally (`upp`); vertically a pixel covers K·upp of ground,
// the foreshortening of the tilt. Every gesture, fit and flight is stated here,
// without THREE or the DOM.

import type { Moves } from './gestures.js'

export interface View {
  cx: number
  cz: number
  upp: number
}

export interface Point {
  x: number
  y: number
}

export interface Ground {
  x: number
  z: number
}

export interface Viewport {
  w: number
  h: number
}

/** CSS px the HUD, sheet or panel cover on each side of the map. */
export interface Insets {
  top: number
  right: number
  bottom: number
  left: number
}

export interface Box {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

export interface Rect {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** The camera's view direction; the renderer builds its camera from it. */
export const VIEW_DIRECTION = { x: 0, y: 82, z: 100 }
/** Ground z per vertical CSS px, relative to `upp`. */
export const K = Math.hypot(VIEW_DIRECTION.y, VIEW_DIRECTION.z) / VIEW_DIRECTION.y

export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 }

/** Closest zoom: about 3 world units across an 870 px tall map, a cottage 75 px wide. */
export const UPP_MIN = 0.0035
/** Above this the map shows the world: continents only (render tier 0). */
export const TIER0 = 0.13
/** At or below this the map shows street detail (render tier 2). */
export const TIER2 = 0.028
/** At or below this the priority names (ask, review) show. */
/** At or below this every open thread is named. */
export const NAMES_ALL = 0.023
/** How far beyond the whole world the zoom may go out, as a factor of its fit. */
export const WORLD_MARGIN = 1.25
const FIT_PAD = 1.08

export function renderTier(upp: number): 0 | 1 | 2 {
  return upp > TIER0 ? 0 : upp > TIER2 ? 1 : 2
}

export function clampUpp(upp: number, uppMax: number): number {
  return Math.min(Math.max(upp, UPP_MIN), Math.max(UPP_MIN, uppMax))
}

/**
 * The ground point that lands on the screen where the raised point (x, y, z)
 * does: a height y looks like ground y·z/y_dir nearer the camera's top edge.
 * Towns, roofs and labels stand above the ground, so a fit or a pan that must
 * show them frames these points.
 */
export function groundOf(x: number, y: number, z: number): Ground {
  return { x, z: z - (y * VIEW_DIRECTION.z) / VIEW_DIRECTION.y }
}

export function screenToGround(v: View, vp: Viewport, p: Point): Ground {
  return { x: v.cx + v.upp * (p.x - vp.w / 2), z: v.cz + v.upp * K * (p.y - vp.h / 2) }
}

export function groundToScreen(v: View, vp: Viewport, g: Ground): Point {
  return { x: vp.w / 2 + (g.x - v.cx) / v.upp, y: vp.h / 2 + (g.z - v.cz) / (v.upp * K) }
}

/**
 * The one gesture primitive: scale `upp` by `f` (clamped) and put the ground
 * that was under `m0` under `m1`. `f = 1` leaves `upp` exactly as it was.
 */
export function transform(v: View, vp: Viewport, m0: Point, m1: Point, f: number, uppMax: number): View {
  const upp = f === 1 ? v.upp : clampUpp(v.upp * f, uppMax)
  const g = screenToGround(v, vp, m0)
  return {
    cx: g.x - upp * (m1.x - vp.w / 2),
    cz: g.z - upp * K * (m1.y - vp.h / 2),
    upp,
  }
}

export function pan(v: View, vp: Viewport, from: Point, to: Point): View {
  return transform(v, vp, from, to, 1, v.upp)
}

/** Zoom by `f` about the screen point `p`, which keeps its ground. */
export function zoomAbout(v: View, vp: Viewport, p: Point, f: number, uppMax: number): View {
  return transform(v, vp, p, p, f, uppMax)
}

/** Pinch from one finger pair to the next: zoom by their spread, pan by their midpoint. */
export function pinch(v: View, vp: Viewport, a0: Point, b0: Point, a1: Point, b1: Point, uppMax: number): View {
  const m0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 }
  const m1 = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 }
  const d0 = Math.max(16, Math.hypot(a0.x - b0.x, a0.y - b0.y))
  const d1 = Math.max(16, Math.hypot(a1.x - b1.x, a1.y - b1.y))
  return transform(v, vp, m0, m1, d0 / d1, uppMax)
}

/** How a finger moves this camera, for the gesture reducer. */
export function flatMoves(vp: Viewport, uppMax: number): Moves<View> {
  return {
    pan: (v, from, to) => pan(v, vp, from, to),
    zoomAbout: (v, p, f) => zoomAbout(v, vp, p, f, uppMax),
    pinch: (v, a0, b0, a1, b1) => pinch(v, vp, a0, b0, a1, b1, uppMax),
  }
}

/** The part of the viewport the HUD, sheet and panel leave; null when nothing is left. */
export function visibleRect(vp: Viewport, insets: Insets): Rect | null {
  const r = { x0: insets.left, y0: insets.top, x1: vp.w - insets.right, y1: vp.h - insets.bottom }
  return r.x1 > r.x0 && r.y1 > r.y0 ? r : null
}

/** The `upp` at which `box`, padded, just fills the visible rect; null when nothing is visible. */
export function fitUpp(box: Box, vp: Viewport, insets: Insets): number | null {
  const r = visibleRect(vp, insets)
  if (!r) return null
  return Math.max((box.maxX - box.minX) / (r.x1 - r.x0), (box.maxZ - box.minZ) / (K * (r.y1 - r.y0))) * FIT_PAD
}

/** The farthest zoom: the whole world with a margin, measured against the visible rect (the whole viewport when none is left). */
export function uppMaxFor(world: Box, vp: Viewport, insets: Insets): number {
  const u = fitUpp(world, vp, insets) ?? fitUpp(world, vp, NO_INSETS) ?? UPP_MIN
  return Math.max(UPP_MIN, WORLD_MARGIN * u)
}

/** The view that frames `g` at the centre of the visible rect at zoom `upp`. */
export function centreOn(g: Ground, upp: number, vp: Viewport, insets: Insets): View {
  const r = visibleRect(vp, insets) ?? { x0: 0, y0: 0, x1: vp.w, y1: vp.h }
  const rx = (r.x0 + r.x1) / 2
  const ry = (r.y0 + r.y1) / 2
  return { cx: g.x - upp * (rx - vp.w / 2), cz: g.z - upp * K * (ry - vp.h / 2), upp }
}

/** The view that puts the whole of `box` inside the visible rect; null when nothing is visible. */
export function fitBox(box: Box, vp: Viewport, insets: Insets, uppMax: number): View | null {
  const u = fitUpp(box, vp, insets)
  if (u === null) return null
  return centreOn({ x: (box.minX + box.maxX) / 2, z: (box.minZ + box.maxZ) / 2 }, clampUpp(u, uppMax), vp, insets)
}

/**
 * The smallest pan that brings `g` inside the visible rect, `margin` px in from
 * its edges. Returns `v` itself when `g` is already there, and when the rect
 * (or its margin-inset) is empty.
 */
export function ensureVisible(v: View, vp: Viewport, insets: Insets, g: Ground, margin = 24): View {
  const r = visibleRect(vp, insets)
  if (!r || r.x1 - r.x0 <= 2 * margin || r.y1 - r.y0 <= 2 * margin) return v
  const p = groundToScreen(v, vp, g)
  const q = {
    x: Math.min(Math.max(p.x, r.x0 + margin), r.x1 - margin),
    y: Math.min(Math.max(p.y, r.y0 + margin), r.y1 - margin),
  }
  if (Math.abs(q.x - p.x) < 1e-6 && Math.abs(q.y - p.y) < 1e-6) return v
  return pan(v, vp, p, q)
}

/** Ease-in-out for flights. */
export function ease(t: number): number {
  const s = Math.min(1, Math.max(0, t))
  return s < 0.5 ? 4 * s * s * s : 1 - (-2 * s + 2) ** 3 / 2
}

export const FLIGHT_MS = 260

/**
 * A flight's view at eased progress `e`. Zoom is geometric; the centre moves in
 * step with the zoom's progress, so a flight between two views that share a
 * fixed screen point keeps that point fixed on every frame.
 */
export function tween(v0: View, v1: View, e: number): View {
  if (e <= 0) return v0
  if (e >= 1) return v1
  // Zooms a rounding error apart leave no digits to measure progress by: that is a pan.
  if (Math.abs(v1.upp / v0.upp - 1) < 1e-9) {
    return { cx: v0.cx + e * (v1.cx - v0.cx), cz: v0.cz + e * (v1.cz - v0.cz), upp: v0.upp }
  }
  const upp = v0.upp * (v1.upp / v0.upp) ** e
  const a = (upp - v0.upp) / (v1.upp - v0.upp)
  return { cx: v0.cx + a * (v1.cx - v0.cx), cz: v0.cz + a * (v1.cz - v0.cz), upp }
}

export function sameView(a: View, b: View): boolean {
  return a.cx === b.cx && a.cz === b.cz && a.upp === b.upp
}
