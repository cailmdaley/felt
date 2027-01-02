import { describe, expect, it, vi } from 'vitest'
import { addDeskFixtures } from '../../harness/channels-fixtures.js'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { wireTerrain } from '../../harness/map-wire.js'
import { workspaceExample, WORKSPACE_HOST } from '../../harness/workspace-fixtures.js'
import { servedFeed } from '../board/testFixtures.js'
import type { Drawing } from '../drawn/page.js'
import { seasonOf } from '../map/land/season.js'
import { still } from '../map/land/still.js'
import { quantize, shoreline } from './cells.js'
import { scene, type Ask, type Op, type Scene, type Tap, type View } from './index.js'
import { FRAMES, plain, type Size } from './scene.js'

const NOW = Date.parse('2026-11-18T10:00:00Z'), NIGHT = Date.parse('2026-11-18T22:00:00Z'), ROOM = 58_000
const PHONE = ['small', 'medium', 'large', 'extraLarge'] as const
const terrain = wireTerrain(mapTerrainFixture())
// The harness's workspace reads its address; the module itself runs with no page at all.
vi.stubGlobal('location', { search: '' })

interface Row { turn?: string; report_path?: string; fiber: { uid?: string; name: string; shuttle?: { ask?: unknown; thread_parent?: { uid: string } } } }
/** A page as it drew itself: a band across its top with the heading on it. */
const page = (heading: string, ground: string): Drawing => ({ w: 390, h: 600, heading, head: [20, 84], top: 20, ground, ops: [['fill', 'M0 0h390v120h-390z', '#204050'], ['set', 20, 60, 300, 'book 700', 28, '#f4f1e4', heading]] })
/** The daemon, answering from the harness's busy Desk and its map, where every thread has a tapestry and each changed 40 minutes before the last. When `wordy` every post is there a dozen times, long and in Greek; when `quiet` only two threads wait. */
function daemon(now: number, mood?: 'wordy' | 'quiet') {
  const example = workspaceExample(now), channels = addDeskFixtures(example, now), feed = servedFeed(example.feed, now), rows = feed.fibers as unknown as Row[], asked: string[] = []
  for (const row of rows) row.report_path = `/pages/${row.fiber.uid}/tapestry.html`
  // On a quiet day the first two that ask are the only ones.
  if (mood === 'quiet') for (const row of rows.filter(({ turn, fiber }) => fiber.shuttle?.ask || turn === 'question' || turn === 'blocked').slice(2)) {
    row.turn = 'working'
    delete row.fiber.shuttle?.ask
  }
  if (mood === 'wordy') channels.board = channels.board.flatMap(record => Array.from({ length: 12 }, (_, k) => ({ ...record, id: `${record.id}-${k}`, timestamp: record.timestamp - k, text: `${k}: ${'κδ, κγ and κκ agree within 5%. '.repeat(20)}` })))
  const read = async (path: string): Promise<unknown> => {
    asked.push(path)
    if (path.startsWith('/api/v1/fibers/composite')) return feed
    if (path.startsWith('/api/v1/board/family')) return { records: channels.board, waiting: mood === 'quiet' ? {} : channels.waiting, reach_ms: 14 * 86_400_000 }
    if (path.startsWith('/api/v1/channels/dismissed')) return { dismissed: [], pinned: {}, order: null }
    if (path.startsWith('/api/v1/map/terrain')) return terrain
    const nth = rows.findIndex(row => row.report_path === new URL(path, 'http://daemon').searchParams.get('path')), heading = `Page ${nth}, as it stands`
    if (path.startsWith('/api/v1/file-info')) return { exists: true, modified_at: Math.floor(now / 1000) - nth * 2400 }
    if (path.startsWith('/api/v1/drawing')) return { light: page(heading, '#f4f1e4'), dark: page(heading, '#101418') }
    throw new Error(`No answer to ${path}`)
  }
  return { read, asked, rows }
}
type Reader = ReturnType<typeof daemon>['read']
const drawn = (ask: Ask, now = NOW, read: Reader = daemon(now).read): Promise<Scene> => scene({ zone: 'UTC', now, ...ask }, read)
const bytes = (s: Scene): number => new TextEncoder().encode(JSON.stringify(s)).length

