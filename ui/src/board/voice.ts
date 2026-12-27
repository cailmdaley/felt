import { boardStream, type BoardStream } from './boardStream.js'
import { getDaemonJson, postDaemonJson } from './daemonApi.js'

/** A voice write unanswered this long fails, so the writes queued behind it still go. */
const WRITE_MS = 15_000

export interface VoiceStatus {
  /** The audio recorder, not the target card's origin. */
  recorder?: string
  available: boolean
  enabled: boolean
  muted: boolean
  state: 'off' | 'starting' | 'listening' | 'failed'
  follow: boolean
  system_audio: boolean
  words?: number
  quiet_seconds?: number
  pinned_quiet_seconds?: number
  sources: Array<'desktop' | 'phone'>
  source: 'desktop' | 'phone'
  launch: string | null
  /** Where live voice goes; `source` names what set it, when that was not Rex. A pushed route carries its `cold`. */
  target: VoiceDestination & { source?: string } | null
  last: { fiber_id: string; at: string; status: 'delivered' | 'unconfirmed' | 'waiting' | 'held' | 'failed'; detail?: string } | null
  error: string | null
  /** Whether Listen follows Rex, stays pinned to a card, or records a meeting there. */
  mode?: 'off' | 'following' | 'pinned' | 'meeting'
  /** Where words go right now. */
  destination?: VoiceDestination | null
  paused?: boolean
  /** Speech said into the muted mic that the recording holds until Listen stops: its seconds, since when, and whether a recovery runs. */
  muted_speech?: MutedSpeech | null
}

export interface MutedSpeech {
  seconds: number
  since: string | null
  recovering: boolean
}

/** How much was said while muted, in the words the mute control uses: `40 s`, `4 min`. */
export const mutedAmount = (seconds: number): string =>
  seconds < 60 ? `${Math.max(1, Math.round(seconds))} s` : `${Math.round(seconds / 60)} min`

export const voicePollDelay = (visible: boolean, success: boolean, status: VoiceStatus | null): number | null =>
  !visible ? null : success && status?.enabled && status.state !== 'failed' ? 2_000 : 15_000

/** A card Listen sends to. `cold`: it has no live worker, so words stay in the transcript unless they end with “send”. */
export interface VoiceDestination {
  fiber_id: string
  origin: string
  name: string
  cold?: boolean
}

/** The card Listen's words reach now. */
export const voiceDestination = (voice: VoiceStatus | null): VoiceDestination | null =>
  voice?.destination ?? voice?.target ?? null

/** A page of a fiber a session asked the board to show (`POST /api/v1/board/open`). */
export interface BoardOpen {
  fiber_id: string
  origin: string
  page: 'constitution' | 'tapestry' | 'files'
}

export interface VoiceUpdate {
  enabled?: boolean
  muted?: boolean
  follow?: boolean
  /** true starts a meeting on `target`, unmuted; false ends one and follows again. */
  meeting?: boolean
  words?: number
  quiet_seconds?: number
  pinned_quiet_seconds?: number
  source?: 'desktop' | 'phone'
  target?: Pick<VoiceDestination, 'fiber_id' | 'origin' | 'name'>
  /** The card on screen where Listen was pressed: following starts there. */
  viewing?: Pick<VoiceDestination, 'fiber_id' | 'origin' | 'name'>
}

/**
 * One visible-tab poll and one ordered write stream per board. From the
 * document's {@link BoardStream} it hears the voice target as it moves, and
 * `onOpen`, a page a session asked for.
 */
