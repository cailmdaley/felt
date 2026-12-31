// The Fleet Map's chrome, lettered straight on the map: the place at its centre
// as a title with the way there above it, Search, Now and an options popover
// (lighting, labels, hosts, shortcuts), and the lenses as the map's key along
// the bottom. The page owns the state; the HUD draws it and reports
// interactions.

import '@ui-sdk/web/popover'
import '@ui-sdk/web/segmented-control'
import '@ui-sdk/web/toggle'
import '@ui-sdk/web/toolbar'
import '@ui-sdk/web/tooltip'
import { sign, type SignName } from './signs.js'
import type { LensState, LightingMode } from './types.js'

export interface HudHooks {
  /** A breadcrumb was tapped: 0 is the world, then each place below it. */
  onCrumb(depth: number): void
  onSearch(): void
  /** What needs the human and what is running. */
  onNow(): void
  onLighting(mode: LightingMode): void
  /** Show or hide region and fiber names on the map. */
  onNames(show: boolean): void
  /** Show or hide how fast the map draws. */
  onSpeed(show: boolean): void
  /** Open the guide: the keyboard's shortcuts, or under a finger the ways to move the map. */
  onShortcuts(): void
  /** A lens chip or host was tapped: hold it, or let it go when it was held. */
  onHold(lens: LensState): void
  /** The options popover opened or closed. */
  onMenuChange(): void
}

export interface ChipCounts {
  working: number
  ask: number
  review: number
}

/** Letters of a place's name that fit across a phone at the title's size. */
const LONG_NAME = 16

/** A lens's identity: a search for "working" is not the Working chip. */
export const lensKey = (lens: LensState | null): string => (lens ? `${lens.type}:${lens.value}` : '')

interface LensEntry {
  toggle: HTMLElementTagNameMap['ui-toggle']
  button: HTMLButtonElement
  count?: HTMLSpanElement
}

function withTooltip(
  child: HTMLElement,
  text: string,
  side: 'top' | 'bottom' = 'bottom',
  align: 'center' | 'end' = 'end',
): HTMLElementTagNameMap['ui-tooltip'] {
  const tip = document.createElement('ui-tooltip')
  tip.setAttribute('type', 'description')
  const trigger = document.createElement('ui-tooltip-trigger')
  trigger.append(child)
  const content = document.createElement('ui-tooltip-content')
  content.className = 'map-tip'
  content.setAttribute('side', side)
  content.setAttribute('align', align)
  content.setAttribute('side-offset', '8')
  content.textContent = text
  tip.append(trigger, content)
  return tip
}

export class MapHud {
  /** The top: the place's title at the left, Search, Now and the options at the right. */
  readonly top = document.createElement('nav')
  /** The lens toolbar along the bottom. */
  readonly chips = document.createElement('ui-toolbar')
  /** The options popover content, for label avoidance measurement. */
  readonly menu = document.createElement('ui-popover-content')
  readonly crumbs = document.createElement('div')
  private readonly nowBtn = document.createElement('button')
  private readonly nowDot = document.createElement('i')
  private readonly searchBtn = document.createElement('button')
  private readonly popover = document.createElement('ui-popover')
  private readonly menuBtn = document.createElement('button')
  private readonly lightingControl = document.createElement('ui-segmented-control')
  private readonly namesToggle = document.createElement('ui-toggle')
  private readonly namesBtn = document.createElement('button')
  private readonly speedToggle = document.createElement('ui-toggle')
  private readonly hostsSection = document.createElement('section')
  private readonly hostList = document.createElement('div')
  private readonly shortcutsBtn = document.createElement('button')
  private readonly chipToggles = new Map<string, LensEntry>()
  private readonly hostToggles = new Map<string, LensEntry>()
  private readonly hooks: HudHooks
  private crumbKey = ''
  private hostsKey = ''
  private chipKey = ''
  private lastShown: LensState | null = null
  private lastHeld: LensState | null = null
  private counts: ChipCounts = { working: 0, ask: 0, review: 0 }

