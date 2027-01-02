import type { BoardFeed } from './boardFeed.js'
import { getDaemonJson, postDaemonJson } from './daemonApi.js'
import type { KanbanCard } from './KanbanTypes.js'
import { slug } from './threadOutline.js'

/** `challenge` and `hold` are read from older records and never written here. */
export type DecisionKind = 'choice' | 'taste' | 'comment' | 'challenge' | 'hold'
export type DecisionMode = 'default-go' | 'hold'

export interface BoardOption {
  id: string
  label: string
  default?: boolean
  mode?: DecisionMode
}

/** A decision or comment as it is recorded and sent. */
export interface DecisionInput {
  id: string
  choice: string
  label?: string
  value?: number | string
  default?: boolean
  note?: string
  kind?: DecisionKind
  mode?: DecisionMode
}

export interface StoredDecision {
  id: string
  choice: string
  label?: string
  value?: number | string
  note?: string
  kind: DecisionKind
  mode?: DecisionMode
  delivered?: boolean
  at: number
  fiber?: string
}

export interface PulseProviderFuel {
  status?: string
  authenticated?: boolean
  remaining_pct?: number | null
}

export interface PulseFuel {
  claude?: number | PulseProviderFuel | null
  antigravity?: number | PulseProviderFuel | null
  copilot?: number | PulseProviderFuel | null
  checked_at?: string | null
}

export interface PulseData {
  hosts: { up: number; total: number; skewed: number | string[]; unreachable: string[] }
  workers: { working: number; idle: number; blocked: number; awaiting_review: number; orchestrator_review: number }
  attention: { asks: number; waiting: number; human_6h: number; total_6h: number }
  fuel: PulseFuel
}

export interface DecideRequest {
  fiber_id: string
  origin?: string
  decisions: DecisionInput[]
  deliver?: boolean
  clear_ask?: boolean
  /** The thread whose page these were picked on, when it is not the one they go to. */
  page?: string
}

export interface DecideResponse {
  ok?: boolean
  decisions?: StoredDecision[]
  delivered?: boolean
}

/** A thread a page's cards speak to. */
export interface DecisionTarget {
  uid: string
  /** Every name a page may give it; a page's own thread also goes unnamed (`''`). */
  names: string[]
  label: string
  origin?: string
}

/** What an interactive page needs of the board: who its cards speak to, what was already sent, and how to send. */
export interface DecisionHost {
  own: DecisionTarget
  /** The thread a page names, or its own when it names none. */
  target(name?: string): DecisionTarget
  /** Everything recorded, by thread uid and then decision id. */
  stored(): Readonly<Record<string, Readonly<Record<string, StoredDecision>>>>
  subscribe(listener: () => void): () => void
  send(target: DecisionTarget, decisions: DecisionInput[]): Promise<void>
  /** Everything picked or written on the page has been sent, some of it to the page's own thread. */
  answered?(): void
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/

/** A {@link DecisionHost} over `BoardFeed` and `POST /api/v1/decide`. */
export function createDecisionHost(opts: {
  base: string
  card: KanbanCard
  board: BoardFeed
  cards?: () => readonly KanbanCard[]
  refresh?: () => void
  answered?: () => void
}): DecisionHost {
  const of = (card: KanbanCard, unnamed: string[] = []): DecisionTarget =>
    ({ uid: card.uid ?? card.id, names: [...new Set([...unnamed, card.uid ?? card.id, card.id])], label: slug(card), origin: card.originId })
  const own = of(opts.card, [''])
  return {
    own,
    answered: opts.answered,
    target: name => {
      if (!name || own.names.includes(name)) return own
      const card = opts.cards?.().find(each => each.uid === name || each.id === name)
      return card ? of(card) : { uid: name, names: [name], label: ULID.test(name) ? 'another thread' : name.split('/').at(-1) || name }
    },
    stored: () => opts.board.allDecisions(),
    subscribe: listener => opts.board.subscribe(listener),
    send: async (target, decisions) => {
      const sent = await postDecisions(opts.base, {
        fiber_id: target.uid,
        ...(target.origin ? { origin: target.origin } : {}),
        ...(target.uid === own.uid ? {} : { page: own.label }),
        decisions,
        deliver: true,
        clear_ask: true,
      })
      const at = Date.now()
      opts.board.applyDecisions(target.uid, decisions.map(item => ({ ...item, kind: item.kind ?? 'choice', delivered: sent?.delivered === true, at })))
      opts.refresh?.()
    },
  }
}

/** A decision or comment the human has not sent yet, with the thread it goes to. */
export interface StagedDecision extends DecisionInput {
  /** The thread's uid. */
  fiber: string
}

/**
 * What the human has picked or written on one thread's page and not sent. Every
 * viewer of the page shares it, and it outlives them and a reload, so a comment
 * half written is there on the way back.
 */
export class StagedDecisions {
  private static readonly pages = new Map<string, StagedDecisions>()
  static of(uid: string): StagedDecisions {
    return this.pages.get(uid) ?? this.pages.set(uid, new StagedDecisions(`shuttle:staged:${uid}`)).get(uid)!
  }

  private readonly items = new Map<string, StagedDecision>()
  private readonly listeners = new Set<() => void>()

  private readonly storageKey: string

  private constructor(storageKey: string) {
    this.storageKey = storageKey
    try {
      for (const item of JSON.parse(localStorage.getItem(storageKey) ?? '[]') as StagedDecision[]) {
        const kept: StagedDecision = item.kind === 'challenge' ? { ...item, kind: 'comment', choice: 'comment' } : item.kind === 'hold' ? { ...item, kind: 'choice' } : item
        this.items.set(decisionKey(item.fiber, item.id), kept)
      }
    } catch { /* Storage is unavailable or unreadable: start empty. */ }
  }

  all(): StagedDecision[] { return [...this.items.values()] }
  get(key: string): StagedDecision | undefined { return this.items.get(key) }
  set(item: StagedDecision): void {
    this.items.set(decisionKey(item.fiber, item.id), item)
    this.changed()
  }
  delete(...keys: string[]): void {
    for (const key of keys) this.items.delete(key)
    this.changed()
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private changed(): void {
    try {
      if (this.items.size) localStorage.setItem(this.storageKey, JSON.stringify(this.all()))
      else localStorage.removeItem(this.storageKey)
    } catch { /* Without storage it lasts as long as the page. */ }
    for (const listener of this.listeners) listener()
  }
}

export function postDecisions(base: string, body: DecideRequest): Promise<DecideResponse> {
  return postDaemonJson<DecideResponse>(base, '/api/v1/decide', body, 'Could not record decision')
}

export function fetchPulse(base: string): Promise<PulseData> {
  return getDaemonJson<PulseData>(`${base}/api/v1/pulse`, 'Could not load fleet pulse')
}

/** What a decision says, in a line. */
export function decisionSummary(decision: Pick<DecisionInput, 'id' | 'choice' | 'label' | 'kind'>): string {
  const base = decision.label?.trim() || decision.choice || decision.id
  if (decision.kind === 'hold') return `Hold · ${base}`
  if (decision.kind === 'comment') return `Comment · ${base}`
  if (decision.kind === 'challenge') return `Challenge · ${base}`
  return base
}

/** Names a decision across threads: two threads may use the same id. */
export function decisionKey(fiber: string, id: string): string {
  return `${fiber}::${id}`
}
