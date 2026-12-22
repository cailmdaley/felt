import { bindAvoidKeyboard } from '@ui-sdk/core'
import { HumanMessageIds } from '../humanMessageId.js'
import { confirmCut, dispatchWorkerStart, sendWorkerReview } from '../workerStart.js'
import { paintAncestry, type Ancestor } from './ancestryTrail.js'
import { headerIcon, type HeaderIcon } from './headerIcon.js'
import { attachConversationPicker, openActionMenu, type ConversationAction } from '../conversationMenu.js'
import { confirmWorkerStop, markVerdictHost, type Verdict } from './Verdicts.js'
import { CONVERSATION_OPENING_CHANGED, conversationDestinations, conversationDevice, conversationOpening, linkDestination, resolveDestination, openDestination, type ConversationDestination, type WorkerOpener } from '../conversationOpening.js'
import { go } from '../../pages/go.js'
import { hasLiveWorker, type KanbanCard } from '../KanbanTypes.js'
import { dispatchFailureMessage, isAgentCard, type DispatchFailureBody, type PastedImage } from '../KanbanModalShared.js'
import { buildProjectDirPrompt } from '../projectDirPrompt.js'
import { attachConversation } from '../sessionHistory.js'
import { showToast } from '../utils.js'
import { coarsePointer } from '../mobile.js'
import { clockTime } from '../../sdk/civilDay.js'
import { dressAction, dressVerb, labelVerb, leadVerb, lifecycleVerbsFor, verbSpec, VERB_KEY, type LifecycleVerb } from './lifecycleVerbs.js'
import { WorkerActions, type SessionMode } from './workerActions.js'
import { SettingsLedger } from './SettingsLedger.js'
import { SettingsMenu } from './SettingsMenu.js'
import { VoiceStrip, voiceLine, type FiberSlug } from './voiceStrip.js'
import { SessionUsageTracker, USAGE_REFRESH_MS, paintUsage, warmUntil } from './transcriptUsage.js'
import { slug } from '../threadOutline.js'
import { dismissSelectPicker } from './selectPicker.js'
import { ListenControl } from './ListenControl.js'
import type { PhoneListening } from '../phoneListening.js'
import './tokens.css'
import './dock.css'

/** The band's links: settings holds the thread's ancestry, the family's head first. */
export interface BandNav {
  ancestry?: readonly Ancestor[]
  /** Opens the constitution's own page, from the console's menu. */
  constitution?: () => void
}

/** A fiber's own acts, drawn wherever a row stands for it: its lifecycle verbs, its conversation and its settings. */
export interface FiberActs {
  readonly el: HTMLElement
  /** Follow the fiber's state: which verbs it offers, and in what words. */
  paint(): void
  dispose(): void
}

/** What each lifecycle verb but Rest asks of the undo queue. */
const VERB_VERDICT = { review: 'awaitingReview', temper: 'tempered', discard: 'composted' } as const

/** Settings provenance: agent, office and host, with no office repeating the name. */
export function bandFacts(card: KanbanCard): string {
  const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const role = card.shuttleRole && slug(card.shuttleRole) !== slug(card.name) ? card.shuttleRole : undefined
  return [card.workerAgent ?? card.shuttleAgent, role, card.shuttleHost ?? card.originId].filter(Boolean).join(' · ')
}

export interface DockOptions {
  voice?: { controller: import('../voice.js').Voice }
  phone?: PhoneListening
  /** Opens the Rest popover on the button that asked for it. */
  onRest?: (card: KanbanCard, anchor: HTMLElement) => void
  /** Releases the boot quarantine on a held constitution's owning host. */
  onRelease?: (card: KanbanCard) => void
  /** The surface shows the conversation itself: a send keeps the human here rather than opening the worker's terminal. */
  keepPlace?: boolean
  /** The human sent a message or started a worker from this console, and the daemon took it. */
  onSent?: () => void
}

/** What a surface beside the reader asks of its own console. */
export type ConsoleOptions = Pick<DockOptions, 'keepPlace' | 'onSent'>

/**
 * The console: the one chat bar of the board, docked at the bottom of the
 * reader under a constitution's pages and of each Channels pane. Two lines
 * that stay in place while what is above them changes. The first is identity
 * and navigation: back, the name (its channel's handle before its slug), the
 * context meter, the menu of the fiber's acts (its lifecycle verbs, its
 * conversation, its page and its settings), and ×. The second is the message
 * box, with Listen, Send and New session inside it. A row that stands for a
 * fiber draws the same acts as a strip ({@link actsFor}).
 */
