import type { Waits } from '../board/attention.js'
import type { BoardRecord } from '../board/boardFeed.js'
import { DeskDrag } from '../board/deskDrag.js'
import { DeskKeyboard } from '../board/DeskKeyboard.js'
import { DeskMover, MOVE_UNDO_MS } from '../board/deskMover.js'
import { deskDrops } from '../board/deskMoves.js'
import { deskOrder } from '../board/deskOrdering.js'
import '../board/elements/post.css'
import { FleetPulse } from '../board/FleetPulse.js'
import { KanbanSurfaceRenderer } from '../board/KanbanSurfaces.js'
import { captureColumnScroll, restoreColumnScroll } from '../board/KanbanModalShared.js'
import { hasLiveWorker, type KanbanCard } from '../board/KanbanTypes.js'
import { keyIntent } from '../board/keymap.js'
import { stepRows } from '../board/search/stepRows.js'
import { onMobileChange } from '../board/mobile.js'
import { workerOpener } from '../board/sessionHistory.js'
import { holdForMenu } from '../board/longPress.js'
import { lastSaid } from '../board/said.js'
import { cardNamed, ThreadIndex } from '../board/threads.js'
import { blockingDialogOpen } from '../board/views/ViewRegistry.js'
import { ConversationConsole } from '../board/workspace/conversationConsole.js'
import { save, stored } from '../board/workspace/change/changeElements.js'
import type { PageFeed } from './feed.js'
import { go, goToTab } from './go.js'
import { PageActions, pageActsFor } from './pageActions.js'
import { pageHref, parsePageRoute, type PageRoute } from './route.js'
import { rowActs } from './rowActs.js'
import { PageVoice } from './pageVoice.js'
import type { ThreadPage } from './ThreadPage.js'

export interface DeskPageOptions {
  base: string
  route: PageRoute
  /** Opens another page in this one: a browser tab's navigation. */
  navigate(href: string): void
}

interface PaletteItem {
  id: string
  kind: string
  title: string
  subtitle?: string | null
  detail?: string | null
  fiber_id?: string | null
  origin?: string | null
}

type Fiber = { uid: string; host: string }

const PALETTE_STALE_MS = 15_000
/** How long a search waits after a failed palette read; until then it searches the items it has. */
const PALETTE_RETRY_MS = 5_000
/** How often an unchanged Desk is drawn again, so that its rows' ages move. */
const AGES_MS = 60_000
const MAX_SEARCH_RESULTS = 30
/** Where the Desk and a thread do not both fit: the thread stands alone, the Desk behind it (pages.css). */
const ONE_PANE = '(max-width: 899px)'
/** Marks the history entry a thread opened over the whole Desk: back closes it. */
const BESIDE = 'shuttleDeskThread'
/** Where this browser keeps the Desk's share of the split's width, as a drag or its keys leave it. */
const RAIL_KEY = 'shuttle.desk.rail'
/** The Desk's share of the split's width: a third until moved, `step` a key press, and never less than `least` pixels (pages.css). */
const RAIL = { initial: 1 / 3, min: 0.15, max: 0.6, step: 0.02, least: 260 }
/** How many threads read lately stay asleep beside the one shown, so a return to one is instant. */
const KEPT = 2

/**
 * The thread page's code, which the Desk's first paint does without: read when
 * a thread first opens beside it, or once the board has landed, so a click
 * finds it ready.
 */
let ThreadPageClass: typeof ThreadPage | undefined
let threadPageCode: Promise<void> | undefined
const loadThreadPage = (): Promise<void> => threadPageCode ??= import('./ThreadPage.js').then(
  module => { ThreadPageClass = module.ThreadPage },
  (error: unknown) => { threadPageCode = undefined; throw error },
)

/** The board's forms, React among them: read when a new thread is first asked for. */
const loadForms = (): Promise<typeof import('../forms/mountForms.js')> => import('../forms/mountForms.js')

const owned = (card: KanbanCard): Fiber => ({ uid: card.uid ?? card.id, host: card.originId })
const same = (a: Fiber | undefined, b: Fiber): boolean => a?.uid === b.uid && a.host === b.host

