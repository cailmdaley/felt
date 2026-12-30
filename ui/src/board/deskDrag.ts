import { clearSelection, suppressNextClick } from './dismissGesture.js'
import type { DeskDrop, DropWords } from './deskMoves.js'
import type { KanbanCard } from './KanbanTypes.js'

/** How far a press travels before it is a drag and no longer a click. */
const SLOP_PX = 6
/** How near a list's edge the pointer scrolls it, and by how much a frame at most. */
const EDGE_PX = 56, EDGE_STEP = 14

export interface DeskDragOptions {
  /** The card of the row pressed, if it may be dragged now. */
  card(row: HTMLElement): KanbanCard | undefined
  drops(card: KanbanCard): ReadonlyMap<DeskDrop, DropWords>
  drop(card: KanbanCard, to: DeskDrop): void
  /** A drag ended, dropped or not. */
  ended(): void
}

/** The boxes under the Desk that take what no section on screen does: the verdicts, and a section folded away. */
const TRAY: readonly { to: DeskDrop; name: string }[] = [
  { to: 'working', name: 'Working' }, { to: 'review', name: 'Awaiting review' }, { to: 'drafts', name: 'Drafts' },
  { to: 'resting', name: 'Resting' }, { to: 'roles', name: 'Roles & standing' }, { to: 'tempered', name: 'Temper' }, { to: 'composted', name: 'Discard' },
]

/**
 * Dragging a row of the Desk (a family's card, or one member's line) to a
 * section or a verdict. Pointer events, not the browser's own drag and drop,
 * whose session WebKit can leave stuck. A mouse or a pen drags; a held finger
 * opens the row's menu instead. While a drag is on, each section that takes
 * the card says in its head what a drop there does and the others fade; Escape
 * puts the card back.
 */
export class DeskDrag {
  private readonly root: HTMLElement
  private readonly opts: DeskDragOptions
  private press: { id: number; x: number; y: number; row: HTMLElement; card: KanbanCard } | null = null
  private drag: { card: KanbanCard; row: HTMLElement; ghost: HTMLElement; tray: HTMLElement; over: HTMLElement | null; x: number; y: number; frame: number } | null = null

  constructor(root: HTMLElement, opts: DeskDragOptions) {
    this.root = root
    this.opts = opts
    root.addEventListener('pointerdown', this.onDown)
    // A row's own links and images must not start the browser's drag.
    root.addEventListener('dragstart', this.onNative)
  }

  /** A card is in the air: the rows under it hold still. */
  get active(): boolean { return this.drag !== null }

  dispose(): void {
    this.end()
    this.root.removeEventListener('pointerdown', this.onDown)
    this.root.removeEventListener('dragstart', this.onNative)
  }

  private readonly onNative = (event: Event): void => event.preventDefault()

  private readonly onDown = (event: PointerEvent): void => {
    if (event.button !== 0 || event.pointerType === 'touch' || this.press || !(event.target instanceof Element) || event.target.closest('button, a, input')) return
    const row = event.target.closest<HTMLElement>('[data-card-uid]'), card = row && this.opts.card(row)
    if (!row || !card) return
    this.press = { id: event.pointerId, x: event.clientX, y: event.clientY, row, card }
    window.addEventListener('pointermove', this.onMove)
    window.addEventListener('pointerup', this.onUp)
    window.addEventListener('pointercancel', this.onCancel)
    window.addEventListener('blur', this.onCancel)
    window.addEventListener('keydown', this.onKey, true)
  }

