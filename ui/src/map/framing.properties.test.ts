// Fits, centring, the least pan and short hops, on raised land.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { visibleRect, type Insets } from './camera.js'
import { centreOn, corners, distFor, ensureVisible, fitPlaces, limitsFor, opening, tween, uppOf, type Place, type Scene } from './framing.js'
import { settle, tableToScreen, type Heights, type TableView } from './tableCamera.js'

const opts = { seed: 20261222, numRuns: 200 }
const num = (min: number, max: number) => fc.double({ min, max, noNaN: true })
const world = { minX: -110, maxX: 110, minZ: -110, maxZ: 110 }
const alps: Heights = (x, z) => Math.max(0, 2 + 2 * Math.sin(x * 0.3) * Math.cos(z * 0.25))
const insets: fc.Arbitrary<Insets> = fc.record({ top: num(0, 80), right: num(0, 60), bottom: num(0, 160), left: num(0, 60) })
const way = fc.record({ turn: num(-Math.PI, Math.PI), tilt: num(-1, 1) })
const scene: fc.Arbitrary<Scene> = fc.tuple(fc.constantFrom({ w: 390, h: 844 }, { w: 1440, h: 900 }, { w: 844, h: 390 }), insets, way).map(([vp, i, way]) => ({ vp, insets: i, heights: alps, way, limits: limitsFor(world, vp, i, alps) }))
const place: fc.Arbitrary<Place> = fc.record({ x: num(-90, 90), z: num(-90, 90) }).map(g => ({ ...g, y: alps(g.x, g.z) }))
const view: fc.Arbitrary<TableView> = fc.record({ x: num(-100, 100), z: num(-100, 100), dist: num(6, 250), y: num(0, 4), turn: num(-Math.PI, Math.PI), tilt: num(-1, 1) })

const shown = (v: TableView, at: Place, s: Scene, slack = 1) => {
  const p = tableToScreen(v, s.vp, at, at.y)
  const r = visibleRect(s.vp, s.insets)!
  return !!p && p.x >= r.x0 - slack && p.x <= r.x1 + slack && p.y >= r.y0 - slack && p.y <= r.y1 + slack
}

