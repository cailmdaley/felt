// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addDecisionsFixtures } from '../../harness/decisions-fixtures.js'
import { workspaceExample } from '../../harness/workspace-fixtures.js'
import { servedFeed, settle } from '../board/testFixtures.js'
import { PageFeed } from './feed.js'
import { QueuePage } from './QueuePage.js'
import { parsePageRoute } from './route.js'

/** The fixture's first four waits, in the Desk's order: a question with choices, a post, a close for review, a post. */
const ORDER = ['foregrounds', 'kappa-tsz', 'covariance', 'unions']

describe('the Queue', () => {
  const now = Date.now()
  let posted: Array<{ url: string; body: Record<string, unknown> }>
  let refused: boolean
  let board: ReturnType<typeof addDecisionsFixtures>['channels']
  let feed: PageFeed
  let page: QueuePage

  beforeEach(() => {
    posted = []
    refused = false
    const example = workspaceExample(now), { channels, decisions } = addDecisionsFixtures(example, now)
    board = channels
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
      if (init.method === 'POST') {
        posted.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> })
        return refused ? json({ message: 'no' }, 502) : json({ ok: true, delivered: true })
      }
      if (url.startsWith('/api/v1/fibers/composite')) return json(servedFeed(example.feed, now))
      if (url.startsWith('/api/v1/board/family')) return json({ records: channels.board, waiting: channels.waiting, decisions, read: {}, reach_ms: 14 * 86_400_000 })
      return json({}, 404)
    }))
  })

  afterEach(() => {
    page.dispose()
    feed.stop()
    document.body.replaceChildren()
    localStorage.clear()
    window.history.replaceState(null, '', '/')
    vi.unstubAllGlobals()
  })

  const settled = async (): Promise<void> => { for (let i = 0; i < 8; i++) await settle() }
  async function open(search = ''): Promise<ReturnType<typeof vi.fn>> {
    window.history.replaceState(null, '', `/queue${search}`)
    const navigate = vi.fn()
    feed = new PageFeed('')
    page = new QueuePage(feed, { base: '', route: parsePageRoute(window.location), navigate })
    document.body.append(page.el)
    feed.start()
    await settled()
    return navigate
  }
  const shown = (): HTMLElement => page.el.querySelector<HTMLElement>('.pg-thread:not([hidden])')!
  const name = (): string | null | undefined => shown()?.querySelector('.ov-name')?.textContent
  const place = (): string | null => page.el.querySelector('.pg-queue-place')!.textContent
  const press = async (key: string): Promise<void> => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); await settled() }
  const reply = async (words: string): Promise<void> => {
    const box = shown().querySelector<HTMLElement>('.ws-worker-message')!
    box.textContent = words
    box.dispatchEvent(new Event('input', { bubbles: true }))
    shown().querySelector<HTMLButtonElement>('.ws-worker-primary')!.click()
    await settled()
  }

  it('goes through what the Desk says waits, in its order, and back, sending nothing', async () => {
    await open()
    const names = [name()]
    for (let i = 1; i < ORDER.length; i++) { await press('j'); names.push(name()) }
    expect(names).toEqual(ORDER)
    expect(place()).toMatch(/^4 of \d+$/)
    await press('k')
    expect(name()).toBe('covariance')
    expect(window.location.search).toContain('covariance')
    expect(posted).toEqual([])
  })

  it('a reply is sent to the thread shown and brings up the next; one refused stays with its words', async () => {
    await open()
    refused = true
    await reply('keep five sigma')
    expect(name()).toBe('foregrounds')
    expect(shown().querySelector('.ws-worker-message')!.textContent).toBe('keep five sigma')
    refused = false
    await reply('keep five sigma')
    expect(posted.at(-1)).toMatchObject({ url: '/api/v1/dispatch', body: { fiber_id: 'cmbx/foregrounds', user_message: 'keep five sigma' } })
    expect(name()).toBe('kappa-tsz')
    // Answered, it is passed by on the way forward, and still there on the way back.
    await press('k')
    expect(name()).toBe('foregrounds')
    await press('j')
    expect(name()).toBe('kappa-tsz')
  })

  it('a choice picked under the question answers it, and Mark read puts a post down', async () => {
    await open()
    const options = [...shown().querySelectorAll<HTMLButtonElement>('.ov-said .kbn-ch-opt')]
    expect(options.map(each => each.textContent)).toEqual(['Keep 5σ mask · running', 'Switch to 3σ mask'])
    const read = (): HTMLButtonElement => page.el.querySelector<HTMLButtonElement>('.pg-queue-read')!
    expect(read().hidden).toBe(true)
    options[1].click()
    await settled()
    expect(posted[0]).toMatchObject({ url: '/api/v1/decide', body: { fiber_id: 'cmbx/foregrounds', decisions: [{ choice: '3sigma' }] } })
    expect(name()).toBe('kappa-tsz')
    expect(read().hidden).toBe(false)
    read().click()
    await settled()
    expect(JSON.stringify(posted.at(-1))).toContain('clear:cmbx/kappa-tsz:')
    expect(name()).toBe('covariance')
  })

  it('what was passed over comes round again, and the end says so once all are answered', async () => {
    await open()
    await press('j')
    for (let i = 0; i < 30 && name() !== 'foregrounds'; i++) await reply('yes')
    expect(name()).toBe('foregrounds')
    await reply('yes')
    expect(shown()).toBeNull()
    expect(page.el.querySelector('.pg-queue-end')!.textContent).toContain('Nothing waits on you.')
    await press('k')
    expect(name()).toBeDefined()
  })

  it('a thread answered comes back only with something newer, which can be put down again', async () => {
    await open()
    await press('j')
    const read = (): HTMLButtonElement => page.el.querySelector<HTMLButtonElement>('.pg-queue-read')!
    await reply('noted')
    const again = now + 60_000
    board.board.push({ id: 'again', root: 'cmbx', fiber: 'cmbx/kappa-tsz', kind: 'post', timestamp: again, to: { label: 'Sam' }, text: 'One more null passes.' })
    board.waiting['cmbx/kappa-tsz'] = { id: 'again', at: again }
    feed.board.readBoard()
    await settled()
    await press('k')
    expect(name()).toBe('kappa-tsz')
    expect(shown().querySelector('.ov-said')!.textContent).toContain('One more null passes.')
    expect(read().hidden).toBe(false)
  })

  it('a close for review still waits once the post over it is marked read', async () => {
    board.board.push({ id: 'late', root: 'cmbx', fiber: 'cmbx/covariance', kind: 'post', timestamp: now - 1000, to: { label: 'Sam' }, text: 'One more plot.' })
    board.waiting['cmbx/covariance'] = { id: 'late', at: now - 1000 }
    await open('?f=cmbx/covariance@umber-workstation')
    page.el.querySelector<HTMLButtonElement>('.pg-queue-read')!.click()
    await settled()
    expect(name()).toBe('foregrounds')
    for (let i = 0; i < 30 && name() && name() !== 'covariance'; i++) await reply('yes')
    expect(name()).toBe('covariance')
    expect(shown().querySelector('.ov-needs')!.textContent).toBe('for review')
  })

  it('a link to a thread already seen moves to it, and Next goes on from there', async () => {
    await open('?f=cmbx@umber-workstation')
    await press('j')
    expect(name()).toBe('foregrounds')
    await press('k')
    shown().querySelector<HTMLElement>('.ov-thread[data-fiber="cmbx/foregrounds"]')!.click()
    await settled()
    expect(name()).toBe('foregrounds')
    expect(place()).toMatch(/^2 of/)
    await press('j')
    expect(name()).toBe('kappa-tsz')
  })

  it('opens on the thread its address names, and another thread\'s row opens here after it', async () => {
    const navigate = await open('?f=cmbx/covariance@umber-workstation')
    expect(name()).toBe('covariance')
    shown().querySelector<HTMLElement>('.ov-ancestor')!.click()
    await settled()
    expect(name()).toBe('cmbx')
    await press('k')
    expect(name()).toBe('covariance')
    expect(navigate).not.toHaveBeenCalled()
    page.el.querySelector<HTMLElement>('.pg-back:not([hidden])')!.click()
    expect(navigate).toHaveBeenCalledWith(expect.stringMatching(/\/desk$/))
  })
})
