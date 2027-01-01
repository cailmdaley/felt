import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { territories, type Country, type Territory, type Tie } from './continents'
import { DIRECTIONS, disk, key } from './layout'

const world = fc
  .record({
    tiles: fc.array(fc.integer({ min: 12, max: 260 }), { minLength: 1, maxLength: 9 }),
    ties: fc.array(fc.tuple(fc.nat(8), fc.nat(8), fc.integer({ min: 1, max: 80 })), { maxLength: 14 }),
  })
  .map(({ tiles, ties }) => {
    const countries: Country[] = tiles.map((n, i) => ({ id: `c${i}`, uid: `uid-${i}`, born: i, tiles: n }))
    const links: Tie[] = ties
      .filter(([a, b]) => a !== b && a < tiles.length && b < tiles.length)
      .map(([a, b, w]) => ({ a: `c${a}`, b: `c${b}`, w }))
    return { countries, links }
  })

function inOnePiece(tiles: { q: number; r: number }[]): boolean {
  const all = new Set(tiles.map(key))
  const seen = [tiles[0]!]
  const got = new Set([key(tiles[0]!)])
  for (const t of seen)
    for (const [q, r] of DIRECTIONS) {
      const n = { q: t.q + q, r: t.r + r }
      if (all.has(key(n)) && !got.has(key(n))) (got.add(key(n)), seen.push(n))
    }
  return got.size === all.size
}
const shared = (a: Territory, b: Territory): boolean => {
  const all = new Set(a.tiles.map(key))
  return b.tiles.some((t) => DIRECTIONS.some(([q, r]) => all.has(key({ q: t.q + q, r: t.r + r }))))
}
const tie = (a: string, b: string, w: number): Tie => ({ a, b, w })

describe('laying out continents', () => {
  it('gives every country its own land, in one piece and about its size', () => {
    fc.assert(
      fc.property(world, ({ countries, links }) => {
        const out = territories(countries, links)
        expect(out.map((t) => t.id).sort()).toEqual(countries.map((c) => c.id).sort())
        const all = out.flatMap((t) => t.tiles.map(key))
        expect(new Set(all).size).toBe(all.length)
        for (const t of out) {
          const want = countries.find((c) => c.id === t.id)!.tiles
          expect(inOnePiece(t.tiles)).toBe(true)
          expect(t.tiles.length).toBeGreaterThan(want * 0.6)
        }
      }),
      { numRuns: 25 },
    )
  })

  it('keeps open water between landmasses', () => {
    fc.assert(
      fc.property(world, ({ countries, links }) => {
        const out = territories(countries, links)
        const owner = new Map(out.flatMap((t) => t.tiles.map((p) => [key(p), t.continent] as const)))
        const sound = disk(2)
        for (const t of out)
          for (const p of t.tiles)
            for (const d of sound)
              if ((owner.get(key({ q: p.q + d.q, r: p.r + d.r })) ?? t.continent) !== t.continent)
                expect.fail(`${t.id} touches another landmass`)
      }),
      { numRuns: 8 },
    )
  })

  it('does not depend on the order it is told in', () => {
    const countries = [90, 60, 200, 30, 14, 12].map((n, i) => ({ id: `c${i}`, uid: `uid-${i}`, born: i, tiles: n }))
    const links = [tie('c0', 'c1', 40), tie('c1', 'c3', 9), tie('c2', 'c4', 5)]
    const sorted = (t: Territory[]) =>
      [...t].sort((a, b) => (a.id < b.id ? -1 : 1)).map((x) => ({ ...x, tiles: x.tiles.map(key).sort() }))
    const again = territories([...countries].reverse(), links.map((l) => tie(l.b, l.a, l.w)).reverse())
    expect(sorted(again)).toEqual(sorted(territories(countries, links)))
  })

  it('joins countries that cite each other and parts strangers', () => {
    const countries = [200, 70, 70, 90].map((n, i) => ({ id: `c${i}`, uid: `uid-${i}`, born: i, tiles: n }))
    const out = new Map(territories(countries, [tie('c1', 'c2', 60)]).map((t) => [t.id, t]))
    expect(out.get('c1')!.continent).toBe(out.get('c2')!.continent)
    expect(shared(out.get('c1')!, out.get('c2')!)).toBe(true)
    expect(out.get('c3')!.continent).not.toBe(out.get('c1')!.continent)
    expect(out.get('c0')!.continent).not.toBe(out.get('c1')!.continent)
  })

  it('keeps a guild hub from bridging unrelated projects and places it with the continent tied to it most broadly', () => {
    const countries: Country[] = [
      { id: 'big', uid: 'u0', born: 0, tiles: 400, kind: 'project' },
      { id: 'sciA', uid: 'u1', born: 1, tiles: 180, kind: 'project' },
      { id: 'sciB', uid: 'u2', born: 2, tiles: 120, kind: 'project' },
      { id: 'mill', uid: 'u3', born: 3, tiles: 90, kind: 'project' },
      { id: 'loom', uid: 'u4', born: 4, tiles: 90, kind: 'project' },
      { id: 'life', uid: 'u5', born: 5, tiles: 90, kind: 'project' },
      { id: 'guild', uid: 'u6', born: 6, tiles: 40, kind: 'guild' },
    ]
    const links: Tie[] = [
      tie('mill', 'loom', 40),
      tie('mill', 'life', 35),
      tie('loom', 'life', 30),
      tie('big', 'guild', 140),
      tie('sciA', 'guild', 50),
      tie('sciB', 'guild', 40),
      tie('mill', 'guild', 35),
      tie('loom', 'guild', 30),
      tie('life', 'guild', 25),
    ]
    const out = new Map(territories(countries, links).map((t) => [t.id, t]))
    expect(out.get('sciA')!.continent).not.toBe(out.get('sciB')!.continent)
    expect(out.get('mill')!.continent).toBe(out.get('loom')!.continent)
    expect(out.get('mill')!.continent).toBe(out.get('life')!.continent)
    expect(out.get('guild')!.continent).toBe(out.get('mill')!.continent)
  })

  it('lays several continents about as wide as they are tall, with land on both sides of the equator', () => {
    for (let n = 0; n < 12; n++) {
      const countries = [200, 170, 150, 90, 20].map((tiles, i) => ({ id: `c${i}`, uid: `${n}-${i}`, born: i, tiles }))
      const at = territories(countries, [tie('c0', 'c4', 3)]).flatMap((t) => t.tiles.map((p) => ({ x: Math.sqrt(3) * (p.q + p.r / 2), z: 1.5 * p.r })))
      const span = (k: 'x' | 'z'): number => Math.max(...at.map((p) => p[k])) - Math.min(...at.map((p) => p[k]))
      expect(span('x') / span('z')).toBeGreaterThan(0.65)
      expect(span('x') / span('z')).toBeLessThan(1.9)
      const north = at.filter((p) => p.z < 0).length / at.length
      expect(north).toBeGreaterThan(0.25)
      expect(north).toBeLessThan(0.75)
    }
  })
})