  constructor(hooks: HudHooks, finger = false) {
    this.hooks = hooks
    this.top.className = 'map-top'
    this.top.setAttribute('aria-label', 'Map controls')
    this.crumbs.className = 'map-crumbs'

    const right = document.createElement('div')
    right.className = 'map-top-right'
    this.nowBtn.type = 'button'
    this.nowBtn.className = 'map-pill map-now-btn'
    this.nowBtn.append(this.nowDot, document.createTextNode('Now'))
    this.nowDot.className = 'map-now-dot'
    this.nowBtn.onclick = () => this.hooks.onNow()
    this.setNow(false)
    const nowTip = withTooltip(this.nowBtn, 'What needs you and what is running (W)')
    this.searchBtn.type = 'button'
    this.searchBtn.className = 'map-pill map-search-btn'
    const kbd = document.createElement('kbd')
    kbd.textContent = '/'
    const word = document.createElement('span')
    word.className = 'map-search-word'
    word.textContent = 'Search'
    this.searchBtn.setAttribute('aria-label', 'Search')
    this.searchBtn.append(sign('find'), word, kbd)
    this.searchBtn.onclick = () => this.hooks.onSearch()
    const searchTip = withTooltip(this.searchBtn, 'Search continents, districts and threads (/)')

    this.popover.setAttribute('modal', 'false')
    this.menuBtn.type = 'button'
    this.menuBtn.className = 'map-pill map-menu-btn'
    this.menuBtn.setAttribute('aria-label', 'Map options')
    this.menuBtn.append(sign('options'))
    const popTrigger = document.createElement('ui-popover-trigger')
    popTrigger.append(this.menuBtn)
    const menuTip = document.createElement('ui-tooltip')
    menuTip.setAttribute('type', 'description')
    const menuTipTrigger = document.createElement('ui-tooltip-trigger')
    menuTipTrigger.append(popTrigger)
    const menuTipContent = document.createElement('ui-tooltip-content')
    menuTipContent.className = 'map-tip'
    menuTipContent.setAttribute('side', 'bottom')
    menuTipContent.setAttribute('align', 'end')
    menuTipContent.setAttribute('side-offset', '8')
    menuTipContent.textContent = 'Lighting, names, hosts and shortcuts'
    menuTip.append(menuTipTrigger, menuTipContent)

    this.menu.className = 'map-menu'
    this.menu.setAttribute('aria-label', 'Map options')
    this.menu.setAttribute('side', 'bottom')
    this.menu.setAttribute('align', 'end')
    this.menu.setAttribute('side-offset', '8')
    this.menu.setAttribute('collision-padding', '12')
    this.buildMenu(finger)
    this.popover.append(menuTip, this.menu)
    this.popover.addEventListener('openchange', () => this.hooks.onMenuChange())
    this.popover.addEventListener('openchangecomplete', () => this.hooks.onMenuChange())

    right.append(nowTip, searchTip, this.popover)
    this.top.append(this.crumbs, right)

    this.chips.className = 'map-lenses'
    this.chips.setAttribute('aria-label', 'Lenses')
    this.setCrumbs([])
  }

  get menuOpen(): boolean {
    return this.popover.open
  }

  setMenu(open: boolean): void {
    const wasOpen = this.menuOpen
    if (open) {
      if (!wasOpen) {
        if (this.popover.isConnected) {
          this.menuBtn.focus({ preventScroll: true })
          void this.popover.api.open()
        } else {
          this.popover.open = true
        }
      }
    } else if (wasOpen) {
      if (this.popover.isConnected) this.popover.api.close()
      else this.popover.open = false
    }
    if (this.menuOpen !== wasOpen) this.hooks.onMenuChange()
  }

  /** Whether a thread needs the human: a dot on the Now button. */
  setNow(needed: boolean): void {
    this.nowDot.hidden = !needed
    this.nowBtn.classList.toggle('needs', needed)
    this.nowBtn.setAttribute('aria-label', needed ? 'Now: something needs you' : 'Now')
  }

  setNowOpen(open: boolean): void {
    this.nowBtn.classList.toggle('selected', open)
  }

  setSearchOpen(open: boolean): void {
    this.searchBtn.classList.toggle('selected', open)
  }

  /** The places from the world down to the one at the centre of the map; false where they stand already. */
  setCrumbs(names: string[]): boolean {
    const key = names.join('\0')
    if (key === this.crumbKey && this.crumbs.childElementCount) return false
    this.crumbKey = key
    const path = document.createElement('div')
    path.className = 'map-path'
    this.crumbs.replaceChildren(path)
    const all = ['World', ...names]
    all.forEach((name, depth) => {
      if (depth) {
        const sep = document.createElement('span')
        sep.className = 'map-crumb-sep'
        sep.setAttribute('aria-hidden', 'true')
        sep.textContent = '›'
        path.append(sep)
      }
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'map-crumb' + (depth === 0 ? ' world' : '') + (depth === all.length - 1 ? ' here' : '') + (name.length > LONG_NAME ? ' long' : '')
      b.title = depth === 0 ? 'Show the whole world (0)' : `Show ${name}`
      const label = document.createElement('span')
      label.className = 'map-crumb-text'
      label.textContent = name
      b.append(label)
      b.onclick = () => this.hooks.onCrumb(depth)
      ;(depth === all.length - 1 ? this.crumbs : path).append(b)
    })
    return true
  }

