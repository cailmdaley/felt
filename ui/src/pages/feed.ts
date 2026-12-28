import { BoardFeed } from '../board/boardFeed.js'
import { daemonErrorMessage } from '../board/daemonApi.js'
import { FiberSends } from '../board/fiberSends.js'
import type { CompositeFeed } from '../board/KanbanComposite.js'
import { Archive } from '../board/archive.js'
import { LiveFeed, POLL_MS } from '../board/liveFeed.js'
import { buildKanbanResponseFromComposite } from '../board/KanbanReadModel.js'
import { boardCards, cardNamed, ThreadIndex } from '../board/threads.js'
import type { KanbanCard, KanbanResponse } from '../board/KanbanTypes.js'

export { POLL_MS }
/** How often a visible page reads sent files again so new `show` items arrive promptly. */
export const SENDS_POLL_MS = 10_000
/** Same-origin localStorage keys for stale-while-revalidate boot of the live composite feed. */
export const LIVE_FEED_CACHE_KEY = 'shuttle.pages.live-feed.v1'
export const LIVE_FEED_ETAG_KEY = 'shuttle.pages.live-feed.etag.v1'
/** Same-origin localStorage map of `uid@host -> reportPath` for early tapestry prefetch on `/thread`. */
export const TAPESTRY_PATHS_CACHE_KEY = 'shuttle.pages.tapestry-paths.v1'

/**
 * The live read `pages.html` asks for as the document arrives, before any of
 * the bundle has run; the first read takes it in place of its own.
 */
const takeEarlyRead = (): Promise<Response> | undefined => {
  const holder = window as { shuttleLiveRead?: Promise<Response> }
  const early = holder.shuttleLiveRead
  delete holder.shuttleLiveRead
  return early
}

/** A tempered or discarded fiber, which a page lists nowhere. */
const archived = (card: KanbanCard): boolean => card.column === 'tempered' || card.column === 'composted'