export class Dock {
  private root: HTMLElement | null = null
  /** The band's × returns directly to the Desk, never a lifecycle write. */
  private ancestry: HTMLElement | null = null
  /** The settings dropdown of a console the reader does not seat. */
  private settingsMenu: SettingsMenu | null = null
  private card: KanbanCard | null = null
  /** The card as the board last gave it, whole: what the acts, the figures and Listen read. */
  private actionCard: KanbanCard | null = null
  /** Opens the console's fiber's own page, from its menu's Constitution. */
  private openConstitution: (() => void) | null = null
  /** The reader seats the console under its page and opens its settings as a sheet; without a seat the acts draw no ⚙. */
  private seated = true
  /** Every fiber's acts drawn now, by its repaint: the band's and each row's. */
  private readonly liveActs = new Set<() => void>()
  /** Opens the settings sheet for a fiber, under the control that asked; null while no band is built, and the acts draw no ⚙. */
  private settingsFor: ((card: KanbanCard, opener: HTMLElement) => void) | null = null
  private listen: ListenControl | null = null
  private voiceStrip: VoiceStrip | null = null
  private disposers: (() => void)[] = []
  private dismissConversation: (() => boolean) | null = null
  private errorEl: HTMLElement | null = null
  /** A session verb is in flight; every verb holds until it lands. */
  private starting = false
  /** Typed-input ids: a retried send keeps its message's id. */
  private readonly messageIds = new HumanMessageIds()
  private actPaint: (() => void) | null = null
  private worker: WorkerActions | null = null
  /** The card's settings and sessions, drawn as a sheet; null while no band is built. */
  private ledger: SettingsLedger | null = null
  private readonly usageTracker: SessionUsageTracker
  private epoch = 0
  private readonly shuttleBase: string
  private readonly onSaved: () => void
  private readonly onTransition: (card: KanbanCard, target: Verdict) => void
  private queueVerdict?: (card: KanbanCard, target: Verdict) => void
  private readonly onOpenWorker?: WorkerOpener
  private readonly phone: PhoneListening | undefined
  private readonly voice: DockOptions['voice']
  private readonly onRest?: (card: KanbanCard, anchor: HTMLElement) => void
  private readonly onRelease?: (card: KanbanCard) => void
  private readonly keepPlace: boolean
  private readonly onSent?: () => void
  private fiberSlug?: FiberSlug
  private channelOf?: (card: KanbanCard) => string | undefined

  constructor(
    shuttleBase: string,
    onChanged: () => void,
    onTransition?: (card: KanbanCard, target: Verdict) => void,
    onWorkerOpen?: (tmuxSessionName: string, shuttleHost?: string) => void,
    opts: DockOptions = {},
  ) {
    this.shuttleBase = shuttleBase
    this.usageTracker = new SessionUsageTracker(shuttleBase, () => this.actPaint?.())
    this.onSaved = onChanged
    this.onTransition = onTransition ?? (() => {})
    this.onOpenWorker = onWorkerOpen
    this.phone = opts.phone
    this.voice = opts.voice
    this.onRest = opts.onRest
    this.onRelease = opts.onRelease
    this.keepPlace = opts.keepPlace ?? false
    this.onSent = opts.onSent
  }

  setFiberSlug(fiberSlug: FiberSlug): void { this.fiberSlug = fiberSlug }
  /** Names the channel a fiber speaks in, for the console's head. */
  setChannelOf(channelOf: (card: KanbanCard) => string | undefined): void { this.channelOf = channelOf }

  /** The band's element, built on first use so controls can be exercised without a page. */
  get el(): HTMLElement {
    if (!this.root) {
      this.root = document.createElement('div')
      this.root.className = 'ws-dock'
      this.root.dataset.part = 'act'
      this.root.dataset.act = 'band'
      this.root.tabIndex = -1
      this.root.addEventListener('click', event => event.stopPropagation())
    }
    return this.root
  }

  openSettings?: (content: HTMLElement, opener: HTMLElement) => void
  closeSettings?: (after: () => void) => void

  setNav(nav: BandNav): void {
    if (!this.ancestry) return
    paintAncestry(this.ancestry, nav.ancestry ?? [])
    this.openConstitution = nav.constitution ?? null
    this.actPaint?.()
  }

  get isOpen(): boolean { return this.card !== null }