/**
 * The Desk, alone at its own address (`/desk`): what is live (Waiting on you,
 * Working, Awaiting review) beside a shelf (Drafts, Resting, Roles &
 * standing), with no workspace, tabs, voice or Rex following. In Rex, clicking
 * a card whose worker Rex holds shows that worker's window ({@link pick}).
 * Clicking any other card or member's line, or ⌥-clicking one, opens that
 * thread beside the Desk (`/desk?f=<uid>@<host>`): the
 * Desk narrows to the column the card stands in, and the thread's page
 * ({@link ThreadPage}) stands to its right; where the two do not fit, the
 * thread stands alone. Another card, or a key moving the selection, opens its
 * thread in the same place; Escape, the browser's back or the thread's
 * `← Desk` return to the whole Desk where it was. Nothing here opens a
 * session but a Console: a row's, the thread's, or `c`. The selected row
 * answers to the lifecycle keys (beside a thread, the thread's page answers
 * them for the same card), a right-click or a held finger on any row opens its lifecycle acts
 * ({@link PageActions}), and under the pointer or a key a row's acts stand in
 * for its age ({@link rowActs}). A row dragged to another section moves there
 * ({@link DeskDrag}), with a few seconds to take it back. Tempered and discarded fibers are omitted by
 * the feed; outside Rex, a compact search bar backed by `/api/v1/palette`
 * searches all threads (including tempered), opening one beside the Desk, or
 * takes its words to the new-thread form. The Desk's `✶` opens that form, the
 * board's own ({@link startThread}), as does an address with `new=<words>`.
 */
export class DeskPage {
  readonly el = document.createElement('main')
  private readonly status = document.createElement('p')
  private readonly deskEl = document.createElement('div')
  private readonly divider = document.createElement('div')
  private readonly threadPane = document.createElement('div')
  private readonly said = document.createElement('p')
  private readonly pulse: FleetPulse
  /** To the Queue, with how many threads wait there: its own tab in Rex, which opens here only when Rex has none. */
  private readonly queueLink = document.createElement('a')
  private readonly feed: PageFeed
  private readonly opts: DeskPageOptions
  private readonly surfaces: KanbanSurfaceRenderer
  private readonly keyboard: DeskKeyboard
  /** The new-thread form is on its way. */
  private starting = false
  private readonly acts: PageActions
  private readonly mover: DeskMover
  private readonly drag: DeskDrag
  /** What waits on the human as the rows standing were drawn: the board's word, less the cards just moved. */
  private waits: Waits = new Map()
  /** The thread graph and the board's records by fiber, as they were drawn. */
  private index = new ThreadIndex([])
  private records = new Map<string, BoardRecord[]>()
  private readonly console: ConversationConsole
  private readonly unsubscribe: () => void
  private readonly stopMobileWatch: () => void
  private readonly stopHold: () => void
  private searchEl?: HTMLDivElement
  private searchInput?: HTMLInputElement
  private searchResults?: HTMLDivElement
  private paletteItems: PaletteItem[] = []
  /** When the palette may be read again. */
  private paletteDueAt = 0
  private paletteInFlight: Promise<void> | null = null
  private saidTimer: number | undefined
  private disposed = false
  /** A render held back by an open menu or dialog, due once it closes. */
  private held = false
  /** What the rows standing were drawn from, and when. */
  private drawn: { from: string; at: number } | null = null
  /** The thread open beside the Desk and the column the Desk narrows to; `placed` once its card's row was drawn. */
  private beside: { fiber: Fiber; page: ThreadPage; column?: string; placed?: boolean } | null = null
  /** The thread last asked to open beside the Desk, shown once the thread page's code is read. */
  private wanted: Fiber | undefined
  /** The threads read before it, newest first, asleep in the pane ({@link ThreadPage.sleep}); the oldest past {@link KEPT} is disposed. */
  private kept: { fiber: Fiber; page: ThreadPage }[] = []
  /** The voice every thread beside the Desk follows. */
  private readonly voice: PageVoice
  /** A back under way to the whole Desk, which passes the thread's other entries on its way. */
  private leaving = false
  /** Where the whole Desk was scrolled when a thread opened beside it. */
  private deskScroll: { top: number; columns: Record<string, number> } | null = null