/** What a view draws, its parts laid out. */
function painted(s: Scene, view: View): Op[] {
  const flat = (ops: readonly Op[]): Op[] => ops.flatMap(op => op[0] === 'use' ? flat(s.parts[op[4]]) : op[0] === 'within' ? flat(op[5]) : [op])
  return flat([...view.draw, ...view.fresh])
}
const words = (s: Scene, view: View): string[] => painted(s, view).flatMap(op => op[0] === 'text' ? [op[9]] : op[0] === 'caps' || op[0] === 'set' ? [op[7]] : op[0] === 'runs' ? op[4].map(run => run[3]) : [])
const PAGES = ['desk', 'map', 'channels']
const VIEWS = ['desk', 'posts', 'map', 'tapestries'] as const
/** The threads a view leads to, top to bottom. */
const threads = (view: View): string[] => view.taps.filter(tap => tap[0] === 'open' ? !PAGES.includes(tap[5]) : tap[5].includes('>')).sort((a, b) => a[2] - b[2]).map(tap => tap[5].split('>').pop()!)
const shown = (s: Scene, size: Size): View => s.sizes[size]!.views[s.sizes[size]!.first]
const at = (id: string): string => `${id}@${WORKSPACE_HOST}`

describe('the Desk', () => {
  it('opens on what waits, questions first, each line going to its thread', async () => {
    const s = await drawn({ view: 'desk', size: 'extraLarge' }), view = shown(s, 'extraLarge')
    expect(threads(view).slice(0, 2).sort()).toEqual([at('survey'), at('survey/catalogue/shapes/psf')].sort())
    expect(words(s, view).some(text => text.startsWith('The second-moment PSF leaves'))).toBe(true)
    expect(threads(view).length).toBeLessThan(s.lock.count)
    expect(words(s, view)).toContain(String(s.lock.count))
  })
  it('goes on with what works where few wait, each family together, and counts what it left out', async () => {
    const { read, rows } = daemon(NOW, 'quiet'), s = await drawn({ view: 'desk', size: 'extraLarge' }, NOW, read), view = shown(s, 'extraLarge'), working = threads(view).slice(s.lock.count)
    const root = (uid: string): string => { const above = rows.find(({ fiber }) => fiber.uid === uid)?.fiber.shuttle?.thread_parent?.uid; return above ? root(above) : uid }
    const families = working.map(thread => root(thread.split('@')[0]))
    expect(s.lock.count).toBe(2)
    expect(working.length).toBeGreaterThan(3)
    expect(new Set(families).size).toBeLessThan(families.length)
    expect(families.filter((family, i) => family !== families[i - 1])).toEqual([...new Set(families)])
    // Each folio's own count, as the Lock Screen gives it, and the third by name in the foot.
    for (const count of s.lock.line.match(/\d+/g)!) expect(words(s, view)).toContain(count)
    expect(words(s, view)).toContain('Review')
  })
})

describe('Posts', () => {
  it('reads newest first, in plain words, with every post opening its thread', async () => {
    const s = await drawn({ view: 'posts', size: 'extraLarge' }), view = shown(s, 'extraLarge')
    expect(threads(view).slice(0, 2)).toEqual([at('survey'), at('survey/catalogue/shapes/selection')])
    expect(words(s, view)).toContain('The selection bias is 0.3% after the new cuts; the plot is in the folder. Nothing to decide.')
    expect(s.lock.side).toBe(`${s.lock.count - 1} more`)
    expect(s.lock.open).toBe(at('survey'))
    expect(s.lock.line).toBe(`${s.lock.head} and ${s.lock.count - 1} more`)
  })
  it('counts the posts that wait beyond those it shows, more of them the smaller it is', async () => {
    const s = await drawn({ view: 'posts', size: 'large' }), more = PHONE.map(size => Number(words(s, shown(s, size)).map(text => /^(\d+) more$/.exec(text)?.[1]).find(Boolean) ?? 0))
    expect(more[0]).toBeGreaterThan(more[1])
    expect(more[1]).toBeGreaterThan(more[2])
    expect(more[2]).toBeGreaterThanOrEqual(more[3])
    expect(more[0]).toBeLessThan(s.lock.count)
  })
})

