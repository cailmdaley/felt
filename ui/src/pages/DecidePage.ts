import { wantOf, type Want } from '../board/attention.js'
import { composeChannels, fiberOf } from '../board/channels.js'
import {
  createDecisionHost,
  extractTensions,
  postDecisions,
  requestSkeptic,
  skepticCautions,
  type BoardOption,
} from '../board/decisions.js'
import { relative } from '../board/elements/time.js'
import { buildFileViewer, disposeFileViewer } from '../board/FileViewerPanel.js'
import { FleetPulse } from '../board/FleetPulse.js'
import type { KanbanCard } from '../board/KanbanTypes.js'
import { skepticStrip } from '../board/skepticStrip.js'
import { slug } from '../board/threadOutline.js'
import { renderMarkdown } from '../board/utils.js'
import { parseDocKey } from '../board/workspace/documents.js'
import { Leads } from '../board/workspace/leads.js'
import type { PageFeed } from './feed.js'
import { PageActions } from './pageActions.js'
import { fiberHref, pageHref, type PageRoute } from './route.js'
import './decide.css'

export interface DecidePageOptions {
  base: string
  route: PageRoute
  navigate(href: string): void
}

interface TastingItem {
  uid: string
  card: KanbanCard
  want: Want
  channel: string
  channelName: string
  options?: BoardOption[]
  hasCorrection: boolean
  isGate: boolean
}

type Mode = 'taste' | 'tension'

/**
 * The Tasting Table & Tension Wire (`/decide`): an artifact-first decision
 * surface for bending default-go work, tasting audio/plots/tapestries inline,
 * challenging weak premises, and reading live fleet self-corrections.
 */
export class DecidePage {
  readonly el = document.createElement('main')
  private readonly bar = document.createElement('header')
  private readonly tasteBtn = document.createElement('button')
  private readonly tensionBtn = document.createElement('button')
  private readonly lanes = document.createElement('nav')
  private readonly body = document.createElement('div')
  private readonly said = document.createElement('p')
  private readonly pulse: FleetPulse
  private readonly leads: Leads
  private readonly acts: PageActions
  private readonly feed: PageFeed
  private readonly opts: DecidePageOptions
  private readonly unsubscribe: () => void
  private mode: Mode = 'taste'
  private lane = 'all'
  private cursor = 0
  private items: TastingItem[] = []
  private viewer: HTMLElement | null = null
  private viewerKey = ''
  private stageEl: HTMLElement | null = null
  private challengeOpen = false
  private challengeDraft = ''
  private disposed = false
  private saidTimer: number | undefined
  private renderSig = ''

