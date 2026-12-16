// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { PathListSection } from './PathListSection'

const host = { origin: 'recorder', label: 'recorder', isLocal: false, stale: false, host: 'recorder', hubHost: 'hub', nativeFolderPicker: false }
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals() })

it('ticking a mounted store lists it as starting work, and unticking a listed one keeps it as notes only', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let file = { entries: ['/loom'], notes_only: ['/wide'], mounted: ['/shared'] }
  const saved: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ host: 'recorder', id: 'stores', text: '', exists: true, digest: 'd', env_override: null, ...file })
    const body = JSON.parse(String(init.body)) as { felt_stores: string[]; notes_only: string[] }
    saved.push(body)
    const listed = [...body.felt_stores, ...body.notes_only]
    file = { entries: body.felt_stores, notes_only: body.notes_only, mounted: ['/shared'].filter(path => !listed.includes(path)) }
    return Response.json({ ok: true, host: 'recorder', ...body })
  }))
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(<PathListSection shuttleBase="" host={host} kind="stores" summary={undefined} onChanged={vi.fn()} />) })
  const marks = (): Record<string, boolean> => Object.fromEntries([...container.querySelectorAll<HTMLLIElement>('li.set-row')].map(row =>
    [row.querySelector('.set-row-path')!.textContent!, row.querySelector<HTMLInputElement>('input[type=checkbox]')!.checked]))
  const toggle = (path: string): Promise<void> => act(async () => { container.querySelector<HTMLInputElement>(`input[aria-label="Notes in ${path} start work"]`)!.click() })

  expect(marks()).toEqual({ '/loom': true, '/wide': false, '/shared': false })
  expect(container.querySelector('[aria-label="Remove /shared"]')).toBeNull()
  await toggle('/shared')
  expect(saved.at(-1)).toEqual({ felt_stores: ['/loom', '/shared'], notes_only: ['/wide'], origin: 'recorder', expected_digest: 'd' })
  await toggle('/loom')
  expect(saved.at(-1)).toMatchObject({ felt_stores: ['/shared'], notes_only: ['/wide', '/loom'] })
  expect(marks()).toEqual({ '/shared': true, '/wide': false, '/loom': false })
  act(() => root.unmount())
})
