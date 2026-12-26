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

/** The daemon, answering from the harness's busy Desk and its map. When `wordy` every post is there a dozen times, long and in Greek; when `quiet` only two threads wait. */
function daemon(now: number, mood?: 'wordy' | 'quiet') {
  const example = workspaceExample(now), channels = addDeskFixtures(example, now), feed = servedFeed(example.feed, now), asked: string[] = []
  if (mood === 'wordy') channels.board = channels.board.flatMap(record => Array.from({ length: 12 }, (_, k) => ({ ...record, id: `${record.id}-${k}`, timestamp: record.timestamp - k, text: `${k}: ${'κδ, κγ and κκ agree within 5%. '.repeat(20)}` })))
  const read = async (path: string): Promise<unknown> => {
    asked.push(path)
    if (path.startsWith('/api/v1/fibers/composite')) return feed
    if (path.startsWith('/api/v1/board/family')) return { records: channels.board, waiting: mood === 'quiet' ? Object.fromEntries(Object.entries(channels.waiting).slice(0, 2)) : channels.waiting, reach_ms: 14 * 86_400_000 }
    if (path.startsWith('/api/v1/channels/dismissed')) return { dismissed: [], pinned: {}, order: null }
    if (path.startsWith('/api/v1/map/terrain')) return terrain
    throw new Error(`No answer to ${path}`)
  }
  return { read, asked }
}
type Reader = ReturnType<typeof daemon>['read']
const drawn = (ask: Ask, now = NOW, read: Reader = daemon(now).read): Promise<Scene> => scene({ zone: 'UTC', now, ...ask }, read)
/** Where each size of a phone stands, as the phone says it. */
const standing = (at: Partial<Record<Size, string>>): string => JSON.stringify({ small: '', medium: '', large: '', extraLarge: '', ...at })
const bytes = (s: Scene): number => new TextEncoder().encode(JSON.stringify(s)).length

/** What a view draws, with the page of its list that is on show. */
function painted(s: Scene, view: View): Op[] {
  const flat = (ops: readonly Op[]): Op[] => ops.flatMap(op => op[0] === 'use' ? flat(s.parts[op[4]]) : [op])
  return [view.under, view.roll?.pages[1] ?? ''].filter(Boolean).flatMap(part => flat(s.parts[part])).concat(flat(view.over))
}
const words = (s: Scene, view: View): string[] => painted(s, view).flatMap(op => op[0] === 'text' ? [op[9]] : op[0] === 'caps' ? [op[7]] : op[0] === 'runs' ? op[4].map(run => run[3]) : [])
/** The lowest line of words a part draws, from its top. */
const lowest = (s: Scene, part: string): number => Math.max(0, ...s.parts[part].map(op => op[0] === 'use' ? op[2] + op[3] * lowest(s, op[4]) : op[0] === 'text' ? op[2] + (op[4] - 1) * op[7] : op[0] === 'runs' ? op[2] : 0))
const led = (view: View, does: Tap[0]): string[] => view.taps.filter(tap => tap[0] === does).map(tap => tap[5])
const at = (id: string): string => `${id}@${WORKSPACE_HOST}`

/** Every page of the list that `ask` opens on, turned with a finger from the top: from what the phone holds, else asked for. */
async function scrolled(ask: Ask & { size: Size }, read: Reader = daemon(NOW).read): Promise<Array<{ name: string; view: View; held: boolean }>> {
  let s = await drawn(ask, NOW, read), name = s.sizes[ask.size]!.first, held = true
  const out: Array<{ name: string; view: View; held: boolean }> = []
  for (;;) {
    const view = s.sizes[ask.size]!.views[name]
    out.push({ name, view, held })
    if (view.roll) expect(lowest(s, view.roll.pages[1]), `${ask.size} ${name} says nothing under what a phone draws of a page`).toBeLessThanOrEqual(view.roll.step)
    const next = name.replace(/\d+$/, page => String(Number(page) + 1))
    if (!led(view, 'to').includes(next)) return out
    held = next in s.sizes[ask.size]!.views
    if (!held) s = await drawn({ ...ask, at: standing({ [ask.size]: next }) }, NOW, read)
    name = next
  }
}