describe('pages', () => {
  const turn = (view: View, does: 'on' | 'back'): string | undefined => view.taps.find(tap => tap[0] === does && !tap[5].includes('>'))?.[5]
  /** The pages from the one that opens at `first` round to it again, as a finger goes through them. */
  async function round(view: 'desk' | 'posts', size: Size, first: string, read: Reader): Promise<View[]> {
    const views: View[] = []
    for (let place: string | undefined = first; place !== undefined && (!views.length || place !== first) && views.length < 30;) {
      const s = await drawn({ view, size, at: place }, NOW, read), here = shown(s, size)
      expect(s.sizes[size]!.first).toBe(place)
      expect(bytes(s)).toBeLessThan(ROOM)
      views.push(here)
      place = here.taps.filter(tap => tap[0] === 'on' && !tap[5].includes('>')).pop()?.[5]
    }
    return views
  }
  it('goes through the posts, a page at a time and round again, and back', async () => {
    for (const size of ['medium', 'large', 'extraLarge'] as const) {
      const pages = await round('posts', size, '', daemon(NOW, 'wordy').read), told = pages.flatMap(threads)
      expect(pages.length).toBeGreaterThan(2)
      expect(told.length).toBeGreaterThan((pages.length - 1) * threads(pages[0]).length)
      expect(pages.map(view => turn(view, 'back'))).toEqual(pages.map((_, i) => i ? i > 1 ? String(i - 1) : '' : undefined))
    }
  })
  it('opens each folio of the Desk by itself, with every line of it', async () => {
    const { read } = daemon(NOW), s = await drawn({ view: 'desk', size: 'extraLarge' }, NOW, read)
    const review = shown(s, 'extraLarge').taps.find(tap => tap[5] === 'review')!
    expect(review[0]).toBe('on')
    // It is there before a finger asks for it.
    expect(words(s, s.sizes.extraLarge!.views.review)).toContain('WAITING REVIEW')
    for (const size of ['medium', 'large', 'extraLarge'] as const) {
      const pages = await round('desk', size, 'review', read), first = await drawn({ view: 'desk', size, at: 'review' }, NOW, read)
      const count = Number(words(first, shown(first, size)).find(text => /^\d+$/.test(text)))
      expect(new Set(pages.flatMap(threads)).size).toBe(count)
      expect(turn(pages[0], 'back')).toBe('')
    }
  })
  it('stands on the last page where there are fewer than there were', async () => {
    const { read } = daemon(NOW), s = await drawn({ view: 'desk', size: 'large', at: 'review:40' }, NOW, read)
    expect(threads(shown(s, 'large')).length).toBeGreaterThan(0)
  })
})

describe('the Fleet Map', () => {
  it('names the threads that wait on the human first, and then those that run', async () => {
    const s = await drawn({ view: 'map', size: 'extraLarge' }), cities = mapTerrainFixture().cities, state = (thread: string): string | undefined => cities.find(city => thread.startsWith(`${city.uid}@`))?.state
    const named = threads(shown(s, 'extraLarge')).map(state)
    expect(named.length).toBeGreaterThan(2)
    expect(named[0]).toBe('ask')
    expect(named.lastIndexOf('ask')).toBeLessThan(named.indexOf('working'))
    expect(s.lock.count).toBe(cities.filter(city => city.state === 'working').length)
  })
  it('draws the land once for every size', async () => {
    const s = await drawn({ view: 'map', size: 'large' }), lands = Object.values(s.parts).filter(ops => ops.some(op => op[0] === 'cells'))
    expect(lands).toHaveLength(1)
    for (const size of PHONE) expect(painted(s, shown(s, size)).filter(op => op[0] === 'cells')).toHaveLength(1)
  })
  it('asks for the terrain, and shows the same world while it stands', async () => {
    const { read, asked } = daemon(NOW)
    const first = await drawn({ view: 'map', size: 'large' }, NOW, read)
    const soon = await drawn({ view: 'map', size: 'large' }, NOW + 5 * 60_000, read)
    expect(soon.parts['land:']).toEqual(first.parts['land:'])
    expect(asked.filter(path => path.includes('terrain'))).toHaveLength(2)
  })
  it('requests a stable since_ms=0 family URL across timestamps so the daemon and connector caches hit', async () => {
    const { read, asked } = daemon(NOW)
    await drawn({ view: 'desk', size: 'small' }, NOW, read)
    await drawn({ view: 'posts', size: 'small' }, NOW + 13_456, read)
    await drawn({ view: 'map', size: 'small' }, NOW + 99_999, read)
    const familyPaths = asked.filter(path => path.startsWith('/api/v1/board/family'))
    expect(familyPaths).toEqual([
      '/api/v1/board/family?all=true&since_ms=0',
      '/api/v1/board/family?all=true&since_ms=0',
      '/api/v1/board/family?all=true&since_ms=0',
    ])
  })
})

