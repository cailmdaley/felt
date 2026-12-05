import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { layout } from './layout.js'
import { fiberView, selectionView, type SelectionContext, type SelectionView } from './selection.js'
import type { ContinentSelection, PinSelectionItem, TileOwner } from './types.js'

const atlas = layout(mapTerrainFixture())
const ctx: SelectionContext = { href: f => `https://map.test/thread?f=${f.uid}@${f.host}&from=map`, inRex: false }

const continents = (): PinSelectionItem[] => atlas.continents.map(c => ({ ...c, isContinent: true }) as ContinentSelection)
const districts = (): PinSelectionItem[] =>
  atlas.continents.flatMap(c =>
    c.areas.map(
      a => ({ isTile: true, id: a.id, continent: c.id, continentName: c.name, areaName: a.name, mass: a.mass, cities: a.cities, citedBy: 0, shared: false }) as TileOwner,
    ),
  )
const every = (): Array<[PinSelectionItem, SelectionView]> =>
  [...continents(), ...districts(), ...atlas.fibers].map(item => [item, selectionView(item, atlas, ctx)!])

/** An id's last segment, or the whole id: what a slug shown as a name looks like. */
const slugs = new Set([...atlas.fibers.map(f => f.id), ...atlas.continents.flatMap(c => [c.id, ...c.areas.map(a => a.id)])].flatMap(id => [id, id.split('/').at(-1)!, `/${id.split('/').at(-1)}`]))

