// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { FLICK, PEEK_MIN, SelectionSurface, settleDetent, type Detent } from './SelectionSurface.js'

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