describe('framing', () => {
  it('counts a pixel the same both ways', () => {
    fc.assert(fc.property(view, scene, (v, s) => {
      expect(distFor(uppOf(v, s.vp), s.vp)).toBeCloseTo(v.dist, 9)
    }), opts)
  })

  it('puts a place in the middle of the visible map, and it stays there', () => {
    fc.assert(
      fc.property(place, num(8, 200), scene, (at, dist, s) => {
        const v = centreOn(at, dist, s)
        const r = visibleRect(s.vp, s.insets)!
        const p = tableToScreen(v, s.vp, at, at.y)!
        expect(Math.hypot(p.x - (r.x0 + r.x1) / 2, p.y - (r.y0 + r.y1) / 2)).toBeLessThan(0.5)
        const later = settle(v, s.vp, s.heights, 5000)
        const q = tableToScreen(later, s.vp, at, at.y)!
        expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThan(s.vp.h * 0.06)
      }),
      opts,
    )
  })

  it('shows every place of a fit, and wastes little of the map', () => {
    fc.assert(
      fc.property(fc.array(place, { minLength: 3, maxLength: 40 }), scene, (places, s) => {
        const v = fitPlaces(places, s)!
        for (const at of places) expect(shown(v, at, s)).toBe(true)
        const r = visibleRect(s.vp, s.insets)!
        const ps = places.map(at => tableToScreen(v, s.vp, at, at.y)!)
        const across = (k: 'x' | 'y') => Math.max(...ps.map(p => p[k])) - Math.min(...ps.map(p => p[k]))
        if (v.dist > s.limits.minDist * 1.01) expect(Math.max(across('x') / (r.x1 - r.x0), across('y') / (r.y1 - r.y0))).toBeGreaterThan(0.2)
      }),
      opts,
    )
  })

  it('goes close to a mountain, however steep, with its summit in view', () => {
    // Stepping by how full the view is swings from far too near to far too far here.
    const steep: Heights = (x, z) => 3 * alps(x, z)
    const near = fc.record({ x: num(-6, 6), z: num(-6, 6) })
    const filled: number[] = []
    fc.assert(
      fc.property(place, fc.array(near, { minLength: 4, maxLength: 4 }), scene, (c, around, s0) => {
        const s = { ...s0, heights: steep, way: { turn: s0.way!.turn, tilt: 0 } }
        const places = around.map(d => ({ x: c.x + d.x, z: c.z + d.z, y: steep(c.x + d.x, c.z + d.z) }))
        const v = fitPlaces(places, s)!
        if (v.dist <= s.limits.minDist * 1.01) return
        for (const at of places) expect(shown(v, at, s)).toBe(true)
        const r = visibleRect(s.vp, s.insets)!
        const ps = places.map(at => tableToScreen(v, s.vp, at, at.y)!)
        const across = (k: 'x' | 'y') => Math.max(...ps.map(p => p[k])) - Math.min(...ps.map(p => p[k]))
        filled.push(Math.max(across('x') / (r.x1 - r.x0), across('y') / (r.y1 - r.y0)))
      }),
      opts,
    )
    // Nine in ten fill more than half of the map.
    expect(filled.sort((a, b) => a - b)[Math.floor(filled.length / 10)]).toBeGreaterThan(0.5)
  })

  it('shows the whole world from inside the farthest zoom', () => {
    fc.assert(
      fc.property(scene, s => {
        const v = fitPlaces(corners(world), s)!
        expect(v.dist).toBeLessThan(s.limits.maxDist)
        for (const c of corners(world)) expect(shown(v, c, s)).toBe(true)
      }),
      { ...opts, numRuns: 40 },
    )
  })

  it('opens on the whole world, or on a tall screen nearer over its middle, with every mainland well inside', () => {
    const land = corners({ minX: -80, maxX: 80, minZ: -80, maxZ: 80 })
    fc.assert(
      fc.property(fc.array(fc.record({ x: num(-70, 70), z: num(-70, 70) }).map(g => ({ ...g, y: 0 })), { minLength: 1, maxLength: 6 }), scene, (mainlands, s) => {
        const r = visibleRect(s.vp, s.insets)!
        const [all, v] = [fitPlaces(land, s)!, opening(land, mainlands, s)!]
        if (r.x1 - r.x0 >= r.y1 - r.y0) return void expect(v).toEqual(all)
        expect(v.dist).toBeGreaterThan(all.dist * 0.8)
        expect(v.dist).toBeLessThanOrEqual(all.dist)
        for (const at of mainlands) expect(shown(v, at, s, v.dist < all.dist ? -35 : 1)).toBe(true)
      }),
      { ...opts, numRuns: 60 },
    )
  })

  it('pans only when it must, and then the place shows', () => {
    fc.assert(
      fc.property(view, place, scene, (v, at, s) => {
        const next = ensureVisible(v, at, s)
        if (shown(v, at, s, -24)) expect(next).toBe(v)
        expect(shown(next, at, s)).toBe(true)
        expect(next.dist).toBeCloseTo(Math.min(Math.max(v.dist, next === v ? 0 : s.limits.minDist), next === v ? Infinity : s.limits.maxDist), 6)
      }),
      opts,
    )
  })

  it('hops from one view to the other without a step back', () => {
    fc.assert(
      fc.property(view, view, num(0, 1), (a, b, e) => {
        expect(tween(a, b, 0)).toBe(a)
        expect(tween(a, b, 1)).toBe(b)
        const v = tween(a, b, e)
        for (const k of ['x', 'z', 'dist', 'y'] as const) {
          expect(v[k]).toBeGreaterThanOrEqual(Math.min(a[k], b[k]) - 1e-6)
          expect(v[k]).toBeLessThanOrEqual(Math.max(a[k], b[k]) + 1e-6)
        }
      }),
      opts,
    )
  })
})