  open(card: KanbanCard): void {
    const promoted = this.card !== null && !isAgentCard(this.card) && isAgentCard(card)
    if (this.card && (this.card.uid ?? this.card.id) === (card.uid ?? card.id) && this.card.originId === card.originId && !promoted) {
      this.syncRuntime(card)
      return
    }
    this.clear()
    // Controls share this copy, so a runtime poll updates confirmation and
    // opening targets without replacing the settings fields.
    this.card = { ...card }
    const view = this.card
    this.el.append(this.buildControls(view, isAgentCard(view)))
    this.syncRuntime(card)
  }

  /** Forget the card and its controls. */
  reset(): void { this.clear() }

  private clear(): void {
    this.epoch++
    this.dismissConversation?.()
    this.dismissConversation = null
    this.listen?.dispose()
    this.listen = null
    this.voiceStrip = null
    for (const dispose of this.disposers.splice(0)) dispose()
    this.card = this.actionCard = null
    this.settingsFor = this.openConstitution = null
    this.repaintActs()
    this.starting = false
    this.errorEl = this.ledger = null
    this.actPaint = null
    this.usageTracker.reset()
    this.root?.replaceChildren()
    this.ancestry = null
    this.worker = null
    this.settingsMenu?.dispose()
    this.settingsMenu = null
  }

  handleEscape(): boolean {
    if (this.listen?.dismiss()) return true
    if (dismissSelectPicker()) return true
    return !!(this.dismissConversation?.() || this.ledger?.dismiss())
  }

  /** What is typed in the message box, for a caller that keeps drafts by whom they go to. */
  get draft(): string { return this.worker?.message ?? '' }
  set draft(text: string) { if (this.worker) this.worker.message = text }
  /** Puts the caret in the message box. */
  focus(): void { this.worker?.focus() }

  /** Repaint the destination beside Listen. */
  private paintVoice(): void {
    const status = this.voice?.controller.status ?? null
    const spoken = status?.destination ?? status?.target, typed = this.actionCard
    const here = !!spoken && !!typed && (spoken.fiber_id === typed.uid || spoken.fiber_id === typed.id) && (spoken.origin ?? null) === (typed.originId ?? null)
    this.voiceStrip?.paint(voiceLine(status, (fiber, origin) => this.fiberSlug?.(fiber, origin)), here)
  }

  /**
   * Where the conversation is for this card: the remembered destination or the
   * best usable one, or, on a desktop with no worker up, the past session
   * reopened in a terminal on its host. A link the human chose still wins over
   * reopening. Null when there is nowhere to go.
   */
  private openRexOnPhone(card: KanbanCard): () => void {
    return () => {
      const who = slug(card)
      void go(this.shuttleBase, { uid: card.uid ?? card.id, host: card.originId ?? card.shuttleHost ?? '' }, { platform: 'ios' }).then(
        answer => {
          if (answer.went) showToast(`Switched Rex to ${who}`, 'success')
          else showToast(answer.place === 'none' ? `${who} is not running.` : 'Rex on iPhone is not connected.', 'error')
        },
        (error: unknown) => showToast(error instanceof Error ? error.message : String(error), 'error'),
      )
    }
  }

  private conversationRoute(card: KanbanCard): { reopen: false; destination: ConversationDestination } | { reopen: true } | null {
    const destination = resolveDestination(conversationDestinations(card, conversationDevice(), this.onOpenWorker, this.openRexOnPhone(card)))
    if (conversationDevice().desktop && card.sessionUuid && !hasLiveWorker(card) && destination?.id !== conversationOpening()) return { reopen: true }
    return destination ? { reopen: false, destination } : null
  }

  /** Whether `c` and the band's console have somewhere to take the human. */
  canOpenConversation(card: KanbanCard): boolean { return this.conversationRoute(card) !== null }

  /**
   * Take the human to the conversation ({@link conversationRoute}). A reopening
   * sends nothing and starts no turn, and it leaves the card's lifecycle alone,
   * so it holds in every column. This is the explicit act (`c`, the band's
   * console, a Desk row's menu); a click on a row opens its view instead.
   */
  openConversation(card: KanbanCard): boolean {
    const route = this.conversationRoute(card)
    if (!route) return false
    if (route.reopen) void attachConversation(this.shuttleBase, { session: card.sessionUuid!, shuttle_host: card.shuttleHost ?? null }, message => showToast(message, 'error'))
    else openDestination(route.destination)
    return true
  }

