import { describe, expect, it } from 'vitest'
import { layout } from './layout'
import { foundSection, foundSince, Homes, questionsAt, questionView, standing, villageOf, waysOut, waysSection, type Question, type Step } from './findings'
import { searchAtlas } from './search'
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

const open: Question = { text: 'What leaves the B-modes?', tried: [{ note: 'shear/masks/m-1', what: 'Cut the masks', answered: 'partly', at: '2026-12-01' }], asks: ['shear/psf/p-1'] }
const done: Question = {
  text: 'Is the PSF round?',
  tried: [
    { note: 'shear/psf/p-1', what: 'Look', answered: 'no', at: '2026-11-02' },
    { note: 'shear/psf/p-2', what: 'Fit it', answered: 'yes', how: 'To 1%.', at: '2026-11-03' },
    { note: 'shear/masks/m-1', what: 'Ask', answered: 'partly' },
  ],
  asks: [],
}

describe('questions', () => {
  it('are found where they were tried or left open, the unanswered first', () => {
    expect(questionsAt([done, open], 'shear').map(q => q.text)).toStrictEqual([open.text, done.text])
    expect(questionsAt([done, open], 'shear/psf/p-2').map(q => q.text)).toStrictEqual([done.text])
    expect(questionsAt([done, open], 'shear/ps')).toStrictEqual([])
  })
  it('belong to the village that tried them most', () => {
    expect(villageOf(done, homes)?.id).toBe('shear/psf')
    expect(villageOf({ ...open, tried: [] }, homes)?.id).toBe('shear/psf')
  })
  it('say what became of them, and number each attempt as its way is on the map', () => {
    expect(standing(done)).toBe('Tried 3 times, 1 answered it')
    expect(standing(open)).toBe('Tried once, 1 got part of the way · left open by 1 note')
    const view = questionView(done, homes, Date.parse('2026-12-24'))
    expect(view.sections.map(s => [s.title, s.rows.map(r => r.mark?.text)])).toStrictEqual([
      ['Answered it', ['2']],
      ['Got part of the way', ['3']],
      ['Did not answer it', ['1']],
    ])
    expect(view.sections[0].rows[0]).toMatchObject({ name: 'Fit it', quote: 'To 1%.', meta: 'Nov 3 · p 2' })
  })
  it('come up in search beside the places', () => {
    const { atlas } = homes as unknown as { atlas: Parameters<typeof searchAtlas>[0] }
    expect(searchAtlas(atlas, 'b-modes', 9, [done, open]).results.map(r => r.target)).toStrictEqual([{ kind: 'question', id: open.text }])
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
