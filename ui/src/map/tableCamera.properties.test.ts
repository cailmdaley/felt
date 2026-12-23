// The raised land's camera, and what a hand can do to it.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { Point } from './camera.js'
import { IDLE, step, type GestureEvent } from './gestures.js'
import { REACH, frame, nudged, pitchOf, screenToTable, settle, restingHeight, squared, tableMoves, tableToScreen, tiltFor, wayTo, type Heights, type Limits, type TableView } from './tableCamera.js'

const opts = { seed: 20261222, numRuns: 300 }
const phone = { w: 390, h: 844 }
const limits: Limits = { minDist: 5, maxDist: 320, minX: -400, maxX: 400, minZ: -400, maxZ: 400 }
const num = (min: number, max: number) => fc.double({ min, max, noNaN: true })
const viewport = fc.constantFrom(phone, { w: 844, h: 390 }, { w: 1440, h: 900 })
const view = fc.record({ x: num(-60, 60), z: num(-60, 60), dist: num(8, 220), y: num(0, 4), turn: num(-Math.PI, Math.PI), tilt: num(-1, 1) }) as fc.Arbitrary<TableView>
const part = fc.record({ u: num(0, 1), v: num(0, 1) })
/** The part of the screen that is never near the horizon. */
const low = fc.record({ u: num(0, 1), v: num(0.45, 1) })
const on = (vp: { w: number; h: number }, q: { u: number; v: number }): Point => ({ x: q.u * vp.w, y: q.v * vp.h })
/** Whether the ground under `p` is near enough to follow a finger exactly. */
const inReach = (v: TableView, vp: { w: number; h: number }, p: Point): boolean => {
  const f = frame(v, vp)
  const g = screenToTable(v, vp, p)
  return Math.hypot(g.x - f.eye[0], g.z - f.eye[2]) < (REACH * (f.eye[1] - v.y)) / Math.tan(pitchOf(v)) - 1e-6
}
/** Mountains a mile high and close together. */
const alps: Heights = (x, z) => Math.max(0, 3 + 3 * Math.sin(x * 0.7) * Math.cos(z * 0.6))

describe('the table camera', () => {
  it('has square axes, and looks at its place in the middle of the screen', () => {
    fc.assert(
      fc.property(view, viewport, (v, vp) => {
        const f = frame(v, vp)
        const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
        for (const [a, b, want] of [[f.forward, f.forward, 1], [f.right, f.right, 1], [f.up, f.up, 1], [f.forward, f.right, 0], [f.forward, f.up, 0], [f.right, f.up, 0]] as const) expect(dot(a, b)).toBeCloseTo(want, 9)
        const p = tableToScreen(v, vp, v, v.y)!
        expect(p.x).toBeCloseTo(vp.w / 2, 6)
        expect(p.y).toBeCloseTo(vp.h / 2, 6)
        expect(p.depth).toBeCloseTo(v.dist, 6)
      }),
      opts,
    )
  })

  it('finds the ground under a point where that ground shows', () => {
    fc.assert(
      fc.property(view, viewport, part, (v, vp, q) => {
        const p = on(vp, q)
        fc.pre(inReach(v, vp, p))
        const back = tableToScreen(v, vp, screenToTable(v, vp, p), v.y)!
        expect(back.x).toBeCloseTo(p.x, 4)
        expect(back.y).toBeCloseTo(p.y, 4)
      }),
      opts,
    )
  })

  it('points a marker the way a place shows from the middle of the screen', () => {
    const v: TableView = { x: 3, z: -2, dist: 60, y: 0, turn: 0, tilt: 0 }
    expect(wayTo(v, { x: 90, z: -2 })).toBeCloseTo(0)
    expect(wayTo(v, { x: 3, z: 90 })).toBeCloseTo(Math.PI / 2)
    fc.assert(
      fc.property(view, num(-3, 3), (v, a) => {
        const near = tableToScreen(v, phone, { x: v.x + Math.cos(a) * 0.01, z: v.z + Math.sin(a) * 0.01 }, v.y)!
        const way = wayTo(v, { x: v.x + Math.cos(a), z: v.z + Math.sin(a) })
        expect(Math.sign(Math.round((near.x - phone.w / 2) * 1e4))).toBe(Math.sign(Math.round(Math.cos(way) * 0.01 * 1e4)) || Math.sign(Math.round((near.x - phone.w / 2) * 1e4)))
        expect((near.y - phone.h / 2) * Math.sin(way)).toBeGreaterThanOrEqual(-1e-6)
      }),
      opts,
    )
  })
})