  private readonly onMove = (event: PointerEvent): void => {
    const press = this.press
    if (!press || event.pointerId !== press.id) return
    // The button came up where the page could not hear it.
    if (event.buttons === 0) { this.end(); return }
    if (!this.drag) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < SLOP_PX) return
      this.lift(press)
    }
    const drag = this.drag!
    drag.x = event.clientX
    drag.y = event.clientY
    this.follow()
  }

  private readonly onUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.press?.id) return
    const drag = this.drag, to = drag?.over?.dataset.drop as DeskDrop | undefined
    if (drag) suppressNextClick(window)
    this.end()
    if (drag && to) this.opts.drop(drag.card, to)
  }

  private readonly onCancel = (): void => { this.swallow(); this.end() }

  /** A drag given up with the button still down: letting go of it is no click. */
  private swallow(): void {
    if (this.drag) window.addEventListener('pointerup', () => { suppressNextClick(window) }, { once: true, capture: true })
  }

  private readonly onKey = (event: KeyboardEvent): void => {
    if (!this.drag) return
    // No key acts on a card in the air but Escape, which puts it back.
    event.preventDefault()
    event.stopImmediatePropagation()
    if (event.key === 'Escape') this.onCancel()
  }

  private lift({ row, card, x, y }: { row: HTMLElement; card: KanbanCard; x: number; y: number }): void {
    clearSelection()
    // The section it already stands in takes it nowhere.
    const own = row.closest<HTMLElement>('.kbn-col')?.dataset.column
    const drops = new Map([...this.opts.drops(card)].filter(([to]) => to !== own))
    const line = row.querySelector<HTMLElement>(':scope > .kbn-family-head') ?? row
    const ghost = document.createElement('div')
    ghost.className = 'kbn-drag-ghost'
    ghost.setAttribute('aria-hidden', 'true')
    ghost.append(line.cloneNode(true))
    for (const each of ghost.querySelectorAll('.kbn-row-acts, .kbn-ch-clear')) each.remove()
    ghost.style.width = `${Math.min(line.offsetWidth, 340)}px`
    const tray = document.createElement('div')
    tray.className = 'kbn-drag-tray'
    row.classList.add('kbn-dragged')
    this.root.classList.add('kbn-dragging')
    document.documentElement.classList.add('kbn-drag-cursor')
    for (const column of this.root.querySelectorAll<HTMLElement>('.kbn-col[data-column]')) {
      const to = column.dataset.column as DeskDrop, words = drops.get(to)
      if (!words || !column.getClientRects().length) continue
      column.dataset.drop = to
      const says = document.createElement('span')
      says.className = 'kbn-drop-says'
      says.textContent = words.will
      column.querySelector('.kbn-col-head-label')!.after(says)
    }
    for (const { to, name } of TRAY) {
      const words = drops.get(to)
      if (!words || this.root.querySelector(`.kbn-col[data-drop="${to}"]`)) continue
      const slot = document.createElement('div')
      slot.className = 'kbn-drag-slot'
      slot.dataset.drop = to
      const verdict = to === 'tempered' || to === 'composted'
      slot.append(...[verdict ? words.will : name, ...verdict ? [] : [words.will]].map((text, i) => {
        const part = document.createElement(i ? 'small' : 'span')
        part.textContent = text
        return part
      }))
      tray.append(slot)
    }
    document.body.append(ghost, tray)
    this.drag = { card, row, ghost, tray, over: null, x, y, frame: 0 }
    this.drag.frame = requestAnimationFrame(this.scroll)
  }

  /** The ghost goes to the pointer, and the box under it lights. */
  private follow(): void {
    const drag = this.drag
    if (!drag) return
    // Under the pointer and to its right, so what the box below says stays in sight.
    drag.ghost.style.transform = `translate(${Math.min(drag.x + 10, window.innerWidth - drag.ghost.offsetWidth - 8)}px, ${drag.y + 16}px)`
    const over = document.elementFromPoint(drag.x, drag.y)?.closest<HTMLElement>('[data-drop]') ?? null
    if (over === drag.over) return
    drag.over?.classList.remove('kbn-drop-over')
    over?.classList.add('kbn-drop-over')
    drag.over = over
  }

  /** A list held at its edge scrolls, so a section below the fold can be reached. */
  private readonly scroll = (): void => {
    const drag = this.drag
    if (!drag) return
    for (let el = document.elementFromPoint(drag.x, drag.y); el; el = el.parentElement) {
      if (el.scrollHeight <= el.clientHeight || !/auto|scroll/.test(getComputedStyle(el).overflowY)) continue
      const { top, bottom } = el.getBoundingClientRect()
      const pull = drag.y < top + EDGE_PX ? drag.y - top - EDGE_PX : drag.y > bottom - EDGE_PX ? drag.y - bottom + EDGE_PX : 0
      if (pull) { el.scrollTop += Math.max(-1, Math.min(1, pull / EDGE_PX)) * EDGE_STEP; this.follow() }
      break
    }
    drag.frame = requestAnimationFrame(this.scroll)
  }

  private end(): void {
    window.removeEventListener('pointermove', this.onMove)
    window.removeEventListener('pointerup', this.onUp)
    window.removeEventListener('pointercancel', this.onCancel)
    window.removeEventListener('blur', this.onCancel)
    window.removeEventListener('keydown', this.onKey, true)
    this.press = null
    const drag = this.drag
    if (!drag) return
    this.drag = null
    cancelAnimationFrame(drag.frame)
    drag.ghost.remove()
    drag.tray.remove()
    drag.row.classList.remove('kbn-dragged')
    this.root.classList.remove('kbn-dragging')
    document.documentElement.classList.remove('kbn-drag-cursor')
    for (const says of this.root.querySelectorAll('.kbn-drop-says')) says.remove()
    for (const column of this.root.querySelectorAll<HTMLElement>('[data-drop]')) { delete column.dataset.drop; column.classList.remove('kbn-drop-over') }
    this.opts.ended()
  }
}