describe('the latest tapestries', () => {
  const about = (path: string): string => new URL(path, 'http://daemon').searchParams.get('path') ?? ''
  /** The daemon with nine threads, and what was asked of it for drawings. */
  const shelf = () => { const { read, rows, asked } = daemon(NOW); rows.splice(9); return { read, rows, place: (nth: number): string => `${rows[nth].fiber.uid}@${WORKSPACE_HOST}`, drawings: (): string[] => asked.filter(path => path.startsWith('/api/v1/drawing')).map(about) } }
  const leads = (view: View): Array<string | undefined> => (['open', 'on', 'back'] as const).map(does => view.taps.find(tap => tap[0] === does)?.[5])
  it('opens on the page that changed last, leads into it, and steps to the next most recent and back', async () => {
    const { read, place } = shelf(), ask = { view: 'tapestries', size: 'extraLarge' } as const, s = await drawn(ask, NOW, read)
    expect(words(s, shown(s, 'extraLarge'))).toContain('Page 0, as it stands')
    expect(leads(shown(s, 'extraLarge'))).toEqual([`page:${place(0)}`, place(1), undefined])
    // The next page is there before a finger asks for it.
    expect(words(s, s.sizes.extraLarge!.views[place(1)])).toContain('Page 1, as it stands')
    expect(leads(shown(await drawn({ ...ask, at: place(1) }, NOW, read), 'extraLarge'))).toEqual([`page:${place(1)}`, place(2), place(0)])
    expect(leads(shown(await drawn({ ...ask, at: place(8) }, NOW, read), 'extraLarge'))).toEqual([`page:${place(8)}`, undefined, place(7)])
    // All nine changed since midnight.
    expect(s.lock).toMatchObject({ count: 9, side: '9 today', body: 'Page 0, as it stands', open: `page:${place(0)}` })
  })
  it('goes by when a page changed, and leaves out one whose machine says nothing', async () => {
    const { read, rows, place, drawings } = shelf(), [away, , old] = rows.map(row => row.report_path!)
    const s = await drawn({ view: 'tapestries', size: 'large' }, NOW, async path => {
      const answer = await read(path) as object
      if (!path.startsWith('/api/v1/file-info')) return answer
      if (about(path) === away) throw new Error('No answer from its machine')
      return about(path) === old ? { ...answer, modified_at: NOW / 1000 - 86_400 } : answer
    })
    expect(leads(shown(s, 'large'))).toEqual([`page:${place(1)}`, place(3), undefined])
    expect(s.lock.count).toBe(7)
    for (const page of [away, old]) expect(drawings()).not.toContain(page)
  })
  it('has only those pages drawn that a widget stands on or a finger soon reaches, the one it stands on first', async () => {
    const opened = shelf(), gone = shelf()
    await drawn({ view: 'tapestries', size: 'large' }, NOW, opened.read)
    expect(opened.drawings()).toEqual([0, 1, 2, 3].map(nth => opened.rows[nth].report_path))
    await drawn({ view: 'tapestries', size: 'large', at: gone.place(5) }, NOW, gone.read)
    expect(gone.drawings()).toEqual([5, 0, 6, 4, 7, 3, 8, 2].map(nth => gone.rows[nth].report_path))
  })
  it("shows a thread's own words where its page did not come out, and never sends that ahead", async () => {
    const { read, rows, place } = shelf(), patchy = async (path: string): Promise<unknown> => {
      if (path.startsWith('/api/v1/drawing') && about(path) === rows[1].report_path) throw new Error('No drawing')
      return read(path)
    }
    expect(Object.keys((await drawn({ view: 'tapestries', size: 'large' }, NOW, patchy)).sizes.large!.views)).not.toContain(place(1))
    const s = await drawn({ view: 'tapestries', size: 'large', at: place(1) }, NOW, patchy)
    expect(words(s, shown(s, 'large'))).toContain(rows[1].fiber.name)
  })
  it('goes on to the other pages where one takes too long to draw', async () => {
    vi.useFakeTimers()
    try {
      const { read, rows, place } = shelf(), slow = async (path: string): Promise<unknown> => path.startsWith('/api/v1/drawing') && about(path) === rows[0].report_path ? new Promise(() => {}) : read(path)
      const asked = drawn({ view: 'tapestries', size: 'large' }, NOW, slow)
      await vi.advanceTimersByTimeAsync(6_000)
      const s = await asked
      expect(words(s, shown(s, 'large'))).toContain(rows[0].fiber.name)
      expect(Object.keys(s.sizes.large!.views)).toContain(place(1))
    } finally { vi.useRealTimers() }
  })
  it('starts a short frame past a bare top, and the shortest at the heading', async () => {
    const { read } = shelf(), from = async (it: Partial<Drawing>, size: Size): Promise<number> => {
      const s = await drawn({ view: 'tapestries', size }, NOW, async path => path.startsWith('/api/v1/drawing') ? { light: { ...page('A page', '#ede2ce'), ...it } } : read(path))
      const [, , , , , [[, , y, k]]] = shown(s, size).draw.find(op => op[0] === 'within') as ['within', number, number, number, number, [['use', number, number, number, string]]]
      return Math.round(-y / k)
    }
    const slide = { top: 160, head: [680, 720] as [number, number] }, late = { top: 20, head: [270, 390] as [number, number] }
    expect(await Promise.all((['medium', 'large', 'extraLarge'] as const).map(size => from({}, size)))).toEqual([0, 0, 0])
    expect(await Promise.all((['medium', 'large', 'extraLarge'] as const).map(size => from(late, size)))).toEqual([262, 0, 0])
    const [medium, large, whole] = await Promise.all((['medium', 'large', 'extraLarge'] as const).map(size => from(slide, size)))
    for (const start of [medium, large]) { expect(start).toBeGreaterThan(80); expect(start).toBeLessThan(160) }
    expect(whole).toBe(0)
  })
})

