import { fetchPulse, type PulseData, type PulseProviderFuel } from './decisions.js'
import './FleetPulse.css'

const POLL_MS = 60_000

const fuelPct = (value: number | PulseProviderFuel | null | undefined): number | null => {
  const n = typeof value === 'number' ? value : value?.remaining_pct
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}
const pct = (value: number | PulseProviderFuel | null | undefined): string | null => {
  const n = fuelPct(value)
  return n !== null ? `${Math.round(n)}%` : null
}

/**
 * Quiet 4-chip ambient fleet health and fuel footer (`GET /api/v1/pulse`):
 * hosts up, live workers, attention firewall ratio, and model quota fuel.
 * Stays muted while healthy; highlights amber only when fuel drops below 20%
 * or a host/worker needs intervention. Hides silently if the daemon does not
 * expose `/api/v1/pulse`.
 */
export class FleetPulse {
  readonly el = document.createElement('footer')
  private readonly base: string
  private timer: number | undefined
  private disposed = false
  private data: PulseData | null = null

  constructor(base: string) {
    this.base = base
    this.el.className = 'kbn-fleet-pulse'
    this.el.setAttribute('aria-label', 'Fleet pulse')
    this.el.hidden = true
    document.addEventListener('visibilitychange', this.onVisibility)
    void this.poll()
  }

  refresh(): void {
    void this.poll()
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.timer)
    document.removeEventListener('visibilitychange', this.onVisibility)
  }

  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'visible') void this.poll()
  }

  private async poll(): Promise<void> {
    clearTimeout(this.timer)
    if (this.disposed) return
    try {
      const next = await fetchPulse(this.base)
      if (this.disposed) return
      this.data = next
      this.render()
    } catch {
      if (!this.data) this.el.hidden = true
    } finally {
      if (!this.disposed && document.visibilityState === 'visible') {
        this.timer = window.setTimeout(() => { void this.poll() }, POLL_MS)
      }
    }
  }

  private chip(label: string, value: string, opts: { warn?: boolean; title?: string } = {}): HTMLSpanElement {
    const span = document.createElement('span')
    span.className = 'kbn-pulse-chip'
    if (opts.warn) span.dataset.warn = 'true'
    if (opts.title) span.title = opts.title
    const key = document.createElement('span')
    key.className = 'kbn-pulse-k'
    key.textContent = label
    const val = document.createElement('span')
    val.className = 'kbn-pulse-v'
    val.textContent = value
    span.append(key, val)
    return span
  }

  private render(): void {
    const d = this.data
    if (!d) { this.el.hidden = true; return }
    this.el.hidden = false

    const skewedNames = Array.isArray(d.hosts.skewed) ? d.hosts.skewed : []
    const skewedCount = Array.isArray(d.hosts.skewed) ? d.hosts.skewed.length : d.hosts.skewed
    const hostWarn = d.hosts.unreachable.length > 0 || skewedCount > 0
    const hostTitle = [
      `${d.hosts.up}/${d.hosts.total} hosts reachable`,
      d.hosts.unreachable.length ? `Unreachable: ${d.hosts.unreachable.join(', ')}` : '',
      skewedNames.length ? `Behind current build: ${skewedNames.join(', ')}` : skewedCount ? `${skewedCount} behind current build` : '',
    ].filter(Boolean).join(' · ')
    const hostVal = `${d.hosts.up}/${d.hosts.total}${skewedCount ? ` · ${skewedCount} skew` : ''}`

    const workerWarn = d.workers.blocked > 0
    const workerVal = `${d.workers.working} live${d.workers.blocked ? ` · ${d.workers.blocked} blocked` : ''}${d.workers.awaiting_review ? ` · ${d.workers.awaiting_review} review` : ''}`
    const workerTitle = `${d.workers.working} working, ${d.workers.idle} idle, ${d.workers.blocked} blocked, ${d.workers.awaiting_review} awaiting review`

    const filtered = d.attention.total_6h > 0
      ? Math.max(0, Math.round((1 - d.attention.human_6h / d.attention.total_6h) * 100))
      : null
    const attnVal = `${d.attention.waiting} waiting${d.attention.asks ? ` · ${d.attention.asks} ask` : ''}${filtered !== null ? ` · ${filtered}% shielded` : ''}`
    const attnTitle = `${d.attention.waiting} waiting on you, ${d.attention.asks} open asks (${d.attention.human_6h} of ${d.attention.total_6h} records in 6h reached you)`

    const fuelParts = [
      pct(d.fuel.claude) ? `Claude ${pct(d.fuel.claude)}` : null,
      pct(d.fuel.antigravity) ? `Gemini ${pct(d.fuel.antigravity)}` : null,
      pct(d.fuel.copilot) ? `Copilot ${pct(d.fuel.copilot)}` : null,
    ].filter((part): part is string => part !== null)
    const lowFuel = [d.fuel.claude, d.fuel.antigravity, d.fuel.copilot].some(v => {
      const n = fuelPct(v)
      return n !== null && n < 20
    })
    const fuelVal = fuelParts.length ? fuelParts.join(' · ') : '—'

    this.el.replaceChildren(
      this.chip('Hosts', hostVal, { warn: hostWarn, title: hostTitle }),
      this.chip('Workers', workerVal, { warn: workerWarn, title: workerTitle }),
      this.chip('Attention', attnVal, { title: attnTitle }),
      this.chip('Fuel', fuelVal, { warn: lowFuel, title: 'Remaining model quota headroom' }),
    )
  }
}
