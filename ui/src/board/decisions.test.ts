// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BoardFeed } from './boardFeed.js'
import { createDecisionHost, StagedDecisions } from './decisions.js'
import { post } from './elements/post.js'
import { FleetPulse } from './FleetPulse.js'
import { buildHtmlViewer, type HtmlViewerHost } from './htmlViewer.js'
import { DecisionTray } from './workspace/DecisionTray.js'
import { documentMessage, envelope, withWorkspaceKeyBridge } from './workspace/DocumentBridge.js'
import type { KanbanCard } from './KanbanTypes.js'

afterEach(() => {
  document.body.replaceChildren()
  for (const uid of ['01OWN', '01MASK']) { const staged = StagedDecisions.of(uid); staged.delete(...staged.all().map(item => `${item.fiber}::${item.id}`)) }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const card = (id: string, uid: string, originId = 'local'): KanbanCard => ({
  id, uid, name: id, originId, column: 'inFlight', status: 'active', path: `${id}.md`,
  createdAt: '2026-12-30T00:00:00Z', modifiedAt: '2026-12-31T00:00:00Z',
} as KanbanCard)

/** A page of `work/survey` whose cards may speak to `work/mask`, over a daemon that answers `/decide` with `answer`. */
function page(answer: (fiber: string) => Response = () => Response.json({ ok: true, delivered: true })) {
  const posted: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.endsWith('/api/v1/decide')) return new Response('<!doctype html><p>A page</p>', { headers: { 'content-type': 'text/html' } })
    const body = JSON.parse(String(init?.body)) as { fiber_id: string }
    posted.push(body)
    return answer(body.fiber_id)
  }))
  const own = card('work/survey', '01OWN'), mask = card('work/mask', '01MASK', 'remote')
  const board = new BoardFeed('')
  const host = createDecisionHost({ base: '', card: own, board, cards: () => [own, mask] })
  const open = (readOnly = false) => {
    const onChange = vi.fn(), tray = new DecisionTray(host, { readOnly, onChange })
    document.body.append(tray.el)
    return { tray, onChange }
  }
  return { posted, board, host, open }
}
const notes = (tray: DecisionTray) => [...tray.el.querySelectorAll<HTMLTextAreaElement>('textarea')]
const type = (note: HTMLTextAreaElement, text: string) => { note.value = text; note.dispatchEvent(new Event('input')) }

