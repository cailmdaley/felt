// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BoardStream } from './boardStream.js'

class Source {
  static all: Source[] = []
  static readonly CLOSED = 2
  readyState = 1
  closed = false
  url: string
  private readonly fns = new Map<string, (event: Event) => void>()
  constructor(url: string) { this.url = url; Source.all.push(this) }
  addEventListener(type: string, fn: (event: Event) => void): void { this.fns.set(type, fn) }
  emit(type: string, data = '{}'): void { this.fns.get(type)!(new MessageEvent(type, { data })) }
  close(): void { this.closed = true }
}
/** Every document's channel of one name hears what another posts. */
class Channel {
  static all = new Set<Channel>()
  onmessage: (() => void) | null = null
  constructor() { Channel.all.add(this) }
  postMessage(): void { for (const other of Channel.all) if (other !== this) other.onmessage?.() }
  close(): void { Channel.all.delete(this) }
}
/** One lock, held until its callback's promise ends. */
function locks() {
  let held = Promise.resolve()
  return {
    request: (_name: string, { signal }: { signal: AbortSignal }, hold: () => Promise<void>) => held = held.then(() => signal.aborted ? undefined : hold()),
  }
}
const live = (): Source[] => Source.all.filter(source => !source.closed)
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve() }
let hidden: boolean

beforeEach(() => {
  hidden = false
  Source.all = []
  Channel.all.clear()
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  vi.stubGlobal('EventSource', Source)
  vi.stubGlobal('BroadcastChannel', Channel)
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); Reflect.deleteProperty(navigator, 'locks') })
const withLocks = (): void => { Object.defineProperty(navigator, 'locks', { configurable: true, value: locks() }) }

it('is one stream for all who listen, open while one does and the document shows', () => {
  const stream = new BoardStream(''), heard: string[] = []
  const offs = [stream.on('board', () => heard.push('feed')), stream.on('target', data => heard.push(data))]
  expect(live()).toHaveLength(1)
  live()[0].emit('board'); live()[0].emit('target', 'null')
  expect(heard).toEqual(['feed', 'null'])
  hidden = true; document.dispatchEvent(new Event('visibilitychange'))
  expect(live()).toHaveLength(0)
  hidden = false; document.dispatchEvent(new Event('visibilitychange'))
  expect(live()).toHaveLength(1)
  offs[0]()
  expect(live()).toHaveLength(1)
  offs[1]()
  expect(live()).toHaveLength(0)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(live()).toHaveLength(0)
})

it('opens again for the recorder it is told to follow, once', () => {
  const stream = new BoardStream(''), off = stream.on('target', () => {})
  stream.follow('mac'); stream.follow('mac')
  expect(Source.all.map(source => source.url)).toEqual(['/api/v1/voice/events', '/api/v1/voice/events?recorder=mac'])
  expect(live()).toHaveLength(1)
  off()
})

it('takes turns with other pages that listen for the board alone, and passes the word on', async () => {
  withLocks()
  const heard: string[] = []
  const pages = ['a', 'b', 'c'].map(name => new BoardStream('').on('board', () => heard.push(name)))
  await flush()
  expect(live()).toHaveLength(1)
  live()[0].emit('board')
  expect(heard).toEqual(['a', 'b', 'c'])
  pages[0](); await flush()
  expect(live()).toHaveLength(1)
  heard.length = 0
  live()[0].emit('board')
  expect(heard).toEqual(['b', 'c'])
  pages[1](); pages[2](); await flush()
  expect(live()).toHaveLength(0)
})

it('does not wait its turn once the page follows a voice', async () => {
  withLocks()
  const first = new BoardStream('').on('board', () => {})
  await flush()
  const second = new BoardStream(''), off = second.on('board', () => {})
  await flush()
  expect(live()).toHaveLength(1)
  const quiet = second.on('target', () => {})
  expect(live()).toHaveLength(2)
  first(); await flush()
  expect(live()).toHaveLength(1)
  off(); quiet()
})
