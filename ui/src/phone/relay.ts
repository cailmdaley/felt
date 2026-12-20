/**
 * The page's end of `/api/v1/voice/audio`: at most one WebSocket at a time,
 * binary frames of PCM (or packed Opus when negotiated) out, the relay's status
 * frames in.
 *
 * Nothing is held for later. A chunk goes out only while the relay reports
 * `connected` (hark is listening) and the socket keeps up (`BUFFERED_LIMIT` /
 * `BUFFERED_LIMIT_OPUS`); anything else is dropped. Once hark has listened, a
 * drop starts a loss (`onLoss(since, null)`), and the next chunk or silence
 * transition that goes out ends it (`onLoss(since, until)`), so the page can
 * say what is missing. During gated silence no audio bytes are sent: one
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
import {
  BUFFERED_LIMIT,
  BUFFERED_LIMIT_OPUS,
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

export interface RelayOptions {
  url: string
  onLink: (link: LinkState, reason: string | null) => void
  /** Audio stopped reaching hark at `since`; `until` is set once it flows again. */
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
  /** When non-null, the mic is currently in gated silence with this pre-roll window. */
  private silentPreRollMs: number | null = null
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

  /** Send one chunk if hark is listening and the socket keeps up; drop it otherwise. */
  send(chunk: ArrayBuffer): void {
    if (this.closed) return
    this.silentPreRollMs = null
    this.stopKeepalive()
    const socket = this.socket
    if (socket && socket.readyState === OPEN && this.link === 'connected') {
      const payload = this.codec === 'opus' && this.encoder ? this.encoder.encodeChunk(chunk) : chunk
      const limit = this.codec === 'opus' ? BUFFERED_LIMIT_OPUS : BUFFERED_LIMIT
      if (socket.bufferedAmount + payload.byteLength <= limit) {
        socket.send(payload)
        this.clearLoss()
        return
      }
    }
    this.markLoss()
  }

  /** Notify the daemon that gated silence began so it feeds local silence into hark. */
  sendSilence(preRollMs = 0): void {
    if (this.closed) return
    this.silentPreRollMs = preRollMs
    this.encoder?.reset()
    const socket = this.socket
    if (socket && socket.readyState === OPEN && this.link === 'connected') {
      socket.send(JSON.stringify({ type: 'silence', pre_roll_ms: preRollMs }))
      this.clearLoss()
      this.scheduleKeepalive()
    }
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
    this.silentPreRollMs = null
    this.stopKeepalive()
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    this.dropSocket(1000, 'mic stopped')
    if (this.encoder) {
      this.encoder.close()
      this.encoder = null
    }
    this.codec = 'pcm'
    // A terminal state stays what the page reads; only a live link goes idle.
    if (!TERMINAL_LINKS.has(this.link)) this.setLink('idle', null)
  }

  private clearLoss(): void {
    if (this.lostSince !== null) {
      const since = this.lostSince
      this.lostSince = null
      this.options.onLoss?.(since, this.now())
    }
  }

  private markLoss(): void {
    if (!this.listened || this.lostSince !== null) return
    this.lostSince = this.now()
    this.options.onLoss?.(this.lostSince, null)
  }

  private scheduleKeepalive(): void {
    this.stopKeepalive()
    if (this.closed || this.silentPreRollMs === null) return
    const socket = this.socket
    if (!socket || socket.readyState !== OPEN || this.link !== 'connected') return
    this.keepaliveTimer = this.setTimer(() => {
      this.keepaliveTimer = null
      if (this.closed || this.silentPreRollMs === null) return
      if (this.socket !== socket || socket.readyState !== OPEN || this.link !== 'connected') return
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
    const socket = this.socket
    this.socket = null
    if (!socket) return
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
    socket.onerror = null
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
      if (status.state === 'connected' && this.silentPreRollMs !== null && this.socket === socket && socket.readyState === OPEN) {
        socket.send(JSON.stringify({ type: 'silence', pre_roll_ms: this.silentPreRollMs }))
        this.clearLoss()
        this.scheduleKeepalive()
      }
    }
    socket.onerror = () => {}
    socket.onclose = (event) => {
      this.clearTimer(openTimer)
      if (this.socket !== socket) return
      this.stopKeepalive()
      this.socket = null
      this.codec = 'pcm'
      const meaning = closeMeaning(event.code, this.lastStatus)
      if (TERMINAL_LINKS.has(meaning)) {
        this.closed = true
        if (this.encoder) {
          this.encoder.close()
          this.encoder = null
        }
        this.setLink(meaning, this.lastStatus?.reason ?? event.reason ?? null)
        return
      }
      this.markLoss()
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
