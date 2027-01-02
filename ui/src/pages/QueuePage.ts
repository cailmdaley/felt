import { clearable, wantOf, wantReach, type Want } from '../board/attention.js'
import { deskOrder } from '../board/deskOrdering.js'
import { shouldForwardDocumentKey } from '../board/keymap.js'
import type { KanbanCard } from '../board/KanbanTypes.js'
import { cardNamed } from '../board/threads.js'
import { blockingDialogOpen } from '../board/views/ViewRegistry.js'
import type { PageFeed } from './feed.js'
import { PageVoice } from './pageVoice.js'
import { pageHref, parsePageRoute, type PageRoute } from './route.js'
import { ThreadPage } from './ThreadPage.js'

export interface QueuePageOptions {
  base: string
  route: PageRoute
  /** Opens another page in this one: a browser tab's navigation. */
  navigate(href: string): void
}

type Fiber = { uid: string; host: string }

/** How many threads stay drawn, the one shown among them, so a step back is instant. */
const KEPT = 3

const owned = (card: KanbanCard): Fiber => ({ uid: card.uid ?? card.id, host: card.originId })

/**
 * The Queue (`/queue`): every thread that waits on the human, one at a time,
 * those the Desk lists under Waiting on you and then Awaiting review, in its
 * order. Each is its own thread page ({@link ThreadPage}), open on its
 * tapestry under all it asks or says, with the thread's reply box, choices
 * and verdicts. Answering one (a reply, a choice, a verdict, its post marked
 * read) moves on to the next; Previous goes back through what was seen,
 * answered or not. What was passed over comes round again after the rest, and
 * an answered thread only once it has something new to say. The address names
 * the thread shown, so a reload stays on it.
 */
export class QueuePage {
  readonly el = document.createElement('main')
  private readonly bar = document.createElement('div')
  private readonly back = document.createElement('a')
  private readonly prev: HTMLButtonElement
  private readonly place = document.createElement('span')
  private readonly nextBtn: HTMLButtonElement
  private readonly read: HTMLButtonElement
  private readonly pane = document.createElement('div')
  private readonly end = document.createElement('section')
  private readonly endWords = document.createElement('p')
  private readonly said = document.createElement('p')
  private readonly feed: PageFeed
  private readonly opts: QueuePageOptions
  private readonly voice: PageVoice
  private readonly unsubscribe: () => void
  /** The threads shown so far, in order, and which is on screen; past the last, none is. */
  private readonly seen: Fiber[] = []
  private at = 0
  /** What each answered thread was waiting with: it waits again only with something later, or of another kind (a close under a post). */
  private readonly answered = new Map<string, { kind: Want['kind']; reach: number }>()
  /** The threads drawn, the latest shown first. */
  private pages: { fiber: Fiber; page: ThreadPage }[] = []
  private saidTimer: number | undefined
  private disposed = false