export class Voice {
  status: VoiceStatus | null = null
  onOpen: ((open: BoardOpen) => void) | null = null
  private readonly stream: BoardStream
  private unhear: Array<() => void> = []
  private recorder: string | undefined
  private timer: number | null = null
  private expectedEnabled: boolean | null = null
  private settingsRetries = 0
  private read: AbortController | null = null
  private revision = 0
  private writes = Promise.resolve()
  private listeners = new Set<() => void>()
  private mounted = false
  private base: string
  constructor(base: string) { this.base = base; this.stream = boardStream(base) }
  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  private notify(): void {
    if (this.status) this.recorder = this.status.enabled ? (this.status.recorder ?? this.recorder) : undefined
    if (this.mounted) this.stream.follow(this.recorder)
    this.listeners.forEach(fn => fn())
  }
  mount(): void {
    this.mounted = true
    document.addEventListener('visibilitychange', this.visibility)
    window.addEventListener('shuttle-voice-settings-saved', this.settingsSaved)
    void this.poll()
    this.unhear = [
      this.stream.on('target', this.pushed),
      this.stream.on('page', data => this.onOpen?.(JSON.parse(data) as BoardOpen)),
    ]
  }
  dispose(): void {
    this.mounted = false
    document.removeEventListener('visibilitychange', this.visibility)
    window.removeEventListener('shuttle-voice-settings-saved', this.settingsSaved)
    for (const off of this.unhear.splice(0)) off()
    if (this.timer !== null) window.clearTimeout(this.timer)
    this.read?.abort()
    this.read = null
  }
  /** A pushed route shows at once; a read already in flight is stale and dropped. */
  private pushed = (data: string): void => {
    if (!this.status) return
    this.revision++
    const target = JSON.parse(data) as VoiceStatus['target']
    this.status = { ...this.status, target, destination: this.status.enabled ? target : null }
    this.notify()
  }
  private settingsSaved = (event: Event): void => {
    this.expectedEnabled = (event as CustomEvent<boolean>).detail
    this.settingsRetries = 10
    this.read?.abort()
    this.read = null
    void this.poll()
  }
  private visibility = (): void => {
    if (document.hidden) {
      if (this.timer !== null) window.clearTimeout(this.timer)
      this.timer = null
      this.read?.abort()
    } else {
      if (this.read) {
        this.read.abort()
        this.read = null
      }
      void this.poll()
    }
  }
  set(values: VoiceUpdate): Promise<void> {
    // Let a fresh start (desktop or phone) select its recorder; every control on a live or targeted recorder stays there.
    return this.write('/api/v1/voice', values, Boolean(values.enabled && (values.source === 'phone' || !this.status?.enabled)))
  }
  /** Ask the recording to transcribe what it holds from while muted; the words reach the board as a document, never a worker. */
  recover(): Promise<void> { return this.write('/api/v1/voice/recover', {}) }
  private write(path: string, values: object, anyRecorder = false): Promise<void> {
    const task = this.writes.then(async () => {
      const recorder = anyRecorder ? undefined : this.status?.recorder ?? this.recorder
      const status = await this.post(path, { ...values, ...(recorder ? { recorder } : {}) })
      this.revision++
      this.status = status
      this.notify()
    })
    this.writes = task.catch(() => {})
    return task
  }
  /** One write, abandoned after WRITE_MS whether or not the fetch honours its abort. */
  private post(path: string, body: unknown): Promise<VoiceStatus> {
    const controller = new AbortController()
    let timer = 0
    const deadline = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => { controller.abort(); reject(new Error('Voice request timed out')) }, WRITE_MS)
    })
    const request = postDaemonJson<VoiceStatus>(this.base, path, body, 'Voice request failed', { signal: controller.signal })
    return Promise.race([request, deadline]).finally(() => window.clearTimeout(timer))
  }
  private async poll(): Promise<void> {
    if (!this.mounted || document.hidden || this.read) return
    if (this.timer !== null) window.clearTimeout(this.timer)
    this.timer = null
    const controller = new AbortController()
    this.read = controller
    const revision = this.revision
    let success = false
    try {
      const query = this.recorder ? `?${new URLSearchParams({ recorder: this.recorder })}` : ''
      const status = await getDaemonJson<VoiceStatus>(`${this.base}/api/v1/voice${query}`, 'Voice unavailable', { signal: controller.signal })
      if (!controller.signal.aborted && revision === this.revision) {
        this.status = status
        if (this.expectedEnabled === status.enabled) this.expectedEnabled = null
        this.notify()
      }
      success = true
    } catch {
      if (!controller.signal.aborted && revision === this.revision) {
        this.status = null
        this.notify()
      }
    }
    finally {
      if (this.read === controller) this.read = null
      if (!controller.signal.aborted) {
        let delay = voicePollDelay(this.mounted && !document.hidden, success, this.status)
        if (delay !== null && this.expectedEnabled !== null && this.settingsRetries-- > 0) delay = 2_000
        else if (this.settingsRetries <= 0) this.expectedEnabled = null
        if (delay !== null) this.timer = window.setTimeout(() => { this.timer = null; void this.poll() }, delay)
      }
    }
  }
}
