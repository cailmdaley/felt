// The Fleet Map's selection surface: a bottom sheet under 900 px, a right panel
// from 900 px. The page fills `header` and `body`; the surface owns its
// geometry, its drag, its close button, and reports the map it covers.

export type Detent = 'closed' | 'peek' | 'full'

export const SHEET_BREAKPOINT = 900
export const PEEK_MIN = 168
export const PEEK_MAX_FRACTION = 0.42
/** Map left above the sheet at full height; a tap there returns to peek. */
export const FULL_GAP = 56
/** Release speed past which a sheet drag moves one detent, px/ms. */
export const FLICK = 0.5
const TAP_SLOP = 6

/** Bounds for the desktop side panel when dragged wider or narrower. */
export const PANEL_MIN = 320
export const PANEL_MAP_MIN = 260
export const PANEL_MAX_FRACTION = 0.75
export const PANEL_WIDTH_KEY = 'fleet-map:panel-width'

export function clampPanelWidth(width: number, viewportWidth: number): number {
  const max = Math.max(PANEL_MIN, Math.min(Math.round(viewportWidth * PANEL_MAX_FRACTION), viewportWidth - PANEL_MAP_MIN))
  return Math.round(Math.min(max, Math.max(PANEL_MIN, width)))
}

function readPanelWidth(): number | null {
  try {
    const raw = localStorage.getItem(PANEL_WIDTH_KEY)
    if (!raw) return null
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

function writePanelWidth(width: number): void {
  try {
    localStorage.setItem(PANEL_WIDTH_KEY, String(Math.round(width)))
  } catch {
    // Storage refused: keep the width for this session only.
  }
}

/**
 * Where a sheet released at height `h` comes to rest. `vel` is px/ms, positive
 * when the sheet was growing; a flick moves one detent from where the drag
 * began, and a flick down from peek closes. Otherwise the nearest detent wins.
 */
export function settleDetent(h: number, vel: number, peek: number, full: number, from: Detent): Detent {
  const order: Detent[] = ['closed', 'peek', 'full']
  if (Math.abs(vel) > FLICK) {
    const i = order.indexOf(from) + (vel > 0 ? 1 : -1)
    return order[Math.min(2, Math.max(0, i))]
  }
  const heights = [0, peek, full]
  let best = 0
  for (let i = 1; i < 3; i++) if (Math.abs(h - heights[i]) < Math.abs(h - heights[best])) best = i
  return order[best]
}

export interface SurfaceHooks {
  /** The surface was closed from inside it: its ×, a drag down, a flick. */
  onClose(): void
  /** The surface settled on a new detent, opened as a panel, closed, or finished a panel resize. */
  onSettle(reframe?: boolean): void
  /** The map it covers changed size, mid-drag included. */
  onCover(): void
}

export class SelectionSurface {
  readonly el = document.createElement('aside')
  /** The page's header content: title, context, actions. */
  readonly header = document.createElement('div')
  /** The page's scrolling content. */
  readonly body = document.createElement('div')
  private readonly edge = document.createElement('div')
  private readonly grab = document.createElement('div')
  private readonly head = document.createElement('header')
  private readonly closeBtn = document.createElement('button')
  private readonly safeProbe = document.createElement('div')
  private readonly hooks: SurfaceHooks
  private vw = 0
  private vh = 0
  private detentNow: Detent = 'closed'
  private heightNow = 0
  private panelWidth: number | null = readPanelWidth()
  private widthNow = 0
  private drag: { id: number; y0: number; h0: number; from: Detent; samples: { t: number; y: number }[]; moved: boolean; onHandle: boolean } | null = null
  private edgeDrag: { id: number; x0: number; w0: number; prev: number | null } | null = null

  constructor(hooks: SurfaceHooks) {
    this.hooks = hooks
    this.el.className = 'map-surface'
    this.el.setAttribute('aria-label', 'Selection')
    this.el.setAttribute('aria-hidden', 'true')
    this.edge.className = 'ms-edge'
    this.edge.setAttribute('role', 'separator')
    this.edge.setAttribute('aria-orientation', 'vertical')
    this.edge.setAttribute('aria-label', 'Drag to resize panel')
    this.grab.className = 'ms-grab'
    const handle = document.createElement('div')
    handle.className = 'ms-handle'
    this.grab.append(handle)
    this.head.className = 'ms-head'
    this.header.className = 'ms-header'
    this.closeBtn.className = 'ms-close'
    this.closeBtn.type = 'button'
    this.closeBtn.title = 'Close (Esc)'
    this.closeBtn.setAttribute('aria-label', 'Close')
    this.closeBtn.textContent = '×'
    this.closeBtn.onclick = () => this.hooks.onClose()
    this.head.append(this.header, this.closeBtn)
    this.body.className = 'ms-body'
    this.safeProbe.className = 'ms-safe'
    this.el.append(this.safeProbe, this.edge, this.grab, this.head, this.body)
    this.el.addEventListener('pointerdown', this.onDown)
    this.el.addEventListener('pointermove', this.onMove)
    this.el.addEventListener('pointerup', this.onUp)
    this.el.addEventListener('pointercancel', this.onUp)
    this.el.addEventListener('lostpointercapture', this.onUp)
    this.edge.addEventListener('pointerdown', this.onEdgeDown)
    this.edge.addEventListener('pointermove', this.onEdgeMove)
    this.edge.addEventListener('pointerup', this.onEdgeUp)
    this.edge.addEventListener('pointercancel', this.onEdgeUp)
    this.edge.addEventListener('lostpointercapture', this.onEdgeUp)
  }

  get narrow(): boolean {
    return this.vw < SHEET_BREAKPOINT
  }

  get detent(): Detent {
    return this.detentNow
  }

  get isOpen(): boolean {
    return this.detentNow !== 'closed'
  }

  /** A finger or pointer is moving the sheet or panel edge. */
  get dragging(): boolean {
    return this.drag !== null || this.edgeDrag !== null
  }

  /** The map's size, in CSS px. */
  resize(w: number, h: number): void {
    const wasNarrow = this.narrow
    this.drag = null
    this.edgeDrag = null
    this.el.classList.remove('resizing')
    this.vw = w
    this.vh = h
    this.el.classList.toggle('sheet', this.narrow)
    this.el.classList.toggle('panel', !this.narrow)
    if (this.isOpen && wasNarrow !== this.narrow) {
      this.detentNow = this.narrow ? 'peek' : 'full'
      this.el.dataset.detent = this.detentNow
    }
    this.applyPanelWidth()
    this.place(this.heightFor(this.detentNow), true)
  }

  /** Open on the selection: peek on a sheet, the whole panel on a wide map. */
  open(detent: Detent = 'peek'): void {
    this.el.setAttribute('aria-hidden', 'false')
    this.el.classList.add('open')
    this.applyPanelWidth()
    this.settle(this.narrow ? detent : 'full')
  }

  close(): void {
    this.drag = null
    this.edgeDrag = null
    this.el.classList.remove('resizing')
    this.detentNow = 'closed'
    this.el.classList.remove('open')
    this.el.setAttribute('aria-hidden', 'true')
    this.place(0, true)
    this.hooks.onSettle(true)
  }

  setDetent(d: Detent): void {
    if (d === 'closed') this.hooks.onClose()
    else if (this.isOpen) this.settle(this.narrow ? d : 'full')
  }

  /** CSS px of map the surface covers from below and from the right, at the detent it is headed for. */
  cover(): { bottom: number; right: number } {
    if (!this.isOpen) return { bottom: 0, right: 0 }
    if (!this.narrow) return { bottom: 0, right: this.widthNow || this.el.getBoundingClientRect().width || 0 }
    return { bottom: this.drag ? this.heightNow : this.heightFor(this.detentNow), right: 0 }
  }

  private applyPanelWidth(): void {
    if (this.narrow || this.panelWidth === null) {
      this.widthNow = 0
      this.el.style.removeProperty('width')
      return
    }
    const w = this.vw > 0 ? clampPanelWidth(this.panelWidth, this.vw) : Math.round(this.panelWidth)
    this.widthNow = w
    this.el.style.width = `${w}px`
  }

  private safeTop(): number {
    return this.safeProbe.offsetHeight || 0
  }

  private fullHeight(): number {
    return Math.max(PEEK_MIN, this.vh - this.safeTop() - FULL_GAP)
  }

  private peekHeight(): number {
    // The body's own height is the sheet's; what it holds is the sum of its children.
    let held = 0
    for (const child of this.body.children) held += (child as HTMLElement).offsetHeight
    const content = this.grab.offsetHeight + this.head.offsetHeight + held
    return Math.min(Math.max(content, PEEK_MIN), Math.max(PEEK_MIN, this.vh * PEEK_MAX_FRACTION), this.fullHeight())
  }

  private heightFor(d: Detent): number {
    return d === 'closed' ? 0 : d === 'peek' ? this.peekHeight() : this.fullHeight()
  }

  private settle(d: Detent): void {
    this.detentNow = d
    this.el.dataset.detent = d
    this.place(this.heightFor(d), true)
    this.hooks.onSettle()
  }

  private place(h: number, animate: boolean): void {
    this.heightNow = h
    this.el.classList.toggle('settling', animate)
    if (this.narrow) this.el.style.height = `${Math.round(h)}px`
    else this.el.style.removeProperty('height')
  }

  private readonly onDown = (e: PointerEvent): void => {
    if (this.drag || !this.narrow || !this.isOpen || (e.pointerType === 'mouse' && e.button !== 0)) return
    const target = e.target as Element
    if (!this.grab.contains(target) && !this.head.contains(target)) return
    if (target.closest('button, a, input, select, textarea, [role="tab"]')) return
    this.el.setPointerCapture(e.pointerId)
    this.drag = {
      id: e.pointerId,
      y0: e.clientY,
      h0: this.heightNow,
      from: this.detentNow,
      samples: [{ t: e.timeStamp, y: e.clientY }],
      moved: false,
      onHandle: this.grab.contains(target),
    }
  }

  private readonly onMove = (e: PointerEvent): void => {
    const d = this.drag
    if (!d || e.pointerId !== d.id) return
    const dy = e.clientY - d.y0
    if (!d.moved && Math.abs(dy) < TAP_SLOP) return
    d.moved = true
    d.samples.push({ t: e.timeStamp, y: e.clientY })
    if (d.samples.length > 8) d.samples.shift()
    this.place(Math.min(Math.max(d.h0 - dy, 0), this.fullHeight()), false)
    this.hooks.onCover()
  }

  private readonly onUp = (e: PointerEvent): void => {
    const d = this.drag
    if (!d || e.pointerId !== d.id) return
    this.drag = null
    const released = e.type === 'pointerup'
    if (!d.moved) {
      if (d.onHandle && released) this.settle(this.detentNow === 'full' ? 'peek' : 'full')
      return
    }
    // A finger that held still before lifting threw nothing.
    const recent = d.samples.filter(s => s.t >= e.timeStamp - 80)
    const dt = recent.length ? e.timeStamp - recent[0].t : 0
    const vel = dt > 0 ? (recent[0].y - e.clientY) / dt : 0
    const next = released ? settleDetent(this.heightNow, vel, this.peekHeight(), this.fullHeight(), d.from) : d.from
    if (next === 'closed') this.hooks.onClose()
    else this.settle(next)
  }

  private readonly onEdgeDown = (e: PointerEvent): void => {
    if (this.edgeDrag || this.narrow || !this.isOpen || (e.pointerType === 'mouse' && e.button !== 0)) return
    e.preventDefault()
    e.stopPropagation()
    this.edge.setPointerCapture?.(e.pointerId)
    const w0 = this.widthNow || this.el.getBoundingClientRect().width || clampPanelWidth(Math.round(this.vw * 0.32), this.vw)
    this.edgeDrag = { id: e.pointerId, x0: e.clientX, w0, prev: this.panelWidth }
    this.el.classList.add('resizing')
  }

  private readonly onEdgeMove = (e: PointerEvent): void => {
    const d = this.edgeDrag
    if (!d || e.pointerId !== d.id) return
    const next = clampPanelWidth(d.w0 + (d.x0 - e.clientX), this.vw)
    if (next === this.widthNow) return
    this.panelWidth = next
    this.widthNow = next
    this.el.style.width = `${next}px`
    this.hooks.onCover()
  }

  private readonly onEdgeUp = (e: PointerEvent): void => {
    const d = this.edgeDrag
    if (!d || e.pointerId !== d.id) return
    this.edgeDrag = null
    this.el.classList.remove('resizing')
    if (e.type !== 'pointerup') {
      this.panelWidth = d.prev
      this.applyPanelWidth()
      this.hooks.onCover()
      return
    }
    if (this.panelWidth !== null) writePanelWidth(this.panelWidth)
    this.hooks.onSettle(true)
  }
}
