import { shouldRunVisiblePoll } from '../runtime/PageAttention.js'
import { LIVE_FEED } from './archive.js'
import { daemonFetch, isDaemonBooting } from './daemonApi.js'
import { parseCompositeFeed, type CompositeFeed } from './KanbanComposite.js'

/** How often a visible page reads the board again. */
export const POLL_MS = 15_000
/** How long a read may go unanswered before a poll asks again in its place. */
const READ_GIVES_UP_MS = 60_000

const visible = (): boolean => document.visibilityState === 'visible'

/** `loading` before any read has ended; `fresh` when the last one landed; `booting` and `stale` when it did not. */
export type FeedState = 'loading' | 'fresh' | 'booting' | 'stale'

/**
 * The live composite read ({@link LIVE_FEED}) as one page holds it: the
 * parsed feed, the ETag that names it, and how the last read ended.
 *
 * A read somebody asked for ({@link read}) supersedes the one under way, whose
 * answer is dropped. A poll, which nobody asked for, waits for it: were it to
 * supersede it, a daemon slower than the interval would have every answer
 * dropped and the page would never change.
 */
export class LiveFeed {
  feed: CompositeFeed | null = null
  etag: string | null = null
  state: FeedState = 'loading'
  /** Why the last read failed, in `booting` and `stale`. */
  error: unknown = null
  private latest = 0
  private startedAt: number | null = null
  private underWay = false
  private timer: number | undefined
  private poll: (() => void) | null = null
  private readonly base: string
  private readonly ended: (was: FeedState, body?: unknown) => void
  private readonly opts: { slowsUnfocused?: boolean; early?: () => Promise<Response> | undefined }

  /**
   * `ended` runs when a read that was not superseded ends, with the state
   * before it and, when the feed changed, the new body as served.
   * `slowsUnfocused` polls a page without the keyboard once a minute; `early`
   * gives an answer already on its way in place of a request.
   */
  constructor(base: string, ended: LiveFeed['ended'], opts: LiveFeed['opts'] = {}) {
    this.base = base
    this.ended = ended
    this.opts = opts
  }

  /** Polls with `poll` while the document is visible, and at once when it shows again with an older read. */
  start(poll: () => void = () => { void this.read() }): void {
    this.poll = poll
    document.addEventListener('visibilitychange', this.shown)
    this.arm()
  }
  stop(): void {
    this.poll = null
    document.removeEventListener('visibilitychange', this.shown)
    window.clearTimeout(this.timer)
  }

  /** Holds `feed`, or nothing, as what was last read; a read under way is dropped. */
  hold(feed: CompositeFeed | null, etag: string | null = null): void {
    this.latest++
    this.underWay = false
    this.feed = feed
    this.etag = etag
    this.state = 'loading'
  }

  async read(): Promise<void> {
    const read = ++this.latest, was = this.state
    this.startedAt = Date.now()
    this.underWay = true
    this.arm()
    try {
      const body = await this.request(read)
      if (read !== this.latest) return
      this.state = 'fresh'
      this.ended(was, body)
    } catch (error) {
      if (read !== this.latest) return
      this.state = isDaemonBooting(error) ? 'booting' : 'stale'
      this.error = error
      this.ended(was)
    } finally {
      if (read === this.latest) this.underWay = false
    }
  }

  /** The new body, once it is held; undefined when the daemon says the feed held is current. */
  private async request(read: number): Promise<unknown> {
    const url = `${this.base}${LIVE_FEED}`, headers = new Headers()
    if (this.etag) headers.set('If-None-Match', this.etag)
    const early = this.opts.early?.()
    let res = await daemonFetch(url, { headers }, early ? () => early : undefined)
    if (read !== this.latest) return
    // The early read may name a feed this page could not use.
    if (res.status === 304 && !this.feed) res = await daemonFetch(url)
    if (read !== this.latest || res.status === 304) return
    if (!res.ok) throw new Error(`Server returned ${res.status}`)
    const body: unknown = await res.json()
    // The ETag names the feed held, so a read dropped here must not leave its own.
    if (read !== this.latest) return
    this.feed = parseCompositeFeed(body)
    this.etag = res.headers.get('ETag')
    return body
  }

  private arm(): void {
    if (!this.poll) return
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => {
      this.arm()
      if (this.opts.slowsUnfocused ? shouldRunVisiblePoll(this.startedAt, Date.now(), POLL_MS) : visible()) this.ask()
    }, POLL_MS)
  }

  /** A page shown again may not have the keyboard yet, so its read's age alone decides. */
  private readonly shown = (): void => {
    if (visible() && (this.startedAt === null || Date.now() - this.startedAt >= POLL_MS)) this.ask()
  }

  private ask(): void {
    if (!this.underWay || Date.now() - this.startedAt! >= READ_GIVES_UP_MS) this.poll?.()
  }
}
