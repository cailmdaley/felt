// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { card } from '../testFixtures.js'
import { threadRow } from './threadRow.js'
import { BoardFeed } from '../boardFeed.js'
import { parseCompositeFeed } from '../KanbanComposite.js'
import { cardFromCompositeEntry } from '../KanbanReadModel.js'

const now = 1_800_000_000_000, hour = 3_600_000
const when = (back: number): string => new Date(now - back * hour).toISOString()

describe('threadRow', () => {
  const parts = (row: HTMLElement) => [...row.children].map(part => [part.className.replace('el-time ', ''), part.textContent])
  it('says what a thread is doing: what it wants, else its post from this run, else the newer of what it last said and its outcome, else its faint word or its turn, and when that was said', () => {
    const asked = card({ id: 'felt/ui-pass', name: 'UI pass', shuttleRole: 'felt-ui', status: 'active', ask: { text: 'Which **one**?', at: when(1) } })
    expect(parts(threadRow(asked, { waits: new Map(), now }))).toStrictEqual([
      ['constitution-state-dot', ''], ['thread-row-slug', 'ui-pass'], ['thread-row-doing', 'Which one?'], ['thread-row-age', '1h'],
    ])
    const busy = card({ id: 'felt', shuttleRole: 'felt/mill', status: 'active', workerState: 'running', runtimePhase: 'working', lastActivityAt: now - 2 * hour })
    expect(parts(threadRow(busy, { waits: new Map(), now, said: { text: 'Landed *it*.', at: now - 5 * 60_000 } }))).toStrictEqual([
      ['constitution-state-dot', ''], ['thread-row-slug', 'felt'], ['thread-row-doing', 'Landed it.'], ['thread-row-age', '5m'],
    ])
    // The newer of what it said and its outcome, timed by its file's last write.
    const done = { ...busy, outcome: 'Shipped **v2**.', modifiedAt: when(2) }
    const newer = (said: number) => [...threadRow(done, { waits: new Map(), now, said: { text: 'Landed it.', at: now - said * hour } }).querySelectorAll('.thread-row-doing, .thread-row-age')].map(part => part.textContent)
    expect([newer(1), newer(3)]).toStrictEqual([['Landed it.', '1h'], ['Shipped v2.', '2h']])
    // With no outcome time, a current-run post stands before an outcome timed by a newer file write.
    const relaunched = { ...done, dispatchedAt: when(4), modifiedAt: when(1) }
    const run = (said: number) => [...threadRow(relaunched, { waits: new Map(), now, said: { text: 'Landed it.', at: now - said * hour } }).querySelectorAll('.thread-row-doing, .thread-row-age')].map(part => part.textContent)
    expect([run(3), run(5)]).toStrictEqual([['Landed it.', '3h'], ['Shipped v2.', '1h']])
    // Stopped, it has no current run: the newer of the two.
    const stopped = { ...relaunched, workerState: undefined, runtimePhase: undefined }
    expect(threadRow(stopped, { waits: new Map(), now, said: { text: 'Landed it.', at: now - 3 * hour } }).querySelector('.thread-row-doing')!.textContent).toBe('Shipped v2.')
    // Working with nothing said: its turn's word, timed from its launch.
    const launched = threadRow({ ...busy, dispatchedAt: when(23) }, { waits: new Map(), now })
    expect([launched.querySelector('.thread-row-doing')!.textContent, launched.querySelector('.thread-row-age')!.textContent]).toStrictEqual(['working', '23h'])
    expect(threadRow(card({ id: 'office', column: 'roles' }), { waits: new Map(), now }).querySelector('.thread-row-doing')!.textContent).toBe('seat')
  })
  it('says who wrote a line that waits when another person did, as the board feed names them', async () => {
    const posted = { id: 'p', type: 'board', kind: 'post', timestamp: now - hour, fiber: 'mask', text: 'The **v2** mask is out.', by: { person: 'robin', label: 'Robin’s agent', fiber: 'mask' }, to: { label: 'Sam' } }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ family: null, viewer: null, records: [posted], reach_ms: 86_400_000, waiting: { mask: { id: 'p', at: now - hour } } }))))
    const feed = new BoardFeed('')
    feed.readBoard()
    await vi.waitFor(() => expect(feed.waiting.get('mask')?.text).toBeDefined())
    expect(threadRow(card({ id: 'mask', uid: 'mask' }), { waits: feed.waiting, now }).querySelector('.thread-row-doing')!.textContent).toBe('Robin’s agent: The v2 mask is out.')
    vi.unstubAllGlobals()
  })
  it('ages and orders an outcome by its own time through the board feed, falling back only when absent', () => {
    const fromFeed = (outcome_at?: string) => cardFromCompositeEntry(parseCompositeFeed({ fibers: [{
      origin: 'local', felt_store: '/felt', path: 'thread.md', column: 'in_flight', turn: 'working',
      fiber: { id: 'thread', name: 'Thread', status: 'active', outcome: 'The result.', outcome_at, modified_at: when(1), shuttle: { kind: 'oneshot' } },
    }] }).entries[0])
    const line = (outcomeAt?: string, said?: number) => {
      const row = threadRow(fromFeed(outcomeAt), { waits: new Map(), now, said: said === undefined ? undefined : { text: 'A later post.', at: now - said * hour } })
      return [...row.querySelectorAll('.thread-row-doing, .thread-row-age')].map(part => part.textContent)
    }
    expect(line(when(5))).toStrictEqual(['The result.', '5h'])
    expect(line(when(5), 3)).toStrictEqual(['A later post.', '3h'])
    expect(line(when(2), 3)).toStrictEqual(['The result.', '2h'])
    expect(line(undefined, 3)).toStrictEqual(['The result.', '1h'])
  })
  it('as a chip keeps its dot, slug and office; drawn still its dot is no button, and with an opener the row and dot open it', () => {
    const seat = card({ id: 'cmbx/expert', shuttleRole: 'cmbx-expert', column: 'roles' })
    expect(parts(threadRow(seat, { waits: new Map(), now, density: 'chip' })).map(([name]) => name)).toStrictEqual(['constitution-state-dot', 'thread-row-slug', 'thread-row-role'])
    expect(threadRow(seat, { waits: new Map(), now }).querySelector('button')).toBeNull()
    const open = vi.fn(), row = threadRow(seat, { waits: new Map(), now, open })
    row.querySelector<HTMLButtonElement>('button.constitution-state-dot')!.click()
    row.click()
    expect(open.mock.calls).toStrictEqual([[seat], [seat]])
  })
})
