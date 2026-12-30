import { describe, expect, it } from 'vitest'
import { layout } from './layout'
import { foundSection, foundSince, Homes, openSection, waysOut, waysSection, type Step } from './findings'
import type { TerrainBundle, TreeRow } from './types'

const row = (parent: number, slug: string, name: string, flags = 1): TreeRow => [parent, slug, name, '', 0, 'open', flags, 1, 0]
const many = (parent: number, slug: string, n: number): TreeRow[] => Array.from({ length: n }, (_, i) => row(parent, `${slug}-${i}`, `${slug} ${i}`))
const tree = [row(-1, 'shear', 'Shear', 9), row(0, 'psf', 'PSF', 9), ...many(1, 'p', 30), row(0, 'masks', 'Masks', 9), ...many(32, 'm', 30), row(-1, 'roles', 'Roles', 9), ...many(63, 'r', 30)]
const homes = new Homes(
  layout({
    continents: ['shear', 'roles'].map(id => ({ id, name: id, kind: 'project', total: 31, cities: 0 })),
    areas: ['psf', 'masks'].map(id => ({ id: `shear/${id}`, name: id, continent: 'shear', mass: 31, cities: 0 })),
    cities: [],
    areaLinks: [],
    domainLinks: [],
    tree,
  } as TerrainBundle),
)

describe('the questions a place leaves open', () => {
  it('are those its own notes ask, each leading to the note, a few at a time', () => {
    const asked = ['Is the PSF round?', 'What leaves the B-modes?', 'Why?', 'How?', 'When?', 'Where?', 'Who?'].map((text, i) => ({ text, asks: ['shear/masks/m-1', `shear/psf/p-${i}`] }))
    const [section] = openSection([{ text: 'Elsewhere?', asks: ['roles/r-1'] }, ...asked], 'shear/psf', homes)
    expect(section).toMatchObject({ title: 'Still open here', more: 'and 2 more' })
    expect(section.rows).toHaveLength(5)
    expect(section.rows[1]).toMatchObject({ name: 'What leaves the B-modes?', meta: 'p 1', target: { kind: 'fiber', id: 'shear/psf/p-1' } })
    expect(openSection(asked, 'shear/ps', homes)).toStrictEqual([])
  })
})

describe('the ways out of a place', () => {
  const week = 2973
  it('add up by village, and put what belongs here before what everyone reads', () => {
    const steps: Step[] = [
      ['roles/r-1', 9, 9, 900, week],
      ['shear/masks/m-1', 3, 3, 3, week - 1],
      ['shear/masks/m-2', 4, 4, 5, week],
      ['shear/psf/p-9', 2, 2, 4, week - 3],
      ['nowhere/x', 50, 50, 50, week],
      ...Array.from({ length: 10 }, (_, i): Step => [`shear/psf/p-${i + 10}`, 2, 2, 2, week]),
    ]
    const ways = waysOut(steps, 'shear/psf/p-1', homes)
    expect(ways).toHaveLength(10)
    expect(ways[0]).toMatchObject({ name: 'masks', note: 'shear/masks/m-2', sessions: 7, week, target: { kind: 'district', id: 'shear/masks' } })
    expect(ways.some(w => w.name === 'roles')).toBe(false)
    // in its own village each note stands for itself
    expect(ways[1].target).toMatchObject({ kind: 'fiber', id: 'shear/psf/p-10' })
    expect(waysSection(ways, week * 604_800_000)[0].rows[0].meta).toBe('shear · 7 steps, this week')
  })
})

describe('what was found', () => {
  it('counts from the last visit, and is nothing before the first', () => {
    const found = [{ note: 'shear/psf/p-1', at: 200, says: 'Round.' }, { note: 'shear/psf/p-2', at: 100, says: 'Not.' }]
    expect(foundSince(found, undefined)).toStrictEqual([])
    expect(foundSection(foundSince(found, 150), homes, 300)[0].rows.map(r => [r.name, r.quote])).toStrictEqual([['p 1', 'Round.']])
  })
})

describe('thread rows from findings', () => {
  it('carry a thread page href whenever a question, way, or finding points at a thread', () => {
    const withThread = new Homes(
      layout({
        continents: ['shear'].map(id => ({ id, name: 'Shear', kind: 'project', total: 31, cities: 1 })),
        areas: [{ id: 'shear/psf', name: 'PSF', continent: 'shear', mass: 31, cities: 1 }],
        cities: [{ id: 'shear/psf/p-1', uid: '01THREAD000000000000000001', name: 'PSF fit', continent: 'shear', area: 'shear/psf', state: 'working', host: 'umber' }],
        areaLinks: [],
        domainLinks: [],
        tree,
      } as TerrainBundle),
    )
    const link = (f: { uid: string; host: string }) => `?page=thread&f=${encodeURIComponent(`${f.uid}@${f.host}`)}&from=map`
    const expected = '?page=thread&f=01THREAD000000000000000001%40umber&from=map'
    const [open] = openSection([{ text: 'Why?', asks: ['shear/psf/p-1'] }], 'shear/psf', withThread, link)
    expect(open.rows[0].href).toBe(expected)
    const ways = waysOut([['shear/psf/p-1', 3, 3, 3, 2973]], 'shear/psf/p-2', withThread)
    expect(waysSection(ways, 2973 * 604_800_000, withThread, link)[0].rows[0].href).toBe(expected)
    const [found] = foundSection([{ note: 'shear/psf/p-1', at: 200, says: 'Done.' }], withThread, 300, link)
    expect(found.rows[0].href).toBe(expected)
  })
})
