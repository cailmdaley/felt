import { BoardFeed } from '../board/boardFeed.js'
import { daemonErrorMessage, daemonFetch, isDaemonBooting } from '../board/daemonApi.js'
import { FiberSends } from '../board/fiberSends.js'
import { parseCompositeFeed, type CompositeFeed } from '../board/KanbanComposite.js'
import { Archive, LIVE_FEED } from '../board/archive.js'
import { buildKanbanResponseFromComposite } from '../board/KanbanReadModel.js'
import { boardCards, cardNamed, ThreadIndex } from '../board/threads.js'
import type { KanbanCard, KanbanResponse } from '../board/KanbanTypes.js'

/** How often a visible page reads the board again. */
export const POLL_MS = 15_000
/** How often a visible page reads sent files again so new `show` items arrive promptly. */
export const SENDS_POLL_MS = 10_000
/** Same-origin localStorage keys for stale-while-revalidate boot of the live composite feed. */
export const LIVE_FEED_CACHE_KEY = 'shuttle.pages.live-feed.v1'
export const LIVE_FEED_ETAG_KEY = 'shuttle.pages.live-feed.etag.v1'

/**
 * The live read `pages.html` asks for as the document arrives, before any of
 * the bundle has run; the first read of that address takes it in place of its own.
 */
const takeEarlyRead = (url: string): Promise<Response> | undefined => {
  const holder = window as { shuttleLiveRead?: Promise<Response> }
  const early = holder.shuttleLiveRead
  if (url !== LIVE_FEED) return undefined
  delete holder.shuttleLiveRead
  return early
}

/** A tempered or discarded fiber, which a page lists nowhere. */
const archived = (card: KanbanCard): boolean => card.column === 'tempered' || card.column === 'composted'

/**
 * What a page knows of the fleet: the board's cards and their thread graph,
 * read from the composite's live read ({@link LIVE_FEED}) with
 * `If-None-Match` every {@link POLL_MS} while the document is visible and at
 * once when it shows again, classified by the board's own read model; the
 * family's board records (posts and waits), every family's for a page with no
 * fixed fiber of its own; and the fleet's sent files, polled
 * every {@link SENDS_POLL_MS} for a thread's page or when asked (`sends`).
 * Its own fiber is the thread a page shows: fixed for a thread's page, the
 * one beside the list for the Desk ({@link follow}). Tempered and discarded
 * fibers are read from the {@link Archive} only for a page that lists them
 * (`archive`) or whose own fiber the live read does not hold; they are left
 * out of `cards`, all but the page's own, and `response` is the last read
 * whole.
 */
export class PageFeed {
  cards: KanbanCard[] = []
  /** The last read as the board's read model has it, archived fibers included; null before one lands. */
  response: KanbanResponse | null = null
  /** How many reads of the board have landed, an unchanged one included. */
  reads = 0
  index = new ThreadIndex([])
  /** The last read's failure, in words; null once a read lands. */
  failure: string | null = null
  /** Whether a read has landed. */
  loaded = false
  readonly board: BoardFeed
  readonly sends: FiberSends
  private etag: string | null = null
  private timer: number | undefined
  private sendsTimer: number | undefined
  private stopped = false
  /** The latest read; an earlier one that answers after it is dropped. */
  private reading = 0
  private readonly listeners = new Set<() => void>()
  private readonly base: string
  private own: { uid: string; host: string } | undefined
  /** Whether every family's records are read: a page that lists the board, rather than one fixed on a fiber. */
  private readonly wholeBoard: boolean
  private pollsSends: boolean
  private readonly archive: Archive
  private readonly wantsArchive: boolean
  /** The last live read; null before one lands. */
  private live: CompositeFeed | null = null

  constructor(base: string, own?: { uid: string; host: string }, opts: { sends?: boolean; archive?: boolean } = {}) {
    this.base = base
    this.own = own
    this.wholeBoard = !own
    this.pollsSends = !!own || !!opts.sends
    this.wantsArchive = !!opts.archive
    this.archive = new Archive(base, () => { if (this.live) { this.classify(this.live); this.changed() } })
    this.board = new BoardFeed(base)
    this.sends = new FiberSends(base, { intervalMs: SENDS_POLL_MS })
    this.board.subscribe(() => this.changed())
    this.sends.subscribe(() => this.changed())
    this.hydrateCachedLive()
  }

  private hydrateCachedLive(): void {
    if (this.base !== '') return
    try {
      const raw = globalThis.localStorage?.getItem(LIVE_FEED_CACHE_KEY)
      if (!raw) return
      const parsed = parseCompositeFeed(JSON.parse(raw))
      this.live = parsed
      this.etag = globalThis.localStorage?.getItem(LIVE_FEED_ETAG_KEY) || null
      this.classify(parsed)
      this.loaded = true
    } catch {
      // Corrupt or unavailable storage: fall through to the network read cleanly.
    }
  }

