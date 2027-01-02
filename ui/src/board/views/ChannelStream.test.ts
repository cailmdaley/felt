// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { BoardRecord } from '../boardFeed.js'
import { composeStream, runningIn, type Channel } from '../channels.js'
import type { SentFile } from '../sentFiles.js'
import { card } from '../testFixtures.js'
import { ChannelStream, type ChannelStreamHost } from './ChannelStream.js'

const streams: ChannelStream[] = []
afterEach(() => {
  for (const s of streams) s.dispose()
  streams.length = 0
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const now = Date.now()
const chair = card({ id: 'fam', uid: 'F', name: 'Family chair', status: 'active', workerState: 'running', runtimePhase: 'waiting', shuttleKind: 'oneshot', sessionUuid: 's1' })
const worker = card({ id: 'fam/sub', uid: 'S', name: 'Sub worker', orchestrator: 'F', status: 'active', workerState: 'running', runtimePhase: 'working', shuttleKind: 'oneshot', sessionUuid: 's2', ask: { text: 'Use 5σ?', at: new Date(now - 2_000).toISOString() } })
const channel: Channel = {
  key: 'family:F', name: 'fam', title: 'Family chair', misc: false, seat: chair, spelling: '',
  declarers: [], members: [chair, worker], heads: [chair], everyone: [chair, worker], families: ['F'],
  newest: 0, waiting: true, owed: 0, asks: 0, open: 0, active: now, pinned: false, hidden: 0, listed: true,
}
const post = (id: string, ago: number, over: Partial<BoardRecord> = {}): BoardRecord =>
  ({ id, kind: 'post', fiber: 'S', by: { fiber: 'S' }, to: { label: 'human' }, text: `Line ${id}.`, timestamp: now - ago, originName: 'local', ...over })

/** A stream drawn from `records` and `files` into the page, with `host` over a quiet default. */
function drawn(records: BoardRecord[], { files = [], host = {}, seen, scope = channel }: { files?: SentFile[]; host?: Partial<ChannelStreamHost>; seen?: number; scope?: Channel } = {}) {
  const whole = composeStream({ channel: scope, records, files, waits: new Map(), launches: c => c.uid === 'S' ? [now - 60_000] : [], now, reachMs: 14 * 86_400_000 })
  const stream = new ChannelStream({ shuttleBase: '', awake: () => true, openCard: vi.fn(), openFile: vi.fn(), lead: async () => undefined, onRedraw: vi.fn(), ...host })
  streams.push(stream)
  document.body.append(stream.el)
  if (seen !== undefined) stream.reset({ here: seen })
  const input = { key: scope.key, label: '#fam', whole, everyone: scope.everyone, running: runningIn(scope), waits: new Map(), records, launches: (c: { uid?: string }) => c.uid === 'S' ? [now - 60_000] : [], parentOf: () => undefined, now }
  stream.render(input)
  return { stream, input }
}

it('ChannelStream renders posts, floats open questions to the foot with Answered, and keeps history calm with no ✓', () => {
  const openCard = vi.fn(), clearLine = vi.fn(), answerQuestion = vi.fn()
  const { stream } = drawn([post('r1', 10_000, { text: 'First measurement done.' }), post('r2', 1_000, { text: 'Later post after ask.' })], { host: { openCard, clearLine, answerQuestion } })
  const items = [...stream.el.querySelectorAll<HTMLElement>('.kbn-ch-item')]
  // Even though the ask is older than r2, it floats to the foot under the Open question separator.
  expect(items.map(el => [el.dataset.kind, el.hasAttribute('data-floated')])).toStrictEqual([['post', false], ['post', false], ['ask', true]])
  expect(stream.el.querySelector('.kbn-ch-asks-sep')?.textContent).toBe('Open question')
  expect(stream.el.querySelector('.kbn-ch-margin svg')).not.toBeNull()
  expect(stream.el.querySelector('.kbn-ch-count-n')!.textContent).toBe('2')

  items[0]!.querySelector<HTMLButtonElement>('[data-item]')!.click()
  expect(openCard).toHaveBeenCalledWith(worker, 'item:r1')

  expect(items[0]!.querySelector('.kbn-ch-clear')).toBeNull()
  expect(items[2]!.querySelector('.kbn-ch-clear')).toBeNull()
  const answer = items[2]!.querySelector<HTMLButtonElement>('.kbn-ch-answer')!
  expect([answer.textContent, answer.title, answer.getAttribute('aria-label')]).toStrictEqual(['Answered', 'Mark answered: clears the question, stays in channel', 'Mark Sub worker\'s question answered'])
  answer.click()
  expect(answerQuestion).toHaveBeenCalledTimes(1)
  expect([answerQuestion.mock.calls[0][0].kind, answer.disabled]).toStrictEqual(['ask', true])
  expect(clearLine).not.toHaveBeenCalled()
  expect(openCard).toHaveBeenCalledTimes(1)
})

it('draws Temper and Discard on a close for review, disabling both on click so they cannot race, and keeps them disabled while verdictBusy holds', () => {
  const reviewed = card({ id: 'fam/cov', uid: 'C', name: 'Covariance', orchestrator: 'F', status: 'closed', column: 'awaitingReview', closedAt: new Date(now - 20_000).toISOString(), reviewMark: { note: 'Validated to 4%.', at: new Date(now - 20_000).toISOString() } })
  const scope = { ...channel, members: [chair, reviewed], everyone: [chair, reviewed] }
  const openCard = vi.fn(), verdict = vi.fn()
  let busy = false
  const { stream, input } = drawn([], { scope, host: { openCard, verdict, verdictBusy: () => busy } })
  const close = () => stream.el.querySelector<HTMLElement>('.kbn-ch-item[data-kind="close"]')!
  expect(close().hasAttribute('data-waiting')).toBe(true)
  const buttons = [...close().querySelectorAll<HTMLButtonElement>('.kbn-ch-actions > .kbn-ch-verdict')]
  expect(buttons.map(each => [each.textContent, each.dataset.verdict])).toStrictEqual([['Temper', 'tempered'], ['Discard', 'composted']])
  busy = true
  buttons[0].click()
  expect(buttons.map(each => each.disabled)).toStrictEqual([true, true])
  buttons[1].click()
  expect(verdict.mock.calls.map(([item, target]) => [item.card.id, target])).toStrictEqual([['fam/cov', 'tempered']])
  // A redraw while the verdict is in flight keeps both buttons disabled.
  stream.render(input)
  expect([...close().querySelectorAll<HTMLButtonElement>('.kbn-ch-verdict')].map(each => each.disabled)).toStrictEqual([true, true])
  expect(openCard).not.toHaveBeenCalled()
})

it('opens a line\'s acts at a right-click on it, focusing its item button and preserving the native menu when the host declines', () => {
  const openCard = vi.fn(), itemMenu = vi.fn()
  const { stream } = drawn([post('r1', 10_000)], { host: { openCard, itemMenu } })
  const row = stream.el.querySelector<HTMLElement>('.kbn-ch-item')!
  const who = row.querySelector<HTMLElement>('[data-item]')!
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
  row.querySelector('.kbn-ch-item-text')!.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(who)
  expect(itemMenu).toHaveBeenCalledWith(worker, who, { x: 40, y: 50 })
  expect(openCard).not.toHaveBeenCalled()
  // Returning false leaves the browser's own context menu alone.
  itemMenu.mockReturnValueOnce(false)
  const native = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
  row.querySelector('.kbn-ch-item-text')!.dispatchEvent(native)
  expect(native.defaultPrevented).toBe(false)
})

it('draws New before the first line that arrived since the reader last had the scope in sight, and puts it away when marked read', () => {
  const records = [post('r1', 50_000), post('r2', 40_000), post('r3', 30_000, { received_at: now - 5_000 })]
  const { stream } = drawn(records, { seen: now - 20_000 })
  const rows = [...stream.el.children].filter(row => row.matches('.kbn-ch-item, .kbn-ch-new'))
  expect(rows.map(row => row.classList.contains('kbn-ch-new') ? 'New' : (row as HTMLElement).querySelector<HTMLElement>('[data-item]')!.dataset.item))
    .toStrictEqual(['item:r1', 'item:r2', 'New', 'item:r3', expect.stringMatching(/^item:ask:/)])
  expect(stream.el.querySelector('.kbn-ch-new')!.getAttribute('role')).toBe('separator')
  stream.clearNewDivider()
  expect(stream.el.querySelector('.kbn-ch-new')).toBeNull()
  // A scope never read here draws none.
  expect(drawn(records).stream.el.querySelector('.kbn-ch-new')).toBeNull()
})

it('opens at New when what is new runs past a screen, else at the foot', () => {
  const records = Array.from({ length: 6 }, (_, i) => post(`r${i}`, 60_000 - i * 5_000))
  const geometry = (stream: ChannelStream, divider: number) => {
    Object.defineProperty(stream.el, 'scrollHeight', { configurable: true, get: () => 2_000 })
    Object.defineProperty(stream.el, 'clientHeight', { configurable: true, get: () => 400 })
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('kbn-ch-new') ? divider : 0 })
  }
  const tall = new ChannelStream({ shuttleBase: '', awake: () => true, openCard: vi.fn(), openFile: vi.fn(), lead: async () => undefined, onRedraw: vi.fn() })
  streams.push(tall)
  document.body.append(tall.el)
  geometry(tall, 600)
  tall.reset({ here: now - 52_000 })
  const { input } = drawn(records)
  tall.render(input)
  expect([tall.el.scrollTop, tall.following]).toStrictEqual([588, false])
  vi.restoreAllMocks()
  const short = new ChannelStream({ shuttleBase: '', awake: () => true, openCard: vi.fn(), openFile: vi.fn(), lead: async () => undefined, onRedraw: vi.fn() })
  streams.push(short)
  document.body.append(short.el)
  geometry(short, 1_800)
  short.reset({ here: now - 52_000 })
  short.render(input)
  expect([short.el.scrollTop, short.following]).toStrictEqual([2_000, true])
})