describe('DecisionTray', () => {
  it('sends each card its own comment, to its own thread', async () => {
    const { posted, open } = page(), { tray } = open()
    expect(tray.el.hidden).toBe(true)
    tray.stage({ id: 'ia', choice: 'spline', label: 'Use the spline', kind: 'choice' })
    tray.stage({ id: 'mask', choice: 'ellipses', label: 'Use ellipses', kind: 'choice', fiber: 'work/mask' })
    const [ia, mask] = notes(tray)
    type(ia, 'check z = 1.2')
    type(mask, 'either shape works')
    expect(tray.el.textContent).toContain('→ mask')
    await tray.send()
    expect(posted).toEqual([
      expect.objectContaining({ fiber_id: '01OWN', decisions: [{ id: 'ia', choice: 'spline', label: 'Use the spline', kind: 'choice', note: 'check z = 1.2' }] }),
      expect.objectContaining({ fiber_id: '01MASK', origin: 'remote', page: 'survey', decisions: [{ id: 'mask', choice: 'ellipses', label: 'Use ellipses', kind: 'choice', note: 'either shape works' }] }),
    ])
    expect(posted[0]).not.toHaveProperty('page')
    expect(notes(tray)).toHaveLength(0)
    tray.dispose()
  })

  it('takes a comment on a card with nothing picked, and keeps it when a choice follows', async () => {
    const { posted, open } = page(), { tray } = open()
    tray.comment({ id: 'mask', label: 'Circles or ellipses?' })
    expect(document.activeElement).toBe(notes(tray)[0])
    await tray.send()
    expect(posted).toHaveLength(0)
    type(notes(tray)[0], 'mask them all')
    tray.stage({ id: 'mask', choice: 'circles', label: 'Keep circles', kind: 'choice' })
    expect(notes(tray)).toHaveLength(1)
    await tray.send()
    expect(posted[0].decisions).toEqual([{ id: 'mask', choice: 'circles', label: 'Keep circles', kind: 'choice', note: 'mask them all' }])
    tray.dispose()
  })

  it('holds a challenge until it says what is doubted', async () => {
    const { posted, open } = page(), { tray } = open()
    tray.stage({ id: 'ia', choice: 'challenge', label: 'Linear fits without bias', kind: 'challenge' })
    tray.stage({ id: 'cut', choice: '0.3', label: 'kmax 0.3' })
    await tray.send()
    expect(posted.map(body => body.decisions)).toEqual([[{ id: 'cut', choice: '0.3', label: 'kmax 0.3' }]])
    expect(notes(tray)).toHaveLength(1)
    type(notes(tray)[0], 'not on the new skies')
    await tray.send()
    expect(posted[1].decisions).toEqual([expect.objectContaining({ id: 'ia', kind: 'challenge', note: 'not on the new skies' })])
    tray.dispose()
  })

  it('comments on a choice already sent without withdrawing it', () => {
    const { board, open } = page(), { tray } = open()
    board.applyDecisions('01OWN', [{ id: 'ia', choice: 'linear', label: 'Keep linear', note: 'an earlier word', kind: 'choice', delivered: true, at: 1 }])
    tray.comment({ id: 'ia', label: 'Which model?' })
    expect(tray.page()).toEqual([expect.objectContaining({ id: 'ia', choice: 'linear', delivered: false })])
    expect(notes(tray)[0].value).toBe('')
    tray.dispose()
  })

  it('keeps the rows of a thread that could not be reached, and only those', async () => {
    const { posted, open } = page(fiber => fiber === '01MASK' ? Response.json({ error: 'remote is down' }, { status: 502 }) : Response.json({ ok: true, delivered: true }))
    const { tray } = open()
    tray.stage({ id: 'ia', choice: 'spline', label: 'Use the spline' })
    tray.stage({ id: 'mask', choice: 'ellipses', label: 'Use ellipses', fiber: '01MASK' })
    await tray.send()
    expect(tray.el.textContent).toContain('remote is down')
    expect([...tray.el.querySelectorAll('.ws-dt-text')].map(el => el.textContent)).toEqual(['Use ellipses'])
    await tray.send()
    expect(posted.map(body => body.fiber_id)).toEqual(['01OWN', '01MASK', '01MASK'])
    tray.dispose()
  })

  it('keeps what is not sent when the page is left, and shows it in every viewer', () => {
    const { open } = page(), first = open()
    first.tray.comment({ id: 'mask' })
    type(notes(first.tray)[0], 'half a thought')
    first.tray.dispose()
    const again = open(), beside = open()
    expect(notes(again.tray)[0].value).toBe('half a thought')
    type(notes(again.tray)[0], 'a whole thought')
    expect(notes(beside.tray)[0].value).toBe('a whole thought')
    expect(JSON.parse(localStorage.getItem('shuttle:staged:01OWN')!)).toEqual([expect.objectContaining({ id: 'mask', note: 'a whole thought' })])
    again.tray.dispose(); beside.tray.dispose()
  })

  it('answers nothing on a page someone else sent', () => {
    const { open } = page(), { tray } = open(true)
    tray.stage({ id: 'ia', choice: 'spline' })
    tray.comment({ id: 'ia' })
    expect(notes(tray)).toHaveLength(0)
    expect(tray.el.textContent).toContain('someone else')
    tray.dispose()
  })
})

