// The settings sheet of a console's card: what its next launch reads, its due
// day and parent, and its sessions, each change written as it is made.

import { agentFact } from '../agentFact.js'
import {
  buildKindScheduleControls,
  ctlButton,
  ctlField as field,
  ctlToggle,
  loadAgentPicker,
  SaveStatusQueue,
  type AgentAxes,
} from '../workerSettingsControls.js'
import { canOpenDesktopApp } from '../conversationLinks.js'
import { hasLiveWorker, type KanbanCard, type ShuttleKind } from '../KanbanTypes.js'
import { isAgentCard } from '../KanbanModalShared.js'
import { postDaemonJson } from '../daemonApi.js'
import { fetchFiberIndex, filterParentCandidates } from '../fiberSearch.js'
import { buildSessionHistory } from '../sessionHistory.js'
import { coarsePointer } from '../mobile.js'
import { formatDue } from '../KanbanSurfaces.js'
import { clockTime, dayClock, dueCivilDay, formatSpanMinutes, instantMs, instantStamp, isoDayLocal } from '../../sdk/civilDay.js'
import { HostMoveControl } from './HostMoveControl.js'
import { timeEl } from '../elements/time.js'
import '@ui-sdk/web/autocomplete'
import { anchorSelect } from './selectPicker.js'

export interface SessionWindow {
  text: string
  /** A live worker's launch, drawn after the text as the elements' time. */
  at?: number
  /** `clean`: the run ended on the worker's own handoff stamp (the verdigris
   *  ✓). `unclean`: it stopped without one. `running`: a worker is still up. */
  state: 'running' | 'clean' | 'unclean'
  /** Full localized instants for the hover. */
  title: string
}

/**
 * The session window: when the last worker launched, when it handed off, and
 * how long it held the fiber — the right-hand reading on the settings strip.
 *
 *   14:02 → 17:38 · 3h 36m            — a clean, concluded run (✓ beside it)
 *   Aug 4 14:02 → 17:38 · 3h 36m      — the same run, days ago
 *   launched 12m ago                  — a worker still running, its clock time on hover
 *   14:02 · no handoff                — it stopped without stamping one
 *
 * A DAY appears in front of a time exactly when the bare time would mislead:
 * on the dispatch when the run didn't start today, and on the handoff when it
 * concluded on a later day than it started (a run over midnight). Otherwise the
 * times stand alone — most runs are today's, and "Aug 8" on every one of them
 * would be noise you learn to skip, which is how the one that matters gets
 * skipped too.
 *
 * Both instants ride the composite feed inside felt's `shuttle` map
 * (`shuttle.runtime.dispatched_at` / `handed_off_at`), so this needs nothing
 * from the daemon. Returns null with no `dispatched_at` — a fiber that has
 * never run has no window to show.
 *
 * A `handed_off_at` EARLIER than `dispatched_at` is the previous run's stamp,
 * not this one's (the daemon's own `last_serviced` guard turns on the same
 * comparison). Reading it as this run's handoff would print a negative
 * duration and a ✓ on a run that never finished, so it reads as no handoff.
 *
 * Pure, and exported for the tests: everything here is a formatting decision
 * over two instants and the clock.
 */
export function sessionWindow(
  card: Pick<KanbanCard, 'dispatchedAt' | 'handedOffAt' | 'workerState'>,
  nowMs: number = Date.now(),
): SessionWindow | null {
  const dispatched = instantMs(card.dispatchedAt)
  if (dispatched === undefined) return null
  const handedOff = instantMs(card.handedOffAt)
  const concluded = handedOff !== undefined && handedOff >= dispatched

  const startedToday = isoDayLocal(dispatched) === isoDayLocal(nowMs)
  const start = startedToday ? clockTime(dispatched) : dayClock(dispatched)

  if (hasLiveWorker(card)) {
    return {
      text: 'launched ',
      at: dispatched,
      state: 'running',
      title: `Worker launched ${instantStamp(dispatched)} and is still running.`,
    }
  }
  if (concluded && handedOff !== undefined) {
    const spannedMidnight = isoDayLocal(handedOff) !== isoDayLocal(dispatched)
    const end = spannedMidnight ? dayClock(handedOff) : clockTime(handedOff)
    // Sub-minute runs read `0m` rather than seconds: the pair of clock times
    // already tells that story, and this figure is for scale.
    const span = formatSpanMinutes(Math.max(0, Math.round((handedOff - dispatched) / 60_000)))
    return {
      text: `${start} → ${end} · ${span}`,
      state: 'clean',
      title:
        `Launched ${instantStamp(dispatched)}; ` +
        `handed off ${instantStamp(handedOff)}.`,
    }
  }
  return {
    text: `${start} · no handoff`,
    state: 'unclean',
    title:
      `Launched ${instantStamp(dispatched)}. The worker never stamped a ` +
      'handoff for this run — it was killed, crashed, or is still being reconciled.',
  }
}

/**
 * Whether the board places this card by its `due:` day. A standing
 * constitution is placed by its cron and is never sorted by due, so it
 * neither shows nor edits one.
 */
