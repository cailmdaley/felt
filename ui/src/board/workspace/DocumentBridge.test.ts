// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { carryReading, connectDocumentFrame, documentMessage, envelope, forwardDocumentKey, withWorkspaceKeyBridge, type ReadingAnchor } from './DocumentBridge.js'

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks() })

describe('bounded document messages', () => {
  it('caps reference candidates and rejects oversized payloads of every bridge type', () => {
    expect(documentMessage(envelope('references', { candidates: Array(500).fill('a'.repeat(256)) }))).toBe(true)
    expect(documentMessage(envelope('references', { candidates: Array(501).fill('a') }))).toBe(false)
    expect(documentMessage(envelope('references', { candidates: ['a'.repeat(257)] }))).toBe(false)
    expect(documentMessage(envelope('references', { candidates: Array(2) }))).toBe(false)
    for (const type of ['ready', 'media', 'key', 'scroll', 'swipe', 'select', 'play', 'pause', 'restore', 'active', 'references:scan', 'references:resolved', 'references:playback']) {
      expect(documentMessage(envelope(type, { excess: 'x'.repeat(4096) })), type).toBe(false)
    }
    expect(documentMessage(envelope('key', { key: 'x'.repeat(65) }))).toBe(false)
    expect(documentMessage(envelope('select', { candidate: 'x'.repeat(257) }))).toBe(false)
    expect(documentMessage(envelope('unknown', {}))).toBe(false)
    expect(documentMessage(envelope('scroll', { x: 0, y: Infinity }))).toBe(false)
    expect(documentMessage(envelope('restore', { x: 0, y: 2500, clamp: true }))).toBe(true)
    expect(documentMessage(envelope('restore', { x: 0, y: 2500, clamp: 'yes' }))).toBe(false)
    expect(documentMessage(envelope('key', { key: 'ArrowRight', altKey: 'yes' }))).toBe(false)
    expect(documentMessage(envelope('references:resolved', { targets: [{ candidate: 'a', title: 'a'.repeat(257), audio: false }] }))).toBe(false)
  })

  it('carries bounded relative navigation only from its connected frame', () => {
    expect(documentMessage(envelope('navigate', { href: './checks/report.html' }))).toBe(true)
    for (const payload of [{ href: '' }, { href: 1 }, { href: 'a'.repeat(4097) }, { href: './detail.html', owner: 'other-host' }]) {
      expect(documentMessage(envelope('navigate', payload))).toBe(false)
    }
    const frame = document.createElement('iframe'); document.body.append(frame)
    const receive = vi.fn(), bridge = connectDocumentFrame(frame, receive)
    const data = envelope('navigate', { href: './checks/report.html' })
    window.dispatchEvent(new MessageEvent('message', { source: window, data }))
    expect(receive).not.toHaveBeenCalled()
    window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data }))
    expect(receive).toHaveBeenCalledExactlyOnceWith(data)
    bridge.dispose()
  })

  it('carries page swipes as bounded travel and release, never extra fields', () => {
    expect(documentMessage(envelope('swipe', { phase: 'move', dx: -120 }))).toBe(true)
    expect(documentMessage(envelope('swipe', { phase: 'end', dx: -120, velocity: -0.8 }))).toBe(true)
    expect(documentMessage(envelope('swipe', { phase: 'cancel' }))).toBe(true)
    expect(documentMessage(envelope('swipe', { phase: 'move', dx: 9000 }))).toBe(false)
    expect(documentMessage(envelope('swipe', { phase: 'move', dx: NaN }))).toBe(false)
    expect(documentMessage(envelope('swipe', { phase: 'end', dx: 10, velocity: 50 }))).toBe(false)
    expect(documentMessage(envelope('swipe', { phase: 'move', dx: 10, x: 4 }))).toBe(false)
    expect(documentMessage(envelope('swipe', { phase: 'cancel', dx: 0 }))).toBe(false)
    expect(documentMessage(envelope('swipe', { phase: 'start' }))).toBe(false)
  })

  it('accepts no more than four reference batches in any second per frame and disposes its budget', () => {
    const frame = document.createElement('iframe'); document.body.append(frame)
    const receive = vi.fn()
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
    const bridge = connectDocumentFrame(frame, receive)
    const send = () => window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow, data: envelope('references', { candidates: ['report.html'] }),
    }))
    for (let i = 0; i < 20; i++) send()
    expect(receive).toHaveBeenCalledTimes(4)
    now.mockReturnValue(1999); send()
    expect(receive).toHaveBeenCalledTimes(4)
    now.mockReturnValue(2000); send()
    expect(receive).toHaveBeenCalledTimes(5)
    const other = document.createElement('iframe'); document.body.append(other)
    const otherReceive = vi.fn()
    const second = connectDocumentFrame(other, otherReceive)
    window.dispatchEvent(new MessageEvent('message', { source: other.contentWindow, data: envelope('references', { candidates: [] }) }))
    expect(otherReceive).toHaveBeenCalledOnce()
    bridge.dispose(); send()
    expect(receive).toHaveBeenCalledTimes(5)
    second.dispose()
  })

  it('delivers the newest deferred batch when the window reopens and survives a backward clock', () => {
    vi.useFakeTimers()
    try {
      const frame = document.createElement('iframe'); document.body.append(frame)
      const receive = vi.fn()
      const now = vi.spyOn(performance, 'now').mockReturnValue(100_000)
      const bridge = connectDocumentFrame(frame, receive)
      const send = (candidate: string) => window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow, data: envelope('references', { candidates: [candidate] }),
      }))
      for (let i = 0; i < 6; i++) send(`r${i}`)
      expect(receive).toHaveBeenCalledTimes(4)
      now.mockReturnValue(101_000); vi.advanceTimersByTime(1000)
      expect(receive).toHaveBeenCalledTimes(5)
      expect(receive.mock.lastCall![0].payload.candidates).toEqual(['r5'])
      // A clock stepped into the past must not pin the budget's entries in the future.
      for (let i = 0; i < 3; i++) send(`s${i}`)
      now.mockReturnValue(0); send('late')
      expect(receive.mock.lastCall![0].payload.candidates).toEqual(['late'])
      bridge.dispose()
    } finally { vi.useRealTimers() }
  })
})

