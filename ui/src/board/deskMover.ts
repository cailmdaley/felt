import { clearable, wantOf, type Waits } from './attention.js'
import type { BoardFeed } from './boardFeed.js'
import { postDaemonJson } from './daemonApi.js'
import { deskDrops, moved, restUntil, waitsWithout, type DeskDrop } from './deskMoves.js'
import { HumanMessageIds } from './humanMessageId.js'
import { hasLiveWorker, type KanbanCard } from './KanbanTypes.js'
import { toggleSchedule, writeRest, writeVerdict } from './lifecycleWrites.js'
import { slug } from './threadOutline.js'
import { dispatchWorkerStart } from './workerStart.js'
import { scheduled } from './workspace/fiberPageState.js'

/** How long a drop can be taken back before it is written. */
export const MOVE_UNDO_MS = 5000
/** How late a write may come: a machine that slept through the window wakes to a board it has not read again. */
const LATE_MS = 5000
/** How long a written move is drawn while its owner's board still says otherwise. */
const SETTLE_MS = 20_000
const REFUSED = 'The daemon refused'
const ACTOR = 'desk:drag'

interface Move { card: KanbanCard; to: DeskDrop; at: number; timer: number; written?: number }

export interface DeskMoverOptions {
  base: string
  board: Pick<BoardFeed, 'waiting' | 'clear'>
  /** The card as its owner last served it. */
  served(card: KanbanCard): KanbanCard | undefined
  /** Something moved: draw the Desk again. */
  changed(): void
  /** A move was written, or refused: read the board again. */
  refresh(): void
  /** A passing word to the human, with a way back while there is one. */
  say(text: string, undo?: () => void): void
}

/**
 * The moves a drag makes. A drop is drawn at once and written once its undo
 * window has passed, so taking it back writes nothing; a page closed within
 * the window leaves the card where it was. A card is drawn moved until its
 * owner serves it so.
 */
export class DeskMover {
  private readonly opts: DeskMoverOptions
  private readonly messageIds = new HumanMessageIds()
  private readonly moves = new Map<string, Move>()
  constructor(opts: DeskMoverOptions) { this.opts = opts }

  dispose(): void { for (const { timer } of this.moves.values()) clearTimeout(timer); this.moves.clear() }

  /** Whether a move of this card is still to land: until it has, nothing else acts on it. */
  moving(card: KanbanCard): boolean { return this.moves.has(keyOf(card)) }

  move(card: KanbanCard, to: DeskDrop): void {
    const words = deskDrops(card).get(to), key = keyOf(card)
    if (!words || this.moves.has(key)) return
    this.moves.set(key, { card, to, at: Date.now(), timer: window.setTimeout(() => { void this.write(key) }, MOVE_UNDO_MS) })
    this.opts.say(`${words.did}: ${slug(card)}`, () => this.undo(key))
    this.opts.changed()
  }

  /** Takes back the drop named, else the latest that can be; says whether there was one. */
  undo(key = [...this.moves].filter(([, move]) => move.written === undefined).at(-1)?.[0]): boolean {
    const move = key === undefined ? undefined : this.moves.get(key)
    if (!move || move.written !== undefined) return false
    clearTimeout(move.timer)
    this.moves.delete(key!)
    this.opts.say(`Left ${slug(move.card)} where it was`)
    this.opts.changed()
    return true
  }

  /** The board's cards with the moves under way drawn in, and what waits without them. */
  draw(cards: readonly KanbanCard[], waits: Waits): { cards: KanbanCard[]; waits: Waits; from: string } {
    this.settle(cards)
    if (!this.moves.size) return { cards: [...cards], waits, from: '' }
    return {
      cards: cards.map(card => { const move = this.moves.get(keyOf(card)); return move ? moved(card, move.to) : card }),
      waits: waitsWithout(waits, new Set([...this.moves.values()].map(({ card }) => card.uid ?? card.id))),
      from: [...this.moves].map(([key, { to }]) => `${key}:${to}`).join(),
    }
  }

  /** Forgets the written moves the board has caught up with, or has had its time to. */
  private settle(cards: readonly KanbanCard[]): void {
    for (const [key, move] of this.moves) {
      if (move.written === undefined || move.written === 0) continue
      const served = cards.find(card => keyOf(card) === key), as = served && moved(served, move.to)
      if (!served || served.column === as!.column && hasLiveWorker(served) === hasLiveWorker(as!) && served.status === as!.status || Date.now() - move.written > SETTLE_MS) this.moves.delete(key)
    }
  }

  private async write(key: string): Promise<void> {
    const move = this.moves.get(key)
    if (!move) return
    const { card, to } = move, now = this.opts.served(card)
    const fail = (text: string): void => { this.moves.delete(key); this.opts.say(text); this.opts.changed() }
    if (Date.now() - move.at > MOVE_UNDO_MS + LATE_MS) { fail(`${slug(card)} was left where it was: this machine slept before it moved`); return }
    // Someone else moved it within the window: theirs stands.
    if (!now || now.column !== card.column || now.status !== card.status || hasLiveWorker(now) !== hasLiveWorker(card)) { fail(`${slug(card)} changed meanwhile, so it was left as it is`); return }
    move.written = 0
    try {
      await this.post(now, to)
      move.written = Date.now()
      // Moving a card answers a post it was waiting with, which no lifecycle write but a rest or a verdict says.
      if (clearable(wantOf(now, this.opts.board.waiting))) await this.opts.board.clear(now.uid ?? now.id).catch(() => { /* It waits on; its ✓ is still there. */ })
    } catch (error) {
      fail(`Could not move ${slug(card)}: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.opts.refresh()
  }

  private async post(card: KanbanCard, to: DeskDrop): Promise<void> {
    const { base } = this.opts
    switch (to) {
      case 'working': {
        const result = await dispatchWorkerStart(base, this.messageIds, card, 'fresh')
        if (!result.ok) throw new Error(result.error ?? REFUSED)
        return
      }
      case 'review': await writeVerdict(base, card, 'awaitingReview', REFUSED, ACTOR); return
      case 'tempered': case 'composted': await writeVerdict(base, card, to, REFUSED, ACTOR); return
      case 'resting': await writeRest(base, card, restUntil(card), REFUSED, ACTOR); return
      case 'roles': await (scheduled(card) ? toggleSchedule(base, card, REFUSED, ACTOR) : writeRest(base, card, '', REFUSED, ACTOR)); return
      case 'drafts':
        // Its rest goes, and the day it was to return with it; a deadline on work that was not resting stays.
        if (card.storedHorizon !== undefined) {
          await postDaemonJson(base, '/api/v1/felt-edit', { fiber_id: card.id, origin: card.originId, unset: ['horizon', 'cold'], ...card.due !== undefined ? { due: null } : {} }, REFUSED)
        }
        if (card.status !== 'open' || hasLiveWorker(card)) await postDaemonJson(base, '/api/v1/transition', { fiber_id: card.id, target: 'drafts', origin: card.originId, actor: ACTOR }, REFUSED)
    }
  }
}

const keyOf = (card: KanbanCard): string => JSON.stringify([card.originId, card.uid ?? card.id])