function placedByDue(card: Pick<KanbanCard, 'shuttleKind'>): boolean {
  return card.shuttleKind !== 'standing'
}

/**
 * What the folded settings strip says about a card, as data — the strip is a
 * reading of the fiber, not a label for the controls under it.
 *
 *   claude-fable medium · weekdays 9:00 · ada-workstation:~/dev/felt   Sep 26 01:38 → 02:40 · 1h 2m ✓
 *
 * `actor` is the agent id (cobalt) on a shuttle card and `me` (cinnabar) on a
 * human one, the same word the board card prints. `seat` names the role a
 * seat belongs to (`seat of vizier`). `cadence` is said only when
 * it isn't the default: a standing constitution speaks its cron, a one-shot
 * says nothing. `place` is `host:dir` with the home directory
 * folded to `~`. `due` is dropped where the board never reads it
 * ({@link placedByDue}).
 */
export interface StripFacts {
  actor: { text: string; agent: boolean }
  effort?: string
  chrome: boolean
  ultracode: boolean
  seat?: { text: string; title: string }
  cadence?: { text: string; title?: string }
  place?: { text: string; title: string }
  due?: string
  run: SessionWindow | null
}

export function stripFacts(card: KanbanCard, nowMs: number = Date.now()): StripFacts {
  const agent = isAgentCard(card)
  let cadence: StripFacts['cadence']
  if (card.shuttlePulse) {
    const window = card.shuttlePulse.window
      ? ` · ${card.shuttlePulse.window.start}–${card.shuttlePulse.window.end} ${card.shuttlePulse.window.tz}`
      : ''
    const pulse = card.shuttlePulseRuntime
    const next = pulse?.nextTick ? pulseTime(pulse.nextTick) : undefined
    const state = pulse?.state === 'scheduled' && next
      ? ` · next ${next}`
      : pulse?.state && pulse.state !== 'scheduled'
        ? ` · ${pulse.state}`
        : ''
    cadence = {
      text: `every ${card.shuttlePulse.every}${window}${state}`,
      title: pulse?.lastTick
        ? `Seat pulse; last tick ${pulseTime(pulse.lastTick)}${pulse.state ? `; ${pulse.state}` : ''}`
        : `Seat pulse${pulse?.state ? `; ${pulse.state}` : ''}`,
    }
  } else if (card.shuttleKind === 'standing' && card.shuttleSchedule) {
    const spoken = card.scheduleText
    cadence = spoken
      ? { text: spoken, title: `cron: ${card.shuttleSchedule}${card.shuttleTz ? ` (${card.shuttleTz})` : ''}` }
      : { text: card.shuttleSchedule }
  }
  const dir = card.shuttleProjectDir?.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
  const placeText = [card.shuttleHost, dir].filter(Boolean).join(':')
  const place = placeText
    ? { text: placeText, title: [card.shuttleHost, card.shuttleProjectDir].filter(Boolean).join(':') }
    : undefined
  return {
    actor: { text: agent ? (agentFact(card) ?? 'agent') : 'me', agent },
    effort: agent ? card.shuttleEffort : undefined,
    chrome: agent && card.shuttleChrome === true,
    ultracode: agent && card.shuttleUltracode === true,
    seat: card.shuttleSeat === true && card.shuttleRole
      ? { text: `seat of ${card.shuttleRole}`, title: `A seat of roles/${card.shuttleRole}: a worker here sits in that office.` }
      : undefined,
    cadence,
    place,
    due: card.due && placedByDue(card) ? formatDue(card.due) : undefined,
    run: sessionWindow(card, nowMs),
  }
}

function pulseTime(value: string): string {
  const instant = instantMs(value)
  return instant === undefined ? value : dayClock(instant)
}

/** {@link stripFacts} drawn: the facts on the left, the run window on the
 *  right — or on a line of its own where the dock is too narrow for both. */
