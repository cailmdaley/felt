import { DESK_REGION_SELECTORS, type KeyIntent } from './keymap.js'
import { isMobileViewport } from './mobile.js'
import { folioScrollTarget } from './deskMobile.js'

/** A Desk row: a family's card, or one of its lines, each naming a constitution. */
export interface DeskAddress { uid: string; origin: string; line?: boolean }
const identity = (el: HTMLElement): DeskAddress => ({ uid: el.dataset.cardUid!, origin: el.dataset.cardOrigin!, ...el.hasAttribute('data-desk-line') ? { line: true } : {} })
const matches = (el: HTMLElement, address: DeskAddress): boolean => el.dataset.cardUid === address.uid && el.dataset.cardOrigin === address.origin && el.hasAttribute('data-desk-line') === !!address.line
/** Focus a row without adding every card to the tab sequence. */
const focusRow = (el: HTMLElement): boolean => {
  if (!el.hasAttribute('tabindex') && el.tabIndex < 0) el.tabIndex = -1
  el.focus({ preventScroll: true })
  return document.activeElement === el
}
const regionOf = (el: HTMLElement): string => el.closest<HTMLElement>('[data-column]')?.dataset.column ?? ''
const behavior = (): ScrollBehavior => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'

/** Selection belongs to card identity, not a DOM node or a feed position. */
export class DeskKeyboard {
  private selected: DeskAddress | null = null
  /** The row last selected in each region stepped out of, by its column's name. */
  private readonly left = new Map<string, DeskAddress>()
  private revealFrame = 0
  private root: HTMLElement
  private open: (address: DeskAddress) => void
  constructor(root: HTMLElement, open: (address: DeskAddress) => void) {
    this.root = root
    this.open = open
    root.addEventListener('click', this.onClick, true)
    root.addEventListener('focusin', this.onClick)
  }
  dispose(): void { cancelAnimationFrame(this.revealFrame); this.root.removeEventListener('click', this.onClick, true); this.root.removeEventListener('focusin', this.onClick) }
  get selection(): DeskAddress | null { return this.selected }
  /** The row drawn for the selection, when one is on the Desk. */
  get selectedRow(): HTMLElement | null { return this.node() ?? null }

  /** Restore focus without adding every card to the tab sequence. */
  focusSelection(): boolean {
    const el = this.node()
    return el ? focusRow(el) : false
  }

  /** The row focus is in, by identity and by place in the walk, for `refocus` after a repaint. */
  focusedRow(): { address: DeskAddress; index: number } | null {
    const active = document.activeElement
    const el = active instanceof HTMLElement ? active.closest<HTMLElement>('[data-card-uid]') : null
    if (!el || !this.root.contains(el)) return null
    return { address: identity(el), index: this.regions().flat().indexOf(el) }
  }

  /**
   * After a repaint dropped focus to the page, focus the row that held it, else the
   * selection's, else the row now in its place (the last, when the walk got shorter), which becomes the selection.
   */
  refocus(held: { address: DeskAddress; index: number } | null): void {
    if (!held || document.activeElement !== document.body) return
    const rows = this.regions().flat()
    const same = rows.find(el => matches(el, held.address)) ?? this.node()
    if (same) { focusRow(same); return }
    const next = rows[Math.min(held.index, rows.length - 1)]
    if (!next) return
    this.select(identity(next), false)
    focusRow(next)
  }

  /** The rows of each region that has any; `folded` counts a region the Desk has folded away (a hidden column) too. */
  private regions(folded = false): HTMLElement[][] {
    return DESK_REGION_SELECTORS.map(selector => [...this.root.querySelectorAll<HTMLElement>(`${selector} [data-card-uid]`)]
      .filter(el => { const hidden = el.closest('[hidden]'); return !hidden || folded && hidden.matches('[data-column]') }))
      .filter(region => region.length > 0)
  }
  /** The drawn row for the selection: a constitution named without `line` is its card, else, drawn only as a member's line, that line. */
  private node(): HTMLElement | undefined {
    const selected = this.selected
    if (!selected) return undefined
    const rows = this.regions().flat()
    return rows.find(el => matches(el, selected))
      ?? (selected.line ? undefined : rows.find(el => el.dataset.cardUid === selected.uid && el.dataset.cardOrigin === selected.origin))
  }
  select(address: DeskAddress, scroll = true): void {
    this.selected = address
    this.refresh(scroll)
  }
  clear(): void { this.selected = null; this.refresh() }

