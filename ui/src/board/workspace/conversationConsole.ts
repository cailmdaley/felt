import { goInRex } from '../../pages/go.js'
import { attachConversationPicker } from '../conversationMenu.js'
import { conversationDestinations, conversationDevice, conversationOpening, linkDestination, openDestination, resolveDestination, type ConversationDestination, type WorkerOpener } from '../conversationOpening.js'
import { hasLiveWorker, type KanbanCard } from '../KanbanTypes.js'
import { attachConversation } from '../sessionHistory.js'
import { slug } from '../threadOutline.js'
import { headerIcon } from './headerIcon.js'

export interface ConsoleOptions {
  base: string
  openWorker?: WorkerOpener
  /** A passing word to the human, `ok` false when it is a failure. */
  say(text: string, ok: boolean): void
}

/** Where a fiber's Console goes from this device: a destination for its worker, or its last session reopened. */
type Route = { reopen: false; destination: ConversationDestination } | { reopen: true }

/**
 * Where a fiber's conversation is and how it opens, for the board and the
 * pages alike: the remembered destination or the best usable one, or, on a
 * desktop with no worker up, the past session reopened in a terminal on its
 * host. A link the human chose still wins over reopening. Opening sends
 * nothing, starts no turn and leaves the fiber's lifecycle alone, so it holds
 * in every column.
 */
export class ConversationConsole {
  private readonly opts: ConsoleOptions

  constructor(opts: ConsoleOptions) { this.opts = opts }

  private destinations(card: KanbanCard): ConversationDestination[] {
    return conversationDestinations(card, conversationDevice(), this.opts.openWorker, () => this.switchPhone(card))
  }

  private route(card: KanbanCard): Route | null {
    const destination = resolveDestination(this.destinations(card))
    if (conversationDevice().desktop && card.sessionUuid && !hasLiveWorker(card) && destination?.id !== conversationOpening()) return { reopen: true }
    return destination ? { reopen: false, destination } : null
  }

  /** What opening `card`'s conversation does, in words; undefined when there is nowhere to go. */
  label(card: KanbanCard, route = this.route(card)): string | undefined {
    if (!route) return undefined
    return route.reopen
      ? `Reopen ${slug(card)}'s last session${card.shuttleHost ? ` on ${card.shuttleHost}` : ''}`
      : `Open ${slug(card)}'s conversation in ${route.destination.label}`
  }

  /** Takes the human to the conversation: null when there is nowhere to go, else settled once it was asked for. */
  open(card: KanbanCard): Promise<void> | null {
    const route = this.route(card)
    if (!route) return null
    if (route.reopen) return attachConversation(this.opts.base, { session: card.sessionUuid!, shuttle_host: card.shuttleHost ?? null }, text => this.opts.say(text, false))
    openDestination(route.destination)
    return Promise.resolve()
  }

  /**
   * The Console as a button. A destination with an address is a native link,
   * so app schemes and web links keep their gesture semantics; long-press or
   * right-click picks another destination. `key` is the key that does the same.
   */
  button(target: () => KanbanCard | undefined, className: string, key = ''): { el: HTMLAnchorElement; paint(): void; dispose(): void } {
    const el = document.createElement('a')
    el.className = className
    el.dataset.part = 'console'
    el.tabIndex = 0
    el.innerHTML = headerIcon('console')
    el.addEventListener('click', event => {
      event.stopPropagation()
      if (el.hasAttribute('href')) return
      event.preventDefault()
      const card = target()
      if (!card || el.hasAttribute('data-pending')) return
      el.dataset.pending = ''
      void Promise.resolve(this.open(card)).finally(() => { delete el.dataset.pending })
    })
    el.addEventListener('keydown', event => {
      if (el.hasAttribute('href') || (event.key !== 'Enter' && event.key !== ' ')) return
      event.preventDefault(); el.click()
    })
    const dispose = attachConversationPicker(el, () => { const card = target(); return card ? this.destinations(card) : [] })
    const paint = (): void => {
      const card = target(), route = card ? this.route(card) : null
      el.hidden = !route
      const href = route && !route.reopen ? route.destination.href : undefined
      // One anchor serves every destination, so each paint starts from a bare link.
      el.removeAttribute('href'); el.removeAttribute('target'); el.removeAttribute('rel')
      if (href) { linkDestination(el, href); el.removeAttribute('role') }
      else el.setAttribute('role', 'button')
      if (!card || !route) return
      const label = `${this.label(card, route)}${key ? ` (${key})` : ''}`
      el.setAttribute('aria-label', label)
      el.title = route.reopen ? label : `${label}\nLong-press or right-click to choose where to open.`
    }
    return { el, paint, dispose }
  }

  /** Switches the iPhone's Rex app to `card`. */
  private switchPhone(card: KanbanCard): void {
    const { base, say } = this.opts
    goInRex({ base, inRex: false, say }, { uid: card.uid ?? card.id, host: card.originId ?? card.shuttleHost ?? '' }, slug(card), true)
  }
}
