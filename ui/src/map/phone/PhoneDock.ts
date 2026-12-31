// The phone's controls: a bar under the thumb (Search, what asks for you, what
// is working, names, lenses), markers on the map's edge that point to threads
// asking off screen, and a Next tab on an open sheet that walks on. The page
// owns the state; the dock draws it and reports presses.

import { sign, type SignName } from '../signs.js'
import type { Beacon } from './beacons.js'

export type WalkState = 'ask' | 'working' | 'review'

export interface DockHooks {
  onSearch(): void
  /** Go to the next thread in this state. */
  onWalk(state: WalkState): void
  onNames(show: boolean): void
  /** Show or hide the lens row above the bar. */
  onLenses(show: boolean): void
  /** An edge marker was pressed; the nearest thread it stands for comes first. */
  onBeacon(ids: string[]): void
}

function dockButton(className: string, icon: SignName, word: string): HTMLButtonElement {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = `map-dock-btn ${className}`
  const w = document.createElement('span')
  w.className = 'map-dock-word'
  w.textContent = word
  el.append(sign(icon), w)
  return el
}

export class PhoneDock {
  readonly bar = document.createElement('nav')
  readonly edge = document.createElement('div')
  readonly next = document.createElement('button')
  private readonly search = dockButton('map-search-btn', 'find', 'Search')
  private readonly ask = dockButton('map-dock-ask', 'asking', 'Asking')
  private readonly working = dockButton('map-dock-working', 'working', 'Working')
  private readonly names = dockButton('map-dock-names', 'names', 'Names')
  private readonly lenses = dockButton('map-dock-lenses', 'key', 'Lenses')
  private readonly pool: HTMLButtonElement[] = []
  private readonly hooks: DockHooks
  private beacons: Beacon[] = []
  private walking: WalkState | null = null

  constructor(hooks: DockHooks) {
    this.hooks = hooks
    this.bar.className = 'map-dock'
    this.bar.setAttribute('aria-label', 'Map')
    this.edge.className = 'map-beacons'
    this.next.type = 'button'
    this.next.className = 'map-next'
    this.next.hidden = true
    this.next.onclick = () => {
      if (this.walking) this.hooks.onWalk(this.walking)
    }
    this.search.onclick = () => this.hooks.onSearch()
    this.ask.onclick = () => this.hooks.onWalk('ask')
    this.working.onclick = () => this.hooks.onWalk('working')
    this.names.onclick = () => this.hooks.onNames(this.names.getAttribute('aria-pressed') !== 'true')
    this.lenses.onclick = () => this.hooks.onLenses(this.lenses.getAttribute('aria-pressed') !== 'true')
    this.bar.append(this.search, this.ask, this.working, this.names, this.lenses)
    this.setAny({ ask: false, working: false })
    this.setNames(false)
    this.setLenses(false, false)
  }

  /** Which walks lead anywhere: a button with no thread to go to is dimmed. */
  setAny(any: Record<'ask' | 'working', boolean>): void {
    for (const [state, b] of [['ask', this.ask], ['working', this.working]] as const) {
      b.classList.toggle('none', !any[state])
      const what = state === 'ask' ? 'asking for you' : 'working'
      b.setAttribute('aria-label', any[state] ? `Go to the next thread ${what}` : `No thread is ${what}`)
    }
  }

  setNames(show: boolean): void {
    this.names.setAttribute('aria-pressed', String(show))
  }

  /** `open`: the lens row shows. `held`: a lens is on, so the map is not showing everything alike. */
  setLenses(open: boolean, held: boolean): void {
    this.lenses.setAttribute('aria-pressed', String(open))
    this.lenses.classList.toggle('held', held)
  }

  /** The tab that walks on from the thread in the sheet or an active lens; null hides it. */
  setNext(walk: { state: WalkState; seen: number; total: number } | null): void {
    this.walking = walk?.state ?? null
    this.next.hidden = !walk
    if (walk) {
      const label = walk.state === 'ask' ? 'asking' : walk.state === 'working' ? 'working' : 'review'
      this.next.textContent = walk.seen > 0 ? `Next ${label} · ${walk.seen} of ${walk.total}` : `Next ${label} · ${walk.total}`
    }
  }

  setBeacons(beacons: Beacon[]): void {
    this.beacons = beacons
    while (this.pool.length < beacons.length) {
      const i = this.pool.length
      const el = document.createElement('button')
      el.type = 'button'
      el.className = 'map-beacon'
      const arrow = document.createElement('span')
      arrow.className = 'map-beacon-arrow'
      arrow.setAttribute('aria-hidden', 'true')
      const count = document.createElement('span')
      count.className = 'map-beacon-count'
      el.append(arrow, sign('asking'), count)
      el.onclick = () => this.hooks.onBeacon(this.beacons[i]?.ids ?? [])
      this.pool.push(el)
      this.edge.append(el)
    }
    this.pool.forEach((el, i) => {
      const b = beacons[i]
      el.hidden = !b
      if (!b) return
      el.style.transform = `translate(${b.p.x.toFixed(1)}px, ${b.p.y.toFixed(1)}px)`
      ;(el.firstElementChild as HTMLElement).style.transform = `rotate(${b.angle.toFixed(3)}rad)`
      el.classList.toggle('one', b.ids.length === 1)
      el.lastElementChild!.textContent = String(b.ids.length)
      el.setAttribute('aria-label', b.ids.length === 1 ? 'A thread this way asks for you' : `${b.ids.length} threads this way ask for you`)
    })
  }
}
