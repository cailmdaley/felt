import { describe, expect, it } from 'vitest'
import { farEdge, rimOf } from './labels.js'

describe("a land's edge", () => {
  // A long land from west to east.
  const tiles = Array.from({ length: 200 }, (_, i) => ({ x: (i % 40) - 20, z: Math.floor(i / 40) - 2 }))
  const rim = rimOf(tiles, { x: 0, z: 0 }, 5).map(p => ({ ...p, y: 0 }))

  it('lies above its middle on the screen, whichever way the map is turned', () => {
    for (let turn = -7; turn < 7; turn += 0.1) {
      const p = farEdge(rim, turn)
      const up = p.x * Math.sin(turn) - p.z * Math.cos(turn)
      const across = p.x * Math.cos(turn) + p.z * Math.sin(turn)
      expect(up).toBeGreaterThan(1.4)
      expect(Math.abs(across)).toBeLessThan(up + 4)
    }
    expect(farEdge(rim, 0).z).toBeCloseTo(-1.9)
    expect(farEdge(rim, Math.PI / 2).x).toBeCloseTo(18.5)
  })

  it('moves smoothly as the map turns', () => {
    for (let turn = 0; turn < 2 * Math.PI; turn += 0.01) {
      const [a, b] = [farEdge(rim, turn), farEdge(rim, turn + 0.01)]
      expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeLessThan(1)
    }
  })

  it('is as far as the land reaches where no tile is known', () => {
    expect(farEdge(rimOf([], { x: 3, z: 3 }, 5).map(p => ({ ...p, y: 0 })), 0)).toEqual({ x: 3, y: 0, z: -1.75 })
  })
})
