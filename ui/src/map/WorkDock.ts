// The strip at the top of the Fleet Map's surface where the human speaks to a
// worker: its question when it waits on one, else what it says it is working
// out, and the box that reaches it. It
// stands apart from what the surface redraws, so a poll never takes the words
// typed or the caret, and it keeps a draft for each thread while the page is
// open. New work starts in the board's own form (forms/mountForms).

import { postDaemonJson } from '../board/daemonApi.js'
import { repeatNotice } from '../board/humanMessageId.js'
import { showToast } from '../board/utils.js'
import { MessageBox } from './messageBox.js'
import { renderThinking } from './NameCard.js'
import { hostOf, threadKey } from './selection.js'
import type { PlacedCity } from './types.js'
import { needWords, thinkingNote, toLight } from './work.js'

export interface WorkDockHooks {
  base: string
  /** The words reached the thread's owner. */
  answered(city: PlacedCity): void
  /** The next thread waiting, named after an answer; null when none is. */
  next(key: string): PlacedCity | null
  go(city: PlacedCity): void
  /** The caret went into the dock. */
  focused(): void
}

const SAY: Record<string, string> = {
  working: 'Tell this worker something',
  draft: 'Say something to start this',
}

export class WorkDock {
  readonly el = document.createElement('div')
  private readonly hooks: WorkDockHooks
  private readonly boxes = new Map<string, MessageBox>()
  private readonly quote = document.createElement('div')
  private readonly slot = document.createElement('div')
  private readonly foot = document.createElement('p')
  private shown = ''
  private quoteSig = ''
  /** The thread whose answer just went, until the surface leaves it. */
  private sentTo = ''
  /** The thread shown, as last read, and when words last went to its light. */
  private city: PlacedCity | null = null
  private lightAt = 0

  constructor(hooks: WorkDockHooks) {
    this.hooks = hooks
    this.el.className = 'map-work'
    this.el.hidden = true
    this.quote.className = 'map-work-quote'
    this.foot.className = 'map-work-foot'
    this.slot.className = 'map-work-slot'
    this.el.append(this.quote, this.slot, this.foot)
    this.el.addEventListener('focusin', () => this.hooks.focused())
  }

  /** Whether the caret is in the dock. */
  get typing(): boolean {
    return this.el.contains(document.activeElement)
  }

  /** Whether the box is the one of the thread `key` names, with words or the caret in it. */
  holds(key: string): boolean {
    const box = this.boxes.get(this.shown)
    return this.shown.endsWith(`:${key}`) && Boolean(this.typing || box?.text)
  }

  /** Whether words just went to the thread `key` names. */
  sent(key: string): boolean {
    return this.sentTo === key
  }

  clear(): void {
    this.sentTo = ''
    this.show('', null)
    this.el.hidden = true
  }

  /** The dock over a thread: what it asks or is thinking, and a box that reaches its worker. */
  thread(city: PlacedCity): void {
    const key = threadKey(city)
    this.city = city
    if (this.sentTo && this.sentTo !== key) this.sentTo = ''
    const asking = city.state === 'ask'
    if (asking) this.sentTo = ''
    // A prompt in the terminal takes keys, not a message.
    const atPrompt = asking && !city.askText && city.phase === 'attention'
    const note = asking ? null : thinkingNote(city, Date.now())
    const askText = asking ? needWords(city) : ''
    const sig = asking ? `ask:${askText}` : note ? `think:${note.text}\0${note.unsure ?? ''}\0${note.age}` : ''
    // Words that stand are left alone, with what is selected in them.
    if (sig !== this.quoteSig) {
      this.quoteSig = sig
      if (asking) this.quote.replaceChildren(Object.assign(document.createElement('p'), { textContent: askText }))
      else if (note) this.quote.replaceChildren(renderThinking(note))
      else this.quote.replaceChildren()
    }
    this.quote.classList.toggle('thinking', !asking)
    this.quote.hidden = !sig
    const kind = asking ? 'answer' : 'say'
    this.show(
      atPrompt ? `prompt:${key}` : `${kind}:${key}`,
      atPrompt
        ? null
        : () =>
            new MessageBox({
              label: asking ? `Answer ${city.name}` : `Message ${city.name}`,
              placeholder: asking ? 'Your answer' : city.thinking ? 'Answer it, or ask it something' : SAY[city.state] ?? 'Say something to pick this up again',
              button: asking ? 'Answer' : 'Send',
              send: (text, id) => this.send(this.city ?? city, text, id),
            }),
    )
    this.next(city)
    this.el.hidden = false
  }

  private text(el: HTMLElement, words: string): void {
    if (el.textContent !== words || el.childElementCount) el.textContent = words
    el.hidden = !words
  }

  /** Puts the box `key` names in the slot, leaving it alone when it is there. */
  private show(key: string, make: (() => MessageBox) | null): void {
    if (key === this.shown) return
    const left = this.boxes.get(this.shown)
    if (left && !left.text && !left.busy) this.boxes.delete(this.shown)
    this.shown = key
    this.text(this.foot, '')
    if (!make) {
      this.slot.replaceChildren()
      return
    }
    const box = this.boxes.get(key) ?? make()
    this.boxes.set(key, box)
    this.slot.replaceChildren(box.el)
  }

  /** Under the box: that sending starts a session where none is live; after an answer, that it went and the next thread waiting; after words to a light, whether it answered. */
  private next(city: PlacedCity): void {
    const key = threadKey(city)
    if (this.sentTo !== key) {
      this.text(this.foot, city.live === false ? 'Sending this starts its session.' : '')
      return
    }
    if (this.lightAt) {
      this.text(this.foot, !city.thinking ? 'Sent.' : city.thinking.at > this.lightAt ? 'It has spoken since: its words are above.' : 'Sent. Its answer comes here.')
      return
    }
    const next = this.hooks.next(key)
    this.foot.textContent = next ? 'Sent. ' : 'Sent. Nothing else needs you.'
    if (next) {
      const go = document.createElement('button')
      go.type = 'button'
      go.className = 'rd-place'
      go.textContent = `Next: ${next.name} ›`
      go.onclick = () => this.hooks.go(next)
      this.foot.append(go)
    }
    this.foot.hidden = false
  }

  private async send(city: PlacedCity, text: string, messageId: string): Promise<string | void> {
    const host = hostOf(city)
    const light = city.state === 'ask' ? undefined : city.thinking
    const sentAt = Date.now()
    const answer = await postDaemonJson<{ duplicate?: boolean; disposition?: string; held?: boolean; message?: string } | undefined>(
      this.hooks.base,
      '/api/v1/dispatch',
      {
        fiber_id: city.uid || city.id,
        ...(host ? { origin: host } : {}),
        force: true,
        ad_hoc: true,
        resume_mode: 'continue',
        user_message: light ? toLight(text) : text,
        message_id: messageId,
      },
      'Not sent',
    )
    const doubt = repeatNotice(answer)
    if (doubt) return doubt
    if (answer?.held && answer.message) showToast(answer.message, 'warning', 8000)
    this.sentTo = threadKey(city)
    this.lightAt = light ? sentAt : 0
    this.hooks.answered(city)
  }
}
