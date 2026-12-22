import { describe, expect, it } from 'vitest'
import type { AudioEncoderLike } from './opus'
import { BUFFERED_LIMIT, BUFFERED_LIMIT_OPUS, HELD_CHUNKS, PUMP_MS, SILENCE_KEEPALIVE_MS, type LinkState } from './phoneState'
import { RelayLink, type RelayOptions, type SocketLike } from './relay'

class FakeSocket implements SocketLike {
  binaryType: BinaryType = 'blob'
  readyState = 0
  bufferedAmount = 0
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  url: string
  sent: number[] = []
  /** The first sample of each chunk: tests number what they send, and quiet is 0. */
  heard: number[] = []
  sentText: string[] = []
  closedWith: number | null = null
  /** Handlers as first assigned, to fire stale events after the relay detaches. */
  handlers: { onmessage: ((event: MessageEvent) => void) | null; onclose: ((event: CloseEvent) => void) | null } = {
    onmessage: null,
    onclose: null,
  }

  constructor(url: string) {
    this.url = url
  }

  send(data: ArrayBuffer | string): void {
    if (typeof data === 'string') {
      this.sentText.push(data)
    } else {
      this.sent.push(data.byteLength)
      this.heard.push(new Int16Array(data)[0] ?? 0)
    }
  }

  close(code?: number): void {
    this.closedWith = code ?? 1000
    this.readyState = 3
  }

  open(): void {
    this.readyState = 1
    this.handlers = { onmessage: this.onmessage, onclose: this.onclose }
    this.onopen?.(new Event('open'))
  }

  status(body: object): void {
    this.onmessage?.({ data: JSON.stringify(body) } as MessageEvent)
  }

  listening(): void {
    this.open()
    this.status({ state: 'connected' })
  }

  drop(code: number, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason } as CloseEvent)
  }
}

const OPEN_TIMEOUT = 10_000
const NOT_BACKOFF = [OPEN_TIMEOUT, SILENCE_KEEPALIVE_MS, PUMP_MS]
/** 100 ms of PCM whose samples all read `n`. */
const spoken = (n: number) => new Int16Array(1_600).fill(n).buffer

function harness(extra: Partial<RelayOptions> = {}) {
  const sockets: FakeSocket[] = []
  const timers: { run: () => void; ms: number; cleared: boolean }[] = []
  const links: [LinkState, string | null][] = []
  const losses: [number, number | null][] = []
  let clock = 1_000
  const relay = new RelayLink({
    url: 'wss://example/api/v1/voice/audio?launch=L1',
    onLink: (link, reason) => links.push([link, reason]),
    onLoss: (since, until) => losses.push([since, until]),
    createSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    setTimer: (run, ms) => {
      const entry = {
        run: () => {
          entry.cleared = true
          run()
        },
        ms,
        cleared: false,
      }
      timers.push(entry)
      return timers.length - 1
    },
    clearTimer: (handle) => { timers[handle as number].cleared = true },
    now: () => clock,
    ...extra,
  })
  const backoffs = () => timers.filter((timer) => !NOT_BACKOFF.includes(timer.ms)).map((timer) => timer.ms)
  const runBackoff = () => timers.filter((timer) => !NOT_BACKOFF.includes(timer.ms) && !timer.cleared).at(-1)!.run()
  const activeKeepalive = () => timers.filter((timer) => timer.ms === SILENCE_KEEPALIVE_MS && !timer.cleared).at(-1)
  const pump = () => timers.filter((timer) => timer.ms === PUMP_MS && !timer.cleared).at(-1)?.run()
  const tick = (ms: number) => { clock += ms }
  /** Speak chunks `from` to `to`, 100 ms apart. */
  const speak = (from: number, to: number) => {
    for (let n = from; n <= to; n++) {
      tick(100)
      relay.send(spoken(n))
    }
  }
  return { relay, sockets, timers, links, losses, backoffs, runBackoff, activeKeepalive, pump, tick, speak }
}

