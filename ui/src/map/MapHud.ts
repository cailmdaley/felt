// The Fleet Map's chrome: a breadcrumb naming the place at the centre of the
// map, Search, a ⋯ menu (lighting, hosts, terrain tuning), and the lens chips
// along the bottom. The page owns the state; the HUD draws it and reports taps.

import type { LensState, LightingMode } from './types.js'

export interface HudHooks {
  /** A breadcrumb was tapped: 0 is the world, then each place below it. */
  onCrumb(depth: number): void
  onSearch(): void
  onLighting(mode: LightingMode): void
  /** A lens chip or host was tapped: hold it, or let it go when it was held. */
  onHold(lens: LensState): void
  /** A hover or focus previews a lens; null ends the preview. */
  onPreview(lens: LensState | null): void
  /** The ⋯ menu or its terrain panel opened or closed. */
  onMenuChange(): void
}

/** A lens's identity: a search for "working" is not the Working chip. */
export const lensKey = (lens: LensState | null): string => (lens ? `${lens.type}:${lens.value}` : '')

const canHover = (): boolean => typeof matchMedia === 'function' && matchMedia('(hover: hover)').matches

export class MapHud {
  /** The top bar: breadcrumb at the left, Search and ⋯ at the right. */
  readonly top = document.createElement('nav')
  /** The lens chips along the bottom. */
  readonly chips = document.createElement('div')
  /** Where the page puts its terrain tuning panel. */
  readonly terrainSlot = document.createElement('div')
  private readonly crumbs = document.createElement('div')
  private readonly searchBtn = document.createElement('button')
  private readonly menuWrap = document.createElement('div')
  private readonly menuBtn = document.createElement('button')
  private readonly menu = document.createElement('div')
  private readonly lightButtons = new Map<LightingMode, HTMLButtonElement>()
  private readonly hostsSection = document.createElement('section')
  private readonly hostList = document.createElement('div')
  private readonly terrainToggle = document.createElement('button')
  private readonly hooks: HudHooks
  private crumbKey = ''
  private hostsKey = ''
  private chipKey = ''

  constructor(hooks: HudHooks) {
    this.hooks = hooks
    this.top.className = 'map-top'
    this.top.setAttribute('aria-label', 'Map controls')
    this.crumbs.className = 'map-crumbs'

    const right = document.createElement('div')
    right.className = 'map-top-right'
    this.searchBtn.type = 'button'
    this.searchBtn.className = 'map-pill map-search-btn'
    this.searchBtn.title = 'Search continents, districts and threads (/)'
    const glass = document.createElement('span')
    glass.className = 'map-search-glass'
    glass.setAttribute('aria-hidden', 'true')
    glass.textContent = '⌕'
    const kbd = document.createElement('kbd')
    kbd.textContent = '/'
    const word = document.createElement('span')
    word.className = 'map-search-word'
    word.textContent = 'Search'
    this.searchBtn.setAttribute('aria-label', 'Search')
    this.searchBtn.append(glass, word, kbd)
    this.searchBtn.onclick = () => this.hooks.onSearch()

    this.menuWrap.className = 'map-menu-wrap'
    this.menuBtn.type = 'button'
    this.menuBtn.className = 'map-pill map-menu-btn'
    this.menuBtn.title = 'Lighting, hosts and terrain'
    this.menuBtn.setAttribute('aria-label', 'Map options')
    this.menuBtn.setAttribute('aria-haspopup', 'true')
    this.menuBtn.setAttribute('aria-expanded', 'false')
    this.menuBtn.textContent = '⋯'
    this.menuBtn.onclick = () => this.setMenu(!this.menuOpen, false)
    this.menu.className = 'map-menu'
    this.menu.setAttribute('role', 'dialog')
    this.menu.setAttribute('aria-label', 'Map options')
    this.buildMenu()
    this.menuWrap.append(this.menuBtn, this.menu)
    right.append(this.searchBtn, this.menuWrap)
    this.top.append(this.crumbs, right)

    this.chips.className = 'map-lenses'
    this.chips.setAttribute('aria-label', 'Lenses')
    this.setCrumbs([])
  }

  get menuOpen(): boolean {
    return this.menuWrap.classList.contains('open')
  }

  get terrainOpen(): boolean {
    return this.menuOpen && this.menu.classList.contains('terrain')
  }

  /** Whether `node` belongs to the ⋯ menu or its button. */
  containsMenu(node: Node): boolean {
    return this.menuWrap.contains(node)
  }

  setMenu(open: boolean, terrain: boolean): void {
    const wasOpen = this.menuOpen
    const wasTerrain = this.terrainOpen
    this.menuWrap.classList.toggle('open', open)
    this.menuBtn.setAttribute('aria-expanded', String(open))
    if (open) this.setTerrainExpanded(terrain || this.menu.classList.contains('terrain'), false)
    if (this.menuOpen !== wasOpen || this.terrainOpen !== wasTerrain) this.hooks.onMenuChange()
  }

  setSearchOpen(open: boolean): void {
    this.searchBtn.classList.toggle('selected', open)
  }

  /** The places from the world down to the one at the centre of the map. */
  setCrumbs(names: string[]): void {
    const key = names.join('\0')
    if (key === this.crumbKey && this.crumbs.childElementCount) return
    this.crumbKey = key
    this.crumbs.replaceChildren()
    const all = ['World', ...names]
    all.forEach((name, depth) => {
      if (depth) {
        const sep = document.createElement('span')
        sep.className = 'map-crumb-sep'
        sep.setAttribute('aria-hidden', 'true')
        sep.textContent = '›'
        this.crumbs.append(sep)
      }
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'map-crumb' + (depth === 0 ? ' world' : '') + (depth === all.length - 1 ? ' here' : '')
      b.title = depth === 0 ? 'Show the whole world (0)' : `Show ${name}`
      if (depth === 0) {
        const home = document.createElement('span')
        home.className = 'map-crumb-home'
        home.setAttribute('aria-hidden', 'true')
        home.textContent = '⌂'
        const label = document.createElement('span')
        label.className = 'map-crumb-text'
        label.textContent = 'World'
        b.append(home, label)
      } else {
        const label = document.createElement('span')
        label.className = 'map-crumb-text'
        label.textContent = name
        b.append(label)
      }
      b.onclick = () => this.hooks.onCrumb(depth)
      this.crumbs.append(b)
    })
  }