describe('forwardDocumentKey', () => {
  const heard = (frame?: Element | null, key = 'c'): string[] => {
    const target = document.createElement('div'), keys: string[] = []
    target.addEventListener('keydown', event => keys.push(event.key))
    document.body.append(target)
    forwardDocumentKey(target, { key }, frame)
    target.remove()
    return keys
  }
  it('passes navigation from any document, and the conversation only from the one holding the focus', () => {
    const frame = document.createElement('iframe')
    document.body.append(frame)
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    expect(heard(frame, 'j')).toEqual(['j'])
    expect(heard(frame), 'a report cannot ask for the conversation unfocused').toEqual([])
    expect(heard(undefined)).toEqual([])
    frame.focus()
    expect(document.activeElement).toBe(frame)
    expect(heard(frame)).toEqual(['c'])
    expect(heard(frame, 't'), 'verdicts never pass').toEqual([])
    const chord = (code: string) => {
      const heardChord = vi.fn()
      document.addEventListener('keydown', heardChord)
      forwardDocumentKey(document.body, { key: 'ß', code, metaKey: true, altKey: true }, frame)
      document.removeEventListener('keydown', heardChord)
      return heardChord.mock.calls.length
    }
    expect([chord('KeyS'), chord('KeyT')], 'rest asks for its date; a verdict would act').toEqual([1, 0])
    frame.blur()
    expect(chord('KeyS')).toBe(0)
    frame.remove()
  })
})

describe('carryReading', () => {
  const page: ReadingAnchor[] = [['#c1', 0], ['#c2', 400], ['#c3', 800], ['#c4', 1200]]
  it('keeps the reader beside their passage when the page above it grows or shrinks', () => {
    const grown: ReadingAnchor[] = [['#new', 0], ['#c1', 300], ['#c2', 700], ['#c3', 1100], ['#c4', 1500]]
    expect(carryReading(page, grown, 850)).toBe(1150)
    const hidden: ReadingAnchor[] = [['#c1', 0], ['#c3', 400], ['#c4', 800]]
    expect(carryReading(page, hidden, 850)).toBe(450)
  })
  it('moves to the nearest passage both pages hold when the one read is gone', () => {
    expect(carryReading(page, [['#c1', 0], ['#c2', 400], ['#c4', 900]], 1150)).toBe(850)
  })
  it('passes over a passage whose key repeats, which names no one place', () => {
    const before: ReadingAnchor[] = [['P|Note', 100], ['#c2', 400], ['P|Note', 820]]
    const after: ReadingAnchor[] = [['P|Note', 100], ['P|Note', 300], ['#c2', 600], ['P|Note', 1020]]
    expect(carryReading(before, after, 830)).toBe(1030)
  })
  it('leaves a reader at the top there, and one with nothing in common where they stood', () => {
    expect(carryReading(page, [['#new', 0], ['#c1', 300]], 0)).toBe(0)
    expect(carryReading(page, [['#other', 0]], 850)).toBe(850)
    expect(carryReading([], page, 850)).toBe(850)
  })
  it('accepts a bounded anchors report and refuses a malformed one', () => {
    expect(documentMessage(envelope('anchors'))).toBe(true)
    expect(documentMessage(envelope('anchors', { items: [['#c1', 0], ['P|Text', 40]] }))).toBe(true)
    expect(documentMessage(envelope('anchors', { items: Array(3001).fill(['#c', 0]) }))).toBe(false)
    expect(documentMessage(envelope('anchors', { items: [['#c1']] }))).toBe(false)
    expect(documentMessage(envelope('anchors', { items: [['#c1', 'top']] }))).toBe(false)
  })
})

describe('a framed document', () => {
  it('has its queries kept out of the browser\'s result cache before any of its own scripts run', () => {
    const page = withWorkspaceKeyBridge('<!doctype html><script>first()</script><p>page</p>')
    expect(page.indexOf('data-shuttle-workspace-bridge')).toBeLessThan(page.indexOf('first()'))
    const script = /<script data-shuttle-workspace-bridge>([\s\S]*?)<\/script>/.exec(page)![1]
    const view = document.body.appendChild(document.createElement('iframe')).contentWindow as Window & typeof globalThis
    const asked: string[] = []
    view.Document.prototype.querySelectorAll = function (selectors: string) { asked.push(selectors); return [] as unknown as NodeListOf<Element> }
    try { new view.Function(script)() } catch { /* the rest of the runtime needs a real browser */ }
    asked.length = 0
    view.document.querySelectorAll('p')
    expect(asked).toEqual(['p,p'])
  })
})
