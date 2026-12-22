import type { AtlasLayout, PlacedCity } from '../types.js'
import type { Dweller } from './plan.js'

const stateOf = (c: PlacedCity): Dweller['state'] => c.state as Dweller['state']

/** Every note as the towns need it, the threads first. */
export function people({ fibers, plainFibers }: AtlasLayout, recency: (id: string) => number): Dweller[] {
  return [
    ...fibers.map(
      (c): Dweller => ({
        id: c.id,
        root: c.continent,
        x: c.x,
        z: c.z,
        cited: c.citedBy ?? 0,
        fresh: recency(c.id),
        state: stateOf(c),
        thread: true,
        keeper: c.isOrchestrator,
        discarded: c.tempered === false,
      }),
    ),
    ...plainFibers.map(
      (n): Dweller => ({
        id: n.id,
        root: n.continent,
        x: n.x,
        z: n.z,
        cited: n.citers,
        fresh: recency(n.id),
        state: n.status === 'closed' ? 'closed' : 'open',
        decision: n.isDecision,
      }),
    ),
  ]
}
