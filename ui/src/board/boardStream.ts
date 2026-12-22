/** What the daemon says on its stream: a new voice target, a page to show, or that the board changed. */
type Said = 'target' | 'page' | 'board'
type Hears = (data: string) => void

const SAID: Said[] = ['target', 'page', 'board']
/** A stream refused outright, as by a daemon still booting after a deploy, is opened again after this long. */
const REFUSED_MS = 5_000

/**
 * The document's one stream of server-sent events from its daemon
 * (`GET /api/v1/voice/events`), open while somebody listens and the document
 * is visible.
 *
 * A browser holds six connections to one address, and a pane layout can show
 * as many pages, so pages that listen for `board` alone take turns at a stream
 * (a Web Lock), and whoever has one passes `board` on to the rest.
 */
export class BoardStream {
  private readonly hears = new Map<Said, Set<Hears>>()
  private source: EventSource | null = null
  private turn: AbortController | null = null
  private others: BroadcastChannel | null = null
  private again: number | undefined
  private recorder: string | undefined
  private readonly base: string
  constructor(base: string) { this.base = base }

  /** Calls `fn` with the data of each `said` event until the answer is called. */
  on(said: Said, fn: Hears): () => void {
    if (!this.hears.size) document.addEventListener('visibilitychange', this.settle)
    const fns = this.hears.get(said) ?? new Set()
    this.hears.set(said, fns.add(fn))
    this.settle()
    return () => {
      fns.delete(fn)
      if (!fns.size && this.hears.get(said) === fns) this.hears.delete(said)
      if (this.hears.size) return
      document.removeEventListener('visibilitychange', this.settle)
      this.close()
      this.recorder = undefined
    }
  }

  /** Carries the target of the recorder on `recorder` from now on. */
  follow(recorder: string | undefined): void {
    if (recorder === this.recorder) return
    this.recorder = recorder
    if (!this.source) return
    this.source.close()
    this.connect()
  }

  private readonly settle = (): void => {
    if (document.hidden) { this.close(); return }
    if (this.source || this.again !== undefined || typeof EventSource === 'undefined') return
    if (typeof BroadcastChannel !== 'undefined' && !this.others) {
      this.others = new BroadcastChannel(`shuttle-board:${this.base}`)
      this.others.onmessage = () => { if (!this.source) this.say('board', '{}') }
    }
    const boardAlone = this.hears.size === 1 && this.hears.has('board')
    if (!boardAlone || !navigator.locks) { this.connect(); return }
    if (this.turn) return
    const turn = this.turn = new AbortController()
    navigator.locks.request(`shuttle-board:${this.base}`, { signal: turn.signal }, () => new Promise<void>(done => {
      turn.signal.addEventListener('abort', () => done())
      if (!this.source) this.connect()
    })).catch(() => { /* Hidden, or nobody listening, before its turn came. */ })
  }

  private connect(): void {
    const query = this.recorder ? `?${new URLSearchParams({ recorder: this.recorder })}` : ''
    const source = this.source = new EventSource(`${this.base}/api/v1/voice/events${query}`)
    for (const said of SAID) source.addEventListener(said, event => {
      if (this.source !== source) return
      this.say(said, (event as MessageEvent<string>).data)
      if (said === 'board') this.others?.postMessage(said)
    })
    source.addEventListener('error', () => {
      if (this.source !== source || source.readyState !== EventSource.CLOSED) return
      this.close()
      this.again = window.setTimeout(() => { this.again = undefined; this.settle() }, REFUSED_MS)
    })
  }

  private close(): void {
    this.source?.close()
    this.source = null
    this.turn?.abort()
    this.turn = null
    this.others?.close()
    this.others = null
    window.clearTimeout(this.again)
    this.again = undefined
  }

  private say(said: Said, data: string): void { for (const fn of this.hears.get(said) ?? []) fn(data) }
}

const streams = new Map<string, BoardStream>()
/** The document's stream from the daemon at `base`, however many listen to it. */
export function boardStream(base: string): BoardStream {
  let stream = streams.get(base)
  if (!stream) streams.set(base, stream = new BoardStream(base))
  return stream
}
