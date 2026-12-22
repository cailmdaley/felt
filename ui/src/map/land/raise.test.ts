import { describe, expect, it } from 'vitest'
import { raise, type Land, type LandSource } from './raise'

/** Two countries of notes on one mass, one of them heavily cited. */
function twoCountries(): LandSource {
  const note = { x: [] as number[], z: [] as number[], cited: [] as number[], fresh: [] as number[], flag: [] as number[] }
  const tile = { x: [] as number[], z: [] as number[], group: [] as number[], tone: [] as number[] }
  for (let i = -9; i <= 9; i++)
    for (let j = -6; j <= 6; j++) {
      const x = i * 2 + (j & 1), z = j * 1.75
      if (Math.hypot(x / 18, z / 10) > 1) continue
      tile.x.push(x); tile.z.push(z); tile.group.push(0); tile.tone.push(x < 0 ? 0.2 : 0.8)
      note.x.push(x); note.z.push(z); note.cited.push(x < -6 ? 12 : 0); note.fresh.push(0.5); note.flag.push(0)
    }
  const f = (a: number[]) => Float32Array.from(a)
  return {
    size: 64, x0: -32, z0: -32, groups: 1,
    note: { x: f(note.x), z: f(note.z), cited: f(note.cited), fresh: f(note.fresh), flag: Uint8Array.from(note.flag) },
    tile: { x: f(tile.x), z: f(tile.z), group: Uint8Array.from(tile.group), tone: f(tile.tone) },
  } as unknown as LandSource
}

function finished(src: LandSource): Land {
  let last: Land | undefined
  for (const land of raise(src, 256)) if (land) last = land
  return last!
}
const at = (l: Land, x: number, z: number) =>
  l.height[Math.round(((z - l.z0) / l.size) * (l.n - 1)) * l.n + Math.round(((x - l.x0) / l.size) * (l.n - 1))]!

describe('raising land from notes', () => {
  const land = finished(twoCountries())
  it('keeps every note dry and the open sea wet', () => {
    const { x, z } = twoCountries().note
    for (let i = 0; i < x.length; i++) expect(at(land, x[i]!, z[i]!)).toBeGreaterThan(0)
    expect(at(land, -30, -30)).toBeLessThan(0)
  })
  it('stands higher where notes are cited', () => {
    expect(at(land, -11, 0)).toBeGreaterThan(at(land, 11, 0))
  })
  it('raises the same land every time', () => {
    expect(finished(twoCountries()).height).toEqual(land.height)
  })
})
