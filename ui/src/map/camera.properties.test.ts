// The camera laws, over viewports from a tall phone to an ultrawide.
//
// The affine map is checked against a THREE OrthographicCamera built the way
// MapPage builds it, so a sign error shared by both directions of the map
// cannot pass as a round trip. The gesture primitive is checked by its anchor
// law: the ground under the start point lands under the end point.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import * as THREE from 'three'
import {
  FLIGHT_MS,
  K,
  UPP_MIN,
  VIEW_DIRECTION,
  ease,
  ensureVisible,
  fitBox,
  groundOf,
  groundToScreen,
  pan,
  pinch,
  screenToGround,
  transform,
  tween,
  uppMaxFor,
  visibleRect,
  zoomAbout,
  type Box,
  type Insets,
  type View,
  type Viewport,
} from './camera.js'

const RUNS = 200
const opts = { seed: 20261204, numRuns: RUNS }

const viewport = fc
  .record({ h: fc.integer({ min: 320, max: 1400 }), aspect: fc.double({ min: 0.4, max: 2.5, noNaN: true }) })
  .map(({ h, aspect }): Viewport => ({ w: Math.max(200, Math.round(h * aspect)), h }))

const view = fc.record({
  cx: fc.double({ min: -200, max: 200, noNaN: true }),
  cz: fc.double({ min: -200, max: 200, noNaN: true }),
  upp: fc.double({ min: UPP_MIN, max: 0.4, noNaN: true }),
})

const unit = fc.double({ min: 0, max: 1, noNaN: true })
const pointIn = (vp: Viewport) => fc.record({ x: unit, y: unit }).map(({ x, y }) => ({ x: x * vp.w, y: y * vp.h }))

const insetsFor = (vp: Viewport) =>
  fc
    .record({ top: unit, right: unit, bottom: unit, left: unit })
    .map(
      (f): Insets => ({ top: f.top * vp.h * 0.2, right: f.right * vp.w * 0.4, bottom: f.bottom * vp.h * 0.45, left: f.left * vp.w * 0.1 }),
    )

const box = fc
  .record({
    x: fc.double({ min: -150, max: 150, noNaN: true }),
    z: fc.double({ min: -150, max: 150, noNaN: true }),
    w: fc.double({ min: 2, max: 260, noNaN: true }),
    d: fc.double({ min: 2, max: 260, noNaN: true }),
  })
  .map(({ x, z, w, d }): Box => ({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 }))

const close = (a: number, b: number, tol: number) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tol)

/** The camera MapPage renders with for `v` in `vp`. */
function threeCamera(v: View, vp: Viewport): THREE.OrthographicCamera {
  const span = v.upp * vp.h
  const aspect = vp.w / vp.h
  const cam = new THREE.OrthographicCamera((-span * aspect) / 2, (span * aspect) / 2, span / 2, -span / 2, 0.1, 750)
  const dir = new THREE.Vector3(VIEW_DIRECTION.x, VIEW_DIRECTION.y, VIEW_DIRECTION.z).normalize()
  const centre = new THREE.Vector3(v.cx, 0, v.cz)
  cam.position.copy(centre).addScaledVector(dir, 220)
  cam.lookAt(centre)
  cam.updateProjectionMatrix()
  cam.updateMatrixWorld()
  return cam
}

describe('the affine map agrees with the renderer', () => {
  it('screenToGround is where the THREE camera ray meets the ground', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp))),
        ([vp, v, p]) => {
          const cam = threeCamera(v, vp)
          const ndc = new THREE.Vector3((p.x / vp.w) * 2 - 1, 1 - (p.y / vp.h) * 2, -1)
          const near = ndc.clone().unproject(cam)
          const far = ndc.clone().setZ(1).unproject(cam)
          const t = near.y / (near.y - far.y)
          const hit = near.clone().lerp(far, t)
          const g = screenToGround(v, vp, p)
          close(g.x, hit.x, 1e-6 * (1 + Math.abs(hit.x)) + 1e-6)
          close(g.z, hit.z, 1e-6 * (1 + Math.abs(hit.z)) + 1e-6)
        },
      ),
      opts,
    )
  })

  it('groundToScreen is where the THREE camera projects a ground point', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp))),
        ([vp, v, p]) => {
          const g = screenToGround(v, vp, p)
          const ndc = new THREE.Vector3(g.x, 0, g.z).project(threeCamera(v, vp))
          const s = groundToScreen(v, vp, g)
          close(s.x, ((ndc.x + 1) / 2) * vp.w, 1e-6)
          close(s.y, ((1 - ndc.y) / 2) * vp.h, 1e-6)
        },
      ),
      opts,
    )
  })

  it('groundOf puts a raised point where the THREE camera projects it', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp), fc.double({ min: -2, max: 12, noNaN: true }))),
        ([vp, v, p, y]) => {
          const g = screenToGround(v, vp, p)
          const ndc = new THREE.Vector3(g.x, y, g.z).project(threeCamera(v, vp))
          const s = groundToScreen(v, vp, groundOf(g.x, y, g.z))
          close(s.x, ((ndc.x + 1) / 2) * vp.w, 1e-6)
          close(s.y, ((1 - ndc.y) / 2) * vp.h, 1e-6)
        },
      ),
      opts,
    )
  })

  it('round-trips', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp))),
        ([vp, v, p]) => {
          const q = groundToScreen(v, vp, screenToGround(v, vp, p))
          close(q.x, p.x, 1e-7)
          close(q.y, p.y, 1e-7)
        },
      ),
      opts,
    )
  })

  it('foreshortens the ground by K vertically', () => {
    expect(K).toBeCloseTo(Math.hypot(82, 100) / 82, 12)
  })
})

