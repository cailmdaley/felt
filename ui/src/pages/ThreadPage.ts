import { bindAvoidKeyboard } from '@ui-sdk/core'
import { composeStream, fiberOf, runningIn, type Channel, type Item } from '../board/channels.js'
import { clockTime } from '../sdk/civilDay.js'
import { attachConversationPicker } from '../board/conversationMenu.js'
import { conversationDestinations, conversationDevice, CONVERSATION_OPENING_CHANGED, linkDestination, type WorkerOpener } from '../board/conversationOpening.js'
import { postDaemonJson } from '../board/daemonApi.js'
import type { MapFile } from '../board/family/model.js'
import { buildFileViewer, disposeFileViewer, resumeFileViewer, suspendFileViewer } from '../board/FileViewerPanel.js'
import { fileTabUrl } from '../board/documentResources.js'
import { HumanMessageIds, repeatNotice } from '../board/humanMessageId.js'
import { dispatchFailureMessage, isAgentCard, postForceDispatch, type DispatchFailureBody } from '../board/KanbanModalShared.js'
import { hasLiveWorker, type KanbanCard } from '../board/KanbanTypes.js'
import type { CompositeEntry } from '../board/KanbanComposite.js'
import { lastSaid } from '../board/said.js'
import { workerOpener } from '../board/sessionHistory.js'
import { slug } from '../board/threadOutline.js'
import { basename, fileBytesUrl, renderMarkdown } from '../board/utils.js'
import { ChannelStream, withdraws } from '../board/views/ChannelStream.js'
import { Voice } from '../board/voice.js'
import { cardNamed } from '../board/threads.js'
import { createWorkerStarter } from '../board/workerStart.js'
import { parseRoute } from '../board/workspace/boardRoute.js'
import { FRAME_STEPS, LANDING_MS, onFramePopped } from '../board/workspace/DocumentBridge.js'
import { changeReviewTarget } from '../board/workspace/changeReviewTarget.js'
import { markSeen, unseenSince } from '../board/workspace/DocumentSeen.js'
import { changeKey, docKey, fiberKey, isExternalHref, linkedFile, parseDocKey, type DocKey } from '../board/workspace/documents.js'
import type { FiberActs } from '../board/workspace/Dock.js'
import { FamilyPage, type ViewFeeds } from '../board/workspace/FamilyPage.js'
import { readFiber } from '../board/workspace/fiberSource.js'
import { headerIcon } from '../board/workspace/headerIcon.js'
import { leadVerb, lifecycleVerbsFor, verbSpec } from '../board/workspace/lifecycleVerbs.js'
import { Leads } from '../board/workspace/leads.js'
import { ListenControl } from '../board/workspace/ListenControl.js'
import { fetchTranscriptUsage, paintUsage, warmUntil, type TranscriptUsage } from '../board/workspace/transcriptUsage.js'
import { VoiceStrip, voiceLine } from '../board/workspace/voiceStrip.js'
import { WorkerActions, type StartWorker } from '../board/workspace/workerActions.js'
import '../board/workspace/dock.css'
import { isMobileViewport } from '../board/mobile.js'
import type { PageFeed } from './feed.js'
import { consoleLabel, consoleRoute, openConsole } from './console.js'
import { openFiber, openedFrom } from './openFiber.js'
import { PageActions, pageActLabel, pageActsFor } from './pageActions.js'
import { openFloating } from './floating.js'
import { pageHref, threadHref, type PageRoute } from './route.js'
import { ThreadSettings } from './ThreadSettings.js'

export interface ThreadPageOptions {
  base: string
  /** Names the fiber the page shows. */
  route: PageRoute
  /** Opens another page in this one: a browser tab's navigation. */
  navigate(href: string): void
  /** The voice the page's dock follows, shared by every thread page the document shows. */
  voice: PageVoice
}

/** A document's one {@link Voice}, mounted when a thread's dock first asks for it: one poll and one stream however many threads the document shows. */
export class PageVoice {
  private voice: Voice | null = null
  private readonly base: string
  constructor(base: string) { this.base = base }
  get(): Voice {
    if (!this.voice) { this.voice = new Voice(this.base); this.voice.mount() }
    return this.voice
  }
  dispose(): void { this.voice?.dispose() }
}

export type ThreadMode = 'posts' | 'files' | 'changes'

/** How long the page must be untouched before a new `show` file auto-advances. */
export const AUTO_ADVANCE_IDLE_MS = 60_000

/** Minimum cadence between transcript usage refreshes, matching the page feed. */
const USAGE_REFRESH_MS = 15_000

const INTERACTION_EVENTS = ['pointerdown', 'keydown', 'wheel', 'scroll'] as const

const owned = (card: KanbanCard): { uid: string; host: string } => ({ uid: card.uid ?? card.id, host: card.originId })

const archived = (card: KanbanCard): boolean => card.column === 'tempered' || card.column === 'composted'

const isChangeFile = (path: string): boolean => /\.change\.json$/i.test(path)

const canBakeChanges = (card: KanbanCard): boolean => Boolean(card.shuttleProjectDir || card.shuttleChangePRs?.length)

const fiberPath = (card: KanbanCard): string => {
  if (card.fiberDir) return `${card.fiberDir}/${card.path.endsWith('.md') ? card.path.split('/').at(-1) : `${card.id.split('/').at(-1)}.md`}`
  return card.path.startsWith('/') ? card.path : `${card.feltStore ?? ''}/${card.path}`
}

/**
 * One constitution, alone at its own address: the board's view of it
 * ({@link FamilyPage}) with no workspace around it. When the constitution is a
 * family root or has sub-threads, a mode bar toggles between its **Posts**
 * stream and **Tapestry** (defaulting to Posts on a family root). Going
 * to another fiber moves Rex there when the page stands in a Rex pane
 * (`in=rex`), and otherwise opens that fiber's page in its place. Its lead
 * tapestry sits full-bleed in place with no fold chrome; a file shown full
 * opens in a window of its own, or on a phone over the page, under a bar
 * whose back (or the browser's) returns to it. For any constitution, the board's
 * docked console footer sits flush at the bottom edge across both modes,
 * holding its context/cache warmth meter, Listen mic control and voice strip,
 * and {@link WorkerActions} (message box, Send/Resume, and New session). Beside
 * the Console in its top bar stand its lifecycle acts ({@link PageActions}),
 * with a live worker or none: the verb that fits its state, a menu of them
 * all, and one key each: outside a text field the board's bare letters (`t`
 * tempers), and ⌥⌘N for a new session. Its one history entry is a file shown full
 * screen on a phone; it moves no swipe.
 */
