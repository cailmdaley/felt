import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { layout } from './layout.js'
import { scoreSearch, searchAtlas } from './search.js'
import type { AtlasLayout } from './types.js'

const atlas = layout(mapTerrainFixture())

describe('searching the map', () => {
  it('ranks an exact name, then a prefix, a word prefix, anywhere in the name, then the id, host or channel', () => {
    expect(scoreSearch('survey mask audit', 'Survey mask audit')).toBeGreaterThan(scoreSearch('survey', 'Survey mask audit'))
    expect(scoreSearch('survey', 'Survey mask audit')).toBeGreaterThan(scoreSearch('mask', 'Survey mask audit'))
    expect(scoreSearch('mask', 'Survey mask audit')).toBeGreaterThan(scoreSearch('ask', 'Survey mask audit'))
    expect(scoreSearch('ask', 'Survey mask audit')).toBeGreaterThan(scoreSearch('umber', 'Survey mask audit', ['umber']))
    expect(scoreSearch('zzz', 'Survey mask audit', ['umber'])).toBe(0)
  })

  it('"mask" finds Survey mask audit first, its place and state in words', () => {
    const { results } = searchAtlas(atlas, 'mask')
    expect(results[0]).toMatchObject({ title: 'Survey mask audit', badge: 'In review', meta: 'Meridian › Catalog · umber', target: { kind: 'thread' } })
  })

  it('names districts and continents in plain words, never a slug, an "f" or "cities"', () => {
    const catalog = searchAtlas(atlas, 'catalog').results.find(r => r.target.kind === 'district')!
    expect([catalog.title, catalog.meta]).toStrictEqual(['Catalog', 'Meridian · 190 fibers'])
    const empty = searchAtlas(atlas, '').results
    expect(empty[0]).toMatchObject({ title: 'Meridian', meta: '540 fibers · 18 threads' })
    for (const r of [...empty, ...searchAtlas(atlas, 'a', 100).results]) {
      expect(r.title.startsWith('/'), r.title).toBe(false)
      expect(r.meta, r.meta).not.toMatch(/\d+f\b|cities/)
    }
  })

  it('finds a district\'s plain fibers by name, opening them in the district', () => {
    const r = searchAtlas(atlas, 'reading list').results.find(each => each.target.kind === 'fiber')!
    expect(r).toMatchObject({ title: 'Catalog reading list', target: { kind: 'fiber', id: 'meridian/catalog/reading', district: 'meridian/catalog' } })
  })

  it('finds the fibers of a continent that is its own one district', () => {
    const own = layout(mapTerrainFixture())
    own.continents.find(c => c.id === 'shoals')!.areas[0].fiberItems = [{ id: 'shoals/tides', name: 'Tide tables', status: 'open' }]
    const r = searchAtlas(own, 'tide').results
    expect(r.find(each => each.target.kind === 'fiber')).toMatchObject({ title: 'Tide tables', target: { kind: 'fiber', district: 'shoals' } })
    expect(searchAtlas(own, 'shoals').results.some(each => each.target.kind === 'district')).toBe(false)
  })

  it('keeps the continent name in search metadata for a root-level thread with no self-area entry', () => {
    const base = mapTerrainFixture()
    const withoutRootArea = layout({
      ...base,
      areas: base.areas.filter(a => a.id !== 'meridian'),
      cities: [
        ...base.cities,
        {
          id: 'meridian/root-lead',
          uid: '01ARZ3NDEKTSV4RRFFQ69G5Z99',
          name: 'Meridian root lead',
          continent: 'meridian',
          area: 'meridian',
          state: 'working',
          host: 'umber',
        },
      ],
    })
    const hit = searchAtlas(withoutRootArea, 'root lead').results[0]
    expect(hit).toMatchObject({ title: 'Meridian root lead', meta: 'Meridian · umber', target: { kind: 'thread' } })
  })

  it('keeps the Hall badge and deep region path when a plain directory index also appears in area.fiberItems', () => {
    const deep: AtlasLayout = layout({
      continents: [{ id: 'atlas', name: 'Atlas', kind: 'project', total: 20, cities: 0 }],
      areas: [
        {
          id: 'atlas/core',
          name: 'Core',
          continent: 'atlas',
          mass: 20,
          cities: 0,
          fiberItems: [{ id: 'atlas/core/engine', name: 'Engine Hall', status: 'open' }],
        },
      ],
      areaLinks: [],
      domainLinks: [],
      cities: [],
      tree: [
        [-1, 'atlas', 'Atlas', '', 0, '', 8, 0.5, 20000, 0],
        [0, 'core', 'Core', '', 0, '', 8, 0.5, 20000, 0],
        [1, 'engine', 'Engine Hall', '01ARZ3NDEKTSV4RRFFQ69G5H01', 4, 'open', 9, 0.5, 20000, 4],
        ...Array.from({ length: 18 }, (_, i) => [
          2,
          `leaf-${i}`,
          `Leaf ${i}`,
          `01ARZ3NDEKTSV4RRFFQ69G5L${String(i).padStart(2, '0')}`,
          0,
          'open',
          1,
          0.5,
          20001 + i,
        ] as [number, string, string, string, number, string, number, number, number]),
      ],
    })
    const hit = searchAtlas(deep, 'Engine Hall').results.find(r => r.key === 'fiber:atlas/core/engine')
    expect(hit).toMatchObject({
      badge: 'Hall',
      meta: 'Hall · Atlas › Core › Engine Hall',
      target: { kind: 'fiber', id: 'atlas/core/engine', district: 'atlas/core/engine' },
    })
  })
})
