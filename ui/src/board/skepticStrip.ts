import type { SkepticVerdict } from './decisions.js'
import './skepticStrip.css'

export interface SkepticStripOptions {
  verdict?: SkepticVerdict
  /** Triggers an on-demand cross-family skeptic review when pressed (`force` bypasses the content-hash cache). */
  onRun?: (force?: boolean) => Promise<void>
  /** When true, bullets stay expanded by default (used on caveat/recheck in review surfaces). */
  expandCautions?: boolean
}

const BADGE: Record<SkepticVerdict['verdict'], { mark: string; label: string }> = {
  solid: { mark: '✓', label: 'Solid' },
  caveat: { mark: '⚑', label: 'Caveat' },
  recheck: { mark: '⚠', label: 'Re-check' },
}

/**
 * Renders the Two-Voice Skeptic strip: either an on-demand `⚡ Skeptic` trigger
 * (never auto-fired) or the persisted cross-family cold-read verdict with up to
 * three holes and strongest alternative explanation.
 */
export function skepticStrip(opts: SkepticStripOptions): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'kbn-skeptic'

  const { verdict, onRun, expandCautions = true } = opts
  if (!verdict) {
    wrap.dataset.empty = 'true'
    if (onRun) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'kbn-skeptic-run'
      btn.textContent = '⚡ Run cross-family skeptic'
      btn.title = 'Ask a fresh model from the opposite family to challenge this claim'
      btn.addEventListener('click', event => {
        event.stopPropagation()
        btn.disabled = true
        btn.textContent = 'Challenging…'
        void onRun(false).finally(() => {
          btn.disabled = false
          btn.textContent = '⚡ Run cross-family skeptic'
        })
      })
      wrap.append(btn)
    }
    return wrap
  }

  wrap.dataset.verdict = verdict.verdict
  const badge = BADGE[verdict.verdict]
  const details = document.createElement('details')
  details.className = 'kbn-skeptic-details'
  details.open = expandCautions && verdict.verdict !== 'solid'

  const summary = document.createElement('summary')
  summary.className = 'kbn-skeptic-head'
  summary.addEventListener('click', event => event.stopPropagation())

  const pill = document.createElement('span')
  pill.className = 'kbn-skeptic-pill'
  pill.textContent = `${badge.mark} Skeptic: ${badge.label}`

  const meta = document.createElement('span')
  meta.className = 'kbn-skeptic-meta'
  meta.textContent = verdict.challenger ? `via ${verdict.challenger}` : ''

  summary.append(pill, meta)
  if (onRun) {
    const rerun = document.createElement('button')
    rerun.type = 'button'
    rerun.className = 'kbn-skeptic-rerun'
    rerun.textContent = 'Re-run'
    rerun.title = 'Run a fresh skeptic pass'
    rerun.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      rerun.disabled = true
      rerun.textContent = '…'
      void onRun(true).finally(() => {
        rerun.disabled = false
        rerun.textContent = 'Re-run'
      })
    })
    summary.append(rerun)
  }

  const body = document.createElement('div')
  body.className = 'kbn-skeptic-body'
  if (verdict.holes.length) {
    const ul = document.createElement('ul')
    ul.className = 'kbn-skeptic-holes'
    for (const hole of verdict.holes.slice(0, 3)) {
      const li = document.createElement('li')
      li.textContent = hole
      ul.append(li)
    }
    body.append(ul)
  }
  if (verdict.alternative?.trim()) {
    const alt = document.createElement('p')
    alt.className = 'kbn-skeptic-alt'
    const strong = document.createElement('strong')
    strong.textContent = 'Alternative: '
    alt.append(strong, document.createTextNode(verdict.alternative.trim()))
    body.append(alt)
  }

  details.append(summary, body)
  wrap.append(details)
  return wrap
}