/**
 * What a page knows of the fleet: the board's cards and their thread graph,
 * read from the {@link LiveFeed}, classified by the board's own read model; the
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
  private sendsTimer: number | undefined
  private stopped = false
  private readonly listeners = new Set<() => void>()
  private readonly base: string
  private own: { uid: string; host: string } | undefined
  /** Whether every family's records are read: a page that lists the board, rather than one fixed on a fiber. */
  private readonly wholeBoard: boolean
  private pollsSends: boolean
  private readonly archive: Archive
  private readonly wantsArchive: boolean
  private readonly live: LiveFeed
  /** The body last kept, and the wait before another is. */
  private persisted: unknown = null
  private persistTimer: number | undefined
  private idleWrite: number | undefined

  constructor(base: string, own?: { uid: string; host: string }, opts: { sends?: boolean; archive?: boolean } = {}) {
    this.base = base
    this.own = own
    this.wholeBoard = !own
    this.pollsSends = !!own || !!opts.sends
    this.wantsArchive = !!opts.archive
    this.live = new LiveFeed(base, (_was, changed) => this.readEnded(changed), base === '' ? { early: takeEarlyRead } : {})
    this.archive = new Archive(base, () => { if (this.live.feed) { this.classify(this.live.feed); this.changed() } })
    this.board = new BoardFeed(base)
    this.sends = new FiberSends(base, { intervalMs: SENDS_POLL_MS })
    this.board.subscribe(() => this.changed())
    this.sends.subscribe(() => this.changed())
    this.hydrateCachedLive()
  }

  private hydrateCachedLive(): void {
    if (this.base !== '') return
    try {
      const holder = window as { shuttleLiveCached?: string }
      const raw = holder.shuttleLiveCached ?? globalThis.localStorage?.getItem(LIVE_FEED_CACHE_KEY)
      delete holder.shuttleLiveCached
      if (!raw) return
      this.live.hold(JSON.parse(raw), globalThis.localStorage?.getItem(LIVE_FEED_ETAG_KEY) || null)
      this.classify(this.live.feed!)
      this.loaded = true
    } catch {
      // Corrupt or unavailable storage: fall through to the network read cleanly.
    }
  }

  /**
   * Keeps the feed held for the next page to open with. It is megabytes to
   * write, so a feed that changed again within a poll of the last write waits
   * the poll out, or for the page to go out of sight, and the serialization
   * itself defers to an idle slice so first paint is never blocked.
   */
  private persistCachedLive(): void {
    if (this.base !== '' || this.persistTimer !== undefined) return
    this.scheduleCachedWrite()
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = undefined
      if (this.persisted !== this.live.body) this.persistCachedLive()
    }, POLL_MS)
  }
  private scheduleCachedWrite(): void {
    if (this.idleWrite !== undefined) return
    const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback
    if (ric) {
      this.idleWrite = ric(() => { this.idleWrite = undefined; this.writeCachedLive() }, { timeout: 1000 })
    } else {
      this.idleWrite = window.setTimeout(() => { this.idleWrite = undefined; this.writeCachedLive() }, 0)
    }
  }
  private cancelIdleWrite(): void {
    if (this.idleWrite === undefined) return
    const cic = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback
    if (cic) cic(this.idleWrite)
    else clearTimeout(this.idleWrite)
    this.idleWrite = undefined
  }
  private writeCachedLive(): void {
    this.cancelIdleWrite()
    const { body, etag } = this.live
    if (!body) return
    this.persisted = body
    try {
      globalThis.localStorage?.setItem(LIVE_FEED_CACHE_KEY, JSON.stringify(body))
      if (etag) globalThis.localStorage?.setItem(LIVE_FEED_ETAG_KEY, etag)
      else globalThis.localStorage?.removeItem(LIVE_FEED_ETAG_KEY)
    } catch {
      // Storage disabled or over quota: skip caching without affecting the live page.
    }
  }

  /** The composite feed as last read, or null before one lands. */
  get composite(): CompositeFeed | null { return this.live.feed }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private changed(): void { for (const listener of this.listeners) listener() }

  /** Starts reading: now if the document is visible, and on every tick and every return to sight after. */
  start(): void {
    this.stopped = false
    document.addEventListener('visibilitychange', this.onVisibility)
    if (this.live.feed) this.readOwn()
    this.live.start()
    if (document.visibilityState === 'visible') void this.live.read()
    // On a fixed thread page without cached feed yet, wait until the first live
    // read lands before polling fleet-wide sent files so it doesn't contend with
    // the initial composite + tapestry requests on HTTP/1.1.
    if (this.pollsSends && (this.wholeBoard || this.live.feed)) this.pollSends(false)
    if (this.wholeBoard) this.board.readBoard()
  }
  stop(): void {
    this.stopped = true
    document.removeEventListener('visibilitychange', this.onVisibility)
    this.live.stop()
    clearTimeout(this.sendsTimer)
    clearTimeout(this.persistTimer)
    this.persistTimer = undefined
    this.cancelIdleWrite()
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
      if (this.live.feed) this.pollSends(false)
    }
    if (!this.live.feed) return
    this.classify(this.live.feed)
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
    const live = this.live.feed
    if (!live || !host) return false
    return host === live.host || Object.prototype.hasOwnProperty.call(live.origins, host)
  }

  /** Reads the board again now: something this page wrote has landed. */
  refresh(): void {
    this.archive.invalidate()
    if (!this.stopped) void this.live.read()
  }

  private readonly onVisibility = (): void => {
    if ((this.persistTimer !== undefined || this.idleWrite !== undefined) && document.hidden && this.persisted !== this.live.body) this.writeCachedLive()
    if (this.pollsSends) this.pollSends(true)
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
    const own = this.own, live = this.live.feed
    if (!own || !live) return
    if (this.reads > 0 && !live.entries.some(entry => entry.fiber.uid === own.uid || (entry.fiber.id === own.uid && entry.origin === own.host))) this.archive.want()
    const card = this.card()
    if (card) { const root = this.index.rootOf(card); this.board.read([root.uid ?? root.id]) }
  }

  /** A live read ended; `changed` when it brought a new feed. */
  private readEnded(changed: boolean): void {
    if (this.live.state === 'fresh') {
      if (changed) {
        this.classify(this.live.feed!)
        this.loaded = true
        this.persistCachedLive()
      }
      this.archive.polled(this.live.lost)
      if (this.wantsArchive) this.archive.want()
      this.failure = null
      this.reads++
      this.readOwn()
      if (this.pollsSends && !this.sends.loaded && this.sendsTimer === undefined) this.pollSends(false)
      // The first records are read beside the first board, from `start`.
      if (this.wholeBoard && this.reads > 1) this.board.readBoard()
    } else this.failure = this.live.state === 'booting' ? 'The daemon is starting…' : daemonErrorMessage(this.live.error)
    this.changed()
  }
}
