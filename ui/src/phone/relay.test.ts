import { describe, expect, it } from 'vitest'
import type { AudioEncoderLike } from './opus'
import { BUFFERED_LIMIT, BUFFERED_LIMIT_OPUS, SILENCE_KEEPALIVE_MS, type LinkState } from './phoneState'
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
  const backoffs = () => timers.filter((timer) => timer.ms !== OPEN_TIMEOUT && timer.ms !== SILENCE_KEEPALIVE_MS).map((timer) => timer.ms)
  const runBackoff = () => timers.filter((timer) => timer.ms !== OPEN_TIMEOUT && timer.ms !== SILENCE_KEEPALIVE_MS && !timer.cleared).at(-1)!.run()
  const activeKeepalive = () => timers.filter((timer) => timer.ms === SILENCE_KEEPALIVE_MS && !timer.cleared).at(-1)
  return { relay, sockets, timers, links, losses, backoffs, runBackoff, activeKeepalive, tick: (ms: number) => { clock += ms } }
}

describe('relay link', () => {
  it('sends nothing until hark listens, then streams; nothing is held for later', () => {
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

  it('a drop after listening is a loss from the drop until audio flows again', () => {
    const { relay, sockets, losses, backoffs, runBackoff, tick } = harness()
    relay.open()
    sockets[0].listening()
    tick(500)
    sockets[0].drop(1006)
    expect(relay.link).toBe('reconnecting')
    expect(relay.lostSince).toBe(1_500)
    expect(losses).toEqual([[1_500, null]])
    expect(backoffs()).toEqual([500])
    relay.send(new ArrayBuffer(8))

    runBackoff()
    expect(sockets).toHaveLength(2)
    sockets[1].drop(1006)
    expect(backoffs()).toEqual([500, 1000])
    runBackoff()
    sockets[2].listening()
    tick(2_000)
    relay.send(new ArrayBuffer(8))
    expect(sockets[2].sent).toEqual([8])
    expect(losses).toEqual([[1_500, null], [1_500, 3_500]])
    expect(relay.lostSince).toBeNull()
    // A successful open resets the backoff.
    sockets[2].drop(1006)
    expect(backoffs().at(-1)).toBe(500)
  })

  it('drops chunks while the socket cannot keep up, and counts them as lost', () => {
    const { relay, sockets, losses } = harness()
    relay.open()
    sockets[0].listening()
    sockets[0].bufferedAmount = BUFFERED_LIMIT
    relay.send(new ArrayBuffer(3_200))
    expect(sockets[0].sent).toEqual([])
    expect(losses).toEqual([[1_000, null]])
    sockets[0].bufferedAmount = 0
    relay.send(new ArrayBuffer(3_200))
    expect(sockets[0].sent).toEqual([3_200])
    expect(losses.at(-1)).toEqual([1_000, 1_000])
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

    const { relay, sockets, runBackoff } = harness({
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
    sockets[0].bufferedAmount = 0

    // Silence resets encoder state.
    relay.sendSilence(400)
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