  constructor(feed: PageFeed, opts: DecidePageOptions) {
    this.feed = feed
    this.opts = opts
    this.leads = new Leads(opts.base, () => this.disposed)
    this.pulse = new FleetPulse(opts.base)
    this.acts = new PageActions({
      base: opts.base,
      target: () => this.current()?.card,
      say: text => this.say(text),
      changed: () => this.feed.refresh(),
      bareKeys: false,
    })

    this.el.className = 'pg-decide'
    this.bar.className = 'pg-dc-bar'
    const back = document.createElement('a')
    back.className = 'pg-back'
    back.href = pageHref(window.location.href, 'desk')
    back.textContent = '← Desk'
    back.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      opts.navigate(pageHref(window.location.href, 'desk'))
    })

    const modes = document.createElement('div')
    modes.className = 'pg-dc-modes'
    modes.setAttribute('role', 'tablist')
    this.tasteBtn.type = 'button'
    this.tasteBtn.className = 'pg-dc-mode'
    this.tasteBtn.setAttribute('role', 'tab')
    this.tasteBtn.addEventListener('click', () => { this.mode = 'taste'; this.renderSig = ''; this.render() })
    this.tensionBtn.type = 'button'
    this.tensionBtn.className = 'pg-dc-mode'
    this.tensionBtn.setAttribute('role', 'tab')
    this.tensionBtn.addEventListener('click', () => { this.mode = 'tension'; this.renderSig = ''; this.render() })
    modes.append(this.tasteBtn, this.tensionBtn)
    this.bar.append(back, modes)

    this.lanes.className = 'pg-dc-lanes'
    this.lanes.setAttribute('aria-label', 'Filter by channel')
    this.body.className = 'pg-dc-body'
    this.said.className = 'pg-said'
    this.said.setAttribute('role', 'status')
    this.said.hidden = true

    this.el.append(this.bar, this.lanes, this.body, this.pulse.el, this.said)
    document.addEventListener('keydown', this.onKeydown)
    this.unsubscribe = feed.subscribe(() => this.render())
    this.render()
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.saidTimer)
    document.removeEventListener('keydown', this.onKeydown)
    this.unsubscribe()
    this.disposeViewer()
    this.acts.dispose()
    this.pulse.dispose()
  }

  private collectItems(): TastingItem[] {
    const waits = this.feed.board.waiting
    const records = this.feed.board.boardRecords()
    const byId = new Map(records.map(r => [r.id, r]))
    const channels = composeChannels({
      cards: this.feed.cards,
      parentOf: card => this.feed.index.parentOf(card),
      dismissed: [],
      pinned: new Map(),
      waits,
      now: Date.now(),
    })
    const chByUid = new Map<string, { key: string; name: string }>()
    for (const ch of channels) {
      for (const m of ch.members) chByUid.set(fiberOf(m), { key: ch.key, name: ch.name })
    }
    const superseded = this.feed.board.allSuperseded()
    const list: TastingItem[] = []
    for (const card of this.feed.cards) {
      const want = wantOf(card, waits)
      if (!want) continue
      const uid = fiberOf(card)
      const rec = want.line ? byId.get(want.line.id) : undefined
      const options = rec?.options?.length ? rec.options : undefined
      const hasCorrection = !!(rec?.corrects || (rec && superseded[rec.id]))
      const isGate = want.kind === 'ask' || want.kind === 'blocked' || !!options?.some(o => o.mode === 'hold')
      const ch = chByUid.get(uid) ?? { key: 'misc', name: 'misc' }
      list.push({ uid, card, want, channel: ch.key, channelName: ch.name, options, hasCorrection, isGate })
    }
    return list.sort((a, b) => Number(b.isGate) - Number(a.isGate) || b.want.at - a.want.at)
  }

  private filtered(): TastingItem[] {
    return this.lane === 'all' ? this.items : this.items.filter(item => item.channel === this.lane)
  }

  private current(): TastingItem | undefined {
    const list = this.filtered()
    if (!list.length) return undefined
    this.cursor = Math.max(0, Math.min(this.cursor, list.length - 1))
    return list[this.cursor]
  }

  private render(): void {
    if (this.disposed) return
    document.title = this.mode === 'tension' ? 'Tension Wire' : 'Tasting Table'
    this.items = this.collectItems()
    const tensions = extractTensions({
      records: this.feed.board.boardRecords(),
      cards: this.feed.cards,
      supersededBy: this.feed.board.allSuperseded(),
      skeptics: this.feed.board.allSkeptics(),
      decisions: this.feed.board.allDecisions(),
    })

    this.tasteBtn.textContent = `Taste & Bend (${this.items.length})`
    this.tasteBtn.setAttribute('aria-selected', String(this.mode === 'taste'))
    this.tensionBtn.textContent = `Tension Wire (${tensions.length})`
    this.tensionBtn.setAttribute('aria-selected', String(this.mode === 'tension'))

    if (!this.feed.loaded) {
      this.lanes.hidden = true
      this.body.replaceChildren(el('p', 'pg-dc-empty', this.feed.failure ?? 'Reading the fleet…'))
      return
    }

    if (this.mode === 'tension' || !this.items.length) {
      this.disposeViewer()
      this.lanes.hidden = true
      const sig = JSON.stringify(['tension', this.items.length, tensions.map(t => [t.id, t.at, t.verdict])])
      if (sig === this.renderSig) return
      this.renderSig = sig
      this.renderTension(tensions, !this.items.length && this.mode === 'taste')
      return
    }

    this.lanes.hidden = false
    this.renderLanes()
    let list = this.filtered()
    if (!list.length) {
      this.lane = 'all'
      this.cursor = 0
      this.renderLanes()
      list = this.filtered()
    }
    const item = this.current()!
    const skeptic = this.feed.board.skepticFor(item.uid)
    const decisions = this.feed.board.decisionsFor(item.uid)
    const sig = JSON.stringify([
      'taste', this.lane, this.cursor, list.length, item.uid, item.want.kind, item.want.at, item.want.text,
      skeptic?.at ?? 0, skeptic?.verdict ?? '', Object.values(decisions).map(d => [d.id, d.choice, d.at]),
      this.challengeOpen,
    ])
    if (sig === this.renderSig) return
    this.renderSig = sig
    this.renderTaste(item, list.length)
  }

  private renderLanes(): void {
    const counts = new Map<string, { name: string; count: number }>()
    for (const item of this.items) {
      const entry = counts.get(item.channel) ?? { name: item.channelName, count: 0 }
      entry.count++
      counts.set(item.channel, entry)
    }
    const mk = (key: string, label: string): HTMLButtonElement => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'pg-dc-lane'
      btn.textContent = label
      btn.toggleAttribute('data-active', this.lane === key)
      btn.addEventListener('click', () => {
        this.lane = key
        this.cursor = 0
        this.challengeOpen = false
        this.renderSig = ''
        this.render()
      })
      return btn
    }
    this.lanes.replaceChildren(
      mk('all', `All (${this.items.length})`),
      ...[...counts.entries()].map(([key, { name, count }]) => mk(key, `#${name} (${count})`)),
    )
  }

  private renderTaste(item: TastingItem, total: number): void {
    const { card, want } = item
    const skeptic = this.feed.board.skepticFor(item.uid)
    const decisions = this.feed.board.decisionsFor(item.uid)
    const wrap = el('section', 'pg-dc-card')
    wrap.dataset.kind = want.kind
    wrap.dataset.gate = String(item.isGate)

    // Header: channel, slug, cognitive badge, pager, Open Thread.
    const head = el('div', 'pg-dc-card-head')
    const meta = el('div', 'pg-dc-meta')
    const ch = el('span', 'pg-dc-ch', `#${item.channelName}`)
    const title = el('h1', 'pg-dc-slug', slug(card))
    title.title = card.name
    const badgeText = item.isGate ? (want.kind === 'blocked' ? 'Blocked' : 'Hold Gate') : want.kind === 'review' ? 'For Review' : want.kind === 'post' ? 'Default-Go · FYI' : 'Default-Go'
    const badge = el('span', 'pg-dc-badge', badgeText)
    badge.dataset.gate = String(item.isGate)
    const age = el('span', 'pg-dc-age', relative(want.at, Date.now()))
    meta.append(ch, title, badge, age)

    const nav = el('div', 'pg-dc-nav')
    const openLink = document.createElement('a')
    openLink.className = 'pg-dc-btn'
    openLink.href = fiberHref(window.location.href, { uid: item.uid, host: card.originId }, 'desk')
    openLink.textContent = 'Open Thread ↗'
    openLink.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      this.opts.navigate(openLink.href)
    })
    const prev = button('pg-dc-btn', '←', () => this.step(-1), 'Previous item (k)')
    const pos = el('span', 'pg-dc-pos', `${this.cursor + 1} / ${total}`)
    const next = button('pg-dc-btn', 'Skip →', () => this.step(1), 'Skip without blocking (j)')
    prev.disabled = total <= 1
    next.disabled = total <= 1
    nav.append(openLink, prev, pos, next)
    head.append(meta, nav)

    // Summary prose (what it asks / outcome / last post).
    const prose = el('div', 'pg-dc-prose')
    const text = want.text?.trim() || card.outcome?.trim() || card.name
    prose.innerHTML = renderMarkdown(text)

    // Artifact stage: unfolds the tapestry or latest file immediately with bidirectional Decision Bridge.
    const stage = el('div', 'pg-dc-stage')
    this.stageEl = stage
    this.mountArtifact(card, stage)

    // Skeptic strip sits directly ABOVE the action dock so caveats are never missed.
    const skepticEl = skepticStrip({
      verdict: skeptic,
      expandCautions: true,
      onRun: async force => {
        try {
          const verdict = await requestSkeptic(this.opts.base, {
            fiber_id: item.uid,
            origin: card.originId,
            ...(force ? { force: true } : {}),
          })
          this.feed.board.applySkeptic(item.uid, verdict)
          this.say(`Skeptic (${verdict.verdict}) recorded for ${slug(card)}.`)
        } catch (error) {
          this.say(`Skeptic failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    // Adaptive action dock.
    const dock = el('div', 'pg-dc-dock')
    const guarded = item.isGate || item.hasCorrection || skepticCautions(skeptic)
    if (item.options?.length) {
      const optRow = el('div', 'pg-dc-options')
      const existing = want.line ? decisions[want.line.id] : undefined
      for (const opt of item.options) {
        const picked = existing?.choice === opt.id
        const btn = button('pg-dc-opt', picked ? `${opt.label} ✓` : opt.default ? `${opt.label} · running` : opt.label, () => {
          void this.recordChoice(item, opt, !guarded && opt.mode !== 'hold')
        })
        btn.toggleAttribute('data-selected', picked)
        btn.toggleAttribute('data-default', !!opt.default)
        optRow.append(btn)
      }
      dock.append(optRow)
    }

    const acts = el('div', 'pg-dc-acts')
    if (want.kind === 'review') {
      acts.append(
        button('pg-dc-btn pg-dc-temper', 'Temper', () => this.acts.run(card, 'temper'), 'Temper (no auto-advance on review)'),
        button('pg-dc-btn pg-dc-discard', 'Discard', () => this.acts.run(card, 'discard'), 'Discard'),
        button('pg-dc-btn', 'Rest', () => this.acts.run(card, 'rest'), 'Rest'),
      )
    } else if (want.kind === 'post') {
      acts.append(button('pg-dc-btn pg-dc-primary', '✓ Read (e)', () => {
        this.feed.board.clear(item.uid)
        this.say(`Read ${slug(card)}.`)
        if (!guarded) this.step(1)
      }, 'Mark read and continue'))
    }

    acts.append(
      button('pg-dc-btn pg-dc-challenge', '⚑ Challenge premise', () => {
        this.challengeDraft = `> ${text.split('\n')[0].slice(0, 160)}\n`
        this.challengeOpen = !this.challengeOpen
        this.renderSig = ''
        this.render()
      }, 'Push back on the premise instead of picking an option'),
      button('pg-dc-btn pg-dc-hold', '⏸ Hold / Stop', () => {
        void this.sendSpecial(item, 'hold', 'Hold — wait for me before proceeding')
      }, 'Ask this thread to pause without guilt'),
    )
    dock.append(acts)

    if (this.challengeOpen) {
      const form = el('div', 'pg-dc-challenge-box')
      const area = document.createElement('textarea')
      area.className = 'pg-dc-challenge-input'
      area.rows = 3
      area.value = this.challengeDraft
      area.placeholder = 'What assumption looks shaky, or what should change?'
      area.addEventListener('input', () => { this.challengeDraft = area.value })
      area.addEventListener('keydown', event => {
        event.stopPropagation()
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault()
          void this.sendSpecial(item, 'challenge', area.value.trim())
        }
      })
      const sendChallenge = button('pg-dc-btn pg-dc-primary', 'Send challenge ⌘↵', () => {
        void this.sendSpecial(item, 'challenge', area.value.trim())
      })
      form.append(area, sendChallenge)
      dock.append(form)
      queueMicrotask(() => { area.focus(); area.setSelectionRange(area.value.length, area.value.length) })
    }

    wrap.append(head, prose, stage, skepticEl, dock)
    this.body.replaceChildren(wrap)
  }

  private mountArtifact(card: KanbanCard, stage: HTMLElement): void {
    const uid = fiberOf(card)
    const key = `${card.originId}:${uid}`
    if (this.viewerKey === key && this.viewer) {
      stage.replaceChildren(this.viewer)
      return
    }
    this.disposeViewer()
    this.viewerKey = key
    stage.replaceChildren(el('p', 'pg-dc-stage-note', 'Loading tapestry…'))
    void this.leads.of(card).then(lead => {
      if (this.disposed || this.viewerKey !== key || this.stageEl !== stage) return
      const fallback = this.feed.sends.sends(card)[0]
      const targetKey = lead?.key ?? fallback?.key
      const parsed = targetKey ? parseDocKey(targetKey) : null
      if (!parsed) {
        stage.replaceChildren()
        stage.hidden = true
        return
      }
      stage.hidden = false
      const viewer = buildFileViewer(this.opts.base, parsed.path, parsed.owner, undefined, undefined, {
        active: true,
        decisions: createDecisionHost({
          base: this.opts.base,
          card,
          board: this.feed.board,
          cards: () => this.feed.cards,
          refresh: () => this.feed.refresh(),
          onChallenge: claim => {
            this.challengeDraft = `> ${claim}\n`
            this.challengeOpen = true
            this.renderSig = ''
            this.render()
          },
        }),
      })
      this.viewer = viewer
      stage.replaceChildren(viewer)
    })
  }

  private disposeViewer(): void {
    disposeFileViewer(this.viewer)
    this.viewer = null
    this.viewerKey = ''
  }

  private renderTension(tensions: ReturnType<typeof extractTensions>, caughtUp: boolean): void {
    const wrap = el('section', 'pg-dc-tension')
    if (caughtUp) {
      const calm = el('p', 'pg-dc-calm', 'Nothing waits on you right now — live threads are proceeding on their defaults. Here is what moved, reversed, or raised tension across the fleet:')
      wrap.append(calm)
    }
    if (!tensions.length) {
      wrap.append(el('p', 'pg-dc-empty', 'No self-corrections, skeptic flags, or open forks recorded in reach yet.'))
      this.body.replaceChildren(wrap)
      return
    }
    const list = el('ol', 'pg-dc-tlist')
    const now = Date.now()
    for (const item of tensions) {
      const li = el('li', 'pg-dc-titem')
      li.dataset.kind = item.kind
      const head = el('div', 'pg-dc-thead')
      const tag = el('span', 'pg-dc-ttag', item.kind === 'skeptic' ? `skeptic · ${item.verdict}` : item.kind)
      const who = el('span', 'pg-dc-twho', item.label)
      const age = el('span', 'pg-dc-age', relative(item.at, now))
      head.append(tag, who, age)
      if (item.card) {
        const link = document.createElement('a')
        link.className = 'pg-dc-topen'
        link.href = fiberHref(window.location.href, { uid: fiberOf(item.card), host: item.card.originId }, 'desk')
        link.textContent = 'Thread ↗'
        link.addEventListener('click', event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          this.opts.navigate(link.href)
        })
        head.append(link)
      }
      const line = el('p', 'pg-dc-tline', item.headline)
      li.append(head, line)
      if (item.priorText) li.append(el('p', 'pg-dc-tprior', `Superseded: ${item.priorText}`))
      if (item.detail) li.append(el('p', 'pg-dc-tdetail', item.detail))
      list.append(li)
    }
    wrap.append(list)
    this.body.replaceChildren(wrap)
  }

  private async recordChoice(item: TastingItem, opt: BoardOption, advance: boolean): Promise<void> {
    const id = item.want.line?.id ?? 'choice'
    const now = Date.now()
    try {
      await postDecisions(this.opts.base, {
        fiber_id: item.uid,
        origin: item.card.originId,
        decisions: [{ id, choice: opt.id, label: opt.label, kind: 'choice', ...(opt.mode ? { mode: opt.mode } : {}), ...(opt.default ? { default: true } : {}) }],
        deliver: true,
        clear_ask: true,
      })
      this.feed.board.applyDecisions(item.uid, [{ id, choice: opt.id, label: opt.label, kind: 'choice', mode: opt.mode, delivered: true, at: now }])
      this.say(`Recorded “${opt.label}” for ${slug(item.card)}.`)
      this.feed.refresh()
      if (advance) this.step(1)
    } catch (error) {
      this.say(error instanceof Error ? error.message : 'Could not record choice')
    }
  }

  private async sendSpecial(item: TastingItem, kind: 'hold' | 'challenge', note: string): Promise<void> {
    const clean = note || (kind === 'hold' ? 'Hold before proceeding' : 'Challenging premise')
    const id = `${kind}:${item.want.line?.id ?? 'thread'}`
    const now = Date.now()
    try {
      await postDecisions(this.opts.base, {
        fiber_id: item.uid,
        origin: item.card.originId,
        decisions: [{ id, choice: kind, label: clean.slice(0, 120), note: clean, kind }],
        deliver: true,
        clear_ask: false,
      })
      this.feed.board.applyDecisions(item.uid, [{ id, choice: kind, label: clean.slice(0, 120), note: clean, kind, delivered: true, at: now }])
      this.challengeOpen = false
      this.challengeDraft = ''
      this.renderSig = ''
      this.say(kind === 'hold' ? `Held ${slug(item.card)}.` : `Sent challenge to ${slug(item.card)}.`)
      this.feed.refresh()
      this.render()
    } catch (error) {
      this.say(error instanceof Error ? error.message : 'Could not send')
    }
  }

  private step(delta: number): void {
    const list = this.filtered()
    if (!list.length) return
    this.cursor = (this.cursor + delta + list.length) % list.length
    this.challengeOpen = false
    this.renderSig = ''
    this.render()
  }

  private readonly onKeydown = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (this.mode !== 'taste') return
    if (event.key === 'j' || event.key === 'ArrowRight') { event.preventDefault(); this.step(1) }
    else if (event.key === 'k' || event.key === 'ArrowLeft') { event.preventDefault(); this.step(-1) }
    else if (event.key === 'e') {
      const cur = this.current()
      if (cur && cur.want.kind === 'post') {
        event.preventDefault()
        this.feed.board.clear(cur.uid)
        this.say(`Read ${slug(cur.card)}.`)
        if (!cur.isGate && !cur.hasCorrection) this.step(1)
      }
    }
  }

  private say(text: string): void {
    if (this.disposed) return
    clearTimeout(this.saidTimer)
    this.said.textContent = text
    this.said.hidden = false
    this.saidTimer = window.setTimeout(() => { this.said.hidden = true }, 4_000)
  }
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const button = (className: string, text: string, onClick: () => void, title?: string): HTMLButtonElement => {
  const node = el('button', className, text)
  node.type = 'button'
  if (title) node.title = title
  node.addEventListener('click', onClick)
  return node
}
