import { postDaemonJson } from './daemonApi.js'
import { showToast } from './utils.js'

/** Each mark made here that the daemon has not yet answered for, by when it was made: kept over a reload, and shared by this origin's pages. */
const UNSAVED = 'shuttle.marks.unsaved:'
/** The wait before a refused write is tried again, doubling up to {@link RETRY_MAX_MS}. */
const RETRY_MS = 2_000, RETRY_MAX_MS = 60_000
/** A write unanswered this long has failed: it holds back every later one. */
const ANSWER_MS = 20_000
/** A mark older than the board's reach covers nothing the board still holds. */
const STALE_MS = 14 * 86_400_000

/** The stored marks, oldest first. */
function stored(): string[] {
  const found: Array<[string, number]> = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i)
      if (!name?.startsWith(UNSAVED)) continue
      const made = Number(localStorage.getItem(name))
      if (Date.now() - made < STALE_MS) found.push([name.slice(UNSAVED.length), made])
    }
  } catch { /* Without storage a mark lives as long as its page. */ }
  return found.sort((a, b) => a[1] - b[1]).map(([key]) => key)
}

/**
 * The marks the human makes on the board (`clear:`, `read:` and their undos,
 * each a dismissal the daemon keeps), written in the order they were made, one
 * request at a time. A mark stands from the moment it is made; one the daemon
 * does not take is said to be unsaved and tried again until it is, by the next
 * page if this one closes. Each key is safe to write twice.
 */
export class MarkWrites {
  private readonly base: string
  private readonly saved: (keys: string[]) => void
  private readonly changed: () => void
  private keys: string[]
  private last = 0
  private sending = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private due = Infinity
  private failures = 0

  constructor(base: string, on: { saved(keys: string[]): void; changed(): void }) {
    this.base = base
    this.saved = on.saved
    this.changed = on.changed
    this.keys = stored()
    if (this.keys.length) this.schedule(0)
    const now = (): void => { if (this.keys.length) this.schedule(0) }
    globalThis.addEventListener?.('online', now)
    // A page put away sends what it was holding back.
    globalThis.document?.addEventListener('visibilitychange', now)
  }

  /** Every mark not yet saved, oldest first. */
  get pending(): readonly string[] { return this.keys }
  /** How many marks the daemon has failed to take; 0 while writes go through. */
  get unsaved(): number { return this.failures ? this.keys.length : 0 }

  /** Writes `keys` within `delay` ms, after every mark made before them. */
  add(keys: readonly string[], delay = 0): void {
    if (!keys.length) return
    // A later read mark of the same line or channel reaches past an earlier one.
    const read = new Set(keys.flatMap(key => /^read:.+(?=:\d+$)/.exec(key)?.[0] ?? []))
    const over = this.keys.filter(key => keys.includes(key) || read.has(/^read:.+(?=:\d+$)/.exec(key)?.[0] ?? ''))
    for (const key of over) this.drop(key)
    this.keys = [...this.keys.filter(key => !over.includes(key)), ...keys]
    for (const key of keys) {
      this.last = Math.max(Date.now(), this.last + 1)
      try { localStorage.setItem(UNSAVED + key, String(this.last)) } catch { /* It lives as long as its page. */ }
    }
    this.schedule(delay)
  }

  private drop(key: string): void { try { localStorage.removeItem(UNSAVED + key) } catch { /* Nothing was stored. */ } }

  private schedule(delay: number): void {
    const due = Date.now() + delay
    if (this.sending || due >= this.due) return
    clearTimeout(this.timer)
    this.due = due
    const run = (): void => { this.due = Infinity; void this.flush() }
    // Marks made in one turn go in one request.
    if (delay) this.timer = setTimeout(run, delay)
    else queueMicrotask(() => { if (this.due === due) run() })
  }

  private async flush(): Promise<void> {
    if (this.sending || !this.keys.length) return
    this.sending = true
    clearTimeout(this.timer)
    this.due = Infinity
    const keys = this.keys
    try {
      await postDaemonJson(this.base, '/api/v1/channels/dismiss', { keys }, 'Not saved', { signal: AbortSignal.timeout(ANSWER_MS) })
      for (const key of keys) this.drop(key)
      // A mark made again meanwhile is the same mark, so it is saved with the rest.
      this.keys = this.keys.filter(key => !keys.includes(key))
      const failed = this.failures
      this.failures = 0
      this.saved(keys)
      if (failed) { showToast('What you marked is saved.'); this.changed() }
    } catch (error) {
      if (!this.failures++) showToast(`What you marked is not saved yet: ${error instanceof Error ? error.message : String(error)}. Trying again.`, 'error')
      this.changed()
    } finally {
      this.sending = false
      if (this.keys.length) this.schedule(this.failures ? Math.min(RETRY_MS * 2 ** (this.failures - 1), RETRY_MAX_MS) : 0)
    }
  }
}
