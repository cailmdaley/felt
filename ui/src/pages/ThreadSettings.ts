import { agentFact } from '../board/agentFact.js'
import { dueCivilDay } from '../sdk/civilDay.js'
import { postDaemonJson } from '../board/daemonApi.js'
import type { KanbanCard } from '../board/KanbanTypes.js'
import {
  SaveStatusQueue,
  buildKindScheduleControls,
  ctlButton,
  ctlField,
  ctlToggle,
  loadAgentPicker,
  type AgentAxes,
} from '../board/workerSettingsControls.js'
import { headerIcon } from '../board/workspace/headerIcon.js'
import { HostMoveControl, type RehomeResult } from '../board/workspace/HostMoveControl.js'
import { anchorSelect } from '../board/workspace/selectPicker.js'
import { SettingsMenu } from '../board/workspace/SettingsMenu.js'

function threadFacts(card: KanbanCard): { text: string; title: string } {
  const norm = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const agent = agentFact(card)
  const role = card.shuttleRole && norm(card.shuttleRole) !== norm(card.name) ? card.shuttleRole : undefined
  const host = card.shuttleHost ?? card.originId
  const dir = card.shuttleProjectDir?.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
  const place = [host, dir].filter(Boolean).join(':')
  return {
    text: [agent, role, place].filter(Boolean).join(' · '),
    title: card.shuttleProjectDir ? [host, card.shuttleProjectDir].filter(Boolean).join(':') : '',
  }
}

/**
 * Lightweight settings popover for a constitution on `/thread`.
 * Lazily builds its controls and fetches `/api/v1/agents` only when the user
 * clicks the gear button, keeping idle thread pages free of extra DOM and I/O.
 */
export class ThreadSettings {
  readonly button = document.createElement('button')
  private readonly base: string
  private readonly host: HTMLElement
  private card: KanbanCard
  private lastFeedCard: KanbanCard
  private menu: SettingsMenu | null = null
  private drawer: HTMLElement | null = null
  private factsEl: HTMLElement | null = null
  private errorEl: HTMLElement | null = null
  private statusEl: HTMLElement | null = null
  private agentSelect: HTMLSelectElement | null = null
  private effortSelect: HTMLSelectElement | null = null
  private chromeToggle: HTMLInputElement | null = null
  private ultracodeToggle: HTMLInputElement | null = null
  private hostMove: HostMoveControl | null = null
  private readonly onMoved: ((result: RehomeResult) => void) | undefined
  private agentsState: 'idle' | 'loading' | 'loaded' = 'idle'
  private readonly saves = new SaveStatusQueue()
  private disposed = false
  private readonly reseeders: Array<() => void> = []
  private readonly disposers: Array<() => void> = []

  constructor(base: string, host: HTMLElement, card: KanbanCard, opts?: { onMoved?: (result: RehomeResult) => void }) {
    this.base = base
    this.host = host
    this.card = card
    this.lastFeedCard = card
    this.onMoved = opts?.onMoved
    this.button.type = 'button'
    this.button.className = 'ws-header-icon ws-thread-settings'
    this.button.setAttribute('aria-label', 'Settings')
    this.button.title = 'Thread settings'
    this.button.setAttribute('aria-haspopup', 'dialog')
    this.button.setAttribute('aria-expanded', 'false')
    this.button.innerHTML = headerIcon('settings')
    this.button.addEventListener('click', () => this.toggle())
  }

  update(card: KanbanCard): void {
    if (card === this.lastFeedCard) return
    this.lastFeedCard = card
    this.card = card
    if (!this.drawer) return
    this.paintFacts()
    if (!this.saves.pending && !this.drawer.contains(document.activeElement)) {
      for (const fn of this.reseeders) fn()
    }
  }

  dispose(): void {
    this.disposed = true
    this.saves.reset()
    for (const fn of this.disposers) fn()
    this.disposers.length = 0
    this.menu?.dispose()
    this.menu = null
    this.drawer?.remove()
    this.drawer = null
  }

  /** Open the settings popover anchored at `anchor` (default: gear button) and pre-select `targetHost`. */
  openHostMove(targetHost: string, anchor: HTMLElement = this.button, container: HTMLElement = this.host): void {
    const drawer = this.ensureDrawer()
    this.clearError()
    this.paintFacts()
    if (!this.saves.pending) {
      for (const fn of this.reseeders) fn()
    }
    ;(this.menu ??= new SettingsMenu()).show(drawer, anchor, container)
    void this.ensureAgents()
    void this.hostMove?.ensureLoaded()
    this.hostMove?.selectTarget(targetHost)
  }

  private toggle(): void {
    if (this.menu?.isOpen) {
      this.menu.close()
      return
    }
    const drawer = this.ensureDrawer()
    this.clearError()
    this.paintFacts()
    if (!this.saves.pending) {
      for (const fn of this.reseeders) fn()
    }
    ;(this.menu ??= new SettingsMenu()).show(drawer, this.button, this.host)
    void this.ensureAgents()
    void this.hostMove?.ensureLoaded()
  }