describe('the Desk', () => {
  it('opens on what waits, questions first, each line going to its thread', async () => {
    const s = await drawn({ view: 'desk', size: 'extraLarge' }), { first, views } = s.sizes.extraLarge!, view = views[first]
    expect(first).toBe('waiting#0')
    expect(led(view, 'open').slice(0, 2).sort()).toEqual([at('survey'), at('survey/catalogue/shapes/psf')].sort())
    expect(words(s, view).some(text => text.startsWith('The second-moment PSF leaves'))).toBe(true)
    const all = (await scrolled({ view: 'desk', size: 'extraLarge' })).flatMap(({ view }) => led(view, 'open'))
    expect(all).toContain(at('survey/catalogue/shapes/selection'))
    expect(s.lock).toMatchObject({ count: all.length, word: 'waiting' })
  })
  it('keeps working threads under their family, and a close under review', async () => {
    const of = async (folio: string): Promise<string[]> => (await scrolled({ view: 'desk', size: 'extraLarge', at: `${folio}#0` })).flatMap(({ view }) => led(view, 'open')), working = await of('working')
    expect(working.indexOf(at('kinematic/rotation'))).toBeGreaterThan(working.indexOf(at('kinematic')))
    expect(await of('review')).toContain(at('paper'))
  })
  it.each([['waiting', 'working', 'quiet'], ['working', 'review', undefined]] as const)('begins the next folio under the last line of %s, and counts as the Lock Screen does', async (folio, next, mood) => {
    const { read } = daemon(NOW, mood), of = async (list: string): Promise<string[]> => (await scrolled({ view: 'desk', size: 'extraLarge', at: `${list}#0` }, read)).flatMap(({ view }) => led(view, 'open'))
    const lines = await of(folio), count = Number(new RegExp(`(\\d+) ${folio}`).exec((await drawn({ view: 'desk', size: 'small' }, NOW, read)).lock.line)?.[1])
    expect(lines.length).toBeGreaterThan(count)
    expect(lines.slice(count)).toEqual((await of(next)).slice(0, lines.length - count))
  })
})

describe('Posts', () => {
  it('reads newest first, in plain words, with every post opening its thread', async () => {
    const s = await drawn({ view: 'posts', size: 'extraLarge' }), { first, views } = s.sizes.extraLarge!
    expect(led(views[first], 'open').slice(0, 2)).toEqual([at('survey'), at('survey/catalogue/shapes/selection')])
    expect(words(s, views[first])).toContain('The selection bias is 0.3% after the new cuts; the plot is in the folder. Nothing to decide.')
    expect(s.lock.side).toBeLessThan(NOW)
    expect(s.lock.line).toBe(`${s.lock.head} and ${s.lock.count - 1} more`)
  })
  it.each(PHONE)('scrolls from the newest post to the last, each shown once: %s', async size => {
    const { read } = daemon(NOW, 'wordy'), pages = await scrolled({ view: 'posts', size }, read), all = pages.flatMap(({ view }) => led(view, 'open'))
    const widest = (await scrolled({ view: 'posts', size: 'extraLarge' }, read)).flatMap(({ view }) => led(view, 'open'))
    expect(all).toEqual(widest)
    // Some turns are the phone's own, and the rest it asks for.
    expect(new Set(pages.slice(1).map(({ held }) => held)).size).toBe(2)
    for (const { name, view } of pages.slice(1)) expect(led(view, 'to')).toContain(name.replace(/\d+$/, page => String(Number(page) - 1)))
  })
  it('rolls: the page after lies ready under the one on show, and is the next one a turn shows', async () => {
    const s = await drawn({ view: 'posts', size: 'large' }, NOW, daemon(NOW, 'wordy').read), { views } = s.sizes.large!
    const [here, next] = [views['all#0'].roll!, views['all#1'].roll!]
    expect([here.at, next.at]).toEqual([0, 1])
    expect(here.pages[0]).toBe('')
    expect([here.pages[1], here.pages[2]]).toEqual([next.pages[0], next.pages[1]])
    expect(next.step).toBe(here.step)
    // The rows to come show at the window's foot, and no further than the window goes.
    expect(here.peek).toBeGreaterThan(24)
    expect(here.step + here.peek).toBeLessThanOrEqual(here.h)
  })
})