  /**
   * The band's console: opens the card's conversation as `c` does.
   * A destination with an address is a native link, so app schemes and web
   * links keep their gesture semantics; long-press or right-click picks
   * another destination.
   */
  private buildConsole(target: () => KanbanCard): { el: HTMLAnchorElement; paint: () => void; dispose: () => void } {
    const el = document.createElement('a')
    el.className = 'ws-header-icon ws-acts-console'
    el.dataset.part = 'console'
    el.tabIndex = 0
    el.innerHTML = headerIcon('console')
    el.addEventListener('click', event => {
      event.stopPropagation()
      if (el.hasAttribute('href')) return
      event.preventDefault()
      this.openConversation(target())
    })
    el.addEventListener('keydown', event => {
      if (el.hasAttribute('href') || (event.key !== 'Enter' && event.key !== ' ')) return
      event.preventDefault(); el.click()
    })
    const dispose = attachConversationPicker(el, () => {
      const card = target()
      return conversationDestinations(card, conversationDevice(), this.onOpenWorker, this.openRexOnPhone(card))
    })
    const paint = (): void => {
      const card = target(), route = this.conversationRoute(card)
      el.hidden = !route
      const href = route && !route.reopen ? route.destination.href : undefined
      // One anchor serves every destination, so each paint starts from a bare link.
      el.removeAttribute('href'); el.removeAttribute('target'); el.removeAttribute('rel')
      if (href) { linkDestination(el, href); el.removeAttribute('role') }
      else el.setAttribute('role', 'button')
      if (!route) return
      const who = slug(card)
      const label = route.reopen
        ? `Reopen ${who}'s last session${card.shuttleHost ? ` on ${card.shuttleHost}` : ''}`
        : `Open ${who}'s conversation in ${route.destination.label}`
      el.setAttribute('aria-label', `${label} (c)`)
      el.title = route.reopen ? `${label} (c)` : `${label} (c)\nLong-press or right-click to choose where to open.`
    }
    return { el, paint, dispose }
  }

  /**
   * A fiber's acts, for whatever draws a head for it: its session pair, its
   * conversation (as `c` opens it) and its settings sheet, then, where
   * `verbs` (a constitution's view, the one place a verdict is given), its
   * lifecycle verbs as one button ({@link verbButton}). The whole strip is
   * the fiber's verdict host, so an undo window takes its place, unless
   * `host` is false: a strip standing inside a host of its own.
   */
  actsFor(target: () => KanbanCard, { host = true, verbs: lifecycle = true } = {}): FiberActs {
    const el = document.createElement('span')
    el.className = 'ws-fiber-acts'
    el.dataset.part = 'acts'
    el.setAttribute('role', 'group')
    const verbs = lifecycle ? this.verbButton(target) : null
    const conversation = this.buildConsole(target)
    const settings = document.createElement('button')
    settings.type = 'button'
    settings.className = 'ws-header-icon ws-acts-settings'
    settings.dataset.part = 'settings'
    settings.innerHTML = headerIcon('settings')
    settings.setAttribute('aria-haspopup', 'true')
    settings.setAttribute('aria-expanded', 'false')
    settings.addEventListener('click', () => this.settingsFor?.(target(), settings))
    const session = document.createElement('span')
    session.className = 'ws-acts-session'
    session.append(conversation.el, settings)
    el.append(session, ...verbs ? [verbs.el] : [])
    const paint = (): void => {
      const card = target(), who = slug(card)
      if (host) markVerdictHost(el, card)
      el.setAttribute('aria-label', `${who}'s acts`)
      verbs?.paint(card, who)
      conversation.paint()
      settings.hidden = !this.seated || !this.settingsFor || !!card.from
      settings.title = `Settings for ${who}`
      settings.setAttribute('aria-label', settings.title)
    }
    paint()
    this.liveActs.add(paint)
    return { el, paint, dispose: () => { this.liveActs.delete(paint); conversation.dispose() } }
  }