describe('relay link', () => {
  it('sends nothing until hark listens, then streams; nothing from before that is held', () => {
    const { relay, sockets, links, losses } = harness()
    relay.send(new ArrayBuffer(10))
    relay.open()
    relay.send(new ArrayBuffer(20))
    sockets[0].open()
    relay.send(new ArrayBuffer(30))
    sockets[0].status({ state: 'waiting', reason: 'hark is loading its models' })
    relay.send(new ArrayBuffer(40))
    expect(sockets[0].sent).toEqual([])
    sockets[0].status({ state: 'connected' })
    relay.send(new ArrayBuffer(50))
    expect(sockets[0].sent).toEqual([50])
    expect(links.map(([link]) => link)).toEqual(['opening', 'waiting', 'connected'])
    // Audio before hark first listened is not a loss: the page says it is loading.
    expect(losses).toEqual([])
  })

  it('holds what is said while the link is down and sends it in order once it is back', () => {
    const { relay, sockets, losses, backoffs, runBackoff, speak } = harness()
    relay.open()
    sockets[0].listening()
    speak(1, 2)
    sockets[0].drop(1006)
    expect(relay.link).toBe('reconnecting')
    expect(backoffs()).toEqual([500])
    speak(3, 4)

    runBackoff()
    expect(sockets).toHaveLength(2)
    sockets[1].drop(1006)
    expect(backoffs()).toEqual([500, 1000])
    speak(5, 6)
    runBackoff()
    sockets[2].listening()
    speak(7, 7)
    expect([sockets[0].heard, sockets[2].heard]).toEqual([[1, 2], [3, 4, 5, 6, 7]])
    expect(losses).toEqual([])
    // A successful open resets the backoff.
    sockets[2].drop(1006)
    expect(backoffs().at(-1)).toBe(500)
  })

  it('drops the oldest once a minute is held, and says when the loss began and ended', () => {
    const { relay, sockets, losses, runBackoff, speak } = harness()
    relay.open()
    sockets[0].listening()
    sockets[0].drop(1006)
    speak(1, HELD_CHUNKS + 3)
    expect(relay.lostSince).toBe(1_100)
    expect(losses).toEqual([[1_100, null]])
    runBackoff()
    sockets[1].listening()
    expect(sockets[1].heard).toHaveLength(HELD_CHUNKS)
    expect(sockets[1].heard[0]).toBe(4)
    expect(losses).toEqual([[1_100, null], [1_100, 1_400]])
    expect(relay.lostSince).toBeNull()
  })

  it('holds chunks while the socket cannot keep up, and sends them as it drains', () => {
    const { relay, sockets, losses, pump, speak } = harness()
    relay.open()
    sockets[0].listening()
    sockets[0].bufferedAmount = BUFFERED_LIMIT
    speak(1, 2)
    pump()
    expect(sockets[0].heard).toEqual([])
    sockets[0].bufferedAmount = 0
    pump()
    expect(sockets[0].heard).toEqual([1, 2])
    expect(losses).toEqual([])
  })

  it('sends again what a closed socket still had in its buffer, and nothing it had sent', () => {
    const { relay, sockets, runBackoff, speak } = harness()
    relay.open()
    sockets[0].listening()
    speak(1, 3)
    sockets[0].bufferedAmount = 3_200
    speak(4, 4)
    sockets[0].bufferedAmount = 2 * 3_200
    sockets[0].drop(1006)
    speak(5, 5)
    runBackoff()
    sockets[1].listening()
    expect(sockets[1].heard).toEqual([3, 4, 5])
  })

  it('replaces an open socket that has stopped moving', () => {
    const { relay, sockets, runBackoff, speak } = harness()
    relay.open()
    sockets[0].listening()
    speak(1, 1)
    sockets[0].bufferedAmount = BUFFERED_LIMIT
    speak(2, 90)
    expect(sockets[0].closedWith).toBe(1000)
    expect(relay.link).toBe('reconnecting')
    runBackoff()
    sockets[1].listening()
    expect(sockets[1].heard.at(-1)).toBe(90)
  })

  it('keeps the quiet between held words at its length', () => {
    const { relay, sockets, runBackoff, speak, tick } = harness()
    relay.open()
    sockets[0].listening()
    sockets[0].drop(1006)
    speak(1, 1)
    relay.sendSilence(400)
    tick(2_900)
    speak(2, 2)
    // 3 s after the first word: 4 chunks of pre-roll come with the second, and 25 of quiet between.
    relay.sendSilence(400)
    tick(600)
    runBackoff()
    sockets[1].listening()
    expect(sockets[1].heard).toEqual([1, ...Array(25).fill(0), 2, 0, 0])
    expect(sockets[1].sentText).toEqual(['{"type":"silence","pre_roll_ms":0}'])
  })

  it('counts quiet from the drop when the daemon was filling it', () => {
    const { relay, sockets, runBackoff, speak, tick } = harness()
    relay.open()
    sockets[0].listening()
    relay.sendSilence(400)
    tick(5_000)
    sockets[0].drop(1006)
    tick(900)
    speak(1, 1)
    runBackoff()
    sockets[1].listening()
    expect(sockets[1].heard).toEqual([...Array(9).fill(0), 1])
  })

  it('never holds what the muted mic hears', () => {
    let muted = true
    const { relay, sockets, runBackoff, speak } = harness({ muted: () => muted })
    relay.open()
    sockets[0].listening()
    speak(1, 1)
    sockets[0].drop(1006)
    speak(2, 3)
    muted = false
    speak(4, 4)
    runBackoff()
    sockets[1].listening()
    expect([sockets[0].heard, sockets[1].heard]).toEqual([[1], [0, 0, 4]])
  })

  it('holds nothing past close or a terminal state', () => {
    for (const end of ['close', 'ended'] as const) {
      const { relay, sockets, speak } = harness()
      relay.open()
      sockets[0].listening()
      sockets[0].bufferedAmount = BUFFERED_LIMIT
      speak(1, 3)
      if (end === 'close') relay.close()
      else sockets[0].drop(4410)
      relay.open()
      sockets[1].listening()
      expect(sockets[1].heard).toEqual([])
    }
  })

  it('a nudge while a socket is connecting opens no second one', () => {
    const { relay, sockets, runBackoff } = harness()
    relay.open()
    sockets[0].drop(1006)
    runBackoff()
    expect(sockets).toHaveLength(2)
    relay.nudge()
    relay.nudge()
    expect(sockets).toHaveLength(2)
  })

  it('a nudge during the backoff reconnects at once, once', () => {
    const { relay, sockets } = harness()
    relay.open()
    sockets[0].drop(1006)
    relay.nudge()
    relay.nudge()
    expect(sockets).toHaveLength(2)
  })

  it('events from a superseded socket change nothing', () => {
    const { relay, sockets, timers, runBackoff } = harness()
    relay.open()
    sockets[0].listening()
    const stale = sockets[0].handlers
    sockets[0].drop(1006)
    runBackoff()
    sockets[1].listening()
    stale.onmessage?.({ data: JSON.stringify({ state: 'ended', reason: 'old' }) } as MessageEvent)
    stale.onclose?.({ code: 4410, reason: 'old' } as CloseEvent)
    expect(relay.link).toBe('connected')
    expect(sockets).toHaveLength(2)
    // The first socket's open timeout firing late does nothing either.
    timers.filter((timer) => timer.ms === OPEN_TIMEOUT)[0].run()
    expect(sockets).toHaveLength(2)
    expect(relay.link).toBe('connected')
  })

  it('stops for good on a terminal close and keeps saying why', () => {
    const { relay, sockets, links, backoffs } = harness()
    relay.open()
    sockets[0].listening()
    sockets[0].status({ state: 'ended', reason: 'listening has ended' })
    sockets[0].drop(4410, 'listening has ended')
    expect(relay.link).toBe('ended')
    expect(links.at(-1)).toEqual(['ended', 'listening has ended'])
    expect(backoffs()).toHaveLength(0)
    relay.close()
    expect(relay.link).toBe('ended')
  })

  it('reads another sender taking over from the close code alone', () => {
    const { relay, sockets, backoffs } = harness()
    relay.open()
    sockets[0].open()
    sockets[0].drop(4409, 'another device is now the recorder’s microphone')
    expect(relay.link).toBe('replaced')
    expect(backoffs()).toHaveLength(0)
  })

  it('closing turns the link off without a reconnect', () => {
    const { relay, sockets, backoffs } = harness()
    relay.open()
    sockets[0].open()
    relay.close()
    expect(sockets[0].closedWith).toBe(1000)
    expect(relay.link).toBe('idle')
    expect(backoffs()).toHaveLength(0)
  })

  it('a socket that never opens is given up on and retried', () => {
    const { relay, sockets, timers, backoffs } = harness()
    relay.open()
    timers.find((timer) => timer.ms === OPEN_TIMEOUT)!.run()
    expect(sockets[0].closedWith).toBe(1000)
    expect(relay.link).toBe('reconnecting')
    expect(backoffs()).toEqual([500])
  })

  it('sends silence notification and periodic keepalives while silent, and stops them when speech resumes', () => {
    const { relay, sockets, activeKeepalive } = harness()
    relay.open()
    sockets[0].listening()

    relay.sendSilence(400)
    expect(sockets[0].sent).toEqual([])
    expect(sockets[0].sentText).toEqual(['{"type":"silence","pre_roll_ms":400}'])

    // Periodic 10 s keepalive fires while still silent.
    activeKeepalive()!.run()
    expect(sockets[0].sentText).toEqual([
      '{"type":"silence","pre_roll_ms":400}',
      '{"type":"keepalive"}',
    ])

    // Speech resumes: keepalive stops and audio bytes flow again.
    relay.send(new ArrayBuffer(3_200))
    expect(sockets[0].sent).toEqual([3_200])
    expect(activeKeepalive()).toBeUndefined()
  })

  it('re-sends silence after reconnecting while still silent', () => {
    const { relay, sockets, runBackoff, activeKeepalive } = harness()
    relay.open()
    sockets[0].listening()
    relay.sendSilence(400)
    sockets[0].drop(1006)
    expect(activeKeepalive()).toBeUndefined()

    runBackoff()
    sockets[1].listening()
    expect(sockets[1].sentText).toEqual(['{"type":"silence","pre_roll_ms":400}'])
    expect(activeKeepalive()).toBeDefined()
  })

  it('requests codec=opus when an encoder loads, encodes active chunks, and falls back to PCM when server declines', async () => {
    let resets = 0
    let closed = 0
    const encodedSizes: number[] = []
    const fakeEncoder: AudioEncoderLike = {
      encodeChunk: (pcm) => {
        encodedSizes.push(pcm.byteLength)
        return new ArrayBuffer(300)
      },
      reset: () => { resets += 1 },
      close: () => { closed += 1 },
    }

    const { relay, sockets, runBackoff, pump } = harness({
      loadEncoder: async () => fakeEncoder,
    })
    relay.open()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].url).toBe('wss://example/api/v1/voice/audio?launch=L1&codec=opus')

    sockets[0].open()
    sockets[0].status({ state: 'connected', codec: 'opus' })
    expect(relay.codec).toBe('opus')
    expect(resets).toBe(1)

    relay.send(new ArrayBuffer(3_200))
    expect(encodedSizes).toEqual([3_200])
    expect(sockets[0].sent).toEqual([300])

    // Backpressure uses BUFFERED_LIMIT_OPUS in opus mode.
    sockets[0].bufferedAmount = BUFFERED_LIMIT_OPUS
    relay.send(new ArrayBuffer(3_200))
    expect(sockets[0].sent).toEqual([300])

    // Silence follows what waits, and resets encoder state.
    relay.sendSilence(400)
    expect(resets).toBe(1)
    sockets[0].bufferedAmount = 0
    pump()
    expect(sockets[0].sent).toEqual([300, 300])
    expect(sockets[0].sentText).toEqual(['{"type":"silence","pre_roll_ms":400}'])
    expect(resets).toBe(2)

    // Reconnect where server falls back to PCM: raw PCM is sent without encoding.
    sockets[0].drop(1006)
    runBackoff()
    sockets[1].open()
    sockets[1].status({ state: 'connected', codec: 'pcm' })
    expect(relay.codec).toBe('pcm')
    relay.send(new ArrayBuffer(3_200))
    expect(sockets[1].sent).toEqual([3_200])

    relay.close()
    expect(closed).toBe(1)
  })

  it('omits codec=opus when the encoder loader returns null', async () => {
    const { relay, sockets } = harness({
      loadEncoder: async () => null,
    })
    relay.open()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].url).toBe('wss://example/api/v1/voice/audio?launch=L1')
    sockets[0].listening()
    relay.send(new ArrayBuffer(3_200))
    expect(sockets[0].sent).toEqual([3_200])
  })
})