describe('an interactive page in its viewer', () => {
  it('bounds what a page may ask for', () => {
    expect(documentMessage(envelope('decision:set', { id: 'cut', choice: '0.3', label: 'kmax 0.3', value: 0.3, kind: 'taste', fiber: 'work/mask' }))).toBe(true)
    expect(documentMessage(envelope('decision:comment', { id: 'cut', label: 'Which cut?' }))).toBe(true)
    expect(documentMessage(envelope('decision:clear', { id: 'cut' }))).toBe(true)
    // The words are the human's: a page cannot write a note or send.
    expect(documentMessage(envelope('decision:set', { id: 'cut', choice: 'a', note: 'I agree' }))).toBe(false)
    expect(documentMessage(envelope('decision:submit', {}))).toBe(false)
    for (const bad of [{ id: '', choice: 'a' }, { id: 'cut', choice: 'a', kind: 'bogus' }, { id: 'cut', choice: 'a'.repeat(257) }]) expect(documentMessage(envelope('decision:set', bad))).toBe(false)
  })

  it('shows the page what is staged over what was sent, and never sends for it', async () => {
    const { posted, board, host } = page()
    const viewerHost: HtmlViewerHost = {
      embeddedMediaViewers: new WeakMap(), embeddedPlayers: new Set(), players: new Set(), liveViewSubscriptions: new WeakMap(), viewerDisposers: new WeakMap(),
      pauseOtherPlayers: vi.fn(), loadingVeil: () => document.createElement('div'), showLoadError: vi.fn(),
    }
    board.applyDecisions('01OWN', [{ id: 'ia', choice: 'linear', kind: 'choice', delivered: true, at: 1 }])
    const wrap = buildHtmlViewer('', '/api/v1/file?path=/loom/tapestry.html&origin=local', '/loom/tapestry.html', 'local', viewerHost, undefined, { active: true, decisions: host })
    document.body.append(wrap)
    const iframe = await vi.waitFor(() => wrap.querySelector('iframe') ?? expect.fail('no frame'))
    const heard = vi.fn(), frame = { postMessage: heard } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: frame })
    const say = (kind: string, payload: Record<string, unknown>) => window.dispatchEvent(new MessageEvent('message', { source: frame, data: envelope(kind, payload) }))
    const shown = () => heard.mock.calls.map(call => call[0]).filter(message => message.type === 'decision:state').at(-1)?.payload.items
    say('ready', { media: false })
    expect(shown()).toEqual([expect.objectContaining({ id: 'ia', choice: 'linear', delivered: true, fibers: ['', '01OWN', 'work/survey'] })])
    say('decision:set', { id: 'ia', choice: 'spline', kind: 'choice' })
    expect(shown()).toEqual([expect.objectContaining({ id: 'ia', choice: 'spline', delivered: false })])
    // A board poll in between leaves the unsent choice on the page.
    board.applyDecisions('01MASK', [{ id: 'mask', choice: 'a', kind: 'choice', delivered: true, at: 2 }])
    expect(shown()[0]).toMatchObject({ id: 'ia', choice: 'spline' })
    expect(posted).toHaveLength(0)
    viewerHost.viewerDisposers.get(wrap)?.()
  })

  it('makes cards answerable once the board answers, each with a Comment button', () => {
    const script = withWorkspaceKeyBridge('<!doctype html><html><head></head><body></body></html>').match(/<script data-shuttle-workspace-bridge>([\s\S]*?)<\/script>/)![1]
    document.body.innerHTML = `
      <section data-shuttle-fiber="work/mask"><h2>Circles or ellipses?</h2>
        <button id="circles" data-shuttle-decide="mask" data-value="circles">Circles</button><button id="ellipses" data-shuttle-decide="mask" data-value="ellipses">Ellipses</button>
        <input type="range" data-shuttle-decide="tilt" value="40"></section>
      <section><button id="own" data-shuttle-decide="mask" data-value="circles">Mine</button><button data-shuttle-comment="mask">Say more</button></section>`
    const sent: Array<{ type: string; payload: Record<string, unknown> }> = []
    const parent = window.parent, board = { postMessage: (message: never) => sent.push(message) } as unknown as Window
    Object.defineProperty(window, 'parent', { configurable: true, value: board })
    try {
      ;(0, eval)(script)
      const added = () => [...document.querySelectorAll('[data-shuttle-comment]')].map(el => el.textContent)
      expect(added()).toEqual(['Say more'])
      const state = (items: unknown[]) => window.dispatchEvent(new MessageEvent('message', { source: board, data: envelope('decision:state', { items }) }))
      const item = { id: 'mask', choice: 'circles', delivered: true, fibers: ['01MASK', 'work/mask'] }
      state([item]); state([item])
      expect(added()).toEqual(['Comment', 'Say more'])
      const selected = (id: string) => document.getElementById(id)!.getAttribute('data-shuttle-selected')
      expect([selected('circles'), selected('ellipses'), selected('own')]).toEqual(['true', 'false', 'false'])
      document.querySelector<HTMLElement>('section [data-shuttle-comment]')!.click()
      document.getElementById('ellipses')!.click()
      expect(sent.filter(message => message.type.startsWith('decision:')).map(message => [message.type, JSON.parse(JSON.stringify(message.payload))])).toEqual([
        ['decision:comment', { id: 'mask', label: 'Circles or ellipses?', fiber: 'work/mask' }],
        ['decision:set', { id: 'mask', choice: 'ellipses', label: 'Ellipses', kind: 'choice', fiber: 'work/mask' }],
      ])
    } finally {
      Object.defineProperty(window, 'parent', { configurable: true, value: parent })
    }
  })
})

