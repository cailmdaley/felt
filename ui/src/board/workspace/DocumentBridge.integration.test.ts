// @vitest-environment node
// @ts-expect-error Node types are excluded from the browser UI's tsconfig.
import { createRequire } from 'node:module'
import type * as Esbuild from 'esbuild'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as HostModule from './DocumentHost.js'
import type * as ViewerModule from '../FileViewerPanel.js'
import type * as KeymapModule from '../keymap.js'
import type { WorkspaceDocument } from './documents.js'

type Production = typeof HostModule & typeof ViewerModule & typeof KeymapModule
let production: Production
let bundle: string
let host: HostModule.DocumentHost
let track: HTMLElement
let reportHtml: string
let errors: unknown[]
const frameObservers: MutationObserver[] = []
let browser: { window: Window & typeof globalThis; close: () => void }
const messages = vi.fn()
const app = vi.fn()
const select = vi.fn()
/** A few turns of the event loop, for reads that would have landed. */
const settle = async (): Promise<void> => { for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setTimeout(resolve, 0)) }
const documents: WorkspaceDocument[] = [0, 1].map(n => ({
  key: `host-a:/report-${n}.html`, owner: 'host-a', path: `/report-${n}.html`,
  name: `report-${n}.html`, kind: 'html', provenance: [],
}))

beforeAll(async () => {
  // Compile only this in-memory entry, with the production minifier defaults.
  // No keepNames or externalized keymap: toString must survive real aliasing.
  // Compile in Node's realm, before creating the browser realm.
  const { build } = createRequire(import.meta.url)('esbuild') as typeof Esbuild
  const result = await build({
    stdin: {
      contents: `export { DocumentHost, withWorkspaceKeyBridge } from './src/board/workspace/DocumentHost.js';
        export { buildFileViewer, disposeFileViewer, suspendFileViewer, resumeFileViewer } from './src/board/FileViewerPanel.js';
        export { keyIntent } from './src/board/keymap.js';`,
      resolveDir: new URL('../../../', import.meta.url).pathname,
      sourcefile: 'workspace-bridge-test-entry.ts', loader: 'ts',
    },
    bundle: true, minify: true, write: false, platform: 'browser',
    format: 'iife', globalName: '__workspaceProduction', target: 'es2022',
    loader: { '.css': 'empty' },
  })
  bundle = result.outputFiles[0].text
})

beforeEach(() => {
  vi.clearAllMocks()
  const { JSDOM } = createRequire(import.meta.url)('jsdom')
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://workspace.test/', runScripts: 'dangerously', pretendToBeVisual: true,
  })
  browser = { window: dom.window, close: () => dom.window.close() }
  for (const name of ['window', 'document', 'sessionStorage', 'KeyboardEvent', 'MessageEvent', 'Event'] as const) {
    vi.stubGlobal(name, name === 'window' ? browser.window : browser.window[name])
  }
  errors = []
  reportHtml = '<!doctype html><html><head></head><body><p id="report">Report</p></body></html>'
  const fetchFile = vi.fn(async () => new Response(reportHtml, { status: 200 }))
  vi.stubGlobal('fetch', fetchFile)
  browser.window.fetch = fetchFile
  const script = document.createElement('script')
  script.textContent = bundle
  document.head.append(script)
  script.remove()
  production = (window as unknown as { __workspaceProduction: Production }).__workspaceProduction
  track = document.createElement('div')
  document.body.append(track)
  host = new production.DocumentHost(track, {
    shuttleBase: '', buildProse: () => document.createElement('div'), onSelect: select,
  })
  document.addEventListener('keydown', onAppKey)
})

afterEach(() => {
  // A browser discards a removed frame's observers; JSDOM delivers the frame's
  // teardown records to them after its document is gone.
  for (const observer of frameObservers.splice(0)) observer.disconnect()
  host.dispose()
  document.removeEventListener('keydown', onAppKey)
  browser.close()
  vi.unstubAllGlobals()
  expect(errors).toEqual([])
})

function onAppKey(event: KeyboardEvent): void {
  const intent = production.keyIntent(event, 'reader')
  if (intent) app(intent, {
    key: event.key, repeat: event.repeat, metaKey: event.metaKey, ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey, altKey: event.altKey, target: event.target,
  })
}

