import type { Wait } from './boardFeed.js'
import { dueCivilDay, formatCivilDay, formatInstant, instantMs } from '../sdk/civilDay.js'
import { hasLiveWorker, type KanbanCard } from './KanbanTypes.js'
import { threadState } from './threads.js'
import { turnOf } from './turn.js'

/**
 * A constitution's state, the one every surface draws.
 *
 *   waiting — something addressed to the human waits on them: a line the
 *             board says nothing has handled (a post, a question or a close
 *             to them), an open ask, a worker stopped on a harness prompt, a
 *             turn that could not start, or a close for their review (a
 *             thread's close whose orchestrator is not on the board included).
 *   working — a live worker, whatever its turn: an idle worker that asked
 *             nothing is still working, not waiting.
 *   quiet   — everything else: drafts, rest, seats, held launches, closes
 *             its orchestrator reviews, verdicts.
 */
export type Attention = 'waiting' | 'working' | 'quiet'

/** What waits on the human, by fiber uid: the board's answer ({@link BoardFeed.waiting}). */
export type Waits = ReadonlyMap<string, Wait>

/** What a waiting constitution wants of the human, in one short line, and since when. */
export interface Want {
  kind: 'ask' | 'review' | 'post' | 'blocked'
  text: string
  /** When it began waiting, epoch ms; 1 when the time is unknown. */
  at: number
  /** The board line it waits with, when it waits with one: an ask's question, a review's close, a post. */
  line?: Wait
}

/** Whether the human may clear a want by hand: only a post known to be one is; a question is answered, a close given its verdict. */
export const clearable = (want: Want | null): boolean => want?.kind === 'post' && want.line?.kind === 'post'

/** The first of `values` that names a real instant, else 0. */
const instant = (...values: Array<string | number | undefined>): number =>
  values.map(value => typeof value === 'number' ? value : Date.parse(value ?? '')).find(value => Number.isFinite(value) && value > 0) ?? 0

const fiber = (card: KanbanCard): string => card.uid ?? card.id
const archived = (card: KanbanCard): boolean => card.column === 'tempered' || card.column === 'composted'

/**
 * What a constitution wants of the human, or null when nothing of it waits
 * on them. A verdict settles everything. Its open ask comes first, then a
 * turn that could not start, then the board's line, then a harness prompt,
 * then a close for review.
 */
export function wantOf(card: KanbanCard, waits: Waits): Want | null {
  if (archived(card)) return null
  // A close waits only while the card stays closed: reopening it writes no record that handles the line.
  const told = waits.get(fiber(card))
  const line = told?.kind === 'closed' && card.status !== 'closed' ? undefined : told
  const turn = turnOf(card)
  const review = (): Want => ({ kind: 'review', text: card.reviewMark?.note?.trim() || 'for review', at: line?.at ?? (instant(card.closedAt, card.reviewMark?.at, card.modifiedAt, card.createdAt) || 1), line })
  if (card.status === 'active' && card.ask) {
    // Its board line, unless that line is known to be something else (a post it made since).
    const asked = line && (!line.kind || line.kind === 'asked') ? line : undefined
    return { kind: 'ask', text: card.ask.text, at: instant(card.ask.at) || asked?.at || instant(card.lastActivityAt, card.dispatchedAt, card.modifiedAt) || 1, ...asked ? { line: asked } : {} }
  }
  if (turn.turn === 'blocked') {
    return { kind: 'blocked', text: card.launchError ?? (card.runtimePhase === 'identity_failed' ? 'its session could not be identified' : card.unansweredSince ? 'never answered its last message' : 'could not start its turn'), at: instant(card.unansweredSince, card.lastActivityAt, card.dispatchedAt, card.modifiedAt) || 1 }
  }
  const forReview = threadState(card) === 'to-review' || (card.column === 'orchestratorReview' && !!card.orphan)
  if (line?.kind === 'closed' || (line && !line.kind && forReview)) return review()
  // A line whose record has not loaded yet says only that it waits.
  if (line) return { kind: line.kind === 'asked' ? 'ask' : 'post', text: line.text?.trim() || (line.kind === 'asked' ? 'asks' : 'waiting'), at: line.at, line }
  if (turn.turn === 'question') return { kind: 'ask', text: 'stopped on a prompt', at: turn.since ?? (instant(card.lastActivityAt) || 1) }
  if (forReview) return review()
  return null
}

