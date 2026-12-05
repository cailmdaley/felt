// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  FLICK,
  PANEL_MAP_MIN,
  PANEL_MAX_FRACTION,
  PANEL_MIN,
  PANEL_WIDTH_KEY,
  PEEK_MIN,
  SelectionSurface,
  clampPanelWidth,
  settleDetent,
  type Detent,
} from './SelectionSurface.js'

const opts = { seed: 20261205, numRuns: 200 }
const order: Detent[] = ['closed', 'peek', 'full']
const sheet = fc
  .record({ peek: fc.integer({ min: PEEK_MIN, max: 400 }), extra: fc.integer({ min: 40, max: 700 }) })
  .map(({ peek, extra }) => ({ peek, full: peek + extra }))
const from = fc.constantFrom<Detent>('closed', 'peek', 'full')

describe('settleDetent', () => {
  it('always settles on a detent', () => {
    fc.assert(
      fc.property(sheet, fc.double({ min: -100, max: 2000, noNaN: true }), fc.double({ min: -5, max: 5, noNaN: true }), from, (s, h, v, f) => {
        expect(order).toContain(settleDetent(h, v, s.peek, s.full, f))
      }),
      opts,
    )
  })

  it('is monotone in the release height when the release is still', () => {
    fc.assert(
      fc.property(sheet, fc.double({ min: 0, max: 1200, noNaN: true }), fc.double({ min: 0, max: 1200, noNaN: true }), from, (s, a, b, f) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a]
        expect(order.indexOf(settleDetent(lo, 0, s.peek, s.full, f))).toBeLessThanOrEqual(order.indexOf(settleDetent(hi, 0, s.peek, s.full, f)))
      }),
      opts,
    )
  })

  it('a flick up from peek reaches full, and a flick down from peek closes, wherever it was let go', () => {
    fc.assert(
      fc.property(sheet, fc.double({ min: 0, max: 1200, noNaN: true }), fc.double({ min: FLICK + 0.01, max: 5, noNaN: true }), (s, h, v) => {
        expect(settleDetent(h, v, s.peek, s.full, 'peek')).toBe('full')
        expect(settleDetent(h, -v, s.peek, s.full, 'peek')).toBe('closed')
        expect(settleDetent(h, -v, s.peek, s.full, 'full')).toBe('peek')
      }),
      opts,
    )
  })

  it('a slow drag to near a detent rests there', () => {
    expect(settleDetent(300, 0.1, 200, 760, 'peek')).toBe('peek')
    expect(settleDetent(620, 0.1, 200, 760, 'peek')).toBe('full')
    expect(settleDetent(60, -0.1, 200, 760, 'peek')).toBe('closed')
  })
})

describe('SelectionSurface across the breakpoint', () => {
  it('a peeking sheet widened past 900 px is a whole-height panel, and a sheet again when narrowed', () => {
    const surface = new SelectionSurface({ onClose() {}, onSettle() {}, onCover() {} })
    surface.resize(720, 900)
    surface.open('peek')
    expect(surface.el.style.height).toBe(`${PEEK_MIN}px`)
    surface.resize(1440, 900)
    expect(surface.detent).toBe('full')
    expect(surface.el.style.height).toBe('')
    surface.resize(720, 900)
    expect(surface.detent).toBe('peek')
    expect(surface.el.style.height).toBe(`${PEEK_MIN}px`)
  })

  it('a sheet closed on a narrow map opens as a whole-height panel on a wide one', () => {
    const surface = new SelectionSurface({ onClose() {}, onSettle() {}, onCover() {} })
    surface.resize(720, 900)
    surface.open('peek')
    surface.close()
    surface.resize(1440, 900)
    surface.open()
    expect(surface.el.style.height).toBe('')
  })
})

