// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Wait } from './boardFeed.js'
import { DeskDrag } from './deskDrag.js'
import { DeskMover, MOVE_UNDO_MS } from './deskMover.js'
import { deskDrops, moved, type DeskDrop } from './deskMoves.js'
import { deskOrder, DESK_SECTIONS } from './deskOrdering.js'
import { KanbanSurfaceRenderer } from './KanbanSurfaces.js'
import type { KanbanCard } from './KanbanTypes.js'
import { card } from './testFixtures.js'
import { ThreadIndex } from './threads.js'

const node = (id: string, over: Partial<KanbanCard> = {}): KanbanCard => card({ id, uid: id, shuttleKind: 'oneshot', status: 'active', ...over })
const live = { status: 'active', column: 'inFlight', workerState: 'running', runtimePhase: 'working' } as const
const resting = { status: 'open', column: 'resting', storedHorizon: 'stashed', effectiveHorizon: 'stashed' } as const
const offered = (each: KanbanCard): DeskDrop[] => [...deskDrops(each).keys()]
const posts: Array<[string, Record<string, unknown>]> = []

beforeEach(() => {
  vi.useFakeTimers()
  posts.length = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    posts.push([url, JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>])
    return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren() })

it('offers each card the sections and verdicts its state reaches, and never Waiting on you', () => {
  expect(offered(node('run', live))).toStrictEqual(['review', 'drafts', 'resting', 'tempered', 'composted'])
  expect(offered(node('nap', resting))).toStrictEqual(['working', 'drafts', 'tempered', 'composted'])
  expect(offered(node('done', { status: 'closed', column: 'awaitingReview' }))).toStrictEqual(['working', 'drafts', 'resting', 'tempered', 'composted'])
  // A schedule is paused, not rested; a seat at rest can only be started.
  expect(offered(node('watch', { shuttleKind: 'standing', column: 'resting', effectiveHorizon: 'stashed' }))).toStrictEqual(['working', 'roles', 'composted'])
  expect(offered(node('chair', { status: 'open', column: 'roles', shuttleSeat: true, shuttleRole: 'chair' }))).toStrictEqual(['working'])
  expect(offered(node('far', { ...live, originStale: {} }))).toStrictEqual([])
  expect(offered(node('hers', { ...live, from: 'calum' }))).toStrictEqual([])
  expect(deskDrops(node('run', live)).get('resting')!.will).toBe('Rest, stopping its worker')
  expect(deskDrops(node('watch', { ...live, shuttleKind: 'standing' })).get('roles')!.will).toBe('Pause its schedule, stopping its worker')
  expect(deskDrops(node('watch', { status: 'open', column: 'resting', shuttleKind: 'standing' })).get('working')!.will).toBe('Run it now and resume its schedule')
})

it('draws a moved card in the section it was dropped on, from wherever it can be dropped', () => {
  for (const each of [node('run', live), node('asks', { ...live, ask: { text: 'Which?', at: '2026-11-15T10:00:00Z' } }), node('nap', resting), node('plan', { status: 'open', column: 'drafts' }), node('done', { status: 'closed', column: 'awaitingReview' }), node('chair', { ...live, shuttleSeat: true, shuttleRole: 'chair' }), node('watch', { shuttleKind: 'standing', column: 'resting', effectiveHorizon: 'stashed' })]) {
    for (const to of offered(each)) {
      const { sections } = deskOrder(new ThreadIndex([moved(each, to)]), new Map())
      const verdict = to === 'tempered' || to === 'composted'
      expect([each.id, to, DESK_SECTIONS.filter(section => sections[section].length)]).toStrictEqual([each.id, to, verdict ? [] : [to]])
    }
  }
})

function desk(cards: KanbanCard[], waits = new Map<string, Wait>()) {
  const root = document.createElement('div'), clear = vi.fn(async () => undefined), said: Array<[string, boolean]> = []
  document.body.append(root)
  const mover = new DeskMover({
    base: '', board: { waiting: waits, clear }, served: each => cards.find(other => other.id === each.id), refresh: vi.fn(), say: (text, undo) => said.push([text, !!undo]), changed: () => draw(),
  })
  const draw = (): void => {
    const drawn = mover.draw(cards, waits)
    root.replaceChildren(new KanbanSurfaceRenderer({ waits: () => drawn.waits, openDetail: opened, clear: vi.fn() }).renderDesk(deskOrder(new ThreadIndex(drawn.cards), drawn.waits)))
  }
  const opened = vi.fn()
  const find = (row: HTMLElement): KanbanCard | undefined => cards.find(each => each.uid === row.dataset.cardUid && !mover.moving(each))
  const drag = new DeskDrag(root, { card: find, drops: deskDrops, drop: (each, to) => mover.move(each, to), ended: vi.fn() })
  // jsdom lays nothing out: every section has a box, and the pointer is over what the test says.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
  let under: Element | null = null
  document.elementFromPoint = () => under
  const pointer = (type: string, target: EventTarget, x: number, over: Element | null = null, pointerType = 'mouse'): void => {
    under = over
    target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 0, button: 0, buttons: type === 'pointerup' ? 0 : 1 }), { pointerId: 1, pointerType }))
  }
  draw()
  const column = (id: string): string | undefined => root.querySelector<HTMLElement>(`[data-card-uid="${id}"]`)?.closest<HTMLElement>('.kbn-col')!.dataset.column
  const lift = (id: string, over: string, pointerType = 'mouse'): void => {
    pointer('pointerdown', root.querySelector(`[data-card-uid="${id}"] .thread-row-slug`)!, 0, null, pointerType)
    pointer('pointermove', window, 40, root.querySelector(`[data-column="${over}"]`), pointerType)
  }
  return { root, mover, drag, said, clear, opened, column, lift, drop: () => pointer('pointerup', window, 40) }
}