  setLighting(mode: LightingMode): void {
    this.lightingControl.value = mode
  }

  setNames(show: boolean): void {
    this.namesToggle.pressed = show
  }

  /** Redraw the chips: Working, Asking, Review, Resting, Untended, and Shared when any territory is. */
  setChips(shared: boolean): void {
    const key = String(shared)
    if (key === this.chipKey) return
    this.chipKey = key
    this.chipToggles.clear()
    this.chips.replaceChildren()
    const items: Array<[SignName, string, LensState, string, keyof ChipCounts | undefined]> = [
      ['working', 'Working', { type: 'state', value: 'working' }, 'Active threads running now. Click to highlight and step through.', 'working'],
      ['asking', 'Asking', { type: 'state', value: 'ask' }, 'Threads waiting for your answer. Click to highlight and step through.', 'ask'],
      ['review', 'Review', { type: 'state', value: 'review' }, 'Finished threads awaiting your review. Click to highlight and step through.', 'review'],
      ['resting', 'Resting', { type: 'state', value: 'resting' }, 'Open threads paused at rest. Click to light them on the map.', undefined],
      ['untended', 'Untended', { type: 'tend', value: 'untended' }, 'Open notes that nothing links to, untouched for 60 days.', undefined],
    ]
    if (shared) items.push(['shared', 'Shared', { type: 'shared', value: 'shared' }, 'Territory shared across the collaboration.', undefined])
    for (const [icon, label, lens, tip, countKey] of items) {
      const entry = this.lensToggle(lens, 'map-chip')
      const line = document.createElement('span')
      line.className = 'map-chip-label'
      const word = document.createElement('span')
      word.className = 'map-chip-word'
      word.textContent = label
      line.append(word)
      if (countKey) {
        const count = document.createElement('span')
        count.className = 'map-chip-count'
        line.append(count)
        entry.count = count
      }
      entry.button.append(sign(icon), line)
      this.chipToggles.set(lensKey(lens), entry)
      this.chips.append(withTooltip(entry.toggle, tip, 'top', 'center'))
    }
    this.applyCounts()
    this.showLens(this.lastShown, this.lastHeld)
  }

  /** Live counts on Working, Asking and Review. */
  setCounts(counts: ChipCounts): void {
    this.counts = counts
    this.applyCounts()
  }

  private applyCounts(): void {
    for (const [key, field] of [
      ['state:working', 'working'],
      ['state:ask', 'ask'],
      ['state:review', 'review'],
    ] as const) {
      const entry = this.chipToggles.get(key)
      if (!entry?.count) continue
      const n = this.counts[field]
      entry.count.textContent = String(n)
      entry.button.classList.toggle('empty', n === 0)
    }
  }

  setHosts(hosts: string[], color: (host: string) => string): void {
    const key = hosts.join('\0')
    if (key === this.hostsKey) return
    this.hostsKey = key
    this.hostToggles.clear()
    this.hostList.replaceChildren()
    this.hostsSection.hidden = hosts.length === 0
    for (const h of hosts) {
      const lens: LensState = { type: 'host', value: h }
      const entry = this.lensToggle(lens, 'map-host')
      const dot = document.createElement('span')
      dot.className = 'map-host-dot'
      dot.style.background = color(h)
      const name = document.createElement('span')
      name.className = 'map-host-name'
      name.textContent = h
      const check = document.createElement('span')
      check.className = 'map-host-check'
      check.setAttribute('aria-hidden', 'true')
      check.textContent = '✓'
      entry.button.append(dot, name, check)
      this.hostToggles.set(lensKey(lens), entry)
      this.hostList.append(entry.toggle)
    }
    this.showLens(this.lastShown, this.lastHeld)
  }

  /** Mark the lens shown and the lens held on every chip and host. */
  showLens(shown: LensState | null, held: LensState | null): void {
    this.lastShown = shown
    this.lastHeld = held
    const shownKey = lensKey(shown)
    const heldKey = lensKey(held)
    for (const [key, { toggle, button }] of [...this.chipToggles, ...this.hostToggles]) {
      button.classList.toggle('selected', key === shownKey)
      toggle.pressed = key === heldKey
    }
  }

  private lensToggle(lens: LensState, className: string): LensEntry {
    const toggle = document.createElement('ui-toggle')
    const key = lensKey(lens)
    toggle.setAttribute('value', key)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = className
    button.dataset.lens = key
    toggle.addEventListener('pressedchange', () => this.hooks.onHold(lens))
    toggle.append(button)
    return { toggle, button }
  }

