// @vitest-environment jsdom
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import type { Row, SelectionView } from './selection.js'
import { renderHeader, renderSections, show, type SelectionHandlers } from './selectionDom.js'

const handlers = (): SelectionHandlers => ({ row: vi.fn(), select: vi.fn(), action: vi.fn() })

const row = fc.record({ name: fc.string(), id: fc.constantFrom('a', 'b', 'c', 'd'), meta: fc.string(), href: fc.option(fc.constant('?f=1'), { nil: undefined }) })
  .map(({ id, ...r }): Row => ({ ...r, key: id, target: { kind: r.href ? 'thread' : 'fiber', id, name: r.name, district: '' } as Row['target'] }))
const view = fc.record({
  title: fc.string(),
  badge: fc.constantFrom('Note', 'Place'),
  tone: fc.constant('open'),
  context: fc.array(fc.record({ text: fc.string() }), { maxLength: 3 }),
  actions: fc.uniqueArray(fc.constantFrom('read', 'rex', 'move', 'start'), { maxLength: 3 }).map(kinds => kinds.map(kind => ({ kind, label: kind }))),
  summary: fc.option(fc.string(), { nil: undefined }),
  sections: fc.array(fc.record({ title: fc.string(), rows: fc.array(row, { maxLength: 4 }), more: fc.option(fc.string(), { nil: undefined }) }), { maxLength: 3 }),
  slug: fc.constantFrom('x', 'y'),
}) as unknown as fc.Arbitrary<SelectionView>

describe('drawing a selection again', () => {
  it('shows what a first drawing would, whatever was there', () => {
    fc.assert(
      fc.property(fc.array(view, { minLength: 1, maxLength: 4 }), fc.boolean(), (views, locate) => {
        const [head, body, fresh] = [0, 0, 0].map(() => document.createElement('div'))
        for (const v of views) {
          renderHeader(head, v, handlers())
          show(body, renderSections(v, handlers(), locate))
        }
        const last = views.at(-1)!
        renderHeader(fresh, last, handlers())
        expect(head.innerHTML).toBe(fresh.innerHTML)
        fresh.replaceChildren(renderSections(last, handlers(), locate))
        expect(body.innerHTML).toBe(fresh.innerHTML)
      }),
    )
  })

  it('leaves a button where it stands, and has it do what it now says', () => {
    const at = (name: string): SelectionView =>
      ({ title: name, badge: 'Place', tone: 'open', context: [], actions: [{ kind: 'read', label: 'Read' }], sections: [{ title: 'Notes', rows: [{ key: 'x/one', name, target: { kind: 'fiber', id: 'x/one', name, district: 'x' } }] }], slug: 'x' }) as unknown as SelectionView
    const [head, body] = [0, 0].map(() => document.createElement('div'))
    renderHeader(head, at('one'), handlers())
    show(body, renderSections(at('one'), handlers(), false))
    const [read, note] = [head, body].map(host => host.querySelector('button')!)
    const now = handlers()
    renderHeader(head, at('What the mask leaves out'), now)
    show(body, renderSections(at('What the mask leaves out'), now, false))
    expect(head.querySelector('button')).toBe(read)
    expect(body.querySelector('button')).toBe(note)
    expect(note.textContent).toContain('What the mask leaves out')
    note.click()
    expect(now.row).toHaveBeenCalledWith(expect.objectContaining({ name: 'What the mask leaves out' }), expect.anything())
  })
})
