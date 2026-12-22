// The strip at the top of the Fleet Map's surface where the human speaks: a
// waiting worker's question with the box that answers it, or the box that
// starts work at a place. It stands apart from what the surface redraws, so a
// poll never takes the words typed or the caret, and it keeps a draft for each
// thread and place while the page is open.

import { postDaemonJson } from '../board/daemonApi.js'
import { repeatNotice } from '../board/humanMessageId.js'
import { MessageBox } from './messageBox.js'
import { hostOf, threadKey } from './selection.js'
import type { PlacedCity } from './types.js'
import { needWords, startPrompt, type StartedWork, type StartPlace } from './work.js'

export interface WorkDockHooks {
  base: string
  /** The words reached the thread's owner. */
  answered(city: PlacedCity): void
  started(work: StartedWork): void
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
  private readonly quote = document.createElement('p')
  private readonly slot = document.createElement('div')
  private readonly foot = document.createElement('p')
  private shown = ''
  /** The thread whose answer just went, until the surface leaves it. */
  private sentTo = ''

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

  /** Whether words just went to the thread `key` names. */
  sent(key: string): boolean {
    return this.sentTo === key
  }

  clear(): void {
    this.sentTo = ''
    this.show('', null)
    this.el.hidden = true
  }

  /** The dock over a thread: what it asks, and a box that reaches its worker. */
  thread(city: PlacedCity): void {
    const key = threadKey(city)
    if (this.sentTo && this.sentTo !== key) this.sentTo = ''
    const asking = city.state === 'ask'
    if (asking) this.sentTo = ''
    // A prompt in the terminal takes keys, not a message.
    const atPrompt = asking && !city.askText && city.phase === 'attention'
    this.text(this.quote, asking ? needWords(city) : '')
    const kind = asking ? 'answer' : 'say'
    this.show(
      atPrompt ? `prompt:${key}` : `${kind}:${key}`,
      atPrompt
        ? null
        : () =>
            new MessageBox({
              label: asking ? `Answer ${city.name}` : `Message ${city.name}`,
              placeholder: asking ? 'Your answer' : SAY[city.state] ?? 'Say something to pick this up again',
              button: asking ? 'Answer' : 'Send',
              send: (text, id) => this.send(city, text, id),
            }),
    )
    this.next(city)
    this.el.hidden = false
  }

  /** The dock that starts work, at `place` or nowhere in particular, from the words `ask` where it has some. */
  start(place?: StartPlace, ask?: string): void {
    this.sentTo = ''
    this.text(this.quote, '')
    const key = `${ask ? 'tidy' : 'start'}:${place?.id ?? ''}`
    const fresh = !this.boxes.has(key)
    this.show(
      key,
      () =>
        new MessageBox({
          label: place ? `Start work at ${place.name}` : 'Start something new',
          placeholder: place ? `What should happen in ${place.name}?` : 'What should happen?',
          button: 'Start',
          send: (text, id) => this.begin(text, id, place),
        }),
    )
    if (ask && fresh) this.boxes.get(key)?.suggest(ask)
    const where = [place ? `Filed under ${place.name}` : 'The agent finds where it belongs', place?.host ? `runs on ${place.host}` : ''].filter(Boolean).join(' · ')
    this.text(this.foot, where)
    this.el.hidden = false
  }

  focus(): void {
    this.boxes.get(this.shown)?.focus()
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

  /** Under the box: that sending starts a session where none is live; after an answer, that it went and the next thread waiting. */
  private next(city: PlacedCity): void {
    const key = threadKey(city)
    if (this.sentTo !== key) {
      this.text(this.foot, city.live === false ? 'Sending this starts its session.' : '')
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
    const answer = await postDaemonJson<{ duplicate?: boolean; disposition?: string } | undefined>(
      this.hooks.base,
      '/api/v1/dispatch',
      {
        fiber_id: city.uid || city.id,
        ...(host ? { origin: host } : {}),
        force: true,
        ad_hoc: true,
        resume_mode: 'continue',
        user_message: text,
        message_id: messageId,
      },
      'Not sent',
    )
    const doubt = repeatNotice(answer)
    if (doubt) return doubt
    this.sentTo = threadKey(city)
    this.hooks.answered(city)
  }

  private async begin(text: string, messageId: string, place?: StartPlace): Promise<void> {
    await postDaemonJson(
      this.hooks.base,
      '/api/v1/capture',
      {
        prompt: startPrompt(text, place),
        message_id: messageId,
        ...(place?.host ? { origin: place.host } : {}),
        ...(place?.projectDir ? { project_dir: place.projectDir } : {}),
      },
      'Not started',
    )
    this.hooks.started({
      name: text.split('\n')[0],
      at: Date.now(),
      host: place?.host ?? '',
      ...(place ? { place: { name: place.name, target: place.target } } : {}),
    })
  }
}
