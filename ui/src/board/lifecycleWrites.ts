import { postDaemonJson } from './daemonApi.js'
import type { KanbanCard } from './KanbanTypes.js'
import { schedulePaused } from './workspace/fiberPageState.js'
import type { Verdict } from './workspace/Verdicts.js'

/**
 * The lifecycle writes the board and the pages share, each routed to the
 * fiber's owner. When to ask first, what to draw meanwhile and how to say the
 * outcome is the caller's; `failed` is the word for a refusal that gives none.
 */

export const writeVerdict = (base: string, card: KanbanCard, target: Verdict, failed: string, actor = ACTOR): Promise<unknown> =>
  postDaemonJson(base, '/api/v1/transition', { fiber_id: card.id, target, origin: card.originId, actor }, failed)

/** Rests a fiber until a day, or with none until it is woken. */
export const writeRest = (base: string, card: KanbanCard, until: string, failed: string, actor = ACTOR): Promise<unknown> =>
  lifecycle(base, card, 'rest', failed, { until, actor })

/** Pauses an armed schedule, or resumes a paused one. */
export const toggleSchedule = (base: string, card: KanbanCard, failed: string, actor = ACTOR): Promise<unknown> =>
  lifecycle(base, card, schedulePaused(card) ? 'resume' : 'rest', failed, { actor })

/** Withdraws a worker's question. */
export const withdrawQuestion = (base: string, card: KanbanCard, failed: string): Promise<unknown> => lifecycle(base, card, 'ask-clear', failed)

/** Who the ledger names for a rest, a pause or a resume given here. */
const ACTOR = 'board'

const lifecycle = (base: string, card: KanbanCard, action: string, failed: string, fields: Record<string, string> = {}): Promise<unknown> =>
  postDaemonJson(base, '/api/v1/lifecycle', { action, fiber: card.id, origin: card.originId, ...fields }, failed)