describe('resizable desktop panel', () => {
  let store: Map<string, string>

  beforeEach(() => {
    store = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('clampPanelWidth stays within min/max bounds and is monotone', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 900, max: 3000 }),
        fc.double({ min: -500, max: 4000, noNaN: true }),
        fc.double({ min: -500, max: 4000, noNaN: true }),
        (vw, a, b) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a]
          const cLo = clampPanelWidth(lo, vw)
          const cHi = clampPanelWidth(hi, vw)
          expect(cLo).toBeGreaterThanOrEqual(PANEL_MIN)
          expect(cHi).toBeLessThanOrEqual(vw - PANEL_MAP_MIN)
          expect(cHi).toBeLessThanOrEqual(Math.round(vw * PANEL_MAX_FRACTION))
          expect(cLo).toBeLessThanOrEqual(cHi)
        },
      ),
      opts,
    )
  })

  it('drags the panel edge wider, clamps, remembers width in localStorage, and leaves the phone sheet untouched', () => {
    const onCover = vi.fn()
    const onSettle = vi.fn()
    const surface = new SelectionSurface({ onClose() {}, onSettle, onCover })
    surface.resize(1440, 900)
    surface.open()
    onSettle.mockClear()
    onCover.mockClear()

    const edge = surface.el.querySelector<HTMLElement>('.ms-edge')!
    const pointer = (type: string, clientX: number): MouseEvent => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })
      Object.defineProperty(ev, 'pointerId', { value: 1 })
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' })
      return ev
    }

    // Default initial width at 1440px is 32% = 461px; drag 220px left -> 681px.
    edge.dispatchEvent(pointer('pointerdown', 979))
    expect(surface.dragging).toBe(true)
    expect(surface.el.classList.contains('resizing')).toBe(true)

    edge.dispatchEvent(pointer('pointermove', 759))
    expect(surface.el.style.width).toBe('681px')
    expect(surface.cover()).toEqual({ bottom: 0, right: 681 })
    expect(onCover).toHaveBeenCalledTimes(1)

    // Drag way past the left edge -> clamped to max (75% of 1440 = 1080px).
    edge.dispatchEvent(pointer('pointermove', 0))
    expect(surface.el.style.width).toBe('1080px')

    // Drag back to 760px and release -> persisted and settled.
    edge.dispatchEvent(pointer('pointermove', 680))
    edge.dispatchEvent(pointer('pointerup', 680))
    expect(surface.dragging).toBe(false)
    expect(surface.el.classList.contains('resizing')).toBe(false)
    expect(store.get(PANEL_WIDTH_KEY)).toBe('760')
    expect(onSettle).toHaveBeenCalledTimes(1)

    // A fresh surface restores the remembered width on desktop, and drops inline width on phone.
    const restored = new SelectionSurface({ onClose() {}, onSettle() {}, onCover() {} })
    restored.resize(1440, 900)
    restored.open()
    expect(restored.el.style.width).toBe('760px')
    expect(restored.cover()).toEqual({ bottom: 0, right: 760 })

    restored.resize(390, 844)
    expect(restored.el.style.width).toBe('')
    expect(restored.cover().right).toBe(0)

    // Smaller desktop viewport clamps rendered width without overwriting stored preference.
    restored.resize(900, 900)
    expect(restored.el.style.width).toBe('640px')
    expect(store.get(PANEL_WIDTH_KEY)).toBe('760')
    restored.resize(1440, 900)
    expect(restored.el.style.width).toBe('760px')
  })

  it('reverts width without persisting when an edge drag is cancelled', () => {
    const onCover = vi.fn()
    const onSettle = vi.fn()
    const surface = new SelectionSurface({ onClose() {}, onSettle, onCover })
    surface.resize(1440, 900)
    surface.open()
    onSettle.mockClear()
    onCover.mockClear()

    const edge = surface.el.querySelector<HTMLElement>('.ms-edge')!
    const pointer = (type: string, clientX: number): MouseEvent => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })
      Object.defineProperty(ev, 'pointerId', { value: 2 })
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' })
      return ev
    }

    edge.dispatchEvent(pointer('pointerdown', 979))
    edge.dispatchEvent(pointer('pointermove', 680))
    expect(surface.el.style.width).toBe('760px')
    edge.dispatchEvent(pointer('pointercancel', 680))
    expect(surface.dragging).toBe(false)
    expect(surface.el.classList.contains('resizing')).toBe(false)
    expect(surface.el.style.width).toBe('')
    expect(store.has(PANEL_WIDTH_KEY)).toBe(false)
    expect(onSettle).not.toHaveBeenCalled()
  })
})