export class ThreadPage {
  readonly el = document.createElement('main')
  private readonly nav = document.createElement('nav')
  private readonly backBtn = document.createElement('button')
  private readonly navTitle = document.createElement('span')
  private readonly status = document.createElement('p')
  private readonly modes = document.createElement('div')
  private readonly modeTabs = document.createElement('div')
  private readonly postsBtn = document.createElement('button')
  private readonly filesBtn = document.createElement('button')
  private readonly changesBtn = document.createElement('button')
  private readonly postsPane = document.createElement('section')
  private readonly changesPane = document.createElement('section')
  private readonly changesBar = document.createElement('div')
  private readonly changesBack = document.createElement('button')
  private readonly changesName = document.createElement('span')
  private readonly changesSlot = document.createElement('div')
  private readonly localPane = document.createElement('section')
  private readonly localTabs = document.createElement('div')
  private readonly localNoteBtn = document.createElement('button')
  private readonly localTapestryBtn = document.createElement('button')
  private readonly localNote = document.createElement('div')
  private readonly localTapestry = document.createElement('div')
  private readonly stream: ChannelStream
  private readonly dockBand = document.createElement('div')
  private readonly hostMismatch = document.createElement('div')
  private readonly hostMismatchText = document.createElement('span')
  private readonly hostMismatchOpen = document.createElement('button')
  private readonly hostMismatchMove = document.createElement('button')
  private readonly dock = document.createElement('div')
  private readonly dockBody = document.createElement('div')
  private readonly meter = document.createElement('span')
  private readonly contextFact = document.createElement('span')
  private readonly cacheFact = document.createElement('span')
  private readonly said = document.createElement('p')
  private readonly consoleAct: FiberActs
  private readonly acts: PageActions
  private readonly verbs: FiberActs
  private readonly family: FamilyPage
  private readonly feed: PageFeed
  private readonly opts: ThreadPageOptions
  private readonly leads: Leads
  private readonly unsubscribe: () => void
  private readonly startWorker: StartWorker
  private readonly openWorker: WorkerOpener
  private readonly reviewMessageIds = new HumanMessageIds()
  private workerActions: WorkerActions | null = null
  private readonly fiber: { uid: string; host: string }
  /** Hidden and kept for a return ({@link sleep}). */
  private asleep = false
  private voice: Voice | null = null
  private listen: ListenControl | null = null
  private voiceStrip: VoiceStrip | null = null
  private voiceUnsub: (() => void) | null = null
  private settings: ThreadSettings | null = null
  private unbindKeyboard: (() => void) | null = null
  private mode: ThreadMode = 'files'
  private modeCardUid: string | null = null
  private selectedChangeFile: { path: string; owner: string } | null = null
  /** The file shown full screen over the page on a phone; `steps` counts the back its bar asked for through the file's own history. */
  private full: { layer: HTMLElement; viewer: HTMLElement; steps?: number; landing?: number } | null = null
  private changesViewer: HTMLElement | null = null
  private changesKey: string | null = null
  /** Local-store fallback when the board holds no row for this thread (e.g. a collaborator's host). */
  private localRead: { state: 'loading' } | { state: 'ready'; entry: CompositeEntry } | { state: 'missing' } | null = null
  private localTab: 'note' | 'tapestry' = 'note'
  private localRenderedKey: string | null = null
  private localTapestryViewer: HTMLElement | null = null
  private localTapestryPath: string | null = null
  private usage: TranscriptUsage | null = null
  private usageSession: string | undefined
  private usageReadAt = -Infinity
  private usageTimer: number | undefined
  private disposed = false
  private saidTimer: number | undefined
  private lastInteraction = -Infinity
  private knownShowAt: number | null = null
  private readonly onInteract = (): void => { this.lastInteraction = Date.now() }
  private readonly onOpeningChanged = (): void => { this.consoleAct.paint() }