describe('the Fleet Map', () => {
  it('goes closer to a land, whose own threads then open', async () => {
    const far = (await drawn({ view: 'map', size: 'extraLarge' })).sizes.extraLarge!, lands = new Set(led(far.views[far.first], 'to').filter(place => !place.startsWith('world')))
    expect(lands.size).toBeGreaterThan(1)
    const seen = new Set<string>()
    for (const land of lands) for (const { name, view } of await scrolled({ view: 'map', size: 'extraLarge', at: land })) {
      expect(name.startsWith(land.replace(/0$/, ''))).toBe(true)
      expect(led(view, 'to')).toContain('world#0')
      for (const thread of led(view, 'open')) seen.add(thread)
    }
    const live = mapTerrainFixture().cities.filter(city => city.state === 'working' || city.state === 'ask').map(city => city.uid)
    expect(live.length).toBeGreaterThan(0)
    expect(live.filter(uid => ![...seen].some(thread => thread.startsWith(`${uid}@`)))).toEqual([])
  })
  it('draws a land once for every size', async () => {
    const s = await drawn({ view: 'map', size: 'large', at: standing({}) }), lands = Object.values(s.parts).filter(ops => ops.some(op => op[0] === 'cells'))
    expect(lands).toHaveLength(1)
    for (const size of PHONE) expect(painted(s, s.sizes[size]!.views[s.sizes[size]!.first]).filter(op => op[0] === 'cells')).toHaveLength(1)
  })
  it('asks for the terrain, and shows the same world while it stands', async () => {
    const { read, asked } = daemon(NOW), draw = (): Promise<Scene> => drawn({ view: 'map', size: 'large' }, NOW, read)
    expect((await draw()).parts).toEqual((await draw()).parts)
    expect(asked.filter(path => path.includes('terrain'))).toHaveLength(2)
  })
})

