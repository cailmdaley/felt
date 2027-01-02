// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { layTube } from '../tube.js'
import { ChannelsView } from './ChannelsView.js'
import { CARD_PX, foldPx } from '../elements/filePreview.js'
import type { ViewContext } from './ViewRegistry.js'
import { BoardFeed, type BoardRecord } from '../boardFeed.js'
import type { SentFile } from '../sentFiles.js'
import { card, response, settle } from '../testFixtures.js'
import { Dock, type ConsoleOptions } from '../workspace/Dock.js'

vi.mock('../tube.js', async original => {
  const tube = await original<typeof import('../tube.js')>()
  return { ...tube, layTube: vi.fn(tube.layTube) }
})

const views: ChannelsView[] = []
afterEach(() => { views.forEach(view => view.unmount()); views.length = 0; document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks(); tapestryOf = async () => undefined })
/** Each constitution's tapestry, as the workspace finds it. */
let tapestryOf = async (_card: { uid?: string }): Promise<unknown> => undefined

const minute = 60_000, day = 86_400_000
const at = (minutes: number): string => new Date(Date.now() - minutes * minute).toISOString()
const working = (minutes: number) => ({ status: 'active' as const, workerState: 'running' as const, runtimePhase: 'working' as const, shuttleKind: 'oneshot' as const, sessionUuid: 'session', lastActivityAt: Date.now() - minutes * minute })
const idle = (minutes: number) => ({ status: 'active' as const, workerState: 'running' as const, runtimePhase: 'waiting' as const, shuttleKind: 'oneshot' as const, sessionUuid: 'session', lastActivityAt: Date.now() - minutes * minute })
// cmbx: a seated chair, an expert that sent a plot, one asking, one at work saying nothing.
const chair = card({ id: 'cmbx', uid: 'C', name: 'cmbx chair', shuttleChannel: 'cmbx', shuttleSeat: true, shuttleProjectDir: '/p', ...idle(5) })
const tsz = card({ id: 'cmbx/tsz', uid: 'T', name: 'κ × tSZ', orchestrator: 'C', ...working(2) })
const mask = card({ id: 'cmbx/mask', uid: 'M', name: 'Cluster mask', orchestrator: 'C', shuttleKind: 'oneshot', status: 'active', ask: { text: 'Mask at **5σ** or 3σ?', at: at(20) } })
const beam = card({ id: 'cmbx/beam', uid: 'B', name: 'Beam window', orchestrator: 'C', ...working(1) })
// A constitution asking in a channel of its own; a quiet one idle for weeks.
const van = card({ id: 'van', uid: 'R', name: 'Moving house', shuttleChannel: 'van', status: 'active', ask: { text: 'Which van?', at: at(30) } })
const notes = card({ id: 'notes', uid: 'N', name: 'Old notes', shuttleChannel: 'notes', status: 'open', modifiedAt: new Date(Date.now() - 20 * day).toISOString() })
const record = (over: Partial<BoardRecord> & Pick<BoardRecord, 'id' | 'kind' | 'fiber'>, minutes: number): BoardRecord => ({ by: { fiber: over.fiber }, timestamp: Date.now() - minutes * minute, originName: 'local', ...over })
const BOARD: Record<string, BoardRecord[]> = {
  C: [
    record({ id: 'b1', kind: 'post', fiber: 'T', text: 'κ×tSZ is measured to 9σ.' }, 30),
    record({ id: 'brd-human-b2', kind: 'human', fiber: 'T', by: { label: 'human' }, text: 'Show the nulls too?' }, 25),
    record({ id: 'b3', kind: 'asked', fiber: 'M', to: { fiber: 'C' }, text: 'Mask at **5σ** or 3σ?' }, 20),
    record({ id: 'b4', kind: 'handed_off', fiber: 'B' }, 3),
  ],
}
const SENT: SentFile[] = [
  { fullPath: '/w/tsz/spectrum.svg', basename: 'spectrum.svg', uid: 'T', host: 'local', timestamp: Date.now() - 15 * minute, caption: 'The spectrum at 9σ.' },
  { fullPath: '/w/tsz/deck.html', basename: 'deck.html', uid: 'T', host: 'local', timestamp: Date.now() - 14 * minute },
  { fullPath: '/w/tsz/nulls.md', basename: 'nulls.md', uid: 'T', host: 'local', timestamp: Date.now() - 14 * minute },
]

/** A daemon that answers the Channels view's reads, records its writes, keeps what it is told is read (every channel, unless `kept.read` says), and fails the writes `fail` names. */
function daemon(fail: string[] = [], stored = new Map<string, string>(), pinned: Record<string, number> = {}, kept: { dismissed?: string[]; order?: { keys: string[]; at: number }; board?: Record<string, BoardRecord[]>; waiting?: Record<string, { id: string; at: number }>; read?: Record<string, { here?: number; elsewhere?: number }> } = {}) {
  const posts: Array<[string, Record<string, unknown>]> = [], families: string[] = []
  const read: Record<string, { here?: number; elsewhere?: number }> = kept.read ?? Object.fromEntries([...['cmbx', 'van', 'notes', 'science', ...Array.from({ length: 6 }, (_, n) => `quiet${n}`)].map(name => `channel:${name}`), 'misc'].map(key => [key, { here: Date.now() }]))
  vi.stubGlobal('localStorage', { get length() { return stored.size }, key: (at: number) => [...stored.keys()][at] ?? null, removeItem: (key: string) => stored.delete(key), getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push([url, JSON.parse(String(init.body))])
      if (fail.some(path => url.endsWith(path))) return new Response('{"error":"disk full"}', { status: 422 })
      for (const key of (JSON.parse(String(init.body)).keys ?? []) as string[]) {
        const [, verb, what, at] = /^(read|unread):(.+):(\d+)$/.exec(key) ?? []
        if (verb === 'read') read[what] = { ...read[what], here: Math.max(Number(at), read[what]?.here ?? 0) }
        if (verb === 'unread') delete read[what]
      }
      return new Response('{"ok":true}')
    }
    if (url.includes('/channels/dismissed')) return new Response(JSON.stringify({ dismissed: kept.dismissed ?? [], pinned, order: kept.order ?? null, reach_ms: 14 * day }))
    if (url.includes('/board/family')) {
      const params = new URL(url, 'http://test').searchParams
      families.push(params.get('fiber')!)
      return new Response(JSON.stringify({ family: { uid: params.get('fiber') }, records: ((kept.board ?? BOARD)[params.get('fiber')!] ?? []).filter(each => each.timestamp >= Number(params.get('since_ms'))), reach_ms: 14 * day, waiting: kept.waiting ?? {}, read }))
    }
    return new Response('{}')
  }))
  return { posts, stored, families, read }
}
const board = (inFlight: ReturnType<typeof card>[]) => response({ now: { drafts: [], inFlight, awaitingReview: [] } })
const sentDoc = (uid: string, path: string, minutes: number, fiber = card({ id: uid, uid, name: uid })) =>
  ({ card: fiber, receipt: { uid, key: `host:${path}`, owner: 'host', host: 'host', fullPath: path, basename: path.split('/').at(-1)!, timestamp: Date.now() - minutes * minute } })
const library = [sentDoc('old', '/notes/old/lensing-notes.md', 600, card({ id: 'old', uid: 'old', name: 'Lensing notes' }))]
async function mount(inFlight = [chair, tsz, mask, beam, van, notes], view = new ChannelsView(), sent: SentFile[] = SENT, launches: Record<string, number[]> = { T: [Date.now() - 40 * minute] }) {
  const openFromDesk = vi.fn(), openPage = vi.fn(), requestRefresh = vi.fn()
  const workspace = {
    openFromDesk, openPage, isActive: false,
    console: (options: ConsoleOptions) => new Dock('', requestRefresh, undefined, undefined, options),
    library: { subscribe: () => () => {}, cancelOpen: vi.fn(), documents: () => library },
    board: new BoardFeed(''), said: () => undefined, followFind: vi.fn(), dock: { openConversation: vi.fn(() => true) },
    feeds: { marks: (each: { uid?: string }) => ({ launches: launches[each.uid!] ?? [], commits: [] }), reach: () => 14 * day, files: () => [], lead: (each: { uid?: string }) => tapestryOf(each), refresh: () => {} },
  }
  const sends = { files: sent, subscribe: () => () => {}, refresh: async () => {} }
  const ctx = { cards: [], response: board(inFlight), shuttleBase: '', workspace, sends, requestRefresh, openCard: vi.fn() } as unknown as ViewContext
  const host = document.createElement('div'); document.body.append(host)
  views.push(view); view.mount(host, ctx)
  await settle(); await settle(); await settle()
  return { view, ctx, host, openFromDesk, openPage }
}
const rail = (host: HTMLElement) => [...host.querySelectorAll('.kbn-ch-pick-name')].map(el => el.textContent)
const shown = (host: HTMLElement) => host.querySelector('.kbn-ch-name')?.textContent
/** The stream as drawn: each item's slug, kind and whether it waits; each station's slug and what it marks. */
const stream = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.kbn-ch-stream > li[data-slug]')].map(el => el.dataset.what
  ? [el.dataset.slug, el.dataset.what]
  : [el.dataset.slug, el.dataset.kind, el.hasAttribute('data-waiting')])
const item = (host: HTMLElement, who: string, kind?: string) =>
  [...host.querySelectorAll<HTMLElement>('.kbn-ch-item')].find(el => el.dataset.slug === who && (!kind || el.dataset.kind === kind))!

/** What was read by sight is written once the reading pauses. */
const written = () => new Promise(resolve => setTimeout(resolve, 1600))
/** The rail settles: a trackpad's pause, then its motion's frames. */
const settled = () => new Promise(resolve => setTimeout(resolve, 600))
/** A finger drawn sideways across `on` from x `from` to `to`, let go, and the rail settled. */
async function swipe(on: Element, from: number, to: number): Promise<void> {
  const at = (x: number, y: number) => [{ clientX: x, clientY: y }]
  on.dispatchEvent(Object.assign(new Event('touchstart', { bubbles: true }), { touches: at(from, 300) }))
  for (let step = 1; step <= 4; step++) on.dispatchEvent(Object.assign(new Event('touchmove', { bubbles: true }), { touches: at(from + (to - from) * step / 4, 300 + step) }))
  on.dispatchEvent(Object.assign(new Event('touchend', { bubbles: true }), { changedTouches: at(to, 304) }))
  await settled()
}

it('lists the recent channels, the newest wait first, and reads a channel as what was addressed to the human with its threads\' lines between', async () => {
  const { families } = daemon()
  const { view, host } = await mount()
  expect(rail(host)).toStrictEqual(['cmbx', 'van'])
  expect(host.querySelector('[data-channel="channel:cmbx"]')!.hasAttribute('data-waiting')).toBe(true)
  expect(families).toContain('C')
  expect(shown(host)).toBe('cmbx')
  // Human's own lines stay out; internal posts render calm, the expert's files are one item on its line, the beam's hand-off is a tick, and the mask's open ask floats to the foot.
  expect(stream(host)).toStrictEqual([['tsz', 'start'], ['tsz', 'post', false], ['tsz', 'file', false], ['beam', 'tick'], ['mask', 'ask', true]])
  expect(host.querySelector('.kbn-ch-asks-sep')?.textContent).toBe('Open question')
  expect(item(host, 'mask').querySelector('.kbn-ch-item-text strong')?.textContent).toBe('5σ')
  expect(item(host, 'mask').querySelector('.kbn-ch-kind')?.textContent).toBe('asks')
  // Its files are previews in one sideways row below its words, every kind of file alike.
  const files = item(host, 'tsz', 'file').querySelectorAll('.kbn-ch-previews .uf-row > .uf-card')
  expect([[...files].map(file => file.getAttribute('aria-label')), item(host, 'tsz', 'file').querySelector('.kbn-ch-previews .uf')!.hasAttribute('data-several')]).toStrictEqual([['Open spectrum.svg', 'Open deck.html', 'Open nulls.md'], true])
  expect(item(host, 'tsz', 'file').querySelector('.kbn-ch-item-text')?.textContent?.trim()).toBe('The spectrum at 9σ.')
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'j' }))).toBe(true)
  expect(shown(host)).toBe('van')
  expect(stream(host)).toStrictEqual([['van', 'ask', true]])
})