function buildStrip(card: KanbanCard): HTMLElement {
  const facts = stripFacts(card)
  const strip = document.createElement('span')
  strip.className = 'kbn-ctl-strip'
  if (card.shuttlePulse) strip.classList.add('kbn-ctl-strip-pulse')
  const line = document.createElement('span')
  line.className = 'kbn-ctl-facts'
  strip.append(line)
  const put = (cls: string, text: string, title?: string, into: HTMLElement = line): HTMLElement => {
    const el = document.createElement('span')
    el.className = cls
    el.textContent = text
    if (title) el.title = title
    into.append(el)
    return el
  }
  const who = document.createElement('span')
  who.className = 'kbn-ctl-who'
  const actor = document.createElement('span')
  actor.className = facts.actor.agent ? 'kbn-ctl-agent' : 'kbn-ctl-you'
  actor.textContent = facts.actor.text
  who.append(actor)
  for (const extra of [facts.effort, facts.ultracode ? 'ultracode' : undefined, facts.chrome ? 'chrome' : undefined]) {
    if (!extra) continue
    const el = document.createElement('span')
    el.className = 'kbn-ctl-effort'
    el.textContent = extra
    who.append(el)
  }
  line.append(who)
  if (facts.seat) put('kbn-ctl-cadence kbn-ctl-seat', facts.seat.text, facts.seat.title)
  if (facts.cadence) put(`kbn-ctl-cadence${card.shuttlePulse ? ' kbn-ctl-pulse' : ''}`, facts.cadence.text, facts.cadence.title)
  if (facts.place) put('kbn-ctl-place', facts.place.text, facts.place.title)
  if (facts.due) put('kbn-ctl-due', `due ${facts.due}`)
  if (facts.run) {
    // A live worker's age is the elements' time; a finished run's clocks and span are set in its face.
    const run = put(facts.run.at === undefined ? 'kbn-ctl-run el-time' : 'kbn-ctl-run', facts.run.text, facts.run.title, strip)
    if (facts.run.at !== undefined) run.append(timeEl(facts.run.at, Date.now()))
    if (facts.run.state === 'clean') {
      const mark = document.createElement('span')
      mark.className = 'kbn-ctl-run-clean'
      mark.textContent = '✓'
      run.append(mark)
    } else if (facts.run.state === 'unclean') {
      run.classList.add('kbn-ctl-run-dirty')
    }
  }
  return strip
}

/**
 * The settings of one console, for as long as it shows its card: the folded
 * strip, the fields under it and the session history. Writes queue one behind
 * the other and say how they went in `statusEl` and `errorEl`.
 */
export class SettingsLedger {
  private readonly saves = new SaveStatusQueue()
  private settingStep: { key: string; run: () => void; timer: number } | null = null
  private searchDebounce: number | null = null
  private fiberIndex: Promise<Array<{ id: string; name: string }>> | null = null
  private searchRenderToken = 0
  private dismissParent: (() => boolean) | null = null
  private syncFields: ((view: KanbanCard) => void) | null = null
  private syncHistory: (() => void) | null = null
  private readonly disposers: Array<() => void> = []
  private disposed = false
  private readonly shuttleBase: string
  private readonly statusEl: HTMLElement
  private readonly errorEl: HTMLElement
  private readonly onSaved: () => void

  constructor(shuttleBase: string, statusEl: HTMLElement, errorEl: HTMLElement, onSaved: () => void) {
    this.shuttleBase = shuttleBase
    this.statusEl = statusEl
    this.errorEl = errorEl
    this.onSaved = onSaved
  }

  /** The console's own card moved: its sheet follows, but for a field being edited or saved. */
  sync(view: KanbanCard): void {
    this.syncFields?.(view)
    this.syncHistory?.()
  }

  /** Closes the parent search, if it is open. */
  dismiss(): boolean { return this.dismissParent?.() ?? false }

  dispose(): void {
    this.dismiss()
    this.disposed = true
    for (const dispose of this.disposers.splice(0)) dispose()
    if (this.searchDebounce !== null) window.clearTimeout(this.searchDebounce)
    if (this.settingStep) window.clearTimeout(this.settingStep.timer)
    this.searchRenderToken++
    this.saves.reset()
  }

