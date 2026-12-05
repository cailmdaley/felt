import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { DEFAULT_TERRAIN_PARAMS, SEA_Y } from './geomorphology.js'
import { key } from './layout.js'
import { CITY_RADIUS, LABEL_TARGET, pickAt, regionAt, type CityPoint, type PlacedLabel, type RegionLookup } from './pick.js'
import type { MicroHex, PlacedRegion } from './types.js'
import { computeWorld } from './world.js'

const label = (item: string, x: number, y: number, w: number, h: number): PlacedLabel<string> => ({ rect: { x, y, w, h }, item })
const city = (item: string, x: number, y: number, r = 0): CityPoint<string> => ({ p: { x, y }, r, item })

describe('pickAt', () => {
  // A 20 px tall name pill is a 44 px tall target.
  it('picks a label anywhere inside its rect grown to a touch target', () => {
    const l = label('Meridian', 100, 100, 80, 20)
    const grow = (LABEL_TARGET - 20) / 2
    expect(pickAt({ x: 140, y: 100 - grow + 1 }, 'touch', [l], [], 0)).toBe('Meridian')
    expect(pickAt({ x: 140, y: 120 + grow - 1 }, 'touch', [l], [], 0)).toBe('Meridian')
    expect(pickAt({ x: 140, y: 100 - grow - 2 }, 'touch', [l], [], 0)).toBeNull()
  })

  it('between overlapping grown rects, the nearer real rect wins, then the first placed', () => {
    const upper = label('upper', 100, 100, 80, 20)
    const lower = label('lower', 100, 126, 80, 20)
    expect(pickAt({ x: 140, y: 122 }, 'touch', [upper, lower], [], 1)).toBe('upper')
    expect(pickAt({ x: 140, y: 124 }, 'touch', [upper, lower], [], 1)).toBe('lower')
    expect(pickAt({ x: 140, y: 123 }, 'touch', [upper, lower], [], 1)).toBe('upper')
    expect(pickAt({ x: 140, y: 123 }, 'touch', [lower, upper], [], 1)).toBe('lower')
  })

  it('a label wins over a town under it', () => {
    expect(pickAt({ x: 140, y: 110 }, 'touch', [label('name', 100, 100, 80, 20)], [city('town', 140, 112)], 2)).toBe('name')
  })

  it('a tap on a building is that building, though a neighbour\'s label margin reaches over it', () => {
    const below = label('below', 100, 130, 80, 20)
    const roof = city('roof', 140, 118, 12)
    expect(pickAt({ x: 140, y: 124 }, 'touch', [below], [roof], 2)).toBe('roof')
    expect(pickAt({ x: 140, y: 131 }, 'touch', [below], [roof], 2)).toBe('below')
  })

  it('picks the town nearest the tap, measured to the edge of its building', () => {
    const towns = [city('small', 100, 100, 2), city('big', 130, 100, 14)]
    expect(pickAt({ x: 112, y: 100 }, 'touch', [], towns, 1)).toBe('big')
    expect(pickAt({ x: 108, y: 100 }, 'touch', [], towns, 1)).toBe('small')
  })

  it('a mouse picks a label only inside it; overlapping buildings go to the nearer middle', () => {
    const l = label('name', 100, 100, 80, 20)
    expect(pickAt({ x: 140, y: 96 }, 'mouse', [l], [], 1)).toBeNull()
    expect(pickAt({ x: 140, y: 96 }, 'touch', [l], [], 1)).toBe('name')
    const towns = [city('first', 100, 100, 12), city('second', 110, 100, 12)]
    expect(pickAt({ x: 108, y: 100 }, 'touch', [], towns, 2)).toBe('second')
  })

  it('picks the nearest town within the pointer radius', () => {
    const towns = [city('far', 100, 100), city('near', 112, 100)]
    expect(pickAt({ x: 120, y: 100 }, 'touch', [], towns, 1)).toBe('near')
    expect(pickAt({ x: 100, y: 100 + CITY_RADIUS.touch }, 'touch', [], towns, 2)).toBe('far')
    expect(pickAt({ x: 100, y: 100 + CITY_RADIUS.touch + 1 }, 'touch', [], towns, 2)).toBeNull()
  })

  it('the radius follows the pointer: a finger reaches farther than a mouse', () => {
    const towns = [city('town', 100, 100)]
    expect(pickAt({ x: 115, y: 100 }, 'touch', [], towns, 1)).toBe('town')
    expect(pickAt({ x: 115, y: 100 }, 'pen', [], towns, 1)).toBe('town')
    expect(pickAt({ x: 115, y: 100 }, 'mouse', [], towns, 1)).toBeNull()
    expect(pickAt({ x: 106, y: 100 }, 'mouse', [], towns, 1)).toBe('town')
  })

  it('offers no towns at world zoom, where the land means its continent', () => {
    expect(pickAt({ x: 100, y: 100 }, 'touch', [], [city('town', 100, 100)], 0)).toBeNull()
  })
})