describe('a step further in', () => {
  it.each([['desk', 'The second-moment PSF leaves'], ['posts', 'The selection bias is 0.3%']] as const)('opens a thread in the widget, with what it wrote, a way back and a way on to Rex: %s', async (about, says) => {
    const { read } = daemon(NOW), s = await drawn({ view: about, size: 'large' }, NOW, read), to = shown(s, 'large').taps.filter(tap => tap[5].includes('>')).map(tap => tap[5])
    const opened = await Promise.all(to.map(async at => { const inside = await drawn({ view: about, size: 'large', at }, NOW, read); return [inside, shown(inside, 'large')] as const }))
    expect(opened.some(([inside, view]) => words(inside, view).some(text => text.startsWith(says)))).toBe(true)
    opened.forEach(([inside, view], i) => {
      expect(view.taps.find(tap => tap[0] === 'back')?.[5]).toBe('')
      expect(new Set(view.taps.filter(tap => tap[0] === 'open').map(tap => tap[5]))).toEqual(new Set([to[i].split('>')[1]]))
      expect(inside.sizes.large!.views['']).toBeDefined()
    })
    // The first answer holds the first threads already, so that a tap shows one at once.
    expect(Object.keys(s.sizes.large!.views)).toContain(to[0])
  })
  it('goes closer to every land of the map, to its threads, and back', async () => {
    const { read } = daemon(NOW), at = async (place: string, size: Size = 'extraLarge'): Promise<[Scene, View]> => { const s = await drawn({ view: 'map', size, at: place }, NOW, read); return [s, shown(s, size)] }
    const [, whole] = await at(''), lands = [...new Set(whole.taps.filter(tap => tap[0] === 'on' && !tap[5].includes('>')).map(tap => tap[5]))]
    expect(lands.sort()).toEqual(mapTerrainFixture().continents.map(land => land.id).sort())
    for (const land of lands) for (const size of ['medium', 'large', 'extraLarge'] as const) {
      const [s, view] = await at(land, size)
      expect(bytes(s)).toBeLessThanOrEqual(ROOM)
      expect(view.taps.find(tap => tap[0] === 'back')?.[5]).toBe('')
    }
    // The map's threads and the Desk's are two fixtures: a thread that the board does not know still opens in Rex.
    expect((await Promise.all(lands.map(land => at(land)))).flatMap(([, view]) => threads(view)).length).toBeGreaterThan(2)
  })
  it('is back at its first place where the thread it stood on is gone', async () => {
    const s = await drawn({ view: 'desk', size: 'large', at: '>nobody@nowhere' })
    expect(s.sizes.large!.first).toBe('')
  })
})