it('clicking an item opens its constitution\'s view, a file opens in the reader', async () => {
  daemon()
  const { view, ctx, host, openFromDesk, openPage } = await mount()
  view.keydown(new KeyboardEvent('keydown', { key: 'j' }))
  view.keydown(new KeyboardEvent('keydown', { key: 'k' }))
  host.querySelector<HTMLButtonElement>('[data-channel="channel:van"]')!.click()
  host.querySelector<HTMLButtonElement>('[data-channel="channel:cmbx"]')!.click()
  view.refresh(ctx); await settle()
  window.dispatchEvent(new Event('focus'))
  item(host, 'mask').querySelector<HTMLElement>('.kbn-ch-item-text')!.click()
  expect(openFromDesk).toHaveBeenLastCalledWith(mask)
  // A preview opens its file in the reader.
  item(host, 'tsz', 'file').querySelector<HTMLButtonElement>('.uf-card')!.click()
  expect(openPage).toHaveBeenLastCalledWith(tsz, 'local:/w/tsz/spectrum.svg')
  expect(host.querySelector('.kbn-ch-previews .uf[data-unfolded]')).toBeNull()
  // The chair's pages in the head open there too.
  host.querySelector<HTMLButtonElement>('.kbn-ch-pages [data-part="constitution"]')!.click()
  expect(openPage).toHaveBeenLastCalledWith(chair, expect.stringContaining('C'))
  // A line, its start's slug and its tick open that thread's view, as an item does.
  const ticked = host.querySelector<HTMLElement>('.kbn-ch-stream > [data-what="tick"]')!.dataset.line!
  host.querySelector<SVGGElement>(`.kbn-ch-margin .kbn-ch-fibre[data-line="${ticked}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  expect(openFromDesk).toHaveBeenLastCalledWith(beam)
  host.querySelector<HTMLButtonElement>('.kbn-ch-stream > [data-what="start"] .kbn-ch-slug')!.click()
  expect(openFromDesk).toHaveBeenLastCalledWith(tsz)
  // The item on that line hangs from its fibre and names its thread; a send says no word the stream does not.
  const wired = item(host, 'tsz')
  expect([wired.querySelector('.kbn-ch-who')?.textContent, wired.querySelector('.kbn-ch-kind'), !!host.querySelector(`.kbn-ch-margin .kbn-ch-fibre[data-line="${wired.dataset.line}"]`)]).toStrictEqual(['tsz', null, true])
})

it('speaks to the channel\'s chair by its slug, and keeps the console\'s draft by channel', async () => {
  daemon()
  const { host } = await mount()
  const dock = host.querySelector<HTMLElement>('.kbn-ch > .ws-dock')!
  const field = () => dock.querySelector<HTMLElement>('.ws-worker-message')!
  expect(field().dataset.placeholder).toBe('Message cmbx')
  // The chair's pages stand in the channel's head, so the console carries no copy of its constitution.
  expect(dock.querySelector<HTMLElement>('.ws-band-page')!.hidden).toBe(true)
  field().textContent = 'for the chair'; field().dispatchEvent(new Event('input'))
  // A chair with no worker to run has no console.
  host.querySelector<HTMLButtonElement>('[data-channel="channel:van"]')!.click()
  expect(dock.hidden).toBe(true)
  host.querySelector<HTMLButtonElement>('[data-channel="channel:cmbx"]')!.click()
  expect(field().textContent).toBe('for the chair')
})

it('counts what is unread, what waits on the human in gold beside the rest in ink, keeps unanswered questions loud, and shows a hollow ring for a read close', async () => {
  const reviewed = card({ id: 'review-ch', uid: 'RV', name: 'Reviewed close', shuttleChannel: 'reviewed', column: 'awaitingReview', status: 'closed', closedAt: at(40) })
  daemon([], undefined, {}, { read: { 'channel:van': { here: Date.now() }, R: { here: Date.now() }, 'channel:reviewed': { here: Date.now() }, RV: { here: Date.now() }, 'channel:cmbx': { here: Date.now() - 16 * minute } } })
  const science = card({ id: 'science', uid: 'S', name: 'Science desk', shuttleChannel: 'Science', ...working(3) })
  const { host } = await mount([chair, tsz, mask, beam, van, reviewed, notes, science], undefined, SENT, { S: [Date.now() - minute] })
  const dot = (key: string) => host.querySelector(`[data-channel="${key}"]`)!
  // A close for review put down and still open carries a hollow gold ring and no number.
  expect([dot('channel:reviewed').hasAttribute('data-unread'), dot('channel:reviewed').querySelector('.kbn-ch-pick-open') && dot('channel:reviewed').getAttribute('title'), dot('channel:reviewed').textContent]).toStrictEqual([false, 'Reviewed close — 1 read and still open', '#reviewed'])
  // An unanswered question stays loud even if a read mark was recorded for its fiber.
  expect([dot('channel:van').hasAttribute('data-unread'), dot('channel:van').querySelector('.kbn-ch-pick-mark')?.textContent]).toStrictEqual([true, '1'])
  expect(dot('channel:science').hasAttribute('data-unread')).toBe(false)
  // cmbx holds a question and the files sent since it was read: each has its count.
  const mark = (of: string) => dot('channel:cmbx').querySelector(`.kbn-ch-pick-${of}`)?.textContent
  expect([mark('mark'), mark('unread'), dot('channel:cmbx').getAttribute('title')]).toStrictEqual(['1', '1', 'cmbx chair — 1 waiting on you, 1 new'])
})

it('opens on the channel last open on this device, and on the first channel when that one is gone', async () => {
  const { stored } = daemon()
  const first = await mount()
  first.view.keydown(new KeyboardEvent('keydown', { key: 'j' }))
  first.view.unmount(); views.length = 0
  const again = await mount(undefined, new ChannelsView())
  expect(shown(again.host)).toBe('van')
  again.view.unmount(); views.length = 0
  stored.set('shuttle.channels.last', 'channel:gone')
  const third = await mount(undefined, new ChannelsView())
  expect(shown(third.host)).toBe('cmbx')
})

it('jumps to a channel the rail no longer lists, finding channels and nothing else; the rail lists the same on every device', async () => {
  daemon()
  const { host } = await mount()
  const jump = host.querySelector<HTMLInputElement>('.kbn-ch-jump')!
  jump.value = 'old'
  jump.dispatchEvent(new Event('input'))
  expect(rail(host)).toStrictEqual(['notes'])
  // A sent document named like it is the board's Find's to find, not the rail's.
  expect(host.querySelector('.kbn-ch-rail')!.textContent).not.toContain('lensing-notes.md')
  jump.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  expect(shown(host)).toBe('notes')
  // Listed while it is the one being read.
  expect(rail(host)).toStrictEqual(['cmbx', 'van', 'notes'])
  host.querySelector<HTMLButtonElement>('[data-channel="channel:cmbx"]')!.click()
  // Having opened it on this device does not keep it listed: what is listed is the same on every device.
  expect(rail(host)).toStrictEqual(['cmbx', 'van'])
})

it('hides and shows the rail by its button, by [ and by sideways swipes, and remembers the rail', async () => {
  const { stored } = daemon()
  const { view, host } = await mount()
  const layout = host.querySelector('.kbn-ch-layout')!, toggle = host.querySelector<HTMLButtonElement>('.kbn-ch-rail-toggle')!
  const tip = () => toggle.closest('ui-tooltip')!.querySelector('.kbn-ch-tip')!.textContent
  expect([layout.hasAttribute('data-rail-hidden'), tip()]).toStrictEqual([false, 'Hide channels'])
  toggle.click()
  expect([layout.hasAttribute('data-rail-hidden'), tip(), toggle.getAttribute('aria-expanded')]).toStrictEqual([true, 'Show channels', 'false'])
  expect(stored.get('shuttle.channels.rail-hidden')).toBe('1')
  expect(view.keydown(new KeyboardEvent('keydown', { key: '[' }))).toBe(true)
  expect(layout.hasAttribute('data-rail-hidden')).toBe(false)
  const streamEl = host.querySelector('.kbn-ch .kbn-ch-stream')!
  await swipe(streamEl, 300, 180)
  expect(layout.hasAttribute('data-rail-hidden')).toBe(true)
  await swipe(streamEl, 200, 320)
  expect(layout.hasAttribute('data-rail-hidden')).toBe(false)
  const wheel = (on: Element, deltaX: number) => { const event = Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaX, deltaY: 2 }); on.dispatchEvent(event); return event.defaultPrevented }
  expect(wheel(streamEl, 80)).toBe(true)
  await settled()
  expect(layout.hasAttribute('data-rail-hidden')).toBe(true)
  view.unmount(); views.length = 0
  const again = await mount(undefined, new ChannelsView())
  expect(again.host.querySelector('.kbn-ch-layout')!.hasAttribute('data-rail-hidden')).toBe(true)
})

it('pins and unpins from its menu, and restores a write that fails', async () => {
  const { posts } = daemon()
  const { host } = await mount()
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  const choose = async (label: string) => {
    host.querySelector<HTMLButtonElement>('.kbn-ch-menu')!.click()
    await settle()
    items().find(item => item.textContent === label)!.click()
    await settle()
  }
  // The channel's menu is an icon named by its tooltip.
  expect(host.querySelector('.kbn-ch-menu')!.closest('ui-tooltip')!.querySelector('.kbn-ch-tip')?.textContent).toBe('Channel menu')
  host.querySelector<HTMLButtonElement>('.kbn-ch-menu')!.click()
  await settle()
  expect(items().map(item => item.textContent).filter(label => !label?.startsWith('Mark ')).slice(0, 4)).toStrictEqual(['Hide', 'Pin', 'Move to bottom', 'Move a thread to another channel…'])
  items().find(item => item.textContent === 'Pin')!.click()
  await settle()
  expect(posts.filter(([url]) => !url.endsWith('/dismiss')).at(-1)).toStrictEqual(['/api/v1/channels/pin', { key: 'channel:cmbx', fiber: 'C' }])
  daemon(['/api/v1/channels/dismiss'])
  await choose('Unpin')
  expect(host.querySelector('.kbn-ch-note')?.textContent).toContain('could not be unpinned')
})

it('floats what waits above the human\'s order, and moves a channel by Alt and the arrows, by its menu and to the bottom', async () => {
  const science = card({ id: 'science', uid: 'S', name: 'Science desk', shuttleChannel: 'Science', ...working(3) })
  const french = card({ id: 'french', uid: 'F', name: 'French lessons', shuttleChannel: 'French', ...working(4) })
  const { posts } = daemon([], undefined, {}, { order: { keys: ['channel:science', 'channel:french'], at: Date.now() - day } })
  const { view, ctx, host } = await mount([chair, tsz, mask, beam, van, notes, science, french])
  // What waits on the human first, its newest wait first; then the stored order.
  expect(rail(host)).toStrictEqual(['cmbx', 'van', 'science', 'french'])
  const pick = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.kbn-ch-pick')].find(el => el.querySelector('.kbn-ch-pick-name')?.textContent === name)!
  const press = (name: string, key: string, over: KeyboardEventInit = {}) => pick(name).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...over }))
  press('science', 'ArrowDown', { altKey: true })
  await settle()
  // Every channel's place is written, the ones out of the rail and the waiting ones keeping theirs.
  expect(posts.filter(([url]) => !url.endsWith('/dismiss')).at(-1)).toStrictEqual(['/api/v1/channels/order', { keys: ['channel:cmbx', 'channel:notes', 'channel:van', 'channel:french', 'channel:science'] }])
  expect(rail(host)).toStrictEqual(['cmbx', 'van', 'french', 'science'])
  // Nothing moves above what waits, and a waiting channel does not move at all.
  press('french', 'ArrowUp', { altKey: true })
  press('cmbx', 'ArrowDown', { altKey: true })
  await settle()
  expect(posts.filter(([url]) => url.endsWith('/order'))).toHaveLength(1)
  // The context-menu key opens the entry's menu; Move to bottom puts it last.
  press('french', 'ContextMenu')
  await settle()
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  expect(items().map(item => item.textContent).filter(label => !label?.startsWith('Mark ')).slice(0, 4)).toStrictEqual(['Hide', 'Pin', 'Move to bottom', 'Move a thread to another channel…'])
  items().find(item => item.textContent === 'Move to bottom')!.click()
  await settle()
  expect(posts.filter(([url]) => !url.endsWith('/dismiss')).at(-1)).toStrictEqual(['/api/v1/channels/order', { keys: ['channel:cmbx', 'channel:notes', 'channel:van', 'channel:science', 'channel:french'] }])
  expect(rail(host)).toStrictEqual(['cmbx', 'van', 'science', 'french'])
  // A poll keeps the order written here until the feed carries a newer one.
  view.refresh(ctx); await settle()
  expect(rail(host)).toStrictEqual(['cmbx', 'van', 'science', 'french'])
})

it('hides a channel by its menu; Jump to finds it, marked, and opening it brings it back', async () => {
  const { posts } = daemon()
  const { host } = await mount()
  const pick = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.kbn-ch-pick')].find(el => el.querySelector('.kbn-ch-pick-name')?.textContent === name)!
  pick('van').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await settle()
  ;[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === 'Hide')!.click()
  await settle()
  expect(posts.at(-1)?.[0]).toBe('/api/v1/channels/dismiss')
  expect(posts.at(-1)?.[1]).toMatchObject({ key: expect.stringMatching(/^hide:channel:van:\d+$/), fiber: 'R' })
  expect(rail(host)).toStrictEqual(['cmbx'])
  const jump = host.querySelector<HTMLInputElement>('.kbn-ch-jump')!
  jump.value = 'mov'
  jump.dispatchEvent(new Event('input'))
  expect(rail(host)).toStrictEqual(['van'])
  expect(pick('van').querySelector('.kbn-ch-pick-hidden')?.textContent).toBe('hidden')
  // Its menu offers to bring it back.
  pick('van').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await settle()
  expect([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent).filter(label => !label?.startsWith('Mark ')).slice(0, 4)).toStrictEqual(['Unhide', 'Pin', 'Move to bottom', 'Move a thread to another channel…'])
  ;(document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await settle()
  expect(document.querySelector('[role="menu"]')).toBeNull()
  pick('van').click()
  await settle()
  expect(posts.at(-1)?.[1]).toMatchObject({ key: expect.stringMatching(/^show:channel:van:\d+$/) })
  expect(rail(host)).toStrictEqual(['cmbx', 'van'])
})

it('rebuilds nothing under a held entry: a poll during a hold waits, and the hold lifted opens the menu on it', async () => {
  daemon()
  const { view, ctx, host } = await mount()
  const held = host.querySelector<HTMLButtonElement>('[data-channel="channel:van"]')!
  const press = (type: string) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: 10 })
  held.dispatchEvent(Object.assign(press('pointerdown'), { pointerId: 1, pointerType: 'touch', isPrimary: true }))
  await new Promise(resolve => setTimeout(resolve, 500))
  // A poll brings a new channel while the finger is still down.
  ctx.response = board([chair, tsz, mask, beam, van, notes, card({ id: 'new', uid: 'NEW', name: 'Fresh', ...working(1) })])
  view.refresh(ctx); await settle()
  expect(held.isConnected).toBe(true)
  expect(rail(host)).toStrictEqual(['cmbx', 'van'])
  window.dispatchEvent(Object.assign(press('pointerup'), { pointerId: 1, pointerType: 'touch', isPrimary: true }))
  await settle()
  expect([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent).filter(label => !label?.startsWith('Mark ')).slice(0, 4)).toStrictEqual(['Hide', 'Pin', 'Move to bottom', 'Move a thread to another channel…'])
  // Lifted, the rail takes the poll: the new constitution names no channel, so it speaks in misc.
  expect(rail(host)).toStrictEqual(['cmbx', 'van', 'misc'])
  ;(document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  // The window swallows the click a fired hold sends for a moment; let it pass before the next test clicks.
  await new Promise(resolve => setTimeout(resolve, 750))
})

it('brings a hidden channel back by itself when something in it begins waiting after the hide', async () => {
  daemon([], undefined, {}, { dismissed: [`hide:channel:van:${Date.now() - 35 * minute}`] })
  const { view, ctx, host } = await mount()
  // The van asked half an hour ago, after the hide.
  expect(rail(host)).toStrictEqual(['cmbx', 'van'])
  daemon([], undefined, {}, { dismissed: [`hide:channel:van:${Date.now() - 25 * minute}`] })
  view.refresh(ctx); await settle(); await settle()
  expect(rail(host)).toStrictEqual(['cmbx'])
})

it('names each icon by its tooltip', async () => {
  daemon()
  const { host } = await mount()
  for (const icon of host.querySelectorAll<HTMLButtonElement>('.kbn-ch-icon')) {
    const tip = icon.closest('ui-tooltip')!.querySelector('.kbn-ch-tip')!
    expect(icon.getAttribute('aria-labelledby')?.split(' ')).toContain(tip.id)
  }
})

it('keeps the rail on a phone\'s first screen when swiped leftward with no channel chosen', async () => {
  daemon()
  const media = window.matchMedia
  vi.stubGlobal('matchMedia', (query: string) => ({ ...media(query), matches: query.includes('max-width') }))
  const { host } = await mount()
  const layout = host.querySelector('.kbn-ch-layout')!
  expect(layout.hasAttribute('data-channel')).toBe(false)
  await swipe(host.querySelector('.kbn-ch-rail')!, 300, 150)
  expect(layout.hasAttribute('data-rail-hidden')).toBe(false)
})

it('on a phone, reads a channel only while it is the screen: it resumes on the rail, and going back leaves the channel', async () => {
  const stored = new Map([['shuttle.channels.last', 'channel:cmbx']])
  const { posts } = daemon([], stored, {}, { read: { 'channel:cmbx': { here: 1 } } })
  const read = () => posts.flatMap(([, body]) => body.keys as string[] ?? [])
  const media = window.matchMedia
  vi.stubGlobal('matchMedia', (query: string) => ({ ...media(query), matches: query.includes('max-width') }))
  const { host } = await mount()
  // The rail is the first screen: nothing behind it is read.
  expect([host.querySelector('.kbn-ch-layout')!.hasAttribute('data-channel'), read()]).toStrictEqual([false, []])
  host.querySelector<HTMLButtonElement>('[data-channel="channel:cmbx"]')!.click()
  // Come to, it reads what it shows once the stream rests.
  await settled(); await written()
  expect(read()).toStrictEqual([expect.stringMatching(/^read:channel:cmbx:\d+$/)])
  host.querySelector<HTMLButtonElement>('.kbn-ch-back')!.click()
  await settled()
  expect(host.querySelector('.kbn-ch-layout')!.hasAttribute('data-channel')).toBe(false)
  // A leftward swipe over the rail goes back to it.
  await swipe(host.querySelector('.kbn-ch-rail')!, 300, 150)
  expect([shown(host), host.querySelector('.kbn-ch-layout')!.hasAttribute('data-rail-hidden')]).toStrictEqual(['cmbx', true])
})

it('leaves the channel\'s head as it stands when only its stream changes, so its focus and menus survive a poll', async () => {
  daemon()
  const { view, ctx, host } = await mount()
  const pages = host.querySelector('.kbn-ch-head .kbn-ch-pages')!
  ctx.response = board([chair, { ...tsz, name: 'κ × tSZ, final' }, mask, beam, van, notes])
  view.refresh(ctx); await settle()
  expect(item(host, 'tsz').isConnected).toBe(true)
  expect(host.querySelector('.kbn-ch-head .kbn-ch-pages')).toBe(pages)
})

it('draws a post and the running list again when its thread\'s office or slug changes', async () => {
  const human = { label: 'Sam' }
  daemon([], undefined, {}, { board: { C: [...BOARD.C, record({ id: 'b9', kind: 'post', fiber: 'B', to: human, text: 'Beam done.' }, 2)] } })
  const { view, ctx, host } = await mount([chair, tsz, beam])
  expect(item(host, 'beam').querySelector('.kbn-ch-role')).toBeNull()
  const moved = { ...beam, shuttleRole: 'optics' }
  ctx.response = board([chair, tsz, moved])
  view.refresh(ctx); await settle()
  expect(item(host, 'beam').querySelector('.kbn-ch-role')?.textContent).toBe('optics')
  host.querySelector<HTMLButtonElement>('.kbn-ch-count-label')!.click(); await settle()
  const row = [...document.querySelectorAll<HTMLElement>('[role="menuitem"] .thread-row')].find(each => each.querySelector('.thread-row-slug')!.textContent === 'beam')!
  expect([row.querySelector('.thread-row-role'), row.title]).toStrictEqual([null, expect.stringContaining(' — optics · ')])
})

it('heads the view with the channel itself, written as its name, the rail\'s toggle at its right', async () => {
  daemon()
  // The Mill's channel is written as its name, the-mill, not as its chair, felt.
  const mill = card({ id: 'felt', uid: 'L', name: 'The Mill', shuttleChannel: 'The Mill', shuttleSeat: true, ...working(2) })
  const { host, openFromDesk } = await mount([chair, tsz, van, mill])
  // The tab bar names the view: no page title of its own.
  expect(host.querySelector('.kbn-view-title')).toBeNull()
  expect(rail(host)).toStrictEqual(['van', 'cmbx', 'the-mill'])
  host.querySelector<HTMLButtonElement>('[data-channel="channel:the mill"]')!.click()
  await settle()
  const head = host.querySelector('.kbn-ch-head')!
  expect(shown(host)).toBe('the-mill')
  expect(head.querySelector('.kbn-ch-name')!.getAttribute('title')).toBe('The Mill')
  expect([...head.querySelectorAll('.kbn-ch-icon')].map(icon => icon.classList[1])).toStrictEqual(['kbn-ch-rail-toggle', 'kbn-ch-back', 'kbn-ch-menu'])
  // Its chair's pages stand beside its name.
  expect([...head.querySelectorAll<HTMLElement>('.kbn-ch-pages .ws-doc-button')].map(button => button.dataset.part)).toStrictEqual(['constitution'])
  // Its name opens its chair's view, as a post's slug opens its thread's.
  head.querySelector<HTMLButtonElement>('.kbn-ch-name > button')!.click()
  expect(openFromDesk).toHaveBeenLastCalledWith(mill)
  // A channel of one constitution is written as its channel too, its chair's name in the tooltip.
  host.querySelector<HTMLButtonElement>('[data-channel="channel:van"]')!.click()
  await settle()
  expect([shown(host), host.querySelector('.kbn-ch-name')!.hasAttribute('data-misc'), host.querySelector('.kbn-ch-name')!.getAttribute('title')]).toStrictEqual(['van', false, 'Moving house'])
})

it('c opens the conversation of the channel\'s chair, never while typing, and does nothing in misc', async () => {
  daemon()
  const stray = card({ id: 'errand', uid: 'E', name: 'Errand', status: 'active', ask: { text: 'Which form?', at: at(1) } })
  const { view, ctx, host } = await mount([chair, tsz, mask, beam, van, stray])
  const opened = vi.mocked(ctx.workspace!.dock.openConversation)
  host.querySelector<HTMLButtonElement>('[data-channel="channel:cmbx"]')!.click(); await settle()
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'c' }))).toBe(true)
  expect(opened.mock.calls.map(([each]) => each.uid)).toStrictEqual(['C'])
  host.querySelector<HTMLInputElement>('.kbn-ch-jump')!.focus()
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'c' }))).toBe(false)
  host.querySelector<HTMLInputElement>('.kbn-ch-jump')!.blur()
  host.querySelector<HTMLButtonElement>('[data-channel="misc"]')!.click(); await settle()
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'c' }))).toBe(false)
  expect(opened).toHaveBeenCalledTimes(1)
})

it('speaks for every constitution without a channel in misc, at the rail\'s foot, with no chair to address and nothing to pin', async () => {
  daemon()
  // Two strays: one asks (the newest wait on the board), one works; a third, quiet for weeks, is in misc but reads nothing.
  const stray = card({ id: 'errand', uid: 'E', name: 'Errand', status: 'active', ask: { text: 'Which form?', at: at(1) } })
  const busy = card({ id: 'busy', uid: 'U', name: 'Busy', ...working(2) })
  const quiet = card({ id: 'quiet', uid: 'Q', name: 'Quiet', status: 'open', modifiedAt: new Date(Date.now() - 20 * day).toISOString() })
  const { host } = await mount([chair, tsz, mask, beam, van, stray, busy, quiet])
  expect(rail(host)).toStrictEqual(['cmbx', 'van', 'misc'])
  const pick = host.querySelector<HTMLButtonElement>('[data-channel="misc"]')!
  expect([pick.hasAttribute('data-misc'), pick.hasAttribute('data-waiting'), pick.querySelector('.kbn-ch-pick-mark')?.textContent]).toStrictEqual([true, true, '1'])
  pick.click(); await settle()
  expect([shown(host), host.querySelector('.kbn-ch-pages'), host.querySelector('.kbn-ch-name > button'), stream(host)]).toStrictEqual(['misc', null, null, [['errand', 'ask', true]]])
  expect(host.querySelector<HTMLElement>('.ws-dock')?.hidden ?? true).toBe(true)
  pick.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await settle()
  expect([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).not.toContain('Pin')
})

it('shows a close awaiting review by its note and its tapestry, never its outcome, and keeps the tapestry across redraws', async () => {
  daemon()
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(40), outcome: 'Validated against **2000** simulations.', reviewMark: { note: 'Agrees to 4%.', at: at(40) } })
  tapestryOf = async each => each.uid === 'V' ? { key: 'local:/w/cov/tapestry.html', name: 'Tapestry', at: Date.now(), unread: false } : undefined
  const { view, ctx, host } = await mount([chair, tsz, mask, beam, cov])
  // Drawn again once the stream changes.
  ctx.response = board([chair, { ...tsz, name: 'κ × tSZ, final' }, mask, beam, cov])
  view.refresh(ctx); await settle(); await settle()
  const review = item(host, 'cov')
  expect([review.dataset.kind, review.hasAttribute('data-waiting'), review.querySelector('.kbn-ch-kind')?.textContent]).toStrictEqual(['close', true, 'for review'])
  expect(review.querySelector('.kbn-ch-item-text')?.textContent?.trim()).toBe('Agrees to 4%.')
  // The channel's newest close: the top of its tapestry, in a page's box; a press opens it in the reader.
  const lead = review.querySelector<HTMLButtonElement>('.kbn-ch-previews .uf-card[data-page]')!
  expect([lead.dataset.density, lead.getAttribute('aria-label'), !!lead.querySelector('.ws-thumbnail')]).toStrictEqual(['page', 'Open Tapestry', true])
  expect(host.textContent).not.toContain('2000')
  // A redraw of the stream draws the same tapestry at once, not a new one.
  ctx.response = board([chair, tsz, mask, beam, cov])
  view.refresh(ctx)
  expect(item(host, 'cov').querySelector('.kbn-ch-previews .uf-card')).toBe(lead)
  lead.click(); await settle()
  expect(vi.mocked(ctx.workspace!.openPage).mock.lastCall?.[1]).toBe('local:/w/cov/tapestry.html')
})

it('draws a post to the human that waits on them gold, with what it attached as a preview', async () => {
  const human = { label: 'Sam' }
  daemon([], undefined, {}, { board: { C: [...BOARD.C, record({ id: 'b5', kind: 'post', fiber: 'C', to: human, text: 'Two calls for you today.', files: ['/w/tsz/deck.html'] }, 4)] }, waiting: { C: { id: 'b5', at: Date.now() - 4 * minute } } })
  const { host } = await mount([chair, tsz, beam])
  expect(host.querySelector('[data-channel="channel:cmbx"]')!.hasAttribute('data-waiting')).toBe(true)
  const post = item(host, 'cmbx')
  expect([post.dataset.kind, post.hasAttribute('data-waiting'), post.querySelector('.kbn-ch-kind'), post.querySelector('.kbn-ch-item-text')?.textContent?.trim()]).toStrictEqual(['post', true, null, 'Two calls for you today.'])
  // Only what waits carries a ✓: the expert's files are history.
  expect(post.querySelector('.kbn-ch-clear')?.textContent).toBe('✓')
  expect([...host.querySelectorAll('.kbn-ch-clear')].map(check => check.getAttribute('aria-label'))).toStrictEqual(["Mark cmbx chair's post read"])
  expect([...post.querySelectorAll('.kbn-ch-previews .uf-card')].map(file => [file.getAttribute('aria-label'), file.querySelector('.ws-thumbnail') !== null])).toStrictEqual([['Open deck.html', true]])
  expect(post.querySelector('.kbn-ch-previews .uf')!.hasAttribute('data-several')).toBe(false)
})

it('says nothing for a closing post, its words being the outcome', async () => {
  const human = { label: 'Sam' }
  const closed = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(40), outcome: 'Validated against **2000** simulations.' })
  daemon([], undefined, {}, { board: { C: [...BOARD.C, record({ id: 'b6', kind: 'closed', fiber: 'V', to: human, text: 'Validated against **2000** simulations.' }, 40)] }, waiting: { V: { id: 'b6', at: Date.now() - 40 * minute } } })
  const { host } = await mount([chair, tsz, beam, closed])
  const close = item(host, 'cov')
  expect([close.dataset.kind, close.hasAttribute('data-waiting'), close.querySelector('.kbn-ch-item-text')]).toStrictEqual(['close', true, null])
  expect(host.textContent).not.toContain('2000')
})

/** What the board asked of the daemon after `from`: each request's path and method. */
const requestsSince = (from: number): Array<[string, string]> => vi.mocked(fetch).mock.calls.slice(from).map(([url, init]) => [String(url), init?.method ?? 'GET'])
const LIFECYCLE = /\/api\/v1\/(transition|lifecycle|kill|dispatch)\b/

it('marks a waiting post read with one press of its ✓: it stays in the stream, calm, one dismissal and no lifecycle request, and one undo makes it wait again', async () => {
  const human = { label: 'Sam' }, posted = Date.now() - 4 * minute
  const { posts } = daemon([], undefined, {}, { board: { C: [...BOARD.C, { ...record({ id: 'b5', kind: 'post', fiber: 'C', to: human, text: 'Two calls for you today.' }, 4), timestamp: posted }] }, waiting: { C: { id: 'b5', at: posted } } })
  const { host, openFromDesk } = await mount([chair, tsz, beam])
  const from = vi.mocked(fetch).mock.calls.length
  const check = item(host, 'cmbx').querySelector<HTMLButtonElement>('.kbn-ch-clear')!
  expect(check.title).toBe('Mark read')
  check.click()
  await settle(); await settle()
  const asked = requestsSince(from)
  expect(asked.filter(([, method]) => method === 'POST')).toStrictEqual([['/api/v1/channels/dismiss', 'POST']])
  expect(asked.filter(([url]) => LIFECYCLE.test(url))).toStrictEqual([])
  expect(posts.at(-1)?.[1]).toStrictEqual({ keys: [`clear:C:${posted}`, `read:C:${posted}`] })
  expect([item(host, 'cmbx').hasAttribute('data-waiting'), item(host, 'cmbx').querySelector('.kbn-ch-clear'), openFromDesk.mock.calls.length]).toStrictEqual([false, null, 0])
  expect(host.querySelector('[data-channel="channel:cmbx"]')!.hasAttribute('data-waiting')).toBe(false)
  document.querySelector<HTMLButtonElement>('.shuttle-toast .toast-undo')!.click()
  await settle(); await settle()
  expect(posts.at(-1)?.[1]).toStrictEqual({ keys: [`unclear:C:${posted}`, `unread:C:${posted}`] })
  expect(item(host, 'cmbx').hasAttribute('data-waiting')).toBe(true)
})
it('marks a question answered in one click via Answered (ask-clear), clearing the floated question and count, and recovers if refused', async () => {
  const { posts } = daemon()
  const { ctx, host } = await mount()
  const row = () => item(host, 'mask'), pick = () => host.querySelector('[data-channel="channel:cmbx"]')!
  expect([row().hasAttribute('data-waiting'), row().hasAttribute('data-floated'), row().querySelector('.kbn-ch-clear'), pick().querySelector('.kbn-ch-pick-mark')?.textContent]).toStrictEqual([true, true, null, '1'])
  const answerBtn = row().querySelector<HTMLButtonElement>('.kbn-ch-answer')!
  expect(answerBtn.textContent).toBe('Answered')
  answerBtn.click()
  await settle(); await settle()
  expect(posts.filter(([url]) => url.endsWith('/lifecycle'))).toStrictEqual([['/api/v1/lifecycle', { action: 'ask-clear', fiber: 'cmbx/mask', origin: mask.originId }]])
  expect([pick().hasAttribute('data-waiting'), pick().querySelector('.kbn-ch-pick-mark'), host.querySelector('.kbn-ch-asks-sep')]).toStrictEqual([false, null, null])
  expect(document.querySelector('.shuttle-toast')?.textContent).toContain("Marked mask's question answered.")
  expect(vi.mocked(ctx.requestRefresh)).toHaveBeenCalled()
  // Refused by the daemon: the button comes back enabled and the error is shown.
  daemon(['/api/v1/lifecycle'])
  const refused = await mount([chair, tsz, mask], new ChannelsView())
  const btn = item(refused.host, 'mask').querySelector<HTMLButtonElement>('.kbn-ch-answer')!
  btn.click()
  expect(btn.disabled).toBe(true)
  await settle(); await settle()
  expect([btn.disabled, refused.host.querySelector('.kbn-ch-note')!.textContent]).toStrictEqual([false, expect.stringContaining("Could not mark mask's question answered")])
})

it('puts a close for review down with its ✓ without judging it: it stays open with Temper/Discard until undone', async () => {
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(40), outcome: 'Validated.', reviewMark: { note: 'Agrees to 4%.', at: at(40) } })
  const { posts } = daemon()
  const { host } = await mount([chair, tsz, beam, cov])
  const row = () => item(host, 'cov'), pick = () => host.querySelector('[data-channel="channel:cmbx"]')!
  expect([row().hasAttribute('data-waiting'), pick().querySelector('.kbn-ch-pick-mark')?.textContent]).toStrictEqual([true, '1'])
  row().querySelector<HTMLButtonElement>('.kbn-ch-clear')!.click()
  await settle(); await settle()
  expect(posts.map(([url, body]) => [url, body])).toStrictEqual([['/api/v1/channels/dismiss', { keys: [`read:V:${Date.parse(cov.closedAt!)}`] }]])
  expect([row().hasAttribute('data-waiting'), row().hasAttribute('data-open'), row().querySelector('.kbn-ch-clear'), [...row().querySelectorAll('.kbn-ch-verdict')].map(b => b.textContent)]).toStrictEqual([false, true, null, ['Temper', 'Discard']])
  expect([pick().hasAttribute('data-waiting'), pick().querySelector('.kbn-ch-pick-mark'), pick().querySelector('.kbn-ch-pick-open') !== null]).toStrictEqual([false, null, true])
  document.querySelector<HTMLButtonElement>('.shuttle-toast .toast-undo')!.click()
  await settle(); await settle()
  expect([row().hasAttribute('data-waiting'), pick().querySelector('.kbn-ch-pick-mark')?.textContent]).toStrictEqual([true, '1'])
})

it('keeps a line that waits on no one as history: no ✓, and e leaves it be', async () => {
  const { posts } = daemon()
  const { view, host } = await mount()
  const files = item(host, 'tsz')
  expect(files.querySelector('.kbn-ch-clear')).toBeNull()
  files.querySelector<HTMLElement>('.kbn-ch-who')!.focus()
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'e' }))).toBe(false)
  await settle()
  expect([posts.filter(([url]) => url.endsWith('/dismiss')), item(host, 'tsz').isConnected]).toStrictEqual([[], true])
})
it('marks the waiting post in focus read with e, keeping it and its focus', async () => {
  const human = { label: 'Sam' }, posted = Date.now() - 4 * minute
  daemon([], undefined, {}, { board: { C: [...BOARD.C, { ...record({ id: 'b5', kind: 'post', fiber: 'C', to: human, text: 'Two calls for you today.' }, 4), timestamp: posted }] }, waiting: { C: { id: 'b5', at: posted } } })
  const { view, ctx, host } = await mount([chair, tsz, beam])
  host.querySelector<HTMLElement>('[data-item="item:b5"]')!.focus()
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'e' }))).toBe(true)
  await settle(); await settle()
  const now = host.querySelector<HTMLElement>('[data-item="item:b5"]')!
  expect([ctx.workspace!.board.waiting.has('C'), now.isConnected, document.activeElement === now]).toStrictEqual([false, true, true])
})
it('hides a channel and does nothing else: one write, the dismissal, and no lifecycle request', async () => {
  daemon()
  const { host } = await mount()
  const pick = [...host.querySelectorAll<HTMLButtonElement>('.kbn-ch-pick')].find(el => el.querySelector('.kbn-ch-pick-name')?.textContent === 'van')!
  const from = vi.mocked(fetch).mock.calls.length
  pick.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await settle()
  ;[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(entry => entry.textContent === 'Hide')!.click()
  await settle(); await settle()
  const asked = requestsSince(from)
  expect(asked.filter(([, method]) => method === 'POST')).toStrictEqual([['/api/v1/channels/dismiss', 'POST']])
  expect(asked.filter(([url]) => LIFECYCLE.test(url))).toStrictEqual([])
})

it('counts the threads with a live worker, what waits first, and lists them as thread rows from the count; the strand names what it gathers where it is', async () => {
  daemon()
  // The mask asks from a live worker and the chair is idle at the end of its turn: both run. The van asks with no worker, and the notes are a draft: neither runs.
  const { host, openFromDesk } = await mount([chair, tsz, { ...mask, ...idle(20) }, beam, van, notes])
  const count = host.querySelector<HTMLButtonElement>('.kbn-ch-count-label')!
  expect([count.hidden, count.textContent, count.title]).toStrictEqual([false, '4', '4 running: mask, beam, tsz, cmbx'])
  expect([...host.querySelectorAll('.kbn-ch-gathered > title')].every(title => / gathered here: /.test(title.textContent!))).toBe(true)
  count.click(); await settle()
  const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitem"] .thread-row')]
  expect(rows.map(row => [row.querySelector('.thread-row-slug')!.textContent, row.querySelector('.thread-row-doing')!.textContent])).toStrictEqual([['mask', 'Mask at 5σ or 3σ?'], ['beam', 'working'], ['tsz', 'working'], ['cmbx', 'idle']])
  rows[2].click(); await settle(); await settle()
  expect(openFromDesk).toHaveBeenLastCalledWith(tsz)
})

it('redraws the count when the threads running change and nothing drawn does', async () => {
  daemon()
  const { view, ctx, host } = await mount([chair, tsz, beam])
  expect(host.querySelector('.kbn-ch-count-label')!.textContent).toBe('3')
  // The chair's worker stops, its line in the stream unchanged.
  ctx.response = board([{ ...chair, workerState: undefined, runtimePhase: undefined }, tsz, beam])
  view.refresh(ctx); await settle()
  expect(host.querySelector('.kbn-ch-count-label')!.textContent).toBe('2')
})

it('keeps the head\'s list of the chair\'s files current while it is open, whatever else the head shows', async () => {
  daemon()
  const { view, ctx, host } = await mount()
  const feeds = (ctx.workspace as unknown as { feeds: { files: () => unknown[] } }).feeds
  let files = [{ key: 'local:/w/plan.md', name: 'plan.md', at: Date.now() - minute, unread: false }]
  feeds.files = () => files
  ctx.response = board([{ ...chair, modifiedAt: new Date().toISOString() }, tsz, mask, beam, van, notes])
  view.refresh(ctx); await settle()
  const count = host.querySelector<HTMLButtonElement>('.kbn-ch-pages [data-part="sends"]')!
  count.click(); await settle()
  const rows = (): string[] => [...document.querySelectorAll<HTMLElement>('.kbn-conversation-menu .uf-file-row')].map(row => row.dataset.key!)
  expect(rows()).toStrictEqual(['local:/w/plan.md'])
  // The same count, another file; and the chair's file written, which would draw the head anew.
  files = [{ key: 'local:/w/plan-v2.md', name: 'plan-v2.md', at: Date.now(), unread: false }]
  ctx.response = board([{ ...chair, modifiedAt: new Date(Date.now() + minute).toISOString() }, tsz, mask, beam, van, notes])
  view.refresh(ctx); await settle()
  expect([rows(), count.isConnected, count.getAttribute('aria-expanded')]).toStrictEqual([['local:/w/plan-v2.md'], true, 'true'])
})

it('closes the chair\'s files list and draws the new head when another channel is shown', async () => {
  daemon()
  const { view, ctx, host } = await mount()
  const feeds = (ctx.workspace as unknown as { feeds: { files: () => unknown[] } }).feeds
  feeds.files = () => [{ key: 'local:/w/plan.md', name: 'plan.md', at: Date.now() - minute, unread: false }]
  ctx.response = board([{ ...chair, modifiedAt: new Date().toISOString() }, tsz, mask, beam, van, notes])
  view.refresh(ctx); await settle()
  host.querySelector<HTMLButtonElement>('.kbn-ch-pages [data-part="sends"]')!.click(); await settle()
  expect(document.querySelectorAll('.kbn-conversation-menu .uf-file-row')).toHaveLength(1)
  view.show({ channel: 'channel:van' }); await settle(); await settle()
  expect([host.querySelector('.kbn-ch-name')!.textContent, document.querySelectorAll('.kbn-conversation-menu .uf-file-row').length]).toStrictEqual(['van', 0])
})

it('lists the running threads as they stand when the list opens, not as the stream last drew them', async () => {
  daemon()
  const { view, ctx, host } = await mount()
  ctx.response = board([chair, tsz, mask, { ...beam, outcome: 'Beam is fitted.', modifiedAt: new Date().toISOString() }, van, notes])
  view.refresh(ctx); await settle()
  host.querySelector<HTMLButtonElement>('.kbn-ch-count-label')!.click(); await settle()
  const row = [...document.querySelectorAll<HTMLElement>('[role="menuitem"] .thread-row')].find(each => each.querySelector('.thread-row-slug')!.textContent === 'beam')!
  expect(row.querySelector('.thread-row-doing')!.textContent).toBe('Beam is fitted.')
})

it('redraws a file sent again: its card says when it last came', async () => {
  daemon()
  const { view, ctx, host } = await mount()
  const age = () => [...item(host, 'tsz', 'file').querySelectorAll<HTMLElement>('.uf-card')].find(card => card.dataset.key?.endsWith('nulls.md'))!.querySelector('.uf-age')!.textContent
  expect(age()).toBe('14m ago')
  ;(ctx.sends as unknown as { files: SentFile[] }).files = [...SENT.slice(0, 2), { ...SENT[2], timestamp: Date.now() - 10 * minute }]
  view.refresh(ctx); await settle()
  expect(age()).toBe('10m ago')
})

it('leads each fiber\'s newest close with its tapestry, the channel\'s newest as a page and the rest as cards, reckoned before it is read, and nothing where there is none', async () => {
  const human = { label: 'Sam' }
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'tempered', status: 'closed', closedAt: at(20), outcome: 'Validated.' })
  const rho = card({ id: 'cmbx/rho', uid: 'P', name: 'Rho stats', orchestrator: 'C', column: 'tempered', status: 'closed', closedAt: at(40), outcome: 'Null.' })
  daemon([], undefined, {}, { board: { C: [...BOARD.C,
    record({ id: 'v1', kind: 'closed', fiber: 'V', to: human, text: 'First pass.' }, 60),
    record({ id: 'p1', kind: 'closed', fiber: 'P', to: human, text: 'Rho is null.' }, 40),
    record({ id: 'v2', kind: 'closed', fiber: 'V', to: human, text: 'Second pass.' }, 20)] } })
  const found = { V: true, P: true }
  const lead = vi.fn(async (each: { uid?: string }) => found[each.uid as 'V' | 'P'] ? { key: `local:/w/${each.uid}/tapestry.html`, name: 'Tapestry', at: Date.now(), unread: false } : undefined)
  tapestryOf = lead
  const view = new ChannelsView()
  const { ctx, host } = await mount([chair, tsz, mask, beam, cov, rho], view)
  const redraw = async (cards: ReturnType<typeof card>[]): Promise<void> => { ctx.response = board(cards); view.refresh(ctx); await settle(); await settle() }
  await redraw([chair, { ...tsz, name: 'κ × tSZ, final' }, mask, beam, cov, rho])
  const closes = () => Object.fromEntries([...host.querySelectorAll<HTMLElement>('.kbn-ch-item[data-kind="close"]')].map(close => [close.querySelector<HTMLElement>('[data-item]')!.dataset.item, close.querySelector<HTMLElement>('.uf-card[data-page]')?.dataset.density ?? null]))
  const reckoned = () => { const [entries, heights] = vi.mocked(layTube).mock.lastCall!; return Object.fromEntries(entries.flatMap((entry, row) => entry.kind === 'close' ? [[entry.id, heights![row]]] : [])) }
  expect(closes()).toStrictEqual({ 'item:v1': null, 'item:p1': 'card', 'item:v2': 'page' })
  // Each row is reckoned with its tapestry's box from the first layout, so nothing grows when the read lands.
  expect(reckoned()).toStrictEqual({ v1: 64, p1: 64 + CARD_PX, v2: 64 + foldPx() })
  // Each draw of the stream looks again, for a tapestry written since.
  const calls = lead.mock.calls.length
  await redraw([chair, tsz, mask, beam, cov, rho])
  expect(lead.mock.calls.length - calls).toBe(2)
  // A constitution with no tapestry draws nothing in its slot, newest or not, and its row is reckoned without one.
  found.V = false; found.P = false
  await redraw([chair, tsz, mask, beam, { ...cov, name: 'Covariance, again' }, { ...rho, name: 'Rho, again' }])
  expect(closes()).toStrictEqual({ 'item:v1': null, 'item:p1': null, 'item:v2': null })
  expect(reckoned()).toStrictEqual({ v1: 64, p1: 64, v2: 64 })
  // The page is the newest close's alone: with none of its own it draws nothing, and an older close keeps its card.
  found.P = true
  await redraw([chair, tsz, mask, beam, { ...cov, modifiedAt: new Date().toISOString() }, { ...rho, modifiedAt: new Date().toISOString() }])
  expect(closes()).toStrictEqual({ 'item:v1': null, 'item:p1': 'card', 'item:v2': null })
  // A later write to a fiber found to have none (a verdict, a review mark) reserves nothing while it is looked for again.
  const now = new Date(Date.now() + minute).toISOString()
  ctx.response = board([chair, tsz, mask, beam, { ...cov, modifiedAt: now }, { ...rho, modifiedAt: now }])
  view.refresh(ctx)
  expect(reckoned()).toStrictEqual({ v1: 64, p1: 64 + CARD_PX, v2: 64 })
})

it('keeps a tapestry\'s slot as it last stood while its owner cannot say whether there is one', async () => {
  const human = { label: 'Sam' }
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'tempered', status: 'closed', closedAt: at(20), outcome: 'Validated.' })
  daemon([], undefined, {}, { board: { C: [...BOARD.C, record({ id: 'v1', kind: 'closed', fiber: 'V', to: human, text: 'Done.' }, 20)] } })
  let answer: unknown = { key: 'local:/w/V/tapestry.html', name: 'Tapestry', at: Date.now(), unread: false }
  tapestryOf = async () => answer
  const view = new ChannelsView()
  const { ctx, host } = await mount([chair, tsz, mask, beam, cov], view)
  const redraw = async (name: string): Promise<void> => { ctx.response = board([chair, tsz, mask, beam, { ...cov, name }]); view.refresh(ctx); await settle(); await settle() }
  const slot = () => item(host, 'cov').querySelector<HTMLElement>('.uf-card[data-page]')?.dataset.density ?? null
  await redraw('Covariance, drawn')
  expect(slot()).toBe('page')
  // A daemon blip: the look cannot tell, and the tapestry stays.
  answer = null
  await redraw('Covariance, blip')
  expect(slot()).toBe('page')
  // Told there is none, the slot goes; a blip after that brings nothing back.
  answer = undefined
  await redraw('Covariance, gone')
  expect(slot()).toBeNull()
  answer = null
  await redraw('Covariance, blip again')
  expect(slot()).toBeNull()
})

const menuItem = async (label: string) => {
  await settle()
  ;[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(each => each.textContent?.startsWith(label))!.click()
  await settle(); await settle()
}
const lifecycles = (posts: Array<[string, Record<string, unknown>]>) => posts.filter(([url]) => url.endsWith('/lifecycle')).map(([, body]) => body)

it('moves a family out of misc into a new channel by its top-level\'s channel, at once, and an undo writes back what it had', async () => {
  const { posts } = daemon()
  const errand = card({ id: 'errand', uid: 'E', name: 'Errand', status: 'active', ask: { text: 'Which form?', at: at(1) } })
  const leg = card({ id: 'errand/leg', uid: 'EL', name: 'Leg', orchestrator: 'E', ...working(2) })
  const { host } = await mount([chair, tsz, van, errand, leg])
  // Van waits, so it floats; misc, though its errand waits too, stays at the foot.
  expect(rail(host)).toStrictEqual(['van', 'cmbx', 'misc'])
  host.querySelector('[data-channel="misc"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await menuItem('Move a thread')
  await menuItem('errand')
  // The picker offers the named channels and a new one as typed; misc, where it is now, is not a move.
  const field = document.querySelector<HTMLInputElement>('.kbn-move-field')!
  expect([...document.querySelectorAll('.kbn-move-option:not(:disabled) .kbn-move-name')].map(each => each.textContent)).toStrictEqual(['#cmbx', '#van'])
  field.value = 'Paper work'
  field.dispatchEvent(new Event('input'))
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle(); await settle()
  expect(lifecycles(posts)).toStrictEqual([{ action: 'channel', fiber: 'errand', origin: errand.originId, channel: 'Paper work' }])
  // The thread under it moves with it.
  expect(rail(host)).toStrictEqual(['paper-work', 'van', 'cmbx'])
  document.querySelector<HTMLButtonElement>('.shuttle-toast .toast-undo')!.click()
  await settle(); await settle()
  expect(lifecycles(posts).at(-1)).toStrictEqual({ action: 'channel', fiber: 'errand', origin: errand.originId, channel: null })
  expect(rail(host)).toStrictEqual(['van', 'cmbx', 'misc'])
})

it('archives a channel: every constitution that names it, closed ones too, names none, nothing is tempered, and its live threads speak in misc', async () => {
  const { posts } = daemon()
  const earlier = card({ id: 'cmbx-old', uid: 'C0', name: 'Old cmbx', shuttleChannel: 'cmbx', status: 'closed', column: 'tempered' })
  const { host } = await mount([chair, tsz, mask, beam, van, earlier])
  host.querySelector('[data-channel="channel:cmbx"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await menuItem('Archive #cmbx')
  expect(lifecycles(posts)).toStrictEqual([
    { action: 'channel', fiber: 'cmbx', origin: chair.originId, channel: null },
    { action: 'channel', fiber: 'cmbx-old', origin: earlier.originId, channel: null },
  ])
  expect(rail(host)).toStrictEqual(['van', 'misc'])
  expect(document.querySelector('.shuttle-toast')!.textContent).toContain('#cmbx archived: its threads speak in #misc, or in a channel above them.')
  document.querySelector<HTMLButtonElement>('.shuttle-toast .toast-undo')!.click()
  await settle(); await settle()
  expect(lifecycles(posts).slice(-2).map(body => [body.fiber, body.channel])).toStrictEqual([['cmbx', 'cmbx'], ['cmbx-old', 'cmbx']])
  expect(rail(host)).toStrictEqual(['cmbx', 'van'])
})

it('offers neither Move nor Archive on another person\'s channel, whose fibers nothing here can write', async () => {
  daemon()
  const theirs = card({ id: 'UID', uid: 'UID', name: 'Mask', path: 'pando/mask', from: 'robin', shuttleChannel: 'Robin', status: 'open', effectiveHorizon: 'stashed', modifiedAt: at(1) })
  const { host } = await mount([chair, theirs])
  host.querySelector('[data-channel="channel:robin"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await settle()
  const labels = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)
  expect(labels).toContain('Hide')
  expect(labels.filter(label => /^(Move a thread|Archive)/.test(label ?? ''))).toStrictEqual([])
})

it('takes a move back and says so when the owner refuses it', async () => {
  const { posts } = daemon(['/api/v1/lifecycle'])
  const { host } = await mount([chair, tsz, van])
  host.querySelector('[data-channel="channel:van"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await menuItem('Archive #van')
  expect(lifecycles(posts)).toHaveLength(1)
  expect([rail(host), host.querySelector('.kbn-ch-note, [role="status"]')?.textContent ?? '']).toStrictEqual([['van', 'cmbx'], expect.stringContaining('could not be written')])
})

it('moves to misc a family whose channel comes from a closed constitution it is filed under by writing misc, and leaves misc out of the order', async () => {
  const { posts } = daemon()
  const alpha = card({ id: 'alpha', uid: 'A0', name: 'Alpha', shuttleChannel: 'Alpha', status: 'closed', column: 'tempered' })
  const kid = card({ id: 'alpha/kid', uid: 'AK', name: 'Kid', ...working(2) })
  const stray = card({ id: 'stray', uid: 'ST', name: 'Stray', ...working(3) })
  const { host } = await mount([chair, tsz, alpha, kid, stray])
  host.querySelector('[data-channel="channel:alpha"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await menuItem('Move a thread')
  await menuItem('kid')
  const field = document.querySelector<HTMLInputElement>('.kbn-move-field')!
  // A typed # names the same channel.
  field.value = '#misc'
  field.dispatchEvent(new Event('input'))
  expect([...document.querySelectorAll('.kbn-move-option .kbn-move-name')].map(each => each.textContent)).toStrictEqual(['#misc'])
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle(); await settle()
  expect(lifecycles(posts)).toStrictEqual([{ action: 'channel', fiber: 'alpha/kid', origin: kid.originId, channel: 'misc' }])
  expect(rail(host)).toStrictEqual(['cmbx', 'misc'])
  // Moving a channel to the bottom writes the named channels alone.
  host.querySelector('[data-channel="channel:cmbx"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await menuItem('Move to bottom')
  expect(posts.filter(([url]) => url.endsWith('/channels/order')).at(-1)?.[1]).toStrictEqual({ keys: ['channel:cmbx'] })
})

it('opens a channel on its newest lines, back to the oldest it holds unread, and Earlier shows as many again', async () => {
  const human = { label: 'Sam' }
  const posts = Array.from({ length: 12 }, (_, n) => record({ id: `p${n}`, kind: 'post', fiber: 'C', to: human, text: `Round ${n}.` }, 120 - n * 10))
  const said = (host: HTMLElement) => [...host.querySelectorAll('.kbn-ch-item .kbn-ch-item-text')].map(el => el.textContent?.trim())
  const read = async (seenMinutesAgo: number) => {
    daemon([], undefined, {}, { board: { C: posts }, read: { 'channel:cmbx': { here: Date.now() - seenMinutesAgo * minute } } })
    return mount([chair])
  }
  // Read a moment ago: its newest eight, and Earlier for the four before them.
  const { host, view } = await read(1)
  expect(said(host)).toStrictEqual(posts.slice(4).map(post => post.text))
  expect(host.querySelector('.kbn-ch-earlier-more')?.textContent).toBe('Earlier · 4 more')
  expect(host.querySelector('.kbn-ch-earlier-more')?.getAttribute('title')).toBe('4 earlier lines in this channel')
  host.querySelector<HTMLButtonElement>('.kbn-ch-earlier-more')!.click()
  expect([said(host).length, host.querySelector('.kbn-ch-earlier')]).toStrictEqual([12, null])
  view.unmount(); document.body.replaceChildren()
  // Last read before the third: it opens there, on everything unread.
  const again = await read(105)
  expect(said(again.host)).toStrictEqual(posts.slice(2).map(post => post.text))
  // Earlier reaches back from where the window starts, here past its first two lines.
  again.host.querySelector<HTMLButtonElement>('.kbn-ch-earlier-more')!.click()
  expect(said(again.host).length).toBe(12)
})

it('draws a line Find reaches beyond the window: a picked line marked, and a fold\'s match in hand as the fold lifts', async () => {
  const human = { label: 'Sam' }
  const posts = Array.from({ length: 12 }, (_, n) => record({ id: `p${n}`, kind: 'post', fiber: 'C', to: human, text: `Round ${n}.` }, 120 - n * 10))
  const said = (host: HTMLElement) => [...host.querySelectorAll('.kbn-ch-item .kbn-ch-item-text')].map(el => el.textContent?.trim())
  daemon([], undefined, {}, { board: { C: posts } })
  const { host, view } = await mount([chair])
  expect(said(host)).not.toContain('Round 1.')
  // A Said pick older than the window: drawn, and marked.
  view.show({ channel: 'channel:cmbx', item: 'p1' })
  await settle()
  expect(host.querySelector<HTMLElement>('.kbn-ch-stream > [data-marked] .kbn-ch-item-text')?.textContent?.trim()).toBe('Round 1.')
  view.unmount(); document.body.replaceChildren()
  // A fold searches the whole channel, and lifting it keeps the match in hand drawn.
  daemon([], new Map([['shuttle.channels.seen:channel:cmbx', String(Date.now() - minute)]]), {}, { board: { C: posts } })
  const again = await mount([chair])
  expect(said(again.host)).not.toContain('Round 0.')
  const scope = again.view.findScope()!
  const find = 'inPlace' in scope ? scope.inPlace : undefined
  find!.input('Round 0.')
  expect(said(again.host)).toStrictEqual(['Round 0.'])
  find!.clear()
  expect(said(again.host)).toContain('Round 0.')
})

it('folds the open channel to what Find holds, each match marked, steps between them, and draws it whole again', async () => {
  daemon()
  const { view, host } = await mount()
  const scope = view.findScope()!
  expect(scope.chip).toBe('in #cmbx')
  const find = 'inPlace' in scope ? scope.inPlace : undefined
  const folds = () => [...host.querySelectorAll('.kbn-ch-stream > .kbn-ch-folded')].map(el => el.textContent)
  const marks = () => [...host.querySelectorAll('.kbn-ch-stream mark')].map(el => el.textContent)
  const found = () => host.querySelector<HTMLElement>('.kbn-ch-stream > [data-found]')?.dataset.slug
  // The expert's post and files both say 9σ: its line stays from its start, the rest folds away about them.
  find!.input('9σ')
  expect(stream(host)).toStrictEqual([['tsz', 'start'], ['tsz', 'post', false], ['tsz', 'file', false]])
  expect(folds()).toStrictEqual(['· · · 1 row folded · · ·', '· · · 1 row folded · · ·'])
  expect(marks()).toStrictEqual(['9σ', '9σ'])
  expect(found()).toBe('tsz')
  // Three matches (tsz post, mask ask, tsz file): the newest is in hand, and ↑ goes to mask.
  find!.input('σ')
  expect(stream(host).filter(row => row.length === 3).map(row => row[0])).toStrictEqual(['tsz', 'mask', 'tsz'])
  expect(found()).toBe('tsz')
  find!.step(-1)
  expect(found()).toBe('mask')
  find!.input('nowhere at all')
  expect(host.querySelector('.kbn-ch-stream > .kbn-ch-hush')?.textContent).toBe('Nothing in #cmbx says “nowhere at all”.')
  find!.clear()
  expect(stream(host)).toStrictEqual([['tsz', 'start'], ['tsz', 'post', false], ['tsz', 'file', false], ['beam', 'tick'], ['mask', 'ask', true]])
  expect([folds(), marks(), found()]).toStrictEqual([[], [], undefined])
})

it('opens where Find picked: a hidden channel brought back, the picked line marked', async () => {
  const { posts } = daemon([], new Map(), {}, { dismissed: [`hide:channel:van:${Date.now()}`] })
  const { view, host } = await mount()
  expect(rail(host)).toStrictEqual(['cmbx'])
  const line = `ask:R:${Date.parse(van.ask!.at)}`
  view.show({ channel: 'channel:van', item: line })
  await settle()
  expect(shown(host)).toBe('van')
  expect(posts.at(-1)?.[1]).toMatchObject({ key: expect.stringMatching(/^show:channel:van:\d+$/) })
  expect(host.querySelector<HTMLElement>('.kbn-ch-stream > [data-marked]')?.dataset.slug).toBe('van')
})

it('keeps the reader\'s place while folded: a redraw scrolls only to a new match, and leaving the channel puts Find away', async () => {
  daemon()
  const { view, ctx, host } = await mount()
  const clearFind = vi.fn()
  Object.assign(ctx.workspace!, { clearFind })
  const scope = view.findScope()!
  const find = 'inPlace' in scope ? scope.inPlace : undefined
  const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  const said = (): string | null | undefined => host.querySelector('.kbn-ch [role="status"]')?.textContent
  find!.input('σ')
  expect(scrolled).toHaveBeenCalledTimes(1)
  const count = (view as unknown as { foundRows: string[] }).foundRows.length
  expect(count).toBeGreaterThan(1)
  expect(said()).toBe(`Match ${count} of ${count}`)
  // A poll that redraws the folded stream, a thread renamed, leaves the stream where the reader has it.
  const sig = (view as unknown as { sigs: { stream: string } }).sigs.stream
  view.refresh({ ...ctx, response: board([chair, { ...tsz, name: 'κ × tSZ, renamed' }, mask, beam, van, notes]) }); await settle()
  expect((view as unknown as { sigs: { stream: string } }).sigs.stream, 'the stream was drawn again').not.toBe(sig)
  expect(host.querySelector<HTMLElement>('.kbn-ch-stream > [data-found]')?.dataset.slug).toBe('tsz')
  expect(scrolled).toHaveBeenCalledTimes(1)
  find!.step(-1)
  expect(scrolled).toHaveBeenCalledTimes(2)
  expect(said()).toBe(`Match ${count - 1} of ${count}`)
  find!.input('no such words anywhere')
  expect(said()).toBe('No matches')
  find!.input('σ')
  view.keydown(new KeyboardEvent('keydown', { key: 'j' }))
  expect(shown(host)).toBe('van')
  expect(clearFind).toHaveBeenCalledOnce()
})

it('has an empty Find follow to the channel the rail opens, so its chip names it', async () => {
  daemon()
  const { view, ctx, host } = await mount()
  const followFind = ctx.workspace!.followFind as ReturnType<typeof vi.fn>
  followFind.mockClear()
  view.keydown(new KeyboardEvent('keydown', { key: 'j' }))
  expect(followFind).toHaveBeenCalledOnce()
  expect(view.findScope()?.chip).toBe(`in #${shown(host)}`)
})

it('reads what the stream shows once it rests: the channel\'s mark moves up, and its files are read, the head\'s unread dot with them', async () => {
  const plan: SentFile = { fullPath: '/w/plan.md', basename: 'plan.md', uid: 'C', host: 'local', timestamp: Date.now() - 6 * minute }
  const stored = new Map([['shuttle.workspace.document-seen-baseline', '0']])
  const { posts } = daemon([], stored, {}, { read: { 'channel:cmbx': { here: Date.now() - 60 * minute } } })
  const { view, ctx, host } = await mount(undefined, undefined, [...SENT, plan])
  const { unseenSince } = await import('../workspace/DocumentSeen.js')
  const feeds = (ctx.workspace as unknown as { feeds: { files: (card: { uid?: string }) => unknown[] } }).feeds
  feeds.files = each => each.uid === 'C' ? [{ key: 'local:/w/plan.md', name: 'plan.md', at: plan.timestamp, unread: unseenSince('local:/w/plan.md', plan.timestamp) }] : []
  ctx.response = board([{ ...chair, modifiedAt: new Date().toISOString() }, tsz, mask, beam, van, notes])
  view.refresh(ctx); await settle()
  const count = host.querySelector<HTMLElement>('.kbn-ch-pages [data-part="sends"]')!
  expect(count.hasAttribute('data-unread')).toBe(true)
  await settled()
  // The newest line in sight is the chair's file, sent six minutes ago.
  await written()
  expect(posts.map(([, body]) => body)).toStrictEqual([{ keys: [`read:channel:cmbx:${plan.timestamp}`] }])
  expect(Number(stored.get('shuttle.workspace.document-seen:local:/w/plan.md'))).toBeGreaterThanOrEqual(plan.timestamp)
  expect(stored.has('shuttle.workspace.document-seen:local:/w/tsz/spectrum.svg')).toBe(true)
  expect(count.hasAttribute('data-unread')).toBe(false)
  // Nothing new since: the rail's ring for the channel being read is gone.
  expect(host.querySelector('[data-channel="channel:cmbx"] .kbn-ch-pick-unread')).toBeNull()
})

it('draws New before what arrived since the channel was last read, keeps it for the visit, and Escape marks non-question lines read while keeping unanswered questions loud', async () => {
  const { read } = daemon([], undefined, {}, { read: { 'channel:cmbx': { here: Date.now() - 16 * minute }, 'channel:van': { here: Date.now() - 60 * minute } } })
  const { view, host } = await mount()
  const divider = () => host.querySelector<HTMLElement>('.kbn-ch-stream > .kbn-ch-new')
  expect(divider()?.textContent).toBe('New')
  expect((divider()!.nextElementSibling as HTMLElement).dataset.slug).toBe('tsz')
  expect((divider()!.previousElementSibling as HTMLElement).dataset.slug).toBe('tsz')
  // Reading moves the seen mark, and New stands until the visit ends.
  await settled()
  expect(divider()).not.toBeNull()
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(true)
  await settle()
  // Calm lines are marked read and New clears, while mask's unanswered question stays loud.
  expect([divider(), read.M, read.R, host.querySelector('[data-channel="channel:cmbx"] .kbn-ch-pick-mark')?.textContent]).toStrictEqual([null, undefined, undefined, '1'])
  expect(document.querySelector('.shuttle-toast')?.textContent).toContain('Marked #cmbx read. 1 unanswered question stays loud.')
  // Pressing Escape again when only unanswered questions remain warns instead of marking read.
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(true)
  await settle()
  expect(document.querySelector('.shuttle-toast')?.textContent).toContain('#cmbx has 1 unanswered question')
  // Shift-Escape when only unanswered questions remain leaves them loud.
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true }))).toBe(true)
  await settle()
  expect(read.R).toBeUndefined()
  expect([...document.querySelectorAll('.shuttle-toast')].at(-1)?.textContent).toContain('2 unanswered questions stay loud')
})

