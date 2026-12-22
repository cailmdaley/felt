/**
 * The page's end of `/api/v1/voice/audio`: at most one WebSocket at a time,
 * binary frames of PCM (or packed Opus when negotiated) out, the relay's status
 * frames in.
 *
 * What is said while the link is down is held and sent once it is back. A chunk
 * goes out while the relay reports `connected` (hark is listening) and the socket
 * keeps up (`BUFFERED_LIMIT` / `BUFFERED_LIMIT_OPUS`). Once hark has listened, a
 * chunk that cannot go out waits, up to `HELD_CHUNKS`, and so does one still in the
 * buffer of a socket that closed. hark places audio by its order and length, so
 * quiet inside what is held is held too, as zeros. When the hold is full the oldest
 * chunk is dropped, which starts a loss (`onLoss(since, null)`); the next chunk that
 * goes out ends it (`onLoss(since, until)`), so the page can say what is missing.
 * Speech into the muted mic is held as zeros, since it would otherwise reach hark
 * after an unmute.
 *
 * During gated silence no audio bytes are sent: one
 * `{"type":"silence","pre_roll_ms":…}` frame tells the daemon to synthesize
 * silence locally into hark, and a lightweight `{"type":"keepalive"}` every
 * 10 s keeps the WebSocket open across the 60 s idle timeout.
 *
 * A drop that is not one of the relay's terminal closes reconnects with backoff
 * until `close()`; a socket that never opens counts as a drop. Every callback
 * checks it belongs to the current socket, so a late event from an old one
 * changes nothing.
 */

import type { AudioEncoderLike } from './opus'
import { CHUNK_MS, CHUNK_SAMPLES } from './pcm'
import {
  BUFFERED_LIMIT,
  BUFFERED_LIMIT_OPUS,
  HELD_CHUNKS,
  PUMP_MS,
  SILENCE_KEEPALIVE_MS,
  TERMINAL_LINKS,
  closeMeaning,
  parseRelayStatus,
  reconnectDelay,
  withOpusCodec,
  type AudioCodec,
  type LinkState,
  type RelayStatus,
} from './phoneState'

/** The slice of WebSocket the relay uses, so tests can stand one in. */
export interface SocketLike {
  binaryType: BinaryType
  readonly readyState: number
  readonly bufferedAmount: number
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  onerror: ((event: Event) => void) | null
  send(data: ArrayBuffer | string): void
  close(code?: number, reason?: string): void
}

const OPEN = 1
/** A socket that has not opened by now (a proxy that swallowed the upgrade) is retried. */
const OPEN_TIMEOUT_MS = 10_000
/** An open socket that moves nothing for this long while chunks wait is replaced. */
const STALL_MS = 8_000
const ZEROS = new ArrayBuffer(CHUNK_SAMPLES * 2)

/** A chunk of PCM and when it was captured. */
interface Chunk { pcm: ArrayBuffer; at: number }

export interface RelayOptions {
  url: string
  onLink: (link: LinkState, reason: string | null) => void
  /** The mic is muted: what it hears is not to be held. */
  muted?: () => boolean
  /** Audio from `since` was dropped; `until` is set once audio flows again. */
  onLoss?: (since: number, until: number | null) => void
  /** Optional Opus encoder loader; if it resolves to an encoder, `codec=opus` is requested. */
  loadEncoder?: () => Promise<AudioEncoderLike | null>
  /** Pre-built encoder (for tests or callers that already loaded one). */
  encoder?: AudioEncoderLike | null
  keepaliveMs?: number
  createSocket?: (url: string) => SocketLike
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  now?: () => number
}