  constructor(feed: PageFeed, opts: ThreadPageOptions) {
    this.feed = feed
    this.opts = opts
    this.fiber = opts.route.fiber!
    this.leads = new Leads(opts.base, () => this.disposed)
    this.startWorker = createWorkerStarter(opts.base, {
      confirmCut: card => this.acts.confirmCut(card),
      onStarted: () => {
        if (this.mode === 'posts') {
          this.stream.following = true
          this.stream.toFoot()
        }
      },
      onError: message => this.say(message),
    })
    this.openWorker = workerOpener(opts.base, message => this.say(message))
    this.el.className = 'pg-thread'
    this.status.className = 'pg-status'

    this.consoleAct = this.buildConsole(() => this.card())
    this.acts = new PageActions({ base: opts.base, target: () => this.asleep ? undefined : this.card(), say: text => this.say(text), changed: () => this.feed.refresh(), bareKeys: true })
    this.verbs = this.buildVerbs(() => this.card())

    this.nav.className = 'pg-nav'
    this.nav.setAttribute('aria-label', 'Thread navigation')
    this.backBtn.type = 'button'
    this.backBtn.className = 'pg-back'
    const back = opts.route.from === 'map' ? { page: 'map', name: 'Map' } : opts.route.from === 'channels' ? { page: 'channels', name: 'Channels' } : { page: 'desk', name: 'Desk' }
    this.backBtn.textContent = `← ${back.name}`
    this.backBtn.setAttribute('aria-label', `Back to ${back.name}`)
    // Back to the page that opened this one is the browser's back, so the history stays one deep.
    const behind = Boolean(opts.route.from) && openedFrom(window.location.href)
    this.backBtn.addEventListener('click', () => (behind ? window.history.back() : this.opts.navigate(pageHref(window.location.href, back.page))))
    this.navTitle.className = 'pg-bar-title'
    // In a Rex pane or the map's panel the page is framed by its host, which draws the way back.
    const framed = opts.route.inRex || opts.route.inMap
    this.nav.hidden = framed
    if (!framed) {
      this.nav.append(this.backBtn, this.navTitle, this.verbs.el, this.consoleAct.el)
    }

    this.modes.className = 'pg-modes'
    this.modes.hidden = true
    this.modeTabs.className = 'pg-mode-tabs'
    this.modeTabs.setAttribute('role', 'tablist')
    this.modeTabs.setAttribute('aria-label', 'Thread view')
    this.postsBtn.type = 'button'
    this.postsBtn.className = 'pg-mode-pill'
    this.postsBtn.dataset.mode = 'posts'
    this.postsBtn.setAttribute('role', 'tab')
    this.postsBtn.textContent = 'Posts'
    this.postsBtn.addEventListener('click', () => this.setMode('posts'))
    this.filesBtn.type = 'button'
    this.filesBtn.className = 'pg-mode-pill'
    this.filesBtn.dataset.mode = 'files'
    this.filesBtn.setAttribute('role', 'tab')
    this.filesBtn.textContent = 'Tapestry'
    this.filesBtn.addEventListener('click', () => this.setMode('files'))
    this.changesBtn.type = 'button'
    this.changesBtn.className = 'pg-mode-pill'
    this.changesBtn.dataset.mode = 'changes'
    this.changesBtn.setAttribute('role', 'tab')
    this.changesBtn.textContent = 'Changes'
    this.changesBtn.addEventListener('click', () => this.openChangesTab())
    this.modeTabs.append(this.postsBtn, this.filesBtn, this.changesBtn)
    this.modes.append(this.modeTabs)
    if (framed) {
      this.modes.append(this.verbs.el, this.consoleAct.el)
    }

    this.postsPane.className = 'pg-posts'
    this.postsPane.hidden = true
    this.changesPane.className = 'pg-changes'
    this.changesPane.hidden = true
    this.changesBar.className = 'pg-changes-bar'
    this.changesBar.hidden = true
    this.changesBack.type = 'button'
    this.changesBack.className = 'pg-changes-back'
    this.changesBack.addEventListener('click', () => {
      const card = this.card()
      this.selectedChangeFile = null
      if (!card || !canBakeChanges(card)) this.mode = 'files'
      this.render()
    })
    this.changesName.className = 'pg-changes-name'
    this.changesBar.append(this.changesBack, this.changesName)
    this.changesSlot.className = 'pg-changes-slot'
    this.changesPane.append(this.changesBar, this.changesSlot)
    this.localPane.className = 'pg-local'
    this.localPane.hidden = true
    this.localTabs.className = 'pg-modes pg-local-tabs'
    this.localTabs.hidden = true
    const localTabList = document.createElement('div')
    localTabList.className = 'pg-mode-tabs'
    localTabList.setAttribute('role', 'tablist')
    localTabList.setAttribute('aria-label', 'Local fiber view')
    this.localNoteBtn.type = 'button'
    this.localNoteBtn.className = 'pg-mode-pill'
    this.localNoteBtn.setAttribute('role', 'tab')
    this.localNoteBtn.textContent = 'Constitution'
    this.localNoteBtn.addEventListener('click', () => { this.localTab = 'note'; this.render() })
    this.localTapestryBtn.type = 'button'
    this.localTapestryBtn.className = 'pg-mode-pill'
    this.localTapestryBtn.setAttribute('role', 'tab')
    this.localTapestryBtn.textContent = 'Tapestry'
    this.localTapestryBtn.addEventListener('click', () => { this.localTab = 'tapestry'; this.render() })
    localTabList.append(this.localNoteBtn, this.localTapestryBtn)
    this.localTabs.append(localTabList)
    this.localNote.className = 'pg-local-note'
    this.localTapestry.className = 'pg-local-tapestry'
    this.localTapestry.hidden = true
    this.localPane.append(this.localTabs, this.localNote, this.localTapestry)
    this.stream = new ChannelStream({
      shuttleBase: opts.base,
      awake: () => !this.asleep && !this.postsPane.hidden,
      openCard: card => this.goTo(owned(card), slug(card)),
      openFile: (_from, _card, key) => {
        const file = parseDocKey(key)
        if (!file) return
        if (isChangeFile(file.path)) { this.openChangeFile(file); return }
        this.showFull(key)
      },
      openLink: (_card, key, href) => this.link(key, href),
      lead: card => this.leads.of(card),
      said: card => { const root = feed.index.rootOf(card); return lastSaid(card, feed.index, feed.board.records([root.uid ?? root.id])) },
      clearLine: (item, done) => { void this.clearLine(item, done) },
      verdict: (item, target, done) => {
        this.acts.run(item.card, target === 'tempered' ? 'temper' : 'discard')
        for (const node of done.closest('.kbn-ch-actions')?.querySelectorAll<HTMLButtonElement>('.kbn-ch-verdict') ?? [done]) node.disabled = false
      },
      onSeen: ({ files }) => markSeen(files),
      inPlace: true,
      onRedraw: () => this.render(),
    })
    this.stream.el.classList.add('pg-posts-scroll')
    this.postsPane.append(this.stream.el)

    this.dockBand.className = 'ws-stage-band'
    this.dockBand.dataset.part = 'thread-dock'
    this.dockBand.hidden = true
    this.hostMismatch.className = 'pg-host-mismatch ws-dock'
    this.hostMismatch.setAttribute('role', 'status')
    this.hostMismatch.hidden = true
    this.hostMismatchText.className = 'pg-host-mismatch-text'
    this.hostMismatchOpen.type = 'button'
    this.hostMismatchOpen.className = 'pg-host-mismatch-btn'
    this.hostMismatchOpen.addEventListener('click', () => {
      const card = this.card()
      if (card) this.goTo(owned(card), slug(card))
    })
    this.hostMismatchMove.type = 'button'
    this.hostMismatchMove.className = 'pg-host-mismatch-btn pg-host-mismatch-move'
    this.hostMismatchMove.addEventListener('click', () => {
      const paneHost = this.opts.route.fiber?.host
      const card = this.card()
      if (!paneHost || !card) return
      this.ensureDockControls(card)
      this.settings?.openHostMove(paneHost, this.hostMismatchMove, this.hostMismatch)
    })
    const mismatchActs = document.createElement('div')
    mismatchActs.className = 'pg-host-mismatch-acts'
    mismatchActs.append(this.hostMismatchOpen, this.hostMismatchMove)
    this.hostMismatch.append(this.hostMismatchText, mismatchActs)
    this.dock.className = 'ws-dock'
    this.dock.dataset.part = 'act'
    this.dock.dataset.act = 'band'
    this.dock.toggleAttribute('data-echoed', true)
    this.dockBody.className = 'ws-dock-body'
    this.meter.className = 'ws-band-meter'
    this.meter.dataset.part = 'context-meter'
    this.meter.hidden = true
    this.contextFact.dataset.part = 'context'
    this.contextFact.hidden = true
    this.cacheFact.className = 'ws-band-cache'
    this.cacheFact.dataset.part = 'cache'
    this.cacheFact.hidden = true
    this.meter.append(this.contextFact, this.cacheFact)
    this.dock.append(this.dockBody)
    this.dockBand.append(this.dock)

    this.said.className = 'pg-said'
    this.said.setAttribute('role', 'status')
    this.said.hidden = true
    this.family = new FamilyPage(this.feeds(), () => {})
    this.family.pulls = false
    this.family.unfoldLead = true
    this.family.pinLead = true
    this.el.append(this.nav, this.status, this.modes, this.postsPane, this.family.el, this.changesPane, this.localPane, this.hostMismatch, this.dockBand, this.said)
    for (const event of INTERACTION_EVENTS) document.addEventListener(event, this.onInteract, { capture: true, passive: true })
    window.addEventListener(CONVERSATION_OPENING_CHANGED, this.onOpeningChanged)
    this.unsubscribe = feed.subscribe(() => this.render())
    this.render()
  }

