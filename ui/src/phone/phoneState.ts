/**
 * Relay status, audio health, reconnect timing and words for lost audio.
 * Nothing is held for later: hark pads gaps with silence on its own clock,
 * so late audio would count twice.
 */

import { clockSeconds } from '../sdk/civilDay.js'

/** The relay socket's state. */
export type LinkState =
  | 'idle'
  | 'opening'
  | 'waiting'
  | 'connected'
  | 'reconnecting'
  | 'refused'
  | 'ended'
  | 'replaced'

/** Negotiated phone audio wire codec. */
export type AudioCodec = 'pcm' | 'opus'

/** A terminal link state: the relay closed for a reason a retry won't change. */
export const TERMINAL_LINKS: ReadonlySet<LinkState> = new Set(['refused', 'ended', 'replaced'])

/** The relay's close codes (`ShuttleWeb.PhoneAudioSocket.close_code/1`). */
const RELAY_CLOSE_CODES: Readonly<Record<number, LinkState>> = {
  4404: 'refused',
  4409: 'replaced',
  4410: 'ended',
  4500: 'ended',
}

export interface RelayStatus {
  state: 'waiting' | 'connected' | 'refused' | 'ended' | 'replaced'
  reason: string | null
  codec?: AudioCodec | null
}

const RELAY_STATES = new Set<RelayStatus['state']>(['waiting', 'connected', 'refused', 'ended', 'replaced'])
const AUDIO_CODECS = new Set<AudioCodec>(['pcm', 'opus'])

/** One of the relay's JSON status frames, or null for anything else. */
export function parseRelayStatus(text: string): RelayStatus | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.state !== 'string' || !RELAY_STATES.has(record.state as RelayStatus['state'])) return null
  const codec = typeof record.codec === 'string' && AUDIO_CODECS.has(record.codec as AudioCodec)
    ? (record.codec as AudioCodec)
    : null
  const status: RelayStatus = {
    state: record.state as RelayStatus['state'],
    reason: typeof record.reason === 'string' ? record.reason : null,
  }
  if (codec !== null) status.codec = codec
  return status
}

/**
 * What a closed socket means. The last status frame names a terminal close;
 * failing that, the close code does; anything else (a network drop, a
 * suspended tab, a daemon restart) is worth reconnecting.
 */
export function closeMeaning(code: number, lastStatus: RelayStatus | null): LinkState {
  if (lastStatus && TERMINAL_LINKS.has(lastStatus.state)) return lastStatus.state
  return RELAY_CLOSE_CODES[code] ?? 'reconnecting'
}

/** Reconnect backoff: 0.5 s doubling to a 8 s ceiling. */
export function reconnectDelay(attempt: number): number {
  return Math.min(500 * 2 ** Math.max(0, attempt), 8_000)
}

/** An open socket with more than this queued (about 2 s of PCM) is not
 *  keeping up; further chunks are dropped and counted as lost. */
export const BUFFERED_LIMIT = 2 * 16_000 * 2

/** Equivalent ~2.5 s queue ceiling when streaming 24 kbps Opus. */
export const BUFFERED_LIMIT_OPUS = 8_192

/** Keepalive interval during gated silence (well under the 60 s WS idle timeout). */
export const SILENCE_KEEPALIVE_MS = 10_000

/** Whether captured audio is still flowing, judged from the track and context. */
export type AudioHealth = 'ok' | 'muted' | 'suspended' | 'ended'

export function audioHealth(
  trackState: MediaStreamTrackState | 'missing',
  muted: boolean,
  contextState: string,
): AudioHealth {
  if (trackState !== 'live') return 'ended'
  if (muted) return 'muted'
  return contextState === 'running' ? 'ok' : 'suspended'
}

/**
 * The relay socket's URL beside the page (or beside an absolute API base),
 * bound to the recording with launch id `launch`.
 */
export function relayUrl(
  shuttleBase: string,
  location: Pick<Location, 'protocol' | 'host'>,
  launch: string | null,
  recorder?: string | null,
  codec?: AudioCodec | null,
): string {
  const base = shuttleBase ? new URL(shuttleBase) : null
  const protocol = (base?.protocol ?? location.protocol) === 'https:' ? 'wss:' : 'ws:'
  const host = base?.host ?? location.host
  const prefix = base ? base.pathname.replace(/\/+$/, '') : ''
  const params = new URLSearchParams()
  if (launch) params.set('launch', launch)
  if (recorder) params.set('recorder', recorder)
  if (codec === 'opus') params.set('codec', 'opus')
  const query = params.size ? `?${params.toString()}` : ''
  return `${protocol}//${host}${prefix}/api/v1/voice/audio${query}`
}

/** Append `codec=opus` to an existing relay URL unless already present. */
export function withOpusCodec(url: string): string {
  const parsed = new URL(url)
  if (!parsed.searchParams.has('codec')) parsed.searchParams.set('codec', 'opus')
  return parsed.toString()
}

/**
 * The status line. `lostSince` is when audio stopped reaching hark after it
 * had been listening (a drop, or a socket that could not keep up).
 */
export function linkWords(link: LinkState, reason: string | null, lostSince: number | null = null): string {
  if (lostSince !== null && !TERMINAL_LINKS.has(link) && link !== 'idle') {
    return link === 'connected'
      ? `The connection can’t keep up — audio lost since ${clockSeconds(lostSince)}`
      : `Reconnecting — audio lost since ${clockSeconds(lostSince)}`
  }
  switch (link) {
    case 'idle': return 'Mic off'
    case 'opening': return 'Connecting…'
    case 'waiting': return 'Loading models — speech isn’t captured until Listening'
    case 'connected': return 'Listening'
    case 'reconnecting': return 'Reconnecting — speech isn’t captured until Listening'
    case 'refused': return reason ? `Refused: ${reason}` : 'The relay refused the mic'
    case 'ended': return reason ? `Ended: ${reason}` : 'Listening ended'
    case 'replaced': return reason ?? 'Another device is now the microphone'
  }
}