  constructor(feed: PageFeed, opts: QueuePageOptions) {
    this.feed = feed
    this.opts = opts
    this.voice = new PageVoice(opts.base)
    this.el.className = 'pg-queue'
    this.bar.className = 'pg-queue-bar'
    this.back.className = 'pg-back'
    this.back.href = pageHref(window.location.href, 'desk')
    this.back.textContent = '← Desk'
    // In Rex the Desk is the tab beside this one.
    this.back.hidden = opts.route.inRex
    this.back.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      opts.navigate(this.back.href)
    })
    this.prev = button('‹', 'Previous (k or ←)', () => this.step(-1))
    this.nextBtn = button('›', 'Next (j or →)', () => this.step(1))
    this.place.className = 'pg-queue-place'
    this.place.setAttribute('aria-live', 'polite')
    this.read = button('Mark read', 'Read, nothing to answer', () => this.markRead())
    this.read.classList.add('pg-queue-read')
    this.bar.append(this.back, this.prev, this.place, this.nextBtn, this.read)
    this.pane.className = 'pg-queue-pane'
    this.end.className = 'pg-queue-end'
    this.end.append(this.endWords)
    this.said.className = 'pg-said'
    this.said.setAttribute('role', 'status')
    this.said.hidden = true
    this.el.append(this.pane, this.end, this.said)
    document.addEventListener('keydown', this.onKeydown)
    this.unsubscribe = feed.subscribe(() => this.render())
    if (opts.route.fiber) this.show(opts.route.fiber)
    this.render()
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.saidTimer)
    document.removeEventListener('keydown', this.onKeydown)
    this.unsubscribe()
    for (const { page } of this.pages) page.dispose()
    this.voice.dispose()
  }

  private get current(): Fiber | undefined { return this.seen[this.at] }

  /** What waits on the human and is not yet answered here, in the Desk's order. */
  private waiting(): Fiber[] {
    const { waiting, review } = deskOrder(this.feed.index, this.feed.board.waiting).sections
    return [...waiting, ...review].flatMap(family => family.waits).filter(({ card, want }) => this.open(card, want)).map(({ card }) => owned(card))
  }

  /** Whether what a card waits with is still to be answered here. */
  private open(card: KanbanCard, want: Want): boolean {
    const answered = this.answered.get(this.key(owned(card)))
    return !answered || answered.kind !== want.kind || wantReach(card, want, this.feed.board.waiting) > answered.reach
  }

  /** One name for a thread, whichever host it was asked for by. */
  private key(fiber: Fiber): string {
    const card = cardNamed(this.feed.cards, fiber.uid, fiber.host), { uid, host } = card ? owned(card) : fiber
    return `${uid}@${host}`
  }

  /** Where Next goes: on through what was seen and still waits, then what was not seen, then round to what was passed over. */
  private following(waiting: Fiber[]): { seen: number } | { fresh: Fiber } | undefined {
    const keys = new Set(waiting.map(each => this.key(each))), here = this.current && this.key(this.current)
    const still = (fiber: Fiber): boolean => this.key(fiber) !== here && keys.has(this.key(fiber))
    const ahead = this.seen.findIndex((fiber, at) => at > this.at && still(fiber))
    if (ahead >= 0) return { seen: ahead }
    const seen = new Set(this.seen.map(each => this.key(each))), fresh = waiting.find(fiber => !seen.has(this.key(fiber)))
    if (fresh) return { fresh }
    const passed = this.seen.findIndex(still)
    return passed >= 0 ? { seen: passed } : undefined
  }

  private step(by: 1 | -1): void {
    if (by < 0) {
      if (this.at === 0) return
      this.at--
    } else {
      const to = this.following(this.waiting())
      if (!to) return
      if ('seen' in to) this.at = to.seen
      else { this.at = this.seen.length; this.seen.push(to.fresh) }
    }
    this.draw()
  }

  /** Shows `fiber` after the one on screen, which Previous returns to; one seen before moves here. */
  private show(fiber: Fiber): void {
    const key = this.key(fiber)
    if (this.current && this.key(this.current) === key) return
    const before = this.seen.findIndex(each => this.key(each) === key)
    if (before >= 0) {
      this.seen.splice(before, 1)
      if (before < this.at) this.at--
    }
    this.at = this.current ? this.at + 1 : this.seen.length
    this.seen.splice(this.at, 0, fiber)
    this.draw()
  }

  /** The thread on screen is answered: the next comes up, or the end when none is left. */
  private answer(fiber: Fiber): void {
    const card = cardNamed(this.feed.cards, fiber.uid, fiber.host), waits = this.feed.board.waiting, want = card && wantOf(card, waits)
    if (card && want) this.answered.set(this.key(fiber), { kind: want.kind, reach: wantReach(card, want, waits) })
    // An answer that lands after the human has moved on moves nothing.
    if (!this.current || this.key(this.current) !== this.key(fiber)) { this.render(); return }
    if (this.following(this.waiting())) this.step(1)
    else { this.at = this.seen.length; this.draw() }
  }

  private markRead(): void {
    const fiber = this.current
    if (!fiber) return
    // Answered first: clearing it takes away what it waited with.
    this.answer(fiber)
    this.feed.board.clear(fiber.uid)
  }

  /** Puts the current thread's page on screen, drawing it if it is not among those kept. */
  private draw(): void {
    const fiber = this.current
    this.pages[0]?.page.sleep()
    window.history.replaceState(window.history.state, '', pageHref(window.location.href, 'queue', fiber))
    this.feed.follow(fiber)
    if (fiber) {
      const at = this.pages.findIndex(each => this.key(each.fiber) === this.key(fiber))
      const shown = at < 0 ? { fiber, page: this.thread(fiber) } : this.pages.splice(at, 1)[0]
      this.pages.unshift(shown)
      shown.page.seat(this.bar)
      if (at >= 0) shown.page.wake()
      // A page holding words not sent stays however long ago it was shown.
      this.pages = this.pages.filter((each, i) => {
        if (i < KEPT || each.page.drafting) return true
        each.page.dispose()
        each.page.el.remove()
        return false
      })
    }
    this.render()
  }

  private thread(fiber: Fiber): ThreadPage {
    const page = new ThreadPage(this.feed, {
      base: this.opts.base,
      route: { page: 'thread', fiber, inRex: false, inMap: false, tapestry: true },
      navigate: this.within,
      voice: this.voice,
      pager: { answered: () => this.answer(fiber), say: text => this.say(text) },
    })
    this.pane.append(page.el)
    return page
  }

  /** Where a thread's links go: another thread opens here, after it; any other page is the browser's. */
  private readonly within = (href: string): void => {
    const route = parsePageRoute(new URL(href))
    if (route.page === 'thread' && route.fiber) this.show(route.fiber)
    else this.opts.navigate(href)
  }

  private render(): void {
    if (this.disposed) return
    // The cards held from the last visit are old, and the board's own word on what waits comes apart from them: the order is the Desk's once both are read.
    const ready = this.feed.reads > 0 && (this.feed.board.knowsRead || this.feed.reads > 1)
    const waiting = ready ? this.waiting() : []
    if (!this.current && waiting.length) { this.step(1); return }
    const fiber = this.current, card = fiber && cardNamed(this.feed.cards, fiber.uid, fiber.host)
    const seen = new Set(this.seen.map(each => this.key(each))), total = this.seen.length + waiting.filter(each => !seen.has(this.key(each))).length
    const want = card ? wantOf(card, this.feed.board.waiting) : null
    this.pane.hidden = !fiber
    this.end.hidden = !!fiber
    if (!fiber) {
      document.title = 'Queue'
      this.endWords.textContent = ready ? 'Nothing waits on you.' : this.feed.failure ?? 'Reading the board…'
      if (this.bar.parentElement !== this.end) this.end.prepend(this.bar)
    }
    this.place.textContent = !ready ? '' : fiber ? `${this.at + 1} of ${total}` : total ? 'Done' : ''
    this.prev.disabled = this.at === 0
    this.nextBtn.disabled = !ready || !this.following(waiting)
    this.read.hidden = !card || !want || !clearable(want) || !this.open(card, want)
  }

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || blockingDialogOpen() || !shouldForwardDocumentKey(event)) return
    const by = ({ j: 1, ArrowRight: 1, k: -1, ArrowLeft: -1 } as const)[event.key as 'j']
    if (!by) return
    event.preventDefault()
    this.step(by as 1 | -1)
  }

  private say(text: string): void {
    if (this.disposed) return
    clearTimeout(this.saidTimer)
    this.said.textContent = text
    this.said.hidden = false
    this.saidTimer = window.setTimeout(() => { this.said.hidden = true }, 4_000)
  }
}

function button(text: string, title: string, run: () => void): HTMLButtonElement {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = 'pg-queue-btn'
  el.textContent = text
  el.title = title
  if (text.length === 1) el.setAttribute('aria-label', title.split(' (')[0])
  el.addEventListener('click', run)
  return el
}