  constructor(feed: PageFeed, opts: DeskPageOptions) {
    this.feed = feed
    this.opts = opts
    this.voice = new PageVoice(opts.base)
    this.pulse = new FleetPulse(opts.base)
    this.el.className = 'pg-desk'
    this.status.className = 'pg-status'
    this.deskEl.className = 'kbn-desk'
    this.threadPane.className = 'pg-desk-thread'
    // A press anywhere in the thread focuses it, so the keys pressed there are the thread's.
    this.threadPane.tabIndex = -1
    this.threadPane.hidden = true
    this.said.className = 'pg-said'
    this.said.setAttribute('role', 'status')
    this.said.hidden = true
    this.buildDivider()

    const say = (text: string): void => this.say(text)
    this.console = new ConversationConsole({ base: opts.base, openWorker: workerOpener(opts.base, say), say })
    this.acts = new PageActions({ base: opts.base, target: () => this.beside ? undefined : this.selectedCard(), say: text => this.say(text), changed: () => this.feed.refresh(), bareKeys: true, closed: () => { this.pin(); if (this.held) this.render() } })
    this.mover = new DeskMover({
      base: opts.base,
      board: feed.board,
      served: card => cardNamed(this.feed.cards, card.uid ?? card.id, card.originId),
      changed: () => this.render(),
      refresh: () => this.feed.refresh(),
      say: (text, undo) => this.say(text, undo),
    })
    this.drag = new DeskDrag(this.deskEl, {
      card: row => { const card = this.cardOf(row); return card && deskDrops(card).size ? card : undefined },
      drops: deskDrops,
      drop: (card, to) => this.mover.move(card, to),
      ended: () => { if (this.held) this.render() },
    })
    this.surfaces = new KanbanSurfaceRenderer({
      waits: () => this.waits,
      said: card => lastSaid(card, this.index, this.records.get(card.uid ?? card.id) ?? []),
      openDetail: (card, event) => this.pick(card, event),
      clear: card => {
        this.feed.board.clear(card.uid ?? card.id)
      },
      acts: card => this.mover.moving(card) ? null : rowActs(card, this.acts, this.console),
      onNewIdeaClick: () => { void this.startThread() },
    })
    // A press on `✶` reads the form's code, so the form is on its way before the finger lifts.
    this.deskEl.addEventListener('pointerdown', event => {
      if (event.target instanceof Element && event.target.closest('.kbn-col-action-idea')) void loadForms().catch(() => { /* The click asks again and says so. */ })
    })

    this.keyboard = new DeskKeyboard(this.deskEl, address => this.open({ uid: address.uid, host: address.origin }))
    this.deskEl.addEventListener('contextmenu', this.onContextMenu)
    this.stopHold = holdForMenu(this.deskEl)
    // Beside a thread the row drawn selected is the thread's: a press that opens nothing (a row's act) leaves it there.
    this.deskEl.addEventListener('click', () => this.pin())

    if (!this.opts.route.inRex) {
      this.buildSearch()
      document.addEventListener('click', this.onDocumentClick)
    }
    this.queueLink.className = 'pg-desk-queue'
    this.queueLink.href = pageHref(window.location.href, 'queue')
    this.queueLink.title = 'Go through what waits on you, one thread at a time'
    this.queueLink.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      const here = (): void => this.opts.navigate(this.queueLink.href)
      if (this.opts.route.inRex) goToTab(opts.base, 'queue').then(answer => { if (!answer.went) here() }, here)
      else here()
    })
    const bar = document.createElement('div')
    bar.className = 'pg-desk-bar'
    bar.append(...this.searchEl ? [this.searchEl] : [], this.queueLink)
    this.el.append(this.status, bar, this.deskEl, this.divider, this.threadPane, this.pulse.el, this.said)

    document.addEventListener('keydown', this.onKeydown)
    window.addEventListener('popstate', this.onPop)
    this.stopMobileWatch = onMobileChange(() => { if (this.feed.loaded) this.render() })
    this.unsubscribe = feed.subscribe(() => this.render(false))
    this.render()
    if (opts.route.fiber) this.show(opts.route.fiber)
    if (opts.route.start !== undefined) {
      // Once: a reload, or a back to this entry, is the Desk.
      window.history.replaceState(window.history.state, '', pageHref(window.location.href, 'desk', opts.route.fiber))
      void this.startThread(opts.route.start)
    }
  }

  /**
   * Draws the Desk. The feed's own word (`always` false) comes several times a
   * minute, mostly with nothing new, and then leaves the rows that stand.
   */
  render(always = true): void {
    if (this.disposed) return
    if (!this.beside) document.title = 'Desk'
    if (!this.feed.loaded) {
      this.deskEl.hidden = true
      this.status.hidden = false
      this.status.textContent = this.feed.failure ?? 'Reading the board…'
      return
    }
    this.deskEl.hidden = false
    void loadThreadPage().catch(() => { /* A thread opened later asks again. */ })
    this.status.hidden = !this.feed.failure
    if (this.feed.failure) this.status.textContent = this.feed.failure

    const drawn = this.mover.draw(this.feed.cards, this.feed.board.waiting), records = this.feed.board.boardRecords()
    const from = JSON.stringify([this.feed.cards, [...this.feed.board.waiting], drawn.from, records.length]), now = Date.now()
    if (!always && this.drawn?.from === from && now - this.drawn.at < AGES_MS) { this.held = false; return }

    // A menu or dialog over the Desk holds its rows: one is its anchor, and where focus returns. So does a row in the air.
    this.held = !!this.deskEl.firstChild && (blockingDialogOpen() || this.drag.active)
    if (this.held) return

    const scroll = this.captureScroll()
    const focused = this.keyboard.focusedRow()
    this.waits = drawn.waits
    this.index = drawn.from ? new ThreadIndex(drawn.cards) : this.feed.index
    this.records = new Map()
    for (const record of records) {
      const own = this.records.get(record.fiber!)
      if (own) own.push(record)
      else this.records.set(record.fiber!, [record])
    }
    const order = deskOrder(this.index, this.waits)
    const waiting = [...order.sections.waiting, ...order.sections.review].reduce((sum, family) => sum + family.waits.length, 0)
    this.queueLink.textContent = waiting ? `Queue · ${waiting}` : 'Queue'
    this.deskEl.replaceChildren(this.surfaces.renderDesk(order))
    this.drawn = { from, at: now }
    const arrived = this.narrow()
    this.restoreScroll(scroll)
    this.keyboard.refresh(arrived)
    this.keyboard.refocus(focused)
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.saidTimer)
    document.removeEventListener('keydown', this.onKeydown)
    window.removeEventListener('popstate', this.onPop)
    if (this.searchEl) document.removeEventListener('click', this.onDocumentClick)
    this.stopMobileWatch()
    this.stopHold()
    this.unsubscribe()
    this.keyboard.dispose()
    this.drag.dispose()
    this.mover.dispose()
    this.acts.dispose()
    this.beside?.page.dispose()
    for (const { page } of this.kept) page.dispose()
    this.pulse.dispose()
    this.voice.dispose()
  }

  /**
   * A click on a card. In Rex, a live worker Rex holds is shown in its own
   * window (`go`, which opens nothing new for it); anything else, a worker Rex
   * could not show, or an ⌥-click, opens the thread beside the Desk.
   */
  private pick(card: KanbanCard, event?: MouseEvent): void {
    const fiber = owned(card)
    if (!this.opts.route.inRex || event?.altKey || !hasLiveWorker(card) || card.terminalBackend !== 'rex') { this.open(fiber); return }
    go(this.opts.base, fiber, { liveOnly: true }).then(
      answer => { if (!answer.went) this.open(fiber) },
      (error: unknown) => this.say(error instanceof Error ? error.message : String(error)),
    )
  }

  /** A card's thread opens beside the Desk: in a history entry above the whole Desk's, or in place of the one open. */
  private open(fiber: Fiber): void {
    const href = pageHref(window.location.href, 'desk', fiber)
    if (this.beside) window.history.replaceState(window.history.state, '', href)
    else window.history.pushState({ [BESIDE]: true }, '', href)
    this.show(fiber)
  }

  /** Shows `fiber`'s thread beside the Desk, its card selected. */
  private show(fiber: Fiber): void {
    this.wanted = fiber
    if (same(this.beside?.fiber, fiber)) return
    const ThreadPage = ThreadPageClass
    if (!ThreadPage) {
      void loadThreadPage().then(
        () => { if (!this.disposed && same(this.wanted, fiber)) this.show(fiber) },
        (error: unknown) => this.say(`Could not load the thread: ${error instanceof Error ? error.message : String(error)}`),
      )
      return
    }
    if (!this.beside) this.deskScroll = this.captureScroll()
    const column = this.beside?.column
    this.keep()
    this.feed.follow(fiber)
    const at = this.kept.findIndex(each => same(each.fiber, fiber))
    const page = at < 0 ? new ThreadPage(this.feed, { base: this.opts.base, route: { page: 'thread', fiber, inRex: false, inMap: false }, navigate: this.within, voice: this.voice }) : this.kept.splice(at, 1)[0].page
    this.beside = { fiber, page, column }
    if (at < 0) this.threadPane.append(page.el)
    else page.wake()
    this.threadPane.hidden = false
    this.el.toggleAttribute('data-split', true)
    this.pin()
    this.render()
  }

  /** The thread beside the Desk goes to sleep among those kept, and the oldest past {@link KEPT} goes. */
  private keep(): void {
    if (!this.beside) return
    this.beside.page.sleep()
    this.kept.unshift({ fiber: this.beside.fiber, page: this.beside.page })
    this.beside = null
    for (const { page } of this.kept.splice(KEPT)) { page.dispose(); page.el.remove() }
  }

  /** Beside a thread, its card is the row drawn selected. */
  private pin(): void {
    const fiber = this.beside?.fiber, selected = this.keyboard.selection
    if (fiber && !(selected?.uid === fiber.uid && selected.origin === fiber.host)) this.keyboard.select({ uid: fiber.uid, origin: fiber.host }, false)
  }

  /** Back to the whole Desk: the history entry the thread opened goes, or a thread opened at its own address gives way to the Desk's. */
  private leave(): void {
    if (this.leaving) return
    if ((window.history.state as Record<string, unknown> | null)?.[BESIDE]) {
      this.leaving = true
      window.history.back()
      return
    }
    window.history.replaceState(null, '', pageHref(window.location.href, 'desk'))
    this.close()
  }

  /** The whole Desk again, scrolled where it was, the card last read selected. */
  private close(): void {
    this.wanted = undefined
    const beside = this.beside
    if (!beside) return
    this.keep()
    this.threadPane.hidden = true
    this.el.removeAttribute('data-split')
    this.feed.follow(undefined)
    this.render()
    if (this.deskScroll) this.restoreScroll(this.deskScroll)
    this.keyboard.select({ uid: beside.fiber.uid, origin: beside.fiber.host }, false)
    this.keyboard.focusSelection()
  }

  /**
   * Beside a thread the Desk is one column: the one its card stands in, else
   * the one it stood in, else Waiting on you. True the first time the card's
   * row is drawn, to bring it into sight.
   */
  private narrow(): boolean {
    const beside = this.beside
    if (!beside) {
      for (const column of this.deskEl.querySelectorAll<HTMLElement>('.kbn-col[data-column]')) column.hidden = false
      return false
    }
    const row = [...this.deskEl.querySelectorAll<HTMLElement>('[data-card-uid]')].find(el => el.dataset.cardUid === beside.fiber.uid && el.dataset.cardOrigin === beside.fiber.host)
    beside.column = row?.closest<HTMLElement>('.kbn-col')?.dataset.column ?? beside.column ?? 'waiting'
    for (const column of this.deskEl.querySelectorAll<HTMLElement>('.kbn-col[data-column]')) column.hidden = column.dataset.column !== beside.column
    if (!row || beside.placed) return false
    beside.placed = true
    return true
  }

  /** Where the thread beside the Desk goes: another thread opens in its place, the Desk closes it, any other page is the browser's. */
  private readonly within = (href: string): void => {
    const route = parsePageRoute(new URL(href))
    if (route.page === 'thread' && route.fiber) this.open(route.fiber)
    else if (route.page === 'desk') this.leave()
    else this.opts.navigate(href)
  }

  /** The browser's back and forward: the address names the thread beside the Desk, or none. A back to the whole Desk goes on past the thread's other entries. */
  private readonly onPop = (): void => {
    const route = parsePageRoute(window.location)
    const leaving = this.leaving
    this.leaving = false
    if (leaving && route.fiber) { this.leave(); return }
    if (route.fiber) this.show(route.fiber)
    else this.close()
  }

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (blockingDialogOpen()) return
    if (this.searchEl && (this.searchEl.contains(document.activeElement) || (event.target instanceof Node && this.searchEl.contains(event.target)))) {
      return
    }
    if (event.key === 'z' && !event.metaKey && !event.ctrlKey && !event.altKey && !this.threadPane.contains(event.target as Node) && this.mover.undo()) { event.preventDefault(); return }
    const intent = keyIntent(event, 'desk')
    if (!intent) return
    if (intent === 'conversation') {
      const card = this.beside ? this.feed.card() : this.selectedCard()
      if (!card) return
      event.preventDefault()
      this.console.open(card)
      return
    }
    if (this.beside) {
      // A thread keeps the keys pressed in it, and standing alone keeps them all, its page acting on its card; Escape returns to the whole Desk from anywhere.
      const thread = this.threadPane.contains(event.target as Node) || window.matchMedia(ONE_PANE).matches
      if (intent === 'back' && (!thread || event.key === 'Escape')) { event.preventDefault(); this.leave(); return }
      if (thread) return
    }
    if (!this.keyboard.handle(intent)) return
    event.preventDefault()
    const selected = this.keyboard.selection
    if (this.beside && selected) { this.open({ uid: selected.uid, host: selected.origin }); this.keyboard.focusSelection() }
  }

  /** The card of the row drawn selected, the one in focus among them: what a lifecycle key acts on, but from the search. */
  private selectedCard(): KanbanCard | undefined {
    if (this.searchEl?.contains(document.activeElement)) return undefined
    return this.cardOf(this.keyboard.selectedRow)
  }

  private cardOf(row: HTMLElement | null): KanbanCard | undefined {
    const card = row ? cardNamed(this.feed.cards, row.dataset.cardUid!, row.dataset.cardOrigin!) : undefined
    // A card on its way elsewhere takes no other act until it has landed.
    return card && !this.mover.moving(card) ? card : undefined
  }

  private readonly onContextMenu = (event: MouseEvent): void => {
    if (!(event.target instanceof Element)) return
    const row = event.target.closest<HTMLElement>('[data-card-uid]')
    const card = this.cardOf(row)
    if (!row || !card || !pageActsFor(card).length) return
    event.preventDefault()
    this.keyboard.select({ uid: row.dataset.cardUid!, origin: row.dataset.cardOrigin!, ...row.hasAttribute('data-desk-line') ? { line: true } : {} }, false)
    this.keyboard.focusSelection()
    this.acts.menu(card, row, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined)
  }

  private readonly onDocumentClick = (event: MouseEvent): void => {
    if (!this.searchEl || !this.searchResults || this.searchResults.hidden) return
    if (event.target instanceof Node && this.searchEl.contains(event.target)) return
    this.showResults(false)
  }

  private buildSearch(): void {
    const wrap = document.createElement('div')
    wrap.className = 'pg-desk-search'

    const input = document.createElement('input')
    input.type = 'search'
    input.className = 'pg-desk-search-input'
    input.placeholder = 'Search all threads (including tempered)…'
    input.setAttribute('aria-label', 'Search all threads')
    input.autocomplete = 'off'
    input.spellcheck = false
    input.setAttribute('role', 'combobox')
    input.setAttribute('aria-haspopup', 'listbox')
    input.setAttribute('aria-controls', 'pg-desk-search-results')
    input.setAttribute('aria-expanded', 'false')

    const results = document.createElement('div')
    results.className = 'pg-desk-search-results'
    results.id = 'pg-desk-search-results'
    results.setAttribute('role', 'listbox')
    results.setAttribute('aria-label', 'Threads found')
    results.hidden = true

    input.addEventListener('focus', () => {
      void this.ensurePalette()
      this.renderSearchResults()
    })
    input.addEventListener('input', () => {
      void this.ensurePalette()
      this.renderSearchResults()
    })
    wrap.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault()
        this.clearSearch()
        input.focus()
        return
      }
      if (results.hidden && event.key === 'ArrowDown') this.renderSearchResults()
      if (stepRows(event, input, results)) event.preventDefault()
    })

    wrap.append(input, results)
    this.searchEl = wrap
    this.searchInput = input
    this.searchResults = results
  }

  private async ensurePalette(): Promise<void> {
    if (this.paletteInFlight) return this.paletteInFlight
    if (Date.now() < this.paletteDueAt) return

    let wait = PALETTE_RETRY_MS
    const request = fetch(`${this.opts.base}/api/v1/palette`)
      .then(async response => {
        if (!response.ok) return
        const payload = await response.json() as { items?: unknown }
        if (!Array.isArray(payload.items)) return
        this.paletteItems = payload.items.filter(
          (item): item is PaletteItem =>
            typeof item === 'object' && item !== null &&
            ((item as PaletteItem).kind === 'thread' || (item as PaletteItem).kind === 'channel') &&
            typeof (item as PaletteItem).fiber_id === 'string' &&
            (item as PaletteItem).fiber_id!.length > 0 &&
            typeof (item as PaletteItem).origin === 'string' &&
            (item as PaletteItem).origin!.length > 0,
        )
        wait = PALETTE_STALE_MS
        if (!this.disposed) this.renderSearchResults()
      })
      .catch(() => { /* Keep previous items; capture row still works. */ })
      .finally(() => { this.paletteInFlight = null; this.paletteDueAt = Date.now() + wait })

    this.paletteInFlight = request
    return request
  }

  private renderSearchResults(): void {
    if (!this.searchInput || !this.searchResults) return
    const query = this.searchInput.value.trim()
    if (!query) { this.showResults(false); this.searchResults.replaceChildren(); return }

    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
    const matches: PaletteItem[] = []
    for (const item of this.paletteItems) {
      const hay = `${item.title ?? ''} ${item.subtitle ?? ''} ${item.detail ?? ''}`.toLowerCase()
      if (tokens.every(token => hay.includes(token))) {
        matches.push(item)
        if (matches.length >= MAX_SEARCH_RESULTS) break
      }
    }

    const fragment = document.createDocumentFragment()
    for (const item of matches) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'pg-desk-search-item'
      btn.setAttribute('role', 'option')
      btn.dataset.found = `${item.fiber_id}@${item.origin}`

      const main = document.createElement('span')
      main.className = 'pg-desk-search-main'

      const title = document.createElement('span')
      title.className = 'pg-desk-search-title'
      title.textContent = item.title
      main.append(title)

      if (item.subtitle) {
        const sub = document.createElement('span')
        sub.className = 'pg-desk-search-sub'
        sub.textContent = item.subtitle
        main.append(sub)
      }

      btn.append(main)

      if (item.detail) {
        const badge = document.createElement('span')
        badge.className = 'pg-desk-search-badge'
        badge.textContent = item.detail
        btn.append(badge)
      }

      btn.addEventListener('click', () => {
        this.clearSearch()
        this.open({ uid: item.fiber_id!, host: item.origin! })
      })

      fragment.append(btn)
    }

    const captureBtn = document.createElement('button')
    captureBtn.type = 'button'
    captureBtn.className = 'pg-desk-search-item pg-desk-search-capture'
    captureBtn.setAttribute('role', 'option')
    captureBtn.dataset.found = 'capture'

    const captureTitle = document.createElement('span')
    captureTitle.className = 'pg-desk-search-title'
    captureTitle.textContent = `Start new thread: “${query}”`

    const captureBadge = document.createElement('span')
    captureBadge.className = 'pg-desk-search-badge'
    captureBadge.textContent = 'capture'

    captureBtn.append(captureTitle, captureBadge)
    captureBtn.addEventListener('click', () => {
      this.clearSearch()
      void this.startThread(query)
    })
    fragment.append(captureBtn)

    // The threads can land while a row holds the focus: it stays on that row, or goes back to the field with the row gone.
    const held = this.searchResults.querySelector<HTMLElement>(':focus')?.dataset.found
    this.searchResults.replaceChildren(fragment)
    this.showResults(true)
    if (held) ([...this.searchResults.querySelectorAll('button')].find(row => row.dataset.found === held) ?? this.searchInput).focus()
  }

  private showResults(open: boolean): void {
    this.searchResults!.hidden = !open
    this.searchInput!.setAttribute('aria-expanded', String(open))
  }

  private clearSearch(): void {
    if (!this.searchInput || !this.searchResults) return
    this.searchInput.value = ''
    this.showResults(false)
    this.searchResults.replaceChildren()
  }

  /**
   * Opens the new-thread form the board's `✶` opens, over the Desk, holding
   * `words`. Its code, React included, is read on the first press.
   */
  private async startThread(words = ''): Promise<void> {
    if (this.starting) return
    this.starting = true
    const slow = setTimeout(() => this.say('Opening the form…'), 500)
    try {
      const { openCapture } = await loadForms()
      await openCapture({ shuttleBase: this.opts.base, board: this.feed.composite ?? undefined, start: { words }, onResult: text => this.say(text) })
    } catch {
      this.say('Couldn’t load the form; reload the page')
    } finally {
      clearTimeout(slow)
      this.starting = false
    }
  }

  /** The line between the Desk and the thread, which a drag moves, and ←, →, Home and End while it holds the focus: the Desk's share is kept for this browser. */
  private buildDivider(): void {
    const divider = this.divider
    divider.className = 'pg-desk-divider'
    divider.setAttribute('role', 'separator')
    divider.setAttribute('aria-orientation', 'vertical')
    divider.setAttribute('aria-label', 'Width of the Desk')
    divider.setAttribute('aria-valuemin', String(RAIL.min * 100))
    divider.setAttribute('aria-valuemax', String(RAIL.max * 100))
    divider.tabIndex = 0
    const share = (at: number): number => Math.min(RAIL.max, Math.max(RAIL.min, at))
    const place = (at: number): void => {
      this.el.style.setProperty('--pg-rail', `${(share(at) * 100).toFixed(2)}%`)
      divider.setAttribute('aria-valuenow', String(Math.round(share(at) * 100)))
    }
    place(stored(RAIL_KEY, RAIL.initial))
    divider.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      event.preventDefault(); event.stopPropagation()
      // From where the line stands: a narrow window holds the Desk wider than the share kept.
      const drawn = Math.max(stored(RAIL_KEY, RAIL.initial), RAIL.least / (this.el.clientWidth || Infinity))
      const at = share(event.key === 'Home' ? RAIL.min : event.key === 'End' ? RAIL.max : drawn + (event.key === 'ArrowLeft' ? -RAIL.step : RAIL.step))
      place(at)
      save(RAIL_KEY, at)
    })
    divider.addEventListener('pointerdown', down => {
      down.preventDefault()
      divider.setPointerCapture(down.pointerId)
      // A framed page under the pointer would keep the moves.
      this.el.toggleAttribute('data-resizing', true)
      let at = stored(RAIL_KEY, RAIL.initial)
      const move = (event: PointerEvent): void => {
        const box = this.el.getBoundingClientRect()
        at = share((event.clientX - box.left) / box.width)
        place(at)
      }
      divider.addEventListener('pointermove', move)
      divider.addEventListener('lostpointercapture', () => {
        divider.removeEventListener('pointermove', move)
        this.el.removeAttribute('data-resizing')
        save(RAIL_KEY, at)
      }, { once: true })
    })
  }

  private say(text: string, undo?: () => void): void {
    if (this.disposed) return
    clearTimeout(this.saidTimer)
    this.said.textContent = text
    if (undo) {
      const back = document.createElement('button')
      back.type = 'button'
      back.textContent = 'Undo (z)'
      back.addEventListener('click', undo)
      this.said.append(back)
    }
    this.said.hidden = false
    this.saidTimer = window.setTimeout(() => { this.said.hidden = true }, undo ? MOVE_UNDO_MS : 4_000)
  }

  private captureScroll(): { top: number; columns: Record<string, number> } {
    return { top: this.el.scrollTop, columns: captureColumnScroll(this.deskEl) }
  }

  private restoreScroll(snapshot: { top: number; columns: Record<string, number> }): void {
    this.el.scrollTop = snapshot.top
    restoreColumnScroll(this.deskEl, snapshot.columns)
  }
}
