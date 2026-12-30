import type { Waits } from './attention.js'
import type { DeskSection } from './deskOrdering.js'
import { isAgentCard } from './KanbanModalShared.js'
import { hasLiveWorker, type KanbanCard } from './KanbanTypes.js'
import { dueCivilDay, isoDayLocal } from '../sdk/civilDay.js'
import { restReachable, reviewReachable, scheduled, schedulePaused, standing, verdictsFor } from './workspace/fiberPageState.js'
import { verbSpec } from './workspace/lifecycleVerbs.js'

/** Where a dragged constitution can be put down: a section of the Desk, or one of its two verdicts. */
export type DeskDrop = Exclude<DeskSection, 'waiting'> | 'tempered' | 'composted'

/** What a drop does, before it is made (`will`) and once it is (`did`). */
export interface DropWords { will: string; did: string }

/**
 * Where a card can be dropped, with what each drop does. Waiting on you takes
 * none: only a worker's word puts a card there. The other sections and the
 * verdicts take what the card's lifecycle verbs reach, so a drag offers what
 * its menu does, and starting a worker and going back to drafts besides. A
 * card whose owner cannot be reached, or is another person's, goes nowhere.
 */
export function deskDrops(card: KanbanCard): Map<DeskDrop, DropWords> {
  const drops = new Map<DeskDrop, DropWords>()
  if (!isAgentCard(card) || card.isCycle || card.from || card.originStale || card.unreadable) return drops
  const live = hasLiveWorker(card), seat = card.shuttleSeat === true
  const stops = live ? ', stopping its worker' : ''
  if (!live && !card.notesOnly) drops.set('working', { will: schedulePaused(card) ? 'Run it now and resume its schedule' : scheduled(card) ? 'Run it now' : 'Start a worker', did: 'Starting' })
  if (reviewReachable(card)) drops.set('review', { will: `${verbSpec('review', card).label}${stops}`, did: 'To review' })
  if (!standing(card) && !seat && card.column !== 'drafts') drops.set('drafts', { will: `Back to drafts${stops}`, did: 'Back to drafts' })
  if (restReachable(card) && (scheduled(card) ? !schedulePaused(card) : card.column !== 'resting')) {
    drops.set(seat || standing(card) ? 'roles' : 'resting', scheduled(card)
      ? { will: `Pause its schedule${stops}`, did: 'Schedule paused' }
      : { will: `Rest${stops}`, did: 'Resting' })
  }
  for (const verb of verdictsFor(card)) {
    const { label } = verbSpec(verb, card)
    drops.set(verb === 'temper' ? 'tempered' : 'composted', { will: /run|session/.test(label) ? label : `${label}${stops}`, did: `${label.replace(/^\w+/, word => PAST[word] ?? word)}` })
  }
  return drops
}
const PAST: Readonly<Record<string, string>> = { Temper: 'Tempered', Discard: 'Discarded', Retire: 'Retired' }

/** The day a rest given by a drop ends: the card's own, while it is still ahead. */
export const restUntil = (card: KanbanCard, now = Date.now()): string => {
  const due = dueCivilDay(card.due)
  return due !== undefined && due > isoDayLocal(now) ? due : ''
}

/** The card as it will read once a drop has landed: what the Desk draws until its owner says so. */
export function moved(card: KanbanCard, to: DeskDrop): KanbanCard {
  const still: KanbanCard = { ...card, ask: undefined, launchError: undefined, unansweredSince: undefined, workerState: undefined, runtimePhase: undefined, held: undefined, turn: 'none' }
  switch (to) {
    case 'working': return { ...still, status: 'active', column: 'inFlight', effectiveHorizon: 'now', workerState: 'running', turn: 'starting', dispatchedAt: new Date().toISOString(), workerStartedAt: Date.now() }
    case 'review': return { ...still, status: 'closed', column: 'awaitingReview', closedAt: new Date().toISOString() }
    case 'drafts': return { ...still, status: 'open', column: 'drafts', storedHorizon: undefined, effectiveHorizon: 'now', due: card.storedHorizon === 'stashed' ? undefined : card.due }
    case 'resting': return { ...still, status: 'open', column: 'resting', effectiveHorizon: 'stashed', due: restUntil(card) || undefined }
    case 'roles': return { ...still, status: 'open', column: standing(card) ? 'resting' : 'roles' }
    case 'tempered': return standing(card) || scheduled(card) && card.status === 'active' ? still : { ...still, status: 'closed', column: 'tempered', tempered: true }
    case 'composted': return { ...still, status: 'closed', column: 'composted', tempered: false }
  }
}

/** What waits on the human, less the cards just moved: moving one answers its line. */
export function waitsWithout(waits: Waits, uids: ReadonlySet<string>): Waits {
  return uids.size ? new Map([...waits].filter(([uid]) => !uids.has(uid))) : waits
}
