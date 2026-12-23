// The compass: it comes up once the map is turned or leaned, points north, and
// a press brings the map back to facing north from its usual slope.

import type { TableView } from './tableCamera.js'

const NEEDLE =
  '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path class="map-compass-n" d="M12 2 16 12H8Z"/><path class="map-compass-s" d="M12 22 8 12h8Z"/></svg>'

export class Compass {
  readonly el = document.createElement('button')
  private readonly needle: HTMLElement

  constructor(onPress: () => void) {
    this.el.type = 'button'
    this.el.className = 'map-compass'
    this.el.hidden = true
    this.el.setAttribute('aria-label', 'Face north')
    this.el.title = 'Face north'
    this.el.innerHTML = NEEDLE
    this.needle = this.el.firstElementChild as HTMLElement
    this.el.onclick = onPress
  }

  /** Point north for a map seen this way. Returns whether the compass came or went. */
  show({ turn, tilt }: Pick<TableView, 'turn' | 'tilt'>): boolean {
    const was = this.el.hidden
    this.el.hidden = turn === 0 && tilt === 0
    this.needle.style.transform = `rotate(${(-turn).toFixed(3)}rad)`
    return this.el.hidden !== was
  }
}