it('moves a dropped card at once and writes it only when the undo window has passed', async () => {
  const { lift, drop, column, said, mover } = desk([node('run', live)])
  lift('run', 'resting')
  drop()
  expect([column('run'), said]).toStrictEqual(['resting', [['Resting: run', true]]])
  await vi.advanceTimersByTimeAsync(MOVE_UNDO_MS - 100)
  expect(posts).toStrictEqual([])
  expect(mover.undo()).toBe(true)
  expect(column('run')).toBe('working')
  await vi.advanceTimersByTimeAsync(MOVE_UNDO_MS)
  expect(posts).toStrictEqual([])
  lift('run', 'resting')
  drop()
  await vi.advanceTimersByTimeAsync(MOVE_UNDO_MS)
  expect(posts.map(([url, body]) => [url, body.action, body.fiber, body.until, body.actor])).toStrictEqual([['/api/v1/lifecycle', 'rest', 'run', '', 'desk:drag']])
})

it('takes a resting card back to drafts by clearing its rest, and answers the post a card was waiting with', async () => {
  const waits = new Map<string, Wait>([['nap', { id: 'p', at: 5, kind: 'post', text: 'Read this.' }]])
  const { lift, drop, column, clear } = desk([node('nap', { ...resting, due: '2099-01-02' })], waits)
  expect(column('nap')).toBe('waiting')
  lift('nap', 'drafts')
  drop()
  expect(column('nap')).toBe('drafts')
  await vi.advanceTimersByTimeAsync(MOVE_UNDO_MS)
  expect(posts).toStrictEqual([['/api/v1/felt-edit', { fiber_id: 'nap', origin: expect.any(String), unset: ['horizon', 'cold'], due: null }]])
  expect(clear).toHaveBeenCalledExactlyOnceWith('nap')
})

it('keeps a deadline on work sent back to drafts, and writes nothing when the machine slept through the window', async () => {
  const { lift, drop, said, column } = desk([node('run', { ...live, due: '2099-01-02' })])
  lift('run', 'drafts')
  drop()
  await vi.advanceTimersByTimeAsync(MOVE_UNDO_MS)
  expect(posts.map(([url]) => url)).toStrictEqual(['/api/v1/transition'])
  const other = desk([node('run', live)])
  other.lift('run', 'resting')
  other.drop()
  posts.length = 0
  vi.setSystemTime(Date.now() + 3_600_000)
  await vi.advanceTimersByTimeAsync(MOVE_UNDO_MS)
  expect([posts, other.column('run'), other.said.at(-1)![1]]).toStrictEqual([[], 'working', false])
  expect([said.length, column('run')]).toStrictEqual([1, 'drafts'])
})

it('writes nothing over a card that changed within the window', async () => {
  const cards = [node('run', live)]
  const { lift, drop, said, column } = desk(cards)
  lift('run', 'review')
  drop()
  cards[0] = node('run', { status: 'closed', column: 'tempered', tempered: true })
  await vi.advanceTimersByTimeAsync(MOVE_UNDO_MS)
  expect([posts, said.at(-1), column('run')]).toStrictEqual([[], ['run changed meanwhile, so it was left as it is', false], undefined])
})

it('drops nowhere a card may not go, puts it back on Escape, and leaves a finger to the row\'s menu', () => {
  const { root, lift, drop, column, said, drag, opened } = desk([node('run', live), node('asks', { ...live, ask: { text: 'Which?', at: '2026-11-15T10:00:00Z' } })])
  lift('run', 'waiting')
  expect([...root.querySelectorAll<HTMLElement>('.kbn-col[data-drop]')].map(col => col.dataset.drop)).toStrictEqual(['review', 'drafts', 'resting'])
  expect([...document.querySelectorAll<HTMLElement>('.kbn-drag-slot')].map(slot => slot.textContent)).toStrictEqual(['Temper, stopping its worker', 'Discard, stopping its worker'])
  drop()
  expect([column('run'), said]).toStrictEqual(['working', []])
  lift('run', 'resting')
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  drop()
  expect([drag.active, column('run'), document.querySelector('.kbn-drag-ghost, .kbn-drag-slot, .kbn-drop-says'), said]).toStrictEqual([false, 'working', null, []])
  lift('run', 'resting', 'touch')
  expect(drag.active).toBe(false)
  expect(opened).not.toHaveBeenCalled()
})
