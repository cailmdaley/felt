import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { layout } from './layout.js'
import { mergeCompositeSnapshot } from './states.js'
import type { CityInput, PlacedCity } from './types.js'
import { changesSince, homeOf, needsYou, needWords, nextNeed, nowView, startPrompt, visitOf } from './work.js'

const city = (id: string, over: Partial<CityInput> = {}): PlacedCity =>
  ({ id, uid: `uid-${id}`, name: id, continent: 'm', area: 'm/a', state: 'resting', host: 'basalt', origin: 'basalt', ...over }) as unknown as PlacedCity

describe('what needs the human', () => {
  const cities = [
    city('new', { state: 'ask', askAt: 300 }),
    city('old', { state: 'ask', askAt: 100 }),
    city('unknown', { state: 'ask' }),
    city('stopped', { state: 'ask', phaseSince: 200 }),
    city('runs', { state: 'working' }),
  ]

  it('lists the longest wait first, a wait of unknown length last', () => {
    expect(needsYou(cities).map(c => c.id)).toStrictEqual(['old', 'stopped', 'new', 'unknown'])
  })

  it('goes round the waiting threads, and names none when only the one in hand waits', () => {
    expect(nextNeed(cities)?.id).toBe('old')
    expect(nextNeed(cities, 'uid-new')?.id).toBe('unknown')
    expect(nextNeed(cities, 'uid-unknown')?.id).toBe('old')
    expect(nextNeed(cities, 'uid-runs')?.id).toBe('old')
    expect(nextNeed([cities[0]], 'uid-new')).toBeNull()
  })

  it('says the question, else that a prompt waits in the terminal, else the outcome', () => {
    expect(needWords({ askText: '2° or 3°?', phase: 'attention', outcome: 'x' })).toBe('2° or 3°?')
    expect(needWords({ phase: 'attention', outcome: 'x' })).toContain('prompt in its terminal')
    expect(needWords({ outcome: 'Credential refresh.' })).toBe('Credential refresh.')
    expect(needWords({ turn: 'blocked' })).toBe('Blocked, and gave no reason.')
  })
})

it('reads a light\'s words from the feed while the session that said them works', () => {
  const read = (state: string, session: string) =>
    mergeCompositeSnapshot([city('a')], {
      fibers: [{ uid: 'uid-a', column: state, turn: 'none', runtime: { state: 'running', session_uuid: session }, shuttle: { thinking: { text: 'Why?', unsure: 'the mask', at: '2026-01-02T00:00:00Z', session: 's1' } } }],
    }).cities[0].thinking
  expect(read('in_flight', 's1')).toStrictEqual({ text: 'Why?', unsure: 'the mask', at: Date.parse('2026-01-02T00:00:00Z') })
  expect(read('in_flight', 's2')).toBeUndefined()
  expect(read('awaiting_review', 's1')).toBeUndefined()
})

describe('what changed since the last look', () => {
  it('names what finished, started and closed, leaves out what asks, and says nothing without a last look', () => {
    const before = [
      city('done', { state: 'working' }),
      city('kept', { state: 'resting' }),
      city('ran', { state: 'ask' }),
      city('shut', { state: 'review' }),
      city('asks', { state: 'working' }),
    ]
    const visit = visitOf(before, Date.parse('2026-01-02T00:00:00Z'))
    const now = [
      city('done', { state: 'review' }),
      city('kept', { state: 'resting' }),
      city('ran', { state: 'working' }),
      city('shut', { state: 'closed', tempered: true }),
      city('asks', { state: 'ask' }),
      city('born', { state: 'working', createdAt: '2026-01-02T03:00:00Z' }),
      city('again', { state: 'working', createdAt: '2025-06-01T00:00:00Z' }),
      city('ancient', { state: 'closed' }),
    ]
    expect(changesSince(now, visit).map(c => [c.city.id, c.word])).toStrictEqual([
      ['done', 'Finished'],
      ['again', 'Picked up again'],
      ['born', 'New'],
      ['ran', 'Working again'],
      ['shut', 'Tempered'],
    ])
    expect(changesSince(now, null)).toStrictEqual([])
  })
})

describe('Now', () => {
  const atlas = layout(mapTerrainFixture())
  const ctx = { href: (f: { uid: string; host: string }) => `?f=${f.uid}@${f.host}`, inRex: false, origins: mapTerrainFixture().origins }

  it('leads with the questions, then what runs, then what finished', () => {
    const view = nowView(atlas, ctx, { visit: null, started: [], now: Date.now() })
    expect(view.title).toBe('2 threads need you')
    expect(view.sections.map(s => s.title)).toStrictEqual(['Needs you', 'Running', 'Finished, to look at when you like'])
    const ask = view.sections[0].rows.find(r => r.name === 'Apodization threshold ask')!
    expect(ask.quote).toContain('Should I take 2° or stay at 3°')
    expect(view.actions.map(a => a.kind)).toStrictEqual(['start', 'next'])
    const rows = view.sections[2]
    expect(rows.rows).toHaveLength(6)
    expect(rows.more).toMatch(/^and \d+ more threads$/)
  })

  it('says so when nothing needs the human, and lists work just started', () => {
    const calm = { ...atlas, fibers: atlas.fibers.filter(c => c.state !== 'ask') }
    const view = nowView(calm, ctx, { visit: null, started: [{ name: 'Try the wide mask', at: Date.now(), host: 'basalt' }], now: Date.now() })
    expect(view.title).toBe('Nothing needs you')
    expect(view.actions.map(a => a.kind)).toStrictEqual(['start'])
    expect(view.sections[0]).toMatchObject({ title: 'Just started', rows: [{ name: 'Try the wide mask', target: { kind: 'now' } }] })
  })
})