  /**
   * The settings sheet for one card: its agent and card fields, then its
   * sessions. The console's `own` card keeps its sheet in step with runtime
   * polls; a thread's sheet is drawn fresh each time the gear opens it.
   */
  sheet(card: KanbanCard, shuttleManaged: boolean, own: boolean) {
    const settings = document.createElement('div')
    settings.className = 'kbn-detail-controls'
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'kbn-detail-controls-toggle'
    if (card.shuttlePulse) toggle.classList.add('kbn-detail-controls-toggle-pulse')
    toggle.setAttribute('aria-expanded', 'false')
    const name = document.createElement('span')
    name.className = 'kbn-ctl-sr'
    name.textContent = 'Settings'
    const chevron = document.createElement('span')
    chevron.className = 'kbn-detail-controls-chevron'
    chevron.setAttribute('aria-hidden', 'true')
    let strip = buildStrip(card)
    toggle.append(chevron, name, strip)
    const ledger = document.createElement('div')
    ledger.className = 'kbn-detail-controls-body kbn-ctl-ledger'
    ledger.hidden = true
    const watchers: Array<(view: KanbanCard) => void> = []
    const reflect = (patch: Partial<KanbanCard>): void => {
      Object.assign(card, patch)
      if (!own || this.disposed) return
      const next = buildStrip(card)
      strip.replaceWith(next)
      strip = next
      for (const watch of watchers) watch(card)
    }
    const reseeders: Array<() => void> = []
    const reseed = (fn: () => void): void => { reseeders.push(fn) }
    if (own) this.syncFields = (view) => {
      if (ledger.contains(document.activeElement) || this.saves.pending > 0 || this.settingStep) return
      for (const key of ['name', 'due', 'storedHorizon', 'isCycle', 'shuttleAgent', 'shuttleEffort', 'shuttleChrome', 'shuttleUltracode', 'shuttleKind', 'shuttleSchedule', 'shuttleTz', 'scheduleText', 'nextLaunchAt', 'inheritedProjectDir'] as const) {
        Object.assign(card, { [key]: view[key] })
      }
      for (const sync of reseeders) sync()
      reflect({})
    }
    ledger.append(
      this.workerFields(card, shuttleManaged, reflect, reseed),
      this.cardFields(card, reflect, fn => watchers.push(fn), reseed),
    )
    toggle.addEventListener('click', () => {
      ledger.hidden = !ledger.hidden
      toggle.setAttribute('aria-expanded', String(!ledger.hidden))
      settings.classList.toggle('kbn-detail-controls-open', !ledger.hidden)
      if (ledger.hidden) this.dismissParent?.()
    })
    settings.append(toggle, ledger)
    let history: HTMLElement | null = null
    const historyKey = (): string => JSON.stringify([card.uid, card.shuttleHost, hasLiveWorker(card), card.sessionUuid, card.tmuxSession, card.terminalBackend])
    let historyRevision = historyKey()
    const refreshHistory = (open: boolean): void => {
      if (!card.uid) return
      const focusToggle = document.activeElement === history?.querySelector('.kbn-ctl-history-toggle')
      const next = buildSessionHistory({
        shuttleBase: this.shuttleBase, uid: card.uid, fiberHost: card.shuttleHost,
        liveSession: hasLiveWorker(card) ? card.sessionUuid : undefined, liveTmux: card.tmuxSession, terminalBackend: card.terminalBackend,
        desktop: canOpenDesktopApp(navigator.userAgent, coarsePointer()),
        onError: message => this.showError(message),
      })
      history?.replaceWith(next)
      history = next
      const unfold = next.querySelector<HTMLButtonElement>('.kbn-ctl-history-toggle')!
      if (open) unfold.click()
      if (focusToggle) unfold.focus({ preventScroll: true })
      // Every unfold gets a fresh ledger and current attach/resume targets.
      unfold.addEventListener('click', event => {
        if (unfold.getAttribute('aria-expanded') === 'true') return
        event.stopImmediatePropagation()
        refreshHistory(true)
      }, true)
    }
    refreshHistory(false)
    if (own) this.syncHistory = () => {
      const revision = historyKey()
      if (revision === historyRevision) return
      historyRevision = revision
      refreshHistory(history?.classList.contains('kbn-ctl-history-open') ?? false)
    }
    return { settings, toggle, ledger, history: () => history }
  }

  /** Keyboard stepping settles before writing; direct edits commit immediately. */
  private deferSetting(key: string, run: () => void, keyboard: boolean): void {
    const pending = this.settingStep
    if (pending) {
      window.clearTimeout(pending.timer)
      this.settingStep = null
      if (pending.key !== key) pending.run()
    }
    if (!keyboard) { run(); return }
    const timer = window.setTimeout(() => { this.settingStep = null; run() }, 150)
    this.settingStep = { key, run, timer }
  }

