import '@ui-sdk/web/segmented-control'
import { getDaemonJson } from './daemonApi.js'
import type { KanbanCard, ShuttleKind } from './KanbanTypes.js'
import { agentGroups, DEFAULT_EFFORT_LABEL, unsetAgent, type AgentEntry } from '../forms/agents.js'

export interface AgentAxes {
  agent: string
  effort: string
  chrome: boolean
  ultracode: boolean
}

export function ctlButton(label: string, cls: string): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `kbn-ctl-btn ${cls}`
  btn.textContent = label
  return btn
}

/** An on/off chip over a real checkbox: the checkbox keeps the keyboard and
 *  `.checked`, the chip is its face. */
export function ctlToggle(label: string, cls: string): { label: HTMLLabelElement; input: HTMLInputElement } {
  const el = document.createElement('label')
  el.className = `kbn-ctl-toggle ${cls}`
  const input = document.createElement('input')
  input.type = 'checkbox'
  const text = document.createElement('span')
  text.textContent = label
  el.append(input, text)
  return { label: el, input }
}

/** A row of mutually exclusive choices, all visible at once: one Tab stop,
 *  arrows move the choice. Setting `value` repaints without `valuechange`. */
export function segmented(
  name: string,
  options: ReadonlyArray<readonly [string, string]>,
  initial: string,
): HTMLElementTagNameMap['ui-segmented-control'] {
  const el = document.createElement('ui-segmented-control')
  el.className = 'kbn-ctl-segmented'
  el.setAttribute('default-value', initial)
  el.setAttribute('aria-label', name)
  for (const [value, label] of options) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'kbn-ctl-segment'
    btn.dataset.value = value
    btn.textContent = label
    const item = document.createElement('ui-segmented-control-item')
    item.setAttribute('value', value)
    item.setAttribute('as-child', '')
    item.append(btn)
    el.append(item)
  }
  return el
}

/** One settings line: a label, then its controls. */
export function ctlField(label: string, ...controls: HTMLElement[]): HTMLElement {
  const row = document.createElement('div')
  row.className = 'kbn-ctl-field'
  const name = document.createElement('span')
  name.className = 'kbn-ctl-label'
  name.textContent = label
  const value = document.createElement('div')
  value.className = 'kbn-ctl-value'
  value.append(...controls)
  row.append(name, value)
  return row
}

/**
 * Serialized write queue for inline settings controls. Clears errors, shows
 * "Saving…", fades "Saved" after 1.5s, or surfaces the failure verbatim in
 * `errorEl`. Invalidation (`reset()`) discards stale completions.
 */
export class SaveStatusQueue {
  private tail: Promise<void> = Promise.resolve()
  private pendingCount = 0
  private epoch = 0
  private timers = new Set<number>()

  get pending(): number { return this.pendingCount }

  reset(): void {
    this.epoch++
    this.pendingCount = 0
    this.tail = Promise.resolve()
    for (const id of this.timers) window.clearTimeout(id)
    this.timers.clear()
  }

  run(
    statusEl: HTMLElement,
    errorEl: HTMLElement,
    write: () => Promise<void>,
    onSaved?: () => void,
  ): Promise<boolean> {
    const epoch = this.epoch
    this.pendingCount++
    const result = this.tail.then(async () => {
      if (epoch !== this.epoch) return false
      errorEl.style.display = 'none'
      statusEl.textContent = 'Saving…'
      statusEl.classList.remove('kbn-detail-save-status-saved')
      statusEl.classList.add('kbn-detail-save-status-saving')
      try {
        await write()
        onSaved?.()
        if (epoch !== this.epoch) return false
        statusEl.textContent = 'Saved'
        statusEl.classList.remove('kbn-detail-save-status-saving')
        statusEl.classList.add('kbn-detail-save-status-saved')
        const id = window.setTimeout(() => {
          this.timers.delete(id)
          if (epoch === this.epoch && statusEl.textContent === 'Saved') {
            statusEl.textContent = ''
            statusEl.classList.remove('kbn-detail-save-status-saved')
          }
        }, 1500)
        this.timers.add(id)
        return true
      } catch (err: unknown) {
        if (epoch !== this.epoch) return false
        const msg = (err as { message?: string })?.message ?? String(err)
        errorEl.textContent = msg
        errorEl.style.display = ''
        statusEl.textContent = ''
        statusEl.classList.remove('kbn-detail-save-status-saving')
        return false
      }
    }).finally(() => { if (epoch === this.epoch) this.pendingCount-- })
    this.tail = result.then(() => {})
    return result
  }
}

