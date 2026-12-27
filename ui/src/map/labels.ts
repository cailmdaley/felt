// The names on the map: how large each is set and how wide its letters stand.
import { TIER0 } from './camera.js'
import type { Ground } from './camera.js'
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

/** How many ways a land's edge is known in. */
const RIM = 16

/** The edge of a land made of `tiles` around `centre`, in even steps clockwise from north. */
export function rimOf(tiles: readonly Ground[], centre: Ground, reach: number): Ground[] {
  return Array.from({ length: RIM }, (_, i) => {
    const [s, c] = [Math.sin((i / RIM) * 2 * Math.PI), Math.cos((i / RIM) * 2 * Math.PI)]
    // How far each tile lies out this way, and to the right of it.
    const seen = tiles.map(t => ({ out: (t.x - centre.x) * s - (t.z - centre.z) * c, side: (t.x - centre.x) * c + (t.z - centre.z) * s }))
    const edge = tiles.length ? Math.max(...seen.map(t => t.out)) : reach
    const outer = seen.filter(t => t.out >= edge - Math.max(2.5, edge * 0.32))
    const side = outer.length ? (0.35 * outer.reduce((a, t) => a + t.side, 0)) / outer.length : 0
    const out = edge - Math.min(0.5, edge * 0.05)
    return { x: centre.x + s * out + c * side, z: centre.z - c * out + s * side }
  })
}

/** The place on a land's `rim` farthest from an eye that faces `turn`: the top of it on the screen. */
export function farEdge(rim: readonly Place[], turn: number): Place {
  const at = (((turn / (2 * Math.PI)) * rim.length) % rim.length + rim.length) % rim.length
  const [a, b, f] = [rim[Math.floor(at)], rim[Math.ceil(at) % rim.length], at % 1]
  return { x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y), z: a.z + f * (b.z - a.z) }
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

/** The most letters of a place's name lettered on the land. */
const PLACE_LETTERS = 40

/** The words of a place's name that are lettered on the land; a long one stops at a word, and is `cut`. */
export function placeWords(name: string): { words: string[]; cut: boolean } {
  const all = name.split(/\s+/).filter(Boolean)
  let letters = 0
  const words = all.filter((w, i) => (letters += w.length + 1) <= PLACE_LETTERS + 1 || i === 0)
  if (words.length === all.length) return { words, cut: false }
  words[words.length - 1] = `${words.at(-1)!.replace(/[\s,:;—–-]+$/, '')}…`
  return { words, cut: true }
}

export interface LabelEntry {
  kind: 'continent' | 'area' | 'node' | 'plain'
  isIslet?: boolean
  el: HTMLButtonElement
  /** For continents, the letter-spaced name span so counts stay tight beside it. */
  nameEl?: HTMLSpanElement
  /** For area labels, one inline-flex span per word so long names wrap cleanly at word breaks. */
  wordEls?: HTMLSpanElement[]
  /** For area labels, whether the name goes on past the words shown. */
  cut?: boolean
  /** Inter-letter gaps across words for an area label. */
  letterGaps?: number
  p: Place
  /** Its land's edge all the way round, from `rimOf`, for a name that sits above it. */
  rim?: Place[]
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
