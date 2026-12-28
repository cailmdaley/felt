import { inLane } from './requestLanes.js'
import { normalizeAbsolutePath } from './workspace/documents.js'
import { fileKind } from './attachments.js'
import { fileBytesUrl } from './utils.js'
import { DOCUMENT_HEAD, remotePage } from '../sdk/remotePage.js'

/**
 * The document cache: the one reader of document content. Every surface that
 * shows a document or something derived from it (a page, a thumbnail, a
 * title, a duration, a waveform) asks here, and only this module talks to the
 * daemon's `/file` and `/file-info` routes for content. Native viewers
 * (`<img>`, `<audio>`, a PDF frame) stream their own bytes by URL.
 *
 * - **Keyed by document,** `owner:normalised path` whatever URL spelling a
 *   caller holds, with a validator beside each answer: the ETag, else the
 *   owner's mtime and size.
 * - **Four answers:** `head` (existence, size, mtime), `peek` (the first
 *   64 KiB), `text` (the whole body) and `bytes` (a whole binary body, read for
 *   a derivation and not kept). `byteStatus` asks, uncached, how the owner
 *   answers for the bytes a native viewer failed to show.
 * - **One read per question:** concurrent askers share a request in flight,
 *   and a settled answer stands for `RESOURCE_FRESH_MS`. After that it
 *   revalidates with `If-None-Match`, so an unchanged document costs a
 *   bodyless 304.
 * - **Ordered by what it serves:** the selected page reads in the foreground;
 *   everything else waits in the quiet request lane, ranked neighbours, titles,
 *   thumbnails, durations, so background reads never hold more than the lane's
 *   connections. A background read that has not answered within
 *   `RESOURCE_DEADLINE_MS` gives up its slot.
 * - **Derived facts once per validator:** `fact` memoises a computation over
 *   a document's bytes under the validator it was computed from.
 */
const PEEK_BYTES = DOCUMENT_HEAD
/** What a read serves, most urgent first. */
export const RESOURCE_PRIORITY = { selected: 0, neighbour: 1, title: 2, thumbnail: 3, duration: 4 } as const
export type ResourcePriority = typeof RESOURCE_PRIORITY[keyof typeof RESOURCE_PRIORITY]
/** A background read that has not answered by then gives up its lane slot. */
export const RESOURCE_DEADLINE_MS = 15_000
/** A settled answer is served again for this long before it revalidates. */
export const RESOURCE_FRESH_MS = 30_000

/** `readable: false` when the owner knows, without opening it, that it may not read the file. */
export interface Head { exists: boolean; readable?: false; size?: number; modifiedAt?: string; validator?: string }
export interface Peek { bytes: Uint8Array; etag?: string; size?: number }
export interface TextBody { text: string; etag?: string }
/** A whole-body read the live poller drives; `rank` is what it serves. */
export type DocumentFetch = (url: string, init: RequestInit & { rank?: ResourcePriority }) => Promise<Response>

type Held<T> = { value: T; at: number }
interface Entry {
  src: string
  head?: Held<Head>
  peek?: Held<Peek>
  text?: Held<TextBody>
  /** When the owner last said the document does not exist; a missing document is an answer too. */
  missing?: number
  facts: Map<string, { validator: string; value: Promise<unknown> }>
}

const ENTRY_LIMIT = 600
/** Whole bodies stay after their readers leave, up to this many characters in all. */
export const RESOURCE_TEXT_BUDGET = 24 * 1024 * 1024
const FACT_LIMIT = 8
/**
 * A read in flight. A more urgent asker moves it up the queue while it still
 * waits; it is cancelled once every asker that can abandon it has.
 */
interface Pending {
  promise: Promise<unknown>
  /** A new asker; one without a signal keeps the read alive. */
  join: (priority: ResourcePriority, asker?: AbortSignal) => void
  promote: (priority: ResourcePriority) => void
}
const entries = new Map<string, Entry>()
const inFlight = new Map<string, Pending>()
let textHeld = 0

/**
 * A document's identity in the cache, `owner:/normalised/path`, from a `/file`,
 * `/file-info` or `/file-assets` URL. A URL that names no document is its own key.
 */