it('reads what it shows once it rests: the newest arrival in sight and its files, never a passing glimpse or a hidden page', () => {
  vi.useFakeTimers()
  const files: SentFile[] = [{ fullPath: '/w/deck.html', basename: 'deck.html', uid: 'S', timestamp: now - 8_000 }]
  const onSeen = vi.fn()
  let awake = true
  const { stream } = drawn([post('r1', 30_000)], { files, host: { onSeen, awake: () => awake }, seen: now - 60_000 })
  // A scroll that moves on before the stream rests reads nothing.
  vi.advanceTimersByTime(200)
  stream.el.dispatchEvent(new Event('scroll'))
  vi.advanceTimersByTime(200)
  expect(onSeen).not.toHaveBeenCalled()
  vi.advanceTimersByTime(150)
  expect(onSeen).toHaveBeenCalledTimes(1)
  const [{ upTo, files: read }] = onSeen.mock.calls[0]
  // Floated open questions are excluded from sight-read settlement; upTo tracks the newest chronological line (deck.html).
  expect(upTo).toBe(now - 8_000)
  expect(read).toStrictEqual([{ key: expect.stringContaining('deck.html'), at: now - 8_000 }])
  // Asleep (the reader over it), it reads nothing.
  awake = false
  stream.look()
  vi.advanceTimersByTime(400)
  expect(onSeen).toHaveBeenCalledTimes(1)
  // Reset to another scope, a pending look is dropped.
  awake = true
  stream.look()
  stream.reset({ here: now })
  vi.advanceTimersByTime(400)
  expect(onSeen).toHaveBeenCalledTimes(1)
})