  private buildMenu(finger: boolean): void {
    const light = document.createElement('section')
    light.className = 'map-menu-section'
    const lightTitle = document.createElement('h3')
    lightTitle.textContent = 'Lighting'
    this.lightingControl.className = 'map-segmented'
    this.lightingControl.setAttribute('aria-label', 'Lighting')
    this.lightingControl.setAttribute('default-value', 'auto')
    for (const [mode, label] of [
      ['auto', 'Auto'],
      ['day', 'Day'],
      ['night', 'Night'],
    ] as const) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'map-segment'
      btn.dataset.mode = mode
      btn.textContent = label
      const item = document.createElement('ui-segmented-control-item')
      item.setAttribute('value', mode)
      item.setAttribute('as-child', '')
      item.append(btn)
      this.lightingControl.append(item)
    }
    this.lightingControl.addEventListener('valuechange', event => {
      const mode = event.detail.value as LightingMode | null
      if (mode) this.hooks.onLighting(mode)
    })
    light.append(lightTitle, this.lightingControl)

    const labels = document.createElement('section')
    labels.className = 'map-menu-section'
    const labelsTitle = document.createElement('h3')
    labelsTitle.textContent = 'Labels'
    this.namesToggle.setAttribute('value', 'names')
    this.namesBtn.type = 'button'
    this.namesBtn.className = 'map-host map-names-toggle'
    this.namesBtn.title = 'Toggle region and fiber names (N)'
    const namesLabel = document.createElement('span')
    namesLabel.className = 'map-host-name'
    namesLabel.textContent = 'Place names'
    const namesKbd = document.createElement('kbd')
    namesKbd.className = 'map-kbd'
    namesKbd.textContent = 'N'
    const namesCheck = document.createElement('span')
    namesCheck.className = 'map-host-check'
    namesCheck.setAttribute('aria-hidden', 'true')
    namesCheck.textContent = '✓'
    this.namesBtn.append(namesLabel, namesKbd, namesCheck)
    this.namesToggle.addEventListener('pressedchange', event => this.hooks.onNames(event.detail.value))
    this.namesToggle.append(this.namesBtn)
    labels.append(labelsTitle, this.namesToggle)

    const speed = document.createElement('section')
    speed.className = 'map-menu-section'
    this.speedToggle.setAttribute('value', 'speed')
    const speedBtn = document.createElement('button')
    speedBtn.type = 'button'
    speedBtn.className = 'map-host map-speed-toggle'
    speedBtn.title = 'Show how fast the map draws here'
    const speedLabel = document.createElement('span')
    speedLabel.className = 'map-host-name'
    speedLabel.textContent = 'Drawing speed'
    const speedCheck = document.createElement('span')
    speedCheck.className = 'map-host-check'
    speedCheck.setAttribute('aria-hidden', 'true')
    speedCheck.textContent = '✓'
    speedBtn.append(speedLabel, speedCheck)
    this.speedToggle.addEventListener('pressedchange', event => this.hooks.onSpeed(event.detail.value))
    this.speedToggle.append(speedBtn)
    speed.append(this.speedToggle)

    this.hostsSection.className = 'map-menu-section'
    this.hostsSection.hidden = true
    const hostsTitle = document.createElement('h3')
    hostsTitle.textContent = 'Hosts'
    this.hostList.className = 'map-host-list'
    this.hostsSection.append(hostsTitle, this.hostList)

    const shortcuts = document.createElement('section')
    shortcuts.className = 'map-menu-section map-menu-footer'
    this.shortcutsBtn.type = 'button'
    this.shortcutsBtn.className = 'map-host map-shortcuts-btn'
    this.shortcutsBtn.title = finger ? 'Ways to move the map' : 'Keyboard shortcuts (?)'
    const shortcutsLabel = document.createElement('span')
    shortcutsLabel.className = 'map-host-name'
    shortcutsLabel.textContent = finger ? 'Ways to move the map' : 'Keyboard shortcuts'
    const shortcutsKbd = document.createElement('kbd')
    shortcutsKbd.className = 'map-kbd'
    shortcutsKbd.textContent = '?'
    this.shortcutsBtn.append(shortcutsLabel, shortcutsKbd)
    this.shortcutsBtn.onclick = () => this.hooks.onShortcuts()
    shortcuts.append(this.shortcutsBtn)

    this.menu.append(light, labels, this.hostsSection, speed, shortcuts)
  }
}
