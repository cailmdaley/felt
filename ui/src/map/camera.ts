// The Fleet Map's screen: its points and rectangles, what the controls cover,
// and the zooms at which the map says more. `upp` is the world units one CSS
// pixel covers at the place the eye looks at. The camera itself is tableCamera.ts.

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

export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 }

/** Closest zoom: about 3 world units across an 870 px tall map, a cottage 75 px wide. */
export const UPP_MIN = 0.0035
/** Above this the map shows the world: continents only (tier 0). */
export const TIER0 = 0.13
/** At or below this the map shows street detail (tier 2). */
export const TIER2 = 0.028
/** At or below this every open thread is named. */
export const NAMES_ALL = 0.023
/** At or below this each homestead of a village, and its stories, can be told apart. */
export const STREET_UPP = 0.014

export function tierOf(upp: number): 0 | 1 | 2 {
  return upp > TIER0 ? 0 : upp > TIER2 ? 1 : 2
}

/** The part of the viewport the HUD, sheet and panel leave; null when nothing is left. */
export function visibleRect(vp: Viewport, insets: Insets): Rect | null {
  const r = { x0: insets.left, y0: insets.top, x1: vp.w - insets.right, y1: vp.h - insets.bottom }
  return r.x1 > r.x0 && r.y1 > r.y0 ? r : null
}

/** Ease-in-out for flights. */
export function ease(t: number): number {
  const s = Math.min(1, Math.max(0, t))
  return s < 0.5 ? 4 * s * s * s : 1 - (-2 * s + 2) ** 3 / 2
}

export const FLIGHT_MS = 260
