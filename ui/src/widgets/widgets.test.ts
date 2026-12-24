import { describe, expect, it, vi } from 'vitest'
import { addDeskFixtures } from '../../harness/channels-fixtures.js'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { wireTerrain } from '../../harness/map-wire.js'
import { workspaceExample, WORKSPACE_HOST } from '../../harness/workspace-fixtures.js'
import { servedFeed } from '../board/testFixtures.js'
import { seasonOf } from '../map/land/season.js'
import { still } from '../map/land/still.js'
import { shoreline } from './cells.js'
import { scene, type Ask, type Scene, type Tap, type View } from './index.js'
import { FRAMES, plain, type Size } from './scene.js'

const NOW = Date.parse('2026-11-18T10:00:00Z'), NIGHT = Date.parse('2026-11-18T22:00:00Z')
const terrain = wireTerrain(mapTerrainFixture())
// The harness's workspace reads its address; the module itself runs with no page at all.
vi.stubGlobal('location', { search: '' })

/** The daemon, answering from the harness's busy Desk and its map. With `wordy` every post is there a dozen times, long and in Greek. */
function daemon(now: number, wordy = false) {
  const example = workspaceExample(now), channels = addDeskFixtures(example, now), feed = servedFeed(example.feed, now), asked: string[] = []
  if (wordy) channels.board = channels.board.flatMap(record => Array.from({ length: 12 }, (_, k) => ({ ...record, id: `${record.id}-${k}`, timestamp: record.timestamp - k, text: `${k}: ${'κδ, κγ and κκ agree within 5%. '.repeat(20)}` })))
  const read = async (path: string): Promise<unknown> => {
    asked.push(path)
    if (path.startsWith('/api/v1/fibers/composite')) return feed
    if (path.startsWith('/api/v1/board/family')) return { records: channels.board, waiting: channels.waiting, reach_ms: 14 * 86_400_000 }
    if (path.startsWith('/api/v1/channels/dismissed')) return { dismissed: [], pinned: {}, order: null }
    if (path.startsWith('/api/v1/map/terrain')) return terrain
    throw new Error(`No answer to ${path}`)
  }
  return { read, asked }
}
const drawn = (ask: Ask, now = NOW): Promise<Scene> => scene({ zone: 'UTC', now, ...ask }, daemon(now).read)
const words = (view: View): string[] => view.draw.flatMap(op => op[0] === 'text' ? [op[9]] : op[0] === 'caps' ? [op[7]] : op[0] === 'runs' ? op[4].map(run => run[3]) : [])
const bytes = (s: Scene): number => new TextEncoder().encode(JSON.stringify(s)).length
const opened = (view: View): string[] => view.taps.flatMap(tap => tap.open ?? [])
const at = (id: string): string => `${id}@${WORKSPACE_HOST}`

describe('the Desk', () => {
  it('opens on what waits, questions first, each line going to its thread', async () => {
    const s = await drawn({ view: 'desk', size: 'extraLarge' }), view = s.views[s.first]
    expect(s.first).toBe('waiting:0')
    const lines = opened(view), first = words(view)
    expect(lines.slice(0, 2).sort()).toEqual([at('survey'), at('survey/catalogue/shapes/psf')].sort())
    expect(lines).toContain(at('survey/catalogue/shapes/selection'))
    expect(first.some(text => text.startsWith('The second-moment PSF leaves'))).toBe(true)
    expect(s.lock.count).toBe(Object.keys(s.views).filter(name => name.startsWith('waiting:')).flatMap(name => opened(s.views[name])).length)
  })
  it('keeps working threads under their family, and a close under review', async () => {
    const s = await drawn({ view: 'desk', size: 'extraLarge' }), of = (folio: string): string[] => Object.keys(s.views).filter(name => name.startsWith(`${folio}:`)).flatMap(name => opened(s.views[name]))
    const working = of('working')
    expect(working.indexOf(at('kinematic/rotation'))).toBeGreaterThan(working.indexOf(at('kinematic')))
    expect(of('review')).toContain(at('paper'))
  })
})

describe('Posts', () => {
  it('reads newest first, in plain words, with every post opening its thread', async () => {
    const s = await drawn({ view: 'posts', size: 'extraLarge' }), view = s.views[s.first]
    expect(opened(view).slice(0, 2)).toEqual([at('survey'), at('survey/catalogue/shapes/selection')])
    expect(words(view)).toContain('The selection bias is 0.3% after the new cuts; the plot is in the folder. Nothing to decide.')
  })
})

