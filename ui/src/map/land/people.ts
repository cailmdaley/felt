import type { AtlasLayout } from '../types.js'
import type { Dweller, NoteState } from './plan.js'

const STATES: readonly string[] = ['working', 'ask', 'review', 'draft', 'resting', 'closed'] satisfies NoteState[]

/** The folder a continent is made of. A store shown under another name keeps its own. */
const rootOf = (id: string, continent: string): string =>
  id === continent || id.startsWith(`${continent}/`) ? continent : id.split('/')[0]

/** Every note as the towns need it: where the layout put it, who cites it and how it stands. */
export function dwellers({ fibers, plainFibers }: AtlasLayout, recency: (id: string) => number): Dweller[] {
  return [
    ...fibers.map((f): Dweller => {
      const state = STATES.includes(f.state) ? (f.state as NoteState) : 'resting'
      return {
        id: f.id,
        root: rootOf(f.id, f.continent),
        x: f.x,
        z: f.z,
        cited: f.citedBy ?? 0,
        fresh: recency(f.id),
        state,
        thread: true,
        keeper: !!f.isOrchestrator,
        discarded: f.tempered === false || f.column === 'discarded' || f.column === 'composted',
      }
    }),
    ...plainFibers.map(
      (f): Dweller => ({
        id: f.id,
        root: rootOf(f.id, f.continent),
        x: f.x,
        z: f.z,
        cited: f.citers,
        fresh: recency(f.id),
        state: f.status === 'closed' ? 'closed' : 'open',
        decision: f.isDecision,
      }),
    ),
  ]
}
