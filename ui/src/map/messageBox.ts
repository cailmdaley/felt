// The Fleet Map's message box: a few words to a worker, or to start one. The
// page keeps one per thread or place and leaves it in the document while its
// surface redraws around it, so a refresh never takes the words or the caret.

import { daemonErrorMessage } from '../board/daemonApi.js'
import { HumanMessageIds } from '../board/humanMessageId.js'

export interface MessageBoxOptions {
  /** The form's accessible name. */
  label: string
  placeholder: string
  button: string
  /**
   * Sends `text`. A rejection leaves the words in the box and says why, and a
   * retry of them carries the same `messageId`. A sentence returned is a doubt
   * whether they arrived: the words stay, and go again as a new message.
   */
  send(text: string, messageId: string): Promise<string | void>
}

export class MessageBox {
  readonly el = document.createElement('form')
  private readonly input = document.createElement('textarea')
  private readonly submit = document.createElement('button')
  private readonly note = document.createElement('p')
  private readonly opts: MessageBoxOptions
  private readonly ids = new HumanMessageIds()
  private sending = false

  constructor(opts: MessageBoxOptions) {
    this.opts = opts
    this.el.className = 'map-say'
    this.el.setAttribute('aria-label', opts.label)
    this.input.className = 'map-say-input'
    this.input.name = 'message'
    this.input.rows = 1
    this.input.placeholder = opts.placeholder
    this.input.setAttribute('aria-label', opts.label)
    this.submit.type = 'submit'
    this.submit.className = 'rd-btn primary map-say-send'
    this.submit.textContent = opts.button
    this.note.className = 'map-say-note'
    this.note.setAttribute('role', 'status')
    this.note.hidden = true
    const line = document.createElement('div')
    line.className = 'map-say-line'
    line.append(this.input, this.submit)
    this.el.append(line, this.note)

    this.input.addEventListener('input', () => {
      this.fit()
      this.sync()
      this.say('')
    })
    this.input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        this.el.requestSubmit()
      } else if (e.key === 'Escape') {
        // Leaves the box, not the selection: the words stay.
        e.preventDefault()
        e.stopPropagation()
        this.input.blur()
      }
    })
    this.el.addEventListener('submit', e => {
      e.preventDefault()
      void this.run()
    })
    this.sync()
  }

  get text(): string {
    return this.input.value.trim()
  }

  /** Words to start from, for the human to change; what they typed stays. */
  suggest(text: string): void {
    if (this.text) return
    this.input.value = text
    this.fit()
    this.sync()
  }

  get busy(): boolean {
    return this.sending
  }

  focus(): void {
    this.input.focus({ preventScroll: true })
  }

  /** The box's one line of news: why a send failed, or nothing. */
  say(text: string): void {
    this.note.textContent = text
    this.note.hidden = !text
  }

  private fit(): void {
    this.input.style.height = 'auto'
    if (this.input.scrollHeight) this.input.style.height = `${Math.min(180, this.input.scrollHeight)}px`
  }

  private sync(): void {
    this.submit.disabled = this.sending || !this.text
    this.submit.textContent = this.sending ? 'Sending…' : this.opts.button
  }

  private async run(): Promise<void> {
    const text = this.text
    if (!text || this.sending) return
    this.sending = true
    this.input.readOnly = true
    this.say('')
    this.sync()
    try {
      const doubt = await this.opts.send(text, this.ids.for(text))
      this.ids.sent()
      if (doubt) {
        this.say(doubt)
        return
      }
      this.input.value = ''
      this.fit()
    } catch (err) {
      this.say(daemonErrorMessage(err))
    } finally {
      this.sending = false
      this.input.readOnly = false
      this.sync()
    }
  }
}