it('holds initial positioning and read settlement until family history is ready', () => {
  vi.useFakeTimers()
  const onSeen = vi.fn()
  const stream = new ChannelStream({ shuttleBase: '', awake: () => true, onSeen, openCard: vi.fn(), openFile: vi.fn(), lead: async () => undefined, onRedraw: vi.fn() })
  streams.push(stream)
  document.body.append(stream.el)
  Object.defineProperty(stream.el, 'scrollHeight', { configurable: true, get: () => 2_000 })
  Object.defineProperty(stream.el, 'clientHeight', { configurable: true, get: () => 400 })
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('kbn-ch-new') ? 600 : 0 })
  stream.reset({ here: now - 52_000 })
  // Provisional render (only synthetic ask) while family history is still loading: neither scrolls to foot nor marks read.
  const provisional = drawn([]).input
  stream.render({ ...provisional, ready: false })
  vi.advanceTimersByTime(500)
  expect([stream.el.scrollTop, onSeen.mock.calls.length]).toStrictEqual([0, 0])
  // Once history arrives, initial positioning opens at the New divider instead of skipping to the foot.
  const full = drawn(Array.from({ length: 6 }, (_, i) => post(`r${i}`, 60_000 - i * 5_000))).input
  stream.render({ ...full, ready: true })
  expect([stream.el.scrollTop, stream.following]).toStrictEqual([588, false])
})

