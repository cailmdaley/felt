import { describe, expect, it } from 'vitest'
import type { Land } from './land/raise'
import { whole } from './land/spread'
import { climbs, footpaths, heightAt, hillBy } from './ways'

/** A round island with one mountain on it, and a strait that cuts off its east. */
function island(): Land {
  const n = 256
  const size = 64
  const height = new Float32Array(n * n)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = ((i + 0.5) / n - 0.5) * size
      const z = ((j + 0.5) / n - 0.5) * size
      const strait = Math.abs(x - 18) < 1.5
      height[j * n + i] = Math.hypot(x, z) > 28 || strait ? -1 : 0.4 + 4 * Math.exp(-(x * x + z * z) / 12)
    }
  }
  return { size, x0: -size / 2, z0: -size / 2, n, height, river: new Uint8Array(n * n), cn: 1, cover: new Uint8Array(4), relief: new Uint8Array(3) }
}
const land = island()
const look = (steps: number) => ({ worn: steps, lit: 0, hue: 0 })

describe('footpaths', () => {
  const from = { x: -12, z: 0 }
  const to = [
    { x: 10, z: 0, steps: 1 },
    { x: 11, z: 3, steps: 2 },
    { x: 24, z: 0, steps: 4 },
  ]
  const { pieces, routes } = whole(footpaths(land, from, to, look))

  it('lead to every place, round the mountain, and by boat only where there is no other way', () => {
    routes.forEach((r, i) => {
      expect(r.slice(0, 2)).toStrictEqual([from.x, from.z])
      expect(r.slice(-2)).toStrictEqual([to[i].x, to[i].z])
      let top = 0
      for (let k = 0; k < r.length; k += 2) top = Math.max(top, heightAt(land, r[k], r[k + 1]))
      expect(top).toBeLessThan(heightAt(land, 0, 0) / 2)
    })
    expect(pieces.some(p => p.sea.some(Boolean))).toBe(true)
    expect(whole(footpaths(land, from, to.slice(0, 2), look)).pieces.some(p => p.sea.some(Boolean))).toBe(false)
  })
  it('join where they go the same way, trodden by all who take it', () => {
    const leaving = pieces.filter(p => p.along === 0)
    expect(leaving.reduce((sum, p) => sum + p.worn, 0)).toBe(7)
    // every place is reached by one stretch, worn by its own walkers or by more that go on
    for (const t of to) expect(pieces.filter(p => p.xz.at(-2) === t.x && p.xz.at(-1) === t.z).map(p => p.worn >= t.steps)).toStrictEqual([true])
  })
  it('are none to a place on the spot', () => {
    expect(whole(footpaths(land, from, [{ ...from, steps: 3 }], look)).pieces).toStrictEqual([])
  })
})

describe('the ways up a mountain', () => {
  const hill = hillBy(land, { x: 0, z: 8 })
  it('climb the highest ground a walk away, from the village’s side', () => {
    expect(Math.hypot(hill.peak.x, hill.peak.z)).toBeLessThan(1)
    expect(Math.hypot(hill.camp.x, hill.camp.z)).toBeLessThan(8)
  })
  it('end as high as each attempt came', () => {
    const up = [1, 0.76, 0.46, 0.46].map(share => ({ share, ...look(1) }))
    const ends = whole(climbs(land, hill, up)).map(p => heightAt(land, p.xz.at(-2)!, p.xz.at(-1)!))
    expect(ends).toHaveLength(4)
    expect(ends[0]).toBeGreaterThan(hill.peak.y * 0.9)
    expect(ends[0]).toBeGreaterThan(ends[1])
    expect(ends[1]).toBeGreaterThan(ends[2])
  })
})