async function report(doc = documents[0]): Promise<HTMLIFrameElement> {
  host.setChannel(documents, doc.key)
  let iframe: HTMLIFrameElement
  await vi.waitFor(() => {
    iframe = host.get(doc.key)!.viewer!.querySelector('iframe')!
    expect(iframe?.srcdoc ?? '').not.toBe('')
  })
  const frame = iframe!
  const win = frame.contentWindow!
  win.addEventListener('error', event => { errors.push(event.error ?? event.message); event.preventDefault() })
  win.scrollTo = vi.fn()
  const frameGlobal = win as Window & typeof globalThis
  const FrameObserver = frameGlobal.MutationObserver
  frameGlobal.MutationObserver = class extends FrameObserver {
    constructor(callback: MutationCallback) { super(callback); frameObservers.push(this) }
  }
  // JSDOM doesn't navigate srcdoc and doesn't populate MessageEvent.source.
  // Execute the renderer's actual srcdoc in its iframe; adapt only transport,
  // preserving the real frame Window identity for DocumentHost's source gate.
  const parent = {
    postMessage(data: unknown, origin: string) {
      messages(data, origin)
      window.dispatchEvent(new MessageEvent('message', { data, source: win }))
    },
  }
  Object.defineProperty(win, 'parent', { configurable: true, value: parent })
  win.postMessage = (data: unknown) => win.dispatchEvent(new browser.window.MessageEvent('message', { data, source: parent as unknown as Window }))
  ;(win as Window & typeof globalThis).HTMLMediaElement.prototype.pause = vi.fn()
  ;(win as Window & typeof globalThis).matchMedia = () => ({ matches: true } as MediaQueryList)
  // JSDOM cannot create trusted input. A test-only listener facade exercises
  // positive bridge semantics; Chrome e2e verifies genuine trusted input.
  const add = win.addEventListener.bind(win)
  win.addEventListener = ((type: string, listener: EventListener, options?: AddEventListenerOptions | boolean) => {
    add(type, type === 'keydown' ? (event: Event) => listener(new Proxy(event, {
      get(target, property) {
        if (property === 'isTrusted') return (win as Window & { trustedTestKey?: boolean }).trustedTestKey === true
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })) : listener, options)
  }) as Window['addEventListener']
  frame.contentDocument!.open()
  frame.contentDocument!.write(frame.srcdoc)
  frame.contentDocument!.close()
  win.dispatchEvent(new Event('load'))
  await new Promise(resolve => win.setTimeout(resolve, 0))
  messages.mockClear()
  return frame
}

it('hands the board\'s own pages to the parent whole, named from the root or by the board\'s origin, and leaves another site\'s to the browser', async () => {
  reportHtml = '<a href="/thread?f=a@h&say=one%0Atwo" target="_blank">root</a><a href="http://workspace.test/thread?f=a@h&say=one%0Atwo">absolute</a><a href="https://example.org/thread?f=a@h">elsewhere</a>'
  const frame = await report()
  frame.contentWindow!.postMessage({ protocol: 'shuttle-document', version: 1, type: 'active', payload: { active: true } }, '*')
  const links = frame.contentDocument!.querySelectorAll('a')
  for (const link of [links[0], links[1]]) {
    messages.mockClear()
    link.click()
    expect(messages).toHaveBeenCalledWith(expect.objectContaining({ type: 'navigate', payload: { href: '/thread?f=a@h&say=one%0Atwo' } }), '*')
  }
  messages.mockClear()
  links[2].click()
  expect(messages).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'navigate' }), '*')
})

it('routes board links through the parent while keeping ordinary fragments local', async () => {
  reportHtml = `<a href="#/board/alpha@host-a">route</a><a href="http://workspace.test/#/board/beta@host-b">absolute</a><a href="#/chronicle">chronicle</a><a href="#/globe">globe</a><a href="#section">section</a><div id="section"></div>`
  const frame = await report()
  const win = frame.contentWindow!
  win.postMessage({ protocol: 'shuttle-document', version: 1, type: 'active', payload: { active: true } }, '*')
  const links = frame.contentDocument!.querySelectorAll('a')
  links[0].click()
  expect(messages).toHaveBeenCalledWith(expect.objectContaining({ type: 'navigate', payload: { href: '#/board/alpha@host-a' } }), '*')
  links[1].click()
  expect(messages).toHaveBeenCalledWith(expect.objectContaining({ type: 'navigate', payload: { href: '#/board/beta@host-b' } }), '*')
  links[2].click()
  expect(messages).toHaveBeenCalledWith(expect.objectContaining({ type: 'navigate', payload: { href: '#/chronicle' } }), '*')
  links[3].click()
  expect(messages).toHaveBeenCalledWith(expect.objectContaining({ type: 'navigate', payload: { href: '#/globe' } }), '*')
  messages.mockClear()
  const section = frame.contentDocument!.getElementById('section')!
  section.scrollIntoView = vi.fn()
  links[4].click()
  expect(section.scrollIntoView).toHaveBeenCalledOnce()
  expect(messages).not.toHaveBeenCalled()
})

