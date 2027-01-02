import { decisionKey, decisionSummary, StagedDecisions, type DecisionHost, type DecisionInput, type StagedDecision } from '../decisions.js'
import './DecisionTray.css'

/** A decision as the page's cards show it: `fibers` are the names the page may know its thread by. */
export type PageDecision = Pick<DecisionInput, 'id' | 'choice' | 'label' | 'value' | 'note' | 'kind'> & { delivered: boolean; fibers: string[] }
/** What a page asks for: `fiber` is the thread as the page names it. */
export type PageRequest = DecisionInput & { fiber?: string }

interface Row {
  el: HTMLElement
  text: HTMLElement
  target: HTMLElement
  note: HTMLTextAreaElement
}

const PAGE_LIMIT = 200

/**
 * What the human has picked or is writing on an interactive page, at the foot
 * of its viewer: one row per card, each with its own comment and the thread it
 * goes to. It belongs to the board and not to the page, so a page can offer a
 * choice but only the human's press here sends one.
 */
export class DecisionTray {
  readonly el = document.createElement('div')
  private readonly list = document.createElement('div')
  private readonly status = document.createElement('span')
  private readonly clearBtn = document.createElement('button')
  private readonly sendBtn = document.createElement('button')
  private readonly rows = new Map<string, Row>()
  private readonly staged: StagedDecisions
  private readonly host: DecisionHost
  private readonly opts: { readOnly?: boolean; onChange(): void }
  private readonly stops: Array<() => void>
  private sending = false
  private message = ''
  private messageTimer: number | undefined

  /** `onChange` hears that what the page should show has changed. A `readOnly` page is someone else's: nothing on it can be sent. */
  constructor(host: DecisionHost, opts: { readOnly?: boolean; onChange(): void }) {
    this.host = host
    this.opts = opts
    this.staged = StagedDecisions.of(host.own.uid)
    this.el.className = 'ws-decision-tray'
    this.el.dataset.part = 'decision-tray'
    this.el.setAttribute('role', 'region')
    this.el.setAttribute('aria-label', 'Not sent yet')
    this.list.className = 'ws-dt-rows'
    const bar = document.createElement('div')
    bar.className = 'ws-dt-bar'
    this.status.className = 'ws-dt-status'
    this.status.setAttribute('aria-live', 'polite')
    this.clearBtn.type = this.sendBtn.type = 'button'
    this.clearBtn.className = 'ws-dt-btn'
    this.clearBtn.textContent = 'Clear'
    this.clearBtn.addEventListener('click', () => this.staged.delete(...this.staged.all().map(keyOf)))
    this.sendBtn.className = 'ws-dt-btn ws-dt-send'
    this.sendBtn.addEventListener('click', () => { void this.send() })
    bar.append(this.status, this.clearBtn, this.sendBtn)
    this.el.append(this.list, bar)
    this.stops = opts.readOnly ? [] : [
      this.staged.subscribe(() => { this.render(); opts.onChange() }),
      host.subscribe(() => opts.onChange()),
    ]
    this.render()
  }

  /** The page picked a choice or challenged a claim. A card keeps its comment when its choice changes. */
  stage({ fiber, ...item }: PageRequest): void {
    if (this.refuse()) return
    const uid = this.host.target(fiber).uid
    const note = this.staged.get(decisionKey(uid, item.id))?.note
    this.staged.set({ ...item, ...(note ? { note } : {}), fiber: uid })
    if (item.kind === 'challenge') this.write(decisionKey(uid, item.id))
  }

  /** The page's card wants a comment: on what is picked there, on what was sent before, or on the card alone. */
  comment({ id, label, fiber }: { id: string; label?: string; fiber?: string }): void {
    if (this.refuse()) return
    const uid = this.host.target(fiber).uid, key = decisionKey(uid, id)
    if (!this.staged.get(key)) {
      const sent = this.host.stored()[uid]?.[id]
      this.staged.set(sent?.choice && sent.kind !== 'comment'
        ? { id, choice: sent.choice, label: sent.label, value: sent.value, kind: sent.kind, mode: sent.mode, fiber: uid }
        : { id, choice: 'comment', label, kind: 'comment', fiber: uid })
    }
    this.write(key)
  }

  unstage({ id, fiber }: { id: string; fiber?: string }): void {
    this.staged.delete(decisionKey(this.host.target(fiber).uid, id))
  }

  /** What the page's cards should show: everything sent, under everything staged; this page's own thread first. */
  page(): PageDecision[] {
    const own = this.host.own.uid, stored = this.host.stored()
    const items = new Map<string, StagedDecision & { delivered: boolean }>()
    for (const uid of [own, ...Object.keys(stored).filter(uid => uid !== own)]) {
      for (const item of Object.values(stored[uid] ?? {})) {
        if (item.choice) items.set(decisionKey(uid, item.id), { ...item, fiber: uid, delivered: item.delivered === true })
      }
    }
    const staged = this.staged.all()
    for (const item of staged) items.delete(keyOf(item))
    return [...staged.map(item => ({ ...item, delivered: false })), ...items.values()].slice(0, PAGE_LIMIT)
      .map(({ id, choice, label, value, note, kind, delivered, fiber }) =>
        ({ id, choice, label, value, note, kind, delivered, fibers: this.host.target(fiber).names }))
  }

