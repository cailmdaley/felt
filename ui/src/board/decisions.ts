import type { BoardFeed, BoardRecord } from './boardFeed.js'
import { getDaemonJson, postDaemonJson } from './daemonApi.js'
import type { KanbanCard } from './KanbanTypes.js'
import { slug } from './threadOutline.js'

export type DecisionKind = 'choice' | 'taste' | 'challenge' | 'hold'
export type DecisionMode = 'default-go' | 'hold'

export interface BoardOption {
  id: string
  label: string
  default?: boolean
  mode?: DecisionMode
}

export interface DecisionInput {
  id: string
  choice: string
  label?: string
  value?: number | string
  default?: boolean
  note?: string
  kind?: DecisionKind
  mode?: DecisionMode
  /** Target fiber uid or id when a tapestry card addresses another fiber. */
  fiber?: string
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

export interface SkepticVerdict {
  verdict: 'solid' | 'caveat' | 'recheck'
  holes: string[]
  alternative: string
  challenger: string
  content_hash?: string
  at: number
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
  decisions: Array<Omit<DecisionInput, 'fiber'>>
  deliver?: boolean
  clear_ask?: boolean
}

export interface DecideResponse {
  ok?: boolean
  decisions?: StoredDecision[]
  delivered?: boolean
}

/** Host adapter connecting an interactive HTML tapestry to the daemon decision ledger. */
export interface DecisionBridgeHost {
  fiber: string
  label: string
  origin?: string
  hydrated(): StoredDecision[]
  subscribe?(cb: () => void): () => void
  submit(groups: Array<{ fiber: string; decisions: DecisionInput[] }>, note: string): Promise<void>
  onChallenge?(claim: string, fiber: string): void
}

/** Builds a {@link DecisionBridgeHost} backed by `BoardFeed` and `POST /api/v1/decide`. */
export function createDecisionHost(opts: {
  base: string
  card: KanbanCard
  board: BoardFeed
  cards?: () => readonly KanbanCard[]
  refresh?: () => void
  onChallenge?: (claim: string, fiber: string) => void
}): DecisionBridgeHost {
  const ownUid = opts.card.uid ?? opts.card.id
  return {
    fiber: ownUid,
    label: slug(opts.card),
    origin: opts.card.originId,
    hydrated: () => {
      const ownOut: StoredDecision[] = []
      const otherOut: StoredDecision[] = []
      const all = opts.board.allDecisions()
      for (const [uid, bucket] of Object.entries(all)) {
        for (const item of Object.values(bucket)) {
          if (!item.choice) continue
          if (uid === ownUid) {
            ownOut.push({ ...item })
            if (opts.card.id && opts.card.id !== ownUid) ownOut.push({ ...item, fiber: opts.card.id })
          } else {
            const match = opts.cards?.().find(c => c.uid === uid || c.id === uid)
            otherOut.push({ ...item, fiber: uid })
            if (match && match.id !== uid) otherOut.push({ ...item, fiber: match.id })
          }
        }
      }
      return [...ownOut, ...otherOut]
    },
    subscribe: cb => opts.board.subscribe(cb),
    submit: async groups => {
      const allCards = opts.cards?.() ?? []
      const now = Date.now()
      for (const group of groups) {
        const target = group.fiber === ownUid
          ? opts.card
          : allCards.find(c => c.uid === group.fiber || c.id === group.fiber)
        const targetUid = target?.uid ?? group.fiber
        const origin = target?.originId ?? (group.fiber === ownUid ? opts.card.originId : undefined)
        const payload = group.decisions.map(({ fiber: _f, ...rest }) => rest)
        await postDecisions(opts.base, {
          fiber_id: targetUid,
          ...(origin ? { origin } : {}),
          decisions: payload,
          deliver: true,
          clear_ask: true,
        })
        opts.board.applyDecisions(
          targetUid,
          payload.map(item => ({
            id: item.id,
            choice: item.choice,
            label: item.label,
            value: item.value,
            note: item.note,
            kind: item.kind ?? 'choice',
            mode: item.mode,
            delivered: true,
            at: now,
          })),
        )
      }
      opts.refresh?.()
    },
    onChallenge: opts.onChallenge,
  }
}

export function postDecisions(base: string, body: DecideRequest): Promise<DecideResponse> {
  return postDaemonJson<DecideResponse>(base, '/api/v1/decide', body, 'Could not record decision')
}

export function requestSkeptic(
  base: string,
  body: { fiber_id: string; origin?: string; agent?: string; force?: boolean },
): Promise<SkepticVerdict> {
  return postDaemonJson<SkepticVerdict>(base, '/api/v1/skeptic', body, 'Could not run skeptic review')
}

export function fetchPulse(base: string): Promise<PulseData> {
  return getDaemonJson<PulseData>(`${base}/api/v1/pulse`, 'Could not load fleet pulse')
}

/** Format a human-readable summary line for a decision badge or fallback message. */
export function decisionSummary(decision: Pick<DecisionInput, 'id' | 'choice' | 'label' | 'value' | 'kind'>): string {
  const base = decision.label?.trim() || (decision.value !== undefined ? `${decision.id}: ${decision.value}` : decision.choice || decision.id)
  if (decision.kind === 'hold') return `Hold · ${base}`
  if (decision.kind === 'challenge') return `Challenge · ${base}`
  return base
}

/** Key identifying a decision within a host or iframe state map. */
export function decisionKey(id: string, fiber?: string): string {
  return fiber ? `${fiber}::${id}` : id
}

/** Whether a verdict flags concerns that call for careful human reading before acting. */
export const skepticCautions = (verdict: SkepticVerdict | undefined): boolean =>
  verdict?.verdict === 'caveat' || verdict?.verdict === 'recheck'

export type TensionKind = 'correction' | 'skeptic' | 'fork' | 'decision'

export interface TensionItem {
  id: string
  kind: TensionKind
  at: number
  fiber: string
  label: string
  card?: KanbanCard
  headline: string
  detail: string
  priorText?: string
  verdict?: SkepticVerdict['verdict']
  recordId?: string
}

const CORRECTION_RE = /\b(correction\b|a correction|failed first|my estimate|retract|not for the reason|actually only|wrong about|misstated)\b/i
const FORK_RE = /\b(choice is yours|yours to decide|most arguable|your call|up to you|want me to flip|prefer\s+a\s+or\s+b)\b/i

function firstSentence(text: string, max = 180): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const cut = clean.slice(0, max)
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '))
  return stop > 48 ? cut.slice(0, stop + 1) : `${cut.trimEnd()}…`
}

