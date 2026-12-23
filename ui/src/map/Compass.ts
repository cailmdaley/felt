// The compass: it comes up once the map is turned or leaned, points north, and
// a press brings the map back to facing north from its usual slope.

import { rose } from './signs.js'
import type { TableView } from './tableCamera.js'

export class Compass {
  readonly el = document.createElement('button')
  private readonly rose = rose()

  constructor(onPress: () => void) {
    this.el.type = 'button'
    this.el.className = 'map-compass'
    this.el.hidden = true
    this.el.setAttribute('aria-label', 'Face north')
    this.el.title = 'Face north'
    this.el.append(this.rose)
    this.el.onclick = onPress
  }

  /** Point north for a map seen this way. Returns whether the compass came or went. */
  show({ turn, tilt }: Pick<TableView, 'turn' | 'tilt'>): boolean {
    const was = this.el.hidden
    this.el.hidden = turn === 0 && tilt === 0
    this.rose.style.transform = `rotate(${(-turn).toFixed(3)}rad)`
    return this.el.hidden !== was
  }
}