describe('the Fleet Map', () => {
  it('goes closer to a land, whose own threads then open', async () => {
    const far = await drawn({ view: 'map', size: 'extraLarge' }), lands = new Set(far.views[far.first].taps.flatMap(tap => tap.to && !far.views[tap.to] ? tap.to : []))
    expect(lands.size).toBeGreaterThan(1)
    const seen = new Set<string>()
    for (const land of lands) {
      const near = await drawn({ view: 'map', size: 'extraLarge', at: land }), view = near.views[near.first]
      expect(near.first).toBe(land)
      expect(view.taps.some(tap => tap.to === 'world#0')).toBe(true)
      for (const name of Object.keys(near.views)) for (const thread of opened(near.views[name])) seen.add(thread)
    }
    const live = mapTerrainFixture().cities.filter(city => city.state === 'working' || city.state === 'ask').map(city => city.uid)
    expect(live.length).toBeGreaterThan(0)
    expect(live.filter(uid => ![...seen].some(thread => thread.startsWith(`${uid}@`)))).toEqual([])
  })
  it('asks for the terrain, and shows the same world while it stands', async () => {
    const { read, asked } = daemon(NOW), draw = (): Promise<Scene> => scene({ view: 'map', size: 'large', zone: 'UTC', now: NOW }, read)
    expect((await draw()).grounds).toEqual((await draw()).grounds)
    expect(asked.filter(path => path.includes('terrain'))).toHaveLength(2)
  })
})

describe('every scene', () => {
  const crosses = (a: Tap, b: Tap): boolean => a.x < b.x + b.w - 0.2 && b.x < a.x + a.w - 0.2 && a.y < b.y + b.h - 0.2 && b.y < a.y + a.h - 0.2
  it.each((['desk', 'posts', 'map'] as const).flatMap(view => (Object.keys(FRAMES) as Size[]).map(size => [view, size] as const)))('%s in %s fits a phone, by day and by night', async (view, size) => {
    const { w, h } = FRAMES[size]
    for (const now of [NOW, NIGHT]) {
      const s = await drawn({ view, size }, now)
      expect(bytes(s)).toBeLessThanOrEqual(56_000)
      expect(s.views[s.first]).toBeDefined()
      expect(s.size).toBe(size)
      for (const [name, { taps, over, draw }] of Object.entries(s.views)) {
        if (over) expect(s.grounds[over], `${name} stands on ${over}`).toBeDefined()
        expect(draw.length).toBeGreaterThan(0)
        for (const tap of taps) {
          expect(tap.x >= 7.9 && tap.y >= 7.9 && tap.x + tap.w <= w - 7.9 && tap.y + tap.h <= h - 7.9, `${name} ${JSON.stringify(tap)} lies in the frame, clear of its edge`).toBe(true)
          expect(tap.h, `${name} ${JSON.stringify(tap)} is high enough for a finger`).toBeGreaterThanOrEqual(32)
          expect([tap.to, tap.open].filter(Boolean)).toHaveLength(1)
        }
        taps.forEach((a, i) => taps.slice(i + 1).forEach(b => expect(crosses(a, b), `${name}: ${JSON.stringify(a)} and ${JSON.stringify(b)} share no ground`).toBe(false)))
        // A tap that shows another view finds it here, or names a land to ask for.
        if (view !== 'map') for (const tap of taps) if (tap.to) expect(s.views[tap.to]).toBeDefined()
      }
    }
  })
})

it('a crowded scene leaves out its last pages to fit a phone, and draws one when a tap asks for it', async () => {
  const { read } = daemon(NOW, true), ask = (at?: string): Promise<Scene> => scene({ view: 'posts', size: 'extraLarge', zone: 'UTC', now: NOW, at }, read)
  const s = await ask(), named = Object.values(s.views).flatMap(view => view.taps.flatMap(tap => tap.to ?? [])), gone = [...new Set(named)].filter(name => !s.views[name])
  expect(bytes(s)).toBeLessThanOrEqual(56_000)
  expect(gone.length).toBeGreaterThan(0)
  for (const name of gone) {
    const far = await ask(name)
    expect(far.first).toBe(name)
    expect(opened(far.views[name]).length).toBeGreaterThan(0)
    expect(bytes(far)).toBeLessThanOrEqual(56_000)
  }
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
