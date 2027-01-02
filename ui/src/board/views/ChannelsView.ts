import { announce } from '@ui-sdk/core'
import '@ui-sdk/web/tooltip'
import { retime } from '../elements/time.js'
import { getDaemonJson, postDaemonJson } from '../daemonApi.js'
import { postDecisions, requestSkeptic, type BoardOption } from '../decisions.js'
import { withdrawQuestion, writeVerdict } from '../lifecycleWrites.js'
import { hasLiveWorker, type KanbanCard } from '../KanbanTypes.js'
import { boardCards, threadIndexFor } from '../threads.js'
import { isMobileViewport } from '../mobile.js'
import {
  MISC, RECENT_MS, arranged, bygone, composeChannels, composeStream, fiberOf, runningIn, hideKey, railOrder, reordered, showKey, unpinKey, unreadIn,
  type Channel, type Entry, type Item, type StreamInput,
} from '../channels.js'
import { createRailReorder, type RailReorder } from '../channelRail.js'
import { LEAVE_PX, RailMotion, SLOP_PX, SpentSwipe, WHEEL_IDLE_MS, WheelAxis } from './railMotion.js'
import type { SwipeSignal } from '../workspace/PhoneGestures.js'
import { openActionMenu } from '../conversationMenu.js'
import { slug } from '../threadOutline.js'
import { CLEAR_UNDO_MS, fewAtATime, showToast } from '../utils.js'
import { channelPicker } from '../channelPicker.js'
import type { ReadMark } from '../boardFeed.js'
import { ATTENTION_ORDER, attentionOf, lastActive, unreadWant, wantOf, wantReach, type Waits } from '../attention.js'
import { confirmDialog, type ConfirmDialog } from '../ConfirmDialog.js'
import { markSeen, subscribeSeen } from '../workspace/DocumentSeen.js'
import { workerStopQuestion } from '../workspace/Verdicts.js'
import { headerIcon, type HeaderIcon } from '../workspace/headerIcon.js'
import { docButtons, type DocButtons } from '../workspace/docButtons.js'
import { threadRow } from '../elements/threadRow.js'
import { onDesk } from '../workspace/fiberPageState.js'
import type { Dock } from '../workspace/Dock.js'
import { createViewPage } from './ViewPage.js'
import { keystrokeIsSpokenFor, registerView, type BoardViewPlugin, type ViewContext } from './ViewRegistry.js'
import { channelMatches, needleOf } from '../search/match.js'
import { takeSidewaysWheel } from '../workspace/DocumentBridge.js'
import type { FindScope } from '../search/scope.js'
import { ChannelStream, rebuildChildren } from './ChannelStream.js'
import './ChannelsView.css'

/** Where a device kept how far it had read each channel before the daemon kept it for all of them: handed over once. */
const SEEN = 'shuttle.channels.seen:'
/** Whether the desktop rail is put away on this device. */
const RAIL = 'shuttle.channels.rail-hidden'
/** The channel this device was last in. */
const LAST = 'shuttle.channels.last'
/** A pin is renewed by use at most this often; it lapses with the board's reach. */
const RENEW_MS = 86_400_000
/** The rail's order and its hides are written again once this old, well inside the board's reach. */
const KEEP_MS = 7 * 86_400_000
/** How far an overlaid rail's shadow reaches past its edge: put away, it stands this much further out. */
const SHADOW_PX = 24
/** How many channel writes go at once: each write is a process in the daemon. */
const CLEAR_WRITES = 4
/** A channel written here is shown so this long at most before the feed's word stands, whatever it says. */
const MOVED_MS = 60_000
/** Narrower than this, the rail is a drawer drawn in over the stream. */
const DRAWER_PX = 1100

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}
const button = (className: string, text: string, onClick: () => void): HTMLButtonElement => {
  const node = el('button', className, text)
  node.type = 'button'
  node.addEventListener('click', onClick)
  return node
}
/** A control drawn as an icon, named by its tooltip. */
interface IconButton { root: HTMLElement; button: HTMLButtonElement; name: (label: string) => void }
function iconButton(className: string, icon: HeaderIcon, label: string, onClick: () => void): IconButton {
  const root = document.createElement('ui-tooltip'), trigger = document.createElement('ui-tooltip-trigger'), tip = document.createElement('ui-tooltip-content')
  const node = button(`kbn-ch-icon ${className}`, '', onClick)
  node.innerHTML = headerIcon(icon)
  tip.className = 'kbn-ch-tip'
  tip.textContent = label
  trigger.append(node)
  root.append(trigger, tip)
  return { root, button: node, name: text => { tip.textContent = text } }
}
/** Threads in the order a list of them reads: what waits on the human first, then what works, each by its latest activity. */
const ranked = (cards: KanbanCard[], waits: Waits): KanbanCard[] =>
  cards.sort((a, b) => ATTENTION_ORDER.indexOf(attentionOf(a, waits)) - ATTENTION_ORDER.indexOf(attentionOf(b, waits)) || lastActive(b) - lastActive(a))
/** Whether a card is this fleet's to write: another person's fiber moves nowhere from here. */
const ours = (card: KanbanCard): boolean => !card.from
const stored = (key: string): string | null => { try { return localStorage.getItem(key) } catch { return null } }
const store = (key: string, value: string): void => { try { localStorage.setItem(key, value) } catch { /* A convenience only. */ } }
const forget = (key: string): void => { try { localStorage.removeItem(key) } catch { /* A convenience only. */ } }
/** The marks this device kept itself, taken out of its storage. */
function takeSeen(): Array<[key: string, at: number]> {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '').filter(key => key.startsWith(SEEN))
    const marks = keys.map((key): [string, number] => [key.slice(SEEN.length), Number(stored(key) ?? NaN)])
    keys.forEach(forget)
    return marks.filter(([key, at]) => !bygone(key) && Number.isSafeInteger(at))
  } catch { return [] }
}
/** Whether anything from `node` up to `stop` can still scroll sideways by `toward` (positive: rightward). */
function scrollsSideways(node: Element | null, stop: Element, toward: number): boolean {
  for (; node && node !== stop; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth || !/auto|scroll/.test(getComputedStyle(node).overflowX)) continue
    if (toward > 0 ? node.scrollLeft + node.clientWidth < node.scrollWidth : node.scrollLeft > 0) return true
  }
  return false
}
/**
 * Channels: a rail of the channels (what waits on the human floated to the
 * top, the rest in the human's order, each movable and with a menu to hide,
 * pin or move it; Jump to finds the rest and the fleet's documents), and a
 * channel's stream of what its workers addressed to the human — each worker's
 * question, post, close or sent files as one compact item, beside a margin
 * of its threads' lives drawn in fine ink (`layTube`, `drawMargin`), each a
 * fibre where it speaks, its posts hanging from it on drops. Choosing an item
 * or a fibre opens that constitution's view; a file opens in the reader.
 * The channel's head carries its chair's pages, and its console (where its host gives it one) speaks to its
 * chair. On a phone the rail is the first screen.
 */
