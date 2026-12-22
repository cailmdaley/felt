// The names on the map: how large each is set and how wide its letters stand.
import { TIER0 } from './camera.js'
import type { Place } from './framing.js'
import type { PlacedArea, PlacedCity, PlacedContinent, PlacedPlainFiber, PlacedRegion } from './types.js'

export type ContinentSizeTier = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl'
export const CONTINENT_SIZE_TIERS: readonly ContinentSizeTier[] = ['xs', 'sm', 'md', 'lg', 'xl', '2xl']

/**
 * Pick a continent's label size tier from its on-screen land extent (`√(land area)` in CSS px).
 * At world zoom (`upp > TIER0`), cap at `xl` (21px, or `lg` 18px on narrow screens) so large
 * continents sit modestly on their land while smaller ones step down to `xs` (12px); closer in,
 * allow `2xl` (34px on desktop, `lg` 18px on narrow screens) as a continent fills the viewport.
 */
export function continentSizeTier(extPx: number, upp: number, narrow: boolean): number {
  const maxTier = narrow ? 3 : upp > TIER0 ? 4 : 5
  let tier = extPx >= 420 ? 5 : extPx >= 210 ? 4 : extPx >= 155 ? 3 : extPx >= 105 ? 2 : extPx >= 60 ? 1 : 0
  if (narrow && upp <= TIER0 && extPx >= 240) tier = 3
  return Math.min(tier, maxTier)
}

/** Sets a region name's letters (one span each) `px` further apart than their tracking. */
export const spreadLetters = (el: HTMLElement, px: number): void => {
  el.style.gap = `${px.toFixed(1)}px`
}

export const spreadAreaWords = (el: HTMLElement, words: readonly HTMLSpanElement[], px: number): void => {
  const g = `${px.toFixed(1)}px`
  for (const w of words) w.style.gap = g
  el.style.columnGap = `${(6 + px * 1.6).toFixed(1)}px`
}

export const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

/** The fields of a thread that polls and verdicts change, none of which the world is built from. */
export const LIVE_FIELDS = [
  'state',
  'status',
  'column',
  'turn',
  'horizon',
  'tempered',
  'host',
  'origin',
  'outcome',
  'rexSession',
  'live',
  'askText',
  'askAt',
  'phase',
  'phaseSince',
  'projectDir',
] as const

export function isNightHour(hour: number): boolean {
  return hour < 7 || hour >= 18
}

export interface LabelEntry {
  kind: 'continent' | 'area' | 'node' | 'plain'
  isIslet?: boolean
  el: HTMLButtonElement
  /** For continents, the letter-spaced name span so counts stay tight beside it. */
  nameEl?: HTMLSpanElement
  /** For area labels, one inline-flex span per word so long names wrap cleanly at word breaks. */
  wordEls?: HTMLSpanElement[]
  /** Inter-letter gaps across words for an area label. */
  letterGaps?: number
  p: Place
  /** The top edge of its land, for a name that sits above. */
  northP?: Place
  /** Largest depth-1 country extent on a continent, for handover to country names. */
  maxChildExtent?: number
  continent?: PlacedContinent
  area?: PlacedArea
  region?: PlacedRegion
  node?: PlacedCity
  plain?: PlacedPlainFiber
  /** Measured width and height, indexed by variant or size tier. */
  sizes: Array<[number, number] | undefined>
  /** For continents, measured width of `.cl-name` per size tier so names stay within their land at world zoom. */
  nameWidths?: Array<number | undefined>
}
