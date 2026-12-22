import { describe, expect, it } from 'vitest'
import { CountingGl } from './countingGl'
import { Engine } from './engine'
import { clearing, Forest } from './forest'
import type { Place, TownPlan } from './plan'
import { raise, type Land } from './raise'
import { whole } from './spread'

const land = { size: 32, x0: -16, z0: -16 } as Land,
  n = 512
const house = (x: number, z: number): Place => ({ note: 0, form: 'house', town: 0, x, z, turn: 0, size: 1, seed: 0.5 })
const plan = (more: Partial<TownPlan>): TownPlan => ({ places: [], towns: [], roads: [], trees: [], ...more })
const cleared = (...of: Parameters<typeof clearing>) => whole(clearing(...of))
const at = (map: Uint8Array, x: number, z: number) => map[Math.floor(((z + 16) / 32) * n) * n + Math.floor(((x + 16) / 32) * n)]

describe('the ground that forests leave clear', () => {
  it('clears a house and what stands before it, and nothing behind', () => {
    const map = cleared(plan({ places: [house(2, 3)] }), land, n)
    expect(at(map, 2, 3)).toBe(255)
    expect(at(map, 2, 3.3)).toBe(255)
    expect(at(map, 2, 2.6)).toBe(0)
    expect(at(map, 2.5, 3)).toBe(0)
  })
  it('clears the whole length of a road', () => {
    const map = cleared(plan({ roads: [{ path: [-5, -5, 0, 0, 5, 0], width: 0.05, street: false }] }), land, n)
    for (const [x, z] of [[-5, -5], [-2.5, -2.5], [2.5, 0]]) expect(at(map, x, z)).toBe(255)
    expect(at(map, 2.5, 1)).toBe(0)
  })
  it('stays on the land when a town stands at its edge', () => {
    expect(() => cleared(plan({ places: [house(-16, -16), house(15.99, 15.99)] }), land, n)).not.toThrow()
  })
})

describe('a forest that is still being cut', () => {
  it('can already be drawn', () => {
    const gl = new CountingGl(400, 800),
      engine = new Engine(gl.context, true),
      one = Float32Array.of(0)
    engine.stand(new Forest(() => {}))
    const source = { size: 40, x0: -20, z0: -20, note: { x: one, z: one, cited: one, fresh: one, flag: one }, tile: { x: one, z: one, tone: one } }
    for (const land of raise(source, 128)) if (land) engine.setLand(land)
    expect(() => engine.render(0, 400, 800, 400, 800, 1)).not.toThrow()
  })
})