export interface AgentPickerOptions {
  base: string
  originId?: string
  controls: {
    agentSelect: HTMLSelectElement
    effortSelect: HTMLSelectElement
    chromeToggle: HTMLInputElement
    ultracodeToggle: HTMLInputElement
  }
  current: AgentAxes | (() => AgentAxes)
  onCommit: (axes: Partial<AgentAxes>) => Promise<boolean>
  isDisposed?: () => boolean
  onUnavailable?: (reason: string) => void
  scheduleCommit?: (axis: keyof AgentAxes, fn: () => void, keyboard: boolean) => void
}

/**
 * Fetch `/api/v1/agents` (optionally scoped to `originId` with local fallback),
 * populate the grouped agent/effort/chrome/ultracode controls, and wire optimistic axis
 * commits with per-axis rollback on refusal. Returns a `sync(axes)` reseeder
 * when the registry loaded, or `undefined` if unavailable/disposed.
 */
export async function loadAgentPicker(opts: AgentPickerOptions): Promise<((axes: AgentAxes) => void) | undefined> {
  const { agentSelect, effortSelect, chromeToggle, ultracodeToggle } = opts.controls
  const switches = [
    { axis: 'chrome', input: chromeToggle, taken: (rec?: AgentEntry) => rec?.chrome_capable ?? false },
    { axis: 'ultracode', input: ultracodeToggle, taken: (rec?: AgentEntry) => rec?.cli === 'claude' },
  ] as const
  const freeze = (why: string): void => {
    if (opts.onUnavailable) {
      effortSelect.hidden = effortSelect.options.length === 0
      agentSelect.title = why
      opts.onUnavailable(why)
    } else {
      for (const el of [agentSelect, effortSelect, chromeToggle, ultracodeToggle]) el.disabled = true
      effortSelect.hidden = effortSelect.options.length === 0
      agentSelect.title = why
    }
  }

  let records: AgentEntry[] = []
  try {
    if (opts.originId) {
      try {
        const raw = await getDaemonJson<AgentEntry[]>(`${opts.base}/api/v1/agents?origin=${encodeURIComponent(opts.originId)}`)
        if (Array.isArray(raw)) records = raw
      } catch {
        // Fall back to the local hub's registry when the origin is unreachable.
      }
    }
    if (records.length === 0) {
      const raw = await getDaemonJson<AgentEntry[]>(`${opts.base}/api/v1/agents`)
      records = Array.isArray(raw) ? raw : []
    }
  } catch {
    if (!opts.isDisposed?.()) freeze('Agent registry unavailable')
    return undefined
  }
  if (opts.isDisposed?.()) return undefined

  const base = records.filter((a) => !a.alias_of)
  if (base.length === 0) {
    freeze('No agents in the registry')
    return undefined
  }

  agentSelect.disabled = false
  agentSelect.title = ''

  const current = typeof opts.current === 'function' ? opts.current() : opts.current
  const unset = unsetAgent(base)
  agentSelect.replaceChildren(new Option(unset.label, '', !current.agent, !current.agent))
  for (const group of agentGroups(base)) {
    const optgroup = document.createElement('optgroup')
    optgroup.label = group.label
    for (const agent of group.agents) {
      const opt = new Option(agent.id, agent.id)
      if (agent.model) opt.title = agent.model
      if (agent.id === current.agent) opt.selected = true
      optgroup.append(opt)
    }
    agentSelect.append(optgroup)
  }
  if (current.agent && !base.some((a) => a.id === current.agent)) {
    agentSelect.prepend(new Option(`${current.agent} (custom)`, current.agent, true, true))
  }
  agentSelect.value = current.agent

  const recordFor = (id: string): AgentEntry | undefined => (id ? records.find((a) => a.id === id) : unset)
  const selectedAgent = (): string => agentSelect.value

  const syncDependents = (agentId: string, effort: string): void => {
    const rec = recordFor(agentId)
    const levels = rec?.effort_levels ?? []
    effortSelect.replaceChildren(...levels.map((lvl) => new Option(lvl, lvl)))
    if (rec === unset) effortSelect.prepend(new Option(DEFAULT_EFFORT_LABEL, ''))
    effortSelect.disabled = levels.length === 0
    effortSelect.hidden = levels.length === 0
    effortSelect.value = levels.includes(effort)
      ? effort
      : rec?.default_effort && levels.includes(rec.default_effort)
        ? rec.default_effort
        : ''

    for (const { input, taken } of switches) {
      const ok = taken(rec)
      input.disabled = !ok
      if (!ok) input.checked = false
      if (input.parentElement) input.parentElement.hidden = !ok
    }
  }
  const paintSwitches = (axes: AgentAxes): void => {
    for (const { axis, input } of switches) input.checked = axes[axis] && !input.disabled
  }
  const shown = (): AgentAxes => ({
    agent: selectedAgent(), effort: effortSelect.value,
    chrome: chromeToggle.checked, ultracode: ultracodeToggle.checked,
  })

  syncDependents(selectedAgent() || current.agent, current.effort)
  paintSwitches(current)

  let landed = shown()
  let intended: AgentAxes = { ...landed }
  let revision = 0
  const axisRequests: Partial<Record<keyof AgentAxes, number>> = {}

  const paint = (axes: AgentAxes): AgentAxes => {
    if (axes.agent && ![...agentSelect.options].some((option) => option.value === axes.agent)) {
      agentSelect.prepend(new Option(`${axes.agent} (custom)`, axes.agent))
    }
    agentSelect.value = axes.agent
    syncDependents(selectedAgent(), axes.effort)
    paintSwitches(axes)
    return shown()
  }

  const sync = (axes: AgentAxes): void => {
    landed = paint(axes)
    intended = { ...landed }
  }

  const commit = (axis: keyof AgentAxes): void => {
    const axes = shown()
    const patch: Partial<AgentAxes> = axis === 'agent'
      ? Object.fromEntries(Object.entries(axes).filter(([key, value]) => value !== intended[key as keyof AgentAxes]))
      : { [axis]: axes[axis] }
    if (!Object.keys(patch).length) return
    intended = axes
    const request = ++revision
    const keys = Object.keys(patch) as Array<keyof AgentAxes>
    for (const key of keys) axisRequests[key] = request
    void opts.onCommit(patch).then((ok) => {
      if (ok) landed = { ...landed, ...patch }
      else {
        for (const key of keys) if (axisRequests[key] === request) Object.assign(intended, { [key]: landed[key] })
        intended = paint(intended)
      }
    })
  }

  let keyboardChange = false
  for (const select of [agentSelect, effortSelect]) {
    select.addEventListener('keydown', (event) => {
      keyboardChange = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
    })
    select.addEventListener('pointerdown', () => { keyboardChange = false })
    select.addEventListener('blur', () => { keyboardChange = false })
  }

  const dispatch = (axis: keyof AgentAxes, keyboard = keyboardChange): void => {
    keyboardChange = false
    if (opts.scheduleCommit) opts.scheduleCommit(axis, () => commit(axis), keyboard)
    else commit(axis)
  }

  agentSelect.addEventListener('change', () => {
    syncDependents(selectedAgent(), '')
    dispatch('agent')
  })
  effortSelect.addEventListener('change', () => dispatch('effort'))
  for (const { axis, input } of switches) input.addEventListener('change', () => dispatch(axis, false))
  return sync
}

