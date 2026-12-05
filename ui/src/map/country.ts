import { DIRECTIONS, key } from './layout.js'
import { hashUid } from './partition.js'
import type { MicroHex, PlacedContinent } from './types.js'

/**
 * The tints a country can wear: a shift of its land's hue, and its saturation
 * and lightness scaled by one plus these fractions, so a tint keeps its weight
 * on the dark night palette. The first is the land's own colour, the continent
 * seat's; the rest are departures, warm and cool, dry and lush, so neighbours
 * differ the way a political map's colours do without leaving the climate.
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
 * Each country's tint, as an index into `COUNTRY_TINTS`: no two countries that
 * share a border wear the same one, nor a country and the seat beside it. The
 * largest countries choose first, each starting from a tint hashed from its uid,
 * so a country keeps its colour while its neighbours come and go.
 */
export function countryTints(cells: readonly MicroHex[], continents: readonly PlacedContinent[]): Map<string, number> {
  const ownerAt = new Map(cells.map(m => [key(m), m.area]))
  const near = new Map<string, Set<string>>()
  for (const m of cells) {
    for (const [dq, dr] of DIRECTIONS) {
      const other = ownerAt.get(key({ q: m.q + dq, r: m.r + dr }))
      if (other === undefined || other === m.area) continue
      let s = near.get(m.area)
      if (!s) near.set(m.area, (s = new Set()))
      s.add(other)
    }
  }
  const tint = new Map<string, number>(continents.map(c => [c.id, 0]))
  const countries = continents
    .flatMap(c => c.areas.filter(a => a.cells > 0))
    .sort((a, b) => b.cells - a.cells || (a.id < b.id ? -1 : 1))
  const n = COUNTRY_TINTS.length - 1
  for (const a of countries) {
    const taken = new Set([...(near.get(a.id) ?? [])].map(o => tint.get(o)))
    const first = Math.floor(hashUid(`tint:${a.uid || a.id}`) * n)
    let pick = 1 + first
    for (let i = 0; i < n; i++) {
      const t = 1 + ((first + i) % n)
      if (!taken.has(t)) {
        pick = t
        break
      }
    }
    tint.set(a.id, pick)
  }
  for (const c of continents) tint.delete(c.id)
  return tint
}