describe('one answer', () => {
  it.each(VIEWS)('holds every size a phone shows, whichever asks: %s', async view => {
    const { read } = daemon(NOW), whole = await drawn({ view, size: 'large' }, NOW, read)
    for (const size of PHONE) {
      const { sizes } = await drawn({ view, size }, NOW, read)
      expect(Object.keys(sizes).sort()).toEqual([...PHONE].sort())
      for (const each of PHONE) expect(threads(sizes[each]!.views[sizes[each]!.first])).toEqual(threads(shown(whole, each)))
    }
  })
  it('draws the wide frame for an iPad alone', async () => {
    expect((await drawn({ view: 'desk', size: 'small' })).sizes.extraWide).toBeUndefined()
    for (const ask of [{ size: 'extraWide' }, { size: 'small', at: '{"small":"","extraWide":""}' }]) expect((await drawn({ view: 'desk', ...ask })).sizes.extraWide).toBeDefined()
  })
})

describe('every scene', () => {
  const crosses = (a: Tap, b: Tap): boolean => a[1] < b[1] + b[3] - 0.2 && b[1] < a[1] + a[3] - 0.2 && a[2] < b[2] + b[4] - 0.2 && b[2] < a[2] + a[4] - 0.2
  it.each(VIEWS.flatMap(view => [NOW, NIGHT].map(now => [view, now === NOW ? 'day' : 'night', now] as const)))('%s fits a phone and a finger in every size by %s', async (about, _, now) => {
    const s = await drawn({ view: about, size: 'extraWide' }, now)
    expect(bytes(s)).toBeLessThanOrEqual(ROOM)
    expect(Object.keys(s.sizes).sort()).toEqual(Object.keys(FRAMES).sort())
    const used = new Set<string>(), use = (ops: readonly Op[]): void => { for (const op of ops) if (op[0] === 'use') { expect(s.parts[op[4]]).toBeDefined(); used.add(op[4]); use(s.parts[op[4]]) } else if (op[0] === 'within') use(op[5]) }
    for (const [size, { first, views }] of Object.entries(s.sizes)) {
      const { w, h } = FRAMES[size as Size]
      expect(views[first]).toBeDefined()
      for (const [name, view] of Object.entries(views)) {
        use([...view.draw, ...view.fresh, ...view.old])
        expect(words(s, view).length).toBeGreaterThan(0)
        for (const [does, x, y, wide, high, where] of view.taps) {
          expect(x >= 7.9 && y >= 7.9 && x + wide <= w - 7.9 && y + high <= h - 7.9, `${size} ${name}: ${does} ${where} at ${x}, ${y}, ${wide} by ${high} lies in the frame, clear of its edge`).toBe(true)
          expect(high, `${size} ${name}: ${does} ${where} is high enough for a finger`).toBeGreaterThanOrEqual(32)
        }
        view.taps.forEach((a, i) => view.taps.slice(i + 1).forEach(b => expect(crosses(a, b), `${size} ${name}: ${a} and ${b} share no ground`).toBe(false)))
        // Nearly everywhere a finger lands leads somewhere, and what leads to no thread leads to the widget's own page.
        expect(view.taps.reduce((sum, [, , , wide, high]) => sum + wide * high, 0) / ((w - 16) * (h - 16)), `${size} ${name} answers a finger`).toBeGreaterThan(0.87)
        expect(view.taps.filter(tap => tap[0] === 'open').map(tap => tap[5])).toContain(name.includes('>') ? name.split('>')[1] : { desk: 'desk', posts: 'channels', map: 'map', tapestries: `page:${name}` }[about])
      }
    }
    expect(Object.keys(s.parts).filter(part => !used.has(part))).toEqual([])
    for (const said of [s.lock.word, s.lock.head, s.lock.body, s.lock.line, s.lock.open]) expect(said).not.toBe('')
  })
})

