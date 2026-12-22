// A small line of numbers over the map: how fast it draws here, how finely, and whether it rests.
// Software drawing on a build machine cannot say how a phone copes, so this is how a phone says it.
// It is off until asked for, and never asks for a frame itself.
import type { Step } from './pace.js'

export class Readout {
  readonly el = document.createElement('output')
  private readonly frames: number[] = []
  private slowest = 0
  private last = 0
  private shown = -Infinity

  constructor() {
    this.el.className = 'map-readout'
    this.el.setAttribute('aria-label', 'Drawing speed')
  }

  /** Tell it what became of an animation frame, and the size the scene was drawn at. */
  frame(now: number, step: Step, width: number, height: number): void {
    const { frames } = this
    if (step === 'wait') return
    if (step === 'sleep') {
      this.el.textContent = 'Resting. Nothing is being drawn.'
      this.last = this.slowest = 0
      this.shown = -Infinity
      frames.length = 0
      return
    }
    if (step === 'move' && this.last) this.slowest = Math.max(this.slowest, now - this.last)
    this.last = step === 'move' ? now : 0
    frames.push(now)
    while (frames[0]! <= now - 1000) frames.shift()
    if (now - this.shown < 500) return
    this.shown = now
    const size = `${Math.round(width)} × ${Math.round(height)}`
    this.el.textContent =
      step === 'move'
        ? `${frames.length} frames a second, slowest ${Math.round(this.slowest)} ms, ${size}`
        : `Settling, ${frames.length} frames a second, ${size}`
    this.slowest = 0
  }
}
