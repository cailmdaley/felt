import { shouldRunVisiblePoll } from '../runtime/PageAttention.js'
import { LIVE_FEED } from './archive.js'
import { boardStream } from './boardStream.js'
import { daemonFetch, isDaemonBooting } from './daemonApi.js'
import { parseCompositeFeed, type CompositeFeed } from './KanbanComposite.js'

/** How often a visible page reads the board again. */
export const POLL_MS = 15_000
/** How soon after one read a change the daemon tells of may start the next. */
const TOLD_GAP_MS = 3_000
/** How long a read may go unanswered before a poll asks again in its place. */
const READ_GIVES_UP_MS = 60_000

const visible = (): boolean => document.visibilityState === 'visible'

/** The feed as served, its rows unread. */
export interface FeedBody { host?: unknown; origins?: unknown; fibers: unknown[] }

/**
 * The feed after `answer`: a whole feed as it is, one told as `changes` from
 * the `held` feed (each a new row, or a run `[start, count]` of its rows) with
 * those rows in place. Undefined when `answer` is told from another feed.
 */
function wholeBody(answer: FeedBody & { base?: string; changes?: unknown[] }, held: FeedBody | null, etag: string | null): FeedBody | undefined {
  if (!Array.isArray(answer?.changes)) return answer
  if (!held || answer.base !== etag) return undefined
  const fibers = answer.changes.flatMap(part => Array.isArray(part) ? held.fibers.slice(part[0], part[0] + part[1]) : [part])
  return { host: answer.host, origins: answer.origins, fibers }
}

const rowKey = (entry: CompositeFeed['entries'][number]): string => `${entry.origin}:${entry.fiber.uid ?? entry.fiber.id}`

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
 *
 * Between polls the daemon says when the board changed ({@link boardStream}),
 * and the page reads at once, then no more often than {@link TOLD_GAP_MS}. The
 * polls go on, for a page no stream reaches.
 */
export class LiveFeed {
  feed: CompositeFeed | null = null
  /** The body `feed` was parsed from. */
  body: FeedBody | null = null
  /** Whether the last read left out a fiber the one before it had. */
  lost = false
  etag: string | null = null
  state: FeedState = 'loading'
  /** Why the last read failed, in `booting` and `stale`. */
  error: unknown = null
  private latest = 0
  private startedAt: number | null = null
  private underWay = false
  private timer: number | undefined
  private poll: (() => void) | null = null
  private toldTimer: number | undefined
  /** The daemon told of a change while a read was under way. */
  private toldSince = false
  private unhear: (() => void) | null = null
  private readonly base: string
  private readonly ended: (was: FeedState, changed: boolean) => void
  private readonly opts: { slowsUnfocused?: boolean; early?: () => Promise<Response> | undefined }

  /**
   * `ended` runs when a read that was not superseded ends, with the state
   * before it and whether it brought a new feed.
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
    this.unhear ??= boardStream(this.base).on('board', this.told)
    this.arm()
  }
  stop(): void {
    this.poll = null
    document.removeEventListener('visibilitychange', this.shown)
    this.unhear?.()
    this.unhear = null
    window.clearTimeout(this.timer)
    window.clearTimeout(this.toldTimer)
  }

  /** Holds the feed `body` names, or nothing, as what was last read; a read under way is dropped. */
  hold(body: FeedBody | null, etag: string | null = null): void {
    this.latest++
    this.underWay = false
    this.body = body
    this.feed = body && parseCompositeFeed(body)
    this.etag = etag
    this.state = 'loading'
  }

  async read(): Promise<void> {
    const read = ++this.latest, was = this.state
    this.startedAt = Date.now()
    this.underWay = true
    this.arm()
    try {
      const changed = await this.request(read)
      if (read !== this.latest) return
      this.state = 'fresh'
      this.ended(was, changed)
    } catch (error) {
      if (read !== this.latest) return
      this.state = isDaemonBooting(error) ? 'booting' : 'stale'
      this.error = error
      this.ended(was, false)
    } finally {
      if (read === this.latest) {
        this.underWay = false
        if (this.toldSince) this.told()
      }
    }
  }

  /** Whether the read brought a new feed, by then held; false when the daemon says the one held is current. */
  private async request(read: number): Promise<boolean> {
    this.lost = false
    const headers = new Headers()
    if (this.etag) headers.set('If-None-Match', this.etag)
    const early = this.opts.early?.()
    const res = await daemonFetch(`${this.base}${LIVE_FEED}${this.etag ? '&changes=1' : ''}`, { headers }, early ? () => early : undefined)
    if (read !== this.latest) return false
    // The early read may name a feed this page could not use.
    if (res.status === 304) return this.feed ? false : this.requestWhole(read)
    if (!res.ok) throw new Error(`Server returned ${res.status}`)
    const answer = await res.json()
    // The ETag names the feed held, so a read dropped here must not leave its own.
    if (read !== this.latest) return false
    const body = wholeBody(answer, this.body, this.etag)
    if (!body) return this.requestWhole(read)
    const before = this.feed
    this.body = body
    this.feed = parseCompositeFeed(body)
    this.etag = res.headers.get('ETag')
    const keys = new Set(this.feed.entries.map(rowKey))
    this.lost = !!before?.entries.some(entry => !keys.has(rowKey(entry)))
    return true
  }
  private requestWhole(read: number): Promise<boolean> {
    this.etag = null
    return this.request(read)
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

  /** The daemon says the board changed: read it now, or once the read under way or the gap after the last one ends. */
  private readonly told = (): void => {
    window.clearTimeout(this.toldTimer)
    this.toldSince = this.underWay
    if (this.underWay || !visible()) return
    const wait = (this.startedAt ?? 0) + TOLD_GAP_MS - Date.now()
    if (wait > 0) this.toldTimer = window.setTimeout(this.told, wait)
    else this.poll?.()
  }

  private ask(): void {
    if (!this.underWay || Date.now() - this.startedAt! >= READ_GIVES_UP_MS) this.poll?.()
  }
}