  private showError(message: string): void {
    if (!this.errorEl) return
    this.errorEl.textContent = message
    this.errorEl.style.display = ''
  }

  private clearError(): void {
    if (!this.errorEl) return
    this.errorEl.textContent = ''
    this.errorEl.style.display = 'none'
  }

  private withSaveStatus(write: () => Promise<void>): Promise<boolean> {
    if (this.disposed || !this.statusEl || !this.errorEl) return Promise.resolve(false)
    return this.saves.run(this.statusEl, this.errorEl, write)
  }

  private ensureDrawer(): HTMLElement {
    if (this.drawer) return this.drawer

    const drawer = document.createElement('div')
    drawer.className = 'ws-band-drawer'

    const section = document.createElement('section')
    section.className = 'ws-band-section'
    section.setAttribute('aria-label', 'Settings')

    const fields = document.createElement('div')
    fields.className = 'kbn-ctl-fields'

    const errorEl = this.errorEl = document.createElement('div')
    errorEl.className = 'kbn-detail-error'
    errorEl.setAttribute('role', 'alert')
    errorEl.style.display = 'none'

    const statusEl = this.statusEl = document.createElement('span')
    statusEl.className = 'kbn-detail-save-status'
    statusEl.setAttribute('aria-live', 'polite')

    // ── Agent / Effort / Chrome / Ultracode ────────────────────────────────
    const agentSelect = this.agentSelect = document.createElement('select')
    agentSelect.className = 'kbn-ctl-select kbn-ctl-agent-select'
    agentSelect.setAttribute('aria-label', 'Agent')
    agentSelect.append(new Option(this.card.shuttleAgent || 'Shuttle chooses', this.card.shuttleAgent ?? ''))
    agentSelect.addEventListener('mousedown', () => { if (this.agentsState === 'idle') void this.ensureAgents() })
    agentSelect.addEventListener('focus', () => { if (this.agentsState === 'idle') void this.ensureAgents() })

    const effortSelect = this.effortSelect = document.createElement('select')
    effortSelect.className = 'kbn-ctl-select kbn-ctl-effort-select'
    effortSelect.setAttribute('aria-label', 'Effort')
    if (this.card.shuttleEffort) effortSelect.append(new Option(this.card.shuttleEffort, this.card.shuttleEffort))
    this.disposers.push(anchorSelect(agentSelect), anchorSelect(effortSelect))

    const chrome = ctlToggle('Chrome', 'kbn-ctl-chrome')
    this.chromeToggle = chrome.input
    chrome.input.checked = this.card.shuttleChrome === true
    chrome.label.hidden = !chrome.input.checked

    const ultracode = ctlToggle('Ultracode', 'kbn-ctl-ultracode')
    this.ultracodeToggle = ultracode.input
    ultracode.input.checked = this.card.shuttleUltracode === true
    ultracode.label.hidden = !ultracode.input.checked

    fields.append(ctlField('Agent', agentSelect, effortSelect, chrome.label, ultracode.label))

    // ── Host (rehome) ──────────────────────────────────────────────────────
    const hostMove = this.hostMove = new HostMoveControl({
      base: this.base,
      card: () => this.card,
      withSaveStatus: write => this.withSaveStatus(write),
      onMoved: (result) => {
        this.card = {
          ...this.card,
          originId: result.host,
          shuttleHost: result.host,
          ...(result.projectDir ? { shuttleProjectDir: result.projectDir } : {}),
        }
        this.paintFacts()
        this.onMoved?.(result)
      },
      onWarning: warning => this.showError(warning),
      onError: message => this.showError(message),
    })
    this.disposers.push(() => hostMove.dispose())
    this.reseeders.push(() => hostMove.reseed())
    fields.append(hostMove.row, hostMove.confirmRow)

    // ── Due date ───────────────────────────────────────────────────────────
    let dueCurrent = dueCivilDay(this.card.due) ?? null
    let dueIntended = dueCurrent
    let dueRevision = 0
    const dueInput = document.createElement('input')
    dueInput.type = 'date'
    dueInput.className = 'kbn-ctl-input kbn-ctl-date'
    const dueLabel = this.card.isCycle ? 'Ends' : this.card.storedHorizon === 'stashed' ? 'Returns' : 'Due'
    dueInput.setAttribute('aria-label', this.card.isCycle ? 'Cycle end date' : dueLabel === 'Returns' ? 'Return date' : 'Due date')
    dueInput.value = dueCurrent ?? ''
    const dueClear = ctlButton('×', 'kbn-ctl-clear')
    dueClear.setAttribute('aria-label', 'Clear date')
    const paintDue = (): void => {
      dueClear.hidden = !dueInput.value
      dueInput.classList.toggle('kbn-ctl-empty', !dueInput.value)
    }
    paintDue()

    const commitDue = (next: string | null): void => {
      if ((next ?? '') === (dueIntended ?? '')) return
      dueIntended = next
      const request = ++dueRevision
      const card = this.card
      void this.withSaveStatus(() =>
        postDaemonJson(this.base, '/api/v1/felt-edit', {
          fiber_id: card.id,
          origin: card.originId,
          due: next,
        }),
      ).then((ok) => {
        if (ok) {
          dueCurrent = next
          this.card = { ...this.card, due: next ?? undefined }
          if (request === dueRevision) { dueInput.value = next ?? ''; paintDue() }
        } else if (request === dueRevision) {
          dueIntended = dueCurrent
          dueInput.value = dueCurrent ?? ''
          paintDue()
        }
      })
    }
    dueInput.addEventListener('change', () => commitDue(dueInput.value || null))
    dueClear.addEventListener('click', (e) => {
      e.stopPropagation()
      commitDue(null)
    })

    const dueRow = ctlField(dueLabel, dueInput, dueClear)
    dueRow.hidden = (this.card.shuttleKind ?? 'oneshot') === 'standing'

    // ── Kind / Cron / TZ ───────────────────────────────────────────────────
    const kindSchedule = buildKindScheduleControls({
      card: () => this.card,
      statusEl,
      errorEl,
      savesPending: () => this.saves.pending > 0,
      onPatch: (changes) => {
        const card = this.card
        return this.withSaveStatus(() =>
          postDaemonJson(this.base, '/api/v1/lifecycle', {
            action: 'reshape',
            origin: card.originId,
            fiber: card.id,
            kind: changes.shuttleKind,
            ...(changes.shuttleSchedule ? { schedule: changes.shuttleSchedule } : {}),
            ...(changes.shuttleTz ? { tz: changes.shuttleTz } : {}),
          }),
        )
      },
      onCommitted: (changes) => {
        this.card = { ...this.card, ...changes }
      },
      onKindVisualChange: (k) => { dueRow.hidden = k === 'standing' },
    })

    fields.append(kindSchedule.kindRow, kindSchedule.cronRow, dueRow)
    this.reseeders.push(() => {
      kindSchedule.reseed()
      dueCurrent = dueIntended = dueCivilDay(this.card.due) ?? null
      dueInput.value = dueCurrent ?? ''
      paintDue()
    })

    const foot = document.createElement('div')
    foot.className = 'kbn-ctl-foot'
    foot.append(errorEl, statusEl)

    const factsEl = this.factsEl = document.createElement('p')
    factsEl.className = 'ws-header-facts'

    section.append(fields)
    drawer.append(section, foot, factsEl)
    this.drawer = drawer
    this.paintFacts()
    return drawer
  }

