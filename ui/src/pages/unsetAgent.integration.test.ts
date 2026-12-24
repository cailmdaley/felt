// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { KanbanCard } from '../board/KanbanTypes.js'
import { ThreadSettings } from './ThreadSettings.js'

afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren() })

const registry = [
  { id: 'claude-opus', cli: 'claude', default: true, auto: true, effort_levels: ['medium', 'max'], default_effort: 'medium', chrome_capable: true },
  { id: 'agy-neon', cli: 'antigravity', default: false, auto: true, effort_levels: ['medium'], default_effort: 'medium' },
]

it('hands a set agent back to Shuttle, and says whose choice the running one is', async () => {
  const writes: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(JSON.parse(String(init.body)))
    return new Response(JSON.stringify(String(url).includes('/agents') ? registry : {}), { status: 200 })
  }))
  const host = document.createElement('div')
  document.body.append(host)
  const card = { id: 'work', name: 'Work', shuttleKind: 'oneshot', shuttleAgent: 'agy-neon', shuttleRanAgent: 'agy-neon', shuttleHost: 'hub' } as unknown as KanbanCard
  const settings = new ThreadSettings('http://127.0.0.1:4000', host, card)
  host.append(settings.button)
  expect(document.body.textContent).not.toContain('Shuttle’s choice')
  settings.button.click()
  const select = await vi.waitFor(() => {
    const el = host.querySelector<HTMLSelectElement>('.kbn-ctl-agent-select')!
    expect(el.options.length).toBe(3)
    return el
  })
  expect(select.options[0].textContent).toBe('Shuttle chooses')
  select.value = ''
  select.dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(writes.find((w) => w.action === 'set-agent')).toMatchObject({ fiber: 'work', agent: '', effort: '' }))
  await vi.waitFor(() => expect(host.ownerDocument.body.textContent).toContain('agy-neon (Shuttle’s choice)'))
  settings.dispose()
})
