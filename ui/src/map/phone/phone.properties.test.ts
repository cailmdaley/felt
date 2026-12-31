// The phone layer's laws: flights, edge markers, and walks.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { ARC_MAX_MS, flightBetween } from './arc.js'
import { BEACON_INSET, BEACON_MERGE, edgeBeacons } from './beacons.js'
import { uppOf } from '../framing.js'
import { tableToScreen, type TableView } from '../tableCamera.js'
import { Walk, type Stop } from './walk.js'

const opts = { seed: 20261222, numRuns: 300 }
const vp = { w: 390, h: 844 }
const TOP = 500
const num = (min: number, max: number) => fc.double({ min, max, noNaN: true })
const ground = fc.record({ x: num(-200, 200), z: num(-200, 200), y: num(0, 5) })
const view: fc.Arbitrary<TableView> = fc.record({ x: num(-200, 200), z: num(-200, 200), dist: num(4, TOP), y: num(0, 3), turn: num(-Math.PI, Math.PI), tilt: num(-1, 1) })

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
          low = Math.min(low, v.dist)
          high = Math.max(high, v.dist)
          moved = Math.max(moved, Math.hypot(v.x - prev.x, v.z - prev.z) / Math.max(uppOf(v, vp), uppOf(prev, vp)))
          zoomed = Math.max(zoomed, Math.abs(Math.log(v.dist / prev.dist)))
          prev = v
        }
        expect(high).toBeLessThanOrEqual(TOP + 1e-9)
        expect(low).toBeGreaterThanOrEqual(Math.min(a.dist, b.dist) - 1e-9)
        expect(moved).toBeLessThan(vp.w / 5)
        expect(zoomed).toBeLessThan(0.1)
      }),
      opts,
    )
  })

  it('rises between two streets far apart, so the land between shows', () => {
    const f = flightBetween({ x: -100, z: 0, dist: 18, y: 0, turn: 0, tilt: 0 }, { x: 100, z: 0, dist: 18, y: 0, turn: 0, tilt: 0 }, vp, TOP, 260)
    expect(f.at(0.5).dist).toBeGreaterThan(100)
    expect(f.at(0.5).x).toBeCloseTo(0, 6)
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
          const q = tableToScreen(v, vp, s.at, s.at.y)
          return !q || q.x < visible.x0 || q.x > visible.x1 || q.y < visible.y0 || q.y > visible.y1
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

  it('leave a corner that is taken, by the way along the edge', () => {
    const wide = { x0: 0, y0: 64, x1: 860, y1: 740 }
    const taken = { x0: 740, y0: 620, x1: 860, y1: 740 }
    fc.assert(
      fc.property(view, fc.array(ground, { maxLength: 12 }), (v, places) => {
        const sources = places.map((at, i) => ({ id: `t${i}`, at }))
        const size = { w: 860, h: 800 }
        const [free, out] = [edgeBeacons(sources, v, size, wide), edgeBeacons(sources, v, size, wide, taken)]
        expect(out.flatMap(b => b.ids).sort()).toEqual(free.flatMap(b => b.ids).sort())
        for (const { p } of out) {
          expect(p.x + BEACON_INSET <= taken.x0 + 1e-6 || p.y + BEACON_INSET <= taken.y0 + 1e-6).toBe(true)
          const edge = [p.x - BEACON_INSET - wide.x0, wide.x1 - BEACON_INSET - p.x, p.y - BEACON_INSET - wide.y0, wide.y1 - BEACON_INSET - p.y]
          expect(Math.min(...edge.map(Math.abs))).toBeLessThan(1e-6)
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

  it('steps back to the previous stop in the walk', () => {
    const stops: Stop[] = [
      { id: 'a', at: { x: 0, z: 0 } },
      { id: 'b', at: { x: 10, z: 0 } },
      { id: 'c', at: { x: 30, z: 0 } },
    ]
    const w = new Walk()
    const first = w.next(stops, { x: 0, z: 0 })!
    const second = w.next(stops, first.at, first.id)!
    const back = w.prev(stops, second.at, second.id)!
    expect(back.id).toBe(first.id)
  })
})