describe('regionAt', () => {
  const reg = (id: string, parentId: string | null, depth: number, extent: number): PlacedRegion => ({
    id,
    uid: id,
    name: id,
    continent: 'c',
    parentId,
    depth,
    mass: 10,
    cities: 1,
    citers: 0,
    subtreeCiters: 0,
    pre: 0,
    post: 0,
    x: 0,
    z: 0,
    elevation: 0.4,
    extent,
    cells: 10,
    recentRatio: 0,
    shared: false,
  })

  const lookup: RegionLookup = {
    l3ByKey: new Map<string, MicroHex>([
      [
        '0,0',
        {
          q: 0,
          r: 0,
          x: 0,
          z: 0,
          level: 3,
          parentTile: '0,0',
          cell: '0,0',
          continent: 'c',
          area: 'c/country',
          county: 'c/country/county',
          region: 'c/country/county/estate',
          height: 0.5,
          valley: false,
          river: false,
          coast: false,
          citedBy: 0,
          depth: 3,
          recentRatio: 0,
        },
      ],
    ]),
    regionById: new Map<string, PlacedRegion>([
      ['c', reg('c', null, 0, 40)],
      ['c/country', reg('c/country', 'c', 1, 18)],
      ['c/country/county', reg('c/country/county', 'c/country', 2, 6)],
      ['c/country/county/estate', reg('c/country/county/estate', 'c/country/county', 3, 2)],
    ]),
  }

  it('returns the deepest region at least minWorldSize wide, walking up to the continent', () => {
    expect(regionAt(0, 0, 1.5, lookup)?.id).toBe('c/country/county/estate')
    expect(regionAt(0, 0, 4, lookup)?.id).toBe('c/country/county')
    expect(regionAt(0, 0, 10, lookup)?.id).toBe('c/country')
    expect(regionAt(0, 0, 100, lookup)?.id).toBe('c')
  })

  it('returns null over sea', () => {
    expect(regionAt(500, 500, 1, lookup)).toBeNull()
  })

  it('snaps fractal-coast points just outside an L3 hex to their nearest owning region', () => {
    // One hex-ring outside (0,0) in world space: exact L3 key misses, ring-1 fallback resolves it.
    expect(regionAt(1.0, 0.2, 1.5, lookup)?.id).toBe('c/country/county/estate')
    expect(regionAt(1.0, 0.2, 4, lookup)?.id).toBe('c/country/county')
    expect(regionAt(1.0, 0.2, Number.POSITIVE_INFINITY, lookup)?.id).toBe('c')
  })

  it('resolves every land vertex above sea level on a real fractal-coast world across all zoom bands', () => {
    const data = computeWorld(
      { bundle: mapTerrainFixture(), heightMode: 'citations', params: DEFAULT_TERRAIN_PARAMS },
      { shapes: new Map(), islands: new Map(), covers: new Map() },
    )
    const worldLookup: RegionLookup = {
      l3ByKey: new Map(data.atlas.level3.map(m => [key(m), m])),
      l2ByKey: new Map(data.atlas.tiles.map(t => [key(t), t])),
      regionById: new Map((data.atlas.regions || []).map(r => [r.id, r])),
    }
    const pos = data.terrain.positions
    const flags = data.terrain.vFlags
    let landChecked = 0
    for (let i = 0; i < flags.length; i++) {
      if ((flags[i] & 2) === 0) continue
      const x = pos[i * 3]
      const y = pos[i * 3 + 1]
      const z = pos[i * 3 + 2]
      if (y < SEA_Y) continue
      landChecked++
      // World zoom (Infinity) always yields the continent; region zoom (44 * 0.04) yields a region >= 44 px or the continent.
      const atWorld = regionAt(x, z, Number.POSITIVE_INFINITY, worldLookup)
      expect(atWorld?.depth).toBe(0)
      const atRegion = regionAt(x, z, 44 * 0.04, worldLookup)
      expect(atRegion).not.toBeNull()
      expect(atRegion!.depth === 0 || atRegion!.extent >= 44 * 0.04).toBe(true)
    }
    expect(landChecked).toBeGreaterThan(1000)
  })
})
