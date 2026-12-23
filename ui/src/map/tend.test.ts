import { describe, expect, it } from 'vitest'
import { loomFixture } from '../../harness/map-fixture-gen.js'
import { layout } from './layout.js'
import {
  coldThreads,
  daysSince,
  notesView,
  noteOfTheDay,
  readTend,
  sinceWords,
  tidyWords,
  untendedSection,
  worthTidying,
} from './tend.js'
import { buildFiberTree, parseTreeRows, TREE_FLAG_DIRECTORY as DIR, TREE_FLAG_FIBER as FIBER, TREE_FLAG_THREAD as THREAD, TREE_FLAG_UNTENDED as UNTENDED } from './tree.js'
import type { PlacedCity, TreeRow } from './types.js'

const at = (days: number): number => Number(Math.exp(-days / 21).toFixed(3))
const note = (parent: number, slug: string, days: number, over: { name?: string; citers?: number; status?: string; flags?: number } = {}): TreeRow =>
  [parent, slug, over.name ?? slug, '', over.citers ?? 0, over.status ?? 'open', over.flags ?? FIBER, at(days), 0]

/** `m/wild` holds six notes felt calls untended, of eight; in `m/kept` it calls only a thread so. */
const ROWS: TreeRow[] = [
  note(-1, 'm', 1, { flags: DIR | FIBER }),
  note(0, 'wild', 1, { flags: DIR | FIBER }),
  ...[61, 70, 80, 90, 100, 200].map((d, i) => note(1, `old-${i}`, d, { flags: FIBER | UNTENDED })),
  note(1, 'fresh', 3, { name: 'Null test plan' }),
  note(0, 'kept', 1, { flags: DIR | FIBER }),
  note(9, 'cited', 90, { citers: 7 }),
  note(9, 'done', 90, { status: 'closed' }),
  note(9, 'runs', 90, { flags: FIBER | THREAD | UNTENDED }),
  note(9, 'again', 3, { name: 'Null-test plan' }),
]
const tend = readTend(parseTreeRows(ROWS))
const node = (id: string) => tend.tree.byId.get(id)!

describe('how long a note has stood', () => {
  it('reads the days back from the recency, as far as its decimals tell', () => {
    for (const d of [0, 10, 45, 60, 120]) expect(Math.abs(daysSince(at(d)) - d)).toBeLessThan(2)
    expect(daysSince(0)).toBe(daysSince(at(400)))
    expect(sinceWords(at(3))).toBe('3 days')
    expect(sinceWords(at(30))).toBe('4 weeks')
    expect(sinceWords(at(95))).toBe('3 months')
    expect(sinceWords(0)).toBe('over 5 months')
  })
})

describe('what is untended', () => {
  it('counts the notes felt says nobody looks after, and no thread', () => {
    expect([...tend.untended]).toStrictEqual([0, 1, 2, 3, 4, 5].map(i => `m/wild/old-${i}`))
    expect(tend.under(node('m'))).toStrictEqual({ untended: 6, notes: 13 })
    expect(tend.under(node('m/kept')).untended).toBe(0)
  })

  it('names the place to tidy once, never also one around it or inside it', () => {
    expect(tend.overgrown.map(n => n.id)).toStrictEqual(['m/wild'])
    expect(worthTidying(tend.under(node('m/kept')))).toBe(false)
    const big = readTend(buildFiberTree(loomFixture()))
    for (const a of big.overgrown)
      for (const b of big.overgrown) if (a !== b) expect(a.pre <= b.pre && b.pre <= a.post).toBe(false)
  })

  it('agrees with a count of each subtree by hand', () => {
    const big = readTend(buildFiberTree(loomFixture()))
    for (const n of big.tree.nodes.filter((_, i) => i % 97 === 0)) {
      let untended = 0
      let notes = 0
      for (let i = n.pre; i <= n.post; i++) {
        const x = big.tree.byPre[i]
        if (big.untended.has(x.id)) untended++
        if (x.isFiber && !x.isThread) notes++
      }
      expect(big.under(n)).toStrictEqual({ untended, notes })
    }
  })

  it('lists the longest untouched first, and says how many more', () => {
    const s = untendedSection(tend, 'm/wild', 4)!
    expect(s.rows.map(r => r.name)).toStrictEqual(['old-5', 'old-4', 'old-3', 'old-2'])
    expect(s.more).toBe('and 2 more notes')
    expect(untendedSection(tend, 'm/kept')).toBeNull()
    expect(untendedSection(tend, 'nowhere')).toBeNull()
  })

  it('leaves the tidying to its worker', () => {
    const words = tidyWords('Wild', tend.under(node('m/wild')))
    expect(words).toMatch(/^Tidy the notes in Wild\.\n\n6 open notes .*make your best judgment/)
    expect(words).not.toMatch(/ask me|before changing/)
  })
})

