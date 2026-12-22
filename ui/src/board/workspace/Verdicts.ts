import { announce, prepareAnnouncements } from '@ui-sdk/core'
import { hasWorkerToStop, type KanbanCard } from '../KanbanTypes.js'
import { keyIntent } from '../keymap.js'
import { blockingDialogOpen } from '../views/ViewRegistry.js'
import { VERDICT_DELAY_MS } from './verdictDelay.js'
import { armedPulsedSeat } from './fiberPageState.js'
import './verdicts.css'

/** The acts in a constitution's view that wait out an undo window: the two
 * verdicts, and closing for review (closing with the verdict cleared). */
export type Verdict = 'tempered' | 'composted' | 'awaitingReview'

const VERDICT_WORD = { tempered: ['Tempered', 'temper'], composted: ['Discarded', 'discard'], awaitingReview: ['To review', 'move to review'] } as const
/** A verdict's past-tense word and its verb for this card: a standing
 *  constitution's run is tempered, and the constitution retired, not
 *  discarded; an armed pulsed seat's session is tempered. */
export const verdictWords = (card: KanbanCard, verdict: Verdict): readonly [string, string] =>
  verdict === 'tempered' && armedPulsedSeat(card) ? ['Session tempered', 'temper the session']
    : card.shuttleKind !== 'standing' ? VERDICT_WORD[verdict]
    : verdict === 'composted' ? ['Retired', 'retire']
    : verdict === 'tempered' ? ['Run tempered', 'temper the run'] : VERDICT_WORD[verdict]
/** The verdict each lifecycle verb but Rest gives. */
export const VERB_VERDICT = { review: 'awaitingReview', temper: 'tempered', discard: 'composted' } as const
const VERDICT_KIND = { tempered: 'tempered', composted: 'discarded', awaitingReview: 'review' } as const

/** A verdict, or a move to review, stops any worker the card owns, so it asks
 * first, as "New session" does; on a finished run there is nothing to ask. */
export function workerStopQuestion(card: KanbanCard, verdict: Verdict): string | null {
  // Ending a standing run's worker is what Temper run is for, and ending a
  // pulsed seat's session what Temper session is for.
  if (verdict === 'tempered' && (card.shuttleKind === 'standing' || armedPulsedSeat(card))) return null
  if (!hasWorkerToStop(card)) return null
  return `“${card.name}” has a live worker. This stops it — ${verdictWords(card, verdict)[1]} anyway?`
}

/** {@link workerStopQuestion}, asked in the browser's own dialog. */
export function confirmWorkerStop(card: KanbanCard, verdict: Verdict): boolean {
  const question = workerStopQuestion(card, verdict)
  return question === null || window.confirm(question)
}

/** A fiber's identity across hosts and renames: the undo queue's key. */
const verdictKey = (card: Pick<KanbanCard, 'originId' | 'uid' | 'id'>): string =>
  JSON.stringify([card.originId, card.uid ?? card.id])

/**
 * Marks where a card's verdict controls sit. While a verdict on that card
 * waits out its undo window, the host's own children give way to one line,
 * "Tempered · undo z", in their footprint.
 */
export function markVerdictHost(host: HTMLElement, card: KanbanCard): void {
  host.dataset.verdictKey = verdictKey(card)
}

interface Pending { timer: number; verdict: (typeof VERDICT_KIND)[Verdict]; word: string; name: string; due: number }

/** Session-local safety: only an expired undo window authorizes a lifecycle write.
 * Navigation leaves timers alone. Closing the browser tab (or disposing this
 * workspace) loses uncommitted verdicts; no unload handler sends a write.
 *
 * The window is drawn in place, on every marked host for its card. Surfaces
 * re-render freely: while anything is pending, a mutation observer repaints
 * the hosts they rebuild before the browser draws them.
 */
export class Verdicts {
  private readonly pending = new Map<string, Pending>()
  private readonly observer = new MutationObserver(() => this.paint())
  constructor() {
    prepareAnnouncements(document)
    window.addEventListener('keydown', this.keydown, true)
  }
  queue(card: KanbanCard, verdict: Verdict, commit: () => void): void {
    const key = verdictKey(card)
    this.undo(key)
    const timer = window.setTimeout(() => {
      this.pending.delete(key)
      // The write paints the card's new state first, so its controls do not
      // flash back between the line and the verdict.
      commit()
      this.paint()
    }, VERDICT_DELAY_MS)
    const [word] = verdictWords(card, verdict)
    this.pending.set(key, { timer, verdict: VERDICT_KIND[verdict], word, name: card.name, due: Date.now() + VERDICT_DELAY_MS })
    announce(`${word} ${card.name} · undo z`)
    this.paint()
  }
  /** z cancels the latest remaining verdict; each visible undo names its own. */
  undo(key = [...this.pending.keys()].at(-1)): boolean {
    if (!key) return false
    const pending = this.pending.get(key)
    if (!pending) return false
    window.clearTimeout(pending.timer)
    this.pending.delete(key)
    this.paint()
    return true
  }
  private paint(): void {
    this.observer.disconnect()
    for (const host of document.querySelectorAll<HTMLElement>('[data-verdict-key]')) {
      const key = host.dataset.verdictKey!
      const pending = this.pending.get(key)
      const line = host.querySelector<HTMLElement>(':scope > .ws-verdict-undo')
      if (line?.dataset.verdict === pending?.verdict && line?.dataset.key === key) continue
      const focused = host.contains(document.activeElement)
      line?.remove()
      if (!pending) {
        delete host.dataset.verdictPending
        if (focused) host.querySelector<HTMLElement>('button')?.focus()
        continue
      }
      const next = this.line(key, pending)
      host.dataset.verdictPending = pending.verdict
      host.append(next)
      // The control that gave the verdict gives way; its focus moves to undo.
      if (focused) next.querySelector('button')!.focus()
    }
    if (this.pending.size) this.observer.observe(document.body, { childList: true, attributes: true, attributeFilter: ['data-verdict-key'], subtree: true })
  }
  private line(key: string, pending: Pending): HTMLElement {
    const line = document.createElement('span')
    line.className = 'ws-verdict-undo'
    line.dataset.verdict = pending.verdict
    line.dataset.key = key
    // A host rebuilt mid-window joins the fade where it stands.
    const left = Math.max(0, pending.due - Date.now())
    line.style.setProperty('--ws-verdict-left', `${left}ms`)
    if (left > VERDICT_DELAY_MS - 100) line.dataset.fresh = ''
    const word = document.createElement('span')
    word.className = 'ws-verdict-word'
    word.dataset.verdict = pending.verdict
    word.textContent = pending.word
    const dot = document.createElement('span')
    dot.setAttribute('aria-hidden', 'true')
    dot.textContent = '·'
    const undo = document.createElement('button')
    undo.type = 'button'
    const kbd = document.createElement('kbd')
    kbd.textContent = 'z'
    undo.append('undo ', kbd)
    undo.setAttribute('aria-label', `Undo verdict on ${pending.name}`)
    undo.addEventListener('click', event => { event.stopPropagation(); this.undo(key) })
    line.append(word, dot, undo)
    return line
  }
  private readonly keydown = (event: KeyboardEvent): void => {
    if (blockingDialogOpen() || keyIntent(event, 'reader') !== 'undoVerdict' || !this.undo()) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  dispose(): void {
    for (const key of [...this.pending.keys()]) this.undo(key)
    this.observer.disconnect()
    window.removeEventListener('keydown', this.keydown, true)
  }
}
