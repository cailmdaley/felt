import { lastSaid } from '../board/said.js'
import { fileTabUrl } from '../board/documentResources.js'
import type { KanbanCard } from '../board/KanbanTypes.js'
import { slug } from '../board/threadOutline.js'
import { parseRoute } from '../board/workspace/boardRoute.js'
import type { Library } from '../board/workspace/Library.js'
import { isExternalHref, linkedFile, parseDocKey, type DocKey } from '../board/workspace/documents.js'
import { markSeen, unseenSince } from '../board/workspace/DocumentSeen.js'
import { Leads } from '../board/workspace/leads.js'
import { ChannelsView } from '../board/views/ChannelsView.js'
import { blockingDialogOpen, type ViewContext } from '../board/views/ViewRegistry.js'
import type { PageFeed } from './feed.js'
import { openFloating } from './floating.js'
import { openFiber } from './openFiber.js'
import { PageActions } from './pageActions.js'
import type { PageRoute } from './route.js'
import '../board/views/views.css'

export interface ChannelsPageOptions {
  base: string
  route: PageRoute
  /** Opens another page in this one: a browser tab's navigation. */
  navigate(href: string): void
}

/** A line of a channel's stream: a post, or a thread's start or close. */
const LINE = '.kbn-ch-item, .kbn-ch-station'

const owned = (card: KanbanCard): { uid: string; host: string } => ({ uid: card.uid ?? card.id, host: card.originId })

/**
 * Channels, alone at its own address (`/channels`): the board's own
 * {@link ChannelsView} — the rail of channels and a channel's stream of what
 * its workers addressed to the human — hosted with no workspace around it.
 * Opening a thread, a channel's chair or `c` on it moves Rex there when the
 * page stands in a Rex pane (`in=rex`), where the human speaks to its worker,
 * and otherwise opens that fiber's `/thread` page; a file opens in a window of
 * its own. The page seats no console: speaking to a chair happens at its
 * worker or on its thread page. A right-click on a line opens its
 * constitution's acts ({@link PageActions}), and ⌥⌘ chords act on the line in
 * focus, all without leaving the page.
 */
export class ChannelsPage {
  readonly el = document.createElement('main')
  private readonly host = document.createElement('div')
  private readonly status = document.createElement('p')
  private readonly said = document.createElement('p')
  private readonly view = new ChannelsView()
  private readonly feed: PageFeed
  private readonly opts: ChannelsPageOptions
  private readonly leads: Leads
  private readonly acts: PageActions
  private readonly unsubscribe: () => void
  private ctx: ViewContext | null = null
  private mounted = false
  /** The feed's read the view was last handed. */
  private handed = -1
  private saidTimer: number | undefined
  /** The constitution of the line last pressed. */
  private chosen: string | undefined

  constructor(feed: PageFeed, opts: ChannelsPageOptions) {
    this.feed = feed
    this.opts = opts
    this.leads = new Leads(opts.base)
    this.acts = new PageActions({ base: opts.base, target: () => this.focusedCard(), say: text => this.say(text), changed: () => this.feed.refresh(), bareKeys: false })
    this.el.className = 'pg-channels'
    this.status.className = 'pg-status'
    this.host.className = 'pg-channels-host'
    this.said.className = 'pg-said'
    this.said.setAttribute('role', 'status')
    this.said.hidden = true
    this.el.append(this.status, this.host, this.said)
    document.addEventListener('keydown', this.onKey)
    this.host.addEventListener('pointerdown', this.onChoose, true)
    this.unsubscribe = feed.subscribe(() => this.render())
    this.render()
  }

  /** Hands the view each landed read of the board; the view follows the family records and sent files itself. */
  render(): void {
    const response = this.feed.response
    this.status.hidden = !!response
    if (!response) {
      this.status.textContent = this.feed.failure ?? 'Reading the channels…'
      return
    }
    if (this.feed.reads === this.handed) return
    this.handed = this.feed.reads
    this.ctx = this.context()
    if (this.mounted) { this.view.refresh(this.ctx); return }
    this.mounted = true
    this.view.mount(this.host, this.ctx)
  }

  dispose(): void {
    this.unsubscribe()
    document.removeEventListener('keydown', this.onKey)
    clearTimeout(this.saidTimer)
    this.acts.dispose()
    if (this.mounted) this.view.unmount()
    this.feed.stop()
  }

  private readonly onKey = (event: KeyboardEvent): void => {
    if (!this.mounted || blockingDialogOpen()) return
    if (this.view.keydown(event)) { event.preventDefault(); event.stopPropagation() }
  }

