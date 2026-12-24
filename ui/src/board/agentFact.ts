import type { KanbanCard } from './KanbanTypes.js'

/**
 * Which agent a card's line names: the one running, else the one set, else the
 * last to run. One nobody set says that Shuttle chose it.
 */
export function agentFact(card: KanbanCard): string | undefined {
  if (card.shuttleAgent || !card.shuttleKind) return card.workerAgent ?? card.shuttleAgent
  const ran = card.workerAgent ?? card.shuttleRanAgent
  return ran ? `${ran} (Shuttle’s choice)` : 'Shuttle chooses'
}