  /** Its own card, as the feed's last read has it. */
  private card(): KanbanCard | undefined {
    return cardNamed(this.feed.cards, this.fiber.uid, this.fiber.host)
  }

  render(): void {
    if (this.asleep) return
    const card = this.card()
    this.status.hidden = !!card
    if (card) {
      this.localPane.hidden = true
      this.el.removeAttribute('data-local')
      this.disposeLocalTapestry()
      const uid = fiberOf(card)
      const isRoot = !this.feed.index.parentOf(card)
      const hasPostsMode = !archived(card) && (isRoot || this.feed.index.children(card).length > 0)
      if (this.modeCardUid !== uid) {
        this.modeCardUid = uid
        this.selectedChangeFile = null
        this.disposeChanges()
        this.mode = isRoot && hasPostsMode ? 'posts' : 'files'
        this.stream.reset()
      }
      const hasChangeFile = this.feed.sends.sends(card).some(send => isChangeFile(send.fullPath))
      const hasChangesMode = canBakeChanges(card) || hasChangeFile || this.selectedChangeFile !== null
      if (this.mode === 'posts' && !hasPostsMode) this.mode = 'files'
      if (this.mode === 'changes' && !hasChangesMode) this.mode = hasPostsMode ? 'posts' : 'files'

      this.navTitle.textContent = slug(card)
      this.navTitle.title = card.name
      this.consoleAct.paint()
      this.verbs.paint()
      const hasActs = !this.consoleAct.el.hidden || !this.verbs.el.hidden
      const hasTabs = hasPostsMode || hasChangesMode

      this.postsBtn.hidden = !hasPostsMode
      this.filesBtn.hidden = !hasTabs
      this.changesBtn.hidden = !hasChangesMode
      this.modeTabs.hidden = !hasTabs
      this.modes.hidden = this.opts.route.inRex || this.opts.route.inMap ? (!hasTabs && !hasActs) : !hasTabs
      this.postsBtn.setAttribute('aria-selected', String(this.mode === 'posts'))
      this.filesBtn.setAttribute('aria-selected', String(this.mode === 'files'))
      this.changesBtn.setAttribute('aria-selected', String(this.mode === 'changes'))
      this.postsBtn.toggleAttribute('data-active', this.mode === 'posts')
      this.filesBtn.toggleAttribute('data-active', this.mode === 'files')
      this.changesBtn.toggleAttribute('data-active', this.mode === 'changes')

      const showPosts = hasPostsMode && this.mode === 'posts'
      const showChanges = hasChangesMode && this.mode === 'changes'
      this.reveal(this.postsPane, showPosts, this.stream)
      this.reveal(this.family.el, !showPosts && !showChanges, this.familyViewer)
      this.family.update(card, this.feed.index)
      document.title = card.name
      this.checkAutoAdvance(card)

      this.changesPane.hidden = !showChanges
      if (showPosts) {
        this.renderPosts(card)
      }
      if (showChanges) {
        this.renderChanges(card)
      } else {
        suspendFileViewer(this.changesViewer)
      }

      const paneHost = this.opts.route.fiber?.host
      const agentCard = isAgentCard(card)
      const hostMismatch = Boolean(agentCard && this.opts.route.inRex && paneHost && card.originId && paneHost !== card.originId)
      const showDock = agentCard && !hostMismatch
      this.hostMismatch.hidden = !hostMismatch
      if (hostMismatch && paneHost) {
        this.hostMismatchText.textContent = `Runs on ${card.originId} (this pane is on ${paneHost}).`
        this.hostMismatchOpen.textContent = `Open on ${card.originId}`
        this.hostMismatchMove.textContent = `Move to ${paneHost}`
        this.settings?.update(card)
      }
      this.dockBand.hidden = !showDock
      this.el.toggleAttribute('data-dock', showDock || hostMismatch)
      if (showDock) {
        this.followUsage(card)
        this.paintDock(card)
      }
    } else {
      this.navTitle.textContent = ''
      this.navTitle.title = ''
      this.consoleAct.paint()
      this.verbs.paint()
      this.modes.hidden = true
      this.reveal(this.postsPane, false, this.stream)
      this.reveal(this.family.el, false, this.familyViewer)
      this.changesPane.hidden = true
      this.disposeChanges()
      this.hostMismatch.hidden = true
      this.dockBand.hidden = true
      this.el.removeAttribute('data-dock')
      this.renderLocalFallback()
    }
  }

  /**
   * A file shown full: a window of its own, or on a phone a layer over the
   * page with one history entry, whose back (the bar's or the browser's)
   * returns to the page as it was. Any step the browser takes off that entry
   * closes the layer, a reloaded one's included; the bar's back goes on
   * through the file's own history (a deck's slides) to the page.
   */
  private showFull(key: DocKey): void {
    const file = parseDocKey(key)
    if (!file) return
    if (!isMobileViewport()) { void fileTabUrl(this.opts.base, file.path, file.owner).then(openFloating); return }
    this.closeFull()
    const card = this.card(), name = card ? slug(card) : 'thread'
    const layer = document.createElement('section'), bar = document.createElement('nav'), back = document.createElement('button'), title = document.createElement('span')
    layer.className = 'pg-full'
    bar.className = 'pg-nav'
    back.type = 'button'
    back.className = 'pg-back'
    back.textContent = `← ${name}`
    back.setAttribute('aria-label', `Back to ${name}`)
    back.addEventListener('click', () => this.backFull())
    title.className = 'pg-bar-title'
    title.textContent = basename(file.path)
    title.title = file.path
    const download = document.createElement('a')
    download.className = 'pg-back pg-download'
    download.href = fileBytesUrl(this.opts.base, file.path, file.owner)
    download.download = basename(file.path)
    download.innerHTML = headerIcon('download')
    download.title = `Download ${basename(file.path)}`
    download.setAttribute('aria-label', download.title)
    bar.append(back, title, download)
    const viewer = buildFileViewer(this.opts.base, file.path, file.owner, undefined, undefined, { active: true, onNavigate: href => this.link(key, href) })
    layer.append(bar, viewer)
    this.el.append(layer)
    this.full = { layer, viewer }
    window.history.pushState(window.history.state, '')
    // The page itself moves no history, so the browser leaving the layer's entry is the only step this page hears.
    window.addEventListener('popstate', this.closeFull)
    onFramePopped(this.framePopped)
  }
  /** The layer's back: one step, and on through the file's own history until it leaves the layer's entry; one it never hears land closes the layer. */
  private backFull(): void {
    const full = this.full
    if (!full) return
    full.steps ??= 0
    window.history.back()
    clearTimeout(full.landing)
    full.landing = window.setTimeout(this.closeFull, LANDING_MS)
  }
  private readonly framePopped = (): void => {
    if (this.full?.steps !== undefined && ++this.full.steps <= FRAME_STEPS) this.backFull()
  }
  private readonly closeFull = (): void => {
    window.removeEventListener('popstate', this.closeFull)
    onFramePopped(null)
    if (!this.full) return
    clearTimeout(this.full.landing)
    disposeFileViewer(this.full.viewer)
    this.full.layer.remove()
    this.full = null
  }