export function resourceKey(src: string): string {
  let url: URL
  try { url = new URL(src, 'http://resource.invalid') } catch { return src }
  const asset = /\/api\/v1\/file-assets\/([^/]+)(\/.*)$/.exec(url.pathname)
  if (asset) return `${decodeURIComponent(asset[1])}:${normalizeAbsolutePath(decodeURIComponent(asset[2]))}`
  const path = url.searchParams.get('path')
  if (!/\/file(?:-info)?$/.test(url.pathname) || !path) return src
  return `${url.searchParams.get('origin') || 'local'}:${normalizeAbsolutePath(path)}`
}

/** The `/file` URL a document's bytes come from, from any URL naming it. */
function bytesUrl(src: string): string {
  const asset = /^(.*)\/api\/v1\/file-assets\/([^/?#]+)(\/[^?#]*)/.exec(src)
  if (!asset) return src.replace(/\/file-info\?/, '/file?')
  return fileBytesUrl(asset[1], decodeURIComponent(asset[3]), decodeURIComponent(asset[2]))
}

function entryFor(src: string): Entry {
  const key = resourceKey(src)
  let entry = entries.get(key)
  if (entry) { entries.delete(key); entries.set(key, entry); return entry }
  entry = { src: bytesUrl(src), facts: new Map() }
  entries.set(key, entry)
  while (entries.size > ENTRY_LIMIT) {
    const oldest = entries.keys().next().value!
    if (entries.get(oldest)?.text) textHeld -= entries.get(oldest)!.text!.value.text.length
    entries.delete(oldest)
  }
  return entry
}

function holdText(entry: Entry, body: TextBody): void {
  if (entry.text) textHeld -= entry.text.value.text.length
  entry.text = undefined
  // A body larger than the whole budget is read through, not held.
  if (body.text.length > RESOURCE_TEXT_BUDGET) return
  entry.text = { value: body, at: Date.now() }
  textHeld += body.text.length
  // The least recently asked bodies go first; their heads, peeks and facts stay.
  for (const other of entries.values()) {
    if (textHeld <= RESOURCE_TEXT_BUDGET) break
    if (other === entry || !other.text) continue
    textHeld -= other.text.value.text.length
    other.text = undefined
  }
}

const isFresh = (held: Held<unknown> | undefined, now = Date.now()): boolean => !!held && now - held.at < RESOURCE_FRESH_MS
const knownMissing = (entry: Entry, now = Date.now()): boolean => entry.missing !== undefined && now - entry.missing < RESOURCE_FRESH_MS

/** The selected page reads now; every other read waits its turn in the quiet lane. */
export function queued<T>(priority: ResourcePriority, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (priority === RESOURCE_PRIORITY.selected) return signal?.aborted ? Promise.reject(signal.reason) : work()
  return inLane('quiet', work, { rank: priority, signal })
}

/**
 * One read per question, queued at `priority`: a second asker joins the
 * first, a more urgent one moves a read that has not started up the queue,
 * and the read is cancelled when every asker holding a signal has aborted
 * and none came without one. `work` learns, through `onSelected`, when the
 * selected page comes to wait on it, before or after it started.
 */
function shared<T>(id: string, priority: ResourcePriority, work: (signal: AbortSignal, onSelected: (lift: () => void) => void) => Promise<T>, asker?: AbortSignal): Promise<T> {
  const pending = inFlight.get(id)
  if (pending) { pending.join(priority, asker); return pending.promise as Promise<T> }
  let settle!: (outcome: T | Promise<T>) => void
  const promise = new Promise<T>(resolve => { settle = resolve })
  const cancelled = new AbortController()
  let started = false
  let rank = priority
  let waiting = new AbortController()
  let kept = false
  let askers = 0
  const lifts: Array<() => void> = []
  const onSelected = (lift: () => void): void => { if (rank === RESOURCE_PRIORITY.selected) lift(); else lifts.push(lift) }
  const run = (): void => {
    const own = waiting
    queued(rank, () => { started = true; return work(cancelled.signal, onSelected) }, own.signal)
      .then(settle, error => { if (!own.signal.aborted || cancelled.signal.aborted) settle(Promise.reject(error)) })
  }
  const entry: Pending = {
    promise,
    promote: next => {
      if (next >= rank) return
      rank = next
      if (rank === RESOURCE_PRIORITY.selected) for (const lift of lifts.splice(0)) lift()
      if (started) return
      waiting.abort()
      waiting = new AbortController()
      run()
    },
    join: (next, signal) => {
      if (!signal) kept = true
      else if (!signal.aborted) {
        askers++
        signal.addEventListener('abort', () => {
          if (--askers > 0 || kept) return
          if (inFlight.get(id) === entry) inFlight.delete(id)
          cancelled.abort(signal.reason)
          waiting.abort(signal.reason)
        }, { once: true })
      }
      entry.promote(next)
    },
  }
  inFlight.set(id, entry)
  void promise.catch(() => {}).finally(() => { if (inFlight.get(id) === entry) inFlight.delete(id) })
  entry.join(priority, asker)
  run()
  return promise
}

/** Abort when the caller does, or when `ms` passes before `answered` is called, body included. */
function deadline(signal: AbortSignal | null | undefined, ms: number | null): { signal: AbortSignal; answered: () => void } {
  const controller = new AbortController()
  const abort = (): void => controller.abort(signal?.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const timer = ms === null ? undefined : setTimeout(() => controller.abort(new DOMException('The owner did not answer in time', 'TimeoutError')), ms)
  return { signal: controller.signal, answered: () => clearTimeout(timer) }
}

const etagOf = (response: Response): string | undefined => response.headers.get('ETag') ?? undefined
/**
 * Whether a validator proves the bytes unchanged. The daemon's content
 * digests do; its `stat-` validator (mtime to the second, size, inode) misses
 * a same-size rewrite within one second, so it never earns a 304.
 */
export const provesContent = (etag: string | undefined): etag is string => !!etag && !/^W\/"stat-/.test(etag)

/** The version of a document a peek describes, for facts derived from it. */
export function peekVersion(value: Peek): string {
  if (provesContent(value.etag)) return value.etag
  let hash = 2166136261
  for (const byte of value.bytes) hash = Math.imul(hash ^ byte, 16777619)
  return `${value.etag ?? ''}|${value.size ?? ''}|${(hash >>> 0).toString(16)}`
}

/**
 * Whether a document exists, with its size and modification time, from the
 * owner's metadata route. Null when the owner cannot answer.
 */
export function head(src: string, priority: ResourcePriority = RESOURCE_PRIORITY.title, options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<Head | null> {
  const entry = entryFor(src)
  if (!options.fresh && isFresh(entry.head)) return Promise.resolve(entry.head!.value)
  return shared(`head\0${resourceKey(src)}`, priority, async signal => {
    const limit = deadline(signal, RESOURCE_DEADLINE_MS)
    try {
      const response = await fetch(entry.src.replace(/\/file\?/, '/file-info?'), { cache: 'no-store', signal: limit.signal })
      if (!response.ok) return null
      const info = await response.json() as { exists?: boolean; readable?: unknown; size?: unknown; modified_at?: unknown }
      const time = typeof info.modified_at === 'number' ? info.modified_at * 1000 : typeof info.modified_at === 'string' ? Date.parse(info.modified_at) : NaN
      const size = typeof info.size === 'number' && Number.isFinite(info.size) ? info.size : undefined
      const modifiedAt = Number.isFinite(time) ? new Date(time).toISOString() : undefined
      const value: Head = !info.exists ? { exists: false }
        : { exists: true, ...info.readable === false ? { readable: false } : {}, size, modifiedAt, validator: modifiedAt !== undefined && size !== undefined ? `${modifiedAt}|${size}` : undefined }
      entry.head = { value, at: Date.now() }
      entry.missing = value.exists ? undefined : entry.head.at
      return value
    } finally { limit.answered() }
  }, options.signal).catch(() => null)
}

/**
 * The owner's answer for a document's bytes, from a bodiless request for
 * them: its HTTP status, or null when no answer came in time. A native viewer
 * (`<img>`, `<audio>`, `<video>`) hides the status of the request it made, so
 * one that fails asks here whether the bytes never arrived or arrived and
 * could not be decoded.
 */
export async function byteStatus(src: string, signal?: AbortSignal): Promise<number | null> {
  const limit = deadline(signal, RESOURCE_DEADLINE_MS)
  try {
    return (await fetch(bytesUrl(src), { method: 'HEAD', cache: 'no-store', signal: limit.signal })).status
  } catch {
    return null
  } finally { limit.answered() }
}

/**
 * The first 64 KiB of a document, for titles, previews and audio metadata.
 * A fresh whole body answers without a request; with `stale`, so does any
 * peek already held. Null when the document cannot be read.
 */
export function peek(src: string, priority: ResourcePriority = RESOURCE_PRIORITY.title, options: { fresh?: boolean; stale?: boolean; now?: number; signal?: AbortSignal } = {}): Promise<Peek | null> {
  const entry = entryFor(src)
  const now = options.now ?? Date.now()
  if (!options.fresh) {
    if (knownMissing(entry, now)) return Promise.resolve(null)
    // A reader content with a version already seen, such as a list's durations, takes any peek held.
    if (entry.peek && (options.stale || isFresh(entry.peek, now))) return Promise.resolve(entry.peek.value)
    if (isFresh(entry.text, now)) return Promise.resolve(peekOfText(entry))
  }
  return shared(`peek\0${resourceKey(src)}`, priority, signal => readPeek(entry, signal), options.signal).catch(() => null)
}

function peekOfText(entry: Entry): Peek {
  const body = entry.text!.value
  const encoded = new TextEncoder().encode(body.text.slice(0, PEEK_BYTES))
  const value = { bytes: encoded.subarray(0, PEEK_BYTES), etag: body.etag, size: body.text.length <= PEEK_BYTES / 4 ? encoded.length : undefined }
  entry.peek = { value, at: entry.text!.at }
  return value
}

/** Native viewers own their byte streams; a peek stops after 64 KiB even if Range is ignored. */
async function readPeek(entry: Entry, signal: AbortSignal): Promise<Peek | null> {
  const known = entry.peek?.value.etag ?? entry.text?.value.etag
  const headers: Record<string, string> = { Range: `bytes=0-${PEEK_BYTES - 1}` }
  if (provesContent(known)) headers['If-None-Match'] = known
  const limit = deadline(signal, RESOURCE_DEADLINE_MS)
  try {
    const response = await fetch(entry.src, { cache: 'no-store', headers, signal: limit.signal })
    if (response.status === 304) {
      if (entry.peek && entry.peek.value.etag === known) { entry.peek.at = Date.now(); return entry.peek.value }
      if (entry.text && entry.text.value.etag === known) { entry.text.at = Date.now(); return peekOfText(entry) }
      return null
    }
    if (response.status === 404) entry.missing = Date.now()
    if (!response.ok || !response.body) return null
    entry.missing = undefined
    const reader = response.body.getReader()
    const out = new Uint8Array(PEEK_BYTES)
    let length = 0
    try {
      while (length < out.length) {
        const chunk = await reader.read()
        if (chunk.done) break
        const part = chunk.value.subarray(0, out.length - length)
        out.set(part, length); length += part.length
      }
    } finally { await reader.cancel() }
    const total = /\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')?.[1] ?? (response.status === 200 ? response.headers.get('Content-Length') : null)
    const value: Peek = { bytes: out.subarray(0, length), etag: etagOf(response), size: total ? Number(total) : undefined }
    entry.peek = { value, at: Date.now() }
    return value
  } finally { limit.answered() }
}

/**
 * What a whole-body read found, the one shape every asker of it shares:
 * the owner's status and validator, and the body when there is one, whether
 * or not it was small enough to hold.
 */
interface WholeRead { status: number; etag?: string; text?: string }

/**
 * One whole-body read, conditional when the caller sends `If-None-Match`. A
 * 200 is held as the document's text and a 304 confirms the text held. The
 * live poller reads through this. A read of the same document already in
 * flight is joined rather than repeated, and moved up the queue when this ask
 * is more urgent; each asker is answered from what it found, 304 when the
 * asker's validator matches.
 */
export const fetchDocument: DocumentFetch = async (url, init) => {
  const entry = entryFor(url)
  const priority = init.rank ?? RESOURCE_PRIORITY.selected
  const id = `text\0${resourceKey(url)}`
  const validator = ifNoneMatch(init.headers)
  const pending = inFlight.get(id)
  if (pending) {
    pending.join(priority, init.signal ?? undefined)
    const found = await (pending.promise as Promise<WholeRead>).catch(() => null)
    if (init.signal?.aborted) throw init.signal.reason
    if (inFlight.get(id) === pending) inFlight.delete(id)
    // A 304 to another asker's validator carries no body this asker can use.
    if (found && !(found.status === 304 && found.etag !== validator && found.text === undefined)) return answer(found, validator)
  }
  const found = await shared<WholeRead>(id, priority, (signal, onSelected) => readWhole(entry, { ...init, signal }, onSelected), init.signal ?? undefined)
  return answer(found, validator)
}

/** Move a whole-body read of `url` already waiting in the queue up to `priority`. */
export function promoteDocument(url: string, priority: ResourcePriority): void {
  inFlight.get(`text\0${resourceKey(url)}`)?.promote(priority)
}

/** A whole-body read as the poller reads a response: its status, validator and body. */
function answer(found: WholeRead, validator: string | undefined): Response {
  const readable = found.status === 200 || found.status === 304
  const status = readable ? (found.etag !== undefined && found.etag === validator ? 304 : 200) : found.status
  return {
    status, ok: status >= 200 && status < 300, statusText: '',
    headers: { get: (name: string) => name.toLowerCase() === 'etag' ? found.etag ?? null : null },
    text: async () => status === 200 ? found.text ?? '' : '',
  } as unknown as Response
}

function takeEarlyFile(src: string): Promise<Response> | undefined {
  const holder = globalThis as { shuttleEarlyFile?: { url: string; promise: Promise<Response> } }
  const early = holder.shuttleEarlyFile
  if (!early || resourceKey(early.url) !== resourceKey(src)) return undefined
  delete holder.shuttleEarlyFile
  return early.promise
}

async function readWhole(entry: Entry, init: RequestInit, onSelected: (lift: () => void) => void): Promise<WholeRead> {
  const etag = ifNoneMatch(init.headers)
  // A background read finishes, body and all, within the deadline; once the
  // selected page waits on it, it may take as long as a large body needs.
  const limit = deadline(init.signal, RESOURCE_DEADLINE_MS)
  onSelected(limit.answered)
  try {
    const early = !etag ? takeEarlyFile(entry.src) : undefined
    const response = early ? await early : await fetch(entry.src, { ...init, signal: limit.signal })
    if (response.status === 304) {
      const held = entry.text?.value.etag === etag ? entry.text : undefined
      if (held) held.at = Date.now()
      return { status: 304, etag: etagOf(response) ?? etag, text: held?.value.text }
    }
    if (response.status === 404) entry.missing = Date.now()
    if (!response.ok) return { status: response.status }
    const body = { text: await response.text(), etag: etagOf(response) }
    entry.missing = undefined
    holdText(entry, body)
    return { status: 200, ...body }
  } finally { limit.answered() }
}

function ifNoneMatch(headers: HeadersInit | undefined): string | undefined {
  if (!headers) return undefined
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get('If-None-Match') ?? undefined
  const pairs = Array.isArray(headers) ? headers : Object.entries(headers)
  return pairs.find(([name]) => name.toLowerCase() === 'if-none-match')?.[1]
}

/**
 * A document's whole text for a reader that wants it once, such as a
 * thumbnail. Fresh text answers at once, as does a fresh peek that covered
 * the whole document; older text revalidates. Null when the document cannot
 * be read.
 */
export async function text(src: string, priority: ResourcePriority = RESOURCE_PRIORITY.thumbnail, options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<TextBody | null> {
  const entry = entryFor(src)
  if (!options.fresh) {
    // A title peek of a short document already read all of it.
    await inFlight.get(`peek\0${resourceKey(src)}`)?.promise.catch(() => null)
    const reading = inFlight.get(`text\0${resourceKey(src)}`)
    if (reading) { reading.join(priority, options.signal); await reading.promise.catch(() => null) }
    if (options.signal?.aborted || knownMissing(entry)) return null
    if (isFresh(entry.text)) return entry.text!.value
    const whole = wholePeek(entry)
    if (whole) return whole
  }
  const etag = entry.text?.value.etag
  const found = await shared<WholeRead>(`text\0${resourceKey(src)}`, priority, (signal, onSelected) =>
    readWhole(entry, { cache: 'no-store', signal, headers: provesContent(etag) ? { 'If-None-Match': etag } : undefined }, onSelected), options.signal).catch(() => null)
  if (found?.text !== undefined) return { text: found.text, etag: found.etag }
  return found && (found.status === 200 || found.status === 304) ? entry.text?.value ?? null : null
}

/** A fresh peek that holds the entire document, kept as its text. */
function wholePeek(entry: Entry): TextBody | null {
  const held = entry.peek
  if (!held || !isFresh(held) || held.value.size === undefined || held.value.size > held.value.bytes.length) return null
  holdText(entry, { text: new TextDecoder().decode(held.value.bytes), etag: held.value.etag })
  entry.text!.at = held.at
  return entry.text!.value
}

/** Large native readers release their source when the selected document closes. */
export function forgetText(src: string): void {
  const entry = entries.get(resourceKey(src))
  if (!entry?.text) return
  textHeld -= entry.text.value.text.length
  entry.text = undefined
}

/** The text held for a document, however old, without a request. */
export function recallText(src: string): TextBody | undefined {
  return entries.get(resourceKey(src))?.text?.value
}

/**
 * Where a file opens in a tab of its own: an HTML page that declares itself a
 * public page elsewhere opens at that page, anything else at its bytes (and
 * `hash`). A page not yet read here has its head read first.
 */
export async function fileTabUrl(base: string, fullPath: string, owner: string, hash = ''): Promise<string> {
  const src = fileBytesUrl(base, fullPath, owner)
  return (fileKind(fullPath) === 'html' && await declaredPage(src)) || src + hash
}

/** The public page an HTML document declares, from the text held for it or else its head. */
export async function declaredPage(src: string): Promise<string | null> {
  const held = recallText(src)?.text
  const head = held === undefined ? await peek(src, RESOURCE_PRIORITY.selected, { stale: true }) : null
  const html = held ?? (head ? new TextDecoder().decode(head.bytes) : '')
  return remotePage(html, [location.href, src])
}

/**
 * A document's whole bytes, at most `maxBytes`, for a derivation such as a
 * waveform. The bytes are not held; the derived fact is. Null when the
 * document cannot be read or is larger than `maxBytes`.
 */
export function bytes(src: string, priority: ResourcePriority, options: { maxBytes: number; signal?: AbortSignal }): Promise<ArrayBuffer | null> {
  const entry = entryFor(src)
  return shared(`bytes\0${resourceKey(src)}`, priority, async (signal, onSelected) => {
    const limit = deadline(signal, RESOURCE_DEADLINE_MS)
    onSelected(limit.answered)
    try {
      const response = await fetch(entry.src, { signal: limit.signal })
      return response.ok ? await boundedBytes(response, options.maxBytes) : null
    } finally { limit.answered() }
  }, options.signal).catch(() => null)
}

async function boundedBytes(response: Response, maxBytes: number): Promise<ArrayBuffer | null> {
  if (Number(response.headers.get('Content-Length')) > maxBytes) return null
  const reader = response.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) return null
      chunks.push(value)
    }
  } finally { await reader.cancel(); reader.releaseLock() }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length }
  return out.buffer
}

/**
 * A fact derived from a document, computed once per validator and kept beside
 * its bytes. A computation that yields null is not kept, so a later ask tries
 * again.
 */
export function fact<T>(src: string, name: string, validator: string, compute: () => Promise<T | null>): Promise<T | null> {
  const entry = entryFor(src)
  const held = entry.facts.get(name)
  if (held?.validator === validator) return held.value as Promise<T | null>
  const value = compute().catch(() => null)
  entry.facts.delete(name)
  entry.facts.set(name, { validator, value })
  while (entry.facts.size > FACT_LIMIT) entry.facts.delete(entry.facts.keys().next().value!)
  void value.then(result => { if (result === null && entry.facts.get(name)?.value === value) entry.facts.delete(name) })
  return value
}

/** A fact already computed under `validator`, without computing it. */
export function knownFact<T>(src: string, name: string, validator: string): Promise<T | null> | undefined {
  const held = entries.get(resourceKey(src))?.facts.get(name)
  return held?.validator === validator ? held.value as Promise<T | null> : undefined
}

/** The whole bodies held, in characters, and the documents known. */
export function heldText(): { chars: number; entries: number } { return { chars: textHeld, entries: entries.size } }

/** Test support. */
export function resetDocumentResources(): void {
  entries.clear(); inFlight.clear(); textHeld = 0
}
