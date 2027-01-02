import { daemonErrorMessage, daemonFetch, responseError } from '../board/daemonApi.js'
import {
  isCoordinatorWorker,
  nonCoordinatorWorkers,
  parseSwarmAPIResponse,
  swarmSummaryEqual,
  type SwarmPlan,
  type SwarmPost,
  type SwarmSummary,
  type SwarmWorker,
} from '../board/swarmTypes.js'

/** Incremental poll interval while the swarm panel is mounted and visible. */
export const SWARM_POLL_MS = 5_000

export interface SwarmPanelOptions {
  base: string
  fiber: string
  origin?: string
  initialSummary?: SwarmSummary
  /** Visual host surface: standalone ThreadPage ('page') or Fleet Map drawer ('map'). */
  surface?: 'page' | 'map'
}

export interface SwarmPanelUpdate {
  fiber?: string
  origin?: string
  initialSummary?: SwarmSummary
}

export type WorkerVisualStatus = 'working' | 'waiting' | 'done' | 'stopped' | 'killed'

const STATUS_RANK: Record<WorkerVisualStatus, number> = {
  working: 0,
  waiting: 1,
  done: 2,
  stopped: 3,
  killed: 4,
}

export function normalizeWorkerStatus(worker: Pick<SwarmWorker, 'status' | 'done' | 'killed'>): WorkerVisualStatus {
  if (worker.killed || worker.status === 'killed') return 'killed'
  if (worker.done || worker.status === 'done') return 'done'
  if (worker.status === 'working') return 'working'
  if (worker.status === 'stopped') return 'stopped'
  return 'waiting'
}

export function isDonePost(post: Pick<SwarmPost, 'done' | 'kind' | 'text'>): boolean {
  if (post.done === true || post.kind === 'done') return true
  return /^\s*(?:@[\w-]+\s+)*\[done\]/i.test(post.text)
}

