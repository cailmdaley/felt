import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { territories } from '../continents'
import { dayLength, declination, FARTHEST, latitude, noonHeight, sunlight } from './climate'

const on = (day: string): number => declination(new Date(`${day}T12:00:00Z`))

describe('the sun over the map', () => {
  it('crosses the equator at the equinoxes and turns back at the solstices', () => {
    for (const [day, dec] of [
      ['2026-03-20', 0],
      ['2026-06-21', 23.44],
      ['2026-09-23', 0],
      ['2026-12-21', -23.44],
    ] as const)
      expect(Math.abs(on(day) - dec)).toBeLessThan(0.4)
  })

  it('gives winter to one end while the other has summer', () => {
    const [north, south] = [latitude(-90), latitude(90)]
    expect(sunlight(south, on('2026-12-21'))).toBeGreaterThan(3 * sunlight(north, on('2026-12-21')))
    expect(sunlight(north, on('2026-06-21'))).toBeGreaterThan(3 * sunlight(south, on('2026-06-21')))
  })

  it('keeps the days of a year in step with the ground they fall on', () => {
    fc.assert(
      fc.property(fc.double({ min: -500, max: 500, noNaN: true }), fc.integer({ min: 0, max: 364 }), (z, day) => {
        const lat = latitude(z)
        const dec = declination(new Date(Date.UTC(2026, 0, 1 + day)))
        expect(Math.abs(lat)).toBeLessThanOrEqual(FARTHEST)
        expect(dayLength(lat, dec) + dayLength(-lat, dec)).toBeCloseTo(24, 6)
        expect(sunlight(lat, dec)).toBeCloseTo(sunlight(-lat, -dec), 9)
        expect(sunlight(lat, dec)).toBeGreaterThanOrEqual(0)
        expect(sunlight(lat, dec)).toBeLessThan(1)
        expect(noonHeight(lat, dec)).toBeLessThanOrEqual(90)
      }),
    )
  })
})

describe('the equator', () => {
  /** The latitude of the middle of a country's land. */
  const lies = (tiles: { r: number }[]): number => latitude(tiles.reduce((s, t) => s + t.r * 1.5, 0) / tiles.length)

  it('runs through the middle of the largest continent, whatever else the map holds', () => {
    const world = (more: number): number => {
      const sizes = [400, 90, 60, ...Array.from({ length: more }, (_, i) => 30 + i)]
      const land = territories(
        sizes.map((tiles, i) => ({ id: `c${i}`, uid: `uid-${i}`, born: i, tiles })),
        [],
      )
      return lies(land.find((t) => t.id === 'c0')!.tiles)
    }
    for (const more of [0, 1, 6]) expect(Math.abs(world(more))).toBeLessThan(2)
  })
})
