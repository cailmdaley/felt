import type { KanbanCard } from './KanbanTypes.js'
import type { ThreadIndex } from './threads.js'

/** A fiber's slug: the last step of its id, as Rex's sidebar names it. Another person's fiber has a uid for an id here, and its own address for a path. */
export const slug = (card: Pick<KanbanCard, 'id'> & Partial<Pick<KanbanCard, 'from' | 'path'>>): string => {
  const address = card.from && card.path ? card.path.replace(/\.md$/, '') : card.id
  return address.split('/').pop() ?? address
}

/** A family's label: its top-level's slug, after the path of any ancestor missing from the board. */
export function rowLabel(index: ThreadIndex, card: KanbanCard): string {
  return [...index.ancestry(card).map(step => step.card ? slug(step.card) : step.name), slug(card)].join('/')
}