  /**
   * A fiber's lifecycle verbs as one button: its face is the verb that fits
   * the fiber's state ({@link leadVerb}), and a caret on the same pill opens a
   * menu of the rest, each with its key, and, for a launch the daemon holds
   * at boot, Release boot quarantine. The set is the lifecycle model's
   * ({@link lifecycleVerbsFor}); Discard and Retire only ever sit in the menu.
   */
  private verbButton(target: () => KanbanCard): { el: HTMLElement; paint(card: KanbanCard, who: string): void } {
    const el = document.createElement('span')
    el.className = 'ws-acts-verbs'
    el.setAttribute('role', 'group')
    const face = document.createElement('button')
    face.type = 'button'
    const more = document.createElement('button')
    more.type = 'button'
    more.className = 'ws-verb-more'
    more.innerHTML = headerIcon('more')
    more.setAttribute('aria-haspopup', 'menu')
    more.setAttribute('aria-expanded', 'false')
    el.append(face, more)
    let offered: LifecycleVerb[] = [], lead: LifecycleVerb | undefined, drawn = ''
    const act = (verb: LifecycleVerb, anchor: HTMLElement): void => {
      const card = target()
      if (verb === 'rest') this.onRest?.(card, anchor)
      else this.verdict(card, VERB_VERDICT[verb])
    }
    face.addEventListener('click', () => { if (lead) act(lead, face) })
    more.addEventListener('click', () => {
      const card = target(), box = el.getBoundingClientRect()
      const release = card.held && this.onRelease ? [{ label: 'Release boot quarantine', run: () => this.onRelease!(card) }] : []
      openActionMenu(more, [...offered.filter(verb => verb !== lead).map(verb => ({
        label: verbSpec(verb, card).label,
        dress: (item: HTMLButtonElement) => { dressVerb(item, verb, card) },
        run: () => act(verb, el),
      })), ...release], `${slug(card)}'s other verbs`, { x: box.left, y: box.bottom + 4 })
    })
    const paint = (card: KanbanCard, who: string): void => {
      offered = lifecycleVerbsFor(card, !!this.onRest)
      lead = leadVerb(card, offered)
      const rest = offered.filter(verb => verb !== lead), release = !!card.held && !!this.onRelease
      el.hidden = !offered.length && !release
      el.setAttribute('aria-label', `${who}'s verbs`)
      face.hidden = !lead
      more.hidden = !rest.length && !release
      const words = [...rest.map(verb => `${verbSpec(verb, card).label} (${VERB_KEY[verb]})`), ...release ? ['Release boot quarantine'] : []].join(', ')
      more.title = `More: ${words}`
      more.setAttribute('aria-label', `More verbs for ${who}: ${words}`)
      if (!lead) return
      const spec = verbSpec(lead, card)
      face.className = `ws-verb-face ${spec.cls}`
      labelVerb(face, lead, card, who)
      if (drawn === `${spec.icon}:${spec.label}`) return
      drawn = `${spec.icon}:${spec.label}`
      face.innerHTML = headerIcon(spec.icon)
      const word = document.createElement('span'); word.className = 'ws-verb-word'; word.textContent = spec.label
      face.append(word)
    }
    return { el, paint }
  }

  /** A worker's own line for an opening message, Resume and New session, for a page to seat beside that worker. */
  workerActionsFor(card: KanbanCard): WorkerActions {
    return new WorkerActions(card, (target, mode, message, word, images) => this.startSession(target, mode, word, undefined, message, images), { emptyEnter: !this.keepPlace })
  }

  /** The page above already carries the target's page and acts (a constitution's view): the console shows none of its own, save a verdict's undo. */
  setEchoed(echoed: boolean): void { this.el.toggleAttribute('data-echoed', echoed) }

  /** The band shares the workspace's identity-keyed undo queue. */
  setVerdictQueue(queue?: (card: KanbanCard, target: Verdict) => void): void {
    this.queueVerdict = queue
  }

  verdict(card: KanbanCard, target: Verdict): void {
    if (this.queueVerdict) this.queueVerdict(card, target)
    else if (confirmWorkerStop(card, target)) this.commitVerdict(card, target)
  }

  /** Only the expired undo queue calls this in the workspace. */
  commitVerdict(card: KanbanCard, target: Verdict): void {
    this.onTransition(card, target)
  }

  /** Refresh the band without replacing folded fields. */
  syncRuntime(card: KanbanCard | null): void {
    if (!card || !this.card ||
      (this.card.uid ?? this.card.id) !== (card.uid ?? card.id) || this.card.originId !== card.originId) return
    const incoming = this.actionCard = card
    for (const key of ['id', 'uid', 'path', 'fiberDir', 'feltStore', 'shuttleHost', 'shuttleProjectDir', 'sessionUuid', 'tmuxSession', 'terminalBackend', 'rexSession', 'sessionLink', 'runtimePhase', 'lastActivityAt', 'quietSince', 'launchError', 'workerState', 'workerAgent', 'dispatchedAt', 'handedOffAt', 'status', 'tempered', 'column', 'turn', 'effectiveHorizon', 'outcome', 'ask', 'workerStartedAt', 'originStale', 'tags'] as const) {
      Object.assign(this.card, { [key]: card[key] })
    }
    card = this.card
    this.ledger?.sync(incoming)
    this.followUsage()
    this.actPaint?.()
  }

  /** The figures follow the card's session, as the verbs do. */
  private followUsage(): void {
    const card = this.actionCard
    if (!card) return
    this.usageTracker.follow(card.sessionUuid, card.shuttleHost)
  }

