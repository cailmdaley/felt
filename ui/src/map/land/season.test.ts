import { describe, expect, it } from 'vitest'
import { DEGREES, latitude } from './climate.js'
import { daylight } from './daylight.js'
import { air, seasonOf, sunAt } from './season.js'

const JUNE = seasonOf(172),
  DECEMBER = seasonOf(356),
  NORTH = -55 / DEGREES,
  SOUTH = 55 / DEGREES

describe('the seasons of a land', () => {
  it('has winter at one end while the other has summer, and changes them over', () => {
    expect(air(DECEMBER, NORTH, 0)).toBeLessThan(-10)
    expect(air(DECEMBER, SOUTH, 0)).toBeGreaterThan(8)
    expect(air(JUNE, NORTH, 0)).toBeGreaterThan(8)
    expect(air(JUNE, SOUTH, 0)).toBeLessThan(-10)
  })
  it('keeps the middle warm all year, and its peaks cold', () => {
    for (let day = 1; day < 366; day += 14) {
      const s = seasonOf(day)
      expect(air(s, 0, 0)).toBeGreaterThan(18)
      expect(air(s, 0, 4.5)).toBeLessThan(0)
    }
  })
  it('runs from one year into the next without a jump', () => {
    for (const z of [NORTH, 0, SOUTH]) expect(Math.abs(air(seasonOf(365), z, 0) - air(seasonOf(1), z, 0))).toBeLessThan(0.5)
  })
  it('gives the end that has summer the high sun', () => {
    const high = (z: number, s = JUNE) => sunAt(12, s.sun, latitude(z))[1]
    expect(high(NORTH)).toBeGreaterThan(high(SOUTH) + 0.2)
    expect(high(NORTH, DECEMBER)).toBeLessThan(high(SOUTH, DECEMBER) - 0.2)
  })
  it('puts the sun at noon in the south for the north, and in the north for the south', () => {
    expect(sunAt(12, JUNE.sun, latitude(NORTH))[2]).toBeGreaterThan(0)
    expect(sunAt(12, JUNE.sun, latitude(SOUTH))[2]).toBeLessThan(0)
  })
  it('lights every place at midday, whatever the day of the year', () => {
    for (let day = 1; day < 366; day += 30) for (const z of [NORTH, 0, SOUTH]) expect(daylight(12, seasonOf(day).sun, latitude(z)).up).toBeTruthy()
  })
})
