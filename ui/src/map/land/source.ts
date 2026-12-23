import { hash } from '../layout'
import type { AtlasLayout } from '../types'
import { LIVE, SILENT, STRAY, type LandSource } from './raise'

/** Open sea kept round the land, in world units. */
const OFFING = 20

export interface LandNews {
  /** Notes nothing links to and nobody has touched for a while. */
  untended: ReadonlySet<string>
  /** Threads at work now. */
  live: ReadonlySet<string>
  /** Hosts not heard from. */
  silent: ReadonlySet<string>
}

/** What the land is raised from: every note where it stands, and the tiles it stands on. */
export function landSource(
  { fibers, plainFibers, tiles }: AtlasLayout,
  recency: (id: string) => number,
  news: LandNews,
): LandSource {
  const notes = [...fibers, ...plainFibers]
  const xs = tiles.map((t) => t.x)
  const zs = tiles.map((t) => t.z)
  const span = (a: number[]): [number, number] =>
    a.reduce(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [Infinity, -Infinity])
  const [left, right] = span(xs)
  const [top, bottom] = span(zs)
  const size = Math.max(right - left, bottom - top) + 2 * OFFING
  const tones = new Map<string, number>()
  const tone = (id: string): number => {
    if (!tones.has(id)) tones.set(id, hash(`tone:${id}`))
    return tones.get(id)!
  }
  return {
    size,
    x0: (left + right - size) / 2,
    z0: (top + bottom - size) / 2,
    note: {
      x: Float32Array.from(notes, (n) => n.x),
      z: Float32Array.from(notes, (n) => n.z),
      cited: Float32Array.from(notes, (n) => ('citers' in n ? n.citers : n.citedBy) || 0),
      fresh: Float32Array.from(notes, (n) => recency(n.id)),
      flag: Uint8Array.from(
        notes,
        (n) =>
          (news.untended.has(n.id) ? STRAY : 0) |
          (news.live.has(n.id) ? LIVE | ('host' in n && n.host && news.silent.has(n.host) ? SILENT : 0) : 0),
      ),
    },
    tile: {
      x: Float32Array.from(xs),
      z: Float32Array.from(zs),
      tone: Float32Array.from(tiles, (t) => tone(t.area)),
    },
  }
}