  /**
   * The worker half of the ledger — what the next launch reads. Agent axes
   * (base × effort × chrome × ultracode × session) commit through `commitAxes` → the
   * daemon's `set-agent` action, which preserves session identity and review
   * history. Kind and schedule go through `livePatch` → `reshape`, which
   * rewrites the shape keys alone and leaves agent, status and outcome where
   * they are. None of it touches a running worker; a live session keeps the
   * settings it launched with.
   *
   * A card with no shuttle block shows only the agent it would be promoted
   * with, and the Promote verb.
   */
  private workerFields(
    card: KanbanCard,
    shuttleManaged: boolean,
    reflect: (patch: Partial<KanbanCard>) => void,
    reseed: (fn: () => void) => void,
  ): HTMLElement {
    const col = document.createElement('div')
    col.className = 'kbn-ctl-fields'

    const agentSelect = document.createElement('select')
    agentSelect.className = 'kbn-ctl-select kbn-ctl-agent-select'
    agentSelect.setAttribute('aria-label', 'Agent')
    // Until the registry answers, the select holds the card's own agent — the
    // value it will show once it does, so nothing flickers.
    agentSelect.append(new Option(card.shuttleAgent || '…', card.shuttleAgent ?? ''))

    // Effort options are the selected agent's concrete `effort_levels`. There
    // is deliberately no synthetic "default": an omitted fiber value resolves
    // to the registry's `default_effort`, so the control always names the
    // level dispatch will actually use.
    const effortSelect = document.createElement('select')
    effortSelect.className = 'kbn-ctl-select kbn-ctl-effort-select'
    effortSelect.setAttribute('aria-label', 'Effort')
    if (card.shuttleEffort) effortSelect.append(new Option(card.shuttleEffort, card.shuttleEffort))
    this.disposers.push(anchorSelect(agentSelect), anchorSelect(effortSelect))

    const chrome = ctlToggle('Chrome', 'kbn-ctl-chrome')
    chrome.input.checked = card.shuttleChrome === true
    // Until the registry says which agents take it, show a switch where it is on.
    chrome.label.hidden = !chrome.input.checked
    const ultracode = ctlToggle('Ultracode', 'kbn-ctl-ultracode')
    ultracode.input.checked = card.shuttleUltracode === true
    ultracode.label.hidden = !ultracode.input.checked

    if (!shuttleManaged) {
      const promote = ctlButton('Promote', 'kbn-ctl-send')
      promote.addEventListener('click', (e) => {
        e.stopPropagation()
        const agent = agentSelect.value.trim()
        if (!agent) {
          this.showError('Choose an agent first.')
          return
        }
        promote.disabled = true
        promote.textContent = 'Promoting…'
        this.showError(null)
        void this.promoteToShuttle(card, agent, promote)
      })
      col.append(field('Agent', agentSelect, promote))
      // The picker only fills the select the promotion reads; there is no
      // block to write to yet.
      void loadAgentPicker({
        base: this.shuttleBase,
        controls: { agentSelect, effortSelect, chromeToggle: chrome.input, ultracodeToggle: ultracode.input },
        current: { agent: '', effort: '', chrome: false, ultracode: false },
        onCommit: async () => true,
        isDisposed: () => this.disposed,
        scheduleCommit: (axis, fn, keyboard) => this.deferSetting(axis, fn, keyboard),
      })
      return col
    }

    col.append(field('Agent', agentSelect, effortSelect, chrome.label, ultracode.label))

    const hostMove = new HostMoveControl({
      base: this.shuttleBase,
      card: () => card,
      withSaveStatus: write => this.withSaveStatus(write),
      onMoved: (result) => {
        reflect({
          originId: result.host,
          shuttleHost: result.host,
          ...(result.projectDir ? { shuttleProjectDir: result.projectDir } : {}),
        })
        this.onSaved()
      },
      onWarning: (warning) => {
        this.showError(warning)
      },
    })
    this.disposers.push(() => hostMove.dispose())
    reseed(() => hostMove.reseed())
    void hostMove.ensureLoaded()
    col.append(hostMove.row, hostMove.confirmRow)
    void loadAgentPicker({
      base: this.shuttleBase,
      controls: { agentSelect, effortSelect, chromeToggle: chrome.input, ultracodeToggle: ultracode.input },
      current: {
        agent: card.shuttleAgent ?? '',
        effort: card.shuttleEffort ?? '',
        chrome: card.shuttleChrome ?? false,
        ultracode: card.shuttleUltracode ?? false,
      },
      onCommit: async (axes) => {
        const ok = await this.commitAxes(card, axes)
        if (ok) {
          const patch: Partial<KanbanCard> = {}
          if ('agent' in axes) patch.shuttleAgent = axes.agent || undefined
          if ('effort' in axes) patch.shuttleEffort = axes.effort || undefined
          if ('chrome' in axes) patch.shuttleChrome = axes.chrome
          if ('ultracode' in axes) patch.shuttleUltracode = axes.ultracode
          reflect(patch)
        }
        return ok
      },
      isDisposed: () => this.disposed,
      scheduleCommit: (axis, fn, keyboard) => this.deferSetting(axis, fn, keyboard),
    }).then(sync => {
      if (!sync) return
      const reset = (): void => sync({ agent: card.shuttleAgent ?? '', effort: card.shuttleEffort ?? '',
        chrome: card.shuttleChrome ?? false, ultracode: card.shuttleUltracode ?? false })
      reseed(reset)
      reset()
      if (!card.shuttleEffort && effortSelect.value) reflect({ shuttleEffort: effortSelect.value })
    })

    const { kindRow, cronRow, reseed: reseedKind } = buildKindScheduleControls({
      card: () => card,
      statusEl: this.statusEl,
      errorEl: this.errorEl,
      savesPending: () => this.saves.pending > 0,
      onPatch: (changes) => this.livePatch(card, changes),
      onCommitted: (changes) => reflect(changes),
      deferKind: (fn, keyboard) => this.deferSetting('kind', fn, keyboard),
    })
    col.append(kindRow, cronRow)
    reseed(reseedKind)

    return col
  }