it('does not let a late remote arrival at the top mark offscreen unread posts below it read', () => {
  vi.useFakeTimers()
  const onSeen = vi.fn()
  // r1 has an older writer timestamp (displayed first) but arrived AFTER r2 (received_at > r2.timestamp).
  const records = [
    post('r1', 50_000, { received_at: now - 5_000 }),
    post('r2', 40_000, { received_at: now - 20_000 }),
    post('r3', 30_000, { received_at: now - 10_000 }),
  ]
  const { stream } = drawn(records, { host: { onSeen }, seen: now - 60_000 })
  Object.defineProperty(stream.el, 'scrollHeight', { configurable: true, get: () => 1_200 })
  Object.defineProperty(stream.el, 'clientHeight', { configurable: true, get: () => 300 })
  stream.el.scrollTop = 0
  stream.el.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
  const items = [...stream.el.querySelectorAll<HTMLElement>('.kbn-ch-item')]
  // Only r1 (arrived now - 5s) is on screen; r2 (arrived now - 20s) and r3 (arrived now - 10s) are offscreen below.
  items[0].getBoundingClientRect = () => new DOMRect(0, 10, 400, 80)
  for (const offscreen of items.slice(1)) offscreen.getBoundingClientRect = () => new DOMRect(0, 500, 400, 80)
  stream.look()
  vi.advanceTimersByTime(400)
  expect(onSeen).not.toHaveBeenCalled()
})

it('keeps a substantive close item and its ending station distinct when both share a record id', () => {
  const closedWorker = card({ id: 'fam/sub', uid: 'S', name: 'Sub worker', orchestrator: 'F', status: 'closed', column: 'orchestratorReview', closedAt: new Date(now - 5_000).toISOString(), outcome: 'Posterior draws beat the flat box.' })
  const scope = { ...channel, members: [chair, closedWorker], everyone: [chair, closedWorker] }
  const itemMenu = vi.fn()
  const closeRecord: BoardRecord = { id: 'close-1', kind: 'closed', fiber: 'S', by: { fiber: 'S' }, to: { fiber: 'F' }, text: 'Posterior draws beat the flat box.', timestamp: now - 5_000, originName: 'local' }
  const { stream, input } = drawn([closeRecord], { scope, host: { itemMenu } })

  const itemRow = stream.el.querySelector<HTMLElement>('.kbn-ch-item[data-kind="close"]')!
  const endStation = stream.el.querySelector<HTMLElement>('.kbn-ch-station.kbn-ch-st-end')!
  expect(itemRow).not.toBeNull()
  expect(endStation).not.toBeNull()
  expect(itemRow).not.toBe(endStation)
  expect(itemRow.hasAttribute('data-waiting')).toBe(false)
  expect(itemRow.querySelector('.kbn-ch-verdict')).toBeNull()

  // Context menu resolves the close item cleanly via rowKey (not overwritten by the end station).
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })
  itemRow.querySelector('.kbn-ch-item-text')!.dispatchEvent(event)
  expect(itemMenu).toHaveBeenCalledTimes(1)

  // Redraw keeps both nodes distinct and intact.
  stream.render({ ...input, now: now + 1_000 })
  expect(stream.el.querySelectorAll('.kbn-ch-item[data-kind="close"]')).toHaveLength(1)
  expect(stream.el.querySelectorAll('.kbn-ch-station.kbn-ch-st-end')).toHaveLength(1)
})