  private paintFacts(): void {
    if (!this.factsEl) return
    const facts = threadFacts(this.card)
    this.factsEl.textContent = facts.text
    this.factsEl.title = facts.title
    this.factsEl.hidden = !facts.text
  }

  private async ensureAgents(): Promise<void> {
    if (this.agentsState !== 'idle' || !this.agentSelect || !this.effortSelect || !this.chromeToggle || !this.ultracodeToggle) return
    this.agentsState = 'loading'
    const sync = await loadAgentPicker({
      base: this.base,
      originId: this.card.originId,
      controls: {
        agentSelect: this.agentSelect,
        effortSelect: this.effortSelect,
        chromeToggle: this.chromeToggle,
        ultracodeToggle: this.ultracodeToggle,
      },
      current: () => ({
        agent: this.card.shuttleAgent ?? '',
        effort: this.card.shuttleEffort ?? '',
        chrome: this.card.shuttleChrome ?? false,
        ultracode: this.card.shuttleUltracode ?? false,
      }),
      isDisposed: () => this.disposed,
      onUnavailable: (why) => {
        this.showError(why)
        this.agentsState = 'idle'
      },
      onCommit: async (patch: Partial<AgentAxes>) => {
        const card = this.card
        const ok = await this.withSaveStatus(() =>
          postDaemonJson(this.base, '/api/v1/lifecycle', {
            action: 'set-agent',
            origin: card.originId,
            fiber: card.id,
            ...patch,
          }),
        )
        if (ok) {
          this.card = {
            ...this.card,
            ...('agent' in patch ? { shuttleAgent: patch.agent || undefined } : {}),
            ...('effort' in patch ? { shuttleEffort: patch.effort || undefined } : {}),
            ...('chrome' in patch ? { shuttleChrome: patch.chrome } : {}),
            ...('ultracode' in patch ? { shuttleUltracode: patch.ultracode } : {}),
          }
          this.paintFacts()
        }
        return ok
      },
    })
    if (!sync) return
    this.agentsState = 'loaded'
    this.reseeders.push(() => {
      sync({
        agent: this.card.shuttleAgent ?? '',
        effort: this.card.shuttleEffort ?? '',
        chrome: this.card.shuttleChrome ?? false,
        ultracode: this.card.shuttleUltracode ?? false,
      })
    })
  }
}