  /**
   * Hidden and kept for a return: it draws nothing, the file it shows is
   * paused (`suspendFileViewer`: media stopped, a framed page told it is
   * inactive, a remote page dropped), its keys act on nothing, and its usage
   * clock stops. {@link wake} shows it as it was and draws what changed.
   */
  sleep(): void {
    this.asleep = true
    this.el.hidden = true
    this.closeFull()
    clearInterval(this.usageTimer)
    this.usageTimer = undefined
    if (!this.postsPane.hidden) this.stream.suspend()
    if (!this.family.el.hidden) this.familyViewer.suspend()
    suspendFileViewer(this.changesViewer)
    suspendFileViewer(this.localTapestryViewer)
  }

  wake(): void {
    this.asleep = false
    this.el.hidden = false
    if (!this.postsPane.hidden) this.stream.resume()
    if (!this.family.el.hidden) this.familyViewer.resume()
    if (!this.localPane.hidden && !this.localTapestry.hidden) resumeFileViewer(this.localTapestryViewer)
    this.render()
  }

  dispose(): void {
    this.disposed = true
    this.closeFull()
    clearTimeout(this.saidTimer)
    clearInterval(this.usageTimer)
    for (const event of INTERACTION_EVENTS) document.removeEventListener(event, this.onInteract, { capture: true })
    window.removeEventListener(CONVERSATION_OPENING_CHANGED, this.onOpeningChanged)
    this.unsubscribe()
    this.consoleAct.dispose()
    this.verbs.dispose()
    this.acts.dispose()
    this.disposeChanges()
    this.disposeLocalTapestry()
    this.stream.dispose()
    this.listen?.dispose()
    this.voiceUnsub?.()
    this.settings?.dispose()
    this.unbindKeyboard?.()
    this.workerActions?.dispose()
    this.family.dispose()
  }

  /** The constitution's view as a viewer: hidden, it draws nothing, a page it shows is paused, and a declared public page leaves. */
  private readonly familyViewer = { suspend: () => suspendFileViewer(this.family.el), resume: () => resumeFileViewer(this.family.el) }

  /** Shows or hides a pane; hidden, what runs in it is suspended until it shows again. */
  private reveal(pane: HTMLElement, shown: boolean, runs: { suspend(): void; resume(): void }): void {
    if (pane.hidden === !shown) return
    pane.hidden = !shown
    if (shown) runs.resume()
    else runs.suspend()
  }

  private setMode(mode: ThreadMode): void {
    if (this.mode === mode) return
    this.mode = mode
    this.render()
  }

  private openChangesTab(): void {
    const card = this.card()
    if (this.selectedChangeFile && card && canBakeChanges(card)) {
      this.selectedChangeFile = null
      this.mode = 'changes'
      this.render()
      return
    }
    this.setMode('changes')
  }

  private openChangeFile(file: { path: string; owner: string }): void {
    this.selectedChangeFile = { path: file.path, owner: file.owner }
    this.mode = 'changes'
    this.render()
  }

  private renderChanges(card: KanbanCard): void {
    const bakeable = canBakeChanges(card)
    const sentChange = !this.selectedChangeFile && !bakeable
      ? this.feed.sends.sends(card).find(send => isChangeFile(send.fullPath))
      : undefined
    const targetFile = this.selectedChangeFile ?? (sentChange ? parseDocKey(sentChange.key) : null)

    if (this.selectedChangeFile) {
      this.changesBar.hidden = false
      this.changesBack.textContent = bakeable ? '← All changes' : '← Tapestry'
      this.changesName.textContent = basename(this.selectedChangeFile.path)
      this.changesName.title = this.selectedChangeFile.path
    } else {
      this.changesBar.hidden = true
    }

    const resolveReviewCard = (): KanbanCard | undefined => {
      if (targetFile) {
        const matched = changeReviewTarget(targetFile, this.feed.cards)
        if (matched) return matched.card
      }
      return this.card()
    }
    const reviewOpts = {
      canReview: () => {
        const target = resolveReviewCard()
        return !!target && hasLiveWorker(target)
      },
      reviewTarget: () => {
        const target = resolveReviewCard()
        return target ? `${target.id} on ${target.originId}` : 'this fiber'
      },
      onReview: async (message: string) => {
        const target = resolveReviewCard()
        if (!target) throw new Error('The fiber holding this bundle is no longer available. Your draft is saved.')
        await this.sendReview(target, message)
      },
    }

    if (targetFile) {
      const key = `file:${targetFile.owner}:${targetFile.path}`
      if (this.changesKey === key && this.changesViewer) {
        resumeFileViewer(this.changesViewer)
        return
      }
      this.disposeChanges()
      this.changesKey = key
      this.changesViewer = buildFileViewer(this.opts.base, targetFile.path, targetFile.owner, undefined, undefined, {
        kind: 'change',
        active: true,
        ...reviewOpts,
      })
      this.changesSlot.replaceChildren(this.changesViewer)
      return
    }

    if (!bakeable) {
      this.disposeChanges()
      return
    }
    const uid = card.uid ?? card.id
    const prs = card.shuttleChangePRs ?? []
    const key = `bake:${card.originId}:${uid}:${prs.join(',')}`
    if (this.changesKey === key && this.changesViewer) {
      resumeFileViewer(this.changesViewer)
      return
    }
    this.disposeChanges()
    this.changesKey = key
    this.changesViewer = buildFileViewer(this.opts.base, fiberPath(card), card.originId, undefined, undefined, {
      bake: { uid, prs },
      active: true,
      ...reviewOpts,
    })
    this.changesSlot.replaceChildren(this.changesViewer)
  }

  private disposeChanges(): void {
    disposeFileViewer(this.changesViewer)
    this.changesViewer = null
    this.changesKey = null
    this.changesSlot.replaceChildren()
  }

