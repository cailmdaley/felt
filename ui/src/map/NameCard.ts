// The whole name of what is pointed at, on as many lines as it takes. It stands
// where the name on the map or in the panel stands cut short, in place of it.

import type { Point, Rect } from './camera.js'

/** Room kept to the edge of the map, px. */
const EDGE = 8
/** How far above a finger, clear of it. */
const FINGER_PX = 48
/** The card's padding, as `.map-tooltip` has it. */
const PAD_X = 11
const PAD_Y = 6

export class NameCard {
  readonly el = document.createElement('div')
  private readonly name = document.createElement('strong')
  private readonly sub = document.createElement('small')
  private stoodFor: HTMLElement | null = null

  private readonly inRow: boolean

  /** A card `inRow` begins where the name begins; one on the map stands on the middle of it. */
  constructor(inRow = false) {
    this.inRow = inRow
    this.el.className = inRow ? 'map-tooltip row' : 'map-tooltip'
    this.el.setAttribute('role', 'tooltip')
    this.el.append(this.name, this.sub)
  }

  get open(): boolean {
    return this.el.style.display === 'block'
  }

  /** Tell `name` over `rect`, where `label` shows it cut short, inside `bounds`; above the finger that asks, if one does. */
  over(rect: Rect, bounds: Rect, name: string, sub = '', label: HTMLElement | null = null, finger: Point | null = null): void {
    const [w, h] = this.fill(name, sub, bounds, label)
    const x = this.inRow ? rect.x0 - PAD_X + w / 2 : finger ? finger.x : (rect.x0 + rect.x1) / 2
    const y = finger ? Math.min(rect.y0 + h, finger.y - FINGER_PX) - h : this.inRow ? rect.y0 - PAD_Y : (rect.y0 + rect.y1) / 2 - Math.min(h, 34) / 2
    this.put(x - w / 2, y, w, h, bounds)
  }

  /** Tell it beside a mouse at `p`, or above a finger there. */
  beside(p: Point, bounds: Rect, name: string, sub: string, finger: boolean): void {
    const [w, h] = this.fill(name, sub, bounds, null)
    if (finger) this.put(p.x - w / 2, p.y - FINGER_PX - h, w, h, bounds)
    else this.put(p.x + 16, p.y + 14 + h > bounds.y1 - EDGE ? p.y - 14 - h : p.y + 14, w, h, bounds)
  }

  hide(): void {
    if (!this.open) return
    this.el.style.display = 'none'
    this.stand(null)
  }

  private fill(name: string, sub: string, bounds: Rect, label: HTMLElement | null): [number, number] {
    this.name.textContent = name
    this.sub.textContent = sub
    this.sub.hidden = !sub
    this.stand(label)
    Object.assign(this.el.style, { display: 'block', left: '0', top: '0', maxWidth: `${Math.max(0, bounds.x1 - bounds.x0 - 2 * EDGE)}px` })
    return [this.el.offsetWidth, this.el.offsetHeight]
  }
  private put(x: number, y: number, w: number, h: number, b: Rect): void {
    this.el.style.left = `${Math.max(b.x0 + EDGE, Math.min(x, b.x1 - w - EDGE))}px`
    this.el.style.top = `${Math.max(b.y0 + EDGE, Math.min(y, b.y1 - h - EDGE))}px`
  }
  /** The name it stands for goes while the card is up. */
  private stand(label: HTMLElement | null): void {
    if (label === this.stoodFor) return
    this.stoodFor?.classList.remove('told')
    label?.classList.add('told')
    this.stoodFor = label
  }
}