  /** Whether the reader seats the console; without it the acts draw no ⚙. */
  setSeated(seated: boolean): void {
    if (this.seated === seated) return
    this.seated = seated
    this.repaintActs()
  }

  /** Repaint every fiber's acts drawn now, as the band they reach comes and goes. */
  private repaintActs(): void { for (const paint of this.liveActs) paint() }

  refreshConversationOpening(): void {
    this.repaintActs()
    this.actPaint?.()
    this.root?.querySelectorAll('.kbn-ctl-history').forEach((history) => {
      history.dispatchEvent(new Event(CONVERSATION_OPENING_CHANGED))
    })
  }

  /** The console menu's acts for a fiber: its conversation, its page and its settings. Its verdicts are its view's. */
  private bandActions(card: KanbanCard, anchor: HTMLElement): ConversationAction[] {
    const actions: ConversationAction[] = []
    const action = (label: string, icon: HeaderIcon, run: () => void): ConversationAction =>
      ({ label, dress: item => { dressAction(item, icon, label) }, run })
    if (this.conversationRoute(card)) actions.push(action('Open conversation', 'console', () => { this.openConversation(card) }))
    const page = this.openConstitution
    if (page) actions.push(action('Constitution', 'constitution', page))
    const settings = this.settingsFor
    if (settings && !card.from) actions.push(action('Settings', 'settings', () => settings(card, anchor)))
    return actions
  }

