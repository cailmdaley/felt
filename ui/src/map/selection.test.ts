import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { loomFixture } from '../../harness/map-fixture-gen.js'
import { layout } from './layout.js'
import { citersView, fiberView, plainFiberView, selectionView, type SelectionContext, type SelectionView, type Target } from './selection.js'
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

  it('a country lists its threads, then its plain fibers, makes its citation count clickable, and says how many more it holds as text', () => {
    const catalog = districts().find(d => d.id === 'meridian/catalog')!
    const view = selectionView(catalog, atlas, ctx)!
    expect(view.title).toBe('Catalog')
    expect(view.context.map(c => c.text)).toStrictEqual(['Meridian', '190 fibers', '6 threads', '520 citations'])
    expect(view.context[0].target).toStrictEqual({ kind: 'continent', id: 'meridian' })
    expect(view.context[3].citers).toStrictEqual({ id: 'meridian/catalog', title: 'Catalog', isDirectory: true })
    const [threads, fibers] = view.sections
    expect(threads.title).toBe('Threads')
    expect(threads.rows.map(r => r.name)).toContain('Survey mask audit')
    expect(fibers.rows.map(r => r.name)).toStrictEqual(['Catalog decision log', 'Catalog reading list', 'Catalog method note'])
    expect(fibers.rows.every(r => r.target.kind === 'fiber')).toBe(true)
    expect(fibers.more).toBe('and 181 more fibers in Catalog')
  })

  it('a plain fiber opened from a country goes back to it and links its citation count', () => {
    const view = fiberView({ kind: 'fiber', id: 'meridian/catalog/reading', name: 'Catalog reading list', status: 'open', district: 'meridian/catalog' }, atlas)
    expect(view.actions).toStrictEqual([
      { kind: 'back', label: '← Catalog', target: { kind: 'district', id: 'meridian/catalog' } },
      { kind: 'start', label: 'Start here' },
    ])
    expect(view.context.map(c => c.text)).toStrictEqual(['open', 'Meridian', 'Catalog', 'Cited by 6'])
    expect(view.context[3].citers).toStrictEqual({ id: 'meridian/catalog/reading', title: 'Catalog reading list', isDirectory: false, scope: 'fiber' })
  })

  it('a continent lists its threads by what they need, then its countries; Shoals, with no threads, lists its countries', () => {
    const solstice = selectionView(continents().find(c => c.id === 'solstice')!, atlas, ctx)!
    expect(solstice.sections.map(s => s.title)).toStrictEqual(['Asking', 'In review', 'Working', 'Resting', 'Countries'])
    expect(solstice.context.map(c => c.text)).toStrictEqual(['430 fibers', '15 threads', '1 asking', '9 in review', '980 citations'])
    expect(solstice.context[4].citers).toStrictEqual({ id: 'solstice', title: 'Solstice', isDirectory: true })
    const shoals = selectionView(continents().find(c => c.id === 'shoals')!, atlas, ctx)!
    expect(shoals.sections.flatMap(s => s.rows).length).toBeGreaterThan(0)
  })

  it('a thread in review offers Discard, Temper, then Open, the primary, last; under Rex the primary shows it in Rex', () => {
    const audit = atlas.fibers.find(f => f.name === 'Survey mask audit')!
    const view = selectionView(audit, atlas, ctx)!
    expect(view.actions.map(a => a.label)).toStrictEqual(['Discard', 'Temper', 'Open thread ›'])
    expect(view.actions.at(-1)!.primary).toBe(true)
    expect(view.context.map(c => c.text)).toStrictEqual(['umber', 'Meridian', 'Catalog', 'Cited by 4'])
    expect(view.context[3].citers).toStrictEqual({ id: audit.id, title: audit.name, isDirectory: false, scope: 'fiber' })
    expect(view.summary).toMatch(/ready for a human verdict/)
    expect(view.slug).toBe('meridian/catalog/mask-audit')
    expect(selectionView(audit, atlas, { ...ctx, inRex: true })!.actions.at(-1)!.label).toBe('Open in Rex ›')
    const pending = selectionView(audit, atlas, { ...ctx, pending: new Map([[audit.uid!, 'tempered']]) })!
    expect(pending.actions.slice(0, 2).map(a => [a.label, a.busy])).toStrictEqual([['Discard', true], ['Tempering…', true]])
    const armed = selectionView(audit, atlas, { ...ctx, armed: audit.uid! })!
    expect(armed.actions[0]).toMatchObject({ kind: 'discard', label: 'Discard?', armed: true })
  })

  it('on a phone a thread opens in Rex first and is read second; a Mac keeps its page first', () => {
    const lead = { ...atlas.fibers.find(f => f.id === 'pelagic/engine/lead')!, live: false }
    const world = { ...atlas, fibers: atlas.fibers.map(f => (f.id === lead.id ? lead : f)) }
    const seen = (over: Partial<SelectionContext>) => selectionView(lead, world, { ...ctx, ...over })!.actions.map(a => [a.kind, a.label, Boolean(a.primary)])
    expect(seen({ device: 'phone' })).toStrictEqual([['carry', 'Move', false], ['open', 'Read', false], ['rex', 'Open in Rex ›', true]])
    expect(seen({ device: 'mac' })).toStrictEqual([['carry', 'Move', false], ['rex', 'Open in Rex ›', false], ['open', 'Open thread ›', true]])
    // A pane in Rex on the phone has no way back from a thread's page: its text is read on the map.
    expect(seen({ device: 'phone', inRex: true })).toStrictEqual([['carry', 'Move', false], ['read', 'Read', false], ['rex', 'Open in Rex ›', true]])
    const view = selectionView(lead, world, { ...ctx, device: 'phone' })!
    expect(view.actions.at(-1)!.fiber).toStrictEqual({ uid: lead.uid, host: 'umber', name: lead.name })
    expect(view.context.map(c => c.text).slice(0, 2)).toStrictEqual(['umber', 'No live session'])
  })

  it('a place that is a thread itself says how the thread stands, opens and reads it, and takes its messages; a bare directory only starts work', () => {
    const own = { ...atlas.fibers.find(f => f.id === 'pelagic/engine/lead')!, id: 'pelagic/engine', live: false }
    const world = { ...atlas, fibers: [...atlas.fibers, own] }
    const phone: SelectionContext = { ...ctx, device: 'phone', inRex: true }
    const engine = districts().find(d => d.id === 'pelagic/engine')!
    const view = selectionView(engine, world, phone)!
    expect(view.title).toBe('Engine')
    expect(view.context.slice(0, 3)).toStrictEqual([
      { text: 'Pelagic', target: { kind: 'continent', id: 'pelagic' } },
      { text: 'Working', target: { kind: 'thread', id: own.uid } },
      { text: 'No live session' },
    ])
    expect(view.actions.map(a => a.label)).toStrictEqual(['Start here', 'Read', 'Open in Rex ›'])
    expect(view.talk).toBe(own.uid)
    const read = view.actions[1].target as Extract<Target, { kind: 'fiber' }>
    expect(fiberView(read, world, phone).actions).toStrictEqual([
      { kind: 'back', label: '← Engine', target: { kind: 'district', id: 'pelagic/engine' } },
      { kind: 'rex', label: 'Open in Rex ›', fiber: { uid: own.uid, host: 'umber', name: 'Engine' } },
    ])

    expect(selectionView(engine, atlas, { ...phone, uidOf: () => 'N1' })!.actions.map(a => [a.label, a.fiber])).toStrictEqual([
      ['Start here', undefined],
      ['Read', undefined],
      ['Open in Rex ›', { uid: 'N1', name: 'Engine' }],
    ])
    expect(selectionView(engine, atlas, phone)!.actions.map(a => a.label)).toStrictEqual(['Start here'])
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
    expect(selectionView(onFleet, atlas, { ...fleetCtx, inRex: true })!.actions.at(-1)!.label).toBe('Open in Rex ›')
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

  it('deep regions (counties and estates) and plain fibers show full ancestor crumbs and openable citers lists', () => {
    const loomAtlas = layout(loomFixture())
    const county = loomAtlas.regions.find(r => r.depth === 2 && r.subtreeCiters > 0)!
    expect(county).toBeDefined()
    const countyView = selectionView(
      {
        isTile: true,
        id: county.id,
        continent: county.continent,
        continentName: county.continent,
        areaName: county.name,
        mass: county.mass,
        cities: county.cities,
        citedBy: county.subtreeCiters,
        shared: false,
      },
      loomAtlas,
      ctx,
    )!
    expect(countyView.badge).toBe('County')
    expect(countyView.context[0].target).toStrictEqual({ kind: 'continent', id: county.continent })
    expect(countyView.context[1].target).toStrictEqual({ kind: 'district', id: county.parentId! })
    const citerCrumb = countyView.context.find(c => c.citers)
    expect(citerCrumb?.citers).toStrictEqual({ id: county.id, title: county.name, isDirectory: true })

    const plain = loomAtlas.plainFibers.find(f => f.citers > 0 && !f.isDirectory)!
    expect(plain).toBeDefined()
    const pView = plainFiberView(plain, loomAtlas)
    expect(pView.title).toBe(plain.name)
    expect(pView.context.some(c => c.citers?.id === plain.id && c.citers.scope === 'fiber')).toBe(true)
    const plainCrumb = pView.context.find(c => c.citers?.scope === 'fiber')!
    expect(plainCrumb.text).toMatch(/^Cited by \d[\d,]*$/)
    const summit = loomAtlas.plainFibers.find(f => f.citers >= 63)!
    const summitView = plainFiberView(summit, loomAtlas)
    expect(summitView.context.find(c => c.citers?.scope === 'fiber')?.text).toBe(`Cited by ${summit.citers}`)

    const thread = loomAtlas.fibers[0]
    const otherPlain = loomAtlas.plainFibers.find(f => f.id !== plain.id)!
    const cView = citersView(
      { id: county.id, title: county.name, isDirectory: true },
      {
        id: county.id,
        isDirectory: true,
        total: 2,
        citers: [
          { id: thread.id, name: thread.name, uid: thread.uid || '', host: thread.host || '', state: thread.state, isThread: true, citers: 3, count: 2 },
          { id: otherPlain.id, name: otherPlain.name, uid: otherPlain.uid, host: '', state: otherPlain.status, isThread: false, citers: 1, count: 1 },
        ],
      },
      null,
      loomAtlas,
      ctx,
    )
    expect(cView.badge).toBe('Citations')
    expect(cView.summary).toMatch(/links between its own fibers don't count/)
    expect(cView.sections[0].rows).toHaveLength(2)
    expect(cView.sections[0].rows[0].href).toMatch(/[?&]from=map/)
    expect(cView.sections[0].rows[0].meta).toMatch(/links 2 fibers/)
    expect(cView.sections[0].rows[1].target.kind).toBe('fiber')
  }, 20_000)
})