describe('a hand on the raised land', () => {
  it('keeps the ground it took hold of under the finger, whatever its height', () => {
    fc.assert(
      fc.property(view, viewport, low, low, num(0, 3), (v, vp, a, b, up) => {
        const [p, q] = [on(vp, a), on(vp, b)]
        const held = Math.min(v.y + up, frame(v, vp).eye[1] - 0.5 * v.dist * Math.sin(pitchOf(v)))
        const g = screenToTable(v, vp, p, held)
        const after = tableMoves(vp, limits, held).pan(v, p, q)
        fc.pre(inReach(v, vp, p) && inReach(after, vp, q) && inReach({ ...v, y: held }, vp, p) && inReach({ ...after, y: held }, vp, q))
        const shown = tableToScreen(after, vp, g, held)!
        expect(shown.x).toBeCloseTo(q.x, 3)
        expect(shown.y).toBeCloseTo(q.y, 3)
        expect([after.y, after.dist]).toEqual([v.y, v.dist])
      }),
      opts,
    )
  })

  it('never throws the map: a pixel of finger moves the eye a few pixels of ground at most, in the sky too', () => {
    fc.assert(
      fc.property(view, viewport, part, num(0, 6.28), (v, vp, a, way) => {
        const p = on(vp, a)
        const q = { x: p.x + 4 * Math.cos(way), y: p.y + 4 * Math.sin(way) }
        const after = tableMoves(vp, limits).pan(v, p, q)
        const pixel = (2 * v.dist) / (frame(v, vp).g * vp.h) / Math.sin(pitchOf(v))
        expect(Math.hypot(after.x - v.x, after.z - v.z) / (4 * pixel)).toBeLessThan(6)
      }),
      { ...opts, numRuns: 2000 },
    )
  })

  it('zooms about the fingers, and stops at its limits', () => {
    fc.assert(
      fc.property(view, viewport, part, num(0.3, 3), (v, vp, a, f) => {
        const p = on(vp, a)
        const after = tableMoves(vp, limits).zoomAbout(v, p, f)
        expect(after.dist).toBeCloseTo(Math.min(Math.max(v.dist * f, limits.minDist), limits.maxDist), 9)
        fc.pre(inReach(v, vp, p) && inReach(after, vp, p))
        const shown = tableToScreen(after, vp, screenToTable(v, vp, p), v.y)!
        expect(shown.x).toBeCloseTo(p.x, 3)
        expect(shown.y).toBeCloseTo(p.y, 3)
      }),
      opts,
    )
  })

  it('crosses mountains without a bob: the ground stays under the finger while the table follows', () => {
    fc.assert(
      fc.property(num(-30, 30), num(-30, 30), num(20, 60), num(-3, 3), num(-0.5, 1), (x, z, dist, turn, tilt) => {
        let v: TableView = { x, z, dist, y: 0, turn, tilt }
        v = { ...v, y: restingHeight(v, alps) }
        const start = { x: 200, y: 640 }
        const y = alps(screenToTable(v, phone, start).x, screenToTable(v, phone, start).z) * 0.5
        const g = screenToTable(v, phone, start, y)
        let state = IDLE
        const send = (e: GestureEvent) => {
          const r = step(state, e, { view: v, moves: tableMoves(phone, limits, y) })
          state = r.state
          v = r.view
        }
        send({ type: 'down', id: 1, kind: 'touch', p: start, t: 0, button: 0 })
        for (let k = 1; k <= 30; k++) {
          const p = { x: 200, y: 640 - k * 11 }
          const was = v.y
          send({ type: 'move', id: 1, kind: 'touch', p, t: k * 16 })
          send({ type: 'tick', t: k * 16 })
          v = settle(v, phone, alps, 16, { p, y })
          expect(Math.abs(v.y - was)).toBeLessThan(0.05 * dist)
          const shown = tableToScreen(v, phone, g, y)!
          expect(Math.hypot(shown.x - p.x, shown.y - p.y)).toBeLessThan(0.5)
        }
      }),
      { ...opts, numRuns: 100 },
    )
  })

  it('turns with fingers that twist, about the ground between them, while they spread and drag', () => {
    const wide: Limits = { minDist: 1, maxDist: 1e4, minX: -1e5, maxX: 1e5, minZ: -1e5, maxZ: 1e5 }
    const hand = fc.record({ x: num(40, 350), y: num(420, 800), gap: num(60, 300), way: num(-Math.PI, Math.PI) })
    fc.assert(
      fc.property(view, hand, hand, (v, h, k) => {
        const fingers = ({ x, y, gap, way }: typeof h): [Point, Point] => {
          const [dx, dy] = [(Math.cos(way) * gap) / 2, (Math.sin(way) * gap) / 2]
          return [{ x: x - dx, y: y - dy }, { x: x + dx, y: y + dy }]
        }
        const next = tableMoves(phone, wide).pinch(v, ...fingers(h), ...fingers(k), k.way - h.way)
        expect(next.dist).toBeCloseTo((v.dist * h.gap) / k.gap, 6)
        expect(Math.cos(next.turn - v.turn + k.way - h.way)).toBeCloseTo(1, 9)
        expect(Math.abs(next.turn)).toBeLessThanOrEqual(Math.PI + 1e-9)
        fc.pre(inReach(v, phone, h) && inReach(next, phone, k))
        const shown = tableToScreen(next, phone, screenToTable(v, phone, h), v.y)!
        expect(shown.x).toBeCloseTo(k.x, 3)
        expect(shown.y).toBeCloseTo(k.y, 3)
      }),
      { ...opts, numRuns: 1000 },
    )
  })

  it('keeps the ground under both fingers when seen from straight above', () => {
    const v: TableView = { x: 4, z: -7, dist: 40, y: 1, turn: 0.8, tilt: 1 }
    const [a0, b0, a1, b1] = [{ x: 100, y: 500 }, { x: 260, y: 460 }, { x: 150, y: 420 }, { x: 240, y: 600 }]
    const next = tableMoves(phone, limits).pinch(v, a0, b0, a1, b1, Math.atan2(b1.y - a1.y, b1.x - a1.x) - Math.atan2(b0.y - a0.y, b0.x - a0.x))
    for (const [p, q] of [[a0, a1], [b0, b1]]) {
      const shown = tableToScreen(next, phone, screenToTable(v, phone, p), v.y)!
      expect(Math.hypot(shown.x - q.x, shown.y - q.y)).toBeLessThan(6)
    }
  })

  it('leans from nearly straight above to low over the land, and as far again after a zoom', () => {
    fc.assert(
      fc.property(view, fc.integer({ min: -900, max: 900 }), num(0.2, 5), (v, dy, f) => {
        const moves = tableMoves(phone, limits)
        const leaned = moves.lean(v, dy)
        expect(pitchOf(leaned)).toBeGreaterThan(0.13)
        expect(pitchOf(leaned)).toBeLessThan(1.46)
        expect(tiltFor(pitchOf(leaned), v.dist)).toBeCloseTo(leaned.tilt, 9)
        fc.pre(Math.abs(v.tilt) < 0.99)
        expect(Math.sign(pitchOf(leaned) - pitchOf(v)) + 0).toBe(Math.sign(dy))
        const nearer = moves.zoomAbout(leaned, { x: 195, y: 422 }, f)
        expect(nearer.tilt).toBe(leaned.tilt)
        // What it looks at stays where it was.
        const shown = tableToScreen(leaned, phone, v, v.y)!
        expect(shown.x).toBeCloseTo(195, 6)
        expect(shown.y).toBeCloseTo(422, 6)
      }),
      opts,
    )
  })

  it('goes to even steps with a key, reaches north again, and stops looking straight down and along the ground', () => {
    const moves = tableMoves(phone, { minDist: 1, maxDist: 1e4, minX: -1e4, maxX: 1e4, minZ: -1e4, maxZ: 1e4 })
    const mid = { x: 195, y: 422 }
    let v: TableView = { x: 3, z: 4, dist: 60, y: 1, turn: 0.1, tilt: 0 }
    v = nudged(v, 1, 0, moves, mid)
    expect(v.turn).toBeCloseTo(Math.PI / 12, 12)
    v = nudged(v, -1, 0, moves, mid)
    expect(v.turn).toBe(0)
    for (let i = 0; i < 24; i++) v = nudged(v, 1, 0, moves, mid)
    expect(v.turn).toBeCloseTo(0, 9)
    for (let i = 0; i < 6; i++) v = nudged(v, 0, 1, moves, mid)
    expect(v.tilt).toBe(-1)
    for (let i = 0; i < 4; i++) v = nudged(v, 0, -1, moves, mid)
    expect(v.tilt).toBe(0)
    expect(nudged(v, 0, -1, moves, mid).tilt).toBe(0.25)
  })

  it('comes to rest facing north and at its usual slope when it is all but there', () => {
    const v: TableView = { x: 1, z: 2, dist: 40, y: 1, turn: 0.05, tilt: -0.03 }
    expect(squared(v)).toEqual({ ...v, turn: 0, tilt: 0 })
    const away = { ...v, turn: 1, tilt: 0.5 }
    expect(squared(away)).toBe(away)
  })

  it('points a marker the way a place shows on a turned map', () => {
    fc.assert(
      fc.property(view, num(-60, 60), num(-60, 60), (v0, x, z) => {
        const v = { ...v0, tilt: 1 }
        const p = tableToScreen(v, phone, { x, z }, v.y)
        fc.pre(!!p && Math.hypot(x - v.x, z - v.z) > 1)
        const way = Math.atan2(p!.y - 422, p!.x - 195)
        expect(Math.cos(way - wayTo(v, { x, z }))).toBeGreaterThan(0.97)
      }),
      opts,
    )
  })

  it('comes to rest, with the eye clear of the ground', () => {
    fc.assert(
      fc.property(view, v0 => {
        let v = v0
        for (let k = 0; k < 600; k++) {
          const next = settle(v, phone, alps, 16)
          if (next === v) break
          v = next
        }
        expect(settle(v, phone, alps, 16)).toBe(v)
        const [ex, ey, ez] = frame(v, phone).eye
        expect(ey).toBeGreaterThan(alps(ex, ez))
      }),
      opts,
    )
  })
})