describe('BoardFeed and FleetPulse', () => {
  it('prunes cleared decisions on BoardFeed poll and preserves them on unresolved family replies', async () => {
    let reply: Record<string, unknown> = {
      records: [],
      reach_ms: 86_400_000,
      waiting: {},
      read: {},
      decisions: {
        'uid-1': {
          d1: { id: 'd1', choice: 'a', kind: 'choice', at: 1000 },
          d2: { id: 'd2', choice: 'b', kind: 'choice', at: 1100 },
        },
      },
    }
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })))
    const feed = new BoardFeed('')
    feed.readBoard()
    await vi.waitFor(() => expect(Object.keys(feed.decisionsFor('uid-1'))).toEqual(['d1', 'd2']))

    // Unresolved single-family reply with empty decisions must not wipe board decisions.
    reply = { family: null, records: [], reach_ms: 86_400_000, waiting: {}, read: {}, decisions: {} }
    feed.read('unknown-uid')
    await new Promise(r => setTimeout(r, 15))
    expect(Object.keys(feed.decisionsFor('uid-1'))).toEqual(['d1', 'd2'])

    // Authoritative board poll omits cleared d1 -> d1 is pruned while d2 remains.
    reply = {
      records: [],
      reach_ms: 86_400_000,
      waiting: {},
      read: {},
      decisions: { 'uid-1': { d2: { id: 'd2', choice: 'b', kind: 'choice', at: 1100 } } },
    }
    feed.readBoard()
    await vi.waitFor(() => expect(Object.keys(feed.decisionsFor('uid-1'))).toEqual(['d2']))
  })

  it('renders 4 ambient chips and highlights low fuel in amber', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      hosts: { up: 5, total: 6, skewed: ['remote-a'], unreachable: ['remote-b'] },
      workers: { working: 12, idle: 3, blocked: 0, awaiting_review: 2, orchestrator_review: 1 },
      attention: { asks: 1, waiting: 4, human_6h: 10, total_6h: 200 },
      fuel: {
        claude: { status: 'ok', authenticated: true, remaining_pct: 18 },
        antigravity: { status: 'ok', authenticated: true, remaining_pct: 84 },
        copilot: null,
        checked_at: new Date(1000).toISOString(),
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const pulse = new FleetPulse('')
    document.body.append(pulse.el)
    await vi.waitFor(() => expect(pulse.el.hidden).toBe(false))
    expect(pulse.el.textContent).toContain('5/6')
    expect(pulse.el.textContent).toContain('95% shielded')
    expect(pulse.el.textContent).toContain('Claude 18%')
    expect(pulse.el.querySelectorAll('[data-warn="true"]').length).toBe(2)
    pulse.dispose()
  })
})

describe('post inline choices and corrections', () => {
  const card: KanbanCard = {
    id: 'work/spectrum-fit', uid: 'uid-1', name: 'Spectrum fit', originId: 'local',
    column: 'inFlight', status: 'active', path: 'work/spectrum-fit.md',
    createdAt: '2026-12-30T00:00:00Z', modifiedAt: '2026-12-31T00:00:00Z',
  } as KanbanCard

  it('renders inline options with default-running hint, challenge button, and correction link', () => {
    const onChoose = vi.fn()
    const onJumpCorrection = vi.fn()
    const dot = document.createElement('span')
    const row = post({
      kind: 'ask',
      id: 'rec-1',
      card,
      at: Date.now() - 60_000,
      arrived: Date.now() - 60_000,
      text: 'Choose the alignment model.',
      files: [],
      waiting: true,
      supersededBy: 'rec-2',
      corrects: 'rec-0',
      options: [
        { id: 'linear', label: 'Linear IA', default: true, mode: 'default-go' },
        { id: 'spline', label: 'Spline IA', mode: 'hold' },
      ],
    }, {
      now: Date.now(),
      dot,
      open: vi.fn(),
      onChoose,
      onJumpCorrection,
    })
    document.body.append(row)
    expect(row.getAttribute('data-superseded')).toBe('rec-2')
    expect(row.querySelector('.kbn-ch-correction-badge')?.textContent).toBe('correction')
    row.querySelector<HTMLButtonElement>('.kbn-ch-superseded')!.click()
    expect(onJumpCorrection).toHaveBeenCalledWith('rec-2')

    const opts = [...row.querySelectorAll<HTMLButtonElement>('.kbn-ch-opt')]
    expect(opts.map(b => b.textContent)).toEqual(['Linear IA · running', 'Spline IA', '⚑ Challenge premise'])
    opts[1].click()
    expect(onChoose).toHaveBeenCalledWith({ id: 'spline', label: 'Spline IA', mode: 'hold' })
    opts[2].click()
    expect(onChoose).toHaveBeenCalledWith('challenge')
  })
})