describe('every list the map shows', () => {
  it('a list you tap and nothing happens: every row names its fiber or place and points at something, every thread row links its page from the map', () => {
    for (const [item, view] of every()) {
      expect(view, `${item.id}`).not.toBeNull()
      for (const section of view.sections) {
        for (const row of section.rows) {
          expect(row.target, row.key).toBeTruthy()
          expect(row.name.trim(), row.key).not.toBe('')
          expect(slugs.has(row.name), `${row.key} shows ${row.name}`).toBe(false)
          if (row.target.kind === 'thread') expect(row.href, row.key).toMatch(/[?&]from=map/)
        }
      }
      for (const crumb of view.context) expect(slugs.has(crumb.text), crumb.text).toBe(false)
      expect(slugs.has(view.title), view.title).toBe(false)
    }
  })

  it('a district lists its threads, then its plain fibers, and says how many more it holds as text, not a row', () => {
    const catalog = districts().find(d => d.id === 'meridian/catalog')!
    const view = selectionView(catalog, atlas, ctx)!
    expect(view.title).toBe('Catalog')
    expect(view.context.map(c => c.text)).toStrictEqual(['Meridian', '190 fibers', '6 threads'])
    expect(view.context[0].target).toStrictEqual({ kind: 'continent', id: 'meridian' })
    const [threads, fibers] = view.sections
    expect(threads.title).toBe('Threads')
    expect(threads.rows.map(r => r.name)).toContain('Survey mask audit')
    expect(fibers.rows.map(r => r.name)).toStrictEqual(['Catalog decision log', 'Catalog reading list', 'Catalog method note'])
    expect(fibers.rows.every(r => r.target.kind === 'fiber')).toBe(true)
    expect(fibers.more).toBe('and 181 more fibers in Catalog')
  })

  it('a plain fiber opened from a district goes back to it', () => {
    const view = fiberView({ kind: 'fiber', id: 'meridian/catalog/reading', name: 'Catalog reading list', status: 'open', district: 'meridian/catalog' }, atlas)
    expect(view.actions).toStrictEqual([{ kind: 'back', label: '← Catalog', target: { kind: 'district', id: 'meridian/catalog' } }])
    expect(view.context.map(c => c.text)).toStrictEqual(['open', 'Meridian', 'Catalog'])
  })

  it('a continent lists its threads by what they need, then its districts; Shoals, with no threads, lists its districts', () => {
    const solstice = selectionView(continents().find(c => c.id === 'solstice')!, atlas, ctx)!
    expect(solstice.sections.map(s => s.title)).toStrictEqual(['Asking', 'In review', 'Working', 'Resting', 'Districts'])
    expect(solstice.context.map(c => c.text)).toStrictEqual(['430 fibers', '15 threads', '1 asking', '9 in review'])
    const shoals = selectionView(continents().find(c => c.id === 'shoals')!, atlas, ctx)!
    expect(shoals.sections.flatMap(s => s.rows).length).toBeGreaterThan(0)
  })

  it('a thread in review offers Discard, Temper, then Open, the primary, last; under Rex Open shows it in Rex', () => {
    const audit = atlas.fibers.find(f => f.name === 'Survey mask audit')!
    const view = selectionView(audit, atlas, ctx)!
    expect(view.actions.map(a => a.label)).toStrictEqual(['Discard', 'Temper', 'Open thread ›'])
    expect(view.actions.at(-1)!.primary).toBe(true)
    expect(view.context.map(c => c.text)).toStrictEqual(['umber', 'Meridian', 'Catalog'])
    expect(view.summary).toMatch(/ready for a human verdict/)
    expect(view.slug).toBe('meridian/catalog/mask-audit')
    expect(selectionView(audit, atlas, { ...ctx, inRex: true })!.actions.at(-1)!.label).toBe('Show in Rex ›')
    const pending = selectionView(audit, atlas, { ...ctx, pending: new Map([[audit.uid!, 'tempered']]) })!
    expect(pending.actions.slice(0, 2).map(a => [a.label, a.busy])).toStrictEqual([['Discard', true], ['Tempering…', true]])
    const armed = selectionView(audit, atlas, { ...ctx, armed: audit.uid! })!
    expect(armed.actions[0]).toMatchObject({ kind: 'discard', label: 'Discard?', armed: true })
  })

  it('hides verdict actions and Rex navigation for a thread in review whose host is outside bundle.origins', () => {
    const base = mapTerrainFixture()
    const offFleet = atlas.fibers.find(f => f.id === 'solstice/cross/kappa-gal')!
    expect(offFleet.state).toBe('review')
    const fleetCtx: SelectionContext = { ...ctx, origins: base.origins }
    const view = selectionView(offFleet, atlas, fleetCtx)!
    expect(view.actions.map(a => [a.kind, a.label])).toStrictEqual([['open', 'Open thread ›']])
    const rexView = selectionView(offFleet, atlas, { ...fleetCtx, inRex: true })!
    expect(rexView.actions.map(a => [a.kind, a.label])).toStrictEqual([['open', 'Open thread ›']])

    const onFleet = atlas.fibers.find(f => f.id === 'meridian/catalog/mask-audit')!
    expect(selectionView(onFleet, atlas, fleetCtx)!.actions.map(a => a.kind)).toStrictEqual(['discard', 'temper', 'open'])
    expect(selectionView(onFleet, atlas, { ...fleetCtx, inRex: true })!.actions.at(-1)!.label).toBe('Show in Rex ›')
  })

  it('keeps the continent crumb for a root-level thread whose continent has no self-area entry', () => {
    const base = mapTerrainFixture()
    const rootThread = {
      id: 'meridian/root-lead',
      uid: '01ARZ3NDEKTSV4RRFFQ69G5Z99',
      name: 'Meridian root lead',
      continent: 'meridian',
      area: 'meridian',
      state: 'working' as const,
      host: 'umber',
    }
    const withoutRootArea = layout({
      ...base,
      areas: base.areas.filter(a => a.id !== 'meridian'),
      cities: [...base.cities, rootThread],
    })
    const placed = withoutRootArea.fibers.find(f => f.id === rootThread.id)!
    const view = selectionView(placed, withoutRootArea, ctx)!
    expect(view.context.map(c => c.text)).toStrictEqual(['umber', 'Meridian'])
    expect(view.context[1].target).toStrictEqual({ kind: 'continent', id: 'meridian' })
  })
})
