import { afterEach, expect, it, vi } from 'vitest'
import { Leads } from './leads.js'
import type { KanbanCard } from '../KanbanTypes.js'

afterEach(() => { vi.unstubAllGlobals() })

it('a lead read asks no further once its reader is gone', async () => {
  let gone = false
  const asked: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    asked.push(new URL(url, 'http://d').searchParams.get('path')!)
    gone = true
    return new Response(JSON.stringify({ exists: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  const card = { id: 'leads-gone', uid: 'leads-gone', originId: 'host-a', fiberDir: '/store/leads-gone' } as KanbanCard
  expect(await new Leads('', () => gone).of(card)).toBeUndefined()
  expect(asked).toStrictEqual(['/store/leads-gone/tapestry.html'])
})

it('uses card.reportPath directly without issuing a /file-info round-trip', async () => {
  const spy = vi.fn()
  vi.stubGlobal('fetch', spy)
  const card = {
    id: 'leads-fast',
    uid: 'leads-fast',
    originId: 'host-a',
    fiberDir: '/store/leads-fast',
    reportPath: '/store/leads-fast/tapestry.html',
    modifiedAt: '2026-12-28T12:00:00Z',
  } as KanbanCard
  const lead = await new Leads('').of(card)
  expect(lead?.name).toBe('Tapestry')
  expect(lead?.key).toContain('/store/leads-fast/tapestry.html')
  expect(spy).not.toHaveBeenCalled()
})
