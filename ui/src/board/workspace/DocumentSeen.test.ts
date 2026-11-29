// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { DocumentSeen, markSeen, subscribeSeen, unseenSince } from './DocumentSeen.js'
import { buildChannel } from './documents.js'
const input = { uid: 'u', owner: 'host', name: 'Note', path: '/note.md', fiberDir: '/', body: '' }
beforeEach(() => {
  vi.restoreAllMocks()
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: vi.fn((key: string) => values.get(key) ?? null), setItem: vi.fn((key: string, value: string) => values.set(key, value)) })
})
it('establishes a quiet baseline, persists per document, and clears only the selected mark', () => {
  const first = buildChannel({ ...input, sent: [{ path: '/a.html', time: 1 }] })
  const seen = new DocumentSeen()
  expect(seen.observe(first, first.documents[0].key).size).toBe(0)
  const next = buildChannel({ ...input, sent: [{ path: '/a.html', time: Date.now() + 10000 }, { path: '/b.html', time: Date.now() + 10000 }] })
  expect(new DocumentSeen().observe(next, next.documents[0].key).size).toBe(2)
  expect(seen.observe(next, next.documents[1].key).size).toBe(1)
  expect(new DocumentSeen().observe(next, next.documents[0].key).size).toBe(1)
})
it('waits for the complete first channel and tolerates denied storage', () => {
  vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('denied') })
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('denied') })
  const seen = new DocumentSeen()
  const first = buildChannel(input)
  expect(seen.observe(first, first.documents[0].key, false).size).toBe(0)
  const loaded = buildChannel({ ...input, sent: [{ path: '/a.html', time: 1 }] })
  expect(seen.observe(loaded, loaded.documents[0].key).size).toBe(0)
  const next = buildChannel({ ...input, sent: [{ path: '/a.html', time: Date.now() + 10000 }] })
  expect(seen.observe(next, next.documents[0].key).size).toBe(1)
})
it('tells its listeners when a mark records something new, once per mark, and leaves a document already seen as it stood be', () => {
  const heard = vi.fn(), stop = subscribeSeen(heard)
  const key = 'host:/w/a.html', at = Date.now() - 60_000
  expect(unseenSince(key, at + 1)).toBe(false)
  markSeen([{ key, at }, { key: 'host:/w/b.html', at }])
  expect(heard).toHaveBeenCalledTimes(1)
  expect(unseenSince(key, at)).toBe(false)
  // Seen again as it stood then: nothing new, nobody told.
  markSeen([{ key, at }])
  expect(heard).toHaveBeenCalledTimes(1)
  // Sent again since: recorded, and told.
  markSeen([{ key, at: Date.now() + 5_000 }])
  expect(heard).toHaveBeenCalledTimes(2)
  stop()
  markSeen([{ key, at: Date.now() + 50_000 }])
  expect(heard).toHaveBeenCalledTimes(2)
})
it('reconciles an existing DocumentSeen instance with external markSeen calls', () => {
  const first = buildChannel({ ...input, sent: [{ path: '/a.html', time: 1 }] })
  const seen = new DocumentSeen()
  expect(seen.observe(first, first.documents[0].key).size).toBe(0)
  const sentAt = Date.now() + 10_000
  const next = buildChannel({ ...input, sent: [{ path: '/a.html', time: sentAt }] })
  // Marked read outside this DocumentSeen instance (e.g. scrolling past it in Channels).
  markSeen([{ key: next.documents[1].key, at: sentAt }])
  expect(seen.observe(next, next.documents[0].key).size).toBe(0)
})
