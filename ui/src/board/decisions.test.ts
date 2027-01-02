// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BoardFeed } from './boardFeed.js'
import { createDecisionHost, extractTensions, type SkepticVerdict } from './decisions.js'
import { post } from './elements/post.js'
import { FleetPulse } from './FleetPulse.js'
import { buildHtmlViewer, type HtmlViewerHost } from './htmlViewer.js'
import { skepticStrip } from './skepticStrip.js'
import { DecisionTray } from './workspace/DecisionTray.js'
import { documentMessage, envelope, withWorkspaceKeyBridge } from './workspace/DocumentBridge.js'
import { isPageHref, linkedFile } from './workspace/documents.js'
import type { KanbanCard } from './KanbanTypes.js'
import { DecidePage } from '../pages/DecidePage.js'
import type { PageFeed } from '../pages/feed.js'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('DocumentBridge decision messages', () => {
  it('validates bounded decision:set, clear, submit and hydrate envelopes', () => {
    expect(documentMessage(envelope('decision:set', { id: 'cut', choice: 'kmax-0.3', label: 'Use kmax 0.3', kind: 'choice', mode: 'default-go', default: false }))).toBe(true)
    expect(documentMessage(envelope('decision:set', { id: 'rosin', choice: '68', value: 68, kind: 'taste' }))).toBe(true)
    expect(documentMessage(envelope('decision:set', { id: 'claim', choice: 'challenge', kind: 'challenge', fiber: 'other-fiber', note: 'Check prior' }))).toBe(true)
    expect(documentMessage(envelope('decision:set', { id: '', choice: 'a' }))).toBe(false)
    expect(documentMessage(envelope('decision:set', { id: 'cut', choice: 'a', kind: 'bogus' }))).toBe(false)
    expect(documentMessage(envelope('decision:set', { id: 'cut', choice: 'a', extra: 1 }))).toBe(false)
    expect(documentMessage(envelope('decision:clear', { id: 'cut', fiber: 'other' }))).toBe(true)
    expect(documentMessage(envelope('decision:clear', { id: '' }))).toBe(false)
    expect(documentMessage(envelope('decision:submit', { note: 'Ship it' }))).toBe(true)
    expect(documentMessage(envelope('decision:submit', {}))).toBe(true)
    expect(documentMessage(envelope('decision:hydrate', {
      items: [{ id: 'cut', choice: 'kmax-0.3', kind: 'choice', delivered: true, at: 1700000000000 }],
      ownFiber: '01OWNFIBER',
    }))).toBe(true)
    expect(documentMessage(envelope('decision:hydrate', { items: Array(201).fill({ id: 'x', choice: 'y' }) }))).toBe(false)
  })

  it('recognizes /decide as a board page href so framed tapestries do not treat it as a local file', () => {
    expect(isPageHref('/decide')).toBe(true)
    expect(isPageHref('/decide?mode=tension')).toBe(true)
    expect(isPageHref('/decide#top')).toBe(true)
    expect(linkedFile({ owner: 'local', path: '/loom/work/tapestry.html' }, '/decide', 'http://127.0.0.1:4000/')).toBeUndefined()
  })

  it('hydrates explicit own-fiber data-fiber buttons and never auto-submits on iframe decision:submit', async () => {
    const html = '<!doctype html><html><head></head><body><button data-shuttle-decide="meta" data-fiber="01OWNUID" data-value="keep">Keep</button></body></html>'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })))
    const submitSpy = vi.fn().mockResolvedValue(undefined)
    const crossItems = Array.from({ length: 205 }, (_, i) => ({
      id: `other-${i}`, choice: 'yes', kind: 'choice' as const, at: 1000 + i, fiber: `01OTHER${i}`,
    }))
    const ownItem = { id: 'meta', choice: 'keep', kind: 'choice' as const, delivered: true, at: 2000 }
    const viewerHost: HtmlViewerHost = {
      embeddedMediaViewers: new WeakMap(),
      embeddedPlayers: new Set(),
      players: new Set(),
      liveViewSubscriptions: new WeakMap(),
      viewerDisposers: new WeakMap(),
      pauseOtherPlayers: vi.fn(),
      loadingVeil: () => document.createElement('div'),
      showLoadError: vi.fn(),
    }
    const wrap = buildHtmlViewer('', '/api/v1/file?path=/loom/tapestry.html&origin=local', '/loom/tapestry.html', 'local', viewerHost, undefined, {
      active: true,
      decisions: {
        fiber: '01OWNUID',
        label: 'own-fiber',
        hydrated: () => [...crossItems, ownItem],
        submit: submitSpy,
      },
    })
    document.body.append(wrap)
    const iframe = await vi.waitFor(() => {
      const el = wrap.querySelector('iframe')
      expect(el).not.toBeNull()
      return el!
    })
    const postSpy = vi.fn()
    const fakeWin = { postMessage: postSpy } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin })

    // Simulate iframe ready -> host hydrates with own-fiber item prioritized ahead of 200 cap.
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWin,
      data: envelope('ready', { media: false }),
    }))
    const hydrateMsg = postSpy.mock.calls.map(c => c[0]).find(m => m?.type === 'decision:hydrate')
    expect(hydrateMsg).toBeDefined()
    expect(hydrateMsg.payload.ownFiber).toBe('01OWNUID')
    expect(hydrateMsg.payload.items).toHaveLength(200)
    expect(hydrateMsg.payload.items[0]).toMatchObject({ id: 'meta', choice: 'keep' })

    // Stage a decision and send decision:submit from the iframe: must focus Send button, never auto-submit.
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWin,
      data: envelope('decision:set', { id: 'meta', choice: 'flip', label: 'Flip' }),
    }))
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWin,
      data: envelope('decision:submit', { note: 'Check this first' }),
    }))
    expect(submitSpy).not.toHaveBeenCalled()
    const sendBtn = wrap.querySelector<HTMLButtonElement>('.ws-dt-send')!
    expect(document.activeElement).toBe(sendBtn)
    expect(sendBtn.dataset.attention).toBe('true')
    expect(wrap.querySelector<HTMLInputElement>('.ws-dt-note')!.value).toContain('Check this first')
    viewerHost.viewerDisposers.get(wrap)?.()
  })

  it('skips decision hydration and keeps tray read-only for received-posts pages', async () => {
    const html = '<!doctype html><html><head></head><body><button data-shuttle-decide="x" data-value="y">Y</button></body></html>'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })))
    const submitSpy = vi.fn().mockResolvedValue(undefined)
    const viewerHost: HtmlViewerHost = {
      embeddedMediaViewers: new WeakMap(),
      embeddedPlayers: new Set(),
      players: new Set(),
      liveViewSubscriptions: new WeakMap(),
      viewerDisposers: new WeakMap(),
      pauseOtherPlayers: vi.fn(),
      loadingVeil: () => document.createElement('div'),
      showLoadError: vi.fn(),
    }
    const wrap = buildHtmlViewer('', '/api/v1/file?path=/data/received-posts/1/tapestry.html&origin=local', '/data/received-posts/1/tapestry.html', 'local', viewerHost, undefined, {
      active: true,
      decisions: {
        fiber: '01OWNUID',
        label: 'peer',
        hydrated: () => [{ id: 'x', choice: 'y', kind: 'choice', at: 1000 }],
        submit: submitSpy,
      },
    })
    document.body.append(wrap)
    const iframe = await vi.waitFor(() => {
      const el = wrap.querySelector('iframe')
      expect(el).not.toBeNull()
      return el!
    })
    const postSpy = vi.fn()
    const fakeWin = { postMessage: postSpy } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin })
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWin,
      data: envelope('ready', { media: false }),
    }))
    expect(postSpy.mock.calls.some(c => c[0]?.type === 'decision:hydrate')).toBe(false)
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWin,
      data: envelope('decision:set', { id: 'x', choice: 'y' }),
    }))
    expect(wrap.textContent).toContain('Read-only')
    expect(submitSpy).not.toHaveBeenCalled()
    viewerHost.viewerDisposers.get(wrap)?.()
  })

  it('hydrates DOM buttons with explicit own data-fiber in the injected bridge runtime', () => {
    const html = withWorkspaceKeyBridge('<!doctype html><html><head></head><body></body></html>')
    const match = html.match(/<script data-shuttle-workspace-bridge>([\s\S]*?)<\/script>/)
    expect(match).not.toBeNull()
    document.body.innerHTML = [
      '<button id="explicit" data-shuttle-decide="meta" data-fiber="01OWNUID" data-value="keep">Keep</button>',
      '<button id="implicit" data-shuttle-decide="meta" data-value="keep">Keep implicit</button>',
      '<button id="other" data-shuttle-decide="meta" data-fiber="01OTHERUID" data-value="keep">Other</button>',
    ].join('')
    const sent: unknown[] = []
    const origParent = window.parent
    const fakeParent = { postMessage: (msg: unknown) => sent.push(msg) } as unknown as Window
    Object.defineProperty(window, 'parent', { configurable: true, value: fakeParent })
    try {
      // Execute the serialized bridge script in the test document.
      ;(0, eval)(match![1])
      window.dispatchEvent(new MessageEvent('message', {
        source: fakeParent,
        data: envelope('decision:hydrate', {
          ownFiber: '01OWNUID',
          items: [{ id: 'meta', choice: 'keep', kind: 'choice', delivered: true }],
        }),
      }))
      expect(document.getElementById('explicit')!.getAttribute('data-shuttle-selected')).toBe('true')
      expect(document.getElementById('explicit')!.getAttribute('data-shuttle-delivered')).toBe('true')
      expect(document.getElementById('implicit')!.getAttribute('data-shuttle-selected')).toBe('true')
      expect(document.getElementById('other')!.getAttribute('data-shuttle-selected')).toBe('false')
    } finally {
      Object.defineProperty(window, 'parent', { configurable: true, value: origParent })
    }
  })

  it('orders own-fiber decisions before cross-fiber decisions in createDecisionHost', () => {
    const board = new BoardFeed('')
    board.applyDecisions('01OTHER', [{ id: 'o1', choice: 'a', kind: 'choice', at: 100 }])
    board.applyDecisions('01OWN', [{ id: 'm1', choice: 'b', kind: 'choice', at: 200 }])
    const ownCard = {
      id: 'work/own', uid: '01OWN', name: 'Own', originId: 'local',
      column: 'inFlight', status: 'active', path: 'work/own.md',
      createdAt: '2026-12-30T00:00:00Z', modifiedAt: '2026-12-31T00:00:00Z',
    } as KanbanCard
    const host = createDecisionHost({ base: '', card: ownCard, board })
    const items = host.hydrated()
    expect(items[0]).toMatchObject({ id: 'm1', choice: 'b' })
    expect(items[0].fiber).toBeUndefined()
    expect(items[1]).toMatchObject({ id: 'm1', choice: 'b', fiber: 'work/own' })
    expect(items[2]).toMatchObject({ id: 'o1', choice: 'a', fiber: '01OTHER' })
  })

  it('injects window.shuttle and declarative bindings into framed HTML', () => {
    const html = withWorkspaceKeyBridge('<!doctype html><html><head></head><body><button data-shuttle-decide="cut" data-value="b">Pick B</button></body></html>')
    expect(html).toContain('data-shuttle-workspace-bridge')
    expect(html).toContain('installDecisionBridge')
  })
})