export interface KindScheduleOptions {
  card: () => KanbanCard
  statusEl: HTMLElement
  errorEl: HTMLElement
  savesPending: () => boolean
  onPatch: (changes: { shuttleKind?: ShuttleKind; shuttleSchedule?: string; shuttleTz?: string }) => Promise<boolean>
  onCommitted: (changes: { shuttleKind?: ShuttleKind; shuttleSchedule?: string; shuttleTz?: string }) => void
  onKindVisualChange?: (kind: ShuttleKind) => void
  deferKind?: (fn: () => void, listNavigation: boolean) => void
}

/**
 * Kind (`oneshot` | `standing`) segmented toggle plus Cron + Timezone + spoken
 * schedule fields, with staging and blur/Enter confirmation on Standing
 * promotions.
 */
export function buildKindScheduleControls(opts: KindScheduleOptions): {
  kindRow: HTMLElement
  cronRow: HTMLElement
  reseed: () => void
} {
  const initial = opts.card()
  const baseline = {
    kind: (initial.shuttleKind ?? 'oneshot') as ShuttleKind,
    schedule: initial.shuttleSchedule ?? '',
    tz: initial.shuttleTz ?? 'Europe/Paris',
  }
  const kind = segmented(
    'Kind',
    [['oneshot', 'One-shot'], ['standing', 'Standing']],
    baseline.kind,
  )

  const cronInput = document.createElement('input')
  cronInput.type = 'text'
  cronInput.className = 'kbn-ctl-input kbn-ctl-cron'
  cronInput.placeholder = '0 9 * * 1-5'
  cronInput.value = baseline.schedule
  cronInput.spellcheck = false
  cronInput.setAttribute('aria-label', 'Cron')

  const tzInput = document.createElement('input')
  tzInput.type = 'text'
  tzInput.className = 'kbn-ctl-input kbn-ctl-tz'
  tzInput.placeholder = 'Europe/Paris'
  tzInput.value = baseline.tz
  tzInput.spellcheck = false
  tzInput.setAttribute('aria-label', 'Timezone')

  const spoken = document.createElement('span')
  spoken.className = 'kbn-ctl-spoken'
  const paintSpoken = (): void => {
    const current = opts.card()
    spoken.textContent = cronInput.value.trim() === current.shuttleSchedule ? current.scheduleText ?? '' : ''
  }
  paintSpoken()
  cronInput.addEventListener('input', paintSpoken)

  const cronRow = ctlField('Cron', cronInput, tzInput, spoken)
  cronRow.hidden = baseline.kind !== 'standing'

  const reseed = (): void => {
    const current = opts.card()
    baseline.kind = current.shuttleKind ?? 'oneshot'
    baseline.schedule = current.shuttleSchedule ?? ''
    baseline.tz = current.shuttleTz ?? 'Europe/Paris'
    kind.value = baseline.kind
    cronInput.value = baseline.schedule
    tzInput.value = baseline.tz
    cronRow.hidden = baseline.kind !== 'standing'
    opts.onKindVisualChange?.(baseline.kind)
    paintSpoken()
  }

  let kindRevision = 0
  let abandoningPromotion = false
  const commitKind = (value: ShuttleKind, revision: number): void => {
    if (value === baseline.kind && !opts.savesPending()) return
    if (value === 'standing') {
      opts.errorEl.style.display = 'none'
      opts.statusEl.textContent = '↵ to save'
      return
    }
    opts.statusEl.textContent = ''
    void opts.onPatch({ shuttleKind: value }).then((ok) => {
      if (ok) {
        baseline.kind = value
        opts.onCommitted({ shuttleKind: value })
        opts.onKindVisualChange?.(value)
      } else if (revision === kindRevision) {
        kind.value = baseline.kind
        cronRow.hidden = baseline.kind !== 'standing'
        opts.onKindVisualChange?.(baseline.kind)
      }
    })
  }

  kind.addEventListener('valuechange', (event) => {
    const value = event.detail.value as ShuttleKind
    const revision = ++kindRevision
    cronRow.hidden = value !== 'standing'
    opts.onKindVisualChange?.(value)
    if (value === 'standing') {
      if (!cronInput.value.trim()) cronInput.value = '0 9 * * 1-5'
      if (!tzInput.value.trim()) tzInput.value = 'Europe/Paris'
      paintSpoken()
      cronInput.focus()
      cronInput.select()
    }
    if (opts.deferKind) opts.deferKind(() => commitKind(value, revision), event.detail.reason === 'list-navigation')
    else commitKind(value, revision)
  })
  for (const btn of kind.querySelectorAll('button')) {
    btn.addEventListener('mousedown', () => {
      if (btn.dataset.value !== 'standing' && baseline.kind !== 'standing') abandoningPromotion = true
    })
    btn.addEventListener('click', () => { abandoningPromotion = false })
  }
  kind.addEventListener('keydown', (e) => {
    const arrow = e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp'
    if (arrow && kind.value === 'standing' && baseline.kind !== 'standing') abandoningPromotion = true
  }, true)

  const commitSchedule = (): void => {
    if (abandoningPromotion) {
      abandoningPromotion = false
      opts.statusEl.textContent = ''
      return
    }
    if (kind.value !== 'standing') return
    const schedule = cronInput.value.trim()
    const tz = tzInput.value.trim() || 'UTC'
    const promoting = baseline.kind !== 'standing'
    if (!promoting && schedule === baseline.schedule && tz === baseline.tz) return
    if (!schedule) {
      opts.errorEl.textContent = 'A standing constitution needs a cron expression.'
      opts.errorEl.style.display = ''
      return
    }
    const patch = { shuttleKind: 'standing' as const, shuttleSchedule: schedule, shuttleTz: tz }
    void opts.onPatch(patch).then((ok) => {
      if (!ok) return
      baseline.kind = 'standing'
      baseline.schedule = schedule
      baseline.tz = tz
      opts.statusEl.textContent = ''
      opts.onCommitted(patch)
      opts.onKindVisualChange?.('standing')
    })
  }
  for (const input of [cronInput, tzInput]) {
    input.addEventListener('blur', commitSchedule)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        input.blur()
      }
    })
  }

  return { kindRow: ctlField('Kind', kind), cronRow, reseed }
}