  /** Sends each thread its own rows. One that fails keeps its rows here, as does a card still waiting for words. */
  async send(): Promise<void> {
    const ready = this.ready()
    if (this.sending || !ready.length) return
    const threads = new Set(ready.map(item => item.fiber))
    const failures: string[] = []
    let sent = 0
    this.sending = true
    this.render()
    for (const uid of threads) {
      const target = this.host.target(uid), items = ready.filter(item => item.fiber === uid)
      try {
        await this.host.send(target, items.map(({ fiber: _, ...item }) => item))
        sent += items.length
        // A comment typed on while it was being sent stays.
        this.staged.delete(...items.filter(item => this.staged.get(keyOf(item)) === item).map(keyOf))
      } catch (error) {
        failures.push(`${target.label}: ${error instanceof Error ? error.message : 'could not send'}`)
      }
    }
    this.sending = false
    if (failures.length) { this.say(`Not sent. ${failures.join(' · ')}`, false); return }
    this.say(sent === 1 ? 'Sent' : `Sent ${sent}`)
  }

  dispose(): void {
    clearTimeout(this.messageTimer)
    for (const stop of this.stops) stop()
  }

  private ready(): StagedDecision[] { return this.staged.all().filter(sendable) }

  private refuse(): boolean {
    if (this.opts.readOnly) this.say('This page came from someone else, so its choices are theirs to answer.')
    return this.opts.readOnly === true
  }

  private say(message: string, passing = true): void {
    clearTimeout(this.messageTimer)
    this.message = message
    this.render()
    if (passing) this.messageTimer = window.setTimeout(() => this.say('', false), 3_200)
  }

  /** Puts the caret in a card's comment. */
  private write(key: string): void {
    const note = this.rows.get(key)?.note
    note?.focus()
    note?.scrollIntoView?.({ block: 'nearest' })
  }

  private render(): void {
    const items = this.opts.readOnly ? [] : this.staged.all()
    const keys = new Set(items.map(keyOf))
    for (const [key, row] of this.rows) if (!keys.has(key)) { row.el.remove(); this.rows.delete(key) }
    for (const item of items) this.renderRow(item)

    const ready = items.filter(sendable), threads = new Set(ready.map(item => item.fiber))
    this.el.hidden = !items.length && !this.message
    this.clearBtn.hidden = this.sendBtn.hidden = !items.length
    this.clearBtn.disabled = this.sending
    this.sendBtn.disabled = this.sending || !ready.length
    this.status.textContent = this.message || (items.length ? 'Not sent yet' : '')
    this.sendBtn.textContent = this.sending ? 'Sending…'
      : threads.size > 1 ? `Send to ${threads.size} threads`
        : `Send to ${this.host.target(ready[0]?.fiber ?? items[0]?.fiber).label}`
  }

  private renderRow(item: StagedDecision): void {
    const key = keyOf(item), row = this.rows.get(key) ?? this.addRow(key)
    const target = this.host.target(item.fiber)
    row.el.dataset.kind = item.kind ?? 'choice'
    row.text.textContent = decisionSummary(item)
    row.target.textContent = `→ ${target.label}`
    row.target.hidden = target.uid === this.host.own.uid
    row.note.placeholder = item.kind === 'challenge' ? 'What do you doubt?' : item.kind === 'comment' ? 'Write a comment' : 'Add a comment'
    row.note.setAttribute('aria-label', `Comment on ${item.label || item.id}`)
    if (row.note.value !== (item.note ?? '') && !row.note.matches(':focus')) { row.note.value = item.note ?? ''; grow(row.note) }
  }

  private addRow(key: string): Row {
    const el = document.createElement('div'), text = document.createElement('span'), target = document.createElement('span')
    const remove = document.createElement('button'), note = document.createElement('textarea')
    el.className = 'ws-dt-row'
    text.className = 'ws-dt-text'
    target.className = 'ws-dt-target'
    remove.type = 'button'
    remove.className = 'ws-dt-remove'
    remove.textContent = '×'
    remove.setAttribute('aria-label', 'Remove')
    remove.addEventListener('click', () => this.staged.delete(key))
    note.className = 'ws-dt-note'
    note.rows = 1
    note.addEventListener('input', () => {
      grow(note)
      const item = this.staged.get(key)
      if (item) this.staged.set({ ...item, note: note.value })
    })
    note.addEventListener('keydown', event => {
      event.stopPropagation()
      if (event.key === 'Escape') note.blur()
      else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void this.send() }
    })
    el.append(text, target, remove, note)
    this.list.append(el)
    const row = { el, text, target, note }
    this.rows.set(key, row)
    return row
  }
}

const keyOf = (item: StagedDecision): string => decisionKey(item.fiber, item.id)
/** A comment or a challenge with no words leaves its reader guessing, so it waits for them. */
const sendable = (item: StagedDecision): boolean => !['comment', 'challenge'].includes(item.kind ?? '') || !!item.note?.trim()
const grow = (note: HTMLTextAreaElement): void => {
  note.style.height = 'auto'
  if (note.scrollHeight) note.style.height = `${note.scrollHeight + note.offsetHeight - note.clientHeight}px`
}