describe('transform', () => {
  const scale = fc.double({ min: 0.05, max: 20, noNaN: true })
  const uppMax = fc.double({ min: UPP_MIN, max: 0.5, noNaN: true })

  it('puts the ground under m0 under m1, clamped or not', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp), pointIn(vp), scale, uppMax)),
        ([vp, v, m0, m1, f, max]) => {
          const g = screenToGround(v, vp, m0)
          const out = transform(v, vp, m0, m1, f, max)
          const q = groundToScreen(out, vp, g)
          close(q.x, m1.x, 1e-6)
          close(q.y, m1.y, 1e-6)
          expect(out.upp).toBeGreaterThanOrEqual(UPP_MIN)
          expect(out.upp).toBeLessThanOrEqual(Math.max(UPP_MIN, max))
        },
      ),
      opts,
    )
  })

  it('pans without touching the zoom, even outside the zoom limits', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp), pointIn(vp))),
        ([vp, v, a, b]) => {
          expect(pan(v, vp, a, b).upp).toBe(v.upp)
          expect(transform(v, vp, a, b, 1, UPP_MIN).upp).toBe(v.upp)
        },
      ),
      opts,
    )
  })

  it('composes: two unclamped steps are one step', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp), pointIn(vp), pointIn(vp))),
        fc.double({ min: 0.5, max: 2, noNaN: true }),
        fc.double({ min: 0.5, max: 2, noNaN: true }),
        ([vp, v, a, b, c], f1, f2) => {
          fc.pre(v.upp * Math.min(f1, f1 * f2) > UPP_MIN)
          const big = 1e9
          const two = transform(transform(v, vp, a, b, f1, big), vp, b, c, f2, big)
          const one = transform(v, vp, a, c, f1 * f2, big)
          close(two.upp, one.upp, 1e-12 * one.upp + 1e-15)
          close(two.cx, one.cx, 1e-7)
          close(two.cz, one.cz, 1e-7)
        },
      ),
      opts,
    )
  })

  it('pinch zooms by the spread and keeps the ground under the midpoint', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp), pointIn(vp), pointIn(vp), pointIn(vp))),
        ([vp, v, a0, b0, a1, b1]) => {
          const d0 = Math.hypot(a0.x - b0.x, a0.y - b0.y)
          const d1 = Math.hypot(a1.x - b1.x, a1.y - b1.y)
          fc.pre(d0 > 16 && d1 > 16)
          const out = pinch(v, vp, a0, b0, a1, b1, 1e9)
          const before = screenToGround(v, vp, { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 })
          const q = groundToScreen(out, vp, before)
          close(q.x, (a1.x + b1.x) / 2, 1e-6)
          close(q.y, (a1.y + b1.y) / 2, 1e-6)
          close(out.upp, Math.max(UPP_MIN, (v.upp * d0) / d1), 1e-12)
        },
      ),
      opts,
    )
  })
})

