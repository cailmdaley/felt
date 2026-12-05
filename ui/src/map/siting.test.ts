// A building is built into its ground: its floor at the highest corner of its
// footprint, so no door is buried, and its footing down past the lowest ground
// it covers, so nothing floats. The terrain mesh is planar across a footprint
// (its triangles are wider than a house), so this is checked on random tilted
// planes, at random turns, through a building's own site (scaled and turned
// about its anchor).

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import * as THREE from 'three'
import { buildFooting, footingReach, groundUnder, site } from './assets.js'
import { BEACON, COTTAGE_WIDTH, FOOTPRINT, PROP, beaconAlpha } from './scale.js'
import type { AssetContext, BatchItem, PickOwner } from './types.js'

interface Placed {
  x: number
  y: number
  z: number
  sx: number
  sy: number
  sz: number
  rotation: number
}

function world(height: (x: number, z: number) => number): { ctx: AssetContext; boxes: Placed[] } {
  const boxes: Placed[] = []
  const put = (_kind: string, _role: string, x: number, y: number, z: number, sx: number, sy: number, sz: number, _o?: unknown, rotation = 0): BatchItem => {
    boxes.push({ x, y, z, sx, sy, sz, rotation })
    return { x, y, z, sx, sy, sz, owner: null, biome: null, rotation }
  }
  const ctx = {
    scale: 1,
    root: new THREE.Group(),
    put,
    box: (role: string, x: number, y: number, z: number, w: number, h: number, d: number, o?: unknown, _g?: number, rot = 0) => put('box', role, x, y, z, w, h, d, o, rot),
    cyl: (role: string, x: number, y: number, z: number, r: number, h: number) => put('cyl', role, x, y, z, r, h, r),
    ao: (x: number, y: number, z: number, r = 1) => put('ao', 'ao', x, y, z, r, 1, r),
    sampleHeight: height,
    sampleSlope: () => 0,
    isInRiver: () => false,
    isInWater: () => false,
  } as unknown as AssetContext
  return { ctx, boxes }
}

/** The world corners of a placed box's footprint. */
function corners(b: Placed): [number, number][] {
  const c = Math.cos(b.rotation)
  const s = Math.sin(b.rotation)
  return [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([i, j]) => {
    const dx = (i * b.sx) / 2
    const dz = (j * b.sz) / 2
    return [b.x + dx * c + dz * s, b.z - dx * s + dz * c]
  })
}

const ground = fc.record({
  h0: fc.double({ min: -0.1, max: 3, noNaN: true }),
  gx: fc.double({ min: -1.2, max: 1.2, noNaN: true }),
  gz: fc.double({ min: -1.2, max: 1.2, noNaN: true }),
  turn: fc.double({ min: -Math.PI, max: Math.PI, noNaN: true }),
  form: fc.constantFrom(...(Object.keys(FOOTPRINT) as (keyof typeof FOOTPRINT)[])),
})

describe('a building built into its ground', () => {
  it('stands its floor at the highest footprint corner and its footing below the ground it covers', () => {
    fc.assert(
      fc.property(ground, ({ h0, gx, gz, turn, form }) => {
        const height = (x: number, z: number): number => h0 + gx * x + gz * z
        const { ctx: w, boxes } = world(height)
        const half = FOOTPRINT[form]
        const s = site(w, 0, height(0, 0), 0, PROP, turn)
        const { base, low } = groundUnder(s, 0, 0, half, footingReach(s, half))
        buildFooting(s, null as unknown as PickOwner, 0, base, low, 0, half, 'all')

        const floor = height(0, 0) + (base - height(0, 0)) * PROP
        const r = half * PROP
        const c = Math.cos(turn)
        const sn = Math.sin(turn)
        for (const [i, j] of [[0, 0], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
          const x = (i * c + j * sn) * r
          const z = (-i * sn + j * c) * r
          expect(floor).toBeGreaterThanOrEqual(height(x, z) - 1e-9)
        }
        expect(boxes.length).toBeGreaterThan(0)
        expect(Math.max(...boxes.map(b => b.y + b.sy / 2))).toBeCloseTo(floor, 9)
        for (const b of boxes) {
          const bottom = b.y - b.sy / 2
          for (const [x, z] of corners(b)) expect(bottom).toBeLessThanOrEqual(height(x, z) + 1e-9)
        }
      }),
    )
  })
})

describe('beacons', () => {
  it('show fully from continent zoom out and are gone once a cottage is fadePx wide', () => {
    expect(beaconAlpha(BEACON.upp)).toBe(1)
    expect(beaconAlpha(1)).toBe(1)
    expect(beaconAlpha(COTTAGE_WIDTH / BEACON.fadePx)).toBe(0)
    fc.assert(
      fc.property(fc.double({ min: 0.001, max: 0.2, noNaN: true }), fc.double({ min: 0.001, max: 0.2, noNaN: true }), (a, b) => {
        const [lo, hi] = a < b ? [a, b] : [b, a]
        expect(beaconAlpha(lo)).toBeLessThanOrEqual(beaconAlpha(hi))
      }),
    )
  })
})