export class ChannelsView implements BoardViewPlugin {
  readonly id = 'channels' as const
  readonly title = 'Channels'
  readonly hotkey = '2'
  private ctx: ViewContext | null = null
  private layout: HTMLElement | null = null
  private list: HTMLOListElement | null = null
  private jump: HTMLInputElement | null = null
  private railToggle: IconButton | null = null
  private channelEl: HTMLElement | null = null
  private head: HTMLElement | null = null
  /** The chair's pages in the head. */
  private pages?: DocButtons
  /** The channel the head was last drawn for. */
  private headKey?: string
  private streamView: ChannelStream | null = null
  get foundRows(): string[] { return this.streamView?.foundRows ?? [] }
  /** Says, politely, how many matches a fold found and which is in hand. */
  private foundSay: HTMLElement | null = null
  private note: HTMLElement | null = null
  /** The console, to the channel's chair. */
  private dock: Dock | null = null
  /** Whose draft the console holds: the channel it was last opened on. */
  private drafted: string | null = null
  /** What was typed to each channel's chair, by channel, kept while the reader is elsewhere. */
  private readonly drafts = new Map<string, string>()
  private channels: Channel[] = []
  private current: string | null = null
  /** What Jump to is looking for; '' lists the rail. */
  private query = ''
  /** Where Find asked Channels to go, kept until the channels are read. */
  private wanted: { channel: string; item?: string } | null = null
  /** The item a document or view was opened from, which takes focus again when the reader closes. */
  private returnTo: string | null = null
  /** The reader stands over Channels: nothing redraws beneath it. */
  private away = false
  private railHidden = false
  /** A phone shows the rail until a channel is chosen. */
  private phoneRail = true
  /** Where the view is narrow, the rail is a drawer drawn in over the stream, put away once a channel is chosen. */
  private drawer = false
  private dismissed: string[] = []
  private pending: string[] = []
  /** Channels written here, by fiber, until the feed carries them or {@link MOVED_MS} passes: a spelling, or null for none. */
  private moved = new Map<string, { to: string | null; at: number }>()
  /** Constitutions with an inline verdict in flight (`flight`) or settled awaiting the next poll (`done`), by fiber uid. */
  private readonly verdicting = new Map<string, 'flight' | 'done'>()
  /** Constitutions whose open question is being marked answered (`flight`) or settled awaiting the next poll (`done`), by fiber uid. */
  private readonly answering = new Map<string, { phase: 'flight' | 'done'; askAt?: string; at: number }>()
  private confirming: ConfirmDialog | null = null
  private pinned = new Map<string, number>()
  /** The human's order of the channels, and when it was written. */
  private order: string[] = []
  private orderAt = 0
  private rail: RailReorder | null = null
  /** The rail's entries, each made movable, undone when they are drawn again. */
  private railBindings: Array<() => void> = []
  /** A poll arrived while an entry was picked up: the rail is drawn once it lands. */
  private railStale = false
  private sigs = { rail: '', head: '', stream: '' }
  private width: ResizeObserver | null = null
  /** Follows the console's height, which a drawn-in rail ends above. */
  private consoleSize: ResizeObserver | null = null
  private loaded = false
  /** Whether the channels' order, pins and hides were answered when last asked for. */
  private sourcesRead = true
  private reading = false
  private generation = 0
  private unsubscribe: Array<() => void> = []
  private stopGestures?: () => void
  /** The rail's place as it moves: following a gesture, or settling. */
  private readonly motion = new RailMotion({
    begin: () => this.beginMotion(),
    render: p => this.renderMotion(p),
    commit: shown => {
      this.setRail(!shown)
      // A phone that has come to its channel reads what it shows, once it rests; a glimpse while the rail moved read nothing.
      if (!shown && isMobileViewport()) { this.drawRail(); this.channelEl?.focus({ preventScroll: true }); this.streamView?.look() }
      this.renderMotion(this.motion.p)
    },
    end: () => {
      this.layout?.removeAttribute('data-rail-moving')
      for (const name of ['--kbn-ch-rail-x', '--kbn-ch-stream-x']) this.layout?.style.removeProperty(name)
      if (!isMobileViewport() || !this.phoneRail) this.streamView?.look()
    },
    still: () => !this.layout?.isConnected || matchMedia('(prefers-reduced-motion: reduce)').matches,
  }, true)
  /** The rail's width as it moves. */
  private motionWidth = 0
  /** A trackpad swipe that just left the reader: its tail moves nothing until it pauses or ramps up again. */
  private readonly spent = new SpentSwipe()