it('offers Mark as read and Mark all read in a channel\'s menu while something quietable is unread, and omits Mark as read when only unanswered questions remain', async () => {
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(40) })
  const vanClose = card({ id: 'van', uid: 'R', name: 'Moving house', shuttleChannel: 'van', column: 'awaitingReview', status: 'closed', closedAt: at(30) })
  daemon()
  const { host } = await mount([chair, tsz, mask, beam, cov, vanClose])
  const labels = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(each => each.textContent)
  const menuOf = async (name: string) => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    const pick = [...host.querySelectorAll<HTMLButtonElement>('.kbn-ch-pick')].find(el => el.querySelector('.kbn-ch-pick-name')?.textContent === name)!
    pick.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
    await settle()
  }
  await menuOf('van')
  expect(labels().slice(0, 3)).toStrictEqual(['Mark as read', 'Mark all read', 'Hide'])
  await menuItem('Mark as read')
  await settle()
  await menuOf('van')
  // #cmbx still has cov (close for review) to mark read.
  expect(labels().slice(0, 2)).toStrictEqual(['Mark all read', 'Hide'])
  await menuItem('Mark all read')
  await settle()
  await menuOf('cmbx')
  // #cmbx still has mask's unanswered question, so Mark as read is not offered.
  expect(labels()[0]).toBe('Hide')
  expect(host.querySelector('[data-channel="channel:cmbx"] .kbn-ch-pick-mark')?.textContent).toBe('1')
})

