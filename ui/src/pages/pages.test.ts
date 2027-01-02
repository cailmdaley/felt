// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { addThreadFixtures } from '../../harness/thread-fixtures.js'
import { WORKSPACE_HOST, WORKSPACE_UID, workspaceExample } from '../../harness/workspace-fixtures.js'
import { saveConversationOpening } from '../board/conversationOpening.js'
import { servedFeed, settle } from '../board/testFixtures.js'
import { ChannelsPage } from './ChannelsPage.js'
import { DeskPage } from './DeskPage.js'
import { LIVE_FEED_CACHE_KEY, LIVE_FEED_ETAG_KEY, PageFeed, POLL_MS, SENDS_POLL_MS } from './feed.js'
import { mountPage } from './mount.js'
import { openFiber } from './openFiber.js'
import { reportPageFocus } from './pageFocus.js'
import { fiberHref, pageHref, parsePageRoute, threadHref } from './route.js'
import { AUTO_ADVANCE_IDLE_MS, ThreadPage } from './ThreadPage.js'
import { PageVoice } from './pageVoice.js'
import { LANDING_MS } from '../board/workspace/DocumentBridge.js'

/** The new-thread form: its own tests cover it, and the browser journey opens it from the Desk. */
const openCapture = vi.hoisted(() => vi.fn(async (_opts: import('../forms/mountForms.js').OpenCaptureOptions): Promise<void> => {}))
vi.mock('../forms/mountForms.js', () => ({ openCapture }))

const dialogIn = (): HTMLElement | null => document.querySelector<HTMLElement>('.kbn-confirm')
/** Presses the confirmation's Cancel or its own word. */
const answerConfirm = async (yes: boolean): Promise<void> => {
  document.querySelector<HTMLButtonElement>(yes ? '.kbn-confirm-yes' : '.kbn-confirm-no')!.click()
  for (let i = 0; i < 6; i++) await settle()
}

/** Waits in real time: a viewer's first dynamic import takes as long as the machine is loaded. */
const waitUntil = async (fn: () => boolean): Promise<void> => {
  const until = performance.now() + 4_000
  while (!fn() && performance.now() < until) await settle()
}

describe('a page\'s address', () => {
  it('is its path\'s one segment when served, and the page parameter over file://', () => {
    expect(parsePageRoute({ protocol: 'http:', pathname: '/thread', search: '?f=01KV@umber&in=rex' }))
      .toStrictEqual({ page: 'thread', fiber: { uid: '01KV', host: 'umber' }, inRex: true, inMap: false })
    expect(parsePageRoute({ protocol: 'file:', pathname: '/x/harness-board-dist/index.html', search: '?example=threads&page=thread&f=01KV@umber' }))
      .toStrictEqual({ page: 'thread', fiber: { uid: '01KV', host: 'umber' }, inRex: false, inMap: false })
    expect(parsePageRoute({ protocol: 'http:', pathname: '/desk', search: '?in=rex' }))
      .toStrictEqual({ page: 'desk', fiber: undefined, inRex: true, inMap: false })
    expect(parsePageRoute({ protocol: 'file:', pathname: '/x/harness-board-dist/index.html', search: '?page=desk' }))
      .toStrictEqual({ page: 'desk', fiber: undefined, inRex: false, inMap: false })
    expect(parsePageRoute({ protocol: 'http:', pathname: '/map', search: '?in=rex' }))
      .toStrictEqual({ page: 'map', fiber: undefined, inRex: true, inMap: false })
    expect(parsePageRoute({ protocol: 'file:', pathname: '/x/harness-board-dist/index.html', search: '?page=map' }))
      .toStrictEqual({ page: 'map', fiber: undefined, inRex: false, inMap: false })
    expect(parsePageRoute({ protocol: 'http:', pathname: '/thread', search: '?f=01KV@umber&in=map' }))
      .toStrictEqual({ page: 'thread', fiber: { uid: '01KV', host: 'umber' }, inRex: false, inMap: true })
    expect(parsePageRoute({ protocol: 'http:', pathname: '/thread', search: '?f=01KV@umber&from=map' }))
      .toStrictEqual({ page: 'thread', fiber: { uid: '01KV', host: 'umber' }, inRex: false, inMap: false, from: 'map' })
    expect(parsePageRoute({ protocol: 'http:', pathname: '/thread', search: '?f=01KV@umber&view=tapestry' }))
      .toStrictEqual({ page: 'thread', fiber: { uid: '01KV', host: 'umber' }, inRex: false, inMap: false, tapestry: true })
    // An `f` without both halves names no fiber.
    for (const f of ['01KV', '@umber', '01KV@', '']) expect(parsePageRoute({ protocol: 'http:', pathname: '/thread', search: `?f=${f}` }).fiber).toBeUndefined()
  })

  it('opens another fiber\'s thread page keeping the rest of the address, and returns to Desk dropping f', () => {
    expect(threadHref('http://127.0.0.1:4000/thread?f=a@h&in=rex', { uid: 'b', host: 'g' })).toBe('http://127.0.0.1:4000/thread?f=b%40g&in=rex')
    expect(threadHref('http://127.0.0.1:4000/desk', { uid: 'b', host: 'g' })).toBe('http://127.0.0.1:4000/thread?f=b%40g')
    expect(threadHref('file:///d/index.html?example=threads&page=thread&f=a@h', { uid: 'b', host: 'g' })).toBe('file:///d/index.html?example=threads&page=thread&f=b%40g')
    expect(pageHref('http://127.0.0.1:4000/thread?f=a@h', 'desk')).toBe('http://127.0.0.1:4000/desk')
    expect(pageHref('file:///d/index.html?example=threads&page=thread&f=a@h', 'desk')).toBe('file:///d/index.html?example=threads&page=desk')
    // The words for one thread's box stay with it, and so does the tab it was opened on.
    expect(threadHref('http://127.0.0.1:4000/thread?f=a@h&say=hi&view=tapestry', { uid: 'b', host: 'g' })).toBe('http://127.0.0.1:4000/thread?f=b%40g')
    expect(pageHref('http://127.0.0.1:4000/thread?f=a@h&view=tapestry', 'desk')).toBe('http://127.0.0.1:4000/desk')
  })

  it('a fiber opened from the map says so, and one opened from the map\'s frame opens in the whole tab', () => {
    expect(fiberHref('http://127.0.0.1:4000/map', { uid: 'b', host: 'g' }, 'map')).toBe('http://127.0.0.1:4000/thread?f=b%40g&from=map')
    expect(fiberHref('http://127.0.0.1:4000/map?in=rex', { uid: 'b', host: 'g' }, 'map')).toBe('http://127.0.0.1:4000/thread?in=rex&f=b%40g&from=map')
    expect(fiberHref('http://127.0.0.1:4000/thread?f=a@h&in=map', { uid: 'b', host: 'g' }, 'map')).toBe('http://127.0.0.1:4000/thread?f=b%40g&from=map')
    expect(fiberHref('http://127.0.0.1:4000/thread?f=a@h&from=map', { uid: 'b', host: 'g' })).toBe('http://127.0.0.1:4000/thread?f=b%40g')
    expect(pageHref('http://127.0.0.1:4000/thread?f=a@h&from=map', 'map')).toBe('http://127.0.0.1:4000/map')
  })
})