  setLighting(mode: LightingMode): void {
    for (const [m, b] of this.lightButtons) {
      b.classList.toggle('selected', m === mode)
      b.setAttribute('aria-pressed', String(m === mode))
    }
  }

  /** Redraw the chips: Working, Asking n, In review n, Resting, Tapestry, and Shared when any territory is. */
  setChips(counts: { ask: number; review: number }, shared: boolean): void {
    const key = `${counts.ask}/${counts.review}/${shared}`
    if (key === this.chipKey) return
    this.chipKey = key
    this.chips.replaceChildren()
    const caption = document.createElement('span')
    caption.className = 'map-lens-caption'
    caption.textContent = 'Hover to see · click to hold'
    this.chips.append(caption)
    const items: Array<[string, string, LensState]> = [
      ['◈', 'Working', { type: 'state', value: 'working' }],
      ['✧', counts.ask ? `Asking ${counts.ask}` : 'Asking', { type: 'state', value: 'ask' }],
      ['◇', counts.review ? `In review ${counts.review}` : 'In review', { type: 'state', value: 'review' }],
      ['⌂', 'Resting', { type: 'state', value: 'resting' }],
      ['◉', 'Tapestry', { type: 'state', value: 'tapestry' }],
    ]
    if (shared) items.push(['❖', 'Shared', { type: 'shared', value: 'shared' }])
    for (const [icon, label, lens] of items) {
      const b = this.lensButton(lens)
      b.className = 'map-chip'
      const mark = document.createElement('b')
      mark.setAttribute('aria-hidden', 'true')
      mark.textContent = icon
      b.append(mark, document.createTextNode(label))
      this.chips.append(b)
    }
  }

  setHosts(hosts: string[], color: (host: string) => string): void {
    const key = hosts.join('\0')
    if (key === this.hostsKey) return
    this.hostsKey = key
    this.hostList.replaceChildren()
    this.hostsSection.hidden = hosts.length === 0
    for (const h of hosts) {
      const b = this.lensButton({ type: 'host', value: h })
      b.className = 'map-host'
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
      b.append(dot, name, check)
      this.hostList.append(b)
    }
  }

  /** Mark the lens shown and the lens held on every chip and host. */
  showLens(shown: LensState | null, held: LensState | null): void {
    for (const b of [...this.chips.querySelectorAll<HTMLElement>('[data-lens]'), ...this.hostList.querySelectorAll<HTMLElement>('[data-lens]')]) {
      b.classList.toggle('selected', b.dataset.lens === lensKey(shown))
      b.setAttribute('aria-pressed', String(b.dataset.lens === lensKey(held)))
    }
  }

  private lensButton(lens: LensState): HTMLButtonElement {
    const b = document.createElement('button')
    b.type = 'button'
    b.dataset.lens = lensKey(lens)
    b.setAttribute('aria-pressed', 'false')
    b.onclick = () => this.hooks.onHold(lens)
    b.onmouseenter = () => {
      if (canHover()) this.hooks.onPreview(lens)
    }
    b.onmouseleave = () => {
      if (canHover()) this.hooks.onPreview(null)
    }
    return b
  }

  private buildMenu(): void {
    const light = document.createElement('section')
    light.className = 'map-menu-section'
    const lightTitle = document.createElement('h3')
    lightTitle.textContent = 'Lighting'
    const seg = document.createElement('div')
    seg.className = 'map-segmented'
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', 'Lighting')
    for (const [mode, label] of [
      ['auto', 'Auto'],
      ['day', 'Day'],
      ['night', 'Night'],
    ] as const) {
      const b = document.createElement('button')
      b.type = 'button'
      b.dataset.mode = mode
      b.textContent = label
      b.onclick = () => this.hooks.onLighting(mode)
      this.lightButtons.set(mode, b)
      seg.append(b)
    }
    light.append(lightTitle, seg)

    this.hostsSection.className = 'map-menu-section'
    this.hostsSection.hidden = true
    const hostsTitle = document.createElement('h3')
    hostsTitle.textContent = 'Hosts'
    this.hostList.className = 'map-host-list'
    this.hostsSection.append(hostsTitle, this.hostList)

    const terrain = document.createElement('section')
    terrain.className = 'map-menu-section'
    this.terrainToggle.type = 'button'
    this.terrainToggle.className = 'map-disclosure'
    this.terrainToggle.setAttribute('aria-expanded', 'false')
    this.terrainToggle.textContent = 'Terrain tuning'
    this.terrainToggle.title = 'Terrain tuning (T)'
    this.terrainToggle.onclick = () => this.setTerrainExpanded(!this.menu.classList.contains('terrain'))
    this.terrainSlot.className = 'map-terrain-slot'
    terrain.append(this.terrainToggle, this.terrainSlot)

    this.menu.append(light, this.hostsSection, terrain)
  }

  private setTerrainExpanded(open: boolean, notify = true): void {
    const was = this.menu.classList.contains('terrain')
    this.menu.classList.toggle('terrain', open)
    this.terrainToggle.setAttribute('aria-expanded', String(open))
    if (notify && open !== was) this.hooks.onMenuChange()
  }
}