describe('DecisionTray', () => {
  it('stages decisions, shows cross-fiber targets, quotes challenges, and submits grouped by fiber', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    const onClear = vi.fn()
    const onChallenge = vi.fn()
    const tray = new DecisionTray({ fiber: 'main-uid', label: 'survey', onSubmit, onClear, onChallenge })
    document.body.append(tray.el)
    expect(tray.el.hidden).toBe(true)

    tray.stage({ id: 'ia', choice: 'piecewise', label: 'Switch to piecewise IA', kind: 'choice', mode: 'default-go' })
    tray.stage({ id: 'mask', choice: 'ellipses', label: 'Use ellipses', kind: 'choice', fiber: 'other/lens-mask' })
    expect(tray.el.hidden).toBe(false)
    expect(tray.count).toBe(2)
    expect(tray.el.textContent).toContain('→ lens-mask')
    expect(tray.el.textContent).toContain('Send to 2 threads')

    tray.stage({ id: 'premise', choice: 'challenge', label: 'Mock changed post-hoc', note: 'Mock changed post-hoc', kind: 'challenge' })
    expect(onChallenge).toHaveBeenCalledWith('Mock changed post-hoc', 'main-uid')
    expect(tray.el.querySelector<HTMLInputElement>('.ws-dt-note')!.value).toContain('> Mock changed post-hoc')

    await tray.submit()
    expect(onSubmit).toHaveBeenCalledOnce()
    const groups = onSubmit.mock.calls[0][0] as Array<{ fiber: string; decisions: unknown[] }>
    expect(groups.map(g => g.fiber).sort()).toEqual(['main-uid', 'other/lens-mask'])
    expect(tray.count).toBe(0)
    tray.dispose()
  })

  it('refuses writes on read-only received collaborator pages', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    const tray = new DecisionTray({ fiber: 'main-uid', label: 'survey', readOnly: true, onSubmit })
    document.body.append(tray.el)
    tray.stage({ id: 'ia', choice: 'piecewise', label: 'Switch', kind: 'choice' })
    expect(tray.count).toBe(0)
    expect(tray.el.textContent).toContain('Read-only')
    await tray.submit()
    expect(onSubmit).not.toHaveBeenCalled()
    tray.dispose()
  })
})