  /**
   * The card half of the ledger: its due day and its parent.
   *
   * Due is the one way to name a date the hand cannot reach — the drag-reveal
   * timeline renders `DRAG_HORIZON_DAYS` (14) ahead — and the way a resting
   * card gets a day to come back on, so on a resting card the field is named
   * for that: Returns. A cycle's due is its band's closing edge: Ends. A
   * standing constitution (placed by its cron) is never sorted by `due:`, so
   * the field is absent on one.
   */
  private cardFields(
    card: KanbanCard,
    reflect: (patch: Partial<KanbanCard>) => void,
    watch: (fn: (view: KanbanCard) => void) => void,
    reseed: (fn: () => void) => void,
  ): HTMLElement {
    const col = document.createElement('div')
    col.className = 'kbn-ctl-fields'
    const livePatch = (changes: { parentId?: string | null; due?: string | null }, onCommitted: () => void, onFailed?: () => void): void => {
      void this.livePatch(card, changes).then((ok) => {
        if (ok) onCommitted()
        else onFailed?.()
      })
    }

    // Seeded through `dueCivilDay`, NEVER `new Date(card.due)`: felt stores a
    // civil day as UTC midnight, and the Date round trip names the day BEFORE
    // in every negative-offset zone (see civilDay.ts). The bare `YYYY-MM-DD`
    // the input wants is also what goes back on the wire.
    let current = dueCivilDay(card.due) ?? null
    let intended = current
    let revision = 0
    const input = document.createElement('input')
    input.type = 'date'
    input.className = 'kbn-ctl-input kbn-ctl-date'
    const label = card.isCycle ? 'Ends' : card.storedHorizon === 'stashed' ? 'Returns' : 'Due'
    input.setAttribute('aria-label', card.isCycle ? 'Cycle end date' : label === 'Returns' ? 'Return date' : 'Due date')
    input.value = current ?? ''
    const clear = ctlButton('×', 'kbn-ctl-clear')
    clear.setAttribute('aria-label', 'Clear date')
    const paint = (): void => {
      clear.hidden = !input.value
      input.classList.toggle('kbn-ctl-empty', !input.value)
    }
    paint()

    const commit = (next: string | null): void => {
      if ((next ?? '') === (intended ?? '')) return
      intended = next
      const request = ++revision
      livePatch({ due: next }, () => {
        current = next
        if (request === revision) { input.value = next ?? ''; paint() }
        reflect({ due: next ?? undefined })
      }, () => {
        if (request !== revision) return
        intended = current
        input.value = current ?? ''
        paint()
      })
    }
    // `change`, not `input`: a native picker fires `input` per keystroke of a
    // half-typed year. Emptying the field is itself the clear; × is its
    // visible spelling.
    input.addEventListener('change', () => commit(input.value || null))
    clear.addEventListener('click', (e) => {
      e.stopPropagation()
      commit(null)
    })
    const dueRow = field(label, input, clear)
    // Present only while the board places the card by due — it follows a
    // kind changed in these settings.
    dueRow.hidden = !placedByDue(card)
    watch((view) => {
      dueRow.hidden = !placedByDue(view)
    })
    col.append(dueRow)
    reseed(() => {
      current = intended = dueCivilDay(card.due) ?? null
      input.value = current ?? ''
      paint()
    })

    col.append(field('Parent', this.parentPicker(card, livePatch, reseed)))
    return col
  }

  /**
   * The parent: its id, standing as the value, and a search in its place the
   * moment it is clicked. One pick commits; Escape or a click away puts the
   * id back.
   */
  private parentPicker(
    card: KanbanCard,
    livePatch: (changes: { parentId: string | null }, onCommitted: () => void, onFailed?: () => void) => void,
    reseed: (fn: () => void) => void,
  ): HTMLElement {
    const segments = card.id.split('/')
    let parentId: string | null = segments.length > 1 ? segments.slice(0, -1).join('/') : null
    let intended = parentId
    let revision = 0

    const wrap = document.createElement('ui-autocomplete')
    wrap.className = 'kbn-detail-parent-wrap'
    wrap.setAttribute('filter', 'false')
    wrap.setAttribute('modal', 'false')

    const shown = document.createElement('button')
    shown.type = 'button'
    shown.className = 'kbn-ctl-parent'
    const paint = (): void => {
      shown.textContent = parentId ?? '—'
      shown.title = parentId ? `Parent: ${parentId}` : 'Top level'
    }
    reseed(() => { intended = parentId = card.id.includes('/') ? card.id.slice(0, card.id.lastIndexOf('/')) : null; paint() })
    paint()

    const search = document.createElement('input')
    search.type = 'text'
    search.className = 'kbn-ctl-input kbn-detail-parent-input'
    search.placeholder = 'Search fibers…'
    search.hidden = true
    search.setAttribute('aria-label', 'Search parent fiber')
    search.setAttribute('autocomplete', 'off')
    const inputPart = document.createElement('ui-autocomplete-input')
    inputPart.append(search)
    const content = document.createElement('ui-autocomplete-content')
    content.className = 'kbn-detail-parent-dropdown'
    content.setAttribute('align', 'start')
    content.setAttribute('side-offset', '3')
    // The SDK stashes the empty part's children while there are results, so
    // the message and its look live in one child that survives the stash.
    const empty = document.createElement('ui-autocomplete-empty')
    const emptyText = document.createElement('span')
    emptyText.className = 'kbn-detail-parent-empty'
    empty.append(emptyText)
    const list = document.createElement('ui-autocomplete-list')
    content.append(empty, list)
    const closeSearch = (): void => {
      this.searchRenderToken++
      if (this.searchDebounce !== null) window.clearTimeout(this.searchDebounce)
      this.searchDebounce = null
      wrap.open = false
      search.hidden = true
      shown.hidden = false
    }

    this.dismissParent = () => {
      if (search.hidden) return false
      closeSearch()
      if (shown.isConnected) shown.focus()
      return true
    }

    const onPick = (id: string): void => {
      closeSearch()
      shown.focus()
      if (id === intended) return
      intended = id
      const request = ++revision
      livePatch({ parentId: id }, () => {
        parentId = id
        if (request === revision) paint()
      }, () => {
        if (request === revision) { intended = parentId; paint() }
      })
    }
    const openDropdown = (): void => {
      if (search.hidden) return
      void this.searchParents(search.value.trim(), card.id, list, emptyText).then(() => {
        if (!search.hidden) wrap.api.setOpen(true)
      })
    }

    shown.addEventListener('click', (e) => {
      e.stopPropagation()
      shown.hidden = true
      search.hidden = false
      wrap.value = ''
      search.focus()
    })
    search.addEventListener('input', () => {
      if (this.searchDebounce !== null) window.clearTimeout(this.searchDebounce)
      this.searchDebounce = window.setTimeout(() => openDropdown(), 200)
    })
    search.addEventListener('focus', () => openDropdown())
    wrap.addEventListener('valuechange', event => {
      if (event.detail.reason !== 'item-press') return
      // A pick commits the parent; the search text is put away with the field.
      event.preventDefault()
      onPick(event.detail.value)
    })
    wrap.addEventListener('openchange', event => {
      if (event.detail.value) return
      // Switching windows leaves the search where it was.
      if (event.detail.reason === 'window-blur') { event.preventDefault(); return }
      closeSearch()
      if (event.detail.reason === 'escape-key') shown.focus()
    })

    wrap.append(shown, inputPart, content)
    return wrap
  }