export class RelayLink {
  private socket: SocketLike | null = null
  private lastStatus: RelayStatus | null = null
  private attempt = 0
  private timer: unknown = null
  private keepaliveTimer: unknown = null
  private closed = true
  /** hark has listened on this link at least once. */
  private listened = false
  /** Gated silence, from when its audio is owed, and whether the daemon fills it. */
  private quiet: { from: number; relayed: boolean } | null = null
  private held: Chunk[] = []
  /** Chunks this socket took, the newest of which may still be in its buffer. */
  private sent: (Chunk & { bytes: number })[] = []
  private buffered = 0
  private movedAt = 0
  private pumpTimer: unknown = null
  private encoder: AudioEncoderLike | null = null
  private encoderReady = false
  private openGeneration = 0
  private readonly options: RelayOptions
  private readonly keepaliveMs: number
  private readonly createSocket: (url: string) => SocketLike
  private readonly setTimer: (run: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly now: () => number
  link: LinkState = 'idle'
  codec: AudioCodec = 'pcm'
  lostSince: number | null = null

  constructor(options: RelayOptions) {
    this.options = options
    this.encoder = options.encoder ?? null
    this.encoderReady = options.encoder !== undefined || options.loadEncoder === undefined
    this.keepaliveMs = options.keepaliveMs ?? SILENCE_KEEPALIVE_MS
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url))
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    this.now = options.now ?? Date.now
  }

  open(): void {
    if (!this.closed) return
    this.closed = false
    if (this.encoderReady || !this.options.loadEncoder) {
      this.connect()
      return
    }
    const generation = ++this.openGeneration
    this.setLink('opening', null)
    void this.options.loadEncoder().then(
      (encoder) => {
        if (this.closed || generation !== this.openGeneration) {
          encoder?.close()
          return
        }
        this.encoder = encoder
        this.encoderReady = true
        this.connect()
      },
      () => {
        if (this.closed || generation !== this.openGeneration) return
        this.encoder = null
        this.encoderReady = true
        this.connect()
      },
    )
  }

  /** Send one chunk, or hold it until hark is listening and the socket keeps up. */
  send(pcm: ArrayBuffer): void {
    if (this.closed) return
    const now = this.now()
    const quiet = this.quiet
    this.quiet = null
    this.stopKeepalive()
    if (!this.listened) return
    if (quiet && !quiet.relayed) this.holdQuiet(quiet.from, now - CHUNK_MS)
    const waits = this.held.length > 0 || !this.ready()
    this.hold({ pcm: waits && this.options.muted?.() ? ZEROS : pcm, at: now })
    this.pump()
  }

  /** Notify the daemon that gated silence began so it feeds local silence into hark. */
  sendSilence(preRollMs = 0): void {
    if (this.closed) return
    this.quiet = { from: this.now() + preRollMs, relayed: false }
    this.pump()
  }

  private ready(): SocketLike | null {
    return this.socket?.readyState === OPEN && this.link === 'connected' ? this.socket : null
  }

  private hold(chunk: Chunk): void {
    this.held.push(chunk)
    while (this.held.length > HELD_CHUNKS) {
      const dropped = this.held.shift()!
      if (dropped.pcm !== ZEROS) this.markLoss(dropped.at)
    }
  }

  private holdQuiet(from: number, to: number): void {
    const chunks = Math.min(Math.floor((to - from) / CHUNK_MS), HELD_CHUNKS)
    for (let i = chunks - 1; i >= 0; i--) this.hold({ pcm: ZEROS, at: to - i * CHUNK_MS })
  }

  /** Send what is held, as far as the socket keeps up, then any silence. */
  private pump(): void {
    if (this.pumpTimer !== null) this.clearTimer(this.pumpTimer)
    this.pumpTimer = null
    const socket = this.ready()
    if (!socket) return
    this.settle(socket)
    const quiet = this.quiet
    if (quiet && !quiet.relayed && this.held.length > 0) {
      const now = this.now()
      if (now - quiet.from >= CHUNK_MS) {
        this.holdQuiet(quiet.from, now)
        quiet.from = now
      }
    }
    const opus = this.codec === 'opus' ? this.encoder : null
    const limit = opus ? BUFFERED_LIMIT_OPUS : BUFFERED_LIMIT
    while (this.held.length > 0 && socket.bufferedAmount < limit) {
      const chunk = this.held.shift()!
      const payload = opus ? opus.encodeChunk(chunk.pcm) : chunk.pcm
      socket.send(payload)
      this.sent.push({ ...chunk, bytes: payload.byteLength })
      this.buffered = socket.bufferedAmount
      this.clearLoss(chunk.at)
    }
    if (this.held.length > 0) {
      if (this.now() - this.movedAt > STALL_MS) {
        this.dropSocket()
        this.retry('the connection stalled')
        return
      }
      this.pumpTimer = this.setTimer(() => {
        this.pumpTimer = null
        this.pump()
      }, PUMP_MS)
    } else if (quiet && !quiet.relayed) {
      this.encoder?.reset()
      socket.send(JSON.stringify({ type: 'silence', pre_roll_ms: Math.max(0, quiet.from - this.now()) }))
      quiet.relayed = true
      this.scheduleKeepalive()
    }
  }

  /** Forget the chunks that have left the socket's buffer, and note when it last moved. */
  private settle(socket: SocketLike): void {
    const waiting = socket.bufferedAmount
    if (waiting === 0 || waiting < this.buffered) this.movedAt = this.now()
    this.buffered = waiting
    let kept = 0
    let bytes = 0
    while (kept < this.sent.length && bytes < waiting) bytes += this.sent[this.sent.length - ++kept].bytes
    this.sent = this.sent.slice(this.sent.length - kept)
  }

  /** The socket is gone: what never left its buffer is held again. */
  private reclaim(socket: SocketLike): void {
    this.settle(socket)
    const held = [...this.sent, ...this.held]
    this.sent = []
    this.held = []
    for (const { pcm, at } of held) this.hold({ pcm, at })
    if (this.quiet?.relayed) this.quiet = { from: Math.max(this.quiet.from, this.now()), relayed: false }
  }

  /** Reconnect now rather than at the next backoff tick (the tab came back). */
  nudge(): void {
    if (this.closed || this.socket || this.timer === null) return
    this.clearTimer(this.timer)
    this.timer = null
    this.connect()
  }

  close(): void {
    this.closed = true
    this.openGeneration += 1
    this.stopKeepalive()
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    this.dropSocket(1000, 'mic stopped')
    this.forget()
    if (this.encoder) {
      this.encoder.close()
      this.encoder = null
    }
    this.codec = 'pcm'
    // A terminal state stays what the page reads; only a live link goes idle.
    if (!TERMINAL_LINKS.has(this.link)) this.setLink('idle', null)
  }

  private forget(): void {
    this.held = []
    this.sent = []
    this.quiet = null
  }

  private clearLoss(until: number): void {
    if (this.lostSince === null) return
    const since = this.lostSince
    this.lostSince = null
    this.options.onLoss?.(since, until)
  }

  private markLoss(since: number): void {
    if (this.lostSince !== null) return
    this.lostSince = since
    this.options.onLoss?.(since, null)
  }

  private scheduleKeepalive(): void {
    this.stopKeepalive()
    const socket = this.ready()
    if (this.closed || !this.quiet || !socket) return
    this.keepaliveTimer = this.setTimer(() => {
      this.keepaliveTimer = null
      if (this.closed || !this.quiet) return
      if (this.ready() !== socket) return
      socket.send(JSON.stringify({ type: 'keepalive' }))
      this.scheduleKeepalive()
    }, this.keepaliveMs)
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer !== null) {
      this.clearTimer(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
  }

  private dropSocket(code?: number, reason?: string): void {
    this.stopKeepalive()
    if (this.pumpTimer !== null) this.clearTimer(this.pumpTimer)
    this.pumpTimer = null
    const socket = this.socket
    this.socket = null
    if (!socket) return
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
    socket.onerror = null
    this.reclaim(socket)
    socket.close(code, reason)
  }

  private dialUrl(): string {
    return this.encoder ? withOpusCodec(this.options.url) : this.options.url
  }

  private connect(): void {
    if (this.closed || this.socket) return
    this.lastStatus = null
    this.codec = 'pcm'
    const nextLink: LinkState = this.attempt === 0 && !this.listened ? 'opening' : 'reconnecting'
    if (this.link !== nextLink) this.setLink(nextLink, null)
    let socket: SocketLike
    try {
      socket = this.createSocket(this.dialUrl())
    } catch (error) {
      this.retry(`could not open the relay: ${(error as Error).message}`)
      return
    }
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    const openTimer = this.setTimer(() => {
      if (this.socket !== socket || socket.readyState === OPEN) return
      this.dropSocket()
      this.retry('the relay did not answer')
    }, OPEN_TIMEOUT_MS)
    socket.onopen = () => {
      if (this.socket !== socket) return
      this.clearTimer(openTimer)
      this.attempt = 0
    }
    socket.onmessage = (event) => {
      if (this.socket !== socket || typeof event.data !== 'string') return
      const status = parseRelayStatus(event.data)
      if (!status) return
      this.lastStatus = status
      if (status.state === 'connected') {
        this.codec = status.codec === 'opus' && this.encoder ? 'opus' : 'pcm'
        this.encoder?.reset()
        this.listened = true
      }
      this.setLink(status.state, status.reason)
      if (status.state === 'connected') {
        this.buffered = 0
        this.movedAt = this.now()
        this.pump()
      }
    }
    socket.onerror = () => {}
    socket.onclose = (event) => {
      this.clearTimer(openTimer)
      if (this.socket !== socket) return
      this.stopKeepalive()
      this.reclaim(socket)
      this.socket = null
      this.codec = 'pcm'
      const meaning = closeMeaning(event.code, this.lastStatus)
      if (TERMINAL_LINKS.has(meaning)) {
        this.closed = true
        this.forget()
        if (this.encoder) {
          this.encoder.close()
          this.encoder = null
        }
        this.setLink(meaning, this.lastStatus?.reason ?? event.reason ?? null)
        return
      }
      this.retry(event.reason || null)
    }
  }

  private retry(reason: string | null): void {
    if (this.closed || this.timer !== null) return
    this.setLink('reconnecting', reason)
    const delay = reconnectDelay(this.attempt)
    this.attempt += 1
    this.timer = this.setTimer(() => {
      this.timer = null
      this.connect()
    }, delay)
  }

  private setLink(link: LinkState, reason: string | null): void {
    this.link = link
    this.options.onLink(link, reason)
  }
}
