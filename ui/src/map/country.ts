import { DIRECTIONS, birth, key } from './layout.js'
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

const cmpNum = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0)
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Each country's tint, as an index `1..COUNTRY_TINTS.length - 1` (leaving 0 for
 * continent seats). Countries choose greedily in birth order (`born`, then
 * `uid`), starting from a tint hashed from `uid`, so a younger arrival never
 * recolours its elders. Each picks the first tint unused by its already-tinted
 * neighbours, or the least-used tint among them when every departure tint is
 * taken by neighbours.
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
  const tint = new Map<string, number>()
  const countries = continents
    .flatMap(c => c.areas.filter(a => a.cells > 0))
    .map(a => ({ a, born: birth(a), uid: a.uid || a.id }))
    .sort((x, y) => cmpNum(x.born, y.born) || cmpStr(x.uid, y.uid))
  const n = COUNTRY_TINTS.length - 1
  const counts = new Int32Array(n + 1)
  for (const { a, uid } of countries) {
    counts.fill(0)
    for (const other of near.get(a.id) ?? []) {
      const t = tint.get(other)
      if (t !== undefined) counts[t]++
    }
    const first = Math.floor(hashUid(`tint:${uid}`) * n)
    let pick = 1 + first
    let bestCount = Infinity
    for (let i = 0; i < n; i++) {
      const t = 1 + ((first + i) % n)
      if (counts[t] < bestCount) {
        bestCount = counts[t]
        pick = t
        if (bestCount === 0) break
      }
    }
    tint.set(a.id, pick)
  }
  return tint
}
