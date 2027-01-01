// The card of what is pointed at: the places it lies in as steps down to its
// name, the name whole, what it is, and what its worker is thinking. It stands in place of the name on the
// map, with its own on the same spot.

import type { Point, Rect } from './camera.js'
import type { ThinkingNote } from './work.js'

/** What a card tells. */
export interface Told {
  name: string
  /** The places it lies in, from the largest down. */
  places: readonly string[]
  /** What it is, in a few words. */
  about: string
  /** What its worker says it is working out, and what it is least sure of. */
  thinking?: ThinkingNote | null
}

/** Room kept to the edge of the map, px. */
const EDGE = 8
/** How far above a finger, clear of it. */
const FINGER_PX = 48

const line = (className: string, text: string, step = 0): HTMLElement => {
  const el = Object.assign(document.createElement('span'), { className, textContent: text })
  if (step) el.style.setProperty('--step', `${step}`)
  return el
}

/** Structured block for what a worker is working on, its age, and what it is least sure of. */
export function renderThinking(note: ThinkingNote): HTMLElement {
  const block = document.createElement('div')
  block.className = 'map-thought'

  const head = document.createElement('div')
  head.className = 'map-thought-head'
  head.append(line('map-thought-kicker', 'Working on'), line('map-thought-age', note.age))

  const body = Object.assign(document.createElement('p'), { className: 'map-thought-body', textContent: note.text })
  block.append(head, body)

  if (note.unsure) {
    const unsure = document.createElement('div')
    unsure.className = 'map-thought-unsure'
    unsure.append(
      line('map-thought-kicker', 'Least sure of'),
      Object.assign(document.createElement('p'), { className: 'map-thought-body', textContent: note.unsure }),
    )
    block.append(unsure)
  }

  return block
}

export class NameCard {
  readonly el = document.createElement('div')
  private name = document.createElement('strong')
  private stoodFor: HTMLElement | null = null

  constructor() {
    this.el.className = 'map-tooltip'
    this.el.setAttribute('role', 'tooltip')
  }

  get open(): boolean {
    return this.el.style.display === 'block'
  }

  /** Tell it over `rect`, where `label` shows its name, inside `bounds`; above the finger that asks, if one does. */
  over(rect: Rect, bounds: Rect, told: Told, label: HTMLElement | null = null, finger: Point | null = null): void {
    const [w, h] = this.fill(told, bounds, label)
    const x = finger ? finger.x : (rect.x0 + rect.x1) / 2
    const y = finger ? finger.y - FINGER_PX - h : (rect.y0 + rect.y1) / 2 - this.name.offsetTop - this.name.offsetHeight / 2
    this.put(x - w / 2, y, w, h, bounds)
  }

  /** Tell it beside a mouse at `p`, or above a finger there. */
  beside(p: Point, bounds: Rect, told: Told, finger: boolean): void {
    const [w, h] = this.fill(told, bounds, null)
    if (finger) this.put(p.x - w / 2, p.y - FINGER_PX - h, w, h, bounds)
    else this.put(p.x + 16, p.y + 14 + h > bounds.y1 - EDGE ? p.y - 14 - h : p.y + 14, w, h, bounds)
  }

  hide(): void {
    if (!this.open) return
    this.el.style.display = 'none'
    this.stand(null)
  }

  private fill({ name, places, about, thinking }: Told, bounds: Rect, label: HTMLElement | null): [number, number] {
    this.name = Object.assign(document.createElement('strong'), { className: 'step', textContent: name })
    this.name.style.setProperty('--step', `${places.length}`)
    this.el.replaceChildren(...places.map((place, i) => line('step', place, i)), this.name)
    if (about) this.el.append(line('about', about, places.length))
    if (thinking) this.el.append(renderThinking(thinking))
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
