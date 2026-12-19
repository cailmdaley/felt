import { clockTime } from '../../sdk/civilDay.js'
import { getDaemonJson } from '../daemonApi.js'

/** A session's latest usage, from `GET /api/v1/transcript/usage`. Times are epoch milliseconds. */
export interface TranscriptUsage {
  context?: number
  window?: number
  cached?: number
  cache_warm_until?: number
  cache_ttl?: number
  hit_share?: number
  at?: number
}

/** The session's usage, or null when its host has none to report or cannot be reached. */
export async function fetchTranscriptUsage(shuttleBase: string, session: string, host: string | undefined): Promise<TranscriptUsage | null> {
  const query = new URLSearchParams({ session, ...(host ? { host } : {}) })
  try {
    return await getDaemonJson<TranscriptUsage>(`${shuttleBase}/api/v1/transcript/usage?${query}`)
  } catch {
    return null
  }
}

/** Compact token counts: a decimal only below 100k, where it still says something. */
export function tokenLabel(tokens: number): string {
  if (tokens >= 999_500) return `${Number((tokens / 1_000_000).toFixed(1))}M`
  if (tokens >= 100_000) return `${Math.round(tokens / 1000)}k`
  if (tokens >= 1000) return `${Number((tokens / 1000).toFixed(1))}k`
  return String(tokens)
}

/** When the cache stays warm until, while the estimate says it still is. */
export function warmUntil(usage: TranscriptUsage | null): number | undefined {
  const until = usage?.cache_warm_until
  return until !== undefined && until > Date.now() ? until : undefined
}

/**
 * The window a session's context is read against. Claude transcripts record
 * none; Claude sessions run with a million-token window.
 */
function contextWindow(recorded: number | undefined, agent: string | undefined): number | undefined {
  return recorded || (agent?.startsWith('claude') ? 1_000_000 : undefined)
}

/** Cadence between transcript usage refreshes and warm-cache dot updates. */
export const USAGE_REFRESH_MS = 15_000

/** Tracks a card's transcript usage across session changes with stale-read guards and warm-cache timing. */
export class SessionUsageTracker {
  private readonly base: string
  private readonly onUpdate: () => void
  private value: TranscriptUsage | null = null
  private session: string | undefined
  private readAt = -Infinity
  private generation = 0
  private warmTimer: number | undefined

  constructor(base: string, onUpdate: () => void) {
    this.base = base
    this.onUpdate = onUpdate
  }

  get usage(): TranscriptUsage | null { return this.value }

  /** Follow `session` on `host`, resetting cached figures on session change and fetching when due. */
  follow(session: string | undefined, host: string | undefined, opts?: { throttleMs?: number }): void {
    const changed = session !== this.session
    if (changed) {
      this.generation++
      this.session = session
      this.value = null
      this.readAt = -Infinity
      this.stopWarmTimer()
    }
    if (!session) return
    const throttleMs = opts?.throttleMs
    if (!changed && throttleMs === undefined) return
    if (throttleMs !== undefined && Date.now() - this.readAt < throttleMs) return
    this.readAt = Date.now()
    void this.read(session, host)
  }

  /** Re-read the active session's usage without clearing existing figures on failure. */
  refresh(session: string | undefined, host: string | undefined): void {
    if (!session || session !== this.session) return
    this.readAt = Date.now()
    void this.read(session, host)
  }

  /** Keep calling `onTick` on {@link USAGE_REFRESH_MS} while the cache estimate is still warm. */
  syncWarmTimer(onTick: () => boolean): void {
    if (warmUntil(this.value) === undefined) {
      this.stopWarmTimer()
      return
    }
    if (this.warmTimer !== undefined) return
    this.warmTimer = window.setInterval(() => {
      if (!onTick() || warmUntil(this.value) === undefined) this.stopWarmTimer()
    }, USAGE_REFRESH_MS)
  }

  stopWarmTimer(): void {
    if (this.warmTimer !== undefined) {
      clearInterval(this.warmTimer)
      this.warmTimer = undefined
    }
  }

  reset(): void {
    this.generation++
    this.value = null
    this.session = undefined
    this.readAt = -Infinity
    this.stopWarmTimer()
  }

  private async read(session: string, host: string | undefined): Promise<void> {
    const gen = ++this.generation
    const usage = await fetchTranscriptUsage(this.base, session, host)
    if (this.generation !== gen || this.session !== session) return
    this.value = usage ?? this.value
    this.onUpdate()
  }
}

/**
 * Paint the session's usage: context as its token count, tinted from verdigris
 * toward red as it fills the window; the cache as a verdigris dot draining as
 * the entry ages, an alarm-red ring once cold.
 */
export function paintUsage(context: HTMLElement, cache: HTMLElement, usage: TranscriptUsage | null, agent: string | undefined): void {
  const count = (n: number): string => new Intl.NumberFormat('en-US').format(n)
  const tokens = usage?.context
  const window_ = tokens === undefined ? undefined : contextWindow(usage?.window, agent)
  const share = tokens !== undefined && window_ ? Math.round(Math.min(1, tokens / window_) * 100) : undefined
  context.hidden = tokens === undefined
  context.textContent = tokens === undefined ? '' : tokenLabel(tokens)
  context.title = tokens === undefined ? '' : `Context: ${count(tokens)} tokens${window_ ? ` of a ${count(window_)}-token window (${share}% full)` : ''}`
  if (share === undefined) context.style.removeProperty('color')
  else context.style.color = `color-mix(in oklch, var(--kbn-alarm) ${share}%, var(--kbn-tempered))`

  const until = usage?.cache_warm_until
  const now = Date.now()
  const warm = until !== undefined && until > now
  const said = until === undefined ? '' : warm ? `Cache warm until ${clockTime(until)}` : `Cache cold since ${clockTime(until)}`
  cache.hidden = until === undefined
  cache.dataset.cache = until === undefined ? '' : warm ? 'warm' : 'cold'
  cache.title = until === undefined ? '' : `${said} (estimated from cache usage)`
  cache.setAttribute('aria-label', said)
  cache.style.setProperty('--ws-cache-left', warm ? String(Math.min(1, (until - now) / (usage?.cache_ttl ?? 300_000))) : '0')
}