  /**
   * Write only the changed agent axes through `set-agent`. Coupled changes
   * from picking a new agent travel in one validated write; independent axes
   * leave the daemon's other settings untouched.
   */
  private async commitAxes(
    card: KanbanCard,
    axes: Partial<AgentAxes>,
  ): Promise<boolean> {
    return this.withSaveStatus(() =>
      postDaemonJson(this.shuttleBase, '/api/v1/lifecycle', {
        action: 'set-agent',
        origin: card.originId,
        fiber: card.id,
        ...axes,
      }),
    )
  }

  /**
   * Fetch the daemon's full fiber index once per dock opening (`GET
   * /api/v1/fibers`, ids + names only). The parent picker filters it
   * client-side per keystroke — the index is a few hundred rows, so one
   * fetch plus pure filtering replaces a per-keystroke round trip.
   */
  private loadFiberIndex(): Promise<Array<{ id: string; name: string }>> {
    this.fiberIndex ??= fetchFiberIndex(this.shuttleBase).catch((err: unknown) => {
      // Don't cache a failure — the next keystroke retries.
      this.fiberIndex = null
      throw err
    })
    return this.fiberIndex
  }

  /**
   * Parent-picker search: one daemon index fetch per dock opening, then the
   * shared `filterParentCandidates` rule per keystroke.
   */
  private async searchParents(
    q: string,
    excludeId: string,
    list: HTMLElement,
    empty: HTMLElement,
  ): Promise<void> {
    // Concurrent triggers (focus + debounced input) can resolve the shared
    // index promise in the same microtask batch — without a token the two
    // renders interleave (clear, clear, append, append) and every option
    // doubles. Only the latest call may render.
    const token = ++this.searchRenderToken
    try {
      const allFibers = await this.loadFiberIndex()
      if (token !== this.searchRenderToken) return
      const candidates = filterParentCandidates(allFibers, q, excludeId)

      empty.textContent = q ? 'No matches' : 'No fibers available'
      list.replaceChildren()
      for (const fiber of candidates) {
        const opt = document.createElement('ui-autocomplete-item')
        // A choice reports its label, so the label is the id the pick commits.
        opt.setAttribute('value', fiber.id)
        opt.setAttribute('label', fiber.id)
        opt.className = 'kbn-detail-parent-option'
        opt.dataset.depth = String(fiber.depth)

        const nameSpan = document.createElement('span')
        nameSpan.className = 'kbn-detail-parent-option-name'
        nameSpan.textContent = fiber.name

        const idSpan = document.createElement('span')
        idSpan.className = 'kbn-detail-parent-option-id'
        idSpan.textContent = fiber.id

        opt.append(nameSpan, idSpan)
        list.append(opt)
      }
    } catch {
      if (token !== this.searchRenderToken) return
      empty.textContent = 'Search failed'
      list.replaceChildren()
    }
  }

  /**
   * Promote a human card to a paused shuttle draft: `:4000/api/v1/lifecycle`
   * `install --disabled`, owner-routed by `origin`. `project_dir` (the
   * worker's cwd) comes from the card's own shuttle block; a card without
   * one installs without it, which a paused draft permits — arming it later
   * supplies the dir or fails loudly.
   */
  private async promoteToShuttle(
    card: KanbanCard,
    agent: string,
    saveBtn: HTMLButtonElement,
  ): Promise<void> {
    try {
      await postDaemonJson(this.shuttleBase, '/api/v1/lifecycle', {
        action: 'install',
        origin: card.originId,
        fiber: card.id,
        model: agent,
        project_dir: card.shuttleProjectDir,
        disabled: true,
      }, 'Promote')
      this.onSaved()
    } catch (err: unknown) {
      const msg = (err as { message?: string })?.message ?? String(err)
      this.showError(msg)
      saveBtn.disabled = false
      saveBtn.textContent = 'Promote'
    }
  }

