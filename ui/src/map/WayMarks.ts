// The ends of the ways on the ground: a number for each attempt on a question,
// a name for each village a footpath leads to, on a signpost where the path
// leaves the view if the village lies beyond it. The rows in the panel say the
// same, so these are for the eye and the finger, and a screen reader skips them.

import type { Point, Rect, Viewport } from './camera.js'
import type { Place } from './framing.js'
import { tableToScreen, type TableView } from './tableCamera.js'

export interface WayMark {
  at: Place
  /** The way there, for a mark that may stand anywhere along it. */
  route?: readonly Place[]
  text: string
  /** `yes`, `partly` or `no` for an attempt, `way` for a village. */
  tone: string
  /** What it is, to be told under a mouse or a still finger. */
  title: string
  sub: string
  go(): void
}

interface Shown {
  mark: WayMark
  el: HTMLElement
  w: number
  h: number
  /** Where it stands on the page, or null while it doesn't. */
  rect: Rect | null
}

/** Room round a mark for a finger, px. */
const TOUCH = 10

export class WayMarks {
  readonly el = document.createElement('div')
  private marks: Shown[] = []

  constructor() {
    this.el.className = 'map-way-marks'
    this.el.setAttribute('aria-hidden', 'true')
  }

  /** Show these, the first before the others where there is no room for all. */
  set(marks: readonly WayMark[]): void {
    this.marks = marks.map(mark => {
      const el = document.createElement('span')
      el.className = `map-way-mark ${mark.tone}`
      el.textContent = mark.text
      return { mark, el, w: 0, h: 0, rect: null }
    })
    this.el.replaceChildren(...this.marks.map(m => m.el))
  }

  /** Whether these are signposts, which give way to the names on the map; numbers come before them. */
  get yielding(): boolean {
    return this.marks[0]?.mark.tone === 'way'
  }

  /** Put every mark where its way ends, clear of the room that is `taken`, to which theirs is added. */
  place(view: TableView, vp: Viewport, bounds: Rect, taken: Rect[], hidden: (at: Place) => boolean): void {
    for (const m of this.marks) {
      m.w ||= m.el.offsetWidth
      m.h ||= m.el.offsetHeight
      const boxAt = (at: Place, down = 0): Rect | null => {
        const p = tableToScreen(view, vp, at, at.y)
        if (!p) return null
        const rect = { x0: p.x - m.w / 2, x1: p.x + m.w / 2, y0: p.y + down - m.h / 2, y1: p.y + down + m.h / 2 }
        return rect.x0 >= bounds.x0 && rect.x1 <= bounds.x1 && rect.y0 >= bounds.y0 && rect.y1 <= bounds.y1 ? rect : null
      }
      const free = (r: Rect | null): Rect | null =>
        r && !taken.some(t => r.x0 < t.x1 && r.x1 > t.x0 && r.y0 < t.y1 && r.y1 > t.y0) ? r : null
      m.rect = hidden(m.mark.at) ? null : free(boxAt(m.mark.at))
      if (!m.rect && m.mark.route?.length && boxAt(m.mark.route[0])) {
        // As far along as the way can be followed from its start; ways that leave together stack their signs.
        // One whose end is in view has a name standing there, or another sign.
        const gone = m.mark.route.findIndex(at => !boxAt(at))
        if (gone > 1) for (const n of [0, 1, -1, 2, -2, 3, -3]) if ((m.rect ??= free(boxAt(m.mark.route[gone - 1], n * (m.h + 2))))) break
      }
      m.el.style.visibility = m.rect ? 'visible' : 'hidden'
      if (!m.rect) continue
      taken.push(m.rect)
      m.el.style.transform = `translate(${m.rect.x0.toFixed(1)}px, ${m.rect.y0.toFixed(1)}px)`
    }
  }

  /** The mark under a finger or a mouse. */
  at(p: Point, finger: boolean): WayMark | null {
    const room = finger ? TOUCH : 2
    return this.marks.find(({ rect: r }) => r && p.x >= r.x0 - room && p.x <= r.x1 + room && p.y >= r.y0 - room && p.y <= r.y1 + room)?.mark ?? null
  }
}