  private buildControls(card: KanbanCard, shuttleManaged: boolean): HTMLElement {
    const body = document.createElement('div')
    body.className = 'ws-dock-body'
    const statusEl = document.createElement('span')
    statusEl.className = 'kbn-detail-save-status'
    statusEl.setAttribute('aria-live', 'polite')
    const errorEl = this.errorEl = document.createElement('div')
    errorEl.className = 'kbn-detail-error'
    errorEl.setAttribute('role', 'alert')
    errorEl.style.display = 'none'
    const ledger = this.ledger = new SettingsLedger(this.shuttleBase, statusEl, errorEl, () => this.onSaved())
    this.disposers.push(() => ledger.dispose())
    let sheetCard = card
    let sheet = ledger.sheet(card, shuttleManaged, true)
    const foot = document.createElement('div')
    foot.className = 'kbn-ctl-foot ws-band-status'
    foot.append(errorEl, statusEl)
    const target = (): KanbanCard => this.actionCard ?? card
    const worker = this.worker = this.workerActionsFor(card)
    this.disposers.push(() => worker.dispose())
    // The keyboard of a phone rises over the bottom of the screen; the console stays above it.
    this.disposers.push(bindAvoidKeyboard(this.el))

    // A single settings sheet owns configuration and history.
    const drawer = document.createElement('div')
    drawer.className = 'ws-band-drawer'
    drawer.hidden = true
    const settingsSection = document.createElement('section')
    settingsSection.className = 'ws-band-section'
    settingsSection.setAttribute('aria-label', 'Settings')
    const sheetName = document.createElement('p')
    sheetName.className = 'ws-band-sheet-name'
    sheetName.hidden = true
    settingsSection.append(sheetName, sheet.settings)
    const sessionsSection = document.createElement('section')
    sessionsSection.className = 'ws-band-section'
    sessionsSection.setAttribute('aria-label', 'Sessions')
    const firstHistory = sheet.history()
    if (firstHistory) sessionsSection.append(firstHistory)
    drawer.append(settingsSection, sessionsSection)
    // The sheet is drawn for the fiber whose ⚙ asked; the band's own card keeps its sheet in step with runtime polls.
    this.settingsFor = (act, opener) => {
      if ((act.uid ?? act.id) !== (sheetCard.uid ?? sheetCard.id) || act.originId !== sheetCard.originId) {
        const own = (act.uid ?? act.id) === (card.uid ?? card.id) && act.originId === card.originId
        sheetCard = act
        sheet = ledger.sheet(own ? card : { ...act }, own ? shuttleManaged : isAgentCard(act), own)
        sheetName.textContent = own ? '' : act.name
        sheetName.hidden = own
        // The band's own ancestry and facts stay with the band's card.
        drawer.toggleAttribute('data-thread', !own)
        settingsSection.replaceChildren(sheetName, sheet.settings)
        const history = sheet.history()
        sessionsSection.replaceChildren(...(history ? [history] : []))
      }
      sessionsSection.hidden = !act.uid
      if (sheet.ledger.hidden) sheet.toggle.click()
      const unfold = sessionsSection.querySelector<HTMLButtonElement>('.kbn-ctl-history-toggle')
      if (unfold?.getAttribute('aria-expanded') !== 'true') unfold?.click()
      if (this.openSettings) this.openSettings(drawer, opener)
      else (this.settingsMenu ??= new SettingsMenu()).show(drawer, opener, this.el)
    }
    const facts = document.createElement('p'); facts.className = 'ws-header-facts'
    drawer.append(facts)
    const header = document.createElement('header')
    header.className = 'ws-band-head'
    header.dataset.part = 'band-header'
    const title = document.createElement('h1')
    title.className = 'ws-band-title'
    title.dataset.part = 'fiber-title'
    const titleRoot = document.createElement('span')
    titleRoot.className = 'ws-band-channel'
    const titleThread = document.createElement('span')
    titleThread.className = 'ws-band-thread'
    title.append(titleRoot, titleThread)
    const ancestry = this.ancestry = document.createElement('nav')
    ancestry.className = 'ws-settings-ancestry'
    ancestry.hidden = true
    drawer.prepend(ancestry)
    const contextFact = document.createElement('span')
    contextFact.dataset.part = 'context'
    const cacheFact = document.createElement('span')
    cacheFact.className = 'ws-band-cache'
    cacheFact.dataset.part = 'cache'
    const meter = document.createElement('span')
    meter.className = 'ws-band-meter'
    meter.dataset.part = 'context-meter'
    meter.append(contextFact, cacheFact)
    // A console no one can see (a Channels pane closed or without a worker) reads nothing.
    const usageRefresh = window.setInterval(() => {
      if (document.hidden || this.el.closest('[hidden]')) return
      const act = target()
      this.usageTracker.refresh(act.sessionUuid, act.shuttleHost)
    }, USAGE_REFRESH_MS)
    this.disposers.push(() => window.clearInterval(usageRefresh))
    const identity = document.createElement('div'); identity.className = 'ws-band-identity'
    identity.append(title, meter)
    // The fiber's acts wait behind one control, which is also where a verdict's undo stands.
    const acts = document.createElement('span')
    acts.className = 'ws-band-acts'
    const menu = document.createElement('button')
    menu.type = 'button'
    menu.className = 'ws-header-icon ws-band-menu'
    menu.dataset.part = 'band-menu'
    menu.innerHTML = headerIcon('actions')
    menu.setAttribute('aria-haspopup', 'menu')
    menu.setAttribute('aria-expanded', 'false')
    menu.addEventListener('click', () => {
      const act = target()
      openActionMenu(menu, this.bandActions(act, menu), `${slug(act)}'s acts`)
    })
    acts.append(menu)
    // Where the head has room, the menu's acts stand as buttons: the conversation first, settings, then the constitution.
    const shown = this.actsFor(target, { host: false, verbs: false })
    this.disposers.push(() => shown.dispose())
    const page = document.createElement('button')
    page.type = 'button'
    page.className = 'ws-header-icon ws-band-page'
    page.dataset.part = 'constitution'
    page.innerHTML = headerIcon('constitution')
    page.addEventListener('click', () => this.openConstitution?.())
    const buttons = document.createElement('span')
    buttons.className = 'ws-band-buttons'
    buttons.append(shown.el, page)
    acts.prepend(buttons)
    if (this.voice && shuttleManaged) {
      this.listen = new ListenControl({
        card: () => this.actionCard ?? card, voice: this.voice.controller, phone: this.phone, shuttleBase: this.shuttleBase,
        fiberSlug: (fiber, origin) => this.fiberSlug?.(fiber, origin),
      })
    }
    // Listen keeps its own slot at the head of the box's tools; the strip beside it says where spoken words go.
    const voiceStrip = this.voiceStrip = new VoiceStrip()
    const unsubscribe = this.voice?.controller.subscribe(() => this.paintVoice())
    if (unsubscribe) this.disposers.push(unsubscribe)
    this.paintVoice()
    if (this.listen) worker.seat(this.listen.el, voiceStrip.el)
    header.append(identity, acts)
    // The settings sheet waits hidden in the console until its dropdown opens on it.
    body.append(header, worker.el, drawer, foot)
    this.actPaint = () => {
      this.el.dataset.column = card.column
      const act = target()
      // Slugs throughout: the channel's chair, then whom the box speaks to, as one path.
      const channel = this.channelOf?.(act)
      const root = channel && channel !== slug(act) ? `${channel}/` : ''
      if (titleRoot.textContent !== root) titleRoot.textContent = root
      if (titleThread.textContent !== slug(act)) titleThread.textContent = slug(act)
      title.title = act.name
      this.paintVoice()
      const usage = this.usageTracker.usage
      paintUsage(contextFact, cacheFact, usage, act.workerAgent ?? act.shuttleAgent)
      meter.hidden = contextFact.hidden && cacheFact.hidden
      const warm = warmUntil(usage)
      const hit = usage?.hit_share === undefined ? undefined : Math.round(usage.hit_share * 100)
      const saidFacts = [bandFacts(card), ...(hit === undefined ? [] : [`${hit}% cached`])].join(' · ')
      if (facts.textContent !== saidFacts) facts.textContent = saidFacts
      facts.title = hit === undefined ? '' : `The session's recent turns read ${hit}% of their context tokens from the prompt cache`
      facts.hidden = !facts.textContent
      worker.update(act, warm !== undefined ? `cache warm until ${clockTime(warm)}` : '')
      markVerdictHost(acts, act)
      page.hidden = !this.openConstitution
      page.title = `Constitution · ${slug(act)}`
      page.setAttribute('aria-label', page.title)
      menu.title = `${slug(act)}'s acts`
      menu.setAttribute('aria-label', menu.title)
    }
    this.actPaint()
    this.repaintActs()
    return body
  }

