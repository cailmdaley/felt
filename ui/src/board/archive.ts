// The composite feed in two parts: the live read a board polls, and the
// archive of tempered and discarded fibers, read only when a view needs it.

import { daemonFetch } from './daemonApi.js'
import { parseCompositeFeed, type CompositeEntry, type CompositeFeed } from './KanbanComposite.js'

/** The read a board polls: every fiber but the tempered and discarded. */
export const LIVE_FEED = '/api/v1/fibers/composite?archived=false'
/** The tempered and discarded fibers alone. */
export const ARCHIVE_FEED = '/api/v1/fibers/composite?archived=only'

/** How long a held archive is taken as current before a view's asking reads it again. */
export const ARCHIVE_FRESH_MS = 60_000

const keyOf = (entry: CompositeEntry): string => `${entry.origin}:${entry.fiber.uid ?? entry.fiber.id}`

/**
 * The tempered and discarded fibers, read the first time a view asks for them
 * ({@link want}) and read again, by ETag, when a view asks after
 * {@link ARCHIVE_FRESH_MS} or when a fiber leaves the live read while the
 * archive is held, which is how a fiber reads when it has just been tempered or
 * discarded. {@link merge} lays the archive under a live read; `changed` runs
 * when a read brings a new archive.
 */
export class Archive {
  feed: CompositeFeed | null = null
  private etag: string | null = null
  private readAt = 0
  private reading: Promise<void> | null = null
  private live: Set<string> | null = null

  private readonly base: string
  private readonly changed: () => void

  constructor(base: string, changed: () => void) {
    this.base = base
    this.changed = changed
  }

  /** A view needs archived fibers: read them unless a recent read holds them. */
  want(): Promise<void> {
    return this.feed && Date.now() - this.readAt < ARCHIVE_FRESH_MS ? Promise.resolve() : this.read()
  }

  /** `live` with the archive under it; a fiber in both is the live read's. */
  merge(live: CompositeFeed): CompositeFeed {
    const keys = new Set(live.entries.map(keyOf))
    const left = this.live && [...this.live].some(key => !keys.has(key))
    this.live = keys
    if (!this.feed) return live
    if (left) void this.read()
    return { ...live, entries: [...live.entries, ...this.feed.entries.filter(entry => !keys.has(keyOf(entry)))] }
  }

  private read(): Promise<void> {
    this.reading ??= (async () => {
      try {
        const headers = new Headers()
        if (this.etag) headers.set('If-None-Match', this.etag)
        const res = await daemonFetch(`${this.base}${ARCHIVE_FEED}`, { headers })
        if (res.status !== 304 && !res.ok) return
        this.readAt = Date.now()
        if (res.status === 304) return
        this.feed = parseCompositeFeed(await res.json())
        this.etag = res.headers.get('ETag')
        this.changed()
      } catch {
        // A failed read leaves the archive as it was; the next asking reads again.
      } finally {
        this.reading = null
      }
    })()
    return this.reading
  }
}
