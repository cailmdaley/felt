import { afterEach, describe, expect, it, vi } from 'vitest'
import { KanbanModal } from './KanbanModal.js'

interface FakeNode {
  className: string
  textContent: string
}

interface BootingBoard {
  deskEl: { innerHTML: string; append(node: FakeNode): void } | null
  fetchAndRender(): Promise<void>
}

describe('board booting state', () => {
  const originalDocument = globalThis.document
  afterEach(() => {
    vi.unstubAllGlobals()
    Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument })
  })

  it('shows a small starting message instead of a failed-load response', async () => {
    const nodes: FakeNode[] = []
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: () => ({ className: '', textContent: '' }) },
    })

    const board = new KanbanModal({ shuttleBase: '' }) as unknown as BootingBoard
    board.deskEl = { innerHTML: 'old board', append: (node) => nodes.push(node) }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'booting' }), { status: 503 })))
    await board.fetchAndRender()

    expect(board.deskEl.innerHTML).toBe('')
    expect(nodes).toEqual([{ className: 'kbn-error kbn-booting', textContent: 'daemon is starting…' }])
  })
})
