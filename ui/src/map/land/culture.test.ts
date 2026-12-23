import { describe, expect, it } from 'vitest'
import { raise, Yard, type Parts, type Setting } from './build'
import { CULTURE, borders, culturesOf } from './culture'
import { CountingGl } from './countingGl'
import { Engine } from './engine'
import type { Dweller, Form, Place } from './plan'
import { raise as raiseLand } from './raise'

const note = (id: string, x = 0, z = 0): Dweller => ({ id, root: id.split('/')[0], x, z, cited: 0, fresh: 0, state: 'open' })
const country = (root: string, names: string, x = 0, z = 0) =>
  names.split(' ').map((n, i) => note(`${root}/${n}-${i}`, x + (i % 3) * 0.1, z))
const sky = 'star-survey galaxy-shape image-mask telescope-note lens-camera'
const code = 'test-deploy daemon-crash release-build cli-config git-session'

describe('how a country builds', () => {
  it('follows what its notes are about', () => {
    const c = culturesOf([...country('a', sky), ...country('b', code, 40)])
    expect(c.get('a')).toBe(CULTURE.dome)
    expect(c.get('b')).toBe(CULTURE.timber)
  })
  it('stays as it is when the country drifts or the map grows', () => {
    const c = culturesOf([...country('a', sky, -300, 90), ...country('b', code, 40), ...country('c', code, -299, 90)])
    expect(c.get('a')).toBe(CULTURE.dome)
  })
  it('is the nearest neighbour’s where its own notes say too little', () => {
    const c = culturesOf([...country('a', sky), ...country('b', code, 40), ...country('c', 'misc one-star', 35)])
    expect(c.get('c')).toBe(CULTURE.timber)
  })
  it('mixes at a border, and never takes over a town', () => {
    const notes = [...country('a', sky), ...country('b', `${code} ${code} ${code} ${code}`, 1)],
      at = borders(notes, culturesOf(notes))
    const own = Array.from({ length: 100 }, (_, i) => at(0.5, 0, CULTURE.dome, i / 100)).filter((c) => c === CULTURE.dome)
    expect(own.length).toBeGreaterThanOrEqual(50)
    expect(own.length).toBeLessThan(100)
    expect(at(60, 60, CULTURE.dome, 0.01)).toBe(CULTURE.dome)
  })
})

const flat: Setting = { ground: () => 1, steep: () => 0, lush: () => 0.6 }
/** Every part of one building, as what it is and where: its bytes. */
const parts = (form: Form, culture: number): Set<string> => {
  const yard = new Yard(),
    p = { note: 0, form, x: 0, z: 0, turn: 0.7, size: 1, seed: 0.41, town: 0, culture, trees: [] } as unknown as Place
  raise(0, p, { ...note('a/b'), cited: 4, fresh: 0.6 }, flat, yard)
  const { bytes, count }: Parts = yard.done()
  return new Set(Array.from({ length: count }, (_, i) => bytes.slice(i * 32, i * 32 + 32).join()))
}
const every = Object.values(CULTURE)

describe('a building in every way of building', () => {
  it('is another house in each', () => {
    const houses = every.map((c) => [...parts('house', c)].sort().join('|'))
    expect(new Set(houses).size).toBe(every.length)
  })
  // what a thread needs from you must read the same wherever it stands
  it.each(['kiln', 'beacon'] as Form[])('has the same %s in each', (form) => {
    const all = every.map((c) => parts(form, c)),
      shared = [...all[0]].filter((p) => all.every((s) => s.has(p)))
    expect(shared.length).toBeGreaterThanOrEqual(2)
  })
  it.each(['stone', 'ruin', 'frame'] as Form[])('gives a %s the same shape in each, whatever the walls are made of', (form) => {
    const places = every.map((c) => [...parts(form, c)].map((p) => p.split(',').slice(0, 12).join()).sort())
    expect(new Set(places.map((p) => p.join('|'))).size).toBe(1)
  })
})

describe('the ground a house stands on', () => {
  it('is the ground as it is drawn: flat between the corners of its triangles', () => {
    const n = 80,
      at = {
        x: Float32Array.from({ length: n }, (_, i) => (i % 9) * 3 - 12),
        z: Float32Array.from({ length: n }, (_, i) => Math.floor(i / 9) * 3 - 12),
      },
      some = Float32Array.from({ length: n }, (_, i) => (i * 7) % 5)
    const engine = new Engine(new CountingGl(300, 300).context, true)
    const land = [
      ...raiseLand(
        {
          size: 50,
          x0: -25,
          z0: -25,
          note: { ...at, cited: some, fresh: some, flag: some.map(() => 0) },
          tile: { ...at, tone: some },
        },
        256,
      ),
    ]
      .filter((l) => l !== undefined)
      .pop()!
    engine.setLand(land)
    const { x0, z0, size, height, n: wide } = engine.land!,
      cell = size / 256
    height.forEach((_, i) => (height[i] = 1 + Math.sin((i % wide) * 0.9) * Math.cos(Math.floor(i / wide) * 0.7)))
    let steep = 0
    for (let k = 40; k < 216; k += 5) {
      for (let j = 41; j < 216; j += 5) {
        const x = x0 + k * cell,
          z = z0 + j * cell,
          [a, b] = [engine.ground(x, z), engine.ground(x + cell, z)]
        expect(a).toBeCloseTo(engine.heightAt(x, z), 5)
        expect(engine.ground(x + cell / 2, z)).toBeCloseTo((a + b) / 2, 5)
        steep = Math.max(steep, Math.abs(a - b))
      }
    }
    expect(steep).toBeGreaterThan(0.1)
  })
})
