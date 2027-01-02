import { decisionKey, decisionSummary, type DecisionInput } from '../decisions.js'
import './DecisionTray.css'

export interface DecisionTrayOptions {
  /** Default target fiber when an item omits `fiber`. */
  fiber: string
  /** Display label for the default target fiber (e.g. its slug). */
  label: string
  /** Collaborator-received files stay strictly read-only. */
  readOnly?: boolean
  /** Persist & deliver staged decisions grouped by target fiber. */
  onSubmit(groups: Array<{ fiber: string; decisions: DecisionInput[] }>, note: string): Promise<void>
  /** Called whenever a staged item is removed or cleared so the iframe reflects it. */
  onClear?(id: string, fiber?: string): void
  /** Called when a challenge premise click wants to focus the host composer instead or alongside the tray. */
  onChallenge?(claim: string, fiber: string): void
}

/**
 * Host-owned vellum tray at the foot of an interactive HTML tapestry viewer.
 * Shows staged decisions, explicit target badges for cross-fiber cards, an
 * optional note/challenge box, Clear, and Send (⌘↵). Because this DOM lives in
 * the trusted host rather than the sandboxed iframe, a page cannot spoof or
 * auto-submit without explicit human action.
 */
export class DecisionTray {
  readonly el = document.createElement('div')
  private readonly list = document.createElement('div')
  private readonly noteRow = document.createElement('div')
  private readonly noteInput = document.createElement('input')
  private readonly bar = document.createElement('div')
  private readonly status = document.createElement('span')
  private readonly clearBtn = document.createElement('button')
  private readonly sendBtn = document.createElement('button')
  private readonly staged = new Map<string, DecisionInput>()
  private readonly opts: DecisionTrayOptions
  private busy = false
  private receiptTimer: number | undefined
  private attentionTimer: number | undefined