  /**
   * Apply a single-field (or coupled-field) change to the fiber's shuttle
   * block / parent immediately on event. {@link withSaveStatus} owns the
   * status-pill choreography and the boolean this returns.
   */
  private async livePatch(
    card: KanbanCard,
    changes: {
      shuttleKind?: ShuttleKind
      shuttleSchedule?: string
      shuttleTz?: string
      parentId?: string | null
      due?: string | null
    },
  ): Promise<boolean> {
    return this.withSaveStatus(async () => {
        const origin = card.originId
        const fiberId = card.id

        const wantsReshape =
          changes.shuttleKind !== undefined ||
          typeof changes.shuttleSchedule === 'string' ||
          typeof changes.shuttleTz === 'string'

        if (wantsReshape) {
          // Changing the SHAPE of an existing block is its own surgical verb.
          // `reshape` rewrites kind + schedule and nothing else — no model, no
          // project_dir, no host, and above all no status: that is what lets a
          // role closed for review (status: closed) be switched
          // standing → oneshot. The agent is NOT carried here; every axis
          // change commits separately through `commitAxes` → `set-agent`.
          //
          // A card with no block yet has nothing to reshape (the verb errors on
          // one), so it takes the create path — `install`/`repeat`, no reshape
          // flag. Current block state comes from the card.
          // The fallback PRESERVES the card's current kind — a schedule/tz-only
          // patch must never quietly change the kind on its way past.
          const targetKind: ShuttleKind = changes.shuttleKind ?? card.shuttleKind ?? 'oneshot'

          const schedule =
            (typeof changes.shuttleSchedule === 'string' && changes.shuttleSchedule.trim()) ||
            card.shuttleSchedule
          const tz =
            (typeof changes.shuttleTz === 'string' && changes.shuttleTz.trim()) ||
            card.shuttleTz || 'UTC'
          if (targetKind === 'standing' && !schedule) {
            throw new Error('standing-kind shuttle blocks require a schedule (cron expression)')
          }

          if (isAgentCard(card)) {
            // A non-standing target DROPS the schedule key server-side, and
            // sending `--schedule` alongside it is an error — so the schedule
            // rides only when the target kind actually carries one.
            await postDaemonJson(this.shuttleBase,
              '/api/v1/lifecycle',
              targetKind === 'standing'
                ? { action: 'reshape', origin, fiber: fiberId, kind: 'standing', schedule, tz }
                : { action: 'reshape', origin, fiber: fiberId, kind: targetKind },
            )
          } else if (targetKind === 'standing') {
            // Below here the card has NO block yet, so there is nothing to
            // reshape and the create verbs take over.
            await postDaemonJson(this.shuttleBase, '/api/v1/lifecycle', {
              action: 'repeat', origin, fiber: fiberId,
              // Undefined when the block carries none, which a paused install
              // permits; an arming install without one fails loudly.
              schedule, tz, model: card.shuttleAgent, project_dir: card.shuttleProjectDir,
            })
          } else {
            await postDaemonJson(this.shuttleBase, '/api/v1/lifecycle', {
              action: 'install', origin, fiber: fiberId,
              model: card.shuttleAgent, project_dir: card.shuttleProjectDir,
              // A paused draft must stay paused across the install (install
              // defaults to armed; status `open` means draft).
              disabled: card.status === 'open',
            })
          }
        }

        // Reparent: the daemon's `/felt-nest` shells `felt nest`/`felt unnest`
        // on the owning host. The grid refetch reconciles the changed id.
        if ('parentId' in changes) {
          await postDaemonJson(this.shuttleBase, '/api/v1/felt-nest', {
            fiber_id: fiberId,
            origin,
            parent: changes.parentId ?? null,
          })
          // The successful nest confirms this address before the next queued write.
          // Polls reconcile the remaining path metadata without replacing the band.
          const slug = fiberId.split('/').at(-1)!
          card.id = changes.parentId ? `${changes.parentId}/${slug}` : slug
        }

        // `due:` — owner-routed through `/felt-edit` by `origin`, the single
        // write path for a fiber's due date. The key's presence is the whole
        // protocol server-side: absent leaves the date, `null` clears it, a
        // string sets it — so the branch tests for the key, not for a truthy
        // value.
        if ('due' in changes) {
          await postDaemonJson(this.shuttleBase, '/api/v1/felt-edit', {
            fiber_id: fiberId,
            origin,
            due: changes.due ?? null,
          })
        }
    })
  }

  private showError(message: string | null): void {
    this.errorEl.textContent = message ?? ''
    this.errorEl.style.display = message ? '' : 'none'
  }

  private withSaveStatus(write: () => Promise<void>): Promise<boolean> {
    return this.saves.run(this.statusEl, this.errorEl, write, () => this.onSaved())
  }
}