it('gives a close for review its verdict in place: Temper and Discard write the transition and open nothing, and the close stays in the stream', async () => {
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(40), outcome: 'Validated.', reviewMark: { note: 'Agrees to 4%.', at: at(40) } })
  const { posts } = daemon()
  const { ctx, host, openFromDesk } = await mount([chair, tsz, mask, beam, cov])
  const verdicts = () => [...item(host, 'cov').querySelectorAll<HTMLButtonElement>('.kbn-ch-actions > .kbn-ch-verdict')]
  expect(verdicts().map(each => [each.textContent, each.dataset.verdict])).toStrictEqual([['Temper', 'tempered'], ['Discard', 'composted']])
  verdicts()[0].click()
  await settle(); await settle()
  expect(posts.filter(([url]) => !url.includes('/board/'))).toStrictEqual([['/api/v1/transition', { fiber_id: 'cmbx/cov', target: 'tempered', origin: cov.originId, actor: 'board' }]])
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/api/v1/go'))).toBe(false)
  expect([openFromDesk.mock.calls.length, vi.mocked(ctx.requestRefresh).mock.calls.length > 0, item(host, 'cov').isConnected]).toStrictEqual([0, true, true])
  expect(document.querySelector('.shuttle-toast')?.textContent).toContain('Tempered cov.')
})

