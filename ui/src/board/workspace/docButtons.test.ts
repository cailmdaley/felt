// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { card, settle } from '../testFixtures.js'
import type { MapFile } from '../family/model.js'
import { docButtons } from './docButtons.js'
import { unseenSince } from './DocumentSeen.js'

afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals() })

const file = (name: string, at: number): MapFile => ({ key: `host:/w/${name}`, name, at, unread: false })
const rows = (): string[] => [...document.querySelectorAll<HTMLElement>('.kbn-conversation-menu .uf-file-row')].map(row => row.dataset.key!)

it('keeps its count\'s button when the tapestry lands while the list hangs from it, and the list follows the files', async () => {
  let land: (lead: MapFile) => void = () => {}
  let sent = [file('plot.png', 2), file('tapestry.html', 1)]
  const pages = docButtons(card({ id: 'hub', uid: 'H' }), { lead: () => new Promise(resolve => { land = resolve }), files: () => sent, open: () => {} })
  document.body.append(pages.el)
  const count = pages.el.querySelector<HTMLButtonElement>('[data-part="sends"]')!
  expect(count.textContent).toBe('2')
  count.click(); await settle()
  expect(count.getAttribute('aria-expanded')).toBe('true')
  // The keys rest on the tapestry's row, which leaves the list when the tapestry lands.
  document.querySelectorAll<HTMLElement>('.kbn-conversation-menu [data-action-index]')[1].focus()
  const focused = (): string | null | undefined => document.activeElement?.querySelector('.uf-file-row')?.getAttribute('data-key')
  expect(focused()).toBe('host:/w/tapestry.html')
  land(file('tapestry.html', 1)); await settle()
  expect(focused()).toBe('host:/w/plot.png')
  // The tapestry stands on its own; the count is the same button, counting what is left.
  expect([pages.el.querySelector('[data-part="sends"]'), count.isConnected, count.textContent, rows()]).toStrictEqual([count, true, '1', ['host:/w/plot.png']])
  sent = [file('fit.png', 3), ...sent]
  pages.refresh()
  expect([count.textContent, rows()]).toStrictEqual(['2', ['host:/w/fit.png', 'host:/w/plot.png']])
})

it('leads its list with Mark all read while a file is unread, which clears the count\'s dot at once', async () => {
  const values = new Map([['shuttle.workspace.document-seen-baseline', '0']])
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) })
  const sent = [file('plot.png', 2), file('fit.png', 3)]
  const pages = docButtons(card({ id: 'hub', uid: 'H' }), { lead: async () => undefined, files: () => sent.map(each => ({ ...each, unread: unseenSince(each.key, each.at) })), open: () => {} })
  document.body.append(pages.el)
  const count = pages.el.querySelector<HTMLButtonElement>('[data-part="sends"]')!
  expect(count.hasAttribute('data-unread')).toBe(true)
  count.click(); await settle()
  const items = () => [...document.querySelectorAll<HTMLElement>('.kbn-conversation-menu [role="menuitem"]')]
  expect(items().map(each => each.textContent)[0]).toBe('Mark all read')
  items()[0].click(); await settle()
  expect(count.hasAttribute('data-unread')).toBe(false)
  count.click(); await settle()
  expect(items().map(each => each.textContent)).not.toContain('Mark all read')
})