  private persistCachedLive(body: unknown, etag: string | null): void {
    if (this.base !== '') return
    try {
      globalThis.localStorage?.setItem(LIVE_FEED_CACHE_KEY, JSON.stringify(body))
      if (etag) globalThis.localStorage?.setItem(LIVE_FEED_ETAG_KEY, etag)
      else globalThis.localStorage?.removeItem(LIVE_FEED_ETAG_KEY)
    } catch {
      // Storage disabled or over quota: skip caching without affecting the live page.
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private changed(): void { for (const listener of this.listeners) listener() }

  /** Starts reading: now if the document is visible, and on every tick and every return to sight after. */
  start(): void {
    this.stopped = false
    document.addEventListener('visibilitychange', this.onVisibility)
    if (this.live) this.readOwn()
    this.wake()
    if (this.pollsSends) this.pollSends(false)
    if (this.wholeBoard) this.board.readBoard()
  }
  stop(): void {
    this.stopped = true
    document.removeEventListener('visibilitychange', this.onVisibility)
    clearTimeout(this.timer)
    clearTimeout(this.sendsTimer)
  }
  /**
   * Shows `own` as the page's own fiber, or none: its card is drawn from the
   * last read at once, its family's records (or the archive, which holds it
   * when the live read does not) are read now, and the sent files from then on.
   */
  follow(own: { uid: string; host: string } | undefined): void {
    this.own = own
    if (own && !this.pollsSends) {
      this.pollsSends = true
      if (this.live) this.pollSends(false)
    }
    if (!this.live) return
    this.classify(this.live)
    this.readOwn()
  }

  /** The page's own card, as the last read has it. */
  card(): KanbanCard | undefined {
    return this.own && cardNamed(this.cards, this.own.uid, this.own.host)
  }

  /** True once both the live feed and (when needed for `own`) the archive have answered. */
  get archiveSettled(): boolean {
    if (!this.loaded) return false
    if (!this.own || this.card()) return true
    return this.reads > 0 && this.archive.settled
  }

  /** Whether `host` is served by this fleet (local composer or a known remote origin). */
  hasOrigin(host: string): boolean {
    if (!this.live || !host) return false
    return host === this.live.host || Object.prototype.hasOwnProperty.call(this.live.origins, host)
  }

  /** Reads the board again now: something this page wrote has landed. */
  refresh(): void {
    this.archive.invalidate()
    this.wake()
  }

  private readonly onVisibility = (): void => {
    this.wake()
    if (this.pollsSends) this.pollSends(true)
  }

  private readonly wake = (): void => {
    clearTimeout(this.timer)
    if (this.stopped || document.visibilityState !== 'visible') return
    void this.read().finally(() => {
      if (this.stopped || document.visibilityState !== 'visible') return
      clearTimeout(this.timer)
      this.timer = window.setTimeout(this.wake, POLL_MS)
    })
  }

  private pollSends(force: boolean): void {
    clearTimeout(this.sendsTimer)
    if (this.stopped || document.visibilityState !== 'visible') return
    void this.sends.refresh(Date.now(), force).catch(() => {}).finally(() => {
      if (this.stopped || document.visibilityState !== 'visible') return
      clearTimeout(this.sendsTimer)
      this.sendsTimer = window.setTimeout(() => this.pollSends(true), SENDS_POLL_MS)
    })
  }

  /** Classifies a live read with what is held of the archive. */
  private classify(live: CompositeFeed): void {
    this.response = buildKanbanResponseFromComposite(this.archive.merge(live))
    const all = boardCards(this.response)
    const own = this.own && cardNamed(all, this.own.uid, this.own.host)
    this.cards = all.filter(card => card === own || !archived(card))
    this.index = new ThreadIndex(this.cards)
  }

  /** What the page's own fiber needs beyond the live read: the archive when the live read leaves it out, and its family's records. */
  private readOwn(): void {
    const own = this.own, live = this.live
    if (!own || !live) return
    if (this.reads > 0 && !live.entries.some(entry => entry.fiber.uid === own.uid || (entry.fiber.id === own.uid && entry.origin === own.host))) this.archive.want()
    const card = this.card()
    if (card) { const root = this.index.rootOf(card); this.board.read([root.uid ?? root.id]) }
  }

  private async read(): Promise<void> {
    const reading = ++this.reading
    try {
      const url = `${this.base}${LIVE_FEED}`
      const headers = new Headers()
      if (this.etag) headers.set('If-None-Match', this.etag)
      const early = takeEarlyRead(url)
      let res = await daemonFetch(url, { headers }, early ? () => early : undefined)
      if (reading !== this.reading) return
      if (res.status === 304 && !this.live) {
        this.etag = null
        res = await daemonFetch(url, {})
        if (reading !== this.reading) return
      }
      if (res.status !== 304) {
        if (!res.ok) throw new Error(`The daemon answered ${res.status}`)
        const body: unknown = await res.json()
        if (reading !== this.reading) return
        this.etag = res.headers.get('ETag')
        this.live = parseCompositeFeed(body)
        this.classify(this.live)
        this.loaded = true
        this.persistCachedLive(body, this.etag)
      }
      this.archive.polled(res.status !== 304)
      if (this.wantsArchive) this.archive.want()
      this.failure = null
      this.reads++
      this.readOwn()
      // The first records are read beside the first board, from `start`.
      if (this.wholeBoard && this.reads > 1) this.board.readBoard()
    } catch (error) {
      if (reading !== this.reading) return
      this.failure = isDaemonBooting(error) ? 'The daemon is starting…' : daemonErrorMessage(error)
    }
    this.changed()
  }
}
