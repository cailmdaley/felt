// The phone layer's laws: flights, edge markers, walks and motion quality.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { groundToScreen, type View } from '../camera.js'
import { ARC_MAX_MS, flightBetween } from './arc.js'
import { BEACON_INSET, BEACON_MERGE, edgeBeacons } from './beacons.js'
import { MotionQuality, SCALES } from './quality.js'
import { Walk, type Stop } from './walk.js'

const opts = { seed: 20261222, numRuns: 300 }
const vp = { w: 390, h: 844 }
const TOP = 0.5
const num = (min: number, max: number) => fc.double({ min, max, noNaN: true })
const ground = fc.record({ x: num(-200, 200), z: num(-200, 200) })
const view: fc.Arbitrary<View> = fc.record({ cx: num(-200, 200), cz: num(-200, 200), upp: num(0.0035, TOP) })

describe('a flight', () => {
  it('starts and lands exactly, never jumps, and never rises past the world', () => {
    fc.assert(
      fc.property(view, view, (a, b) => {
        const f = flightBetween(a, b, vp, TOP, 260)
        expect(f.at(0)).toEqual(a)
        expect(f.at(1)).toEqual(b)
        expect(f.ms).toBeGreaterThan(0)
        expect(f.ms).toBeLessThanOrEqual(ARC_MAX_MS)
        // No step moves the picture by more than a fifth of the screen or zooms by more than a tenth.
        let prev = a
        let [low, high, moved, zoomed] = [Infinity, 0, 0, 0]
        const steps = 400
        for (let i = 1; i <= steps; i++) {
          const v = f.at(i / steps)
          low = Math.min(low, v.upp)
          high = Math.max(high, v.upp)
          moved = Math.max(moved, Math.hypot(v.cx - prev.cx, v.cz - prev.cz) / Math.max(v.upp, prev.upp))
          zoomed = Math.max(zoomed, Math.abs(Math.log(v.upp / prev.upp)))
          prev = v
        }
        expect(high).toBeLessThanOrEqual(TOP + 1e-9)
        expect(low).toBeGreaterThanOrEqual(Math.min(a.upp, b.upp) - 1e-9)
        expect(moved).toBeLessThan(vp.w / 5)
        expect(zoomed).toBeLessThan(0.1)
      }),
      opts,
    )
  })

  it('rises between two streets far apart, so the land between shows', () => {
    const f = flightBetween({ cx: -100, cz: 0, upp: 0.018 }, { cx: 100, cz: 0, upp: 0.018 }, vp, TOP, 260)
    expect(f.at(0.5).upp).toBeGreaterThan(0.1)
    expect(f.at(0.5).cx).toBeCloseTo(0, 6)
  })
})

describe('edge markers', () => {
  const visible = { x0: 0, y0: 64, x1: 390, y1: 770 }
  it('stand for exactly the threads off the visible map, each once, inside its edge and apart from each other', () => {
    fc.assert(
      fc.property(view, fc.array(ground, { maxLength: 12 }), (v, places) => {
        const sources = places.map((at, i) => ({ id: `t${i}`, at }))
        const out = edgeBeacons(sources, v, vp, visible)
        const off = sources.filter(s => {
          const q = groundToScreen(v, vp, s.at)
          return q.x < visible.x0 || q.x > visible.x1 || q.y < visible.y0 || q.y > visible.y1
        })
        expect(out.flatMap(b => b.ids).sort()).toEqual(off.map(s => s.id).sort())
        for (const [i, b] of out.entries()) {
          expect(b.p.x).toBeGreaterThanOrEqual(visible.x0 + BEACON_INSET - 1e-6)
          expect(b.p.x).toBeLessThanOrEqual(visible.x1 - BEACON_INSET + 1e-6)
          expect(b.p.y).toBeGreaterThanOrEqual(visible.y0 + BEACON_INSET - 1e-6)
          expect(b.p.y).toBeLessThanOrEqual(visible.y1 - BEACON_INSET + 1e-6)
          for (const c of out.slice(i + 1)) expect(Math.hypot(b.p.x - c.p.x, b.p.y - c.p.y)).toBeGreaterThanOrEqual(BEACON_MERGE)
        }
      }),
      opts,
    )
  })
})

describe('a walk', () => {
  it('visits every stop once before any twice, whatever comes and goes', () => {
    fc.assert(
      fc.property(fc.array(ground, { minLength: 1, maxLength: 10 }), (places) => {
        const stops = places.map((at, i) => ({ id: `t${i}`, at }))
        const w = new Walk()
        let from = { x: 0, z: 0 }
        let here: string | null = null
        const went: string[] = []
        for (let i = 0; i < stops.length * 2; i++) {
          const s: Stop = w.next(stops, from, here)!
          went.push(s.id)
          if (stops.length > 1) expect(s.id).not.toBe(here)
          from = s.at
          here = s.id
        }
        expect(new Set(went.slice(0, stops.length)).size).toBe(stops.length)
        // A stop that is gone is never walked to.
        const left = stops.slice(1)
        const s = w.next(left, from, here)
        if (left.length) expect(left).toContain(s)
        else expect(s).toBeNull()
      }),
      opts,
    )
  })
})

describe('motion quality', () => {
  const run = (q: MotionQuality, dt: number, n: number, t0 = 1000) => {
    let s = 1
    for (let i = 0; i < n; i++) s = q.scale(t0 + i * dt, true)
    return s
  }
  it('keeps every pixel at speed and at rest, and sheds them only while moving slowly', () => {
    expect(run(new MotionQuality(), 16.7, 300)).toBe(1)
    const q = new MotionQuality()
    expect(run(q, 40, 60)).toBe(SCALES[SCALES.length - 1])
    expect(q.scale(9000, false)).toBe(1)
    // One long gap is a pause, not a slow frame.
    const p = new MotionQuality()
    run(p, 16.7, 20)
    expect(p.scale(9000, true)).toBe(1)
  })
})
