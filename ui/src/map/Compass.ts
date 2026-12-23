// The compass: it points north. A press brings the map back to facing north from
// its usual slope, and a drag from it turns and tilts the map with one hand.

import { rose } from './signs.js'
import type { TableView } from './tableCamera.js'

/** A press that moves less than this, px, is a press. */
const SLOP = 5

export interface CompassHooks {
  onPress(): void
  /** The hand on it went `dx`, `dy` px since it was last told of, at `t`. */
  onDrag(dx: number, dy: number, t: number): void
}

export class Compass {
  readonly el = document.createElement('button')
  private readonly rose = rose()
  private readonly always: boolean

  /** `always`: it stays while the map faces north too. */
  constructor(hooks: CompassHooks, always = false) {
    this.always = always
    this.el.type = 'button'
    this.el.className = 'map-compass'
    this.el.hidden = !always
    this.el.setAttribute('aria-label', 'Face north')
    this.el.title = 'Drag to turn or tilt the map. Press to face north.'
    this.el.append(this.rose)

    let from: { id: number; x: number; y: number } | null = null
    let dragged = false
    this.el.addEventListener('pointerdown', e => {
      if (from || e.button !== 0) return
      from = { id: e.pointerId, x: e.clientX, y: e.clientY }
      dragged = false
      this.el.setPointerCapture?.(e.pointerId)
    })
    this.el.addEventListener('pointermove', e => {
      if (e.pointerId !== from?.id) return
      const [dx, dy] = [e.clientX - from.x, e.clientY - from.y]
      if (!dragged && Math.hypot(dx, dy) < SLOP) return
      dragged = true
      from.x = e.clientX
      from.y = e.clientY
      hooks.onDrag(dx, dy, e.timeStamp)
    })
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      this.el.addEventListener(type, e => {
        if (e.pointerId === from?.id) from = null
      })
    }
    this.el.onclick = e => {
      // The click that ends a drag; one from the keyboard follows no press.
      if (dragged && e.detail !== 0) return
      hooks.onPress()
    }
  }

  /** Point north for a map seen this way. Returns whether the compass came or went. */
  show({ turn, tilt }: Pick<TableView, 'turn' | 'tilt'>): boolean {
    const was = this.el.hidden
    this.el.hidden = !this.always && turn === 0 && tilt === 0
    this.rose.style.transform = `rotate(${(-turn).toFixed(3)}rad)`
    return this.el.hidden !== was
  }
}