describe('starting work at a place', () => {
  const origins = { basalt: { stale: false }, umber: { stale: true } }

  it('runs where most of its open threads run, never on a host that is away or outside the fleet', () => {
    const threads = [
      city('a', { projectDir: '/work/a' }),
      city('b', { projectDir: '/work/b' }),
      city('c', { projectDir: '/work/b' }),
      city('d', { origin: 'umber' }),
      city('e', { origin: 'umber' }),
      city('f', { origin: 'umber' }),
      city('g', { origin: 'umber' }),
      city('h', { origin: 'elsewhere' }),
    ]
    expect(homeOf(threads, origins)).toStrictEqual({ host: 'basalt', projectDir: '/work/b' })
    expect(homeOf([city('d', { origin: 'umber' })], origins)).toStrictEqual({})
    expect(homeOf([], origins)).toStrictEqual({})
  })

  it('lets closed threads speak only where none is open', () => {
    const shut = [1, 2, 3].map(i => city(`s${i}`, { state: 'closed', projectDir: '/work/old' }))
    expect(homeOf([...shut, city('a', { projectDir: '/work/new' })], origins).projectDir).toBe('/work/new')
    expect(homeOf(shut, origins).projectDir).toBe('/work/old')
  })

  it('keeps the words as typed and names the place after them', () => {
    expect(startPrompt('Try the wide mask')).toBe('Try the wide mask')
    const prompt = startPrompt('Try the wide mask', { name: 'Cross', id: 'solstice/cross', uid: '01K' })
    expect(prompt.startsWith('Try the wide mask\n\n(')).toBe(true)
    expect(prompt).toContain('`solstice/cross`, uid 01K')
  })
})

describe('what the live feed adds', () => {
  const cities: CityInput[] = [city('m/a/one', { uid: 'U1', state: 'working', column: 'in_flight', turn: 'working' })]
  const row = (over: object = {}, fiber: object = {}) => ({
    origin: 'basalt', column: 'in_flight', turn: 'working', runtime: { state: 'running', phase: 'working', phase_since: 5 },
    fiber: { id: 'm/a/one', uid: 'U1', ...fiber }, ...over,
  })

  it('carries a question with its time, and forgets it once answered', () => {
    const asked = mergeCompositeSnapshot(cities, { fibers: [row({ turn: 'question', runtime: { state: 'running', phase: 'waiting', phase_since: 9 } }, { shuttle: { project_dir: '/work/one', ask: { text: ' 2° or 3°? ', at: '2026-01-02T00:00:00Z' } } })] })
    expect(asked.cities[0]).toMatchObject({ state: 'ask', askText: '2° or 3°?', askAt: Date.parse('2026-01-02T00:00:00Z'), phase: 'waiting', projectDir: '/work/one' })
    expect(asked.changed).toBe(true)
    const answered = mergeCompositeSnapshot(asked.cities, { fibers: [row()] })
    expect(answered.cities[0]).toMatchObject({ state: 'working', phase: 'working' })
    expect(answered.cities[0].askText).toBeUndefined()
  })

  it('tells a change only a selection reads from one the map draws', () => {
    const first = mergeCompositeSnapshot(cities, { fibers: [row()] })
    const later = mergeCompositeSnapshot(first.cities, { fibers: [row({ runtime: { state: 'running', phase: 'waiting', phase_since: 8 } })] })
    expect([later.changed, later.reread]).toStrictEqual([false, true])
    const same = mergeCompositeSnapshot(later.cities, { fibers: [row({ runtime: { state: 'running', phase: 'waiting', phase_since: 8 } })] })
    expect([same.changed, same.reread]).toStrictEqual([false, false])
  })

  it('names the open threads the map has no city for', () => {
    const extra = [
      { origin: 'basalt', column: 'in_flight', turn: 'working', fiber: { id: 'm/a/two', uid: 'U2' } },
      { origin: 'basalt', column: 'tempered', fiber: { id: 'm/a/three', uid: 'U3' } },
    ]
    expect(mergeCompositeSnapshot(cities, { fibers: [row(), ...extra] }).unplaced).toStrictEqual(['U2'])
  })
})