describe('the rest of the structure', () => {
  it('pairs titles that differ only in punctuation', () => {
    expect(tend.twins.map(g => g.map(n => n.id))).toStrictEqual([['m/wild/fresh', 'm/kept/again']])
  })

  it('finds resting threads gone cold, not running or standing ones', () => {
    const c = (over: Partial<PlacedCity>): PlacedCity => ({ id: 'm/kept/runs', name: 'runs', state: 'resting', ...over }) as PlacedCity
    expect(coldThreads(tend, [c({})])).toHaveLength(1)
    expect(coldThreads(tend, [c({ state: 'working' }), c({ kind: 'standing' }), c({ id: 'm/unknown' })])).toHaveLength(0)
  })

  it('offers one old, cited note a day: the same all day, others on other days', () => {
    expect(noteOfTheDay(tend, 'Tue Dec 22 2026')?.id).toBe('m/kept/cited')
    const rows: TreeRow[] = [note(-1, 'm', 1, { flags: DIR }), ...Array.from({ length: 30 }, (_, i) => note(0, `n${i}`, 90, { citers: 4 }))]
    const many = readTend(parseTreeRows(rows))
    const days = Array.from({ length: 28 }, (_, i) => new Date(2027, 1, i + 1).toDateString())
    const seen = days.map(d => noteOfTheDay(many, d)!.id)
    expect(noteOfTheDay(many, days[3])!.id).toBe(seen[3])
    expect(new Set(seen).size).toBeGreaterThan(14)
    expect(noteOfTheDay(readTend(parseTreeRows([])), days[0])).toBeNull()
  })

  it('draws the shape of a big store, every row going somewhere', () => {
    const bundle = loomFixture()
    const atlas = layout(bundle)
    const big = readTend(buildFiberTree(bundle))
    const view = notesView(atlas, big, { href: f => `/${f.uid}`, inRex: false }, 'Tue Dec 22 2026')
    const shape = view.sections.find(s => s.title === 'The shape of it')!
    expect(shape.rows).toHaveLength(8)
    expect(shape.rows[0].bar!.size).toBe(1)
    const places = new Set([...atlas.regions.map(r => r.id), ...atlas.continents.flatMap(c => [c.id, ...c.areas.map(a => a.id)])])
    for (const row of view.sections.flatMap(s => s.rows)) {
      if (row.bar) {
        expect(row.bar.size).toBeLessThanOrEqual(1)
        expect(row.bar.part).toBeLessThanOrEqual(1)
      }
      if (row.target.kind === 'district' || row.target.kind === 'continent') expect(places.has(row.target.id)).toBe(true)
      if (row.target.kind === 'fiber') expect(places.has(row.target.district)).toBe(true)
    }
  }, 20_000)

  it('opens an overgrown place as the place it is, also where a thread leads it', () => {
    const bundle = loomFixture()
    const atlas = layout(bundle)
    const view = notesView(atlas, readTend(buildFiberTree(bundle)), { href: () => '', inRex: false }, 'd')
    const led = new Set(atlas.fibers.map(c => c.id))
    const rows = view.sections.find(s => s.title === 'Where it has grown over')!.rows
    expect(rows.some(r => led.has(r.key.slice('overgrown:'.length)))).toBe(true)
    for (const r of rows) expect(r.target.kind).toBe('district')
  })
})
