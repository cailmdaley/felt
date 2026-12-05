import { hashUid } from './partition.js'
import type { PlacedContinent } from './types.js'

/**
 * The tints a country can wear: a shift of its land's hue, and its saturation
 * and lightness scaled by one plus these fractions, so a tint keeps its weight
 * on the dark night palette. The first is the land's own colour, the continent
 * seat's; the rest are departures, warm and cool, dry and lush, so countries
 * read apart without leaving the climate.
 */
export const COUNTRY_TINTS: readonly (readonly [number, number, number])[] = [
  [0, 0, 0],
  [-0.03, 0, 0.2],
  [0.04, -0.3, -0.1],
  [-0.025, -0.7, 0.12],
  [0.015, 0.16, -0.16],
  [0, -0.4, 0.3],
]

/**
 * Each country's tint, as an index `1..COUNTRY_TINTS.length - 1` (leaving 0 for
 * continent seats), hashed directly from its uid (`uid || id`). A country's
 * tint depends on nothing outside its own identity: not its neighbours, birth
 * order, or borders.
 */
export function countryTints(continents: readonly PlacedContinent[]): Map<string, number> {
  const tint = new Map<string, number>()
  const n = COUNTRY_TINTS.length - 1
  for (const c of continents) {
    for (const a of c.areas) {
      if (a.cells > 0) tint.set(a.id, 1 + Math.floor(hashUid(`tint:${a.uid || a.id}`) * n))
    }
  }
  return tint
}
