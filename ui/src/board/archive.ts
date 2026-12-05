// The composite feed in two parts: the live read a board polls, and the
// archive of tempered and discarded fibers, read only once a view needs it.

import { daemonFetch } from './daemonApi.js'
import { parseCompositeFeed, type CompositeEntry, type CompositeFeed } from './KanbanComposite.js'

/** The read a board polls: every fiber but the tempered and discarded. */
export const LIVE_FEED = '/api/v1/fibers/composite?archived=false'
/** The tempered and discarded fibers alone. */
export const ARCHIVE_FEED = '/api/v1/fibers/composite?archived=only'

/** How long a held archive is taken as current while the live read stands still. */
export const ARCHIVE_FRESH_MS = 60_000

const keyOf = (entry: CompositeEntry): string => `${entry.origin}:${entry.fiber.uid ?? entry.fiber.id}`

/**
 * The tempered and discarded fibers. Nothing is read until a view asks
 * ({@link want}); from then on the archive is held, and each live read
 * ({@link polled}) revalidates it by ETag when the live read changed, since a
 * fiber tempered or discarded leaves the one as it joins the other, or when the
 * last read is older than {@link ARCHIVE_FRESH_MS}. A read asked for while one
 * is in flight follows it, so no change is answered by an older read.
 * {@link merge} lays the archive under a live read; `changed` runs when a read
 * brings a new archive.
 */
export class Archive {
  feed: CompositeFeed | null = null
  /** True once at least one read of the archive has finished (hit, 304, or error). */
  settled = false
  private held = false
  private etag: string | null = null
  private readAt = 0
  private reading = false
  private again = false
  private readonly base: string
  private readonly changed: () => void

  constructor(base: string, changed: () => void) {
    this.base = base
    this.changed = changed
  }

  /** A view needs archived fibers: hold the archive, reading it unless a recent read holds it. */
  want(): void {
    this.held = true
    this.polled(false)
  }

  /** The next look reads again, whatever the clock says: something was written. */
  invalidate(): void { this.readAt = 0 }

  /** A live read landed; `changed` when it brought a new body rather than a 304. */
  polled(changed: boolean): void {
    if (this.held && (changed || Date.now() - this.readAt >= ARCHIVE_FRESH_MS)) void this.read()
  }

  /** `live` with the archive under it; a fiber in both is the live read's. */
  merge(live: CompositeFeed): CompositeFeed {
    if (!this.feed) return live
    const keys = new Set(live.entries.map(keyOf))
    return { ...live, entries: [...live.entries, ...this.feed.entries.filter(entry => !keys.has(keyOf(entry)))] }
  }

  private async read(): Promise<void> {
    if (this.reading) { this.again = true; return }
    this.reading = true
    let notified = false
    try {
      const headers = new Headers()
      if (this.etag) headers.set('If-None-Match', this.etag)
      const res = await daemonFetch(`${this.base}${ARCHIVE_FEED}`, { headers })
      if (res.status === 304) this.readAt = Date.now()
      else if (res.ok) {
        this.feed = parseCompositeFeed(await res.json())
        this.etag = res.headers.get('ETag')
        this.readAt = Date.now()
        this.settled = true
        notified = true
        this.changed()
      }
    } catch {
      // A failed read leaves the archive as it was; the next live read asks again.
    } finally {
      this.reading = false
      const firstSettle = !this.settled
      this.settled = true
      if (firstSettle && !notified) this.changed()
      if (this.again) { this.again = false; void this.read() }
    }
  }
}
