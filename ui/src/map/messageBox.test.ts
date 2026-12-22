// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settle } from '../board/testFixtures.js'
import { MessageBox } from './messageBox.js'

describe('MessageBox', () => {
  afterEach(() => document.body.replaceChildren())

  function mount(send: (text: string, id: string) => Promise<string | void>) {
    const box = new MessageBox({ label: 'Answer Mask choice', placeholder: 'Your answer', button: 'Answer', send })
    document.body.append(box.el)
    const input = box.el.querySelector('textarea')!
    const button = box.el.querySelector('button')!
    const type = (text: string): void => {
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return { box, input, button, type, note: () => box.el.querySelector<HTMLElement>('.map-say-note')! }
  }

  it('sends what was typed and empties, and sends nothing when empty', async () => {
    const send = vi.fn(async () => {})
    const { button, input, type } = mount(send)
    expect(button.disabled).toBe(true)
    type('  Stay at 3°. ')
    button.click()
    await settle()
    expect(send).toHaveBeenCalledWith('Stay at 3°.', expect.stringMatching(/^human-/))
    expect(input.value).toBe('')
    expect(button.disabled).toBe(true)
  })

  it('keeps the words when a send fails and retries them under the same id', async () => {
    const send = vi.fn<(text: string, id: string) => Promise<void>>().mockRejectedValueOnce(new Error('basalt is not answering')).mockResolvedValue(undefined)
    const { button, input, type, note } = mount(send)
    type('Stay at 3°.')
    button.click()
    await settle()
    expect(input.value).toBe('Stay at 3°.')
    expect(note().hidden).toBe(false)
    expect(note().textContent).toContain('basalt is not answering')
    button.click()
    await settle()
    expect(send.mock.calls[1][1]).toBe(send.mock.calls[0][1])
    expect(input.value).toBe('')
  })

  it('keeps the words when they may not have arrived, and sends them again as a new message', async () => {
    const send = vi.fn<(text: string, id: string) => Promise<string | void>>().mockResolvedValueOnce('This line may not have arrived.').mockResolvedValue(undefined)
    const { button, input, type, note } = mount(send)
    type('Go')
    button.click()
    await settle()
    expect(input.value).toBe('Go')
    expect(note().textContent).toBe('This line may not have arrived.')
    button.click()
    await settle()
    expect(send.mock.calls[1][1]).not.toBe(send.mock.calls[0][1])
  })

  it('sends on Ctrl+Enter, and Escape leaves the box without reaching the page', () => {
    const send = vi.fn(async () => {})
    const { input, type } = mount(send)
    const outside = vi.fn()
    document.body.addEventListener('keydown', outside)
    input.focus()
    type('Go')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(outside).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(input)
    expect(input.value).toBe('Go')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
    expect(send).toHaveBeenCalledOnce()
    document.body.removeEventListener('keydown', outside)
  })
})