describe('the thread page', () => {
  const now = Date.now()
  let requests: Array<{ url: string; method: string; body?: string; headers: Headers }>
  let go: { went: boolean; place: string }
  let serveFiles: ((url: string, method: string, headers: Headers) => Response) | undefined
  let localFibers: Map<string, Record<string, unknown>>
  let localReadFails: number | undefined
  let boardRecords: Array<{ id: string; kind: string; fiber: string; by: { fiber?: string; label?: string }; to?: { label?: string; fiber?: string }; text?: string; timestamp: number; originName: string; files?: string[] }>
  let sentFiles: Array<{ fullPath: string; basename: string; timestamp: number; sessionId: string; uid: string; host: string; show?: boolean; caption?: string }>
  let usageResponse: Record<string, unknown> | null
  let voiceResponse: Record<string, unknown>
  let example: ReturnType<typeof workspaceExample>
  let transitionError: string | undefined
  let feeds: PageFeed[]
  let pages: ThreadPage[]
  let voices: PageVoice[]

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(now)
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() })
    transitionError = undefined
    example = workspaceExample(now)
    addThreadFixtures(example, now)
    const composite = () => servedFeed(example.feed, now)
    requests = []
    boardRecords = []
    sentFiles = []
    usageResponse = null
    voiceResponse = {
      available: true,
      enabled: false,
      muted: false,
      state: 'off',
      follow: true,
      system_audio: false,
      sources: ['desktop'],
      source: 'desktop',
      launch: null,
      target: null,
      destination: null,
      last: null,
      error: null,
    }
    feeds = []
    serveFiles = undefined
    localFibers = new Map()
    localReadFails = undefined
    pages = []
    voices = []
    go = { went: true, place: 'live' }
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET', headers = new Headers(init.headers)
      requests.push({ url, method, body: init.body as string | undefined, headers })
      const json = (body: unknown, extra: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...extra } })
      if (url.startsWith('/api/v1/fibers/composite')) {
        // The daemon's split: the live read leaves tempered and discarded fibers out, the archive holds them alone.
        const part = new URL(url, 'http://d').searchParams.get('archived'), etag = `"v1-${part}"`
        const whole = composite(), archived = (row: { column?: string }) => row.column === 'tempered' || row.column === 'discarded'
        const fibers = part === 'false' ? whole.fibers.filter(row => !archived(row)) : part === 'only' ? whole.fibers.filter(archived) : whole.fibers
        return headers.get('If-None-Match') === etag ? new Response(null, { status: 304 }) : json({ ...whole, fibers }, { ETag: etag })
      }
      if (url.startsWith('/api/v1/fibers/') && url.includes('body=true')) {
        const id = decodeURIComponent(url.split('/api/v1/fibers/')[1].split('?')[0])
        if (localReadFails) return new Response('{}', { status: localReadFails })
        const found = localFibers.get(id)
        return found ? json({ fibers: [found] }) : new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.startsWith('/api/v1/board/family')) return json({ family: WORKSPACE_UID, records: boardRecords, waiting: {}, reach_ms: 14 * 86_400_000 })
      if (url.startsWith('/api/v1/channels/dismissed')) return json({ dismissed: [], reach_ms: 14 * 86_400_000 })
      if (url === '/api/v1/channels/dismiss' && method === 'POST') return json({ ok: true })
      if (url.startsWith('/api/v1/sent-files/all/composite')) return json({ files: sentFiles, origins: {} })
      if (url.startsWith('/api/v1/transcript/usage')) return usageResponse ? json(usageResponse) : new Response('{}', { status: 404 })
      if (url.split('?')[0] === '/api/v1/voice') {
        if (method === 'POST') {
          const patch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
          voiceResponse = { ...voiceResponse, ...patch, state: (patch.enabled ?? voiceResponse.enabled) ? 'listening' : 'off' }
        }
        return json(voiceResponse)
      }
      if (url.startsWith('/api/v1/file') && serveFiles) return serveFiles(url, method, headers)
      if (url.startsWith('/api/v1/agents') && method === 'GET') {
        return json([
          { id: 'claude-opus', cli: 'claude', model: 'claude-opus', default: true, effort_levels: ['low', 'medium', 'high'], default_effort: 'medium', chrome_capable: true },
          { id: 'codex-5', cli: 'codex', model: 'codex-5', default: false, effort_levels: ['medium', 'high'], default_effort: 'high', chrome_capable: false },
        ])
      }
      if (url === '/api/v1/lifecycle' && method === 'POST') return json({ ok: true })
      if (url === '/api/v1/transition' && method === 'POST') return transitionError ? new Response(JSON.stringify({ error: transitionError }), { status: 409, headers: { 'Content-Type': 'application/json' } }) : json({ invoked: true })
      if (url === '/api/v1/felt-edit' && method === 'POST') return json({ ok: true })
      if (url === '/api/v1/go' && method === 'POST') return json(go)
      if (url === '/api/v1/attach' && method === 'POST') return json({ attached: true, session: 'resumed-session' })
      if (url === '/api/v1/dispatch' && method === 'POST') return json({ dispatched: true, tmux_session: 'started-session' })
      return new Response('{}', { status: 404 })
    }))
  })
  afterEach(() => {
    for (const page of pages) page.dispose()
    for (const voice of voices) voice.dispose()
    for (const feed of feeds) feed.stop()
    document.body.replaceChildren()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function open(search: string, navigate = vi.fn()): Promise<{ page: ThreadPage; feed: PageFeed; voice: PageVoice; navigate: typeof navigate }> {
    const route = parsePageRoute({ protocol: 'http:', pathname: '/thread', search })
    const feed = new PageFeed('', route.fiber)
    feeds.push(feed)
    const voice = new PageVoice('')
    voices.push(voice)
    const page = new ThreadPage(feed, { base: '', route, navigate, voice })
    pages.push(page)
    document.body.append(page.el)
    if (route.say) page.fill(route.say)
    feed.start()
    for (let i = 0; i < 4; i++) await settle()
    return { page, feed, voice, navigate }
  }
  /** Opens a family root's Tapestry tab: its constitution's view draws only while it shows. */
  async function filesTab(page: ThreadPage): Promise<void> {
    page.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="files"]')!.click()
    for (let i = 0; i < 4; i++) await settle()
  }
  const rows = (page: ThreadPage): string[] => [...page.el.querySelectorAll<HTMLElement>('.ov-thread')].map(row => row.dataset.fiber!)
  const row = (page: ThreadPage, fiber: string): HTMLElement => page.el.querySelector<HTMLElement>(`.ov-thread[data-fiber="${fiber}"]`)!
  const posts = () => requests.filter(each => each.method === 'POST')

  it('draws one constitution from the board\'s feed, lists no tempered or discarded thread, and never touches Rex focus', async () => {
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    // A family root opens on its Posts: its constitution's view, hidden beside them, has not drawn.
    expect(page.el.querySelector('.ov-name')!.textContent).toBe('')
    await filesTab(page)
    expect(page.el.querySelector('.ov-name')!.textContent).toBe('calibration-report')
    expect(rows(page)).toContain('thread-analysis')
    page.el.querySelector<HTMLButtonElement>('.ov-quiet')!.click()
    const all = rows(page)
    expect(all).toContain('thread-draft')
    expect(all).not.toContain('thread-archive')
    expect(all).not.toContain('thread-discard')
    // Its head shows its pages, its lifecycle acts standing in the bar above, and no edits, which only the board's reader bakes.
    expect([...page.el.querySelectorAll<HTMLElement>('.ov-tools [data-part]')].map(each => each.dataset.part)).not.toContain('edits')
    expect(page.el.querySelector('.ws-fiber-acts')).toBeNull()
    expect(requests.map(each => new URL(each.url, 'http://d').pathname).filter(path => /voice\/target|attach|terminal/.test(path))).toStrictEqual([])
  })

  it('a tempered thread\'s own page still draws it, read from the archive the live read leaves it out of', async () => {
    const { page } = await open(`?f=thread-archive@${WORKSPACE_HOST}`)
    await filesTab(page)
    expect(page.el.querySelector('.ov-name')!.textContent).toBe('archive')
    expect(requests.filter(each => each.url.startsWith('/api/v1/fibers/composite')).map(each => each.url)).toStrictEqual([
      '/api/v1/fibers/composite?archived=false', '/api/v1/fibers/composite?archived=only',
    ])
  })

  it('a thread outside this fleet reads its local note and tapestry instead of stopping at not on the board', async () => {
    const uid = '01KVEXTERNAL00000000000001'
    localFibers.set(uid, {
      origin: WORKSPACE_HOST,
      felt_store: '/home/fixture/loom',
      path: '.felt/shared/external/run.md',
      dir: '/home/fixture/loom/.felt/shared/external/run',
      report_path: '/home/fixture/loom/.felt/shared/external/run/tapestry.html',
      fiber: {
        id: 'shared/external/run',
        uid,
        name: 'External run',
        status: 'active',
        outcome: 'Cross-checked on the partner cluster.',
        body: '## Constitution\n\nInspect the **residual** curve.',
      },
    })
    serveFiles = () => new Response('<html><body><h1>External tapestry</h1></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })

    const { page, navigate } = await open(`?f=${uid}@partner-box&from=map`)
    expect(page.el.querySelector('.pg-status')!.textContent).toBe('Runs on partner-box, outside this fleet.')
    expect(page.el.querySelector<HTMLElement>('.pg-local')!.hidden).toBe(false)
    expect(page.el.querySelector('.pg-local-title')!.textContent).toBe('External run')
    expect(page.el.querySelector('.pg-local-outcome')!.textContent).toContain('Cross-checked on the partner cluster.')
    expect(page.el.querySelector('.rd-note-body')!.textContent).toContain('Inspect the residual curve.')
    expect(page.el.querySelector('.pg-bar-title')!.textContent).toBe('run')

    const tapestryBtn = [...page.el.querySelectorAll<HTMLButtonElement>('.pg-local-tabs .pg-mode-pill')].find(b => b.textContent === 'Tapestry')!
    tapestryBtn.click()
    await settle()
    expect(page.el.querySelector<HTMLElement>('.pg-local-tapestry')!.hidden).toBe(false)
    expect(page.el.querySelector<HTMLElement>('.pg-local-note')!.hidden).toBe(true)
    expect(requests.some(r => r.url.includes('/api/v1/file') && r.url.includes('tapestry.html'))).toBe(true)

    // Links inside the local fallback tapestry route through ThreadPage.link.
    const localFrame = page.el.querySelector<HTMLIFrameElement>('.pg-local-tapestry .kbn-fileview-frame')!
    expect(localFrame).not.toBeNull()
    window.dispatchEvent(new MessageEvent('message', {
      data: { protocol: 'shuttle-document', version: 1, type: 'ready', payload: {} },
      source: localFrame.contentWindow,
    }))
    window.dispatchEvent(new MessageEvent('message', {
      data: { protocol: 'shuttle-document', version: 1, type: 'navigate', payload: { href: `#/board/${WORKSPACE_UID}@${WORKSPACE_HOST}` } },
      source: localFrame.contentWindow,
    }))
    await settle()
    expect(navigate).toHaveBeenCalledWith(`${window.location.origin}/thread?f=${WORKSPACE_UID}%40${WORKSPACE_HOST}`)
  })

  it('a fiber missing from both the board and the local store explains why plainly', async () => {
    const { page: foreign } = await open('?f=01KVMISSING000000000000001@partner-box')
    expect(foreign.el.querySelector('.pg-status')!.textContent).toBe('Runs on partner-box, outside this fleet.')
    expect(foreign.el.querySelector<HTMLElement>('.pg-local')!.hidden).toBe(true)

    const { page: known } = await open(`?f=01KVMISSING000000000000002@${WORKSPACE_HOST}`)
    expect(known.el.querySelector('.pg-status')!.textContent).toBe('This thread is not on the board.')
    expect(known.el.querySelector<HTMLElement>('.pg-local')!.hidden).toBe(true)
  })

  // Any failure of the local read used to settle that the fiber did not exist, until the page was reloaded.
  it('a local read that fails is made again with the board\'s next read; a fiber the store says it does not have is asked for once', async () => {
    const uid = '01KVEXTERNAL00000000000002'
    localReadFails = 500
    const { page, feed } = await open(`?f=${uid}@partner-box`)
    const status = (): string => page.el.querySelector('.pg-status')!.textContent!
    const asked = (id: string): number => requests.filter(each => each.url.startsWith(`/api/v1/fibers/${id}`)).length
    const read = async (from: PageFeed): Promise<void> => { from.refresh(); for (let i = 0; i < 4; i++) await settle() }
    expect(status()).toBe('Runs on partner-box, outside this fleet. Its local copy could not be read; trying again.')
    expect(asked(uid)).toBe(1)
    localReadFails = undefined
    localFibers.set(uid, { origin: WORKSPACE_HOST, felt_store: '/home/fixture/loom', path: '.felt/shared/run.md', fiber: { id: 'shared/run', uid, name: 'External run', body: 'Inspect the curve.' } })
    await read(feed)
    expect(page.el.querySelector('.pg-local-title')!.textContent).toBe('External run')
    expect(status()).toBe('Runs on partner-box, outside this fleet.')
    expect(asked(uid)).toBe(2)

    const gone = await open('?f=01KVMISSING000000000000001@partner-box')
    await read(gone.feed)
    await read(gone.feed)
    expect(asked('01KVMISSING000000000000001')).toBe(1)
  })

  it('in a Rex pane, a row asks the owner to go there and the page stays; a fiber with no worker is said to be not running, one Rex could not show is said so', async () => {
    const { page, navigate } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}&in=rex`)
    await filesTab(page)
    row(page, 'thread-analysis').click()
    await settle()
    expect(posts().map(each => [each.url, JSON.parse(each.body!)])).toStrictEqual([['/api/v1/go', { fiber_id: 'thread-analysis', origin: WORKSPACE_HOST }]])
    expect(page.el.querySelector<HTMLElement>('.pg-said')!.hidden).toBe(true)
    go = { went: false, place: 'none' }
    row(page, 'thread-review').click()
    await settle(); await settle()
    const said = page.el.querySelector<HTMLElement>('.pg-said')!
    expect([said.hidden, said.textContent]).toStrictEqual([false, 'review is not running.'])
    // A live worker Rex could not show is not said to be not running.
    go = { went: false, place: 'live' }
    row(page, 'thread-analysis').click()
    await settle(); await settle()
    expect([said.hidden, said.textContent]).toStrictEqual([false, 'Rex could not show analysis.'])
    expect(navigate).not.toHaveBeenCalled()
  })

  it('in a browser, a row opens that fiber\'s page and moves no Rex', async () => {
    const { page, navigate } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    await filesTab(page)
    row(page, 'thread-analysis').click()
    expect(navigate).toHaveBeenCalledWith(`${window.location.origin}/thread?f=thread-analysis%40${WORKSPACE_HOST}`)
    expect(posts()).toStrictEqual([])
  })

  it('an address with say= opens with its words in the message box, unsent and focused, and is the thread\'s own address after', async () => {
    const thread = `/thread?f=thread-review%40${WORKSPACE_HOST}`
    window.history.replaceState(null, '', `${thread}&say=Galaxy%2042%0A%0Ashear%20%3D%200.1%20%26%20up`)
    const { page } = await open(window.location.search)
    const box = page.el.querySelector<HTMLElement>('.ws-worker-message')!
    expect(box.textContent).toBe('Galaxy 42\n\nshear = 0.1 & up')
    expect(document.activeElement).toBe(box)
    expect(window.location.pathname + window.location.search).toBe(thread)
    // Words go after a draft, once however often they are asked for.
    box.textContent = 'My draft'
    page.fill('Galaxy 42')
    page.fill('Galaxy 42')
    expect(box.textContent).toBe('My draft\n\nGalaxy 42')
    expect(posts()).toStrictEqual([])
    window.history.replaceState(null, '', '/')
  })

  it('a tapestry\'s link with say= fills this thread\'s box in place, and opens another thread\'s page in a window of its own', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} })
    const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null)
    const tapestry = '<!doctype html><p>Galaxies</p>'
    serveFiles = url => url.startsWith('/api/v1/file-info')
      ? new Response(JSON.stringify({ exists: true, size: tapestry.length, modified_at: Math.floor(now / 1000) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      : new Response(tapestry, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    await filesTab(page)
    await waitUntil(() => !!page.el.querySelector('.ov-unfold .kbn-fileview-frame'))
    const source = page.el.querySelector<HTMLIFrameElement>('.ov-unfold .kbn-fileview-frame')!.contentWindow
    const send = (type: string, payload: object): void => { window.dispatchEvent(new MessageEvent('message', { data: { protocol: 'shuttle-document', version: 1, type, payload }, source })) }
    send('ready', {})
    send('navigate', { href: `/thread?f=${WORKSPACE_UID}@${WORKSPACE_HOST}&say=Why%20this%20one%3F` })
    expect(page.el.querySelector('.ws-worker-message')!.textContent).toBe('Why this one?')
    expect(windowOpen).not.toHaveBeenCalled()
    const other = `/thread?f=thread-review@${WORKSPACE_HOST}&say=Why%20this%20one%3F`
    send('navigate', { href: other })
    expect(windowOpen.mock.calls).toStrictEqual([[other, '_blank', 'noopener']])
    expect(posts()).toStrictEqual([])
  })

  it('opened from the map, its back reads ← Map and returns there', async () => {
    const { page, navigate } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}&from=map`)
    const back = page.el.querySelector<HTMLButtonElement>('.pg-back')!
    expect(back.textContent).toBe('← Map')
    back.click()
    expect(navigate).toHaveBeenCalledWith(`${window.location.origin}/map`)
  })

  it('opened by the map, its ← Map is the browser\'s back, so the map is one entry behind and not one ahead', async () => {
    window.history.replaceState(null, '', '/map')
    const leave = vi.fn((href: string) => window.history.pushState(null, '', href))
    openFiber({ base: '', route: parsePageRoute(window.location), navigate: leave, say: () => {} }, { uid: WORKSPACE_UID, host: WORKSPACE_HOST }, 'workspace', 'map')
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    const { page, navigate } = await open(window.location.search)
    page.el.querySelector<HTMLButtonElement>('.pg-back')!.click()
    expect(back).toHaveBeenCalledOnce()
    expect(navigate).not.toHaveBeenCalled()
    back.mockRestore()
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
  })

  it('framed in the map\'s panel, it draws no bar of its own and a row opens that fiber\'s page from the map', async () => {
    const { page, navigate } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}&in=map`)
    expect(page.el.querySelector<HTMLElement>('.pg-nav')!.hidden).toBe(true)
    await filesTab(page)
    row(page, 'thread-analysis').click()
    expect(navigate).toHaveBeenCalledWith(`${window.location.origin}/thread?f=thread-analysis%40${WORKSPACE_HOST}&from=map`)
    expect(posts()).toStrictEqual([])
  })

  it('pulling a thread\'s page down past its top goes nowhere', async () => {
    const { page, navigate } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
    page.el.querySelector('.ws-family-scroll')!.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }))
    expect(navigate).not.toHaveBeenCalled()
  })

  it('unfolds the lead tapestry full-bleed with no fold control or bar when alone, and keeps the file switcher accessible when other files exist', async () => {
    const html = '<!doctype html><p>Full tapestry</p>'
    serveFiles = url => {
      if (!url.includes('tapestry.html')) return new Response('{}', { status: 404 })
      if (url.startsWith('/api/v1/file-info')) return new Response(JSON.stringify({ exists: true, size: html.length, modified_at: Math.floor(now / 1000) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    await filesTab(page)
    const unfold = page.el.querySelector<HTMLElement>('.ov-unfold')!
    expect(unfold.hasAttribute('data-unfolded')).toBe(true)
    expect(unfold.hasAttribute('data-pinned-file')).toBe(true)
    expect(unfold.querySelector('.uf-card')).toBeNull()
    expect(unfold.querySelector('.uf-name')!.textContent).toBe('Tapestry')
    expect(unfold.querySelector<HTMLElement>('.uf-page')!.dataset.kind).toBe('html')
    expect(unfold.querySelector('.kbn-fileview-frame')).not.toBeNull()
    // Lead tapestry alone: fold control and bar are hidden, and Escape does not fold it.
    expect(unfold.querySelector<HTMLButtonElement>('.uf-fold')!.hidden).toBe(true)
    expect(unfold.querySelector<HTMLElement>('.uf-bar')!.hidden).toBe(true)
    unfold.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(unfold.hasAttribute('data-unfolded')).toBe(true)

    // With another shown file, the file switcher bar appears while the fold control stays hidden on the lead tapestry.
    sentFiles = [{ fullPath: '/tmp/plot.png', basename: 'plot.png', timestamp: now - 1_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST, show: true }]
    await vi.advanceTimersByTimeAsync(SENDS_POLL_MS)
    for (let i = 0; i < 4; i++) await settle()
    expect(unfold.querySelector<HTMLElement>('.uf-bar')!.hidden).toBe(false)
    expect(unfold.querySelector<HTMLElement>('.uf-steps')!.hidden).toBe(false)
    expect(unfold.querySelector<HTMLButtonElement>('.uf-fold')!.hidden).toBe(true)
  })

  it('runs a page only in the pane on show: one unfolded in Posts moves to Tapestry and back with the tab', async () => {
    const html = '<!doctype html><p>Tapestry</p>'
    const tapestry = '/fixture-store/workspace/.felt/research/workspace/calibration-report/tapestry.html'
    serveFiles = url => {
      if (!url.includes('tapestry.html')) return new Response('{}', { status: 404 })
      if (url.startsWith('/api/v1/file-info')) return new Response(JSON.stringify({ exists: true, size: html.length, modified_at: Math.floor(now / 1000) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    boardRecords = [{ id: 'rec-tapestry', kind: 'post', fiber: WORKSPACE_UID, by: { fiber: WORKSPACE_UID }, to: { label: 'human' }, text: 'The tapestry is ready.', timestamp: now - 10_000, originName: WORKSPACE_HOST, files: [tapestry] }]
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    const postsPane = page.el.querySelector<HTMLElement>('.pg-posts')!
    const familyPane = page.el.querySelector<HTMLElement>('.ws-family-page')!
    // The viewers running the page (a rewrite stages its next frame beside the one on show); a preview's inert frame runs nothing.
    const frames = (pane: HTMLElement): number => [...pane.querySelectorAll('.kbn-fileview-frame-wrap')].filter(wrap => wrap.querySelector(':scope > iframe')).length
    // Hidden beside the Posts, the constitution's view runs nothing.
    expect(frames(familyPane)).toBe(0)
    postsPane.querySelector<HTMLButtonElement>('.uf-card')!.click()
    await vi.waitFor(() => expect(frames(postsPane)).toBe(1))
    await filesTab(page)
    await vi.waitFor(() => expect(frames(familyPane)).toBe(1))
    expect(frames(postsPane)).toBe(0)
    page.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="posts"]')!.click()
    for (let i = 0; i < 4; i++) await settle()
    await vi.waitFor(() => expect(frames(postsPane)).toBe(1))
    expect(frames(familyPane)).toBe(0)
  })

  it('its constitution unfolds in place, beside its files, and folds when asked for again', async () => {
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    await filesTab(page)
    page.el.querySelector<HTMLButtonElement>('.ov-tools [data-part="constitution"]')!.click()
    for (let i = 0; i < 4; i++) await settle()
    const unfold = page.el.querySelector<HTMLElement>('.ov-unfold')!
    expect([unfold.hasAttribute('data-unfolded'), unfold.querySelector('.uf-name')!.textContent]).toStrictEqual([true, 'Constitution'])
    expect(unfold.querySelector<HTMLElement>('.uf-page')!.dataset.key).toMatch(/:\/fixture-store\/workspace\/.*\/calibration-report\.md$/)
    // Asked for again, it folds.
    page.el.querySelector<HTMLButtonElement>('.ov-tools [data-part="constitution"]')!.click()
    for (let i = 0; i < 4; i++) await settle()
    expect(unfold.hasAttribute('data-unfolded')).toBe(false)
  })

  it('reads the board again only while it is visible, revalidating what it holds', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    const reads = () => requests.filter(each => each.url.startsWith('/api/v1/fibers/composite'))
    expect(reads().map(each => each.headers.get('If-None-Match'))).toStrictEqual([null])
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(reads().map(each => each.headers.get('If-None-Match'))).toStrictEqual([null, '"v1-false"'])
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(reads()).toHaveLength(2)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(reads()).toHaveLength(3)
  })

  it('polls sent-files every 10s while visible and pauses when hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    const sendsReads = () => requests.filter(each => each.url.startsWith('/api/v1/sent-files/all/composite'))
    expect(sendsReads()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(SENDS_POLL_MS)
    expect(sendsReads()).toHaveLength(2)
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(SENDS_POLL_MS * 3)
    expect(sendsReads()).toHaveLength(2)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(sendsReads()).toHaveLength(3)
  })

  it('auto-advances to a newly shown file when idle without stealing focus, and never yanks a file already present on mount or while active', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const html = '<!doctype html><p>Tapestry</p>'
    serveFiles = url => {
      if (!url.includes('tapestry.html')) return new Response('{}', { status: 404 })
      if (url.startsWith('/api/v1/file-info')) return new Response(JSON.stringify({ exists: true, size: html.length, modified_at: Math.floor(now / 1000) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    sentFiles = [{ fullPath: '/tmp/initial.png', basename: 'initial.png', timestamp: now - 5_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST, show: true }]
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    await filesTab(page)
    const unfold = page.el.querySelector<HTMLElement>('.ov-unfold')!
    // Tapestry unfolds when its view first shows; the pre-existing show:true file does not yank away from it.
    expect([unfold.hasAttribute('data-unfolded'), unfold.querySelector('.uf-name')!.textContent]).toStrictEqual([true, 'Tapestry'])

    // New show:true arrives while idle -> auto-advances to it without stealing focus.
    sentFiles = [
      ...sentFiles,
      { fullPath: '/tmp/fresh.png', basename: 'fresh.png', timestamp: now + 10_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST, show: true },
    ]
    await vi.advanceTimersByTimeAsync(SENDS_POLL_MS)
    for (let i = 0; i < 4; i++) await settle()
    expect([unfold.hasAttribute('data-unfolded'), unfold.querySelector('.uf-name')!.textContent]).toStrictEqual([true, 'fresh.png'])
    expect(document.activeElement).not.toBe(unfold.querySelector('.uf-page'))

    // User interacts (pointerdown): a newer show:true within 60s must NOT yank, and lights the unread dot.
    document.dispatchEvent(new Event('pointerdown'))
    sentFiles = [
      ...sentFiles,
      { fullPath: '/tmp/later.png', basename: 'later.png', timestamp: now + 20_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST, show: true },
    ]
    await vi.advanceTimersByTimeAsync(SENDS_POLL_MS)
    for (let i = 0; i < 4; i++) await settle()
    expect(unfold.querySelector('.uf-name')!.textContent).toBe('fresh.png')
    expect(page.el.querySelector('.ov-tools [data-part="sends"]')!.hasAttribute('data-unread')).toBe(true)
    expect(unfold.querySelector('.uf-count')!.hasAttribute('data-unread')).toBe(true)

    // After 60s of idleness, a brand-new show:true auto-advances again.
    await vi.advanceTimersByTimeAsync(AUTO_ADVANCE_IDLE_MS)
    sentFiles = [
      ...sentFiles,
      { fullPath: '/tmp/after-idle.png', basename: 'after-idle.png', timestamp: Date.now() + 1_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST, show: true },
    ]
    await vi.advanceTimersByTimeAsync(SENDS_POLL_MS)
    for (let i = 0; i < 4; i++) await settle()
    expect(unfold.querySelector('.uf-name')!.textContent).toBe('after-idle.png')
  })

  it('does not auto-advance for a new sent file without show: true', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const html = '<!doctype html><p>Tapestry</p>'
    serveFiles = url => {
      if (!url.includes('tapestry.html')) return new Response('{}', { status: 404 })
      if (url.startsWith('/api/v1/file-info')) return new Response(JSON.stringify({ exists: true, size: html.length, modified_at: Math.floor(now / 1000) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    await filesTab(page)
    const unfold = page.el.querySelector<HTMLElement>('.ov-unfold')!
    expect(unfold.querySelector('.uf-name')!.textContent).toBe('Tapestry')
    sentFiles = [{ fullPath: '/tmp/quiet.png', basename: 'quiet.png', timestamp: now + 10_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST, show: false }]
    await vi.advanceTimersByTimeAsync(SENDS_POLL_MS)
    for (let i = 0; i < 4; i++) await settle()
    expect(unfold.querySelector('.uf-name')!.textContent).toBe('Tapestry')
  })

  it('does not schedule further polls after stop() and dispose()', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const { page, feed, voice } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    const feedReads = () => requests.filter(each => each.url.startsWith('/api/v1/fibers/') || each.url.startsWith('/api/v1/sent-files/')).length
    const beforeFeed = feedReads()
    feed.stop()
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(feedReads()).toBe(beforeFeed)
    const beforeDispose = requests.length
    page.dispose()
    voice.dispose()
    await vi.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(requests.length).toBe(beforeDispose)
  })

  it('shows the docked footer on live, quiet, and archived threads, and dispatches send/resume and new session', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockClear().mockReturnValue(false)

    // Live worker: docked footer is visible; sending a message uses continue, and New session with a message uses fresh.
    const { page: livePage } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
    expect(livePage.el.hasAttribute('data-dock')).toBe(true)
    const liveDock = livePage.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!
    expect(liveDock.classList.contains('ws-stage-band')).toBe(true)
    expect(liveDock.querySelector('.ws-dock')).not.toBeNull()
    expect(liveDock.hidden).toBe(false)
    const liveMsg = liveDock.querySelector<HTMLElement>('.ws-worker-message')!
    const livePrimary = liveDock.querySelector<HTMLButtonElement>('.ws-worker-primary')!
    const liveFresh = liveDock.querySelector<HTMLButtonElement>('.ws-worker-fresh')!
    expect(livePrimary.disabled).toBe(true)
    liveMsg.textContent = 'Check the residuals'
    liveMsg.dispatchEvent(new Event('input'))
    expect(livePrimary.disabled).toBe(false)
    livePrimary.click()
    await settle(); await settle()
    const liveSend = JSON.parse(posts().filter(each => each.url === '/api/v1/dispatch').at(-1)!.body!) as Record<string, unknown>
    expect(liveSend.resume_mode).toBe('continue')
    expect(liveSend.user_message).toBe('Check the residuals')
    expect(liveSend.origin).toBe(WORKSPACE_HOST)

    liveMsg.textContent = 'Start fresh with new seed'
    liveMsg.dispatchEvent(new Event('input'))
    expect(liveFresh.hidden).toBe(false)
    liveFresh.click()
    await settle(); await settle()
    expect(dialogIn()!.textContent).toContain('This cuts the open session')
    await answerConfirm(true)
    expect(confirmSpy).not.toHaveBeenCalled()
    const liveNew = JSON.parse(posts().filter(each => each.url === '/api/v1/dispatch').at(-1)!.body!) as Record<string, unknown>
    expect(liveNew.resume_mode).toBe('fresh')
    expect(liveNew.user_message).toBe('Start fresh with new seed')

    // Tempered and discarded threads also show the docked footer so a fresh session can be started, while staying in Tapestry mode (Posts hidden; Changes visible when project_dir is set).
    const { page: temperedPage } = await open(`?f=thread-archive@${WORKSPACE_HOST}`)
    const temperedDock = temperedPage.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!
    expect(temperedDock.hidden).toBe(false)
    expect(temperedPage.el.hasAttribute('data-dock')).toBe(true)
    expect(temperedPage.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="posts"]')!.hidden).toBe(true)
    expect(temperedPage.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="changes"]')!.hidden).toBe(false)
    expect(temperedPage.el.querySelector<HTMLElement>('.ws-family-page')!.hidden).toBe(false)

    const { page: discardedPage } = await open(`?f=thread-discard@${WORKSPACE_HOST}`)
    const discardedDock = discardedPage.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!
    expect(discardedDock.hidden).toBe(false)
    expect(discardedPage.el.hasAttribute('data-dock')).toBe(true)
    expect(discardedPage.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="posts"]')!.hidden).toBe(true)
    expect(discardedPage.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="changes"]')!.hidden).toBe(false)
    expect(discardedPage.el.querySelector<HTMLElement>('.ws-family-page')!.hidden).toBe(false)

    // Quiet thread (awaiting review, no live worker): docked footer offers Resume and New session.
    const { page: quietPage } = await open(`?f=thread-review@${WORKSPACE_HOST}&in=rex`)
    const quietDock = quietPage.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!
    expect(quietDock.hidden).toBe(false)
    const primary = quietDock.querySelector<HTMLButtonElement>('.ws-worker-primary')!
    expect(primary.hidden).toBe(false)
    const beforeQuiet = posts().filter(each => each.url === '/api/v1/dispatch').length
    primary.click()
    await settle(); await settle()
    const dispatches = posts().filter(each => each.url === '/api/v1/dispatch')
    expect(dispatches).toHaveLength(beforeQuiet + 1)
    const body = JSON.parse(dispatches.at(-1)!.body!) as Record<string, unknown>
    expect(body.force).toBe(true)
    expect(body.ad_hoc).toBe(true)
    expect(body.origin).toBe(WORKSPACE_HOST)
    expect(['previous', 'continue']).toContain(body.resume_mode)

    const fresh = quietDock.querySelector<HTMLButtonElement>('.ws-worker-fresh')!
    if (!fresh.hidden) {
      fresh.click()
      await settle(); await settle()
      const latest = JSON.parse(posts().filter(each => each.url === '/api/v1/dispatch').at(-1)!.body!) as Record<string, unknown>
      expect(latest.resume_mode).toBe('fresh')
    }
  })

  it('seats ListenControl and VoiceStrip in the docked footer and toggles Listen through /api/v1/voice', async () => {
    const { page } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
    const dock = page.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!
    const mic = dock.querySelector<HTMLButtonElement>('.listen-mic')!
    const dropdown = dock.querySelector<HTMLButtonElement>('.listen-dropdown')!
    const strip = dock.querySelector<HTMLElement>('[data-part="voice-strip"]')!
    expect(mic).not.toBeNull()
    expect(dropdown).not.toBeNull()
    expect(strip.hidden).toBe(true)
    expect(mic.disabled).toBe(false)
    expect(mic.getAttribute('aria-label')).toBe('Listen')

    mic.click()
    await settle(); await settle()
    const voicePosts = posts().filter(each => each.url.split('?')[0] === '/api/v1/voice')
    expect(voicePosts).toHaveLength(1)
    expect(JSON.parse(voicePosts[0]!.body!)).toMatchObject({ enabled: true, muted: false, source: 'desktop' })
    expect(mic.classList.contains('listen-on')).toBe(true)
    expect(mic.getAttribute('aria-label')).toBe('Mute')
  })

  it('renders chevron prompt with inline context/cache meter placeholder that hides while typing', async () => {
    // Warm cache: shows chevron prompt, no "Message ..." placeholder, formatted token count, and warm cache pie inside the box.
    usageResponse = { context: 142_000, window: 1_000_000, cache_warm_until: now + 180_000, cache_ttl: 300_000 }
    const { page: warmPage } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
    const warmDock = warmPage.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!
    expect(warmDock.querySelector('.ws-band-head')).toBeNull()
    expect(warmDock.querySelector('.ws-worker-prompt')?.textContent).toBe('›')
    const warmMsg = warmDock.querySelector<HTMLElement>('.ws-worker-message')!
    expect(warmMsg.dataset.placeholder).toBeUndefined()
    const warmHint = warmDock.querySelector<HTMLElement>('[data-part="worker-hint"]')!
    const warmMeter = warmHint.querySelector<HTMLElement>('[data-part="context-meter"]')!
    const warmCtx = warmHint.querySelector<HTMLElement>('[data-part="context"]')!
    const warmCache = warmHint.querySelector<HTMLElement>('[data-part="cache"]')!
    expect(warmHint.hidden).toBe(false)
    expect(warmMeter.hidden).toBe(false)
    expect(warmCtx.hidden).toBe(false)
    expect(warmCtx.textContent).toBe('142k')
    expect(warmCache.hidden).toBe(false)
    expect(warmCache.dataset.cache).toBe('warm')
    expect(warmCache.getAttribute('aria-label')).toMatch(/^Cache warm until /)

    // Typing hides the inline meter placeholder immediately; clearing brings it back.
    warmMsg.textContent = 'h'
    warmMsg.dispatchEvent(new Event('input'))
    expect(warmHint.hidden).toBe(true)
    warmMsg.textContent = ''
    warmMsg.dispatchEvent(new Event('input'))
    expect(warmHint.hidden).toBe(false)

    // Cold cache: shows formatted token count and cold cache state.
    usageResponse = { context: 42_500, window: 1_000_000, cache_warm_until: now - 60_000, cache_ttl: 300_000 }
    const { page: coldPage } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
    const coldMeter = coldPage.el.querySelector<HTMLElement>('[data-part="thread-dock"] [data-part="context-meter"]')!
    const coldCtx = coldPage.el.querySelector<HTMLElement>('[data-part="thread-dock"] [data-part="context"]')!
    const coldCache = coldPage.el.querySelector<HTMLElement>('[data-part="thread-dock"] [data-part="cache"]')!
    expect(coldMeter.hidden).toBe(false)
    expect(coldCtx.textContent).toBe('42.5k')
    expect(coldCache.dataset.cache).toBe('cold')
    expect(coldCache.getAttribute('aria-label')).toMatch(/^Cache cold since /)

    // A thread with no session hides the meter while keeping the docked footer visible.
    const { page: noSessionPage } = await open(`?f=thread-review@${WORKSPACE_HOST}`)
    expect(noSessionPage.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!.hidden).toBe(false)
    expect(noSessionPage.el.querySelector<HTMLElement>('[data-part="thread-dock"] [data-part="context-meter"]')!.hidden).toBe(true)
  })

  it('opens a family root on its tapestry where its address asks for it', async () => {
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}&view=tapestry`)
    expect(page.el.querySelector('.pg-mode-pill[aria-selected="true"]')!.getAttribute('data-mode')).toBe('files')
    expect(page.el.querySelector<HTMLElement>('.pg-posts')!.hidden).toBe(true)
    expect(page.el.querySelector<HTMLElement>('.ws-family-page')!.hidden).toBe(false)
  })

  it('defaults a family root to Posts mode, renders its stream, routes post clicks through go/navigate, toggles to Tapestry, and sends composer messages via dispatch', async () => {
    boardRecords = [
      { id: 'rec-1', kind: 'post', fiber: 'thread-analysis', by: { fiber: 'thread-analysis' }, to: { label: 'human' }, text: 'Analysis finished at 9 sigma.', timestamp: now - 10_000, originName: WORKSPACE_HOST },
      { id: 'rec-archived', kind: 'post', fiber: 'thread-archive', by: { fiber: 'thread-archive' }, to: { label: 'human' }, text: 'Should not show.', timestamp: now - 5_000, originName: WORKSPACE_HOST },
    ]
    const { page, navigate } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}&in=rex`)
    const modes = page.el.querySelector<HTMLElement>('.pg-modes')!
    const postsPane = page.el.querySelector<HTMLElement>('.pg-posts')!
    const familyPane = page.el.querySelector<HTMLElement>('.ws-family-page')!
    const postsTab = page.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="posts"]')!
    const filesTab = page.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="files"]')!

    expect(modes.hidden).toBe(false)
    expect(postsTab.getAttribute('aria-selected')).toBe('true')
    expect(postsPane.hidden).toBe(false)
    expect(familyPane.hidden).toBe(true)

    // Renders non-archived family post and excludes tempered fiber's post.
    const items = [...postsPane.querySelectorAll<HTMLElement>('.kbn-ch-item')]
    const analysisItem = items.find(each => each.textContent?.includes('Analysis finished at 9 sigma.'))
    expect(analysisItem).toBeDefined()
    expect(postsPane.textContent).not.toContain('Should not show.')

    // Clicking a post link in Rex mode posts /api/v1/go.
    analysisItem!.querySelector<HTMLButtonElement>('[data-item]')!.click()
    await settle()
    expect(posts().filter(each => each.url === '/api/v1/go').map(each => JSON.parse(each.body!)))
      .toStrictEqual([{ fiber_id: 'thread-analysis', origin: WORKSPACE_HOST }])
    expect(navigate).not.toHaveBeenCalled()

    // A post that waits on nothing is history: no ✓, and it stays in the stream.
    expect(analysisItem!.querySelector('.kbn-ch-clear')).toBeNull()
    expect(postsPane.textContent).toContain('Analysis finished at 9 sigma.')
    expect(posts().filter(each => each.url === '/api/v1/channels/dismiss')).toHaveLength(0)

    // Unified docked footer sends user_message to the family root via /api/v1/dispatch with no duplicate message box.
    expect(page.el.querySelectorAll('.ws-worker-message')).toHaveLength(1)
    expect(page.el.querySelector('.pg-composer')).toBeNull()
    const dock = page.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!
    expect(dock.hidden).toBe(false)
    const input = dock.querySelector<HTMLElement>('.ws-worker-message')!
    const sendBtn = dock.querySelector<HTMLButtonElement>('.ws-worker-primary')!
    input.textContent = 'Check the null tests'
    input.dispatchEvent(new Event('input'))
    sendBtn.click()
    await settle(); await settle()
    const dispatches = posts().filter(each => each.url === '/api/v1/dispatch')
    expect(dispatches).toHaveLength(1)
    const dispatchBody = JSON.parse(dispatches[0]!.body!) as Record<string, unknown>
    expect(dispatchBody.user_message).toBe('Check the null tests')
    expect(dispatchBody.resume_mode).toBe('continue')
    expect(dispatchBody.origin).toBe(WORKSPACE_HOST)
    expect(input.textContent).toBe('')

    // Toggling to Tapestry hides Posts, shows FamilyPage, and keeps the same floating bottom bar visible.
    filesTab.click()
    expect(filesTab.getAttribute('aria-selected')).toBe('true')
    expect(postsPane.hidden).toBe(true)
    expect(familyPane.hidden).toBe(false)
    expect(dock.hidden).toBe(false)

    // In a browser (no in=rex), clicking a post link navigates instead of calling /api/v1/go.
    const { page: browserPage, navigate: browserNav } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    const browserAnalysis = [...browserPage.el.querySelectorAll<HTMLElement>('.pg-posts .kbn-ch-item')].find(each => each.textContent?.includes('Analysis finished at 9 sigma.'))!
    browserAnalysis.querySelector<HTMLButtonElement>('[data-item]')!.click()
    expect(browserNav).toHaveBeenCalledWith(`${window.location.origin}/thread?f=thread-analysis%40${WORKSPACE_HOST}`)

    // A non-root sub-orchestrator (has sub-threads) with project_dir shows Posts and Changes beside Tapestry, defaulting to Tapestry.
    const { page: subPage } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
    expect(subPage.el.querySelector<HTMLElement>('.pg-modes')!.hidden).toBe(false)
    expect(subPage.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="posts"]')!.hidden).toBe(false)
    expect(subPage.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="changes"]')!.hidden).toBe(false)
    expect(subPage.el.querySelector<HTMLElement>('.pg-posts')!.hidden).toBe(true)
    expect(subPage.el.querySelector<HTMLElement>('.ws-family-page')!.hidden).toBe(false)

    // A non-root thread without project_dir (and no .change.json sends) hides the mode bar and Posts pane.
    const { page: draftPage } = await open(`?f=thread-draft@${WORKSPACE_HOST}`)
    expect(draftPage.el.querySelector<HTMLElement>('.pg-modes')!.hidden).toBe(true)
    expect(draftPage.el.querySelector<HTMLElement>('.pg-posts')!.hidden).toBe(true)
    expect(draftPage.el.querySelector<HTMLElement>('.ws-family-page')!.hidden).toBe(false)
  })

  it('opens thread settings popover lazily from the docked footer, fetches /api/v1/agents on click, and commits agent, effort, chrome, and due edits', async () => {
    const { page } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
    const dock = page.el.querySelector<HTMLElement>('[data-part="thread-dock"]')!
    const gear = dock.querySelector<HTMLButtonElement>('.ws-thread-settings')!
    expect(gear).not.toBeNull()
    expect(gear.getAttribute('aria-label')).toBe('Settings')
    // Zero-cost before open: /api/v1/agents is not fetched until clicked.
    expect(requests.filter(each => each.url.startsWith('/api/v1/agents'))).toHaveLength(0)

    gear.click()
    for (let i = 0; i < 4; i++) await settle()
    const agentFetches = requests.filter(each => each.url.startsWith('/api/v1/agents'))
    expect(agentFetches.map(each => each.url)).toStrictEqual([`/api/v1/agents?origin=${encodeURIComponent(WORKSPACE_HOST)}`])

    const panel = dock.querySelector<HTMLElement>('.ws-settings-menu')!
    expect(panel).not.toBeNull()
    expect(panel.getAttribute('side')).toBe('top')

    const agentSelect = panel.querySelector<HTMLSelectElement>('.kbn-ctl-agent-select')!
    const effortSelect = panel.querySelector<HTMLSelectElement>('.kbn-ctl-effort-select')!
    const chromeInput = panel.querySelector<HTMLInputElement>('.kbn-ctl-chrome input')!
    const dueInput = panel.querySelector<HTMLInputElement>('.kbn-ctl-date')!
    const facts = panel.querySelector<HTMLElement>('.ws-header-facts')!
    expect([...agentSelect.options].map(o => o.value)).toContain('claude-opus')
    expect([...agentSelect.options].map(o => o.value)).toContain('codex-5')
    // An agent the registry does not know keeps its name and offers no effort.
    expect(agentSelect.value).toBe('codex-sol')
    expect(effortSelect.hidden).toBe(true)
    agentSelect.value = 'claude-opus'
    agentSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await settle(); await settle()
    expect([...effortSelect.options].map(o => o.value)).toStrictEqual(['low', 'medium', 'high'])
    expect(facts.textContent).toContain(WORKSPACE_HOST)

    // Changing effort posts set-agent with only the changed axis.
    effortSelect.value = 'high'
    effortSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await settle(); await settle()
    const effortPost = JSON.parse(posts().filter(each => each.url === '/api/v1/lifecycle').at(-1)!.body!) as Record<string, unknown>
    expect(effortPost).toMatchObject({ action: 'set-agent', origin: WORKSPACE_HOST, effort: 'high' })

    // Toggling Chrome posts set-agent with chrome: true.
    chromeInput.checked = true
    chromeInput.dispatchEvent(new Event('change', { bubbles: true }))
    await settle(); await settle()
    const chromePost = JSON.parse(posts().filter(each => each.url === '/api/v1/lifecycle').at(-1)!.body!) as Record<string, unknown>
    expect(chromePost).toMatchObject({ action: 'set-agent', origin: WORKSPACE_HOST, chrome: true })

    // So does Ultracode, which leaves the effort alone.
    const ultracodeInput = panel.querySelector<HTMLInputElement>('.kbn-ctl-ultracode input')!
    ultracodeInput.checked = true
    ultracodeInput.dispatchEvent(new Event('change', { bubbles: true }))
    await settle(); await settle()
    const ultracodePost = JSON.parse(posts().filter(each => each.url === '/api/v1/lifecycle').at(-1)!.body!) as Record<string, unknown>
    expect(ultracodePost).toMatchObject({ action: 'set-agent', origin: WORKSPACE_HOST, ultracode: true })
    expect(ultracodePost).not.toHaveProperty('effort')

    // Changing agent to codex-5 disables/hides both switches and posts the changed axes together.
    agentSelect.value = 'codex-5'
    agentSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await settle(); await settle()
    const agentPost = JSON.parse(posts().filter(each => each.url === '/api/v1/lifecycle').at(-1)!.body!) as Record<string, unknown>
    expect(agentPost).toMatchObject({ action: 'set-agent', origin: WORKSPACE_HOST, agent: 'codex-5', chrome: false, ultracode: false })
    expect(chromeInput.parentElement!.hidden).toBe(true)
    expect(ultracodeInput.parentElement!.hidden).toBe(true)

    // Re-rendering with the same feed card reference does not clobber optimistic saved settings.
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    page.render()
    expect(agentSelect.value).toBe('codex-5')
    expect(effortSelect.value).toBe('high')

    // Setting due date posts /api/v1/felt-edit.
    dueInput.value = '2026-12-01'
    dueInput.dispatchEvent(new Event('change', { bubbles: true }))
    await settle(); await settle()
    const duePost = JSON.parse(posts().filter(each => each.url === '/api/v1/felt-edit').at(-1)!.body!) as Record<string, unknown>
    expect(duePost).toMatchObject({ origin: WORKSPACE_HOST, due: '2026-12-01' })
  })

  it('draws a single header console button visible across Posts, Tapestry, and Changes that attaches a live worker, reopens a closed session, or opens Rex/Claude on phone', async () => {
    type RawRow = { fiber: { uid?: string; shuttle?: Record<string, unknown> }; runtime?: Record<string, unknown> | null }
    const rows = example.feed.fibers as unknown as RawRow[]
    const rootRow = rows.find(r => r.fiber.uid === WORKSPACE_UID)
    if (rootRow) rootRow.runtime = { ...(rootRow.runtime ?? {}), state: 'running', tmux_session: 'shuttle-root', terminal: 'rex', rex_session: 'calibration-report', session_link: 'https://claude.ai/code/session_01Root' }
    const analysisRow = rows.find(r => r.fiber.uid === 'thread-analysis')
    if (analysisRow?.runtime) analysisRow.runtime.tmux_session = 'shuttle-analysis'
    const reviewRow = rows.find(r => r.fiber.uid === 'thread-review')
    if (reviewRow) reviewRow.fiber.shuttle = { ...reviewRow.fiber.shuttle, runtime: { session_uuid: '11111111-1111-4111-8111-111111111111' } }

    // 1. Live worker (thread-analysis): console button sits in header bar (never duplicated in .ov-tools) and attaches via /api/v1/attach.
    const { page: livePage } = await open(`?f=thread-analysis@${WORKSPACE_HOST}&in=rex`)
    expect(livePage.el.querySelectorAll('[data-part="console"]')).toHaveLength(1)
    expect(livePage.el.querySelector('.ov-tools [data-part="console"]')).toBeNull()
    const liveConsole = livePage.el.querySelector<HTMLAnchorElement>('[data-part="console"]')!
    expect(liveConsole.hidden).toBe(false)
    liveConsole.click()
    await settle()
    const liveAttach = posts().filter(each => each.url === '/api/v1/attach')
    expect(liveAttach).toHaveLength(1)
    expect(JSON.parse(liveAttach[0].body!)).toMatchObject({ tmux_session: 'shuttle-analysis', shuttle_host: WORKSPACE_HOST })

    // 2. Done session with no live worker (thread-review has sessionUuid but no live worker): reopens via /api/v1/attach with { session, shuttle_host }.
    requests.length = 0
    const { page: donePage } = await open(`?f=thread-review@${WORKSPACE_HOST}&in=rex`)
    const doneConsole = donePage.el.querySelector<HTMLAnchorElement>('[data-part="console"]')!
    expect(doneConsole.hidden).toBe(false)
    expect(doneConsole.getAttribute('aria-label')).toContain('Reopen')
    doneConsole.click()
    await settle()
    const reopenAttach = posts().filter(each => each.url === '/api/v1/attach')
    expect(reopenAttach).toHaveLength(1)
    expect(JSON.parse(reopenAttach[0].body!)).toEqual({ session: '11111111-1111-4111-8111-111111111111', shuttle_host: WORKSPACE_HOST })

    // 3. Draft with no session (thread-draft): console button stays hidden, and the bar stands for the thread's acts when in=rex.
    const { page: draftPage } = await open(`?f=thread-draft@${WORKSPACE_HOST}&in=rex`)
    const draftConsole = draftPage.el.querySelector<HTMLAnchorElement>('[data-part="console"]')!
    expect(draftConsole.hidden).toBe(true)
    expect(draftPage.el.querySelector<HTMLElement>('.pg-modes')!.hidden).toBe(false)
    expect(draftPage.el.querySelector<HTMLElement>('.pg-modes > .pg-actions')!.hidden).toBe(false)

    // 4. Standalone phone (!inRex): ← Desk button is visible and navigates to /desk; Console stays visible across Posts, Files, and Changes and updates immediately when destination changes.
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const { page: phonePage, navigate } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    const nav = phonePage.el.querySelector<HTMLElement>('.pg-nav')!
    const back = phonePage.el.querySelector<HTMLButtonElement>('.pg-back')!
    const phoneConsole = nav.querySelector<HTMLAnchorElement>('[data-part="console"]')!
    expect(nav.hidden).toBe(false)
    expect(back.textContent).toBe('← Desk')
    expect(nav.querySelector('.pg-bar-title')!.textContent).toBe('calibration-report')
    // Visible on Posts (default for family root), Tapestry, AND Changes!
    expect(phonePage.el.querySelector<HTMLElement>('.pg-posts')!.hidden).toBe(false)
    expect(phoneConsole.hidden).toBe(false)
    // The worker's own Rex window is what a phone's Console opens, though it has a Claude web page too.
    expect(phoneConsole.hasAttribute('href')).toBe(false)
    phonePage.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="files"]')!.click()
    expect(phoneConsole.hidden).toBe(false)
    phonePage.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="changes"]')!.click()
    expect(phoneConsole.hidden).toBe(false)
    // A remembered choice of the browser is kept; without one, the console button invokes POST /api/v1/go with platform: 'ios'.
    saveConversationOpening('browser')
    expect(phoneConsole.getAttribute('href')).toBe('https://claude.ai/code/session_01Root')
    saveConversationOpening('terminal')
    expect(phoneConsole.hasAttribute('href')).toBe(false)
    expect(phoneConsole.getAttribute('role')).toBe('button')
    requests.length = 0
    phoneConsole.click()
    await settle()
    const goCalls = posts().filter(each => each.url === '/api/v1/go')
    expect(goCalls).toHaveLength(1)
    expect(JSON.parse(goCalls[0].body!)).toEqual({ fiber_id: WORKSPACE_UID, origin: WORKSPACE_HOST, platform: 'ios' })
    // Tapping ← Desk navigates to /desk.
    back.click()
    expect(navigate).toHaveBeenCalledWith(`${window.location.origin}/desk`)
    // When in=rex, .pg-nav (← Desk) is hidden.
    expect(livePage.el.querySelector<HTMLElement>('.pg-nav')!.hidden).toBe(true)
  })

  it('the thread\'s tabs are one stop, and the arrows, Home and End choose among those shown', async () => {
    const fiber = example.feed.fibers.find(each => (each.fiber as { uid?: string }).uid === WORKSPACE_UID)!.fiber as { tempered?: boolean }
    fiber.tempered = true
    const { page, feed } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    const tab = (mode: string): HTMLButtonElement => page.el.querySelector<HTMLButtonElement>(`.pg-mode-pill[data-mode="${mode}"]`)!
    const press = async (key: string): Promise<void> => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await settle()
    }
    const chosen = (): string[] => [...page.el.querySelectorAll<HTMLElement>('[aria-label="Thread view"] [role="tab"][aria-selected="true"]')].map(each => each.dataset.mode!)
    expect(page.el.querySelector('[aria-label="Thread view"]')!.getAttribute('role')).toBe('tablist')
    expect([tab('files').tabIndex, tab('changes').tabIndex]).toStrictEqual([0, -1])
    tab('files').focus()
    await press('ArrowRight')
    expect([document.activeElement, chosen()]).toStrictEqual([tab('changes'), ['changes']])
    expect(page.el.querySelector<HTMLElement>('.pg-changes')!.hidden).toBe(false)
    // Posts is not shown on a tempered thread, so the arrows go past it.
    expect(tab('posts').hidden).toBe(true)
    await press('ArrowRight')
    expect([document.activeElement, chosen()]).toStrictEqual([tab('files'), ['files']])
    await press('End')
    expect(chosen()).toStrictEqual(['changes'])
    await press('Home')
    expect([document.activeElement, chosen()]).toStrictEqual([tab('files'), ['files']])
    expect(page.el.querySelector<HTMLElement>('.pg-changes')!.hidden).toBe(true)
    // Reopened, its Posts tab joins the row, and the arrows reach it.
    delete fiber.tempered
    const served = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit = {}) => served(url, { ...init, headers: {} })))
    feed.refresh()
    for (let i = 0; i < 4; i++) await settle()
    expect(tab('posts').hidden).toBe(false)
    await press('Home')
    expect([document.activeElement, chosen()]).toStrictEqual([tab('posts'), ['posts']])
  })

  it('mounts the baked Changes view lazily on non-root threads with projectDir, sends reviews to the live worker, and disposes cleanly', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} })
    const bundle = {
      version: 2,
      title: 'Response fit update',
      repo: { name: 'spectra', dir: '/fixture-project', forge_url: null },
      base: 'a'.repeat(40),
      head: 'b'.repeat(40),
      base_ref: 'main',
      head_ref: 'fit-update',
      commits: [{ sha: 'b'.repeat(40), subject: 'Update response fit' }],
      files: [{
        path: 'src/fit.py',
        status: 'modified',
        additions: 1,
        deletions: 1,
        role: 'implementation',
        header: '--- a/src/fit.py\n+++ b/src/fit.py\n',
        lines: [
          { kind: 'deletion', old: 1, new: 0, text: 'x = 1' },
          { kind: 'addition', old: 0, new: 1, text: 'x = 2' },
        ],
        hunks: [{
          file: 'src/fit.py',
          old_from: 1,
          old_lines: 1,
          new_from: 1,
          new_lines: 1,
          windows: [{ old_from: 1, old_lines: 1, new_from: 1, new_lines: 1, start: 0, rows: 2 }],
        }],
        remaining: [],
      }],
      story: null,
    }
    const bakedPath = '/cache/changes/thread-analysis/baked.change.json'
    const baseFetch = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === '/api/v1/fibers/thread-analysis/change' && init.method === 'POST') {
        requests.push({ url, method: 'POST', body: init.body as string | undefined, headers: new Headers(init.headers) })
        return new Response(JSON.stringify({ path: bakedPath }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.startsWith('/api/v1/file') && decodeURIComponent(url).includes(bakedPath)) {
        requests.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers) })
        return new Response(JSON.stringify(bundle), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return baseFetch(url, init)
    }))

    const { page } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
    const modes = page.el.querySelector<HTMLElement>('.pg-modes')!
    const postsTab = page.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="posts"]')!
    const changesTab = page.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="changes"]')!
    const changesPane = page.el.querySelector<HTMLElement>('.pg-changes')!

    expect(modes.hidden).toBe(false)
    expect(postsTab.hidden).toBe(false)
    expect(changesTab.hidden).toBe(false)
    expect(changesPane.hidden).toBe(true)
    // Lazy: no bake request until the user switches to Changes.
    expect(posts().filter(each => each.url === '/api/v1/fibers/thread-analysis/change')).toHaveLength(0)

    changesTab.click()
    await vi.dynamicImportSettled()
    await waitUntil(() => changesPane.querySelector('.change-reader') !== null)
    expect(changesTab.getAttribute('aria-selected')).toBe('true')
    expect(changesPane.hidden).toBe(false)
    expect(page.el.querySelector<HTMLElement>('.ws-family-page')!.hidden).toBe(true)
    expect(posts().filter(each => each.url === '/api/v1/fibers/thread-analysis/change')).toHaveLength(1)
    expect(changesPane.querySelector('.change-reader')).not.toBeNull()
    expect(changesPane.querySelector('.change-heading h1')!.textContent).toBe('Response fit update')

    // Submitting a review note from ChangeReader's dock dispatches to the live worker.
    const overall = changesPane.querySelector<HTMLTextAreaElement>('.change-overall')!
    overall.value = 'Looks clean; ship after checking edge case.'
    overall.dispatchEvent(new Event('input', { bubbles: true }))
    const sendReviewBtn = [...changesPane.querySelectorAll<HTMLButtonElement>('.change-send > button')][0]!
    expect(sendReviewBtn.disabled).toBe(false)
    sendReviewBtn.click()
    for (let i = 0; i < 4; i++) await settle()
    const reviewDispatch = posts().filter(each => each.url === '/api/v1/dispatch').at(-1)!
    expect(reviewDispatch).toBeDefined()
    const reviewBody = JSON.parse(reviewDispatch.body!) as Record<string, unknown>
    expect(reviewBody.resume_mode).toBe('previous')
    expect(reviewBody.existing_only).toBe(true)
    expect(String(reviewBody.user_message)).toContain('Looks clean; ship after checking edge case.')

    page.dispose()
    expect(changesPane.querySelector('.change-reader')).toBeNull()
  })

  it('opens a clicked .change.json sent file or tapestry link in Changes mode instead of opening raw JSON via window.open', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} })
    const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null)
    const makeBundle = (title: string) => JSON.stringify({
      version: 2,
      title,
      repo: { name: 'spectra', dir: '/fixture-project', forge_url: null },
      base: 'c'.repeat(40),
      head: 'd'.repeat(40),
      base_ref: 'main',
      head_ref: 'pr-branch',
      commits: [],
      files: [],
      story: null,
    })
    const sentChangePath = '/tmp/pr-42.change.json'
    const tapestryHtml = '<!doctype html><a href="pr-7.change.json">PR 7</a>'
    sentFiles = [
      { fullPath: sentChangePath, basename: 'pr-42.change.json', timestamp: now - 1_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST },
    ]
    serveFiles = url => {
      const decoded = decodeURIComponent(url)
      if (decoded.includes('tapestry.html')) {
        if (url.startsWith('/api/v1/file-info')) return new Response(JSON.stringify({ exists: true, size: tapestryHtml.length, modified_at: Math.floor(now / 1000) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        return new Response(tapestryHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      if (decoded.includes('pr-42.change.json')) return new Response(makeBundle('PR 42 Sent Bundle'), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (decoded.includes('pr-7.change.json')) return new Response(makeBundle('PR 7 Tapestry Link'), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response('{}', { status: 404 })
    }

    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    const filesTab = page.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="files"]')!
    const changesTab = page.el.querySelector<HTMLButtonElement>('.pg-mode-pill[data-mode="changes"]')!
    const changesPane = page.el.querySelector<HTMLElement>('.pg-changes')!

    // 1. Clicking a .change.json sent file from Sent Files opens it in Changes mode without window.open.
    filesTab.click()
    for (let i = 0; i < 4; i++) await settle()
    page.el.querySelector<HTMLButtonElement>('.ov-tools [data-part="sends"]')!.click()
    await settle()
    const sentItem = [...document.querySelectorAll<HTMLElement>('.uf-file-row')].find(el => el.textContent?.includes('pr-42.change.json'))!
    expect(sentItem).toBeDefined()
    sentItem.closest<HTMLElement>('button, [role="menuitem"]')!.click()
    await waitUntil(() => (changesPane.textContent ?? '').includes('No changes:'))
    expect(windowOpen).not.toHaveBeenCalled()
    expect(changesTab.getAttribute('aria-selected')).toBe('true')
    expect(changesPane.hidden).toBe(false)
    expect(changesPane.querySelector<HTMLElement>('.pg-changes-bar')!.hidden).toBe(false)
    expect(changesPane.querySelector('.pg-changes-name')!.textContent).toBe('pr-42.change.json')
    expect(changesPane.querySelector('.kbn-fileview-change')).not.toBeNull()
    expect(changesPane.textContent).toContain('No changes:')

    // 2. Clicking a relative .change.json link inside the unfolded tapestry iframe opens it in Changes mode without window.open.
    filesTab.click()
    for (let i = 0; i < 4; i++) await settle()
    const iframe = page.el.querySelector<HTMLIFrameElement>('.ov-unfold .kbn-fileview-frame')!
    expect(iframe).not.toBeNull()
    window.dispatchEvent(new MessageEvent('message', {
      data: { protocol: 'shuttle-document', version: 1, type: 'ready', payload: {} },
      source: iframe.contentWindow,
    }))
    window.dispatchEvent(new MessageEvent('message', {
      data: { protocol: 'shuttle-document', version: 1, type: 'navigate', payload: { href: 'pr-7.change.json' } },
      source: iframe.contentWindow,
    }))
    await waitUntil(() => requests.some(req => decodeURIComponent(req.url).includes('/pr-7.change.json')))
    expect(windowOpen).not.toHaveBeenCalled()
    expect(changesTab.getAttribute('aria-selected')).toBe('true')
    expect(changesPane.hidden).toBe(false)
    expect(changesPane.querySelector('.pg-changes-name')!.textContent).toBe('pr-7.change.json')
    expect(requests.some(req => decodeURIComponent(req.url).includes('/pr-7.change.json'))).toBe(true)
  })

  it('follows #/board/ links clicked inside a file unfolded in Posts mode, naming the fiber when go cannot show it', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} })
    const almanac = `<!doctype html><a href="#/board/thread-review@${WORKSPACE_HOST}">Review</a>`
    sentFiles = [
      { fullPath: '/tmp/almanac.html', basename: 'almanac.html', timestamp: now - 1_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST, show: true },
    ]
    serveFiles = url => {
      if (url.startsWith('/api/v1/file-info')) return new Response(JSON.stringify({ exists: true, size: almanac.length, modified_at: Math.floor(now / 1000) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(almanac, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    go = { went: false, place: 'none' }

    const { page, navigate } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}&in=rex`)
    const postsPane = page.el.querySelector<HTMLElement>('.pg-posts')!
    expect(postsPane.hidden).toBe(false)
    const previewCard = postsPane.querySelector<HTMLButtonElement>('.uf-card')!
    expect(previewCard).not.toBeNull()
    previewCard.click()
    await waitUntil(() => !!postsPane.querySelector<HTMLIFrameElement>('.kbn-fileview-frame'))
    const frame = postsPane.querySelector<HTMLIFrameElement>('.kbn-fileview-frame')!
    window.dispatchEvent(new MessageEvent('message', {
      data: { protocol: 'shuttle-document', version: 1, type: 'ready', payload: {} },
      source: frame.contentWindow,
    }))
    window.dispatchEvent(new MessageEvent('message', {
      data: { protocol: 'shuttle-document', version: 1, type: 'navigate', payload: { href: `#/board/thread-review@${WORKSPACE_HOST}` } },
      source: frame.contentWindow,
    }))
    await settle(); await settle()

    expect(posts().filter(each => each.url === '/api/v1/go').map(each => JSON.parse(each.body!)))
      .toStrictEqual([{ fiber_id: 'thread-review', origin: WORKSPACE_HOST }])
    expect(navigate).not.toHaveBeenCalled()
    expect(page.el.querySelector('.pg-said')!.textContent).toBe('review is not running.')
  })

  it('on a phone a file shown full screen closes on the browser\'s back after a reload left a stale entry under it; its bar\'s back goes on through the file\'s own history, and a change linked from it opens on the page', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} })
    vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ matches: query.includes('max-width'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) as unknown as MediaQueryList)
    const report = '<!doctype html><a href="pr-7.change.json">PR 7</a>'
    sentFiles = [{ fullPath: '/tmp/report.html', basename: 'report.html', timestamp: now - 1_000, sessionId: 's1', uid: WORKSPACE_UID, host: WORKSPACE_HOST, show: true }]
    serveFiles = url => {
      const decoded = decodeURIComponent(url), html = decoded.includes('report.html') ? report : decoded.includes('tapestry.html') ? '<!doctype html><p>Tapestry</p>' : null
      if (html !== null) {
        if (url.startsWith('/api/v1/file-info')) return new Response(JSON.stringify({ exists: true, size: html.length, modified_at: Math.floor(now / 1000) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      if (decoded.includes('pr-7.change.json')) return new Response(JSON.stringify({ version: 2, title: 'PR 7', repo: { name: 'spectra', dir: '/fixture-project', forge_url: null }, base: 'c'.repeat(40), head: 'd'.repeat(40), base_ref: 'main', head_ref: 'pr', commits: [], files: [], story: null }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response('{}', { status: 404 })
    }
    // The page reloaded on the entry a layer had pushed, the layer gone with the reload.
    window.history.pushState({ threadPageFull: true }, '')
    const { page } = await open(`?f=${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    await filesTab(page)
    const unfold = page.el.querySelector<HTMLElement>('.ov-unfold')!
    unfold.querySelectorAll<HTMLButtonElement>('.uf-steps .uf-control')[2].click()
    await waitUntil(() => unfold.querySelector('.uf-name')?.textContent === 'report.html')
    const showFull = async (): Promise<HTMLElement> => {
      unfold.querySelector<HTMLButtonElement>('.uf-full')!.click()
      const layer = page.el.querySelector<HTMLElement>('.pg-full')!
      expect(layer).not.toBeNull()
      return layer
    }
    // jsdom steps its history on a timer, which this suite fakes.
    const popped = async (): Promise<void> => {
      let heard = false
      window.addEventListener('popstate', () => { heard = true }, { once: true })
      for (let ms = 0; !heard && ms < 100; ms++) await vi.advanceTimersByTimeAsync(1)
      expect(heard).toBe(true)
    }
    const fromLayer = (layer: HTMLElement, type: string, payload: Record<string, unknown> = {}): void => {
      window.dispatchEvent(new MessageEvent('message', { data: { protocol: 'shuttle-document', version: 1, type, payload }, source: layer.querySelector('iframe')!.contentWindow }))
    }

    // The browser's back lands on the stale entry, and the layer closes all the same.
    await showFull()
    window.history.back()
    await popped()
    expect(page.el.querySelector('.pg-full')).toBeNull()

    // A change linked from the file opens on the page, the layer going back to show it.
    let layer = await showFull()
    fromLayer(layer, 'ready')
    fromLayer(layer, 'navigate', { href: 'pr-7.change.json' })
    await popped()
    expect(page.el.querySelector('.pg-full')).toBeNull()
    await waitUntil(() => page.el.querySelector('.pg-changes-name')?.textContent === 'pr-7.change.json')
    expect(page.el.querySelector<HTMLElement>('.pg-changes')!.hidden).toBe(false)

    // The bar's back goes on through a deck's own steps, and closes the layer once it hears nothing more.
    await filesTab(page)
    await waitUntil(() => !!unfold.querySelector('.uf-full'))
    layer = await showFull()
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    layer.querySelector<HTMLButtonElement>('.pg-back')!.click()
    fromLayer(layer, 'popped')
    fromLayer(layer, 'popped')
    expect(back).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(LANDING_MS)
    expect(page.el.querySelector('.pg-full')).toBeNull()
  })

  describe('its lifecycle acts', () => {
    type Row = { fiber: Record<string, unknown> & { shuttle: Record<string, unknown> }; runtime?: Record<string, unknown> | null }
    const raw = (uid: string): Row => (example.feed.fibers as unknown as Row[]).find(each => each.fiber.uid === uid)!
    /** thread-review as a standing constitution whose run ended on a question, with no worker. */
    const standingAsk = (): void => {
      const row = raw('thread-review')
      Object.assign(row.fiber, { status: 'active', tempered: undefined, horizon: undefined })
      Object.assign(row.fiber.shuttle, { kind: 'standing', schedule: { expr: '0 9 * * *', tz: 'UTC' }, ask: { text: 'Keep the cut?', at: new Date(now).toISOString() } })
      row.runtime = null
    }
    const chord = (code: string, target: EventTarget = document): KeyboardEvent => {
      // Option changes the character: ⌥⌘T types †.
      const event = new KeyboardEvent('keydown', { key: '†', code, metaKey: true, altKey: true, bubbles: true, cancelable: true })
      target.dispatchEvent(event)
      return event
    }
    const bare = (key: string, target: EventTarget = document): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      target.dispatchEvent(event)
      return event
    }
    const sent = () => posts().filter(each => /transition|lifecycle|dispatch$/.test(each.url)).map(each => [each.url, JSON.parse(each.body!) as Record<string, unknown>] as const)
    const said = (page: ThreadPage): string => page.el.querySelector('.pg-said')!.textContent!
    const face = (page: ThreadPage): HTMLButtonElement => page.el.querySelector<HTMLButtonElement>('.pg-actions .ws-verb-face')!
    const menu = async (page: ThreadPage): Promise<Array<[string, string | null]>> => {
      page.el.querySelector<HTMLButtonElement>('.pg-actions .ws-verb-more')!.click()
      for (let i = 0; i < 3; i++) await settle()
      return [...document.querySelectorAll<HTMLElement>('.kbn-verb-menu [data-action-index]')].map(item => [item.getAttribute('aria-label')!, item.getAttribute('aria-keyshortcuts')])
    }
    const reads = (): number => requests.filter(each => each.url.startsWith('/api/v1/fibers/composite')).length

    it('a standing run waiting with no worker leads with Temper run, whose button and t temper it and read the board again', async () => {
      standingAsk()
      const { page } = await open(`?f=thread-review@${WORKSPACE_HOST}&in=rex`)
      expect(page.el.querySelector<HTMLElement>('.pg-modes')!.hidden).toBe(false)
      expect(face(page).textContent).toBe('Temper run')
      const before = reads()
      face(page).click()
      for (let i = 0; i < 4; i++) await settle()
      expect(sent()).toStrictEqual([['/api/v1/transition', { fiber_id: raw('thread-review').fiber.id, target: 'tempered', origin: WORKSPACE_HOST, actor: 'board' }]])
      expect(said(page)).toBe('Run tempered: review')
      expect(reads()).toBe(before + 1)
      expect(bare('t').defaultPrevented).toBe(true)
      for (let i = 0; i < 4; i++) await settle()
      expect(sent()).toHaveLength(2)
    })

    it('lists every act with its keys, and Clear question withdraws the ask', async () => {
      standingAsk()
      const { page } = await open(`?f=thread-review@${WORKSPACE_HOST}`)
      expect(page.el.querySelector('.pg-nav > .pg-actions')).not.toBeNull()
      expect(await menu(page)).toStrictEqual([
        ['Temper run', 't'], ['Pause schedule', 's'], ['Retire', 'x'], ['Clear question', null], ['New session', '⌥⌘N'],
      ])
      document.querySelectorAll<HTMLElement>('.kbn-verb-menu [data-action-index]')[3].click()
      for (let i = 0; i < 6; i++) await settle()
      expect(sent()).toStrictEqual([['/api/v1/lifecycle', { action: 'ask-clear', fiber: raw('thread-review').fiber.id, origin: WORKSPACE_HOST }]])
    })

    it.each([['active', 'rest'], ['open', 'resume']])('s on an %s schedule writes %s at once, with no popover', async (status, action) => {
      standingAsk()
      raw('thread-review').fiber.status = status
      await open(`?f=thread-review@${WORKSPACE_HOST}`)
      bare('s')
      await settle()
      expect(document.querySelector('.kbn-rest-popover')).toBeNull()
      expect(sent()).toStrictEqual([['/api/v1/lifecycle', { action, fiber: raw('thread-review').fiber.id, origin: WORKSPACE_HOST, actor: 'board:key' }]])
    })

    it('s then Enter rests a oneshot with no date', async () => {
      const { page } = await open(`?f=thread-review@${WORKSPACE_HOST}`)
      bare('s', page.el)
      await settle()
      const panel = document.querySelector<HTMLElement>('.kbn-rest-popover')!
      expect(panel.querySelector('.kbn-rest-headline')!.textContent).toMatch(/^No date/)
      // Its own keys are the dialog's while it is open.
      bare('x', panel)
      bare('Enter', panel)
      for (let i = 0; i < 4; i++) await settle()
      expect(sent()).toStrictEqual([['/api/v1/lifecycle', { action: 'rest', fiber: raw('thread-review').fiber.id, origin: WORKSPACE_HOST, until: '', actor: 'board:key' }]])
    })

    it('in a Rex pane, bare t tempers outside the message box and types inside it, a chord Rex left acts anywhere, and its button names the one key', async () => {
      const { page } = await open(`?f=thread-review@${WORKSPACE_HOST}&in=rex`)
      const box = page.el.querySelector<HTMLElement>('.ws-worker-message')!
      for (const key of ['t', 's', 'a', 'x']) bare(key, box)
      await settle()
      expect([sent(), document.querySelector('.kbn-rest-popover'), dialogIn()]).toStrictEqual([[], null, null])
      expect(chord('KeyS', box).defaultPrevented).toBe(true)
      await settle()
      const rest = document.querySelector<HTMLElement>('.kbn-rest-popover')!
      expect(rest).not.toBeNull()
      bare('Escape', rest)
      await settle()
      expect([sent(), document.querySelector('.kbn-rest-popover')]).toStrictEqual([[], null])
      expect([face(page).title, face(page).getAttribute('aria-label')]).toStrictEqual(['Temper review (t)', 'Temper review (t)'])
      bare('t', page.el)
      for (let i = 0; i < 4; i++) await settle()
      expect(sent()).toStrictEqual([['/api/v1/transition', { fiber_id: raw('thread-review').fiber.id, target: 'tempered', origin: WORKSPACE_HOST, actor: 'board:key' }]])
      // A key the card does not offer passes by: work awaiting review is not closed for review again.
      expect(bare('a').defaultPrevented).toBe(false)
          })

    it('asks before stopping a live worker in a dialog of its own, never the browser\'s, which a Rex pane answers false', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockClear().mockReturnValue(false)
      const { page } = await open(`?f=thread-analysis@${WORKSPACE_HOST}&in=rex`)
      const back = face(page)
      back.focus()
      bare('a')
      // A second ask for the same card while the first stands opens nothing more.
      bare('x')
      face(page).click()
      for (let i = 0; i < 3; i++) await settle()
      expect(document.querySelectorAll('.kbn-confirm')).toHaveLength(1)
      expect(dialogIn()!.textContent).toContain('has a live worker. This stops it — move to review anyway?')
      // Focus opens on Cancel so a stray Space or Enter while typing never stops a live worker.
      expect(document.activeElement).toBe(document.querySelector('.kbn-confirm-no'))
      bare('Enter', document.activeElement!)
      for (let i = 0; i < 4; i++) await settle()
      expect(sent()).toStrictEqual([])
      // Escape and Cancel leave the worker running.
      bare('Escape', document.activeElement!)
      for (let i = 0; i < 6; i++) await settle()
      expect([dialogIn(), sent()]).toStrictEqual([null, []])
      expect(document.activeElement).toBe(back)
      bare('x')
      await settle()
      await answerConfirm(false)
      expect([dialogIn(), sent()]).toStrictEqual([null, []])
      // Enter confirms once focus is on the confirm button; a held repeat Enter does not.
      bare('a')
      for (let i = 0; i < 3; i++) await settle()
      const yes = document.querySelector<HTMLElement>('.kbn-confirm-yes')!
      yes.focus()
      yes.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))
      for (let i = 0; i < 3; i++) await settle()
      expect(sent()).toStrictEqual([])
      bare('Enter', yes)
      for (let i = 0; i < 6; i++) await settle()
      expect(sent().map(([, body]) => [body.target, body.actor])).toStrictEqual([['awaitingReview', 'board:key']])
      chord('KeyN')
      for (let i = 0; i < 3; i++) await settle()
      expect(dialogIn()!.textContent).toContain('This cuts the open session')
      await answerConfirm(true)
      expect(sent().at(-1)).toMatchObject(['/api/v1/dispatch', { fiber_id: raw('thread-analysis').fiber.id, origin: WORKSPACE_HOST, force: true, resume_mode: 'fresh' }])
      expect(confirm).not.toHaveBeenCalled()
    })

    it('an act answered after the page is gone says nothing on it, and its open question goes with it', async () => {
      const { page } = await open(`?f=thread-review@${WORKSPACE_HOST}`)
      bare('t')
      page.dispose()
      for (let i = 0; i < 4; i++) await settle()
      expect([sent().length, page.el.querySelector<HTMLElement>('.pg-said')!.hidden]).toStrictEqual([1, true])
      const { page: live } = await open(`?f=thread-analysis@${WORKSPACE_HOST}`)
      bare('a')
      for (let i = 0; i < 3; i++) await settle()
      live.dispose()
      for (let i = 0; i < 6; i++) await settle()
      expect([dialogIn(), sent().length]).toStrictEqual([null, 1])
    })

    it('a card with a write under way opens neither the calendar nor a question', async () => {
      await open(`?f=thread-review@${WORKSPACE_HOST}`)
      bare('t'); bare('s')
      expect(document.querySelector('.kbn-rest-popover')).toBeNull()
      for (let i = 0; i < 4; i++) await settle()
      expect(sent()).toHaveLength(1)
    })

    it('says why the daemon refused, and writes one act at a time', async () => {
      transitionError = 'the store is wedged'
      const { page } = await open(`?f=thread-review@${WORKSPACE_HOST}`)
      bare('t'); bare('t')
      for (let i = 0; i < 4; i++) await settle()
      expect(sent()).toHaveLength(1)
      expect(said(page)).toContain('Temper failed on review')
      expect(said(page)).toContain('the store is wedged')
    })
  })
})

describe('the desk page', () => {
  const now = Date.now()
  let requests: Array<{ url: string; method: string; body?: string; headers: Headers }>
  let goAnswer: { went: boolean; place: string }
  let example: ReturnType<typeof workspaceExample>
  let paletteItems: Array<{ id: string; kind: string; title: string; subtitle?: string | null; detail?: string | null; fiber_id?: string | null; origin?: string | null }>
  let paletteStatus: number
  let feeds: PageFeed[]
  let pages: DeskPage[]

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(now)
    example = workspaceExample(now)
    addThreadFixtures(example, now)
    requests = []
    feeds = []
    pages = []
    goAnswer = { went: true, place: 'live' }
    paletteStatus = 200
    openCapture.mockClear()
    paletteItems = [
      { id: 'desk', kind: 'desk', title: 'Desk', subtitle: 'All threads across the fleet', detail: 'desk', fiber_id: null, origin: null },
      { id: 'new_thread', kind: 'new_thread', title: 'New thread…', subtitle: 'Start a capture session from a prompt', detail: 'capture', fiber_id: null, origin: null },
      { id: `channel:${WORKSPACE_HOST}:${WORKSPACE_UID}`, kind: 'channel', title: 'Calibration Report', subtitle: `calibration-report · ${WORKSPACE_HOST}`, detail: 'channel', fiber_id: WORKSPACE_UID, origin: WORKSPACE_HOST },
      { id: `thread:${WORKSPACE_HOST}:thread-analysis`, kind: 'thread', title: 'Analysis Run', subtitle: `analysis · ${WORKSPACE_HOST}`, detail: 'live', fiber_id: 'thread-analysis', origin: WORKSPACE_HOST },
      { id: `thread:${WORKSPACE_HOST}:thread-archive`, kind: 'thread', title: 'Old Archive', subtitle: `archive · ${WORKSPACE_HOST}`, detail: 'tempered', fiber_id: 'thread-archive', origin: WORKSPACE_HOST },
      { id: 'thread:orphan:no-origin', kind: 'thread', title: 'Orphan Archive', subtitle: 'orphan', detail: 'tempered', fiber_id: 'thread-orphan', origin: '' },
    ]
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET', headers = new Headers(init.headers)
      requests.push({ url, method, body: init.body as string | undefined, headers })
      const json = (body: unknown, extra: Record<string, string> = {}): Response =>
        new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...extra } })
      if (url.startsWith('/api/v1/fibers/composite')) return json(servedFeed(example.feed, now), { ETag: '"d1"' })
      if (url.startsWith('/api/v1/board/family')) return json({ records: [], waiting: {}, reach_ms: 14 * 86_400_000 })
      if (url.startsWith('/api/v1/channels/dismissed')) return json({ dismissed: [], reach_ms: 14 * 86_400_000 })
      if (url === '/api/v1/palette' && method === 'GET') return paletteStatus !== 200 ? new Response('{}', { status: paletteStatus }) : json({ focused: null, default_project_dir: '/stores/loom', items: paletteItems })
      if (url === '/api/v1/go' && method === 'POST') return json(goAnswer)
      if (/^\/api\/v1\/(transition|lifecycle|palette\/focus)$/.test(url) && method === 'POST') return json({ ok: true })
      return new Response('{}', { status: 404 })
    }))
  })

  afterEach(() => {
    for (const page of pages) page.dispose()
    for (const feed of feeds) feed.stop()
    document.body.replaceChildren()
    window.history.replaceState(null, '', '/')
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function openDesk(search = '', navigate = vi.fn()): Promise<{ page: DeskPage; feed: PageFeed; navigate: typeof navigate }> {
    window.history.replaceState(null, '', `/desk${search}`)
    const route = parsePageRoute(window.location)
    const feed = new PageFeed('')
    feeds.push(feed)
    const page = new DeskPage(feed, { base: '', route, navigate })
    pages.push(page)
    document.body.append(page.el)
    feed.start()
    for (let i = 0; i < 4; i++) await settle()
    return { page, feed, navigate }
  }

  const posts = () => requests.filter(each => each.method === 'POST')
  const fiberNamed = (uid: string) => example.feed.fibers.find(each => (each.fiber as { uid?: string }).uid === uid)!.fiber as { name: string }

  it('renders the Desk columns and shelf without tempered or discarded fibers, and touches neither voice nor Rex focus', async () => {
    const { page } = await openDesk()
    const titles = [...page.el.querySelectorAll('.kbn-col-title')].map(el => el.textContent)
    expect(titles).toStrictEqual(['Waiting on you', 'Working', 'Awaiting review', 'Drafts', 'Resting', 'Roles & standing'])
    const uids = [...page.el.querySelectorAll<HTMLElement>('[data-card-uid]')].map(el => el.dataset.cardUid!)
    expect(uids).toContain(WORKSPACE_UID)
    expect(uids).not.toContain('thread-archive')
    expect(uids).not.toContain('thread-discard')
    expect(requests.map(each => new URL(each.url, 'http://d').pathname).filter(path => /voice|attach|terminal/.test(path))).toStrictEqual([])
  })

  it('draws its first board from the live read the document asked for, reading the family records beside it', async () => {
    const served = new Response(JSON.stringify(servedFeed(example.feed, now)), { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"d1"' } })
    ;(window as { shuttleLiveRead?: Promise<Response> }).shuttleLiveRead = Promise.resolve(served)
    const { page } = await openDesk()
    expect(page.el.querySelector(`[data-card-uid="${WORKSPACE_UID}"]`)).not.toBeNull()
    expect(requests.map(each => new URL(each.url, 'http://d').pathname)).not.toContain('/api/v1/fibers/composite')
    expect(requests.map(each => new URL(each.url, 'http://d').pathname)).toContain('/api/v1/board/family')
    expect((window as { shuttleLiveRead?: unknown }).shuttleLiveRead).toBeUndefined()
  })

  /** The thread open beside the Desk, by the address and by what is drawn. */
  const beside = (page: DeskPage): { f: string | null; thread: string | null; columns: string[] } => ({
    f: new URLSearchParams(window.location.search).get('f'),
    thread: page.el.querySelector('.pg-desk-thread:not([hidden]) .pg-thread:not([hidden]) .pg-bar-title')?.textContent ?? null,
    columns: [...page.el.querySelectorAll<HTMLElement>('.kbn-col[data-column]:not([hidden])')].map(col => col.dataset.column!),
  })
  const popped = async (move: () => void): Promise<void> => {
    const landed = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }))
    move()
    await vi.advanceTimersByTimeAsync(20)
    await landed
    for (let i = 0; i < 3; i++) await settle()
  }

  it.each([['in a Rex pane', '?in=rex'], ['in a browser', '']])('%s, a click opens its thread beside the Desk, at an address of its own, and starts nothing', async (_, search) => {
    const { page, navigate } = await openDesk(search)
    const depth = window.history.length
    page.el.querySelector<HTMLElement>(`.kbn-family[data-card-uid="${WORKSPACE_UID}"]`)!.click()
    for (let i = 0; i < 4; i++) await settle()
    expect(beside(page)).toStrictEqual({ f: `${WORKSPACE_UID}@${WORKSPACE_HOST}`, thread: 'calibration-report', columns: ['waiting'] })
    expect(page.el.hasAttribute('data-split')).toBe(true)
    expect(window.history.length).toBe(depth + 1)
    // Another card in the column takes its place, in the same history entry.
    page.el.querySelector<HTMLElement>('.kbn-family-line[data-card-uid="thread-review"]')!.click()
    for (let i = 0; i < 4; i++) await settle()
    expect(beside(page)).toMatchObject({ f: `thread-review@${WORKSPACE_HOST}`, thread: 'review' })
    expect(window.history.length).toBe(depth + 1)
    expect(page.el.querySelector('.kbn-key-selected')?.getAttribute('data-card-uid')).toBe('thread-review')
    // Neither Rex nor a session moved: nothing was written, and no page was left.
    expect(posts()).toStrictEqual([])
    expect(navigate).not.toHaveBeenCalled()
  })

  it('a Rex card selects only an existing window, opening the split when the worker is gone', async () => {
    const analysis = example.feed.fibers.find(row => (row.fiber as { uid?: string }).uid === 'thread-analysis')!
    analysis.runtime = { ...analysis.runtime as Record<string, unknown>, terminal: 'rex' }
    const { page } = await openDesk('?in=rex')
    const click = async (): Promise<void> => {
      page.el.querySelector<HTMLElement>('.kbn-family-line[data-card-uid="thread-analysis"]')!.click()
      for (let i = 0; i < 4; i++) await settle()
    }
    await click()
    expect(beside(page).f).toBeNull()
    goAnswer = { went: false, place: 'none' }
    await click()
    expect(posts().map(each => [each.url, JSON.parse(each.body!)])).toStrictEqual([
      ['/api/v1/go', { fiber_id: 'thread-analysis', origin: WORKSPACE_HOST, live_only: true }],
      ['/api/v1/go', { fiber_id: 'thread-analysis', origin: WORKSPACE_HOST, live_only: true }],
    ])
    expect(beside(page)).toMatchObject({ f: `thread-analysis@${WORKSPACE_HOST}`, thread: 'analysis' })
  })

  it('Escape, the browser\'s back and the thread\'s ← Desk return to the whole Desk, the card last read selected', async () => {
    const { page } = await openDesk()
    const card = (uid: string): HTMLElement => page.el.querySelector<HTMLElement>(`[data-card-uid="${uid}"]`)!
    card('thread-review').click()
    for (let i = 0; i < 4; i++) await settle()
    await popped(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(beside(page)).toStrictEqual({ f: null, thread: null, columns: ['waiting', 'working', 'review', 'drafts', 'resting', 'roles'] })
    expect(page.el.hasAttribute('data-split')).toBe(false)
    expect(document.activeElement).toBe(card('thread-review'))
    // Forward comes back to it.
    await popped(() => window.history.forward())
    expect(beside(page).f).toBe(`thread-review@${WORKSPACE_HOST}`)
    await popped(() => page.el.querySelector<HTMLButtonElement>('.pg-desk-thread .pg-back')!.click())
    expect(beside(page).f).toBeNull()
  })

  it('a reload of the address, or a link to it, opens the thread beside the Desk; its back gives way to the Desk', async () => {
    const { page } = await openDesk(`?f=thread-review@${WORKSPACE_HOST}`)
    expect(beside(page)).toMatchObject({ f: `thread-review@${WORKSPACE_HOST}`, thread: 'review' })
    expect(beside(page).columns).toHaveLength(1)
    expect(page.el.querySelector('.kbn-col:not([hidden]) .kbn-key-selected')?.getAttribute('data-card-uid')).toBe('thread-review')
    page.el.querySelector<HTMLButtonElement>('.pg-desk-thread .pg-back')!.click()
    for (let i = 0; i < 3; i++) await settle()
    expect(beside(page).f).toBeNull()
    expect(window.location.pathname).toBe('/desk')
  })

  /** What the page last told the daemon its Rex chords act on. */
  const toldFocus = (): unknown => {
    const told = posts().filter(each => each.url === '/api/v1/palette/focus').at(-1)
    return told && JSON.parse(told.body!)
  }

  it('in Rex, the Desk tells the daemon the thread open beside it, then the card chosen next, so Rex\'s chords act on it', async () => {
    const keyboard = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => keyboard.mockRestore())
    const { page, feed } = await openDesk(`?in=rex&f=thread-review@${WORKSPACE_HOST}`)
    const stop = reportPageFocus('', 'desk', feed)
    await settle()
    expect(toldFocus()).toStrictEqual({ page: 'desk', fiber_id: 'thread-review', origin: WORKSPACE_HOST })
    goAnswer = { went: false, place: 'none' }
    page.el.querySelector<HTMLElement>(`.kbn-family[data-card-uid="${WORKSPACE_UID}"]`)!.click()
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 4; i++) await settle()
    expect(beside(page).f).toBe(`${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    expect(toldFocus()).toStrictEqual({ page: 'desk', fiber_id: WORKSPACE_UID, origin: WORKSPACE_HOST })
    stop()
  })

  it('in Rex, a Desk without the keyboard never tells, so a second copy of it cannot take the chords from the one in use', async () => {
    const { feed } = await openDesk(`?in=rex&f=thread-review@${WORKSPACE_HOST}`)
    const keyboard = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    onTestFinished(() => keyboard.mockRestore())
    const before = posts().filter(each => each.url === '/api/v1/palette/focus').length
    const stop = reportPageFocus('', 'desk', feed)
    feed.refresh()
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 4; i++) await settle()
    expect(posts().filter(each => each.url === '/api/v1/palette/focus')).toHaveLength(before)
    stop()
  })

  it('in Rex, Channels tells the daemon the thread of the line last pressed, and none once that line is gone', async () => {
    const keyboard = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => keyboard.mockRestore())
    window.history.replaceState(null, '', '/channels?in=rex')
    const { ChannelsPage } = await import('./ChannelsPage.js')
    const feed = new PageFeed('', undefined, { sends: true, archive: true })
    feeds.push(feed)
    const page = new ChannelsPage(feed, { base: '', route: parsePageRoute(window.location), navigate: vi.fn() })
    document.body.append(page.el)
    const stop = reportPageFocus('', 'channels', feed)
    feed.start()
    for (let i = 0; i < 6; i++) await settle()
    expect(toldFocus()).toStrictEqual({ page: 'channels' })
    const line = page.el.querySelector<HTMLElement>('.kbn-ch-item')!
    const text = line.querySelector<HTMLElement>('.kbn-ch-item-text') ?? line
    text.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    text.click()
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 4; i++) await settle()
    const card = feed.cards.find(each => (each.uid ?? each.id) === line.dataset.fiber)!
    expect(toldFocus()).toStrictEqual({ page: 'channels', fiber_id: line.dataset.fiber, origin: card.originId })
    for (const drawn of page.el.querySelectorAll('.kbn-ch-item, .kbn-ch-station')) drawn.remove()
    document.body.click()
    await vi.advanceTimersByTimeAsync(0)
    await settle()
    expect(toldFocus()).toStrictEqual({ page: 'channels' })
    stop()
    page.dispose()
  })

  it('beside a thread, the keys move the selection and the thread with it, and act once on the card shown', async () => {
    const { page } = await openDesk()
    const press = (init: KeyboardEventInit, target: Element = document.body): void => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) }
    page.el.querySelector<HTMLElement>(`.kbn-family[data-card-uid="${WORKSPACE_UID}"]`)!.click()
    for (let i = 0; i < 4; i++) await settle()
    press({ key: 'j' })
    for (let i = 0; i < 4; i++) await settle()
    const next = beside(page).f
    expect(next).not.toBe(`${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    expect(next).toBe(`${page.el.querySelector<HTMLElement>('.kbn-key-selected')!.dataset.cardUid}@${WORKSPACE_HOST}`)
    // A step to another column turns the Desk to it and shows its thread; Enter adds nothing.
    const column = (): string[] => [...page.el.querySelectorAll<HTMLElement>('.kbn-col[data-column]:not([hidden])')].map(el => el.dataset.column!)
    const from = column()
    press({ key: 'l' })
    for (let i = 0; i < 4; i++) await settle()
    expect(column()).toHaveLength(1)
    expect(column()).not.toStrictEqual(from)
    const stepped = page.el.querySelector<HTMLElement>('.kbn-key-selected')!
    expect(stepped.closest<HTMLElement>('.kbn-col')!.dataset.column).toBe(column()[0])
    expect(beside(page).f).toBe(`${stepped.dataset.cardUid}@${stepped.dataset.cardOrigin}`)
    expect(document.activeElement).toBe(stepped)
    press({ key: 'h' })
    for (let i = 0; i < 4; i++) await settle()
    expect(column()).toStrictEqual(from)
    expect(beside(page).f).toBe(next)
    // A key pressed in the thread is the thread's.
    press({ key: 'k' }, page.el.querySelector('.pg-desk-thread')!)
    for (let i = 0; i < 2; i++) await settle()
    expect(beside(page).f).toBe(next)
    // The thread's page and the Desk answer one key with one write.
    page.el.querySelector<HTMLElement>('.kbn-family-line[data-card-uid="thread-review"]')!.click()
    for (let i = 0; i < 4; i++) await settle()
    press({ key: 't' })
    for (let i = 0; i < 6; i++) await settle()
    expect(posts().map(each => [each.url, JSON.parse(each.body!).fiber_id, JSON.parse(each.body!).target])).toStrictEqual([['/api/v1/transition', 'research/workspace/calibration-report/review', 'tempered']])
  })

  it('a thread read a moment ago comes back as it was, not rebuilt, and only the last few are kept', async () => {
    const { page } = await openDesk()
    const press = (key: string): void => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) }
    const shown = (): Element | null => page.el.querySelector('.pg-desk-thread > .pg-thread:not([hidden])')
    page.el.querySelector<HTMLElement>(`.kbn-family[data-card-uid="${WORKSPACE_UID}"]`)!.click()
    for (let i = 0; i < 4; i++) await settle()
    const first = shown()
    press('j')
    for (let i = 0; i < 4; i++) await settle()
    expect(shown()).not.toBe(first)
    const asked = requests.length
    press('k')
    for (let i = 0; i < 4; i++) await settle()
    expect(beside(page).f).toBe(`${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    expect(shown()).toBe(first)
    // Coming back reads nothing of its own again: its lead and files are held, only the family's new records are asked for.
    expect(requests.slice(asked).map(each => new URL(each.url, 'http://d').pathname)).toStrictEqual(['/api/v1/board/family'])
    // Past the last few, the oldest goes.
    for (let i = 0; i < 4; i++) { press('j'); for (let k = 0; k < 4; k++) await settle() }
    expect(page.el.querySelectorAll('.pg-desk-thread > .pg-thread')).toHaveLength(3)
    expect(page.el.querySelectorAll('.pg-desk-thread > .pg-thread:not([hidden])')).toHaveLength(1)
    expect(first!.isConnected).toBe(false)
  })

  it('beside a thread, an act on another row acts on that row and leaves the thread\'s card selected; a second Escape on the way back goes nowhere further', async () => {
    const { page } = await openDesk()
    const depth = window.history.length
    page.el.querySelector<HTMLElement>(`.kbn-family[data-card-uid="${WORKSPACE_UID}"]`)!.click()
    for (let i = 0; i < 4; i++) await settle()
    page.el.querySelector<HTMLElement>('.kbn-family-line[data-card-uid="thread-review"] .kbn-row-acts > .kbn-row-act:last-child')!.click()
    for (let i = 0; i < 6; i++) await settle()
    expect(posts().map(each => [JSON.parse(each.body!).fiber_id, JSON.parse(each.body!).target])).toStrictEqual([['research/workspace/calibration-report/review', 'tempered']])
    expect(beside(page).f).toBe(`${WORKSPACE_UID}@${WORKSPACE_HOST}`)
    expect(page.el.querySelector('.kbn-key-selected')?.getAttribute('data-card-uid')).toBe(WORKSPACE_UID)
    const escape = (): void => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }
    await popped(() => { escape(); escape() })
    expect(beside(page).f).toBeNull()
    expect(window.history.length).toBe(depth + 1)
    expect(window.location.pathname).toBe('/desk')
  })

  it('a row\'s acts stand in for its age: every act its menu offers and its Console, the verb its state wants nearest the edge, each acting where it stands', async () => {
    const { page, navigate } = await openDesk()
    const line = page.el.querySelector<HTMLElement>('.kbn-family-line[data-card-uid="thread-review"]')!
    const acts = [...line.querySelectorAll<HTMLButtonElement>('.kbn-row-acts > .kbn-row-act')]
    expect(acts.map(act => act.getAttribute('aria-label'))).toStrictEqual(['Discard review (x)', 'Rest review (s)', 'New session review (⌥⌘N)', 'Temper review (t)'])
    expect(line.querySelector('.kbn-row-acts')!.previousElementSibling!.matches('.thread-row-age')).toBe(true)
    acts.at(-1)!.click()
    for (let i = 0; i < 6; i++) await settle()
    expect(posts().map(each => [each.url, JSON.parse(each.body!).target])).toStrictEqual([['/api/v1/transition', 'tempered']])
    expect(beside(page).f).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('lifecycle keys act on the selected row, and on none when no row is selected', async () => {
    const { page } = await openDesk('?in=rex')
    const press = (init: KeyboardEventInit): void => { document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) }
    press({ key: 't' })
    press({ key: '†', code: 'KeyT', metaKey: true, altKey: true })
    await settle()
    expect(posts()).toStrictEqual([])
    const line = page.el.querySelector<HTMLElement>('[data-card-uid="thread-review"]')!
    line.tabIndex = -1
    line.focus()
    press({ key: 'ß', code: 'KeyS', metaKey: true, altKey: true })
    await settle()
    const rest = document.querySelector<HTMLElement>('.kbn-rest-popover')!
    expect(rest, 'a chord Rex left opens the rest dates').not.toBeNull()
    rest.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await settle()
    expect(posts()).toStrictEqual([])
    press({ key: 't' })
    for (let i = 0; i < 4; i++) await settle()
    expect(posts().map(each => [each.url, JSON.parse(each.body!).target])).toStrictEqual([['/api/v1/transition', 'tempered']])
    press({ key: 's' })
    await settle()
    const panel = document.querySelector<HTMLElement>('.kbn-rest-popover')!
    panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    for (let i = 0; i < 4; i++) await settle()
    expect(JSON.parse(posts().at(-1)!.body!)).toMatchObject({ action: 'rest', until: '', origin: WORKSPACE_HOST })
  })

  it('Escape closes the calendar and keeps the selection, and no row key reaches the Desk beneath it', async () => {
    const { page, navigate } = await openDesk()
    const row = (): HTMLElement => page.el.querySelector<HTMLElement>('[data-card-uid="thread-review"]')!
    row().tabIndex = -1
    row().focus()
    const press = (key: string): void => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) }
    press('s')
    for (let i = 0; i < 3; i++) await settle()
    expect(document.querySelector('.kbn-rest-popover')!.contains(document.activeElement)).toBe(true)
    press('o'); press('G')
    expect(navigate).not.toHaveBeenCalled()
    expect(row().classList.contains('kbn-key-selected')).toBe(true)
    press('Escape')
    for (let i = 0; i < 4; i++) await settle()
    expect(document.querySelector('.kbn-rest-popover')).toBeNull()
    expect(row().classList.contains('kbn-key-selected')).toBe(true)
    expect(posts()).toStrictEqual([])
    // The Desk has its keys back.
    press('o')
    for (let i = 0; i < 4; i++) await settle()
    expect(new URLSearchParams(window.location.search).get('f')).toBe(`thread-review@${WORKSPACE_HOST}`)
    expect(navigate).not.toHaveBeenCalled()
  })

  it.each([['menu', '.kbn-verb-menu'], ['calendar', '.kbn-rest-popover']])('a read that lands under an open %s is drawn when it closes', async (kind, open) => {
    const { page, feed } = await openDesk()
    const row = page.el.querySelector<HTMLElement>('[data-card-uid="thread-review"]')!
    row.tabIndex = -1
    row.focus()
    if (kind === 'menu') row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }))
    else row.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }))
    for (let i = 0; i < 3; i++) await settle()
    expect(document.querySelector(open)).not.toBeNull()
    fiberNamed('thread-review').name = 'Review, renamed'
    feed.refresh()
    for (let i = 0; i < 4; i++) await settle()
    expect(row.isConnected).toBe(true)
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    for (let i = 0; i < 8; i++) await settle()
    expect(document.querySelector(open)).toBeNull()
    expect(row.isConnected).toBe(false)
    expect(page.el.querySelector('[data-card-uid="thread-review"]')).not.toBeNull()
  })

  // The feed speaks several times a minute with nothing new, and each word used to rebuild every row.
  it('a read that changes nothing leaves the rows standing; one that changes a thread, or a minute gone by, draws them again', async () => {
    const { page, feed } = await openDesk()
    const row = (): HTMLElement => page.el.querySelector<HTMLElement>('[data-card-uid="thread-review"]')!
    const read = async (): Promise<void> => {
      const landed = feed.reads
      feed.refresh()
      for (let i = 0; i < 4; i++) await settle()
      expect(feed.reads).toBeGreaterThan(landed)
    }
    const first = row()
    await read()
    expect(row()).toBe(first)
    fiberNamed('thread-review').name = 'Review, renamed'
    await read()
    const renamed = row()
    expect(renamed).not.toBe(first)
    await read()
    expect(row()).toBe(renamed)
    vi.setSystemTime(Date.now() + 60_000)
    await read()
    expect(row()).not.toBe(renamed)
  })

  // iOS sends no contextmenu for a held finger, so a row's acts could not be reached there.
  it('a held finger on a row opens its acts once, and lifting it opens no thread', async () => {
    const { page, navigate } = await openDesk()
    const line = page.el.querySelector<HTMLElement>('[data-card-uid="thread-review"] span')!
    const touch = (type: string): void => { line.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { button: 0, pointerId: 1, pointerType: 'touch', clientX: 40, clientY: 40 })) }
    touch('pointerdown')
    await vi.advanceTimersByTimeAsync(460)
    for (let i = 0; i < 3; i++) await settle()
    const menus = (): number => document.querySelectorAll('.kbn-verb-menu').length
    expect(menus()).toBe(1)
    // Android's own contextmenu for the same finger.
    const native = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })
    line.dispatchEvent(native)
    expect(native.defaultPrevented).toBe(true)
    expect(menus()).toBe(1)
    touch('pointerup')
    line.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    for (let i = 0; i < 3; i++) await settle()
    expect(new URLSearchParams(window.location.search).get('f')).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
    expect(menus()).toBe(1)
  })

  it('a right-click on a row opens its acts and leaves the page where it is', async () => {
    const { page, navigate } = await openDesk()
    const line = page.el.querySelector<HTMLElement>('[data-card-uid="thread-review"]')!
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })
    line.dispatchEvent(event)
    for (let i = 0; i < 3; i++) await settle()
    expect(event.defaultPrevented).toBe(true)
    const items = [...document.querySelectorAll<HTMLElement>('.kbn-verb-menu [data-action-index]')]
    expect(items.map(item => item.getAttribute('aria-label'))).toStrictEqual(['Rest', 'Temper', 'Discard', 'New session'])
    // One that names no element is no row's.
    line.querySelector('span')!.firstChild?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    // A read that lands while the menu is open leaves the row it hangs from.
    page.render()
    expect(line.isConnected).toBe(true)
    items[2].click()
    for (let i = 0; i < 6; i++) await settle()
    expect(posts().map(each => [each.url, JSON.parse(each.body!).target])).toStrictEqual([['/api/v1/transition', 'composted']])
    expect(navigate).not.toHaveBeenCalled()
  })

  // A palette the daemon could not serve was asked for again at every key pressed.
  it('a search whose palette fails asks once however much is typed, and again a few seconds later', async () => {
    paletteStatus = 503
    const { page } = await openDesk()
    const input = page.el.querySelector<HTMLInputElement>('.pg-desk-search-input')!
    const type = async (words: string): Promise<void> => {
      input.value = words
      input.dispatchEvent(new Event('input', { bubbles: true }))
      for (let i = 0; i < 4; i++) await settle()
    }
    const asked = (): number => requests.filter(each => each.url === '/api/v1/palette').length
    const found = (): string[] => [...page.el.querySelectorAll('.pg-desk-search-title')].map(el => el.textContent!)
    for (const words of ['o', 'ol', 'old', 'old a']) await type(words)
    expect(asked()).toBe(1)
    expect(found()).not.toContain('Old Archive')
    paletteStatus = 200
    vi.setSystemTime(Date.now() + 5_000)
    await type('old')
    expect(asked()).toBe(2)
    expect(found()).toContain('Old Archive')
  })

  it('the Desk\'s Queue goes to the page in a browser, and to its tab in Rex or the page when Rex has no tab', async () => {
    const press = async (page: DeskPage): Promise<void> => { page.el.querySelector<HTMLElement>('.pg-desk-queue')!.click(); await settle(); await settle() }
    const browser = await openDesk()
    await press(browser.page)
    expect(browser.navigate).toHaveBeenCalledWith(expect.stringMatching(/\/queue$/))
    const rex = await openDesk('?in=rex')
    await press(rex.page)
    expect(posts().filter(each => each.url === '/api/v1/go').map(each => JSON.parse(each.body!))).toEqual([{ target: 'queue' }])
    expect(rex.navigate).not.toHaveBeenCalled()
    goAnswer = { went: false, place: 'none' }
    await press(rex.page)
    expect(rex.navigate).toHaveBeenCalledWith(expect.stringMatching(/\/queue\?in=rex$/))
  })

  it('omits the search bar when in=rex, and renders a palette-backed search bar outside Rex', async () => {
    const { page: rexPage } = await openDesk('?in=rex')
    expect(rexPage.el.querySelector('.pg-desk-search')).toBeNull()
    expect(requests.filter(each => each.url === '/api/v1/palette')).toHaveLength(0)

    const { page, navigate } = await openDesk()
    const input = page.el.querySelector<HTMLInputElement>('.pg-desk-search-input')!
    const results = page.el.querySelector<HTMLElement>('.pg-desk-search-results')!
    expect(input).not.toBeNull()
    expect(results.hidden).toBe(true)
    // Lazy fetch: nothing fetched until focus/input.
    expect(requests.filter(each => each.url === '/api/v1/palette')).toHaveLength(0)

    input.focus()
    input.dispatchEvent(new Event('focus'))
    await settle(); await settle()
    expect(requests.filter(each => each.url === '/api/v1/palette')).toHaveLength(1)

    // Multi-token case-insensitive match finds tempered threads and excludes non-thread/channel items.
    input.value = 'archive tempered'
    input.dispatchEvent(new Event('input'))
    await settle()
    expect(results.hidden).toBe(false)
    const items = [...results.querySelectorAll<HTMLButtonElement>('.pg-desk-search-item')]
    expect(items).toHaveLength(2) // 1 match + 1 capture row
    expect(items[0]!.querySelector('.pg-desk-search-title')!.textContent).toBe('Old Archive')
    expect(items[0]!.querySelector('.pg-desk-search-badge')!.textContent).toBe('tempered')
    expect(items[1]!.textContent).toContain('Start new thread: “archive tempered”')

    // Typing while focused in search input does not steal keys for DeskKeyboard.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(navigate).not.toHaveBeenCalled()

    // Clicking a match opens it beside the Desk and clears/closes the search.
    items[0]!.click()
    expect(new URLSearchParams(window.location.search).get('f')).toBe(`thread-archive@${WORKSPACE_HOST}`)
    expect(navigate).not.toHaveBeenCalled()
    expect(input.value).toBe('')
    expect(results.hidden).toBe(true)
    page.el.querySelector<HTMLButtonElement>('.pg-desk-thread .pg-back')!.click()

    // The last row takes its words to the new-thread form, which starts nothing by itself.
    input.value = 'investigate weak lensing residuals'
    input.dispatchEvent(new Event('input'))
    await settle()
    results.querySelector<HTMLButtonElement>('.pg-desk-search-capture')!.click()
    await vi.waitUntil(() => openCapture.mock.calls.length > 0)
    expect(openCapture.mock.calls[0]![0]).toMatchObject({ shuttleBase: '', start: { words: 'investigate weak lensing residuals' } })
    expect(posts()).toHaveLength(0)
    expect([input.value, results.hidden]).toStrictEqual(['', true])

    // Escape clears the query, closes the dropdown, and returns focus to input even when a result button is focused.
    input.value = 'calibration'
    input.dispatchEvent(new Event('input'))
    await settle()
    expect(results.hidden).toBe(false)
    const firstResult = results.querySelector<HTMLButtonElement>('.pg-desk-search-item')!
    firstResult.focus()
    firstResult.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(input.value).toBe('')
    expect(results.hidden).toBe(true)
    expect(document.activeElement).toBe(input)

    // Palette cache refreshes after >15s.
    expect(requests.filter(each => each.url === '/api/v1/palette')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(16_000)
    input.dispatchEvent(new Event('focus'))
    await settle(); await settle()
    expect(requests.filter(each => each.url === '/api/v1/palette')).toHaveLength(2)
  })

  it('✶ opens the board\'s form in a browser and in a Rex pane, on the feed the page holds, and says what came of it', async () => {
    for (const search of ['', '?in=rex']) {
      openCapture.mockClear()
      const { page, feed } = await openDesk(search)
      // The board's own glyph: in Working's head, and beside the tabs that stand for the heads on a phone.
      const glyphs = [...page.el.querySelectorAll<HTMLButtonElement>('.kbn-col-action')]
      expect(glyphs.map(each => [each.textContent, each.getAttribute('aria-label'), each.parentElement!.className])).toStrictEqual([
        ['✶', 'New idea — speak it into a card', 'kbn-desk-head'],
        ['✶', 'New idea — speak it into a card', 'kbn-col-head'],
      ])
      const button = glyphs[0]
      button.click()
      // A second press while the form is on its way opens no second one.
      button.click()
      await vi.waitUntil(() => openCapture.mock.calls.length > 0)
      await settle()
      expect(openCapture).toHaveBeenCalledTimes(1)
      const opts = openCapture.mock.calls[0]![0]
      expect(opts.start!.words).toBe('')
      expect(opts.board).toBe(feed.composite)
      expect(opts.board!.entries.length).toBeGreaterThan(0)
      opts.onResult!('Started a new thread in Rex — tap ✓', true)
      const said = page.el.querySelector<HTMLElement>(':scope > .pg-said')!
      expect([said.hidden, said.textContent]).toStrictEqual([false, 'Started a new thread in Rex — tap ✓'])
    }
  })

  it('an address with new= opens the form once, with its words, and is the Desk\'s own address after', async () => {
    await openDesk('?new=check%20the%20masks')
    await vi.waitUntil(() => openCapture.mock.calls.length > 0)
    expect(openCapture.mock.calls[0]![0].start!.words).toBe('check the masks')
    expect(window.location.search).toBe('')
    openCapture.mockClear()
    await openDesk(window.location.search)
    expect(openCapture).not.toHaveBeenCalled()
  })

  it('the search answers the keyboard: the arrows walk its rows and back to the field, which says whether they are open, and a row keeps the focus when the threads land', async () => {
    const { page } = await openDesk()
    const input = page.el.querySelector<HTMLInputElement>('.pg-desk-search-input')!
    const results = page.el.querySelector<HTMLElement>('[role="listbox"]')!
    const focused = (): string | undefined => document.activeElement?.querySelector('.pg-desk-search-title')?.textContent
    const press = (key: string): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      document.activeElement!.dispatchEvent(event)
      return event
    }
    expect([input.getAttribute('role'), input.getAttribute('aria-controls'), input.getAttribute('aria-expanded')]).toStrictEqual(['combobox', results.id, 'false'])
    expect(results.getAttribute('aria-label')).toBe('Threads found')
    input.focus()
    input.value = 'archive tempered'
    input.dispatchEvent(new Event('input'))
    // The threads are still on their way: the only row starts a new one.
    press('ArrowDown')
    expect(focused()).toBe('Start new thread: “archive tempered”')
    await settle(); await settle()
    expect(results.querySelectorAll('[role="option"]')).toHaveLength(2)
    expect(focused()).toBe('Start new thread: “archive tempered”')
    press('ArrowUp')
    expect(focused()).toBe('Old Archive')
    press('ArrowUp')
    expect(document.activeElement).toBe(input)
    // A press elsewhere puts the rows away; ArrowDown brings them back.
    page.el.click()
    expect([results.hidden, input.getAttribute('aria-expanded')]).toStrictEqual([true, 'false'])
    expect(press('ArrowDown').defaultPrevented).toBe(true)
    expect([results.hidden, input.getAttribute('aria-expanded')]).toStrictEqual([false, 'true'])
    expect(focused()).toBe('Old Archive')
    expect(beside(page).f).toBeNull()
  })

  it('the line between the Desk and the thread moves with the arrows, Home and End, says where it stands, keeps it, and leaves the Desk\'s selection alone', async () => {
    localStorage.removeItem('shuttle.desk.rail')
    onTestFinished(() => localStorage.removeItem('shuttle.desk.rail'))
    const { page } = await openDesk(`?f=thread-review@${WORKSPACE_HOST}`)
    const line = page.el.querySelector<HTMLElement>('[role="separator"]')!
    const press = (key: string): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      document.activeElement!.dispatchEvent(event)
      return event
    }
    const stands = (): string[] => [line.getAttribute('aria-valuenow')!, page.el.style.getPropertyValue('--pg-rail')]
    expect([line.getAttribute('aria-valuemin'), line.getAttribute('aria-valuemax'), ...stands()]).toStrictEqual(['15', '60', '33', '33.33%'])
    line.focus()
    expect(document.activeElement).toBe(line)
    expect(press('ArrowRight').defaultPrevented).toBe(true)
    expect(stands()).toStrictEqual(['35', '35.33%'])
    press('ArrowLeft'); press('ArrowLeft')
    expect(stands()).toStrictEqual(['31', '31.33%'])
    press('End'); press('ArrowRight')
    expect(stands()).toStrictEqual(['60', '60.00%'])
    press('Home')
    expect(stands()).toStrictEqual(['15', '15.00%'])
    expect(beside(page).f).toBe(`thread-review@${WORKSPACE_HOST}`)
    const { page: again } = await openDesk(`?f=thread-review@${WORKSPACE_HOST}`)
    expect(again.el.style.getPropertyValue('--pg-rail')).toBe('15.00%')
    // Where 260px is more than the share kept, a key moves the line from where it is drawn.
    const wide = again.el.querySelector<HTMLElement>('[role="separator"]')!
    Object.defineProperty(again.el, 'clientWidth', { value: 1000 })
    wide.focus()
    press('ArrowRight')
    expect(wide.getAttribute('aria-valuenow')).toBe('28')
  })

  it('mountPage mounts DeskPage for /desk', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    mountPage(host, parsePageRoute({ protocol: 'http:', pathname: '/desk', search: '' }), '')
    for (let i = 0; i < 4; i++) await settle()
    expect(host.querySelector('main.pg-desk')).not.toBeNull()
    expect(host.querySelector('.kbn-desk-sections')).not.toBeNull()
  })

  it('mountPage lazily mounts the Channels page for /channels, reading sent files as well as the board', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    mountPage(host, parsePageRoute({ protocol: 'http:', pathname: '/channels', search: '' }), '')
    await vi.dynamicImportSettled()
    for (let i = 0; i < 6; i++) await settle()
    expect(host.querySelector('main.pg-channels .kbn-channels')).not.toBeNull()
    expect(requests.some(r => r.url.startsWith('/api/v1/fibers/composite'))).toBe(true)
    expect(requests.some(r => r.url.startsWith('/api/v1/channels/dismissed'))).toBe(true)
    // No console is seated: speaking to a chair happens at its worker or on its page.
    expect(host.querySelector('.ws-dock')).toBeNull()
  })

  it('mountPage lazily mounts MapPage for /map', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    mountPage(host, parsePageRoute({ protocol: 'http:', pathname: '/map', search: '?in=rex' }), '')
    await vi.dynamicImportSettled()
    for (let i = 0; i < 4; i++) await settle()
    expect(host.querySelector('.pg-map')).not.toBeNull()
    expect(requests.some(r => r.url === '/api/v1/map/terrain')).toBe(true)
  })

  it('hydrates PageFeed immediately from localStorage SWR cache, sends If-None-Match, and keeps cards on 304', async () => {
    const first = new PageFeed('')
    feeds.push(first)
    first.start()
    await settle()
    expect(first.loaded).toBe(true)
    expect(first.cards.length).toBeGreaterThan(0)
    expect(localStorage.getItem(LIVE_FEED_CACHE_KEY)).toBeTruthy()
    expect(localStorage.getItem(LIVE_FEED_ETAG_KEY)).toBe('"d1"')

    // A second page boot hydrates synchronously before any fetch resolves.
    requests.length = 0
    const second = new PageFeed('')
    feeds.push(second)
    expect(second.loaded).toBe(true)
    expect(second.cards.length).toBe(first.cards.length)

    // First read sends the cached ETag and stays populated on 304 Not Modified.
    second.start()
    await settle()
    const liveReq = requests.find(r => r.url === '/api/v1/fibers/composite?archived=false&changes=1')
    expect(liveReq?.headers.get('If-None-Match')).toBe('"d1"')
    expect(second.loaded).toBe(true)
    expect(second.reads).toBe(1)
    expect(second.cards.length).toBe(first.cards.length)

    // Opening a brand-new thread absent from the cached snapshot waits for the first live read
    // before settling archive lookup or fetching archived=only.
    requests.length = 0
    const unseen = new PageFeed('', { uid: '01BRANDNEW0000000000000000', host: WORKSPACE_HOST })
    feeds.push(unseen)
    expect(unseen.loaded).toBe(true)
    expect(unseen.archiveSettled).toBe(false)
    unseen.start()
    expect(requests.some(r => r.url.includes('archived=only'))).toBe(false)

    // Corrupt storage is ignored cleanly without crashing construction.
    localStorage.setItem(LIVE_FEED_CACHE_KEY, '{not-json')
    const third = new PageFeed('')
    feeds.push(third)
    expect(third.loaded).toBe(false)
  })
})

