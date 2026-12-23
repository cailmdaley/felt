import { describe, expect, it } from 'vitest'
import { mend, span, type Bridge, type Water, type Way } from './bridges'
import { Yard } from './build'
import { whole } from './spread'

// A river from south to north that wanders, and a stream that runs along it for a while.
const middle = (z: number) => 0.6 * Math.sin(z * 0.8)
const water: Water = {
  river: (x, z) => Math.max(0, 1 - Math.abs(x - middle(z)) / 0.3),
  ground: (x) => 0.2 + 0.02 * Math.abs(x),
}
const road = (...path: number[]): Way => ({ path, width: 0.026, street: false })
const line = (ax: number, az: number, bx: number, bz: number): number[] => {
  const n = Math.round(Math.hypot(bx - ax, bz - az) / 0.13)
  return Array.from({ length: n + 1 }, (_, i) => [ax + ((bx - ax) * i) / n, az + ((bz - az) * i) / n]).flat()
}
const mended = (...roads: Way[]) => whole(mend(roads, water))
const over = (bridges: Bridge[], x: number, z: number) =>
  bridges.some((b) => {
    const l = Math.hypot(b.bx - b.ax, b.bz - b.az),
      t = ((x - b.ax) * (b.bx - b.ax) + (z - b.az) * (b.bz - b.az)) / l / l
    return t > -0.05 && t < 1.05 && Math.abs((x - b.ax) * (b.bz - b.az) - (z - b.az) * (b.bx - b.ax)) / l < 0.02
  })
const splashes = ({ roads, bridges }: ReturnType<typeof mended>) => {
  let wet = 0
  for (const { path: p } of roads)
    for (let i = 0; i < p.length - 2; i += 2)
      for (let t = 0; t < 1; t += 0.2) {
        const x = p[i] + (p[i + 2] - p[i]) * t,
          z = p[i + 1] + (p[i + 3] - p[i + 1]) * t
        if (water.river(x, z) > 0.4 && !over(bridges, x, z)) wet++
      }
  return wet
}

describe('roads that meet a river', () => {
  it('cross on one short bridge, and still reach both towns', () => {
    const all = mended(road(...line(-4, 1, 4, 1.5)))
    expect(all.bridges).toHaveLength(1)
    const [b] = all.bridges
    expect(Math.hypot(b.bx - b.ax, b.bz - b.az)).toBeLessThan(0.7)
    expect(splashes(all)).toBe(0)
    const { path } = all.roads[0]
    expect(path.slice(0, 2)).toEqual([-4, 1])
    expect(path.slice(-2)).toEqual([4, 1.5])
  })
  it('stay out of a river that runs their way', () => {
    // straight down the valley, and so in and out of the water
    const all = mended(road(...line(0.1, -5, 0.1, 5)))
    expect(splashes(all)).toBe(0)
  })
  it('share a bridge where an older road has one', () => {
    const all = mended(road(...line(-4, 1, 4, 1.5)), road(...line(-4, 1.2, 4, 1.8)))
    expect(all.bridges).toHaveLength(1)
    expect(splashes(all)).toBe(0)
  })
  it('stay joined to a road that had to move', () => {
    const all = mended(road(...line(0.1, -5, 0.1, 5)), road(...line(4, 0.4, 0.1, 0.4)))
    const [x, z] = all.roads[1].path.slice(-2),
      { path } = all.roads[0]
    let near = 9
    for (let i = 0; i < path.length; i += 2) near = Math.min(near, Math.hypot(path[i] - x, path[i + 1] - z))
    expect(near).toBeLessThan(0.16)
  })
  it('leave dry roads and the streets of towns as they are, but for their corners', () => {
    const dry = road(...line(3, -2, 3, 2)),
      street = { ...road(...line(-0.2, 0, 0.2, 0)), street: true }
    const all = mended(dry, street)
    expect(all.bridges).toHaveLength(0)
    expect(all.roads[1]).toBe(street)
    dry.path.forEach((v, i) => expect(all.roads[0].path[i]).toBeCloseTo(v, 6))
  })
})

it('a bridge stands clear of the water, from bank to bank', () => {
  const yard = new Yard()
  span({ ax: -0.3, az: 0, bx: 0.3, bz: 0, width: 0.026 }, water, yard)
  const { count, bytes } = yard.done(),
    f = new Float32Array(bytes.buffer, 0, count * 8)
  let [left, right, low] = [9, -9, 9]
  for (let i = 0; i < count; i++) {
    left = Math.min(left, f[i * 8] - f[i * 8 + 4] / 2)
    right = Math.max(right, f[i * 8] + f[i * 8 + 4] / 2)
    low = Math.min(low, f[i * 8 + 1])
  }
  expect(left).toBeLessThan(-0.3)
  expect(right).toBeGreaterThan(0.3)
  expect(low).toBeGreaterThan(-0.2)
  expect(count).toBeLessThan(90)
})