it('gives a refused verdict its button back and says why', async () => {
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(40), outcome: 'Validated.', reviewMark: { note: 'Agrees to 4%.', at: at(40) } })
  daemon(['/api/v1/transition'])
  const { host } = await mount([chair, tsz, mask, beam, cov])
  const discard = item(host, 'cov').querySelector<HTMLButtonElement>('[data-verdict="composted"]')!
  discard.click()
  expect(discard.disabled).toBe(true)
  await settle(); await settle()
  expect([discard.disabled, host.querySelector('.kbn-ch-note')!.textContent]).toStrictEqual([false, expect.stringContaining('Discard failed on cov')])
})

it('opens a line\'s acts at a right-click on it, focusing its item button, and preserves the native menu when the host offers none', async () => {
  daemon()
  const { ctx, host, openFromDesk } = await mount()
  const row = item(host, 'mask')
  // Without host itemMenu, the native context menu is not swallowed.
  const native = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 })
  row.querySelector('.kbn-ch-item-text')!.dispatchEvent(native)
  expect(native.defaultPrevented).toBe(false)
  const itemMenu = vi.fn()
  ;(ctx as { itemMenu?: unknown }).itemMenu = itemMenu
  const handled = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 })
  row.querySelector('.kbn-ch-item-text')!.dispatchEvent(handled)
  const who = row.querySelector<HTMLElement>('[data-item]')!
  expect(handled.defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(who)
  expect(itemMenu).toHaveBeenCalledWith(mask, who, { x: 30, y: 40 })
  expect(openFromDesk).not.toHaveBeenCalled()
})