/** When a fiber's board line was said; an open question's own record, written just after the question, is no later line. */
const lineAt = (want: Want, line: Wait | undefined): number => !line || (want.kind === 'ask' && line.kind === 'asked') ? 0 : line.at

/**
 * The time a mark must reach to put down what a constitution waits with now:
 * the newest of everything it could wait with, so that settling one of them
 * (a post over a close for review) leaves none behind it unread.
 */
export const wantReach = (card: KanbanCard, want: Want, waits: Waits): number =>
  Math.max(want.at, lineAt(want, waits.get(fiber(card))), instant(card.ask?.at), instant(card.closedAt), instant(card.reviewMark?.at))

/**
 * Whether a want still counts as unread: an unanswered question always counts
 * until answered or cleared; anything else (a close for review, a post, a
 * blocked turn) counts until put down since its newest line (`reach`,
 * {@link wantReach}; `readLine`, up to when its fiber's lines are read) and
 * within the board's reach, which is as long as the daemon keeps what was put
 * down. One that no longer counts waits all the same, here and on the Desk.
 */
export const unreadWant = (want: Want, reach: number, readLine: number, reachSince: number): boolean =>
  want.kind === 'ask' || (reach > readLine && (reach > reachSince || reach <= 1))

/** The one state of a constitution (see {@link Attention}). */
export function attentionOf(card: KanbanCard, waits: Waits): Attention {
  if (wantOf(card, waits)) return 'waiting'
  return hasLiveWorker(card) ? 'working' : 'quiet'
}

/** Waiting, then working, then quiet. */
export const ATTENTION_ORDER: readonly Attention[] = ['waiting', 'working', 'quiet']

/** When a card last moved: its worker's last turn change or its file's last write. */
export const lastActive = (card: KanbanCard): number =>
  Math.max(instant(card.lastActivityAt), instant(card.modifiedAt)) || instant(card.closedAt, card.createdAt)

/** Armed in a store whose notes may not start work on the host it names, so no worker comes. */
const startsNothing = (card: KanbanCard): boolean => !!card.notesOnly && card.status === 'active'

/** Why an armed card has no worker, where its faint word leaves that unsaid; '' otherwise. */
export const quietReason = (card: KanbanCard): string => startsNothing(card)
  ? `Its store is notes only on ${card.originId}, so it starts no work there. Settings → Notes & tasks changes that.`
  : ''

/**
 * A quiet constitution's faint word, or '' when it has none: a draft, a held
 * launch, an armed one in a notes-only store, a standing one's next run or its paused schedule, a seat, or a
 * rest with its return day.
 */
export function quietWord(card: KanbanCard): string {
  if (card.column === 'drafts') return card.held ? 'held' : 'draft'
  if (card.held) return 'held'
  if (startsNothing(card)) return 'notes only'
  if (card.shuttleKind === 'standing' && (card.column === 'resting' || card.column === 'roles')) {
    if (card.status === 'open') return 'paused'
    const next = instantMs(card.nextLaunchAt)
    return next === undefined ? '↻' : `↻ ${formatInstant(next, { month: 'short', day: 'numeric' })}`
  }
  if (card.column === 'roles') return 'seat'
  if (card.column === 'resting') {
    const until = formatCivilDay(dueCivilDay(card.due), { month: 'short', day: 'numeric' })
    return until ? `resting until ${until}` : 'resting'
  }
  return ''
}
