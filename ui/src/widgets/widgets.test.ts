import { describe, expect, it, vi } from 'vitest'
import { addDeskFixtures } from '../../harness/channels-fixtures.js'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { wireTerrain } from '../../harness/map-wire.js'
import { workspaceExample, WORKSPACE_HOST } from '../../harness/workspace-fixtures.js'
import { servedFeed } from '../board/testFixtures.js'
import { seasonOf } from '../map/land/season.js'
import { still } from '../map/land/still.js'
import { shoreline } from './cells.js'
import { scene, type Ask, type Op, type Scene, type Tap, type View } from './index.js'
import { FRAMES, plain, type Size } from './scene.js'

const NOW = Date.parse('2026-11-18T10:00:00Z'), NIGHT = Date.parse('2026-11-18T22:00:00Z'), ROOM = 58_000
const PHONE = ['small', 'medium', 'large', 'extraLarge'] as const
const terrain = wireTerrain(mapTerrainFixture())
// The harness's workspace reads its address; the module itself runs with no page at all.
vi.stubGlobal('location', { search: '' })

interface Row { turn?: string; fiber: { uid?: string; shuttle?: { ask?: unknown; thread_parent?: { uid: string } } } }
/** The daemon, answering from the harness's busy Desk and its map. When `wordy` every post is there a dozen times, long and in Greek; when `quiet` only two threads wait. */
function daemon(now: number, mood?: 'wordy' | 'quiet') {
  const example = workspaceExample(now), channels = addDeskFixtures(example, now), feed = servedFeed(example.feed, now), rows = feed.fibers as unknown as Row[], asked: string[] = []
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
    throw new Error(`No answer to ${path}`)
  }
  return { read, asked, rows }
}
type Reader = ReturnType<typeof daemon>['read']
const drawn = (ask: Ask, now = NOW, read: Reader = daemon(now).read): Promise<Scene> => scene({ zone: 'UTC', now, ...ask }, read)
const bytes = (s: Scene): number => new TextEncoder().encode(JSON.stringify(s)).length

/** What a view draws, its parts laid out. */
function painted(s: Scene, view: View): Op[] {
  const flat = (ops: readonly Op[]): Op[] => ops.flatMap(op => op[0] === 'use' ? flat(s.parts[op[4]]) : [op])
  return flat([...view.draw, ...view.fresh])
}
const words = (s: Scene, view: View): string[] => painted(s, view).flatMap(op => op[0] === 'text' ? [op[9]] : op[0] === 'caps' ? [op[7]] : op[0] === 'runs' ? op[4].map(run => run[3]) : [])
const PAGES = ['desk', 'map', 'channels']
/** The threads a view leads to, top to bottom. */
const threads = (view: View): string[] => view.taps.filter(tap => tap[0] === 'open' && !PAGES.includes(tap[5])).sort((a, b) => a[2] - b[2]).map(tap => tap[5])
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
    expect(s.lock.side).toBeLessThan(NOW)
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
    const { read, asked } = daemon(NOW), draw = (): Promise<Scene> => drawn({ view: 'map', size: 'large' }, NOW, read)
    expect((await draw()).parts).toEqual((await draw()).parts)
    expect(asked.filter(path => path.includes('terrain'))).toHaveLength(2)
  })
})

describe('one answer', () => {
  it.each(['desk', 'posts', 'map'] as const)('holds every size a phone shows, whichever asks: %s', async view => {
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
  it.each((['desk', 'posts', 'map'] as const).flatMap(view => [NOW, NIGHT].map(now => [view, now === NOW ? 'day' : 'night', now] as const)))('%s fits a phone and a finger in every size by %s', async (about, _, now) => {
    const s = await drawn({ view: about, size: 'extraWide' }, now)
    expect(bytes(s)).toBeLessThanOrEqual(ROOM)
    expect(Object.keys(s.sizes).sort()).toEqual(Object.keys(FRAMES).sort())
    const used = new Set<string>(), use = (ops: readonly Op[]): void => { for (const op of ops) if (op[0] === 'use') { expect(s.parts[op[4]]).toBeDefined(); used.add(op[4]); use(s.parts[op[4]]) } }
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
        expect(view.taps.map(tap => tap[5])).toContain({ desk: 'desk', posts: 'channels', map: 'map' }[about])
      }
    }
    expect(Object.keys(s.parts).filter(part => !used.has(part))).toEqual([])
    for (const said of [s.lock.word, s.lock.head, s.lock.body, s.lock.line]) expect(said).not.toBe('')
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
})

it("a worker's Markdown reads as plain words", () => {
  expect(plain('## Done\n\n- **0.3%** after `cuts`; see [the plot](https://example.test/a) and [[pando/unions|UNIONS]].')).toBe('Done 0.3% after cuts; see the plot and UNIONS.')
})