export function firstLinePreview(text: string, maxChars = 140): string {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const first = lines[0] ?? ''
  const cleaned = first.replace(/^#+\s*/, '')
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned
}

function formatPostClock(iso: string): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function agentHueIndex(name: string): number {
  let h = 0
  for (let i = 0; i < name.length; i++) h = ((h * 31) + name.charCodeAt(i)) | 0
  return Math.abs(h) % 6
}

/** Safe inline text renderer that highlights `@mentions`, `#seq` refs, and `[done]` markers without HTML injection. */
function appendFormattedText(target: HTMLElement, text: string): void {
  const token = /(@[a-z0-9][a-z0-9_-]*|#\d+|\[done\])/gi
  let cursor = 0
  for (const match of text.matchAll(token)) {
    const idx = match.index ?? 0
    if (idx > cursor) target.append(document.createTextNode(text.slice(cursor, idx)))
    const raw = match[0]
    const span = document.createElement('span')
    if (raw.startsWith('@')) span.className = 'sw-mention'
    else if (raw.startsWith('#')) span.className = 'sw-seq-ref'
    else span.className = 'sw-done-inline'
    span.textContent = raw
    target.append(span)
    cursor = idx + raw.length
  }
  if (cursor < text.length) target.append(document.createTextNode(text.slice(cursor)))
}

/**
 * Live auto-refreshing Antigravity `/swarm` panel for ThreadPage and the Fleet Map drawer.
 * Seeds immediately from `initialSummary` (zero blank flash), fetches full swarm state on mount,
 * and polls `/api/v1/swarm?fiber=...&origin=...&since=<last_seq>` every 5s while visible and awake.
 */
export class SwarmPanel {
  readonly el = document.createElement('div')
  private readonly base: string
  private fiber: string
  private origin?: string
  private summary?: SwarmSummary
  private plan?: SwarmPlan
  private workers: SwarmWorker[] = []
  private active = true
  private readonly postsBySeq = new Map<number, SwarmPost>()
  private readonly openBriefs = new Set<number>()
  private filterAgent: string | null = null
  private newestFirst = true
  private lastSeq = 0
  private hasFullFetch = false
  private loading = false
  private notFound = false
  private error: string | null = null
  private lastUpdatedAt: number | null = null
  private mounted = false
  private suspended = false
  private disposed = false
  private fetchGen = 0
  private pollTimer: number | undefined
  private abortController: AbortController | null = null

  constructor(opts: SwarmPanelOptions) {
    this.base = opts.base.replace(/\/+$/, '')
    this.fiber = opts.fiber
    this.origin = opts.origin
    this.el.className = opts.surface === 'map' ? 'sw-panel sw-panel--map' : 'sw-panel'
    this.el.setAttribute('aria-label', 'Swarm board')
    if (opts.initialSummary) this.seedFromSummary(opts.initialSummary)
    this.render()
  }

  mount(host?: HTMLElement): HTMLElement {
    if (this.disposed) return this.el
    if (host && this.el.parentElement !== host) host.append(this.el)
    if (!this.mounted) {
      this.mounted = true
      document.addEventListener('visibilitychange', this.onVisibilityChange)
    }
    if (!this.suspended && this.isDocumentVisible()) {
      void this.pollNow()
    }
    return this.el
  }

  update(patch: SwarmPanelUpdate): void {
    if (this.disposed) return
    const nextFiber = patch.fiber ?? this.fiber
    const nextOrigin = patch.origin !== undefined ? patch.origin : this.origin
    const targetChanged = nextFiber !== this.fiber || nextOrigin !== this.origin

    if (targetChanged) {
      this.fiber = nextFiber
      this.origin = nextOrigin
      this.resetState()
      if (patch.initialSummary) this.seedFromSummary(patch.initialSummary)
      this.render()
      if (this.mounted && !this.suspended && this.isDocumentVisible()) void this.pollNow()
      return
    }

    if (patch.initialSummary && !swarmSummaryEqual(patch.initialSummary, this.summary)) {
      const prevSeq = this.lastSeq
      const swarmChanged = this.summary && this.summary.swarm_id !== patch.initialSummary.swarm_id
      if (swarmChanged) {
        this.postsBySeq.clear()
        this.openBriefs.clear()
        this.hasFullFetch = false
        this.lastSeq = 0
      }
      this.summary = patch.initialSummary
      if (!this.hasFullFetch || patch.initialSummary.last_seq >= prevSeq) {
        this.workers = patch.initialSummary.workers
      }
      if (patch.initialSummary.recent_posts) {
        for (const p of patch.initialSummary.recent_posts) this.postsBySeq.set(p.seq, p)
      }
      this.notFound = false
      this.render()
      if (patch.initialSummary.last_seq > prevSeq && this.mounted && !this.suspended && this.isDocumentVisible()) {
        void this.pollNow()
      }
    }
  }

  suspend(): void {
    if (this.suspended) return
    this.suspended = true
    this.stopPolling()
  }

  resume(): void {
    if (this.disposed) return
    this.suspended = false
    if (this.mounted && this.isDocumentVisible()) {
      void this.pollNow()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.mounted = false
    this.stopPolling()
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.el.remove()
  }

  refresh(): Promise<void> {
    return this.pollNow()
  }

  private seedFromSummary(summary: SwarmSummary): void {
    this.summary = summary
    this.workers = summary.workers
    this.active = summary.working_count > 0 || summary.waiting_count > 0
    if (summary.recent_posts) {
      for (const p of summary.recent_posts) this.postsBySeq.set(p.seq, p)
    }
  }

  private resetState(): void {
    this.stopPolling()
    this.summary = undefined
    this.plan = undefined
    this.workers = []
    this.active = true
    this.postsBySeq.clear()
    this.openBriefs.clear()
    this.filterAgent = null
    this.lastSeq = 0
    this.hasFullFetch = false
    this.loading = false
    this.notFound = false
    this.error = null
    this.lastUpdatedAt = null
  }

  private isDocumentVisible(): boolean {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden'
  }

  private readonly onVisibilityChange = (): void => {
    if (this.disposed || !this.mounted || this.suspended) return
    if (this.isDocumentVisible()) void this.pollNow()
    else this.stopPolling()
  }

  private stopPolling(): void {
    clearTimeout(this.pollTimer)
    this.pollTimer = undefined
    this.abortController?.abort()
    this.abortController = null
    this.fetchGen++
  }

  private scheduleNextPoll(): void {
    clearTimeout(this.pollTimer)
    if (this.disposed || !this.mounted || this.suspended || !this.isDocumentVisible()) return
    this.pollTimer = window.setTimeout(() => {
      void this.pollNow()
    }, SWARM_POLL_MS)
  }

  private buildUrl(): string {
    const params = new URLSearchParams()
    params.set('fiber', this.fiber)
    if (this.origin) params.set('origin', this.origin)
    if (this.hasFullFetch && this.lastSeq > 0) params.set('since', String(this.lastSeq))
    return `${this.base}/api/v1/swarm?${params.toString()}`
  }

  private async pollNow(): Promise<void> {
    if (this.disposed || !this.mounted || this.suspended) return
    clearTimeout(this.pollTimer)
    this.pollTimer = undefined
    this.abortController?.abort()
    const controller = new AbortController()
    this.abortController = controller
    const gen = ++this.fetchGen

    this.loading = true
    this.renderRefreshState()

    try {
      const resp = await daemonFetch(this.buildUrl(), { signal: controller.signal })
      if (this.disposed || gen !== this.fetchGen) return
      if (resp.status === 404) {
        this.loading = false
        this.notFound = true
        this.error = null
        this.render()
        this.scheduleNextPoll()
        return
      }
      if (!resp.ok) {
        const msg = await responseError(resp, 'Swarm unavailable')
        if (this.disposed || gen !== this.fetchGen) return
        this.loading = false
        this.error = msg
        this.render()
        this.scheduleNextPoll()
        return
      }
      const raw: unknown = await resp.json()
      if (this.disposed || gen !== this.fetchGen) return
      const parsed = parseSwarmAPIResponse(raw)
      this.loading = false
      if (!parsed) {
        this.error = 'Malformed swarm response'
        this.render()
        this.scheduleNextPoll()
        return
      }
      this.applyResponse(parsed)
      this.scheduleNextPoll()
    } catch (err) {
      if (this.disposed || gen !== this.fetchGen) return
      if (err instanceof DOMException && err.name === 'AbortError') return
      this.loading = false
      this.error = daemonErrorMessage(err)
      this.render()
      this.scheduleNextPoll()
    }
  }

  private applyResponse(data: ReturnType<typeof parseSwarmAPIResponse> & object): void {
    const switchedSwarm = this.summary && this.summary.swarm_id !== data.swarm.swarm_id
    if (switchedSwarm) {
      this.postsBySeq.clear()
      this.openBriefs.clear()
      this.filterAgent = null
      this.lastSeq = 0
    }
    this.summary = data.swarm
    this.plan = data.plan ?? this.plan
    this.workers = data.workers.length ? data.workers : data.swarm.workers
    this.active = data.active
    for (const post of data.posts) {
      this.postsBySeq.set(post.seq, post)
      if (post.seq > this.lastSeq) this.lastSeq = post.seq
    }
    if (data.swarm.last_seq > this.lastSeq) this.lastSeq = data.swarm.last_seq
    this.hasFullFetch = true
    this.notFound = false
    this.error = null
    this.lastUpdatedAt = Date.now()
    this.render()
  }

  private renderRefreshState(): void {
    const btn = this.el.querySelector<HTMLButtonElement>('.sw-refresh-btn')
    if (btn) btn.toggleAttribute('data-loading', this.loading)
  }

  private render(): void {
    this.el.replaceChildren()

    if (!this.summary) {
      if (this.error) {
        this.el.append(this.buildNotice('error', this.error))
      } else if (this.notFound) {
        this.el.append(
          this.buildNotice(
            'empty',
            'No active swarm on this thread yet.',
            'Start `/swarm` in the coordinator session and its workers and board will appear here live.',
          ),
        )
      } else {
        this.el.append(this.buildNotice('loading', 'Reading swarm state…'))
      }
      return
    }

    const summary = this.summary
    const goal = this.plan?.goal ?? summary.goal
    const allWorkers = this.workers.length ? this.workers : summary.workers
    const subWorkers = nonCoordinatorWorkers(allWorkers)
    const coordinator = allWorkers.find(isCoordinatorWorker)

    // ── Header ───────────────────────────────────────────────────────────────
    const header = document.createElement('header')
    header.className = 'sw-header'

    const titleRow = document.createElement('div')
    titleRow.className = 'sw-title-row'

    const titleWrap = document.createElement('div')
    titleWrap.className = 'sw-title-wrap'

    const glyph = document.createElement('span')
    glyph.className = 'sw-glyph'
    glyph.setAttribute('aria-hidden', 'true')
    glyph.textContent = '✦'

    const heading = document.createElement('h2')
    heading.className = 'sw-title'
    heading.textContent = summary.title || goal?.title || 'Active Swarm'

    const statePill = document.createElement('span')
    const isLive = this.active || summary.working_count > 0
    statePill.className = `sw-live-pill ${isLive ? 'sw-live-pill--live' : 'sw-live-pill--idle'}`
    statePill.textContent = isLive ? 'Live' : 'Idle'

    titleWrap.append(glyph, heading, statePill)

    const metaRow = document.createElement('div')
    metaRow.className = 'sw-meta-controls'

    const seqEl = document.createElement('span')
    seqEl.className = 'sw-seq-pill'
    seqEl.title = `Latest board sequence #${Math.max(this.lastSeq, summary.last_seq)}`
    seqEl.textContent = `#${Math.max(this.lastSeq, summary.last_seq)}`

    const refreshBtn = document.createElement('button')
    refreshBtn.type = 'button'
    refreshBtn.className = 'sw-refresh-btn'
    refreshBtn.toggleAttribute('data-loading', this.loading)
    refreshBtn.title = this.lastUpdatedAt
      ? `Refresh swarm (updated ${formatPostClock(new Date(this.lastUpdatedAt).toISOString())})`
      : 'Refresh swarm'
    refreshBtn.setAttribute('aria-label', 'Refresh swarm')
    refreshBtn.textContent = '↻'
    refreshBtn.addEventListener('click', () => void this.pollNow())

    metaRow.append(seqEl, refreshBtn)
    titleRow.append(titleWrap, metaRow)
    header.append(titleRow)

    if (goal && (goal.title || goal.line)) {
      const goalBox = document.createElement('div')
      goalBox.className = 'sw-goal'
      if (goal.title && goal.title !== heading.textContent) {
        const gt = document.createElement('div')
        gt.className = 'sw-goal-title'
        gt.textContent = goal.title
        goalBox.append(gt)
      }
      if (goal.line) {
        const gl = document.createElement('p')
        gl.className = 'sw-goal-line'
        gl.textContent = goal.line
        goalBox.append(gl)
      }
      if (goalBox.childElementCount > 0) header.append(goalBox)
    }

    const stats = document.createElement('div')
    stats.className = 'sw-stats'
    const counts: Array<[WorkerVisualStatus, number, string]> = [
      ['working', summary.working_count, 'working'],
      ['waiting', summary.waiting_count, 'waiting'],
      ['done', summary.done_count, 'done'],
      ['stopped', summary.stopped_count ?? subWorkers.filter(w => normalizeWorkerStatus(w) === 'stopped').length, 'stopped'],
      ['killed', summary.killed_count ?? subWorkers.filter(w => normalizeWorkerStatus(w) === 'killed').length, 'killed'],
    ]
    for (const [tone, count, word] of counts) {
      if (count <= 0) continue
      const badge = document.createElement('span')
      badge.className = `sw-stat sw-stat--${tone}`
      const dot = document.createElement('span')
      dot.className = `sw-dot sw-dot--${tone}`
      dot.setAttribute('aria-hidden', 'true')
      const txt = document.createElement('span')
      txt.textContent = `${count} ${word}`
      badge.append(dot, txt)
      stats.append(badge)
    }
    if (stats.childElementCount === 0) {
      const badge = document.createElement('span')
      badge.className = 'sw-stat sw-stat--waiting'
      badge.textContent = `${summary.worker_count} workers`
      stats.append(badge)
    }
    header.append(stats)

    if (this.error) {
      const banner = document.createElement('div')
      banner.className = 'sw-inline-error'
      banner.setAttribute('role', 'status')
      const msg = document.createElement('span')
      msg.textContent = `Sync paused: ${this.error}`
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'sw-retry-link'
      retry.textContent = 'Retry'
      retry.addEventListener('click', () => void this.pollNow())
      banner.append(msg, retry)
      header.append(banner)
    }

    this.el.append(header)

    // ── Worker Roster ────────────────────────────────────────────────────────
    const rosterSection = document.createElement('section')
    rosterSection.className = 'sw-section sw-roster-section'

    const rosterHead = document.createElement('div')
    rosterHead.className = 'sw-section-head'
    const rosterTitle = document.createElement('h3')
    rosterTitle.className = 'sw-section-title'
    rosterTitle.textContent = 'Workers'
    const rosterCount = document.createElement('span')
    rosterCount.className = 'sw-section-count'
    rosterCount.textContent = `${subWorkers.length} worker${subWorkers.length === 1 ? '' : 's'}`
    rosterHead.append(rosterTitle, rosterCount)
    rosterSection.append(rosterHead)

    const sortedSubs = [...subWorkers].sort((a, b) => {
      const ra = STATUS_RANK[normalizeWorkerStatus(a)]
      const rb = STATUS_RANK[normalizeWorkerStatus(b)]
      return ra - rb || a.name.localeCompare(b.name)
    })

    const rosterList = document.createElement('div')
    rosterList.className = 'sw-roster'
    for (const worker of sortedSubs) {
      rosterList.append(this.buildWorkerCard(worker, false))
    }
    if (coordinator) {
      rosterList.append(this.buildWorkerCard(coordinator, true))
    }
    if (rosterList.childElementCount === 0) {
      const empty = document.createElement('p')
      empty.className = 'sw-muted-line'
      empty.textContent = 'No workers spawned yet.'
      rosterSection.append(empty)
    } else {
      rosterSection.append(rosterList)
    }
    this.el.append(rosterSection)

    // ── Live Board Feed ──────────────────────────────────────────────────────
    const boardSection = document.createElement('section')
    boardSection.className = 'sw-section sw-board-section'

    const boardHead = document.createElement('div')
    boardHead.className = 'sw-section-head'
    const boardTitleWrap = document.createElement('div')
    boardTitleWrap.className = 'sw-section-head-left'
    const boardTitle = document.createElement('h3')
    boardTitle.className = 'sw-section-title'
    boardTitle.textContent = 'Message Board'

    const allPosts = [...this.postsBySeq.values()].sort((a, b) =>
      this.newestFirst ? b.seq - a.seq : a.seq - b.seq,
    )
    const filteredPosts = this.filterAgent
      ? allPosts.filter(p => p.agent === this.filterAgent)
      : allPosts

    const boardCount = document.createElement('span')
    boardCount.className = 'sw-section-count'
    const totalCount = Math.max(allPosts.length, summary.post_count ?? 0)
    boardCount.textContent = this.filterAgent
      ? `${filteredPosts.length} of ${totalCount}`
      : `${totalCount} post${totalCount === 1 ? '' : 's'}`

    boardTitleWrap.append(boardTitle, boardCount)

    const boardTools = document.createElement('div')
    boardTools.className = 'sw-board-tools'
    if (this.filterAgent) {
      const clearFilter = document.createElement('button')
      clearFilter.type = 'button'
      clearFilter.className = 'sw-filter-chip'
      clearFilter.textContent = `@${this.filterAgent} ×`
      clearFilter.title = 'Clear worker filter'
      clearFilter.addEventListener('click', () => {
        this.filterAgent = null
        this.render()
      })
      boardTools.append(clearFilter)
    }
    const orderBtn = document.createElement('button')
    orderBtn.type = 'button'
    orderBtn.className = 'sw-order-btn'
    orderBtn.textContent = this.newestFirst ? 'Newest first' : 'Chronological'
    orderBtn.addEventListener('click', () => {
      this.newestFirst = !this.newestFirst
      this.render()
    })
    boardTools.append(orderBtn)

    boardHead.append(boardTitleWrap, boardTools)
    boardSection.append(boardHead)

    if (filteredPosts.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'sw-muted-line'
      empty.textContent = this.filterAgent
        ? `No posts from ${this.filterAgent} yet.`
        : this.loading && !this.hasFullFetch
          ? 'Loading board posts…'
          : 'No board posts recorded yet.'
      boardSection.append(empty)
    } else {
      const feedList = document.createElement('ol')
      feedList.className = 'sw-feed'
      for (const post of filteredPosts) {
        feedList.append(this.buildPostRow(post))
      }
      boardSection.append(feedList)
    }

    this.el.append(boardSection)
  }

  private buildWorkerCard(worker: SwarmWorker, isCoord: boolean): HTMLElement {
    const status = normalizeWorkerStatus(worker)
    const card = document.createElement('button')
    card.type = 'button'
    card.className = isCoord ? 'sw-worker sw-worker--coordinator' : 'sw-worker'
    card.dataset.status = status
    card.dataset.role = isCoord ? 'coordinator' : 'worker'
    card.dataset.worker = worker.name
    if (this.filterAgent === worker.name) card.setAttribute('data-selected', 'true')
    card.title = `Filter board posts by ${worker.name}`
    card.addEventListener('click', () => {
      this.filterAgent = this.filterAgent === worker.name ? null : worker.name
      this.render()
    })

    const top = document.createElement('div')
    top.className = 'sw-worker-top'

    const dot = document.createElement('span')
    dot.className = `sw-dot sw-dot--${status}`
    dot.setAttribute('aria-hidden', 'true')

    const name = document.createElement('span')
    name.className = 'sw-worker-name'
    name.textContent = worker.name

    const statusBadge = document.createElement('span')
    statusBadge.className = `sw-worker-status sw-worker-status--${status}`
    statusBadge.textContent = status

    top.append(dot, name, statusBadge)

    if (isCoord) {
      const roleTag = document.createElement('span')
      roleTag.className = 'sw-tag sw-tag--role'
      roleTag.textContent = 'coordinator'
      top.append(roleTag)
    }
    if (worker.model) {
      const modelTag = document.createElement('span')
      modelTag.className = 'sw-tag sw-tag--model'
      modelTag.textContent = worker.model
      top.append(modelTag)
    }
    if (worker.workspace_mode) {
      const wsTag = document.createElement('span')
      wsTag.className = 'sw-tag sw-tag--ws'
      wsTag.textContent = worker.workspace_mode
      if (worker.workspace) wsTag.title = worker.workspace
      top.append(wsTag)
    }
    if (worker.git && (worker.git.commit_count > 0 || worker.git.dirty_count > 0)) {
      const gitTag = document.createElement('span')
      gitTag.className = 'sw-tag sw-tag--git'
      const parts: string[] = []
      if (worker.git.commit_count > 0) parts.push(`+${worker.git.commit_count}`)
      if (worker.git.dirty_count > 0) parts.push(`${worker.git.dirty_count} dirty`)
      gitTag.textContent = `⎇ ${parts.join(' · ')}`
      if (worker.git.branch || worker.git.head) {
        gitTag.title = [worker.git.branch, worker.git.head].filter(Boolean).join(' @ ')
      }
      top.append(gitTag)
    }

    card.append(top)

    const taskText = worker.task || this.plan?.tasks?.[worker.name]
    if (taskText) {
      const task = document.createElement('div')
      task.className = 'sw-worker-task'
      task.textContent = taskText
      card.append(task)
    }

    return card
  }

  private buildPostRow(post: SwarmPost): HTMLLIElement {
    const done = isDonePost(post)
    const isBrief = post.kind === 'brief'

    const li = document.createElement('li')
    li.className = 'sw-post'
    li.dataset.seq = String(post.seq)
    if (done) li.dataset.done = 'true'
    if (post.kind) li.dataset.kind = post.kind

    const meta = document.createElement('div')
    meta.className = 'sw-post-meta'

    const seq = document.createElement('span')
    seq.className = 'sw-post-seq'
    seq.textContent = `#${post.seq}`

    const agent = document.createElement('span')
    agent.className = 'sw-post-agent'
    agent.dataset.hue = String(agentHueIndex(post.agent))
    if (post.agent === 'coordinator') agent.dataset.coordinator = 'true'
    agent.textContent = post.agent

    meta.append(seq, agent)

    if (done) {
      const badge = document.createElement('span')
      badge.className = 'sw-done-badge'
      badge.textContent = 'done'
      meta.append(badge)
    }
    if (isBrief) {
      const kindTag = document.createElement('span')
      kindTag.className = 'sw-kind-tag'
      kindTag.textContent = 'brief'
      meta.append(kindTag)
    }

    if (post.time) {
      const time = document.createElement('time')
      time.className = 'sw-post-time'
      time.dateTime = post.time
      time.title = post.time
      time.textContent = formatPostClock(post.time)
      meta.append(time)
    }

    li.append(meta)

    if (isBrief) {
      const details = document.createElement('details')
      details.className = 'sw-brief'
      details.open = this.openBriefs.has(post.seq)
      details.addEventListener('toggle', () => {
        if (details.open) this.openBriefs.add(post.seq)
        else this.openBriefs.delete(post.seq)
      })
      const summaryEl = document.createElement('summary')
      summaryEl.className = 'sw-brief-summary'
      summaryEl.textContent = firstLinePreview(post.text) || 'Assignment brief'
      const body = document.createElement('div')
      body.className = 'sw-post-body'
      appendFormattedText(body, post.text)
      details.append(summaryEl, body)
      li.append(details)
    } else {
      const body = document.createElement('div')
      body.className = 'sw-post-body'
      appendFormattedText(body, post.text)
      li.append(body)
    }

    return li
  }

  private buildNotice(kind: 'loading' | 'empty' | 'error', title: string, detail?: string): HTMLElement {
    const box = document.createElement('div')
    box.className = `sw-notice sw-notice--${kind}`
    const h = document.createElement('p')
    h.className = 'sw-notice-title'
    h.textContent = title
    box.append(h)
    if (detail) {
      const d = document.createElement('p')
      d.className = 'sw-notice-detail'
      d.textContent = detail
      box.append(d)
    }
    if (kind === 'error') {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'sw-retry-btn'
      btn.textContent = 'Try again'
      btn.addEventListener('click', () => void this.pollNow())
      box.append(btn)
    }
    return box
  }
}