  constructor(opts: DecisionTrayOptions) {
    this.opts = opts
    this.el.className = 'ws-decision-tray'
    this.el.dataset.part = 'decision-tray'
    this.el.setAttribute('role', 'region')
    this.el.setAttribute('aria-label', 'Staged decisions')
    this.el.hidden = true

    this.list.className = 'ws-dt-chips'
    this.noteRow.className = 'ws-dt-note-row'
    this.noteInput.type = 'text'
    this.noteInput.className = 'ws-dt-note'
    this.noteInput.placeholder = 'Add a note or nuance before sending…'
    this.noteInput.setAttribute('aria-label', 'Decision note')
    this.noteInput.addEventListener('keydown', event => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        void this.submit()
      } else if (event.key === 'Escape') {
        this.noteInput.blur()
      }
      event.stopPropagation()
    })
    this.noteRow.append(this.noteInput)

    this.bar.className = 'ws-dt-bar'
    this.status.className = 'ws-dt-status'
    this.status.setAttribute('aria-live', 'polite')

    this.clearBtn.type = 'button'
    this.clearBtn.className = 'ws-dt-btn ws-dt-clear'
    this.clearBtn.textContent = 'Clear'
    this.clearBtn.addEventListener('click', () => this.clearAll())

    this.sendBtn.type = 'button'
    this.sendBtn.className = 'ws-dt-btn ws-dt-send'
    this.sendBtn.addEventListener('click', () => { void this.submit() })

    this.bar.append(this.status, this.clearBtn, this.sendBtn)
    this.el.append(this.list, this.noteRow, this.bar)
  }

  get count(): number { return this.staged.size }

  /** Stage or update one decision coming from the tapestry iframe. */
  stage(item: DecisionInput): void {
    if (this.opts.readOnly) {
      this.flash('Read-only received page — decisions are disabled.')
      return
    }
    const target = item.fiber?.trim() || undefined
    const key = decisionKey(item.id, target)
    this.staged.set(key, { ...item, ...(target ? { fiber: target } : {}) })
    if (item.kind === 'challenge') {
      const claim = (item.note || item.label || item.id).trim()
      const quoted = `> ${claim}\n`
      if (!this.noteInput.value.includes(claim)) {
        this.noteInput.value = this.noteInput.value ? `${this.noteInput.value.trimEnd()} · ${quoted}` : quoted
      }
      this.opts.onChallenge?.(claim, target ?? this.opts.fiber)
    }
    this.render()
    if (item.kind === 'challenge') this.noteInput.focus()
  }

  /** Remove one staged decision. */
  unstage(id: string, fiber?: string, notify = false): void {
    const key = decisionKey(id, fiber?.trim() || undefined)
    if (!this.staged.delete(key)) return
    if (notify) this.opts.onClear?.(id, fiber)
    this.render()
  }

  /** Clear every staged decision. */
  clearAll(): void {
    const items = [...this.staged.values()]
    this.staged.clear()
    this.noteInput.value = ''
    for (const item of items) this.opts.onClear?.(item.id, item.fiber)
    this.render()
  }

  /**
   * Brings attention to the host Send button when an embedded page calls
   * `window.shuttle.submit()`. Never auto-submits: delivery always requires an
   * explicit human click or ⌘↵ inside the host tray.
   */
  focusSend(extraNote?: string): void {
    if (this.opts.readOnly) {
      this.flash('Read-only received page — cannot send decisions.')
      return
    }
    if (!this.staged.size) return
    const note = extraNote?.trim()
    if (note && !this.noteInput.value.includes(note)) {
      this.noteInput.value = this.noteInput.value ? `${this.noteInput.value.trimEnd()} · ${note}` : note
    }
    this.render()
    this.el.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    this.sendBtn.focus()
    clearTimeout(this.attentionTimer)
    this.sendBtn.dataset.attention = 'true'
    this.attentionTimer = window.setTimeout(() => { delete this.sendBtn.dataset.attention }, 1_500)
  }

  /** Commit all staged decisions grouped by target fiber. */
  async submit(extraNote?: string): Promise<void> {
    if (this.busy || !this.staged.size) return
    if (this.opts.readOnly) {
      this.flash('Read-only received page — cannot send decisions.')
      return
    }
    const combinedNote = [this.noteInput.value.trim(), extraNote?.trim()].filter(Boolean).join(' · ')
    const byFiber = new Map<string, DecisionInput[]>()
    for (const item of this.staged.values()) {
      const target = item.fiber?.trim() || this.opts.fiber
      const list = byFiber.get(target) ?? byFiber.set(target, []).get(target)!
      list.push(combinedNote && !item.note ? { ...item, note: combinedNote } : item)
    }
    const groups = [...byFiber.entries()].map(([fiber, decisions]) => ({ fiber, decisions }))
    this.busy = true
    this.render()
    try {
      await this.opts.onSubmit(groups, combinedNote)
      const n = this.staged.size
      this.staged.clear()
      this.noteInput.value = ''
      this.busy = false
      this.flash(`Sent ${n === 1 ? '1 decision' : `${n} decisions`}`)
    } catch (error) {
      this.busy = false
      this.status.textContent = error instanceof Error ? error.message : 'Could not send decisions'
      this.render()
    }
  }

  dispose(): void {
    clearTimeout(this.receiptTimer)
    clearTimeout(this.attentionTimer)
    this.staged.clear()
  }

  private flash(message: string): void {
    clearTimeout(this.receiptTimer)
    this.el.hidden = false
    this.list.replaceChildren()
    this.noteRow.hidden = true
    this.clearBtn.hidden = true
    this.sendBtn.hidden = true
    this.status.textContent = message
    this.receiptTimer = window.setTimeout(() => {
      this.status.textContent = ''
      this.render()
    }, 3_200)
  }

  private render(): void {
    const items = [...this.staged.values()]
    if (!items.length) {
      if (!this.status.textContent) this.el.hidden = true
      return
    }
    clearTimeout(this.receiptTimer)
    this.el.hidden = false
    this.noteRow.hidden = false
    this.clearBtn.hidden = false
    this.sendBtn.hidden = false

    const chips = items.map(item => {
      const chip = document.createElement('span')
      chip.className = 'ws-dt-chip'
      chip.dataset.kind = item.kind ?? 'choice'
      if (item.mode) chip.dataset.mode = item.mode

      const text = document.createElement('span')
      text.className = 'ws-dt-chip-text'
      text.textContent = decisionSummary(item)
      chip.append(text)

      const target = item.fiber?.trim()
      if (target && target !== this.opts.fiber) {
        const dest = document.createElement('span')
        dest.className = 'ws-dt-chip-target'
        dest.textContent = `→ ${target.split('/').at(-1) || target}`
        dest.title = `Target fiber: ${target}`
        chip.append(dest)
      }

      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'ws-dt-chip-remove'
      remove.textContent = '×'
      remove.setAttribute('aria-label', `Remove ${text.textContent}`)
      remove.addEventListener('click', () => this.unstage(item.id, item.fiber, true))
      chip.append(remove)
      return chip
    })
    this.list.replaceChildren(...chips)

    const targets = new Set(items.map(i => i.fiber?.trim() || this.opts.fiber))
    this.status.textContent = items.length === 1 ? '1 staged' : `${items.length} staged`
    this.clearBtn.disabled = this.busy
    this.sendBtn.disabled = this.busy
    this.sendBtn.textContent = this.busy
      ? 'Sending…'
      : targets.size > 1
        ? `Send to ${targets.size} threads ⌘↵`
        : `Send to ${this.opts.label} ⌘↵`
  }
}