  /** A review goes to the live worker through force dispatch, without start authority. */
  async sendReview(card: KanbanCard, message: string): Promise<void> {
    await sendWorkerReview(this.shuttleBase, this.messageIds, card, message)
    this.onSaved()
  }

  /**
   * One force dispatch with the resume intent. The
   * daemon resolves the session to resume from the fiber's
   * `shuttle.session_uuid`, falling back to fresh when there is nothing to
   * resume. `projectDir` is a directory the human confirmed in the prompt a
   * refused start raised ({@link showStartPrompt}). A worker that starts opens
   * on the desktop, where the human talks to it.
   */
  private async startSession(card: KanbanCard, mode: SessionMode, word?: HTMLElement, projectDir?: string, message = '', images: PastedImage[] = []): Promise<boolean> {
    if (this.starting || (mode === 'fresh' && !confirmCut(card))) return false
    const epoch = this.epoch
    const original = word?.textContent ?? ''
    if (word) word.textContent = message || images.length ? 'Sending…' : mode === 'previous' ? 'Resuming…' : 'Starting…'
    this.starting = true
    this.actPaint?.()
    const inBand = (): boolean => {
      const target = this.actionCard
      return !!target && (target.uid ?? target.id) === (card.uid ?? card.id) && target.originId === card.originId
    }
    const showError = (message: string): void => {
      if (!inBand()) { showToast(message, 'error'); return }
      if (epoch !== this.epoch || !this.errorEl) return
      this.errorEl.textContent = message
      this.errorEl.style.display = ''
    }
    if (inBand() && this.errorEl) this.errorEl.style.display = 'none'
    try {
      const result = await dispatchWorkerStart(this.shuttleBase, this.messageIds, card, mode, { message, images, projectDir })
      if (result.ok) {
        this.onSaved()
        this.onSent?.()
        if (result.tmuxSession && !coarsePointer() && !this.keepPlace) this.onOpenWorker?.(result.tmuxSession, card.originId)
        return true
      }
      if (inBand() && result.needsProjectDir && epoch === this.epoch) this.showStartPrompt(card, result.needsProjectDir, mode, message, images)
      else if (result.error) showError(result.error)
      return false
    } finally {
      if (word) word.textContent = original
      if (epoch === this.epoch) { this.starting = false; this.actPaint?.() }
    }
  }

  /**
   * Answer a start refused for want of a project directory in place: the
   * owning host's reason and a directory field, prefilled from the nearest
   * ancestor's `project_dir` when the card has one. Start retries the launch
   * mode with the confirmed directory.
   */
  private showStartPrompt(card: KanbanCard, body: DispatchFailureBody, mode: SessionMode, message = '', images: PastedImage[] = []): void {
    const errorEl = this.errorEl
    if (!errorEl) return
    const epoch = this.epoch
    const prompt = buildProjectDirPrompt({
      reason: dispatchFailureMessage(body, 'The start was refused.'),
      host: body.host ?? card.shuttleHost,
      suggestion: card.inheritedProjectDir,
      onStart: dir => {
        void this.startSession(card, mode, undefined, dir, message, images).then(ok => {
          if (ok || epoch !== this.epoch || !errorEl.contains(prompt)) return
          const retry = prompt.querySelector<HTMLButtonElement>('button')
          if (retry) retry.disabled = false
        })
      },
    })
    errorEl.replaceChildren(prompt)
    errorEl.style.display = ''
  }
}
