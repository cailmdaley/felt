// The ends of the footpaths out of a place: a name for the few that belong to
// it most, a dot for the rest. Pointed at, an end tells its whole name
// (`NameCard`) and its path is picked out. The rows in the panel say the same,
// so these are for the eye and the finger, and a screen reader skips them.

import type { Point, Rect, Viewport } from './camera.js'
import type { Place } from './framing.js'
import { tableToScreen, type TableView } from './tableCamera.js'

export interface WayMark {
  at: Place
  /** The way there, from its start; empty where there is none. */
  route: readonly Place[]
  name: string
  go(): void
}

interface Shown {
  mark: WayMark
  /** The name, for one of the first few, and the dot. */
  sign: HTMLElement | null
  dot: HTMLElement
  size: [w: number, h: number]
  /** Where it stands on the page, or null while it doesn't. */
  rect: Rect | null
}

/** Ends named without being pointed at. */
const NAMED = 3
/** Side of a dot, px. */
const DOT = 9
/** Room for a finger, px, and for a mouse. */
const TOUCH = 40
const MOUSE = 18

const span = (className: string, text = ''): HTMLElement => Object.assign(document.createElement('span'), { className, textContent: text })
const inside = (r: Rect, b: Rect): boolean => r.x0 >= b.x0 && r.x1 <= b.x1 && r.y0 >= b.y0 && r.y1 <= b.y1
const about = (p: Point, w: number, h = w): Rect => ({ x0: p.x - w / 2, x1: p.x + w / 2, y0: p.y - h / 2, y1: p.y + h / 2 })

export class WayMarks {
  readonly el = document.createElement('div')
  private marks: Shown[] = []

  constructor() {
    this.el.className = 'map-way-marks'
    this.el.setAttribute('aria-hidden', 'true')
  }

  /** Show these; the first come first where there is not room for all. */
  set(marks: readonly WayMark[]): void {
    this.marks = marks.map((mark, i) => ({ mark, sign: i < NAMED ? span('map-way-sign', mark.name) : null, dot: span('map-way-dot'), size: [0, 0], rect: null }))
    this.el.replaceChildren(...this.marks.flatMap(m => (m.sign ? [m.dot, m.sign] : [m.dot])))
  }

  /** Put every mark where its path ends, clear of the room that is `taken`, to which theirs is added. */
  place(view: TableView, vp: Viewport, bounds: Rect, taken: Rect[], hidden: (at: Place) => boolean): void {
    for (const m of this.marks) {
      if (m.sign && !m.size[0]) m.size = [m.sign.offsetWidth, m.sign.offsetHeight]
      const p = tableToScreen(view, vp, m.mark.at, m.mark.at.y)
      const free = (r: Rect): boolean => inside(r, bounds) && !taken.some(t => r.x0 < t.x1 && r.x1 > t.x0 && r.y0 < t.y1 && r.y1 > t.y0)
      const seen = p && !hidden(m.mark.at) ? p : null
      const sign = seen && m.sign ? about(seen, ...m.size) : null
      const named = Boolean(sign && free(sign))
      const dot = seen && !named ? about(seen, DOT) : null
      m.rect = named ? sign : dot && free(dot) ? dot : null
      for (const [el, on] of [[m.sign, named], [m.dot, !named && m.rect]] as const) {
        if (!el) continue
        el.style.visibility = on ? 'visible' : 'hidden'
        if (on) el.style.transform = `translate(${m.rect!.x0.toFixed(1)}px, ${m.rect!.y0.toFixed(1)}px)`
      }
      if (m.rect) taken.push(m.rect)
    }
  }

  /** Which mark is under a finger or a mouse, or -1. */
  at(p: Point, finger: boolean): number {
    const least = finger ? TOUCH : MOUSE
    return this.marks.findIndex(({ rect: r }) => {
      if (!r) return false
      const [w, h] = [Math.max(r.x1 - r.x0, least) / 2, Math.max(r.y1 - r.y0, least) / 2]
      return Math.abs(p.x - (r.x0 + r.x1) / 2) <= w && Math.abs(p.y - (r.y0 + r.y1) / 2) <= h
    })
  }

  get count(): number {
    return this.marks.length
  }
  mark(i: number): WayMark {
    return this.marks[i].mark
  }
  /** What stands there for a mark, for a card to take the place of. */
  signOf(i: number): HTMLElement | null {
    return this.marks[i].sign
  }

  /** Where to tell of a mark: where it stands, else as far along its path as is in view. */
  spot(i: number, view: TableView, vp: Viewport, bounds: Rect): Rect | null {
    const { mark, rect } = this.marks[i]
    if (rect) return rect
    const seen = (at: Place): Rect | null => {
      const p = tableToScreen(view, vp, at, at.y)
      const r = p && about(p, DOT)
      return r && inside(r, bounds) ? r : null
    }
    return seen(mark.at) ?? mark.route.map(seen).reverse().find(Boolean) ?? null
  }
}
