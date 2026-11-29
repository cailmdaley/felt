import { documentActivity, type Channel, type DocKey } from './documents.js'

const PREFIX = 'shuttle.workspace.document-seen:'
const VISIT = 'shuttle.workspace.channel-seen:'
const BASELINE = 'shuttle.workspace.document-seen-baseline'
function read(key: string): number | undefined {
  try {
    const value = localStorage.getItem(key)
    const number = value === null ? NaN : Number(value)
    return Number.isFinite(number) ? number : undefined
  } catch { return undefined }
}
function write(key: string, value: number): void {
  try { localStorage.setItem(key, String(value)) } catch { /* Storage is optional. */ }
}

/** First visits establish a quiet baseline; subsequent activity belongs to each document. */
export class DocumentSeen {
  private readonly seen = new Map<DocKey, number>()
  private readonly visited = new Set<string>()

  observe(channel: Channel, selected: DocKey, ready = true): Set<DocKey> {
    if (!ready) return new Set()
    const id = JSON.stringify([channel.owner, channel.uid])
    const first = !this.visited.has(id) && read(VISIT + id) === undefined
    this.visited.add(id)
    write(VISIT + id, Date.now())
    const fresh = new Set<DocKey>()
    for (const doc of channel.documents) {
      const activity = documentActivity(doc)
      const cached = this.seen.get(doc.key), stored = read(PREFIX + doc.key)
      const before = cached === undefined ? stored : stored === undefined ? cached : Math.max(cached, stored)
      if (before !== undefined && before !== cached) this.seen.set(doc.key, before)
      if (first || doc.key === selected) {
        const at = Math.max(Date.now(), activity ?? 0, before ?? 0)
        this.seen.set(doc.key, at)
        write(PREFIX + doc.key, at)
      } else if (activity !== undefined && (before === undefined || activity > before)) fresh.add(doc.key)
    }
    return fresh
  }
}

const listeners = new Set<() => void>()

/** Calls `listener` whenever {@link markSeen} records something new; returns its unsubscribe. */
export function subscribeSeen(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Records that the human has seen each document as it stood at `at`, as the
 * reader does when it shows one; a document already seen as it stood then is
 * left be. Listeners hear of it once, when anything was recorded.
 */
export function markSeen(files: Iterable<{ key: DocKey; at: number }>): void {
  let moved = false
  for (const { key, at } of files) {
    const before = read(PREFIX + key)
    if (before !== undefined && at <= before) continue
    write(PREFIX + key, Math.max(Date.now(), at))
    moved = true
  }
  if (moved) for (const listener of [...listeners]) listener()
}

/**
 * True when `key` changed at `activity` after the reader last showed it, read
 * from what `DocumentSeen` stored in any session. A document the reader never
 * showed counts from the first time this browser asked, so the marks start
 * quiet instead of lighting every report sent before them.
 */
export function unseenSince(key: DocKey, activity: number): boolean {
  let baseline = read(BASELINE)
  if (baseline === undefined) {
    baseline = Date.now()
    write(BASELINE, baseline)
  }
  return activity > (read(PREFIX + key) ?? baseline)
}
