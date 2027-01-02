import { describe, expect, it } from 'vitest'
import { hasWorkerToStop } from './KanbanTypes.js'
import { buildKanbanResponseFromComposite, cardFromCompositeEntry } from './KanbanReadModel.js'
import { parseCompositeFeed } from './KanbanComposite.js'
import { servedFeed } from './testFixtures.js'

describe('constitution roll-up', () => {
  it('files only a family\'s top-level by its column, and keeps every thread on `threads`', () => {
    const fibers = [
      ['hub', null, 'active', undefined],
      ['hub/folder/child', 'hub', 'open', undefined],
      ['hub/folder/child/deep', 'hub/folder/child', 'closed', undefined],
      ['hub/accepted', 'hub', 'closed', true],
      ['hub/discarded', 'hub', 'closed', false],
      ['hub-lookalike', null, 'open', undefined],
    ].map(([id, orchestrator, status, tempered]) => ({
      origin: 'local', felt_store: '/felt', path: `${id}.md`, orchestrator,
      fiber: { id, name: id, status, tempered, shuttle: { kind: 'oneshot' } },
    }))
    const board = buildKanbanResponseFromComposite(parseCompositeFeed(servedFeed({ host: 'local', fibers })))
    expect(board.now.inFlight.map(c => c.id)).toEqual(['hub'])
    expect(board.now.drafts.map(c => c.id)).toStrictEqual(['hub-lookalike'])
    expect(board.now.awaitingReview).toStrictEqual([])
    expect(board.timeline.past).toStrictEqual([])
    expect(board.threads?.map(c => c.id).sort()).toStrictEqual(['hub/accepted', 'hub/discarded', 'hub/folder/child', 'hub/folder/child/deep'])
    expect(board.totals.inFlight).toBe(1)
  })
})

describe('composite app runtime', () => {
  it.each(['rex', 'tmux', null, 'other'])('carries the observed terminal backend %s into the card', terminal => {
    const feed = parseCompositeFeed({ fibers: [{
      origin: 'local', felt_store: '/felt', path: 'idea.md',
      fiber: { id: 'idea', name: 'Idea', status: 'active' },
      runtime: { state: 'running', tmux_session: 'worker', terminal },
    }] })
    expect(cardFromCompositeEntry(feed.entries[0]).terminalBackend).toBe(terminal === 'rex' || terminal === 'tmux' ? terminal : undefined)
  })
  it('carries the owner-served launch instant into the board without a second runtime read', () => {
    const feed = parseCompositeFeed({ fibers: [{
      origin: 'local', felt_store: '/felt', path: 'idea.md',
      fiber: { id: 'idea', name: 'Idea', status: 'active' },
      runtime: { state: 'running', started_at: 1791121680000 },
    }] })
    expect(feed.entries[0].runtime?.startedAt).toBe(1791121680000)
    expect(cardFromCompositeEntry(feed.entries[0]).workerStartedAt).toBe(1791121680000)
  })

})

describe('worker liveness is the daemon runtime', () => {
  const board = (kind: 'standing' | 'oneshot', runtime: unknown) =>
    buildKanbanResponseFromComposite(parseCompositeFeed(servedFeed({
      host: 'laptop',
      fibers: [{
        origin: 'laptop', felt_store: '/felt', path: 'role.md',
        fiber: { id: 'role', name: 'Role', status: 'active', shuttle: {
          kind, host: 'laptop', project_dir: '/p',
          ...(kind === 'standing' ? { schedule: '0 9 * * *' } : {}),
        } }, runtime,
      }],
      origins: { laptop: { kind: 'local', stale: false, fiber_count: 1 } },
    })), { nowMs: 1_790_727_600_000 })
  it('carries terminal worker identity and treats blocked launches as in flight', () => {
    const running = board('oneshot', { state: 'running', tmux_session: 'role-shuttle', phase: 'working' })
    expect(running.now.inFlight[0]).toMatchObject({ workerState: 'running', tmuxSession: 'role-shuttle', runtimePhase: 'working' })
    expect(hasWorkerToStop(running.now.inFlight[0])).toBe(true)
    const blocked = board('oneshot', { state: 'blocked', launch_error: 'launch refused' })
    expect(blocked.now.inFlight[0]).toMatchObject({ workerState: 'blocked', launchError: 'launch refused' })
  })
  it('does not infer a worker from the stored legacy surface', () => {
    const feed = parseCompositeFeed({ fibers: [{
      origin: 'local', felt_store: '/felt', path: 'role.md',
      fiber: { id: 'role', name: 'Role', status: 'active', shuttle: { kind: 'oneshot', surface: 'app' } },
    }] })
    const card = cardFromCompositeEntry(feed.entries[0])
    expect(card.workerState).toBeUndefined()
    expect(card.workerState).toBeUndefined()
  })
})