  /** Read and render the local store's copy of a fiber absent from this fleet's board. */
  private renderLocalFallback(): void {
    if (this.feed.failure) {
      this.localPane.hidden = true
      this.el.removeAttribute('data-local')
      this.disposeLocalTapestry()
      this.status.textContent = this.feed.failure
      return
    }
    if (!this.feed.archiveSettled) {
      this.localPane.hidden = true
      this.el.removeAttribute('data-local')
      this.status.textContent = 'Reading the board…'
      return
    }
    const outsideFleet = !this.feed.hasOrigin(this.fiber.host)
    const notice = outsideFleet ? `Runs on ${this.fiber.host}, outside this fleet.` : 'This thread is not on the board.'
    if (!this.localRead) {
      this.localRead = { state: 'loading' }
      readFiber(this.opts.base.replace(/\/+$/, ''), this.fiber.uid, 'local').then(
        entry => {
          this.localRead = { state: 'ready', entry }
          if (!this.disposed) this.render()
        },
        () => {
          this.localRead = { state: 'missing' }
          if (!this.disposed) this.render()
        },
      )
    }
    if (this.localRead.state === 'loading') {
      this.localPane.hidden = true
      this.el.removeAttribute('data-local')
      this.status.textContent = outsideFleet ? `${notice} Reading local copy…` : 'Reading local copy…'
      return
    }
    if (this.localRead.state === 'missing') {
      this.localPane.hidden = true
      this.el.removeAttribute('data-local')
      this.disposeLocalTapestry()
      this.status.textContent = notice
      return
    }
    const { entry } = this.localRead
    const fiber = entry.fiber
    this.navTitle.textContent = fiber.id.split('/').at(-1) || fiber.id
    this.navTitle.title = fiber.name
    document.title = fiber.name
    this.status.textContent = outsideFleet ? notice : 'Not on the board — showing the local copy.'
    this.localPane.hidden = false
    this.el.toggleAttribute('data-local', true)

    const noteKey = `${fiber.uid ?? fiber.id}:${fiber.name}:${fiber.outcome ?? ''}:${fiber.body ?? ''}`
    if (this.localRenderedKey !== noteKey) {
      this.localRenderedKey = noteKey
      const parts: HTMLElement[] = []
      const title = document.createElement('h1')
      title.className = 'pg-local-title'
      title.textContent = fiber.name
      parts.push(title)
      const outcomeText = fiber.outcome?.trim()
      if (outcomeText) {
        const outcome = document.createElement('div')
        outcome.className = 'pg-local-outcome'
        outcome.innerHTML = renderMarkdown(outcomeText)
        parts.push(outcome)
      }
      const prose = document.createElement('div')
      prose.className = 'rd-note-body'
      const bodyText = fiber.body?.trim()
      if (bodyText) prose.innerHTML = renderMarkdown(bodyText)
      else if (!outcomeText) prose.textContent = 'This fiber has no body yet.'
      if (bodyText || !outcomeText) parts.push(prose)
      const idEl = document.createElement('div')
      idEl.className = 'pg-local-slug'
      idEl.textContent = fiber.id
      parts.push(idEl)
      this.localNote.replaceChildren(...parts)
    }

    const reportPath = entry.reportPath
    if (!reportPath) {
      this.localTabs.hidden = true
      this.localNote.hidden = false
      this.localTapestry.hidden = true
      this.disposeLocalTapestry()
      return
    }
    this.localTabs.hidden = false
    const showTapestry = this.localTab === 'tapestry'
    this.localNoteBtn.setAttribute('aria-selected', String(!showTapestry))
    this.localTapestryBtn.setAttribute('aria-selected', String(showTapestry))
    this.localNoteBtn.toggleAttribute('data-active', !showTapestry)
    this.localTapestryBtn.toggleAttribute('data-active', showTapestry)
    this.localNote.hidden = showTapestry
    this.localTapestry.hidden = !showTapestry
    if (showTapestry) {
      if (this.localTapestryPath !== reportPath || !this.localTapestryViewer) {
        this.disposeLocalTapestry()
        this.localTapestryPath = reportPath
        this.localTapestryViewer = buildFileViewer(this.opts.base, reportPath, 'local', undefined, undefined, { active: true, onNavigate: href => this.link(docKey('local', reportPath, 'local'), href) })
        this.localTapestry.replaceChildren(this.localTapestryViewer)
      } else {
        resumeFileViewer(this.localTapestryViewer)
      }
    } else {
      suspendFileViewer(this.localTapestryViewer)
    }
  }

  private disposeLocalTapestry(): void {
    disposeFileViewer(this.localTapestryViewer)
    this.localTapestryViewer = null
    this.localTapestryPath = null
    this.localTapestry.replaceChildren()
  }

  private async sendReview(card: KanbanCard, message: string): Promise<void> {
    if (!hasLiveWorker(card)) throw new Error('No live worker. Start or resume one before sending a review.')
    let res: Response
    try {
      res = await postForceDispatch(this.opts.base, card, {
        user_message: message,
        message_id: this.reviewMessageIds.for(['review', card.originId, card.id, message].join('\0')),
        resume_mode: 'previous',
        existing_only: true,
      })
    } catch (err: unknown) {
      throw new Error(`Shuttle did not answer (${(err as { message?: string })?.message ?? String(err)}), so this may still arrive. Check the worker's conversation before sending again.`)
    }
    const body = (await res.json().catch(() => ({}))) as DispatchFailureBody & { duplicate?: boolean; disposition?: string }
    if (res.ok) {
      this.reviewMessageIds.sent()
      const notice = repeatNotice(body)
      if (notice) throw new Error(notice)
      return
    }
    throw new Error(res.status === 409 ? 'A worker is already running for this fiber.' : dispatchFailureMessage(body, `Requeue failed (${res.status})`, res.status))
  }

  private followUsage(card: KanbanCard): void {
    const session = card.sessionUuid
    if (session !== this.usageSession) {
      this.usageSession = session
      this.usage = null
      this.usageReadAt = -Infinity
    }
    if (!session) return
    if (Date.now() - this.usageReadAt < USAGE_REFRESH_MS) return
    this.usageReadAt = Date.now()
    void this.readUsage(card, session)
  }

  private async readUsage(card: KanbanCard, session: string): Promise<void> {
    const usage = await fetchTranscriptUsage(this.opts.base, session, card.shuttleHost)
    if (this.disposed || this.usageSession !== session) return
    this.usage = usage ?? this.usage
    const current = this.card()
    if (!this.asleep && current && isAgentCard(current)) this.paintDock(current)
  }

