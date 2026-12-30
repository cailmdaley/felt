// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { Wait } from './boardFeed.js'
import { deskOrder } from './deskOrdering.js'
import { KanbanSurfaceRenderer } from './KanbanSurfaces.js'
import { parseCompositeFeed } from './KanbanComposite.js'
import { buildKanbanResponseFromComposite } from './KanbanReadModel.js'
import { dispatchIneligibleReason } from './KanbanModalShared.js'
import type { KanbanCard, KanbanOriginStaleness } from './KanbanTypes.js'
import { card } from './testFixtures.js'
import { ThreadIndex } from './threads.js'

afterEach(() => { document.body.replaceChildren() })

const node = (id: string, over: Partial<KanbanCard> = {}): KanbanCard =>
  card({ id, uid: id, shuttleKind: 'oneshot', status: 'active', orchestrator: id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : undefined, ...over })
const cards = [node('hub', { ask: { text: 'Ship it?', at: '2026-11-15T10:00:00Z' } }), node('hub/a'), node('hub/a/b'), node('hub/a/b/c')]
function draw(waits: Map<string, Wait>, clear = vi.fn(), openDetail = vi.fn()) {
  const index = new ThreadIndex(cards)
  const desk = new KanbanSurfaceRenderer({ waits: () => waits, openDetail, clear }).renderDesk(deskOrder(index, waits))
  document.body.append(desk)
  const lines = [...desk.querySelectorAll<HTMLElement>('.kbn-family-head, .kbn-family-line')]
  return { desk, lines, clear, openDetail, said: lines.map(line => [line.querySelector('.thread-row-slug')?.textContent ?? null, line.querySelector('.thread-row-doing')!.textContent!.trim(), !!line.querySelector('.kbn-ch-clear')]) }
}

it('draws a waiting post three levels down on its family\'s one card, its ✓ writing the clear and opening nothing', () => {
  const { lines, said, clear, openDetail } = draw(new Map([['hub/a/b/c', { id: 'p', at: Date.parse('2026-11-16T10:00:00Z'), kind: 'post', text: 'The cut is in.' }]]))
  // The top-level's own line heads the card; under it each member that waits, a thread row naming its thread.
  expect(said).toStrictEqual([['hub', 'Ship it?', false], ['c', 'The cut is in.', true]])
  lines[1].querySelector<HTMLButtonElement>('.kbn-ch-clear')!.click()
  expect(clear).toHaveBeenCalledExactlyOnceWith(cards[3])
  expect(openDetail).not.toHaveBeenCalled()
  lines[1].querySelector<HTMLElement>('.thread-row-doing')!.click()
  expect(openDetail).toHaveBeenLastCalledWith(cards[3], expect.any(MouseEvent))
})

it('offers no ✓ on a line whose kind the board has not read yet', () => {
  const { said } = draw(new Map([['hub/a/b/c', { id: 'p', at: Date.parse('2026-11-16T10:00:00Z') }]]))
  expect(said[1]).toStrictEqual(['c', 'waiting', false])
})

it('draws the live sections, then the shelf, each named, a shelf card without the word its section already says', () => {
  const quiet = [node('plan', { status: 'open' }), node('later', { status: 'open', effectiveHorizon: 'stashed' }), node('referee', { status: 'open', shuttleSeat: true, shuttleRole: 'referee' }), node('watch', { status: 'open', shuttleKind: 'standing', effectiveHorizon: 'stashed' }), node('chair', { status: 'open', shuttleKind: 'standing', shuttleSeat: true, shuttleRole: 'chair', effectiveHorizon: 'stashed' })]
  const index = new ThreadIndex(quiet)
  const desk = new KanbanSurfaceRenderer({ waits: () => new Map(), openDetail: vi.fn(), clear: vi.fn() }).renderDesk(deskOrder(index, new Map()))
  const titles = (scope: string) => [...desk.querySelectorAll(`${scope} > .kbn-col`)].map(col => col.querySelector('.kbn-col-title')!.textContent)
  expect(titles('.kbn-now-board')).toStrictEqual(['Waiting on you', 'Working', 'Awaiting review'])
  expect(titles('.kbn-desk-shelf')).toStrictEqual(['Drafts', 'Resting', 'Roles & standing'])
  const meta = (id: string) => desk.querySelector(`.kbn-family[data-card-uid="${id}"] .kbn-family-meta`)?.textContent ?? ''
  // A standing seat at rest says its schedule is paused.
  expect([meta('plan'), meta('later'), meta('referee'), meta('watch'), meta('chair')]).toStrictEqual(['', '', '', 'paused', 'paused'])
  // With nothing to say of itself a quiet row is its name and its age, and an empty section is marked so.
  expect(desk.querySelector('.kbn-family[data-card-uid="plan"] .thread-row-doing')!.textContent).toBe('')
  expect([...desk.querySelectorAll<HTMLElement>('.kbn-col[data-empty]')].map(col => col.dataset.column)).toStrictEqual(['waiting', 'working', 'review'])
})