  /** Repaint after a poll. */
  refresh(scroll = false): void {
    for (const el of this.root.querySelectorAll('.kbn-key-selected')) {
      el.classList.remove('kbn-key-selected')
      el.removeAttribute('aria-current')
    }
    const el = this.node()
    if (!el) return
    el.classList.add('kbn-key-selected')
    el.setAttribute('aria-current', 'true')
    if (scroll) this.reveal(el)
  }

  handle(intent: KeyIntent): boolean {
    if (intent === 'back') { this.clear(); return true }
    const regions = this.regions()
    if (!regions.length) return false
    const current = this.node()
    const column = current ? regions.findIndex(region => region.includes(current)) : 0
    let row = current ? regions[column].indexOf(current) : 0
    if (intent === 'open') {
      if (!this.selected || !current) return false
      this.open(this.selected)
      return true
    }
    if (intent === 'left' || intent === 'right') {
      // A region folded away is still a step: the Desk beside a thread shows one column and turns to the one stepped into.
      const all = this.regions(true)
      const at = current ? all.findIndex(region => region.includes(current)) : -1
      const region = all[at < 0 ? 0 : Math.max(0, Math.min(all.length - 1, at + (intent === 'left' ? -1 : 1)))]
      if (current && region.includes(current)) return true
      if (current) this.left.set(regionOf(current), identity(current))
      const last = this.left.get(regionOf(region[0]))
      this.select(identity(last && region.find(el => matches(el, last)) || region[0]))
      this.focusSelection()
      return true
    }
    if (!['up', 'down', 'first', 'last'].includes(intent)) return false
    if (current && (intent === 'up' || intent === 'down')) {
      const rows = regions.flat()
      const index = Math.max(0, Math.min(rows.length - 1, rows.indexOf(current) + (intent === 'up' ? -1 : 1)))
      this.select(identity(rows[index]))
      this.focusSelection()
      return true
    }
    if (intent === 'first') row = 0
    if (intent === 'last') row = regions[column].length - 1
    const target = regions[column][Math.max(0, Math.min(regions[column].length - 1, row))]
    this.select(identity(target))
    this.focusSelection()
    return true
  }

  /** A click or keyboard focus on a row selects it, so the drawn selection is the row a key acts on. */
  private readonly onClick = (event: Event): void => {
    const target = event.target as HTMLElement
    const el = target.closest<HTMLElement>('[data-card-uid]')
    if (el && this.root.contains(el)) this.select(identity(el), false)
  }

  private reveal(el: HTMLElement): void {
    cancelAnimationFrame(this.revealFrame)
    this.revealFrame = 0
    if (isMobileViewport()) { this.revealPlaced(el); return }
    const address = identity(el)
    this.revealFrame = requestAnimationFrame(() => {
      this.revealFrame = 0
      if (this.selected?.uid !== address.uid || this.selected.origin !== address.origin) return
      const current = this.node()
      if (current) this.revealPlaced(current)
    })
  }

  private revealPlaced(el: HTMLElement): void {
    const motion = behavior()
    if (isMobileViewport()) {
      const column = el.closest<HTMLElement>('[data-column]')
      const board = column?.parentElement
      if (board?.classList.contains('kbn-now-board') && column) {
        const index = [...board.children].indexOf(column)
        board.scrollTo?.({ left: folioScrollTarget(index, board.clientWidth, board.children.length), behavior: motion })
      }
      el.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: motion })
      return
    }
    const rect = el.getBoundingClientRect()
    let visible = rect.height > 0 && rect.width > 0 && rect.top >= 0 && rect.left >= 0 && rect.bottom <= window.innerHeight && rect.right <= window.innerWidth
    for (let parent = el.parentElement; visible && parent; parent = parent.parentElement) {
      const clipsY = parent.scrollHeight > parent.clientHeight && /auto|scroll|hidden/.test(getComputedStyle(parent).overflowY)
      const clipsX = parent.scrollWidth > parent.clientWidth && /auto|scroll|hidden/.test(getComputedStyle(parent).overflowX)
      if (!clipsY && !clipsX) continue
      const bounds = parent.getBoundingClientRect()
      const scaleY = parent.offsetHeight ? bounds.height / parent.offsetHeight : 1
      const scaleX = parent.offsetWidth ? bounds.width / parent.offsetWidth : 1
      const top = bounds.top + parent.clientTop * scaleY, left = bounds.left + parent.clientLeft * scaleX
      visible = (!clipsY || rect.top >= top && rect.bottom <= top + parent.clientHeight * scaleY)
        && (!clipsX || rect.left >= left && rect.right <= left + parent.clientWidth * scaleX)
    }
    if (!visible) el.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: motion })
  }
}