describe('the map page', () => {
  let pages: Array<{ dispose(): void }>

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    pages = []
  })

  afterEach(() => {
    for (const page of pages) page.dispose()
    document.body.replaceChildren()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('dispose() aborts in-flight terrain fetch and removes global listeners cleanly', async () => {
    const { MapPage } = await import('./MapPage.js')
    let capturedSignal: AbortSignal | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined
        return new Promise<Response>(() => {})
      }),
    )
    const removeWin = vi.spyOn(window, 'removeEventListener')
    const removeDoc = vi.spyOn(document, 'removeEventListener')

    const page = new MapPage({
      base: '',
      route: parsePageRoute({ protocol: 'http:', pathname: '/map', search: '' }),
      navigate: vi.fn(),
    })
    pages.push(page)
    document.body.append(page.el)
    page.start()
    expect(document.documentElement.classList.contains('map-page')).toBe(true)

    expect(capturedSignal).toBeDefined()
    expect(capturedSignal!.aborted).toBe(false)

    page.dispose()

    expect(capturedSignal!.aborted).toBe(true)
    expect(removeDoc.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining(['visibilitychange']))
    expect(removeWin.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining(['resize', 'keydown']))
    expect(document.documentElement.classList.contains('map-page')).toBe(false)
  })

  it('distinguishes 503 booting from other 503 errors and times out a hung terrain request', async () => {
    const { MapPage, TERRAIN_TIMEOUT_MS } = await import('./MapPage.js')
    let mode: 'booting' | 'other503' | 'hang' = 'booting'
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        if (mode === 'booting') {
          return Promise.resolve(
            new Response(JSON.stringify({ error: 'booting' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }),
          )
        }
        if (mode === 'other503') {
          return Promise.resolve(
            new Response(JSON.stringify({ error: 'store unreachable' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }),
          )
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      }),
    )

    const page = new MapPage({
      base: '',
      route: parsePageRoute({ protocol: 'http:', pathname: '/map', search: '' }),
      navigate: vi.fn(),
    })
    pages.push(page)
    document.body.append(page.el)
    page.start()
    for (let i = 0; i < 4; i++) await settle()

    const msg = page.el.querySelector<HTMLElement>('.map-loading-msg')!
    const retry = page.el.querySelector<HTMLButtonElement>('.map-retry')!
    expect(msg.textContent).toBe('The daemon is starting…')
    expect(retry.hidden).toBe(false)

    mode = 'other503'
    retry.click()
    for (let i = 0; i < 4; i++) await settle()
    expect(msg.textContent).toContain('store unreachable')
    expect(retry.hidden).toBe(false)

    mode = 'hang'
    retry.click()
    // The daemon keeps building past a timeout, so the page asks again before it gives up.
    await vi.advanceTimersByTimeAsync(TERRAIN_TIMEOUT_MS)
    expect(msg.textContent).toContain('Still charting')
    expect(retry.hidden).toBe(true)
    await vi.advanceTimersByTimeAsync(2 * TERRAIN_TIMEOUT_MS)
    for (let i = 0; i < 4; i++) await settle()
    expect(msg.textContent).toContain('Timed out')
    expect(retry.hidden).toBe(false)
  })

  it('draws the stored terrain first, then asks until the daemon has a fresh one and redraws only when it differs', async () => {
    const { MapPage } = await import('./MapPage.js')
    const answers = [
      { etag: 'W/"a"', state: 'stale' },
      { etag: 'W/"a"', state: 'stale' },
      { etag: 'W/"b"', state: 'fresh' },
    ]
    const asked: Array<RequestCache | undefined> = []
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (!url.endsWith('/api/v1/map/terrain')) return new Promise<Response>(() => {})
        const { etag, state } = answers[asked.length]
        asked.push(init?.cache)
        return Promise.resolve(
          new Response(JSON.stringify({ continents: [], cities: [] }), {
            headers: { 'Content-Type': 'application/json', ETag: etag, 'X-Shuttle-Cache': state },
          }),
        )
      }),
    )
    const page = new MapPage({
      base: '',
      route: parsePageRoute({ protocol: 'http:', pathname: '/map', search: '' }),
      navigate: vi.fn(),
    })
    pages.push(page)
    const p = page as unknown as {
      openLandscape(): boolean
      assemble(): void
      refreshTerrain(): Promise<void>
      terrainEtag: string | null
    }
    p.openLandscape = () => true
    const drawn = vi.spyOn(p, 'assemble').mockImplementation(() => {})
    page.start()
    for (let i = 0; i < 4; i++) await settle()
    expect(asked).toEqual(['force-cache'])
    expect(drawn).toHaveBeenCalledTimes(1)

    // The same map, still being refreshed: nothing is redrawn, and the page asks again.
    await p.refreshTerrain()
    expect(drawn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(asked).toEqual(['force-cache', 'default', 'default'])
    expect(drawn).toHaveBeenCalledTimes(2)
    expect(p.terrainEtag).toBe('W/"b"')

    // Fresh: the page stops asking.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asked).toHaveLength(3)
  })

  it('keeps what the live feed said of a thread when newer land is drawn under it', async () => {
    const { MapPage } = await import('./MapPage.js')
    const page = new MapPage({
      base: '',
      route: parsePageRoute({ protocol: 'http:', pathname: '/map', search: '' }),
      navigate: vi.fn(),
    })
    pages.push(page)
    const p = page as unknown as {
      openLandscape(): boolean
      assemble(): void
      drawTerrain(data: unknown, etag: string | null): void
      live: boolean
      bundle: { cities: Array<{ id: string; column?: string; state: string }> }
    }
    p.openLandscape = () => true
    const land = (...cities: Array<Record<string, unknown>>) => ({ continents: [], cities })
    p.drawTerrain(land({ id: 'a', state: 'working' }), 'W/"a"')
    p.live = true
    Object.assign(p.bundle.cities[0], { state: 'asking', column: 'asking' })
    p.drawTerrain(land({ id: 'a', state: 'working' }, { id: 'b', state: 'working' }), 'W/"b"')
    expect(p.bundle.cities.map(c => c.state)).toEqual(['asking', 'working'])
  })

  it('mountPage renders a clean error state if MapPage throws synchronously during mount', async () => {
    const { MapPage } = await import('./MapPage.js')
    vi.spyOn(MapPage.prototype, 'start').mockImplementation(() => {
      throw new Error('map init exploded')
    })

    const host = document.createElement('div')
    document.body.append(host)
    mountPage(host, parsePageRoute({ protocol: 'http:', pathname: '/map', search: '' }), '')
    await vi.dynamicImportSettled()
    for (let i = 0; i < 4; i++) await settle()

    expect(host.className).toBe('pg-missing')
    expect(host.textContent).toBe('Could not load map: map init exploded')
    expect(host.querySelector('.pg-map')).toBeNull()
  })
})