it('heads a family with its top-level\'s own waiting line, names what works under it, and never repeats it below', () => {
  const lone = [node('move', { ask: { text: 'Which van?', at: '2026-11-15T10:00:00Z' } }), node('trip', { ask: { text: 'Which train?', at: '2026-11-15T09:00:00Z' } }), node('trip/bags', { workerState: 'running', runtimePhase: 'working' })]
  const index = new ThreadIndex(lone)
  const desk = new KanbanSurfaceRenderer({ waits: () => new Map(), openDetail: vi.fn(), clear: vi.fn() }).renderDesk(deskOrder(index, new Map()))
  const move = desk.querySelector<HTMLElement>('.kbn-family[data-card-uid="move"]')!
  expect(move.querySelectorAll('[data-card-uid]')).toHaveLength(0)
  expect([...move.querySelectorAll('.thread-row')].map(row => [row.querySelector('.thread-row-slug')!.textContent, row.querySelector('.thread-row-doing')!.textContent])).toStrictEqual([['move', 'Which van?']])
  // With a thread working under it, the same head stands as it is, and a line below names the thread; none repeats the top-level.
  const trip = desk.querySelector<HTMLElement>('.kbn-family[data-card-uid="trip"]')!
  const head = trip.querySelector<HTMLElement>(':scope > .kbn-family-head')!
  expect([...head.children].map(part => part.classList.contains('thread-row-age') ? 'age' : part.className.split(' ')[0])).toStrictEqual(['constitution-state-dot', 'thread-row-slug', 'thread-row-doing', 'age'])
  expect([...trip.querySelectorAll<HTMLElement>('.kbn-family-line')].map(line => [line.dataset.cardUid, line.dataset.attention, line.dataset.kind, !!line.querySelector('.kbn-ch-clear')])).toStrictEqual([['trip/bags', 'working', undefined, false]])
  // A top-level that does not wait heads its card with what it is doing, its waiting members below.
  const base = new ThreadIndex([node('base', { workerState: 'running', runtimePhase: 'working' }), node('base/a')])
  const posted = new Map([['base/a', { id: 'p', at: 1, kind: 'post' as const, text: 'In.' }]])
  const plain = new KanbanSurfaceRenderer({ waits: () => posted, openDetail: vi.fn(), clear: vi.fn() }).renderDesk(deskOrder(base, posted))
  expect([plain.querySelector('.kbn-family-head .thread-row-slug')!.textContent, plain.querySelector('.kbn-family-head .thread-row-doing')!.textContent, [...plain.querySelectorAll('.kbn-family-line .thread-row-slug')].map(each => each.textContent)]).toStrictEqual(['base', 'working', ['a']])
})

it('keeps a lone waiting post\'s ✓ on its one row: the ✓ clears and opens nothing, the row opens the constitution', () => {
  const memo = node('memo')
  const index = new ThreadIndex([memo])
  const waits = new Map([['memo', { id: 'm', at: Date.parse('2026-11-16T10:00:00Z'), kind: 'post' as const, text: 'The memo is sent.' }]])
  const clear = vi.fn(), openDetail = vi.fn()
  const desk = new KanbanSurfaceRenderer({ waits: () => waits, openDetail, clear }).renderDesk(deskOrder(index, waits))
  const row = desk.querySelector<HTMLElement>('.kbn-family[data-card-uid="memo"] > .kbn-family-head')!
  row.querySelector<HTMLButtonElement>('.kbn-ch-clear')!.click()
  expect([clear.mock.calls, openDetail.mock.calls.length]).toStrictEqual([[[memo]], 0])
  row.querySelector<HTMLElement>('.thread-row-doing')!.click()
  expect(openDetail).toHaveBeenCalledExactlyOnceWith(memo, expect.any(MouseEvent))
})