describe('extractTensions', () => {
  const card = (id: string, uid: string): KanbanCard => ({
    id, uid, name: id, originId: 'local', column: 'inFlight', status: 'active',
    path: `${id}.md`, createdAt: '2026-12-30T00:00:00Z', modifiedAt: '2026-12-31T00:00:00Z',
  } as KanbanCard)

  it('surfaces explicit corrections, read-time retractions, buried forks, skeptic caveats and decisions', () => {
    const c1 = card('work/spectrum-fit', 'uid-1')
    const c2 = card('work/lens-mask', 'uid-2')
    const tensions = extractTensions({
      cards: [c1, c2],
      records: [
        { id: 'r1', kind: 'post', timestamp: 1000, fiber: 'uid-1', text: 'All four validation tests pass.' },
        { id: 'r2', kind: 'post', timestamp: 2000, fiber: 'uid-1', corrects: 'r1', text: 'Correction: recovery was run on 5x2pt only.' },
        { id: 'r3', kind: 'post', timestamp: 3000, fiber: 'uid-2', text: 'Most arguable choice: plain circles vs fitted ellipses. Choice is yours.' },
      ],
      supersededBy: { r1: 'r2' },
      skeptics: {
        'uid-1': { verdict: 'caveat', holes: ['Post-hoc sky adjustment'], alternative: 'Bracket IA amplitude', challenger: 'neon', at: 4000 },
        'uid-2': { verdict: 'solid', holes: [], alternative: '', challenger: 'claude', at: 3500 },
      },
      decisions: {
        'uid-2': { masks: { id: 'masks', choice: 'ellipses', label: 'Use fitted ellipses', kind: 'choice', delivered: true, at: 5000 } },
      },
    })
    expect(tensions.map(t => t.kind)).toEqual(['decision', 'skeptic', 'fork', 'correction'])
    expect(tensions.find(t => t.kind === 'correction')?.priorText).toContain('All four validation tests pass')
  })
})