it('closes an open inline-verdict confirmation on unmount and submits no transition', async () => {
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', workerState: 'running', closedAt: at(40), outcome: 'Validated.', reviewMark: { note: 'Agrees to 4%.', at: at(40) } })
  const { posts } = daemon()
  const { view, host } = await mount([chair, tsz, mask, beam, cov])
  const temper = item(host, 'cov').querySelector<HTMLButtonElement>('[data-verdict="tempered"]')!
  temper.click()
  await settle()
  expect(document.querySelector('.kbn-confirm')).not.toBeNull()
  view.unmount()
  await settle()
  expect(document.querySelector('.kbn-confirm')).toBeNull()
  expect(posts.filter(([url]) => url === '/api/v1/transition')).toStrictEqual([])
})

it('batches Mark all read across multiple waiting posts under one undo that restores all of them', async () => {
  const human = { label: 'Sam' }, p1 = Date.now() - 4 * minute, p2 = Date.now() - 3 * minute
  const vanQuiet = card({ id: 'van', uid: 'R', name: 'Moving house', shuttleChannel: 'van', ...idle(3) })
  daemon([], undefined, {}, {
    board: {
      C: [...BOARD.C, { ...record({ id: 'b5', kind: 'post', fiber: 'C', to: human, text: 'Chair post.' }, 4), timestamp: p1 }],
      R: [{ ...record({ id: 'u1', kind: 'post', fiber: 'R', to: human, text: 'Van post.' }, 3), timestamp: p2 }],
    },
    waiting: { C: { id: 'b5', at: p1 }, R: { id: 'u1', at: p2 } },
  })
  const { view, ctx } = await mount([chair, tsz, beam, vanQuiet])
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true }))).toBe(true)
  await settle()
  expect([ctx.workspace!.board.waiting.has('C'), ctx.workspace!.board.waiting.has('R')]).toStrictEqual([false, false])
  const toast = document.querySelector('.shuttle-toast')!
  expect(toast.textContent).toContain('Marked all channels read.')
  toast.querySelector<HTMLButtonElement>('.toast-undo')!.click()
  await settle()
  expect([ctx.workspace!.board.waiting.has('C'), ctx.workspace!.board.waiting.has('R')]).toStrictEqual([true, true])
})