it('renders a persistent per-host unreadable health line and marks broken cards', () => {
  const feed = parseCompositeFeed({
    host: 'host-a',
    fibers: [
      {
        origin: 'host-a',
        felt_store: '/store',
        path: 'chair/chair.md',
        column: 'drafts',
        turn: 'none',
        fiber: {
          id: 'chair',
          uid: '01JZZZZZZZZZZZZZZZZZZZZZ99',
          name: 'Chair',
          status: 'active',
          created_at: '2026-11-15T10:00:00Z',
          shuttle: { host: 'host-a', kind: 'oneshot', channel: 'chair-room' },
          unreadable: 'yaml: line 3: unexpected apostrophe',
        },
      },
    ],
    origins: {
      'host-a': {
        kind: 'local',
        stale: false,
        fiber_count: 1,
        unreadable: [
          { id: 'chair', path: '/store/.felt/chair/chair.md', error: 'yaml: line 3: unexpected apostrophe' },
        ],
      },
      'old-peer': {
        kind: 'remote',
        stale: false,
        fiber_count: 0,
      },
    },
  })

  const res = buildKanbanResponseFromComposite(feed, { nowMs: Date.parse('2026-11-16T10:00:00Z') })
  expect(res.staleness['host-a']?.unreadable).toEqual([
    { id: 'chair', path: '/store/.felt/chair/chair.md', error: 'yaml: line 3: unexpected apostrophe' },
  ])
  expect(res.staleness['old-peer']?.unreadable).toBeUndefined()
  expect(res.now.drafts[0]?.unreadable).toBe('yaml: line 3: unexpected apostrophe')

  const index = new ThreadIndex(res.now.drafts)
  const desk = new KanbanSurfaceRenderer({
    waits: () => new Map(),
    openDetail: vi.fn(),
    clear: vi.fn(),
  }).renderDesk(deskOrder(index, new Map()), res.staleness)

  const health = desk.querySelector<HTMLElement>('.kbn-desk-health')
  expect(health).not.toBeNull()
  const lines = [...desk.querySelectorAll<HTMLElement>('.kbn-unreadable-line')]
  expect(lines).toHaveLength(1)
  expect(lines[0].dataset.host).toBe('host-a')
  expect(lines[0].textContent).toContain('/store/.felt/chair/chair.md')
  expect(lines[0].textContent).toContain('yaml: line 3: unexpected apostrophe')

  const brokenCard = desk.querySelector<HTMLElement>('.kbn-family[data-card-uid="01JZZZZZZZZZZZZZZZZZZZZZ99"]')!
  expect(brokenCard.classList.contains('kbn-family-unreadable')).toBe(true)
  expect(brokenCard.dataset.unreadable).toBe('true')
  expect(brokenCard.querySelector('.kbn-unreadable-badge')?.textContent).toBe('unreadable')

  // No health line when every host has zero unreadable fibers.
  const cleanStaleness: Record<string, KanbanOriginStaleness> = {
    'host-a': { status: 'fresh', hostname: 'host-a' },
  }
  const cleanDesk = new KanbanSurfaceRenderer({
    waits: () => new Map(),
    openDetail: vi.fn(),
    clear: vi.fn(),
  }).renderDesk(deskOrder(index, new Map()), cleanStaleness)
  expect(cleanDesk.querySelector('.kbn-desk-health')).toBeNull()

  expect(dispatchIneligibleReason({ reason: 'not_eligible', detail: 'unreadable' }))
    .toContain('no longer parses')
})

it('says a formula in a row as its source, and typesets nothing', () => {
  const index = new ThreadIndex([node('sum', { status: 'open', outcome: 'It scales as **$x^2$**.' })])
  const desk = new KanbanSurfaceRenderer({ waits: () => new Map(), openDetail: vi.fn(), clear: vi.fn() }).renderDesk(deskOrder(index, new Map()))
  expect(desk.querySelector('.thread-row-doing')!.textContent).toBe('It scales as $x^2$.')
})
