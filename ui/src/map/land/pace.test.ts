import { describe, expect, it } from 'vitest'
import { BREATHE_MS, MOVING_PIXELS, Pace, type Step } from './pace'

/** Run a screen for `ms`, calling back `every` milliseconds. The eye travels until `until`. */
function run(pace: Pace, from: number, ms: number, until: number, { every = 1000 / 60, lit = false } = {}): Step[] {
  const steps: Step[] = []
  for (let t = from; t < from + ms; t += every) steps.push(pace.next(t, t < until, lit))
  return steps
}
const drawn = (steps: Step[]) => steps.filter((s) => s === 'move' || s === 'rest').length

describe('when the map draws', () => {
  it('draws every frame while the eye travels, and none once it has come to rest', () => {
    const pace = new Pace('small')
    expect(drawn(run(pace, 0, 1000, Infinity))).toBeGreaterThan(55)
    const after = run(pace, 1000, 10_000, 1000)
    expect(after.at(-1)).toBe('sleep')
    expect(drawn(after.slice(120))).toBe(0)
  })
  it('sharpens the picture as soon as the eye stops', () => {
    const pace = new Pace('small')
    run(pace, 0, 500, Infinity)
    expect(run(pace, 500, 300, 500)).toContain('rest')
  })
  it('lets lights breathe slowly for a while, then stops', () => {
    const pace = new Pace('small')
    run(pace, 0, 500, Infinity)
    const after = run(pace, 500, BREATHE_MS + 5000, 500, { lit: true })
    const second = after.slice(300, 360)
    expect(drawn(second)).toBeGreaterThan(4)
    expect(drawn(second)).toBeLessThanOrEqual(10)
    expect(after.at(-1)).toBe('sleep')
  })
  it('holds still between movements for people who ask for less motion', () => {
    const pace = new Pace('small', true)
    run(pace, 0, 500, Infinity)
    expect(drawn(run(pace, 700, 5000, 500, { lit: true }))).toBe(1)
    expect(pace.flow(501)).toBe(0)
  })
  it('wakes when something stirs', () => {
    const pace = new Pace('small')
    run(pace, 0, 5000, 100)
    expect(pace.next(6000, false, false)).toBe('sleep')
    pace.stir(6100)
    expect(pace.next(6100, false, false)).toBe('move')
  })
  it('draws a 120 Hz screen at 60', () => {
    expect(drawn(run(new Pace('small'), 0, 1000, Infinity, { every: 1000 / 120 }))).toBeLessThan(65)
  })
})

describe('how finely the map draws', () => {
  const pixels = (p: Pace, w = 780, h = 1688) => w * h * p.scale(w, h) ** 2
  it('stays under the pixels a phone is given', () => {
    expect(pixels(new Pace('small'))).toBeLessThanOrEqual(MOVING_PIXELS.small * 1.001)
  })
  it('draws fewer when frames run late because of them', () => {
    const pace = new Pace('small')
    for (let t = 0; t < 4000; ) pace.next((t += pixels(pace) > 330_000 ? 33 : 17), true, false)
    expect(pixels(pace)).toBeLessThanOrEqual(330_000)
  })
  it('keeps its sharpness on a screen held to 30 a second', () => {
    const pace = new Pace('small')
    run(pace, 0, 20_000, Infinity, { every: 1000 / 30 })
    expect(pixels(pace)).toBeCloseTo(MOVING_PIXELS.small, -2)
  })
})