it('passes a frame\'s sideways wheel up and keeps it from the browser only while the view beneath takes it, save where the page scrolls sideways', async () => {
  reportHtml = '<div id="strip" style="overflow-x: auto"><p id="wide">wide</p></div><p id="plain">plain</p>'
  const frame = await report()
  const win = frame.contentWindow! as Window & typeof globalThis
  const say = (type: string, payload: Record<string, unknown>): void => win.postMessage({ protocol: 'shuttle-document', version: 1, type, payload }, '*')
  const wheel = (id: string, deltaX: number, deltaY = 0): boolean => frame.contentDocument!.getElementById(id)!.dispatchEvent(new win.WheelEvent('wheel', { deltaX, deltaY, bubbles: true, cancelable: true }))
  const sent = (): unknown[] => messages.mock.calls.flatMap(([message]) => message.type === 'wheel' ? [JSON.parse(JSON.stringify(message.payload))] : [])
  const strip = frame.contentDocument!.getElementById('strip')!
  Object.defineProperties(strip, { scrollWidth: { value: 900 }, clientWidth: { value: 300 }, scrollLeft: { value: 0, writable: true } })
  say('active', { active: true })
  messages.mockClear()
  // Under a view that does not take the swipe, the browser keeps its back.
  expect([wheel('plain', -40), sent()]).toStrictEqual([true, []])
  say('sideways', { take: true })
  expect([wheel('plain', -40, 2), wheel('plain', 1, 30), sent()]).toStrictEqual([false, true, [{ dx: -40, dy: 2 }]])
  // Content that scrolls that way keeps its gesture: rightward from its start is the swipe's, leftward the strip's.
  messages.mockClear()
  expect([wheel('wide', 40), wheel('wide', -40), sent()]).toStrictEqual([true, false, [{ dx: -40, dy: 0 }]])
  say('sideways', { take: false })
  messages.mockClear()
  expect([wheel('plain', -40), sent()]).toStrictEqual([true, []])
})

it('asks the board to scroll a fitted page to its fragment, which the page cannot do itself', async () => {
  reportHtml = `<svg><a href="#ledger"><text>ledger</text></a></svg><a href="#">top</a><details id="ledger"></details>`
  const frame = await report()
  const win = frame.contentWindow! as Window & typeof globalThis
  win.ResizeObserver = class { observe() {} disconnect() {} } as unknown as typeof ResizeObserver
  win.postMessage({ protocol: 'shuttle-document', version: 1, type: 'active', payload: { active: true } }, '*')
  win.postMessage({ protocol: 'shuttle-document', version: 1, type: 'fit', payload: {} }, '*')
  const ledger = frame.contentDocument!.getElementById('ledger')!
  ledger.getBoundingClientRect = () => ({ top: 1800 } as DOMRect)
  ledger.scrollIntoView = vi.fn()
  messages.mockClear()
  frame.contentDocument!.querySelector('svg a')!.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  expect(messages).toHaveBeenCalledWith(expect.objectContaining({ type: 'reveal', payload: { top: 1800 } }), '*')
  expect(ledger.scrollIntoView).not.toHaveBeenCalled()
  frame.contentDocument!.querySelector<HTMLAnchorElement>('a[href="#"]')!.click()
  expect(messages).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'reveal', payload: { top: 0 } }), '*')
})

it('renders read-model constitution chips in minified opaque reports and forwards their identity', async () => {
  reportHtml = '<p>[[work/thread]] work/thread</p>'
  const frame = await report()
  const win = frame.contentWindow!
  const row = { id: 'work/thread', name: 'Thread', state: 'Working', outcome: 'A measured result', origin: 'host-a' }
  win.postMessage({ protocol: 'shuttle-constitution-mentions', type: 'scan' }, '*')
  win.postMessage({ protocol: 'shuttle-constitution-mentions', type: 'resolved', rows: [row], targets: { '[[work/thread]]': 'work/thread' } }, '*')
  expect(frame.contentDocument!.querySelectorAll('.ws-constitution-chip')).toHaveLength(2)
  win.postMessage({ protocol: 'shuttle-constitution-mentions', type: 'resolved', rows: [{ ...row, state: 'To review' }], targets: { '[[work/thread]]': 'work/thread' } }, '*')
  expect(frame.contentDocument!.querySelector('a')!.textContent).toBe('Thread · To review')
  // Drain the native reference observer's resulting batch before closing its Window.
  await vi.waitFor(() => expect(messages.mock.calls.some(([message]) => message.type === 'references')).toBe(true))
  win.dispatchEvent(new Event('pagehide'))
})

function press(frame: HTMLIFrameElement, key: string, init: KeyboardEventInit = {}, selector = 'body', trusted = true): KeyboardEvent {
  const win = frame.contentWindow! as Window & typeof globalThis & { trustedTestKey: boolean }
  win.trustedTestKey = trusted
  const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  frame.contentDocument!.querySelector(selector)!.dispatchEvent(event)
  return event
}