describe('owner dispatch failures', () => {
  it('shows a blocked reason without inventing a live worker', () => {
    const feed = parseCompositeFeed({ fibers: [{
      origin: 'owner', felt_store: '/felt', path: 'idea.md',
      fiber: { id: 'idea', name: 'Idea', status: 'active', shuttle: { kind: 'oneshot' } },
      dispatch_error: 'systemError: native thread could not resume',
    }] })
    const card = cardFromCompositeEntry(feed.entries[0])
    expect(card.launchError).toBe('systemError: native thread could not resume')
    expect(card.workerState).toBeUndefined()
    expect(hasWorkerToStop(card)).toBe(false)
  })
})

describe('the owner serves where a constitution stands', () => {
  const entry = (row: Record<string, unknown>) => parseCompositeFeed({ fibers: [{
    origin: 'owner', felt_store: '/felt', path: 'idea.md',
    fiber: { id: 'idea', name: 'Idea', status: 'active', shuttle: { kind: 'oneshot' } }, ...row,
  }] }).entries[0]
  it('reads the served column and turn in the board\'s names', () => {
    expect(entry({ column: 'awaiting_review', turn: 'idle' })).toMatchObject({ column: 'awaitingReview', turn: 'idle' })
    expect(entry({ column: 'discarded', turn: 'no-signal' })).toMatchObject({ column: 'composted', turn: 'no-signal' })
    expect(cardFromCompositeEntry(entry({ column: 'in_flight', turn: 'question' }))).toMatchObject({ column: 'inFlight', turn: 'question' })
  })
  it('reads a row that names neither as a draft whose turn is nobody\'s', () => {
    expect(entry({})).toMatchObject({ column: 'drafts', turn: 'none' })
    expect(entry({ column: 'sideways', turn: 'maybe' })).toMatchObject({ column: 'drafts', turn: 'none' })
  })
  it('reads the schedule Shuttle resolved, armed or not', () => {
    const standing = (status: string) => cardFromCompositeEntry(entry({ column: 'resting', fiber: {
      id: 'idea', name: 'Idea', status, shuttle: { kind: 'standing', schedule: { expr: '0 9 * * 1-5', tz: 'UTC' },
        resolved: { next_due: '2026-10-05T09:00:00Z', schedule_text: 'weekdays 9:00' } } } }))
    expect(standing('active')).toMatchObject({ nextLaunchAt: '2026-10-05T09:00:00Z', scheduleText: 'weekdays 9:00' })
    expect(standing('open')).toMatchObject({ nextLaunchAt: undefined, scheduleText: 'weekdays 9:00' })
  })
  it('propagates runtime.swarm and fiber.shuttle.swarm onto cards', () => {
    const row = entry({
      column: 'in_flight',
      fiber: { id: 'sweep', name: 'Sweep', status: 'active', shuttle: { kind: 'oneshot', swarm: true } },
      runtime: {
        state: 'running',
        phase: 'working',
        swarm: {
          swarm_id: 'sw-42',
          title: 'Systematics Sweep',
          worker_count: 3,
          working_count: 2,
          waiting_count: 1,
          done_count: 0,
          last_seq: 5,
          workers: [
            { name: 'coordinator', role: 'coordinator', status: 'working' },
            { name: 'psf', role: 'worker', status: 'working' },
          ],
        },
      },
    })
    const card = cardFromCompositeEntry(row)
    expect(card.shuttleSwarm).toBe(true)
    expect(card.swarm).toMatchObject({ swarm_id: 'sw-42', title: 'Systematics Sweep', worker_count: 3, working_count: 2, last_seq: 5 })
  })
})