describe('skepticStrip and FleetPulse', () => {
  it('expands caveat verdicts and passes force=true on Re-run only', async () => {
    const onRun = vi.fn().mockResolvedValue(undefined)
    const empty = skepticStrip({ onRun })
    expect(empty.textContent).toContain('Run cross-family skeptic')
    empty.querySelector('button')!.click()
    expect(onRun).toHaveBeenCalledWith(false)

    const verdict: SkepticVerdict = {
      verdict: 'caveat',
      holes: ['Uncalibrated redshift prior', 'Only tested on 5x2pt'],
      alternative: 'Include 3x2pt recovery check',
      challenger: 'neon',
      at: 1000,
    }
    const strip = skepticStrip({ verdict, onRun, expandCautions: true })
    expect(strip.querySelector('details')!.open).toBe(true)
    expect(strip.textContent).toContain('Uncalibrated redshift prior')
    expect(strip.textContent).toContain('Include 3x2pt recovery check')
    strip.querySelector<HTMLButtonElement>('.kbn-skeptic-rerun')!.click()
    expect(onRun).toHaveBeenLastCalledWith(true)
  })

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

  it('DecidePage falls back to All without rendering 1 / 0 and catches skeptic Re-run errors', async () => {
    const mkCard = (id: string, uid: string, channel: string): KanbanCard => ({
      id, uid, name: id, originId: 'local', column: 'inFlight', status: 'active',
      path: `${id}.md`, createdAt: '2026-12-30T00:00:00Z', modifiedAt: '2026-12-31T00:00:00Z',
      turn: { turn: 'none' },
      shuttleChannel: channel,
      ask: { text: `Question for ${id}`, at: '2026-12-31T10:00:00Z' },
    } as unknown as KanbanCard)
    const c1 = mkCard('alpha/one', 'uid-a', 'alpha')
    const c2 = mkCard('beta/two', 'uid-b', 'beta')
    const board = new BoardFeed('')
    board.applySkeptic('uid-a', {
      verdict: 'caveat', holes: ['Check prior'], alternative: 'Vary prior', challenger: 'neon', at: 5000,
    })
    const listeners = new Set<() => void>()
    let cards: KanbanCard[] = [c1, c2]
    const fakeFeed = {
      loaded: true,
      failure: null,
      get cards() { return cards },
      board,
      sends: { sends: () => [] },
      index: { parentOf: () => undefined },
      subscribe: (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb) },
      refresh: vi.fn(),
    } as unknown as PageFeed

    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/v1/skeptic')) {
        return new Response(JSON.stringify({ ok: false, error: 'quota low' }), { status: 422, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/v1/pulse')) {
        return new Response(JSON.stringify({
          hosts: { up: 1, total: 1, skewed: [], unreachable: [] },
          workers: { working: 1, idle: 0, blocked: 0, awaiting_review: 0, orchestrator_review: 0 },
          attention: { asks: 1, waiting: 1, human_6h: 1, total_6h: 1 },
          fuel: { claude: null, antigravity: null, copilot: null, checked_at: null },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ fibers: [], files: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)

    const page = new DecidePage(fakeFeed, { base: '', route: { kind: 'decide' } as never, navigate: vi.fn() })
    document.body.append(page.el)

    // Switch to the second channel lane, then remove its card so the lane empties and falls back to All.
    const laneButtons = [...page.el.querySelectorAll<HTMLButtonElement>('.pg-dc-lane')]
    const betaLane = laneButtons.find(b => b.textContent?.includes('beta'))!
    betaLane.click()
    expect(page.el.querySelector('.pg-dc-pos')?.textContent).toBe('1 / 1')

    cards = [c1]
    for (const cb of listeners) cb()
    expect(page.el.querySelector('.pg-dc-pos')?.textContent).toBe('1 / 1')
    expect(page.el.querySelector('.pg-dc-slug')?.textContent).toBe('one')

    // Click Re-run on skeptic strip -> sends force:true and surfaces error in .pg-said without unhandled rejection.
    page.el.querySelector<HTMLButtonElement>('.kbn-skeptic-rerun')!.click()
    await vi.waitFor(() => expect(page.el.querySelector('.pg-said')?.textContent).toContain('Skeptic failed'))
    const skepticCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/v1/skeptic'))
    expect(skepticCall).toBeDefined()
    expect(JSON.parse(String((skepticCall![1] as RequestInit).body))).toMatchObject({ fiber_id: 'uid-a', force: true })
    page.dispose()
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

describe('post inline choices, corrections, and skeptic strip', () => {
  const card: KanbanCard = {
    id: 'work/spectrum-fit', uid: 'uid-1', name: 'Spectrum fit', originId: 'local',
    column: 'inFlight', status: 'active', path: 'work/spectrum-fit.md',
    createdAt: '2026-12-30T00:00:00Z', modifiedAt: '2026-12-31T00:00:00Z',
  } as KanbanCard

  it('renders inline options with default-running hint, challenge button, correction link, and skeptic strip', () => {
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
      skeptic: {
        verdict: 'recheck',
        holes: ['Unverified prior at high z'],
        alternative: 'Bracket with free amplitude',
        challenger: 'neon',
        at: Date.now(),
      },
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
    expect(row.querySelector('.kbn-skeptic[data-verdict="recheck"]')).not.toBeNull()
  })
})

