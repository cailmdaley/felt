// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CaptureForm, type CaptureFormProps } from './CaptureForm'
import { MOBILE_MEDIA } from '../board/mobile'
import type { Host, Project } from './projectModel'

const base = 'https://capture.example'
const hosts: Host[] = [
  { id: 'local', label: 'Local', isLocal: true, nativeFolderPicker: true, browserCapable: true },
  { id: 'remote', label: 'Remote', isLocal: false, nativeFolderPicker: false, browserCapable: false },
]
const projects: Project[] = hosts.map(host => ({ id: `${host.id}:/work`, name: 'Work', path: '/work', originId: host.id, loomPrefix: '' }))
const agents = [{ id: 'claude-opus', default: true, chrome_capable: true }, { id: 'claude-sonnet', default: false, chrome_capable: false }]
let root: Root
let mobile = false
const spawned = vi.fn()
const fetcher = vi.fn()
const tick = async () => { await act(async () => { await Promise.resolve() }) }
const click = (selector: string) => act(() => document.querySelector<HTMLButtonElement>(selector)!.click())
const select = (index: number, value: string) => act(() => {
  const element = document.querySelectorAll<HTMLSelectElement>('.form-select')[index]!
  element.value = value; element.dispatchEvent(new Event('change', { bubbles: true }))
})
const yap = (words = 'A thought') => act(() => {
  const element = document.querySelector<HTMLTextAreaElement>('textarea')!
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, words)
  element.dispatchEvent(new Event('input', { bubbles: true }))
})
async function mount(choices = hosts, more: Partial<CaptureFormProps> = {}) {
  const container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(<CaptureForm projects={projects} hosts={choices} shuttleBase={base} onSpawned={spawned} onCancel={vi.fn()} {...more} />))
  await tick()
}
const captureBody = () => JSON.parse(fetcher.mock.calls.find(([url]) => url.endsWith('/capture'))![1].body)
beforeEach(() => {
  mobile = false
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: mobile && query === MOBILE_MEDIA }))
  fetcher.mockImplementation(async (url: string) => Response.json(url.endsWith('/agents') ? agents : { spawned: true, tmux_session: 'capture-worker' }))
  vi.stubGlobal('fetch', fetcher)
})
afterEach(async () => {
  await act(async () => root?.unmount())
  await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
  document.body.replaceChildren(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals()
})

it.each([false, true])('captures a note without requesting any audio (phone=%s)', async phone => {
  mobile = phone
  await mount()
  expect(document.querySelector('[aria-pressed]')).toBeNull()
  expect(document.querySelector('select[aria-label="Language"]')).toBeNull()
  expect(document.querySelector<HTMLButtonElement>('.form-submit')!.disabled).toBe(true)
  yap(); click('.form-submit'); await tick()
  expect(captureBody()).toMatchObject({ prompt: 'A thought', origin: 'local', project_dir: '/work' })
  expect(Object.keys(captureBody()).sort()).toEqual(['message_id', 'origin', 'project_dir', 'prompt'])
  expect(fetcher.mock.calls.every(([url]) => /\/(agents|capture)$/.test(url))).toBe(true)
  expect(spawned).toHaveBeenCalledWith({ tmuxSession: 'capture-worker', words: 'A thought', host: 'Local', went: false })
})
it('on a phone, Rex there is asked to move to the new session, and the form says whether it did', async () => {
  // A finger and nothing that hovers: conversationOpening's phone.
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  fetcher.mockImplementation(async (url: string) => Response.json(url.endsWith('/agents') ? agents : { spawned: true, tmux_session: 'capture-worker', went: true }))
  await mount()
  yap(); click('.form-submit'); await tick()
  expect(captureBody()).toMatchObject({ prompt: 'A thought', focus: true, platform: 'ios' })
  expect(spawned).toHaveBeenCalledWith({ tmuxSession: 'capture-worker', words: 'A thought', host: 'Local', went: true })
})
it('reports HTTP errors even when the response is not JSON', async () => {
  await mount(); yap()
  fetcher.mockResolvedValue({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <') } })
  click('.form-submit'); await tick()
  expect(document.querySelector('.form-error')!.textContent).toContain('Capture failed (502)')
})
// Catches a second session for one thought: the first launch's answer was lost on the way back.
it('submits again under the same id after a lost answer, and under a new one once the words change', async () => {
  await mount(); yap()
  const ids = () => fetcher.mock.calls.filter(([url]) => url.endsWith('/capture')).map(([, init]) => JSON.parse(init.body).message_id)
  fetcher.mockRejectedValue(new TypeError('Failed to fetch'))
  click('.form-submit'); await tick()
  click('.form-submit'); await tick()
  yap('Another thought'); click('.form-submit'); await tick()
  const [first, again, changed] = ids()
  expect(first).toMatch(/^human-/)
  expect(again).toBe(first)
  expect(changed).not.toBe(first)
})
it('offers chrome on a browser-capable remote', async () => {
  await mount(hosts.map(host => ({ ...host, browserCapable: !host.isLocal })))
  expect(document.querySelector('.form-chrome')).toBeNull()
  select(0, 'remote'); click('.form-chrome input'); yap(); click('.form-submit'); await tick()
  expect(captureBody()).toMatchObject({ origin: 'remote', chrome: true })
})
it.each(['headless host', 'unsupported agent'])('clears chrome when switching to an %s', async destination => {
  await mount(); click('.form-chrome input')
  const away = () => destination === 'headless host' ? select(0, 'remote') : select(2, 'claude-sonnet')
  const back = () => destination === 'headless host' ? select(0, 'local') : select(2, 'claude-opus')
  away(); expect(document.querySelector('.form-chrome')).toBeNull()
  back(); expect(document.querySelector<HTMLInputElement>('.form-chrome input')!.checked).toBe(false)
  click('.form-chrome input'); away(); yap(); click('.form-submit'); await tick()
  expect(captureBody().chrome ?? false).toBe(false)
  expect(captureBody()).toMatchObject(destination === 'headless host' ? { origin: 'remote' } : { agent: 'claude-sonnet' })
  expect(spawned).toHaveBeenCalledOnce()
})
it('opens on what its caller knows, all of it the human’s to change, and sends the words as the caller composes them', async () => {
  await mount(hosts, {
    start: { title: 'Tidy Old', words: 'Tidy these notes', note: 'Filed under Old', compose: words => `${words}\n\n(File it under old.)` },
    initialSelection: { hostId: 'remote', projectId: 'remote:/work' },
  })
  expect(document.querySelector('[role="dialog"] h2')!.textContent).toBe('Tidy Old')
  expect(document.querySelector('.capture-note')!.textContent).toBe('Filed under Old')
  expect(document.querySelector('textarea')!.value).toBe('Tidy these notes')
  yap('Tidy these notes gently'); select(2, 'claude-sonnet'); click('.form-submit'); await tick()
  expect(captureBody()).toMatchObject({ prompt: 'Tidy these notes gently\n\n(File it under old.)', origin: 'remote', project_dir: '/work', agent: 'claude-sonnet' })
  expect(spawned).toHaveBeenCalledWith({ tmuxSession: 'capture-worker', words: 'Tidy these notes gently', host: 'remote', went: false })
})
it('grows the box to show its words whole, up to half the screen', async () => {
  const sizes = (scroll: number) => {
    vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockReturnValue(scroll)
    vi.spyOn(HTMLTextAreaElement.prototype, 'clientHeight', 'get').mockReturnValue(136)
    vi.spyOn(HTMLTextAreaElement.prototype, 'offsetHeight', 'get').mockReturnValue(138)
  }
  sizes(240)
  await mount(hosts, { start: { words: 'Many words' } })
  const box = document.querySelector('textarea')!
  expect(box.style.height).toBe('242px')
  sizes(5000); yap('Very many words')
  expect(box.style.height).toBe(`${window.innerHeight / 2}px`)
})

it('names each agent with the model the chosen host runs, and drops a choice that host lacks', async () => {
  const onHere = [
    { id: 'claude-opus', cli: 'claude', model: 'opus', model_name: 'Opus 5.6', default: true },
    { id: 'agy-opus', cli: 'antigravity', model: 'claude-opus-5-5', model_name: 'Opus 5.5', default: false },
  ]
  const onRemote = [{ id: 'claude-opus', cli: 'claude', model: 'opus', model_name: 'Opus 5.5', default: true }]
  fetcher.mockImplementation(async (url: string) => Response.json(url.includes('origin=remote') ? onRemote : onHere))
  await mount()
  const agentSelect = () => [...document.querySelectorAll<HTMLSelectElement>('.form-select')].find(s => s.querySelector('[value="claude-opus"]'))!
  const rows = () => [...agentSelect().querySelectorAll('optgroup option')].map(o => o.textContent)
  expect(rows()).toEqual(['agy-opus · Opus 5.5', 'claude-opus · Opus 5.6'])

  const at = [...document.querySelectorAll('.form-select')].indexOf(agentSelect())
  await select(at, 'agy-opus')
  expect(agentSelect().value).toBe('agy-opus')
  await select(0, 'remote'); await tick()
  expect(rows()).toEqual(['claude-opus · Opus 5.5'])
  expect(agentSelect().value).toBe('')
})