describe('cross-person posts on Desk, ThreadPage Posts, and Channels', () => {
  afterEach(() => {
    document.body.replaceChildren()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows a remote cross-person plain-fiber post on Desk, displays all posts in ThreadPage Posts, and routes replies to its holding host', async () => {
    const uid = '01KTS0000000000000000PLAIN'
    const remote = 'remote-hub'
    const now = Date.now()
    const bugAt = now - 40 * 60_000
    const followAt = now - 5 * 60_000

    const personRow = {
      felt_store: 'person:robin',
      path: 'household/welcome',
      origin: remote,
      from: 'robin',
      column: 'resting',
      turn: 'none',
      fiber: {
        id: uid,
        uid,
        name: 'Welcome',
        status: 'open',
        horizon: 'stashed',
        outcome: 'Could you send the helper script?',
        created_at: new Date(bugAt).toISOString(),
        modified_at: new Date(followAt).toISOString(),
        shuttle: { kind: 'oneshot', channel: 'Robin' },
      },
    }
    const personRecords = [
      {
        id: 'brd-1',
        kind: 'post',
        fiber: uid,
        timestamp: bugAt,
        received_at: bugAt + 1_000,
        text: 'Bug report from a plain fiber.',
        by: { person: 'robin', label: 'Robin’s agent', fiber: uid, id: 'household/welcome', name: 'Welcome' },
        to: { label: 'Sam' },
        originName: remote,
      },
      {
        id: 'brd-2',
        kind: 'post',
        fiber: uid,
        timestamp: followAt,
        received_at: followAt + 1_000,
        text: 'Could you send the helper script?',
        by: { person: 'robin', label: 'Robin’s agent', fiber: uid, id: 'household/welcome', name: 'Welcome' },
        to: { label: 'Sam' },
        originName: remote,
      },
    ]

    const dispatched: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.startsWith('/api/v1/fibers/composite')) {
        return json({
          host: WORKSPACE_HOST,
          origins: {
            [WORKSPACE_HOST]: { kind: 'local', stale: false, fiber_count: 0 },
            [remote]: { kind: 'remote', stale: false, fiber_count: 1 },
          },
          fibers: url.includes('archived=only') ? [] : [personRow],
        })
      }
      if (url.startsWith('/api/v1/board/family')) {
        return json({
          family: { root_uid: uid, root_id: uid, name: 'Welcome', label: uid },
          records: personRecords,
          waiting: { [uid]: { id: 'brd-2', at: followAt } },
          reach_ms: 14 * 86_400_000,
        })
      }
      if (url.startsWith('/api/v1/channels/dismissed')) return json({ dismissed: [], pinned: {}, order: null, reach_ms: 14 * 86_400_000 })
      if (url.startsWith('/api/v1/sent-files/all/composite')) return json({ files: [], origins: {} })
      if (url.split('?')[0] === '/api/v1/voice') return json({ enabled: false, muted: false, state: 'off', available: true })
      if (url === '/api/v1/dispatch' && (init.method ?? 'GET') === 'POST') {
        dispatched.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>)
        return json({ dispatched: false, posted: true, fiber_id: uid, to: 'robin' })
      }
      return new Response('{}', { status: 404 })
    }))

    // 1. Desk lists the remote cross-person post in Waiting on you, and clicking opens ThreadPage Posts with BOTH posts.
    const deskFeed = new PageFeed('')
    const desk = new DeskPage(deskFeed, {
      base: '',
      route: parsePageRoute({ protocol: 'http:', pathname: '/desk', search: '' }),
      navigate: vi.fn(),
    })
    onTestFinished(() => { desk.dispose(); deskFeed.stop() })
    document.body.append(desk.el)
    deskFeed.start()
    for (let i = 0; i < 6; i++) await settle()

    const waitingRow = desk.el.querySelector<HTMLElement>(`.kbn-col-waiting .kbn-family[data-card-uid="${uid}"]`)
    expect(waitingRow).not.toBeNull()
    expect(waitingRow!.textContent).toContain('Robin’s agent: Could you send the helper script?')

    waitingRow!.click()
    for (let i = 0; i < 8; i++) await settle()

    const postTexts = [...desk.el.querySelectorAll<HTMLElement>('.pg-posts .kbn-ch-item-text')].map(el => el.textContent?.trim())
    expect(postTexts).toEqual(['Bug report from a plain fiber.', 'Could you send the helper script?'])

    // Sending a reply from the thread dock posts to /api/v1/dispatch with origin = remote-hub.
    const composer = desk.el.querySelector<HTMLElement>('.pg-desk-thread .ws-worker-message')!
    composer.textContent = 'Sending it right over.'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    desk.el.querySelector<HTMLButtonElement>('.pg-desk-thread .ws-worker-primary')!.click()
    for (let i = 0; i < 6; i++) await settle()

    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]).toMatchObject({ fiber_id: uid, origin: remote, user_message: 'Sending it right over.' })

    // 2. Channels lists #robin with both posts visible in the stream.
    const chFeed = new PageFeed('', undefined, { sends: true, archive: true })
    const channels = new ChannelsPage(chFeed, {
      base: '',
      route: parsePageRoute({ protocol: 'http:', pathname: '/channels', search: '' }),
      navigate: vi.fn(),
    })
    onTestFinished(() => { channels.dispose(); chFeed.stop() })
    document.body.append(channels.el)
    chFeed.start()
    for (let i = 0; i < 8; i++) await settle()

    const robinBtn = channels.el.querySelector<HTMLButtonElement>('.kbn-ch-pick[data-channel="channel:robin"]')
    expect(robinBtn).not.toBeNull()
    expect(robinBtn!.hasAttribute('data-waiting')).toBe(true)
    robinBtn!.click()
    for (let i = 0; i < 6; i++) await settle()

    const channelTexts = [...channels.el.querySelectorAll<HTMLElement>('.kbn-ch-item-text')].map(el => el.textContent?.trim())
    expect(channelTexts).toEqual(['Bug report from a plain fiber.', 'Could you send the helper script?'])
  })
})