  private paintDock(card: KanbanCard): void {
    this.dock.dataset.column = card.column
    paintUsage(this.contextFact, this.cacheFact, this.usage, card.workerAgent ?? card.shuttleAgent)
    this.meter.hidden = this.contextFact.hidden && this.cacheFact.hidden
    const warm = warmUntil(this.usage)
    const note = warm !== undefined ? `cache warm until ${clockTime(warm)}` : ''
    if (warm !== undefined && this.usageTimer === undefined) {
      this.usageTimer = window.setInterval(() => {
        const current = this.card()
        if (this.disposed || !current || !isAgentCard(current)) {
          clearInterval(this.usageTimer)
          this.usageTimer = undefined
          return
        }
        paintUsage(this.contextFact, this.cacheFact, this.usage, current.workerAgent ?? current.shuttleAgent)
        this.meter.hidden = this.contextFact.hidden && this.cacheFact.hidden
        if (warmUntil(this.usage) === undefined) {
          clearInterval(this.usageTimer)
          this.usageTimer = undefined
        }
      }, USAGE_REFRESH_MS)
    }
    this.ensureDockControls(card)
    this.paintVoice(card)
    this.settings?.update(card)
    this.workerActions?.update(card, note)
  }

  private ensureDockControls(card: KanbanCard): void {
    if (this.workerActions) return
    this.workerActions = new WorkerActions(card, this.startWorker, { prompt: true })
    this.voice = this.opts.voice.get()
    this.listen = new ListenControl({
      card: () => this.card() ?? card,
      voice: this.voice,
      shuttleBase: this.opts.base,
      fiberSlug: (fiber, origin) => this.fiberSlug(fiber, origin),
    })
    this.voiceStrip = new VoiceStrip()
    this.voiceUnsub = this.voice.subscribe(() => { if (!this.asleep) this.paintVoice() })
    this.settings = new ThreadSettings(this.opts.base, this.dock, card, {
      onMoved: (result) => {
        if (result.warning) this.say(result.warning)
        else this.say(`Moved to ${result.host}.`)
        this.feed.refresh()
        const current = this.card()
        if (!this.opts.route.inRex && !result.warning && current) {
          const moved = threadHref(window.location.href, { uid: current.uid ?? current.id, host: result.host })
          // In the map's panel the frame follows the thread; the map around it stays.
          if (this.opts.route.inMap) window.location.assign(moved)
          else this.opts.navigate(moved)
        }
      },
    })
    this.workerActions.seat(this.listen.el, this.voiceStrip.el, this.settings.button)
    this.workerActions.seatPlaceholder(this.meter)
    this.dockBody.append(this.workerActions.el)
    this.unbindKeyboard = bindAvoidKeyboard(this.dock)
  }

  private fiberSlug(fiber: string, origin?: string | null): string | undefined {
    const cards = this.feed.cards.filter(card => card.id === fiber || card.uid === fiber)
    const match = cards.find(card => card.originId === origin) ?? cards[0]
    return match && slug(match)
  }

  private paintVoice(card?: KanbanCard): void {
    const status = this.voice?.status ?? null
    const spoken = status?.destination ?? status?.target
    const typed = card ?? this.card()
    const here = !!spoken && !!typed && (spoken.fiber_id === typed.uid || spoken.fiber_id === typed.id) && (spoken.origin ?? null) === (typed.originId ?? null)
    this.voiceStrip?.paint(voiceLine(status, (fiber, origin) => this.fiberSlug(fiber, origin)), here)
  }

  private renderPosts(card: KanbanCard): void {
    const index = this.feed.index
    const everyone = [card, ...index.subtree(card)].filter(each => !archived(each))
    const root = index.rootOf(card)
    const familyUid = fiberOf(root)
    const now = Date.now()
    const waits = this.feed.board.waiting
    const records = this.feed.board.records([familyUid])
    const scope: Channel = {
      key: `family:${fiberOf(card)}`,
      name: slug(card),
      title: card.name,
      misc: false,
      seat: card,
      spelling: '',
      declarers: [],
      members: everyone,
      heads: [card],
      everyone,
      families: [familyUid],
      newest: 0,
      waiting: false,
      active: 0,
      pinned: false,
      hidden: 0,
      listed: true,
    }
    const whole = composeStream({
      channel: scope,
      records,
      files: this.feed.sends.files,
      waits,
      launches: () => [],
      now,
      reachMs: this.feed.board.reachMs,
    })
    const parentOf = (each: KanbanCard): KanbanCard | undefined => {
      const parent = index.parentOf(each)
      return parent && fiberOf(parent) !== fiberOf(card) ? parent : undefined
    }
    this.stream.render({
      key: scope.key,
      label: slug(card),
      whole,
      everyone,
      running: runningIn(scope),
      waits,
      records,
      launches: () => [],
      parentOf,
      ready: this.feed.board.ready([familyUid]),
      failed: this.feed.board.failed(familyUid),
      now,
    })
  }

  /** Settles a waiting line, which stays in the Posts: a worker's question is withdrawn, a post stops waiting. */
  private async clearLine(item: Item, done: HTMLButtonElement): Promise<void> {
    try {
      if (withdraws(item)) await postDaemonJson(this.opts.base, '/api/v1/lifecycle', { action: 'ask-clear', fiber: item.card.id, origin: item.card.originId }, 'Clear failed')
      else if (item.clears) await this.feed.board.clear(item.clears)
      this.feed.refresh()
    } catch {
      done.disabled = false
      this.say(`Could not clear ${slug(item.card)}'s line.`)
    }
  }

  private checkAutoAdvance(card: KanbanCard): void {
    if (!this.feed.sends.loaded) return
    const shown = this.feed.sends.sends(card).filter(send => send.show)
    if (this.knownShowAt === null) {
      this.knownShowAt = shown.reduce((max, send) => Math.max(max, send.timestamp), 0)
      return
    }
    const fresh = shown.find(send => send.timestamp > this.knownShowAt!)
    if (!fresh) return
    this.knownShowAt = fresh.timestamp
    if (Date.now() - this.lastInteraction >= AUTO_ADVANCE_IDLE_MS) this.family.unfoldFile(fresh.key)
  }

  private feeds(): ViewFeeds {
    const feed = this.feed
    return {
      shuttleBase: this.opts.base,
      marks: () => undefined,
      reach: () => feed.board.reachMs,
      files: card => feed.sends.sends(card).map(send => ({ key: send.key, name: send.basename, at: send.timestamp, unread: unseenSince(send.key, send.timestamp), caption: send.caption, ...send.show ? { show: true } : {} })),
      lead: card => this.leads.of(card),
      refresh: () => { void feed.sends.refresh() },
      said: card => { const root = feed.index.rootOf(card); return lastSaid(card, feed.index, feed.board.records([root.uid ?? root.id])) },
      waits: () => feed.board.waiting,
      seen: file => markSeen([file]),
      view: card => this.goTo(owned(card), slug(card)),
      link: (_card, source, href) => this.link(source, href),
      page: (card, doc) => this.constitution(card, doc),
      open: (card, doc) => {
        if (doc === changeKey(card.originId, card.uid ?? card.id)) { this.openChangesTab(); return }
        const file = parseDocKey(doc)
        if (!file) return
        if (isChangeFile(file.path)) { this.openChangeFile(file); return }
        this.showFull(doc)
      },
      edits: false,
    }
  }