it('a still shows the sea and the land apart, and the night darker than the day', async () => {
  const n = 32, height = Float32Array.from({ length: n * n }, (_, i) => Math.hypot((i % n) - 16, Math.floor(i / n) - 16) < 8 ? 1 : -2), side = 32
  const land = { size: side, x0: -16, z0: -16, n, height, river: new Uint8Array(n * n), cn: n, cover: new Uint8Array(n * n * 4), relief: new Uint8Array(n * n * 3).fill(128) }
  const view = { x: -16, z: -16, cell: 1, columns: n, rows: n }, season = seasonOf(172), day = still(land, view, { hour: 12, season }), night = still(land, view, { hour: 0, season })
  const cell = (rgb: Uint8Array, x: number, y: number): number[] => [...rgb.slice((y * n + x) * 3, (y * n + x) * 3 + 3)], sum = (rgb: Uint8Array): number => rgb.reduce((a, b) => a + b, 0)
  const [r, , b] = cell(day, 16, 16), [seaR, , seaB] = cell(day, 2, 2)
  expect(r).toBeGreaterThan(b)
  expect(seaB).toBeGreaterThan(seaR)
  expect(sum(night)).toBeLessThan(sum(day) / 2)
})

it('a coast is one closed line round what stands above the sea', () => {
  const path = shoreline((x, y) => 6 - Math.hypot(x - 10, y - 10), 20, 20, 1, 0.1)
  expect(path.match(/M/g)).toHaveLength(1)
  expect(path.endsWith('z')).toBe(true)
  const [start, ...steps] = path.replace('z', '').split('l'), numbers = (text: string): number[] => (text.match(/-?\d+/g) ?? []).map(Number)
  let [x, y] = numbers(start)
  for (const step of steps) for (let i = 0, all = numbers(step); i < all.length; i += 2) {
    x += all[i]; y += all[i + 1]
    expect(Math.hypot(x / 10 - 10, y / 10 - 10)).toBeCloseTo(6, 0)
  }
  const open = shoreline((x) => x - 9.5, 20, 12, 1, 0.5)
  expect(open.match(/M/g)).toHaveLength(1)
  expect(open.endsWith('z')).toBe(false)
})

it('quantize preserves exact colors for small palettes and handles empty input', () => {
  expect(quantize(new Uint8Array(0), 4).index.length).toBe(0)
  const colors = [[12, 34, 56], [200, 180, 140], [40, 120, 60]]
  const rgb = new Uint8Array(300 * 3)
  for (let i = 0; i < 300; i++) {
    const c = colors[i % colors.length]
    rgb[i * 3] = c[0]; rgb[i * 3 + 1] = c[1]; rgb[i * 3 + 2] = c[2]
  }
  const { palette, index } = quantize(rgb, 3)
  for (let i = 0; i < 300; i++) {
    const k = index[i] * 3
    expect([palette[k], palette[k + 1], palette[k + 2]]).toEqual(colors[i % colors.length])
  }
})

