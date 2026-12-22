import { describe, expect, it } from 'vitest'
import { alike, pack, recall, remember, unpack } from './kept'
import { raise, type Land, type LandSource } from './raise'

const x = Float32Array.from({ length: 60 }, (_, i) => Math.cos(i * 2.4) * Math.sqrt(i) * 2),
  z = Float32Array.from({ length: 60 }, (_, i) => Math.sin(i * 2.4) * Math.sqrt(i) * 2)
const source = (fresh = 0.5, cited = 2): LandSource => ({
  size: 64, x0: -32, z0: -32,
  note: { x, z, cited: x.map(() => cited), fresh: x.map(() => fresh), flag: new Uint8Array(60) },
  tile: { x, z, tone: x.map(() => 0.5) },
})

describe('the land kept from the last visit', () => {
  const [land] = [...raise(source(), 256)].filter((l): l is Land => !!l)

  it('comes back the same to the eye', () => {
    const { height, ...rest } = land,
      back = unpack(pack('a', source(), land))
    expect(back).toMatchObject(rest)
    expect(Math.max(...height.map((h, i) => Math.abs(h - back.height[i])))).toBeLessThan(0.001)
  })
  it('still stands while notes only fade a little', () => {
    expect(alike(source(0.5), source(0.45))).toBe(true)
    expect(alike(source(0.5), source(0.2))).toBe(false)
  })
  it('is out of date once a note is cited', () => {
    expect(alike(source(), source(0.5, 3))).toBe(false)
  })
  it('is simply missing where nothing can be kept', async () => {
    expect(await remember('a', source(), land)).toBe(false)
    expect(await recall('a', source())).toBeNull()
  })
})