  /** Its constitution, a file the view unfolds like its others. */
  private constitution(card: KanbanCard, doc: DocKey): MapFile | undefined {
    if (doc !== fiberKey(card.originId, card.uid ?? card.id) || !card.fiberDir || !card.path) return undefined
    const key = docKey(card.originId, `${card.fiberDir}/${card.path.split('/').at(-1)}`, card.originId), at = Date.parse(card.modifiedAt ?? '') || 0
    return { key, name: 'Constitution', at, unread: at > 0 && unseenSince(key, at) }
  }

  /** The fiber's lifecycle acts in the header bar, drawn as the board draws them: the verb that fits its state, and a menu of them all. */
  private buildVerbs(target: () => KanbanCard | undefined): FiberActs {
    const el = document.createElement('span')
    el.className = 'pg-actions ws-acts-verbs'
    el.dataset.part = 'verbs'
    el.setAttribute('role', 'group')
    const face = document.createElement('button')
    face.type = 'button'
    const more = document.createElement('button')
    more.type = 'button'
    more.className = 'ws-verb-more'
    more.innerHTML = headerIcon('actions')
    more.setAttribute('aria-haspopup', 'menu')
    more.setAttribute('aria-expanded', 'false')
    el.append(face, more)
    const lead = (card: KanbanCard) => leadVerb(card, lifecycleVerbsFor(card, true))
    let drawn = ''
    face.addEventListener('click', () => {
      const card = target(), verb = card && lead(card)
      if (verb) this.acts.run(card, verb)
    })
    more.addEventListener('click', () => {
      const card = target()
      if (!card) return
      const box = el.getBoundingClientRect()
      this.acts.menu(card, more, { x: box.left, y: box.bottom + 4 })
    })
    const paint = (): void => {
      const card = target(), offered = card ? pageActsFor(card) : []
      el.hidden = !offered.length
      if (!card || !offered.length) return
      const who = slug(card), verb = lead(card)
      el.setAttribute('aria-label', `${who}'s actions`)
      const words = offered.map(act => `${pageActLabel(card, act)}${this.acts.keys(act) ? ` (${this.acts.keys(act)})` : ''}`).join(', ')
      more.title = `Actions: ${words}`
      more.setAttribute('aria-label', `Actions for ${who}: ${words}`)
      face.hidden = !verb
      if (!verb) return
      const spec = verbSpec(verb, card)
      face.className = `ws-verb-face ${spec.cls}`
      face.dataset.verb = spec.label
      face.title = `${spec.label} ${who} (${this.acts.keys(verb)})`
      face.setAttribute('aria-label', face.title)
      if (drawn === `${spec.icon}:${spec.label}`) return
      drawn = `${spec.icon}:${spec.label}`
      face.innerHTML = headerIcon(spec.icon)
      const word = document.createElement('span')
      word.className = 'ws-verb-word'
      word.textContent = spec.label
      face.append(word)
    }
    return { el, paint, dispose: () => {} }
  }

  /** Console button in the thread header bar, visible across Posts, Tapestry, and Changes. */
  private buildConsole(target: () => KanbanCard | undefined): FiberActs {
    const el = document.createElement('a')
    el.className = 'ws-doc-button pg-console'
    el.dataset.part = 'console'
    el.tabIndex = 0
    el.innerHTML = headerIcon('console')
    let pending = false
    const open = (): void => {
      if (pending) return
      const card = target()
      if (!card) return
      const route = consoleRoute(card, this.openWorker)
      if (!route) return
      pending = route.reopen
      if (pending) el.dataset.pending = ''
      void openConsole(this.opts.base, card, route, message => this.say(message))
        .finally(() => { pending = false; delete el.dataset.pending })
    }
    el.addEventListener('click', event => {
      event.stopPropagation()
      if (el.hasAttribute('href')) return
      event.preventDefault()
      open()
    })
    el.addEventListener('keydown', event => {
      if (el.hasAttribute('href') || (event.key !== 'Enter' && event.key !== ' ')) return
      event.preventDefault()
      el.click()
    })
    const dispose = attachConversationPicker(el, () => {
      const card = target()
      return card ? conversationDestinations(card, conversationDevice(), this.openWorker) : []
    })
    const paint = (): void => {
      const card = target()
      const route = card ? consoleRoute(card, this.openWorker) : null
      el.hidden = !route
      const href = route && !route.reopen ? route.destination.href : undefined
      el.removeAttribute('href'); el.removeAttribute('target'); el.removeAttribute('rel')
      if (href) { linkDestination(el, href); el.removeAttribute('role') }
      else el.setAttribute('role', 'button')
      if (!card || !route) return
      const label = consoleLabel(card, route)
      el.setAttribute('aria-label', label)
      el.title = route.reopen ? label : `${label}\nLong-press or right-click to choose where to open.`
    }
    return { el, paint, dispose }
  }

  /** In Rex, Rex moves to the fiber's live worker, and says why when it cannot; in a browser, its page opens here. */
  private goTo(fiber: { uid: string; host: string }, name = fiber.uid): void {
    openFiber({ ...this.opts, say: text => this.say(text) }, fiber, name, this.opts.route.inMap ? 'map' : undefined)
  }

  /** A passing word at the foot of the page, over it: what `go` could not do. */
  private say(text: string): void {
    if (this.disposed) return
    clearTimeout(this.saidTimer)
    this.said.textContent = text
    this.said.hidden = false
    this.saidTimer = window.setTimeout(() => { this.said.hidden = true }, 4_000)
  }

  /** A link followed in one of its files: a board address goes to that fiber; anything else opens in a window of its own. */
  private link(source: DocKey, href: string): void {
    const route = parseRoute(href)
    if (route?.kind === 'channel') {
      const target = this.feed.cards.find(card => (card.uid ?? card.id) === route.uid && card.originId === route.owner)
        ?? this.feed.cards.find(card => (card.uid ?? card.id) === route.uid)
      this.goTo({ uid: route.uid, host: route.owner }, target ? slug(target) : route.uid)
      return
    }
    if (route || href.startsWith('#')) return
    const from = parseDocKey(source)
    const file = from && linkedFile(from, href, window.location.href)
    if (file) {
      // A change opens in the page's own place: from the full-screen layer, the layer goes back to show it.
      if (isChangeFile(file.path)) { if (this.full) this.backFull(); this.openChangeFile(file); return }
      void fileTabUrl(this.opts.base, file.path, file.owner, file.hash).then(url => window.open(url, '_blank', 'noopener,noreferrer'))
    } else if (isExternalHref(href)) window.open(href, '_blank', 'noopener')
  }
}