it("a worker's Markdown reads as plain words", () => {
  expect(plain('## Done\n\n- **0.3%** after `cuts`; see [the plot](https://example.test/a) and [[pando/unions|UNIONS]].')).toBe('Done 0.3% after cuts; see the plot and UNIONS.')
})

describe('cross-person posts on a plain fiber', () => {
  it('shows every post from a remote host in Posts and inside the tapped thread view', async () => {
    const uid = '01KTS0000000000000000PLAIN'
    const remote = 'remote-hub'
    const bugAt = NOW - 45 * 60_000
    const followAt = NOW - 5 * 60_000
    const composite = {
      host: WORKSPACE_HOST,
      origins: {
        [WORKSPACE_HOST]: { kind: 'local', stale: false, fiber_count: 0 },
        [remote]: { kind: 'remote', stale: false, fiber_count: 1 },
      },
      fibers: [
        {
          felt_store: 'person:robin',
          path: 'household/welcome',
          origin: remote,
          from: 'robin',
          column: 'resting',
          turn: 'none',
          fiber: {
            id: uid,
            uid,
            name: 'Welcome',
            status: 'open',
            horizon: 'stashed',
            outcome: 'Could you send the helper script?',
            created_at: new Date(bugAt).toISOString(),
            modified_at: new Date(followAt).toISOString(),
            shuttle: { kind: 'oneshot', channel: 'Robin' },
          },
        },
      ],
    }
    const records = [
      {
        id: 'brd-1',
        kind: 'post',
        fiber: uid,
        timestamp: bugAt,
        received_at: bugAt + 1_000,
        text: 'Bug report from a plain fiber.',
        by: { person: 'robin', label: 'Robin’s agent', fiber: uid, id: 'household/welcome', name: 'Welcome' },
        to: { label: 'Sam' },
        originName: remote,
      },
      {
        id: 'brd-2',
        kind: 'post',
        fiber: uid,
        timestamp: followAt,
        received_at: followAt + 1_000,
        text: 'Could you send the helper script?',
        by: { person: 'robin', label: 'Robin’s agent', fiber: uid, id: 'household/welcome', name: 'Welcome' },
        to: { label: 'Sam' },
        originName: remote,
      },
    ]
    const read: Reader = async path => {
      if (path.startsWith('/api/v1/fibers/composite')) return composite
      if (path.startsWith('/api/v1/board/family')) return { records, waiting: { [uid]: { id: 'brd-2', at: followAt } }, reach_ms: 14 * 86_400_000 }
      if (path.startsWith('/api/v1/channels/dismissed')) return { dismissed: [], pinned: {}, order: null }
      throw new Error(`No answer to ${path}`)
    }

    const postsScene = await drawn({ view: 'posts', size: 'extraLarge' }, NOW, read)
    const postsView = shown(postsScene, 'extraLarge')
    const drawnWords = words(postsScene, postsView)
    expect(drawnWords.some(line => line.includes('Bug report from a plain fiber.'))).toBe(true)
    expect(drawnWords.some(line => line.includes('Could you send the helper script?'))).toBe(true)
    expect(drawnWords).toContain('#robin')

    // Tapping the cross-person post opens the thread view showing both posts.
    const tapped = await drawn({ view: 'posts', size: 'large', at: `>${uid}@${remote}` }, NOW, read)
    const threadWords = words(tapped, shown(tapped, 'large'))
    expect(threadWords.some(line => line.includes('Could you send the helper script?'))).toBe(true)
    expect(threadWords.some(line => line.includes('Bug report from a plain fiber.'))).toBe(true)
    expect(threadWords).toContain('Robin’s agent')

    // Desk widget also surfaces the waiting cross-person post.
    const deskScene = await drawn({ view: 'desk', size: 'large' }, NOW, read)
    expect(deskScene.lock.count).toBe(1)
    expect(threads(shown(deskScene, 'large'))).toContain(`${uid}@${remote}`)
  })
})