describe('minified production document keyboard bridge', () => {
  it('rejects direct report keys that write, open controls or transport media, while retaining navigation', async () => {
    const frame = await report()
    const send = (key: string, extra = {}) => window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow, data: { protocol: 'shuttle-document', version: 1, type: 'key', payload: { key, ...extra } },
    }))
    for (const key of ['x', 't', 'z', '.', 'c', 'r', 'p', ',', '>', 'Enter', 'o']) send(key)
    expect(app).not.toHaveBeenCalled()
    send('ArrowDown'); send('ArrowLeft', { altKey: true }); send('1'); send('2')
    expect(app.mock.calls.map(([intent]) => intent)).toEqual(['scrollDown', 'back', 'desk', 'channels'])
  })

  it('does not forward an untrusted library-generated key event', async () => {
    const frame = await report()
    press(frame, 'ArrowRight', { altKey: true }, 'body', false)
    expect(messages).not.toHaveBeenCalled()
    expect(app).not.toHaveBeenCalled()
  })
  it('executes serialized functions and bubbles unhandled reader chords through the selected host to the app', async () => {
    const frame = await report()
    const keys: Array<[string, KeyboardEventInit, string]> = [
      ['h', {}, 'back'], ['‹', {}, 'back'],
      ['/', {}, 'find'],
      ['j', {}, 'nextChannel'], ['k', {}, 'prevChannel'],
      ['J', { shiftKey: true }, 'nextGroup'], ['K', { shiftKey: true }, 'prevGroup'],
      ['ArrowDown', { repeat: true }, 'scrollDown'], ['?', { shiftKey: true }, 'help'],
    ]
    for (const [key, init, intent] of keys) {
      expect(press(frame, key, init).defaultPrevented).toBe(true)
      expect(app).toHaveBeenLastCalledWith(intent, expect.objectContaining({ key, target: track, ...init }))
      expect(messages).toHaveBeenLastCalledWith(expect.objectContaining({ protocol: 'shuttle-document', version: 1, type: 'key', payload: expect.objectContaining({ key, ...init }) }), '*')
    }
    expect(app).toHaveBeenCalledTimes(keys.length)
    expect(messages).toHaveBeenCalledTimes(keys.length)
    press(frame, 'ß', { code: 'KeyS', metaKey: true, altKey: true })
    expect(messages).toHaveBeenLastCalledWith(expect.objectContaining({ payload: expect.objectContaining({ code: 'KeyS' }) }), '*')
    messages.mockClear(); keys.length = 0; app.mockClear()
    press(frame, '?', { repeat: true })
    press(frame, 'Escape', { repeat: true })
    press(frame, 'Delete')
    press(frame, 'l', { ctrlKey: true })
    expect(app).toHaveBeenCalledTimes(keys.length)
    expect(messages).toHaveBeenCalledTimes(keys.length)
  })

  it('gives report document and load-time window handlers first refusal', async () => {
    reportHtml = `<html><head><script>
      window.documentDialog = true; window.windowDialog = true;
      window.consumeOne = true; window.consumeTwo = true;
      document.addEventListener('keydown', function(e) {
        if (window.documentDialog && e.key === 'Escape') e.preventDefault();
        if (window.consumeOne && e.key === '1') e.preventDefault();
        if (e.key === 'h') e.stopPropagation();
      });
      window.addEventListener('load', function() {
        window.addEventListener('keydown', function(e) {
          if (window.windowDialog && e.key === 'Escape') e.preventDefault();
          if (window.consumeTwo && e.key === '2') e.preventDefault();
        });
      }, {once: true});
    </script></head><body>Dialog report</body></html>`
    const frame = await report()
    const win = frame.contentWindow! as Window & { documentDialog: boolean; windowDialog: boolean; consumeOne: boolean; consumeTwo: boolean }
    press(frame, 'Escape')
    expect(messages).not.toHaveBeenCalled()
    win.documentDialog = false
    press(frame, 'Escape')
    expect(messages).not.toHaveBeenCalled()
    win.windowDialog = false
    press(frame, 'h')
    expect(messages).not.toHaveBeenCalled()
    press(frame, '1')
    expect(messages).not.toHaveBeenCalled()
    press(frame, '2')
    expect(messages).not.toHaveBeenCalled()
    press(frame, 'Escape')
    expect(app).toHaveBeenCalledExactlyOnceWith('back', expect.objectContaining({ key: 'Escape' }))
    win.consumeOne = false; win.consumeTwo = false
    press(frame, '1'); press(frame, '2')
    expect(app.mock.calls.map(([intent]) => intent)).toEqual(['back', 'desk', 'channels'])
  })

  it('exits native fullscreen without forwarding, then sends Reveal Escape through the board chain', async () => {
    reportHtml = `<html><body><div class="reveal">Slides</div><script>
      document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape') {
          document.querySelector('.reveal').classList.toggle('overview');
          e.preventDefault();
        }
      });
    </script></body></html>`
    const frame = await report()
    expect(frame.allowFullscreen).toBe(true)
    const doc = frame.contentDocument!
    let fullscreen: Element | null = doc.documentElement
    Object.defineProperty(doc, 'fullscreenElement', { configurable: true, get: () => fullscreen })
    const exit = vi.fn(() => { fullscreen = null; return Promise.resolve() })
    Object.defineProperty(doc, 'exitFullscreen', { configurable: true, value: exit })

    expect(press(frame, 'Escape').defaultPrevented).toBe(true)
    expect(exit).toHaveBeenCalledOnce()
    expect(app).not.toHaveBeenCalled()
    expect(messages).not.toHaveBeenCalled()
    expect(doc.querySelector('.overview')).toBeNull()
    press(frame, 'Escape')
    expect(app).toHaveBeenCalledExactlyOnceWith('back', expect.objectContaining({ key: 'Escape', target: track }))
    expect(doc.querySelector('.overview')).toBeNull()

    // Native browsers can consume the first key entirely; fullscreenchange
    // alone must not dismiss, or swallow the next independent Escape.
    fullscreen = doc.documentElement
    doc.dispatchEvent(new Event('fullscreenchange'))
    fullscreen = null
    doc.dispatchEvent(new Event('fullscreenchange'))
    expect(app).toHaveBeenCalledOnce()
    press(frame, 'Escape')
    expect(app).toHaveBeenCalledTimes(2)
  })

  it('keeps Reveal overview, overlays and editable Escape local, without toggling overview on held Escape', async () => {
    reportHtml = `<html><body><div class="reveal overview"><input></div><script>
      document.addEventListener('keydown', function(e) {
        if (e.key !== 'Escape' || e.target.tagName === 'INPUT') return;
        var deck = document.querySelector('.reveal');
        var overlay = deck.querySelector('.overlay');
        if (overlay) overlay.remove(); else deck.classList.toggle('overview');
        e.preventDefault();
      });
    </script></body></html>`
    const frame = await report()
    const deck = frame.contentDocument!.querySelector('.reveal')!
    press(frame, 'Escape')
    expect(deck.classList.contains('overview')).toBe(false)
    expect(app).not.toHaveBeenCalled()
    deck.innerHTML += '<div class="overlay">Help</div>'
    press(frame, 'Escape')
    expect(deck.querySelector('.overlay')).toBeNull()
    expect(app).not.toHaveBeenCalled()
    press(frame, 'Escape', {}, 'input')
    press(frame, 'Escape', {}, 'body', false)
    press(frame, 'Escape', { repeat: true })
    expect(app).not.toHaveBeenCalled()
    expect(deck.classList.contains('overview')).toBe(false)
    press(frame, 'Escape')
    expect(app).toHaveBeenCalledExactlyOnceWith('back', expect.objectContaining({ key: 'Escape' }))
  })

  it('leaves editable fields and their descendants alone, including command and alt chords', async () => {
    reportHtml = `<html><head></head><body>
      <input id="input"><textarea id="textarea"></textarea><select id="select"><option>One</option></select>
      <div role="textbox" id="textbox"></div><div contenteditable="true"><span id="editable">Text</span></div>
      <div contenteditable=""><span id="empty-editable">Text</span></div>
      <div contenteditable="false" id="readonly">Report</div>
    </body></html>`
    const frame = await report()
    for (const id of ['input', 'textarea', 'select', 'textbox', 'editable', 'empty-editable']) {
      for (const [key, init] of [['j', {}], ['[', { metaKey: true }], ['ArrowRight', { altKey: true }]] as const) {
        expect(press(frame, key, init, '#' + id).defaultPrevented).toBe(false)
      }
    }
    expect(messages).not.toHaveBeenCalled()
    press(frame, 'ArrowDown', {}, '#readonly')
    expect(app).toHaveBeenCalledExactlyOnceWith('scrollDown', expect.anything())
  })

  it('preserves native control activation and composite navigation while forwarding unrelated reader keys', async () => {
    reportHtml = `<html><head></head><body>
      <button><span id="button">Open</span></button><a href="#" id="link">Link</a>
      <details><summary id="summary">Details</summary></details><div role="checkbox" id="checkbox"></div>
      <div role="slider"><span id="slider">Value</span></div><div role="tablist" id="tabs"></div>
      <audio id="audio" controls></audio><video id="video" controls></video>
    </body></html>`
    const frame = await report()
    for (const id of ['button', 'link', 'summary', 'checkbox']) {
      for (const key of ['Enter', ' ']) expect(press(frame, key, {}, '#' + id).defaultPrevented).toBe(false)
    }
    for (const id of ['slider', 'tabs']) {
      for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']) {
        expect(press(frame, key, {}, '#' + id).defaultPrevented).toBe(false)
      }
    }
    for (const id of ['audio', 'video']) expect(press(frame, 'j', {}, '#' + id).defaultPrevented).toBe(false)
    expect(messages).not.toHaveBeenCalled()
    press(frame, 'h', {}, '#button')
    press(frame, 'ArrowLeft', { altKey: true }, '#slider')
    expect(app.mock.calls.map(([intent]) => intent)).toEqual(['back', 'back'])
  })

  it('ignores executed bridges from receded or parked frames and messages from foreign sources', async () => {
    const first = await report(documents[0])
    const second = await report(documents[1])
    press(first, 'h')
    expect(messages).toHaveBeenCalledOnce()
    expect(app).not.toHaveBeenCalled()
    const data = { protocol: 'shuttle-document', version: 1, type: 'key', payload: { key: 'h' } }
    for (const source of [window, null]) window.dispatchEvent(new MessageEvent('message', { source, data }))
    expect(app).not.toHaveBeenCalled()
    press(second, 'h')
    expect(app).toHaveBeenCalledOnce()
    host.setChannel([documents[1]], documents[1].key)
    press(first, 'j')
    expect(app).toHaveBeenCalledOnce()
    host.parkAll()
    press(second, 'j')
    expect(app).toHaveBeenCalledOnce()
  })

  it('scrolls, caches nested scrollers and saves/restores positions through parent-only commands', async () => {
    const frame = await report()
    const content = frame.contentDocument!
    const main = content.createElement('main')
    main.style.overflowY = 'auto'
    main.style.lineHeight = '20px'
    Object.defineProperties(main, { clientHeight: { value: 200 }, clientWidth: { value: 600 }, scrollHeight: { value: 3000 } })
    main.scrollTo = vi.fn(({ top, left }: ScrollToOptions) => { main.scrollTop = top ?? 0; main.scrollLeft = left ?? 0 }) as HTMLElement['scrollTo']
    main.scrollBy = vi.fn(({ top }: ScrollToOptions) => { main.scrollTop += top ?? 0; main.dispatchEvent(new Event('scroll')) }) as HTMLElement['scrollBy']
    content.body.append(main)
    const walk = vi.spyOn(content, 'querySelectorAll')
    const command = (type: string, payload: Record<string, unknown>, source = frame.contentWindow!.parent) => {
      frame.contentWindow!.dispatchEvent(new MessageEvent('message', { source, data: { protocol: 'shuttle-document', version: 1, type, payload } }))
    }
    command('restore', { x: 2, y: 160 }, window)
    expect(main.scrollTop).toBe(0)
    command('active', { active: true })
    for (const [intent, amount] of [['scrollDown', 60], ['scrollUp', -60], ['halfDown', 100], ['halfUp', -100], ['pageDown', 200], ['pageUp', -200]] as const) {
      command('scroll', { intent, instant: true })
      expect(main.scrollBy).toHaveBeenLastCalledWith({ top: amount, behavior: 'instant' })
    }
    expect(walk.mock.calls.filter(([selector]) => selector === 'body *')).toHaveLength(1)
    command('restore', { x: 2, y: 160 })
    expect(main.scrollTop).toBe(160)
    const key = documents[0].key
    expect(JSON.parse(sessionStorage.getItem('shuttle:workspace:scroll:' + key)!).y).toBe(160)
    host.setChannel([documents[1]], documents[1].key)
    host.setChannel(documents, key)
    expect(host.get(key)!.viewer!.querySelector('iframe')).toBe(frame)
    expect(main.scrollTop).toBe(160)
    main.remove()
    const replacement = content.createElement('main')
    replacement.style.overflowY = 'auto'
    Object.defineProperties(replacement, { clientHeight: { value: 200 }, clientWidth: { value: 600 }, scrollHeight: { value: 3000 } })
    replacement.scrollBy = vi.fn()
    content.body.append(replacement)
    command('scroll', { intent: 'scrollDown', instant: true })
    expect(replacement.scrollBy).toHaveBeenCalledOnce()
  })

  it('preserves an early restore until an asynchronously created nested scroller can hold it', async () => {
    const frame = await report()
    const win = frame.contentWindow!
    const content = frame.contentDocument!
    const command = (type: string, payload: Record<string, unknown>) => win.dispatchEvent(new MessageEvent('message', {
      source: win.parent, data: { protocol: 'shuttle-document', version: 1, type, payload },
    }))
    command('restore', { x: 0, y: 160 })
    command('active', { active: false })
    const key = documents[0].key
    expect(JSON.parse(sessionStorage.getItem('shuttle:workspace:scroll:' + key)!).y).toBe(160)
    const main = content.createElement('main')
    main.style.overflowY = 'auto'
    Object.defineProperties(main, { clientHeight: { value: 200 }, clientWidth: { value: 600 }, scrollHeight: { value: 3000 } })
    main.scrollTo = vi.fn(({ top }: ScrollToOptions) => { main.scrollTop = top ?? 0 }) as HTMLElement['scrollTo']
    main.scrollBy = vi.fn(({ top }: ScrollToOptions) => { main.scrollTop += top ?? 0; main.dispatchEvent(new Event('scroll')) }) as HTMLElement['scrollBy']
    content.body.append(main)
    await new Promise(resolve => win.setTimeout(resolve, 0))
    expect(main.scrollTop).toBe(160)
    command('active', { active: true })
    command('scroll', { intent: 'halfDown', instant: true })
    expect(main.scrollTop).toBe(260)
    expect(JSON.parse(sessionStorage.getItem('shuttle:workspace:scroll:' + key)!).y).toBe(260)
  })

  it('cannot downgrade the media charge with a second child readiness message', async () => {
    reportHtml = '<html><body><audio></audio></body></html>'
    const frame = await report()
    const weight = () => (host as unknown as { frames: Map<string, { weight: number }> }).frames.get(documents[0].key)!.weight
    expect(weight()).toBe(2)
    window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow, data: { protocol: 'shuttle-document', version: 1, type: 'ready', payload: { media: false } },
    }))
    expect(weight()).toBe(2)
  })

  it('pauses embedded media on recede and park, and prepares dynamically inserted external links', async () => {
    const frame = await report()
    const content = frame.contentDocument!
    const media = content.createElement('audio')
    media.pause = vi.fn()
    media.currentTime = .7
    content.body.append(media)
    host.select(documents[1].key)
    expect(media.pause).toHaveBeenCalled()
    host.select(documents[0].key)
    expect(media.currentTime).toBe(.7)
    media.pause = vi.fn()
    host.parkAll()
    expect(media.pause).toHaveBeenCalled()
    const link = content.createElement('a')
    link.href = 'https://example.com/paper'
    content.body.append(link)
    link.addEventListener('click', event => event.preventDefault())
    link.click()
    expect(link.target).toBe('_blank')
    expect(link.rel).toBe('noopener noreferrer')
    const anchor = content.createElement('a')
    anchor.href = '#section'
    content.body.append(anchor)
    anchor.click()
    expect(anchor.target).toBe('')
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin')
  })

  it('resolves report candidates as one batch and rejects unresolved, foreign, and inactive selection intents', async () => {
    reportHtml = '<html><body><code>report-1.html</code><code>missing.html</code><a href="./report-1.html">Next report</a><a href="https://example.com/report-1.html">report-1.html</a><div contenteditable><code>report-1.html</code></div></body></html>'
    const frame = await report()
    const content = frame.contentDocument!
    expect(content.querySelectorAll('.ws-channel-reference')).toHaveLength(2)
    expect(content.querySelector('code')?.parentElement?.title).toBe('report-1.html')
    ;(content.querySelector('code') as HTMLElement).click()
    expect(select).toHaveBeenLastCalledWith(documents[1].key)
    select.mockClear()
    const send = (candidate: string, source: MessageEventSource | null = frame.contentWindow) => window.dispatchEvent(new MessageEvent('message', {
      source, data: { protocol: 'shuttle-document', version: 1, type: 'select', payload: { candidate } },
    }))
    send('missing.html'); send(documents[1].key); send('report-1.html', window); send('report-1.html', null)
    expect(select).not.toHaveBeenCalled()
    host.select(documents[1].key)
    send('report-1.html')
    expect(select).not.toHaveBeenCalled()
    host.select(documents[0].key)
    send('report-1.html')
    expect(select).toHaveBeenCalledExactlyOnceWith(documents[1].key)
    const dynamic = content.createElement('code'); dynamic.textContent = './report-1.html'
    content.body.append(dynamic)
    await vi.waitFor(() => expect(dynamic.parentElement?.className).toBe('ws-channel-reference'))
    expect(messages.mock.calls.some(([message]) => message.type === 'references' && message.payload.candidates.includes('./report-1.html'))).toBe(true)
    host.parkAll(); select.mockClear(); send('report-1.html')
    expect(select).not.toHaveBeenCalled()
  })

  it('keeps rescanning references when the report steps its wall clock backward', async () => {
    reportHtml = '<html><body><code>report-1.html</code></body></html>'
    const frame = await report()
    const content = frame.contentDocument!
    const win = frame.contentWindow as Window & typeof globalThis
    const added = (text: string) => messages.mock.calls.some(([message]) => message.type === 'references' && message.payload.candidates.includes(text))
    const first = content.createElement('code'); first.textContent = './report-1.html'; content.body.append(first)
    await vi.waitFor(() => expect(added('./report-1.html')).toBe(true))
    // NTP, a report stubbing Date, or a test clock: ~19 hours into the past.
    const wall = win.Date.now.bind(win.Date)
    win.Date.now = () => wall() - 7e7
    const second = content.createElement('code'); second.textContent = '../report-1.html'; content.body.append(second)
    await vi.waitFor(() => expect(added('../report-1.html')).toBe(true))
  })

  it('gives document and load-time window click handlers first refusal on channel links', async () => {
    reportHtml = `<html><head><script>
      document.addEventListener('click', event => { if (event.target.id === 'owned') event.preventDefault() });
      window.addEventListener('load', () => window.addEventListener('click', event => { if (event.target.id === 'load-owned') event.preventDefault() }));
    </script></head><body><code id="owned">report-1.html</code><code id="load-owned">report-1.html</code>
      <a href="https://example.com" data-file-path="/report-1.html">report-1.html</a></body></html>`
    const frame = await report()
    const content = frame.contentDocument!
    ;(content.querySelector('#owned') as HTMLElement).click()
    ;(content.querySelector('#load-owned') as HTMLElement).click()
    expect(select).not.toHaveBeenCalled()
    expect(content.querySelector('a[href="https://example.com"]')?.classList.contains('ws-channel-reference')).toBe(false)
  })

  it('runs a document in one frame: the viewer shown holds it, and a hidden one waits until it is shown again', async () => {
    const frames = (viewer: Element | null | undefined): HTMLIFrameElement[] => [...viewer?.querySelectorAll('iframe') ?? []].filter(frame => frame.isConnected)
    const neighbour = (): HTMLElement | null => host.get(documents[1].key)!.viewer
    // A page unfolded in place, as a constitution's view shows it.
    const inline = production.buildFileViewer('', documents[1].path, 'host-a', undefined, undefined, { kind: 'html', fit: true, active: true })
    document.body.append(inline)
    await vi.waitFor(() => expect(frames(inline)).toHaveLength(1))
    // The reader opens beside it with the same page as a hidden neighbour, which waits.
    host.setChannel(documents, documents[0].key)
    await vi.waitFor(() => expect(host.get(documents[0].key)!.viewer?.querySelector('iframe')?.srcdoc ?? '').not.toBe(''))
    await settle()
    expect(neighbour()?.isConnected).toBe(true)
    expect(frames(neighbour())).toHaveLength(0)
    // Full screen: the view beneath is hidden and the reader shows the page.
    production.suspendFileViewer(inline)
    host.select(documents[1].key)
    await vi.waitFor(() => expect(frames(neighbour())).toHaveLength(1))
    expect(frames(inline)).toHaveLength(0)
    // Back: the view takes the page again.
    host.select(documents[0].key)
    production.resumeFileViewer(inline)
    await vi.waitFor(() => expect(frames(inline)).toHaveLength(1))
    expect(frames(neighbour())).toHaveLength(0)
    // Gone from the view, the page is free for the reader's next look.
    production.disposeFileViewer(inline)
    inline.remove()
    host.select(documents[1].key)
    await vi.waitFor(() => expect(frames(neighbour())).toHaveLength(1))
  })

  it('gives a page back to a viewer still shown once the reader that took it lets it go', async () => {
    const frames = (viewer: Element | null | undefined): HTMLIFrameElement[] => [...viewer?.querySelectorAll('iframe') ?? []].filter(frame => frame.isConnected)
    // A page unfolded in a stream that stays shown under the reader.
    const inline = production.buildFileViewer('', documents[1].path, 'host-a', undefined, undefined, { kind: 'html', fit: true, active: true })
    document.body.append(inline)
    await vi.waitFor(() => expect(frames(inline)).toHaveLength(1))
    host.setChannel(documents, documents[1].key)
    await vi.waitFor(() => expect(frames(host.get(documents[1].key)!.viewer)).toHaveLength(1))
    expect(frames(inline)).toHaveLength(0)
    host.parkAll()
    await vi.waitFor(() => expect(frames(inline)).toHaveLength(1))
    expect(frames(host.get(documents[1].key)!.viewer)).toHaveLength(0)
    production.disposeFileViewer(inline)
    inline.remove()
  })

  it('frames a page that declares itself a public page as that page, at its own origin, only while it is shown', async () => {
    const deck = 'https://talks.example.org/deck/'
    reportHtml = `<!doctype html><html><head><title>Deck</title><meta name="shuttle-page" content="${deck}"></head><body><iframe src="${deck}"></iframe></body></html>`
    const frames = (key: string): HTMLIFrameElement[] => [...host.get(key)!.viewer?.querySelectorAll('iframe') ?? []].filter(frame => frame.isConnected)
    host.setChannel(documents, documents[0].key)
    await vi.waitFor(() => expect(frames(documents[0].key)).toHaveLength(1))
    const [frame] = frames(documents[0].key)
    expect(frame.getAttribute('src')).toBe(deck)
    expect(frame.hasAttribute('srcdoc')).toBe(false)
    expect(frame.getAttribute('sandbox')!.split(' ').sort()).toEqual(['allow-downloads', 'allow-forms', 'allow-popups', 'allow-popups-to-escape-sandbox', 'allow-same-origin', 'allow-scripts'])
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(frame.getAttribute('allow')).toBe('fullscreen')
    // The board cannot pause a page it cannot reach: hidden, it runs nowhere.
    expect(frames(documents[1].key)).toHaveLength(0)
    host.select(documents[1].key)
    await vi.waitFor(() => expect(frames(documents[1].key)).toHaveLength(1))
    expect(frames(documents[0].key)).toHaveLength(0)
    host.select(documents[0].key)
    await vi.waitFor(() => expect(frames(documents[0].key).map(each => each.getAttribute('src'))).toEqual([deck]))
    expect(frames(documents[1].key)).toHaveLength(0)
  })

  it('keeps a page that declares the board\'s own host in the served sandbox', async () => {
    reportHtml = '<!doctype html><html><head><meta name="shuttle-page" content="https://workspace.test/"></head><body><p>Here</p></body></html>'
    const frame = await report()
    expect(frame.hasAttribute('src')).toBe(false)
    expect(frame.srcdoc).toContain('<p>Here</p>')
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin')
  })

  it('never applies the HTML transform to PDF, image, or audio viewers', async () => {
    const transformHtml = vi.fn(production.withWorkspaceKeyBridge)
    for (const [path, kind, selector] of [
      ['/report.pdf', 'pdf', '.kbn-fileview-pdf-stage'], ['/figure.png', 'image', 'img'], ['/audio.mp3', undefined, 'audio'],
    ] as const) {
      const viewer = production.buildFileViewer('', path, 'host-a', undefined, undefined, { kind, transformHtml })
      document.body.append(viewer)
      expect(viewer.querySelector(selector)).not.toBeNull()
      expect(viewer.querySelector('script')).toBeNull()
      production.disposeFileViewer(viewer)
      viewer.remove()
    }
    await Promise.resolve()
    expect(transformHtml).not.toHaveBeenCalled()
  })
})
