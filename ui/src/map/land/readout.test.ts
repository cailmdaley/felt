// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Readout } from './readout'

describe('the drawing readout', () => {
  it('says how fast the map draws, and when it stops', () => {
    const r = new Readout()
    for (let t = 1000; t < 3000; t += 20) r.frame(t, 'move', 456, 987)
    expect(r.el.textContent).toBe('50 frames a second, slowest 20 ms, 456 × 987')
    r.frame(3020, 'rest', 780, 1688)
    r.frame(3040, 'sleep', 780, 1688)
    expect(r.el.textContent).toBe('Resting. Nothing is being drawn.')
  })
})