// Every poll composed the whole stream of every channel in the rail to count what was new in it.
it('a poll composes no channel the rail shows as read, only the open one', async () => {
  const quiet = Array.from({ length: 6 }, (_, n) => card({ id: `quiet${n}`, uid: `Q${n}`, name: `Quiet ${n}`, shuttleChannel: `quiet${n}`, ...idle(10) }))
  daemon()
  const { view, ctx, host } = await mount([chair, tsz, ...quiet])
  expect(rail(host)).toHaveLength(7)
  // A stream asks each of its constitutions when it was launched.
  const marks = vi.spyOn(ctx.workspace!.feeds, 'marks')
  view.refresh(ctx)
  const open = shown(host)
  expect([...new Set(marks.mock.calls.map(([each]) => each.shuttleChannel ?? 'cmbx'))]).toStrictEqual([open])
})

/**
 * 1 January 2027, 19:09 UTC, in #cmbx: a post and a close stood for review when the channel was marked read, a second
 * close had been written on another host and had not reached this daemon, and the count was higher after a refresh.
 */
it('leaves a channel marked read with no count on every device, and only what the page had not shown counts again, though it was written before the mark', async () => {
  const human = { label: 'Sam' }, now = Date.now()
  const line = (id: string, kind: string, fiber: string, minutes: number, over: Partial<BoardRecord> = {}): BoardRecord => ({ ...record({ id, kind, fiber, to: human, text: id }, minutes), timestamp: now - minutes * minute, ...over })
  const closed = (uid: string, minutes: number) => card({ id: `cmbx/${uid}`, uid, name: uid, orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(minutes) })
  const early = line('early', 'closed', 'figure', 500), post = line('post', 'post', 'C', 3)
  const late = line('late', 'closed', 'tests', 2, { received_at: now + minute })
  const kept = { board: { C: [early, post] }, waiting: { figure: { id: 'early', at: early.timestamp }, C: { id: 'post', at: post.timestamp } } as Record<string, { id: string; at: number }>, read: {} }
  daemon([], undefined, {}, kept)
  const cards = [chair, closed('figure', 500)]
  const { view, ctx, host } = await mount(cards, undefined, [])
  const count = (from: HTMLElement) => [...from.querySelectorAll('[data-channel="channel:cmbx"] :is(.kbn-ch-pick-mark, .kbn-ch-pick-unread)')].map(each => each.textContent)
  expect(count(host)).toStrictEqual(['2'])
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(true)
  await settle(); await settle()
  delete kept.waiting.C
  expect(count(host)).toStrictEqual([])
  // A refresh and a second device agree, and the close can still be judged.
  const again = await mount(cards, new ChannelsView(), [])
  expect([count(again.host), [...item(again.host, 'figure').querySelectorAll('.kbn-ch-actions > button')].map(each => each.textContent)]).toStrictEqual([[], ['Temper', 'Discard']])
  // The close on its way arrives, and with it a post that had reached the daemon and not yet this page: they alone count.
  kept.board.C.push(late, line('told', 'post', 'figure', 4, { to: { fiber: 'C' }, received_at: now - 1000 })); kept.waiting.tests = { id: 'late', at: late.timestamp }
  ctx.response = board([...cards, closed('tests', 2)])
  view.refresh(ctx); await settle(); await settle()
  expect([count(host), [...host.querySelectorAll<HTMLElement>('.kbn-ch-item[data-waiting]')].map(each => each.dataset.slug)]).toStrictEqual([['1', '1'], ['tests']])
})