describe('one answer', () => {
  it.each(['desk', 'posts', 'map'] as const)('holds every size a phone shows, whichever asks, each where it stands: %s', async view => {
    const { read } = daemon(NOW), top = await drawn({ view, size: 'large' }, NOW, read), places = Object.keys(top.sizes.large!.views).filter(name => name !== top.sizes.large!.first), place = places[0]
    for (const size of PHONE) {
      const s = await drawn({ view, size, at: standing({ large: place }) }, NOW, read)
      expect(Object.keys(s.sizes).sort()).toEqual([...PHONE].sort())
      expect(s.sizes.large!.first).toBe(place)
      for (const other of ['small', 'medium', 'extraLarge'] as const) expect(s.sizes[other]!.first).toBe(top.sizes[other]!.first)
    }
  })
  it('draws the wide frame for an iPad alone', async () => {
    expect((await drawn({ view: 'desk', size: 'small' })).sizes.extraWide).toBeUndefined()
    for (const ask of [{ size: 'extraWide' }, { size: 'small', at: '{"small":"","extraWide":""}' }]) expect((await drawn({ view: 'desk', ...ask })).sizes.extraWide).toBeDefined()
  })
  it('opens at home where a place is gone, and where the lands of every size together would be too much', async () => {
    const { read } = daemon(NOW), far = (await drawn({ view: 'map', size: 'extraLarge' }, NOW, read)).sizes.extraLarge!, lands = [...new Set(led(far.views[far.first], 'to').filter(place => !place.startsWith('world')))]
    for (const [i, land] of lands.entries()) {
      const next = (k: number): string => lands[(i + k) % lands.length], s = await drawn({ view: 'map', size: 'large', at: standing({ medium: next(1), large: land, extraLarge: next(2) }) }, NOW, read)
      expect(s.sizes.large!.first).toBe(land)
      for (const size of PHONE) expect(s.sizes[size]?.views[s.sizes[size]!.first], `${size} beside ${land}`).toBeDefined()
      expect(bytes(s)).toBeLessThanOrEqual(ROOM)
    }
    expect((await drawn({ view: 'posts', size: 'large', at: 'channel:gone#3' })).sizes.large!.first).toBe('all#0')
    expect((await drawn({ view: 'desk', size: 'large', at: 'waiting#99' })).sizes.large!.first).toMatch(/^waiting#\d$/)
  })
  it('leaves out the farthest pages to fit a phone', async () => {
    const { read } = daemon(NOW, 'wordy')
    for (const place of ['', 'all#5']) {
      const s = await drawn({ view: 'posts', size: 'extraLarge', at: standing({ extraLarge: place }) }, NOW, read), held = Object.keys(s.sizes.extraLarge!.views), at = Number(s.sizes.extraLarge!.first.split('#')[1])
      expect(bytes(s)).toBeLessThanOrEqual(ROOM)
      expect(bytes(s)).toBeGreaterThan(ROOM * 0.9)
      expect(held).toContain(`all#${at + 1}`)
      expect(held).not.toContain('all#30')
    }
  })
})

describe('every scene', () => {
  const crosses = (a: Tap, b: Tap): boolean => a[1] < b[1] + b[3] - 0.2 && b[1] < a[1] + a[3] - 0.2 && a[2] < b[2] + b[4] - 0.2 && b[2] < a[2] + a[4] - 0.2
  it.each((['desk', 'posts', 'map'] as const).flatMap(view => [NOW, NIGHT].map(now => [view, now === NOW ? 'day' : 'night', now] as const)))('%s fits a phone and a finger in every size by %s', async (view, _, now) => {
    const s = await drawn({ view, size: 'extraWide', at: standing({ extraWide: '' }) }, now)
    expect(bytes(s)).toBeLessThanOrEqual(ROOM)
    expect(Object.keys(s.sizes).sort()).toEqual(Object.keys(FRAMES).sort())
    const used = new Set<string>(), use = (ops: readonly Op[]): void => { for (const op of ops) if (op[0] === 'use') { expect(s.parts[op[4]]).toBeDefined(); used.add(op[4]); use(s.parts[op[4]]) } }
    for (const [size, { first, views }] of Object.entries(s.sizes)) {
      const { w, h } = FRAMES[size as Size]
      expect(views[first]).toBeDefined()
      for (const [name, view] of Object.entries(views)) {
        for (const part of [view.under, ...(view.roll?.pages ?? [])]) if (part) { expect(s.parts[part], `${size} ${name} has its part ${part}`).toBeDefined(); used.add(part); use(s.parts[part]) }
        use(view.over)
        expect(words(s, view).length).toBeGreaterThan(0)
        for (const [does, x, y, wide, high, where] of view.taps) {
          expect(x >= 7.9 && y >= 7.9 && x + wide <= w - 7.9 && y + high <= h - 7.9, `${size} ${name}: ${does} ${where} at ${x}, ${y}, ${wide} by ${high} lies in the frame, clear of its edge`).toBe(true)
          expect(high, `${size} ${name}: ${does} ${where} is high enough for a finger`).toBeGreaterThanOrEqual(32)
        }
        view.taps.forEach((a, i) => view.taps.slice(i + 1).forEach(b => expect(crosses(a, b), `${size} ${name}: ${a} and ${b} share no ground`).toBe(false)))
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
