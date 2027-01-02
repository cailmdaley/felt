// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mapSwarmFixture, MAP_SWARM_HOST, MAP_SWARM_UID } from '../../harness/map-fixtures.js'
import { parseSwarmSummary } from '../board/swarmTypes.js'
import { SWARM_POLL_MS, SwarmPanel } from './SwarmPanel.js'

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise<void>(resolve => {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        channel.port1.close()
        channel.port2.close()
        resolve()
      }
      channel.port2.postMessage(null)
    })
  }
}

describe('parseSwarmSummary', () => {
  it('parses valid summaries and rejects malformed shapes defensively', () => {
    expect(parseSwarmSummary(null)).toBeUndefined()
    expect(parseSwarmSummary({})).toBeUndefined()
    expect(parseSwarmSummary({ swarm_id: '  ' })).toBeUndefined()

    const parsed = parseSwarmSummary({
      swarm_id: 'sw-1',
      title: 'Diagnostics',
      workers: [
        { name: 'coordinator', role: 'coordinator', status: 'working' },
        { name: 'alpha', role: 'worker', status: 'working', model: 'claude-sonnet' },
        { name: 'beta', role: 'worker', status: 'done', done: true },
        { bogus: true },
      ],
      recent_posts: [{ seq: 3, agent: 'beta', text: '[done] all clear', time: '2026-11-26T22:00:00Z', done: true }],
    })
    expect(parsed).toMatchObject({
      swarm_id: 'sw-1',
      title: 'Diagnostics',
      worker_count: 2,
      working_count: 1,
      waiting_count: 0,
      done_count: 1,
      last_seq: 3,
    })
    expect(parsed?.workers).toHaveLength(3)
  })
})

describe('SwarmPanel', () => {
  let panels: SwarmPanel[]

  beforeEach(() => {
    panels = []
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  })

  afterEach(() => {
    for (const p of panels) p.dispose()
    document.body.replaceChildren()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('seeds immediately from initialSummary, fetches full state, then polls incrementally with since=<last_seq>', async () => {
    const fixture = mapSwarmFixture()
    const calls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (calls.length === 1) {
        return new Response(JSON.stringify(fixture), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      // Incremental poll adds post #9.
      return new Response(
        JSON.stringify({
          ...fixture,
          swarm: { ...fixture.swarm, last_seq: 9, post_count: 9 },
          posts: [
            {
              seq: 9,
              agent: 'cov-blocks',
              kind: 'post',
              done: true,
              time: '2026-11-26T22:01:00Z',
              text: '@coordinator [done] Bin-5 weights exported and verified.',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const panel = new SwarmPanel({
      base: 'http://127.0.0.1:4000',
      fiber: MAP_SWARM_UID,
      origin: MAP_SWARM_HOST,
      initialSummary: fixture.swarm,
    })
    panels.push(panel)

    // Instant first paint before mount/fetch resolves.
    expect(panel.el.querySelector('.sw-title')?.textContent).toBe('Shear v4 Systematics Sweep')
    expect(panel.el.querySelectorAll('.sw-worker')).toHaveLength(6)
    expect(panel.el.querySelector<HTMLElement>('.sw-worker--coordinator')?.dataset.worker).toBe('coordinator')

    panel.mount(document.body)
    await flushMicrotasks()

    expect(calls[0]).toBe(`http://127.0.0.1:4000/api/v1/swarm?fiber=${MAP_SWARM_UID}&origin=${MAP_SWARM_HOST}`)
    expect(panel.el.querySelectorAll('.sw-post')).toHaveLength(8)

    // Brief posts are collapsed inside <details> with a one-line preview; [done] posts are highlighted.
    const briefs = [...panel.el.querySelectorAll<HTMLDetailsElement>('.sw-brief')]
    expect(briefs).toHaveLength(3)
    expect(briefs[0].open).toBe(false)
    expect(briefs[0].querySelector('.sw-brief-summary')?.textContent).toContain('@')

    const donePost = panel.el.querySelector<HTMLElement>('.sw-post[data-seq="5"]')!
    expect(donePost.dataset.done).toBe('true')
    expect(donePost.querySelector('.sw-done-badge')?.textContent).toBe('done')

    // Expand one brief and verify its open state survives the next incremental 5s poll.
    briefs[0].open = true
    briefs[0].dispatchEvent(new Event('toggle'))

    await vi.advanceTimersByTimeAsync(SWARM_POLL_MS)
    await flushMicrotasks()

    expect(calls[1]).toBe(`http://127.0.0.1:4000/api/v1/swarm?fiber=${MAP_SWARM_UID}&origin=${MAP_SWARM_HOST}&since=8`)
    expect(panel.el.querySelectorAll('.sw-post')).toHaveLength(9)
    expect(panel.el.querySelector<HTMLElement>('.sw-post[data-seq="9"]')?.dataset.done).toBe('true')
    const reopenedBrief = panel.el.querySelector<HTMLDetailsElement>('.sw-post[data-seq="3"] .sw-brief')
    expect(reopenedBrief?.open).toBe(true)

    // Suspending pauses polling until resumed.
    panel.suspend()
    await vi.advanceTimersByTimeAsync(SWARM_POLL_MS * 3)
    await flushMicrotasks()
    expect(calls).toHaveLength(2)

    panel.resume()
    await flushMicrotasks()
    expect(calls).toHaveLength(3)
    expect(calls[2]).toContain('since=9')
  })

  it('shows clean empty state on 404 and inline recovery banner on errors', async () => {
    let status = 404
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: status === 404 ? 'swarm_not_found' : 'daemon busy' }), { status })),
    )

    const panel = new SwarmPanel({ base: '', fiber: 'demo-uid', origin: 'umber' })
    panels.push(panel)
    panel.mount(document.body)
    await flushMicrotasks()

    expect(panel.el.querySelector('.sw-notice--empty')?.textContent).toContain('No active swarm')

    status = 500
    await vi.advanceTimersByTimeAsync(SWARM_POLL_MS)
    await flushMicrotasks()
    expect(panel.el.querySelector('.sw-notice--error')?.textContent).toContain('daemon busy')
  })
})