  /** What the view is handed: the page's feed, and the page's ways of going somewhere for the workspace's. */
  private context(): ViewContext {
    const feed = this.feed
    const open = (card: KanbanCard): void => this.goTo(card)
    return {
      response: feed.response!,
      cards: feed.cards,
      sends: feed.sends,
      shuttleBase: this.opts.base,
      openCard: id => { const card = feed.cards.find(each => each.id === id || each.uid === id); if (card) open(card) },
      requestRefresh: () => feed.refresh(),
      itemMenu: (card, anchor, point) => this.acts.menu(card, anchor, point),
      workspace: {
        isActive: false,
        returnToOrigin: () => {},
        swipeBeneath: null,
        dock: { openConversation: card => { open(card); return true } },
        // Channels asks the library only to drop a document still being read from its owner; a page opens none in place.
        library: { cancelOpen: () => {} } as Pick<Library, 'cancelOpen'> as Library,
        look: async () => false,
        openFromDesk: open,
        openPage: (card, doc) => { if (doc) this.openFile(card, doc); else open(card) },
        openLink: (_card, source, href) => this.openLink(source, href),
        feeds: {
          marks: () => undefined,
          reach: () => feed.board.reachMs,
          files: card => feed.sends.sends(card).map(send => ({ key: send.key, name: send.basename, at: send.timestamp, unread: unseenSince(send.key, send.timestamp), caption: send.caption, ...send.show ? { show: true } : {} })),
          lead: card => this.leads.of(card),
          refresh: () => { void feed.sends.refresh() },
        },
        board: feed.board,
        said: card => { const root = feed.index.rootOf(card); return lastSaid(card, feed.index, feed.board.records([root.uid ?? root.id])) },
        clearFind: () => {},
        followFind: () => {},
      },
    }
  }

  /** The constitution of the line in focus, else of the line last chosen while it is still drawn: what the ⌥⌘ chords act on. */
  private focusedCard(): KanbanCard | undefined {
    const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(LINE)?.dataset.fiber
    const chosen = this.chosen && this.host.querySelector(`:is(${LINE})[data-fiber="${CSS.escape(this.chosen)}"]`) ? this.chosen : undefined
    const fiber = focused ?? chosen
    return fiber ? this.feed.cards.find(card => (card.uid ?? card.id) === fiber) : undefined
  }

  /** A press on a line chooses its constitution, a button or none. */
  private readonly onChoose = (event: Event): void => {
    const fiber = (event.target as Element).closest<HTMLElement>(LINE)?.dataset.fiber
    if (fiber) this.chosen = fiber
  }

  /** A file opens in a window of its own; a key that names no file opens its fiber. */
  private openFile(card: KanbanCard, doc: DocKey): void {
    const file = parseDocKey(doc)
    if (!file) { this.goTo(card); return }
    markSeen([{ key: doc, at: Date.now() }])
    void fileTabUrl(this.opts.base, file.path, file.owner).then(openFloating, (error: unknown) => this.say(error instanceof Error ? error.message : String(error)))
  }

  /** A link followed in an unfolded file: a board address goes to that fiber; anything else opens in a window of its own. */
  private openLink(source: DocKey, href: string): boolean {
    const route = parseRoute(href)
    if (route?.kind === 'channel') {
      const target = this.feed.cards.find(card => (card.uid ?? card.id) === route.uid && card.originId === route.owner)
        ?? this.feed.cards.find(card => (card.uid ?? card.id) === route.uid)
      openFiber({ ...this.opts, say: text => this.say(text) }, { uid: route.uid, host: route.owner }, target ? slug(target) : route.uid, 'channels')
      return true
    }
    if (route || href.startsWith('#')) return false
    const from = parseDocKey(source)
    const file = from && linkedFile(from, href, window.location.href)
    if (file) {
      void fileTabUrl(this.opts.base, file.path, file.owner, file.hash).then(openFloating, (error: unknown) => this.say(error instanceof Error ? error.message : String(error)))
      return true
    }
    if (isExternalHref(href)) { window.open(href, '_blank', 'noopener'); return true }
    return false
  }

  private goTo(card: KanbanCard): void {
    const fiber = owned(card)
    openFiber({ ...this.opts, say: text => this.say(text) }, fiber, card.name || fiber.uid, 'channels')
  }

  /** A passing word at the foot of the page, over it: what `go` could not do. */
  private say(text: string): void {
    clearTimeout(this.saidTimer)
    this.said.textContent = text
    this.said.hidden = false
    this.saidTimer = window.setTimeout(() => { this.said.hidden = true }, 4_000)
  }
}