it('counts a thread again when it posts to the human after its close for review was put down', async () => {
  const posted = Date.now() - minute
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(40) })
  daemon([], undefined, {}, { read: { 'channel:cmbx': { here: Date.now() }, V: { here: Date.parse(cov.closedAt!) } }, board: { C: [...BOARD.C, { ...record({ id: 'b6', kind: 'post', fiber: 'V', to: { label: 'Sam' }, text: 'It is urgent now.' }, 1), timestamp: posted }] }, waiting: { V: { id: 'b6', at: posted } } })
  const { view, host } = await mount([chair, cov])
  const gold = () => host.querySelector('[data-channel="channel:cmbx"] .kbn-ch-pick-mark')?.textContent
  expect(gold()).toBe('1')
  view.keydown(new KeyboardEvent('keydown', { key: 'Escape' })); await settle()
  expect(gold()).toBeUndefined()
})

it('a mark the daemon does not take stands, says so, and is written by the next page', async () => {
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(40) })
  const fail = ['/channels/dismiss'], stored = new Map<string, string>()
  const { posts, read } = daemon(fail, stored)
  const { view, host } = await mount([chair, tsz, beam, cov])
  const count = (from: HTMLElement) => from.querySelector('[data-channel="channel:cmbx"] .kbn-ch-pick-mark')
  expect(count(host)).not.toBeNull()
  view.keydown(new KeyboardEvent('keydown', { key: 'Escape' }))
  await settle(); await settle()
  expect([count(host), host.querySelector('.kbn-ch-note')!.textContent, read.V]).toStrictEqual([null, expect.stringMatching(/not saved yet; trying again\.$/), undefined])
  // Reloaded while the daemon still refuses, the mark stands; once it answers, it is saved.
  fail.length = 0
  const again = await mount([chair, tsz, beam, cov], new ChannelsView())
  expect([count(again.host), again.host.querySelector('.kbn-ch-note')!.textContent]).toStrictEqual([null, ''])
  expect(read.V).toStrictEqual({ here: Date.parse(cov.closedAt!) })
  expect(posts.length).toBeGreaterThan(1)
  expect([...stored.keys()].filter(key => key.startsWith('shuttle.marks.unsaved:'))).toStrictEqual([])
})

it('floats multiple old open questions to the foot without pulling old history into the window, and e on a focused question answers it', async () => {
  const human = { label: 'Sam' }
  const oldAsk = card({ id: 'cmbx/old-ask', uid: 'OA', name: 'Old question', orchestrator: 'C', status: 'active', ask: { text: 'Still open from 12 rounds ago?', at: at(200) } })
  const postsList = Array.from({ length: 12 }, (_, n) => record({ id: `p${n}`, kind: 'post', fiber: 'C', to: human, text: `Round ${n}.` }, 120 - n * 10))
  const { posts } = daemon([], undefined, {}, { board: { C: postsList }, read: { 'channel:cmbx': { here: Date.now() - minute } } })
  const { view, host } = await mount([chair, mask, oldAsk], undefined, [])
  // The 200m-old open ask floats to the foot without pulling the 4 earlier posts into the initial 8-item window.
  expect(host.querySelector('.kbn-ch-earlier-more')?.textContent).toBe('Earlier · 4 more')
  expect(host.querySelector('.kbn-ch-asks-sep')?.textContent).toBe('2 open questions')
  const floated = [...host.querySelectorAll<HTMLElement>('.kbn-ch-item[data-floated]')]
  expect(floated.map(each => each.dataset.slug)).toStrictEqual(['old-ask', 'mask'])
  // Focusing a floated question and pressing e marks it answered via ask-clear.
  floated[0].querySelector<HTMLElement>('[data-item]')!.focus()
  expect(view.keydown(new KeyboardEvent('keydown', { key: 'e' }))).toBe(true)
  await settle(); await settle()
  expect(posts.filter(([url]) => url.endsWith('/lifecycle')).at(-1)).toStrictEqual(['/api/v1/lifecycle', { action: 'ask-clear', fiber: 'cmbx/old-ask', origin: oldAsk.originId }])
  expect(host.querySelector('.kbn-ch-asks-sep')?.textContent).toBe('Open question')
})