/**
 * Projects live board records, explicit corrections, skeptic flags, and buried
 * human forks into the Tension Wire feed, newest first.
 */
export function extractTensions(input: {
  records: readonly BoardRecord[]
  cards: readonly KanbanCard[]
  supersededBy: Readonly<Record<string, string>>
  skeptics: Readonly<Record<string, SkepticVerdict>>
  decisions: Readonly<Record<string, Readonly<Record<string, StoredDecision>>>>
}): TensionItem[] {
  const byUid = new Map<string, KanbanCard>()
  for (const card of input.cards) {
    if (card.uid) byUid.set(card.uid, card)
    byUid.set(card.id, card)
  }
  const byRecordId = new Map(input.records.map(r => [r.id, r]))
  const items: TensionItem[] = []
  const seenCorrections = new Set<string>()

  for (const [uid, sk] of Object.entries(input.skeptics)) {
    if (sk.verdict === 'solid') continue
    const card = byUid.get(uid)
    items.push({
      id: `skeptic:${uid}:${sk.at}`,
      kind: 'skeptic',
      at: sk.at,
      fiber: uid,
      label: card ? slug(card) : uid,
      card,
      headline: sk.holes[0] || sk.alternative || `Skeptic flagged ${sk.verdict}`,
      detail: [sk.holes.slice(1).join(' · '), sk.alternative ? `Alternative: ${sk.alternative}` : ''].filter(Boolean).join(' — '),
      verdict: sk.verdict,
    })
  }

  for (const record of input.records) {
    const text = record.text?.trim() ?? ''
    if (!text) continue
    const fiber = record.fiber ?? ''
    const card = fiber ? byUid.get(fiber) : undefined
    const label = card ? slug(card) : fiber || record.actor || 'fleet'

    if (record.corrects || CORRECTION_RE.test(text)) {
      seenCorrections.add(record.id)
      const prior = record.corrects ? byRecordId.get(record.corrects) : undefined
      items.push({
        id: `corr:${record.id}`,
        kind: 'correction',
        at: record.timestamp,
        fiber,
        label,
        card,
        headline: firstSentence(text, 200),
        detail: text.length > 200 ? text : '',
        priorText: prior?.text ? firstSentence(prior.text, 140) : undefined,
        recordId: record.id,
      })
      continue
    }

    if (record.options?.length || FORK_RE.test(text)) {
      items.push({
        id: `fork:${record.id}`,
        kind: 'fork',
        at: record.timestamp,
        fiber,
        label,
        card,
        headline: firstSentence(text, 200),
        detail: record.options?.length ? `Choices: ${record.options.map(o => o.default ? `${o.label} (default)` : o.label).join(' · ')}` : '',
        recordId: record.id,
      })
    }
  }

  for (const [uid, map] of Object.entries(input.decisions)) {
    const card = byUid.get(uid)
    for (const dec of Object.values(map)) {
      if (!dec.choice) continue
      items.push({
        id: `dec:${uid}:${dec.id}:${dec.at}`,
        kind: 'decision',
        at: dec.at,
        fiber: uid,
        label: card ? slug(card) : uid,
        card,
        headline: decisionSummary(dec),
        detail: dec.note?.trim() || (dec.delivered ? 'Sent to worker' : 'Recorded'),
      })
    }
  }

  return items.sort((a, b) => b.at - a.at).slice(0, 80)
}