describe('framing', () => {
  it('fitBox puts every corner of the box inside the visible rect, at every aspect', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), insetsFor(vp), box)),
        ([vp, insets, b]) => {
          const v = fitBox(b, vp, insets, 1e9)
          const r = visibleRect(vp, insets)
          if (!r) return expect(v).toBeNull()
          if (!v) throw new Error('a visible rect always fits')
          fc.pre(v.upp > UPP_MIN)
          for (const g of [
            { x: b.minX, z: b.minZ },
            { x: b.maxX, z: b.minZ },
            { x: b.minX, z: b.maxZ },
            { x: b.maxX, z: b.maxZ },
          ]) {
            const p = groundToScreen(v, vp, g)
            expect(p.x).toBeGreaterThanOrEqual(r.x0 - 1e-6)
            expect(p.x).toBeLessThanOrEqual(r.x1 + 1e-6)
            expect(p.y).toBeGreaterThanOrEqual(r.y0 - 1e-6)
            expect(p.y).toBeLessThanOrEqual(r.y1 + 1e-6)
          }
        },
      ),
      opts,
    )
  })

  // The world fit used to floor the aspect at 0.6, so a 390x844 phone (0.46) cut
  // the archipelago's sides off.
  it('fits a wide world on a portrait phone', () => {
    const vp = { w: 390, h: 844 }
    const world = { minX: -90, maxX: 90, minZ: -40, maxZ: 40 }
    const v = fitBox(world, vp, { top: 64, right: 0, bottom: 72, left: 0 }, 1e9)!
    expect(groundToScreen(v, vp, { x: world.minX, z: 0 }).x).toBeGreaterThanOrEqual(0)
    expect(groundToScreen(v, vp, { x: world.maxX, z: 0 }).x).toBeLessThanOrEqual(390)
  })

  it('uppMax always lets the whole world in', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), insetsFor(vp), box)),
        ([vp, insets, world]) => {
          const max = uppMaxFor(world, vp, insets)
          const v = fitBox(world, vp, insets, max)
          if (v) expect(v.upp).toBeLessThanOrEqual(max)
        },
      ),
      opts,
    )
  })

  it('ensureVisible lands the point inside the margin, and leaves a view alone when it is already there', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), insetsFor(vp), view, pointIn(vp), fc.double({ min: -3, max: 3, noNaN: true }))),
        ([vp, insets, v, p, spill]) => {
          const g = screenToGround(v, vp, { x: p.x * spill, y: p.y * spill })
          const out = ensureVisible(v, vp, insets, g, 24)
          const r = visibleRect(vp, insets)
          if (!r || r.x1 - r.x0 <= 48 || r.y1 - r.y0 <= 48) return expect(out).toBe(v)
          expect(out.upp).toBe(v.upp)
          const q = groundToScreen(out, vp, g)
          expect(q.x).toBeGreaterThanOrEqual(r.x0 + 24 - 1e-6)
          expect(q.x).toBeLessThanOrEqual(r.x1 - 24 + 1e-6)
          expect(q.y).toBeGreaterThanOrEqual(r.y0 + 24 - 1e-6)
          expect(q.y).toBeLessThanOrEqual(r.y1 - 24 + 1e-6)
          expect(ensureVisible(out, vp, insets, g, 24)).toBe(out)
        },
      ),
      opts,
    )
  })

  it('suspends framing when the sheet leaves no map', () => {
    const vp = { w: 390, h: 844 }
    const full: Insets = { top: 60, right: 0, bottom: 800, left: 0 }
    const v = { cx: 0, cz: 0, upp: 0.1 }
    expect(visibleRect(vp, full)).toBeNull()
    expect(fitBox({ minX: -1, maxX: 1, minZ: -1, maxZ: 1 }, vp, full, 1)).toBeNull()
    expect(ensureVisible(v, vp, full, { x: 500, z: 500 })).toBe(v)
  })
})

describe('tween', () => {
  it('starts and ends exactly on its endpoints', () => {
    fc.assert(
      fc.property(view, view, (a, b) => {
        expect(tween(a, b, 0)).toEqual(a)
        expect(tween(a, b, 1)).toEqual(b)
        expect(ease(0)).toBe(0)
        expect(ease(1)).toBe(1)
      }),
      opts,
    )
  })

  it('keeps a zoom anchor fixed on every intermediate frame', () => {
    fc.assert(
      fc.property(
        viewport.chain(vp => fc.tuple(fc.constant(vp), view, pointIn(vp))),
        fc.double({ min: 0.1, max: 10, noNaN: true }),
        fc.array(fc.double({ min: 0, max: FLIGHT_MS, noNaN: true }), { minLength: 1, maxLength: 8 }),
        ([vp, v, p], f, times) => {
          const to = zoomAbout(v, vp, p, f, 1e9)
          const g = screenToGround(v, vp, p)
          for (const t of times) {
            const q = groundToScreen(tween(v, to, ease(t / FLIGHT_MS)), vp, g)
            close(q.x, p.x, 1e-6)
            close(q.y, p.y, 1e-6)
          }
        },
      ),
      opts,
    )
  })
})