  mount(host: HTMLElement, ctx: ViewContext): void {
    this.ctx = ctx
    const board = ctx.workspace!.board
    for (const [key, at] of takeSeen()) board.readChannel(key, at)
    this.knewRead = board.knowsRead
    const page = createViewPage('Channels')
    page.root.classList.add('kbn-channels')
    // The board's tab bar names the view: the channel's own head is the view's top row, the rail's toggle at its right.
    page.titleRow.remove()
    this.railToggle = iconButton('kbn-ch-rail-toggle', 'rail', '', () => this.moveRail(this.railShown()))
    this.layout = el('div', 'kbn-ch-layout')
    this.layout.append(this.railEl(), this.channelPane())
    if (this.current) this.streamView!.reset(this.readUpTo(this.current))
    this.note = el('p', 'kbn-ch-note', 'Reading the channels…')
    this.note.setAttribute('role', 'status')
    page.body.append(this.note, this.layout)
    host.append(page.root)
    this.stopGestures = this.gestures(page.root)
    this.rail = createRailReorder({
      onOrder: keys => this.reorder(keys),
      onMenu: (key, pick, point) => this.railMenu(key, pick, point),
      onSettled: () => { if (this.railStale) this.drawRail() },
    })
    this.width = new ResizeObserver(([entry]) => {
      const layout = this.layout!, drawer = entry.contentRect.width < DRAWER_PX && !isMobileViewport()
      if (drawer === layout.hasAttribute('data-drawer')) return
      layout.toggleAttribute('data-drawer', drawer)
      this.motion.rest(this.railShown())
      this.showRail()
    })
    this.width.observe(this.layout)
    // A drawn-in rail ends where the console begins.
    this.consoleSize = new ResizeObserver(() => this.layout?.style.setProperty('--kbn-ch-console', `${this.dock?.el.offsetHeight ?? 0}px`))
    if (this.dock) this.consoleSize.observe(this.dock.el)
    // A press outside the drawn-in rail puts it away.
    this.layout.addEventListener('pointerdown', event => {
      if (this.overDrawer() && !(event.target as Element).closest('.kbn-ch-rail, .kbn-ch-rail-toggle')) this.moveRail(true)
    })
    this.railHidden = stored(RAIL) === '1'
    if (bygone(stored(LAST) ?? '')) forget(LAST)
    this.showRail()
    const workspace = ctx.workspace!
    this.unsubscribe = [
      ctx.sends?.subscribe(() => this.draw()) ?? (() => {}),
      workspace.board.subscribe(() => this.draw()),
      // A file read anywhere, the stream included, clears its unread mark in the head at once.
      subscribeSeen(() => this.pages?.refresh()),
    ]
    this.refresh(ctx)
  }
  private railEl(): HTMLElement {
    const rail = el('nav', 'kbn-ch-rail')
    rail.id = `kbn-ch-rail-${Math.random().toString(36).slice(2)}`
    rail.setAttribute('aria-label', 'Channels')
    this.railToggle!.button.setAttribute('aria-controls', rail.id)
    this.jump = el('input', 'kbn-ch-jump')
    this.jump.type = 'search'
    this.jump.placeholder = 'Jump to…'
    this.jump.setAttribute('aria-label', 'Jump to a channel')
    this.jump.addEventListener('input', () => this.filter(this.jump!.value))
    this.jump.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.openFirst() }
      if (event.key === 'Escape' && this.jump!.value) { event.stopPropagation(); this.filter('') }
    })
    this.list = el('ol', 'kbn-ch-list')
    // Jump to stands in a band as tall as the channel's head, its rule running on from the head's.
    const head = el('div', 'kbn-ch-rail-head')
    head.append(this.jump)
    rail.append(head, this.list)
    return rail
  }
  private channelPane(): HTMLElement {
    this.channelEl = el('article', 'kbn-ch')
    this.channelEl.tabIndex = -1
    this.head = el('header', 'kbn-ch-head')
    this.streamView = new ChannelStream({
      shuttleBase: this.ctx?.shuttleBase ?? '',
      awake: () => !this.ctx?.workspace?.isActive,
      canRead: () => this.knewRead && !this.ctx?.workspace?.isActive && !this.motion.active && !(isMobileViewport() && this.phoneRail),
      openCard: (card, from) => this.openLine(card, from),
      openFile: (from, card, key) => this.openPage(from, card, key),
      openLink: (card, key, href) => { this.ctx?.workspace?.openLink(card, key, href) },
      lead: card => this.ctx!.workspace!.feeds.lead(card),
      said: card => this.ctx?.workspace?.said(card),
      clearLine: item => this.markLineRead(item.card),
      answerQuestion: (item, done) => { void this.answerQuestion(item, done) },
      answerBusy: card => this.answering.get(fiberOf(card))?.phase === 'flight',
      verdict: (item, target, done) => { void this.verdict(item, target, done) },
      verdictBusy: card => this.verdicting.has(fiberOf(card)),
      itemMenu: (card, anchor, point) => {
        if (!this.ctx?.itemMenu) return false
        this.ctx.itemMenu(card, anchor, point)
        return true
      },
      onSeen: seen => this.seen(seen),
      onRedraw: () => this.draw(),
      onFoundSay: words => { if (this.foundSay && this.foundSay.textContent !== words) this.foundSay.textContent = words },
      decisionFor: item => this.ctx?.workspace?.board.decisionsFor(fiberOf(item.card))[item.id],
      onChoose: (item, option) => this.chooseInline(item, option),
      skepticFor: card => this.ctx?.workspace?.board.skepticFor(fiberOf(card)),
      onRunSkeptic: (card, force) => this.runSkeptic(card, force),
    })
    // What the human sends from here is answered at the stream's foot: a send returns the stream there, wherever it was being read.
    this.dock = this.ctx!.workspace!.console?.({ keepPlace: true, onSent: () => { if (this.streamView) { this.streamView.following = true; this.streamView.toFoot() } } }) ?? null
    if (this.dock) this.dock.el.hidden = true
    this.foundSay = el('p', 'ws-sr-only')
    this.foundSay.setAttribute('role', 'status')
    this.channelEl.append(this.head, this.streamView.el, this.foundSay, ...this.dock ? [this.dock.el] : [])
    return this.channelEl
  }
  /** Opens the console on the channel's chair, with the draft kept for that channel; a chair with no worker to run has none. Its pages stand in the channel's head, so the console names none. */
  private seatConsole(channel: Channel | undefined): void {
    const dock = this.dock
    if (!dock) return
    dock.el.hidden = !channel?.seat || !onDesk(channel.seat)
    if (!channel?.seat || dock.el.hidden) return
    const was = this.drafted
    if (was && was !== channel.key) this.drafts.set(was, dock.draft)
    dock.open(channel.seat)
    if (was !== channel.key) { dock.draft = this.drafts.get(channel.key) ?? ''; this.drafted = channel.key }
  }
  refresh(ctx: ViewContext): void {
    this.ctx = ctx
    ctx.workspace?.feeds.refresh()
    this.draw()
    void ctx.sends?.refresh().catch(() => {})
    void this.read()
  }
  private async read(ctx = this.ctx): Promise<void> {
    if (this.reading || !ctx) return
    this.reading = true
    const generation = this.generation
    const records = await getDaemonJson<{ dismissed: string[]; pinned?: Record<string, number>; order?: { keys: string[]; at: number } | null; reach_ms: number }>(`${ctx.shuttleBase}/api/v1/channels/dismissed`)
      .then(value => ({ ok: true as const, value }), () => ({ ok: false as const }))
    if (generation !== this.generation) return
    this.reading = false
    this.loaded = true
    if (records.ok) {
      this.dismissed = records.value.dismissed
      this.pending = this.pending.filter(key => !this.dismissed.includes(key))
      // A pin made here stands until the feed carries one as new.
      for (const [key, at] of Object.entries(records.value.pinned ?? {})) this.pinned.set(key, Math.max(at, this.pinned.get(key) ?? 0))
      for (const [key, at] of this.pinned) if (Date.now() - at > records.value.reach_ms) this.pinned.delete(key)
      // An order written here stands until the feed carries one as new.
      const order = records.value.order
      // A key no channel can have now is dropped, so the next write of the order leaves it out.
      if (order && order.at >= this.orderAt) { this.order = order.keys.filter(key => !bygone(key)); this.orderAt = order.at }
    }
    this.sourcesRead = records.ok
    this.draw()
    if (records.ok) this.keep()
    // Every channel in the rail reads its families, for what is new in it, and so does one whose line to the human stands, to learn whether it waits.
    const board = ctx.workspace!.board
    board.read(this.compose(ctx).filter(channel => channel.listed || channel.key === this.current || channel.members.some(card => board.waiting.has(fiberOf(card)))).flatMap(channel => channel.families))
  }
  /** Board waits less any open question just marked answered here, until the poll reflects it. */
  private waitsFor(waits: Waits): Waits {
    let filtered: Map<string, NonNullable<ReturnType<Waits['get']>>> | null = null
    const now = Date.now()
    for (const [uid, entry] of this.answering) {
      if (entry.phase !== 'done') continue
      if (now - entry.at > MOVED_MS) { this.answering.delete(uid); continue }
      const wait = waits.get(uid)
      const askMs = Date.parse(entry.askAt ?? '') || entry.at
      if (wait && (!wait.kind || wait.kind === 'asked') && wait.at <= askMs) {
        filtered ??= new Map(waits)
        filtered.delete(uid)
      }
    }
    return filtered ?? waits
  }
  /** The channels the board's cards make, with what the daemon keeps of their order, pins and hides. */
  private compose(ctx: ViewContext): Channel[] {
    const index = threadIndexFor(ctx.response), rawWaits = ctx.workspace!.board.waiting
    const waits = this.waitsFor(rawWaits), now = Date.now()
    // A channel written here, or a question just answered here, stands until the feed carries it.
    const patched = new Map<string, KanbanCard>()
    const patch = (card: KanbanCard): KanbanCard => {
      const uid = fiberOf(card)
      const cached = patched.get(uid)
      if (cached) return cached
      let next = card
      const move = this.moved.get(uid)
      if (move) {
        const want = move.to ?? undefined
        if ((next.shuttleChannel?.trim() || undefined) === want || now - move.at > MOVED_MS) this.moved.delete(uid)
        else next = { ...next, shuttleChannel: want }
      }
      const ans = this.answering.get(uid)
      if (ans?.phase === 'done') {
        const sameAsk = !!next.ask && next.ask.at === ans.askAt
        const staleWait = rawWaits.get(uid)
        const waitMatches = !!staleWait && (!staleWait.kind || staleWait.kind === 'asked') && staleWait.at <= (Date.parse(ans.askAt ?? '') || ans.at)
        if ((!sameAsk && !waitMatches) || now - ans.at > MOVED_MS) this.answering.delete(uid)
        else if (sameAsk) {
          const live = hasLiveWorker(next)
          const turn = next.turn === 'question' && !(live && next.runtimePhase === 'attention')
            ? (live ? (next.runtimePhase === 'working' ? 'working' : next.runtimePhase === 'waiting' ? 'idle' : 'no-signal') : 'none')
            : next.turn
          next = { ...next, ask: undefined, turn }
        }
      }
      return next === card ? card : patched.set(uid, next).get(uid)!
    }
    return composeChannels({
      cards: boardCards(ctx.response).map(patch), parentOf: card => { const parent = index.parentOf(card); return parent && patch(parent) },
      dismissed: [...this.dismissed, ...this.pending], pinned: this.pinned, waits, now,
      readLine: uid => ctx.workspace!.board.readLine(uid), reachMs: ctx.workspace!.board.reachMs,
    })
  }
  /** A channel's stream: what its families' records, its sent files and its threads' launches make of it. */
  private streamOf(channel: Channel): Entry[] { return composeStream(this.streamInput(channel)) }
  private streamInput(channel: Channel): StreamInput {
    const ctx = this.ctx!, workspace = ctx.workspace!
    return {
      channel, records: workspace.board.records(channel.families), files: ctx.sends?.files ?? [], waits: this.waitsFor(workspace.board.waiting),
      read: { channel: this.readUpTo(channel.key), line: uid => workspace.board.readLine(uid) },
      supersededBy: workspace.board.allSuperseded(),
      launches: card => workspace.feeds.marks(card)?.launches ?? [],
      now: Date.now(), reachMs: workspace.board.reachMs,
    }
  }
  /** Up to when a channel is read; one never read (new, or quiet for longer than the board keeps a mark) counts its last week. */
  private readUpTo(key: string): ReadMark {
    const board = this.ctx!.workspace!.board, mark = board.readUpTo(key)
    // Until the daemon has said what is read, nothing is told to be new.
    if (!board.knowsRead) return { here: Date.now() }
    return mark.here === undefined && mark.elsewhere === undefined ? { here: Date.now() - RECENT_MS } : mark
  }
  /** How many of the channel's lines the human has not read, on any device. */
  private unread(channel: Channel): number { return unreadIn(this.streamInput(channel)) }
  /** What stands wrong, until it is right: marks the daemon has not taken, or sources it could not read. */
  private sayTrouble(): void {
    const unsaved = this.ctx?.workspace?.board.unsaved ?? 0
    const trouble = unsaved ? `${unsaved === 1 ? 'A mark is' : `${unsaved} marks are`} not saved yet; trying again.`
      : this.sourcesRead ? '' : 'Some channel sources are unavailable — showing the last read.'
    if (trouble !== this.trouble) { this.trouble = trouble; this.status(trouble) }
  }
  private trouble: string | null = null
  /** The open channel was opened knowing what is read in it. */
  private knewRead = false
  private status(text: string): void { if (this.note) this.note.textContent = text }
  /** The order and the hides lapse with the board's reach, so while they stand they are written again. */
  private keep(): void {
    const now = Date.now()
    if (this.order.length && now - this.orderAt > KEEP_MS) void this.writeOrder(this.order)
    for (const channel of this.channels) if (channel.hidden && now - channel.hidden > KEEP_MS) void this.dismiss(channel, hideKey(channel.key, now))
  }

  /**
   * The rail's channels, what waits on the human first and then in the human's
   * order: while Jump to looks for something, every channel it matches, hidden
   * ones too; otherwise those listed and the one being read, unless it is hidden.
   */
  private get listed(): Channel[] {
    const rail = railOrder(this.channels, this.order)
    if (!this.query) return rail.filter(channel => channel.listed || (channel.key === this.current && !channel.hidden))
    // A channel's key, its name, its title and its members are all searchable.
    const needle = needleOf(this.query)
    return rail.filter(channel => channelMatches(channel, needle))
  }
  /** Filters the rail by what Jump to holds. */
  private filter(query: string): void {
    this.query = query.trim()
    if (this.jump && this.jump.value !== query) this.jump.value = query
    this.drawRail()
  }
  /** Enter in Jump to opens the first channel it found. */
  private openFirst(): void {
    const channel = this.listed[0]
    if (channel) { this.filter(''); this.open(channel.key, true) }
  }

  /** With a channel open, the bar's Find searches it in place, folding its stream to what matches; else it searches the whole board. */
  findScope(): FindScope | undefined {
    const channel = this.channel
    if (!channel || !this.layout?.isConnected) return undefined
    return {
      chip: `in #${channel.name}`,
      inPlace: { input: query => this.fold(query), step: by => this.stepFound(by), keep: () => this.keepFound(), clear: () => this.unfold() },
    }
  }
  /** Find picked a channel, or a line in one: it opens there once the channels are read, a hidden one brought back, the line marked. */
  show(target: { channel: string; item?: string }): void {
    this.wanted = target
    if (this.loaded && this.layout?.isConnected) this.draw()
  }
  private applyWanted(): void {
    const wanted = this.wanted
    if (!wanted || !this.channels.some(channel => channel.key === wanted.channel)) return
    this.wanted = null
    this.filter('')
    this.open(wanted.channel, true)
    if (!wanted.item || !this.streamView) return
    this.streamView.markedItem = wanted.item
    this.streamView.bring = true
    this.streamView.mark()
  }
  /** Folds the open channel's stream to what `query` finds; '' draws it whole. */
  private fold(query: string): void { this.streamView?.fold(query) }
  /** Draws the stream whole again, the match in hand kept in sight. */
  private unfold(): void { this.streamView?.unfold() }
  /** ↑ / ↓ in Find: the previous or next match comes into sight. */
  private stepFound(by: 1 | -1): void { this.streamView?.stepFound(by) }
  /** Enter in Find: the match in hand takes the keys, the stream still folded. */
  private keepFound(): void { this.streamView?.keepFound(this.channelEl) }
  private draw(): void {
    const ctx = this.ctx
    if (!ctx || !this.list || !this.loaded) return
    // Nothing redraws under the reader; coming back draws once and returns focus where the reader was opened from.
    if (ctx.workspace?.isActive) { this.depart(); return }
    const returning = this.away
    this.away = false
    this.channels = this.compose(ctx)
    this.sayTrouble()
    if (!this.knewRead && ctx.workspace!.board.knowsRead) {
      this.knewRead = true
      if (this.current) this.streamView?.reset(this.readUpTo(this.current))
    }
    this.applyWanted()
    if (!this.channels.some(channel => channel.key === this.current)) this.resume()
    this.drawRail()
    this.drawChannel()
    if (returning) { this.spent.rearm(); this.returnFocus() }
  }
  /** Opens the reader from the item named `from`, which takes the focus back when the reader closes. */
  private leaveFor(from: string | null, open: () => void): void {
    this.returnTo = from
    this.depart()
    open()
  }
  /** The reader covers the channel: the return is awaited. */
  private depart(): void {
    this.away = true
  }
  /** The item the reader was opened from, else the console. */
  private returnFocus(): void {
    const from = this.returnTo
    this.returnTo = null
    const item = from && this.layout?.querySelector<HTMLElement>(`[data-item="${CSS.escape(from)}"]`)
    if (item) item.focus({ preventScroll: true })
    else this.dock?.focus()
  }
  /**
   * Comes to a channel: its families are read, and its stream opens at what
   * this device has not yet had in sight. Choosing it (not stepping with j / k)
   * renews its pin and brings it back to the rail if it was hidden. It
   * marks nothing read: only what the stream shows is read.
   */
  private open(key: string | null, focus: boolean, deliberate = focus): void {
    if (key !== this.current) {
      const wasFolding = !!this.streamView?.folding
      this.streamView?.reset(key ? this.readUpTo(key) : undefined)
      this.current = key
      if (key) store(LAST, key)
      // Find searched the channel left: it is put away, its fold and its chip with it; an empty Find follows to the channel come to.
      if (wasFolding) this.ctx?.workspace?.clearFind()
      else this.ctx?.workspace?.followFind()
      const channel = this.channel
      if (channel) this.ctx?.workspace?.board.read(channel.families)
    }
    if (!focus) return
    if (key && deliberate) {
      if (this.streamView) this.streamView.markedItem = null
      this.renew(key)
      const channel = this.channels.find(each => each.key === key)
      if (channel?.hidden) void this.dismiss(channel, showKey(key, Date.now()))
    }
    if (isMobileViewport() || this.drawn) this.moveRail(true)
    this.drawRail(); this.drawChannel(); this.streamView?.mark()
    this.channelEl?.focus({ preventScroll: true })
  }
  /** With no channel to show, the one this device was last in, else the first listed; a phone shows its rail, with no channel behind it. */
  private resume(): void {
    const channel = this.current === null ? this.channels.find(each => each.key === stored(LAST)) : undefined
    this.open(isMobileViewport() ? null : channel?.key ?? this.listed[0]?.key ?? null, false)
  }
  private get channel(): Channel | undefined { return this.channels.find(channel => channel.key === this.current) }

  private drawRail(): void {
    const list = this.list!, rail = this.rail!, listed = this.listed
    rail.set(listed.map(channel => channel.key))
    // Nothing is rebuilt under an entry pressed or picked up; it is drawn once it lands.
    this.railStale = rail.moving
    if (rail.moving) return
    const unread = new Map(listed.map(channel => [channel.key, this.unread(channel)]))
    // A poll that changed nothing in the rail leaves it be.
    const sig = JSON.stringify([this.query, this.current, listed.map(channel => [channel.key, channel.name, channel.title, channel.misc, channel.waiting, !!channel.hidden, unread.get(channel.key), channel.owed, channel.asks, channel.open])])
    if (sig === this.sigs.rail) return
    this.sigs.rail = sig
    for (const unbind of this.railBindings) unbind()
    this.railBindings = []
    const items: HTMLLIElement[] = []
    for (const channel of listed) {
      const item = el('li', 'kbn-ch-rail-item')
      item.toggleAttribute('data-waiting', channel.waiting)
      const pick = button('kbn-ch-pick', '', () => { this.filter(''); this.open(channel.key, true) })
      pick.dataset.channel = channel.key
      pick.dataset.item = `channel:${channel.key}`
      pick.toggleAttribute('data-misc', channel.misc)
      pick.toggleAttribute('data-unread', !!unread.get(channel.key))
      pick.toggleAttribute('data-waiting', channel.waiting)
      pick.append(el('span', 'kbn-ch-pick-hash', '#'), el('span', 'kbn-ch-pick-name', channel.name))
      if (channel.hidden) pick.append(el('span', 'kbn-ch-pick-hidden', 'hidden'))
      // What is unread, counted apart: an ink ring, the lines that ask nothing; a gold disc, those that wait on the human. Read through with something still open, it has a mark and no number.
      const { owed, open } = channel, fresh = unread.get(channel.key)! - owed
      const said = [owed && `${owed} waiting on you`, fresh && `${fresh} new`, open && `${open} read and still open`].filter(Boolean).join(', ')
      if (fresh) pick.append(el('span', 'kbn-ch-pick-unread', String(fresh)))
      if (owed) pick.append(el('span', 'kbn-ch-pick-mark', String(owed)))
      if (open && !owed && !fresh) pick.append(el('span', 'kbn-ch-pick-open'))
      pick.title = said ? `${channel.title} — ${said}` : channel.title
      if (channel.key === this.current) pick.setAttribute('aria-current', 'true')
      pick.setAttribute('aria-haspopup', 'menu')
      item.append(pick)
      items.push(item)
      // What waits on the human stays on top, and Jump to's matches are not the rail's order.
      this.railBindings.push(rail.attach(pick, channel.key, channel.waiting || channel.misc || !!this.query))
    }
    if (this.query && !items.length) items.push(el('li', 'kbn-ch-hush kbn-ch-none', 'No channel matches.'))
    rebuildChildren(list, items)
  }
  private drawChannel(): void {
    if (!this.head || !this.streamView) return
    const channel = this.channel
    this.seatConsole(channel)
    this.layout?.toggleAttribute('data-channel', !!channel)
    if (!channel) {
      this.sigs = { ...this.sigs, head: '', stream: '' }
      this.head.replaceChildren(this.railToggle!.root, el('p', 'kbn-ch-empty', this.channels.length ? 'Choose a channel.' : 'No channels yet.'))
      this.streamView.clear()
      return
    }
    const now = Date.now(), whole = this.streamOf(channel), failed = channel.families.some(uid => this.ctx!.workspace!.board.failed(uid))
    const seat = channel.seat
    // The head and the stream are drawn apart, so what arrives leaves a focused page or an open menu in the head be;
    // the head waits while a list hangs from its pages, whose count follows the chair's files in place, unless the channel changed: then the list closes.
    const head = JSON.stringify([channel.key, channel.name, channel.title, seat && fiberOf(seat), seat?.modifiedAt])
    const listing = this.headKey === channel.key && !!this.pages?.el.querySelector('[aria-expanded="true"]')
    if (head !== this.sigs.head && !listing) {
      this.pages?.close()
      this.sigs.head = head
      this.headKey = channel.key
      const back = iconButton('kbn-ch-back', 'back', 'Channels', () => this.moveRail(false))
      const name = el('h3', 'kbn-ch-name')
      // With a chair, the name opens the chair's view, as a post's slug opens its thread's.
      const handle = seat ? button('kbn-ch-handle', channel.name, () => this.openLine(seat)) : el('span', 'kbn-ch-handle', channel.name)
      if (seat) handle.title = `Open ${seat.name}`
      name.append(handle)
      name.toggleAttribute('data-misc', channel.misc)
      name.title = channel.title
      this.pages = seat && docButtons(seat, { ...this.ctx!.workspace!.feeds, open: (card, doc) => this.leaveFor(null, () => this.ctx?.workspace?.openPage(card, doc)) })
      this.pages?.el.classList.add('kbn-ch-pages')
      const menu: IconButton = iconButton('kbn-ch-menu', 'actions', 'Channel menu', () => this.railMenu(channel.key, menu.button))
      menu.button.setAttribute('aria-haspopup', 'menu')
      this.head.replaceChildren(this.railToggle!.root, back.root, name, ...this.pages ? [this.pages.el] : [], menu.root)
    } else this.pages?.refresh()
    const workspace = this.ctx!.workspace!
    const index = threadIndexFor(this.ctx!.response)
    const waits = this.waitsFor(workspace.board.waiting)
    // Prune settled verdict guards once the feed no longer shows those cards as awaiting review.
    for (const [uid, phase] of this.verdicting) {
      if (phase !== 'done') continue
      const card = channel.everyone.find(each => fiberOf(each) === uid)
      if (!card || wantOf(card, waits)?.kind !== 'review') this.verdicting.delete(uid)
    }
    // Every thread in a channel is its chair's: a parent reaches to a sub-thread only below the chair.
    const parentOf = (card: KanbanCard): KanbanCard | undefined => { const parent = index.parentOf(card); return parent && (!seat || fiberOf(parent) !== fiberOf(seat)) ? parent : undefined }
    this.streamView.render({
      key: channel.key,
      label: `#${channel.name}`,
      whole,
      everyone: channel.everyone,
      running: runningIn(channel),
      waits,
      records: workspace.board.records(channel.families),
      launches: card => workspace.feeds.marks(card)?.launches ?? [],
      parentOf,
      ready: workspace.board.ready(channel.families),
      failed,
      now,
    })
    this.sigs.stream = this.streamView.sig
    retime(this.layout!, now)
  }
  /** A line, a station or a terminus opens its constitution's view, as an item does, and moves nothing else. */
  private openLine(card: KanbanCard, from: string | null = null): void {
    this.leaveFor(from, () => this.ctx?.workspace?.openFromDesk(card))
  }
  private async chooseInline(item: Item, option: BoardOption | 'challenge'): Promise<void> {
    const ctx = this.ctx
    if (!ctx) return
    if (option === 'challenge') {
      this.openLine(item.card, `item:${item.id}`)
      return
    }
    const uid = fiberOf(item.card), now = Date.now()
    try {
      await postDecisions(ctx.shuttleBase, {
        fiber_id: uid,
        origin: item.card.originId,
        decisions: [{ id: item.id, choice: option.id, label: option.label, kind: 'choice', ...(option.mode ? { mode: option.mode } : {}), ...(option.default ? { default: true } : {}) }],
        deliver: true,
        clear_ask: true,
      })
      ctx.workspace?.board.applyDecisions(uid, [{ id: item.id, choice: option.id, label: option.label, kind: 'choice', mode: option.mode, delivered: true, at: now }])
      showToast(`Sent “${option.label}” to ${slug(item.card)}.`, 'success')
      ctx.requestRefresh()
    } catch (error) {
      this.status(`Could not record choice on ${slug(item.card)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  private async runSkeptic(card: KanbanCard, force = false): Promise<void> {
    const ctx = this.ctx
    if (!ctx) return
    const uid = fiberOf(card)
    try {
      const verdict = await requestSkeptic(ctx.shuttleBase, { fiber_id: uid, origin: card.originId, ...(force ? { force: true } : {}) })
      ctx.workspace?.board.applySkeptic(uid, verdict)
      showToast(`Skeptic (${verdict.verdict}) recorded for ${slug(card)}.`, 'success')
    } catch (error) {
      this.status(`Skeptic failed on ${slug(card)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** Puts one waiting non-question line down ({@link markRead}). */
  private markLineRead(card: KanbanCard): void { this.markRead([], [card], `Marked ${slug(card)}'s line read.`) }
  /**
   * Marks an unanswered question as answered through its owner (`ask-clear`),
   * leaving the question in the stream as calm history.
   */
  private async answerQuestion(item: Item, done: HTMLButtonElement): Promise<void> {
    const ctx = this.ctx, { card } = item, uid = fiberOf(card)
    if (!ctx || this.answering.get(uid)?.phase === 'flight') return
    const generation = this.generation
    const askAt = card.ask?.at
    if (!card.ask?.text?.trim()) {
      const undo = ctx.workspace?.board.clear(uid)
      showToast(`Marked ${slug(card)}'s question answered.`, 'success', undo ? CLEAR_UNDO_MS : undefined, undo)
      this.draw()
      return
    }
    this.answering.set(uid, { phase: 'flight', askAt, at: Date.now() })
    done.disabled = true
    try {
      await withdrawQuestion(ctx.shuttleBase, card, 'Mark answered failed')
    } catch (error) {
      if (generation !== this.generation) return
      this.answering.delete(uid)
      done.disabled = false
      this.status(`Could not mark ${slug(card)}'s question answered: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (generation !== this.generation) return
    this.answering.set(uid, { phase: 'done', askAt, at: Date.now() })
    showToast(`Marked ${slug(card)}'s question answered.`)
    this.draw()
    const channel = this.channels.find(each => each.everyone.some(member => fiberOf(member) === uid))
    if (channel) ctx.workspace?.board.read(channel.families)
    ctx.requestRefresh()
  }
  /**
   * Gives a close for review its verdict, `tempered` or `composted`, through
   * its owner (`/transition`), asking first when that would stop a live
   * worker. The close stays in the stream, no longer waiting.
   */
  private async verdict(item: Item, target: 'tempered' | 'composted', done: HTMLButtonElement): Promise<void> {
    const ctx = this.ctx, uid = fiberOf(item.card)
    if (!ctx || this.verdicting.has(uid)) return
    const generation = this.generation
    const { card } = item, word = target === 'tempered' ? 'Temper' : 'Discard'
    const buttons = [...done.closest('.kbn-ch-actions')?.querySelectorAll<HTMLButtonElement>('.kbn-ch-verdict') ?? [done]]
    const enable = (): void => { for (const node of buttons) node.disabled = false }
    this.verdicting.set(uid, 'flight')
    for (const node of buttons) node.disabled = true
    const question = workerStopQuestion(card, target)
    if (question !== null) {
      const dialog = this.confirming = confirmDialog(question, word)
      const confirmed = await dialog.answer
      if (this.confirming === dialog) this.confirming = null
      if (generation !== this.generation) return
      if (!confirmed) { this.verdicting.delete(uid); enable(); return }
    }
    try {
      await writeVerdict(ctx.shuttleBase, card, target, `${word} failed`)
    } catch (error) {
      if (generation !== this.generation) return
      this.verdicting.delete(uid)
      enable()
      this.status(`${word} failed on ${slug(card)}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (generation !== this.generation) return
    this.verdicting.set(uid, 'done')
    showToast(`${target === 'tempered' ? 'Tempered' : 'Discarded'} ${slug(card)}.`)
    ctx.requestRefresh()
  }
  /** What the open channel's stream has shown, at rest: its seen mark moves up to it, and its files are read. A glimpse while the rail moves reads nothing. */
  private seen({ upTo, files }: { upTo: number; files: Array<{ key: string; at: number }> }): void {
    const key = this.current
    if (!key || this.motion.active || (isMobileViewport() && this.phoneRail)) return
    this.ctx?.workspace?.board.readChannel(key, upTo, true)
    markSeen(files)
  }
  /** The sent files of a channel's constitutions, each as it stands, and whether it is unread. */
  private sendsOf(channel: Channel): Array<{ key: string; at: number; unread: boolean }> {
    const feeds = this.ctx?.workspace?.feeds
    return feeds ? channel.everyone.flatMap(card => feeds.files(card)) : []
  }
  /** Whether marking a channel read would change anything: a non-question line or a file in it is unread. */
  private markable(channel: Channel): boolean {
    return this.unread(channel) > channel.asks || this.sendsOf(channel).some(file => file.unread)
  }
  /**
   * Reads `channels` through, and puts down non-question waits in them and with
   * `cards`, on every device: nothing of those counts again, and only a line
   * not shown here yet can. Unanswered questions stay loud until answered.
   * Nothing is decided: a close stays unjudged, here and on the Desk, which the
   * toast counts. Its undo brings back what waited.
   */
  private markRead(channels: readonly Channel[], cards: readonly KanbanCard[], said: string, remainingAsks?: number): void {
    const board = this.ctx?.workspace?.board
    if (!board) return
    // Each channel is read up to its newest line as this page holds it, never up to now: a line on its way here stays new.
    for (const channel of channels) {
      const newest = this.streamOf(channel).reduce((max, entry) => entry.kind === 'station' ? max : Math.max(max, entry.arrived), 0)
      if (newest) board.readChannel(channel.key, newest)
      markSeen(this.sendsOf(channel).map(({ key, at }) => ({ key, at })))
      if (channel.key === this.current) this.streamView?.clearNewDivider()
    }
    const waits = this.waitsFor(board.waiting)
    const wants = [...channels.flatMap(channel => channel.members), ...cards]
      .flatMap(card => { const want = wantOf(card, waits); return want && want.kind !== 'ask' ? [{ card, want }] : [] })
      .filter(({ card, want }) => unreadWant(want, wantReach(card, want, waits), board.readLine(fiberOf(card)), Date.now() - board.reachMs))
    const open = wants.filter(({ want }) => want.kind !== 'post').length
    const asks = remainingAsks ?? channels.reduce((sum, channel) => sum + channel.asks, 0)
    const undo = wants.length ? board.putDown(wants.map(({ card, want }) => ({ uid: fiberOf(card), at: wantReach(card, want, waits), post: want.kind === 'post' }))) : undefined
    const notes = [
      open ? `${open === 1 ? (wants.length === 1 ? 'It is' : '1 is') : `${open} are`} still open on the Desk.` : '',
      asks ? `${asks === 1 ? '1 unanswered question stays' : `${asks} unanswered questions stay`} loud.` : '',
    ].filter(Boolean)
    showToast(said + (notes.length ? ` ${notes.join(' ')}` : ''), 'success', undo ? CLEAR_UNDO_MS : undefined, undo)
    this.draw()
    if (channels.some(channel => channel.key === this.current && channel.asks > 0)) this.streamView?.toFoot()
  }
  /** Marks a channel read ({@link markRead}); if only unanswered questions remain, brings them into view. */
  private markChannelRead(channel: Channel): void {
    const clearDivider = channel.key === this.current && !!this.streamView?.hasNewDivider
    if (this.markable(channel) || clearDivider) { this.markRead([channel], [], `Marked #${channel.name} read.`); return }
    if (channel.asks > 0) {
      if (channel.key === this.current) this.streamView?.toFoot()
      showToast(`#${channel.name} has ${channel.asks === 1 ? '1 unanswered question' : `${channel.asks} unanswered questions`} — click Answered to clear.`, 'warning')
    }
  }
  /** Marks every markable channel read ({@link markRead}), under one undo. */
  private markAllChannelsRead(): void {
    const targets = this.channels.filter(each => this.markable(each))
    const asks = this.channels.reduce((sum, each) => sum + each.asks, 0)
    if (targets.length) { this.markRead(targets, [], 'Marked all channels read.', asks); return }
    if (asks > 0) {
      if (this.channel?.asks) this.streamView?.toFoot()
      showToast(`${asks === 1 ? '1 unanswered question stays' : `${asks} unanswered questions stay`} loud — click Answered to clear.`, 'warning')
    }
  }

  /** Writes a channel's unpin, hide or show, counting at once here; a write that fails is taken back and said. */
  private async dismiss(channel: Channel, key: string): Promise<void> {
    const ctx = this.ctx
    if (!ctx) return
    if (key.startsWith('pin:')) this.pinned.delete(channel.key)
    this.pending.push(key)
    this.draw()
    try {
      await postDaemonJson(ctx.shuttleBase, '/api/v1/channels/dismiss', { key, ...channel.seat ? { fiber: fiberOf(channel.seat) } : {} })
    } catch {
      this.pending = this.pending.filter(item => item !== key)
      this.draw()
      const done = ({ pin: 'unpinned', hide: 'hidden', show: 'brought back' } as Record<string, string>)[key.split(':')[0]]
      this.status(`${channel.name} could not be ${done}; it is as it was.`)
    }
  }
  /** A rail entry's menu: hide or bring back, pin or unpin, move to the bottom. */
  private railMenu(key: string, pick: HTMLElement, point?: { x: number; y: number }): void {
    const channel = this.channels.find(each => each.key === key)
    if (!channel) return
    const now = Date.now()
    openActionMenu(pick, [
      ...this.markable(channel) ? [{ label: 'Mark as read', run: () => { this.markChannelRead(channel) } }] : [],
      ...this.channels.some(each => this.markable(each)) ? [{ label: 'Mark all read', run: () => this.markAllChannelsRead() }] : [],
      channel.hidden
        ? { label: 'Unhide', run: () => { void this.dismiss(channel, showKey(key, now)) } }
        : { label: 'Hide', run: () => { void this.dismiss(channel, hideKey(key, now)); announce(`${channel.name} hidden; Jump to finds it.`) } },
      ...channel.misc ? [] : [
        channel.pinned
          ? { label: 'Unpin', run: () => { void this.dismiss(channel, unpinKey(key, now)) } }
          : { label: 'Pin', run: () => { void this.pin(channel); this.draw() } },
        { label: 'Move to bottom', run: () => { void this.writeOrder([...this.arrangement().filter(each => each !== key), key]) } },
      ],
      ...channel.families.length && [...channel.heads].some(ours) ? [{ label: 'Move a thread to another channel…', run: () => { this.familyMenu(channel, pick, point) } }] : [],
      ...channel.misc || !channel.declarers.some(ours) ? [] : [{ label: `Archive #${channel.name}: its threads go to #misc`, run: () => { void this.archive(channel) } }],
    ], channel.name, point)
  }
  /** The heads a channel holds (each member whose orchestrator speaks elsewhere), each as its row, to choose one to move. */
  private familyMenu(channel: Channel, anchor: HTMLElement, point?: { x: number; y: number }): void {
    const waits = this.ctx!.workspace!.board.waiting, now = Date.now()
    openActionMenu(anchor, ranked([...channel.heads].filter(ours), waits).map(card => ({
      label: card.name, content: threadRow(card, { waits, now }), run: () => { this.moveFamily(card, channel) },
    })), `Move a thread from #${channel.name}`, point)
  }
  /** A card's channel as this view shows it: what it declares, with what was written here and not yet carried by the feed. */
  private declared(card: KanbanCard): string | null {
    const move = this.moved.get(fiberOf(card))
    return move ? move.to : card.shuttleChannel?.trim() || null
  }
  /**
   * Asks where a head and the threads under it go, and writes its channel
   * there. To #misc it clears its own channel, or writes `misc` when the
   * constitution above it (its orchestrator, else what it is filed under)
   * would still give it one.
   */
  private moveFamily(head: KanbanCard, here: Channel): void {
    const choices = this.channels.filter(channel => !channel.misc).map(channel => ({ name: channel.name, spelling: channel.spelling }))
    const cards = boardCards(this.ctx!.response), index = threadIndexFor(this.ctx!.response)
    const filed = (id: string): KanbanCard | undefined => id.includes('/') ? cards.find(card => card.id === id.slice(0, id.lastIndexOf('/'))) ?? filed(id.slice(0, id.lastIndexOf('/'))) : undefined
    const above = index.parentOf(head) ?? filed(head.id)
    const inherits = !!above && !this.channels.find(channel => channel.everyone.some(each => fiberOf(each) === fiberOf(above)))?.misc
    channelPicker(`${slug(head)} and its threads`, here.name, choices, spelling => {
      const to = spelling ?? (inherits ? MISC : null)
      void this.writeChannels([{ card: head, to, was: this.declared(head) }], `${slug(head)} moved to #${spelling === null ? MISC : spelling.trim().toLowerCase().replace(/ /g, '-')}.`)
    })
  }
  /** Archives a channel: every constitution that names it, closed ones too, names none; nothing is tempered. */
  private async archive(channel: Channel): Promise<void> {
    await this.writeChannels(channel.declarers.filter(ours).map(card => ({ card, to: null, was: this.declared(card) })),
      `#${channel.name} archived: its threads speak in #misc, or in a channel above them.`)
  }
  /**
   * Writes each card's channel through its owner (`/lifecycle` channel), all
   * shown here at once, with an undo for a few seconds that writes back what
   * each had. A refused write takes back what it would have changed and says so.
   */
  private async writeChannels(moves: ReadonlyArray<{ card: KanbanCard; to: string | null; was: string | null }>, said: string): Promise<void> {
    const ctx = this.ctx
    if (!ctx || !moves.length) return
    const run = async (to: (each: (typeof moves)[number]) => string | null, failed: string): Promise<void> => {
      const entries = moves.map(each => { const entry = { to: to(each), at: Date.now() }; this.moved.set(fiberOf(each.card), entry); return entry })
      this.draw()
      const done = await fewAtATime(moves, CLEAR_WRITES, async each => {
        const entry = entries[moves.indexOf(each)]
        try {
          await postDaemonJson(ctx.shuttleBase, '/api/v1/lifecycle', { action: 'channel', fiber: each.card.id, origin: each.card.originId, channel: entry.to }, 'Move failed')
          return true
        } catch {
          // A later write of the same card stands.
          if (this.moved.get(fiberOf(each.card)) === entry) this.moved.delete(fiberOf(each.card))
          return false
        }
      })
      this.draw()
      ctx.requestRefresh()
      if (!done.every(Boolean)) this.status(failed)
    }
    const doing = run(each => each.to, `Some channels could not be written; those stay as they were.`)
    showToast(said, 'success', CLEAR_UNDO_MS, () => { void doing.then(() => run(each => each.was, `Some channels could not be written back.`)) })
    await doing
  }
  /** Every channel's key in the human's order. */
  private arrangement(): string[] { return arranged(this.channels.filter(channel => !channel.misc), this.order).map(channel => channel.key) }
  /** A move landed in the rail: the channels it shows that do not wait take the order they were dropped in. */
  private reorder(keys: string[]): void {
    const waiting = new Set(this.channels.filter(channel => channel.waiting || channel.misc).map(channel => channel.key))
    void this.writeOrder(reordered(this.arrangement(), keys.filter(key => !waiting.has(key))))
  }
  /** Keeps the human's order here at once and across the fleet once the daemon has it. */
  private async writeOrder(keys: string[]): Promise<void> {
    const ctx = this.ctx
    if (!ctx) return
    this.order = keys
    this.orderAt = Date.now()
    this.drawRail()
    try {
      await postDaemonJson(ctx.shuttleBase, '/api/v1/channels/order', { keys }, 'Order failed')
    } catch (error) {
      this.status(`The channels' order is kept here only: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** Pins a channel across the fleet; use renews it, and it lapses with the board's reach. */
  private async pin(channel: Channel): Promise<void> {
    const ctx = this.ctx
    if (!ctx) return
    this.pinned.set(channel.key, Date.now())
    try {
      await postDaemonJson(ctx.shuttleBase, '/api/v1/channels/pin', { key: channel.key, ...channel.seat ? { fiber: fiberOf(channel.seat) } : {} }, 'Pin failed')
    } catch (error) {
      this.status(`${channel.name} is pinned here only: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  private renew(key: string): void {
    const channel = this.channels.find(each => each.key === key)
    if (channel?.pinned && Date.now() - (this.pinned.get(key) ?? 0) > RENEW_MS) void this.pin(channel)
  }

  /** Whether the rail is a drawer: the view is narrow, not a phone's. */
  private get drawn(): boolean { return !!this.layout?.hasAttribute('data-drawer') }
  /** The rail is drawn in over the stream. */
  private overDrawer(): boolean { return this.drawn && (this.drawer || this.motion.active) }
  private railShown(): boolean { return isMobileViewport() ? this.phoneRail : this.drawn ? this.drawer : !this.railHidden }
  /**
   * Hides or shows the rail: remembered on this device where it is a column;
   * a drawer in a narrow view, put away by default; on a phone, the rail is the
   * screen before a channel.
   */
  private setRail(hidden: boolean): void {
    if (isMobileViewport()) {
      this.phoneRail = !hidden
      // The rail is the phone's screen: none stands behind it, unseen.
      if (!hidden && this.current) { this.open(null, false); this.drawRail(); this.drawChannel() }
    } else if (this.drawn) this.drawer = !hidden
    else {
      if (hidden === this.railHidden) return
      this.railHidden = hidden
      store(RAIL, hidden ? '1' : '0')
    }
    this.showRail()
  }
  private showRail(): void {
    const shown = this.railShown()
    if (!this.motion.active) this.motion.p = shown ? 1 : 0
    this.layout?.toggleAttribute('data-rail-hidden', !shown)
    if (!this.railToggle) return
    this.railToggle.name(shown ? 'Hide channels' : 'Show channels')
    this.railToggle.button.setAttribute('aria-expanded', String(shown))
  }
  /** Carries the rail in or away, from wherever it stands. */
  private moveRail(hidden: boolean): void {
    if (!this.motion.active && this.railShown() === !hidden) return
    this.motion.go(!hidden)
  }
  /** Whether the rail could be put away: a channel stands behind it, or on a phone, the one last read. */
  private canLeaveRail(): boolean {
    return !!this.channel || (isMobileViewport() && this.channels.some(channel => channel.key === stored(LAST)))
  }
  /** The rail is laid out to move over the stream, or with it; a phone's rail leaving bares the channel last read. */
  private beginMotion(): number {
    const layout = this.layout!
    layout.setAttribute('data-rail-moving', '')
    if (isMobileViewport() && this.phoneRail && !this.current) {
      const last = stored(LAST)
      if (last && this.channels.some(channel => channel.key === last)) { this.open(last, false); this.drawChannel() }
    }
    this.motionWidth = layout.querySelector('.kbn-ch-rail')?.getBoundingClientRect().width ?? 0
    return this.motionWidth
  }
  /** Draws the rail `p` of the way in: over the stream where it is a drawer or a phone's screen, else pushing the stream aside. */
  private renderMotion(p: number): void {
    const layout = this.layout, width = this.motionWidth
    if (!layout) return
    const over = isMobileViewport() || this.drawn
    layout.style.setProperty('--kbn-ch-rail-x', `${(p - 1) * (width + (over ? SHADOW_PX : 0))}px`)
    layout.style.setProperty('--kbn-ch-stream-x', `${over ? 0 : (p - (this.railShown() ? 1 : 0)) * width}px`)
  }
  /**
   * Sideways gestures anywhere in Channels, the reader over it included: on
   * the stream the rail follows a finger or a two-finger trackpad swipe,
   * rightward in, leftward away, and settles by where it stands and how fast
   * it went when let go. Over the reader a rightward swipe leaves it, however
   * deep, for the channel's stream, and that is all it does: the next swipe
   * brings the rail. Content that scrolls sideways keeps its gesture; travel
   * along the stream is the stream's.
   */
  private gestures(root: HTMLElement): () => void {
    const reading = (): boolean => !!this.ctx?.workspace?.isActive
    const onSurface = (target: EventTarget | null): boolean => !reading() && !!(target as Element | null)?.closest?.('.kbn-ch, .kbn-ch-rail')
    // The reader recognises touches itself, in its frames too, and offers them here; a trackpad's are read here.
    const onReader = (target: EventTarget | null): boolean => reading() && !!(target as Element | null)?.closest?.('.ws-reader')
    const motion = this.motion, axis = new WheelAxis()
    // A gesture is taken only toward somewhere the rail can go, unless it is already moving.
    const toward = (px: number): boolean => !this.rail?.moving && (motion.active || (px > 0 ? !this.railShown() : this.railShown() && this.canLeaveRail()))
    let touch: { x: number; y: number; taken: boolean | null; on: EventTarget } | null = null
    // A touch is followed on the node it began on: a redraw that takes that node out of the page (the rail's entries, as a peek bares
    // a channel) would otherwise strand its moves and its lift, which no longer reach the page.
    const follow = (on: EventTarget, listen: boolean): void => {
      for (const [type, handle] of [['touchmove', move], ['touchend', up], ['touchcancel', up]] as const) {
        if (listen) on.addEventListener(type, handle as EventListener, { passive: true })
        else on.removeEventListener(type, handle as EventListener)
      }
    }
    const down = (event: TouchEvent): void => {
      // A second finger ends the drag where it stands.
      if (touch?.taken) motion.release()
      if (touch) follow(touch.on, false)
      const point = event.touches[0]
      touch = event.touches.length === 1 && point && event.target && onSurface(event.target) ? { x: point.clientX, y: point.clientY, taken: null, on: event.target } : null
      if (touch) follow(touch.on, true)
    }
    function move(event: TouchEvent): void {
      const point = event.touches[0]
      if (!touch || !point || touch.taken === false) return
      const dx = point.clientX - touch.x, dy = point.clientY - touch.y
      if (touch.taken === null) {
        if (Math.hypot(dx, dy) < 1.5 * SLOP_PX) return
        touch.taken = Math.abs(dx) > Math.abs(dy) && !scrollsSideways(event.target as Element, root, -dx) && toward(dx)
        if (!touch.taken) return
      }
      touch.x = point.clientX; touch.y = point.clientY
      motion.drag(dx, event.timeStamp)
    }
    function up(): void {
      if (touch?.taken) motion.release()
      if (touch) follow(touch.on, false)
      touch = null
    }
    // A trackpad swipe that left the reader is spent: the rest of it moves nothing (railMotion.ts).
    let idle = 0
    const spent = this.spent
    spent.clear()
    let away = 0, awayAt = -Infinity
    const wheel = (event: WheelEvent): void => {
      const over = onReader(event.target)
      if (!over && !onSurface(event.target)) return
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? root.clientWidth : 1
      const dx = event.deltaX * unit, dy = event.deltaY * unit, sideways = Math.abs(dx) > Math.abs(dy)
      if (sideways && !axis.holding && scrollsSideways(event.target as Element, document.body, dx)) return
      const px = axis.feed(dx, dy, event.timeStamp)
      // Taking the gesture keeps the browser from going back a page.
      if (sideways || px !== null) event.preventDefault()
      if (px === null) { away = 0; return }
      if (spent.feed(Math.abs(px), event.timeStamp)) return
      if (over) {
        // Leaving the reader takes a swipe's travel within one burst, never the sideways drift of a scroll down the page.
        if (event.timeStamp - awayAt > WHEEL_IDLE_MS) away = 0
        awayAt = event.timeStamp
        away += px
        if (away <= -LEAVE_PX) { away = 0; spent.begin(event.timeStamp, true); this.ctx?.workspace?.returnToOrigin() }
        return
      }
      if (!toward(-px)) return
      motion.drag(-px, event.timeStamp)
      clearTimeout(idle)
      // A trackpad says nothing when the fingers lift; the rail lets go once its events pause.
      idle = window.setTimeout(() => motion.release(), WHEEL_IDLE_MS)
    }
    // A touch the reader recognised, moving rightward, leaves it for the channel's stream; the rest of that finger moves nothing.
    const readerSwipe = (signal: SwipeSignal): boolean => {
      if (signal.phase !== 'move' || signal.dx <= 0 || this.rail?.moving) return false
      this.ctx?.workspace?.returnToOrigin()
      return true
    }
    if (this.ctx?.workspace) this.ctx.workspace.swipeBeneath = readerSwipe
    // A framed page's wheel, which the browser would take as back, comes to the wheel handler here as the reader's.
    takeSidewaysWheel(true)
    // Touch events, not pointer events: the browser cancels a pointer it starts panning, but a touch still ends.
    root.addEventListener('touchstart', down, { passive: true })
    document.addEventListener('wheel', wheel, { passive: false })
    return () => {
      clearTimeout(idle)
      spent.clear()
      motion.rest(this.railShown())
      root.removeEventListener('touchstart', down)
      if (touch) follow(touch.on, false)
      document.removeEventListener('wheel', wheel)
      if (this.ctx?.workspace?.swipeBeneath === readerSwipe) this.ctx.workspace.swipeBeneath = null
      takeSidewaysWheel(false)
    }
  }

  /** Opens a fiber's page, or one of its documents, from the item named `from`. */
  private openPage(from: string, card: KanbanCard, key?: string): void {
    this.leaveFor(from, () => this.ctx?.workspace?.openPage(card, key))
  }
  /** j / k page through the rail's channels. */
  private step(by: number): void {
    const listed = this.listed
    if (!listed.length) return
    const at = listed.findIndex(channel => channel.key === this.current)
    this.open(listed[Math.max(0, Math.min(listed.length - 1, at + by))].key, true, false)
  }

  keydown(event: KeyboardEvent): boolean {
    // An entry picked up in the rail owns the keys until it lands.
    if (this.rail?.moving) return true
    if (event.metaKey || event.ctrlKey || event.altKey) return false
    const active = document.activeElement as HTMLElement | null
    const replying = !!active?.closest('.ws-dock')
    if (event.key === 'Escape' && (replying || active === this.jump)) { this.channelEl?.focus({ preventScroll: true }); return true }
    if (keystrokeIsSpokenFor()) return false
    // Escape in a folded stream puts Find away, which draws the stream whole about the match in hand.
    if (event.key === 'Escape' && this.streamView?.folding) { this.ctx?.workspace?.clearFind(); return true }
    // t opens the tapestry of the post in focus in the reader.
    const post = event.key === 't' ? active?.closest<HTMLElement>('.kbn-ch-item')?.querySelector<HTMLElement>('[data-item]')?.dataset.item : undefined
    if (post) { void this.streamView?.openTapestry(post); return true }
    // c opens the conversation of the channel's chair, as c does in its view; misc has no chair to speak to.
    if (event.key === 'c' && this.channel?.seat) { this.ctx?.workspace?.dock.openConversation(this.channel.seat); return true }
    if (event.key === 'Escape' && this.overDrawer()) { this.moveRail(true); return true }
    // Shift-Escape marks every channel read; Escape, the one open.
    if (event.key === 'Escape' && event.shiftKey) { this.markAllChannelsRead(); return true }
    if (event.key === 'Escape' && this.channel) { this.markChannelRead(this.channel); return true }
    if (event.key === 'j') { this.step(1); return true }
    if (event.key === 'k') { this.step(-1); return true }
    if (event.key === '[') { this.moveRail(this.railShown()); return true }
    if (event.key === 'Enter' && !active?.closest('button, a, input') && this.channel) { this.dock?.focus(); return true }
    // e settles the waiting line in focus, as its ✓ or Answered button does.
    const check = event.key === 'e' ? active?.closest('.kbn-ch-item')?.querySelector<HTMLButtonElement>(':is(.kbn-ch-clear, .kbn-ch-answer):not(:disabled)') : null
    if (check) { check.click(); return true }
    return false
  }
  unmount(): void {
    // A document still being read from its owner does not open once Channels is left.
    this.ctx?.workspace?.library.cancelOpen()
    if (this.dock && this.drafted) this.drafts.set(this.drafted, this.dock.draft)
    this.query = ''
    this.confirming?.close(); this.confirming = null
    this.verdicting.clear()
    this.answering.clear()
    this.streamView?.dispose(); this.streamView = null
    this.generation++
    for (const stop of this.unsubscribe) stop()
    this.unsubscribe = []
    this.stopGestures?.(); this.stopGestures = undefined
    this.width?.disconnect(); this.width = null
    this.consoleSize?.disconnect(); this.consoleSize = null
    for (const unbind of this.railBindings) unbind()
    this.railBindings = []
    this.rail?.destroy(); this.rail = null
    this.reading = false
    this.ctx = null
    this.layout = this.channelEl = this.head = this.note = null
    this.list = null; this.jump = null; this.foundSay = null; this.railToggle = null
    this.dock?.reset(); this.dock = null
    this.drafted = null
    this.sigs = { rail: '', head: '', stream: '' }
  }
}

registerView(new ChannelsView())
